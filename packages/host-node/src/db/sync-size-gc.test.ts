/**
 * Store-level regressions for the sync payload size & GC optimization (SqliteSyncStore, real
 * migrations incl. `003_sync_timeline_cutoff.sql`). Mirrors
 * `packages/host-android/src/storage/sync-size-gc.test.ts` (IdbSyncStore).
 */
import {
  createEmptySyncDocument,
  episodeKey,
  feedKey,
  HybridLogicalClock,
  isGzipBytes,
  mergeSyncDocuments,
  parseSyncDocumentBytes,
  serializeSyncDocumentBytes,
  SYNC_SCHEMA_ID,
  SYNC_SCHEMA_VERSION,
  SyncEngine,
  type ApplyDecisions,
  type CloudFileProvider,
  type DeviceId,
  type LocalSyncSnapshot,
  type ParsedFeed,
  type SyncDocument,
  type SyncProgress,
} from '@minipod/core';
import { describe, expect, it } from 'vitest';
import { FeedsRepository } from './repositories/feeds';
import { ProgressRepository } from './repositories/progress';
import { QueueRepository } from './repositories/queue';
import { openDatabase } from './sqlite';
import { SqliteSyncStore } from './SqliteSyncStore';

const NOW = 1_750_000_000_000;
const DEV_A: DeviceId = 'd_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const DEV_B: DeviceId = 'd_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const DEV_R: DeviceId = 'd_rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr';

function parsedFeed(count: number): ParsedFeed {
  return {
    type: 'rss20',
    title: 'Size Show',
    episodes: Array.from({ length: count }, (_, i) => ({
      identity: `ep-${i + 1}`,
      guid: `ep-${i + 1}`,
      title: `Episode ${i + 1}`,
      enclosureUrl: `https://cdn.example.com/ep${i + 1}.mp3`,
      enclosureMime: 'audio/mpeg',
      enclosureSize: 1024,
      durationMs: 60_000 + i,
      pubDate: 1_700_000_000_000 + i * 86_400_000,
      mediaType: 'AUDIO' as const,
    })),
  };
}

async function makeStore(name: string, deviceId: DeviceId, opts?: { getCurrentEpisodeKey?: () => string | undefined }) {
  const db = openDatabase(':memory:');
  const clock = { now: NOW };
  const hlc = new HybridLogicalClock(0, () => clock.now);
  const store = new SqliteSyncStore({
    db,
    hlc,
    appVersion: '0.1.0',
    defaultDeviceName: name,
    ...(opts?.getCurrentEpisodeKey ? { getCurrentEpisodeKey: opts.getCurrentEpisodeKey } : {}),
  });
  await store.setSyncState({ deviceId, deviceName: name });
  return {
    db,
    hlc,
    clock,
    store,
    feeds: new FeedsRepository(db),
    progress: new ProgressRepository(db),
    queue: new QueueRepository(db),
  };
}

type Env = Awaited<ReturnType<typeof makeStore>>;

function seedFeed(env: Env, url: string, episodes: number, deviceId: DeviceId, dirty = false) {
  const fk = feedKey(url);
  env.feeds.upsertParsedFeed({
    feedKey: fk,
    kind: 'RSS',
    url,
    subscribed: true,
    deviceId,
    parsed: parsedFeed(episodes),
    hlc: env.hlc,
    nowWallMs: NOW,
    markSyncDirty: dirty,
  });
  return fk;
}

/** Local snapshot -> SyncDocument (what the engine merges against the remote). */
function docFromSnap(snap: LocalSyncSnapshot, deviceId: DeviceId): SyncDocument {
  return {
    schema: SYNC_SCHEMA_ID,
    schemaVersion: SYNC_SCHEMA_VERSION,
    rev: 0,
    writtenAt: 0,
    writtenBy: deviceId,
    hlcMax: NOW,
    devices: {},
    subscriptions: snap.maps.subscriptions,
    queue: snap.maps.queue,
    progress: snap.maps.progress,
    ...(snap.maps.timelineCutoffMs ? { timelineCutoffMs: snap.maps.timelineCutoffMs } : {}),
  };
}

