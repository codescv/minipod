/**
 * `NativeAudioEngine`: `PlayerEngine` implementation over `MiniPodPlugin.media`
 * driving Android's Media3 `PlaybackService` (`ARCHITECTURE.md §3.2`, `§3.3`, `§5.1`).
 *
 * - `capabilities = { video: false, background: true, nativeQueue: true }`.
 * - Maps native `media-state`, `media-ended`, `media-error`, `sleep-timer-state`
 *   events into `PlayerEvent`s (`state`, `position`, `ended`, `error`, `sleepTimer`, `nativeAdvanced`).
 * - Triggers `onHiddenFlushNeeded` immediately when playback pauses or ends while
 *   `document.visibilityState === 'hidden'` so `CapacitorPlatformHost` can push
 *   progress inside the service's 15 s `PARTIAL_WAKE_LOCK` window.
 */
import type { PluginListenerHandle } from '@capacitor/core';
import {
  SPEED_MAX,
  SPEED_MIN,
  type EpisodeKey,
  type PlayerEngine,
  type PlayerEngineCapabilities,
  type PlayerEvent,
  type PlayerLoadItem,
  type PlayerSnapshot,
  type QueueItemSource,
  type SleepTimer,
  type SleepTimerState,
  type Unsubscribe,
} from '@minipod/core';
import type {
  MiniPodPlugin,
  NativeMediaEndedPayload,
  NativeMediaErrorPayload,
  NativeMediaStatePayload,
  NativeSleepTimerPayload,
} from '../plugin-types';

export interface NativeAudioEngineOptions {
  readonly plugin: Pick<MiniPodPlugin, 'media' | 'addListener'>;
  readonly isVisible?: () => boolean;
  /** Invoked on native `media-state` / `media-ended` so the host can reconcile journal entries. */
  readonly onNativeActivity?: () => void;
  /** Invoked when pause/ended arrives while `!isVisible()` inside the 15s native wake lock. */
  readonly onHiddenFlushNeeded?: (reason: 'paused' | 'ended') => void;
  /**
   * Classifies an autonomous advance inferred from a native `media-state` (no `media-ended` seen):
   * resolves `true` when the native journal recorded `from` as finished. When provided, the
   * `nativeAdvanced` event of such an inferred advance is emitted once this resolves, flagged
   * `completed` accordingly, so a background auto-advance whose `media-ended` was missed (or whose
   * newer state raced the foreground journal peek) is never mistaken for a notification "next"
   * skip that defers the finished episode to the queue tail. The engine snapshot / `state` event
   * are never delayed.
   */
  readonly resolveAdvanceCompletion?: (from: EpisodeKey) => Promise<boolean>;
}

function clampSpeed(speed: number): number {
  if (!Number.isFinite(speed)) return 1.0;
  return Math.min(SPEED_MAX, Math.max(SPEED_MIN, Math.round(speed * 100) / 100));
}

function mapSleepTimerPayload(payload: NativeSleepTimerPayload): SleepTimerState {
  let timer: SleepTimer;
  switch (payload.mode) {
    case 'minutes':
      timer = { mode: 'minutes', minutes: payload.minutes ?? 15 };
      break;
    case 'endOfEpisode':
      timer = { mode: 'endOfEpisode' };
      break;
    case 'endOfChapter':
      timer = { mode: 'endOfChapter', chapterEndMs: payload.chapterEndMs ?? 0 };
      break;
    case 'off':
    default:
      timer = { mode: 'off' };
      break;
  }
  return {
    timer,
    ...(payload.remainingMs !== undefined ? { remainingMs: payload.remainingMs } : {}),
  };
}

export class NativeAudioEngine implements PlayerEngine {
  readonly capabilities: PlayerEngineCapabilities = {
    video: false,
    background: true,
    nativeQueue: true,
  };

