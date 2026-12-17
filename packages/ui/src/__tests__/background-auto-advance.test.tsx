/**
 * Regression: "minipod 后台播放切换到下一集以后, 再进入minipod里, 正在播放的进度(下方的进度条)还是显示
 * 之前那一集" — after the native player auto-advanced A -> B during background playback, re-entering
 * the app still showed A (title + bottom progress bar) in the MiniPlayer.
 *
 * Covers the `usePlayer` defenses (the native/host halves are covered by `NativeAudioEngine.test.ts`
 * and `capacitor-host.test.ts`):
 * - self-healing hydration whenever the engine's track disagrees with the shown episode,
 * - `nativeAdvanced` always reflecting `ev.to` in the UI (unqueued / synced-stub `ev.to`), while
 *   queue writes stay gated (v0.1.42 anti-resurrection) and a PLAYED `ev.from` is never deferred,
 * - the finished episode's completion guard surviving the next episode starting to play,
 * - a journal-reconcile `queue-changed` racing the native state re-read never stopping B,
 * - a remote active-episode switch never hijacking a buffering track transition.
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { Episode, EpisodeKey, PlayerSnapshot } from '@minipod/core';
import {
  HostProvider,
  PlayerProvider,
  createMockPlatformHost,
  createMockPlayerEngine,
  usePlayer,
  type MockPlatformHost,
  type MockPlayerEngine,
  type PlayerContextValue,
} from '../index';
import { renderMiniPod, setViewportWidth } from './test-helpers';

interface Harness {
  readonly host: MockPlatformHost;
  readonly engine: MockPlayerEngine;
  readonly player: () => PlayerContextValue;
  readonly unmount: () => void;
}

function renderPlayer(prepare?: (host: MockPlatformHost, engine: MockPlayerEngine) => void): Harness {
  setViewportWidth(1024);
  const host = createMockPlatformHost({ initialSettings: { uiLanguage: 'en' } });
  const engine = createMockPlayerEngine({ capabilities: { nativeQueue: true, background: true, video: false } });
  prepare?.(host, engine);
  let latest: PlayerContextValue | null = null;
  function Probe() {
    const p = usePlayer();
    useEffect(() => {
      latest = p;
    });
    latest = p;
    return <div data-testid="probe-episode">{p.episode?.episodeKey ?? 'none'}</div>;
  }
  const view = render(
    <HostProvider host={host}>
      <PlayerProvider engine={engine}>
        <Probe />
      </PlayerProvider>
    </HostProvider>,
  );
  return {
    host,
    engine,
    player: () => {
      if (!latest) throw new Error('player not ready');
      return latest;
    },
    unmount: view.unmount,
  };
}

async function flush(ms = 20): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

async function queueEpisodes(host: MockPlatformHost): Promise<Episode[]> {
  return (await host.queue.list()).map((r) => r.episode);
}

async function queueKeys(host: MockPlatformHost): Promise<EpisodeKey[]> {
  return (await host.queue.list()).map((r) => r.episode.episodeKey);
}

async function playAndWait(h: Harness, ep: Episode): Promise<void> {
  await act(async () => {
    await h.player().playEpisode(ep);
  });
  await waitFor(() => expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: ep.episodeKey, playing: true }));
  await flush();
}

/** Native engine state for `key` (what `NativeAudioEngine` publishes after an advance). */
function nativeState(key: EpisodeKey, positionMs: number, durationMs: number, playing = true): PlayerSnapshot {
  return { episodeKey: key, playing, buffering: false, positionMs, durationMs, speed: 1 };
}

/** Makes `host.episodes.get(key)` fail like a synced queue stub without an episode row. */
function withoutEpisodeRow(host: MockPlatformHost, key: EpisodeKey): void {
  const original = host.episodes.get.bind(host.episodes);
  (host.episodes as { get: typeof original }).get = async (k) => {
    if (k === key) throw new Error(`not-found: ${k}`);
    return original(k);
  };
}

function countMoves(host: MockPlatformHost): () => number {
  let moves = 0;
  const original = host.queue.move.bind(host.queue);
  (host.queue as { move: typeof original }).move = async (k, before) => {
    moves += 1;
    return original(k, before);
  };
  return () => moves;
}

function miniPlayer() {
  const el = screen.getByTestId('mini-player');
  return {
    title: el.querySelector('.m-mini-player__title')?.textContent ?? '',
    clock: el.querySelector('.m-mini-player__time')?.textContent ?? '',
    bar: (el.querySelector('.m-mini-player__bar-fill') as HTMLElement | null)?.style.transform ?? '',
  };
}

