import { MiniPodError } from '../errors';
import { gzipCompress, gzipDecompress, isGzipBytes } from '../util/gzip';
import {
  SYNC_SCHEMA_ID,
  SYNC_SCHEMA_VERSION,
  type DeviceId,
  type EpochMs,
  type HlcMs,
  type ProgressState,
  type QueueStub,
  type SyncActiveEpisode,
  type SyncDevice,
  type SyncDocument,
  type SyncEntityMaps,
  type SyncMap,
  type SyncProgress,
  type SyncQueueEntry,
  type SyncSubscription,
} from '../types';

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8');

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function expectNonNegInt(val: unknown, field: string): number {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
    throw new MiniPodError('sync-schema', `Invalid numeric field "${field}" in sync document`);
  }
  return Math.trunc(val);
}

function expectString(val: unknown, field: string): string {
  if (typeof val !== 'string') {
    throw new MiniPodError('sync-schema', `Invalid string field "${field}" in sync document`);
  }
  return val;
}

function expectBoolean(val: unknown, field: string): boolean {
  if (typeof val !== 'boolean') {
    throw new MiniPodError('sync-schema', `Invalid boolean field "${field}" in sync document`);
  }
  return val;
}

function parseDevices(raw: unknown): Record<DeviceId, SyncDevice> {
  if (!isRecord(raw)) {
    throw new MiniPodError('sync-schema', 'Invalid "devices" map in sync document');
  }
  const out: Record<DeviceId, SyncDevice> = {};
  for (const [deviceId, entry] of Object.entries(raw)) {
    if (!isRecord(entry)) {
      throw new MiniPodError('sync-schema', `Invalid device entry "${deviceId}"`);
    }
    out[deviceId] = {
      name: expectString(entry['name'], `devices.${deviceId}.name`),
      app: expectString(entry['app'], `devices.${deviceId}.app`),
      lastSeenAt: expectNonNegInt(entry['lastSeenAt'], `devices.${deviceId}.lastSeenAt`),
    };
  }
  return out;
}

