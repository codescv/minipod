/**
 * TypeScript contract for `MiniPodPlugin.java` (`@CapacitorPlugin(name = "MiniPod")`,
 * `ARCHITECTURE.md §3.2`, `§3.3`).
 *
 * Capacitor dispatches flat `@PluginMethod` names on the Java side (`safPick`,
 * `mediaLoad`, `authGoogleSignIn`, …). `createDefaultMiniPodPlugin()` wraps the
 * flat Capacitor bridge into the structured `saf.*` / `media.*` / `auth.*` surface
 * used across `@minipod/host-android` and mocked directly in unit tests.
 */
import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { recordWebDiag } from '@minipod/ui/web-diag-log';
import type {
  AppSettings,
  EpisodeKey,
  EpochMs,
  HttpBasicCredentials,
  HttpMethod,
  MediaMetadataLite,
  MediaSource,
  MiniPodErrorShape,
  RedirectHop,
  SleepTimer,
} from '@minipod/core';

export interface MiniPodPluginHttpRequest {
  readonly url: string;
  readonly method?: HttpMethod;
  readonly headers?: Readonly<Record<string, string>>;
  readonly bodyBase64?: string;
  readonly range?: { readonly start: number; readonly end?: number };
  readonly auth?: HttpBasicCredentials;
  readonly maxRedirects?: number;
  readonly maxBodyBytes?: number;
  readonly timeoutMs?: number;
}

export interface MiniPodPluginHttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly finalUrl: string;
  readonly chain: readonly RedirectHop[];
  readonly bodyBase64?: string;
  readonly bodyText?: string;
}

export interface MiniPodHttpToFileRequest {
  readonly episodeKey: EpisodeKey;
  readonly url: string;
  readonly destPath: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly auth?: HttpBasicCredentials;
  readonly resumeFrom?: number;
  /** RSS `<enclosure length>`: native notification progress fallback when `Content-Length` is absent. */
  readonly enclosureSize?: number;
  /** Episode title for the native foreground download notification. */
  readonly title?: string;
  /**
   * Re-attach only (never starts a transfer): joins the live QUEUED/RUNNING native task, or settles
   * at once from the journaled result (DONE resolves, FAILED rejects `network`), else rejects
   * `not-found`.
   */
  readonly attachOnly?: boolean;
}

export interface MiniPodHttpToFileResponse {
  readonly path: string;
  readonly size: number;
  readonly mime?: string;
}

/** Agent Feedback native email / share payload (`MiniPodPlugin.sendFeedbackEmail`). */
export interface NativeFeedbackEmailOptions {
  readonly to: string;
  readonly subject: string;
  readonly body: string;
  readonly attachmentBase64?: string;
  readonly attachmentName?: string;
  readonly attachmentMimeType?: string;
  readonly includeLogs?: boolean;
  readonly webLogText?: string;
}

export interface NativeFeedbackEmailResult {
  readonly ok?: boolean;
  readonly mode?: 'email' | 'chooser' | 'share' | 'mailto' | 'cancelled';
  readonly copiedRecipient?: boolean;
}

export interface SafPickOptions {
  readonly mode: 'open' | 'create' | 'tree';
  readonly mime?: string;
  readonly suggestedName?: string;
  readonly initialUri?: string;
  readonly preferGoogleDrive?: boolean;
}

export interface SafPickResult {
  readonly uri: string;
  readonly displayName: string;
}

export interface SafStatResult {
  readonly exists: boolean;
  readonly size?: number;
  readonly mtimeMs?: EpochMs;
  readonly displayName?: string;
}

export interface SafTreeEntry {
  readonly uri: string;
  readonly name: string;
  readonly mime: string;
  readonly size: number;
  readonly mtimeMs: EpochMs;
  readonly isDirectory: boolean;
}

export interface NativeMediaLoadPayload {
  readonly episodeKey: EpisodeKey;
  readonly source: MediaSource;
  readonly startMs: number;
  readonly speed: number;
  readonly metadata: MediaMetadataLite;
  readonly playWhenReady?: boolean;
}

export interface NativeMediaQueuePayloadItem {
  readonly episodeKey: EpisodeKey;
  readonly source: MediaSource;
  readonly startMs: number;
  readonly metadata: MediaMetadataLite;
}

