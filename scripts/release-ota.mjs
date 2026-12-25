#!/usr/bin/env node
/**
 * Build, sign, verify, and optionally publish a MiniPod Web OTA bundle + manifest.
 *
 * Usage:
 *   node scripts/release-ota.mjs [--out /tmp/minipod-ota] [--skip-build] [--publish]
 *                                [--private-key ~/.config/vibe-ota/minipod-ota-private.pem]
 *                                [--min-bridge 1] [--repo codescv/minipod] [--tag ota-latest]
 *
 * Zero external zip binaries or npm deps: uses Node.js built-in `node:zlib` and `node:crypto`
 * (ECDSA P-256 / SHA256withECDSA) and verifies the signed manifest against
 * `packages/host-android/ota-config.json` before emitting or uploading anything.
 */
import { createHash, createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_PRIVATE_KEY = path.join(homedir(), '.config', 'vibe-ota', 'minipod-ota-private.pem');
const DEFAULT_REPO = 'codescv/minipod';
const DEFAULT_TAG = 'ota-latest';
const KEEP_RECENT_ZIPS = 5;
const SEMVER_RE = /^[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const MAX_BUNDLE_BYTES = 50 * 1024 * 1024;
const MAX_ENTRY_COUNT = 2000;
const MAX_INDEX_HTML_BYTES = 1024 * 1024;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Creates a deterministic standard ZIP (store + raw DEFLATE, zero timestamps, UTF-8 names)
 * compatible with Java ZipInputStream and Apple Compression/ZipArchive.
 */
export function buildZipBuffer(entries) {
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const entry of sorted) {
    const rel = String(entry.path).replace(/\\/g, '/').replace(/^\/+/, '');
    if (!rel || rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
      throw new Error(`Invalid ZIP entry path: ${entry.path}`);
    }
    const nameBuf = Buffer.from(rel, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const checksum = crc32(raw);
    const deflated = deflateRawSync(raw, { level: 9 });
    const useDeflate = deflated.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : raw;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed 2.0
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0x21, 12); // mod date (1980-01-01)
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    localChunks.push(local, payload);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // Unix + v2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38); // regular file 0644 (never symlink)
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    centralChunks.push(central);
    offset += local.length + payload.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

export function canonicalSigningPayload(fields) {
  const text =
    `vibe-ota-v1\n` +
    `appId=${fields.appId}\n` +
    `webVersion=${fields.webVersion}\n` +
    `minNativeBridgeVersion=${fields.minNativeBridgeVersion}\n` +
    `bundleUrl=${fields.bundleUrl}\n` +
    `sha256=${fields.sha256}\n` +
    `sizeBytes=${fields.sizeBytes}\n` +
    `publishedAt=${fields.publishedAt}\n`;
  return Buffer.from(text, 'utf8');
}

export function signOtaManifest(fields, privateKeyPem) {
  const privateKey = createPrivateKey(privateKeyPem);
  const payload = canonicalSigningPayload(fields);
  const sig = cryptoSign('sha256', payload, privateKey);
  return {
    schema: 1,
    appId: fields.appId,
    webVersion: fields.webVersion,
    minNativeBridgeVersion: fields.minNativeBridgeVersion,
    bundleUrl: fields.bundleUrl,
    sha256: fields.sha256,
    sizeBytes: fields.sizeBytes,
    publishedAt: fields.publishedAt,
    signature: sig.toString('base64'),
  };
}

export function verifyOtaManifest(manifest, publicKeySpkiBase64) {
  const spkiDer = Buffer.from(publicKeySpkiBase64.trim(), 'base64');
  const publicKey = createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
  const payload = canonicalSigningPayload(manifest);
  const sig = Buffer.from(manifest.signature.trim(), 'base64');
  return cryptoVerify('sha256', payload, publicKey, sig);
}

/** Collects production dist files for native OTA, stripping native-bridge.js and rejecting symlinks. */
export function collectDistEntries(distDir) {
  const entries = [];
  function walk(dir, prefix) {
    const names = readdirSync(dir).sort();
    for (const name of names) {
      const full = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symbolic link inside OTA dist: ${rel}`);
      }
      if (st.isDirectory()) {
        walk(full, rel);
      } else if (st.isFile()) {
        if (rel.toLowerCase() === 'native-bridge.js') continue;
        entries.push({ path: rel, data: readFileSync(full) });
      }
    }
  }
  walk(distDir, '');
  const indexEntry = entries.find((e) => e.path === 'index.html');
  if (!indexEntry || indexEntry.data.length === 0 || indexEntry.data.length > MAX_INDEX_HTML_BYTES) {
    throw new Error(`Valid index.html (1..${MAX_INDEX_HTML_BYTES} bytes) not found in ${distDir}`);
  }
  if (entries.length > MAX_ENTRY_COUNT) {
    throw new Error(`OTA bundle has ${entries.length} files, exceeding client cap ${MAX_ENTRY_COUNT}`);
  }
  return entries;
}

export function packageOtaBundle({
  distDir,
  outDir,
  otaConfig,
  webVersion,
  minNativeBridgeVersion,
  bundleUrl,
  privateKeyPem,
  publishedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
}) {
  if (typeof webVersion !== 'string' || !SEMVER_RE.test(webVersion) || webVersion.length > 64) {
    throw new Error(`Invalid strict SemVer webVersion: ${webVersion}`);
  }
  if (!Number.isInteger(minNativeBridgeVersion) || minNativeBridgeVersion < 1) {
    throw new Error(`Invalid minNativeBridgeVersion (must be integer >= 1): ${minNativeBridgeVersion}`);
  }
  const parsedUrl = new URL(bundleUrl);
  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password || (parsedUrl.port && parsedUrl.port !== '443')) {
    throw new Error(`Invalid OTA bundleUrl: ${bundleUrl}`);
  }
  if (Array.isArray(otaConfig.allowedBundleHosts) && !otaConfig.allowedBundleHosts.includes(parsedUrl.hostname.toLowerCase())) {
    throw new Error(`OTA bundleUrl host "${parsedUrl.hostname}" is not in allowedBundleHosts`);
  }

  const entries = collectDistEntries(distDir);
  const zipBuf = buildZipBuffer(entries);
  if (zipBuf.length <= 0 || zipBuf.length > MAX_BUNDLE_BYTES) {
    throw new Error(`OTA bundle size ${zipBuf.length} exceeds limit ${MAX_BUNDLE_BYTES}`);
  }
  const sha256 = createHash('sha256').update(zipBuf).digest('hex');
  const zipName = `minipod-web-${webVersion}.zip`;
  const manifest = signOtaManifest(
    {
      appId: otaConfig.appId,
      webVersion,
      minNativeBridgeVersion,
      bundleUrl,
      sha256,
      sizeBytes: zipBuf.length,
      publishedAt,
    },
    privateKeyPem,
  );

  if (!verifyOtaManifest(manifest, otaConfig.publicKeySpkiBase64)) {
    throw new Error('Self-verification failed: private key does not match packages/host-android/ota-config.json publicKeySpkiBase64');
  }

  mkdirSync(outDir, { recursive: true });
  const zipPath = path.join(outDir, zipName);
  const manifestPath = path.join(outDir, 'ota-manifest.json');
  writeFileSync(zipPath, zipBuf);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  return { zipName, zipPath, manifestPath, manifest, entryCount: entries.length };
}

function parseArgs(argv) {
  const opts = {
    outDir: '/tmp/minipod-ota-out',
    skipBuild: false,
    publish: false,
    privateKeyPath: process.env.MINIPOD_OTA_PRIVATE_KEY || DEFAULT_PRIVATE_KEY,
    repo: DEFAULT_REPO,
    tag: DEFAULT_TAG,
    minBridge: null,
    version: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--skip-build') opts.skipBuild = true;
    else if (arg === '--publish') opts.publish = true;
    else if (arg === '--out' && argv[i + 1]) opts.outDir = argv[++i];
    else if (arg === '--private-key' && argv[i + 1]) opts.privateKeyPath = argv[++i];
    else if (arg === '--repo' && argv[i + 1]) opts.repo = argv[++i];
    else if (arg === '--tag' && argv[i + 1]) opts.tag = argv[++i];
    else if (arg === '--min-bridge' && argv[i + 1]) opts.minBridge = Number(argv[++i]);
    else if (arg === '--version' && argv[i + 1]) opts.version = argv[++i];
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function publishToGitHub({ repo, tag, zipPath, zipName, manifestPath, webVersion }) {
  let exists = true;
  try {
    execFileSync('gh', ['release', 'view', tag, '-R', repo], { stdio: 'ignore' });
  } catch {
    exists = false;
  }
  if (!exists) {
    execFileSync(
      'gh',
      [
        'release',
        'create',
        tag,
        '-R',
        repo,
        '--prerelease',
        '--title',
        'MiniPod Web OTA Channel',
        '--notes',
        'Signed web asset bundles for silent next-launch OTA updates. Managed by scripts/release-ota.mjs.',
      ],
      { stdio: 'inherit' },
    );
  }
  execFileSync('gh', ['release', 'upload', tag, zipPath, manifestPath, '-R', repo, '--clobber'], {
    stdio: 'inherit',
  });

  // Prune old web bundle zips while preserving the current and most recent archives.
  try {
    const raw = execFileSync('gh', ['release', 'view', tag, '-R', repo, '--json', 'assets'], {
      encoding: 'utf8',
    });
    const parsed = JSON.parse(raw);
    const zips = (parsed.assets || [])
      .filter((a) => typeof a?.name === 'string' && /^minipod-web-.+\.zip$/.test(a.name))
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    const keep = new Set([zipName, ...zips.slice(0, KEEP_RECENT_ZIPS).map((a) => a.name)]);
    for (const asset of zips) {
      if (!keep.has(asset.name)) {
        execFileSync('gh', ['release', 'delete-asset', tag, asset.name, '-R', repo, '-y'], {
          stdio: 'inherit',
        });
      }
    }
  } catch {
    // Non-fatal cleanup.
  }
  console.log(`[release-ota] Published v${webVersion} to https://github.com/${repo}/releases/tag/${tag}`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const otaConfig = JSON.parse(
    readFileSync(path.join(REPO_ROOT, 'packages/host-android/ota-config.json'), 'utf8'),
  );
  const hostPkg = JSON.parse(
    readFileSync(path.join(REPO_ROOT, 'packages/host-android/package.json'), 'utf8'),
  );
  const webVersion = opts.version || hostPkg.version;
  const minNativeBridgeVersion = opts.minBridge ?? otaConfig.nativeBridgeVersion;

  if (!existsSync(opts.privateKeyPath)) {
    throw new Error(
      `OTA private signing key not found at ${opts.privateKeyPath} (override with --private-key or MINIPOD_OTA_PRIVATE_KEY)`,
    );
  }
  const privateKeyPem = readFileSync(opts.privateKeyPath, 'utf8');

  if (!opts.skipBuild) {
    console.log('[release-ota] Building @minipod/host-android web bundle...');
    execFileSync('pnpm', ['--filter', '@minipod/host-android', 'build:web'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
    });
  }

  const distDir = path.join(REPO_ROOT, 'packages/host-android/www');
  const bundleUrl = `https://github.com/${opts.repo}/releases/download/${opts.tag}/minipod-web-${webVersion}.zip`;
  const result = packageOtaBundle({
    distDir,
    outDir: opts.outDir,
    otaConfig,
    webVersion,
    minNativeBridgeVersion,
    bundleUrl,
    privateKeyPem,
  });

  console.log(
    `[release-ota] Packaged ${result.zipName} (${result.entryCount} files, ${result.manifest.sizeBytes} bytes, sha256=${result.manifest.sha256.slice(0, 16)}...)`,
  );
  console.log('[release-ota] Verified ECDSA P-256 signature against packages/host-android/ota-config.json');
  console.log(`[release-ota] Output: ${result.manifestPath}`);

  if (opts.publish) {
    publishToGitHub({
      repo: opts.repo,
      tag: opts.tag,
      zipPath: result.zipPath,
      zipName: result.zipName,
      manifestPath: result.manifestPath,
      webVersion,
    });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
