import {
  PROGRESS_MAX_ENTRIES,
  QUEUE_MAX_ENTRIES,
  SUBSCRIPTIONS_MAX_ENTRIES,
  TOMBSTONE_TTL_QUEUE_MS,
  TOMBSTONE_TTL_SUBSCRIPTIONS_MS,
  type DeviceId,
  type EpochMs,
  type HlcMs,
  type SyncDevice,
  type SyncDocument,
  type SyncProgress,
  type SyncQueueEntry,
  type SyncSubscription,
} from '../types';
import { computeEntityMapsHlcMax } from './schema';

export interface SyncGcOptions {
  readonly nowMs: EpochMs;
  readonly writerDeviceId?: DeviceId;
  readonly subscriptionTombstoneTtlMs?: number;
  readonly queueTombstoneTtlMs?: number;
  readonly maxProgressEntries?: number;
  readonly maxQueueEntries?: number;
  readonly maxSubscriptionEntries?: number;
}

/**
 * Writer-side garbage collection of expired tombstones and excess `PLAYED` progress entries
 * (ARCHITECTURE.md §7.7).
 *
 * Rules:
 * 1. Device entries unseen for `> 180d` (except `writerDeviceId`) are dropped.
 * 2. Subscription tombstones (`deleted === true`) older than `180d` and Queue tombstones
 *    (`removed === true`) older than `30d` are GC'd **only** when every remaining device
 *    has `lastSeenAt > tombstone.updatedAt`, raising the map's `floor`.
 * 3. Progress entries exceeding `PROGRESS_MAX_ENTRIES` (`5_000`) evict the oldest `PLAYED`
 *    entries as a bucket-aligned timestamp prefix and raise `progress.floor` to the max evicted
 *    `updatedAt`. Ancient `IN_PROGRESS` / `NEW` entries never block eviction: any retained one at/below
 *    the floor is kept and its `updatedAt` bumped to `floor + 1` (writers persist these bumps locally via
 *    `SyncStore.applyProgressRestamps` after a successful upload).
 */