function parseSubscriptionsMap(raw: unknown): SyncMap<SyncSubscription> {
  if (!isRecord(raw) || !isRecord(raw['items'])) {
    throw new MiniPodError('sync-schema', 'Invalid "subscriptions" map in sync document');
  }
  const floor = expectNonNegInt(raw['floor'], 'subscriptions.floor');
  const items: Record<string, SyncSubscription> = {};
  for (const [key, item] of Object.entries(raw['items'])) {
    if (!isRecord(item)) {
      throw new MiniPodError('sync-schema', `Invalid subscription "${key}"`);
    }
    const url = expectString(item['url'], `subscriptions.items.${key}.url`);
    const updatedAt = expectNonNegInt(item['updatedAt'], `subscriptions.items.${key}.updatedAt`);
    const deleted = expectBoolean(item['deleted'], `subscriptions.items.${key}.deleted`);
    const deviceId = expectString(item['deviceId'], `subscriptions.items.${key}.deviceId`);
    const movedTo =
      item['movedTo'] === null
        ? null
        : typeof item['movedTo'] === 'string'
          ? item['movedTo']
          : undefined;
    const title = typeof item['title'] === 'string' ? item['title'] : undefined;
    const imageUrl = typeof item['imageUrl'] === 'string' ? item['imageUrl'] : undefined;
    const hasCredentials = typeof item['hasCredentials'] === 'boolean' ? item['hasCredentials'] : undefined;
    // Canonical form omits `excludeFromTimeline` on tombstones or when false/absent (keeps `schemaVersion: 1`).
    const excludeFromTimeline = !deleted && item['excludeFromTimeline'] === true ? true : undefined;

    items[key] = {
      url,
      updatedAt,
      deleted,
      deviceId,
      ...(movedTo !== undefined ? { movedTo } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(imageUrl !== undefined ? { imageUrl } : {}),
      ...(hasCredentials !== undefined ? { hasCredentials } : {}),
      ...(excludeFromTimeline !== undefined ? { excludeFromTimeline } : {}),
    };
  }
  return { floor, items };
}

function parseQueueStub(raw: unknown, key: string): QueueStub {
  if (!isRecord(raw)) {
    throw new MiniPodError('sync-schema', `Invalid queue stub for "${key}"`);
  }
  const identity = expectString(raw['identity'], `queue.${key}.stub.identity`);
  const title = expectString(raw['title'], `queue.${key}.stub.title`);
  const feedUrl = expectString(raw['feedUrl'], `queue.${key}.stub.feedUrl`);
  const feedTitle = typeof raw['feedTitle'] === 'string' ? raw['feedTitle'] : undefined;
  const enclosureUrl = typeof raw['enclosureUrl'] === 'string' ? raw['enclosureUrl'] : undefined;
  const enclosureMime = typeof raw['enclosureMime'] === 'string' ? raw['enclosureMime'] : undefined;
  const durationMs =
    typeof raw['durationMs'] === 'number' && Number.isFinite(raw['durationMs']) && raw['durationMs'] >= 0
      ? Math.trunc(raw['durationMs'])
      : undefined;
  const imageUrl = typeof raw['imageUrl'] === 'string' ? raw['imageUrl'] : undefined;
  const pubDate =
    typeof raw['pubDate'] === 'number' && Number.isFinite(raw['pubDate'])
      ? Math.trunc(raw['pubDate'])
      : undefined;

  return {
    identity,
    title,
    feedUrl,
    ...(feedTitle !== undefined ? { feedTitle } : {}),
    ...(enclosureUrl !== undefined ? { enclosureUrl } : {}),
    ...(enclosureMime !== undefined ? { enclosureMime } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(imageUrl !== undefined ? { imageUrl } : {}),
    ...(pubDate !== undefined ? { pubDate } : {}),
  };
}

function parseQueueMap(raw: unknown): SyncMap<SyncQueueEntry> {
  if (!isRecord(raw) || !isRecord(raw['items'])) {
    throw new MiniPodError('sync-schema', 'Invalid "queue" map in sync document');
  }
  const floor = expectNonNegInt(raw['floor'], 'queue.floor');
  const items: Record<string, SyncQueueEntry> = {};
  for (const [key, item] of Object.entries(raw['items'])) {
    if (!isRecord(item)) {
      throw new MiniPodError('sync-schema', `Invalid queue entry "${key}"`);
    }
    const feedKey = expectString(item['feedKey'], `queue.items.${key}.feedKey`);
    const pos = expectString(item['pos'], `queue.items.${key}.pos`);
    const addedAt = expectNonNegInt(item['addedAt'], `queue.items.${key}.addedAt`);
    const updatedAt = expectNonNegInt(item['updatedAt'], `queue.items.${key}.updatedAt`);
    const removed = expectBoolean(item['removed'], `queue.items.${key}.removed`);
    const deviceId = expectString(item['deviceId'], `queue.items.${key}.deviceId`);
    const stub = item['stub'] !== undefined && item['stub'] !== null ? parseQueueStub(item['stub'], key) : undefined;

    items[key] = {
      feedKey,
      pos,
      addedAt,
      updatedAt,
      removed,
      deviceId,
      ...(stub !== undefined ? { stub } : {}),
    };
  }
  return { floor, items };
}

function parseProgressState(val: unknown, key: string): ProgressState {
  if (val === 'NEW' || val === 'IN_PROGRESS' || val === 'PLAYED') {
    return val;
  }
  throw new MiniPodError('sync-schema', `Invalid progress state for "${key}": ${String(val)}`);
}

function parseProgressMap(raw: unknown): SyncMap<SyncProgress> {
  if (!isRecord(raw) || !isRecord(raw['items'])) {
    throw new MiniPodError('sync-schema', 'Invalid "progress" map in sync document');
  }
  const floor = expectNonNegInt(raw['floor'], 'progress.floor');
  const items: Record<string, SyncProgress> = {};
  for (const [key, item] of Object.entries(raw['items'])) {
    if (!isRecord(item)) {
      throw new MiniPodError('sync-schema', `Invalid progress entry "${key}"`);
    }
    const feedKey = expectString(item['feedKey'], `progress.items.${key}.feedKey`);
    const state = parseProgressState(item['state'], key);
    // Slim wire form (§7.1): `PLAYED` entries omit `positionMs` when it is `0`.
    const positionMs =
      state === 'PLAYED' && item['positionMs'] === undefined
        ? 0
        : expectNonNegInt(item['positionMs'], `progress.items.${key}.positionMs`);
    const updatedAt = expectNonNegInt(item['updatedAt'], `progress.items.${key}.updatedAt`);
    const deviceId = expectString(item['deviceId'], `progress.items.${key}.deviceId`);
    const identity = typeof item['identity'] === 'string' ? item['identity'] : undefined;
    const durationMs =
      typeof item['durationMs'] === 'number' && Number.isFinite(item['durationMs']) && item['durationMs'] >= 0
        ? Math.trunc(item['durationMs'])
        : undefined;
    const playedAt =
      item['playedAt'] === null
        ? null
        : typeof item['playedAt'] === 'number' && Number.isFinite(item['playedAt'])
          ? Math.trunc(item['playedAt'])
          : undefined;

    items[key] = normalizeSyncProgress({
      feedKey,
      positionMs,
      state,
      updatedAt,
      deviceId,
      ...(identity !== undefined ? { identity } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(playedAt !== undefined ? { playedAt } : {}),
    });
  }
  return { floor, items };
}

/** Canonical in-memory form of a subscription entry: omits `excludeFromTimeline` when `false`, `undefined`, or `deleted`. */
export function normalizeSyncSubscription(s: SyncSubscription): SyncSubscription {
  if ('excludeFromTimeline' in s && (s.deleted || s.excludeFromTimeline !== true)) {
    const { excludeFromTimeline: _dropped, ...rest } = s;
    void _dropped;
    return rest;
  }
  return s;
}

/** Normalizes every entry of a subscriptions map (returns the same map when already canonical). */
export function normalizeSubscriptionsMap(map: SyncMap<SyncSubscription>): SyncMap<SyncSubscription> {
  let changed = false;
  const items: Record<string, SyncSubscription> = {};
  for (const [key, s] of Object.entries(map.items)) {
    const n = normalizeSyncSubscription(s);
    if (n !== s) changed = true;
    items[key] = n;
  }
  return changed ? { floor: map.floor, items } : map;
}

/** Canonical in-memory form of a progress entry (slim `PLAYED`, ARCHITECTURE.md §7.1):
 * - `PLAYED`: only `feedKey`, `positionMs`, `state`, `updatedAt`, `deviceId`, and a numeric `playedAt`
 *   (defaults to `updatedAt` when missing/null). `identity` / `durationMs` are dropped: they come from the
 *   RSS feed / local `episodes` table and are only needed to resume unfinished episodes.
 * - non-`PLAYED`: never carries `playedAt: null`; keeps `identity` / `durationMs` (feed-redirect resume).
 *
 * Every producer of sync maps (parse, stores' `loadLocalDoc`, engine local doc) emits this form so
 * `entityMapsEqual`, `pickProgress`, `applyMerged`, and `markClean` agree byte-for-byte (zero ping-pong).
 * Pure and idempotent: `normalizeSyncProgress(normalizeSyncProgress(p))` deep-equals `normalizeSyncProgress(p)`.
 */
export function normalizeSyncProgress(p: SyncProgress): SyncProgress {
  if (p.state === 'PLAYED') {
    const playedAt = typeof p.playedAt === 'number' ? p.playedAt : p.updatedAt;
    if (p.identity === undefined && p.durationMs === undefined && p.playedAt === playedAt) {
      const keys = Object.keys(p);
      if (keys.length === 6) return p;
    }
    return {
      feedKey: p.feedKey,
      positionMs: p.positionMs,
      state: p.state,
      updatedAt: p.updatedAt,
      deviceId: p.deviceId,
      playedAt,
    };
  }
  if (p.playedAt === null || ('playedAt' in p && p.playedAt === undefined)) {
    const { playedAt: _dropped, ...rest } = p;
    return rest;
  }
  return p;
}

/** Canonical (slim-form, key-order independent) equality of two progress entries. */
export function syncProgressEqual(a: SyncProgress, b: SyncProgress): boolean {
  return (
    JSON.stringify(canonicalizeValue(normalizeSyncProgress(a))) ===
    JSON.stringify(canonicalizeValue(normalizeSyncProgress(b)))
  );
}

/** Normalizes every entry of a progress map (returns the same map when already canonical). */
export function normalizeProgressMap(map: SyncMap<SyncProgress>): SyncMap<SyncProgress> {
  let changed = false;
  const items: Record<string, SyncProgress> = {};
  for (const [key, p] of Object.entries(map.items)) {
    const n = normalizeSyncProgress(p);
    if (n !== p) changed = true;
    items[key] = n;
  }
  return changed ? { floor: map.floor, items } : map;
}

/** Wire form of a canonical progress entry: `PLAYED` omits `positionMs === 0` and `playedAt === updatedAt`. */
function toWireProgress(p: SyncProgress): Record<string, unknown> {
  const n = normalizeSyncProgress(p);
  if (n.state !== 'PLAYED') return { ...n };
  return {
    feedKey: n.feedKey,
    state: n.state,
    updatedAt: n.updatedAt,
    deviceId: n.deviceId,
    ...(n.positionMs !== 0 ? { positionMs: n.positionMs } : {}),
    ...(n.playedAt !== n.updatedAt ? { playedAt: n.playedAt } : {}),
  };
}

function progressItemsToWire(items: Readonly<Record<string, SyncProgress>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, p] of Object.entries(items)) {
    out[key] = toWireProgress(p);
  }
  return out;
}

/**
 * `true` for a usable 「全部标为已播」 watermark: a positive finite number whose truncation is a safe
 * integer (rejects NaN/Infinity/negatives and bogus huge floats such as `1e30` that would otherwise
 * permanently poison the monotone-max watermark).
 */
export function isValidTimelineCutoff(val: unknown): val is number {
  return (
    typeof val === 'number' &&
    Number.isFinite(val) &&
    val > 0 &&
    Number.isSafeInteger(Math.trunc(val)) &&
    Math.trunc(val) > 0
  );
}

function parseTimelineCutoff(raw: unknown): number | undefined {
  // Optional, lenient (forward-compatible): unknown/invalid encodings are ignored rather than fatal.
  return isValidTimelineCutoff(raw) ? Math.trunc(raw) : undefined;
}

/**
 * Canonical in-memory form of the `activeEpisode` register: drops `undefined` keys, and drops
 * `feedKey` / `stub` when `episodeKey === null` (a cleared register carries no episode metadata).
 * Pure and idempotent; every producer (parse, stores, merge) emits this form (zero ping-pong).
 */
export function normalizeActiveEpisode(a: SyncActiveEpisode): SyncActiveEpisode {
  if (a.episodeKey === null) {
    if (Object.keys(a).length === 3 && 'updatedAt' in a && 'deviceId' in a) return a;
    return { episodeKey: null, updatedAt: a.updatedAt, deviceId: a.deviceId };
  }
  return {
    episodeKey: a.episodeKey,
    ...(a.feedKey !== undefined ? { feedKey: a.feedKey } : {}),
    updatedAt: a.updatedAt,
    deviceId: a.deviceId,
    ...(a.stub !== undefined ? { stub: a.stub } : {}),
  };
}

/** Canonical (key-order independent) equality of two optional `activeEpisode` registers. */
export function activeEpisodeEqual(
  a: SyncActiveEpisode | undefined | null,
  b: SyncActiveEpisode | undefined | null,
): boolean {
  if (!a || !b) return !a && !b;
  return (
    JSON.stringify(canonicalizeValue(normalizeActiveEpisode(a))) ===
    JSON.stringify(canonicalizeValue(normalizeActiveEpisode(b)))
  );
}

/**
 * Optional, lenient (forward-compatible) parse of `activeEpisode`: an invalid register is ignored
 * (treated as absent) rather than failing the whole document; an invalid `stub` is dropped.
 * Valid: `episodeKey` non-blank string or `null`, `updatedAt` safe non-negative integer,
 * `deviceId` string, optional `feedKey` string, optional `stub` (only when `episodeKey !== null`).
 */
export function parseActiveEpisode(raw: unknown): SyncActiveEpisode | undefined {
  if (!isRecord(raw)) return undefined;
  const episodeKey = raw['episodeKey'];
  if (!(episodeKey === null || (typeof episodeKey === 'string' && episodeKey.trim().length > 0))) return undefined;
  const updatedAt = raw['updatedAt'];
  if (typeof updatedAt !== 'number' || !Number.isSafeInteger(updatedAt) || updatedAt < 0) return undefined;
  const deviceId = raw['deviceId'];
  if (typeof deviceId !== 'string') return undefined;
  if (episodeKey === null) {
    return { episodeKey: null, updatedAt, deviceId };
  }
  const feedKey = typeof raw['feedKey'] === 'string' && raw['feedKey'].length > 0 ? raw['feedKey'] : undefined;
  let stub: QueueStub | undefined;
  if (raw['stub'] !== undefined && raw['stub'] !== null) {
    try {
      stub = parseQueueStub(raw['stub'], `activeEpisode`);
    } catch {
      stub = undefined;
    }
  }
  return normalizeActiveEpisode({
    episodeKey,
    updatedAt,
    deviceId,
    ...(feedKey !== undefined ? { feedKey } : {}),
    ...(stub !== undefined ? { stub } : {}),
  });
}

/**
 * Validates and parses a `minipod-sync-v1.json` document from UTF-8 bytes or string.
 * Rejects malformed JSON or mismatched schema with `MiniPodError('sync-schema', ...)`.
 * If `schemaVersion > SYNC_SCHEMA_VERSION`, sets `details.newerSchemaVersion = true` so
 * the engine enters read-only "update MiniPod" mode instead of overwriting (§9.3).
 */
export function parseSyncDocument(input: string | Uint8Array): SyncDocument {
  const text = typeof input === 'string' ? input : utf8Decoder.decode(input);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new MiniPodError('sync-schema', 'Sync file is not valid JSON', { cause: err });
  }

  if (!isRecord(raw)) {
    throw new MiniPodError('sync-schema', 'Sync file root must be a JSON object');
  }

  if (raw['schema'] !== SYNC_SCHEMA_ID) {
    throw new MiniPodError('sync-schema', `Unexpected sync schema "${String(raw['schema'])}"`, {
      details: { schema: raw['schema'] },
    });
  }

  const version = raw['schemaVersion'];
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    throw new MiniPodError('sync-schema', `Invalid sync schemaVersion "${String(version)}"`);
  }
  if (version > SYNC_SCHEMA_VERSION) {
    throw new MiniPodError(
      'sync-schema',
      `Sync file requires schemaVersion ${version} (this app supports up to ${SYNC_SCHEMA_VERSION}). Please update MiniPod.`,
      { details: { schemaVersion: version, newerSchemaVersion: true } },
    );
  }

  const timelineCutoffMs = parseTimelineCutoff(raw['timelineCutoffMs']);
  const activeEpisode = parseActiveEpisode(raw['activeEpisode']);
  return {
    schema: SYNC_SCHEMA_ID,
    schemaVersion: version,
    rev: expectNonNegInt(raw['rev'], 'rev'),
    writtenAt: expectNonNegInt(raw['writtenAt'], 'writtenAt'),
    writtenBy: expectString(raw['writtenBy'], 'writtenBy'),
    hlcMax: expectNonNegInt(raw['hlcMax'], 'hlcMax'),
    devices: parseDevices(raw['devices']),
    subscriptions: parseSubscriptionsMap(raw['subscriptions']),
    queue: parseQueueMap(raw['queue']),
    progress: parseProgressMap(raw['progress']),
    ...(timelineCutoffMs !== undefined ? { timelineCutoffMs } : {}),
    ...(activeEpisode !== undefined ? { activeEpisode } : {}),
  };
}