describe('MiniPlayer after a background auto-advance (bottom progress bar stuck on the previous episode)', () => {
  it('missed media-ended: the engine moving to B alone switches the MiniPlayer title, clock and bar to B', async () => {
    const { host, engine } = renderMiniPod({ width: 390 });
    await screen.findByText('Syntax & Signal');
    const [a, b] = await queueEpisodes(host);
    // Native playback of A (e.g. resumed by a headset), adopted by the WebView.
    act(() => {
      engine.emitRawState(nativeState(a!.episodeKey, 590_000, 600_000));
    });
    await waitFor(() => expect(miniPlayer().title).toBe(a!.title));
    await waitFor(() => expect(miniPlayer().clock).toMatch(/9:50/));

    // Background: native auto-advanced to B; the WebView only receives B's state (no media-ended,
    // no nativeAdvanced) when the app is re-entered.
    act(() => {
      engine.emitRawState(nativeState(b!.episodeKey, 65_000, 900_000));
    });
    await waitFor(() => expect(miniPlayer().title).toBe(b!.title));
    expect(miniPlayer().clock).toMatch(/1:05 \/ 15:00/);
    expect(miniPlayer().bar).toBe(`scaleX(${65_000 / 900_000})`);
    expect(engine.calls).not.toContain('stop');
  });

  it('completed nativeAdvanced to a synced queue stub B (no episode row) still shows B', async () => {
    const { host, engine } = renderMiniPod({ width: 390 });
    await screen.findByText('Syntax & Signal');
    const [a, b] = await queueEpisodes(host);
    act(() => {
      engine.emitRawState(nativeState(a!.episodeKey, 590_000, 600_000));
    });
    await waitFor(() => expect(miniPlayer().title).toBe(a!.title));
    withoutEpisodeRow(host, b!.episodeKey);

    act(() => {
      engine.emitRawState(nativeState(b!.episodeKey, 0, 900_000));
      engine.emitEvent({ type: 'nativeAdvanced', from: a!.episodeKey, to: b!.episodeKey, completed: true });
    });
    await waitFor(() => expect(miniPlayer().title).toBe(b!.title));
    await waitFor(async () => expect((await host.progress.get(a!.episodeKey))?.state).toBe('PLAYED'));
    expect(await queueKeys(host)).not.toContain(a!.episodeKey);
    expect((await queueKeys(host))[0]).toBe(b!.episodeKey);
    expect(miniPlayer().clock).toMatch(/0:00 \/ 15:00/);
    expect(engine.calls).not.toContain('stop');
  });
});

