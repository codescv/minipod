#!/usr/bin/env node
// Prepare packages/host-ios/WebBundle/ for building packages/host-ios/MiniPod.xcodeproj in Xcode:
//   1. Build @minipod/host-android web bundle (unless --skip-build is passed).
//   2. Copy packages/host-android/www/ to packages/host-ios/WebBundle/www/, excluding any native-bridge.js.
//   3. Copy vendored Capacitor native-bridge.js from packages/host-ios/Vendor/native-bridge.js.
//   4. Ensure every .js/.mjs file starts with /* clang-format off */.
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const GUARD = '/* clang-format off */\n';
const root = fileURLToPath(new URL('..', import.meta.url));
const skipBuild = process.argv.includes('--skip-build');

const hostAndroidDir = join(root, 'packages/host-android');
const distDir = join(hostAndroidDir, 'www');
const iosDir = join(root, 'packages/host-ios');
const webBundleDir = join(iosDir, 'WebBundle');
const wwwDir = join(webBundleDir, 'www');
const bridgeSrc = join(iosDir, 'Vendor/native-bridge.js');
const bridgeDst = join(webBundleDir, 'native-bridge.js');

if (!skipBuild) {
  execFileSync('pnpm', ['--filter', '@minipod/host-android', 'run', 'build:web'], {
    cwd: root,
    stdio: 'inherit',
  });
}

if (!existsSync(join(distDir, 'index.html'))) {
  console.error(`[ios:prepare] Missing ${relative(root, join(distDir, 'index.html'))}`);
  process.exit(1);
}
if (!existsSync(bridgeSrc)) {
  console.error(`[ios:prepare] Missing ${relative(root, bridgeSrc)}`);
  process.exit(1);
}

rmSync(webBundleDir, { recursive: true, force: true });
mkdirSync(wwwDir, { recursive: true });

let skipped = 0;
let copied = 0;
cpSync(distDir, wwwDir, {
  recursive: true,
  filter: (src) => {
    const name = basename(src);
    if (name === 'native-bridge.js') {
      skipped += 1;
      return false;
    }
    if (statSync(src).isFile()) copied += 1;
    return true;
  },
});

let guarded = 0;
function ensureGuard(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      ensureGuard(p);
    } else if (st.isFile() && /\.(m?js)$/i.test(name)) {
      const content = readFileSync(p, 'utf8');
      if (!content.startsWith('/* clang-format off */')) {
        writeFileSync(p, GUARD + content, 'utf8');
        guarded += 1;
      }
    }
  }
}
ensureGuard(wwwDir);

const bridgeContent = readFileSync(bridgeSrc, 'utf8');
writeFileSync(
  bridgeDst,
  bridgeContent.startsWith('/* clang-format off */') ? bridgeContent : GUARD + bridgeContent,
  'utf8',
);

console.log(
  `[ios:prepare] packages/host-ios/WebBundle ready (${copied} files copied, ${skipped} stripped, ${guarded} js guarded)`,
);
