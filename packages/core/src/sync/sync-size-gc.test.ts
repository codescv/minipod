import { describe, expect, it } from 'vitest';
import type {
  ApplyDecisions,
  CloudFileProvider,
  DeviceId,
  EpisodeKey,
  FeedKey,
  HttpClient,
  HttpRequest,
  HttpResponse,
  LocalSyncSnapshot,
  ProgressRestamp,
  ReadResult,
  SyncDocument,
  SyncEntityMaps,
  SyncProgress,
  SyncQueueEntry,
  SyncState,
  SyncStore,
  SyncSubscription,
  WriteResult,
} from '../types';
import { SYNC_FILE_NAME } from '../types';
import { MiniPodError } from '../errors';
import { decodeBase64, encodeBase64 } from '../util/base64';
import { gzipCompress, gzipDecompress, isGzipBytes, MAX_DECOMPRESSED_SYNC_BYTES } from '../util/gzip';
import {
  canonicalizeValue,
  createEmptySyncDocument,
  entityMapsEqual,
  GitHubGistProvider,
  GoogleDriveProvider,
  gcSyncDocument,
  HybridLogicalClock,
  isValidTimelineCutoff,
  mergeSyncDocuments,
  normalizeSyncProgress,
  parseSyncDocument,
  parseSyncDocumentBytes,
  serializeSyncDocument,
  serializeSyncDocumentBytes,
  stringifySyncDocument,
  SyncEngine,
  WEBDAV_READ_ACCEPT,
  WebDavProvider,
} from './index';

const enc = new TextEncoder();
const dec = new TextDecoder();

function makeResp(status: number, body: string | Uint8Array, headers?: Record<string, string>): HttpResponse {
  const bytes = typeof body === 'string' ? enc.encode(body) : body;
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) lower[k.toLowerCase()] = v;
  return {
    status,
    headers: lower,
    finalUrl: 'https://example.com',
    chain: [],
    bytes: async () => bytes,
    text: async () => dec.decode(bytes),
  };
}

/** Deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hex(r: () => number, len: number): string {
  let s = '';
  for (let i = 0; i < len; i++) s += Math.floor(r() * 16).toString(16);
  return s;
}

/**
 * A realistic multi-device document: 40 subscriptions, 20 queue entries with stubs, and
 * `progressCount` progress entries (~92% PLAYED) in the FAT shape pre-optimization stores emitted
 * (identity + durationMs on every entry, `playedAt: null` on non-PLAYED).
 */
function buildRealisticFatDoc(progressCount: number, seed = 42): SyncDocument {
  const r = rng(seed);
  const devices = ['d_' + hex(r, 32), 'd_' + hex(r, 32), 'd_' + hex(r, 32)];
  const base = 1_760_000_000_000;
  const feeds: string[] = [];
  const subscriptions: Record<string, SyncSubscription> = {};
  for (let i = 0; i < 40; i++) {
    const fk = 'f_' + hex(r, 40);
    feeds.push(fk);
    subscriptions[fk] = {
      url: `https://feeds.example${i}.com/podcast/${hex(r, 8)}/rss.xml`,
      movedTo: null,
      title: `Podcast Number ${i} — Long Form Conversations`,
      imageUrl: `https://cdn.example${i}.com/artwork/${hex(r, 16)}/3000x3000.jpg`,
      updatedAt: base + Math.floor(r() * 1e9),
      deleted: false,
      deviceId: devices[i % 3]!,
    };
  }
  const queue: Record<string, SyncQueueEntry> = {};
  for (let i = 0; i < 20; i++) {
    const ek = 'e_' + hex(r, 40);
    const fk = feeds[i % feeds.length]!;
    queue[ek] = {
      feedKey: fk,
      pos: 'a' + i.toString(36),
      addedAt: base + i,
      updatedAt: base + 1e9 + i,
      removed: false,
      deviceId: devices[i % 3]!,
      stub: {
        identity: `https://feeds.example.com/episodes/${hex(r, 12)}`,
        title: `Episode ${i}: A Fairly Long Episode Title`,
        feedUrl: subscriptions[fk]!.url,
        enclosureUrl: `https://media.example.com/${hex(r, 20)}.mp3`,
        enclosureMime: 'audio/mpeg',
        durationMs: 3_600_000,
        pubDate: base - i * 86_400_000,
      },
    };
  }
  const progress: Record<string, SyncProgress> = {};
  for (let i = 0; i < progressCount; i++) {
    const ek = 'e_' + hex(r, 40);
    const fk = feeds[Math.floor(r() * feeds.length)]!;
    const updatedAt = base + Math.floor(r() * 2e9);
    const durationMs = 600_000 + Math.floor(r() * 7_200_000);
    const identity = `${['https://feeds.example.com/guid/', 'tag:podcast.example.org,2024:episode/', 'urn:uuid:'][i % 3]}${hex(r, 32)}`;
    const deviceId = devices[i % 3]!;
    if (i % 13 === 0) {
      progress[ek] = {
        feedKey: fk,
        identity,
        positionMs: Math.floor(r() * durationMs),
        durationMs,
        state: 'IN_PROGRESS',
        playedAt: null,
        updatedAt,
        deviceId,
      };
    } else {
      progress[ek] = {
        feedKey: fk,
        identity,
        positionMs: i % 4 === 0 ? durationMs : 0,
        durationMs,
        state: 'PLAYED',
        playedAt: updatedAt,
        updatedAt,
        deviceId,
      };
    }
  }
  return {
    ...createEmptySyncDocument(devices[0]!, base + 3e9),
    rev: 1234,
    hlcMax: base + 3e9,
    devices: {
      [devices[0]!]: { name: 'Pixel 9 Pro', app: 'minipod/0.1.37', lastSeenAt: base + 3e9 },
      [devices[1]!]: { name: 'MacBook-Pro.local', app: 'minipod/0.1.37', lastSeenAt: base + 3e9 },
      [devices[2]!]: { name: 'Galaxy Tab', app: 'minipod/0.1.36', lastSeenAt: base + 3e9 },
    },
    subscriptions: { floor: 0, items: subscriptions },
    queue: { floor: 0, items: queue },
    progress: { floor: 0, items: progress },
  };
}

