#!/usr/bin/env node
/**
 * Automatically increments the patch version (e.g. 0.1.0 -> 0.1.1), Android
 * `versionCode`, and iOS `CURRENT_PROJECT_VERSION` across the monorepo whenever
 * an Android APK is packaged (or when invoked directly with
 * `node scripts/bump-version.mjs [explicitVersion]`).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function bumpPatch(version) {
  const parts = version.trim().split('.').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) {
    throw new Error(`Invalid semver version: ${version}`);
  }
  return `${parts[0]}.${parts[1]}.${parts[2] + 1}`;
}

const rootPkgPath = resolve(rootDir, 'package.json');
const rootPkg = JSON.parse(readFileSync(rootPkgPath, 'utf8'));
const oldVersion = rootPkg.version;
const explicitVersion = process.argv[2];
const nextVersion = explicitVersion && !explicitVersion.startsWith('-') ? explicitVersion : bumpPatch(oldVersion);

const pkgPaths = [
  'package.json',
  'packages/core/package.json',
  'packages/ui/package.json',
  'packages/host-node/package.json',
  'packages/host-android/package.json',
];

for (const rel of pkgPaths) {
  const full = resolve(rootDir, rel);
  const pkg = JSON.parse(readFileSync(full, 'utf8'));
  pkg.version = nextVersion;
  writeFileSync(full, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
}

/** Optional secondary version locations; skipped when the file does not exist yet. */
function patchIfExists(rel, replacer) {
  const full = resolve(rootDir, rel);
  if (!existsSync(full)) return;
  writeFileSync(full, replacer(readFileSync(full, 'utf8')), 'utf8');
}

patchIfExists('packages/core/src/updater/updater.ts', (src) =>
  src.replace(/export const CURRENT_APP_VERSION = '[^']+';/, `export const CURRENT_APP_VERSION = '${nextVersion}';`),
);
patchIfExists('packages/host-node/src/server/context.ts', (src) =>
  src.replace(/export const MINIPOD_VERSION = '[^']+';/, `export const MINIPOD_VERSION = '${nextVersion}';`),
);
patchIfExists('packages/host-android/src/default-deps.ts', (src) =>
  src.replace(/version = '[0-9]+\.[0-9]+\.[0-9]+';/, `version = '${nextVersion}';`),
);
patchIfExists('packages/host-android/src/capacitor-host.ts', (src) =>
  src.replace(/export const CAPACITOR_HOST_VERSION = '[^']+';/, `export const CAPACITOR_HOST_VERSION = '${nextVersion}';`),
);
patchIfExists('packages/ui/src/host/mock-host.ts', (src) =>
  src.replace(/appVersion: options\?\.appVersion \?\? '[0-9]+\.[0-9]+\.[0-9]+'/, `appVersion: options?.appVersion ?? '${nextVersion}'`),
);
patchIfExists('packages/host-android/android/app/src/main/java/dev/minipod/app/MainActivity.java', (src) =>
  src.replace(/ARTWORK_USER_AGENT = "Podcasts\/[0-9]+\.[0-9]+\.[0-9]+"/, `ARTWORK_USER_AGENT = "Podcasts/${nextVersion}"`),
);
patchIfExists('packages/ui/src/features/updater/updater.ts', (src) =>
  src
    .replace(/currentVersion: '[0-9]+\.[0-9]+\.[0-9]+'/g, `currentVersion: '${nextVersion}'`)
    .replace(/appVersion \|\| '[0-9]+\.[0-9]+\.[0-9]+'/g, `appVersion || '${nextVersion}'`),
);
patchIfExists('packages/ui/src/features/settings/agent-feedback.ts', (src) =>
  src.replace(/cleaned \|\| '[0-9]+\.[0-9]+\.[0-9]+'/, `cleaned || '${nextVersion}'`),
);
patchIfExists('packages/ui/src/__tests__/agent-feedback.test.tsx', (src) =>
  src
    .replace(/toHaveTextContent\('v[0-9]+\.[0-9]+\.[0-9]+'\)/g, `toHaveTextContent('v${nextVersion}')`)
    .replace(/minipod: \[v[0-9]+\.[0-9]+\.[0-9]+\]/g, `minipod: [v${nextVersion}]`)
    .replace(/App: Podcasts \(minipod\) v[0-9]+\.[0-9]+\.[0-9]+/g, `App: Podcasts (minipod) v${nextVersion}`),
);

let nextVersionCode = 1;
patchIfExists('packages/host-android/android/app/build.gradle', (gradle) =>
  gradle
    .replace(/versionCode\s+(\d+)/, (_m, code) => {
      nextVersionCode = Number(code) + 1;
      return `versionCode ${nextVersionCode}`;
    })
    .replace(/versionName\s+"[^"]+"/, `versionName "${nextVersion}"`),
);
patchIfExists('packages/host-ios/Config/MiniPod.xcconfig', (xc) =>
  xc
    .replace(/^MARKETING_VERSION\s*=.*/m, `MARKETING_VERSION = ${nextVersion}`)
    .replace(/^CURRENT_PROJECT_VERSION\s*=.*/m, `CURRENT_PROJECT_VERSION = ${nextVersionCode}`),
);
patchIfExists('packages/host-ios/MiniPod/Kit/Capacitor/CapacitorCorePlugins.swift', (src) =>
  src
    .replace(/public static let fallbackVersion = "[^"]+"/, `public static let fallbackVersion = "${nextVersion}"`)
    .replace(/public static let fallbackBuild = "[^"]+"/, `public static let fallbackBuild = "${nextVersionCode}"`),
);
patchIfExists('packages/host-ios/MiniPod/Kit/Core/MiniPodArtworkCache.swift', (src) =>
  src.replace(
    /(CFBundleShortVersionString[\s\S]{0,160}?\?\? ")[0-9]+\.[0-9]+\.[0-9]+("\)\s*\n\s*: ")[0-9]+\.[0-9]+\.[0-9]+(")/,
    `$1${nextVersion}$2${nextVersion}$3`,
  ),
);

console.log(`[bump-version] ${oldVersion} -> ${nextVersion} (Android versionCode / iOS build ${nextVersionCode})`);
