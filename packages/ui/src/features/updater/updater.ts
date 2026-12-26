/**
 * In-app auto-updater state store & cross-platform update actions (`codescv/minipod`).
 *
 * - Queries GitHub Releases (`api.github.com` -> `/releases?per_page=5` -> `releases.atom`)
 *   via `@minipod/core`'s platform-neutral `fetchLatestRelease`.
 * - On Android (Capacitor): streams the signed `.apk` into app cache with live progress
 *   and launches the Android package installer via `FileProvider`.
 * - On PC Web (`@minipod/host-node`): invokes `POST /api/update/apply` (`host.updater.apply()`)
 *   to self-update via `git pull --ff-only` or download the release bundle, falling back to
 *   opening the GitHub release page.
 */
import { create } from 'zustand';
import {
  GITHUB_RELEASE_API_URL,
  GITHUB_RELEASES_ATOM_URL,
  GITHUB_RELEASES_HTML_URL,
  GITHUB_RELEASES_LIST_URL,
  GITHUB_REPO,
  compareSemanticVersions,
  compareSemver,
  fetchLatestRelease,
  parseGithubReleaseJson,
  parseGithubReleasesAtom,
  parseSemanticVersion,
  parseSemver,
  type PlatformHost,
  type ReleaseFetchFn,
  type ReleaseFetchResponseLike,
  type ReleaseInfo,
} from '@minipod/core';
import { isIosCapacitorRuntime, isNativeCapacitorRuntime } from '../../lib/platform-runtime';
import { getOtaStatus } from '../../lib/web-ota';
import { resolveLocale, translate, type MessageKey, type TranslateVars } from '../../i18n';
import { useSettingsStore } from '../../stores/settings';
import { showSnackbar } from '../../stores/snackbar';

export {
  GITHUB_REPO,
  GITHUB_RELEASE_API_URL,
  GITHUB_RELEASES_LIST_URL,
  GITHUB_RELEASES_ATOM_URL,
  GITHUB_RELEASES_HTML_URL,
  parseSemver,
  parseSemanticVersion,
  compareSemver,
  compareSemanticVersions,
  parseGithubReleaseJson,
  parseGithubReleasesAtom,
  fetchLatestRelease,
  type ReleaseInfo,
  type ReleaseFetchFn,
  type ReleaseFetchResponseLike,
};

export const DISMISSED_UPDATE_TAG_KEY = 'minipod:update:dismissedTag';
export const STARTUP_UPDATE_THROTTLE_MS = 5 * 60_000;

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'ready-to-install'
  | 'applied'
  | 'error';

export interface ApkDownloadProgressEvent {
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly percent: number;
}

export interface NativeUpdaterPluginLike {
  downloadAndInstallApk?(opts: {
    readonly url: string;
    readonly version: string;
    readonly expectedSize?: number;
    readonly apkName?: string;
    readonly sha256SumsUrl?: string;
  }): Promise<{
    readonly filePath: string;
    readonly sizeBytes?: number;
    readonly sha256?: string;
    readonly installerLaunched: boolean;
    readonly installed?: boolean;
    readonly needsPermission?: boolean;
    readonly pendingResume?: boolean;
  }>;
  installApkFile?(opts: { readonly filePath: string }): Promise<{
    readonly filePath?: string;
    readonly sizeBytes?: number;
    readonly installerLaunched: boolean;
    readonly installed?: boolean;
    readonly needsPermission?: boolean;
    readonly pendingResume?: boolean;
  }>;
  addListener?(
    eventName: 'apkDownloadProgress',
    cb: (ev: ApkDownloadProgressEvent) => void,
  ): Promise<{ remove(): Promise<void> }>;
  addListener?(
    eventName: 'apkInstallResumed',
    cb: (ev: ApkInstallResumedEvent) => void,
  ): Promise<{ remove(): Promise<void> }>;
}

/**
 * Emitted by `MiniPodPlugin.resumePendingApkInstall` (from `MainActivity.onResume()`) when the
 * user returns from the "Install unknown apps" settings screen with the permission granted and
 * the system installer is launched automatically.
 */
