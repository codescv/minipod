/**
 * Silent next-launch Web OTA bridge (`MiniPodOta` native plugin on Android and iOS).
 *
 * Zero external dependencies so `@minipod/ui` stays portable across desktop Web and native
 * Capacitor shells. Safe no-op on Web / Desktop / older native binaries without `MiniPodOta`.
 * Exposes live OTA sync status via `subscribeOtaStatus()` combining native `statusChange` events
 * (when supported) with JS-side in-flight `sync()` tracking for older native shells.
 */
import { isNativeCapacitorRuntime } from './platform-runtime';

export type OtaSyncState =
  | 'up_to_date'
  | 'staged'
  | 'already_staged'
  | 'in_progress'
  | 'incompatible_bridge'
  | 'blocked_version'
  | 'disabled'
  | 'error';

export type OtaSyncPhase = 'idle' | 'checking' | 'downloading' | 'installing';

export interface OtaReadyResult {
  readonly confirmed: boolean;
  readonly bundledVersion: string;
  readonly activeVersion: string;
  readonly isOtaActive: boolean;
  readonly pendingVersion?: string | null;
  readonly nativeBridgeVersion?: number;
}

export interface OtaSyncResult {
  readonly status: OtaSyncState;
  readonly bundledVersion: string;
  readonly activeVersion: string;
  readonly pendingVersion?: string | null;
  readonly latestVersion?: string | null;
  readonly minNativeBridgeVersion?: number;
  readonly nativeBridgeVersion: number;
  readonly error?: string;
}

export interface OtaStatus {
  readonly bundledVersion: string;
  readonly activeVersion: string;
  readonly isOtaActive: boolean;
  readonly pendingVersion: string | null;
  readonly nativeBridgeVersion: number;
  readonly manifestUrl?: string;
  readonly isSyncing?: boolean;
  readonly syncPhase?: OtaSyncPhase;
  readonly syncTargetVersion?: string | null;
  readonly syncDownloadedBytes?: number | null;
  readonly syncTotalBytes?: number | null;
}

export type OtaSyncDisplay =
  | { readonly kind: 'updating'; readonly version: string | null; readonly percent: number | null }
  | { readonly kind: 'checking' }
  | { readonly kind: 'pending'; readonly version: string };

export interface OtaListenerHandle {
  readonly remove?: () => void | Promise<void>;
}

export interface MiniPodOtaPluginLike {
  notifyAppReady?(): Promise<OtaReadyResult>;
  sync?(): Promise<OtaSyncResult>;
  getStatus?(): Promise<OtaStatus>;
  resetToBundled?(): Promise<{ readonly ok: boolean }>;
  addListener?(
    eventName: 'statusChange',
    listenerFunc: (status: OtaStatus) => void,
  ): Promise<OtaListenerHandle> | OtaListenerHandle;
}

interface CapacitorOtaGlobalLike {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  isPluginAvailable?: (name: string) => boolean;
  registerPlugin?: (name: string) => MiniPodOtaPluginLike;
  addListener?: (
    pluginId: string,
    eventName: string,
    cb: (data: unknown) => void,
  ) => Promise<OtaListenerHandle> | OtaListenerHandle;
  Plugins?: {
    MiniPodOta?: MiniPodOtaPluginLike;
    App?: {
      addListener?: (
        event: 'appStateChange',
        cb: (state: { readonly isActive: boolean }) => void,
      ) =>
        | Promise<{ remove?: () => void | Promise<void> }>
        | { remove?: () => void | Promise<void> };
    };
  };
}

/** Minimum interval between silent foreground OTA checks after a successful check (30 min). */
export const OTA_FOREGROUND_SYNC_COOLDOWN_MS = 30 * 60 * 1000;
/** Short retry backoff after a transient network/offline OTA check failure (60 seconds). */
export const OTA_ERROR_RETRY_BACKOFF_MS = 60 * 1000;
/** Delay after cold boot before firing the silent background OTA check. */
export const OTA_BOOT_SYNC_DELAY_MS = 2_500;

type OtaStatusListener = (status: OtaStatus) => void;

const statusListeners = new Set<OtaStatusListener>();
let lastSuccessfulSyncAt = 0;
let lastFailedSyncAt = 0;
let readyNotified = false;
let cachedStatus: OtaStatus | null = null;
let inFlightSync: Promise<OtaSyncResult | null> | null = null;
let syncRunId = 0;
let statusSeq = 0;
let sawNativeFinishedForRun = false;
let nativeListenerAttached = false;
let nativeListenerHandle: OtaListenerHandle | null = null;
let nativeListenerGeneration = 0;

