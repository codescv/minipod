import { describe, expect, it, vi } from 'vitest';
import type { PlayerEvent } from '@minipod/core';
import { NativeAudioEngine } from './NativeAudioEngine';
import type { MiniPodEventMap, MiniPodPlugin } from '../plugin-types';

function createMockMediaHarness() {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const emitNative = <K extends keyof MiniPodEventMap>(event: K, payload: MiniPodEventMap[K]) => {
    for (const cb of listeners.get(event) ?? []) {
      cb(payload);
    }
  };

  const media: MiniPodPlugin['media'] = {
    load: vi.fn(async (p) => ({
      episodeKey: p.episodeKey,
      playing: false,
      buffering: false,
      positionMs: p.startMs,
      durationMs: p.metadata.durationMs ?? 60_000,
      speed: p.speed,
    })),
    setQueue: vi.fn(async () => undefined),
    play: vi.fn(async () => undefined),
    pause: vi.fn(async () => undefined),
    seekTo: vi.fn(async () => undefined),
    setSpeed: vi.fn(async () => undefined),
    setSleepTimer: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    getState: vi.fn(async () => ({
      playing: false,
      buffering: false,
      positionMs: 0,
      speed: 1,
    })),
    readJournal: vi.fn(async () => ({ completed: [] })),
    clearJournal: vi.fn(async () => undefined),
    ackFlush: vi.fn(async () => undefined),
  };

  const addListener: MiniPodPlugin['addListener'] = vi.fn(async (eventName, cb) => {
    let set = listeners.get(eventName);
    if (!set) {
      set = new Set();
      listeners.set(eventName, set);
    }
    const fn = cb as (payload: unknown) => void;
    set.add(fn);
    return {
      remove: async () => {
        set?.delete(fn);
      },
    };
  });

  return { plugin: { media, addListener }, emitNative, media };
}

