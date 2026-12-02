/**
 * SqliteSyncStore: synced cross-device `activeEpisode` LWW register (real migrations incl.
 * `004_sync_active_episode.sql`). Mirrors
 * `packages/host-android/src/storage/active-episode-sync.test.ts` (IdbSyncStore).
 */
import { DatabaseSync } from 'node:sqlite';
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
import { describe, expect, it } from 'vitest';
import { EpisodesRepository } from './repositories/episodes';
import { FeedsRepository } from './repositories/feeds';
import { loadMigrations, migrate, openDatabase, type Database } from './sqlite';
import { SqliteSyncStore } from './SqliteSyncStore';

const NOW = 1_750_000_000_000;
const DEV_A: DeviceId = 'd_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const DEV_B: DeviceId = 'd_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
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

async function makeStore(clock: Clock, name = 'Desktop', deviceId: DeviceId = DEV_A, db: Database = openDatabase(':memory:')) {
  const hlc = new HybridLogicalClock(0, () => clock.now);
  const store = new SqliteSyncStore({ db, hlc, appVersion: '0.1.0', defaultDeviceName: name });
  await store.setSyncState({ deviceId, deviceName: name });
  return {
    db,
    hlc,
    store,
    deviceId,
    feeds: new FeedsRepository(db),
    episodes: new EpisodesRepository(db),
  };
}

type Env = Awaited<ReturnType<typeof makeStore>>;

async function seedFeed(env: Env, clock: Clock, episodes = 3): Promise<void> {
  env.feeds.upsertParsedFeed({
    feedKey: FK,
    kind: 'RSS',
    url: FEED_URL,
    subscribed: true,
    deviceId: env.deviceId,
    parsed: parsedFeed(episodes),
    hlc: env.hlc,
    nowWallMs: clock.now,
    markSyncDirty: false,
  });
  // Clean baseline: these tests count only the active-episode register.
  await env.store.markClean((await env.store.loadLocalDoc()).maps);
}

function seedLocalFeed(env: Env, clock: Clock): void {
  env.feeds.upsertParsedFeed({
    feedKey: LOCAL_FK,
    kind: 'LOCAL',
    url: 'local-folder:/tmp/audiobooks',
    subscribed: true,
    parsed: {
      type: 'rss20',
      title: 'Audiobooks',
      episodes: [{ identity: 'ch1.mp3', title: 'Chapter 1', mediaType: 'AUDIO', enclosureUrl: 'file:///tmp/audiobooks/ch1.mp3' }],
    },
    hlc: env.hlc,
    nowWallMs: clock.now,
    markSyncDirty: false,
  });
}

