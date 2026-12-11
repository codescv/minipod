/**
 * v0.1.39 playback & sync features:
 * - Req 3: playing / switching to an episode moves it to the head of the queue.
 * - Req 2: removing the loaded episode from the queue (local or remote) immediately stops it and
 *   jumps — paused — to the next surviving episode (or unloads when the queue empties), without
 *   double-advancing natural end-of-episode auto-advance.
 * - Req 1: the synced cross-device active episode (cold-start hydration, remote switch while
 *   paused, never hijacking live playback, zero ping-pong).
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect } from 'react';
import { describe, expect, it } from 'vitest';
import type { Episode, EpisodeKey, HostEvent } from '@minipod/core';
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
  readonly events: HostEvent[];
  readonly unmount: () => void;
}

function renderPlayer(prepare?: (host: MockPlatformHost, engine: MockPlayerEngine) => void): Harness {
  setViewportWidth(1024);
  const host = createMockPlatformHost({ initialSettings: { uiLanguage: 'en' } });
  const engine = createMockPlayerEngine();
  const events: HostEvent[] = [];
  host.subscribe((e) => events.push(e));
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
    events,
    unmount: view.unmount,
  };
}

async function queueKeys(host: MockPlatformHost): Promise<EpisodeKey[]> {
  return (await host.queue.list()).map((r) => r.episode.episodeKey);
}

async function queueEpisodes(host: MockPlatformHost): Promise<Episode[]> {
  return (await host.queue.list()).map((r) => r.episode);
}

async function flush(ms = 20): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

async function playAndWait(h: Harness, ep: Episode): Promise<void> {
  await act(async () => {
    await h.player().playEpisode(ep);
  });
  await waitFor(() => expect(h.engine.getSnapshot().playing).toBe(true));
  expect(h.engine.getSnapshot().episodeKey).toBe(ep.episodeKey);
  await flush();
}

/** Engine calls made after the last `play()` of the episode that was playing. */
function callsSince(engine: MockPlayerEngine, mark: number): string[] {
  return engine.calls.slice(mark);
}