export interface NativeMediaStatePayload {
  readonly episodeKey?: EpisodeKey;
  readonly playing: boolean;
  readonly buffering: boolean;
  readonly positionMs: number;
  readonly durationMs?: number;
  readonly speed: number;
  /**
   * Set by `PlaybackService.onPositionDiscontinuity` (DISCONTINUITY_REASON_SEEK /
   * SEEK_ADJUSTMENT): the position changed because of a seek, e.g. the lock-screen Rewind -10 s /
   * Fast-forward +30 s buttons, the System UI seekbar or Bluetooth keys.
   */
  readonly seeked?: boolean;
  /**
   * Identifies the native playback engine instance (`PlaybackService` / iOS media engine) that built
   * this payload. Omitted by older natives and for saved idle states read while nothing is running.
   */
  readonly sessionId?: string;
  /**
   * Strictly monotonic per `sessionId`, incremented each time the native side builds a live state
   * payload. Lets `NativeAudioEngine` drop a stale backlog (e.g. queued background `media-state(A)`
   * events draining after a foreground `getState()` already returned the auto-advanced `B`).
   */
  readonly stateSeq?: number;
}

export interface NativeMediaEndedPayload {
  readonly episodeKey: EpisodeKey;
  readonly autoAdvancedTo?: EpisodeKey;
}

export interface NativeMediaErrorPayload {
  readonly episodeKey?: EpisodeKey;
  readonly error: MiniPodErrorShape;
}

export interface NativeSleepTimerPayload {
  readonly mode: 'off' | 'minutes' | 'endOfEpisode' | 'endOfChapter';
  readonly remainingMs?: number;
  readonly minutes?: number;
  readonly chapterEndMs?: number;
}

export interface NativeJournalCheckpoint {
  readonly episodeKey: EpisodeKey;
  readonly positionMs: number;
  readonly durationMs?: number;
  readonly wallMs: EpochMs;
  /**
   * The checkpointed position is the result of an explicit seek with no playback since (e.g. a
   * paused lock-screen Rewind -10 s to 0:00). Only then may reconciliation adopt `positionMs: 0`.
   */
  readonly seeked?: boolean;
}

export interface NativeJournalCompletedEntry {
  readonly episodeKey: EpisodeKey;
  readonly durationMs?: number;
  readonly endedWallMs: EpochMs;
}

export interface NativeJournalSnapshot {
  readonly current?: NativeJournalCheckpoint | null;
  readonly completed: readonly NativeJournalCompletedEntry[];
}

export interface DownloadProgressPayload {
  readonly episodeKey: EpisodeKey;
  readonly bytesDownloaded: number;
  readonly totalBytes?: number;
}

/** Native process-wide download queue states (`MiniPodPlugin.java` 3-slot FIFO). */
export type NativeDownloadQueueState = 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED';

export interface NativeDownloadSnapshotEntry {
  readonly episodeKey: EpisodeKey;
  readonly state: NativeDownloadQueueState;
  readonly bytesDownloaded?: number;
  readonly totalBytes?: number;
  readonly path?: string;
  readonly size?: number;
  readonly mime?: string;
  readonly error?: MiniPodErrorShape;
  readonly updatedWallMs: EpochMs;
}

export interface NativeDownloadSnapshot {
  readonly entries: readonly NativeDownloadSnapshotEntry[];
}

/** `download-state`: emitted on every native queue transition (QUEUED/RUNNING/retry/terminal). */
export interface DownloadStatePayload {
  readonly episodeKey: EpisodeKey;
  readonly state: NativeDownloadQueueState | 'NONE';
  readonly bytesDownloaded?: number;
  readonly totalBytes?: number;
  readonly path?: string;
  readonly size?: number;
  readonly mime?: string;
  readonly error?: MiniPodErrorShape;
  /** 1-based attempt number; `> 1` while auto-retrying with HTTP `Range` resume. */
  readonly attempt?: number;
  readonly retryInMs?: number;
}

export interface DeepLinkPayload {
  readonly action: 'view' | 'send';
  readonly uri?: string;
  readonly mimeType?: string;
  readonly text?: string;
}

