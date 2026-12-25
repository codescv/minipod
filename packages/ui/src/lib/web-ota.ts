/**
 * Silent next-launch Web OTA bridge (`MiniPodOta` native plugin on Android and iOS).
 *
 * Zero external dependencies so `@minipod/ui` stays portable across desktop Web and native
 * Capacitor shells. Safe no-op on Web / Desktop / older native binaries without `MiniPodOta`.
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
}

export interface MiniPodOtaPluginLike {
  notifyAppReady?(): Promise<OtaReadyResult>;
  sync?(): Promise<OtaSyncResult>;
  getStatus?(): Promise<OtaStatus>;
  resetToBundled?(): Promise<{ readonly ok: boolean }>;
}

interface CapacitorOtaGlobalLike {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  isPluginAvailable?: (name: string) => boolean;
  registerPlugin?: (name: string) => MiniPodOtaPluginLike;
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

let lastSuccessfulSyncAt = 0;
let lastFailedSyncAt = 0;
let readyNotified = false;

/** Reset module-level throttling state (for unit tests). */
export function resetOtaClientState(): void {
  lastSuccessfulSyncAt = 0;
  lastFailedSyncAt = 0;
  readyNotified = false;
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
  try {
    const res = await plugin.sync();
    if (res && res.status !== 'error') {
      lastSuccessfulSyncAt = now;
      lastFailedSyncAt = 0;
    } else {
      lastFailedSyncAt = now;
    }
    return res;
  } catch {
    lastFailedSyncAt = now;
    return null;
  }
}

/** Reads the current native OTA state (bundled, active, and staged next-launch version). */
export async function getOtaStatus(): Promise<OtaStatus | null> {
  if (!isNativeCapacitorRuntime()) return null;
  const plugin = getMiniPodOtaPlugin();
  if (!plugin?.getStatus) return null;
  try {
    const raw = await plugin.getStatus();
    if (!raw || typeof raw !== 'object') return null;
    return {
      bundledVersion: String(raw.bundledVersion ?? ''),
      activeVersion: String(raw.activeVersion ?? ''),
      isOtaActive: Boolean(raw.isOtaActive),
      pendingVersion:
        typeof raw.pendingVersion === 'string' && raw.pendingVersion.trim()
          ? raw.pendingVersion.trim()
          : null,
      nativeBridgeVersion: Number(raw.nativeBridgeVersion ?? 0),
      ...(typeof raw.manifestUrl === 'string' ? { manifestUrl: raw.manifestUrl } : {}),
    };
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
    return Boolean(res?.ok);
  } catch {
    return false;
  }
}

/**
 * Boots the silent next-launch Web OTA lifecycle after React mount:
 * 1. Confirms healthy boot via `notifyAppReady()` to cancel the native rollback watchdog.
 * 2. Schedules a quiet background `sync()` after first paint (`OTA_BOOT_SYNC_DELAY_MS`).
 * 3. Re-checks quietly on foreground resume (throttled by `OTA_FOREGROUND_SYNC_COOLDOWN_MS`).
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

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVis);
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pageshow', onPageShow);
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
    }
    void appStateHandle?.remove?.();
  };
}