  private readonly plugin: Pick<MiniPodPlugin, 'media' | 'addListener'>;
  private readonly isVisible: () => boolean;
  private readonly onNativeActivity?: () => void;
  private readonly onHiddenFlushNeeded?: (reason: 'paused' | 'ended') => void;
  private readonly resolveAdvanceCompletion?: (from: EpisodeKey) => Promise<boolean>;
  /** Serializes deferred `nativeAdvanced` emissions (see `resolveAdvanceCompletion`) in order. */
  private advanceChain: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<(event: PlayerEvent) => void>();
  private readonly handles: PluginListenerHandle[] = [];

  private snapshot: PlayerSnapshot = {
    playing: false,
    buffering: false,
    positionMs: 0,
    speed: 1.0,
  };

  private requestedEpisodeKey: EpisodeKey | undefined;
  /**
   * Last item handed to `load()` (kept in sync with the latest known position) so `play()` can
   * transparently reload it when Android stopped/reset `PlaybackService` while paused in the
   * background (e.g. Airplane Mode + downloaded audio).
   */
  private lastLoadedItem: PlayerLoadItem | null = null;
  /** Last native queue so autonomous advances keep `lastLoadedItem` accurate. */
  private lastQueueItems: readonly QueueItemSource[] = [];
  private pendingSeek: {
    readonly episodeKey: EpisodeKey | undefined;
    readonly targetMs: number;
    readonly expiresAt: number;
  } | null = null;
  private disposed = false;
  /**
   * Episode that just finished natively (`media-ended` without auto-advance). Trailing paused
   * `media-state`s for it are pinned to `positionMs: 0` so they never look like a mid-track pause
   * (which would overwrite PLAYED with IN_PROGRESS). Cleared on load/play/seek/stop or when the
   * native player reports playing / a different episode.
   */
  private completedEpisodeKey: EpisodeKey | null = null;
  /**
   * Monotonic counter of episode-changing commands (`load` / `reloadAndPlay` / `stop`). Async
   * results (`media.load()` return payloads, `getState()` reads, `play()` fallbacks) captured under an
   * older value were superseded by a newer command and must not be applied.
   */
  private opSeq = 0;
  /**
   * Episode-changing command still in flight on the native side. While set, native `media-state`
   * events still describing the previous episode (the synchronous `stop()` teardown emissions of
   * older `PlaybackService` builds, or an in-flight 1 s tick) are stale: applying them would be
   * misread as an autonomous advance and emit bogus `nativeAdvanced` events (v0.1.41: a
   * swipe-removed loaded episode jumped to the end of the queue).
   */
  private pendingOp:
    | { readonly kind: 'stop'; readonly seq: number }
    | { readonly kind: 'load'; readonly seq: number; readonly episodeKey: EpisodeKey }
    | null = null;
  /**
   * Native engine instance (`sessionId`) and highest `stateSeq` of the last applied native state
   * payload. A payload of the same session with a lower `stateSeq` is a stale backlog entry (e.g.
   * background `media-state(A)` evaluations draining after the foreground `getState()` already
   * returned the auto-advanced `B`) and is dropped. Payloads without these fields (older natives,
   * saved idle states, test mocks) are always accepted.
   */
  private lastNativeSessionId: string | undefined;
  private lastNativeStateSeq: number | undefined;

  constructor(options: NativeAudioEngineOptions) {
    this.plugin = options.plugin;
    this.isVisible =
      options.isVisible ??
      (() => (typeof document === 'undefined' ? true : document.visibilityState === 'visible'));
    if (options.onNativeActivity !== undefined) {
      this.onNativeActivity = options.onNativeActivity;
    }
    if (options.onHiddenFlushNeeded !== undefined) {
      this.onHiddenFlushNeeded = options.onHiddenFlushNeeded;
    }
    if (options.resolveAdvanceCompletion !== undefined) {
      this.resolveAdvanceCompletion = options.resolveAdvanceCompletion;
    }

    void this.attachListeners();
  }