function emptyStatus(): OtaStatus {
  return {
    bundledVersion: '',
    activeVersion: '',
    isOtaActive: false,
    pendingVersion: null,
    nativeBridgeVersion: 0,
  };
}

function normalizeSyncPhase(raw: unknown): OtaSyncPhase | undefined {
  return raw === 'idle' || raw === 'checking' || raw === 'downloading' || raw === 'installing'
    ? raw
    : undefined;
}

function normalizeByteCount(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

function normalizeOtaStatus(
  raw: unknown,
): { readonly status: OtaStatus; readonly hasNativeSync: boolean } | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const phase = normalizeSyncPhase(rec.syncPhase);
  const hasNativeSync = typeof rec.isSyncing === 'boolean' || phase !== undefined;
  const base: OtaStatus = {
    bundledVersion: String(rec.bundledVersion ?? ''),
    activeVersion: String(rec.activeVersion ?? ''),
    isOtaActive: Boolean(rec.isOtaActive),
    pendingVersion:
      typeof rec.pendingVersion === 'string' && rec.pendingVersion.trim()
        ? rec.pendingVersion.trim()
        : null,
    nativeBridgeVersion: Number(rec.nativeBridgeVersion ?? 0),
    ...(typeof rec.manifestUrl === 'string' ? { manifestUrl: rec.manifestUrl } : {}),
  };
  if (!hasNativeSync) {
    return { status: base, hasNativeSync: false };
  }
  const syncPhase = phase ?? (rec.isSyncing ? 'checking' : 'idle');
  const isSyncing = typeof rec.isSyncing === 'boolean' ? rec.isSyncing : syncPhase !== 'idle';
  const syncTargetVersion =
    typeof rec.syncTargetVersion === 'string' && rec.syncTargetVersion.trim()
      ? rec.syncTargetVersion.trim()
      : null;
  return {
    hasNativeSync: true,
    status: {
      ...base,
      isSyncing,
      syncPhase,
      syncTargetVersion: isSyncing ? syncTargetVersion : null,
      syncDownloadedBytes: isSyncing ? normalizeByteCount(rec.syncDownloadedBytes) : null,
      syncTotalBytes: isSyncing ? normalizeByteCount(rec.syncTotalBytes) : null,
    },
  };
}

function resolvePendingAfterSync(res: OtaSyncResult, prevPending: string | null): string | null {
  if (typeof res.pendingVersion === 'string') return res.pendingVersion.trim() || null;
  if (res.pendingVersion === null) return null;
  if (res.status === 'staged' || res.status === 'already_staged') {
    return (typeof res.latestVersion === 'string' && res.latestVersion.trim()) || prevPending;
  }
  return null;
}

function emitStatus(next: OtaStatus): OtaStatus {
  cachedStatus = next;
  for (const listener of statusListeners) {
    try {
      listener(next);
    } catch {
      // ignore subscriber errors
    }
  }
  return next;
}

function mergeNativeStatus(
  parsed: { readonly status: OtaStatus; readonly hasNativeSync: boolean },
  source: 'event' | 'poll',
  pollSeq?: number,
): OtaStatus {
  if (source === 'event') {
    statusSeq += 1;
    if (parsed.hasNativeSync && inFlightSync !== null) {
      sawNativeFinishedForRun = !parsed.status.isSyncing;
    }
    return emitStatus(parsed.status);
  }
  if (pollSeq !== statusSeq && cachedStatus) {
    return emitStatus({
      ...cachedStatus,
      bundledVersion: cachedStatus.bundledVersion || parsed.status.bundledVersion,
      activeVersion: cachedStatus.activeVersion || parsed.status.activeVersion,
      isOtaActive: cachedStatus.activeVersion
        ? cachedStatus.isOtaActive
        : parsed.status.isOtaActive,
      nativeBridgeVersion: cachedStatus.nativeBridgeVersion || parsed.status.nativeBridgeVersion,
      ...(cachedStatus.manifestUrl !== undefined
        ? { manifestUrl: cachedStatus.manifestUrl }
        : parsed.status.manifestUrl !== undefined
          ? { manifestUrl: parsed.status.manifestUrl }
          : {}),
    });
  }
  if (parsed.hasNativeSync) {
    if (inFlightSync !== null && !sawNativeFinishedForRun && !parsed.status.isSyncing) {
      return emitStatus({
        ...parsed.status,
        isSyncing: true,
        ...(cachedStatus?.syncPhase && cachedStatus.syncPhase !== 'idle'
          ? { syncPhase: cachedStatus.syncPhase }
          : {}),
      });
    }
    return emitStatus(parsed.status);
  }
  if (inFlightSync !== null) {
    return emitStatus({ ...parsed.status, isSyncing: true });
  }
  return emitStatus(parsed.status);
}

