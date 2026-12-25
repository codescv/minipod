#!/usr/bin/env node
/**
 * Deterministic MiniPod UI feature selector.
 *
 * Combines:
 * 1. YAML frontmatter `full_sweep_triggers:` from
 *    `.agents/skills/verify-minipod/references/README.md`
 * 2. YAML frontmatter `watches:` globs from
 *    `.agents/skills/verify-minipod/references/features/*.md`
 * 3. A static TS/TSX reverse import graph under `packages/{core,ui}/src/` so
 *    edits to shared components/hooks (e.g. `DownloadControls.tsx`, `useRowGestures.ts`)
 *    trace upward to every consuming feature accurately without leaking through
 *    top-level shell composition (`Shell.tsx` / `App.tsx`).
 *
 * Usage:
 *   node scripts/select-features.mjs
 *   node scripts/select-features.mjs --files packages/ui/src/components/DownloadControls.tsx
 *   pnpm verify:select -- --files a,b
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MAP_ROOT_REL = '.agents/skills/verify-minipod/references';
const UI_SRC_REL = 'packages/ui/src';
const CORE_SRC_REL = 'packages/core/src';
const CORE_INDEX_REL = `${CORE_SRC_REL}/index.ts`;

/** Normalize any path to repo-relative POSIX form without leading `./`. */
export function normalizeRepoPath(raw, rootDir = DEFAULT_ROOT) {
  let p = String(raw).trim().replace(/\\/g, '/');
  if (!p) return '';
  const rootPosix = rootDir.replace(/\\/g, '/').replace(/\/+$/, '') + '/';
  if (p.startsWith(rootPosix)) p = p.slice(rootPosix.length);
  p = p.replace(/^\.\//, '').replace(/^\/+/, '');
  return posix.normalize(p);
}

/** Convert a repo-relative glob pattern (`*`, `**`, `?`) into a RegExp. */
export function globToRegExp(glob) {
  const clean = glob.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '');
  let re = '^';
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '*') {
      if (clean[i + 1] === '*') {
        if (clean[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      re += '\\' + ch;
    } else {
      re += ch;
    }
  }
  re += '$';
  return new RegExp(re);
}

/** Minimal YAML frontmatter parser supporting scalar strings and string lists. */
export function parseFrontmatter(markdown) {
  const match = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return {};
  const result = {};
  let currentListKey = null;
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, '');
    if (!line.trim()) continue;
    const listItem = line.match(/^\s+-\s+(.*)$/);
    if (listItem && currentListKey) {
      const value = listItem[1].trim().replace(/^['"]|['"]$/g, '');
      result[currentListKey].push(value);
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (kv) {
      const key = kv[1];
      const val = kv[2].trim();
      if (val === '') {
        result[key] = [];
        currentListKey = key;
      } else if (val.startsWith('[') && val.endsWith(']')) {
        result[key] = val
          .slice(1, -1)
          .split(',')
          .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
          .filter(Boolean);
        currentListKey = null;
      } else {
        result[key] = val.replace(/^['"]|['"]$/g, '');
        currentListKey = null;
      }
    }
  }
  return result;
}

/** Load master full-sweep triggers and feature watch definitions from disk. */
export function loadFeatureRegistry(rootDir = DEFAULT_ROOT) {
  const readmePath = resolve(rootDir, MAP_ROOT_REL, 'README.md');
  const featuresDir = resolve(rootDir, MAP_ROOT_REL, 'features');
  const readmeFm = existsSync(readmePath) ? parseFrontmatter(readFileSync(readmePath, 'utf8')) : {};
  const fullSweepTriggers = Array.isArray(readmeFm.full_sweep_triggers) ? readmeFm.full_sweep_triggers : [];

  const features = [];
  if (existsSync(featuresDir)) {
    for (const entry of readdirSync(featuresDir).sort()) {
      if (!entry.endsWith('.md')) continue;
      const fullPath = resolve(featuresDir, entry);
      const fm = parseFrontmatter(readFileSync(fullPath, 'utf8'));
      const name = typeof fm.feature === 'string' && fm.feature.trim() ? fm.feature.trim() : entry.replace(/\.md$/, '');
      const watches = Array.isArray(fm.watches) ? fm.watches : [];
      features.push({
        feature: name,
        file: normalizeRepoPath(relative(rootDir, fullPath), rootDir),
        watches,
        matchers: watches.map((g) => ({ glob: g, re: globToRegExp(g) })),
      });
    }
  }

  return {
    fullSweepTriggers: fullSweepTriggers.map((g) => ({ glob: g, re: globToRegExp(g) })),
    features,
  };
}

const UNIT_TEST_RE = /(?:^|\/)(?:__tests__|test)\/|\.test\.tsx?$|\/test-setup\.ts$/;
const GRAPH_EXCLUDE_RE = /(?:^|\/)(?:__tests__|test)\/|\.test\.tsx?$|\/test-setup\.ts$|\/host\/mock-host\.ts$/;
const SHELL_COMPOSITION_ROOTS = new Set([
  'packages/ui/src/app/Shell.tsx',
  'packages/ui/src/app/App.tsx',
  'packages/ui/src/index.ts',
]);

function walkSourceFiles(dir, rootDir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const full = resolve(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkSourceFiles(full, rootDir, out);
    } else if (/\.(?:tsx?|css)$/.test(name)) {
      const rel = normalizeRepoPath(relative(rootDir, full), rootDir);
      if (!GRAPH_EXCLUDE_RE.test(rel)) out.push(rel);
    }
  }
  return out;
}

/** Strip line and block comments while keeping string literals intact. */
function stripComments(source) {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i++;
      while (i < source.length) {
        const c = source[i];
        out += c;
        if (c === '\\') {
          if (i + 1 < source.length) out += source[++i];
        } else if (c === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** Extract relative and `@minipod/core` runtime import/re-export specifiers from TS/TSX source. */
function extractImportSpecifiers(source) {
  const cleaned = stripComments(source);
  const specifiers = new Set();

  const fromRe = /\b(import|export)\s+(?!type\b)[\s\S]*?\bfrom\s*['"](\.[^'"]+|@minipod\/core(?:\/[^'"]+)?)['"]/g;
  for (const m of cleaned.matchAll(fromRe)) {
    specifiers.add(m[2]);
  }
  const sideEffectRe = /\bimport\s*['"](\.[^'"]+)['"]/g;
  for (const m of cleaned.matchAll(sideEffectRe)) {
    specifiers.add(m[1]);
  }
  const dynamicRe = /\bimport\s*\(\s*['"](\.[^'"]+|@minipod\/core(?:\/[^'"]+)?)['"]\s*\)/g;
  for (const m of cleaned.matchAll(dynamicRe)) {
    specifiers.add(m[1]);
  }
  return [...specifiers];
}

function resolveImportTarget(importerRel, spec, allFilesSet) {
  if (spec === '@minipod/core') {
    return allFilesSet.has(CORE_INDEX_REL) ? CORE_INDEX_REL : undefined;
  }
  const rawBase = spec.startsWith('@minipod/core/')
    ? posix.normalize(posix.join(CORE_SRC_REL, spec.slice('@minipod/core/'.length)))
    : posix.normalize(posix.join(posix.dirname(importerRel), spec));
  const base = rawBase.replace(/\.js$/, '');
  const candidates = [rawBase, base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`];
  for (const c of candidates) {
    if (allFilesSet.has(c)) return c;
  }
  return undefined;
}

/**
 * Build a reverse import map: `targetFile -> Set<importerFile>` across
 * non-test TS/TSX/CSS files under `packages/core/src/` and `packages/ui/src/`.
 */
export function buildReverseImportGraph(rootDir = DEFAULT_ROOT) {
  const files = [
    ...walkSourceFiles(resolve(rootDir, CORE_SRC_REL), rootDir),
    ...walkSourceFiles(resolve(rootDir, UI_SRC_REL), rootDir),
  ];
  const allFilesSet = new Set(files);
  const reverseGraph = new Map();

  for (const file of files) {
    if (!/\.tsx?$/.test(file)) continue;
    const source = readFileSync(resolve(rootDir, file), 'utf8');
    for (const spec of extractImportSpecifiers(source)) {
      const target = resolveImportTarget(file, spec, allFilesSet);
      if (!target || target === file) continue;
      if (!reverseGraph.has(target)) reverseGraph.set(target, new Set());
      reverseGraph.get(target).add(file);
    }
  }
  return reverseGraph;
}

/** Read modified, staged, and untracked files from git. */
export function getGitChangedFiles(rootDir = DEFAULT_ROOT) {
  const out = new Set();
  const runGit = (args) => {
    try {
      const text = execFileSync('git', args, { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      for (const line of text.split(/\r?\n/)) {
        const norm = normalizeRepoPath(line, rootDir);
        if (norm) out.add(norm);
      }
    } catch {
      // Ignore if git HEAD is unavailable.
    }
  };
  runGit(['diff', '--name-only', 'HEAD']);
  runGit(['diff', '--cached', '--name-only']);
  runGit(['ls-files', '--others', '--exclude-standard']);
  return [...out].sort();
}

/**
 * Select features impacted by `files` (defaults to current git diff).
 */
export function selectFeatures({ rootDir = DEFAULT_ROOT, files } = {}) {
  const registry = loadFeatureRegistry(rootDir);
  const changedFiles = (files ? files.map((f) => normalizeRepoPath(f, rootDir)) : getGitChangedFiles(rootDir))
    .filter(Boolean)
    .filter((f, idx, arr) => arr.indexOf(f) === idx)
    .sort();

  const allFeatureNames = registry.features.map((f) => f.feature);
  const matchedBy = {};
  const addMatch = (feature, reason) => {
    if (!matchedBy[feature]) matchedBy[feature] = [];
    if (!matchedBy[feature].includes(reason)) matchedBy[feature].push(reason);
  };

  // 1. Check direct full-sweep triggers first (skipping unit-test files).
  const fullSweepReasons = [];
  for (const file of changedFiles) {
    if (UNIT_TEST_RE.test(file)) continue;
    for (const trig of registry.fullSweepTriggers) {
      if (trig.re.test(file)) {
        fullSweepReasons.push(`full_sweep:${file} (${trig.glob})`);
        break;
      }
    }
  }
  if (fullSweepReasons.length > 0) {
    for (const feature of allFeatureNames) {
      for (const reason of fullSweepReasons) addMatch(feature, reason);
    }
    return {
      mode: 'full',
      features: allFeatureNames,
      matchedBy,
      changedFiles,
    };
  }

  // Helper: feature names whose `watches:` globs match `file`.
  const directFeaturesFor = (file) => {
    const hits = [];
    for (const entry of registry.features) {
      const hit = entry.matchers.find((m) => m.re.test(file));
      if (hit) hits.push({ feature: entry.feature, glob: hit.glob });
    }
    return hits;
  };

  // 2. Direct watch matches + reverse import graph traversal under `packages/{core,ui}/src/`.
  const graphSeeds = changedFiles.filter(
    (f) => (f.startsWith(`${UI_SRC_REL}/`) || f.startsWith(`${CORE_SRC_REL}/`)) && !GRAPH_EXCLUDE_RE.test(f),
  );
  const reverseGraph = graphSeeds.length > 0 ? buildReverseImportGraph(rootDir) : new Map();

  for (const file of changedFiles) {
    if (UNIT_TEST_RE.test(file)) continue;
    for (const hit of directFeaturesFor(file)) {
      addMatch(hit.feature, `watch:${file} (${hit.glob})`);
    }
  }

  for (const seed of graphSeeds) {
    const visited = new Set([seed]);
    const queue = [{ file: seed, path: [seed] }];

    while (queue.length > 0) {
      const cur = queue.shift();
      const importers = reverseGraph.get(cur.file);
      if (!importers) continue;

      const curIsFeatureFile = cur.file.startsWith(`${UI_SRC_REL}/features/`);

      for (const importer of [...importers].sort()) {
        if (visited.has(importer)) continue;
        if (curIsFeatureFile && SHELL_COMPOSITION_ROOTS.has(importer)) continue;
        if (importer === `${UI_SRC_REL}/index.ts`) continue;

        visited.add(importer);
        const nextPath = [...cur.path, importer];
        const hits = directFeaturesFor(importer);
        for (const hit of hits) {
          addMatch(hit.feature, `import:${nextPath.join(' -> ')}`);
        }

        if (!SHELL_COMPOSITION_ROOTS.has(importer)) {
          queue.push({ file: importer, path: nextPath });
        }
      }
    }
  }

  const features = allFeatureNames.filter((f) => matchedBy[f] && matchedBy[f].length > 0);
  const mode = features.length === 0 ? 'none' : 'scoped';

  return { mode, features, matchedBy, changedFiles };
}

function parseArgs(argv) {
  const files = [];
  let explicitFiles = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--files') {
      explicitFiles = true;
      const next = argv[++i] ?? '';
      for (const part of next.split(',')) {
        if (part.trim()) files.push(part.trim());
      }
    } else if (arg.startsWith('--files=')) {
      explicitFiles = true;
      for (const part of arg.slice('--files='.length).split(',')) {
        if (part.trim()) files.push(part.trim());
      }
    }
  }
  return explicitFiles ? { files } : {};
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  const result = selectFeatures(opts);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