export function gcSyncDocument(doc: SyncDocument, options: SyncGcOptions): SyncDocument {
  const nowMs = options.nowMs;
  const subTtl = options.subscriptionTombstoneTtlMs ?? TOMBSTONE_TTL_SUBSCRIPTIONS_MS;
  const queueTtl = options.queueTombstoneTtlMs ?? TOMBSTONE_TTL_QUEUE_MS;
  const maxProgress = options.maxProgressEntries ?? PROGRESS_MAX_ENTRIES;
  const maxQueue = options.maxQueueEntries ?? QUEUE_MAX_ENTRIES;
  const maxSubs = options.maxSubscriptionEntries ?? SUBSCRIPTIONS_MAX_ENTRIES;

  // 1. Prune stale devices (> 180d unseen)
  const devices: Record<DeviceId, SyncDevice> = {};
  for (const [id, dev] of Object.entries(doc.devices)) {
    if (id === options.writerDeviceId || nowMs - dev.lastSeenAt <= subTtl) {
      devices[id] = dev;
    }
  }
  const activeDeviceList = Object.values(devices);

  const allDevicesHaveSeen = (tombstoneUpdatedAt: HlcMs): boolean =>
    activeDeviceList.every((d) => d.lastSeenAt > tombstoneUpdatedAt);

  // 2. Subscriptions tombstone GC (180d) + hard cap safety
  let subFloor = doc.subscriptions.floor;
  const subEntries = Object.entries(doc.subscriptions.items);
  const retainedSubs: [string, SyncSubscription][] = [];
  for (const [key, sub] of subEntries) {
    if (
      sub.deleted &&
      nowMs - sub.updatedAt > subTtl &&
      allDevicesHaveSeen(sub.updatedAt)
    ) {
      if (sub.updatedAt > subFloor) subFloor = sub.updatedAt;
    } else {
      retainedSubs.push([key, sub]);
    }
  }

  // If still above hard cap (5,000), prefer tombstones already seen by all active devices first
  if (retainedSubs.length > maxSubs) {
    const tombstones = retainedSubs
      .filter(([, s]) => s.deleted)
      .sort((a, b) => {
        const seenA = allDevicesHaveSeen(a[1].updatedAt) ? 0 : 1;
        const seenB = allDevicesHaveSeen(b[1].updatedAt) ? 0 : 1;
        if (seenA !== seenB) return seenA - seenB;
        return a[1].updatedAt - b[1].updatedAt;
      });
    const excess = retainedSubs.length - maxSubs;
    const toDrop = new Set(tombstones.slice(0, excess).map(([k]) => k));
    const filtered: [string, SyncSubscription][] = [];
    for (const entry of retainedSubs) {
      if (toDrop.has(entry[0])) {
        if (entry[1].updatedAt > subFloor) subFloor = entry[1].updatedAt;
      } else {
        filtered.push(entry);
      }
    }
    retainedSubs.length = 0;
    retainedSubs.push(...filtered);
  }

  const subscriptionsItems: Record<string, SyncSubscription> = {};
  for (const [k, v] of retainedSubs) {
    subscriptionsItems[k] = v;
  }

  // 3. Queue tombstone GC (30d) + hard cap (1,000)
  let queueFloor = doc.queue.floor;
  const queueEntries = Object.entries(doc.queue.items);
  const retainedQueue: [string, SyncQueueEntry][] = [];
  for (const [key, q] of queueEntries) {
    if (
      q.removed &&
      nowMs - q.updatedAt > queueTtl &&
      allDevicesHaveSeen(q.updatedAt)
    ) {
      if (q.updatedAt > queueFloor) queueFloor = q.updatedAt;
    } else {
      retainedQueue.push([key, q]);
    }
  }

  if (retainedQueue.length > maxQueue) {
    const tombstones = retainedQueue
      .filter(([, q]) => q.removed)
      .sort((a, b) => {
        const seenA = allDevicesHaveSeen(a[1].updatedAt) ? 0 : 1;
        const seenB = allDevicesHaveSeen(b[1].updatedAt) ? 0 : 1;
        if (seenA !== seenB) return seenA - seenB;
        return a[1].updatedAt - b[1].updatedAt;
      });
    const excess = retainedQueue.length - maxQueue;
    const toDrop = new Set(tombstones.slice(0, excess).map(([k]) => k));
    const filtered: [string, SyncQueueEntry][] = [];
    for (const entry of retainedQueue) {
      if (toDrop.has(entry[0])) {
        if (entry[1].updatedAt > queueFloor) queueFloor = entry[1].updatedAt;
      } else {
        filtered.push(entry);
      }
    }
    retainedQueue.length = 0;
    retainedQueue.push(...filtered);
  }

  const queueItems: Record<string, SyncQueueEntry> = {};
  for (const [k, v] of retainedQueue) {
    queueItems[k] = v;
  }

  // 4. Progress soft-cap eviction (`PROGRESS_MAX_ENTRIES`, 5,000 entries):
  // Evict the oldest `PLAYED` entries as a pure timestamp prefix, keeping whole timestamp buckets
  // intact so every evicted entry satisfies `evicted.updatedAt <= newFloor < retainedPlayed.updatedAt`
  // (zero ping-pong). Retained `IN_PROGRESS` / `NEW` entries no longer pin the floor (head-of-line
  // blocking fix): any of them at/below the floor is preserved and bumped to `floor + 1`.
  let progressFloor = doc.progress.floor;
  const allProgress = Object.entries(doc.progress.items);
  let retainedProgress: [string, SyncProgress][] = allProgress;

  if (allProgress.length > maxProgress) {
    const excessCount = allProgress.length - maxProgress;
    // `allDevicesHaveSeen(ts)` is monotone in `ts`, so oldest-first ordering already prefers
    // entries every active device has observed when choosing the eviction prefix.
    const eligiblePlayed = allProgress
      .filter(([, p]) => p.state === 'PLAYED')
      .sort((a, b) =>
        a[1].updatedAt !== b[1].updatedAt
          ? a[1].updatedAt - b[1].updatedAt
          : a[0] < b[0]
            ? -1
            : a[0] > b[0]
              ? 1
              : 0,
      );

    // Largest eviction prefix <= excessCount whose boundary timestamp does not split a bucket with a
    // retained `PLAYED` entry (ensuring `maxEvicted < oldestRetainedPlayed`).
    let cutCount = Math.min(excessCount, eligiblePlayed.length);
    if (cutCount > 0 && cutCount < eligiblePlayed.length) {
      const boundaryTs = eligiblePlayed[cutCount - 1]![1].updatedAt;
      const nextRetainedTs = eligiblePlayed[cutCount]![1].updatedAt;
      if (boundaryTs === nextRetainedTs) {
        while (cutCount > 0 && eligiblePlayed[cutCount - 1]![1].updatedAt === boundaryTs) {
          cutCount -= 1;
        }
      }
    }

    if (cutCount > 0) {
      const evictedKeys = new Set<string>();
      let maxEvictedUpdatedAt = 0;
      for (let i = 0; i < cutCount; i++) {
        const [k, p] = eligiblePlayed[i]!;
        evictedKeys.add(k);
        if (p.updatedAt > maxEvictedUpdatedAt) {
          maxEvictedUpdatedAt = p.updatedAt;
        }
      }

      retainedProgress = allProgress.filter(([k]) => !evictedKeys.has(k));

      if (maxEvictedUpdatedAt > progressFloor) {
        progressFloor = maxEvictedUpdatedAt;
      }
    }
  }

  // Invariant: no retained non-`PLAYED` entry ever sits at/below `progress.floor` (otherwise a replica
  // lacking it would drop it via the floor rule). Bump such entries to `floor + 1`: strictly above the
  // floor yet still far in the past, so genuinely recent offline edits on other devices keep winning LWW.
  // Retained `PLAYED` entries are always `> maxEvicted` (bucket-aligned prefix), so `floor + 1` never
  // collides with an evicted bucket. Idempotent: a second pass finds nothing at/below the floor.
  if (progressFloor > 0) {
    const bumpedTs = progressFloor + 1;
    let anyBumped = false;
    const bumped: [string, SyncProgress][] = [];
    for (const entry of retainedProgress) {
      const p = entry[1];
      if (p.state !== 'PLAYED' && p.updatedAt <= progressFloor) {
        anyBumped = true;
        bumped.push([entry[0], { ...p, updatedAt: bumpedTs }]);
      } else {
        bumped.push(entry);
      }
    }
    if (anyBumped) {
      retainedProgress = bumped;
    }
  }

  const progressItems: Record<string, SyncProgress> = {};
  for (const [k, v] of retainedProgress) {
    progressItems[k] = v;
  }

  const subscriptions = { floor: subFloor, items: subscriptionsItems };
  const queue = { floor: queueFloor, items: queueItems };
  const progress = { floor: progressFloor, items: progressItems };

  const hlcMax = Math.max(doc.hlcMax, computeEntityMapsHlcMax({ subscriptions, queue, progress }));

  return {
    ...doc,
    hlcMax,
    devices,
    subscriptions,
    queue,
    progress,
  };
}