function makeCloud(initial?: Uint8Array) {
  let bytes: Uint8Array | null = initial ?? null;
  let etag = bytes ? 'v1' : 'v0';
  let n = 1;
  const writes: Uint8Array[] = [];
  const stats = { notModified: 0, blobReads: 0 };
  const provider: CloudFileProvider = {
    id: 'webdav',
    supportsNativeConditionalWrite: true,
    supportsCheapHead: true,
    probe: async () => ({ ok: true, exists: bytes !== null, etag: bytes ? etag : null }),
    head: async () => (bytes ? etag : null),
    read: async (ifNoneMatch) => {
      if (!bytes) return { kind: 'missing' };
      if (ifNoneMatch === etag) {
        stats.notModified += 1;
        return { kind: 'not-modified' };
      }
      stats.blobReads += 1;
      return { kind: 'blob', bytes, etag };
    },
    write: async (b) => {
      bytes = b.slice();
      writes.push(bytes);
      n += 1;
      etag = `v${n}`;
      return { kind: 'ok', newEtag: etag };
    },
  };
  return {
    provider,
    writes,
    stats,
    lastDoc: async () => parseSyncDocumentBytes(writes[writes.length - 1]!),
  };
}

function makeEngine(env: Env, provider: CloudFileProvider, extra?: { gcMax?: number; decisions?: ApplyDecisions[] }) {
  return new SyncEngine({
    store: env.store,
    provider,
    hlc: env.hlc,
    backgroundSync: true,
    now: () => env.clock.now,
    ...(extra?.decisions ? { onDecisions: (d: ApplyDecisions) => void extra.decisions!.push(d) } : {}),
    ...(extra?.gcMax !== undefined ? { gcOptions: { maxProgressEntries: extra.gcMax } } : {}),
  });
}