export interface ApkInstallResumedEvent {
  readonly filePath?: string;
  readonly installerLaunched: boolean;
}

type ListenerHandle = { remove(): Promise<void> };
let installResumedHandle: ListenerHandle | undefined;

async function clearInstallResumedListener(): Promise<void> {
  const handle = installResumedHandle;
  installResumedHandle = undefined;
  if (handle) await handle.remove().catch(() => undefined);
}

interface CapacitorGlobalLike {
  isNativePlatform?: () => boolean;
  Plugins?: {
    MiniPod?: NativeUpdaterPluginLike;
  };
}

export function getNativeUpdaterPlugin(): NativeUpdaterPluginLike | undefined {
  const cap = (globalThis as { Capacitor?: CapacitorGlobalLike }).Capacitor;
  if (!cap?.isNativePlatform?.()) return undefined;
  // iOS cannot install APKs: the update flow opens the release page instead.
  if (isIosCapacitorRuntime()) return undefined;
  return cap.Plugins?.MiniPod;
}

function readDismissedTag(): string {
  try {
    return typeof localStorage !== 'undefined' ? (localStorage.getItem(DISMISSED_UPDATE_TAG_KEY) ?? '') : '';
  } catch {
    return '';
  }
}

function writeDismissedTag(tag: string): void {
  try {
    if (typeof localStorage !== 'undefined') {
      if (tag) {
        localStorage.setItem(DISMISSED_UPDATE_TAG_KEY, tag);
      } else {
        localStorage.removeItem(DISMISSED_UPDATE_TAG_KEY);
      }
    }
  } catch {
    // ignore storage errors
  }
}

function tNow(key: MessageKey, vars?: TranslateVars): string {
  const locale = resolveLocale(useSettingsStore.getState().settings.uiLanguage);
  return translate(locale, key, vars);
}

export interface CheckForUpdateOptions {
  readonly silent?: boolean | undefined;
  readonly throttleMs?: number | undefined;
  readonly fetchImpl?: ReleaseFetchFn | undefined;
}

export interface UpdateStoreState {
  readonly status: UpdateStatus;
  readonly currentVersion: string;
  readonly release: ReleaseInfo | undefined;
  readonly progressPercent: number;
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly downloadedFilePath: string | undefined;
  readonly needsPermission: boolean;
  /** True once the system package installer was launched (directly or auto-resumed). */
  readonly installerLaunched: boolean;
  readonly appliedMessage: string | undefined;
  readonly error: string | undefined;
  readonly dismissedTag: string;
  readonly lastCheckedAt: number | undefined;
  checkForUpdate(host: PlatformHost, options?: CheckForUpdateOptions): Promise<ReleaseInfo | undefined>;
  downloadUpdate(host: PlatformHost): Promise<void>;
  installDownloadedApk(host: PlatformHost): Promise<void>;
  dismiss(tagName: string): void;
  reset(): void;
}