export interface GoogleSignInOptions {
  readonly scopes: readonly string[];
  readonly accountHint?: string;
  readonly forceRefresh?: boolean;
  readonly interactive?: boolean;
  readonly safMode?: 'create' | 'open';
  /** Previously rejected access token when `forceRefresh` is true (stale-token-safe native clear). */
  readonly previousToken?: string;
}

export interface GoogleSignInResult {
  readonly supported: boolean;
  readonly accessToken?: string;
  readonly expiresAt?: EpochMs;
  readonly accountEmail?: string;
  readonly safUri?: string;
  readonly displayName?: string;
}

export interface ApkDownloadProgressPayload {
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly percent: number;
}

export interface ApkDownloadAndInstallOptions {
  readonly url: string;
  readonly version: string;
  readonly expectedSize?: number;
  readonly apkName?: string;
  readonly sha256SumsUrl?: string;
}

export interface ApkInstallResult {
  readonly filePath: string;
  readonly sizeBytes?: number;
  readonly sha256?: string;
  readonly installerLaunched: boolean;
  readonly installed?: boolean;
  readonly needsPermission?: boolean;
  readonly pendingResume?: boolean;
}

export interface ApkInstallResumedPayload {
  readonly filePath: string;
  readonly installerLaunched: boolean;
  readonly installed?: boolean;
}

export interface MiniPodEventMap {
  readonly 'media-state': NativeMediaStatePayload;
  readonly 'media-ended': NativeMediaEndedPayload;
  readonly 'media-error': NativeMediaErrorPayload;
  readonly 'sleep-timer-state': NativeSleepTimerPayload;
  readonly 'download-progress': DownloadProgressPayload;
  readonly 'download-state': DownloadStatePayload;
  readonly 'deep-link': DeepLinkPayload;
  readonly apkDownloadProgress: ApkDownloadProgressPayload;
  readonly apkInstallResumed: ApkInstallResumedPayload;
}

/**
 * Structured plugin API consumed by TypeScript modules in `@minipod/host-android`.
 */
export interface MiniPodPlugin {
  http(req: MiniPodPluginHttpRequest): Promise<MiniPodPluginHttpResponse>;
  /**
   * Enqueues into the native 3-slot download queue and resolves when the episode finishes (rejects
   * `cancelled` / `network`). Calling it for a key already QUEUED/RUNNING natively joins that task.
   */
  httpToFile(req: MiniPodHttpToFileRequest): Promise<MiniPodHttpToFileResponse>;
  cancelDownload(opts: { readonly episodeKey: EpisodeKey }): Promise<void>;
  /** Optional: older natives / test mocks lack the native download queue APIs. */
  cancelAllDownloads?(): Promise<void>;
  getDownloadSnapshot?(): Promise<NativeDownloadSnapshot>;
  ackDownloadResults?(opts: { readonly episodeKeys: readonly EpisodeKey[] }): Promise<void>;
  deleteLocalFile(opts: { readonly path: string }): Promise<void>;
  readLocalFileRange(opts: {
    readonly path: string;
    readonly start: number;
    readonly length: number;
  }): Promise<{ readonly base64: string }>;

  readonly saf: {
    pick(opts: SafPickOptions): Promise<SafPickResult | null>;
    stat(opts: { readonly uri: string }): Promise<SafStatResult>;
    read(opts: { readonly uri: string }): Promise<{ readonly base64: string }>;
    readRange(opts: {
      readonly uri: string;
      readonly start: number;
      readonly length: number;
    }): Promise<{ readonly base64: string }>;
    write(opts: { readonly uri: string; readonly base64: string }): Promise<void>;
    listTree(opts: { readonly treeUri: string }): Promise<{ readonly entries: readonly SafTreeEntry[] }>;
  };

  readonly media: {
    load(payload: NativeMediaLoadPayload): Promise<NativeMediaStatePayload>;
    setQueue(opts: { readonly items: readonly NativeMediaQueuePayloadItem[] }): Promise<void>;
    /** Resolves with the native state after `play()` (older natives resolve `void`). */
    play(): Promise<NativeMediaStatePayload | void>;
    pause(): Promise<void>;
    seekTo(opts: { readonly positionMs: number }): Promise<void>;
    setSpeed(opts: { readonly speed: number }): Promise<void>;
    setSleepTimer(timer: SleepTimer): Promise<void>;
    stop(): Promise<void>;
    getState(): Promise<NativeMediaStatePayload>;
    readJournal(): Promise<NativeJournalSnapshot>;
    clearJournal(opts: { readonly upToWallMs: EpochMs }): Promise<void>;
    ackFlush(): Promise<void>;
  };

