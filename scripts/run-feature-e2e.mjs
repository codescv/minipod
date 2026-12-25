#!/usr/bin/env node
/**
 * Feature-scoped Playwright E2E runner for MiniPod.
 *
 * Usage:
 *   pnpm test:e2e:feature -- --feature player
 *   pnpm test:e2e:feature -- --feature subscriptions-and-library,queue
 *   pnpm test:e2e:feature -- --changed
 *   pnpm test:e2e:feature -- --changed --project=chromium
 */
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadFeatureRegistry, selectFeatures } from './select-features.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseCli(argv) {
  const features = [];
  let changed = false;
  const passthrough = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--changed') {
      changed = true;
    } else if (arg === '--feature') {
      const val = argv[++i] ?? '';
      for (const part of val.split(',')) {
        if (part.trim()) features.push(part.trim());
      }
    } else if (arg.startsWith('--feature=')) {
      for (const part of arg.slice('--feature='.length).split(',')) {
        if (part.trim()) features.push(part.trim());
      }
    } else {
      passthrough.push(arg);
    }
  }
  return { features, changed, passthrough };
}

const { features: requested, changed, passthrough } = parseCli(process.argv.slice(2));
const registry = loadFeatureRegistry(ROOT);
const known = new Set(registry.features.map((f) => f.feature));

let selected = [];
let mode = 'scoped';

if (requested.length > 0) {
  for (const name of requested) {
    if (!known.has(name)) {
      console.error(`Unknown feature "${name}". Known features: ${[...known].join(', ')}`);
      process.exit(1);
    }
  }
  selected = [...new Set(requested)];
} else if (changed) {
  const res = selectFeatures({ rootDir: ROOT });
  mode = res.mode;
  selected = res.features;
  console.error(`[test:e2e:feature] mode=${mode} features=${selected.join(',') || '(none)'}`);
  if (mode === 'none') {
    console.log('No UI features impacted by current diff — skipping E2E run.');
    process.exit(0);
  }
} else {
  console.error('Usage: pnpm test:e2e:feature -- --feature <name[,name]> | --changed [playwright args...]');
  console.error(`Known features: ${[...known].join(', ')}`);
  process.exit(1);
}

const pwArgs = ['exec', 'playwright', 'test'];
if (mode !== 'full') {
  const grep = selected.map((f) => `@${f}`).join('|');
  pwArgs.push('--grep', grep);
}
pwArgs.push(...passthrough);

const child = spawnSync('pnpm', pwArgs, { cwd: ROOT, stdio: 'inherit' });
process.exit(child.status ?? 1);