function teardownNativeStatusListener(): void {
  if (!nativeListenerAttached && !nativeListenerHandle) return;
  nativeListenerGeneration += 1;
  nativeListenerAttached = false;
  const handle = nativeListenerHandle;
  nativeListenerHandle = null;
  if (handle?.remove) {
    try {
      void Promise.resolve(handle.remove()).catch(() => undefined);
    } catch {
      // ignore teardown errors
    }
  }
}

function ensureNativeStatusListener(): void {
  if (nativeListenerAttached || !isNativeCapacitorRuntime()) return;
  const plugin = getMiniPodOtaPlugin();
  const cap = (globalThis as { Capacitor?: CapacitorOtaGlobalLike }).Capacitor;
  const hasPluginAdd = typeof plugin?.addListener === 'function';
  const hasCapAdd = typeof cap?.addListener === 'function';
  if (!hasPluginAdd && !hasCapAdd) return;
  nativeListenerAttached = true;
  const gen = nativeListenerGeneration;
  const onEvent = (raw: unknown): void => {
    if (gen !== nativeListenerGeneration) return;
    const parsed = normalizeOtaStatus(raw);
    if (parsed) mergeNativeStatus(parsed, 'event');
  };
  try {
    const pending = hasPluginAdd
      ? plugin!.addListener!('statusChange', onEvent)
      : cap!.addListener!('MiniPodOta', 'statusChange', onEvent);
    void Promise.resolve(pending)
      .then((handle) => {
        if (gen !== nativeListenerGeneration) {
          void Promise.resolve(handle?.remove?.()).catch(() => undefined);
        } else {
          nativeListenerHandle = handle ?? null;
        }
      })
      .catch(() => {
        if (gen === nativeListenerGeneration) nativeListenerAttached = false;
      });
  } catch {
    if (gen === nativeListenerGeneration) nativeListenerAttached = false;
  }
}

/** Derives the compact Settings status label model for the current OTA snapshot. */
export function getOtaSyncDisplay(status: OtaStatus | null): OtaSyncDisplay | null {
  if (!status) return null;
  const pending = status.pendingVersion?.trim() || null;
  const target = status.syncTargetVersion?.trim() || null;
  const phase = status.syncPhase;
  const syncing = Boolean(status.isSyncing) || (phase !== undefined && phase !== 'idle');
  if (syncing) {
    if (phase === 'downloading' || phase === 'installing') {
      let percent: number | null = null;
      if (
        phase === 'downloading' &&
        typeof status.syncTotalBytes === 'number' &&
        status.syncTotalBytes > 0 &&
        typeof status.syncDownloadedBytes === 'number' &&
        status.syncDownloadedBytes > 0
      ) {
        percent = Math.min(
          100,
          Math.max(0, Math.round((status.syncDownloadedBytes / status.syncTotalBytes) * 100)),
        );
      }
      return { kind: 'updating', version: target, percent };
    }
    if (pending) return { kind: 'pending', version: pending };
    if (phase === 'checking') return { kind: 'checking' };
    return { kind: 'updating', version: target, percent: null };
  }
  if (pending) return { kind: 'pending', version: pending };
  return null;
}

/** Subscribes to live OTA status updates (native `statusChange` events + JS sync lifecycle). */
export function subscribeOtaStatus(listener: OtaStatusListener): () => void {
  if (!isNativeCapacitorRuntime()) return () => undefined;
  statusListeners.add(listener);
  ensureNativeStatusListener();
  if (cachedStatus) {
    try {
      listener(cachedStatus);
    } catch {
      // ignore subscriber errors
    }
  }
  return () => {
    statusListeners.delete(listener);
    if (statusListeners.size === 0) {
      teardownNativeStatusListener();
    }
  };
}