describe('NativeAudioEngine', () => {
  it('maps native playback state, emits nativeAdvanced on autonomous track transition, and triggers hidden flush', async () => {
    const { plugin, emitNative, media } = createMockMediaHarness();
    let visible = true;
    const hiddenFlushes: Array<'paused' | 'ended'> = [];

    const engine = new NativeAudioEngine({
      plugin,
      isVisible: () => visible,
      onHiddenFlushNeeded: (reason) => hiddenFlushes.push(reason),
    });

    // Wait for async listener registration
    await new Promise((r) => setTimeout(r, 0));

    const events: PlayerEvent[] = [];
    engine.subscribe((e) => events.push(e));

    await engine.load({
      episodeKey: 'e_track1',
      source: { kind: 'url', url: 'https://example.com/1.mp3' },
      startMs: 5_000,
      speed: 1.25,
      metadata: { title: 'Track 1', durationMs: 120_000 },
      mediaType: 'AUDIO',
    });
    expect(media.load).toHaveBeenCalledOnce();

    await engine.play();
    emitNative('media-state', {
      episodeKey: 'e_track1',
      playing: true,
      buffering: false,
      positionMs: 6_000,
      durationMs: 120_000,
      speed: 1.25,
    });

    // Autonomous native transition from `e_track1` -> `e_track2` while screen is off
    visible = false;
    emitNative('media-state', {
      episodeKey: 'e_track2',
      playing: true,
      buffering: false,
      positionMs: 0,
      durationMs: 90_000,
      speed: 1.25,
    });

    expect(events).toContainEqual({
      type: 'nativeAdvanced',
      from: 'e_track1',
      to: 'e_track2',
    });

    // Earbud pause while hidden -> triggers immediate hidden flush!
    emitNative('media-state', {
      episodeKey: 'e_track2',
      playing: false,
      buffering: false,
      positionMs: 14_000,
      durationMs: 90_000,
      speed: 1.25,
    });

    expect(hiddenFlushes).toEqual(['paused']);

    // Sleep timer state event mapping
    emitNative('sleep-timer-state', {
      mode: 'minutes',
      minutes: 15,
      remainingMs: 42_000,
    });
    expect(events).toContainEqual({
      type: 'sleepTimer',
      state: {
        timer: { mode: 'minutes', minutes: 15 },
        remainingMs: 42_000,
      },
    });

    engine.dispose();
  });

  it('guards pending seekTo position against in-flight pre-seek media-state ticks until native player settles', async () => {
    const { plugin, emitNative, media } = createMockMediaHarness();
    const engine = new NativeAudioEngine({ plugin });
    await new Promise((r) => setTimeout(r, 0));

    const events: PlayerEvent[] = [];
    engine.subscribe((e) => events.push(e));

    await engine.load({
      episodeKey: 'e_seek_ep',
      source: { kind: 'url', url: 'https://example.com/ep.mp3' },
      startMs: 10_000,
      speed: 1.0,
      metadata: { title: 'Seek Episode', durationMs: 300_000 },
      mediaType: 'AUDIO',
    });
    await engine.play();
    emitNative('media-state', {
      episodeKey: 'e_seek_ep',
      playing: true,
      buffering: false,
      positionMs: 10_000,
      durationMs: 300_000,
      speed: 1.0,
    });
    expect(engine.getSnapshot().positionMs).toBe(10_000);

    // User seeks to 120_000ms (2:00)
    engine.seekTo(120_000);
    expect(media.seekTo).toHaveBeenCalledWith({ positionMs: 120_000 });
    expect(engine.getSnapshot().positionMs).toBe(120_000);

    // An in-flight pre-seek `media-state` tick arrives right before native `seekToMs` executes
    emitNative('media-state', {
      episodeKey: 'e_seek_ep',
      playing: true,
      buffering: true,
      positionMs: 10_000,
      durationMs: 300_000,
      speed: 1.0,
    });
    // `positionMs` MUST remain pinned at `120_000` instead of snapping backward to `10_000`!
    expect(engine.getSnapshot().positionMs).toBe(120_000);

    // Post-seek `media-state` arrives once ExoPlayer reaches the target position
    emitNative('media-state', {
      episodeKey: 'e_seek_ep',
      playing: true,
      buffering: false,
      positionMs: 120_200,
      durationMs: 300_000,
      speed: 1.0,
    });
    expect(engine.getSnapshot().positionMs).toBe(120_200);

    // Subsequent 1s playback ticks continue updating `positionMs` normally
    emitNative('media-state', {
      episodeKey: 'e_seek_ep',
      playing: true,
      buffering: false,
      positionMs: 121_200,
      durationMs: 300_000,
      speed: 1.0,
    });
    expect(engine.getSnapshot().positionMs).toBe(121_200);

    engine.dispose();
  });
  it('publishes a stopped state (pos 0) BEFORE `ended` and pins trailing paused media-state of the finished episode to 0 (b1d6d66b)', async () => {
    const { plugin, emitNative } = createMockMediaHarness();
    const engine = new NativeAudioEngine({ plugin, isVisible: () => true });
    await new Promise((r) => setTimeout(r, 0));
    const events: PlayerEvent[] = [];
    engine.subscribe((ev) => events.push(ev));

    await engine.load({
      episodeKey: 'e_done',
      source: { kind: 'url', url: 'https://example.com/done.mp3' },
      startMs: 0,
      speed: 1.0,
      metadata: { title: 'Done', durationMs: 1_800_000 },
      mediaType: 'AUDIO',
    });
    await engine.play();
    emitNative('media-state', {
      episodeKey: 'e_done',
      playing: true,
      buffering: false,
      positionMs: 1_700_000,
      durationMs: 1_800_000,
      speed: 1.0,
    });
    events.length = 0;

    emitNative('media-ended', { episodeKey: 'e_done' });
    expect(events.map((e) => e.type)).toEqual(['state', 'ended']);
    expect(events[0]).toMatchObject({
      type: 'state',
      snapshot: { episodeKey: 'e_done', playing: false, buffering: false, positionMs: 0 },
    });

    // Trailing `emitCurrentState()` from PlaybackService (old builds report the end position,
    // ~100 s before the RSS-declared duration): no pause-looking state/position events.
    events.length = 0;
    emitNative('media-state', {
      episodeKey: 'e_done',
      playing: false,
      buffering: false,
      positionMs: 1_700_500,
      durationMs: 1_800_000,
      speed: 1.0,
    });
    expect(events).toEqual([]);
    expect(engine.getSnapshot()).toMatchObject({ episodeKey: 'e_done', playing: false, positionMs: 0 });

    // A deliberate seek on the finished episode is honored again.
    engine.seekTo(60_000);
    emitNative('media-state', {
      episodeKey: 'e_done',
      playing: false,
      buffering: false,
      positionMs: 60_000,
      durationMs: 1_800_000,
      speed: 1.0,
    });
    expect(engine.getSnapshot().positionMs).toBe(60_000);

    engine.dispose();
  });

  it('flags media-ended auto-advance as a completed nativeAdvanced', async () => {
    const { plugin, emitNative } = createMockMediaHarness();
    const engine = new NativeAudioEngine({ plugin, isVisible: () => true });
    await new Promise((r) => setTimeout(r, 0));
    const events: PlayerEvent[] = [];
    engine.subscribe((ev) => events.push(ev));
    emitNative('media-ended', { episodeKey: 'e_a', autoAdvancedTo: 'e_b' });
    expect(events).toContainEqual({ type: 'nativeAdvanced', from: 'e_a', to: 'e_b', completed: true });
    engine.dispose();
  });

  describe('lock-screen Rewind -10 s / Fast-forward +30 s (media-state `seeked`)', () => {
    async function pausedAt6s() {
      const harness = createMockMediaHarness();
      const engine = new NativeAudioEngine({ plugin: harness.plugin, isVisible: () => true });
      await new Promise((r) => setTimeout(r, 0));
      await engine.load({
        episodeKey: 'e_lock',
        source: { kind: 'file', path: '/downloads/e_lock.mp3' },
        startMs: 6_000,
        speed: 1.0,
        metadata: { title: 'Lock', durationMs: 600_000 },
        mediaType: 'AUDIO',
      });
      const events: PlayerEvent[] = [];
      engine.subscribe((ev) => events.push(ev));
      return { ...harness, engine, events };
    }

    it('emits a `seeked` state for a paused lock-screen rewind to 0:00 and adopts 0 as resume point', async () => {
      const { engine, events, emitNative, media } = await pausedAt6s();

      emitNative('media-state', {
        episodeKey: 'e_lock',
        playing: false,
        buffering: false,
        positionMs: 0,
        durationMs: 600_000,
        speed: 1.0,
        seeked: true,
      });

      expect(events[0]).toEqual({
        type: 'state',
        seeked: true,
        snapshot: expect.objectContaining({ episodeKey: 'e_lock', playing: false, positionMs: 0 }),
      });
      expect(events).toContainEqual(expect.objectContaining({ type: 'position', episodeKey: 'e_lock', positionMs: 0 }));
      expect(engine.getSnapshot().positionMs).toBe(0);

      // Android later stops the paused service; Play reloads from the rewound 0:00, not 0:06.
      emitNative('media-state', { playing: false, buffering: false, positionMs: 0, speed: 1.0 });
      vi.mocked(media.load).mockClear();
      vi.mocked(media.play).mockResolvedValueOnce(undefined);
      vi.mocked(media.getState).mockResolvedValueOnce({ playing: false, buffering: false, positionMs: 0, speed: 1 });
      await engine.play();
      expect(media.load).toHaveBeenCalledWith(expect.objectContaining({ episodeKey: 'e_lock', startMs: 0 }));
      engine.dispose();
    });

    it('keeps the transient idle-0 protection for payloads without `seeked`', async () => {
      const { engine, events, emitNative } = await pausedAt6s();

      emitNative('media-state', { playing: false, buffering: false, positionMs: 0, speed: 1.0 });

      expect(engine.getSnapshot()).toMatchObject({ episodeKey: 'e_lock', positionMs: 6_000 });
      expect(events.some((e) => e.type === 'state' && e.seeked === true)).toBe(false);
      engine.dispose();
    });

    it('emits a `seeked` state for a lock-screen +30 s while playing (position-only change)', async () => {
      const { engine, events, emitNative } = await pausedAt6s();
      await engine.play();
      emitNative('media-state', {
        episodeKey: 'e_lock', playing: true, buffering: false, positionMs: 7_000, durationMs: 600_000, speed: 1.0,
      });
      events.length = 0;

      emitNative('media-state', {
        episodeKey: 'e_lock', playing: true, buffering: false, positionMs: 37_000, durationMs: 600_000, speed: 1.0, seeked: true,
      });

      expect(events.map((e) => e.type)).toEqual(['state', 'position']);
      expect(events[0]).toMatchObject({ type: 'state', seeked: true, snapshot: { positionMs: 37_000, playing: true } });
      // A regular tick with the same values does not re-emit `state`.
      events.length = 0;
      emitNative('media-state', {
        episodeKey: 'e_lock', playing: true, buffering: false, positionMs: 38_000, durationMs: 600_000, speed: 1.0,
      });
      expect(events.map((e) => e.type)).toEqual(['position']);
      expect(engine.getSnapshot().positionMs).toBe(38_000);
      engine.dispose();
    });

    it('a stale native `seeked` echo of an older in-app skip does not override the newer pending target', async () => {
      const { engine, emitNative } = await pausedAt6s();
      engine.skip(30_000); // 0:36
      engine.skip(30_000); // 1:06 (pending)

      emitNative('media-state', {
        episodeKey: 'e_lock', playing: false, buffering: false, positionMs: 36_000, durationMs: 600_000, speed: 1.0, seeked: true,
      });
      expect(engine.getSnapshot().positionMs).toBe(66_000);

      emitNative('media-state', {
        episodeKey: 'e_lock', playing: false, buffering: false, positionMs: 66_000, durationMs: 600_000, speed: 1.0, seeked: true,
      });
      expect(engine.getSnapshot().positionMs).toBe(66_000);
      engine.dispose();
    });

    it('foreground syncStateFromNative() honors a `seeked` 0:00 reported by mediaGetState', async () => {
      const { engine, events, media } = await pausedAt6s();
      vi.mocked(media.getState).mockResolvedValueOnce({
        episodeKey: 'e_lock',
        playing: false,
        buffering: false,
        positionMs: 0,
        durationMs: 600_000,
        speed: 1,
        seeked: true,
      });

      const snap = await engine.syncStateFromNative();

      expect(snap).toMatchObject({ episodeKey: 'e_lock', positionMs: 0 });
      expect(events).toContainEqual(expect.objectContaining({ type: 'state', seeked: true }));
      engine.dispose();
    });

    it('an explicit lock-screen rewind re-opens a finished episode instead of pinning it to 0', async () => {
      const { engine, emitNative } = await pausedAt6s();
      emitNative('media-ended', { episodeKey: 'e_lock' });
      expect(engine.getSnapshot().positionMs).toBe(0);

      emitNative('media-state', {
        episodeKey: 'e_lock', playing: false, buffering: false, positionMs: 590_000, durationMs: 600_000, speed: 1.0, seeked: true,
      });
      expect(engine.getSnapshot().positionMs).toBe(590_000);
      engine.dispose();
    });
  });

  describe('cold WebView reconnect after headless headset resume (bc737679)', () => {
    it('publishes the adopted live playing state so subscribers do not stay on "paused"', async () => {
      const { plugin, emitNative, media } = createMockMediaHarness();
      vi.mocked(media.getState).mockResolvedValue({
        episodeKey: 'e_live',
        playing: true,
        buffering: false,
        positionMs: 754_000,
        durationMs: 1_800_000,
        speed: 1.5,
      });
      const engine = new NativeAudioEngine({ plugin, isVisible: () => true });
      // usePlayer subscribes right away, before the async `getState()` resolved.
      const events: PlayerEvent[] = [];
      engine.subscribe((e) => events.push(e));
      await new Promise((r) => setTimeout(r, 0));

      const states = events.filter((e) => e.type === 'state');
      expect(states).toHaveLength(1);
      expect(states[0]).toMatchObject({
        type: 'state',
        snapshot: { episodeKey: 'e_live', playing: true, positionMs: 754_000, speed: 1.5 },
      });
      // No progress `position` re-save at boot; no stop / reload / speed change of live audio.
      expect(events.some((e) => e.type === 'position')).toBe(false);
      expect(media.load).not.toHaveBeenCalled();
      expect(media.stop).not.toHaveBeenCalled();
      expect(media.setSpeed).not.toHaveBeenCalled();
      expect(media.play).not.toHaveBeenCalled();

      // The next native tick only advances the position.
      emitNative('media-state', {
        episodeKey: 'e_live',
        playing: true,
        buffering: false,
        positionMs: 755_000,
        durationMs: 1_800_000,
        speed: 1.5,
      });
      expect(engine.getSnapshot()).toMatchObject({ playing: true, positionMs: 755_000 });
      engine.dispose();
    });

    it('publishes an adopted paused episode (saved idle state) so the MiniPlayer hydrates', async () => {
      const { plugin, media } = createMockMediaHarness();
      vi.mocked(media.getState).mockResolvedValue({
        episodeKey: 'e_paused',
        playing: false,
        buffering: false,
        positionMs: 42_000,
        speed: 1,
      });
      const engine = new NativeAudioEngine({ plugin, isVisible: () => true });
      const events: PlayerEvent[] = [];
      engine.subscribe((e) => events.push(e));
      await new Promise((r) => setTimeout(r, 0));

      expect(events).toEqual([
        { type: 'state', snapshot: expect.objectContaining({ episodeKey: 'e_paused', playing: false, positionMs: 42_000 }) },
      ]);
      engine.dispose();
    });

    it('emits nothing when native has no episode', async () => {
      const { plugin } = createMockMediaHarness();
      const engine = new NativeAudioEngine({ plugin, isVisible: () => true });
      const events: PlayerEvent[] = [];
      engine.subscribe((e) => events.push(e));
      await new Promise((r) => setTimeout(r, 0));
      expect(events).toEqual([]);
      engine.dispose();
    });

    it('play() on an adopted (not load()ed) episode trusts the native result instead of forcing playing', async () => {
      const { plugin, media } = createMockMediaHarness();
      vi.mocked(media.getState).mockResolvedValue({
        episodeKey: 'e_paused',
        playing: false,
        buffering: false,
        positionMs: 42_000,
        speed: 1,
      });
      const engine = new NativeAudioEngine({ plugin, isVisible: () => true });
      await new Promise((r) => setTimeout(r, 0));

      // Service could not restore the track (e.g. downloaded file gone): nothing playing.
      vi.mocked(media.play).mockResolvedValueOnce({ playing: false, buffering: false, positionMs: 0, speed: 1 });
      await engine.play();
      expect(engine.getSnapshot()).toMatchObject({ episodeKey: 'e_paused', playing: false, buffering: false, positionMs: 42_000 });

      // Restored and buffering: reflected as such (usePlayer will not reload).
      vi.mocked(media.play).mockResolvedValueOnce({
        episodeKey: 'e_paused',
        playing: false,
        buffering: true,
        positionMs: 42_000,
        speed: 1,
      });
      await engine.play();
      expect(engine.getSnapshot()).toMatchObject({ episodeKey: 'e_paused', buffering: true });
      expect(media.load).not.toHaveBeenCalled();
      engine.dispose();
    });
  });

  describe('stale native states while stop()/load() are in flight (v0.1.41 swipe-removed episode moved to queue end)', () => {
    function item(key: string, durationMs = 600_000) {
      return {
        episodeKey: key,
        source: { kind: 'file' as const, path: `/downloads/${key}.mp3` },
        startMs: 0,
        speed: 1,
        metadata: { title: key, durationMs },
        mediaType: 'AUDIO' as const,
      };
    }
    function deferred<T>() {
      let resolve!: (v: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    }
    const stateOf = (key: string, extra: Partial<{ playing: boolean; positionMs: number }> = {}) => ({
      episodeKey: key,
      playing: false,
      buffering: false,
      positionMs: 42_000,
      durationMs: 600_000,
      speed: 1,
      ...extra,
    });
    const requestedKey = (engine: NativeAudioEngine) =>
      (engine as unknown as { requestedEpisodeKey?: string }).requestedEpisodeKey;

    async function loadedPaused(key: string) {
      const harness = createMockMediaHarness();
      const engine = new NativeAudioEngine({ plugin: harness.plugin, isVisible: () => true });
      await new Promise((r) => setTimeout(r, 0));
      await engine.load(item(key));
      emitState(harness, stateOf(key));
      const events: PlayerEvent[] = [];
      engine.subscribe((ev) => events.push(ev));
      return { ...harness, engine, events };
    }
    function emitState(h: ReturnType<typeof createMockMediaHarness>, s: ReturnType<typeof stateOf>) {
      h.emitNative('media-state', s);
    }

    it('stop() then immediate load(B): a stale media-state(A) during load(B) emits no nativeAdvanced', async () => {
      const h = await loadedPaused('e_A');
      const stopDone = deferred<undefined>();
      vi.mocked(h.media.stop).mockReturnValueOnce(stopDone.promise);
      const loadDone = deferred<Awaited<ReturnType<typeof h.media.load>>>();
      vi.mocked(h.media.load).mockReturnValueOnce(loadDone.promise);

      h.engine.stop();
      const loading = h.engine.load(item('e_B'));
      // Old `PlaybackService.stopPlayback()`: `player.stop()` emitted A before clearing it, then idle.
      emitState(h, stateOf('e_A'));
      h.emitNative('media-state', { playing: false, buffering: false, positionMs: 0, speed: 1 });
      stopDone.resolve(undefined);
      emitState(h, stateOf('e_A', { positionMs: 43_000 })); // late in-flight tick of A
      emitState(h, stateOf('e_B', { positionMs: 0 }));
      loadDone.resolve(stateOf('e_B', { positionMs: 0 }));
      await loading;

      expect(h.events.filter((e) => e.type === 'nativeAdvanced')).toEqual([]);
      expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: 'e_B', playing: false, positionMs: 0 });
      expect(requestedKey(h.engine)).toBe('e_B');
      // No state event ever pointed back at A after the stop.
      expect(
        h.events.some((e) => e.type === 'state' && e.snapshot.episodeKey === 'e_A'),
      ).toBe(false);
      h.engine.dispose();
    });

    it('stop() on a 1-item queue: a stale media-state(A) before media.stop() resolves keeps the engine unloaded', async () => {
      const h = await loadedPaused('e_A');
      const stopDone = deferred<undefined>();
      vi.mocked(h.media.stop).mockReturnValueOnce(stopDone.promise);

      h.engine.stop();
      emitState(h, stateOf('e_A'));
      expect(h.engine.getSnapshot().episodeKey).toBeUndefined();
      stopDone.resolve(undefined);
      await new Promise((r) => setTimeout(r, 0));
      expect(h.engine.getSnapshot().episodeKey).toBeUndefined();
      expect(h.events.filter((e) => e.type === 'nativeAdvanced')).toEqual([]);
      expect(h.events.some((e) => e.type === 'position')).toBe(false);
      h.engine.dispose();
    });

    it('load(B) while A plays: an in-flight 1 s media-state(A) tick before media.load(B) resolves emits no nativeAdvanced', async () => {
      const h = await loadedPaused('e_A');
      emitState(h, stateOf('e_A', { playing: true, positionMs: 50_000 }));
      h.events.length = 0;
      const loadDone = deferred<Awaited<ReturnType<typeof h.media.load>>>();
      vi.mocked(h.media.load).mockReturnValueOnce(loadDone.promise);

      const loading = h.engine.load(item('e_B'));
      emitState(h, stateOf('e_A', { playing: true, positionMs: 51_000 }));
      loadDone.resolve(stateOf('e_B', { positionMs: 0 }));
      await loading;

      expect(h.events.filter((e) => e.type === 'nativeAdvanced')).toEqual([]);
      expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: 'e_B', playing: false });
      expect(requestedKey(h.engine)).toBe('e_B');

      // A genuine autonomous advance afterwards (nothing in flight) is still reported.
      emitState(h, stateOf('e_C', { playing: true, positionMs: 0 }));
      expect(h.events).toContainEqual({ type: 'nativeAdvanced', from: 'e_B', to: 'e_C' });
      h.engine.dispose();
    });

    it('a rapid load(B) superseded by load(C): the stale load(B) resolution is ignored', async () => {
      const h = await loadedPaused('e_A');
      const loadB = deferred<Awaited<ReturnType<typeof h.media.load>>>();
      const loadC = deferred<Awaited<ReturnType<typeof h.media.load>>>();
      vi.mocked(h.media.load).mockReturnValueOnce(loadB.promise).mockReturnValueOnce(loadC.promise);

      const pB = h.engine.load(item('e_B'));
      const pC = h.engine.load(item('e_C'));
      emitState(h, stateOf('e_B', { positionMs: 0 }));
      loadC.resolve(stateOf('e_C', { positionMs: 0 }));
      await pC;
      loadB.resolve(stateOf('e_B', { positionMs: 0 }));
      await pB;

      expect(h.events.filter((e) => e.type === 'nativeAdvanced')).toEqual([]);
      expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: 'e_C', playing: false });
      expect(requestedKey(h.engine)).toBe('e_C');
      h.engine.dispose();
    });

    it('a stale media-ended(A, autoAdvancedTo) during load(B) never reports a nativeAdvanced', async () => {
      const h = await loadedPaused('e_A');
      const loadDone = deferred<Awaited<ReturnType<typeof h.media.load>>>();
      vi.mocked(h.media.load).mockReturnValueOnce(loadDone.promise);

      const loading = h.engine.load(item('e_B'));
      h.emitNative('media-ended', { episodeKey: 'e_A', autoAdvancedTo: 'e_X' });
      loadDone.resolve(stateOf('e_B', { positionMs: 0 }));
      await loading;

      expect(h.events.filter((e) => e.type === 'nativeAdvanced' || e.type === 'ended')).toEqual([]);
      expect(requestedKey(h.engine)).toBe('e_B');
      h.engine.dispose();
    });

    it('syncStateFromNative() never clobbers an in-flight load()', async () => {
      const h = await loadedPaused('e_A');
      const loadDone = deferred<Awaited<ReturnType<typeof h.media.load>>>();
      vi.mocked(h.media.load).mockReturnValueOnce(loadDone.promise);
      vi.mocked(h.media.getState).mockResolvedValueOnce(stateOf('e_A'));

      const loading = h.engine.load(item('e_B'));
      await h.engine.syncStateFromNative();
      expect(h.engine.getSnapshot().episodeKey).toBe('e_B');
      loadDone.resolve(stateOf('e_B', { positionMs: 0 }));
      await loading;

      expect(h.events.filter((e) => e.type === 'nativeAdvanced')).toEqual([]);
      expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: 'e_B' });
      h.engine.dispose();
    });
  });

  it('only reports native activity (journal reconcile) on real state changes, never on 1 s playing position ticks', async () => {
    const { plugin, emitNative } = createMockMediaHarness();
    const onNativeActivity = vi.fn();
    const engine = new NativeAudioEngine({ plugin, isVisible: () => true, onNativeActivity });
    await new Promise((r) => setTimeout(r, 0));

    await engine.load({
      episodeKey: 'e_tick',
      source: { kind: 'url', url: 'https://example.com/tick.mp3' },
      startMs: 0,
      speed: 1,
      metadata: { title: 'Tick', durationMs: 600_000 },
      mediaType: 'AUDIO',
    });
    const base = { episodeKey: 'e_tick', buffering: false, durationMs: 600_000, speed: 1 } as const;

    // play transition -> one activity
    emitNative('media-state', { ...base, playing: true, positionMs: 1_000 });
    expect(onNativeActivity).toHaveBeenCalledTimes(1);

    // 5 plain 1 s foreground ticks -> no extra readJournal round-trips
    for (let i = 2; i <= 6; i++) {
      emitNative('media-state', { ...base, playing: true, positionMs: i * 1_000 });
    }
    expect(onNativeActivity).toHaveBeenCalledTimes(1);

    // explicit seek -> activity
    emitNative('media-state', { ...base, playing: true, positionMs: 60_000, seeked: true });
    expect(onNativeActivity).toHaveBeenCalledTimes(2);

    // buffering change -> activity
    emitNative('media-state', { ...base, playing: true, buffering: true, positionMs: 61_000 });
    expect(onNativeActivity).toHaveBeenCalledTimes(3);

    // pause -> activity
    emitNative('media-state', { ...base, playing: false, positionMs: 62_000 });
    expect(onNativeActivity).toHaveBeenCalledTimes(4);

    // ended -> activity
    emitNative('media-ended', { episodeKey: 'e_tick' });
    expect(onNativeActivity).toHaveBeenCalledTimes(5);
    engine.dispose();
  });
});

