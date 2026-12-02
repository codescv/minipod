/**
 * IdbSyncStore regressions for the sync payload-size & GC optimisation (slim PLAYED progress,
 * transparent gzip, synced timeline watermark, GC restamps, no orphan ping-pong). Mirrors
 * `packages/host-node/src/db/sync-size-gc.test.ts`.
 */
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import {
  createEmptySyncDocument,
  episodeKey,
  feedKey,
  HybridLogicalClock,
  isGzipBytes,
  parseSyncDocumentBytes,
  serializeSyncDocumentBytes,
  SyncEngine,
  type ApplyDecisions,
  type CloudFileProvider,
  type DeviceId,
  type EpisodeKey,
  type ParsedFeed,
  type ProgressRecord,
  type SyncDocument,
  type SyncEntityMaps,
} from '@minipod/core';
import { openMiniPodDb } from './idb';
import { IdbSyncStore } from './IdbSyncStore';

const NOW = 1_750_000_000_000;
const D_REMOTE: DeviceId = 'd_remote000000000000000000000001';
const FEED_URL = 'https://gc.example/rss.xml';
const FK = feedKey(FEED_URL);
const ek = (i: number | string): EpisodeKey => episodeKey(FK, `ep-${i}`);

function parsedFeed(count: number): ParsedFeed {
  return {
    type: 'rss20',
    title: 'GC Show',
    episodes: Array.from({ length: count }, (_, i) => ({
      identity: `ep-${i + 1}`,
      guid: `ep-${i + 1}`,
      title: `Episode ${i + 1}`,
      enclosureUrl: `https://cdn.gc.example/ep${i + 1}.mp3`,
      enclosureMime: 'audio/mpeg',
      durationMs: (i + 1) * 60_000,
      pubDate: NOW - (count - i) * 86_400_000,
      mediaType: 'AUDIO' as const,
    })),
  };
}

interface Clock {
  now: number;
}

let dbSeq = 0;
async function makeStore(
  clock: Clock,
  opts?: { readonly name?: string; readonly getCurrentEpisodeKey?: () => EpisodeKey | undefined },
) {
  const db = await openMiniPodDb(new IDBFactory(), `sync-size-gc-${opts?.name ?? 'store'}-${dbSeq++}`);
  const hlc = new HybridLogicalClock(0, () => clock.now);
  const store = new IdbSyncStore({
    db,
    hlc,
    appVersion: '0.1.0',
    defaultDeviceName: opts?.name ?? 'Pixel',
    ...(opts?.getCurrentEpisodeKey ? { getCurrentEpisodeKey: opts.getCurrentEpisodeKey } : {}),
  });
  const st = await store.init();
  return { db, hlc, store, deviceId: st.deviceId };
}

async function seedFeed(
  store: IdbSyncStore,
  clock: Clock,
  episodes = 5,
  markSyncDirty = false,
): Promise<void> {
  await store.upsertParsedFeed({
    feedKey: FK,
    kind: 'RSS',
    url: FEED_URL,
    subscribed: true,
    parsed: parsedFeed(episodes),
    nowWallMs: clock.now,
    markSyncDirty,
  });
}

function progress(
  key: EpisodeKey,
  p: Partial<ProgressRecord> & Pick<ProgressRecord, 'state' | 'updatedAt' | 'deviceId'>,
): ProgressRecord {
  return { episodeKey: key, feedKey: FK, positionMs: 0, ...p };
}

/** A merged document built from the local entity maps (so `applyMerged` keeps everything else). */
function docFromMaps(maps: SyncEntityMaps, patch: Partial<SyncDocument> = {}): SyncDocument {
  return {
    ...createEmptySyncDocument(D_REMOTE, NOW),
    devices: { [D_REMOTE]: { name: 'Remote', app: 'minipod/0.1.0', lastSeenAt: NOW } },
    subscriptions: maps.subscriptions,
    queue: maps.queue,
    progress: maps.progress,
    ...(maps.timelineCutoffMs !== undefined ? { timelineCutoffMs: maps.timelineCutoffMs } : {}),
    ...patch,
  };
}