describe('usePlayer: nativeAdvanced always reflects the engine track', () => {
  it('non-completed advance to an unqueued B the engine really plays: UI shows B, queue never touched', async () => {
    const h = renderPlayer();
    const [a] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    const feeds = await h.host.feeds.list();
    const page = await h.host.episodes.list(feeds[0]!.feedKey, 'all');
    const unqueued = page.items.find((r) => !r.inQueue && r.episode.episodeKey !== a!.episodeKey)!.episode;
    const before = await queueKeys(h.host);
    const moves = countMoves(h.host);
    const headMark = h.host.ensureAtHeadCalls.length;
    const activeMark = h.host.activeEpisodeSets.length;

    act(() => {
      h.engine.emitRawState(nativeState(unqueued.episodeKey, 1_000, 900_000));
      h.engine.emitEvent({ type: 'nativeAdvanced', from: a!.episodeKey, to: unqueued.episodeKey });
    });
    await waitFor(() => expect(h.player().episode?.episodeKey).toBe(unqueued.episodeKey));
    await flush(40);
    expect(h.player().snapshot.episodeKey).toBe(unqueued.episodeKey);
    // v0.1.42 invariant: an unqueued `ev.to` is never (re)inserted / made active, `ev.from` never moved.
    expect(await queueKeys(h.host)).toEqual(before);
    expect(h.host.ensureAtHeadCalls.slice(headMark)).toEqual([]);
    expect(h.host.activeEpisodeSets.slice(activeMark)).toEqual([]);
    expect(moves()).toBe(0);
    expect(h.engine.calls).not.toContain('stop');
    h.unmount();
  });

  it('non-completed advance whose ev.from is already PLAYED never defers ev.from to the queue tail', async () => {
    const h = renderPlayer();
    const [a, b, c] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    // A finished natively; its PLAYED record landed but the queue removal has not settled yet.
    const originalGet = h.host.progress.get.bind(h.host.progress);
    (h.host.progress as { get: typeof originalGet }).get = async (k) => {
      const rec = await originalGet(k);
      return k === a!.episodeKey && rec ? { ...rec, state: 'PLAYED', positionMs: 0 } : rec;
    };
    const moves = countMoves(h.host);

    act(() => {
      h.engine.emitRawState(nativeState(b!.episodeKey, 0, 900_000));
      h.engine.emitEvent({ type: 'nativeAdvanced', from: a!.episodeKey, to: b!.episodeKey });
    });
    await waitFor(() => expect(h.player().episode?.episodeKey).toBe(b!.episodeKey));
    await flush(40);
    expect(moves()).toBe(0);
    expect(await queueKeys(h.host)).toEqual([b!.episodeKey, a!.episodeKey, c!.episodeKey]);
    h.unmount();
  });

  it('a genuine notification "next" skip still defers the unfinished ev.from to the tail', async () => {
    const h = renderPlayer();
    const [a, b, c] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    act(() => {
      h.engine.emitRawState(nativeState(b!.episodeKey, 0, 900_000));
      h.engine.emitEvent({ type: 'nativeAdvanced', from: a!.episodeKey, to: b!.episodeKey });
    });
    await waitFor(async () => expect(await queueKeys(h.host)).toEqual([b!.episodeKey, c!.episodeKey, a!.episodeKey]));
    expect(h.player().episode?.episodeKey).toBe(b!.episodeKey);
    h.unmount();
  });

  it('self-heals when nativeAdvanced could not resolve B at all: hydration from the queue row shows B', async () => {
    const h = renderPlayer();
    const [a, b] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    withoutEpisodeRow(h.host, b!.episodeKey);
    act(() => {
      h.engine.emitRawState(nativeState(b!.episodeKey, 30_000, 900_000));
    });
    await waitFor(() => expect(h.player().episode?.episodeKey).toBe(b!.episodeKey));
    expect(h.player().episode?.title).toBe(b!.title);
    expect(h.player().snapshot).toMatchObject({ episodeKey: b!.episodeKey, positionMs: 30_000 });
    h.unmount();
  });

  it('never self-heals over an in-flight user switch (playEpisode owns the player)', async () => {
    const h = renderPlayer();
    const [a, b, c] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    let release: () => void = () => undefined;
    const originalSource = h.host.playback.sourceFor.bind(h.host.playback);
    (h.host.playback as { sourceFor: typeof originalSource }).sourceFor = async (k) => {
      if (k === c!.episodeKey) await new Promise<void>((r) => (release = r));
      return originalSource(k);
    };
    let switching!: Promise<void>;
    act(() => {
      switching = h.player().playEpisode(c!);
    });
    await flush();
    // A stale native state for B arrives while the user switch to C is in flight.
    act(() => {
      h.engine.emitRawState(nativeState(b!.episodeKey, 1_000, 900_000));
    });
    await flush();
    expect(h.player().episode?.episodeKey).not.toBe(b!.episodeKey);
    await act(async () => {
      release();
      await switching;
    });
    await waitFor(() => expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: c!.episodeKey, playing: true }));
    await flush(40);
    expect(h.player().episode?.episodeKey).toBe(c!.episodeKey);
    h.unmount();
  });
});

