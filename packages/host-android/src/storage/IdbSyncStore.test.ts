import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import {
  HybridLogicalClock,
  mergeSyncDocuments,
  SYNC_SCHEMA_ID,
  SYNC_SCHEMA_VERSION,
  SyncEngine,
  type ApplyDecisions,
  type CloudFileProvider,
  type SyncDocument,
} from '@minipod/core';
import {
  AndroidSecretsStore,
  createMemoryPreferences,
  createNativeSecretPreferences,
  openMiniPodDb,
} from './idb';
import { wrapNativeBridge, type MiniPodNativeBridge } from '../plugin-types';
import { IdbSyncStore } from './IdbSyncStore';

describe('IdbSyncStore & AndroidSecretsStore', () => {
  it('initializes syncState singleton and keeps secrets out of IndexedDB', async () => {
    const db = await openMiniPodDb(new IDBFactory(), 'test-init');
    const hlc = new HybridLogicalClock(1_700_000_000_000, () => 1_700_000_000_000);
    const store = new IdbSyncStore({
      db,
      hlc,
      appVersion: '0.1.0',
      defaultDeviceName: 'Pixel 8',
    });

    const st = await store.init();
    expect(st.deviceId).toMatch(/^d_[0-9a-f]{32}$/);
    expect(st.deviceName).toBe('Pixel 8');
    expect(st.remoteRev).toBe(0);

    const prefs = createMemoryPreferences();
    const secrets = new AndroidSecretsStore(prefs);
    await secrets.setFeedCredentials('f_secret', { username: 'alice', password: 'pw' });
    await secrets.saveSyncSecret({ id: 'webdav', password: 'dav-pw' });

    expect(await secrets.getFeedCredentials('f_secret')).toEqual({
      username: 'alice',
      password: 'pw',
    });
    expect(await secrets.getWebDavPassword()).toBe('dav-pw');

    // Secrets must never appear in IndexedDB settings row
    const settingsRow = await db.get('settings', 'app');
    expect(JSON.stringify(settingsRow)).not.toContain('dav-pw');
    db.close();
  });

  it('createNativeSecretPreferences routes AndroidSecretsStore through MiniPod.secret* and fails closed without plaintext fallback', async () => {
    const encryptedBacking = new Map<string, string>();
    const bridge = wrapNativeBridge({
      secretGet: async ({ key }: { key: string }) => ({ value: encryptedBacking.get(key) ?? null }),
      secretSet: async ({ key, value }: { key: string; value: string }) => {
        encryptedBacking.set(key, value);
      },
      secretRemove: async ({ key }: { key: string }) => {
        encryptedBacking.delete(key);
      },
    } as unknown as MiniPodNativeBridge);

    const store = new AndroidSecretsStore(createNativeSecretPreferences(bridge));
    await store.saveSyncSecret({ id: 'webdav', password: 'dav-encrypted-pw' });
    await store.saveSyncSecret({ id: 'gist', token: 'ghp_encrypted_pat' });
    await store.setFeedCredentials('f_paid', { username: 'alice', password: 'feed-pw' });

    expect(encryptedBacking.get('minipod.secret.webdav')).toBe('dav-encrypted-pw');
    expect(encryptedBacking.get('minipod.secret.gist')).toBe('ghp_encrypted_pat');
    expect(await store.getWebDavPassword()).toBe('dav-encrypted-pw');
    expect(await store.getGistToken()).toBe('ghp_encrypted_pat');
    expect(await store.getFeedCredentials('f_paid')).toEqual({
      username: 'alice',
      password: 'feed-pw',
    });

    await store.clearSyncSecrets();
    expect(await store.getWebDavPassword()).toBeUndefined();
    expect(await store.getGistToken()).toBeUndefined();

    // Missing native secret methods must fail closed (reject) with zero silent fallback.
    const unavailableBridge = wrapNativeBridge({} as unknown as MiniPodNativeBridge);
    const unavailableStore = new AndroidSecretsStore(createNativeSecretPreferences(unavailableBridge));
    await expect(
      unavailableStore.saveSyncSecret({ id: 'webdav', password: 'must-fail' }),
    ).rejects.toThrow(/MiniPod\.secretSet/);
    await expect(unavailableStore.getGistToken()).rejects.toThrow(/MiniPod\.secretGet/);
  });

  it('materializes queue stubs, emits resumeHints, soft-deletes unsubscribed feeds, and excludes LOCAL folders', async () => {
    const db = await openMiniPodDb(new IDBFactory(), 'test-merge');
    let wall = 1_700_000_000_000;
    const hlc = new HybridLogicalClock(0, () => wall);
    const deletedPaths: string[] = [];

    const store = new IdbSyncStore({
      db,
      hlc,
      appVersion: '0.1.0',
      defaultDeviceName: 'Pixel 8',
      onDeleteDownloads: (paths) => {
        deletedPaths.push(...paths);
      },
    });
    const localState = await store.init();

    // Seed a subscribed RSS feed with a downloaded episode + a LOCAL SAF folder feed
    await store.upsertParsedFeed({
      feedKey: 'f_old',
      kind: 'RSS',
      url: 'https://example.com/old.xml',
      subscribed: true,
      parsed: {
        type: 'rss20',
        title: 'Old Show',
        episodes: [
          {
            identity: 'ep-old-1',
            title: 'Old Ep 1',
            mediaType: 'AUDIO',
            enclosureUrl: 'https://example.com/old1.mp3',
          },
        ],
      },
      nowWallMs: wall,
      markSyncDirty: false,
    });

    const oldEps = await store.listEpisodes('f_old', 'all');
    const oldEpKey = oldEps.items[0]!.episode.episodeKey;
    await store.setEpisodeDownloadState(oldEpKey, 'DONE', 'downloads/old1.mp3');
    await store.upsertProgress(
      {
        episodeKey: oldEpKey,
        feedKey: 'f_old',
        positionMs: 12_000,
        state: 'IN_PROGRESS',
        updatedAt: hlc.now(),
        deviceId: localState.deviceId,
      },
      { syncDirty: false },
    );

    // Seed LOCAL SAF folder feed (must never leak into sync or get wiped by remote floor)
    await store.upsertParsedFeed({
      feedKey: 'l_local123',
      kind: 'LOCAL',
      url: 'local-folder:content://tree/primary%3AAudiobooks',
      subscribed: true,
      parsed: {
        type: 'rss20',
        title: 'Audiobooks',
        episodes: [
          {
            identity: 'ch1.mp3',
            title: 'Chapter 1',
            mediaType: 'AUDIO',
            enclosureUrl: 'content://doc/ch1.mp3',
          },
        ],
      },
      nowWallMs: wall,
      markSyncDirty: false,
    });

    const localSnapshot = await store.loadLocalDoc();
    expect(Object.keys(localSnapshot.maps.subscriptions.items)).toEqual(['f_old']);
    expect('l_local123' in localSnapshot.maps.subscriptions.items).toBe(false);

    // Build a merged remote document where:
    // - `f_old` was unsubscribed on Desktop (`deleted: true`)
    // - `f_new` was subscribed on Desktop
    // - `e_stub1` is queued with a stub from `f_unsub`
    // - `e_playing` (currently loaded in player) jumped to 95_000 ms on Desktop
    wall += 10_000;
    const remoteTs = wall;
    const mergedDoc: SyncDocument = {
      schema: SYNC_SCHEMA_ID,
      schemaVersion: SYNC_SCHEMA_VERSION,
      rev: 3,
      writtenAt: remoteTs,
      writtenBy: 'd_desktop000000000000000000000001',
      hlcMax: remoteTs,
      devices: {
        d_desktop000000000000000000000001: {
          name: 'Workstation',
          app: 'minipod/0.1.0',
          lastSeenAt: remoteTs,
        },
      },
      subscriptions: {
        floor: 0,
        items: {
          f_old: {
            url: 'https://example.com/old.xml',
            updatedAt: remoteTs,
            deleted: true,
            deviceId: 'd_desktop000000000000000000000001',
          },
          f_new: {
            url: 'https://example.com/new.xml',
            title: 'New Show',
            updatedAt: remoteTs,
            deleted: false,
            deviceId: 'd_desktop000000000000000000000001',
          },
        },
      },
      queue: {
        floor: 0,
        items: {
          e_stub1: {
            feedKey: 'f_unsub',
            pos: 'a0',
            addedAt: remoteTs,
            updatedAt: remoteTs,
            removed: false,
            deviceId: 'd_desktop000000000000000000000001',
            stub: {
              identity: 'guid-stub-1',
              title: 'Synced Stub Episode',
              feedTitle: 'Unsubscribed Show',
              feedUrl: 'https://example.com/unsub.xml',
              enclosureUrl: 'https://example.com/stub1.mp3',
              enclosureMime: 'audio/mpeg',
              durationMs: 180_000,
            },
          },
        },
      },
      progress: {
        floor: 0,
        items: {
          [oldEpKey]: {
            feedKey: 'f_old',
            identity: 'ep-old-1',
            positionMs: 12_000,
            state: 'IN_PROGRESS',
            playedAt: null,
            updatedAt: localState.hlcLast,
            deviceId: localState.deviceId,
          },
          e_stub1: {
            feedKey: 'f_unsub',
            identity: 'guid-stub-1',
            positionMs: 95_000,
            durationMs: 180_000,
            state: 'IN_PROGRESS',
            playedAt: null,
            updatedAt: remoteTs,
            deviceId: 'd_desktop000000000000000000000001',
          },
        },
      },
    };

    const decisions = await store.applyMerged(mergedDoc, 'e_stub1');

    expect(decisions.feedsToRefresh).toEqual(['f_new']);
    expect(decisions.resumeHints).toEqual([
      {
        episodeKey: 'e_stub1',
        positionMs: 95_000,
        state: 'IN_PROGRESS',
        deviceName: 'Workstation',
      },
    ]);

    // `f_old` download deleted & unsubscribed, while progress of `oldEpKey` is preserved (`§6.3`)
    expect(deletedPaths).toEqual(['downloads/old1.mp3']);
    const subscribed = await store.listSubscribedFeeds();
    expect(subscribed.map((f) => f.feedKey).sort()).toEqual(['f_new', 'l_local123']);
    expect((await store.getProgress(oldEpKey))?.positionMs).toBe(12_000);

    // Queue stub materialized and immediately playable
    const qRows = await store.listActiveQueueRows();
    expect(qRows).toHaveLength(1);
    expect(qRows[0]!.episode.episodeKey).toBe('e_stub1');
    expect(qRows[0]!.episode.isStub).toBe(true);
    expect(qRows[0]!.episode.enclosureUrl).toBe('https://example.com/stub1.mp3');

    db.close();
  });
  it('migrates a legacy schemaVersion 1 settings row with deleteDownloadWhenPlayed: false to schemaVersion 2 / true on init (b1d6d66b)', async () => {
    const db = await openMiniPodDb(new IDBFactory(), 'test-legacy-settings');
    await db.put('settings', {
      key: 'app',
      value: {
        schemaVersion: 1,
        deleteDownloadWhenPlayed: false,
        playbackSpeed: 1.5,
        uiLanguage: 'zh-CN',
      } as never,
    });
    const store = new IdbSyncStore({
      db,
      hlc: new HybridLogicalClock(),
      appVersion: '0.1.27',
      defaultDeviceName: 'Pixel 8',
    });
    await store.init();
    const row = await db.get('settings', 'app');
    expect(row?.value).toMatchObject({
      schemaVersion: 2,
      deleteDownloadWhenPlayed: true,
      // user choices are preserved, missing fields backfilled
      playbackSpeed: 1.5,
      uiLanguage: 'zh-CN',
      backgroundRefreshHours: 0,
    });

    // schemaVersion 2 rows (incl. an explicit opt-out) are left untouched on later inits
    await db.put('settings', { key: 'app', value: { ...row!.value, deleteDownloadWhenPlayed: false } });
    await store.init();
    expect((await db.get('settings', 'app'))?.value.deleteDownloadWhenPlayed).toBe(false);
    db.close();
  });

  it('failStaleInFlightDownloads keeps natively-active episodes; updateEpisodeDownloadStateIf only applies from the expected states (4daa0030)', async () => {
    const db = await openMiniPodDb(new IDBFactory(), 'test-download-states');
    const wall = 1_700_000_000_000;
    const store = new IdbSyncStore({
      db,
      hlc: new HybridLogicalClock(0, () => wall),
      appVersion: '0.1.0',
      defaultDeviceName: 'Pixel 8',
    });
    await store.init();
    await store.upsertParsedFeed({
      feedKey: 'f_dl',
      kind: 'RSS',
      url: 'https://example.com/dl.xml',
      subscribed: true,
      parsed: {
        type: 'rss20',
        title: 'DL Show',
        episodes: ['a', 'b', 'c'].map((id) => ({
          identity: `ep-${id}`,
          title: `Ep ${id}`,
          mediaType: 'AUDIO' as const,
          enclosureUrl: `https://example.com/${id}.mp3`,
        })),
      },
      nowWallMs: wall,
      markSyncDirty: false,
    });
    const keys = (await store.listEpisodes('f_dl', 'all')).items.map((r) => r.episode.episodeKey);
    const [a, b, c] = keys as [string, string, string];
    await store.setEpisodeDownloadState(a, 'RUNNING');
    await store.setEpisodeDownloadState(b, 'QUEUED');
    await store.setEpisodeDownloadState(c, 'QUEUED');

    expect(await store.failStaleInFlightDownloads(new Set([a, b]))).toEqual([c]);
    expect((await db.get('episodes', a))?.downloadState).toBe('RUNNING');
    expect((await db.get('episodes', b))?.downloadState).toBe('QUEUED');
    expect((await db.get('episodes', c))?.downloadState).toBe('FAILED');

    expect(await store.updateEpisodeDownloadStateIf(a, ['QUEUED', 'RUNNING'], 'DONE', 'downloads/a.mp3')).toBe(
      'RUNNING',
    );
    expect(await db.get('episodes', a)).toMatchObject({ downloadState: 'DONE', downloadPath: 'downloads/a.mp3' });
    // A late RUNNING must never resurrect over DONE / a cancelled NONE.
    expect(await store.updateEpisodeDownloadStateIf(a, ['QUEUED', 'RUNNING'], 'RUNNING')).toBeUndefined();
    expect((await db.get('episodes', a))?.downloadState).toBe('DONE');
    await store.setEpisodeDownloadState(b, 'NONE');
    expect(await store.updateEpisodeDownloadStateIf(b, ['QUEUED', 'RUNNING'], 'RUNNING')).toBeUndefined();
    expect((await db.get('episodes', b))?.downloadState).toBe('NONE');
    expect(await store.updateEpisodeDownloadStateIf('missing', ['NONE'], 'RUNNING')).toBeUndefined();
    db.close();
  });

  it('persists and syncs excludeFromTimeline across two IdbSyncStore replicas (true -> refresh -> false, zero ping-pong, local feeds stay clean)', async () => {
    let wall = 1_700_000_000_000;
    const dbA = await openMiniPodDb(new IDBFactory(), 'test-exclude-a');
    const dbB = await openMiniPodDb(new IDBFactory(), 'test-exclude-b');
    const storeA = new IdbSyncStore({
      db: dbA,
      hlc: new HybridLogicalClock(0, () => wall),
      appVersion: '0.1.45',
      defaultDeviceName: 'Pixel A',
    });
    const storeB = new IdbSyncStore({
      db: dbB,
      hlc: new HybridLogicalClock(0, () => wall),
      appVersion: '0.1.45',
      defaultDeviceName: 'iPhone B',
    });
    const stA = await storeA.init();
    const stB = await storeB.init();

    const fk = 'f_news_feed_000000000000000000000000000000';
    const url = 'https://news.example.com/rss.xml';
    const parsed = {
      type: 'rss20' as const,
      title: 'Daily News',
      episodes: [
        {
          identity: 'news-1',
          title: 'News 1',
          mediaType: 'AUDIO' as const,
          enclosureUrl: 'https://news.example.com/1.mp3',
        },
      ],
    };

    await storeA.upsertParsedFeed({
      feedKey: fk,
      kind: 'RSS',
      url,
      subscribed: true,
      parsed,
      nowWallMs: wall,
      deviceId: stA.deviceId,
    });
    expect((await storeA.getFeed(fk)).excludeFromTimeline).toBeUndefined();

    // Local feed toggle persists locally with syncDirty = 0.
    const localFk = 'l_local_folder_000000000000000000000000000';
    await storeA.upsertParsedFeed({
      feedKey: localFk,
      kind: 'LOCAL',
      url: 'local-folder:content://tree/1',
      subscribed: true,
      parsed,
      nowWallMs: wall,
      markSyncDirty: false,
    });
    expect(await storeA.setFeedExcludeFromTimeline(localFk, true, stA.deviceId)).toBe(true);
    expect((await storeA.getFeed(localFk)).excludeFromTimeline).toBe(true);
    expect((await storeA.getFeedRecord(localFk))?.syncDirty).toBe(0);
    expect(await storeA.setFeedExcludeFromTimeline(localFk, true, stA.deviceId)).toBe(false);

    // Toggle RSS feed excluded on A and sync to B.
    wall += 1_000;
    expect(await storeA.setFeedExcludeFromTimeline(fk, true, stA.deviceId)).toBe(true);
    expect(await storeA.setFeedExcludeFromTimeline(fk, true, stA.deviceId)).toBe(false);
    expect((await storeA.getFeed(fk)).excludeFromTimeline).toBe(true);

    const makeDoc = (snap: Awaited<ReturnType<IdbSyncStore['loadLocalDoc']>>, devId: string): SyncDocument => ({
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

    const snapA1 = await storeA.loadLocalDoc();
    expect(snapA1.maps.subscriptions.items[fk]?.excludeFromTimeline).toBe(true);
    const merged1 = mergeSyncDocuments(makeDoc(await storeB.loadLocalDoc(), stB.deviceId), makeDoc(snapA1, stA.deviceId));
    const decB1 = await storeB.applyMerged(merged1, undefined);
    expect(decB1.feedsToRefresh).toContain(fk);
    expect((await storeB.getFeed(fk)).excludeFromTimeline).toBe(true);
    await storeA.markClean(snapA1.maps);

    // Refreshing on B preserves `excludeFromTimeline: true`.
    await storeB.upsertParsedFeed({
      feedKey: fk,
      kind: 'RSS',
      url,
      subscribed: true,
      preserveSubscriptionState: true,
      parsed,
      nowWallMs: wall + 500,
    });
    expect((await storeB.getFeed(fk)).excludeFromTimeline).toBe(true);

    // Toggle OFF on B and sync back to A -> cleared cleanly, zero ping-pong.
    wall += 5_000;
    expect(await storeB.setFeedExcludeFromTimeline(fk, false, stB.deviceId)).toBe(true);
    expect((await storeB.getFeed(fk)).excludeFromTimeline).toBeUndefined();
    const snapB2 = await storeB.loadLocalDoc();
    expect('excludeFromTimeline' in (snapB2.maps.subscriptions.items[fk] ?? {})).toBe(false);

    const merged2 = mergeSyncDocuments(makeDoc(await storeA.loadLocalDoc(), stA.deviceId), makeDoc(snapB2, stB.deviceId));
    const decA2 = await storeA.applyMerged(merged2, undefined);
    expect(decA2.changed?.subscriptions).toBe(true);
    expect((await storeA.getFeed(fk)).excludeFromTimeline).toBeUndefined();

    // Second apply is a clean no-op.
    const decA3 = await storeA.applyMerged(merged2, undefined);
    expect(decA3.changed?.subscriptions).toBe(false);

    // Unsubscribe + re-subscribe resets `excludeFromTimeline`.
    wall += 1_000;
    await storeA.setFeedExcludeFromTimeline(fk, true, stA.deviceId);
    await storeA.softDeleteUnsubscribe(fk, stA.deviceId);
    expect((await storeA.getFeedRecord(fk))?.excludeFromTimeline).toBeUndefined();
    // Toggling on a tombstone is a no-op (never bumps HLC or sets excludeFromTimeline).
    const tombBefore = await storeA.getFeedRecord(fk);
    expect(await storeA.setFeedExcludeFromTimeline(fk, true, stA.deviceId)).toBe(false);
    expect((await storeA.getFeedRecord(fk))?.updatedAt).toBe(tombBefore?.updatedAt);
    expect((await storeA.getFeedRecord(fk))?.excludeFromTimeline).toBeUndefined();
    await storeA.upsertParsedFeed({
      feedKey: fk,
      kind: 'RSS',
      url,
      subscribed: true,
      parsed,
      nowWallMs: wall + 2_000,
      deviceId: stA.deviceId,
    });
    expect((await storeA.getFeed(fk)).excludeFromTimeline).toBeUndefined();

    dbA.close();
    dbB.close();
  });

  it('SyncEngine + IdbSyncStore: upgraded device hydrates excludeFromTimeline despite matching remoteEtag & stripped equal-HLC local feed', async () => {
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

    const dbA = await openMiniPodDb(new IDBFactory(), 'test-upgrade-a');
    const dbB = await openMiniPodDb(new IDBFactory(), 'test-upgrade-b');
    const hlcA = new HybridLogicalClock(0, () => wall);
    const hlcB = new HybridLogicalClock(0, () => wall);
    const storeA = new IdbSyncStore({ db: dbA, hlc: hlcA, appVersion: '0.1.50', defaultDeviceName: 'iPhone' });
    const storeB = new IdbSyncStore({ db: dbB, hlc: hlcB, appVersion: '0.1.50', defaultDeviceName: 'Android' });
    const stA = await storeA.init();
    const stB = await storeB.init();
    await storeA.setSyncState({
      remoteDevices: { [stB.deviceId]: { name: 'Android', app: 'minipod/0.1.45', lastSeenAt: wall - 60_000 } },
    });

    const fk = 'f_daily_upgrade_0000000000000000000000000';
    const url = 'https://daily.example.com/rss.xml';
    await storeA.upsertParsedFeed({
      feedKey: fk,
      kind: 'RSS',
      url,
      subscribed: true,
      parsed: { type: 'rss20', title: 'Daily', episodes: [] },
      nowWallMs: wall,
      deviceId: stA.deviceId,
    });
    wall += 1_000;
    await storeA.setFeedExcludeFromTimeline(fk, true, stA.deviceId);
    const feedA = await storeA.getFeedRecord(fk);

    const engA = new SyncEngine({ store: storeA, provider, hlc: hlcA, backgroundSync: false, now: () => wall });
    expect((await engA.run('subscriptions-changed')).uploaded).toBe(true);
    const cloudEtag = remoteEtag;

    // Simulate Device B upgraded from pre-v0.1.46: it already stored `fk` at the exact same
    // `(updatedAt, deviceId)` WITHOUT `excludeFromTimeline` and cached `remoteEtag = cloudEtag`,
    // with `syncedAppVersion` unset.
    await dbB.put('feeds', {
      feedKey: fk,
      kind: 'RSS',
      subscribedNum: 1,
      url,
      movedTo: null,
      title: 'Daily',
      hasCredentials: false,
      lastEpisodeAt: 0,
      addedAt: feedA!.updatedAt,
      updatedAt: feedA!.updatedAt,
      deletedAt: null,
      deviceId: feedA!.deviceId!,
      syncDirty: 0,
    });
    await storeB.setSyncState({
      remoteEtag: cloudEtag,
      remoteRev: 1,
      remoteDevices: { [stA.deviceId]: { name: 'iPhone', app: 'minipod/0.1.50', lastSeenAt: wall } },
      lastPullAt: wall - 60_000,
    });

    const decisionsB: ApplyDecisions[] = [];
    const engB = new SyncEngine({
      store: storeB,
      provider,
      hlc: hlcB,
      backgroundSync: false,
      now: () => wall,
      onDecisions: (d) => {
        decisionsB.push(d);
      },
    });

    blobReads = 0;
    notModifiedReads = 0;
    const res1 = await engB.run('foreground');
    expect(blobReads).toBe(1);
    expect(notModifiedReads).toBe(0);
    expect(res1.uploaded).toBe(false);
    expect((await storeB.getFeed(fk)).excludeFromTimeline).toBe(true);
    expect(decisionsB.some((d) => d.changed?.subscriptions)).toBe(true);
    expect((await storeB.getSyncState()).syncedAppVersion).toBe('minipod/0.1.50');

    // Subsequent periodic pull hits cheap 304 and stays clean.
    const res2 = await engB.run('periodic');
    expect(notModifiedReads).toBe(1);
    expect(res2.uploaded).toBe(false);

    // Toggling OFF on B bumps HLC and syncs back cleanly to A.
    wall += 5_000;
    expect(await storeB.setFeedExcludeFromTimeline(fk, false, (await storeB.getSyncState()).deviceId)).toBe(true);
    expect((await engB.run('subscriptions-changed')).uploaded).toBe(true);
    expect((await engA.run('foreground')).uploaded).toBe(false);
    expect((await storeA.getFeed(fk)).excludeFromTimeline).toBeUndefined();

    dbA.close();
    dbB.close();
  });
});