describe('Req 3: switching to an episode moves it to the head of the queue', () => {
  it('moves a queued episode at index > 0 to index 0, no-ops at index 0, inserts unqueued at head', async () => {
    const h = renderPlayer();
    const [a, b, c] = await queueEpisodes(h.host);
    await playAndWait(h, c!);
    expect(await queueKeys(h.host)).toEqual([c!.episodeKey, a!.episodeKey, b!.episodeKey]);
    expect(h.host.ensureAtHeadCalls).toContain(c!.episodeKey);
    expect(h.host.getActiveEpisodeKey()).toBe(c!.episodeKey);

    // Playing the head again: no queue write, no queue-changed event.
    const before = h.events.filter((e) => e.type === 'queue-changed').length;
    await playAndWait(h, c!);
    expect(h.events.filter((e) => e.type === 'queue-changed').length).toBe(before);
    expect(await queueKeys(h.host)).toEqual([c!.episodeKey, a!.episodeKey, b!.episodeKey]);

    // Switching to index 2 again moves it (and the previous head stays queued right behind).
    await playAndWait(h, b!);
    expect(await queueKeys(h.host)).toEqual([b!.episodeKey, c!.episodeKey, a!.episodeKey]);

    // An episode that is not queued is inserted at the head.
    const feeds = await h.host.feeds.list();
    const page = await h.host.episodes.list(feeds[0]!.feedKey, 'all');
    const unqueued = page.items.find((r) => !r.inQueue)!.episode;
    await playAndWait(h, unqueued);
    expect((await queueKeys(h.host))[0]).toBe(unqueued.episodeKey);
    expect(await queueKeys(h.host)).toHaveLength(4);
    h.unmount();
  });

  it('native auto-advance (completed) and notification skip both move the new episode to the head', async () => {
    const h = renderPlayer();
    const [a, b, c] = await queueEpisodes(h.host);
    await playAndWait(h, a!);

    // Notification "next" skip A -> B (not completed): B to head, skipped A deferred to the tail.
    act(() => {
      h.engine.emitRawState({ ...h.engine.getSnapshot(), episodeKey: b!.episodeKey, playing: true });
      h.engine.emitEvent({ type: 'nativeAdvanced', from: a!.episodeKey, to: b!.episodeKey });
    });
    await waitFor(async () => expect(await queueKeys(h.host)).toEqual([b!.episodeKey, c!.episodeKey, a!.episodeKey]));
    await waitFor(() => expect(h.player().episode?.episodeKey).toBe(b!.episodeKey));
    expect(h.host.getActiveEpisodeKey()).toBe(b!.episodeKey);
    // A skip is not a removal: playback never stopped.
    expect(h.engine.calls).not.toContain('stop');

    // Completed native advance B -> C: B removed (PLAYED), C at head, no stop / no paused jump.
    act(() => {
      h.engine.emitRawState({ ...h.engine.getSnapshot(), episodeKey: c!.episodeKey, playing: true });
      h.engine.emitEvent({ type: 'nativeAdvanced', from: b!.episodeKey, to: c!.episodeKey, completed: true });
    });
    await waitFor(async () => expect(await queueKeys(h.host)).toEqual([c!.episodeKey, a!.episodeKey]));
    await waitFor(() => expect(h.player().episode?.episodeKey).toBe(c!.episodeKey));
    await flush(40);
    expect(h.engine.calls).not.toContain('stop');
    expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: c!.episodeKey, playing: true });
    expect(h.host.getActiveEpisodeKey()).toBe(c!.episodeKey);
    h.unmount();
  });

  it('Queue screen: tapping the 3rd row plays it and re-renders it as the first row', async () => {
    const { host, engine } = renderMiniPod({ width: 1024 });
    await screen.findByText('Syntax & Signal');
    fireEvent.click(screen.getByTestId('nav-rail-queue'));
    const rows = await host.queue.list();
    const third = rows[2]!.episode;
    fireEvent.click(screen.getByTestId('queue-row-2'));
    await waitFor(() => expect(engine.getSnapshot()).toMatchObject({ episodeKey: third.episodeKey, playing: true }));
    await waitFor(() => expect(within(screen.getByTestId('queue-row-0')).getByText(third.title)).toBeInTheDocument());
    expect((await host.queue.list())[0]!.episode.episodeKey).toBe(third.episodeKey);
  });
});

