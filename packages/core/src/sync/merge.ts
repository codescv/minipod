import {
  SYNC_SCHEMA_ID,
  SYNC_SCHEMA_VERSION,
  type DeviceId,
  type ProgressState,
  type SyncActiveEpisode,
  type SyncDevice,
  type SyncDocument,
  type SyncMap,
  type SyncProgress,
  type SyncQueueEntry,
  type SyncSubscription,
} from '../types';
import {
  canonicalizeValue,
  computeEntityMapsHlcMax,
  isValidTimelineCutoff,
  normalizeActiveEpisode,
  normalizeSubscriptionsMap,
  normalizeSyncSubscription,
} from './schema';

const PROGRESS_STATE_RANK: Readonly<Record<ProgressState, number>> = {
  NEW: 0,
  IN_PROGRESS: 1,
  PLAYED: 2,
};

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function pickDevice(a: SyncDevice, b: SyncDevice): SyncDevice {
  if (a.lastSeenAt !== b.lastSeenAt) {
    return a.lastSeenAt > b.lastSeenAt ? a : b;
  }
  const byName = compareLex(a.name, b.name);
  if (byName !== 0) return byName < 0 ? a : b;
  return compareLex(a.app, b.app) <= 0 ? a : b;
}

function mergeMovedTo(a: string | null | undefined, b: string | null | undefined): string | undefined {
  const ma = a ? a : undefined;
  const mb = b ? b : undefined;
  if (ma && mb) {
    return ma <= mb ? ma : mb;
  }
  return ma ?? mb;
}

export function pickSubscription(a: SyncSubscription, b: SyncSubscription): SyncSubscription {
  const na = normalizeSyncSubscription(a);
  const nb = normalizeSyncSubscription(b);
  // Pure LWW when timestamps differ: a lower-HLC entry may be dropped by a third replica's
  // `floor`, so it must never mutate a higher-HLC winner (preserves floor-filtered associativity).
  if (na.updatedAt !== nb.updatedAt) {
    return na.updatedAt > nb.updatedAt ? na : nb;
  }

  // Identical HLC tie-break (§7.5):
  // 1. Prefer `deleted === false`
  // 2. Smaller `deviceId`
  // 3. Prefer `excludeFromTimeline === true` over absent/false so an older pre-v0.1.46 replica
  //    or pre-upgrade local row that stripped `excludeFromTimeline` at identical
  //    `(updatedAt, deleted, deviceId)` never erases it (even when `title`/`imageUrl` differ
  //    across RSS refreshes). Genuine toggles always bump `updatedAt` via LWW.
  // 4. Deterministic tie-break on base fields (independent of non-empty `movedTo`)
  let winner: SyncSubscription;
  if (na.deleted !== nb.deleted) {
    winner = !na.deleted ? na : nb;
  } else if (na.deviceId !== nb.deviceId) {
    winner = na.deviceId < nb.deviceId ? na : nb;
  } else if (Boolean(na.excludeFromTimeline) !== Boolean(nb.excludeFromTimeline)) {
    winner = na.excludeFromTimeline ? na : nb;
  } else {
    const jsonA = JSON.stringify([
      na.url,
      na.title ?? '',
      na.imageUrl ?? '',
      na.hasCredentials ?? false,
      na.movedTo === null ? 0 : 1,
    ]);
    const jsonB = JSON.stringify([
      nb.url,
      nb.title ?? '',
      nb.imageUrl ?? '',
      nb.hasCredentials ?? false,
      nb.movedTo === null ? 0 : 1,
    ]);
    winner = jsonA <= jsonB ? na : nb;
  }

  // Equal-HLC `movedTo` semilattice: purely value-based (non-null beats null; smaller URL wins),
  // strictly commutative, associative, and idempotent across 3+ concurrent equal-HLC replicas (SYNC-P2-03).
  const mergedMoved = mergeMovedTo(na.movedTo, nb.movedTo);
  if (mergedMoved !== undefined && winner.movedTo !== mergedMoved) {
    return { ...winner, movedTo: mergedMoved };
  }
  return winner;
}