/** In-memory etag-based cloud file (304 when `ifNoneMatch` matches) recording every upload. */
function makeCloud(initial?: Uint8Array) {
  const state = {
    bytes: initial ?? (null as Uint8Array | null),
    etag: initial ? 'v1' : 'v0',
    seq: initial ? 1 : 0,
    writes: [] as Uint8Array[],
    reads: [] as string[],
  };
  const provider: CloudFileProvider = {
    id: 'webdav',
    supportsNativeConditionalWrite: true,
    supportsCheapHead: true,
    probe: async () => ({ ok: true, exists: state.bytes !== null, etag: state.bytes ? state.etag : null }),
    head: async () => (state.bytes ? state.etag : null),
    read: async (ifNoneMatch) => {
      if (!state.bytes) {
        state.reads.push('missing');
        return { kind: 'missing' };
      }
      if (ifNoneMatch === state.etag) {
        state.reads.push('not-modified');
        return { kind: 'not-modified' };
      }
      state.reads.push('blob');
      return { kind: 'blob', bytes: state.bytes, etag: state.etag };
    },
    write: async (bytes, ifMatch) => {
      if (state.bytes !== null ? ifMatch !== state.etag : ifMatch !== null && ifMatch !== state.etag) {
        return { kind: 'conflict' };
      }
      state.bytes = bytes.slice();
      state.writes.push(state.bytes);
      state.seq += 1;
      state.etag = `v${state.seq}`;
      return { kind: 'ok', newEtag: state.etag };
    },
  };
  return { state, provider, lastDoc: async () => parseSyncDocumentBytes(state.bytes!) };
}

function makeEngine(
  store: IdbSyncStore,
  hlc: HybridLogicalClock,
  provider: CloudFileProvider,
  clock: Clock,
  extra?: { maxProgressEntries?: number; onDecisions?: (d: ApplyDecisions) => void },
): SyncEngine {
  return new SyncEngine({
    store,
    provider,
    hlc,
    backgroundSync: true,
    now: () => clock.now,
    ...(extra?.maxProgressEntries !== undefined ? { gcOptions: { maxProgressEntries: extra.maxProgressEntries } } : {}),
    ...(extra?.onDecisions ? { onDecisions: extra.onDecisions } : {}),
  });
}