/**
 * Async byte-level parser used by `SyncEngine` and providers: transparently gunzips payloads that
 * start with the gzip magic (`1f 8b`, bounded by `MAX_DECOMPRESSED_SYNC_BYTES`), otherwise parses plain
 * UTF-8 JSON (100% backward compatible with legacy uncompressed `minipod-sync-v1.json`).
 */
export async function parseSyncDocumentBytes(bytes: Uint8Array): Promise<SyncDocument> {
  if (!isGzipBytes(bytes)) {
    return parseSyncDocument(bytes);
  }
  let plain: Uint8Array;
  try {
    plain = await gzipDecompress(bytes);
  } catch (err) {
    if (err instanceof MiniPodError && err.code === 'unsupported') {
      // A newer MiniPod wrote a compressed file this runtime cannot inflate: treat like a newer
      // schema (read-only, never archived as corrupt, never overwritten) until the app/WebView updates.
      throw new MiniPodError(
        'sync-schema',
        'Sync file is gzip-compressed but this runtime lacks DecompressionStream. Please update MiniPod.',
        { cause: err, details: { newerSchemaVersion: true, unsupportedEncoding: 'gzip' } },
      );
    }
    throw MiniPodError.wrap(err, 'sync-schema');
  }
  return parseSyncDocument(plain);
}