describe('SqliteSyncStore sync size & GC regressions', () => {
  it('1. loadLocalDoc emits slim PLAYED entries (no identity/durationMs, numeric playedAt) and fat non-PLAYED without playedAt:null', async () => {
    const env = await makeStore('A', DEV_A);
    const fk = seedFeed(env, 'https://slim.example/rss', 3, DEV_A);
    const [e1, e2, e3] = [1, 2, 3].map((i) => episodeKey(fk, `ep-${i}`)) as [string, string, string];

    env.progress.upsert(
      { episodeKey: e1, feedKey: fk, positionMs: 0, durationMs: 60_000, state: 'PLAYED', updatedAt: NOW + 1, deviceId: DEV_A },
      { syncDirty: false, identity: 'ep-1' },
    );
    env.progress.upsert(
      { episodeKey: e2, feedKey: fk, positionMs: 0, durationMs: 60_001, state: 'PLAYED', playedAt: NOW - 5, updatedAt: NOW + 2, deviceId: DEV_A },
      { syncDirty: false, identity: 'ep-2' },
    );
    env.progress.upsert(
      { episodeKey: e3, feedKey: fk, positionMs: 12_000, durationMs: 60_002, state: 'IN_PROGRESS', updatedAt: NOW + 3, deviceId: DEV_A },
      { syncDirty: false, identity: 'ep-3' },
    );
    expect(env.progress.getRaw(e1)?.played_at).toBeNull();
    expect(env.progress.getRaw(e1)?.identity).toBe('ep-1');

    const items = (await env.store.loadLocalDoc()).maps.progress.items;
    // played_at NULL -> playedAt defaults to updatedAt
    expect(items[e1]).toEqual({ feedKey: fk, positionMs: 0, state: 'PLAYED', updatedAt: NOW + 1, deviceId: DEV_A, playedAt: NOW + 1 });
    expect(items[e2]).toEqual({ feedKey: fk, positionMs: 0, state: 'PLAYED', updatedAt: NOW + 2, deviceId: DEV_A, playedAt: NOW - 5 });
    expect(items[e3]).toMatchObject({ identity: 'ep-3', durationMs: 60_002, state: 'IN_PROGRESS', positionMs: 12_000 });
    expect('playedAt' in items[e3]!).toBe(false);
    env.db.close();
  });

  it('2. applyMerged: equal slim remote PLAYED never rewrites a fat clean local row; a newer slim PLAYED winner keeps local identity/duration', async () => {
    const env = await makeStore('A', DEV_A);
    const fk = seedFeed(env, 'https://slim-merge.example/rss', 3, DEV_A);
    const [e1, e2, e3] = [1, 2, 3].map((i) => episodeKey(fk, `ep-${i}`)) as [string, string, string];
    const T = NOW - 10_000;
    env.progress.upsert(
      { episodeKey: e1, feedKey: fk, positionMs: 0, durationMs: 60_000, state: 'PLAYED', playedAt: T, updatedAt: T, deviceId: DEV_R },
      { syncDirty: false, identity: 'ep-1' },
    );
    env.progress.upsert(
      { episodeKey: e2, feedKey: fk, positionMs: 0, durationMs: 60_001, state: 'PLAYED', playedAt: T, updatedAt: T, deviceId: DEV_R },
      { syncDirty: false, identity: 'ep-2' },
    );
    env.progress.upsert(
      { episodeKey: e3, feedKey: fk, positionMs: 5_000, durationMs: 60_002, state: 'IN_PROGRESS', updatedAt: T, deviceId: DEV_R },
      { syncDirty: false, identity: 'ep-3' },
    );

    const remote: SyncDocument = {
      ...createEmptySyncDocument(DEV_R, NOW),
      rev: 2,
      progress: {
        floor: 0,
        items: {
          [e1]: { feedKey: fk, positionMs: 0, state: 'PLAYED', updatedAt: T, deviceId: DEV_R, playedAt: T },
          [e2]: { feedKey: fk, positionMs: 0, state: 'PLAYED', updatedAt: T + 10, deviceId: DEV_R, playedAt: T + 10 },
          [e3]: { feedKey: fk, positionMs: 0, state: 'PLAYED', updatedAt: T + 20, deviceId: DEV_R, playedAt: T + 20 },
        },
      },
    };
    const snap = await env.store.loadLocalDoc();
    const merged = mergeSyncDocuments(docFromSnap(snap, DEV_A), remote);
    const decisions = await env.store.applyMerged(merged, undefined);

    expect(decisions.changed?.progressEpisodeKeys ?? []).not.toContain(e1);
    expect(env.progress.getRaw(e1)).toMatchObject({ identity: 'ep-1', duration_ms: 60_000, updated_at: T, played_at: T, sync_dirty: 0 });

    // Newer slim PLAYED winners (over fat PLAYED and fat IN_PROGRESS) keep local identity/duration.
    expect(decisions.changed?.progressEpisodeKeys).toEqual(expect.arrayContaining([e2, e3]));
    expect(env.progress.getRaw(e2)).toMatchObject({ identity: 'ep-2', duration_ms: 60_001, updated_at: T + 10, state: 'PLAYED', sync_dirty: 0 });
    expect(env.progress.getRaw(e3)).toMatchObject({ identity: 'ep-3', duration_ms: 60_002, updated_at: T + 20, state: 'PLAYED', sync_dirty: 0 });

    // Re-applying the same merged doc is a no-op.
    const again = await env.store.applyMerged(mergeSyncDocuments(docFromSnap(await env.store.loadLocalDoc(), DEV_A), remote), undefined);
    expect(again.changed?.progressEpisodeKeys ?? []).toEqual([]);
    env.db.close();
  });

  it('3. zero ping-pong end-to-end (gzip uploads), including convergence from a LEGACY fat pretty-printed remote', async () => {
    const a = await makeStore('A', DEV_A);
    const b = await makeStore('B', DEV_B);
    const fk = seedFeed(a, 'https://pingpong-size.example/rss', 30, DEV_A, true);
    for (let i = 1; i <= 30; i++) {
      const ek = episodeKey(fk, `ep-${i}`);
      a.progress.upsert(
        i <= 20
          ? { episodeKey: ek, feedKey: fk, positionMs: 0, durationMs: 60_000 + i, state: 'PLAYED', updatedAt: NOW - 100_000 + i, deviceId: DEV_A }
          : { episodeKey: ek, feedKey: fk, positionMs: i * 1000, durationMs: 60_000 + i, state: 'IN_PROGRESS', updatedAt: NOW - 100_000 + i, deviceId: DEV_A },
        { syncDirty: true, identity: `ep-${i}` },
      );
    }
    a.queue.upsertEntries([
      { episodeKey: episodeKey(fk, 'ep-25'), feedKey: fk, pos: 'a0', addedAt: NOW - 50, updatedAt: NOW - 50, removed: false, deviceId: DEV_A },
    ]);

    const cloud = makeCloud();
    const engA = makeEngine(a, cloud.provider);
    const engB = makeEngine(b, cloud.provider);
    expect((await engA.run('manual')).uploaded).toBe(true);
    await engB.run('manual');
    await engA.run('manual');
    await engB.run('manual');

    const uploadsAfterConvergence = cloud.writes.length;
    for (let round = 0; round < 3; round++) {
      expect((await engA.run('manual')).uploaded).toBe(false);
      expect((await engB.run('manual')).uploaded).toBe(false);
      expect((await engA.run('periodic')).uploaded).toBe(false);
      expect((await engB.run('periodic')).uploaded).toBe(false);
    }
    expect(cloud.writes.length).toBe(uploadsAfterConvergence);

    for (const w of cloud.writes) expect(isGzipBytes(w)).toBe(true);
    const doc = await cloud.lastDoc();
    const played = doc.progress.items[episodeKey(fk, 'ep-1')]!;
    expect(played.identity).toBeUndefined();
    expect(played.durationMs).toBeUndefined();
    expect(Object.keys(doc.progress.items)).toHaveLength(30);
    // B materialised A's data.
    expect(b.progress.getRaw(episodeKey(fk, 'ep-21'))?.position_ms).toBe(21_000);

    // LEGACY fat pretty-printed remote (identity/durationMs/playedAt:null on every entry).
    const legacyFk = feedKey('https://legacy.example/rss');
    const legacyProgress: Record<string, unknown> = {};
    for (let i = 1; i <= 25; i++) {
      legacyProgress[episodeKey(legacyFk, `ep-${i}`)] = {
        feedKey: legacyFk,
        identity: `ep-${i}`,
        positionMs: i <= 15 ? 0 : i * 1000,
        durationMs: 90_000,
        state: i <= 15 ? 'PLAYED' : 'IN_PROGRESS',
        playedAt: null,
        updatedAt: NOW - 200_000 + i,
        deviceId: DEV_R,
      };
    }
    const legacyDoc = {
      schema: SYNC_SCHEMA_ID,
      schemaVersion: SYNC_SCHEMA_VERSION,
      rev: 7,
      writtenAt: NOW - 1_000,
      writtenBy: DEV_R,
      hlcMax: NOW - 1_000,
      devices: { [DEV_R]: { name: 'Legacy', app: 'minipod/0.0.9', lastSeenAt: NOW - 1_000 } },
      subscriptions: {
        floor: 0,
        items: { [legacyFk]: { url: 'https://legacy.example/rss', movedTo: null, title: 'Legacy', updatedAt: NOW - 300_000, deleted: false, deviceId: DEV_R } },
      },
      queue: { floor: 0, items: {} },
      progress: { floor: 0, items: legacyProgress },
    };
    const legacyCloud = makeCloud(new TextEncoder().encode(`${JSON.stringify(legacyDoc, null, 2)}\n`));
    const c = await makeStore('C', 'd_cccccccccccccccccccccccccccccccc');
    const engC = makeEngine(c, legacyCloud.provider);
    await engC.run('manual');
    await engC.run('manual');
    expect(legacyCloud.writes.length).toBeLessThanOrEqual(1);
    const afterFirst = legacyCloud.writes.length;
    for (let round = 0; round < 3; round++) {
      expect((await engC.run('manual')).uploaded).toBe(false);
    }
    expect(legacyCloud.writes.length).toBe(afterFirst);
    if (afterFirst === 1) {
      expect(isGzipBytes(legacyCloud.writes[0]!)).toBe(true);
      const up = await legacyCloud.lastDoc();
      const p1 = up.progress.items[episodeKey(legacyFk, 'ep-1')]!;
      expect(p1.identity).toBeUndefined();
      expect(p1.durationMs).toBeUndefined();
      expect(p1.playedAt).toBe(p1.updatedAt);
      expect('playedAt' in up.progress.items[episodeKey(legacyFk, 'ep-20')]!).toBe(false);
    }
    for (const env of [a, b, c]) env.db.close();
  });

  it('4. timeline cutoff: monotone + dirty, markClean coverage, applyMerged max, markAllDirty, setSyncState-safe, and engine A -> B propagation without ping-pong', async () => {
    const env = await makeStore('A', DEV_A);
    const baseDirty = await env.store.getDirtyCount();
    expect(env.store.getTimelineCutoffSync()).toBe(0);
    expect(await env.store.advanceTimelineCutoff(0)).toBe(false);
    expect(await env.store.advanceTimelineCutoff(-5)).toBe(false);

    expect(await env.store.advanceTimelineCutoff(1_000)).toBe(true);
    expect(await env.store.getTimelineCutoff()).toBe(1_000);
    expect(await env.store.getDirtyCount()).toBe(baseDirty + 1);
    let snap = await env.store.loadLocalDoc();
    expect(snap.maps.timelineCutoffMs).toBe(1_000);
    expect(snap.dirty.timelineCutoff).toBe(true);

    expect(await env.store.advanceTimelineCutoff(999)).toBe(false);
    expect(await env.store.advanceTimelineCutoff(1_000)).toBe(false);
    expect(env.store.getTimelineCutoffSync()).toBe(1_000);

    // setSyncState never drops the watermark or its dirty flag.
    await env.store.setSyncState({ deviceName: 'Renamed', remoteEtag: 'etag-x', floors: { subscriptions: 1, queue: 2, progress: 3 } });
    expect(env.store.getTimelineCutoffSync()).toBe(1_000);
    expect((await env.store.loadLocalDoc()).dirty.timelineCutoff).toBe(true);

    // markClean clears only when the pushed value covers the local one.
    await env.store.markClean({ ...snap.maps, timelineCutoffMs: 500 });
    expect((await env.store.loadLocalDoc()).dirty.timelineCutoff).toBe(true);
    const { timelineCutoffMs: _omit, ...mapsNoCutoff } = snap.maps;
    void _omit;
    await env.store.markClean(mapsNoCutoff);
    expect((await env.store.loadLocalDoc()).dirty.timelineCutoff).toBe(true);
    await env.store.markClean({ ...snap.maps, timelineCutoffMs: 1_000 });
    snap = await env.store.loadLocalDoc();
    expect(snap.dirty.timelineCutoff).toBeFalsy();
    expect(await env.store.getDirtyCount()).toBe(baseDirty);

    // applyMerged advances from merged (changed.timelineCutoffMs) and never regresses.
    const up = await env.store.applyMerged({ ...docFromSnap(snap, DEV_A), timelineCutoffMs: 2_000 }, undefined);
    expect(up.changed?.timelineCutoffMs).toBe(2_000);
    expect(env.store.getTimelineCutoffSync()).toBe(2_000);
    const down = await env.store.applyMerged({ ...docFromSnap(await env.store.loadLocalDoc(), DEV_A), timelineCutoffMs: 1_500 }, undefined);
    expect(down.changed?.timelineCutoffMs).toBeUndefined();
    expect(env.store.getTimelineCutoffSync()).toBe(2_000);
    const none = await env.store.applyMerged({ ...docFromSnap(await env.store.loadLocalDoc(), DEV_A), timelineCutoffMs: 2_000 }, undefined);
    expect(none.changed?.timelineCutoffMs).toBeUndefined();

    // markAllDirty re-marks.
    await env.store.markAllDirty();
    expect((await env.store.loadLocalDoc()).dirty.timelineCutoff).toBe(true);
    env.db.close();

    // Engine: A clears -> upload carries the cutoff; B pulls -> advanced; then zero uploads.
    const a = await makeStore('A', DEV_A);
    const b = await makeStore('B', DEV_B);
    const cloud = makeCloud();
    const decisionsB: ApplyDecisions[] = [];
    const engA = makeEngine(a, cloud.provider);
    const engB = makeEngine(b, cloud.provider, { decisions: decisionsB });
    await engA.run('manual');
    await engB.run('manual');
    const CUT = NOW - 3_600_000;
    expect(await a.store.advanceTimelineCutoff(CUT)).toBe(true);
    expect((await engA.run('manual')).uploaded).toBe(true);
    expect((await cloud.lastDoc()).timelineCutoffMs).toBe(CUT);
    expect((await a.store.loadLocalDoc()).dirty.timelineCutoff).toBeFalsy();
    await engB.run('manual');
    expect(b.store.getTimelineCutoffSync()).toBe(CUT);
    expect(decisionsB.some((d) => d.changed?.timelineCutoffMs === CUT)).toBe(true);
    expect((await b.store.loadLocalDoc()).dirty.timelineCutoff).toBeFalsy();
    const writes = cloud.writes.length;
    for (let round = 0; round < 3; round++) {
      expect((await engA.run('manual')).uploaded).toBe(false);
      expect((await engB.run('manual')).uploaded).toBe(false);
    }
    expect(cloud.writes.length).toBe(writes);
    a.db.close();
    b.db.close();
  });

  it('5. applyProgressRestamps updates only non-PLAYED rows whose updatedAt === fromUpdatedAt, leaving dirty flags unchanged', async () => {
    const env = await makeStore('A', DEV_A);
    const fk = seedFeed(env, 'https://restamp.example/rss', 4, DEV_A);
    const [ea, eb, ec, ed] = [1, 2, 3, 4].map((i) => episodeKey(fk, `ep-${i}`)) as [string, string, string, string];
    env.progress.upsert({ episodeKey: ea, feedKey: fk, positionMs: 1, state: 'IN_PROGRESS', updatedAt: 100, deviceId: DEV_A }, { syncDirty: false });
    env.progress.upsert({ episodeKey: eb, feedKey: fk, positionMs: 2, state: 'IN_PROGRESS', updatedAt: 200, deviceId: DEV_A }, { syncDirty: true });
    env.progress.upsert({ episodeKey: ec, feedKey: fk, positionMs: 0, state: 'PLAYED', updatedAt: 100, deviceId: DEV_A }, { syncDirty: false });
    env.progress.upsert({ episodeKey: ed, feedKey: fk, positionMs: 4, state: 'IN_PROGRESS', updatedAt: 150, deviceId: DEV_A }, { syncDirty: false });

    await env.store.applyProgressRestamps([
      { episodeKey: ea, fromUpdatedAt: 100, toUpdatedAt: 500 },
      { episodeKey: eb, fromUpdatedAt: 200, toUpdatedAt: 600 },
      { episodeKey: ec, fromUpdatedAt: 100, toUpdatedAt: 700 },
      { episodeKey: ed, fromUpdatedAt: 999, toUpdatedAt: 800 }, // concurrent local edit -> untouched
    ]);
    expect(env.progress.getRaw(ea)).toMatchObject({ updated_at: 500, sync_dirty: 0, position_ms: 1 });
    expect(env.progress.getRaw(eb)).toMatchObject({ updated_at: 600, sync_dirty: 1, position_ms: 2 });
    expect(env.progress.getRaw(ec)).toMatchObject({ updated_at: 100, sync_dirty: 0 });
    expect(env.progress.getRaw(ed)).toMatchObject({ updated_at: 150, sync_dirty: 0 });
    env.db.close();
  });

  it('6. GC head-of-line: ancient IN_PROGRESS retained at floor+1 (persisted locally), 304 + dirty upload never re-emits <= floor, newer offline edit wins', async () => {
    const a = await makeStore('A', DEV_A);
    const fk = seedFeed(a, 'https://gc.example/rss', 10, DEV_A);
    const ancient = episodeKey(fk, 'ep-1');
    a.progress.upsert(
      { episodeKey: ancient, feedKey: fk, positionMs: 7_000, durationMs: 60_000, state: 'IN_PROGRESS', updatedAt: 1_000, deviceId: DEV_A },
      { syncDirty: true, identity: 'ep-1' },
    );
    for (let i = 2; i <= 9; i++) {
      a.progress.upsert(
        { episodeKey: episodeKey(fk, `ep-${i}`), feedKey: fk, positionMs: 0, state: 'PLAYED', updatedAt: 2_000 + i, deviceId: DEV_A },
        { syncDirty: true, identity: `ep-${i}` },
      );
    }
    // 9 entries, cap 5 -> evict the 4 oldest PLAYED (2002..2005) -> floor 2005, ancient bumped to 2006.
    const cloud = makeCloud();
    const engA = makeEngine(a, cloud.provider, { gcMax: 5 });
    expect((await engA.run('manual')).uploaded).toBe(true);
    const doc1 = await cloud.lastDoc();
    const floor = doc1.progress.floor;
    expect(floor).toBe(2_005);
    expect(floor).toBeGreaterThan(1_000);
    expect(doc1.progress.items[ancient]).toMatchObject({ state: 'IN_PROGRESS', positionMs: 7_000, updatedAt: floor + 1 });
    expect(Object.keys(doc1.progress.items)).toHaveLength(5);
    // Restamp persisted locally; evicted clean PLAYED rows purged.
    expect(a.progress.getRaw(ancient)).toMatchObject({ updated_at: floor + 1, sync_dirty: 0 });
    expect(a.progress.getRaw(episodeKey(fk, 'ep-2'))).toBeUndefined();
    expect(a.progress.getRaw(episodeKey(fk, 'ep-9'))).toBeDefined();

    // Dirty another (existing, so no further eviction) row; provider answers 304 -> upload is built
    // from local rows only, so a non-persisted bump would re-emit the ancient entry at 1000 <= floor.
    a.clock.now += 60_000;
    a.progress.upsert(
      { episodeKey: episodeKey(fk, 'ep-9'), feedKey: fk, positionMs: 3_000, state: 'IN_PROGRESS', updatedAt: a.hlc.now(), deviceId: DEV_A },
      { syncDirty: true, identity: 'ep-9' },
    );
    const notModifiedBefore = cloud.stats.notModified;
    expect((await engA.run('manual')).uploaded).toBe(true);
    expect(cloud.stats.notModified).toBe(notModifiedBefore + 1);
    const doc2 = await cloud.lastDoc();
    expect(doc2.progress.floor).toBe(floor);
    expect(doc2.progress.items[ancient]?.updatedAt).toBe(floor + 1);
    for (const p of Object.values(doc2.progress.items) as SyncProgress[]) {
      expect(p.updatedAt).toBeGreaterThan(doc2.progress.floor);
    }

    // Device B edited the same ancient entry offline (updatedAt >> floor + 1): B wins after merge.
    const b = await makeStore('B', DEV_B);
    b.clock.now = NOW + 120_000;
    b.progress.upsert(
      { episodeKey: ancient, feedKey: fk, positionMs: 42_000, state: 'IN_PROGRESS', updatedAt: b.hlc.now(), deviceId: DEV_B },
      { syncDirty: true, identity: 'ep-1' },
    );
    const engB = makeEngine(b, cloud.provider);
    await engB.run('manual');
    expect((await cloud.lastDoc()).progress.items[ancient]).toMatchObject({ positionMs: 42_000, deviceId: DEV_B });
    a.clock.now = NOW + 180_000;
    await engA.run('manual');
    expect(a.progress.getRaw(ancient)).toMatchObject({ position_ms: 42_000, device_id: DEV_B });
    a.db.close();
    b.db.close();
  });

  it('7. hard-deleting a GC\'d feed keeps its progress rows, and PLAYED rows without a local feed row (preview feeds) are still materialised', async () => {
    let playing: string | undefined;
    const env = await makeStore('A', DEV_A, { getCurrentEpisodeKey: () => playing });
    const fk = seedFeed(env, 'https://orphan.example/rss', 3, DEV_A);
    const [p1, p2, p3] = [1, 2, 3].map((i) => episodeKey(fk, `ep-${i}`)) as [string, string, string];
    env.progress.upsert({ episodeKey: p1, feedKey: fk, positionMs: 0, state: 'PLAYED', updatedAt: 400, deviceId: DEV_A }, { syncDirty: false, identity: 'ep-1' });
    env.progress.upsert({ episodeKey: p2, feedKey: fk, positionMs: 0, state: 'PLAYED', updatedAt: 401, deviceId: DEV_A }, { syncDirty: false, identity: 'ep-2' });
    env.progress.upsert({ episodeKey: p3, feedKey: fk, positionMs: 9_000, state: 'IN_PROGRESS', updatedAt: 402, deviceId: DEV_A }, { syncDirty: false, identity: 'ep-3' });
    env.feeds.softDeleteUnsubscribe(fk, env.hlc, DEV_A);
    env.db.prepare('UPDATE feeds SET updated_at = 500, sync_dirty = 0 WHERE feed_key = ?').run(fk);
    env.db.prepare('UPDATE queue SET sync_dirty = 0').run();

    const before = (await env.store.loadLocalDoc()).maps.progress.items;
    await env.store.purgeBelowFloors({ subscriptions: 1_000, queue: 0, progress: 0 });
    expect(env.feeds.getRaw(fk)).toBeUndefined();
    // Clean local progress keeps mirroring the remote map 1:1 (no local-only deletes).
    expect((await env.store.loadLocalDoc()).maps.progress.items).toEqual(before);

    // A remote PLAYED entry for a feed with no local row (preview feed / GC'd feed), updatedAt below the
    // subscription floor, IS materialised: otherwise a later 304 + dirty upload would drop it remotely.
    const previewFk = feedKey('https://preview-only.example/rss');
    const ePreview = episodeKey(previewFk, 'ep-x');
    const remote: SyncDocument = {
      ...createEmptySyncDocument(DEV_R, NOW),
      rev: 5,
      subscriptions: { floor: 1_000, items: {} },
      progress: {
        floor: 0,
        items: {
          ...before,
          [ePreview]: { feedKey: previewFk, positionMs: 0, state: 'PLAYED', updatedAt: 300, deviceId: DEV_R, playedAt: 300 },
        },
      },
    };
    const merged = mergeSyncDocuments(docFromSnap(await env.store.loadLocalDoc(), DEV_A), remote);
    const decisions = await env.store.applyMerged(merged, playing);
    expect(env.progress.getRaw(ePreview)).toMatchObject({ state: 'PLAYED', updated_at: 300, sync_dirty: 0 });
    expect(decisions.changed?.progressEpisodeKeys ?? []).toEqual([ePreview]);
    env.db.close();
  });

  it('8. REGRESSION (orphan ping-pong): preview-feed PLAYED below subscriptions.floor + 304 + dirty uploads on C + idle B => zero extra uploads', async () => {
    const b = await makeStore('B', DEV_B);
    const c = await makeStore('C', 'd_cccccccccccccccccccccccccccccccc');
    const previewFk = feedKey('https://preview-only.example/rss');
    const ePreview = episodeKey(previewFk, 'ep-preview');
    const otherFk = feedKey('https://other.example/rss');
    const T = NOW - 10_000_000;
    // Remote: B previewed a feed (never subscribed) and finished e_preview at T; an unrelated
    // unsubscribed feed was later GC'd, raising subscriptions.floor above T. progress.floor stays 0.
    const seedDoc: SyncDocument = {
      ...createEmptySyncDocument(DEV_B, NOW - 1_000),
      rev: 3,
      hlcMax: NOW - 1_000,
      devices: { [DEV_B]: { name: 'B', app: 'minipod/0.1.0', lastSeenAt: NOW - 1_000 } },
      subscriptions: { floor: NOW - 5_000_000, items: {} },
      progress: {
        floor: 0,
        items: { [ePreview]: { feedKey: previewFk, positionMs: 0, state: 'PLAYED', playedAt: T, updatedAt: T, deviceId: DEV_B } },
      },
    };
    const cloud = makeCloud(await serializeSyncDocumentBytes(seedDoc));
    const engB = makeEngine(b, cloud.provider);
    const engC = makeEngine(c, cloud.provider);

    await engB.run('manual');
    await engC.run('manual');
    expect(b.progress.getRaw(ePreview)?.state).toBe('PLAYED');
    expect(c.progress.getRaw(ePreview)?.state).toBe('PLAYED');
    // Settle (device heartbeats), then count.
    await engB.run('manual');
    await engC.run('manual');
    const settled = cloud.writes.length;
    expect((await engB.run('periodic')).uploaded).toBe(false);
    expect((await engC.run('periodic')).uploaded).toBe(false);

    for (let i = 1; i <= 3; i++) {
      c.clock.now += 60_000;
      b.clock.now += 60_000;
      c.progress.upsert(
        { episodeKey: episodeKey(otherFk, `ep-${i}`), feedKey: otherFk, positionMs: i * 1_000, state: 'IN_PROGRESS', updatedAt: c.hlc.now(), deviceId: 'd_cccccccccccccccccccccccccccccccc' },
        { syncDirty: true, identity: `ep-${i}` },
      );
      const notModifiedBefore = cloud.stats.notModified;
      expect((await engC.run('manual')).uploaded).toBe(true);
      expect(cloud.stats.notModified).toBe(notModifiedBefore + 1); // the 304 + dirty path
      expect((await cloud.lastDoc()).progress.items[ePreview]).toBeDefined();
      // Idle B must NOT resurrect anything.
      expect((await engB.run('periodic')).uploaded).toBe(false);
    }
    expect(cloud.writes.length).toBe(settled + 3);
    b.db.close();
    c.db.close();
  });
  it('9. timeline cutoff: rejects unsafe values and flags a clearTimeline that raced provider.read() as a concurrent local edit', async () => {
    const env = await makeStore('A', DEV_A);
    for (const v of [1e30, Number.MAX_SAFE_INTEGER + 2, Number.NaN, Number.POSITIVE_INFINITY, -1, 0]) {
      expect(await env.store.advanceTimelineCutoff(v)).toBe(false);
    }
    expect(env.store.getTimelineCutoffSync()).toBe(0);
    // A merged doc carrying a poisoned value never lands locally either.
    const poisoned = { ...createEmptySyncDocument(DEV_R, NOW), timelineCutoffMs: 1e30 };
    await env.store.applyMerged(mergeSyncDocuments(docFromSnap(await env.store.loadLocalDoc(), DEV_A), poisoned), undefined);
    expect(env.store.getTimelineCutoffSync()).toBe(0);

    // Engine loads the local doc, then (while read() is in flight) the user clears the timeline again.
    expect(await env.store.advanceTimelineCutoff(1_000)).toBe(true);
    const staleSnap = await env.store.loadLocalDoc();
    expect(await env.store.advanceTimelineCutoff(2_000)).toBe(true);
    const remote = { ...createEmptySyncDocument(DEV_R, NOW), timelineCutoffMs: 1_500 };
    const d = await env.store.applyMerged(mergeSyncDocuments(docFromSnap(staleSnap, DEV_A), remote), undefined);
    expect(d.hasConcurrentLocalEdits).toBe(true);
    expect(env.store.getTimelineCutoffSync()).toBe(2_000);
    // Re-merge with the fresh local doc: no longer concurrent.
    const d2 = await env.store.applyMerged(mergeSyncDocuments(docFromSnap(await env.store.loadLocalDoc(), DEV_A), remote), undefined);
    expect(d2.hasConcurrentLocalEdits).toBe(false);

    // End-to-end: the racing clear is uploaded within the SAME engine run.
    const cloud = makeCloud();
    let raced = false;
    const racing: CloudFileProvider = {
      ...cloud.provider,
      read: async (inm, sig) => {
        if (!raced) {
          raced = true;
          await env.store.advanceTimelineCutoff(3_000);
        }
        return cloud.provider.read(inm, sig);
      },
    };
    await cloud.provider.write(await serializeSyncDocumentBytes({ ...createEmptySyncDocument(DEV_R, NOW), timelineCutoffMs: 1_500 }), null);
    const res = await makeEngine(env, racing).run('manual');
    expect(res.uploaded).toBe(true);
    expect((await cloud.lastDoc()).timelineCutoffMs).toBe(3_000);
    expect(await env.store.getDirtyCount()).toBe(0);
    env.db.close();
  });
});