export function pickQueueEntry(a: SyncQueueEntry, b: SyncQueueEntry): SyncQueueEntry {
  if (a.updatedAt !== b.updatedAt) {
    return a.updatedAt > b.updatedAt ? a : b;
  }
  // Identical HLC tie-break (§7.5):
  // 1. Prefer `removed === false`
  // 2. Smaller `deviceId`
  // 3. Deterministic tie-break (`pos`, `addedAt`, canonical JSON)
  if (a.removed !== b.removed) {
    return !a.removed ? a : b;
  }
  if (a.deviceId !== b.deviceId) {
    return a.deviceId < b.deviceId ? a : b;
  }
  if (a.pos !== b.pos) {
    return a.pos < b.pos ? a : b;
  }
  if (a.addedAt !== b.addedAt) {
    return a.addedAt < b.addedAt ? a : b;
  }
  return JSON.stringify(canonicalizeValue(a)) <= JSON.stringify(canonicalizeValue(b)) ? a : b;
}

export function pickProgress(a: SyncProgress, b: SyncProgress): SyncProgress {
  if (a.updatedAt !== b.updatedAt) {
    return a.updatedAt > b.updatedAt ? a : b;
  }
  // Identical HLC tie-break (§7.5):
  // 1. Higher `rank(state)` (`PLAYED > IN_PROGRESS > NEW`)
  // 2. Larger `positionMs`
  // 3. Smaller `deviceId`
  // 4. Deterministic canonical JSON (key-order independent)
  const rankA = PROGRESS_STATE_RANK[a.state];
  const rankB = PROGRESS_STATE_RANK[b.state];
  if (rankA !== rankB) {
    return rankA > rankB ? a : b;
  }
  if (a.positionMs !== b.positionMs) {
    return a.positionMs > b.positionMs ? a : b;
  }
  if (a.deviceId !== b.deviceId) {
    return a.deviceId < b.deviceId ? a : b;
  }
  return JSON.stringify(canonicalizeValue(a)) <= JSON.stringify(canonicalizeValue(b)) ? a : b;
}

/**
 * Pure LWW register merge for the synced `activeEpisode` (higher `updatedAt` wins). Equal-HLC
 * tie-break (a strict total order on canonical values, so the merge is commutative, associative,
 * and idempotent): non-null `episodeKey` beats `null`, then smaller `episodeKey`, smaller
 * `deviceId`, smaller canonical JSON. Absent on one side → the other side (canonical form).
 */
export function pickActiveEpisode(
  a: SyncActiveEpisode | undefined,
  b: SyncActiveEpisode | undefined,
): SyncActiveEpisode | undefined {
  if (!a) return b ? normalizeActiveEpisode(b) : undefined;
  if (!b) return normalizeActiveEpisode(a);
  const na = normalizeActiveEpisode(a);
  const nb = normalizeActiveEpisode(b);
  if (na.updatedAt !== nb.updatedAt) {
    return na.updatedAt > nb.updatedAt ? na : nb;
  }
  if ((na.episodeKey === null) !== (nb.episodeKey === null)) {
    return na.episodeKey !== null ? na : nb;
  }
  if (na.episodeKey !== null && nb.episodeKey !== null && na.episodeKey !== nb.episodeKey) {
    return na.episodeKey < nb.episodeKey ? na : nb;
  }
  if (na.deviceId !== nb.deviceId) {
    return na.deviceId < nb.deviceId ? na : nb;
  }
  return JSON.stringify(canonicalizeValue(na)) <= JSON.stringify(canonicalizeValue(nb)) ? na : nb;
}