  readonly auth: {
    isGoogleSignInAvailable(): Promise<{ readonly available: boolean }>;
    googleSignIn(opts: GoogleSignInOptions): Promise<GoogleSignInResult>;
    /** Clears persisted native Google account state (optional: unimplemented on iOS & older APKs). */
    clearGoogleAccount?(): Promise<void>;
  };

  /**
   * Encrypted native secret store (`MiniPodPlugin.secretGet/secretSet/secretRemove` backed by
   * Android Keystore AES-256-GCM / iOS ThisDeviceOnly Keychain) with zero plaintext fallback.
   */
  readonly secrets?: {
    get(opts: { readonly key: string }): Promise<{ readonly value: string | null }>;
    set(opts: { readonly key: string; readonly value: string }): Promise<void>;
    remove(opts: { readonly key: string }): Promise<void>;
  };

  openExternal(opts: { readonly url: string }): Promise<void>;
  /** Native Agent Feedback email with optional image attachment and/or diagnostic logs. */
  sendFeedbackEmail?(opts: NativeFeedbackEmailOptions): Promise<NativeFeedbackEmailResult | void>;
  /** Sync Web UI language selection (`system` | `zh-CN` | `en` | `ja`) to native alerts/notifications. */
  setUiLanguage?(opts: { readonly language: AppSettings['uiLanguage'] }): Promise<void>;
  getLaunchIntent(): Promise<DeepLinkPayload | null>;

  downloadAndInstallApk?(opts: ApkDownloadAndInstallOptions): Promise<ApkInstallResult>;
  installApkFile?(opts: { readonly filePath: string }): Promise<ApkInstallResult>;

  addListener<K extends keyof MiniPodEventMap>(
    eventName: K,
    listener: (payload: MiniPodEventMap[K]) => void,
  ): Promise<PluginListenerHandle>;
}

/**
 * Flat Capacitor native bridge matching `@PluginMethod` methods in `MiniPodPlugin.java`.
 */
export interface MiniPodNativeBridge {
  http(req: MiniPodPluginHttpRequest): Promise<MiniPodPluginHttpResponse>;
  httpToFile(req: MiniPodHttpToFileRequest): Promise<MiniPodHttpToFileResponse>;
  cancelDownload(opts: { episodeKey: EpisodeKey }): Promise<void>;
  cancelAllDownloads(): Promise<void>;
  getDownloadSnapshot(): Promise<NativeDownloadSnapshot>;
  ackDownloadResults(opts: { episodeKeys: readonly EpisodeKey[] }): Promise<void>;
  deleteLocalFile(opts: { path: string }): Promise<void>;
  readLocalFileRange(opts: { path: string; start: number; length: number }): Promise<{ base64: string }>;

  safPick(opts: SafPickOptions): Promise<{ cancelled?: boolean; uri?: string; displayName?: string }>;
  safStat(opts: { uri: string }): Promise<SafStatResult>;
  safRead(opts: { uri: string }): Promise<{ base64: string }>;
  safReadRange(opts: { uri: string; start: number; length: number }): Promise<{ base64: string }>;
  safWrite(opts: { uri: string; base64: string }): Promise<void>;
  safListTree(opts: { treeUri: string }): Promise<{ entries: SafTreeEntry[] }>;

  mediaLoad(payload: NativeMediaLoadPayload): Promise<NativeMediaStatePayload>;
  mediaSetQueue(opts: { items: readonly NativeMediaQueuePayloadItem[] }): Promise<void>;
  mediaPlay(): Promise<NativeMediaStatePayload | void>;
  mediaPause(): Promise<void>;
  mediaSeekTo(opts: { positionMs: number }): Promise<void>;
  mediaSetSpeed(opts: { speed: number }): Promise<void>;
  mediaSetSleepTimer(opts: {
    mode: SleepTimer['mode'];
    minutes?: number;
    chapterEndMs?: number;
  }): Promise<void>;
  mediaStop(): Promise<void>;
  mediaGetState(): Promise<NativeMediaStatePayload>;
  mediaReadJournal(): Promise<NativeJournalSnapshot>;
  mediaClearJournal(opts: { upToWallMs: EpochMs }): Promise<void>;
  mediaAckFlush(): Promise<void>;