describe('IdbSyncStore sync size & GC regressions', () => {
  it('1. loadLocalDoc emits slim PLAYED entries (no identity/durationMs, numeric playedAt) and never `playedAt: null` on non-PLAYED', async () => {
    const clock = { now: NOW };
    const { store, deviceId, db } = await makeStore(clock);
    await seedFeed(store, clock);
    const t1 = NOW - 5_000;
    await store.upsertProgress(
      progress(ek(1), { state: 'PLAYED', updatedAt: t1, deviceId, durationMs: 60_000 }),
      { syncDirty: false, identity: 'ep-1' },
    );
    await store.upsertProgress(
      progress(ek(2), { state: 'PLAYED', updatedAt: t1 + 1, playedAt: t1 - 999, deviceId, durationMs: 120_000 }),
      { syncDirty: false, identity: 'ep-2' },
    );
    await store.upsertProgress(
      progress(ek(3), { state: 'IN_PROGRESS', positionMs: 33_000, updatedAt: t1 + 2, deviceId, durationMs: 180_000 }),
      { syncDirty: false, identity: 'ep-3' },
    );
    // Stored local PLAYED row is fat with `playedAt: null`.
    expect(await store.getProgressRecord(ek(1))).toMatchObject({ identity: 'ep-1', durationMs: 60_000, playedAt: null });

    const { items } = (await store.loadLocalDoc()).maps.progress;
    expect(items[ek(1)]).toEqual({ feedKey: FK, positionMs: 0, state: 'PLAYED', updatedAt: t1, deviceId, playedAt: t1 });
    expect(items[ek(2)]).toEqual({
      feedKey: FK,
      positionMs: 0,
      state: 'PLAYED',
      updatedAt: t1 + 1,
      deviceId,
      playedAt: t1 - 999,
    });
    expect(items[ek(3)]).toEqual({
      feedKey: FK,
      positionMs: 33_000,
      state: 'IN_PROGRESS',
      updatedAt: t1 + 2,
      deviceId,
      identity: 'ep-3',
      durationMs: 180_000,
    });
    expect('playedAt' in items[ek(3)]!).toBe(false);
    db.close();
  });

  it('2. applyMerged: an equal slim remote PLAYED never rewrites the fat clean local row; a newer slim PLAYED winner keeps local identity/duration', async () => {
    const clock = { now: NOW };
    const { store, db } = await makeStore(clock);
    await seedFeed(store, clock);
    const t1 = NOW - 10_000;
    await store.upsertProgress(
      progress(ek(1), { state: 'PLAYED', updatedAt: t1, deviceId: D_REMOTE, durationMs: 60_000 }),
      { syncDirty: false, identity: 'ep-1' },
    );
    await store.upsertProgress(
      progress(ek(2), { state: 'IN_PROGRESS', positionMs: 7_000, updatedAt: t1, deviceId: D_REMOTE, durationMs: 120_000 }),
      { syncDirty: false, identity: 'ep-2' },
    );
    const before1 = await store.getProgressRecord(ek(1));

    const maps = (await store.loadLocalDoc()).maps;
    const merged = docFromMaps(maps, {
      progress: {
        floor: 0,
        items: {
          ...maps.progress.items,
          [ek(1)]: { feedKey: FK, positionMs: 0, state: 'PLAYED', updatedAt: t1, deviceId: D_REMOTE, playedAt: t1 },
          [ek(2)]: { feedKey: FK, positionMs: 0, state: 'PLAYED', updatedAt: t1 + 500, deviceId: D_REMOTE, playedAt: t1 + 500 },
        },
      },
    });
    const decisions = await store.applyMerged(merged, undefined);

    expect(decisions.changed?.progressEpisodeKeys ?? []).not.toContain(ek(1));
    expect(await store.getProgressRecord(ek(1))).toEqual(before1);
    expect(decisions.changed?.progressEpisodeKeys).toContain(ek(2));
    expect(await store.getProgressRecord(ek(2))).toMatchObject({
      state: 'PLAYED',
      updatedAt: t1 + 500,
      identity: 'ep-2',
      durationMs: 120_000,
      syncDirty: 0,
    });

    // Re-applying the same merged doc is a no-op for both.
    const again = await store.applyMerged(merged, undefined);
    expect(again.changed?.progressEpisodeKeys ?? []).toEqual([]);
    db.close();
  });

  it('3. zero ping-pong over gzip uploads, including joining a LEGACY fat pretty-printed remote doc', async () => {
    const clock = { now: NOW };
    const a = await makeStore(clock, { name: 'A' });
    const b = await makeStore(clock, { name: 'B' });
    await seedFeed(a.store, clock, 5, true);
    await a.store.upsertProgress(
      progress(ek(1), { state: 'PLAYED', updatedAt: a.hlc.now(), deviceId: a.deviceId, durationMs: 60_000 }),
      { syncDirty: true, identity: 'ep-1' },
    );
    await a.store.upsertProgress(
      progress(ek(2), { state: 'IN_PROGRESS', positionMs: 9_000, updatedAt: a.hlc.now(), deviceId: a.deviceId, durationMs: 120_000 }),
      { syncDirty: true, identity: 'ep-2' },
    );
    const cloud = makeCloud();
    const engA = makeEngine(a.store, a.hlc, cloud.provider, clock);
    const engB = makeEngine(b.store, b.hlc, cloud.provider, clock);

    expect((await engA.run('manual')).uploaded).toBe(true);
    await engB.run('manual'); // pulls (and registers B via heartbeat upload)
    await engA.run('manual');
    expect((await b.store.getProgressRecord(ek(1)))?.state).toBe('PLAYED');
    expect((await b.store.getProgressRecord(ek(2)))?.positionMs).toBe(9_000);

    const writesAfterConvergence = cloud.state.writes.length;
    for (let i = 0; i < 2; i++) {
      clock.now += 60_000;
      expect((await engA.run('periodic')).uploaded).toBe(false);
      expect((await engB.run('periodic')).uploaded).toBe(false);
      expect((await engA.run('manual')).uploaded).toBe(false);
      expect((await engB.run('manual')).uploaded).toBe(false);
    }
    expect(cloud.state.writes.length).toBe(writesAfterConvergence);
    expect(await a.store.getDirtyCount()).toBe(0);
    expect(await b.store.getDirtyCount()).toBe(0);

    for (const w of cloud.state.writes) {
      expect(isGzipBytes(w)).toBe(true);
      await expect(parseSyncDocumentBytes(w)).resolves.toBeDefined();
    }
    const uploaded = await cloud.lastDoc();
    expect(uploaded.progress.items[ek(1)]).not.toHaveProperty('identity');
    expect(uploaded.progress.items[ek(1)]).not.toHaveProperty('durationMs');
    expect(uploaded.progress.items[ek(2)]).toMatchObject({ identity: 'ep-2', durationMs: 120_000 });
    expect(uploaded.progress.items[ek(2)]).not.toHaveProperty('playedAt');

    // LEGACY: fat, pretty-printed, uncompressed remote doc with `playedAt: null` everywhere.
    const tLegacy = NOW - 3_600_000;
    const legacyDoc = {
      ...createEmptySyncDocument(D_REMOTE, tLegacy),
      rev: 7,
      hlcMax: tLegacy + 10,
      devices: { [D_REMOTE]: { name: 'Old Desktop', app: 'minipod/0.1.0', lastSeenAt: clock.now } },
      subscriptions: {
        floor: 0,
        items: { [FK]: { url: FEED_URL, movedTo: null, title: 'GC Show', updatedAt: tLegacy, deleted: false, deviceId: D_REMOTE } },
      },
      progress: {
        floor: 0,
        items: {
          [ek(1)]: {
            feedKey: FK,
            identity: 'ep-1',
            positionMs: 0,
            durationMs: 60_000,
            state: 'PLAYED',
            playedAt: null,
            updatedAt: tLegacy + 1,
            deviceId: D_REMOTE,
          },
          [ek(3)]: {
            feedKey: FK,
            identity: 'ep-3',
            positionMs: 12_000,
            durationMs: 180_000,
            state: 'IN_PROGRESS',
            playedAt: null,
            updatedAt: tLegacy + 2,
            deviceId: D_REMOTE,
          },
        },
      },
    };
    const legacyCloud = makeCloud(new TextEncoder().encode(JSON.stringify(legacyDoc, null, 2)));
    const c = await makeStore(clock, { name: 'C' });
    const engC = makeEngine(c.store, c.hlc, legacyCloud.provider, clock);
    await engC.run('manual');
    // Joining device is unregistered -> exactly one heartbeat/migration upload.
    expect(legacyCloud.state.writes.length).toBe(1);
    for (let i = 0; i < 3; i++) {
      clock.now += 60_000;
      expect((await engC.run(i % 2 === 0 ? 'manual' : 'periodic')).uploaded).toBe(false);
    }
    expect(legacyCloud.state.writes.length).toBe(1);
    expect((await c.store.getProgressRecord(ek(1)))?.state).toBe('PLAYED');
    expect((await c.store.getProgressRecord(ek(3)))).toMatchObject({ positionMs: 12_000, identity: 'ep-3' });
    expect(isGzipBytes(legacyCloud.state.writes[0]!)).toBe(true);
    const migrated = await legacyCloud.lastDoc();
    expect(migrated.progress.items[ek(1)]).not.toHaveProperty('identity');
    expect(migrated.progress.items[ek(1)]).not.toHaveProperty('durationMs');
    expect(migrated.progress.items[ek(3)]).not.toHaveProperty('playedAt');
    expect(migrated.devices[c.deviceId]).toBeDefined();

    a.db.close();
    b.db.close();
    c.db.close();
  });

  it('4. timeline cutoff: monotone + dirty, markClean coverage, applyMerged max, markAllDirty, setSyncState retention, and engine A -> B propagation without ping-pong', async () => {
    const clock = { now: NOW };
    const { store, db } = await makeStore(clock);
    expect(await store.getTimelineCutoff()).toBe(0);
    expect(await store.getDirtyCount()).toBe(0);
    expect((await store.loadLocalDoc()).dirty.timelineCutoff).toBeFalsy();
    expect((await store.loadLocalDoc()).maps.timelineCutoffMs).toBeUndefined();

    const c1 = NOW - 1_000_000;
    expect(await store.advanceTimelineCutoff(c1)).toBe(true);
    expect(await store.advanceTimelineCutoff(c1)).toBe(false);
    expect(await store.advanceTimelineCutoff(c1 - 1)).toBe(false);
    expect(await store.advanceTimelineCutoff(0)).toBe(false);
    expect(await store.getTimelineCutoff()).toBe(c1);
    expect(await store.getDirtyCount()).toBe(1);
    let snap = await store.loadLocalDoc();
    expect(snap.dirty.timelineCutoff).toBe(true);
    expect(snap.maps.timelineCutoffMs).toBe(c1);

    // setSyncState never drops the watermark or its dirty flag.
    await store.setSyncState({ deviceName: 'Renamed', remoteEtag: 'etag-x', floors: { subscriptions: 0, queue: 0, progress: 0 } });
    expect(await store.getTimelineCutoff()).toBe(c1);
    expect((await store.loadLocalDoc()).dirty.timelineCutoff).toBe(true);

    // markClean clears only when the pushed value covers the local one.
    await store.markClean({ ...snap.maps, timelineCutoffMs: c1 - 1 });
    expect((await store.loadLocalDoc()).dirty.timelineCutoff).toBe(true);
    const { timelineCutoffMs: _drop, ...mapsWithoutCutoff } = snap.maps;
    void _drop;
    await store.markClean(mapsWithoutCutoff);
    expect((await store.loadLocalDoc()).dirty.timelineCutoff).toBe(true);
    await store.markClean(snap.maps);
    expect((await store.loadLocalDoc()).dirty.timelineCutoff).toBeFalsy();
    expect(await store.getDirtyCount()).toBe(0);

    // markAllDirty re-marks it.
    await store.markAllDirty();
    expect((await store.loadLocalDoc()).dirty.timelineCutoff).toBe(true);
    await store.markClean(snap.maps);
    expect(await store.getDirtyCount()).toBe(0);

    // applyMerged advances from merged (clean), never regresses, reports changed.timelineCutoffMs.
    snap = await store.loadLocalDoc();
    const c2 = c1 + 50_000;
    let d = await store.applyMerged(docFromMaps(snap.maps, { timelineCutoffMs: c2 }), undefined);
    expect(d.changed?.timelineCutoffMs).toBe(c2);
    expect(await store.getTimelineCutoff()).toBe(c2);
    expect((await store.loadLocalDoc()).dirty.timelineCutoff).toBeFalsy();
    d = await store.applyMerged(docFromMaps(snap.maps, { timelineCutoffMs: c2 - 10 }), undefined);
    expect(d.changed?.timelineCutoffMs).toBeUndefined();
    expect(await store.getTimelineCutoff()).toBe(c2);
    const { timelineCutoffMs: _drop2, ...noCutoff } = snap.maps;
    void _drop2;
    d = await store.applyMerged(docFromMaps(noCutoff), undefined);
    expect(d.changed?.timelineCutoffMs).toBeUndefined();
    expect(await store.getTimelineCutoff()).toBe(c2);

    // A newer dirty local value survives a lower merged one and stays dirty.
    const c3 = c2 + 50_000;
    expect(await store.advanceTimelineCutoff(c3)).toBe(true);
    d = await store.applyMerged(docFromMaps(noCutoff, { timelineCutoffMs: c2 + 1 }), undefined);
    expect(d.changed?.timelineCutoffMs).toBeUndefined();
    expect(await store.getTimelineCutoff()).toBe(c3);
    expect((await store.loadLocalDoc()).dirty.timelineCutoff).toBe(true);
    db.close();

    // Engine: device A clears the timeline -> upload carries it -> device B adopts it -> silence.
    const a = await makeStore(clock, { name: 'A' });
    const b = await makeStore(clock, { name: 'B' });
    const cloud = makeCloud();
    const bDecisions: ApplyDecisions[] = [];
    const engA = makeEngine(a.store, a.hlc, cloud.provider, clock);
    const engB = makeEngine(b.store, b.hlc, cloud.provider, clock, { onDecisions: (x) => bDecisions.push(x) });
    await engA.run('manual');
    await engB.run('manual');
    await engA.run('manual');

    const cutoff = NOW - 123_456;
    expect(await a.store.advanceTimelineCutoff(cutoff)).toBe(true);
    const writesBefore = cloud.state.writes.length;
    expect((await engA.run('manual')).uploaded).toBe(true);
    expect(cloud.state.writes.length).toBe(writesBefore + 1);
    expect((await cloud.lastDoc()).timelineCutoffMs).toBe(cutoff);
    expect(await a.store.getDirtyCount()).toBe(0);

    await engB.run('manual');
    expect(await b.store.getTimelineCutoff()).toBe(cutoff);
    expect(bDecisions.some((x) => x.changed?.timelineCutoffMs === cutoff)).toBe(true);
    expect((await b.store.loadLocalDoc()).dirty.timelineCutoff).toBeFalsy();

    const settled = cloud.state.writes.length;
    for (let i = 0; i < 2; i++) {
      clock.now += 60_000;
      expect((await engA.run('manual')).uploaded).toBe(false);
      expect((await engB.run('manual')).uploaded).toBe(false);
    }
    expect(cloud.state.writes.length).toBe(settled);
    a.db.close();
    b.db.close();
  });

  it('5. applyProgressRestamps only bumps non-PLAYED rows whose updatedAt === fromUpdatedAt and leaves dirty flags alone', async () => {
    const clock = { now: NOW };
    const { store, deviceId, db } = await makeStore(clock);
    await seedFeed(store, clock, 6);
    await store.upsertProgress(progress(ek(1), { state: 'IN_PROGRESS', positionMs: 1_000, updatedAt: 100, deviceId }), { syncDirty: false });
    await store.upsertProgress(progress(ek(2), { state: 'PLAYED', updatedAt: 100, deviceId }), { syncDirty: false });
    await store.upsertProgress(progress(ek(3), { state: 'IN_PROGRESS', positionMs: 3_000, updatedAt: 200, deviceId }), { syncDirty: false });
    await store.upsertProgress(progress(ek(4), { state: 'NEW', updatedAt: 100, deviceId }), { syncDirty: true });
    await store.upsertProgress(progress(ek(5), { state: 'IN_PROGRESS', positionMs: 5_000, updatedAt: 300, deviceId }), { syncDirty: false });

    await store.applyProgressRestamps([
      { episodeKey: ek(1), fromUpdatedAt: 100, toUpdatedAt: 500 },
      { episodeKey: ek(2), fromUpdatedAt: 100, toUpdatedAt: 500 },
      { episodeKey: ek(3), fromUpdatedAt: 150, toUpdatedAt: 500 }, // concurrent local edit -> untouched
      { episodeKey: ek(4), fromUpdatedAt: 100, toUpdatedAt: 500 },
      { episodeKey: ek(5), fromUpdatedAt: 300, toUpdatedAt: 200 }, // never moves backwards
      { episodeKey: ek(6), fromUpdatedAt: 100, toUpdatedAt: 500 }, // missing row
    ]);

    expect(await store.getProgressRecord(ek(1))).toMatchObject({ updatedAt: 500, syncDirty: 0, positionMs: 1_000 });
    expect(await store.getProgressRecord(ek(2))).toMatchObject({ updatedAt: 100, syncDirty: 0 });
    expect(await store.getProgressRecord(ek(3))).toMatchObject({ updatedAt: 200, syncDirty: 0 });
    expect(await store.getProgressRecord(ek(4))).toMatchObject({ updatedAt: 500, syncDirty: 1 });
    expect(await store.getProgressRecord(ek(5))).toMatchObject({ updatedAt: 300, syncDirty: 0 });
    expect(await store.getProgressRecord(ek(6))).toBeUndefined();
    await store.applyProgressRestamps([]);
    db.close();
  });

  it('6. GC head-of-line: ancient IN_PROGRESS is retained at floor + 1 (persisted locally), stays above the floor across 304 + dirty uploads, and a newer offline edit still wins', async () => {
    const clock = { now: NOW };
    const a = await makeStore(clock, { name: 'A' });
    await seedFeed(a.store, clock, 10, true);
    const t0 = NOW - 10_000_000;
    const ancient = ek(10);
    await a.store.upsertProgress(
      progress(ancient, { state: 'IN_PROGRESS', positionMs: 42_000, updatedAt: t0, deviceId: a.deviceId, durationMs: 600_000 }),
      { syncDirty: true, identity: 'ep-10' },
    );
    for (let i = 1; i <= 8; i++) {
      await a.store.upsertProgress(progress(ek(i), { state: 'PLAYED', updatedAt: t0 + i * 1_000, deviceId: a.deviceId }), {
        syncDirty: true,
      });
    }
    const cloud = makeCloud();
    const engA = makeEngine(a.store, a.hlc, cloud.provider, clock, { maxProgressEntries: 5 });

    expect((await engA.run('manual')).uploaded).toBe(true);
    const doc1 = await cloud.lastDoc();
    const floor = t0 + 4_000; // 9 entries, cap 5 -> the 4 oldest PLAYED evicted
    expect(doc1.progress.floor).toBe(floor);
    expect(Object.keys(doc1.progress.items)).toHaveLength(5);
    for (let i = 1; i <= 4; i++) expect(doc1.progress.items[ek(i)]).toBeUndefined();
    expect(doc1.progress.items[ancient]).toMatchObject({ state: 'IN_PROGRESS', positionMs: 42_000, updatedAt: floor + 1 });

    // Restamp persisted locally (clean), evicted PLAYED rows purged locally.
    expect(await a.store.getProgressRecord(ancient)).toMatchObject({ updatedAt: floor + 1, syncDirty: 0 });
    for (let i = 1; i <= 4; i++) expect(await a.store.getProgressRecord(ek(i))).toBeUndefined();
    expect(await a.store.getDirtyCount()).toBe(0);

    // Dirty another row; remote unchanged -> 304 path upload still carries ancient above the floor.
    await a.store.upsertProgress(progress(ek(8), { state: 'PLAYED', updatedAt: a.hlc.now(), deviceId: a.deviceId }), {
      syncDirty: true,
    });
    const readsBefore = cloud.state.reads.length;
    expect((await engA.run('manual')).uploaded).toBe(true);
    expect(cloud.state.reads.slice(readsBefore)).toContain('not-modified');
    const doc2 = await cloud.lastDoc();
    expect(doc2.progress.floor).toBe(floor);
    expect(doc2.progress.items[ancient]?.updatedAt).toBe(floor + 1);
    for (const [key, p] of Object.entries(doc2.progress.items)) {
      expect({ key, above: p.updatedAt > doc2.progress.floor }).toEqual({ key, above: true });
    }
    expect(await a.store.getProgressRecord(ancient)).toMatchObject({ updatedAt: floor + 1, syncDirty: 0 });

    // Device B edited the same entry offline (updatedAt > floor + 1) -> wins on both devices.
    const b = await makeStore(clock, { name: 'B' });
    const offlineTs = floor + 50_000;
    await b.store.upsertProgress(
      progress(ancient, { state: 'IN_PROGRESS', positionMs: 99_000, updatedAt: offlineTs, deviceId: b.deviceId }),
      { syncDirty: true, identity: 'ep-10' },
    );
    const engB = makeEngine(b.store, b.hlc, cloud.provider, clock, { maxProgressEntries: 5 });
    expect((await engB.run('manual')).uploaded).toBe(true);
    expect((await cloud.lastDoc()).progress.items[ancient]).toMatchObject({ positionMs: 99_000, updatedAt: offlineTs });
    await engA.run('manual');
    expect(await a.store.getProgressRecord(ancient)).toMatchObject({ positionMs: 99_000, updatedAt: offlineTs });
    expect(await b.store.getProgressRecord(ancient)).toMatchObject({ positionMs: 99_000, updatedAt: offlineTs });
    a.db.close();
    b.db.close();
  });

  it('7. hard-deleting a GC\'d feed keeps its progress rows, and PLAYED rows without a local feed row (preview feeds) are still materialised', async () => {
    const clock = { now: NOW };
    const { store, deviceId, db } = await makeStore(clock);
    await seedFeed(store, clock, 5);
    await store.upsertProgress(progress(ek(1), { state: 'PLAYED', updatedAt: 400, deviceId }), { syncDirty: false });
    await store.upsertProgress(progress(ek(2), { state: 'IN_PROGRESS', positionMs: 2_000, updatedAt: 401, deviceId }), { syncDirty: false });
    await store.upsertProgress(progress(ek(3), { state: 'PLAYED', updatedAt: 402, deviceId }), { syncDirty: false });
    // Unsubscribed, clean, tombstoned at 500 (below the floor 1000).
    const feedRec = await db.get('feeds', FK);
    await db.put('feeds', { ...feedRec!, subscribedNum: 0, deletedAt: 500, updatedAt: 500, syncDirty: 0 });

    const before = (await store.loadLocalDoc()).maps.progress.items;
    await store.purgeBelowFloors({ subscriptions: 1_000, queue: 0, progress: 0 });
    expect(await store.getFeedRecord(FK)).toBeUndefined();
    // Clean local progress keeps mirroring the remote map 1:1 (no local-only deletes).
    expect((await store.loadLocalDoc()).maps.progress.items).toEqual(before);

    const previewFk = feedKey('https://preview-only.example/rss');
    const ePreview = episodeKey(previewFk, 'ep-x');
    const maps = (await store.loadLocalDoc()).maps;
    const merged = docFromMaps(maps, {
      subscriptions: { floor: 1_000, items: {} },
      progress: {
        floor: 0,
        items: {
          ...maps.progress.items,
          [ePreview]: { feedKey: previewFk, positionMs: 0, state: 'PLAYED', updatedAt: 300, deviceId: D_REMOTE, playedAt: 300 },
        },
      },
    });
    const d = await store.applyMerged(merged, undefined);
    expect(await store.getProgressRecord(ePreview)).toMatchObject({ state: 'PLAYED', updatedAt: 300 });
    expect(d.changed?.progressEpisodeKeys ?? []).toEqual([ePreview]);
    db.close();
  });

  it('8. REGRESSION (orphan ping-pong): preview-feed PLAYED below subscriptions.floor + 304 + dirty uploads on C + idle B => zero extra uploads', async () => {
    const clockB = { now: NOW };
    const clockC = { now: NOW };
    const b = await makeStore(clockB, { name: 'B' });
    const c = await makeStore(clockC, { name: 'C' });
    const previewFk = feedKey('https://preview-only.example/rss');
    const ePreview = episodeKey(previewFk, 'ep-preview');
    const otherFk = feedKey('https://other.example/rss');
    const T = NOW - 10_000_000;
    const seedDoc: SyncDocument = {
      ...createEmptySyncDocument(D_REMOTE, NOW - 1_000),
      rev: 3,
      hlcMax: NOW - 1_000,
      devices: { [D_REMOTE]: { name: 'Remote', app: 'minipod/0.1.0', lastSeenAt: NOW - 1_000 } },
      subscriptions: { floor: NOW - 5_000_000, items: {} },
      progress: {
        floor: 0,
        items: { [ePreview]: { feedKey: previewFk, positionMs: 0, state: 'PLAYED', playedAt: T, updatedAt: T, deviceId: D_REMOTE } },
      },
    };
    const cloud = makeCloud(await serializeSyncDocumentBytes(seedDoc));
    const engB = makeEngine(b.store, b.hlc, cloud.provider, clockB);
    const engC = makeEngine(c.store, c.hlc, cloud.provider, clockC);

    await engB.run('manual');
    await engC.run('manual');
    expect(await b.store.getProgressRecord(ePreview)).toMatchObject({ state: 'PLAYED' });
    expect(await c.store.getProgressRecord(ePreview)).toMatchObject({ state: 'PLAYED' });
    await engB.run('manual');
    await engC.run('manual');
    const settled = cloud.state.writes.length;
    expect((await engB.run('periodic')).uploaded).toBe(false);
    expect((await engC.run('periodic')).uploaded).toBe(false);

    for (let i = 1; i <= 3; i++) {
      clockB.now += 60_000;
      clockC.now += 60_000;
      await c.store.upsertProgress(
        { episodeKey: episodeKey(otherFk, `ep-${i}`), feedKey: otherFk, positionMs: i * 1_000, state: 'IN_PROGRESS', updatedAt: c.hlc.now(), deviceId: c.deviceId },
        { syncDirty: true },
      );
      const readsBefore = cloud.state.reads.length;
      expect((await engC.run('manual')).uploaded).toBe(true);
      expect(cloud.state.reads.slice(readsBefore)[0]).toBe('not-modified'); // the 304 + dirty path
      expect((await cloud.lastDoc()).progress.items[ePreview]).toBeDefined();
      expect((await engB.run('periodic')).uploaded).toBe(false);
    }
    expect(cloud.state.writes.length).toBe(settled + 3);
    b.db.close();
    c.db.close();
  });
  it('9. timeline cutoff: rejects unsafe values and flags a clearTimeline that raced provider.read() as a concurrent local edit', async () => {
    const clock = { now: NOW };
    const { store, hlc, db } = await makeStore(clock);
    for (const v of [1e30, Number.MAX_SAFE_INTEGER + 2, Number.NaN, Number.POSITIVE_INFINITY, -1, 0]) {
      expect(await store.advanceTimelineCutoff(v)).toBe(false);
    }
    expect(await store.getTimelineCutoff()).toBe(0);
    await store.applyMerged(docFromMaps((await store.loadLocalDoc()).maps, { timelineCutoffMs: 1e30 }), undefined);
    expect(await store.getTimelineCutoff()).toBe(0);

    expect(await store.advanceTimelineCutoff(1_000)).toBe(true);
    const stale = (await store.loadLocalDoc()).maps;
    expect(await store.advanceTimelineCutoff(2_000)).toBe(true);
    const d = await store.applyMerged(docFromMaps(stale, { timelineCutoffMs: 1_500 }), undefined);
    expect(d.hasConcurrentLocalEdits).toBe(true);
    expect(await store.getTimelineCutoff()).toBe(2_000);
    const d2 = await store.applyMerged(docFromMaps((await store.loadLocalDoc()).maps, { timelineCutoffMs: 2_000 }), undefined);
    expect(d2.hasConcurrentLocalEdits).toBe(false);

    const cloud = makeCloud(await serializeSyncDocumentBytes({ ...createEmptySyncDocument(D_REMOTE, NOW), timelineCutoffMs: 1_500 }));
    let raced = false;
    const racing: CloudFileProvider = {
      ...cloud.provider,
      read: async (inm, sig) => {
        if (!raced) {
          raced = true;
          await store.advanceTimelineCutoff(3_000);
        }
        return cloud.provider.read(inm, sig);
      },
    };
    const res = await makeEngine(store, hlc, racing, clock).run('manual');
    expect(res.uploaded).toBe(true);
    expect((await cloud.lastDoc()).timelineCutoffMs).toBe(3_000);
    expect(await store.getDirtyCount()).toBe(0);
    db.close();
  });
});
