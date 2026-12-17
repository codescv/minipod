import {
  episodeKey,
  feedKey,
  HybridLogicalClock,
  mergeSyncDocuments,
  SYNC_SCHEMA_ID,
  SYNC_SCHEMA_VERSION,
  SyncEngine,
  type ApplyDecisions,
  type CloudFileProvider,
  type ParsedFeed,
  type SyncDocument,
} from '@minipod/core';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { EpisodesRepository } from './repositories/episodes';
import { FeedsRepository } from './repositories/feeds';
import { ProgressRepository } from './repositories/progress';
import { QueueRepository } from './repositories/queue';
import { loadMigrations, migrate, openDatabase } from './sqlite';
import { SqliteSyncStore } from './SqliteSyncStore';

const SAMPLE_PARSED_FEED: ParsedFeed = {
  type: 'rss20',
  title: 'Test Show',
  author: 'Host',
  description: 'A test podcast',
  imageUrl: 'https://example.com/art.jpg',
  episodes: [
    {
      identity: 'ep-1',
      guid: 'ep-1',
      title: 'Episode 1',
      enclosureUrl: 'https://cdn.example.com/ep1.mp3',
      enclosureMime: 'audio/mpeg',
      enclosureSize: 1024,
      durationMs: 60_000,
      pubDate: 1_700_000_000_000,
      mediaType: 'AUDIO',
    },
    {
      identity: 'ep-2',
      guid: 'ep-2',
      title: 'Episode 2',
      enclosureUrl: 'https://cdn.example.com/ep2.mp3',
      enclosureMime: 'audio/mpeg',
      enclosureSize: 2048,
      durationMs: 120_000,
      pubDate: 1_700_086_400_000,
      mediaType: 'AUDIO',
    },
  ],
};