  authStatus(): Promise<{ available: boolean }>;
  authGoogleSignIn(opts: GoogleSignInOptions): Promise<GoogleSignInResult>;
  authClearGoogleAccount?(): Promise<void>;

  secretGet?(opts: { key: string }): Promise<{ value: string | null }>;
  secretSet?(opts: { key: string; value: string }): Promise<void>;
  secretRemove?(opts: { key: string }): Promise<void>;

  openExternal(opts: { url: string }): Promise<void>;
  sendFeedbackEmail(opts: NativeFeedbackEmailOptions): Promise<NativeFeedbackEmailResult | void>;
  setUiLanguage(opts: { language: AppSettings['uiLanguage'] }): Promise<void>;
  getLaunchIntent(): Promise<{ hasIntent: boolean; action?: 'view' | 'send'; uri?: string; mimeType?: string; text?: string }>;
  downloadAndInstallApk(opts: ApkDownloadAndInstallOptions): Promise<ApkInstallResult>;
  installApkFile(opts: { filePath: string }): Promise<ApkInstallResult>;

  addListener<K extends keyof MiniPodEventMap>(
    eventName: K,
    listenerFunc: (payload: MiniPodEventMap[K]) => void,
  ): Promise<PluginListenerHandle>;
}

const RawMiniPodBridge = registerPlugin<MiniPodNativeBridge>('MiniPod');