export const useUpdateStore = create<UpdateStoreState>((set, get) => ({
  status: 'idle',
  currentVersion: '0.1.58',
  release: undefined,
  progressPercent: 0,
  downloadedBytes: 0,
  totalBytes: 0,
  downloadedFilePath: undefined,
  needsPermission: false,
  installerLaunched: false,
  appliedMessage: undefined,
  error: undefined,
  dismissedTag: readDismissedTag(),
  lastCheckedAt: undefined,

  async checkForUpdate(host, options) {
    if (isIosCapacitorRuntime()) {
      return undefined;
    }
    const state = get();
    if (state.status === 'checking' || state.status === 'downloading') {
      return state.release;
    }
    const now = Date.now();
    if (
      options?.throttleMs !== undefined &&
      options.throttleMs > 0 &&
      state.lastCheckedAt !== undefined &&
      now - state.lastCheckedAt < options.throttleMs
    ) {
      return state.release;
    }

    // Compare GitHub APK releases against the installed native binary (`bundledVersion`), not an
    // active Web OTA bundle version, so newer native APKs with bridge changes are never hidden.
    const otaStatus =
      isNativeCapacitorRuntime() && !isIosCapacitorRuntime()
        ? await getOtaStatus().catch(() => null)
        : null;
    const currentVersion = otaStatus?.bundledVersion || host.info.appVersion || '0.1.58';
    set({
      status: 'checking',
      currentVersion,
      error: undefined,
      dismissedTag: readDismissedTag(),
    });

    try {
      let release: ReleaseInfo | undefined;
      try {
        release = await fetchLatestRelease(options?.fetchImpl);
      } catch (primaryErr) {
        if (!options?.fetchImpl && host.updater) {
          const fallback = await host.updater.check({ currentVersion });
          release = fallback.release;
          if (!release) {
            throw primaryErr;
          }
        } else {
          throw primaryErr;
        }
      }

      const checkedAt = Date.now();
      const hasUpdate = compareSemver(release.version, currentVersion) > 0;
      if (hasUpdate) {
        set({
          status: 'available',
          currentVersion,
          release,
          lastCheckedAt: checkedAt,
          error: undefined,
        });
        if (!options?.silent) {
          showSnackbar(tNow('update.foundSnack', { version: release.version }));
        }
      } else {
        set({
          status: 'up-to-date',
          currentVersion,
          release,
          lastCheckedAt: checkedAt,
          error: undefined,
        });
        if (!options?.silent) {
          showSnackbar(tNow('update.upToDateSnack', { version: currentVersion }));
        }
      }
      return release;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      set({
        status: 'error',
        currentVersion,
        error: msg,
        lastCheckedAt: Date.now(),
      });
      if (!options?.silent) {
        showSnackbar(tNow('update.checkErrorSnack', { error: msg }), { tone: 'error' });
      }
      return undefined;
    }
  },

  async downloadUpdate(host) {
    const { release, status } = get();
    if (!release || status === 'downloading') return;

    const nativePlugin = getNativeUpdaterPlugin();
    if (nativePlugin?.downloadAndInstallApk && release.apkUrl) {
      set({
        status: 'downloading',
        progressPercent: 0,
        downloadedBytes: 0,
        totalBytes: release.apkSizeBytes ?? 0,
        needsPermission: false,
        installerLaunched: false,
        error: undefined,
      });
      await clearInstallResumedListener();
      // Attach BEFORE calling native so a fast return from unknown-apps Settings or a
      // backgrounded BAL resume can never fire `apkInstallResumed` before JS is listening.
      await watchInstallResumed(nativePlugin, set);

      let listenerHandle: { remove(): Promise<void> } | undefined;
      try {
        if (nativePlugin.addListener) {
          listenerHandle = await nativePlugin.addListener('apkDownloadProgress', (ev) => {
            set({
              downloadedBytes: ev.downloadedBytes,
              totalBytes: ev.totalBytes > 0 ? ev.totalBytes : (release.apkSizeBytes ?? 0),
              progressPercent: ev.percent,
            });
          });
        }

        // Single tap: the native side streams the APK, verifies integrity + signing cert and
        // immediately launches the system package installer (or queues pending resume on missing
        // unknown-sources permission / Android 10+ BAL backgrounding).
        const res = await nativePlugin.downloadAndInstallApk({
          url: release.apkUrl,
          version: release.version,
          ...(release.apkSizeBytes !== undefined ? { expectedSize: release.apkSizeBytes } : {}),
          ...(release.apkName ? { apkName: release.apkName } : {}),
          ...(release.sha256SumsUrl ? { sha256SumsUrl: release.sha256SumsUrl } : {}),
        });

        const needsPermission = Boolean(res.needsPermission);
        const pendingResume = Boolean(res.pendingResume);
        const installerLaunched = Boolean(res.installerLaunched) && !needsPermission && !pendingResume;
        set({
          status: 'ready-to-install',
          progressPercent: 100,
          downloadedFilePath: res.filePath,
          needsPermission,
          installerLaunched,
        });

        if (installerLaunched) {
          await clearInstallResumedListener();
          showSnackbar(tNow('update.installingSnack', { version: release.version }));
        } else {
          await watchInstallResumed(nativePlugin, set);
          if (needsPermission) {
            showSnackbar(tNow('update.permissionSnack'));
          }
        }
      } catch (err) {
        await clearInstallResumedListener();
        const msg = err instanceof Error ? err.message : String(err);
        set({ status: 'error', error: msg });
        showSnackbar(tNow('update.downloadErrorSnack', { error: msg }), { tone: 'error' });
      } finally {
        if (listenerHandle) {
          await listenerHandle.remove().catch(() => undefined);
        }
      }
      return;
    }

    if (host.info.platform === 'desktop' && host.updater) {
      set({
        status: 'downloading',
        progressPercent: -1,
        error: undefined,
      });
      try {
        const res = await host.updater.apply();
        if (res.method === 'external') {
          set({ status: 'available', progressPercent: 0 });
          await host.files.openExternal(release.htmlUrl);
          showSnackbar(tNow('update.openedReleaseSnack', { version: release.version }));
          return;
        }
        set({
          status: 'applied',
          progressPercent: 100,
          appliedMessage: res.message,
          error: undefined,
        });
        showSnackbar(res.message);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        set({ status: 'error', error: msg });
        showSnackbar(tNow('update.downloadErrorSnack', { error: msg }), { tone: 'error' });
      }
      return;
    }

    const targetUrl =
      host.info.platform === 'android' && release.apkUrl && !isIosCapacitorRuntime()
        ? release.apkUrl
        : release.htmlUrl;
    await host.files.openExternal(targetUrl);
    showSnackbar(tNow('update.openedReleaseSnack', { version: release.version }));
  },

  async installDownloadedApk(host) {
    const { downloadedFilePath, release } = get();
    const nativePlugin = getNativeUpdaterPlugin();
    if (downloadedFilePath && nativePlugin?.installApkFile) {
      await clearInstallResumedListener();
      await watchInstallResumed(nativePlugin, set);
      try {
        const res = await nativePlugin.installApkFile({ filePath: downloadedFilePath });
        const needsPermission = Boolean(res.needsPermission);
        const pendingResume = Boolean(res.pendingResume);
        const installerLaunched = Boolean(res.installerLaunched) && !needsPermission && !pendingResume;
        set({
          needsPermission,
          installerLaunched,
        });
        if (installerLaunched) {
          await clearInstallResumedListener();
          if (release) {
            showSnackbar(tNow('update.installingSnack', { version: release.version }));
          }
        } else {
          await watchInstallResumed(nativePlugin, set);
          if (needsPermission) {
            showSnackbar(tNow('update.permissionSnack'));
          }
        }
        return;
      } catch (err) {
        await clearInstallResumedListener();
        const msg = err instanceof Error ? err.message : String(err);
        set({ status: 'error', error: msg });
        showSnackbar(tNow('update.downloadErrorSnack', { error: msg }), { tone: 'error' });
        return;
      }
    }
    await get().downloadUpdate(host);
  },

  dismiss(tagName) {
    writeDismissedTag(tagName);
    set({ dismissedTag: tagName });
  },

  reset() {
    set({
      status: 'idle',
      currentVersion: '0.1.58',
      release: undefined,
      progressPercent: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      downloadedFilePath: undefined,
      needsPermission: false,
      installerLaunched: false,
      appliedMessage: undefined,
      error: undefined,
      dismissedTag: readDismissedTag(),
      lastCheckedAt: undefined,
    });
    void clearInstallResumedListener();
  },
}));

/**
 * Subscribes (once) to `apkInstallResumed` so the UI leaves the "Grant & install" state when
 * the native side auto-launches the installer after the unknown-sources permission is granted.
 */
async function watchInstallResumed(
  nativePlugin: NativeUpdaterPluginLike,
  set: (partial: Partial<UpdateStoreState>) => void,
): Promise<void> {
  if (!nativePlugin.addListener || installResumedHandle) return;
  try {
    installResumedHandle = await nativePlugin.addListener('apkInstallResumed', (ev) => {
      set({ needsPermission: false, installerLaunched: ev.installerLaunched !== false });
      void clearInstallResumedListener();
    });
  } catch {
    installResumedHandle = undefined;
  }
}
