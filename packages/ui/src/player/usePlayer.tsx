/**
 * Central React playback context (`PlayerProvider` + `usePlayer`) bridging
 * `PlayerEngine`, `PlatformHost` (`progress`, `queue`, `episodes`, `playback`, `sync`),
 * 5s local progress recording, completion + queue auto-advance, chapter images,
 * and cross-device `"Resumed from <device> at XX:XX — Undo"` snackbar.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import {
  LOCAL_PROGRESS_INTERVAL_MS,
  SKIP_BACK_MS,
  SKIP_FORWARD_MS,
  type Chapter,
  type Episode,
  type EpisodeKey,
  type FeedPreview,
  type MediaSource,
  type ParsedEpisode,
  type PlayerEngine,
  type PlayerSnapshot,
  type QueueRow,
  type QueueStub,
  type SleepTimer,
  type SleepTimerState,
} from '@minipod/core';
import { nonEmptyUrl } from '../components/m3';
import { useHost } from '../host/HostContext';
import { useHostEvents } from '../host/useHostEvents';
import { useT } from '../i18n';
import { formatClock } from '../lib/format';
import { deriveEpisodeKey } from '../lib/identity';
import { useSettingsStore } from '../stores/settings';
import { showSnackbar } from '../stores/snackbar';
import { HtmlAudioEngine } from './HtmlAudioEngine';
import {
  clampSpeed,
  computeResumePositionMs,
  findActiveChapterIndex,
  isEpisodeNearEnd,
  nextSpeedPreset,
} from './PlayerEngine';

export interface PlayEpisodeOptions {
  readonly feedTitle?: string | undefined;
  readonly feedImageUrl?: string | undefined;
  readonly inlineChapters?: readonly Chapter[] | undefined;
  readonly startAtZero?: boolean | undefined;
  /** Resume at this exact position (e.g. the paused UI position) instead of the saved progress. */
  readonly resumeAtMs?: number | undefined;
}

export interface PlayerContextValue {
  readonly engine: PlayerEngine;
  readonly episode: Episode | null;
  readonly feedTitle: string;
  readonly artworkUrl: string | undefined;
  readonly episodeArtworkUrl: string | undefined;
  readonly fallbackArtworkUrl: string | undefined;
  readonly snapshot: PlayerSnapshot;
  readonly sleepTimer: SleepTimerState;
  readonly muted: boolean;
  readonly chapters: readonly Chapter[];
  readonly activeChapterIndex: number;
  playEpisode(episode: Episode, options?: PlayEpisodeOptions): Promise<void>;
  playPreviewEpisode(preview: FeedPreview, parsed: ParsedEpisode): Promise<void>;
  togglePlayPause(): Promise<void>;
  play(): Promise<void>;
  pause(): void;
  seekTo(ms: number): void;
  skipBack(): void;
  skipForward(): void;
  cycleSpeed(): void;
  setSpeed(speed: number): void;
  setSleepTimer(timer: SleepTimer): void;
  setSleepTimerEndOfChapter(): void;
  toggleMute(): void;
  prevChapter(): void;
  nextChapter(): void;
  attachVideoSurface(el: HTMLElement | null): void;
}

/**
 * Low-frequency slice of {@link PlayerContextValue}: everything list screens and rows need
 * (current episode identity, play/pause/buffering, speed, duration, mute, sleep-timer mode,
 * chapters, actions) but **never** the live `positionMs` / sleep-timer `remainingMs`, which tick
 * every ~250–1000 ms during playback. Consumers of {@link usePlayerState} therefore don't
 * re-render on playback position ticks (smooth scrolling on long lists on iOS + Android).
 */
export interface PlayerStateValue
  extends Omit<PlayerContextValue, 'snapshot' | 'sleepTimer'> {
  readonly episodeKey: string | undefined;
  readonly playing: boolean;
  readonly buffering: boolean;
  readonly speed: number;
  readonly durationMs: number | undefined;
  readonly sleepTimerMode: SleepTimer['mode'];
}

interface PlayerSnapshotStore {
  get(): PlayerSnapshot;
  set(next: PlayerSnapshot): void;
  subscribe(listener: () => void): () => void;
}