describe('Req 2: removing the loaded episode stops it and jumps paused to the next one', () => {
  it('local remove of the playing head: saves position, stops, loads the next paused at its saved position', async () => {
    const h = renderPlayer();
    const [a, b, c] = await queueEpisodes(h.host);
    await act(async () => {
      await h.host.progress.save({ episodeKey: b!.episodeKey, positionMs: 300_000, state: 'IN_PROGRESS' });
    });
    await playAndWait(h, a!);
    act(() => {
      h.engine.emitPosition(120_000);
    });
    const mark = h.engine.calls.length;
    const savesBefore = h.host.progressSaves.length;

    await act(async () => {
      await h.host.queue.remove(a!.episodeKey);
    });
    await waitFor(() => expect(h.player().episode?.episodeKey).toBe(b!.episodeKey));
    await flush();

    expect(callsSince(h.engine, mark)).toEqual(['stop', 'load']);
    expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: b!.episodeKey, playing: false, positionMs: 300_000 });
    expect(h.engine.loadedItem?.startMs).toBe(300_000);
    expect(h.player().snapshot.positionMs).toBe(300_000);
    expect(h.host.progressSaves.slice(savesBefore)).toContainEqual(
      expect.objectContaining({ episodeKey: a!.episodeKey, positionMs: 120_000, state: 'IN_PROGRESS' }),
    );
    expect(h.host.getActiveEpisodeKey()).toBe(b!.episodeKey);
    expect(await queueKeys(h.host)).toEqual([b!.episodeKey, c!.episodeKey]);
    h.unmount();
  });

  it('jumps to the first surviving episode AFTER the removed one and moves it to the head', async () => {
    const h = renderPlayer();
    const [a, b, c] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    // Reorder: [B, A, C] — the playing A is now in the middle.
    await act(async () => {
      await h.host.queue.move(a!.episodeKey, c!.episodeKey);
    });
    await flush();
    expect(await queueKeys(h.host)).toEqual([b!.episodeKey, a!.episodeKey, c!.episodeKey]);

    await act(async () => {
      await h.host.queue.remove(a!.episodeKey);
    });
    await waitFor(() => expect(h.player().episode?.episodeKey).toBe(c!.episodeKey));
    await waitFor(async () => expect(await queueKeys(h.host)).toEqual([c!.episodeKey, b!.episodeKey]));
    expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: c!.episodeKey, playing: false });
    h.unmount();
  });

  it('removing the last remaining episode falls back to the new head; a paused episode is handled too', async () => {
    const h = renderPlayer();
    const [a, b, c] = await queueEpisodes(h.host);
    await playAndWait(h, c!); // [C, A, B]
    await act(async () => {
      await h.host.queue.move(c!.episodeKey, null); // [A, B, C] — C is last
    });
    act(() => {
      h.player().pause();
    });
    expect(h.engine.getSnapshot().playing).toBe(false);
    await act(async () => {
      await h.host.queue.remove(c!.episodeKey);
    });
    await waitFor(() => expect(h.player().episode?.episodeKey).toBe(a!.episodeKey));
    expect(await queueKeys(h.host)).toEqual([a!.episodeKey, b!.episodeKey]);
    expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: a!.episodeKey, playing: false });
    h.unmount();
  });

  it('清空队列 (queue.clear) while playing: stops and unloads, clears the synced active episode', async () => {
    const h = renderPlayer();
    const [a] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    const mark = h.engine.calls.length;
    await act(async () => {
      await h.host.queue.clear();
    });
    await waitFor(() => expect(h.player().episode).toBeNull());
    expect(screen.getByTestId('probe-episode')).toHaveTextContent('none');
    expect(callsSince(h.engine, mark)).toEqual(['stop']);
    expect(h.engine.getSnapshot().episodeKey).toBeUndefined();
    expect(h.engine.loadedItem).toBeNull();
    expect(h.host.getActiveEpisodeKey()).toBeNull();
    expect(h.host.activeEpisodeSets.at(-1)).toBeNull();
    h.unmount();
  });

  it('removing a different (not loaded) episode never interrupts playback', async () => {
    const h = renderPlayer();
    const [a, b] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    const mark = h.engine.calls.length;
    await act(async () => {
      await h.host.queue.remove(b!.episodeKey);
    });
    await flush(40);
    expect(callsSince(h.engine, mark)).toEqual([]);
    expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: a!.episodeKey, playing: true });
    h.unmount();
  });

  it('remote sync removal: stops, jumps paused, never writes the queue or the active episode back', async () => {
    const h = renderPlayer();
    const [a, b, c] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    const setsBefore = h.host.activeEpisodeSets.length;
    const headCallsBefore = h.host.ensureAtHeadCalls.length;
    const mark = h.engine.calls.length;

    act(() => {
      h.host.simulateRemoteQueueRemove(a!.episodeKey);
    });
    await waitFor(() => expect(h.player().episode?.episodeKey).toBe(b!.episodeKey));
    await flush();
    expect(callsSince(h.engine, mark)).toEqual(['stop', 'load']);
    expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: b!.episodeKey, playing: false });
    expect(h.host.activeEpisodeSets.length).toBe(setsBefore);
    expect(h.host.ensureAtHeadCalls.length).toBe(headCallsBefore);
    expect(await queueKeys(h.host)).toEqual([b!.episodeKey, c!.episodeKey]);
    h.unmount();
  });

  it('remote removal prefers the remote device’s active episode (which never hijacked live playback)', async () => {
    const h = renderPlayer();
    const [a, , c] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    const mark = h.engine.calls.length;
    // The other device switched to C while we were playing A: ignored (live audio is not hijacked).
    act(() => {
      h.host.simulateRemoteActiveEpisode(c!.episodeKey, 'Pixel 9');
    });
    await flush(40);
    expect(callsSince(h.engine, mark)).toEqual([]);
    expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: a!.episodeKey, playing: true });

    // ...then its sync removed A from the queue: we stop and jump to C (its active episode), paused.
    act(() => {
      h.host.simulateRemoteQueueRemove(a!.episodeKey);
    });
    await waitFor(() => expect(h.player().episode?.episodeKey).toBe(c!.episodeKey));
    expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: c!.episodeKey, playing: false });
    h.unmount();
  });

  it('remote clear of the whole queue unloads without echoing a null active episode', async () => {
    const h = renderPlayer();
    const keys = await queueKeys(h.host);
    await playAndWait(h, (await queueEpisodes(h.host))[0]!);
    const setsBefore = h.host.activeEpisodeSets.length;
    act(() => {
      h.host.simulateRemoteQueueRemove(...keys);
    });
    await waitFor(() => expect(h.player().episode).toBeNull());
    expect(h.host.activeEpisodeSets.length).toBe(setsBefore);
    h.unmount();
  });

  it('natural end-of-episode auto-advance plays the next one exactly once (no stop, no paused double-jump)', async () => {
    const h = renderPlayer();
    const [a, b, c] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    const mark = h.engine.calls.length;
    act(() => {
      h.engine.emitEnded();
    });
    await waitFor(() => expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: b!.episodeKey, playing: true }));
    await flush(60);
    expect(callsSince(h.engine, mark)).toEqual(['load', 'play']);
    expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: b!.episodeKey, playing: true });
    expect((await h.host.progress.get(a!.episodeKey))?.state).toBe('PLAYED');
    expect(await queueKeys(h.host)).toEqual([b!.episodeKey, c!.episodeKey]);
    // PLAYED is never overwritten by an IN_PROGRESS save from the removal path.
    const aSaves = h.host.progressSaves.filter((s) => s.episodeKey === a!.episodeKey);
    expect(aSaves.at(-1)?.state).toBe('PLAYED');
    h.unmount();
  });

  it('the last episode ending naturally leaves the finished episode loaded (no stop/unload)', async () => {
    const h = renderPlayer();
    const eps = await queueEpisodes(h.host);
    await act(async () => {
      await h.host.queue.remove(eps[1]!.episodeKey);
      await h.host.queue.remove(eps[2]!.episodeKey);
    });
    await playAndWait(h, eps[0]!);
    const mark = h.engine.calls.length;
    act(() => {
      h.engine.emitEnded();
    });
    await waitFor(async () => expect(await queueKeys(h.host)).toEqual([]));
    await flush(40);
    expect(callsSince(h.engine, mark)).toEqual([]);
    expect(h.player().episode?.episodeKey).toBe(eps[0]!.episodeKey);
    h.unmount();
  });
});