describe('NativeAudioEngine: background auto-advance keeps the MiniPlayer on the new episode', () => {
  const META_A = { title: 'Episode A', durationMs: 600_000 } as const;

  async function playingA(options?: { readonly queueB?: boolean }) {
    const harness = createMockMediaHarness();
    const engine = new NativeAudioEngine({ plugin: harness.plugin, isVisible: () => false });
    await new Promise((r) => setTimeout(r, 0));
    await engine.load({
      episodeKey: 'e_a',
      source: { kind: 'url', url: 'https://example.com/a.mp3' },
      startMs: 0,
      speed: 1.5,
      metadata: META_A,
      mediaType: 'AUDIO',
    });
    await engine.play();
    if (options?.queueB !== false) {
      engine.setQueue([
        {
          episodeKey: 'e_b',
          source: { kind: 'url', url: 'https://example.com/b.mp3' },
          startMs: 42_000,
          metadata: { title: 'Episode B', durationMs: 900_000 },
        },
      ]);
    }
    const events: PlayerEvent[] = [];
    engine.subscribe((ev) => events.push(ev));
    return { ...harness, engine, events };
  }

  const stateOf = (key: string, positionMs: number, seq: number, sessionId = 'svc-1') => ({
    episodeKey: key,
    playing: true,
    buffering: false,
    positionMs,
    durationMs: key === 'e_a' ? 600_000 : 900_000,
    speed: 1.5,
    sessionId,
    stateSeq: seq,
  });

  it('media-ended(autoAdvancedTo) immediately moves getSnapshot() to B (key, resume position, duration) and publishes it', async () => {
    const { engine, emitNative, events } = await playingA();
    emitNative('media-state', stateOf('e_a', 599_000, 10));
    events.length = 0;

    emitNative('media-ended', { episodeKey: 'e_a', autoAdvancedTo: 'e_b' });

    expect(engine.getSnapshot()).toEqual({
      episodeKey: 'e_b',
      playing: true,
      buffering: false,
      positionMs: 42_000,
      durationMs: 900_000,
      speed: 1.5,
    });
    const advancedIdx = events.findIndex((e) => e.type === 'nativeAdvanced');
    expect(events[advancedIdx]).toEqual({ type: 'nativeAdvanced', from: 'e_a', to: 'e_b', completed: true });
    // The new snapshot is already in place when `nativeAdvanced` fires, and is published right after.
    const stateAfter = events.slice(advancedIdx + 1).find((e) => e.type === 'state');
    expect(stateAfter).toEqual({ type: 'state', snapshot: engine.getSnapshot() });
    // No `ended` for an auto-advance (the native player keeps playing B).
    expect(events.some((e) => e.type === 'ended')).toBe(false);
    engine.dispose();
  });

  it('media-ended(autoAdvancedTo) for an unqueued B still moves the snapshot to B at 0', async () => {
    const { engine, emitNative } = await playingA({ queueB: false });
    emitNative('media-ended', { episodeKey: 'e_a', autoAdvancedTo: 'e_b' });
    expect(engine.getSnapshot()).toMatchObject({ episodeKey: 'e_b', positionMs: 0, playing: true, buffering: false });
    expect(engine.getSnapshot().durationMs).toBeUndefined();
    engine.dispose();
  });

  it('drops a stale media-state(A) backlog (lower stateSeq, same session) drained after syncStateFromNative() returned B', async () => {
    const { engine, emitNative, media, events } = await playingA();
    emitNative('media-state', stateOf('e_a', 120_000, 5));
    // Foreground re-read: native already auto-advanced to B (media-ended was missed).
    vi.mocked(media.getState).mockResolvedValueOnce(stateOf('e_b', 45_000, 20));
    await engine.syncStateFromNative();
    expect(engine.getSnapshot()).toMatchObject({ episodeKey: 'e_b', positionMs: 45_000 });
    events.length = 0;

    // Queued background `evaluateJavascript` media-state(A) ticks drain afterwards.
    emitNative('media-state', stateOf('e_a', 121_000, 6));
    emitNative('media-state', stateOf('e_a', 122_000, 7));

    expect(engine.getSnapshot()).toMatchObject({ episodeKey: 'e_b', positionMs: 45_000 });
    expect(events).toEqual([]);

    // Newer B ticks keep flowing.
    emitNative('media-state', stateOf('e_b', 46_000, 21));
    expect(engine.getSnapshot()).toMatchObject({ episodeKey: 'e_b', positionMs: 46_000 });
    // An equal stateSeq (the same state object emitted and returned, e.g. by `loadTrack`) is accepted.
    emitNative('media-state', { ...stateOf('e_b', 46_000, 21), playing: false });
    expect(engine.getSnapshot().playing).toBe(false);
    engine.dispose();
  });

  it('accepts a lower stateSeq from a new native session (service restarted) and payloads without seq', async () => {
    const { engine, emitNative } = await playingA();
    emitNative('media-state', stateOf('e_a', 120_000, 500));
    emitNative('media-state', stateOf('e_a', 130_000, 1, 'svc-2'));
    expect(engine.getSnapshot().positionMs).toBe(130_000);
    // Older natives / saved idle states omit both fields: always accepted.
    emitNative('media-state', {
      episodeKey: 'e_a',
      playing: true,
      buffering: false,
      positionMs: 140_000,
      durationMs: 600_000,
      speed: 1.5,
    });
    expect(engine.getSnapshot().positionMs).toBe(140_000);
    // ...and do not reset the session tracking: a stale svc-2 payload is still dropped.
    emitNative('media-state', stateOf('e_a', 10_000, 0, 'svc-2'));
    expect(engine.getSnapshot().positionMs).toBe(140_000);
    engine.dispose();
  });

  it('ignores a stale getState() result (lower stateSeq) in syncStateFromNative()', async () => {
    const { engine, emitNative, media } = await playingA();
    emitNative('media-state', stateOf('e_b', 50_000, 30));
    vi.mocked(media.getState).mockResolvedValueOnce(stateOf('e_a', 120_000, 29));
    await engine.syncStateFromNative();
    expect(engine.getSnapshot()).toMatchObject({ episodeKey: 'e_b', positionMs: 50_000 });
    engine.dispose();
  });

  it('syncStateFromNative({ completedKeys }) flags a missed background auto-advance as completed', async () => {
    const { engine, media, events } = await playingA();
    vi.mocked(media.getState).mockResolvedValueOnce(stateOf('e_b', 45_000, 3));
    await engine.syncStateFromNative({ completedKeys: new Set(['e_a']) });
    expect(events).toContainEqual({ type: 'nativeAdvanced', from: 'e_a', to: 'e_b', completed: true });
    expect(engine.getSnapshot()).toMatchObject({ episodeKey: 'e_b', positionMs: 45_000, playing: true });
    // The advanced state is published right after `nativeAdvanced`.
    const idx = events.findIndex((e) => e.type === 'nativeAdvanced');
    expect(events.slice(idx + 1)).toContainEqual(
      expect.objectContaining({ type: 'state', snapshot: expect.objectContaining({ episodeKey: 'e_b' }) }),
    );
    engine.dispose();
  });

  it('syncStateFromNative() without completedKeys (or when A is not completed) reports a plain skip', async () => {
    const first = await playingA();
    vi.mocked(first.media.getState).mockResolvedValueOnce(stateOf('e_b', 0, 3));
    await first.engine.syncStateFromNative();
    expect(first.events).toContainEqual({ type: 'nativeAdvanced', from: 'e_a', to: 'e_b' });
    first.engine.dispose();

    const second = await playingA();
    vi.mocked(second.media.getState).mockResolvedValueOnce(stateOf('e_b', 0, 3));
    await second.engine.syncStateFromNative({ completedKeys: new Set(['e_other']) });
    expect(second.events).toContainEqual({ type: 'nativeAdvanced', from: 'e_a', to: 'e_b' });
    expect(second.events.some((e) => e.type === 'nativeAdvanced' && e.completed === true)).toBe(false);
    second.engine.dispose();
  });

  it('drops a stale load() result and play() result (lower stateSeq) instead of reverting newer state', async () => {
    const harness = createMockMediaHarness();
    const engine = new NativeAudioEngine({ plugin: harness.plugin, isVisible: () => true });
    await new Promise((r) => setTimeout(r, 0));
    vi.mocked(harness.media.load).mockImplementationOnce(async (p) => {
      // A newer state of the episode being loaded arrives before the load() result resolves.
      harness.emitNative('media-state', { ...stateOf(p.episodeKey, 9_000, 8), playing: false });
      return { ...stateOf(p.episodeKey, 0, 7), playing: false };
    });
    await engine.load({
      episodeKey: 'e_a',
      source: { kind: 'url', url: 'https://example.com/a.mp3' },
      startMs: 0,
      speed: 1.5,
      metadata: META_A,
      mediaType: 'AUDIO',
    });
    expect(engine.getSnapshot()).toMatchObject({ episodeKey: 'e_a', positionMs: 9_000 });

    harness.emitNative('media-state', stateOf('e_a', 10_000, 12));
    vi.mocked(harness.media.play).mockResolvedValueOnce({ ...stateOf('e_a', 0, 11), playing: false });
    // The stale play() result is discarded and the native truth re-read instead.
    vi.mocked(harness.media.getState).mockResolvedValueOnce(stateOf('e_a', 10_500, 13));
    await engine.play();
    expect(engine.getSnapshot()).toMatchObject({ episodeKey: 'e_a', playing: true });
    expect(engine.getSnapshot().positionMs).toBeGreaterThanOrEqual(10_000);
    expect(harness.media.load).toHaveBeenCalledTimes(1);
    engine.dispose();
  });
});