describe('SqliteSyncStore & SQLite repositories', () => {
  it('persists feeds, episodes, progress, queue, and soft-deletes on unsubscribe while keeping progress', async () => {
    const db = openDatabase(':memory:');
    const hlc = new HybridLogicalClock(0, () => 1_700_000_000_000);
    const store = new SqliteSyncStore({
      db,
      hlc,
      appVersion: '0.1.0',
      defaultDeviceName: 'Test Linux',
    });

    const feedsRepo = new FeedsRepository(db);
    const episodesRepo = new EpisodesRepository(db);
    const progressRepo = new ProgressRepository(db);
    const queueRepo = new QueueRepository(db);

    const url = 'https://example.com/feed.xml';
    const fk = feedKey(url);
    const ek1 = episodeKey(fk, 'ep-1');

    feedsRepo.upsertParsedFeed({
      feedKey: fk,
      kind: 'RSS',
      url,
      subscribed: true,
      parsed: SAMPLE_PARSED_FEED,
      hlc,
      nowWallMs: 1_700_000_000_000,
    });

    expect(feedsRepo.listSubscribed()).toHaveLength(1);
    const page = episodesRepo.list(fk, 'all');
    expect(page.items).toHaveLength(2);

    const state = await store.getSyncState();
    progressRepo.upsert({
      episodeKey: ek1,
      feedKey: fk,
      positionMs: 15_000,
      durationMs: 60_000,
      state: 'IN_PROGRESS',
      updatedAt: hlc.now(),
      deviceId: state.deviceId,
    });

    queueRepo.upsertEntries([
      {
        episodeKey: ek1,
        feedKey: fk,
        pos: 'a0',
        addedAt: hlc.now(),
        updatedAt: hlc.now(),
        removed: false,
        deviceId: state.deviceId,
      },
    ]);
    expect(queueRepo.listActiveRows()).toHaveLength(1);

    // Unsubscribe soft-deletes subscription, tombstones queue, removes episodes, preserves progress
    feedsRepo.softDeleteUnsubscribe(fk, hlc, state.deviceId);
    expect(feedsRepo.listSubscribed()).toHaveLength(0);
    expect(queueRepo.listActiveRows()).toHaveLength(0);
    expect(progressRepo.get(ek1)?.positionMs).toBe(15_000);

    const snap = await store.loadLocalDoc();
    expect(snap.maps.subscriptions.items[fk]?.deleted).toBe(true);
    expect(snap.maps.queue.items[ek1]?.removed).toBe(true);
    expect(snap.maps.progress.items[ek1]?.positionMs).toBe(15_000);
    db.close();
  });

  it('merges remote sync documents atomically, materialises queue stubs, emits resumeHints, and excludes LOCAL feeds', async () => {
    const db = openDatabase(':memory:');
    const hlc = new HybridLogicalClock(0, () => 1_700_000_100_000);
    const store = new SqliteSyncStore({
      db,
      hlc,
      appVersion: '0.1.0',
      defaultDeviceName: 'Desktop A',
    });
    const feedsRepo = new FeedsRepository(db);
    const queueRepo = new QueueRepository(db);

    // Add a LOCAL folder feed — must never appear in loadLocalDoc()
    feedsRepo.upsertParsedFeed({
      feedKey: 'l_local123',
      kind: 'LOCAL',
      url: 'local-folder:/tmp/audiobooks',
      subscribed: true,
      parsed: { type: 'rss20', title: 'Local Books', episodes: [] },
      hlc,
      nowWallMs: 1_700_000_100_000,
      markSyncDirty: false,
    });

    const localSnapBefore = await store.loadLocalDoc();
    expect(Object.keys(localSnapBefore.maps.subscriptions.items)).toHaveLength(0);

    const remoteUrl = 'https://remote.example.com/rss.xml';
    const remoteFk = feedKey(remoteUrl);
    const remoteEk = episodeKey(remoteFk, 'remote-guid-1');

    const remoteDoc: SyncDocument = {
      schema: SYNC_SCHEMA_ID,
      schemaVersion: SYNC_SCHEMA_VERSION,
      rev: 3,
      writtenAt: 1_700_000_200_000,
      writtenBy: 'd_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      hlcMax: 1_700_000_200_000,
      devices: {
        d_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb: {
          name: 'Pixel 9',
          app: 'minipod/0.1.0',
          lastSeenAt: 1_700_000_200_000,
        },
      },
      subscriptions: {
        floor: 0,
        items: {
          [remoteFk]: {
            url: remoteUrl,
            movedTo: null,
            title: 'Remote Show',
            updatedAt: 1_700_000_150_000,
            deleted: false,
            deviceId: 'd_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          },
        },
      },
      queue: {
        floor: 0,
        items: {
          [remoteEk]: {
            feedKey: remoteFk,
            pos: 'a0',
            addedAt: 1_700_000_160_000,
            updatedAt: 1_700_000_160_000,
            removed: false,
            deviceId: 'd_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            stub: {
              identity: 'remote-guid-1',
              title: 'Stubbed Remote Episode',
              feedTitle: 'Remote Show',
              feedUrl: remoteUrl,
              enclosureUrl: 'https://remote.example.com/ep1.mp3',
              enclosureMime: 'audio/mpeg',
              durationMs: 90_000,
            },
          },
        },
      },
      progress: {
        floor: 0,
        items: {
          [remoteEk]: {
            feedKey: remoteFk,
            identity: 'remote-guid-1',
            positionMs: 42_000,
            durationMs: 90_000,
            state: 'IN_PROGRESS',
            playedAt: null,
            updatedAt: 1_700_000_180_000,
            deviceId: 'd_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          },
        },
      },
    };

    const st = await store.getSyncState();
    const localDoc: SyncDocument = {
      schema: SYNC_SCHEMA_ID,
      schemaVersion: SYNC_SCHEMA_VERSION,
      rev: 0,
      writtenAt: 0,
      writtenBy: st.deviceId,
      hlcMax: hlc.current(),
      devices: {},
      subscriptions: localSnapBefore.maps.subscriptions,
      queue: localSnapBefore.maps.queue,
      progress: localSnapBefore.maps.progress,
    };

    const merged = mergeSyncDocuments(localDoc, remoteDoc);
    const decisions = await store.applyMerged(merged, remoteEk);

    expect(decisions.feedsToRefresh).toContain(remoteFk);
    expect(decisions.resumeHints).toEqual([
      {
        episodeKey: remoteEk,
        positionMs: 42_000,
        state: 'IN_PROGRESS',
        deviceName: 'Pixel 9',
      },
    ]);

    // Queue entry materialised as playable stub episode even before feed is refreshed!
    const qRows = queueRepo.listActiveRows();
    expect(qRows).toHaveLength(1);
    expect(qRows[0]?.episode.isStub).toBe(true);
    expect(qRows[0]?.episode.title).toBe('Stubbed Remote Episode');
    expect(qRows[0]?.progress?.positionMs).toBe(42_000);
    db.close();
  });

  it('persists and syncs excludeFromTimeline (migration 005, LWW toggle true/false, preserved on refresh, reset on resubscribe, local feeds never dirty)', async () => {
    // 1. Migrations 005 & 006 upgrade cleanly from a 004 DB.
    const legacyDb = new DatabaseSync(':memory:');
    legacyDb.exec('PRAGMA foreign_keys = ON');
    const allMigs = loadMigrations();
    expect(allMigs.some((m) => m.version === 5 && m.name === 'feed_exclude_from_timeline')).toBe(true);
    expect(allMigs.some((m) => m.version === 6 && m.name === 'sync_state_synced_app')).toBe(true);
    expect(migrate(legacyDb, allMigs.filter((m) => m.version <= 4))).toEqual([1, 2, 3, 4]);
    expect(migrate(legacyDb, allMigs.filter((m) => m.version <= 5))).toEqual([5]);
    expect(migrate(legacyDb)).toEqual([6]);
    expect(migrate(legacyDb)).toEqual([]);
    const feedCols = (legacyDb.prepare('PRAGMA table_info(feeds)').all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    expect(feedCols).toContain('exclude_from_timeline');
    const syncCols = (legacyDb.prepare('PRAGMA table_info(sync_state)').all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    expect(syncCols).toContain('synced_app_version');
    legacyDb.close();

    // 2. Two-device CRDT sync roundtrip (true -> refresh preserves -> false -> zero ping-pong).
    let wall = 1_700_000_000_000;
    const dbA = openDatabase(':memory:');
    const dbB = openDatabase(':memory:');
    const hlcA = new HybridLogicalClock(0, () => wall);
    const hlcB = new HybridLogicalClock(0, () => wall);
    const storeA = new SqliteSyncStore({ db: dbA, hlc: hlcA, appVersion: '0.1.45', defaultDeviceName: 'A' });
    const storeB = new SqliteSyncStore({ db: dbB, hlc: hlcB, appVersion: '0.1.45', defaultDeviceName: 'B' });
    const feedsA = new FeedsRepository(dbA);
    const feedsB = new FeedsRepository(dbB);

    const rssUrl = 'https://daily-news.example.com/rss.xml';
    const fk = feedKey(rssUrl);
    const stA = await storeA.getSyncState();
    const stB = await storeB.getSyncState();

    feedsA.upsertParsedFeed({
      feedKey: fk,
      kind: 'RSS',
      url: rssUrl,
      subscribed: true,
      parsed: SAMPLE_PARSED_FEED,
      hlc: hlcA,
      nowWallMs: wall,
      deviceId: stA.deviceId,
    });
    expect(feedsA.get(fk).excludeFromTimeline).toBeUndefined();

    // Local folder toggle persists but never marks sync_dirty.
    const localFk = 'l_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    feedsA.upsertParsedFeed({
      feedKey: localFk,
      kind: 'LOCAL',
      url: 'local-folder:/tmp/audio',
      subscribed: true,
      parsed: SAMPLE_PARSED_FEED,
      hlc: hlcA,
      nowWallMs: wall,
      markSyncDirty: false,
    });
    expect(feedsA.setExcludeFromTimeline(localFk, true, hlcA, stA.deviceId)).toBe(true);
    expect(feedsA.get(localFk).excludeFromTimeline).toBe(true);
    expect(feedsA.getRaw(localFk)?.sync_dirty).toBe(0);
    expect(feedsA.setExcludeFromTimeline(localFk, true, hlcA, stA.deviceId)).toBe(false);

    // Toggle RSS feed to excluded -> dirty + included in sync doc.
    wall += 1_000;
    expect(feedsA.setExcludeFromTimeline(fk, true, hlcA, stA.deviceId)).toBe(true);
    expect(feedsA.setExcludeFromTimeline(fk, true, hlcA, stA.deviceId)).toBe(false);
    expect(feedsA.get(fk).excludeFromTimeline).toBe(true);

    const snapA1 = await storeA.loadLocalDoc();
    expect(snapA1.maps.subscriptions.items[fk]?.excludeFromTimeline).toBe(true);
    expect(snapA1.dirty.subscriptions.has(fk)).toBe(true);

    // Push A -> B.
    const makeDoc = (snap: Awaited<ReturnType<SqliteSyncStore['loadLocalDoc']>>, devId: string): SyncDocument => ({
      schema: SYNC_SCHEMA_ID,
      schemaVersion: SYNC_SCHEMA_VERSION,
      rev: 1,
      writtenAt: wall,
      writtenBy: devId,
      hlcMax: wall,
      devices: { [devId]: snap.device },
      subscriptions: snap.maps.subscriptions,
      queue: snap.maps.queue,
      progress: snap.maps.progress,
    });
    const merged1 = mergeSyncDocuments(makeDoc(await storeB.loadLocalDoc(), stB.deviceId), makeDoc(snapA1, stA.deviceId));
    const decB1 = await storeB.applyMerged(merged1, undefined);
    expect(decB1.feedsToRefresh).toContain(fk);
    expect(feedsB.get(fk).excludeFromTimeline).toBe(true);
    await storeA.markClean(snapA1.maps);

    // Refreshing the feed on B preserves `excludeFromTimeline: true`.
    feedsB.upsertParsedFeed({
      feedKey: fk,
      kind: 'RSS',
      url: rssUrl,
      subscribed: true,
      preserveSubscriptionState: true,
      parsed: SAMPLE_PARSED_FEED,
      hlc: hlcB,
      nowWallMs: wall + 500,
    });
    expect(feedsB.get(fk).excludeFromTimeline).toBe(true);

    // Toggle back OFF on B -> syncs to A and clears `excludeFromTimeline` cleanly (zero ping-pong).
    wall += 5_000;
    expect(feedsB.setExcludeFromTimeline(fk, false, hlcB, stB.deviceId)).toBe(true);
    expect(feedsB.get(fk).excludeFromTimeline).toBeUndefined();
    const snapB2 = await storeB.loadLocalDoc();
    expect('excludeFromTimeline' in (snapB2.maps.subscriptions.items[fk] ?? {})).toBe(false);

    const merged2 = mergeSyncDocuments(makeDoc(await storeA.loadLocalDoc(), stA.deviceId), makeDoc(snapB2, stB.deviceId));
    const decA2 = await storeA.applyMerged(merged2, undefined);
    expect(decA2.changed?.subscriptions).toBe(true);
    expect(feedsA.get(fk).excludeFromTimeline).toBeUndefined();

    // Re-applying identical merged doc is a clean no-op.
    const decA3 = await storeA.applyMerged(merged2, undefined);
    expect(decA3.changed?.subscriptions).toBe(false);

    // Unsubscribe + re-subscribe resets `excludeFromTimeline`.
    wall += 1_000;
    feedsA.setExcludeFromTimeline(fk, true, hlcA, stA.deviceId);
    expect(feedsA.get(fk).excludeFromTimeline).toBe(true);
    feedsA.softDeleteUnsubscribe(fk, hlcA, stA.deviceId);
    expect(feedsA.getRaw(fk)?.exclude_from_timeline).toBe(0);
    // Toggling on a tombstone or unsubscribed stub is a no-op (never bumps HLC or marks stub dirty).
    const tombBefore = feedsA.getRaw(fk)!;
    expect(feedsA.setExcludeFromTimeline(fk, true, hlcA, stA.deviceId)).toBe(false);
    expect(feedsA.getRaw(fk)?.updated_at).toBe(tombBefore.updated_at);
    const stubFk = feedKey('https://stub.example.com/rss.xml');
    feedsA.ensureFeedStub(stubFk, { url: 'https://stub.example.com/rss.xml', nowHlc: wall });
    expect(feedsA.setExcludeFromTimeline(stubFk, true, hlcA, stA.deviceId)).toBe(false);
    expect(feedsA.getRaw(stubFk)?.sync_dirty).toBe(0);
    feedsA.upsertParsedFeed({
      feedKey: fk,
      kind: 'RSS',
      url: rssUrl,
      subscribed: true,
      parsed: SAMPLE_PARSED_FEED,
      hlc: hlcA,
      nowWallMs: wall + 2_000,
      deviceId: stA.deviceId,
    });
    expect(feedsA.get(fk).excludeFromTimeline).toBeUndefined();

    // `syncedAppVersion` persists cleanly across setSyncState / getSyncState reloads.
    await storeA.setSyncState({ syncedAppVersion: 'minipod/0.1.50' });
    expect((await storeA.getSyncState()).syncedAppVersion).toBe('minipod/0.1.50');

    dbA.close();
    dbB.close();
  });

  it('SyncEngine + SqliteSyncStore: 005->006 upgraded DB hydrates excludeFromTimeline despite matching remoteEtag & differing title/imageUrl, then hits 304 while preserving syncedAppVersion', async () => {
    let wall = 1_900_000_000_000;
    let remoteBytes: Uint8Array | null = null;
    let remoteEtag = 'e1';
    let blobReads = 0;
    let notModifiedReads = 0;
    const provider: CloudFileProvider = {
      id: 'drive-appdata',
      supportsNativeConditionalWrite: false,
      supportsCheapHead: true,
      probe: async () => ({ ok: true, exists: remoteBytes !== null, etag: remoteBytes ? remoteEtag : null }),
      head: async () => (remoteBytes ? remoteEtag : null),
      read: async (ifNoneMatch) => {
        if (!remoteBytes) return { kind: 'missing' };
        if (ifNoneMatch !== null && ifNoneMatch === remoteEtag) {
          notModifiedReads += 1;
          return { kind: 'not-modified' };
        }
        blobReads += 1;
        return { kind: 'blob', bytes: remoteBytes.slice(), etag: remoteEtag };
      },
      write: async (bytes, ifMatch) => {
        if (ifMatch !== null && ifMatch !== remoteEtag) return { kind: 'conflict' };
        remoteBytes = bytes.slice();
        remoteEtag = `e${Number(remoteEtag.slice(1)) + 1}`;
        return { kind: 'ok', newEtag: remoteEtag };
      },
    };

    const dbA = openDatabase(':memory:');
    const hlcA = new HybridLogicalClock(0, () => wall);
    const storeA = new SqliteSyncStore({ db: dbA, hlc: hlcA, appVersion: '0.1.50', defaultDeviceName: 'iPhone' });
    const feedsA = new FeedsRepository(dbA);

    // Build Device B starting from a pre-006 (v0.1.45/v0.1.46) SQLite DB, then upgrade via migration 006.
    const dbB = new DatabaseSync(':memory:');
    dbB.exec('PRAGMA foreign_keys = ON');
    const allMigs = loadMigrations();
    expect(migrate(dbB, allMigs.filter((m) => m.version <= 5))).toEqual([1, 2, 3, 4, 5]);
    const hlcB = new HybridLogicalClock(0, () => wall);
    // Seed sync_state on schema 005 (no synced_app_version column yet).
    const devB = 'd_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const stA = await storeA.getSyncState();
    const rssUrl = 'https://zeta-news.example.com/rss.xml';
    const fk = feedKey(rssUrl);

    await storeA.setSyncState({
      remoteDevices: { [devB]: { name: 'Desktop', app: 'minipod/0.1.45', lastSeenAt: wall - 60_000 } },
    });
    feedsA.upsertParsedFeed({
      feedKey: fk,
      kind: 'RSS',
      url: rssUrl,
      subscribed: true,
      parsed: { ...SAMPLE_PARSED_FEED, title: 'Zeta News', imageUrl: 'https://cdn.example/z.jpg' },
      hlc: hlcA,
      nowWallMs: wall,
      deviceId: stA.deviceId,
    });
    wall += 1_000;
    feedsA.setExcludeFromTimeline(fk, true, hlcA, stA.deviceId);
    const feedARow = feedsA.getRaw(fk)!;

    const engA = new SyncEngine({ store: storeA, provider, hlc: hlcA, backgroundSync: true, now: () => wall });
    expect((await engA.run('subscriptions-changed')).uploaded).toBe(true);
    const cloudEtag = remoteEtag;

    // Seed Device B on schema 005 with matching remote_etag and stripped equal-HLC feed whose title sorts earlier.
    dbB
      .prepare(
        `INSERT INTO sync_state
         (id, device_id, device_name, remote_etag, remote_rev, floor_subscriptions, floor_queue, floor_progress, hlc_last, last_pull_at, remote_devices_json)
         VALUES (1, ?, 'Desktop', ?, 1, 0, 0, 0, ?, ?, ?)`,
      )
      .run(
        devB,
        cloudEtag,
        wall,
        wall - 60_000,
        JSON.stringify({ [stA.deviceId]: { name: 'iPhone', app: 'minipod/0.1.50', lastSeenAt: wall } }),
      );
    dbB
      .prepare(
        `INSERT INTO feeds
         (feed_key, kind, subscribed, url, title, image_url, exclude_from_timeline, added_at, updated_at, deleted_at, device_id, sync_dirty)
         VALUES (?, 'RSS', 1, ?, 'Alpha News', NULL, 0, ?, ?, NULL, ?, 0)`,
      )
      .run(fk, rssUrl, feedARow.updated_at, feedARow.updated_at, feedARow.device_id ?? stA.deviceId);

    // Upgrade DB B via migration 006 -> synced_app_version starts as NULL.
    expect(migrate(dbB)).toEqual([6]);
    const storeB = new SqliteSyncStore({ db: dbB, hlc: hlcB, appVersion: '0.1.50', defaultDeviceName: 'Desktop' });
    const feedsB = new FeedsRepository(dbB);
    expect((await storeB.getSyncState()).syncedAppVersion).toBeNull();

    const decisionsB: ApplyDecisions[] = [];
    const engB = new SyncEngine({
      store: storeB,
      provider,
      hlc: hlcB,
      backgroundSync: true,
      now: () => wall,
      onDecisions: (d) => {
        decisionsB.push(d);
      },
    });

    blobReads = 0;
    notModifiedReads = 0;
    const pull1 = await engB.run('foreground');
    expect(blobReads).toBe(1);
    expect(notModifiedReads).toBe(0);
    expect(pull1.uploaded).toBe(false);
    expect(feedsB.get(fk).excludeFromTimeline).toBe(true);
    expect(decisionsB.some((d) => d.changed?.subscriptions)).toBe(true);
    expect((await storeB.getSyncState()).syncedAppVersion).toBe('minipod/0.1.50');

    // Subsequent periodic pull hits cheap 304 and preserves `syncedAppVersion` across `lastPullAt` patch.
    wall += 60_000;
    const pull2 = await engB.run('periodic');
    expect(notModifiedReads).toBe(1);
    expect(pull2.uploaded).toBe(false);
    expect((await storeB.getSyncState()).syncedAppVersion).toBe('minipod/0.1.50');
    expect((await storeB.getSyncState()).lastPullAt).toBe(wall);

    dbA.close();
    dbB.close();
  });
});