function createSnapshotStore(initial: PlayerSnapshot): PlayerSnapshotStore {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set(next) {
      if (next === current) return;
      current = next;
      for (const l of [...listeners]) l();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const PlayerContext = createContext<PlayerContextValue | null>(null);
const PlayerStateContext = createContext<PlayerStateValue | null>(null);
const PlayerSnapshotStoreContext = createContext<PlayerSnapshotStore | null>(null);

export function PlayerProvider({
  engine,
  children,
}: {
  readonly engine: PlayerEngine;
  readonly children: ReactNode;
}) {
  const host = useHost();
  const t = useT();
  const tRef = useRef(t);
  tRef.current = t;

  const configuredSpeed = useSettingsStore((s) => s.settings.playbackSpeed);
  const settingsLoaded = useSettingsStore((s) => s.loaded);
  const updateSettings = useSettingsStore((s) => s.update);

  const [episode, setEpisode] = useState<Episode | null>(null);
  const [feedTitle, setFeedTitle] = useState('');
  const [episodeImageUrl, setEpisodeImageUrl] = useState<string | undefined>(undefined);
  const [feedImageUrl, setFeedImageUrl] = useState<string | undefined>(undefined);
  const [chapterArtworkUrl, setChapterArtworkUrl] = useState<string | undefined>(undefined);
  const [snapshot, setSnapshot] = useState<PlayerSnapshot>(() => engine.getSnapshot());
  const [snapshotStore] = useState(() => createSnapshotStore(snapshot));
  const [sleepTimer, setSleepTimerState] = useState<SleepTimerState>({ timer: { mode: 'off' } });
  const [muted, setMuted] = useState(false);
  const [chapters, setChapters] = useState<readonly Chapter[]>([]);

  const episodeRef = useRef<Episode | null>(null);
  episodeRef.current = episode;
  const snapshotRef = useRef<PlayerSnapshot>(snapshot);
  snapshotRef.current = snapshot;
  const sleepTimerRef = useRef<SleepTimerState>(sleepTimer);
  sleepTimerRef.current = sleepTimer;
  const lastSavedAtRef = useRef(0);
  const suppressAutoAdvanceForKeyRef = useRef<string | null>(null);
  const feedTitleRef = useRef(feedTitle);
  feedTitleRef.current = feedTitle;
  const feedImageUrlRef = useRef(feedImageUrl);
  feedImageUrlRef.current = feedImageUrl;
  /** Until this time, a paused `positionMs: 0` is intentional (user seek to 0 / fresh load). */
  const allowZeroUntilRef = useRef(0);
  /**
   * Episode that just finished (`ended` / `nativeAdvanced.from` / `fromSync PLAYED`). A later
   * playing->paused `state` or `pagehide` for it must never be saved as IN_PROGRESS, which would
   * undo PLAYED (and its queue removal / download deletion).
   * Reset when a new episode is loaded or playback resumes.
   */
  const completedEpisodeKeyRef = useRef<string | null>(null);
  /**
   * Suppresses echoing programmatic sync/Undo/journal-reconcile `engine.seekTo()` calls back to
   * `host.progress.save()`, eliminating cross-device seek ping-pong across both HTML and Android
   * `NativeAudioEngine` event orders (`state` -> `position@target` -> async `state{seeked:true}`
   * and optional `SEEK_ADJUSTMENT` echo) without swallowing real user/lock-screen seeks to other
   * positions (SYNC-P1-05).
   */
  const suppressSeekSaveRef = useRef<{
    readonly episodeKey: string;
    readonly targetPositionMs: number;
    readonly expiresAtMs: number;
  } | null>(null);
  /**
   * Tracks whether local playback actually advanced or user-seeked since the last saved/synced
   * position so `pagehide` never flushes stale paused state over remote updates (SYNC-P1-06).
   */
  const hasUnsavedLocalPlaybackRef = useRef(false);
  /**
   * Active queue keys (in order) as last observed by this player: initialised on mount and
   * refreshed on every `queue-changed` and by `playEpisode`. Lets the `queue-changed` handler tell
   * "the loaded episode was just removed from the queue" apart from "it was never queued" (`null`
   * until the first snapshot arrives).
   */
  const lastQueueKeysRef = useRef<EpisodeKey[] | null>(null);
  /**
   * The `playEpisode` call currently in flight (`null` when none). Cleared only by the call that
   * set it (`gen` match), so an aborted older call never unblocks a newer one.
   */
  const switchingRef = useRef<{ readonly key: EpisodeKey; readonly gen: number } | null>(null);
  /**
   * Monotonic load generation, bumped by every `playEpisode` / `loadEpisodePaused` / unload: any
   * async load whose generation is no longer current aborts at its next checkpoint, so a slower
   * stale load can never overwrite a newer one (in either direction).
   */
  const loadGenRef = useRef(0);
  /**
   * Serializes the `queue-changed` and remote `active-episode-changed` reconciliations, so a sync
   * burst (remote queue removal immediately followed by the remote active-episode switch) is
   * handled in order: one stop, one paused load, no cancelled / duplicated loads.
   */
  const reconcileChainRef = useRef<Promise<void>>(Promise.resolve());
  /** `true` while the "loaded episode removed from queue" stop-and-jump is running (no re-entry). */
  const removalInFlightRef = useRef(false);
  /**
   * Episode already PLAYED whose live native state `handleQueueChanged` is re-reading before it
   * decides to stop it: the `state` / `position` events of that re-read must never stamp an
   * IN_PROGRESS save over PLAYED (e.g. a manual "Mark played" of the playing episode).
   */
  const verifyingPlayedKeyRef = useRef<string | null>(null);

  const isProgrammaticSeekSuppressed = useCallback((episodeKey: string, positionMs: number): boolean => {
    const s = suppressSeekSaveRef.current;
    if (!s) return false;
    if (Date.now() >= s.expiresAtMs) {
      suppressSeekSaveRef.current = null;
      return false;
    }
    return s.episodeKey === episodeKey && Math.abs(positionMs - s.targetPositionMs) <= 2000;
  }, []);

  const suppressProgrammaticSeekSave = useCallback(
    (episodeKey: string, targetPositionMs: number): void => {
      suppressSeekSaveRef.current = {
        episodeKey,
        targetPositionMs,
        expiresAtMs: Date.now() + 2000,
      };
      lastSavedAtRef.current = Date.now();
    },
    [],
  );

  /**
   * True when a paused `positionMs: 0` for the current episode is a transient native idle/reset
   * (e.g. `PlaybackService` stopped while paused in the background) that must not clobber the
   * known paused position back to 0:00.
   */
  const isTransientZero = useCallback(
    (next: { readonly playing: boolean; readonly positionMs: number; readonly episodeKey?: string | undefined }) => {
      const curEp = episodeRef.current;
      if (!curEp) return false;
      if (next.playing || next.positionMs !== 0) return false;
      if (next.episodeKey && next.episodeKey !== curEp.episodeKey) return false;
      if (Date.now() < allowZeroUntilRef.current) return false;
      const prev = snapshotRef.current;
      if (prev.episodeKey !== curEp.episodeKey || prev.positionMs <= 0) return false;
      return !isEpisodeNearEnd(prev.positionMs, prev.durationMs ?? curEp.durationMs);
    },
    [],
  );

  const syncNativeQueue = useCallback(async () => {
    if (!engine.capabilities.nativeQueue || !engine.setQueue) return;
    try {
      const items = await host.playback.queueSources();
      engine.setQueue(items);
    } catch {
      // ignore
    }
  }, [engine, host]);

  const saveProgressSafe = useCallback(
    (params: {
      readonly episodeKey: string;
      readonly positionMs: number;
      readonly durationMs?: number | undefined;
      readonly state: 'IN_PROGRESS' | 'PLAYED';
      readonly flush?: boolean | undefined;
    }) => {
      if (params.state === 'IN_PROGRESS' && verifyingPlayedKeyRef.current === params.episodeKey) {
        return;
      }
      lastSavedAtRef.current = Date.now();
      hasUnsavedLocalPlaybackRef.current = false;
      void host.progress
        .save({
          episodeKey: params.episodeKey,
          positionMs: Math.max(0, Math.floor(params.positionMs)),
          state: params.state,
          ...(params.durationMs !== undefined ? { durationMs: Math.floor(params.durationMs) } : {}),
          ...(params.flush ? { flush: true } : {}),
        })
        .catch(() => undefined);
    },
    [host],
  );

  const playEpisodeInner = useCallback(
    async (target: Episode, options: PlayEpisodeOptions | undefined, gen: number): Promise<void> => {
      const stale = () => gen !== loadGenRef.current;
      // Save current episode progress before switching
      const prevEp = episodeRef.current;
      const prevSnap = snapshotRef.current;
      const prevCompleted =
        prevEp !== null && completedEpisodeKeyRef.current === prevEp.episodeKey;
      completedEpisodeKeyRef.current = null;
      if (
        prevEp &&
        !prevCompleted &&
        prevEp.episodeKey !== target.episodeKey &&
        prevSnap.positionMs > 0
      ) {
        saveProgressSafe({
          episodeKey: prevEp.episodeKey,
          positionMs: prevSnap.positionMs,
          durationMs: prevSnap.durationMs ?? prevEp.durationMs,
          state: 'IN_PROGRESS',
        });
      }

      // Playing / switching to ANY episode moves it to the head of the queue (DESIGN.md §4.5):
      // inserted when absent, moved from index >= 1, no-op when already at index 0.
      try {
        await host.queue.ensureAtHead(target.episodeKey);
      } catch {
        // Preview episode whose feed stub was not materialized in DB yet can still stream directly
      }
      if (stale()) return;
      try {
        const keys = (await host.queue.list()).map((r) => r.episode.episodeKey);
        if (stale()) return;
        lastQueueKeysRef.current = keys;
      } catch {
        // keep the previous snapshot
      }
      if (stale()) return;
      // Cross-device active episode (hosts skip unknown / local-folder `l_…` episodes and no-ops).
      void host.progress.setActiveEpisode(target.episodeKey).catch(() => undefined);

      // Resolve feed metadata whenever feedTitle or feedImageUrl is missing/empty
      let resolvedFeedTitle = nonEmptyUrl(options?.feedTitle) ?? '';
      let resolvedFeedImage = nonEmptyUrl(options?.feedImageUrl);
      if (!resolvedFeedTitle || !resolvedFeedImage) {
        try {
          const feed = await host.feeds.get(target.feedKey);
          resolvedFeedTitle = resolvedFeedTitle || nonEmptyUrl(feed.title) || '';
          resolvedFeedImage = resolvedFeedImage ?? nonEmptyUrl(feed.imageUrl);
        } catch {
          // ignore for unpersisted preview stubs
        }
        if (stale()) return;
      }

      // Compute resume point (3s rewind for IN_PROGRESS)
      let startMs = 0;
      if (!options?.startAtZero && options?.resumeAtMs !== undefined && options.resumeAtMs > 0) {
        startMs = Math.floor(options.resumeAtMs);
      } else if (!options?.startAtZero) {
        try {
          const existingProg = await host.progress.get(target.episodeKey);
          startMs = computeResumePositionMs(existingProg);
        } catch {
          startMs = 0;
        }
        if (stale()) return;
      }

      // Resolve media source from host (with enclosure fallback for preview stubs)
      let source: MediaSource;
      try {
        source = await host.playback.sourceFor(target.episodeKey);
      } catch (err) {
        if (target.enclosureUrl) {
          source = {
            kind: 'url',
            url: target.enclosureUrl,
            ...(target.enclosureMime ? { mime: target.enclosureMime } : {}),
          };
        } else {
          if (stale()) return;
          throw err;
        }
      }
      if (stale()) return;

      const speed = clampSpeed(useSettingsStore.getState().settings.playbackSpeed || 1.0);
      const epImage = nonEmptyUrl(target.imageUrl);
      const artwork = epImage ?? resolvedFeedImage;

      episodeRef.current = target;
      setEpisode(target);
      setFeedTitle(resolvedFeedTitle);
      setEpisodeImageUrl(epImage);
      setFeedImageUrl(resolvedFeedImage);
      setChapterArtworkUrl(undefined);
      setChapters(options?.inlineChapters ?? []);
      suppressAutoAdvanceForKeyRef.current = null;
      hasUnsavedLocalPlaybackRef.current = false;
      if (startMs === 0) {
        allowZeroUntilRef.current = Date.now() + 2000;
      }

      await engine.load({
        episodeKey: target.episodeKey,
        source,
        startMs,
        speed,
        mediaType: target.mediaType,
        metadata: {
          title: target.title,
          ...(resolvedFeedTitle ? { artist: resolvedFeedTitle, album: resolvedFeedTitle } : {}),
          ...(artwork ? { artworkUrl: artwork } : {}),
          ...(target.durationMs !== undefined ? { durationMs: target.durationMs } : {}),
        },
      });
      // Superseded while the engine was loading: the newer load owns the engine (never `play()`).
      if (stale()) return;
      await engine.play();
      lastSavedAtRef.current = Date.now();

      // Load merged chapters asynchronously
      void host.episodes
        .chapters(target.episodeKey)
        .then((loaded) => {
          if (episodeRef.current?.episodeKey === target.episodeKey && loaded.length > 0) {
            setChapters(loaded);
          }
        })
        .catch(() => undefined);

      void syncNativeQueue();
    },
    [engine, host, saveProgressSafe, syncNativeQueue],
  );

  const playEpisode = useCallback(
    async (target: Episode, options?: PlayEpisodeOptions): Promise<void> => {
      const gen = ++loadGenRef.current;
      switchingRef.current = { key: target.episodeKey, gen };
      try {
        await playEpisodeInner(target, options, gen);
      } finally {
        if (switchingRef.current?.gen === gen) {
          switchingRef.current = null;
        }
      }
    },
    [playEpisodeInner],
  );

  const playEpisodeRef = useRef(playEpisode);
  playEpisodeRef.current = playEpisode;

  /**
   * Loads `target` into the engine **paused** (never calls `play()`) at its saved `IN_PROGRESS`
   * position (0 otherwise): resolves media source / artwork / feed title (falling back to the queue
   * `stub`) and chapters, updates player UI state and re-syncs the native queue. Used for the
   * synced active episode (cold start / remote switch) and the jump after the loaded episode was
   * removed from the queue. Returns `false` when superseded by another load (or, with
   * `abortIfPlaying`, when playback started meanwhile) or when the episode has no playable source.
   */
  const loadEpisodePaused = useCallback(
    async (
      target: Episode,
      options?: { readonly stub?: QueueStub | undefined; readonly abortIfPlaying?: boolean },
    ): Promise<boolean> => {
      // Never start while a user `playEpisode` is in flight (and never bump the generation then,
      // which would abort it).
      if (switchingRef.current !== null) return false;
      const gen = ++loadGenRef.current;
      const replaced = () => gen !== loadGenRef.current || switchingRef.current !== null;
      const superseded = () =>
        replaced() || (options?.abortIfPlaying === true && engine.getSnapshot().playing);

      let stub = options?.stub;
      let resolvedFeedTitle: string | undefined;
      let resolvedFeedImage: string | undefined;
      try {
        const feed = await host.feeds.get(target.feedKey);
        resolvedFeedTitle = nonEmptyUrl(feed.title);
        resolvedFeedImage = nonEmptyUrl(feed.imageUrl);
      } catch {
        // Unsubscribed / synced-stub episode: fall back to its queue stub below.
      }
      if ((!resolvedFeedTitle || !resolvedFeedImage) && !stub) {
        try {
          const qList = await host.queue.list();
          stub = qList.find((q) => q.episode.episodeKey === target.episodeKey)?.entry.stub;
        } catch {
          // ignore
        }
      }
      resolvedFeedTitle = resolvedFeedTitle ?? nonEmptyUrl(stub?.feedTitle);
      resolvedFeedImage = resolvedFeedImage ?? nonEmptyUrl(stub?.imageUrl);

      let startMs = 0;
      let durationMs = target.durationMs;
      try {
        const prog = await host.progress.get(target.episodeKey);
        if (prog?.state === 'IN_PROGRESS' && prog.positionMs > 0) startMs = Math.floor(prog.positionMs);
        durationMs = durationMs ?? prog?.durationMs;
      } catch {
        startMs = 0;
      }

      let source: MediaSource;
      try {
        source = await host.playback.sourceFor(target.episodeKey);
      } catch {
        if (!target.enclosureUrl) return false;
        source = {
          kind: 'url',
          url: target.enclosureUrl,
          ...(target.enclosureMime ? { mime: target.enclosureMime } : {}),
        };
      }
      if (superseded()) return false;

      const speed = clampSpeed(useSettingsStore.getState().settings.playbackSpeed || 1.0);
      const epImage = nonEmptyUrl(target.imageUrl);
      const artwork = epImage ?? resolvedFeedImage;

      episodeRef.current = target;
      setEpisode(target);
      setFeedTitle(resolvedFeedTitle ?? '');
      setEpisodeImageUrl(epImage);
      setFeedImageUrl(resolvedFeedImage);
      setChapterArtworkUrl(undefined);
      setChapters([]);
      suppressAutoAdvanceForKeyRef.current = null;
      completedEpisodeKeyRef.current = null;
      hasUnsavedLocalPlaybackRef.current = false;
      // A fresh paused load at 0:00 (or at the saved position) is intentional, never a transient reset.
      allowZeroUntilRef.current = Date.now() + 2000;
      const pausedSnap: PlayerSnapshot = {
        episodeKey: target.episodeKey,
        playing: false,
        buffering: false,
        positionMs: startMs,
        speed,
        ...(durationMs !== undefined ? { durationMs } : {}),
      };
      snapshotRef.current = pausedSnap;
      setSnapshot(pausedSnap);

      await engine.load({
        episodeKey: target.episodeKey,
        source,
        startMs,
        speed,
        mediaType: target.mediaType,
        metadata: {
          title: target.title,
          ...(resolvedFeedTitle ? { artist: resolvedFeedTitle, album: resolvedFeedTitle } : {}),
          ...(artwork ? { artworkUrl: artwork } : {}),
          ...(target.durationMs !== undefined ? { durationMs: target.durationMs } : {}),
        },
      });
      // A newer load (e.g. the user tapped another episode) started while the engine was loading:
      // it owns the player now; report "not loaded" so callers skip their follow-up writes.
      if (replaced()) return false;
      lastSavedAtRef.current = Date.now();

      void host.episodes
        .chapters(target.episodeKey)
        .then((loaded) => {
          if (episodeRef.current?.episodeKey === target.episodeKey && loaded.length > 0) {
            setChapters(loaded);
          }
        })
        .catch(() => undefined);

      void syncNativeQueue();
      return true;
    },
    [engine, host, syncNativeQueue],
  );

  /** Unloads the current episode (queue emptied / synced active episode cleared). */
  const clearLoadedEpisode = useCallback((options?: { readonly alreadyStopped?: boolean }) => {
    loadGenRef.current += 1;
    if (!options?.alreadyStopped) engine.stop();
    episodeRef.current = null;
    setEpisode(null);
    setFeedTitle('');
    setEpisodeImageUrl(undefined);
    setFeedImageUrl(undefined);
    setChapterArtworkUrl(undefined);
    setChapters([]);
    suppressAutoAdvanceForKeyRef.current = null;
    completedEpisodeKeyRef.current = null;
    hasUnsavedLocalPlaybackRef.current = false;
    const cleared: PlayerSnapshot = {
      playing: false,
      buffering: false,
      positionMs: 0,
      speed: snapshotRef.current.speed,
    };
    snapshotRef.current = cleared;
    setSnapshot(cleared);
    void syncNativeQueue();
  }, [engine, syncNativeQueue]);

  /**
   * Req: removing the loaded episode from the queue (swipe, context menu, details sheet, row menu,
   * 「清空队列」, or a remote sync removal) immediately stops it and jumps — paused — to the next
   * surviving episode (or unloads when the queue is now empty). Natural end-of-episode completions
   * (`ended` / `nativeAdvanced`, which remove the finished episode themselves) are left to the
   * auto-advance flow so playback never double-advances.
   */
  const handleQueueChanged = useCallback(
    async (fromSync: boolean): Promise<void> => {
      let rows: readonly QueueRow[];
      try {
        rows = await host.queue.list();
      } catch {
        void syncNativeQueue();
        return;
      }
      const prevKeys = lastQueueKeysRef.current;
      const keys = rows.map((r) => r.episode.episodeKey);
      lastQueueKeysRef.current = keys;

      const curEp = episodeRef.current;
      const curKey = curEp?.episodeKey;
      const removedLoaded =
        curEp !== null &&
        curKey !== undefined &&
        prevKeys !== null &&
        prevKeys.includes(curKey) &&
        !keys.includes(curKey);
      if (!removedLoaded || removalInFlightRef.current || switchingRef.current !== null) {
        void syncNativeQueue();
        return;
      }

      // Natural completion in flight: `ended` / `nativeAdvanced` (or the native engine already
      // auto-advanced to another track) own the advance.
      const engSnap = engine.getSnapshot();
      if (
        completedEpisodeKeyRef.current === curKey ||
        (engSnap.episodeKey !== undefined && engSnap.episodeKey !== curKey)
      ) {
        void syncNativeQueue();
        return;
      }
      let prog: Awaited<ReturnType<typeof host.progress.get>>;
      try {
        prog = await host.progress.get(curKey);
      } catch {
        prog = undefined;
      }
      // A finished (PLAYED) episode removed while the engine still reports it playing: on a native
      // engine this is usually a background auto-advance whose newer state has not been delivered
      // yet (the journal reconcile on foreground raced the state re-read). Re-read the native truth
      // before stopping, so live playback of the next episode is never killed.
      if (prog?.state === 'PLAYED' && engine.getSnapshot().playing) {
        const resync = (engine as { syncStateFromNative?: () => Promise<PlayerSnapshot> })
          .syncStateFromNative;
        if (typeof resync === 'function') {
          verifyingPlayedKeyRef.current = curKey;
          try {
            await resync.call(engine);
          } catch {
            // ignore
          } finally {
            if (verifyingPlayedKeyRef.current === curKey) verifyingPlayedKeyRef.current = null;
          }
          const after = engine.getSnapshot();
          if (after.episodeKey !== undefined && after.episodeKey !== curKey) {
            void syncNativeQueue();
            return;
          }
        }
      }
      const uiSnap = snapshotRef.current;
      const posMs = uiSnap.episodeKey === curKey ? uiSnap.positionMs : 0;
      const durMs = uiSnap.durationMs ?? curEp.durationMs;
      if (
        episodeRef.current?.episodeKey !== curKey ||
        switchingRef.current !== null ||
        completedEpisodeKeyRef.current === curKey ||
        (prog?.state === 'PLAYED' && !engine.getSnapshot().playing && isEpisodeNearEnd(posMs, durMs))
      ) {
        void syncNativeQueue();
        return;
      }

      removalInFlightRef.current = true;
      try {
        // 1. Persist where we were — only when there is unsaved live playback (a clean paused
        //    episode was already saved on pause; re-saving it would stamp a fresh HLC over newer
        //    remote progress). Never over PLAYED, never a transient 0.
        if (
          (engine.getSnapshot().playing || hasUnsavedLocalPlaybackRef.current) &&
          prog?.state !== 'PLAYED' &&
          posMs > 0 &&
          !isEpisodeNearEnd(posMs, durMs)
        ) {
          saveProgressSafe({
            episodeKey: curKey,
            positionMs: posMs,
            durationMs: durMs,
            state: 'IN_PROGRESS',
          });
        }
        // 2. Stop immediately.
        loadGenRef.current += 1;
        engine.stop();

        // 3. What to show next: for a remote removal, the remote device's synced active episode
        //    (it usually removed ours because it moved on to that one — adopted even when it is
        //    not queued); otherwise the first surviving episode after the removed one, else the
        //    new head.
        let next: { readonly episode: Episode; readonly stub?: QueueStub | undefined } | undefined;
        if (fromSync) {
          try {
            const active = await host.progress.getActiveEpisode();
            const key = active?.episode.episodeKey;
            if (active && key && key !== curKey) {
              next = { episode: active.episode, stub: rows.find((r) => r.episode.episodeKey === key)?.entry.stub };
            }
          } catch {
            // ignore
          }
        }
        if (!next) {
          let nextRow: QueueRow | undefined;
          const idx = prevKeys!.indexOf(curKey);
          for (const k of prevKeys!.slice(idx + 1)) {
            nextRow = rows.find((r) => r.episode.episodeKey === k);
            if (nextRow) break;
          }
          nextRow = nextRow ?? rows[0];
          if (nextRow) next = { episode: nextRow.episode, stub: nextRow.entry.stub };
        }

        if (next) {
          // 4. Jump to it paused at its saved position.
          const nextKey = next.episode.episodeKey;
          const genBefore = loadGenRef.current;
          const loaded = await loadEpisodePaused(next.episode, { stub: next.stub });
          const stillOurs = () => loadGenRef.current === genBefore + 1 && switchingRef.current === null;
          if (loaded && !fromSync && stillOurs()) {
            if (lastQueueKeysRef.current?.[0] !== nextKey) {
              await host.queue.ensureAtHead(nextKey).catch(() => undefined);
            }
            if (stillOurs()) {
              void host.progress.setActiveEpisode(nextKey).catch(() => undefined);
            }
          } else if (
            !loaded &&
            loadGenRef.current === genBefore + 1 &&
            switchingRef.current === null &&
            episodeRef.current?.episodeKey === curKey
          ) {
            // Next episode is unplayable (no source) and no other load superseded ours: never leave
            // the removed, already-stopped episode on screen.
            clearLoadedEpisode({ alreadyStopped: true });
          }
        } else if (episodeRef.current?.episodeKey === curKey && switchingRef.current === null) {
          // 5. Queue is empty: unload. A local-folder episode never touched the synced register,
          //    so emptying its queue must not clear another device's synced RSS active episode.
          clearLoadedEpisode({ alreadyStopped: true });
          if (!fromSync && !curEp.feedKey.startsWith('l_')) {
            void host.progress.setActiveEpisode(null).catch(() => undefined);
          }
        }
      } finally {
        removalInFlightRef.current = false;
      }
    },
    [engine, host, saveProgressSafe, syncNativeQueue, loadEpisodePaused, clearLoadedEpisode],
  );

  /** Runs queue / remote-active reconciliations strictly one after another (see `reconcileChainRef`). */
  const enqueueReconcile = useCallback((fn: () => Promise<void>): void => {
    reconcileChainRef.current = reconcileChainRef.current.then(fn).catch(() => undefined);
  }, []);

  // Initial queue snapshot for the removal detection above.
  useEffect(() => {
    let alive = true;
    void host.queue
      .list()
      .then((rows) => {
        if (alive && lastQueueKeysRef.current === null) {
          lastQueueKeysRef.current = rows.map((r) => r.episode.episodeKey);
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [host]);

  /** Adopts a remote device's active-episode switch while paused (never echoes it back). */
  const handleRemoteActiveEpisode = useCallback(
    async (episodeKey: EpisodeKey | null): Promise<void> => {
      if (snapshotRef.current.playing || engine.getSnapshot().playing) return;
      // Buffering = a track transition in progress (e.g. the brief buffering of a background
      // auto-advance on iOS AVPlayer / Media3): never hijack it with a remote switch.
      if (snapshotRef.current.buffering || engine.getSnapshot().buffering) return;
      if (switchingRef.current !== null || removalInFlightRef.current) return;
      if (episodeKey === null) {
        if (episodeRef.current) clearLoadedEpisode();
        return;
      }
      if (episodeKey === episodeRef.current?.episodeKey) return;
      let target: Episode | undefined;
      try {
        const row = await host.progress.getActiveEpisode();
        if (row?.episode.episodeKey === episodeKey) target = row.episode;
      } catch {
        // fall through
      }
      if (!target) {
        try {
          target = (await host.episodes.get(episodeKey)).episode;
        } catch {
          return;
        }
      }
      if (episodeKey === episodeRef.current?.episodeKey) return;
      await loadEpisodePaused(target, { abortIfPlaying: true });
    },
    [engine, host, loadEpisodePaused, clearLoadedEpisode],
  );

  // Cold start: when the engine has no loaded/playing track (after native state adoption), show the
  // synced active episode paused in the MiniPlayer, ready to play.
  useEffect(() => {
    let alive = true;
    void (async () => {
      const adopt = (engine as { syncStateFromNative?: () => Promise<PlayerSnapshot> }).syncStateFromNative;
      if (typeof adopt === 'function') {
        try {
          await adopt.call(engine);
        } catch {
          // ignore
        }
      }
      if (!alive || episodeRef.current || engine.getSnapshot().episodeKey) return;
      let row: Awaited<ReturnType<typeof host.progress.getActiveEpisode>>;
      try {
        row = await host.progress.getActiveEpisode();
      } catch {
        return;
      }
      if (!alive || !row || episodeRef.current || engine.getSnapshot().episodeKey) return;
      if (switchingRef.current !== null) return;
      await loadEpisodePaused(row.episode, { abortIfPlaying: true });
    })();
    return () => {
      alive = false;
    };
  }, [engine, host, loadEpisodePaused]);

  const playPreviewEpisode = useCallback(
    async (preview: FeedPreview, parsed: ParsedEpisode): Promise<void> => {
      const epKey = deriveEpisodeKey(preview.feedKey, parsed.identity);
      const parsedEpImage = nonEmptyUrl(parsed.imageUrl);
      const previewFeedImage = nonEmptyUrl(preview.parsed.imageUrl);
      let epToPlay: Episode | undefined;
      try {
        const row = await host.episodes.get(epKey);
        epToPlay =
          !nonEmptyUrl(row.episode.imageUrl) && parsedEpImage
            ? { ...row.episode, imageUrl: parsedEpImage }
            : row.episode;
      } catch {
        epToPlay = {
          episodeKey: epKey,
          feedKey: preview.feedKey,
          identity: parsed.identity,
          isStub: true,
          title: parsed.title,
          ...(parsed.description !== undefined ? { description: parsed.description } : {}),
          ...(parsed.link !== undefined ? { link: parsed.link } : {}),
          ...(parsedEpImage !== undefined
            ? { imageUrl: parsedEpImage }
            : previewFeedImage !== undefined
              ? { imageUrl: previewFeedImage }
              : {}),
          ...(parsed.pubDate !== undefined ? { pubDate: parsed.pubDate } : {}),
          ...(parsed.durationMs !== undefined ? { durationMs: parsed.durationMs } : {}),
          ...(parsed.enclosureUrl !== undefined ? { enclosureUrl: parsed.enclosureUrl } : {}),
          ...(parsed.enclosureMime !== undefined ? { enclosureMime: parsed.enclosureMime } : {}),
          ...(parsed.enclosureSize !== undefined ? { enclosureSize: parsed.enclosureSize } : {}),
          mediaType: parsed.mediaType,
          ...(parsed.chaptersUrl !== undefined ? { chaptersUrl: parsed.chaptersUrl } : {}),
          ...(parsed.chaptersType !== undefined ? { chaptersType: parsed.chaptersType } : {}),
          ...(parsed.transcriptUrl !== undefined ? { transcriptUrl: parsed.transcriptUrl } : {}),
          ...(parsed.transcriptType !== undefined ? { transcriptType: parsed.transcriptType } : {}),
          downloadState: 'NONE',
        };
      }
      await playEpisode(epToPlay, {
        feedTitle: nonEmptyUrl(preview.parsed.title) ?? preview.url,
        feedImageUrl: previewFeedImage,
        inlineChapters: parsed.chapters,
      });
    },
    [host, playEpisode],
  );

  // Sync speed when settings load/change. Never before the persisted settings loaded: the store's
  // default 1.0x would audibly reset live native playback (e.g. resumed at 1.5x by a headset while
  // the WebView was gone) on a cold open (bc737679).
  useEffect(() => {
    if (!settingsLoaded) return;
    const clamped = clampSpeed(configuredSpeed);
    if (Math.abs(engine.getSnapshot().speed - clamped) >= 0.01) {
      engine.setSpeed(clamped);
    }
  }, [configuredSpeed, settingsLoaded, engine]);

  // Subscribe to PlayerEngine events
  useEffect(() => {
    // The engine may have adopted native state (async `getState()` on a cold WebView start)
    // between the initial render and this subscription: pick it up now (bc737679).
    const current = engine.getSnapshot();
    if (
      current !== snapshotRef.current &&
      (episodeRef.current === null ||
        (current.episodeKey !== undefined && episodeRef.current.episodeKey !== current.episodeKey))
    ) {
      snapshotRef.current = current;
      setSnapshot(current);
    }
    return engine.subscribe((ev) => {
      if (ev.type === 'state') {
        const prev = snapshotRef.current;
        let nextSnap = ev.snapshot;
        const curEp = episodeRef.current;
        if (ev.seeked) {
          // Explicit seek (lock-screen Rewind -10 s / Fast-forward +30 s, OS media-session seek,
          // Bluetooth keys): a paused `positionMs: 0` is a legitimate rewind to 0:00, not a
          // transient native idle/reset. Also covers the `position` event that follows.
          allowZeroUntilRef.current = Date.now() + 2000;
        }
        if (curEp && isTransientZero(nextSnap)) {
          // Never clobber the paused position with a transient native idle `0` state.
          const durationMs = nextSnap.durationMs ?? prev.durationMs ?? curEp.durationMs;
          nextSnap = {
            ...nextSnap,
            episodeKey: curEp.episodeKey,
            positionMs: prev.positionMs,
            ...(durationMs !== undefined ? { durationMs } : {}),
          };
        }
        snapshotRef.current = nextSnap;
        setSnapshot(nextSnap);

        // Playback (re)started on the just-finished episode itself (replay / lock-screen rewind):
        // it is no longer completed. The NEXT episode starting (auto-advance) must keep the guard
        // until the finished episode's PLAYED save + queue removal have settled.
        if (
          ev.snapshot.playing &&
          completedEpisodeKeyRef.current !== null &&
          ev.snapshot.episodeKey === completedEpisodeKeyRef.current
        ) {
          completedEpisodeKeyRef.current = null;
        }

        // Persist a seek made outside the in-app controls (lock screen / notification / OS media
        // session / Bluetooth) right away so IndexedDB matches the native checkpoint, incl. a paused
        // rewind to 0:00. Never for a just-finished episode (would undo PLAYED), never near the
        // end (the native `ended` flow marks it PLAYED), and NEVER for programmatic sync/Undo seeks (SYNC-P1-05).
        if (
          ev.seeked &&
          nextSnap.episodeKey &&
          completedEpisodeKeyRef.current !== nextSnap.episodeKey &&
          !isProgrammaticSeekSuppressed(nextSnap.episodeKey, nextSnap.positionMs)
        ) {
          const dur = nextSnap.durationMs ?? episodeRef.current?.durationMs;
          if (!isEpisodeNearEnd(nextSnap.positionMs, dur)) {
            const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
            saveProgressSafe({
              episodeKey: nextSnap.episodeKey,
              positionMs: nextSnap.positionMs,
              durationMs: dur,
              state: 'IN_PROGRESS',
              flush: isHidden,
            });
          }
        }

        // Save immediately on transition from playing -> paused. Never for a just-finished episode,
        // and never for a `0` position (the engine's stopped-at-end snapshot published right before
        // `ended`, or a transient native reset): an IN_PROGRESS@0 save would race/undo PLAYED.
        if (
          prev.playing &&
          !ev.snapshot.playing &&
          ev.snapshot.episodeKey &&
          ev.snapshot.positionMs > 0 &&
          completedEpisodeKeyRef.current !== ev.snapshot.episodeKey
        ) {
          const dur = ev.snapshot.durationMs ?? episodeRef.current?.durationMs;
          const completed = isEpisodeNearEnd(ev.snapshot.positionMs, dur);
          const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
          saveProgressSafe({
            episodeKey: ev.snapshot.episodeKey,
            positionMs: completed ? 0 : ev.snapshot.positionMs,
            durationMs: dur,
            state: completed ? 'PLAYED' : 'IN_PROGRESS',
            flush: isHidden,
          });
        }
      } else if (ev.type === 'position') {
        if (isTransientZero({ playing: engine.getSnapshot().playing, positionMs: ev.positionMs, episodeKey: ev.episodeKey })) {
          return;
        }
        setSnapshot((s) => ({
          ...s,
          episodeKey: ev.episodeKey,
          positionMs: ev.positionMs,
          ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
        }));
        const suppressed = isProgrammaticSeekSuppressed(ev.episodeKey, ev.positionMs);
        if (engine.getSnapshot().playing && !suppressed) {
          hasUnsavedLocalPlaybackRef.current = true;
        }
        const now = Date.now();
        if (
          !suppressed &&
          now - lastSavedAtRef.current >= LOCAL_PROGRESS_INTERVAL_MS &&
          !(completedEpisodeKeyRef.current === ev.episodeKey && !engine.getSnapshot().playing)
        ) {
          saveProgressSafe({
            episodeKey: ev.episodeKey,
            positionMs: ev.positionMs,
            durationMs: ev.durationMs ?? episodeRef.current?.durationMs,
            state: 'IN_PROGRESS',
          });
        }
      } else if (ev.type === 'sleepTimer') {
        setSleepTimerState(ev.state);
      } else if (ev.type === 'ended') {
        completedEpisodeKeyRef.current = ev.episodeKey;
        hasUnsavedLocalPlaybackRef.current = false;
        const dur = snapshotRef.current.durationMs ?? episodeRef.current?.durationMs;
        const sleepWasEndOfEp = sleepTimerRef.current.timer.mode === 'endOfEpisode';
        const htmlConsumedSleep =
          engine instanceof HtmlAudioEngine ? engine.consumeSleepExpired() : false;
        const suppressAdvance =
          sleepWasEndOfEp ||
          htmlConsumedSleep ||
          suppressAutoAdvanceForKeyRef.current === ev.episodeKey;

        // Mark completed (host also auto-removes from queue & deletes download if configured)
        void host.progress
          .save({
            episodeKey: ev.episodeKey,
            positionMs: 0,
            state: 'PLAYED',
            ...(dur !== undefined ? { durationMs: dur } : {}),
          })
          .then(async () => {
            if (suppressAdvance) {
              setSleepTimerState({ timer: { mode: 'off' } });
              return;
            }
            const remainingQueue = await host.queue.list();
            const nextRow = remainingQueue.find((r) => r.episode.episodeKey !== ev.episodeKey);
            if (nextRow) {
              const stubTitle = nonEmptyUrl(nextRow.entry.stub?.feedTitle);
              const stubImage = nonEmptyUrl(nextRow.entry.stub?.imageUrl);
              let nextFeedTitle = stubTitle;
              let nextFeedImage: string | undefined;
              try {
                const feed = await host.feeds.get(nextRow.episode.feedKey);
                nextFeedTitle = nextFeedTitle ?? nonEmptyUrl(feed.title);
                nextFeedImage = nonEmptyUrl(feed.imageUrl) ?? stubImage;
              } catch {
                nextFeedImage = stubImage;
              }
              await playEpisodeRef.current(nextRow.episode, {
                feedTitle: nextFeedTitle,
                feedImageUrl: nextFeedImage,
              });
            }
          })
          .catch(() => undefined);
      } else if (ev.type === 'nativeAdvanced') {
        if (ev.completed) {
          completedEpisodeKeyRef.current = ev.from;
          // Direct completion guarantee for the finished episode (PLAYED + queue removal + download
          // deletion) even if the host's native-journal reconciliation races or is delayed.
          // (A transition merely inferred from `media-state`, e.g. a notification "next" skip, is
          // not a completion and must not mark the skipped episode played.)
          void host.progress
            .save({ episodeKey: ev.from, positionMs: 0, state: 'PLAYED' })
            .catch(() => undefined);
        }
        // Serialized with queue removals / remote switches (`enqueueReconcile`) so a native
        // transition can never interleave with an in-flight removal jump (v0.1.41: a swipe-removed
        // loaded episode was resurrected and moved to the end of the queue).
        enqueueReconcile(async () => {
          const genAtStart = loadGenRef.current;
          try {
            // Whether `ev.to` may be (re)inserted at the head / become the synced active episode.
            let mutateQueue = true;
            if (!ev.completed) {
              // A transition merely inferred from `media-state` (notification / controller "next")
              // is only genuine while the engine is still on `ev.to`. A stale one (e.g. pointing at
              // a just-removed episode) must never re-insert `ev.to` or defer `ev.from` to the tail.
              if (engine.getSnapshot().episodeKey !== ev.to) return;
              const queued = await host.queue.list().catch(() => null);
              if (engine.getSnapshot().episodeKey !== ev.to) return;
              // The engine really plays `ev.to`: the UI below must reflect it even when `ev.to` is
              // not queued; only the queue / active-episode writes require it to still be queued
              // (v0.1.42: never resurrect a removed episode).
              mutateQueue = queued !== null && queued.some((q) => q.episode.episodeKey === ev.to);
            }
            if (mutateQueue) {
              // Native auto-advance / skip also moves the new episode to the head of the queue and
              // syncs it as the active episode.
              await host.queue.ensureAtHead(ev.to).catch(() => undefined);
              if (!ev.completed) {
                // A notification "next" skip keeps the skipped episode queued: defer it to the tail
                // so repeated skips walk forward instead of ping-ponging between the head two. A
                // finished (PLAYED) episode is never deferred: its queue removal is pending.
                const after = await host.queue.list().catch(() => [] as const);
                if (
                  after.length > 1 &&
                  after.some((q) => q.episode.episodeKey === ev.from) &&
                  after.at(-1)?.episode.episodeKey !== ev.from &&
                  completedEpisodeKeyRef.current !== ev.from
                ) {
                  const fromProg = await host.progress.get(ev.from).catch(() => undefined);
                  if (fromProg?.state !== 'PLAYED' && completedEpisodeKeyRef.current !== ev.from) {
                    await host.queue.move(ev.from, null).catch(() => undefined);
                  }
                }
              }
              void host.progress.setActiveEpisode(ev.to).catch(() => undefined);
            }
            void syncNativeQueue();
            const [row, qList] = await Promise.all([
              host.episodes.get(ev.to).catch(() => null),
              host.queue.list().catch(() => null),
            ]);
            const qMatch = qList?.find((q) => q.episode.episodeKey === ev.to);
            if (qList !== null && qMatch !== undefined) {
              // Keep the removal detection in step with the writes above (only while `ev.to` is
              // still queued, so a concurrent removal of it is never hidden from `queue-changed`).
              lastQueueKeysRef.current = qList.map((q) => q.episode.episodeKey);
            }
            // Synced queue stubs may have no episode row: fall back to the queue row's episode
            // instead of leaving the UI stuck on `ev.from`.
            const nextEpisode = row?.episode ?? qMatch?.episode;
            if (!nextEpisode) return;
            // Superseded meanwhile (user `playEpisode` / removal jump / newer load), or the engine
            // moved on to an unrelated track: that flow owns the UI now.
            const engKey = engine.getSnapshot().episodeKey;
            if (
              loadGenRef.current !== genAtStart ||
              switchingRef.current !== null ||
              (ev.completed
                ? engKey !== undefined && engKey !== ev.to && engKey !== ev.from
                : engKey !== ev.to)
            ) {
              return;
            }
            const stub = qMatch?.entry.stub;
            let nextFeedTitle = nonEmptyUrl(stub?.feedTitle);
            let nextFeedImage: string | undefined;
            try {
              const feed = await host.feeds.get(nextEpisode.feedKey);
              nextFeedTitle = nextFeedTitle ?? nonEmptyUrl(feed.title);
              nextFeedImage = nonEmptyUrl(feed.imageUrl) ?? nonEmptyUrl(stub?.imageUrl);
            } catch {
              nextFeedImage = nonEmptyUrl(stub?.imageUrl);
            }
            if (loadGenRef.current !== genAtStart || switchingRef.current !== null) return;
            const epImage = nonEmptyUrl(nextEpisode.imageUrl);
            episodeRef.current = nextEpisode;
            setEpisode(nextEpisode);
            setFeedTitle(nextFeedTitle ?? '');
            setEpisodeImageUrl(epImage);
            setFeedImageUrl(nextFeedImage);
            setChapterArtworkUrl(undefined);
            const chs = await host.episodes.chapters(ev.to).catch(() => []);
            if (episodeRef.current?.episodeKey === ev.to) {
              setChapters(chs);
            }
          } catch {
            // ignore
          }
        });
      }
    });
  }, [engine, host, saveProgressSafe, isTransientZero, isProgrammaticSeekSuppressed, syncNativeQueue, enqueueReconcile]);

  // Hydrate / self-heal the current episode whenever the engine's track disagrees with the shown
  // episode: the WebView reloaded while `PlaybackService` kept a paused episode (no episode shown
  // yet), or the native player auto-advanced A -> B in the background and the `nativeAdvanced`
  // flow was missed or could not resolve B (the MiniPlayer / progress bar stuck on A). Never
  // while a user switch or a removal jump owns the player.
  const hydratingKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const key = snapshot.episodeKey;
    if (!key || episodeRef.current?.episodeKey === key || hydratingKeyRef.current === key) return;
    if (switchingRef.current !== null || removalInFlightRef.current) return;
    hydratingKeyRef.current = key;
    const genAtStart = loadGenRef.current;
    const stillWanted = () =>
      snapshotRef.current.episodeKey === key &&
      episodeRef.current?.episodeKey !== key &&
      switchingRef.current === null &&
      !removalInFlightRef.current &&
      loadGenRef.current === genAtStart;
    void (async () => {
      try {
        let qList: readonly QueueRow[] | null = null;
        const loadQueue = async (): Promise<readonly QueueRow[]> => {
          if (qList === null) qList = await host.queue.list().catch(() => [] as const);
          return qList;
        };
        let target: Episode | undefined;
        try {
          target = (await host.episodes.get(key)).episode;
        } catch {
          // Synced queue stub without an episode row: use the queue row's episode.
          target = (await loadQueue()).find((q) => q.episode.episodeKey === key)?.episode;
        }
        if (!target || !stillWanted()) return;
        let title = '';
        let feedImg: string | undefined;
        try {
          const feed = await host.feeds.get(target.feedKey);
          title = nonEmptyUrl(feed.title) ?? '';
          feedImg = nonEmptyUrl(feed.imageUrl);
        } catch {
          // Unsubscribed (preview) episode: fall back to its queue stub, like `nativeAdvanced`.
          const stub = (await loadQueue()).find((q) => q.episode.episodeKey === key)?.entry.stub;
          title = nonEmptyUrl(stub?.feedTitle) ?? '';
          feedImg = nonEmptyUrl(stub?.imageUrl);
        }
        if (!stillWanted()) return;
        const replacing = episodeRef.current !== null;
        episodeRef.current = target;
        setEpisode(target);
        setFeedTitle(title);
        setEpisodeImageUrl(nonEmptyUrl(target.imageUrl));
        setFeedImageUrl(feedImg);
        setChapterArtworkUrl(undefined);
        if (replacing) setChapters([]);
        const chs = await host.episodes.chapters(key).catch(() => []);
        if (episodeRef.current?.episodeKey === key) {
          setChapters(chs);
        }
      } catch {
        // ignore
      } finally {
        if (hydratingKeyRef.current === key) hydratingKeyRef.current = null;
      }
    })();
  }, [snapshot.episodeKey, episode, host]);

  // Flush progress on `pagehide` / hidden visibility change ONLY when local playback has unsaved changes (SYNC-P1-06)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPageHide = () => {
      if (!hasUnsavedLocalPlaybackRef.current) return;
      const snap = engine.getSnapshot();
      if (
        snap.episodeKey &&
        snap.positionMs > 0 &&
        !(completedEpisodeKeyRef.current === snap.episodeKey && !snap.playing)
      ) {
        saveProgressSafe({
          episodeKey: snap.episodeKey,
          positionMs: snap.positionMs,
          durationMs: snap.durationMs ?? episodeRef.current?.durationMs,
          state: 'IN_PROGRESS',
          flush: true,
        });
      }
    };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, [engine, saveProgressSafe]);

  // Listen to HostEvents: queue sync for native engines + Cross-Device Resume Undo snackbar!
  useHostEvents((event) => {
    if (event.type === 'queue-changed') {
      const fromSync = event.fromSync === true;
      enqueueReconcile(() => handleQueueChanged(fromSync));
    } else if (event.type === 'active-episode-changed') {
      if (event.fromSync) {
        const key = event.episodeKey;
        enqueueReconcile(() => handleRemoteActiveEpisode(key));
      }
    } else if (event.type === 'progress-changed' && !event.fromSync) {
      // Local progress change (e.g. native journal reconciled on foreground resume): reflect the
      // exact native checkpoint while paused instead of showing 0:00.
      const curEp = episodeRef.current;
      if (!curEp || curEp.episodeKey !== event.episodeKey) return;
      if (engine.getSnapshot().playing) return;
      void host.progress
        .get(event.episodeKey)
        .then((prog) => {
          if (
            !prog ||
            prog.state !== 'IN_PROGRESS' ||
            prog.positionMs < 0 ||
            episodeRef.current?.episodeKey !== event.episodeKey ||
            engine.getSnapshot().playing ||
            prog.positionMs === snapshotRef.current.positionMs
          ) {
            return;
          }
          const posMs = prog.positionMs;
          if (posMs === 0) {
            // IN_PROGRESS at 0:00 is a deliberate rewind (e.g. lock-screen -10 s reconciled from
            // the native journal): make it stick instead of reading as a transient idle 0.
            allowZeroUntilRef.current = Date.now() + 2000;
          }
          const engSnap = engine.getSnapshot();
          if (
            engSnap.episodeKey === event.episodeKey &&
            Math.abs(engSnap.positionMs - posMs) > 1500
          ) {
            suppressProgrammaticSeekSave(event.episodeKey, posMs);
            engine.seekTo(posMs);
          }
          hasUnsavedLocalPlaybackRef.current = false;
          setSnapshot((s) => {
            const next: PlayerSnapshot = {
              ...s,
              episodeKey: event.episodeKey,
              positionMs: posMs,
              ...(prog.durationMs ? { durationMs: prog.durationMs } : {}),
            };
            snapshotRef.current = next;
            return next;
          });
        })
        .catch(() => undefined);
    } else if (event.type === 'progress-changed' && event.fromSync) {
      const curEp = episodeRef.current;
      if (!curEp || curEp.episodeKey !== event.episodeKey) return;

      const { deviceName, positionMs: remotePosMs, state: remoteState } = event.fromSync;
      if (remoteState === 'PLAYED') {
        // ARCHITECTURE.md §7.6 + SYNC-P1-06: do not stop playback; suppress auto-advance and
        // mark completed so a subsequent `pagehide` never overwrites remote PLAYED with IN_PROGRESS.
        suppressAutoAdvanceForKeyRef.current = event.episodeKey;
        completedEpisodeKeyRef.current = event.episodeKey;
        hasUnsavedLocalPlaybackRef.current = false;
        return;
      }

      const engSnap = engine.getSnapshot();
      const timeLabel = formatClock(remotePosMs);

      // While actively playing, do not forcibly interrupt audio with `seekTo`; offer manual jump (SYNC-P1-05).
      if (engSnap.playing) {
        showSnackbar(
          tRef.current('player.syncPositionAvailable', { device: deviceName, time: timeLabel }),
          {
            action: {
              label: tRef.current('player.jumpToSync'),
              run: () => {
                suppressProgrammaticSeekSave(event.episodeKey, remotePosMs);
                if (remotePosMs === 0) {
                  allowZeroUntilRef.current = Date.now() + 2000;
                }
                hasUnsavedLocalPlaybackRef.current = false;
                engine.seekTo(remotePosMs);
              },
            },
          },
        );
        return;
      }

      const previousPositionMs = engSnap.positionMs;
      suppressProgrammaticSeekSave(event.episodeKey, remotePosMs);
      if (remotePosMs === 0) {
        allowZeroUntilRef.current = Date.now() + 2000;
      }
      hasUnsavedLocalPlaybackRef.current = false;
      engine.seekTo(remotePosMs);
      showSnackbar(
        tRef.current('player.resumedFrom', { device: deviceName, time: timeLabel }),
        {
          action: {
            label: tRef.current('common.undo'),
            run: () => {
              suppressProgrammaticSeekSave(event.episodeKey, previousPositionMs);
              if (previousPositionMs === 0) {
                allowZeroUntilRef.current = Date.now() + 2000;
              }
              hasUnsavedLocalPlaybackRef.current = false;
              engine.seekTo(previousPositionMs);
              void host.sync.undoResume(event.episodeKey, previousPositionMs).catch(() => undefined);
            },
          },
        },
      );
    }
  });

  const activeChapterIndex = useMemo(
    () => findActiveChapterIndex(chapters, snapshot.positionMs),
    [chapters, snapshot.positionMs],
  );

  // Resolve chapter-specific image when active chapter changes (DESIGN.md §4.6)
  useEffect(() => {
    const curEp = episode;
    if (!curEp || activeChapterIndex < 0) {
      setChapterArtworkUrl(undefined);
      return;
    }
    const ch = chapters[activeChapterIndex];
    if (!ch || (!ch.imageUrl && !ch.embeddedImage)) {
      setChapterArtworkUrl(undefined);
      return;
    }
    let alive = true;
    void host.episodes
      .chapterImage(curEp.episodeKey, activeChapterIndex)
      .then((url) => {
        if (alive) setChapterArtworkUrl(nonEmptyUrl(url) ?? nonEmptyUrl(ch.imageUrl));
      })
      .catch(() => {
        if (alive) setChapterArtworkUrl(nonEmptyUrl(ch.imageUrl));
      });
    return () => {
      alive = false;
    };
  }, [episode, activeChapterIndex, chapters, host]);

  /**
   * Self-healing resume: if the engine lost the current episode (native service stopped/reset
   * while paused in the background), reload it at the paused position instead of calling
   * `play()` on an unloaded engine (which left the Play button dead at 0:00).
   */
  const resumeCurrent = useCallback(async () => {
    const curEp = episodeRef.current;
    if (!curEp) return;
    const uiSnap = snapshotRef.current;
    const uiPosMs = uiSnap.episodeKey === curEp.episodeKey ? uiSnap.positionMs : 0;
    const reload = () =>
      playEpisodeRef.current(curEp, {
        feedTitle: feedTitleRef.current || undefined,
        feedImageUrl: feedImageUrlRef.current,
        ...(uiPosMs > 0 ? { resumeAtMs: uiPosMs } : {}),
      });

    const snap = engine.getSnapshot();
    if (!snap.episodeKey || snap.episodeKey !== curEp.episodeKey) {
      await reload();
      return;
    }
    if (snap.positionMs === 0 && uiPosMs > 0) {
      engine.seekTo(uiPosMs);
    }
    try {
      await engine.play();
    } catch {
      await reload();
      return;
    }
    const after = engine.getSnapshot();
    if (!after.playing && !after.buffering) {
      await reload();
    }
  }, [engine]);

  const togglePlayPause = useCallback(async () => {
    if (!episodeRef.current) return;
    if (engine.getSnapshot().playing) {
      engine.pause();
    } else {
      await resumeCurrent();
    }
  }, [engine, resumeCurrent]);

  const play = useCallback(async () => {
    if (!episodeRef.current) return;
    await resumeCurrent();
  }, [resumeCurrent]);

  const pause = useCallback(() => {
    engine.pause();
  }, [engine]);

  const seekTo = useCallback(
    (ms: number) => {
      if (ms < 1000) {
        allowZeroUntilRef.current = Date.now() + 2000;
      }
      engine.seekTo(ms);
      const snap = engine.getSnapshot();
      if (snap.episodeKey) {
        saveProgressSafe({
          episodeKey: snap.episodeKey,
          positionMs: snap.positionMs,
          durationMs: snap.durationMs ?? episodeRef.current?.durationMs,
          state: 'IN_PROGRESS',
        });
      }
    },
    [engine, saveProgressSafe],
  );

  const skipBack = useCallback(() => {
    seekTo(engine.getSnapshot().positionMs - SKIP_BACK_MS);
  }, [engine, seekTo]);

  const skipForward = useCallback(() => {
    seekTo(engine.getSnapshot().positionMs + SKIP_FORWARD_MS);
  }, [engine, seekTo]);

  const setSpeed = useCallback(
    (next: number) => {
      const clamped = clampSpeed(next);
      engine.setSpeed(clamped);
      void updateSettings(host, { playbackSpeed: clamped }).catch(() => undefined);
    },
    [engine, host, updateSettings],
  );

  const cycleSpeed = useCallback(() => {
    setSpeed(nextSpeedPreset(engine.getSnapshot().speed));
  }, [engine, setSpeed]);

  const setSleepTimer = useCallback(
    (timer: SleepTimer) => {
      engine.setSleepTimer(timer);
      setSleepTimerState((prev) => ({
        timer,
        ...(timer.mode === 'minutes' ? { remainingMs: timer.minutes * 60_000 } : prev.remainingMs !== undefined ? { remainingMs: prev.remainingMs } : {}),
      }));
    },
    [engine],
  );

  const setSleepTimerEndOfChapter = useCallback(() => {
    if (chapters.length === 0) return;
    const idx = activeChapterIndex >= 0 ? activeChapterIndex : 0;
    const nextCh = chapters[idx + 1];
    const chapterEndMs =
      nextCh?.startMs ?? snapshotRef.current.durationMs ?? episodeRef.current?.durationMs ?? 0;
    if (chapterEndMs > 0) {
      setSleepTimer({ mode: 'endOfChapter', chapterEndMs });
    }
  }, [chapters, activeChapterIndex, setSleepTimer]);

  const toggleMute = useCallback(() => {
    if (engine instanceof HtmlAudioEngine) {
      setMuted(engine.toggleMute());
    } else {
      setMuted((m) => !m);
    }
  }, [engine]);

  const prevChapter = useCallback(() => {
    if (chapters.length === 0) {
      skipBack();
      return;
    }
    const idx = activeChapterIndex >= 0 ? activeChapterIndex : 0;
    const currentCh = chapters[idx];
    if (currentCh && snapshotRef.current.positionMs - currentCh.startMs > 3000) {
      seekTo(currentCh.startMs);
    } else if (idx > 0) {
      seekTo(chapters[idx - 1]!.startMs);
    } else {
      seekTo(0);
    }
  }, [chapters, activeChapterIndex, seekTo, skipBack]);

  const nextChapter = useCallback(() => {
    if (chapters.length === 0) {
      skipForward();
      return;
    }
    const idx = activeChapterIndex >= 0 ? activeChapterIndex : 0;
    if (idx + 1 < chapters.length) {
      seekTo(chapters[idx + 1]!.startMs);
    }
  }, [chapters, activeChapterIndex, seekTo, skipForward]);

  useEffect(() => {
    if (engine instanceof HtmlAudioEngine) {
      engine.setTrackHandlers({ onNext: nextChapter, onPrev: prevChapter });
    }
  }, [engine, nextChapter, prevChapter]);

  const attachVideoSurface = useCallback(
    (el: HTMLElement | null) => {
      if (engine instanceof HtmlAudioEngine) {
        engine.attachVideoSurface(el);
      } else if (el && engine.attachVideoSurface) {
        engine.attachVideoSurface(el);
      }
    },
    [engine],
  );

  const primaryArtworkUrl =
    nonEmptyUrl(chapterArtworkUrl) ?? nonEmptyUrl(episodeImageUrl) ?? nonEmptyUrl(feedImageUrl);
  const resolvedEpisodeArtworkUrl = nonEmptyUrl(episodeImageUrl);
  const resolvedFallbackArtworkUrl = nonEmptyUrl(feedImageUrl);

  const value = useMemo<PlayerContextValue>(
    () => ({
      engine,
      episode,
      feedTitle,
      artworkUrl: primaryArtworkUrl,
      episodeArtworkUrl: resolvedEpisodeArtworkUrl,
      fallbackArtworkUrl: resolvedFallbackArtworkUrl,
      snapshot,
      sleepTimer,
      muted,
      chapters,
      activeChapterIndex,
      playEpisode,
      playPreviewEpisode,
      togglePlayPause,
      play,
      pause,
      seekTo,
      skipBack,
      skipForward,
      cycleSpeed,
      setSpeed,
      setSleepTimer,
      setSleepTimerEndOfChapter,
      toggleMute,
      prevChapter,
      nextChapter,
      attachVideoSurface,
    }),
    [
      engine,
      episode,
      feedTitle,
      primaryArtworkUrl,
      resolvedEpisodeArtworkUrl,
      resolvedFallbackArtworkUrl,
      snapshot,
      sleepTimer,
      muted,
      chapters,
      activeChapterIndex,
      playEpisode,
      playPreviewEpisode,
      togglePlayPause,
      play,
      pause,
      seekTo,
      skipBack,
      skipForward,
      cycleSpeed,
      setSpeed,
      setSleepTimer,
      setSleepTimerEndOfChapter,
      toggleMute,
      prevChapter,
      nextChapter,
      attachVideoSurface,
    ],
  );

  const stateValue = useMemo<PlayerStateValue>(
    () => ({
      engine,
      episode,
      feedTitle,
      artworkUrl: primaryArtworkUrl,
      episodeArtworkUrl: resolvedEpisodeArtworkUrl,
      fallbackArtworkUrl: resolvedFallbackArtworkUrl,
      episodeKey: snapshot.episodeKey,
      playing: snapshot.playing,
      buffering: snapshot.buffering,
      speed: snapshot.speed,
      durationMs: snapshot.durationMs,
      sleepTimerMode: sleepTimer.timer.mode,
      muted,
      chapters,
      activeChapterIndex,
      playEpisode,
      playPreviewEpisode,
      togglePlayPause,
      play,
      pause,
      seekTo,
      skipBack,
      skipForward,
      cycleSpeed,
      setSpeed,
      setSleepTimer,
      setSleepTimerEndOfChapter,
      toggleMute,
      prevChapter,
      nextChapter,
      attachVideoSurface,
    }),
    [
      engine,
      episode,
      feedTitle,
      primaryArtworkUrl,
      resolvedEpisodeArtworkUrl,
      resolvedFallbackArtworkUrl,
      snapshot.episodeKey,
      snapshot.playing,
      snapshot.buffering,
      snapshot.speed,
      snapshot.durationMs,
      sleepTimer.timer.mode,
      muted,
      chapters,
      activeChapterIndex,
      playEpisode,
      playPreviewEpisode,
      togglePlayPause,
      play,
      pause,
      seekTo,
      skipBack,
      skipForward,
      cycleSpeed,
      setSpeed,
      setSleepTimer,
      setSleepTimerEndOfChapter,
      toggleMute,
      prevChapter,
      nextChapter,
      attachVideoSurface,
    ],
  );

  // Publish the live snapshot to the external store after commit so position-only subscribers
  // (`usePlayerLivePositionMs`) re-render without re-rendering every `usePlayerState()` consumer.
  useLayoutEffect(() => {
    snapshotStore.set(snapshot);
  }, [snapshot, snapshotStore]);

  return (
    <PlayerSnapshotStoreContext.Provider value={snapshotStore}>
      <PlayerStateContext.Provider value={stateValue}>
        <PlayerContext.Provider value={value}>{children}</PlayerContext.Provider>
      </PlayerStateContext.Provider>
    </PlayerSnapshotStoreContext.Provider>
  );
}

export function usePlayer(): PlayerContextValue {
  const ctx = useContext(PlayerContext);
  if (!ctx) {
    throw new Error('usePlayer() called outside <PlayerProvider>');
  }
  return ctx;
}

/**
 * Low-frequency player state + actions. Does NOT update on playback `positionMs` ticks — use it
 * in screens, lists and rows. Player chrome that renders the live position uses {@link usePlayer}.
 */
export function usePlayerState(): PlayerStateValue {
  const ctx = useContext(PlayerStateContext);
  if (!ctx) {
    throw new Error('usePlayerState() called outside <PlayerProvider>');
  }
  return ctx;
}

/** Like {@link usePlayerState}, but `null` outside `<PlayerProvider>` (shared hooks). */
export function useOptionalPlayerState(): PlayerStateValue | null {
  return useContext(PlayerStateContext);
}

const NO_POSITION_SUBSCRIBE = () => () => undefined;
const NO_POSITION = () => undefined;

/**
 * Live playback `positionMs` while `enabled` (pass `isCurrent` for the row showing the current
 * episode), otherwise `undefined`. When `episodeKey` is given, ignores snapshots belonging to a
 * different episode (e.g. while `engine.load()` is still switching tracks).
 */
export function usePlayerLivePositionMs(
  enabled: boolean,
  episodeKey?: string,
): number | undefined {
  const store = useContext(PlayerSnapshotStoreContext);
  const getSnapshot = useCallback(() => {
    if (!store || !enabled) return undefined;
    const snap = store.get();
    if (episodeKey !== undefined && snap.episodeKey !== episodeKey) return undefined;
    return snap.positionMs;
  }, [store, enabled, episodeKey]);
  return useSyncExternalStore(
    store && enabled ? store.subscribe : NO_POSITION_SUBSCRIBE,
    store && enabled ? getSnapshot : NO_POSITION,
    store && enabled ? getSnapshot : NO_POSITION,
  );
}

function encodeRemainingBucket(
  positionMs: number,
  durationMs: number | undefined,
  isPlayed: boolean,
): number {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs <= 0) return 0;
  if (!isPlayed && positionMs > 0 && durationMs > positionMs) {
    return Math.max(1, Math.round((durationMs - positionMs) / 60_000));
  }
  return -Math.max(1, Math.round(durationMs / 60_000));
}

/**
 * Minute-quantized remaining-time bucket for list/queue rows (`0` = unknown duration,
 * `< 0` = full `-minutes`, `> 0` = `+minutes` left). Because `useSyncExternalStore` compares
 * primitive numbers with `Object.is`, **even the currently playing row skips re-rendering** on
 * intra-minute 250 ms / 1 s position ticks while updating immediately on start, seek, or minute
 * rollover.
 */
export function usePlayerLiveRemainingBucket(
  enabled: boolean,
  episodeKey: string,
  fallbackDurationMs: number | undefined,
  savedPositionMs: number,
  isPlayed = false,
): number {
  const store = useContext(PlayerSnapshotStoreContext);
  const getDisabled = useCallback(
    () => encodeRemainingBucket(savedPositionMs, fallbackDurationMs, isPlayed),
    [savedPositionMs, fallbackDurationMs, isPlayed],
  );
  const getSnapshot = useCallback(() => {
    if (!store || !enabled) {
      return encodeRemainingBucket(savedPositionMs, fallbackDurationMs, isPlayed);
    }
    const snap = store.get();
    if (snap.episodeKey !== episodeKey) {
      return encodeRemainingBucket(savedPositionMs, fallbackDurationMs, isPlayed);
    }
    return encodeRemainingBucket(
      snap.positionMs,
      snap.durationMs ?? fallbackDurationMs,
      isPlayed,
    );
  }, [store, enabled, episodeKey, fallbackDurationMs, savedPositionMs, isPlayed]);

  return useSyncExternalStore(
    store && enabled ? store.subscribe : NO_POSITION_SUBSCRIBE,
    store && enabled ? getSnapshot : getDisabled,
    store && enabled ? getSnapshot : getDisabled,
  );
}