/** Byte-exact replica of the pre-optimization serializer (pretty-printed, fat progress entries). */
function legacyStringify(doc: SyncDocument): string {
  const ordered = {
    schema: doc.schema,
    schemaVersion: doc.schemaVersion,
    rev: doc.rev,
    writtenAt: doc.writtenAt,
    writtenBy: doc.writtenBy,
    hlcMax: doc.hlcMax,
    devices: canonicalizeValue(doc.devices),
    subscriptions: { floor: doc.subscriptions.floor, items: canonicalizeValue(doc.subscriptions.items) },
    queue: { floor: doc.queue.floor, items: canonicalizeValue(doc.queue.items) },
    progress: { floor: doc.progress.floor, items: canonicalizeValue(doc.progress.items) },
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

describe('sync payload size: compact JSON + transparent gzip', () => {
  it('stringifies compact canonical JSON with deterministic key order', () => {
    const doc = buildRealisticFatDoc(20);
    const text = stringifySyncDocument(doc);
    expect(text).not.toContain('\n');
    expect(text).not.toMatch(/": /);
    expect(text.startsWith('{"schema":"minipod-sync","schemaVersion":1,"rev":1234,')).toBe(true);
    // Key-order independence: shuffled insertion order serializes identically.
    const shuffled: SyncDocument = {
      ...doc,
      progress: {
        floor: doc.progress.floor,
        items: Object.fromEntries(Object.entries(doc.progress.items).reverse()),
      },
    };
    expect(stringifySyncDocument(shuffled)).toBe(text);
    expect(parseSyncDocument(text)).toEqual(parseSyncDocument(stringifySyncDocument(parseSyncDocument(text))));
  });

  it('gzips via serializeSyncDocumentBytes and parses gzip, compact and legacy pretty JSON transparently', async () => {
    const doc = buildRealisticFatDoc(300);
    const gz = await serializeSyncDocumentBytes(doc);
    expect(isGzipBytes(gz)).toBe(true);
    const plain = await serializeSyncDocumentBytes(doc, { compress: false });
    expect(isGzipBytes(plain)).toBe(false);
    expect(dec.decode(plain)).toBe(stringifySyncDocument(doc));
    expect(gz.byteLength).toBeLessThan(plain.byteLength);

    const fromGz = await parseSyncDocumentBytes(gz);
    const fromPlain = await parseSyncDocumentBytes(plain);
    const fromLegacy = await parseSyncDocumentBytes(enc.encode(legacyStringify(doc)));
    expect(fromGz).toEqual(fromPlain);
    expect(fromLegacy).toEqual(fromPlain);
    expect(parseSyncDocument(plain)).toEqual(fromPlain);
    expect(entityMapsEqual(fromLegacy, doc)).toBe(true);
  });

  it('falls back to plain JSON when CompressionStream is unavailable or gzip fails', async () => {
    const doc = buildRealisticFatDoc(50);
    const g = globalThis as { CompressionStream?: unknown };
    const saved = g.CompressionStream;
    try {
      g.CompressionStream = undefined;
      const bytes = await serializeSyncDocumentBytes(doc);
      expect(isGzipBytes(bytes)).toBe(false);
      expect(dec.decode(bytes)).toBe(stringifySyncDocument(doc));
      g.CompressionStream = class {
        constructor() {
          throw new Error('boom');
        }
      };
      const bytes2 = await serializeSyncDocumentBytes(doc);
      expect(isGzipBytes(bytes2)).toBe(false);
    } finally {
      g.CompressionStream = saved;
    }
  });

  it('rejects gzip bombs above MAX_DECOMPRESSED_SYNC_BYTES with sync-schema (and garbage gzip)', async () => {
    expect(MAX_DECOMPRESSED_SYNC_BYTES).toBe(32 * 1024 * 1024);
    // 40 MiB of spaces compresses to ~40 KiB.
    const bomb = await gzipCompress(new Uint8Array(40 * 1024 * 1024).fill(0x20));
    expect(bomb.byteLength).toBeLessThan(200 * 1024);
    const err = await parseSyncDocumentBytes(bomb).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MiniPodError);
    expect((err as MiniPodError).code).toBe('sync-schema');
    expect((err as MiniPodError).message).toMatch(/exceeds/);
    expect((err as MiniPodError).details?.['newerSchemaVersion']).toBeUndefined();

    // Explicit small ceiling
    const small = await gzipCompress(new Uint8Array(10_000).fill(0x41));
    await expect(gzipDecompress(small, 1000)).rejects.toMatchObject({ code: 'sync-schema' });
    expect((await gzipDecompress(small, 10_000)).byteLength).toBe(10_000);

    // Truncated / corrupt gzip -> sync-schema
    const good = await serializeSyncDocumentBytes(buildRealisticFatDoc(50));
    await expect(parseSyncDocumentBytes(good.slice(0, 30))).rejects.toMatchObject({ code: 'sync-schema' });
  });

  it('treats gzip on a runtime without DecompressionStream as read-only newer-schema (never archived as corrupt)', async () => {
    const gz = await serializeSyncDocumentBytes(buildRealisticFatDoc(50));
    const g = globalThis as { DecompressionStream?: unknown };
    const saved = g.DecompressionStream;
    try {
      g.DecompressionStream = undefined;
      const err = (await parseSyncDocumentBytes(gz).catch((e: unknown) => e)) as MiniPodError;
      expect(err.code).toBe('sync-schema');
      expect(err.details?.['newerSchemaVersion']).toBe(true);
    } finally {
      g.DecompressionStream = saved;
    }
  });

  it('BENCHMARK: realistic 1,300-entry progress doc shrinks by >= 90% (legacy pretty+fat vs compact+slim+gzip)', async () => {
    const doc = buildRealisticFatDoc(1300);
    const legacyBytes = enc.encode(legacyStringify(doc)).byteLength;
    const compactFat = enc.encode(JSON.stringify(JSON.parse(legacyStringify(doc)))).byteLength;
    const compactSlim = serializeSyncDocument(doc).byteLength;
    const legacyGz = (await gzipCompress(enc.encode(legacyStringify(doc)))).byteLength;
    const finalBytes = (await serializeSyncDocumentBytes(doc)).byteLength;
    const pct = (n: number) => `${((1 - n / legacyBytes) * 100).toFixed(1)}%`;
    // eslint-disable-next-line no-console
    console.log(
      `[sync-size benchmark] 1,300 progress entries (+40 subs, 20 queue):\n` +
        `  before (pretty JSON, fat entries)      : ${legacyBytes} B\n` +
        `  compact JSON, fat entries              : ${compactFat} B (-${pct(compactFat)})\n` +
        `  compact JSON, slim PLAYED              : ${compactSlim} B (-${pct(compactSlim)})\n` +
        `  legacy pretty JSON gzipped (reference) : ${legacyGz} B (-${pct(legacyGz)})\n` +
        `  after (compact + slim + gzip)          : ${finalBytes} B (-${pct(finalBytes)})`,
    );
    expect(compactFat).toBeLessThan(legacyBytes);
    expect(compactSlim).toBeLessThan(compactFat * 0.75);
    expect(finalBytes).toBeLessThan(legacyBytes * 0.1);
    expect(finalBytes).toBeLessThan(legacyGz);
  });
});

describe('slim PLAYED progress entries', () => {
  const fatPlayed: SyncProgress = {
    feedKey: 'f_1',
    identity: 'guid-1',
    positionMs: 0,
    durationMs: 1_800_000,
    state: 'PLAYED',
    playedAt: 5_000,
    updatedAt: 5_000,
    deviceId: 'd_a',
  };
  const fatInProgress: SyncProgress = {
    feedKey: 'f_1',
    identity: 'guid-2',
    positionMs: 42_000,
    durationMs: 1_800_000,
    state: 'IN_PROGRESS',
    playedAt: null,
    updatedAt: 6_000,
    deviceId: 'd_a',
  };

  it('normalizes PLAYED (drops identity/durationMs, numeric playedAt) and non-PLAYED (drops playedAt:null)', () => {
    expect(normalizeSyncProgress(fatPlayed)).toEqual({
      feedKey: 'f_1',
      positionMs: 0,
      state: 'PLAYED',
      playedAt: 5_000,
      updatedAt: 5_000,
      deviceId: 'd_a',
    });
    expect(normalizeSyncProgress({ ...fatPlayed, playedAt: null })).toMatchObject({ playedAt: 5_000 });
    const { playedAt: _p, ...noPlayedAt } = fatPlayed;
    expect(normalizeSyncProgress(noPlayedAt)).toMatchObject({ playedAt: 5_000 });
    expect(normalizeSyncProgress(fatInProgress)).toEqual({
      feedKey: 'f_1',
      identity: 'guid-2',
      positionMs: 42_000,
      durationMs: 1_800_000,
      state: 'IN_PROGRESS',
      updatedAt: 6_000,
      deviceId: 'd_a',
    });
    // Idempotent and identity-preserving when already canonical
    const n = normalizeSyncProgress(fatPlayed);
    expect(normalizeSyncProgress(n)).toBe(n);
  });

  it('wire omits identity/durationMs/positionMs:0/playedAt===updatedAt on PLAYED, and round-trips losslessly', async () => {
    const doc: SyncDocument = {
      ...createEmptySyncDocument('d_a', 10_000),
      progress: {
        floor: 0,
        items: {
          e_p: fatPlayed,
          e_p_pos: { ...fatPlayed, positionMs: 1_800_000, playedAt: 4_000 },
          e_i: fatInProgress,
        },
      },
    };
    const wire = JSON.parse(stringifySyncDocument(doc)) as {
      progress: { items: Record<string, Record<string, unknown>> };
    };
    expect(wire.progress.items['e_p']).toEqual({ deviceId: 'd_a', feedKey: 'f_1', state: 'PLAYED', updatedAt: 5_000 });
    expect(wire.progress.items['e_p_pos']).toEqual({
      deviceId: 'd_a',
      feedKey: 'f_1',
      state: 'PLAYED',
      updatedAt: 5_000,
      positionMs: 1_800_000,
      playedAt: 4_000,
    });
    expect(wire.progress.items['e_i']).not.toHaveProperty('playedAt');
    expect(wire.progress.items['e_i']).toMatchObject({ identity: 'guid-2', durationMs: 1_800_000 });

    const parsed = await parseSyncDocumentBytes(await serializeSyncDocumentBytes(doc));
    expect(parsed.progress.items['e_p']).toEqual(normalizeSyncProgress(fatPlayed));
    expect(parsed.progress.items['e_p_pos']).toMatchObject({ positionMs: 1_800_000, playedAt: 4_000 });
    expect(entityMapsEqual(parsed, doc)).toBe(true);
    // Re-serializing a parsed doc is byte-stable (no drift between devices)
    expect(stringifySyncDocument(parsed)).toBe(stringifySyncDocument(doc));
  });

  it('PLAYED entries without positionMs parse to 0, but non-PLAYED still require positionMs', () => {
    const base = createEmptySyncDocument('d_a', 1);
    const ok = parseSyncDocument(
      JSON.stringify({
        ...base,
        progress: { floor: 0, items: { e_1: { feedKey: 'f', state: 'PLAYED', updatedAt: 7, deviceId: 'd' } } },
      }),
    );
    expect(ok.progress.items['e_1']).toEqual({ feedKey: 'f', positionMs: 0, state: 'PLAYED', playedAt: 7, updatedAt: 7, deviceId: 'd' });
    expect(() =>
      parseSyncDocument(
        JSON.stringify({
          ...base,
          progress: { floor: 0, items: { e_1: { feedKey: 'f', state: 'IN_PROGRESS', updatedAt: 7, deviceId: 'd' } } },
        }),
      ),
    ).toThrowError(/positionMs/);
  });

  it('fat local vs slim remote compare equal: merge + entityMapsEqual never ping-pong', () => {
    const local: SyncDocument = {
      ...createEmptySyncDocument('d_a', 1),
      progress: { floor: 0, items: { e_p: normalizeSyncProgress(fatPlayed), e_i: normalizeSyncProgress(fatInProgress) } },
    };
    const remote = parseSyncDocument(stringifySyncDocument({
      ...createEmptySyncDocument('d_b', 2),
      progress: { floor: 0, items: { e_p: fatPlayed, e_i: fatInProgress } },
    }));
    const merged = mergeSyncDocuments(local, remote);
    expect(entityMapsEqual(merged, remote)).toBe(true);
    // Even an un-normalized fat entry compares equal to its slim form
    expect(entityMapsEqual({ ...local, progress: { floor: 0, items: { e_p: fatPlayed, e_i: fatInProgress } } }, remote)).toBe(true);
  });
});

describe('timelineCutoffMs monotone-max CRDT watermark', () => {
  const mk = (cutoff: number | undefined, id: string, extra?: Partial<SyncDocument>): SyncDocument => ({
    ...createEmptySyncDocument(id, 100),
    ...(cutoff !== undefined ? { timelineCutoffMs: cutoff } : {}),
    ...extra,
  });

  it('obeys commutativity, associativity and idempotence across random replicas', () => {
    const r = rng(7);
    for (let trial = 0; trial < 50; trial++) {
      const docs = [0, 1, 2].map((i) => {
        const roll = r();
        const cutoff = roll < 0.25 ? undefined : roll < 0.4 ? 0 : Math.floor(r() * 1e12);
        return mk(cutoff, `d_${i}`);
      });
      const [a, b, c] = docs as [SyncDocument, SyncDocument, SyncDocument];
      const ab = mergeSyncDocuments(a, b);
      expect(stringifySyncDocument(ab)).toBe(stringifySyncDocument(mergeSyncDocuments(b, a)));
      expect(stringifySyncDocument(mergeSyncDocuments(ab, c))).toBe(
        stringifySyncDocument(mergeSyncDocuments(a, mergeSyncDocuments(b, c))),
      );
      expect(stringifySyncDocument(mergeSyncDocuments(a, a))).toBe(stringifySyncDocument(a));
      expect(mergeSyncDocuments(ab, c).timelineCutoffMs ?? 0).toBe(
        Math.max(a.timelineCutoffMs ?? 0, b.timelineCutoffMs ?? 0, c.timelineCutoffMs ?? 0),
      );
    }
  });

  it('is optional on parse, omitted on serialize when 0/undefined, included in entityMapsEqual, excluded from hlcMax', () => {
    expect(stringifySyncDocument(mk(undefined, 'd'))).not.toContain('timelineCutoffMs');
    expect(stringifySyncDocument(mk(0, 'd'))).not.toContain('timelineCutoffMs');
    const withCutoff = mk(1_900_000_000_000, 'd');
    expect(parseSyncDocument(stringifySyncDocument(withCutoff)).timelineCutoffMs).toBe(1_900_000_000_000);
    expect(parseSyncDocument(stringifySyncDocument(mk(0, 'd')))).not.toHaveProperty('timelineCutoffMs');
    // Lenient forward-compat: invalid encodings are ignored rather than fatal
    const bad = JSON.parse(stringifySyncDocument(mk(undefined, 'd'))) as Record<string, unknown>;
    bad['timelineCutoffMs'] = 'soon';
    expect(parseSyncDocument(JSON.stringify(bad))).not.toHaveProperty('timelineCutoffMs');
    expect(parseSyncDocument(JSON.stringify(bad)).schemaVersion).toBe(1);

    expect(entityMapsEqual(mk(5, 'a'), mk(5, 'b'))).toBe(true);
    expect(entityMapsEqual(mk(0, 'a'), mk(undefined, 'b'))).toBe(true);
    expect(entityMapsEqual(mk(5, 'a'), mk(6, 'b'))).toBe(false);
    expect(mergeSyncDocuments(withCutoff, mk(undefined, 'x')).hlcMax).toBe(0);
  });
});

describe('writer-side progress GC: head-of-line unblock + floor + 1 bump', () => {
  const now = 1_900_000_000_000;
  function docWith(items: Record<string, SyncProgress>, floor = 0): SyncDocument {
    return { ...createEmptySyncDocument('d_w', now), progress: { floor, items } };
  }
  const played = (ts: number, dev = 'd_w'): SyncProgress => ({ feedKey: 'f', positionMs: 0, state: 'PLAYED', playedAt: ts, updatedAt: ts, deviceId: dev });

  it('evicts oldest PLAYED past an ancient IN_PROGRESS, respects buckets, and keeps the strict prefix invariant', () => {
    const items: Record<string, SyncProgress> = {
      e_ancient: { feedKey: 'f', positionMs: 99, state: 'IN_PROGRESS', updatedAt: 10, deviceId: 'd_x' },
      e_new: { feedKey: 'f', positionMs: 0, state: 'NEW', updatedAt: 20, deviceId: 'd_x' },
      e_recent_ip: { feedKey: 'f', positionMs: 5, state: 'IN_PROGRESS', updatedAt: 5_000, deviceId: 'd_x' },
    };
    for (let i = 0; i < 100; i++) items[`e_p${String(i).padStart(3, '0')}`] = played(1_000 + Math.floor(i / 2)); // buckets of 2
    const doc = docWith(items);
    const gced = gcSyncDocument(doc, { nowMs: now, writerDeviceId: 'd_w', maxProgressEntries: 50 });
    const floor = gced.progress.floor;
    // 103 entries, cap 50 -> excess 53; bucket of 2 at boundary -> 52 evicted
    expect(Object.keys(gced.progress.items)).toHaveLength(51);
    expect(floor).toBe(1_025);
    for (const [k, p] of Object.entries(doc.progress.items)) {
      const kept = gced.progress.items[k];
      if (!kept) {
        expect(p.state).toBe('PLAYED');
        expect(p.updatedAt).toBeLessThanOrEqual(floor);
      } else if (kept.state === 'PLAYED') {
        expect(kept.updatedAt).toBeGreaterThan(floor);
      }
    }
    expect(gced.progress.items['e_ancient']).toEqual({ ...items['e_ancient'], updatedAt: floor + 1 });
    expect(gced.progress.items['e_new']).toEqual({ ...items['e_new'], updatedAt: floor + 1 });
    expect(gced.progress.items['e_recent_ip']).toEqual(items['e_recent_ip']);
    for (const p of Object.values(gced.progress.items)) {
      expect(p.updatedAt).toBeGreaterThan(floor);
    }
    expect(gced.hlcMax).toBeGreaterThanOrEqual(floor + 1);
    // Idempotent
    expect(gcSyncDocument(gced, { nowMs: now, writerDeviceId: 'd_w', maxProgressEntries: 50 })).toEqual(gced);
  });

  it('a reader lacking the bumped entry keeps it; a concurrent newer offline edit still wins LWW', () => {
    const items: Record<string, SyncProgress> = {
      e_ancient: { feedKey: 'f', positionMs: 99, state: 'IN_PROGRESS', updatedAt: 10, deviceId: 'd_x' },
    };
    for (let i = 0; i < 10; i++) items[`e_p${i}`] = played(1_000 + i);
    const gced = gcSyncDocument(docWith(items), { nowMs: now, writerDeviceId: 'd_w', maxProgressEntries: 5 });
    const floor = gced.progress.floor;
    expect(gced.progress.items['e_ancient']!.updatedAt).toBe(floor + 1);

    // Reader that never had e_ancient and already adopted the new floor: floor rule keeps it (strictly above floor)
    const reader = docWith({}, floor);
    expect(mergeSyncDocuments(reader, gced).progress.items['e_ancient']).toBeDefined();

    // Device B edited e_ancient offline AFTER the floor timestamp: B's edit wins over the bump
    const bEdit: SyncProgress = { feedKey: 'f', positionMs: 777, state: 'IN_PROGRESS', updatedAt: floor + 50, deviceId: 'd_b' };
    const deviceB = docWith({ e_ancient: bEdit }, 0);
    expect(mergeSyncDocuments(gced, deviceB).progress.items['e_ancient']).toEqual(bEdit);
    expect(mergeSyncDocuments(deviceB, gced).progress.items['e_ancient']).toEqual(bEdit);
  });

  it('caps at PROGRESS_MAX_ENTRIES (5,000) by default', () => {
    const items: Record<string, SyncProgress> = {};
    for (let i = 0; i < 5_010; i++) items[`e_${String(i).padStart(5, '0')}`] = played(10_000 + i);
    const gced = gcSyncDocument(docWith(items), { nowMs: now, writerDeviceId: 'd_w' });
    expect(Object.keys(gced.progress.items)).toHaveLength(5_000);
    expect(gced.progress.floor).toBe(10_009);
  });
});

// ---------------------------------------------------------------------------
// SyncEngine integration: gzip upload, timeline cutoff, GC restamp persistence + 304 consistency
// ---------------------------------------------------------------------------

class MemStore implements SyncStore {
  state: SyncState;
  subs = new Map<FeedKey, { item: SyncSubscription; dirty: boolean }>();
  queue = new Map<EpisodeKey, { item: SyncQueueEntry; dirty: boolean }>();
  progress = new Map<EpisodeKey, { item: SyncProgress; dirty: boolean }>();
  cutoff = 0;
  cutoffDirty = false;
  restampCalls: ProgressRestamp[][] = [];
  supportsRestamp = true;

  constructor(deviceId: DeviceId) {
    this.state = {
      deviceId,
      deviceName: deviceId,
      remoteEtag: null,
      remoteFileId: null,
      remoteRev: 0,
      floors: { subscriptions: 0, queue: 0, progress: 0 },
      hlcLast: 0,
    };
  }
  async getSyncState(): Promise<SyncState> {
    return this.state;
  }
  async setSyncState(patch: Partial<SyncState>): Promise<void> {
    const merged = { ...this.state, ...patch } as Record<string, unknown>;
    for (const k of ['lastError', 'lastPullAt', 'lastPushAt'] as const) {
      if (k in patch && patch[k] === undefined) delete merged[k];
    }
    this.state = merged as unknown as SyncState;
  }
  async loadLocalDoc(): Promise<LocalSyncSnapshot> {
    const pick = <T,>(m: Map<string, { item: T; dirty: boolean }>) => {
      const items: Record<string, T> = {};
      const dirty = new Set<string>();
      for (const [k, v] of m) {
        items[k] = v.item;
        if (v.dirty) dirty.add(k);
      }
      return { items, dirty };
    };
    const s = pick(this.subs);
    const q = pick(this.queue);
    const p = pick(this.progress);
    return {
      maps: {
        subscriptions: { floor: this.state.floors.subscriptions, items: s.items },
        queue: { floor: this.state.floors.queue, items: q.items },
        progress: { floor: this.state.floors.progress, items: p.items },
        ...(this.cutoff > 0 ? { timelineCutoffMs: this.cutoff } : {}),
      },
      device: { name: this.state.deviceName, app: 'test/1', lastSeenAt: 1 },
      dirty: {
        subscriptions: s.dirty,
        queue: q.dirty,
        progress: p.dirty,
        ...(this.cutoffDirty ? { timelineCutoff: true } : {}),
      },
    };
  }
  async restampDirtyBelowFloor(): Promise<void> {}
  async applyMerged(merged: SyncDocument): Promise<ApplyDecisions> {
    for (const [k, v] of [...this.progress]) if (!merged.progress.items[k] && !v.dirty) this.progress.delete(k);
    for (const [k, w] of Object.entries(merged.progress.items)) {
      const prev = this.progress.get(k);
      if (prev && prev.dirty && prev.item.updatedAt > w.updatedAt) continue;
      this.progress.set(k, { item: w, dirty: Boolean(prev?.dirty && prev.item.updatedAt === w.updatedAt) });
    }
    for (const [k, w] of Object.entries(merged.subscriptions.items)) {
      const prev = this.subs.get(k);
      if (prev && prev.dirty && prev.item.updatedAt > w.updatedAt) continue;
      this.subs.set(k, { item: w, dirty: Boolean(prev?.dirty && prev.item.updatedAt === w.updatedAt) });
    }
    let advanced: number | undefined;
    if ((merged.timelineCutoffMs ?? 0) > this.cutoff) {
      this.cutoff = merged.timelineCutoffMs!;
      advanced = this.cutoff;
    }
    this.state = {
      ...this.state,
      floors: {
        subscriptions: Math.max(this.state.floors.subscriptions, merged.subscriptions.floor),
        queue: Math.max(this.state.floors.queue, merged.queue.floor),
        progress: Math.max(this.state.floors.progress, merged.progress.floor),
      },
    };
    return {
      resumeHints: [],
      feedsToRefresh: [],
      changed: { subscriptions: false, queue: false, progress: false, ...(advanced !== undefined ? { timelineCutoffMs: advanced } : {}) },
    };
  }
  async markClean(pushed: SyncEntityMaps): Promise<void> {
    for (const [k, v] of this.progress) {
      if (pushed.progress.items[k]?.updatedAt === v.item.updatedAt) this.progress.set(k, { item: v.item, dirty: false });
    }
    for (const [k, v] of this.subs) {
      if (pushed.subscriptions.items[k]?.updatedAt === v.item.updatedAt) this.subs.set(k, { item: v.item, dirty: false });
    }
    if (this.cutoffDirty && this.cutoff <= (pushed.timelineCutoffMs ?? 0)) this.cutoffDirty = false;
  }
  async purgeBelowFloors(floors: SyncState['floors']): Promise<void> {
    for (const [k, v] of this.progress) {
      if (!v.dirty && v.item.state === 'PLAYED' && v.item.updatedAt <= floors.progress) this.progress.delete(k);
    }
  }
  applyProgressRestamps?: (restamps: readonly ProgressRestamp[]) => Promise<void> = async (restamps) => {
    this.restampCalls.push([...restamps]);
    for (const r of restamps) {
      const cur = this.progress.get(r.episodeKey);
      if (cur && cur.item.state !== 'PLAYED' && cur.item.updatedAt === r.fromUpdatedAt) {
        this.progress.set(r.episodeKey, { item: { ...cur.item, updatedAt: r.toUpdatedAt }, dirty: cur.dirty });
      }
    }
  };
}

class MemProvider implements CloudFileProvider {
  readonly id = 'webdav' as const;
  readonly supportsNativeConditionalWrite = true;
  readonly supportsCheapHead = true;
  bytes: Uint8Array | null = null;
  etag = 0;
  writes: Uint8Array[] = [];
  async probe() {
    return { ok: true, exists: this.bytes !== null, etag: this.bytes ? String(this.etag) : null };
  }
  async head() {
    return this.bytes ? String(this.etag) : null;
  }
  async read(ifNoneMatch: string | null): Promise<ReadResult> {
    if (!this.bytes) return { kind: 'missing' };
    if (ifNoneMatch !== null && ifNoneMatch === String(this.etag)) return { kind: 'not-modified', etag: String(this.etag) };
    return { kind: 'blob', bytes: this.bytes, etag: String(this.etag) };
  }
  async write(bytes: Uint8Array, ifMatch: string | null): Promise<WriteResult> {
    const cur = this.bytes ? String(this.etag) : null;
    if (cur !== ifMatch) return { kind: 'conflict' };
    this.bytes = bytes;
    this.etag += 1;
    this.writes.push(bytes);
    return { kind: 'ok', newEtag: String(this.etag) };
  }
}

describe('SyncEngine integration', () => {
  it('uploads gzip, propagates timelineCutoffMs between devices, and never ping-pongs', async () => {
    let now = 1_900_000_000_000;
    const provider = new MemProvider();
    const a = new MemStore('d_a');
    const b = new MemStore('d_b');
    const mkEngine = (store: MemStore) =>
      new SyncEngine({ store, provider, hlc: new HybridLogicalClock(0, () => now), backgroundSync: true, now: () => now });
    const engA = mkEngine(a);
    const engB = mkEngine(b);
    a.progress.set('e_1', {
      item: { feedKey: 'f_1', identity: 'g1', positionMs: 0, durationMs: 1000, state: 'PLAYED', playedAt: now - 10, updatedAt: now - 10, deviceId: 'd_a' },
      dirty: true,
    });
    a.cutoff = 1_899_000_000_000;
    a.cutoffDirty = true;

    expect((await engA.run('manual')).uploaded).toBe(true);
    expect(isGzipBytes(provider.bytes!)).toBe(true);
    const up1 = await parseSyncDocumentBytes(provider.bytes!);
    expect(up1.timelineCutoffMs).toBe(1_899_000_000_000);
    expect(up1.progress.items['e_1']).not.toHaveProperty('identity');
    expect(a.cutoffDirty).toBe(false);
    expect(await engA.getDirtyCount()).toBe(0);

    now += 60_000;
    const resB = await engB.run('manual');
    expect(b.cutoff).toBe(1_899_000_000_000);
    expect(resB.pulled).toBe(true);
    // B uploads its device heartbeat once; afterwards neither device uploads
    now += 60_000;
    expect((await engA.run('periodic')).uploaded).toBe(false);
    expect((await engB.run('periodic')).uploaded).toBe(false);
    expect((await engA.run('manual')).uploaded).toBe(false);

    // B advances the cutoff further; A adopts it; a lower local value never regresses the merged one
    b.cutoff = 1_899_500_000_000;
    b.cutoffDirty = true;
    now += 60_000;
    expect((await engB.run('manual')).uploaded).toBe(true);
    now += 60_000;
    await engA.run('manual');
    expect(a.cutoff).toBe(1_899_500_000_000);
    expect((await parseSyncDocumentBytes(provider.bytes!)).timelineCutoffMs).toBe(1_899_500_000_000);
    const writesBefore = provider.writes.length;
    now += 60_000;
    await engA.run('periodic');
    await engB.run('periodic');
    expect(provider.writes.length).toBe(writesBefore);
  });

  it('reads a legacy pretty-printed fat remote doc and converges with at most one upload', async () => {
    let now = 1_900_000_000_000;
    const provider = new MemProvider();
    const legacy = buildRealisticFatDoc(200);
    provider.bytes = enc.encode(legacyStringify({ ...legacy, writtenAt: now - 1000 }));
    provider.etag = 1;
    const store = new MemStore('d_new');
    const eng = new SyncEngine({ store, provider, hlc: new HybridLogicalClock(0, () => now), backgroundSync: true, now: () => now });
    await eng.run('configured');
    const writes = provider.writes.length;
    expect(writes).toBeLessThanOrEqual(1);
    for (let i = 0; i < 3; i++) {
      now += 60_000;
      expect((await eng.run('manual')).uploaded).toBe(false);
    }
    expect(provider.writes.length).toBe(writes);
  });

  it('persists GC floor+1 bumps locally so a 304 + dirty upload never re-emits the stale updatedAt', async () => {
    let now = 1_900_000_000_000;
    const provider = new MemProvider();
    const store = new MemStore('d_a');
    const eng = new SyncEngine({
      store,
      provider,
      hlc: new HybridLogicalClock(0, () => now),
      backgroundSync: true,
      now: () => now,
      gcOptions: { maxProgressEntries: 5 },
    });
    store.progress.set('e_ancient', {
      item: { feedKey: 'f', identity: 'g', positionMs: 42, durationMs: 100, state: 'IN_PROGRESS', updatedAt: 100, deviceId: 'd_a' },
      dirty: true,
    });
    for (let i = 0; i < 10; i++) {
      store.progress.set(`e_p${i}`, {
        item: { feedKey: 'f', positionMs: 0, state: 'PLAYED', playedAt: 1_000 + i, updatedAt: 1_000 + i, deviceId: 'd_a' },
        dirty: true,
      });
    }
    expect((await eng.run('manual')).uploaded).toBe(true);
    const up1 = await parseSyncDocumentBytes(provider.bytes!);
    const floor = up1.progress.floor;
    expect(floor).toBe(1_005);
    expect(up1.progress.items['e_ancient']!.updatedAt).toBe(floor + 1);
    // Bump persisted locally (clean), evicted PLAYED purged locally
    expect(store.restampCalls).toEqual([[{ episodeKey: 'e_ancient', fromUpdatedAt: 100, toUpdatedAt: floor + 1 }]]);
    expect(store.progress.get('e_ancient')).toMatchObject({ dirty: false, item: { updatedAt: floor + 1, positionMs: 42 } });
    expect(store.progress.size).toBe(5);

    // 304 + dirty: a new local edit elsewhere (count stays at the cap, so no further eviction) ->
    // the engine builds the upload from local rows only and must carry the persisted bump.
    now += 60_000;
    store.progress.set('e_p9', {
      item: { feedKey: 'f', positionMs: 0, state: 'PLAYED', playedAt: now, updatedAt: now, deviceId: 'd_a' },
      dirty: true,
    });
    const restampCallsBefore = store.restampCalls.length;
    const res2 = await eng.run('manual');
    expect(res2.uploaded).toBe(true);
    const up2 = await parseSyncDocumentBytes(provider.bytes!);
    expect(up2.progress.floor).toBe(floor);
    expect(up2.progress.items['e_ancient']!.updatedAt).toBe(floor + 1);
    // Nothing needed re-bumping: the local row already carried floor + 1
    expect(store.restampCalls.length).toBe(restampCallsBefore);

    // A later eviction that raises the floor again re-bumps (and re-persists) consistently
    now += 60_000;
    store.progress.set('e_fresh', {
      item: { feedKey: 'f', positionMs: 5, state: 'IN_PROGRESS', updatedAt: now, deviceId: 'd_a' },
      dirty: true,
    });
    await eng.run('manual');
    const up3 = await parseSyncDocumentBytes(provider.bytes!);
    expect(up3.progress.floor).toBeGreaterThan(floor);
    expect(up3.progress.items['e_ancient']!.updatedAt).toBe(up3.progress.floor + 1);
    expect(store.progress.get('e_ancient')!.item.updatedAt).toBe(up3.progress.floor + 1);
  });

  it('still keeps the floor invariant on stores without applyProgressRestamps (GC re-bumps idempotently)', async () => {
    let now = 1_900_000_000_000;
    const provider = new MemProvider();
    const store = new MemStore('d_a');
    Reflect.deleteProperty(store, 'applyProgressRestamps');
    expect(store.applyProgressRestamps).toBeUndefined();
    const eng = new SyncEngine({ store, provider, hlc: new HybridLogicalClock(0, () => now), backgroundSync: true, now: () => now, gcOptions: { maxProgressEntries: 5 } });
    store.progress.set('e_ancient', { item: { feedKey: 'f', positionMs: 42, state: 'IN_PROGRESS', updatedAt: 100, deviceId: 'd_a' }, dirty: true });
    for (let i = 0; i < 10; i++) {
      store.progress.set(`e_p${i}`, { item: { feedKey: 'f', positionMs: 0, state: 'PLAYED', playedAt: 1_000 + i, updatedAt: 1_000 + i, deviceId: 'd_a' }, dirty: true });
    }
    await eng.run('manual');
    now += 60_000;
    store.progress.set('e_fresh', { item: { feedKey: 'f', positionMs: 5, state: 'IN_PROGRESS', updatedAt: now, deviceId: 'd_a' }, dirty: true });
    await eng.run('manual');
    const up2 = await parseSyncDocumentBytes(provider.bytes!);
    expect(up2.progress.items['e_ancient']!.updatedAt).toBe(up2.progress.floor + 1);
  });
});

describe('providers with gzip payloads', () => {
  it('GitHubGistProvider base64-encodes gzip bytes as-is (no double gzip) and round-trips gzip-base64 + plain JSON', async () => {
    let content: string | null = null;
    let rev = 0;
    const http: HttpClient = async (req: HttpRequest) => {
      if (req.method === 'GET' && req.url.includes('/gists?per_page=')) return makeResp(200, '[]');
      if ((req.method === 'POST' || req.method === 'PATCH') && req.url.includes('/gists')) {
        content = (JSON.parse(String(req.body)) as { files: Record<string, { content: string }> }).files[SYNC_FILE_NAME]!.content;
        rev += 1;
        return makeResp(200, JSON.stringify({ id: 'g1', history: [{ version: `v${rev}` }], files: { [SYNC_FILE_NAME]: { content } } }));
      }
      if (req.method === 'GET' && req.url.includes('/gists/g1')) {
        return makeResp(200, JSON.stringify({ id: 'g1', history: [{ version: `v${rev}` }], files: { [SYNC_FILE_NAME]: { content } } }));
      }
      return makeResp(404, '');
    };
    const gist = new GitHubGistProvider({ token: 't', http });
    const doc = buildRealisticFatDoc(100);
    const gz = await serializeSyncDocumentBytes(doc);
    expect(isGzipBytes(gz)).toBe(true);
    expect((await gist.write(gz, null)).kind).toBe('ok');
    expect(content!.startsWith('H4sI')).toBe(true);
    // Exactly the engine's gzip bytes (single layer), not gzip(gzip(json))
    expect(decodeBase64(content!)).toEqual(gz);
    const read = await gist.read(null);
    expect(read.kind).toBe('blob');
    if (read.kind === 'blob') {
      expect(await parseSyncDocumentBytes(read.bytes)).toEqual(await parseSyncDocumentBytes(gz));
    }
    // Legacy plain JSON content still reads
    const plain = serializeSyncDocument(doc);
    expect((await gist.write(plain, `v${rev}`)).kind).toBe('ok');
    expect(content!.startsWith('{')).toBe(true);
    const read2 = await gist.read(null);
    if (read2.kind === 'blob') {
      expect(await parseSyncDocumentBytes(read2.bytes)).toEqual(parseSyncDocument(plain));
    }
  });

  it('GoogleDriveProvider merges gzipped duplicate files and writes the merged survivor as gzip', async () => {
    const files = new Map<string, Uint8Array>();
    const trashed: string[] = [];
    const http: HttpClient = async (req) => {
      const u = new URL(req.url);
      const upload = /\/upload\/drive\/v3\/files\/([^/]+)$/.exec(u.pathname);
      if (upload && req.method === 'PATCH') {
        const id = decodeURIComponent(upload[1]!);
        files.set(id, req.body as Uint8Array);
        return makeResp(200, JSON.stringify({ id, md5Checksum: `m_${id}_${files.get(id)!.byteLength}` }));
      }
      if (u.pathname.endsWith('/drive/v3/files') && req.method === 'GET') {
        return makeResp(200, JSON.stringify({ files: [...files.keys()].map((id) => ({ id, name: SYNC_FILE_NAME, md5Checksum: `m_${id}_${files.get(id)!.byteLength}` })) }));
      }
      const m = /\/drive\/v3\/files\/([^/]+)$/.exec(u.pathname);
      if (m) {
        const id = decodeURIComponent(m[1]!);
        if (req.method === 'PATCH') {
          trashed.push(id);
          files.delete(id);
          return makeResp(200, '{}');
        }
        const b = files.get(id);
        if (!b) return makeResp(404, '');
        if (u.searchParams.get('alt') === 'media') return makeResp(200, b);
        return makeResp(200, JSON.stringify({ id, name: SYNC_FILE_NAME, md5Checksum: `m_${id}_${b.byteLength}` }));
      }
      return makeResp(404, '');
    };
    const docA: SyncDocument = {
      ...createEmptySyncDocument('d_a', 100),
      timelineCutoffMs: 5_000,
      subscriptions: { floor: 0, items: { f_a: { url: 'https://a.example/rss', updatedAt: 100, deleted: false, deviceId: 'd_a' } } },
    };
    const docB: SyncDocument = {
      ...createEmptySyncDocument('d_b', 200),
      timelineCutoffMs: 9_000,
      subscriptions: { floor: 0, items: { f_b: { url: 'https://b.example/rss', updatedAt: 200, deleted: false, deviceId: 'd_b' } } },
    };
    files.set('file_a', await serializeSyncDocumentBytes(docA));
    files.set('file_b', await serializeSyncDocumentBytes(docB));
    expect(isGzipBytes(files.get('file_a')!)).toBe(true);
    const drive = new GoogleDriveProvider({ mode: 'appdata', http, getToken: async () => 'tok' });
    const healed = await drive.read(null);
    expect(healed.kind).toBe('blob');
    expect(trashed).toHaveLength(1);
    expect(files.size).toBe(1);
    const survivor = [...files.values()][0]!;
    expect(isGzipBytes(survivor)).toBe(true);
    const merged = await parseSyncDocumentBytes(survivor);
    expect(Object.keys(merged.subscriptions.items).sort()).toEqual(['f_a', 'f_b']);
    expect(merged.timelineCutoffMs).toBe(9_000);
    if (healed.kind === 'blob') {
      expect(await parseSyncDocumentBytes(healed.bytes)).toEqual(merged);
    }
  });
});

describe('round-1 review fixes', () => {
  it('isValidTimelineCutoff rejects NaN/Infinity/<=0/unsafe huge floats; parse + merge ignore them', () => {
    for (const v of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 0.5, 1e30, Number.MAX_SAFE_INTEGER + 2, '5', null, undefined]) {
      expect(isValidTimelineCutoff(v)).toBe(false);
    }
    for (const v of [1, 1.9, 1_900_000_000_000, Number.MAX_SAFE_INTEGER]) {
      expect(isValidTimelineCutoff(v)).toBe(true);
    }
    const raw = JSON.parse(stringifySyncDocument(createEmptySyncDocument('d', 1))) as Record<string, unknown>;
    raw['timelineCutoffMs'] = 1e30;
    expect(parseSyncDocument(JSON.stringify(raw))).not.toHaveProperty('timelineCutoffMs');
    const poisoned = { ...createEmptySyncDocument('d_x', 1), timelineCutoffMs: 1e30 };
    const sane = { ...createEmptySyncDocument('d_y', 1), timelineCutoffMs: 1_900_000_000_000 };
    expect(mergeSyncDocuments(poisoned, sane).timelineCutoffMs).toBe(1_900_000_000_000);
    expect(mergeSyncDocuments(sane, poisoned).timelineCutoffMs).toBe(1_900_000_000_000);
    expect(mergeSyncDocuments(poisoned, poisoned)).not.toHaveProperty('timelineCutoffMs');
  });

  it('WebDAV read() accepts application/octet-stream (gzip) bodies and PUTs gzip as octet-stream', async () => {
    const seen: HttpRequest[] = [];
    let stored: Uint8Array | null = null;
    const http: HttpClient = async (req) => {
      seen.push(req);
      if (req.method === 'PUT') {
        stored = req.body as Uint8Array;
        return makeResp(201, '', { etag: '"e1"' });
      }
      if (req.method === 'GET') {
        return stored ? makeResp(200, stored, { etag: '"e1"', 'content-type': 'application/octet-stream' }) : makeResp(404, '');
      }
      return makeResp(404, '');
    };
    const dav = new WebDavProvider({ fileUrl: 'https://dav.example/minipod-sync-v1.json', username: 'u', password: 'p', http });
    const gz = await serializeSyncDocumentBytes(buildRealisticFatDoc(30));
    expect((await dav.write(gz, null)).kind).toBe('ok');
    const put = seen.find((r) => r.method === 'PUT')!;
    expect(put.headers?.['Content-Type']).toBe('application/octet-stream');
    expect(put.headers?.['Content-Encoding']).toBeUndefined();
    const read = await dav.read(null);
    const get = seen.filter((r) => r.method === 'GET').pop()!;
    expect(get.headers?.['Accept']).toBe(WEBDAV_READ_ACCEPT);
    expect(WEBDAV_READ_ACCEPT).toContain('application/octet-stream');
    expect(read.kind === 'blob' && isGzipBytes(read.bytes)).toBe(true);
  });

  it('Gist read() without DecompressionStream returns raw gzip so the engine enters read-only needs-attention (no backoff, no corrupt archive, no overwrite)', async () => {
    const doc = buildRealisticFatDoc(30);
    const gz = await serializeSyncDocumentBytes(doc);
    let content = encodeBase64(gz);
    let patches = 0;
    const http: HttpClient = async (req) => {
      if (req.method === 'PATCH') {
        patches += 1;
        content = (JSON.parse(String(req.body)) as { files: Record<string, { content: string }> }).files[SYNC_FILE_NAME]!.content;
      }
      return makeResp(200, JSON.stringify({ id: 'g1', history: [{ version: `v${patches}` }], files: { [SYNC_FILE_NAME]: { content } } }));
    };
    const gist = new GitHubGistProvider({ token: 't', gistId: 'g1', http });
    const g = globalThis as { DecompressionStream?: unknown };
    const saved = g.DecompressionStream;
    try {
      g.DecompressionStream = undefined;
      const read = await gist.read(null);
      expect(read.kind).toBe('blob');
      if (read.kind === 'blob') {
        expect(read.bytes).toEqual(gz);
        await expect(parseSyncDocumentBytes(read.bytes)).rejects.toMatchObject({
          code: 'sync-schema',
          details: { newerSchemaVersion: true },
        });
      }
      const store = new MemStore('d_old');
      store.progress.set('e_dirty', { item: { feedKey: 'f', positionMs: 1, state: 'IN_PROGRESS', updatedAt: 5, deviceId: 'd_old' }, dirty: true });
      let archived = 0;
      const now = 1_900_000_000_000;
      const eng = new SyncEngine({
        store,
        provider: gist,
        hlc: new HybridLogicalClock(0, () => now),
        backgroundSync: false,
        now: () => now,
        onCorruptRemote: () => {
          archived += 1;
        },
      });
      const res = await eng.run('manual');
      expect(res.uploaded).toBe(false);
      expect(res.status.phase).toBe('needs-attention');
      expect(res.status.backoffUntil).toBeUndefined();
      expect(archived).toBe(0);
      expect(patches).toBe(0);
    } finally {
      g.DecompressionStream = saved;
    }
    // With DecompressionStream available the same gist reads normally.
    const ok = await gist.read(null);
    expect(ok.kind === 'blob' && (await parseSyncDocumentBytes(ok.bytes)).rev).toBe(doc.rev);
  });
});