describe('usePlayer: completion guard + foreground races', () => {
  it("A's completion guard survives B starting to play: a trailing paused state for A never saves IN_PROGRESS", async () => {
    const h = renderPlayer();
    const [a, b] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    act(() => {
      h.engine.emitPosition(590_000);
    });
    // `NativeAudioEngine` order: `nativeAdvanced(completed)` first, then B's playing state(s).
    act(() => {
      h.engine.emitEvent({ type: 'nativeAdvanced', from: a!.episodeKey, to: b!.episodeKey, completed: true });
      h.engine.emitRawState(nativeState(b!.episodeKey, 0, 900_000));
    });
    await waitFor(() => expect(h.player().episode?.episodeKey).toBe(b!.episodeKey));
    act(() => {
      h.engine.emitRawState(nativeState(b!.episodeKey, 1_000, 900_000));
    });
    const savesMark = h.host.progressSaves.length;
    // Late (out-of-order) native state of the finished A, paused well before its RSS duration (the
    // stream ended early): never saved as a mid-track pause over PLAYED.
    act(() => {
      h.engine.emitRawState(nativeState(a!.episodeKey, 480_000, 600_000, false));
    });
    await flush(40);
    expect(
      h.host.progressSaves.slice(savesMark).filter((s) => s.episodeKey === a!.episodeKey && s.state === 'IN_PROGRESS'),
    ).toEqual([]);
    expect((await h.host.progress.get(a!.episodeKey))?.state).toBe('PLAYED');
    h.unmount();
  });

  it('a journal-reconcile queue removal of PLAYED A racing the native state re-read never stops B', async () => {
    const h = renderPlayer();
    const [a, b] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    // Native engine: the foreground `getState()` reveals the background auto-advance to B.
    let resyncs = 0;
    (h.engine as unknown as { syncStateFromNative: () => Promise<PlayerSnapshot> }).syncStateFromNative =
      async () => {
        resyncs += 1;
        h.engine.emitRawState(nativeState(b!.episodeKey, 6_000, 900_000));
        return h.engine.getSnapshot();
      };
    const mark = h.engine.calls.length;

    // `reconcileJournal()` marks A PLAYED (removing it from the queue) while the engine snapshot
    // still says "A, playing".
    await act(async () => {
      await h.host.progress.save({ episodeKey: a!.episodeKey, positionMs: 0, state: 'PLAYED' });
    });
    await waitFor(() => expect(h.player().episode?.episodeKey).toBe(b!.episodeKey));
    await flush(40);
    expect(resyncs).toBeGreaterThanOrEqual(1);
    expect(h.engine.calls.slice(mark)).not.toContain('stop');
    expect(h.engine.calls.slice(mark)).not.toContain('load');
    expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: b!.episodeKey, playing: true });
    expect(await queueKeys(h.host)).not.toContain(a!.episodeKey);
    h.unmount();
  });

  it('manual "Mark played" of the genuinely playing episode still stops + jumps paused to B, and A stays PLAYED', async () => {
    const h = renderPlayer();
    const [a, b] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    act(() => {
      h.engine.emitPosition(120_000);
    });
    // Native is really still playing A: the re-read publishes a fresh `position(A)` while playing,
    // long (> 5 s) after the last local save.
    let resyncs = 0;
    (h.engine as unknown as { syncStateFromNative: () => Promise<PlayerSnapshot> }).syncStateFromNative =
      async () => {
        resyncs += 1;
        const realNow = Date.now();
        const spy = vi.spyOn(Date, 'now').mockReturnValue(realNow + 60_000);
        try {
          h.engine.emitPosition(125_000);
          h.engine.emitRawState({ ...h.engine.getSnapshot(), positionMs: 125_500 });
        } finally {
          spy.mockRestore();
        }
        return h.engine.getSnapshot();
      };
    const mark = h.engine.calls.length;
    const savesMark = h.host.progressSaves.length;

    await act(async () => {
      await h.host.progress.markPlayed(a!.episodeKey, true);
    });
    await waitFor(() => expect(h.player().episode?.episodeKey).toBe(b!.episodeKey));
    await flush(40);
    expect(resyncs).toBe(1);
    expect(h.engine.calls.slice(mark)).toEqual(['stop', 'load']);
    expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: b!.episodeKey, playing: false });
    expect(
      h.host.progressSaves.slice(savesMark).filter((s) => s.episodeKey === a!.episodeKey && s.state !== 'PLAYED'),
    ).toEqual([]);
    expect((await h.host.progress.get(a!.episodeKey))?.state).toBe('PLAYED');
    expect(await queueKeys(h.host)).not.toContain(a!.episodeKey);
    h.unmount();
  });

  it('a user removal of the playing episode (not PLAYED) still stops and jumps without re-reading native state', async () => {
    const h = renderPlayer();
    const [a, b] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    let resyncs = 0;
    (h.engine as unknown as { syncStateFromNative: () => Promise<PlayerSnapshot> }).syncStateFromNative =
      async () => {
        resyncs += 1;
        return h.engine.getSnapshot();
      };
    const mark = h.engine.calls.length;
    await act(async () => {
      await h.host.queue.remove(a!.episodeKey);
    });
    await waitFor(() => expect(h.player().episode?.episodeKey).toBe(b!.episodeKey));
    await flush();
    expect(resyncs).toBe(0);
    expect(h.engine.calls.slice(mark)).toEqual(['stop', 'load']);
    h.unmount();
  });

  it('a remote active-episode switch never hijacks a buffering track transition', async () => {
    const h = renderPlayer();
    const [a, b, c] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    // iOS AVPlayer / Media3: the auto-advanced B is briefly paused + buffering.
    act(() => {
      h.engine.emitRawState({ ...nativeState(b!.episodeKey, 0, 900_000, false), buffering: true });
    });
    await waitFor(() => expect(h.player().episode?.episodeKey).toBe(b!.episodeKey));
    const mark = h.engine.calls.length;
    act(() => {
      h.host.simulateRemoteActiveEpisode(c!.episodeKey);
    });
    await flush(40);
    expect(h.engine.calls.slice(mark)).toEqual([]);
    expect(h.player().episode?.episodeKey).toBe(b!.episodeKey);
    h.unmount();
  });
});