describe('Round 1 hardening: races, sync bursts and write-back', () => {
  it('a clean paused episode removed remotely is never re-saved (no stale HLC write-back)', async () => {
    const h = renderPlayer();
    const [a, b] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    act(() => {
      h.engine.emitPosition(90_000);
    });
    act(() => {
      h.player().pause();
    });
    await flush();
    const savesBefore = h.host.progressSaves.length;
    act(() => {
      h.host.simulateRemoteQueueRemove(a!.episodeKey);
    });
    await waitFor(() => expect(h.player().episode?.episodeKey).toBe(b!.episodeKey));
    await flush();
    expect(h.host.progressSaves.slice(savesBefore)).toEqual([]);
    h.unmount();
  });

  it('dual-event sync burst (remote removal + remote switch to an UNQUEUED episode): one stop, one paused load of it', async () => {
    const h = renderPlayer();
    const [a] = await queueEpisodes(h.host);
    const feeds = await h.host.feeds.list();
    const unqueued = (await h.host.episodes.list(feeds[1]!.feedKey, 'all')).items.find((r) => !r.inQueue)!.episode;
    await playAndWait(h, a!);
    act(() => {
      h.player().pause();
    });
    await flush();
    const mark = h.engine.calls.length;
    const setsBefore = h.host.activeEpisodeSets.length;
    act(() => {
      // Same order as the real hosts' `onDecisions`: queue-changed first, then active-episode-changed.
      h.host.simulateRemoteQueueRemove(a!.episodeKey);
      h.host.simulateRemoteActiveEpisode(unqueued.episodeKey, 'Desktop');
    });
    await waitFor(() => expect(h.player().episode?.episodeKey).toBe(unqueued.episodeKey));
    await flush(60);
    expect(callsSince(h.engine, mark)).toEqual(['stop', 'load']);
    expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: unqueued.episodeKey, playing: false });
    expect(h.host.activeEpisodeSets.length).toBe(setsBefore);
    h.unmount();
  });

  it('a slow stale playEpisode(A) never overwrites a newer playEpisode(B)', async () => {
    const h = renderPlayer();
    const [a, b] = await queueEpisodes(h.host);
    const original = h.host.playback.sourceFor.bind(h.host.playback);
    let releaseA: () => void = () => undefined;
    const gateA = new Promise<void>((r) => {
      releaseA = r;
    });
    (h.host.playback as { sourceFor: typeof original }).sourceFor = async (key) => {
      if (key === a!.episodeKey) await gateA;
      return original(key);
    };
    let pA: Promise<void> = Promise.resolve();
    act(() => {
      pA = h.player().playEpisode(a!);
    });
    await flush();
    await act(async () => {
      await h.player().playEpisode(b!);
    });
    await waitFor(() => expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: b!.episodeKey, playing: true }));
    await act(async () => {
      releaseA();
      await pA;
    });
    await flush();
    expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: b!.episodeKey, playing: true });
    expect(h.player().episode?.episodeKey).toBe(b!.episodeKey);
    expect(h.engine.calls.filter((c) => c === 'load')).toHaveLength(1);
    expect((await queueKeys(h.host))[0]).toBe(b!.episodeKey);
    h.unmount();
  });

  it('a paused jump superseded mid-engine.load by playEpisode(C) never writes ensureAtHead/active for the stale target', async () => {
    const h = renderPlayer();
    const [a, b, c] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    // Hold the promise of the next load (the paused jump to B) while keeping engine call order.
    const originalLoad = h.engine.load.bind(h.engine);
    let releaseLoad: () => void = () => undefined;
    let held = false;
    h.engine.load = async (item) => {
      const done = originalLoad(item);
      if (!held && item.episodeKey === b!.episodeKey) {
        held = true;
        await new Promise<void>((r) => {
          releaseLoad = r;
        });
      }
      return done;
    };
    act(() => {
      void h.host.queue.remove(a!.episodeKey);
    });
    await waitFor(() => expect(held).toBe(true));
    await act(async () => {
      await h.player().playEpisode(c!);
    });
    await waitFor(() => expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: c!.episodeKey, playing: true }));
    await act(async () => {
      releaseLoad();
    });
    await flush(60);
    expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: c!.episodeKey, playing: true });
    expect(h.player().episode?.episodeKey).toBe(c!.episodeKey);
    expect(h.host.getActiveEpisodeKey()).toBe(c!.episodeKey);
    expect(h.host.activeEpisodeSets).not.toContain(b!.episodeKey);
    expect((await queueKeys(h.host))[0]).toBe(c!.episodeKey);
    h.unmount();
  });

  it('cold-start hydration never overrides an episode the user started meanwhile', async () => {
    let restore: () => void = () => undefined;
    const h = renderPlayer((host) => {
      const keys = [...(host as unknown as { episodesMap: Map<string, Episode> }).episodesMap.keys()];
      host.simulateRemoteActiveEpisode(keys[1]!, 'Pixel 9');
      const original = host.progress.getActiveEpisode.bind(host.progress);
      const gate = new Promise<void>((r) => {
        restore = r;
      });
      (host.progress as { getActiveEpisode: typeof original }).getActiveEpisode = async () => {
        await gate;
        return original();
      };
    });
    const [a] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    await act(async () => {
      restore();
    });
    await flush(60);
    expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: a!.episodeKey, playing: true });
    expect(h.engine.calls.filter((c) => c === 'load')).toHaveLength(1);
    h.unmount();
  });

  it('notification skip on a 2-item queue never fires a redundant tail move', async () => {
    const h = renderPlayer();
    const [a, b, c] = await queueEpisodes(h.host);
    await act(async () => {
      await h.host.queue.remove(c!.episodeKey);
    });
    await playAndWait(h, a!);
    let moves = 0;
    const originalMove = h.host.queue.move.bind(h.host.queue);
    (h.host.queue as { move: typeof originalMove }).move = async (k, before) => {
      moves += 1;
      return originalMove(k, before);
    };
    act(() => {
      h.engine.emitRawState({ ...h.engine.getSnapshot(), episodeKey: b!.episodeKey, playing: true });
      h.engine.emitEvent({ type: 'nativeAdvanced', from: a!.episodeKey, to: b!.episodeKey });
    });
    await waitFor(async () => expect(await queueKeys(h.host)).toEqual([b!.episodeKey, a!.episodeKey]));
    await flush(40);
    expect(moves).toBe(0);
    h.unmount();
  });

  it('emptying a local-folder-only queue never clears the synced RSS active episode', async () => {
    const h = renderPlayer();
    const [a, b, c] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    expect(h.host.getActiveEpisodeKey()).toBe(a!.episodeKey);
    let localFeedKey = '';
    await act(async () => {
      localFeedKey = (await h.host.feeds.addLocalFolder({ ref: '/music/book', displayName: 'Book' })).feedKey;
    });
    expect(localFeedKey.startsWith('l_')).toBe(true);
    const local = (await h.host.episodes.list(localFeedKey, 'all')).items[0]!.episode;
    await playAndWait(h, local);
    // Local-folder episodes never enter the synced register.
    expect(h.host.getActiveEpisodeKey()).toBe(a!.episodeKey);
    await act(async () => {
      for (const k of [a!, b!, c!]) await h.host.queue.remove(k.episodeKey);
    });
    await flush();
    expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: local.episodeKey, playing: true });
    await act(async () => {
      await h.host.queue.clear();
    });
    await waitFor(() => expect(h.player().episode).toBeNull());
    expect(h.host.getActiveEpisodeKey()).toBe(a!.episodeKey);
    expect(h.host.activeEpisodeSets).not.toContain(null);
    h.unmount();
  });
});