/** Reset module-level throttling & subscription state (for unit tests). */
export function resetOtaClientState(): void {
  lastSuccessfulSyncAt = 0;
  lastFailedSyncAt = 0;
  readyNotified = false;
  cachedStatus = null;
  inFlightSync = null;
  syncRunId += 1;
  statusSeq += 1;
  sawNativeFinishedForRun = false;
  statusListeners.clear();
  teardownNativeStatusListener();
}

export function getMiniPodOtaPlugin(): MiniPodOtaPluginLike | undefined {
  if (!isNativeCapacitorRuntime()) return undefined;
  const cap = (globalThis as { Capacitor?: CapacitorOtaGlobalLike }).Capacitor;
  if (!cap) return undefined;
  if (cap.Plugins?.MiniPodOta) return cap.Plugins.MiniPodOta;
  if (typeof cap.isPluginAvailable === 'function' && !cap.isPluginAvailable('MiniPodOta')) {
    return undefined;
  }
  if (typeof cap.registerPlugin === 'function') {
    try {
      return cap.registerPlugin('MiniPodOta');
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Confirms to the native OTA watchdog that the web app mounted cleanly.
 * Safe no-op on Web / Desktop / older native shells without `MiniPodOta`.
 */
export async function notifyOtaAppReady(): Promise<OtaReadyResult | null> {
  if (!isNativeCapacitorRuntime() || readyNotified) return null;
  const plugin = getMiniPodOtaPlugin();
  if (!plugin?.notifyAppReady) return null;
  readyNotified = true;
  try {
    return await plugin.notifyAppReady();
  } catch {
    readyNotified = false;
    return null;
  }
}

/**
 * Silently checks the signed OTA manifest and downloads any newer compatible bundle to take
 * effect on the next cold launch. Never throws or interrupts active UI.
 */
export async function syncOtaInBackground(options?: {
  readonly force?: boolean;
  readonly now?: number;
}): Promise<OtaSyncResult | null> {
  if (!isNativeCapacitorRuntime()) return null;
  if (inFlightSync) return inFlightSync;
  const plugin = getMiniPodOtaPlugin();
  if (!plugin?.sync) return null;
  const now = options?.now ?? Date.now();
  if (!options?.force) {
    if (lastSuccessfulSyncAt > 0 && now - lastSuccessfulSyncAt < OTA_FOREGROUND_SYNC_COOLDOWN_MS) {
      return null;
    }
    if (lastFailedSyncAt > 0 && now - lastFailedSyncAt < OTA_ERROR_RETRY_BACKOFF_MS) {
      return null;
    }
  }
  let pending: Promise<OtaSyncResult>;
  try {
    pending = plugin.sync();
  } catch {
    lastFailedSyncAt = now;
    return null;
  }

  syncRunId += 1;
  const myRunId = syncRunId;
  sawNativeFinishedForRun = false;
  statusSeq += 1;
  const startingBase = cachedStatus ?? emptyStatus();
  emitStatus({
    bundledVersion: startingBase.bundledVersion,
    activeVersion: startingBase.activeVersion,
    isOtaActive: startingBase.isOtaActive,
    pendingVersion: startingBase.pendingVersion,
    nativeBridgeVersion: startingBase.nativeBridgeVersion,
    ...(startingBase.manifestUrl !== undefined ? { manifestUrl: startingBase.manifestUrl } : {}),
    isSyncing: true,
  });

  const run = (async (): Promise<OtaSyncResult | null> => {
    try {
      const res = await pending;
      if (myRunId !== syncRunId) return res;
      if (res && res.status === 'in_progress') {
        void getOtaStatus();
        return res;
      }
      if (res && res.status !== 'error') {
        lastSuccessfulSyncAt = now;
        lastFailedSyncAt = 0;
        statusSeq += 1;
        const prev = cachedStatus ?? emptyStatus();
        emitStatus({
          bundledVersion: res.bundledVersion || prev.bundledVersion,
          activeVersion: res.activeVersion || prev.activeVersion,
          isOtaActive: prev.isOtaActive,
          pendingVersion: resolvePendingAfterSync(res, prev.pendingVersion),
          nativeBridgeVersion: Number.isFinite(Number(res.nativeBridgeVersion))
            ? Number(res.nativeBridgeVersion)
            : prev.nativeBridgeVersion,
          ...(prev.manifestUrl !== undefined ? { manifestUrl: prev.manifestUrl } : {}),
          isSyncing: false,
          syncPhase: 'idle',
          syncTargetVersion: null,
          syncDownloadedBytes: null,
          syncTotalBytes: null,
        });
      } else {
        lastFailedSyncAt = now;
        statusSeq += 1;
        const prev = cachedStatus ?? emptyStatus();
        emitStatus({
          ...prev,
          isSyncing: false,
          syncPhase: 'idle',
          syncTargetVersion: null,
          syncDownloadedBytes: null,
          syncTotalBytes: null,
        });
      }
      return res;
    } catch {
      if (myRunId === syncRunId) {
        lastFailedSyncAt = now;
        statusSeq += 1;
        const prev = cachedStatus ?? emptyStatus();
        emitStatus({
          ...prev,
          isSyncing: false,
          syncPhase: 'idle',
          syncTargetVersion: null,
          syncDownloadedBytes: null,
          syncTotalBytes: null,
        });
      }
      return null;
    } finally {
      if (myRunId === syncRunId) {
        inFlightSync = null;
      }
    }
  })();

  inFlightSync = run;
  return run;
}

/** Reads the current native OTA state (bundled, active, syncing phase, and staged next-launch version). */
export async function getOtaStatus(): Promise<OtaStatus | null> {
  if (!isNativeCapacitorRuntime()) return null;
  const plugin = getMiniPodOtaPlugin();
  if (!plugin?.getStatus) return null;
  const pollSeq = statusSeq;
  try {
    const raw = await plugin.getStatus();
    const parsed = normalizeOtaStatus(raw);
    if (!parsed) return null;
    return mergeNativeStatus(parsed, 'poll', pollSeq);
  } catch {
    return null;
  }
}

/** Clears active/staged OTA bundles so the next cold launch falls back to the binary bundle. */
export async function resetOtaToBundled(): Promise<boolean> {
  if (!isNativeCapacitorRuntime()) return false;
  const plugin = getMiniPodOtaPlugin();
  if (!plugin?.resetToBundled) return false;
  try {
    const res = await plugin.resetToBundled();
    const ok = Boolean(res?.ok);
    if (ok && cachedStatus) {
      statusSeq += 1;
      emitStatus({ ...cachedStatus, pendingVersion: null });
    }
    return ok;
  } catch {
    return false;
  }
}

/**
 * Boots the silent next-launch Web OTA lifecycle after React mount:
 * 1. Confirms healthy boot via `notifyAppReady()` to cancel the native rollback watchdog.
 * 2. Schedules a quiet background `sync()` after first paint (`OTA_BOOT_SYNC_DELAY_MS`).
 * 3. Re-checks quietly on foreground resume or network recovery (throttled by `OTA_FOREGROUND_SYNC_COOLDOWN_MS`).
 *
 * Returns a cleanup callback suitable for `useEffect`.
 */
export function initWebOta(): () => void {
  if (!isNativeCapacitorRuntime()) {
    return () => undefined;
  }

  let disposed = false;
  let lastForegroundAt = 0;
  let appStateHandle: { remove?: () => void | Promise<void> } | null = null;

  void notifyOtaAppReady();

  const bootTimer = setTimeout(() => {
    if (!disposed) {
      void syncOtaInBackground({ force: true });
    }
  }, OTA_BOOT_SYNC_DELAY_MS);

  const onForeground = () => {
    if (disposed) return;
    const now = Date.now();
    if (now - lastForegroundAt >= 500) {
      lastForegroundAt = now;
      void syncOtaInBackground();
    }
  };

  const onVis = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      onForeground();
    }
  };

  const onPageShow = (e: PageTransitionEvent) => {
    if (e.persisted && typeof document !== 'undefined' && document.visibilityState !== 'hidden') {
      onForeground();
    }
  };

  const onOnline = () => {
    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
      onForeground();
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVis);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('online', onOnline);
  }

  const capApp = (globalThis as { Capacitor?: CapacitorOtaGlobalLike }).Capacitor?.Plugins?.App;
  if (typeof capApp?.addListener === 'function') {
    void Promise.resolve(
      capApp.addListener('appStateChange', ({ isActive }) => {
        if (isActive) onForeground();
      }),
    )
      .then((handle) => {
        if (disposed) void handle?.remove?.();
        else appStateHandle = handle;
      })
      .catch(() => undefined);
  }

  return () => {
    disposed = true;
    clearTimeout(bootTimer);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVis);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('online', onOnline);
    }
    void appStateHandle?.remove?.();
  };
}