  private async attachListeners(): Promise<void> {
    const hState = await this.plugin.addListener('media-state', (p) => this.handleNativeState(p));
    const hEnded = await this.plugin.addListener('media-ended', (p) => this.handleNativeEnded(p));
    const hError = await this.plugin.addListener('media-error', (p) => this.handleNativeError(p));
    const hSleep = await this.plugin.addListener('sleep-timer-state', (p) =>
      this.handleNativeSleepTimer(p),
    );

    if (this.disposed) {
      await Promise.all([hState.remove(), hEnded.remove(), hError.remove(), hSleep.remove()]);
      return;
    }
    this.handles.push(hState, hEnded, hError, hSleep);

    try {
      const seq = this.opSeq;
      const initial = await this.plugin.media.getState();
      if (
        !this.disposed &&
        initial.episodeKey &&
        this.opSeq === seq &&
        this.pendingOp === null &&
        this.acceptNativeSeq(initial)
      ) {
        this.requestedEpisodeKey = initial.episodeKey;
        this.applySnapshotFromPayload(initial, false);
        // Publish the adopted native state (bc737679): subscribers (usePlayer) mounted before this
        // async read resolved. Without it a paused episode never hydrates the MiniPlayer, and live
        // playback resumed headless (headset / Bluetooth) stays shown as paused, because every
        // later 1 s tick is then "unchanged" and only emits `position`. State only: no `position`
        // event, so nothing is re-saved at boot.
        this.emit({ type: 'state', snapshot: this.snapshot });
      }
    } catch {
      // Service may not be running yet; ignore.
    }
  }