describe('Req 1: synced active episode', () => {
  it('cold start loads the synced active episode paused at its saved position (no play, no echo)', async () => {
    let cKey = '';
    const h = renderPlayer((host) => {
      void host.queue.list().then((rows) => {
        cKey = rows[2]!.episode.episodeKey;
      });
    });
    // `prepare` ran before render; seed progress + remote active register, then remount.
    h.unmount();
    await waitFor(() => expect(cKey).not.toBe(''));
    const host = h.host;
    await host.progress.save({ episodeKey: cKey, positionMs: 654_000, state: 'IN_PROGRESS' });
    host.simulateRemoteActiveEpisode(cKey, 'Pixel 9');
    const engine = createMockPlayerEngine();
    let latest: PlayerContextValue | null = null;
    function Probe() {
      latest = usePlayer();
      return null;
    }
    const view = render(
      <HostProvider host={host}>
        <PlayerProvider engine={engine}>
          <Probe />
        </PlayerProvider>
      </HostProvider>,
    );
    await waitFor(() => expect(latest!.episode?.episodeKey).toBe(cKey));
    await flush();
    expect(engine.calls).toEqual(['load']);
    expect(engine.getSnapshot()).toMatchObject({ episodeKey: cKey, playing: false, positionMs: 654_000 });
    expect(latest!.snapshot.positionMs).toBe(654_000);
    expect(host.activeEpisodeSets).toEqual([]);

    // Ready to play: Play resumes the hydrated episode in place.
    await act(async () => {
      await latest!.play();
    });
    await waitFor(() => expect(engine.getSnapshot()).toMatchObject({ episodeKey: cKey, playing: true }));
    view.unmount();
  });

  it('cold start never overrides a track the engine already has (native restored / playing)', async () => {
    let restoredKey = '';
    const h = renderPlayer((host, engine) => {
      const ep = (host as unknown as { episodesMap: Map<string, Episode> }).episodesMap;
      const keys = [...ep.keys()];
      restoredKey = keys[0]!;
      host.simulateRemoteActiveEpisode(keys[1]!, 'Pixel 9');
      engine.emitRawState({ episodeKey: restoredKey, playing: false, buffering: false, positionMs: 5_000, speed: 1 });
    });
    await waitFor(() => expect(h.player().episode?.episodeKey).toBe(restoredKey));
    await flush(40);
    expect(h.engine.calls).toEqual([]);
    expect(h.player().episode?.episodeKey).toBe(restoredKey);
    h.unmount();
  });

  it('remote switch while paused loads it paused; while playing it is ignored; null clears only when paused', async () => {
    const h = renderPlayer();
    const [a, b, c] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    const setsAfterPlay = h.host.activeEpisodeSets.length;

    // Playing: remote switch is not adopted.
    act(() => {
      h.host.simulateRemoteActiveEpisode(b!.episodeKey, 'Pixel 9');
    });
    await flush(40);
    expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: a!.episodeKey, playing: true });

    // Paused: adopted, paused, at its saved position, without calling setActiveEpisode back.
    act(() => {
      h.player().pause();
    });
    await act(async () => {
      await h.host.progress.save({ episodeKey: c!.episodeKey, positionMs: 42_000, state: 'IN_PROGRESS' });
    });
    const mark = h.engine.calls.length;
    act(() => {
      h.host.simulateRemoteActiveEpisode(c!.episodeKey, 'Pixel 9');
    });
    await waitFor(() => expect(h.player().episode?.episodeKey).toBe(c!.episodeKey));
    await flush();
    expect(callsSince(h.engine, mark)).toEqual(['load']);
    expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: c!.episodeKey, playing: false, positionMs: 42_000 });
    expect(h.host.activeEpisodeSets.length).toBe(setsAfterPlay);
    // Remote adoption does not reorder the local queue either.
    expect((await queueKeys(h.host))[0]).toBe(a!.episodeKey);

    // Same key again: no-op.
    act(() => {
      h.host.simulateRemoteActiveEpisode(c!.episodeKey, 'Pixel 9');
    });
    await flush();
    expect(callsSince(h.engine, mark)).toEqual(['load']);

    // Remote clear while paused: unloads.
    act(() => {
      h.host.simulateRemoteActiveEpisode(null, 'Pixel 9');
    });
    await waitFor(() => expect(h.player().episode).toBeNull());
    expect(h.engine.calls.at(-1)).toBe('stop');
    expect(h.host.activeEpisodeSets.length).toBe(setsAfterPlay);

    // Remote clear while playing: ignored.
    await playAndWait(h, b!);
    act(() => {
      h.host.simulateRemoteActiveEpisode(null, 'Pixel 9');
    });
    await flush(40);
    expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: b!.episodeKey, playing: true });
    h.unmount();
  });

  it('local plays record the active episode once per switch (no-ops skipped by the host)', async () => {
    const h = renderPlayer();
    const [a, b] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    await playAndWait(h, a!);
    await playAndWait(h, b!);
    expect(h.host.activeEpisodeSets).toEqual([a!.episodeKey, b!.episodeKey]);
    expect(h.events.filter((e) => e.type === 'active-episode-changed' && !e.fromSync)).toHaveLength(2);
    h.unmount();
  });
});