function docFromMaps(maps: SyncEntityMaps, patch: Partial<SyncDocument> = {}): SyncDocument {
  return {
    ...createEmptySyncDocument(D_REMOTE, NOW),
    devices: { [D_REMOTE]: { name: 'Pixel', app: 'minipod/0.1.0', lastSeenAt: NOW } },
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

function makeEngine(env: Env, provider: CloudFileProvider, clock: Clock, onDecisions?: (d: ApplyDecisions) => void) {
  return new SyncEngine({
    store: env.store,
    provider,
    hlc: env.hlc,
    backgroundSync: true,
    now: () => clock.now,
    ...(onDecisions ? { onDecisions } : {}),
  });
}

describe('SqliteSyncStore synced active episode', () => {
  it('migration 004 adds the register columns (fresh db and upgrade from a db at 003)', async () => {
    const fresh = openDatabase(':memory:');
    const cols = (fresh.prepare('PRAGMA table_info(sync_state)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['active_episode_json', 'active_episode_dirty']));
    fresh.close();

    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    const all = loadMigrations();
    expect(all.some((m) => m.version === 4 && m.name === 'sync_active_episode')).toBe(true);
    expect(migrate(db, all.filter((m) => m.version <= 3))).toEqual([1, 2, 3]);
    db.prepare(
      `INSERT INTO sync_state
       (id, device_id, device_name, remote_rev, floor_subscriptions, floor_queue, floor_progress, hlc_last)
       VALUES (1, ?, 'Old Desktop', 0, 0, 0, 0, 0)`,
    ).run(DEV_A);
    expect(migrate(db)).toEqual([4]);
    expect(migrate(db)).toEqual([]);
    expect(db.prepare('SELECT active_episode_json AS j, active_episode_dirty AS d FROM sync_state WHERE id = 1').get()).toEqual({
      j: null,
      d: 0,
    });

    // The upgraded db is fully usable by the store.
    const clock = { now: NOW };
    const env = await makeStore(clock, 'Old Desktop', DEV_A, db);
    expect(await env.store.getActiveEpisode()).toBeUndefined();
    await seedFeed(env, clock);
    expect(await env.store.getDirtyCount()).toBe(0);
    expect(await env.store.setActiveEpisode(ek(1))).toBe(true);
    expect((await env.store.getActiveEpisode())?.episodeKey).toBe(ek(1));
    expect(await env.store.getDirtyCount()).toBe(1);
    db.close();
  });

  it('set/get stamps HLC + deviceId + stub, marks dirty; same key is a no-op (no dirty bump); null clears', async () => {
    const clock = { now: NOW };
    const env = await makeStore(clock);
    const { store } = env;
    await seedFeed(env, clock);

    expect(await store.getActiveEpisode()).toBeUndefined();
    expect(await store.getDirtyCount()).toBe(0);
    expect(await store.setActiveEpisode(null)).toBe(false);
    expect(await store.getDirtyCount()).toBe(0);

    expect(await store.setActiveEpisode(ek(1))).toBe(true);
    const a1 = await store.getActiveEpisode();
    expect(a1).toEqual({
      episodeKey: ek(1),
      feedKey: FK,
      updatedAt: expect.any(Number),
      deviceId: DEV_A,
      stub: expect.objectContaining({
        identity: 'ep-1',
        title: 'Episode 1',
        feedUrl: FEED_URL,
        feedTitle: 'Active Show',
        enclosureUrl: 'https://cdn.active.example/ep1.mp3',
      }),
    });
    expect(a1!.updatedAt).toBeGreaterThanOrEqual(NOW);
    expect(await store.getDirtyCount()).toBe(1);

    await store.markClean((await store.loadLocalDoc()).maps);
    expect(await store.getDirtyCount()).toBe(0);
    expect(await store.setActiveEpisode(ek(1))).toBe(false);
    expect(await store.getDirtyCount()).toBe(0);
    expect(await store.getActiveEpisode()).toEqual(a1);

    expect(await store.setActiveEpisode(ek('missing'))).toBe(false);
    expect(await store.getActiveEpisode()).toEqual(a1);

    expect(await store.setActiveEpisode(ek(2))).toBe(true);
    const a2 = await store.getActiveEpisode();
    expect(a2?.episodeKey).toBe(ek(2));
    expect(a2!.updatedAt).toBeGreaterThan(a1!.updatedAt);

    expect(await store.setActiveEpisode(null)).toBe(true);
    expect(await store.getActiveEpisode()).toEqual({ episodeKey: null, updatedAt: a2!.updatedAt + 1, deviceId: DEV_A });
    expect(await store.setActiveEpisode(null)).toBe(false);
    env.db.close();
  });

  it('never stores a local-folder (`l_…`) episode: the register keeps its prior synced value', async () => {
    const clock = { now: NOW };
    const env = await makeStore(clock);
    await seedFeed(env, clock);
    seedLocalFeed(env, clock);
    expect(env.episodes.getRow(LOCAL_EK).episode.feedKey).toBe(LOCAL_FK);

    expect(await env.store.setActiveEpisode(LOCAL_EK)).toBe(false);
    expect(await env.store.getActiveEpisode()).toBeUndefined();
    expect(await env.store.getDirtyCount()).toBe(0);

    expect(await env.store.setActiveEpisode(ek(1))).toBe(true);
    const prior = await env.store.getActiveEpisode();
    expect(await env.store.setActiveEpisode(LOCAL_EK)).toBe(false);
    expect(await env.store.getActiveEpisode()).toEqual(prior);
    expect((await env.store.loadLocalDoc()).maps.activeEpisode?.episodeKey).toBe(ek(1));
    env.db.close();
  });

  it('loadLocalDoc exposes maps.activeEpisode + dirty.activeEpisode; setSyncState preserves it; corrupt JSON reads as absent', async () => {
    const clock = { now: NOW };
    const env = await makeStore(clock);
    await seedFeed(env, clock);

    let snap = await env.store.loadLocalDoc();
    expect('activeEpisode' in snap.maps).toBe(false);
    expect(snap.dirty.activeEpisode).toBeUndefined();

    await env.store.setActiveEpisode(ek(3));
    await env.store.setSyncState({ lastPullAt: NOW, remoteEtag: 'e1' });
    snap = await env.store.loadLocalDoc();
    expect(snap.maps.activeEpisode?.episodeKey).toBe(ek(3));
    expect(snap.dirty.activeEpisode).toBe(true);
    expect(await env.store.getDirtyCount()).toBe(1);

    env.db.prepare("UPDATE sync_state SET active_episode_json = '{not json' WHERE id = 1").run();
    expect(await env.store.getActiveEpisode()).toBeUndefined();
    snap = await env.store.loadLocalDoc();
    expect('activeEpisode' in snap.maps).toBe(false);
    expect(snap.dirty.activeEpisode).toBeUndefined();
    expect(await env.store.getDirtyCount()).toBe(0);
    env.db.close();
  });

  it('applyMerged adopts a newer remote register on a fresh store, materialising stub feed + episode rows', async () => {
    const clock = { now: NOW };
    const env = await makeStore(clock);
    const key = ek(9);
    const winner = remoteActive(key, NOW + 5);

    const decisions = await env.store.applyMerged(
      docFromMaps((await env.store.loadLocalDoc()).maps, { activeEpisode: winner }),
      undefined,
    );
    expect(decisions.changed?.activeEpisode).toBe(true);
    expect(decisions.activeEpisode).toEqual(winner);
    expect(decisions.activeEpisodeDeviceName).toBe('Pixel');
    expect(decisions.hasConcurrentLocalEdits).toBe(false);

    expect(await env.store.getActiveEpisode()).toEqual(winner);
    expect(env.feeds.get(FK)).toMatchObject({ feedKey: FK, kind: 'RSS', subscribed: false, url: FEED_URL, title: 'Active Show' });
    expect(env.episodes.getRow(key).episode).toMatchObject({
      episodeKey: key,
      feedKey: FK,
      isStub: true,
      title: 'Remote Episode 9',
      enclosureUrl: 'https://cdn.active.example/ep9.mp3',
    });
    expect(await env.store.getDirtyCount()).toBe(0);

    const again = await env.store.applyMerged(
      docFromMaps((await env.store.loadLocalDoc()).maps, { activeEpisode: winner }),
      undefined,
    );
    expect(again.changed?.activeEpisode).toBeUndefined();
    expect(again.activeEpisode).toBeUndefined();
    env.db.close();
  });

  it('applyMerged never adopts a local-folder register', async () => {
    const clock = { now: NOW };
    const env = await makeStore(clock);
    const decisions = await env.store.applyMerged(
      docFromMaps((await env.store.loadLocalDoc()).maps, {
        activeEpisode: { episodeKey: LOCAL_EK, feedKey: LOCAL_FK, updatedAt: NOW + 5, deviceId: D_REMOTE },
      }),
      undefined,
    );
    expect(decisions.changed?.activeEpisode).toBeUndefined();
    expect(await env.store.getActiveEpisode()).toBeUndefined();
    expect(env.feeds.getRaw(LOCAL_FK)).toBeUndefined();
    env.db.close();
  });

  it('applyMerged: a setActiveEpisode that raced provider.read() is kept dirty and flags hasConcurrentLocalEdits', async () => {
    const clock = { now: NOW };
    const env = await makeStore(clock);
    await seedFeed(env, clock);
    await env.store.setActiveEpisode(ek(1));
    const merged = docFromMaps((await env.store.loadLocalDoc()).maps);

    clock.now += 1_000;
    expect(await env.store.setActiveEpisode(ek(2))).toBe(true);
    const local = await env.store.getActiveEpisode();

    const decisions = await env.store.applyMerged(merged, undefined);
    expect(decisions.hasConcurrentLocalEdits).toBe(true);
    expect(decisions.changed?.activeEpisode).toBeUndefined();
    expect(await env.store.getActiveEpisode()).toEqual(local);
    expect((await env.store.loadLocalDoc()).dirty.activeEpisode).toBe(true);
    env.db.close();
  });

  it('applyMerged: an older dirty local register loses to a newer remote one (adopted clean, real row kept)', async () => {
    const clock = { now: NOW };
    const env = await makeStore(clock);
    await seedFeed(env, clock);
    await env.store.setActiveEpisode(ek(1));
    const winner = remoteActive(ek(2), (await env.store.getActiveEpisode())!.updatedAt + 10);
    const decisions = await env.store.applyMerged(
      docFromMaps((await env.store.loadLocalDoc()).maps, { activeEpisode: winner }),
      undefined,
    );
    expect(decisions.hasConcurrentLocalEdits).toBe(false);
    expect(decisions.changed?.activeEpisode).toBe(true);
    expect(await env.store.getActiveEpisode()).toEqual(winner);
    expect(await env.store.getDirtyCount()).toBe(0);
    expect(env.episodes.getRow(ek(2)).episode).toMatchObject({ isStub: false, title: 'Episode 2' });
    env.db.close();
  });

  it('markClean clears the dirty flag only when the pushed register equals the stored one', async () => {
    const clock = { now: NOW };
    const env = await makeStore(clock);
    await seedFeed(env, clock);
    await env.store.setActiveEpisode(ek(1));
    const pushed = (await env.store.loadLocalDoc()).maps;

    await env.store.setActiveEpisode(ek(2));
    await env.store.markClean(pushed);
    expect((await env.store.loadLocalDoc()).dirty.activeEpisode).toBe(true);
    expect(await env.store.getDirtyCount()).toBe(1);

    await env.store.markClean((await env.store.loadLocalDoc()).maps);
    expect((await env.store.loadLocalDoc()).dirty.activeEpisode).toBeUndefined();
    expect(await env.store.getDirtyCount()).toBe(0);
    expect((await env.store.getActiveEpisode())?.episodeKey).toBe(ek(2));
    env.db.close();
  });

  it('markAllDirty re-dirties an existing register (and leaves an absent one alone)', async () => {
    const clock = { now: NOW };
    const env = await makeStore(clock);
    await seedFeed(env, clock);
    await env.store.markAllDirty();
    expect((await env.store.loadLocalDoc()).dirty.activeEpisode).toBeUndefined();
    await env.store.markClean((await env.store.loadLocalDoc()).maps);

    await env.store.setActiveEpisode(ek(1));
    await env.store.markClean((await env.store.loadLocalDoc()).maps);
    expect((await env.store.loadLocalDoc()).dirty.activeEpisode).toBeUndefined();
    await env.store.markAllDirty();
    expect((await env.store.loadLocalDoc()).dirty.activeEpisode).toBe(true);
    env.db.close();
  });

  it('SyncEngine round-trip between two SQLite devices converges with zero ping-pong', async () => {
    const clock = { now: NOW };
    const a = await makeStore(clock, 'DesktopA', DEV_A);
    const b = await makeStore(clock, 'DesktopB', DEV_B);
    await seedFeed(a, clock);
    const cloud = makeCloud();
    const decisionsB: ApplyDecisions[] = [];
    const engA = makeEngine(a, cloud.provider, clock);
    const engB = makeEngine(b, cloud.provider, clock, (d) => decisionsB.push(d));

    expect(await a.store.setActiveEpisode(ek(2))).toBe(true);
    expect((await engA.run('manual')).uploaded).toBe(true);
    expect((await cloud.lastDoc()).activeEpisode?.episodeKey).toBe(ek(2));

    await engB.run('manual');
    await engA.run('manual');
    expect(await b.store.getActiveEpisode()).toEqual(await a.store.getActiveEpisode());
    const adopted = decisionsB.find((d) => d.changed?.activeEpisode);
    expect(adopted?.activeEpisode?.episodeKey).toBe(ek(2));
    expect(adopted?.activeEpisodeDeviceName).toBe('DesktopA');
    expect(b.episodes.getRow(ek(2)).episode.title).toBe('Episode 2');

    const writesAfterConvergence = cloud.state.writes.length;
    for (let i = 0; i < 2; i++) {
      clock.now += 60_000;
      expect((await engA.run('manual')).uploaded).toBe(false);
      expect((await engB.run('manual')).uploaded).toBe(false);
    }
    expect(cloud.state.writes.length).toBe(writesAfterConvergence);
    expect(await a.store.getDirtyCount()).toBe(0);
    expect(await b.store.getDirtyCount()).toBe(0);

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