function trackBridgeCall<T>(method: string, invoke: () => Promise<T>): Promise<T> {
  try {
    const result = invoke();
    if (result && typeof result.then === 'function') {
      return result.catch((err: unknown) => {
        recordWebDiag('BRIDGE', `${method}: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      });
    }
    return result;
  } catch (err: unknown) {
    recordWebDiag('BRIDGE', `${method}: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
}

export function wrapNativeBridge(bridge: MiniPodNativeBridge): MiniPodPlugin {
  return {
    http: (req) => trackBridgeCall('http', () => bridge.http(req)),
    httpToFile: (req) => trackBridgeCall('httpToFile', () => bridge.httpToFile(req)),
    cancelDownload: (opts) => trackBridgeCall('cancelDownload', () => bridge.cancelDownload(opts)),
    cancelAllDownloads: () => trackBridgeCall('cancelAllDownloads', () => bridge.cancelAllDownloads()),
    async getDownloadSnapshot() {
      const res = await trackBridgeCall('getDownloadSnapshot', () => bridge.getDownloadSnapshot());
      return { entries: Array.isArray(res?.entries) ? res.entries : [] };
    },
    ackDownloadResults: (opts) =>
      trackBridgeCall('ackDownloadResults', () =>
        bridge.ackDownloadResults({ episodeKeys: [...opts.episodeKeys] }),
      ),
    deleteLocalFile: (opts) => trackBridgeCall('deleteLocalFile', () => bridge.deleteLocalFile(opts)),
    readLocalFileRange: (opts) =>
      trackBridgeCall('readLocalFileRange', () => bridge.readLocalFileRange(opts)),

    saf: {
      async pick(opts) {
        const res = await trackBridgeCall('safPick', () => bridge.safPick(opts));
        if (res.cancelled || !res.uri) return null;
        return {
          uri: res.uri,
          displayName: res.displayName ?? res.uri,
        };
      },
      stat: (opts) => trackBridgeCall('safStat', () => bridge.safStat(opts)),
      read: (opts) => trackBridgeCall('safRead', () => bridge.safRead(opts)),
      readRange: (opts) => trackBridgeCall('safReadRange', () => bridge.safReadRange(opts)),
      write: (opts) => trackBridgeCall('safWrite', () => bridge.safWrite(opts)),
      listTree: (opts) => trackBridgeCall('safListTree', () => bridge.safListTree(opts)),
    },

    media: {
      load: (payload) => trackBridgeCall('mediaLoad', () => bridge.mediaLoad(payload)),
      setQueue: (opts) => trackBridgeCall('mediaSetQueue', () => bridge.mediaSetQueue(opts)),
      play: () => trackBridgeCall('mediaPlay', () => bridge.mediaPlay()),
      pause: () => trackBridgeCall('mediaPause', () => bridge.mediaPause()),
      seekTo: (opts) => trackBridgeCall('mediaSeekTo', () => bridge.mediaSeekTo(opts)),
      setSpeed: (opts) => trackBridgeCall('mediaSetSpeed', () => bridge.mediaSetSpeed(opts)),
      setSleepTimer(timer) {
        switch (timer.mode) {
          case 'off':
          case 'endOfEpisode':
            return trackBridgeCall('mediaSetSleepTimer', () =>
              bridge.mediaSetSleepTimer({ mode: timer.mode }),
            );
          case 'minutes':
            return trackBridgeCall('mediaSetSleepTimer', () =>
              bridge.mediaSetSleepTimer({ mode: 'minutes', minutes: timer.minutes }),
            );
          case 'endOfChapter':
            return trackBridgeCall('mediaSetSleepTimer', () =>
              bridge.mediaSetSleepTimer({ mode: 'endOfChapter', chapterEndMs: timer.chapterEndMs }),
            );
        }
      },
      stop: () => trackBridgeCall('mediaStop', () => bridge.mediaStop()),
      getState: () => trackBridgeCall('mediaGetState', () => bridge.mediaGetState()),
      readJournal: () => trackBridgeCall('mediaReadJournal', () => bridge.mediaReadJournal()),
      clearJournal: (opts) =>
        trackBridgeCall('mediaClearJournal', () => bridge.mediaClearJournal(opts)),
      ackFlush: () => trackBridgeCall('mediaAckFlush', () => bridge.mediaAckFlush()),
    },

    auth: {
      isGoogleSignInAvailable: () => trackBridgeCall('authStatus', () => bridge.authStatus()),
      googleSignIn: (opts) => trackBridgeCall('authGoogleSignIn', () => bridge.authGoogleSignIn(opts)),
      clearGoogleAccount: () =>
        typeof bridge.authClearGoogleAccount === 'function'
          ? trackBridgeCall('authClearGoogleAccount', () => bridge.authClearGoogleAccount!())
          : Promise.resolve(),
    },

    secrets: {
      get: (opts) =>
        typeof bridge.secretGet === 'function'
          ? trackBridgeCall('secretGet', () => bridge.secretGet!(opts))
          : Promise.reject(new Error('Native encrypted secret store (MiniPod.secretGet) is unavailable')),
      set: (opts) =>
        typeof bridge.secretSet === 'function'
          ? trackBridgeCall('secretSet', () => bridge.secretSet!(opts))
          : Promise.reject(new Error('Native encrypted secret store (MiniPod.secretSet) is unavailable')),
      remove: (opts) =>
        typeof bridge.secretRemove === 'function'
          ? trackBridgeCall('secretRemove', () => bridge.secretRemove!(opts))
          : Promise.reject(new Error('Native encrypted secret store (MiniPod.secretRemove) is unavailable')),
    },

    openExternal: (opts) => trackBridgeCall('openExternal', () => bridge.openExternal(opts)),
    sendFeedbackEmail: (opts) =>
      trackBridgeCall('sendFeedbackEmail', () => bridge.sendFeedbackEmail(opts)),
    setUiLanguage: (opts) => trackBridgeCall('setUiLanguage', () => bridge.setUiLanguage(opts)),
    downloadAndInstallApk: (opts) =>
      trackBridgeCall('downloadAndInstallApk', () => bridge.downloadAndInstallApk(opts)),
    installApkFile: (opts) => trackBridgeCall('installApkFile', () => bridge.installApkFile(opts)),
    async getLaunchIntent() {
      const res = await trackBridgeCall('getLaunchIntent', () => bridge.getLaunchIntent());
      if (!res.hasIntent || !res.action) return null;
      return {
        action: res.action,
        ...(res.uri !== undefined ? { uri: res.uri } : {}),
        ...(res.mimeType !== undefined ? { mimeType: res.mimeType } : {}),
        ...(res.text !== undefined ? { text: res.text } : {}),
      };
    },

    addListener: (eventName, listener) => bridge.addListener(eventName, listener),
  };
}

export function createDefaultMiniPodPlugin(): MiniPodPlugin {
  return wrapNativeBridge(RawMiniPodBridge);
}