export function canonicalizeValue(val: unknown): unknown {
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(canonicalizeValue);
  const rec = val as Record<string, unknown>;
  const sortedKeys = Object.keys(rec).sort();
  const out: Record<string, unknown> = {};
  for (const k of sortedKeys) {
    const v = rec[k];
    if (v !== undefined) {
      out[k] = canonicalizeValue(v);
    }
  }
  return out;
}

/**
 * Serializes a `SyncDocument` into canonical, deterministically ordered UTF-8 JSON.
 */
export function stringifySyncDocument(doc: SyncDocument): string {
  const timelineCutoffMs = doc.timelineCutoffMs ?? 0;
  const ordered = {
    schema: doc.schema,
    schemaVersion: doc.schemaVersion,
    rev: doc.rev,
    writtenAt: doc.writtenAt,
    writtenBy: doc.writtenBy,
    hlcMax: doc.hlcMax,
    devices: canonicalizeValue(doc.devices),
    subscriptions: {
      floor: doc.subscriptions.floor,
      items: canonicalizeValue(normalizeSubscriptionsMap(doc.subscriptions).items),
    },
    queue: {
      floor: doc.queue.floor,
      items: canonicalizeValue(doc.queue.items),
    },
    progress: {
      floor: doc.progress.floor,
      items: canonicalizeValue(progressItemsToWire(doc.progress.items)),
    },
    ...(timelineCutoffMs > 0 ? { timelineCutoffMs } : {}),
    ...(doc.activeEpisode !== undefined
      ? { activeEpisode: canonicalizeValue(normalizeActiveEpisode(doc.activeEpisode)) }
      : {}),
  };
  // Compact (no indentation): deterministic key order comes from `canonicalizeValue`.
  return JSON.stringify(ordered);
}