function mergeMap<T extends { readonly updatedAt: number }>(
  mapA: SyncMap<T>,
  mapB: SyncMap<T>,
  pick: (x: T, y: T) => T,
): SyncMap<T> {
  const floor = Math.max(mapA.floor, mapB.floor);
  const allKeys = new Set<string>([...Object.keys(mapA.items), ...Object.keys(mapB.items)]);
  const sortedKeys = [...allKeys].sort();

  const items: Record<string, T> = {};
  for (const key of sortedKeys) {
    const x = mapA.items[key];
    const y = mapB.items[key];

    if (x === undefined && y === undefined) continue;
    // Floor rule (§7.5): an entry known to only one side and at/below the other side's floor
    // was tombstoned-and-GC'd (or evicted) there -> drop instead of resurrecting.
    if (x === undefined) {
      if (y!.updatedAt <= mapA.floor) continue;
      items[key] = y!;
      continue;
    }
    if (y === undefined) {
      if (x.updatedAt <= mapB.floor) continue;
      items[key] = x;
      continue;
    }
    items[key] = pick(x, y);
  }

  return { floor, items };
}

/**
 * Pure, deterministic, commutative, associative, and idempotent state-based CRDT merge
 * of two `SyncDocument`s (ARCHITECTURE.md §7.5).
 *
 * Never reads wall clock, never mutates entity timestamps, and never increments `rev`
 * (`SyncEngine` stamps `rev`/`writtenAt`/`writtenBy` only when uploading).
 */
export function mergeSyncDocuments(a: SyncDocument, b: SyncDocument): SyncDocument {
  const deviceIds = [...new Set<DeviceId>([...Object.keys(a.devices), ...Object.keys(b.devices)])].sort();
  const devices: Record<DeviceId, SyncDevice> = {};
  for (const id of deviceIds) {
    const da = a.devices[id];
    const db = b.devices[id];
    if (da && db) {
      devices[id] = pickDevice(da, db);
    } else if (da) {
      devices[id] = da;
    } else if (db) {
      devices[id] = db;
    }
  }

  const subscriptions = normalizeSubscriptionsMap(
    mergeMap(a.subscriptions, b.subscriptions, pickSubscription),
  );
  const queue = mergeMap(a.queue, b.queue, pickQueueEntry);
  const progress = mergeMap(a.progress, b.progress, pickProgress);

  // Monotone-max watermark (join-semilattice: commutative, associative, idempotent).
  // Invalid values (NaN, negative, > MAX_SAFE_INTEGER) are treated as absent on both sides.
  const timelineCutoffMs = Math.max(
    isValidTimelineCutoff(a.timelineCutoffMs) ? Math.trunc(a.timelineCutoffMs) : 0,
    isValidTimelineCutoff(b.timelineCutoffMs) ? Math.trunc(b.timelineCutoffMs) : 0,
  );

  const activeEpisode = pickActiveEpisode(a.activeEpisode, b.activeEpisode);

  const entityHlcMax = computeEntityMapsHlcMax({
    subscriptions,
    queue,
    progress,
    ...(activeEpisode !== undefined ? { activeEpisode } : {}),
  });
  const hlcMax = Math.max(a.hlcMax, b.hlcMax, entityHlcMax);

  // Commutative, associative, idempotent envelope preservation (`merge(a, a) == a`)
  const rev = Math.max(a.rev, b.rev);
  let writtenAt: number;
  let writtenBy: DeviceId;
  if (a.writtenAt !== b.writtenAt) {
    if (a.writtenAt > b.writtenAt) {
      writtenAt = a.writtenAt;
      writtenBy = a.writtenBy;
    } else {
      writtenAt = b.writtenAt;
      writtenBy = b.writtenBy;
    }
  } else {
    writtenAt = a.writtenAt;
    writtenBy = a.writtenBy <= b.writtenBy ? a.writtenBy : b.writtenBy;
  }

  return {
    schema: SYNC_SCHEMA_ID,
    schemaVersion: Math.max(a.schemaVersion, b.schemaVersion, SYNC_SCHEMA_VERSION),
    rev,
    writtenAt,
    writtenBy,
    hlcMax,
    devices,
    subscriptions,
    queue,
    progress,
    ...(timelineCutoffMs > 0 ? { timelineCutoffMs } : {}),
    ...(activeEpisode !== undefined ? { activeEpisode } : {}),
  };
}
