/**
 * IdbSyncStore: synced cross-device `activeEpisode` LWW register. Mirrors the semantics of
 * `packages/host-node/src/db/SqliteSyncStore.ts` (set/get, local-folder exclusion, dirty tracking,
 * remote adoption with stub materialisation, concurrent-edit detection, markClean / markAllDirty,
 * and a zero-ping-pong SyncEngine round-trip).
 */
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import {
  createEmptySyncDocument,
  episodeKey,
  feedKey,
  HybridLogicalClock,
  parseSyncDocumentBytes,
  SyncEngine,
  type ApplyDecisions,
  type CloudFileProvider,
  type DeviceId,
  type EpisodeKey,
  type ParsedFeed,
  type SyncActiveEpisode,
  type SyncDocument,
  type SyncEntityMaps,
} from '@minipod/core';
import { openMiniPodDb } from './idb';
import { IdbSyncStore } from './IdbSyncStore';

const NOW = 1_750_000_000_000;
const D_REMOTE: DeviceId = 'd_remote000000000000000000000001';
const FEED_URL = 'https://active.example/rss.xml';
const FK = feedKey(FEED_URL);
const ek = (i: number | string): EpisodeKey => episodeKey(FK, `ep-${i}`);
const LOCAL_FK = 'l_localactive1';
const LOCAL_EK = episodeKey(LOCAL_FK, 'ch1.mp3');