export function serializeSyncDocument(doc: SyncDocument): Uint8Array {
  return utf8Encoder.encode(stringifySyncDocument(doc));
}

export interface SerializeSyncDocumentOptions {
  /** Default `true`: gzip when `CompressionStream` exists and the result is strictly smaller. */
  readonly compress?: boolean;
}

/**
 * Async byte-level serializer used by `SyncEngine` and providers: compact canonical UTF-8 JSON,
 * gzip-compressed when `CompressionStream` is available and compression strictly shrinks the payload;
 * otherwise (or on any compression failure) falls back cleanly to plain UTF-8 JSON.
 */
export async function serializeSyncDocumentBytes(
  doc: SyncDocument,
  options?: SerializeSyncDocumentOptions,
): Promise<Uint8Array> {
  const raw = serializeSyncDocument(doc);
  if (options?.compress === false || typeof CompressionStream === 'undefined') {
    return raw;
  }
  try {
    const compressed = await gzipCompress(raw);
    return compressed.byteLength < raw.byteLength ? compressed : raw;
  } catch {
    return raw;
  }
}

export function createEmptySyncDocument(deviceId: DeviceId = 'd_00000000000000000000000000000000', writtenAt: EpochMs = 0): SyncDocument {
  return {
    schema: SYNC_SCHEMA_ID,
    schemaVersion: SYNC_SCHEMA_VERSION,
    rev: 0,
    writtenAt,
    writtenBy: deviceId,
    hlcMax: 0,
    devices: {},
    subscriptions: { floor: 0, items: {} },
    queue: { floor: 0, items: {} },
    progress: { floor: 0, items: {} },
  };
}