describe('NativeAudioEngine: inferred advances are classified by the native journal (resolveAdvanceCompletion)', () => {
  async function engineOnA(resolve: (from: string) => Promise<boolean>) {
    const harness = createMockMediaHarness();
    const engine = new NativeAudioEngine({
      plugin: harness.plugin,
      isVisible: () => true,
      resolveAdvanceCompletion: resolve,
    });
    await new Promise((r) => setTimeout(r, 0));
    await engine.load({
      episodeKey: 'e_a',
      source: { kind: 'url', url: 'https://example.com/a.mp3' },
      startMs: 0,
      speed: 1,
      metadata: { title: 'A', durationMs: 600_000 },
      mediaType: 'AUDIO',
    });
    await engine.play();
    const events: PlayerEvent[] = [];
    engine.subscribe((ev) => events.push(ev));
    return { ...harness, engine, events };
  }
  const stateB = { episodeKey: 'e_b', playing: true, buffering: false, positionMs: 3_000, durationMs: 900_000, speed: 1 };

  it('a fresh media-state(B) racing the foreground journal peek is reported as a completed advance', async () => {
    let release!: (v: boolean) => void;
    const resolve = vi.fn(() => new Promise<boolean>((r) => (release = r)));
    const { engine, emitNative, events } = await engineOnA(resolve);

    emitNative('media-state', { ...stateB, sessionId: 's', stateSeq: 9 });
    // The snapshot / state move to B right away (the MiniPlayer never lingers on A)...
    expect(engine.getSnapshot()).toMatchObject({ episodeKey: 'e_b', positionMs: 3_000 });
    expect(events).toContainEqual(expect.objectContaining({ type: 'state' }));
    // ...but the advance is classified by the journal before anyone treats it as a skip.
    expect(events.some((e) => e.type === 'nativeAdvanced')).toBe(false);
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledWith('e_a'));
    expect(events.some((e) => e.type === 'nativeAdvanced')).toBe(false);
    release(true);
    await vi.waitFor(() =>
      expect(events).toContainEqual({ type: 'nativeAdvanced', from: 'e_a', to: 'e_b', completed: true }),
    );
    expect(events.filter((e) => e.type === 'nativeAdvanced')).toHaveLength(1);
    // A later sync with completedKeys sees the engine already on B: no duplicate advance.
    await engine.syncStateFromNative({ completedKeys: new Set(['e_a']) });
    expect(events.filter((e) => e.type === 'nativeAdvanced')).toHaveLength(1);
    engine.dispose();
  });

  it('a genuine notification "next" skip (A not journaled) stays a non-completed advance', async () => {
    const { emitNative, events, engine } = await engineOnA(async () => false);
    emitNative('media-state', stateB);
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'nativeAdvanced', from: 'e_a', to: 'e_b' }));
    expect(events.some((e) => e.type === 'nativeAdvanced' && e.completed === true)).toBe(false);
    engine.dispose();
  });

  it('a classifier failure falls back to a non-completed advance', async () => {
    const { emitNative, events, engine } = await engineOnA(async () => {
      throw new Error('bridge down');
    });
    emitNative('media-state', stateB);
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'nativeAdvanced', from: 'e_a', to: 'e_b' }));
    engine.dispose();
  });

  it('drops the deferred advance when a newer load()/stop() superseded it, and keeps multiple advances in order', async () => {
    const releases: Array<(v: boolean) => void> = [];
    const { engine, emitNative, events } = await engineOnA(
      () => new Promise<boolean>((r) => releases.push(r)),
    );
    emitNative('media-state', stateB);
    emitNative('media-state', { ...stateB, episodeKey: 'e_c', positionMs: 0 });
    // Resolve out of order: emissions still follow the native order (B first, then C).
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    releases[0]!(true);
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases[1]!(false);
    await vi.waitFor(() =>
      expect(events.filter((e) => e.type === 'nativeAdvanced')).toEqual([
        { type: 'nativeAdvanced', from: 'e_a', to: 'e_b', completed: true },
        { type: 'nativeAdvanced', from: 'e_b', to: 'e_c' },
      ]),
    );

    emitNative('media-state', { ...stateB, episodeKey: 'e_d', positionMs: 0 });
    engine.stop();
    await vi.waitFor(() => expect(releases).toHaveLength(3));
    releases[2]!(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(events.some((e) => e.type === 'nativeAdvanced' && e.to === 'e_d')).toBe(false);
    engine.dispose();
  });

  it('an advance to an unqueued episode never lets play() reload the previous episode after a service reset', async () => {
    const { engine, emitNative, media } = await engineOnA(async () => true);
    emitNative('media-ended', { episodeKey: 'e_a', autoAdvancedTo: 'e_unqueued' });
    expect(engine.getSnapshot().episodeKey).toBe('e_unqueued');
    vi.mocked(media.load).mockClear();
    // Service reset while paused: native reports nothing loaded.
    vi.mocked(media.play).mockResolvedValueOnce({ playing: false, buffering: false, positionMs: 0, speed: 1 });
    await engine.play();
    expect(media.load).not.toHaveBeenCalled();
    engine.dispose();
  });
});