describe('v0.1.41: swiping the loaded (downloaded, paused) episode out of the queue removes it', () => {
  /**
   * Simulates the pre-fix native race: `engine.stop()` + `engine.load(B)` while a stale native
   * `media-state(A)` arrives, which the old `NativeAudioEngine` turned into two bogus
   * (non-completed) `nativeAdvanced` events: B -> A (resurrecting A), then A -> B.
   */
  function injectStaleNativeAdvances(engine: MockPlayerEngine, removedKey: () => EpisodeKey): void {
    const originalLoad = engine.load.bind(engine);
    let stopped = false;
    const originalStop = engine.stop.bind(engine);
    engine.stop = () => {
      stopped = true;
      originalStop();
    };
    engine.load = async (item) => {
      const promise = originalLoad(item);
      if (stopped) {
        stopped = false;
        const a = removedKey();
        const b = item.episodeKey;
        const snapB = engine.getSnapshot();
        // Stale `media-state(A)` mid-load: engine snapshot briefly flips back to A.
        engine.emitRawState({ ...snapB, episodeKey: a });
        engine.emitEvent({ type: 'nativeAdvanced', from: b, to: a });
        // Then load(B)'s own state flips it back to B.
        engine.emitRawState(snapB);
        engine.emitEvent({ type: 'nativeAdvanced', from: a, to: b });
      }
      return promise;
    };
  }

  it('QueueList swipe-left on the loaded paused head: [A, B, C] -> [B, C], B loaded paused, A never resurrected', async () => {
    const { host, engine } = renderMiniPod({ width: 1024 });
    await screen.findByText('Syntax & Signal');
    fireEvent.click(screen.getByTestId('nav-rail-queue'));
    const [a, b, c] = (await host.queue.list()).map((r) => r.episode);
    // Load A and pause it (a downloaded file is prepared to READY even while paused).
    fireEvent.click(await screen.findByTestId('queue-row-0'));
    await waitFor(() => expect(engine.getSnapshot()).toMatchObject({ episodeKey: a!.episodeKey, playing: true }));
    act(() => {
      engine.pause();
    });
    await flush();
    expect(await queueKeys(host)).toEqual([a!.episodeKey, b!.episodeKey, c!.episodeKey]);
    injectStaleNativeAdvances(engine, () => a!.episodeKey);

    const row0 = screen.getByTestId('queue-row-0');
    act(() => {
      fireEvent.touchStart(row0, { touches: [{ clientX: 260, clientY: 120 }] });
      fireEvent.touchMove(row0, { touches: [{ clientX: 140, clientY: 120 }] });
      fireEvent.touchEnd(row0, { changedTouches: [{ clientX: 130, clientY: 120 }] });
    });

    await waitFor(() => expect(engine.getSnapshot()).toMatchObject({ episodeKey: b!.episodeKey, playing: false }));
    await flush(80);
    expect(await queueKeys(host)).toEqual([b!.episodeKey, c!.episodeKey]);
    expect(engine.getSnapshot()).toMatchObject({ episodeKey: b!.episodeKey, playing: false });
    expect(host.getActiveEpisodeKey()).toBe(b!.episodeKey);
    await waitFor(() => expect(within(screen.getByTestId('queue-row-0')).getByText(b!.title)).toBeInTheDocument());
    expect(screen.queryByText(a!.title)).toBeNull();
  });

  it('usePlayer: a stale non-completed nativeAdvanced pointing at a removed episode never re-queues it or moves the tail', async () => {
    const h = renderPlayer();
    const [a, b, c] = await queueEpisodes(h.host);
    await playAndWait(h, a!);
    act(() => {
      h.player().pause();
    });
    await flush();
    injectStaleNativeAdvances(h.engine, () => a!.episodeKey);
    let moves = 0;
    const originalMove = h.host.queue.move.bind(h.host.queue);
    (h.host.queue as { move: typeof originalMove }).move = async (k, before) => {
      moves += 1;
      return originalMove(k, before);
    };
    const headMark = h.host.ensureAtHeadCalls.length;

    await act(async () => {
      await h.host.queue.remove(a!.episodeKey);
    });
    await waitFor(() => expect(h.player().episode?.episodeKey).toBe(b!.episodeKey));
    await flush(80);

    expect(await queueKeys(h.host)).toEqual([b!.episodeKey, c!.episodeKey]);
    expect(h.host.ensureAtHeadCalls.slice(headMark)).not.toContain(a!.episodeKey);
    expect(moves).toBe(0);
    expect(h.engine.getSnapshot()).toMatchObject({ episodeKey: b!.episodeKey, playing: false });
    expect(h.player().episode?.episodeKey).toBe(b!.episodeKey);
    expect(h.host.getActiveEpisodeKey()).toBe(b!.episodeKey);

    // A late stale event (engine already on B) for the removed A is ignored as well.
    act(() => {
      h.engine.emitEvent({ type: 'nativeAdvanced', from: b!.episodeKey, to: a!.episodeKey });
    });
    await flush(40);
    expect(await queueKeys(h.host)).toEqual([b!.episodeKey, c!.episodeKey]);
    expect(h.player().episode?.episodeKey).toBe(b!.episodeKey);
    h.unmount();
  });
});