/**
 * Computes the maximum HLC timestamp across all entity records and floors in `maps`.
 * `timelineCutoffMs` is a wall-clock `pubDate` watermark (not an HLC) and is deliberately excluded.
 */
export function computeEntityMapsHlcMax(maps: SyncEntityMaps): HlcMs {
  let max = Math.max(maps.subscriptions.floor, maps.queue.floor, maps.progress.floor, 0);
  for (const sub of Object.values(maps.subscriptions.items)) {
    if (sub.updatedAt > max) max = sub.updatedAt;
  }
  for (const q of Object.values(maps.queue.items)) {
    if (q.updatedAt > max) max = q.updatedAt;
    if (q.addedAt > max) max = q.addedAt;
  }
  for (const p of Object.values(maps.progress.items)) {
    if (p.updatedAt > max) max = p.updatedAt;
    if (typeof p.playedAt === 'number' && p.playedAt > max) max = p.playedAt;
  }
  if (maps.activeEpisode && maps.activeEpisode.updatedAt > max) max = maps.activeEpisode.updatedAt;
  return max;
}

/**
 * Deep structural equality over entity maps (`subscriptions`, `queue`, `progress`, plus the
 * `timelineCutoffMs` / `activeEpisode` registers) ONLY,
 * ignoring `devices`, `rev`, `writtenAt`, `writtenBy`, and `hlcMax` (ARCHITECTURE.md §9.1).
 */
export function entityMapsEqual(a: SyncEntityMaps, b: SyncEntityMaps): boolean {
  if (
    a.subscriptions.floor !== b.subscriptions.floor ||
    a.queue.floor !== b.queue.floor ||
    a.progress.floor !== b.progress.floor ||
    (a.timelineCutoffMs ?? 0) !== (b.timelineCutoffMs ?? 0) ||
    !activeEpisodeEqual(a.activeEpisode, b.activeEpisode)
  ) {
    return false;
  }
  // Progress is compared in canonical slim form so legacy fat `PLAYED` entries never cause ping-pong.
  return (
    JSON.stringify(canonicalizeValue(normalizeSubscriptionsMap(a.subscriptions).items)) ===
      JSON.stringify(canonicalizeValue(normalizeSubscriptionsMap(b.subscriptions).items)) &&
    JSON.stringify(canonicalizeValue(a.queue.items)) ===
      JSON.stringify(canonicalizeValue(b.queue.items)) &&
    JSON.stringify(canonicalizeValue(normalizeProgressMap(a.progress).items)) ===
      JSON.stringify(canonicalizeValue(normalizeProgressMap(b.progress).items))
  );
}