function parsedFeed(count: number): ParsedFeed {
  return {
    type: 'rss20',
    title: 'Active Show',
    episodes: Array.from({ length: count }, (_, i) => ({
      identity: `ep-${i + 1}`,
      guid: `ep-${i + 1}`,
      title: `Episode ${i + 1}`,
      enclosureUrl: `https://cdn.active.example/ep${i + 1}.mp3`,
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
async function makeStore(clock: Clock, name = 'Pixel') {
  const db = await openMiniPodDb(new IDBFactory(), `active-episode-${name}-${dbSeq++}`);
  const hlc = new HybridLogicalClock(0, () => clock.now);
  const store = new IdbSyncStore({ db, hlc, appVersion: '0.1.0', defaultDeviceName: name });
  const st = await store.init();
  return { db, hlc, store, deviceId: st.deviceId };
}

async function seedFeed(store: IdbSyncStore, clock: Clock, episodes = 3): Promise<void> {
  await store.upsertParsedFeed({
    feedKey: FK,
    kind: 'RSS',
    url: FEED_URL,
    subscribed: true,
    parsed: parsedFeed(episodes),
    nowWallMs: clock.now,
    markSyncDirty: false,
  });
  // Clean baseline: a newly subscribed feed is sync-dirty; these tests count only the register.
  await store.markClean((await store.loadLocalDoc()).maps);
}

async function seedLocalFeed(store: IdbSyncStore, clock: Clock): Promise<void> {
  await store.upsertParsedFeed({
    feedKey: LOCAL_FK,
    kind: 'LOCAL',
    url: 'local-folder:content://tree/primary%3AAudiobooks',
    subscribed: true,
    parsed: {
      type: 'rss20',
      title: 'Audiobooks',
      episodes: [{ identity: 'ch1.mp3', title: 'Chapter 1', mediaType: 'AUDIO', enclosureUrl: 'content://doc/ch1.mp3' }],
    },
    nowWallMs: clock.now,
    markSyncDirty: false,
  });
}

function docFromMaps(maps: SyncEntityMaps, patch: Partial<SyncDocument> = {}): SyncDocument {
  return {
    ...createEmptySyncDocument(D_REMOTE, NOW),
    devices: { [D_REMOTE]: { name: 'Desktop', app: 'minipod/0.1.0', lastSeenAt: NOW } },
    subscriptions: maps.subscriptions,
    queue: maps.queue,
    progress: maps.progress,
    ...(maps.timelineCutoffMs !== undefined ? { timelineCutoffMs: maps.timelineCutoffMs } : {}),
    ...(maps.activeEpisode !== undefined ? { activeEpisode: maps.activeEpisode } : {}),
    ...patch,
  };
}

function remoteActive(key: EpisodeKey, updatedAt: number): SyncActiveEpisode {
  return {
    episodeKey: key,
    feedKey: FK,
    updatedAt,
    deviceId: D_REMOTE,
    stub: {
      identity: 'ep-9',
      title: 'Remote Episode 9',
      feedUrl: FEED_URL,
      feedTitle: 'Active Show',
      enclosureUrl: 'https://cdn.active.example/ep9.mp3',
      enclosureMime: 'audio/mpeg',
      durationMs: 540_000,
    },
  };
}

function makeCloud() {
  const state = { bytes: null as Uint8Array | null, etag: 'v0', seq: 0, writes: [] as Uint8Array[] };
  const provider: CloudFileProvider = {
    id: 'webdav',
    supportsNativeConditionalWrite: true,
    supportsCheapHead: true,
    probe: async () => ({ ok: true, exists: state.bytes !== null, etag: state.bytes ? state.etag : null }),
    head: async () => (state.bytes ? state.etag : null),
    read: async (ifNoneMatch) => {
      if (!state.bytes) return { kind: 'missing' };
      if (ifNoneMatch === state.etag) return { kind: 'not-modified' };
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
  onDecisions?: (d: ApplyDecisions) => void,
): SyncEngine {
  return new SyncEngine({
    store,
    provider,
    hlc,
    backgroundSync: true,
    now: () => clock.now,
    ...(onDecisions ? { onDecisions } : {}),
  });
}

describe('IdbSyncStore synced active episode', () => {
  it('set/get stamps HLC + deviceId + stub, marks dirty; same key is a no-op (no dirty bump); null clears', async () => {
    const clock = { now: NOW };
    const { store, deviceId, db } = await makeStore(clock);
    await seedFeed(store, clock);

    expect(await store.getActiveEpisode()).toBeUndefined();
    expect(await store.getDirtyCount()).toBe(0);
    // Absent counts as `null`: clearing an absent register is a no-op.
    expect(await store.setActiveEpisode(null)).toBe(false);
    expect(await store.getDirtyCount()).toBe(0);

    expect(await store.setActiveEpisode(ek(1))).toBe(true);
    const a1 = await store.getActiveEpisode();
    expect(a1).toEqual({
      episodeKey: ek(1),
      feedKey: FK,
      updatedAt: expect.any(Number),
      deviceId,
      stub: expect.objectContaining({
        identity: 'ep-1',
        title: 'Episode 1',
        feedUrl: FEED_URL,
        feedTitle: 'Active Show',
        enclosureUrl: 'https://cdn.active.example/ep1.mp3',
      }),
    });
    expect(await store.getDirtyCount()).toBe(1);
    expect(a1!.updatedAt).toBeGreaterThanOrEqual(NOW);

    // Same key: no write.
    await store.markClean((await store.loadLocalDoc()).maps);
    expect(await store.getDirtyCount()).toBe(0);
    expect(await store.setActiveEpisode(ek(1))).toBe(false);
    expect(await store.getDirtyCount()).toBe(0);
    expect(await store.getActiveEpisode()).toEqual(a1);

    // Unknown episode: no write.
    expect(await store.setActiveEpisode(ek('missing'))).toBe(false);
    expect(await store.getActiveEpisode()).toEqual(a1);

    // Switch: HLC strictly increases even with a frozen wall clock.
    expect(await store.setActiveEpisode(ek(2))).toBe(true);
    const a2 = await store.getActiveEpisode();
    expect(a2?.episodeKey).toBe(ek(2));
    expect(a2!.updatedAt).toBeGreaterThan(a1!.updatedAt);

    // Clear: canonical null form (no feedKey / stub).
    expect(await store.setActiveEpisode(null)).toBe(true);
    const cleared = await store.getActiveEpisode();
    expect(cleared).toEqual({ episodeKey: null, updatedAt: a2!.updatedAt + 1, deviceId });
    expect(await store.setActiveEpisode(null)).toBe(false);
    db.close();
  });

  it('never stores a local-folder (`l_…`) episode: the register keeps its prior synced value', async () => {
    const clock = { now: NOW };
    const { store, db } = await makeStore(clock);
    await seedFeed(store, clock);
    await seedLocalFeed(store, clock);

    expect(await store.setActiveEpisode(LOCAL_EK)).toBe(false);
    expect(await store.getActiveEpisode()).toBeUndefined();
    expect(await store.getDirtyCount()).toBe(0);

    expect(await store.setActiveEpisode(ek(1))).toBe(true);
    const prior = await store.getActiveEpisode();
    expect(await store.setActiveEpisode(LOCAL_EK)).toBe(false);
    expect(await store.getActiveEpisode()).toEqual(prior);
    const snap = await store.loadLocalDoc();
    expect(snap.maps.activeEpisode?.episodeKey).toBe(ek(1));
    db.close();
  });

  it('loadLocalDoc exposes maps.activeEpisode + dirty.activeEpisode; setSyncState preserves the register', async () => {
    const clock = { now: NOW };
    const { store, db } = await makeStore(clock);
    await seedFeed(store, clock);

    let snap = await store.loadLocalDoc();
    expect('activeEpisode' in snap.maps).toBe(false);
    expect(snap.dirty.activeEpisode).toBeUndefined();

    await store.setActiveEpisode(ek(3));
    await store.setSyncState({ lastPullAt: NOW, remoteEtag: 'e1' });
    snap = await store.loadLocalDoc();
    expect(snap.maps.activeEpisode?.episodeKey).toBe(ek(3));
    expect(snap.dirty.activeEpisode).toBe(true);
    expect(await store.getDirtyCount()).toBe(1);
    db.close();
  });

  it('applyMerged adopts a newer remote register on a fresh store, materialising stub feed + episode rows', async () => {
    const clock = { now: NOW };
    const { store, db } = await makeStore(clock);
    const key = ek(9);
    const maps = (await store.loadLocalDoc()).maps;
    const winner = remoteActive(key, NOW + 5);

    const decisions = await store.applyMerged(docFromMaps(maps, { activeEpisode: winner }), undefined);
    expect(decisions.changed?.activeEpisode).toBe(true);
    expect(decisions.activeEpisode).toEqual(winner);
    expect(decisions.activeEpisodeDeviceName).toBe('Desktop');
    expect(decisions.hasConcurrentLocalEdits).toBe(false);

    expect(await store.getActiveEpisode()).toEqual(winner);
    const feed = await store.getFeedRecord(FK);
    expect(feed).toMatchObject({ feedKey: FK, kind: 'RSS', subscribedNum: 0, url: FEED_URL, title: 'Active Show' });
    const row = await store.getEpisodeRow(key);
    expect(row.episode).toMatchObject({
      episodeKey: key,
      feedKey: FK,
      isStub: true,
      title: 'Remote Episode 9',
      enclosureUrl: 'https://cdn.active.example/ep9.mp3',
      mediaType: 'AUDIO',
    });
    // Adopted clean: nothing to upload.
    expect(await store.getDirtyCount()).toBe(0);
    expect((await store.loadLocalDoc()).dirty.activeEpisode).toBeUndefined();

    // Re-applying the same merged doc is a no-op (no change flag, no event).
    const again = await store.applyMerged(
      docFromMaps((await store.loadLocalDoc()).maps, { activeEpisode: winner }),
      undefined,
    );
    expect(again.changed?.activeEpisode).toBeUndefined();
    expect(again.activeEpisode).toBeUndefined();
    db.close();
  });

  it('applyMerged never adopts a local-folder register', async () => {
    const clock = { now: NOW };
    const { store, db } = await makeStore(clock);
    const maps = (await store.loadLocalDoc()).maps;
    const decisions = await store.applyMerged(
      docFromMaps(maps, {
        activeEpisode: { episodeKey: LOCAL_EK, feedKey: LOCAL_FK, updatedAt: NOW + 5, deviceId: D_REMOTE },
      }),
      undefined,
    );
    expect(decisions.changed?.activeEpisode).toBeUndefined();
    expect(await store.getActiveEpisode()).toBeUndefined();
    expect(await store.getFeedRecord(LOCAL_FK)).toBeUndefined();
    db.close();
  });

  it('applyMerged: a setActiveEpisode that raced provider.read() is kept dirty and flags hasConcurrentLocalEdits', async () => {
    const clock = { now: NOW };
    const { store, db } = await makeStore(clock);
    await seedFeed(store, clock);
    await store.setActiveEpisode(ek(1));
    const loaded = await store.loadLocalDoc();
    // Merged doc built from the loaded snapshot (contains ek(1)).
    const merged = docFromMaps(loaded.maps);

    clock.now += 1_000;
    expect(await store.setActiveEpisode(ek(2))).toBe(true);
    const local = await store.getActiveEpisode();

    const decisions = await store.applyMerged(merged, undefined);
    expect(decisions.hasConcurrentLocalEdits).toBe(true);
    expect(decisions.changed?.activeEpisode).toBeUndefined();
    expect(await store.getActiveEpisode()).toEqual(local);
    expect((await store.loadLocalDoc()).dirty.activeEpisode).toBe(true);
    db.close();
  });

  it('applyMerged: an older dirty local register loses to a newer remote one (adopted clean)', async () => {
    const clock = { now: NOW };
    const { store, db } = await makeStore(clock);
    await seedFeed(store, clock);
    await store.setActiveEpisode(ek(1));
    const winner = remoteActive(ek(2), NOW + 10);
    const decisions = await store.applyMerged(
      docFromMaps((await store.loadLocalDoc()).maps, { activeEpisode: winner }),
      undefined,
    );
    expect(decisions.hasConcurrentLocalEdits).toBe(false);
    expect(decisions.changed?.activeEpisode).toBe(true);
    expect(await store.getActiveEpisode()).toEqual(winner);
    expect(await store.getDirtyCount()).toBe(0);
    // Existing (non-stub) episode row is kept, not overwritten by the stub.
    expect((await store.getEpisodeRow(ek(2))).episode).toMatchObject({ isStub: false, title: 'Episode 2' });
    db.close();
  });

  it('markClean clears the dirty flag only when the pushed register equals the stored one', async () => {
    const clock = { now: NOW };
    const { store, db } = await makeStore(clock);
    await seedFeed(store, clock);
    await store.setActiveEpisode(ek(1));
    const pushed = (await store.loadLocalDoc()).maps;

    // A newer local switch landed during upload: stays dirty.
    await store.setActiveEpisode(ek(2));
    await store.markClean(pushed);
    expect((await store.loadLocalDoc()).dirty.activeEpisode).toBe(true);
    expect(await store.getDirtyCount()).toBe(1);

    await store.markClean((await store.loadLocalDoc()).maps);
    expect((await store.loadLocalDoc()).dirty.activeEpisode).toBeUndefined();
    expect(await store.getDirtyCount()).toBe(0);
    expect((await store.getActiveEpisode())?.episodeKey).toBe(ek(2));
    db.close();
  });

  it('markAllDirty re-dirties an existing register (and leaves an absent one alone)', async () => {
    const clock = { now: NOW };
    const { store, db } = await makeStore(clock);
    await seedFeed(store, clock);
    await store.markAllDirty();
    expect((await store.loadLocalDoc()).dirty.activeEpisode).toBeUndefined();

    await store.setActiveEpisode(ek(1));
    await store.markClean((await store.loadLocalDoc()).maps);
    expect((await store.loadLocalDoc()).dirty.activeEpisode).toBeUndefined();
    await store.markAllDirty();
    expect((await store.loadLocalDoc()).dirty.activeEpisode).toBe(true);
    db.close();
  });

  it('SyncEngine round-trip between two stores converges with zero ping-pong', async () => {
    const clock = { now: NOW };
    const a = await makeStore(clock, 'PhoneA');
    const b = await makeStore(clock, 'PhoneB');
    await seedFeed(a.store, clock);
    const cloud = makeCloud();
    const decisionsB: ApplyDecisions[] = [];
    const engA = makeEngine(a.store, a.hlc, cloud.provider, clock);
    const engB = makeEngine(b.store, b.hlc, cloud.provider, clock, (d) => decisionsB.push(d));

    expect(await a.store.setActiveEpisode(ek(2))).toBe(true);
    expect((await engA.run('manual')).uploaded).toBe(true);
    expect((await cloud.lastDoc()).activeEpisode?.episodeKey).toBe(ek(2));

    await engB.run('manual');
    await engA.run('manual');
    const onB = await b.store.getActiveEpisode();
    expect(onB).toEqual(await a.store.getActiveEpisode());
    expect(decisionsB.some((d) => d.changed?.activeEpisode && d.activeEpisode?.episodeKey === ek(2))).toBe(true);
    expect(decisionsB.find((d) => d.changed?.activeEpisode)?.activeEpisodeDeviceName).toBe('PhoneA');
    // Fresh device B can resolve the row from the stub.
    expect((await b.store.getEpisodeRow(ek(2))).episode.title).toBe('Episode 2');

    const writesAfterConvergence = cloud.state.writes.length;
    for (let i = 0; i < 2; i++) {
      clock.now += 60_000;
      expect((await engA.run('manual')).uploaded).toBe(false);
      expect((await engB.run('manual')).uploaded).toBe(false);
    }
    expect(cloud.state.writes.length).toBe(writesAfterConvergence);
    expect(await a.store.getDirtyCount()).toBe(0);
    expect(await b.store.getDirtyCount()).toBe(0);

    // B switches back: A adopts it, then everything settles again.
    clock.now += 1_000;
    expect(await b.store.setActiveEpisode(null)).toBe(true);
    expect((await engB.run('manual')).uploaded).toBe(true);
    await engA.run('manual');
    expect((await a.store.getActiveEpisode())?.episodeKey).toBeNull();
    const writesAfterClear = cloud.state.writes.length;
    clock.now += 60_000;
    expect((await engA.run('manual')).uploaded).toBe(false);
    expect((await engB.run('manual')).uploaded).toBe(false);
    expect(cloud.state.writes.length).toBe(writesAfterClear);
    a.db.close();
    b.db.close();
  });
});