  private emit(event: PlayerEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  /**
   * Whether a native state payload is current with respect to `sessionId` / `stateSeq` (records it
   * when it is). Equal sequence numbers are accepted: `PlaybackService.loadTrack()` emits the same
   * state object it returns as the `load()` result.
   */
  private acceptNativeSeq(payload: NativeMediaStatePayload): boolean {
    const sessionId = payload.sessionId;
    const stateSeq = payload.stateSeq;
    if (
      typeof sessionId !== 'string' ||
      sessionId === '' ||
      typeof stateSeq !== 'number' ||
      !Number.isFinite(stateSeq)
    ) {
      return true;
    }
    if (
      sessionId === this.lastNativeSessionId &&
      this.lastNativeStateSeq !== undefined &&
      stateSeq < this.lastNativeStateSeq
    ) {
      return false;
    }
    this.lastNativeSessionId = sessionId;
    this.lastNativeStateSeq = stateSeq;
    return true;
  }

  /**
   * Applies a native state payload. Returns `true` when it is a real state change (episode,
   * play/pause, buffering, speed, duration, seek, autonomous advance) rather than a plain
   * position tick while playing.
   *
   * `completedKeys` (foreground catch-up only): episodes the native journal recorded as finished.
   * An autonomous advance away from one of them is a natural completion whose `media-ended` was
   * missed while the WebView was frozen, so `nativeAdvanced` is flagged `completed: true`.
   */
  private applySnapshotFromPayload(
    payload: NativeMediaStatePayload,
    emitEvents: boolean,
    completedKeys?: ReadonlySet<EpisodeKey>,
  ): boolean {
    const prev = this.snapshot;
    const rawPosMs = Math.max(0, Math.trunc(Number.isFinite(payload.positionMs) ? payload.positionMs : 0));
    const seeked = payload.seeked === true && payload.episodeKey !== undefined;
    let resolvedPosMs = rawPosMs;
    // Note: a native `seeked` echo of an *older* in-app seek (rapid ±skip taps) must not override
    // the newer pending target either, so `seeked` payloads go through the same guard.
    if (this.pendingSeek !== null) {
      if (
        Date.now() >= this.pendingSeek.expiresAt ||
        (payload.episodeKey !== undefined && payload.episodeKey !== this.pendingSeek.episodeKey)
      ) {
        this.pendingSeek = null;
      } else if (Math.abs(rawPosMs - this.pendingSeek.targetMs) <= 2500) {
        this.pendingSeek = null;
        resolvedPosMs = rawPosMs;
      } else {
        resolvedPosMs = this.pendingSeek.targetMs;
      }
    }

    // Transient native idle state (service stopped/restarted while paused in the background, or
    // an empty player): never wipe the known paused episode/position back to 0:00.
    const transientIdle =
      payload.episodeKey === undefined &&
      !payload.playing &&
      rawPosMs === 0 &&
      prev.episodeKey !== undefined;
    const episodeKey: EpisodeKey | undefined = transientIdle
      ? prev.episodeKey
      : payload.episodeKey;
    const durationMs =
      payload.durationMs !== undefined && payload.durationMs > 0
        ? Math.trunc(payload.durationMs)
        : transientIdle
          ? prev.durationMs
          : undefined;

    const next: PlayerSnapshot = {
      playing: payload.playing,
      buffering: payload.buffering,
      positionMs: transientIdle ? prev.positionMs : resolvedPosMs,
      speed: transientIdle ? prev.speed : clampSpeed(payload.speed),
      ...(episodeKey !== undefined ? { episodeKey } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    };

    const autonomousAdvance =
      prev.episodeKey !== undefined &&
      next.episodeKey !== undefined &&
      prev.episodeKey !== next.episodeKey &&
      this.requestedEpisodeKey !== next.episodeKey;

    if (autonomousAdvance) {
      this.requestedEpisodeKey = next.episodeKey;
      this.adoptQueuedItem(next.episodeKey);
    }

    this.snapshot = next;
    this.rememberPosition(next, seeked);

    const stateChanged =
      autonomousAdvance ||
      seeked ||
      prev.episodeKey !== next.episodeKey ||
      prev.playing !== next.playing ||
      prev.buffering !== next.buffering ||
      prev.speed !== next.speed ||
      prev.durationMs !== next.durationMs ||
      (!next.playing && prev.positionMs !== next.positionMs);

    if (!emitEvents) return stateChanged;

    if (autonomousAdvance && prev.episodeKey && next.episodeKey) {
      this.emitInferredAdvance(prev.episodeKey, next.episodeKey, completedKeys);
    }

    if (stateChanged) {
      this.emit(seeked ? { type: 'state', snapshot: next, seeked: true } : { type: 'state', snapshot: next });
    }

    if (next.episodeKey && (next.playing || prev.positionMs !== next.positionMs)) {
      this.emit({
        type: 'position',
        episodeKey: next.episodeKey,
        positionMs: next.positionMs,
        ...(next.durationMs !== undefined ? { durationMs: next.durationMs } : {}),
      });
    }

    // Immediate hidden flush when playback pauses with the screen off (`ARCHITECTURE.md §3.3`)
    if (prev.playing && !next.playing && !this.isVisible()) {
      this.onHiddenFlushNeeded?.('paused');
    }
    return stateChanged;
  }

  /**
   * Emits `nativeAdvanced` for an advance inferred from a native state payload: synchronously when
   * the caller already knows the completed episodes (or no classifier is configured), otherwise
   * once `resolveAdvanceCompletion` classified it (in order, dropped when a newer episode-changing
   * command superseded it meanwhile).
   */
  private emitInferredAdvance(
    from: EpisodeKey,
    to: EpisodeKey,
    completedKeys: ReadonlySet<EpisodeKey> | undefined,
  ): void {
    const emitAdvance = (completed: boolean): void => {
      this.emit(
        completed
          ? { type: 'nativeAdvanced', from, to, completed: true }
          : { type: 'nativeAdvanced', from, to },
      );
    };
    if (completedKeys?.has(from) === true) {
      emitAdvance(true);
      return;
    }
    const resolve = this.resolveAdvanceCompletion;
    if (completedKeys !== undefined || resolve === undefined) {
      emitAdvance(false);
      return;
    }
    const seq = this.opSeq;
    this.advanceChain = this.advanceChain
      .then(async () => {
        let completed = false;
        try {
          completed = await resolve(from);
        } catch {
          completed = false;
        }
        if (this.disposed || this.opSeq !== seq) return;
        emitAdvance(completed);
      })
      .catch(() => undefined);
  }

  /**
   * Keeps `lastLoadedItem.startMs` at the latest known position of that episode. A `0` is only
   * adopted for an explicit seek (e.g. lock-screen Rewind -10 s from 0:06), never for a transient
   * idle/reset state.
   */
  private rememberPosition(snap: PlayerSnapshot, seeked = false): void {
    const item = this.lastLoadedItem;
    if (item === null || snap.episodeKey !== item.episodeKey) return;
    if ((snap.positionMs > 0 || seeked) && snap.positionMs !== item.startMs) {
      this.lastLoadedItem = { ...item, startMs: snap.positionMs };
    }
  }

  private adoptQueuedItem(episodeKey: EpisodeKey | undefined): void {
    if (episodeKey === undefined) return;
    if (this.lastLoadedItem?.episodeKey === episodeKey) return;
    const queued = this.lastQueueItems.find((q) => q.episodeKey === episodeKey);
    if (!queued) {
      // Unknown (unqueued) episode: never let a later `play()` after a service reset reload the
      // previous episode instead (`play()` then trusts the native result and the UI reloads).
      this.lastLoadedItem = null;
      return;
    }
    this.lastLoadedItem = {
      episodeKey: queued.episodeKey,
      source: queued.source,
      startMs: queued.startMs,
      speed: this.snapshot.speed,
      metadata: queued.metadata,
      mediaType: this.lastLoadedItem?.mediaType ?? 'AUDIO',
    };
  }

  /**
   * Whether a native `media-state` is stale because an episode-changing command is in flight.
   * Clears a pending `stop` once the native idle (no episode) state arrives.
   */
  private isStaleDuringPendingOp(payload: NativeMediaStatePayload): boolean {
    const op = this.pendingOp;
    if (op === null) return false;
    if (op.kind === 'stop') {
      if (payload.episodeKey !== undefined) return true;
      this.pendingOp = null;
      return false;
    }
    // Pending load: only states of the episode being loaded are current (neither the previous
    // track nor the intermediate idle of a preceding `stop()`).
    return payload.episodeKey !== op.episodeKey;
  }

  private handleNativeState(payload: NativeMediaStatePayload): void {
    if (this.disposed) return;
    if (!this.acceptNativeSeq(payload)) return;
    if (this.isStaleDuringPendingOp(payload)) return;
    let effective = payload;
    const completed = this.completedEpisodeKey;
    if (completed !== null) {
      if (
        payload.playing ||
        (payload.episodeKey !== undefined && payload.episodeKey !== completed) ||
        // Explicit seek on the finished episode (e.g. lock-screen Rewind -10 s re-opens its tail).
        (payload.seeked === true && payload.episodeKey === completed)
      ) {
        this.completedEpisodeKey = null;
      } else if (payload.positionMs !== 0) {
        // Trailing paused state of the finished episode: keep it at 0 (no spurious pause/position).
        effective = { ...payload, positionMs: 0 };
      }
    }
    const stateChanged = this.applySnapshotFromPayload(effective, true);
    // Reconcile the native journal (a `readJournal()` bridge round-trip) only on real state
    // changes — never on the plain 1 s position ticks of foreground playback.
    if (stateChanged || !effective.playing || effective.seeked === true) {
      this.onNativeActivity?.();
    }
  }

  private handleNativeEnded(payload: NativeMediaEndedPayload): void {
    if (this.disposed) return;
    this.onNativeActivity?.();
    // The previous episode finished natively right as the user switched / stopped: the native
    // journal (reconciled via `onNativeActivity`) records the completion, but its auto-advance or
    // `ended` must not clobber the newer in-flight command.
    const op = this.pendingOp;
    if (op !== null && (op.kind === 'stop' || payload.episodeKey !== op.episodeKey)) {
      return;
    }
    this.pendingSeek = null;

    if (payload.autoAdvancedTo) {
      const nextKey = payload.autoAdvancedTo;
      this.requestedEpisodeKey = nextKey;
      this.completedEpisodeKey = null;
      this.adoptQueuedItem(nextKey);
      // The native player already plays `nextKey`: never let `getSnapshot()` (and the UI) linger on
      // the finished episode's key / position / duration until the next native tick, which may
      // only arrive much later while the WebView is throttled in the background.
      const advancedState = this.snapshot.episodeKey !== nextKey;
      if (advancedState) {
        const adopted = this.lastLoadedItem?.episodeKey === nextKey ? this.lastLoadedItem : null;
        const durationMs = adopted?.metadata.durationMs;
        this.snapshot = {
          episodeKey: nextKey,
          playing: this.snapshot.playing,
          buffering: false,
          positionMs: Math.max(0, Math.trunc(adopted?.startMs ?? 0)),
          speed: this.snapshot.speed,
          ...(durationMs !== undefined && durationMs > 0 ? { durationMs } : {}),
        };
      }
      this.emit({
        type: 'nativeAdvanced',
        from: payload.episodeKey,
        to: nextKey,
        completed: true,
      });
      if (advancedState) {
        this.emit({ type: 'state', snapshot: this.snapshot });
      }
    } else {
      this.completedEpisodeKey = payload.episodeKey;
      if (this.lastLoadedItem?.episodeKey === payload.episodeKey) {
        this.lastLoadedItem = { ...this.lastLoadedItem, startMs: 0 };
      }
      if (this.snapshot.episodeKey === payload.episodeKey) {
        this.snapshot = {
          ...this.snapshot,
          playing: false,
          buffering: false,
          positionMs: 0,
        };
        // Publish the stopped snapshot BEFORE `ended` so listeners (usePlayer) already see
        // `playing: false` and never treat the trailing native `media-state` as a pause.
        this.emit({ type: 'state', snapshot: this.snapshot });
      }
      this.emit({ type: 'ended', episodeKey: payload.episodeKey });
    }

    if (!this.isVisible()) {
      this.onHiddenFlushNeeded?.('ended');
    }
  }

  private handleNativeError(payload: NativeMediaErrorPayload): void {
    if (this.disposed) return;
    this.snapshot = {
      ...this.snapshot,
      playing: false,
      buffering: false,
    };
    this.emit({ type: 'state', snapshot: this.snapshot });
    this.emit({
      type: 'error',
      error: payload.error,
      ...(payload.episodeKey !== undefined ? { episodeKey: payload.episodeKey } : {}),
    });
  }

  private handleNativeSleepTimer(payload: NativeSleepTimerPayload): void {
    if (this.disposed) return;
    this.emit({
      type: 'sleepTimer',
      state: mapSleepTimerPayload(payload),
    });
  }

  async load(item: PlayerLoadItem): Promise<void> {
    const speed = clampSpeed(item.speed);
    const startMs = Math.max(0, Math.trunc(item.startMs));
    this.pendingSeek = null;
    this.completedEpisodeKey = null;
    this.requestedEpisodeKey = item.episodeKey;
    this.lastLoadedItem = { ...item, startMs, speed };
    this.snapshot = {
      episodeKey: item.episodeKey,
      playing: false,
      buffering: true,
      positionMs: startMs,
      speed,
      ...(item.metadata.durationMs !== undefined && item.metadata.durationMs > 0
        ? { durationMs: item.metadata.durationMs }
        : {}),
    };
    const seq = this.beginLoadOp(item.episodeKey);
    this.emit({ type: 'state', snapshot: this.snapshot });

    let state: NativeMediaStatePayload;
    try {
      state = await this.plugin.media.load({
        episodeKey: item.episodeKey,
        source: item.source,
        startMs,
        speed,
        metadata: item.metadata,
        playWhenReady: false,
      });
    } finally {
      this.endOp(seq);
    }
    // Superseded by a newer `load()` / `stop()` while in flight: stale result.
    if (this.disposed || this.opSeq !== seq) return;
    if (!this.acceptNativeSeq(state)) return;
    this.applySnapshotFromPayload(state, true);
  }

  private beginLoadOp(episodeKey: EpisodeKey): number {
    const seq = ++this.opSeq;
    this.pendingOp = { kind: 'load', seq, episodeKey };
    return seq;
  }

  private endOp(seq: number): void {
    if (this.pendingOp?.seq === seq) this.pendingOp = null;
  }

  async play(): Promise<void> {
    this.completedEpisodeKey = null;
    const item = this.lastLoadedItem;
    if (item !== null && !this.snapshot.episodeKey) {
      await this.reloadAndPlay(item);
      return;
    }

    const seq = this.opSeq;
    const result = await this.plugin.media.play();
    // A `load()` / `stop()` issued meanwhile owns the state now.
    if (this.disposed || this.opSeq !== seq) return;
    if (item === null) {
      // Episode adopted from native state (WebView reconnect / cold boot), not `load()`ed here:
      // trust the native result instead of assuming playback started, so the caller can reload
      // from storage when the service could not restore the track (bc737679).
      if (result) {
        // A newer native state already arrived (and was applied): the result is stale.
        if (this.acceptNativeSeq(result)) {
          this.applySnapshotFromPayload(result, true);
        }
        return;
      }
    } else {
      let native: NativeMediaStatePayload | null =
        result && this.acceptNativeSeq(result) ? result : null;
      if (native === null) {
        try {
          native = await this.plugin.media.getState();
        } catch {
          native = null;
        }
        if (this.disposed || this.opSeq !== seq) return;
        if (native !== null && !this.acceptNativeSeq(native)) native = null;
      }
      // `PlaybackService` was stopped/reset while paused in the background (nothing loaded, or
      // stuck idle): reload the last item at the paused position instead of staying at 0:00.
      if (
        native &&
        (native.episodeKey === undefined || (!native.playing && !native.buffering))
      ) {
        await this.reloadAndPlay(item);
        return;
      }
    }
    this.snapshot = {
      ...this.snapshot,
      playing: true,
    };
    this.emit({ type: 'state', snapshot: this.snapshot });
  }

  private async reloadAndPlay(item: PlayerLoadItem): Promise<void> {
    const sameEpisode = this.snapshot.episodeKey === item.episodeKey || !this.snapshot.episodeKey;
    const startMs =
      sameEpisode && this.snapshot.positionMs > 0 ? this.snapshot.positionMs : item.startMs;
    const speed = clampSpeed(this.snapshot.speed);
    this.pendingSeek = null;
    this.requestedEpisodeKey = item.episodeKey;
    this.lastLoadedItem = { ...item, startMs, speed };
    const seq = this.beginLoadOp(item.episodeKey);
    let state: NativeMediaStatePayload;
    try {
      state = await this.plugin.media.load({
        episodeKey: item.episodeKey,
        source: item.source,
        startMs,
        speed,
        metadata: item.metadata,
        playWhenReady: true,
      });
    } finally {
      this.endOp(seq);
    }
    if (this.disposed || this.opSeq !== seq) return;
    if (state && this.acceptNativeSeq(state)) {
      this.applySnapshotFromPayload(state, true);
    }
    await this.plugin.media.play();
    if (this.disposed || this.opSeq !== seq) return;
    this.snapshot = {
      ...this.snapshot,
      episodeKey: item.episodeKey,
      playing: true,
      positionMs: this.snapshot.positionMs > 0 ? this.snapshot.positionMs : startMs,
    };
    this.emit({ type: 'state', snapshot: this.snapshot });
  }

  /**
   * Re-reads native `PlaybackService` state (e.g. on app foreground) without ever clobbering a
   * known paused position to 0 when the service reports no loaded episode.
   *
   * `completedKeys`: episodes the native journal recorded as finished (peeked by the host before
   * reconciling it), so a background auto-advance whose `media-ended` was missed is reported as a
   * completed `nativeAdvanced` (never as a notification "next" skip).
   */
  async syncStateFromNative(options?: {
    readonly completedKeys?: ReadonlySet<EpisodeKey>;
  }): Promise<PlayerSnapshot> {
    try {
      const seq = this.opSeq;
      const state = await this.plugin.media.getState();
      // Never let a foreground re-read clobber an in-flight / newer `load()` or `stop()`.
      if (
        !this.disposed &&
        state &&
        this.opSeq === seq &&
        this.pendingOp === null &&
        this.acceptNativeSeq(state)
      ) {
        if (state.episodeKey !== undefined && this.requestedEpisodeKey === undefined) {
          this.requestedEpisodeKey = state.episodeKey;
        }
        if (
          state.episodeKey !== undefined &&
          this.completedEpisodeKey !== null &&
          state.episodeKey !== this.completedEpisodeKey
        ) {
          this.completedEpisodeKey = null;
        }
        this.applySnapshotFromPayload(state, true, options?.completedKeys);
      }
    } catch {
      // Service not reachable; keep current snapshot.
    }
    return this.snapshot;
  }

  pause(): void {
    this.snapshot = {
      ...this.snapshot,
      playing: false,
    };
    this.emit({ type: 'state', snapshot: this.snapshot });
    void this.plugin.media.pause().catch(() => undefined);
  }

  stop(): void {
    this.pendingSeek = null;
    this.completedEpisodeKey = null;
    this.requestedEpisodeKey = undefined;
    this.lastLoadedItem = null;
    this.snapshot = {
      playing: false,
      buffering: false,
      positionMs: 0,
      speed: this.snapshot.speed,
    };
    const seq = ++this.opSeq;
    this.pendingOp = { kind: 'stop', seq };
    this.emit({ type: 'state', snapshot: this.snapshot });
    void this.plugin.media
      .stop()
      .catch(() => undefined)
      .then(() => this.endOp(seq));
  }

  seekTo(ms: number): void {
    const clamped = Math.max(
      0,
      this.snapshot.durationMs !== undefined && this.snapshot.durationMs > 0
        ? Math.min(Math.floor(ms), this.snapshot.durationMs)
        : Math.floor(ms),
    );
    this.completedEpisodeKey = null;
    this.pendingSeek = {
      episodeKey: this.snapshot.episodeKey,
      targetMs: clamped,
      expiresAt: Date.now() + 1500,
    };
    this.snapshot = {
      ...this.snapshot,
      positionMs: clamped,
    };
    this.emit({ type: 'state', snapshot: this.snapshot });
    if (this.snapshot.episodeKey) {
      this.emit({
        type: 'position',
        episodeKey: this.snapshot.episodeKey,
        positionMs: clamped,
        ...(this.snapshot.durationMs !== undefined ? { durationMs: this.snapshot.durationMs } : {}),
      });
    }
    void this.plugin.media.seekTo({ positionMs: clamped }).catch(() => undefined);
  }

  skip(deltaMs: number): void {
    this.seekTo(this.snapshot.positionMs + deltaMs);
  }

  setSpeed(speed: number): void {
    const clamped = clampSpeed(speed);
    this.snapshot = {
      ...this.snapshot,
      speed: clamped,
    };
    this.emit({ type: 'state', snapshot: this.snapshot });
    void this.plugin.media.setSpeed({ speed: clamped }).catch(() => undefined);
  }

  setSleepTimer(timer: SleepTimer): void {
    void this.plugin.media.setSleepTimer(timer).catch(() => undefined);
    this.emit({
      type: 'sleepTimer',
      state: {
        timer,
        ...(timer.mode === 'minutes' ? { remainingMs: timer.minutes * 60_000 } : {}),
      },
    });
  }

  setQueue(items: readonly QueueItemSource[]): void {
    this.lastQueueItems = items;
    void this.plugin.media
      .setQueue({
        items: items.map((item) => ({
          episodeKey: item.episodeKey,
          source: item.source,
          startMs: Math.max(0, Math.trunc(item.startMs)),
          metadata: item.metadata,
        })),
      })
      .catch(() => undefined);
  }

  getSnapshot(): PlayerSnapshot {
    return this.snapshot;
  }

  subscribe(listener: (event: PlayerEvent) => void): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    const toRemove = this.handles.splice(0, this.handles.length);
    for (const h of toRemove) {
      void h.remove().catch(() => undefined);
    }
  }
}
