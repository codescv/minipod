import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SPEED_MAX, SPEED_MIN, SPEED_PRESETS } from '@minipod/core';
import { HtmlAudioEngine } from '../player/HtmlAudioEngine';
import { clampSpeed, nextSpeedPreset, prevSpeedPreset } from '../player/PlayerEngine';
import { renderMiniPod } from './test-helpers';

describe('Player Controls, Chapters, Sleep Timer, Cross-Device Resume Undo & HtmlAudioEngine', () => {
  it('enforces 3 playback speed presets (0.8, 1.0, 1.5) in clampSpeed, nextSpeedPreset, and prevSpeedPreset', () => {
    expect(SPEED_MIN).toBe(0.8);
    expect(SPEED_MAX).toBe(1.5);
    expect(SPEED_PRESETS).toEqual([0.8, 1.0, 1.5]);

    expect(clampSpeed(Number.NaN)).toBe(1.0);
    expect(clampSpeed(0.5)).toBe(0.8);
    expect(clampSpeed(0.85)).toBe(0.8);
    expect(clampSpeed(0.95)).toBe(1.0);
    expect(clampSpeed(1.0)).toBe(1.0);
    expect(clampSpeed(1.4)).toBe(1.5);
    expect(clampSpeed(2.5)).toBe(1.5);

    expect(nextSpeedPreset(1.0)).toBe(1.5);
    expect(nextSpeedPreset(1.5)).toBe(0.8);
    expect(nextSpeedPreset(0.8)).toBe(1.0);

    expect(prevSpeedPreset(1.5)).toBe(1.0);
    expect(prevSpeedPreset(1.0)).toBe(0.8);
    expect(prevSpeedPreset(0.8)).toBe(1.5);
  });

  it('supports desktop transport, 3 speed presets (no slider), keyboard shortcuts, active chapter highlight + seek, and sanitized shownotes', async () => {
    const { host, engine } = renderMiniPod({ width: 1200 });

    fireEvent.click(await screen.findByText('Syntax & Signal'));
    const epRows = await screen.findAllByTestId(/^episode-row-/);
    fireEvent.click(epRows[0]!);

    await waitFor(() => {
      expect(engine.getSnapshot().playing).toBe(true);
    });
    expect(screen.getByTestId('desktop-now-playing-title')).toHaveTextContent(
      /42: Zero-Backend Sync/,
    );

    // Skip forward (+30s) and back (-10s) via buttons
    const posBefore = engine.getSnapshot().positionMs;
    fireEvent.click(screen.getByTestId('desktop-skip-forward-btn'));
    expect(engine.getSnapshot().positionMs).toBe(posBefore + 30_000);

    fireEvent.click(screen.getByTestId('desktop-skip-back-btn'));
    expect(engine.getSnapshot().positionMs).toBe(posBefore + 20_000);

    // Fine-grained speed slider and ± button are removed
    expect(screen.queryByTestId('desktop-speed-slider-btn')).toBeNull();
    expect(screen.queryByTestId('desktop-speed-slider')).toBeNull();
    expect(screen.queryByTestId('desktop-speed-popover')).toBeNull();

    // Cycle speed presets strictly through 1x -> 1.5x -> 0.8x -> 1x
    const speedBtn = screen.getByTestId('desktop-speed-btn');
    expect(speedBtn).toHaveTextContent('1×');
    expect(engine.getSnapshot().speed).toBe(1.0);
    fireEvent.click(speedBtn);
    expect(speedBtn).toHaveTextContent('1.5×');
    expect(engine.getSnapshot().speed).toBe(1.5);
    fireEvent.click(speedBtn);
    expect(speedBtn).toHaveTextContent('0.8×');
    expect(engine.getSnapshot().speed).toBe(0.8);
    fireEvent.click(speedBtn);
    expect(speedBtn).toHaveTextContent('1×');
    expect(engine.getSnapshot().speed).toBe(1.0);

    // Keyboard shortcuts: Space pauses/plays, J/L skip, [/] cycle speed presets, Q opens Queue
    fireEvent.keyDown(window, { key: ' ', code: 'Space' });
    expect(engine.getSnapshot().playing).toBe(false);
    fireEvent.keyDown(window, { key: ' ', code: 'Space' });
    expect(engine.getSnapshot().playing).toBe(true);

    const beforeKeySkip = engine.getSnapshot().positionMs;
    fireEvent.keyDown(window, { key: 'l' });
    expect(engine.getSnapshot().positionMs).toBe(beforeKeySkip + 30_000);
    fireEvent.keyDown(window, { key: 'j' });
    expect(engine.getSnapshot().positionMs).toBe(beforeKeySkip + 20_000);

    // ] steps forward: 1.0 -> 1.5 -> 0.8 -> 1.0
    fireEvent.keyDown(window, { key: ']' });
    expect(engine.getSnapshot().speed).toBe(1.5);
    expect(speedBtn).toHaveTextContent('1.5×');
    fireEvent.keyDown(window, { key: ']' });
    expect(engine.getSnapshot().speed).toBe(0.8);
    expect(speedBtn).toHaveTextContent('0.8×');
    fireEvent.keyDown(window, { key: ']' });
    expect(engine.getSnapshot().speed).toBe(1.0);
    expect(speedBtn).toHaveTextContent('1×');

    // [ steps backward: 1.0 -> 0.8 -> 1.5 -> 1.0
    fireEvent.keyDown(window, { key: '[' });
    expect(engine.getSnapshot().speed).toBe(0.8);
    expect(speedBtn).toHaveTextContent('0.8×');
    fireEvent.keyDown(window, { key: '[' });
    expect(engine.getSnapshot().speed).toBe(1.5);
    expect(speedBtn).toHaveTextContent('1.5×');
    fireEvent.keyDown(window, { key: '[' });
    expect(engine.getSnapshot().speed).toBe(1.0);
    expect(speedBtn).toHaveTextContent('1×');

    fireEvent.keyDown(window, { key: 'q' });
    expect(await screen.findByTestId('queue-screen')).toBeInTheDocument();

    // Open Chapters SideSheet, verify active chapter highlight & tap-to-seek
    fireEvent.click(screen.getByTestId('desktop-chapters-btn'));
    expect(await screen.findByTestId('desktop-side-sheet')).toBeInTheDocument();
    expect(await screen.findByTestId('chapters-list')).toBeInTheDocument();

    // At ~527s (8m47s), chapter index 1 (starts at 360_000ms) is active
    expect(screen.getByTestId('chapter-item-1')).toHaveAttribute('aria-current', 'true');

    // Click chapter 2 (starts at 1_080_000ms = 18:00) -> seeks immediately
    fireEvent.click(screen.getByTestId('chapter-item-2'));
    expect(engine.getSnapshot().positionMs).toBe(1_080_000);
    expect(screen.getByTestId('chapter-item-2')).toHaveAttribute('aria-current', 'true');

    // Switch SideSheet to Shownotes and click external link -> intercepted by `host.files.openExternal`
    fireEvent.click(screen.getByTestId('sidesheet-tab-shownotes'));
    const shownotes = await screen.findByTestId('shownotes-content');
    const link = shownotes.querySelector('a')!;
    fireEvent.click(link);
    expect(host.openedExternalUrls).toContain('https://antennapod.org');
  });

  it('handles Sleep Timer countdown + 60s fade-out, End-of-episode auto-advance suppression, and Cross-Device Resume Undo snackbar', async () => {
    const { host, engine } = renderMiniPod({ width: 1024 });

    fireEvent.click(await screen.findByText('Syntax & Signal'));
    const epRows = await screen.findAllByTestId(/^episode-row-/);
    fireEvent.click(epRows[0]!);
    await waitFor(() => expect(engine.getSnapshot().playing).toBe(true));

    const loadedKey = engine.getSnapshot().episodeKey!;
    const localPos = engine.getSnapshot().positionMs;

    // 1a. While actively playing, cross-device resume hint MUST NOT interrupt playback with `seekTo`;
    // instead it offers a manual Jump snackbar button (SYNC-P1-05).
    const savesBeforePlayingSync = host.progressSaves.length;
    act(() => {
      host.simulateRemoteProgress(loadedKey, 900_000, 'Pixel 9');
    });
    expect(engine.getSnapshot().positionMs).toBe(localPos);
    expect(host.progressSaves.length).toBe(savesBeforePlayingSync);
    const playingSnackbar = await screen.findByTestId('snackbar');
    expect(playingSnackbar).toHaveTextContent('Pixel 9 is at 15:00');
    expect(screen.getByTestId('snackbar-action')).toHaveTextContent('Jump');

    // 1b. While paused, cross-device resume hint auto-seeks WITHOUT echoing `host.progress.save`
    // (zero ping-pong, SYNC-P1-05) and shows Undo snackbar.
    act(() => {
      engine.pause();
    });
    await waitFor(() => expect(engine.getSnapshot().playing).toBe(false));
    const pausedPos = engine.getSnapshot().positionMs;
    const savesBeforePausedSync = host.progressSaves.length;

    // 1b0. Paused with zero further interaction -> `pagehide` MUST NOT flush stale progress (SYNC-P1-06)
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(host.progressSaves.length).toBe(savesBeforePausedSync);

    act(() => {
      host.simulateRemoteProgress(loadedKey, 900_000, 'Pixel 9');
    });

    expect(engine.getSnapshot().positionMs).toBe(900_000);
    expect(host.progressSaves.length).toBe(savesBeforePausedSync);
    const snackbar = await screen.findByTestId('snackbar');
    expect(snackbar).toHaveTextContent('Resumed from Pixel 9 at 15:00');

    // NativeAudioEngine event order: `state` (no seeked) -> `position@target` -> async `state{seeked:true}`
    // echo #1 -> optional `SEEK_ADJUSTMENT` `state{seeked:true}` echo #2 MUST ALL be suppressed (zero ping-pong!)
    const durForEcho = engine.getSnapshot().durationMs;
    act(() => {
      engine.emitRawState({
        episodeKey: loadedKey,
        playing: false,
        buffering: false,
        positionMs: 900_000,
        speed: 1,
        ...(durForEcho !== undefined ? { durationMs: durForEcho } : {}),
      });
      engine.emitPosition(900_000);
      engine.emitRawState(
        {
          episodeKey: loadedKey,
          playing: false,
          buffering: false,
          positionMs: 900_000,
          speed: 1,
          ...(durForEcho !== undefined ? { durationMs: durForEcho } : {}),
        },
        { seeked: true },
      );
      engine.emitRawState(
        {
          episodeKey: loadedKey,
          playing: false,
          buffering: false,
          positionMs: 900_400,
          speed: 1,
          ...(durForEcho !== undefined ? { durationMs: durForEcho } : {}),
        },
        { seeked: true },
      );
    });
    expect(host.progressSaves.length).toBe(savesBeforePausedSync);

    // Real lock-screen/OS seek to a different position (>2s away) within the same window
    // MUST still be persisted immediately!
    const savesBeforeOsSeek = host.progressSaves.length;
    act(() => {
      engine.emitRawState(
        {
          episodeKey: loadedKey,
          playing: false,
          buffering: false,
          positionMs: 1_200_000,
          speed: 1,
          ...(durForEcho !== undefined ? { durationMs: durForEcho } : {}),
        },
        { seeked: true },
      );
    });
    expect(host.progressSaves.length).toBe(savesBeforeOsSeek + 1);
    expect(host.progressSaves[host.progressSaves.length - 1]?.positionMs).toBe(1_200_000);

    // Clicking Undo seeks back to pausedPos and invokes `host.sync.undoResume` (and NOT plain `progress.save`)
    const savesBeforeUndo = host.progressSaves.length;
    fireEvent.click(screen.getByTestId('snackbar-action'));
    expect(engine.getSnapshot().positionMs).toBe(pausedPos);
    await waitFor(() => {
      expect(
        host.progressSaves.some(
          (s) => s.episodeKey === loadedKey && s.positionMs === pausedPos && s.flush === true,
        ),
      ).toBe(true);
    });
    // Only the single undoResume call was recorded (no extra non-flush progress.save echo)
    expect(host.progressSaves.length).toBe(savesBeforeUndo + 1);

    // 1c. Receiving `fromSync` PLAYED while paused suppresses `pagehide` IN_PROGRESS flush (SYNC-P1-06)
    const savesBeforePlayedSync = host.progressSaves.length;
    act(() => {
      host.emit({
        type: 'progress-changed',
        episodeKey: loadedKey,
        fromSync: { deviceName: 'Pixel 9', positionMs: 0, state: 'PLAYED' },
      });
    });
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    expect(host.progressSaves.length).toBe(savesBeforePlayedSync);

    // Resume playback for sleep timer assertions below
    await act(async () => {
      await engine.play();
    });
    await waitFor(() => expect(engine.getSnapshot().playing).toBe(true));

    // 2. Sleep timer 15 min: fades volume in final 60s and pauses at 0s
    fireEvent.click(screen.getByTestId('desktop-sleep-btn'));
    fireEvent.click(await screen.findByTestId('sleep-opt-15'));

    act(() => {
      engine.advanceSleepClock(14 * 60_000 + 30_000); // 30s remaining -> 0.5 fade factor
    });
    expect(engine.volumeFactor).toBeCloseTo(0.5, 1);
    expect(engine.getSnapshot().playing).toBe(true);

    act(() => {
      engine.advanceSleepClock(31_000); // expired -> pauses & restores volumeFactor = 1
    });
    expect(engine.getSnapshot().playing).toBe(false);
    expect(engine.volumeFactor).toBe(1);

    // 3. Sleep timer `End of episode`: suppresses auto-advance when current episode finishes
    await act(async () => {
      await engine.play();
    });
    fireEvent.click(screen.getByTestId('desktop-sleep-btn'));
    fireEvent.click(await screen.findByTestId('sleep-opt-episode'));

    act(() => {
      engine.emitEnded();
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(engine.getSnapshot().playing).toBe(false);
    expect(engine.getSnapshot().episodeKey).toBe(loadedKey);
  });

  it('HtmlAudioEngine flushes progress with fetch keepalive on pagehide', async () => {
    const fetchSpy = vi.fn<typeof fetch>(() => Promise.resolve(new Response('{}')));
    const htmlEngine = new HtmlAudioEngine({
      flushUrl: '/api/progress/save',
      fetchImpl: fetchSpy,
    });

    await htmlEngine.load({
      episodeKey: 'e_test123',
      source: { kind: 'url', url: 'https://cdn.example.org/ep.mp3', mime: 'audio/mpeg' },
      startMs: 125_000,
      speed: 1.25,
      mediaType: 'AUDIO',
      metadata: { title: 'Test Ep', durationMs: 600_000 },
    });

    // A paused load (cold start / synced active episode) with zero interaction never flushes:
    // the saved position must not be re-stamped over newer remote progress on tab close.
    window.dispatchEvent(new Event('pagehide'));
    expect(fetchSpy).not.toHaveBeenCalled();
    // `preload="metadata"` paused loads stop reporting "buffering" once metadata arrived.
    document.querySelectorAll('audio').forEach((el) => el.dispatchEvent(new Event('loadedmetadata')));
    expect(htmlEngine.getSnapshot().buffering).toBe(false);

    htmlEngine.seekTo(125_000);
    window.dispatchEvent(new Event('pagehide'));

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('/api/progress/save');
    expect(init?.keepalive).toBe(true);
    expect(JSON.parse(String(init?.body))).toMatchObject({
      episodeKey: 'e_test123',
      positionMs: 125_000,
      durationMs: 600_000,
      state: 'IN_PROGRESS',
      flush: true,
    });

    htmlEngine.dispose();
  });

  it('displays feed artwork fallback on DesktopPlayerBar when episode.imageUrl is absent', async () => {
    const desktop = renderMiniPod({ width: 1200 });
    fireEvent.click(await screen.findByText('Syntax & Signal'));
    expect(await screen.findByTestId('podcast-detail-screen')).toBeInTheDocument();
    const feeds = await desktop.host.feeds.list();
    const syntax = feeds.find((f) => f.title === 'Syntax & Signal')!;
    const page = await desktop.host.episodes.list(syntax.feedKey, 'all');
    const ep39NoArt = page.items[3]!.episode;
    fireEvent.click(await screen.findByTestId(`episode-row-${ep39NoArt.episodeKey}`));
    await waitFor(() => expect(desktop.engine.getSnapshot().playing).toBe(true));

    const desktopCover = screen.getByTestId('desktop-cover-btn') as HTMLImageElement;
    expect(desktopCover.tagName).toBe('IMG');
    expect(desktopCover.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(desktopCover.getAttribute('src')).toBe(syntax.imageUrl);
  });

  it('displays episode artwork on ExpandedPlayer & MiniPlayer with proxy -> feed -> placeholder fallback on error and keeps playback alive across navigation', async () => {
    const mobile = renderMiniPod({ width: 390 });
    await screen.findByText('Syntax & Signal');

    const feeds = await mobile.host.feeds.list();
    const syntax = feeds.find((f) => f.title === 'Syntax & Signal')!;
    const brokenEpUrl = 'https://cdn.broken.example.org/ep-art.jpg';
    const feedCoverUrl = 'https://cdn.feed.example.org/podcast-cover.jpg';

    // Patch host.feeds.get & host.episodes.list for syntax.feedKey to return HTTP URLs so we exercise the full 4-step candidate chain
    const origGetFeed = mobile.host.feeds.get.bind(mobile.host.feeds);
    vi.spyOn(mobile.host.feeds, 'get').mockImplementation(async (fk) => {
      if (fk === syntax.feedKey) {
        return { ...syntax, feedKey: fk, imageUrl: feedCoverUrl };
      }
      return origGetFeed(fk);
    });
    const origListEpisodes = mobile.host.episodes.list.bind(mobile.host.episodes);
    const page = await origListEpisodes(syntax.feedKey, 'all');
    const epWithBrokenArt = {
      ...page.items[3]!.episode,
      imageUrl: brokenEpUrl,
    };
    vi.spyOn(mobile.host.episodes, 'list').mockImplementation(async (fk, filter, cursor) => {
      if (fk === syntax.feedKey) {
        return { items: [{ ...page.items[3]!, episode: epWithBrokenArt }] };
      }
      return origListEpisodes(fk, filter, cursor);
    });

    // Open Syntax & Signal and play the episode by tapping the row directly
    fireEvent.click(screen.getByTestId(`feed-tile-${syntax.feedKey}`));
    expect(await screen.findByTestId('podcast-detail-screen')).toBeInTheDocument();
    fireEvent.click(await screen.findByTestId(`episode-row-${epWithBrokenArt.episodeKey}`));
    await waitFor(() => expect(mobile.engine.getSnapshot().playing).toBe(true));

    // MiniPlayer shows episode artwork with referrerPolicy="no-referrer"
    const miniImg = (await screen.findByTestId('mini-player-artwork-img')) as HTMLImageElement;
    expect(miniImg.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(miniImg.getAttribute('src')).toBe(brokenEpUrl);

    // Open ExpandedPlayer and verify 3 speed presets (1x -> 1.5x -> 0.8x -> 1x) + absence of slider controls
    fireEvent.click(screen.getByTestId('mini-player'));
    const expandedImg = (await screen.findByTestId('expanded-artwork-img')) as HTMLImageElement;
    expect(expandedImg.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(expandedImg.getAttribute('src')).toBe(brokenEpUrl);

    expect(screen.queryByTestId('expanded-speed-slider-toggle')).toBeNull();
    expect(screen.queryByTestId('expanded-speed-slider')).toBeNull();
    const expandedSpeedBtn = screen.getByTestId('expanded-speed-btn');
    expect(expandedSpeedBtn).toHaveTextContent('1×');
    fireEvent.click(expandedSpeedBtn);
    expect(expandedSpeedBtn).toHaveTextContent('1.5×');
    expect(mobile.engine.getSnapshot().speed).toBe(1.5);
    fireEvent.click(expandedSpeedBtn);
    expect(expandedSpeedBtn).toHaveTextContent('0.8×');
    expect(mobile.engine.getSnapshot().speed).toBe(0.8);
    fireEvent.click(expandedSpeedBtn);
    expect(expandedSpeedBtn).toHaveTextContent('1×');
    expect(mobile.engine.getSnapshot().speed).toBe(1.0);

    // Error 1 -> falls back to `/api/image-proxy?url=<episode.imageUrl>`
    fireEvent.error(expandedImg);
    expect(screen.getByTestId('expanded-artwork-img').getAttribute('src')).toBe(
      `/api/image-proxy?url=${encodeURIComponent(brokenEpUrl)}`,
    );

    // Error 2 -> falls back to `feed.imageUrl`
    fireEvent.error(screen.getByTestId('expanded-artwork-img'));
    expect(screen.getByTestId('expanded-artwork-img').getAttribute('src')).toBe(feedCoverUrl);

    // Error 3 -> falls back to `/api/image-proxy?url=<feed.imageUrl>`
    fireEvent.error(screen.getByTestId('expanded-artwork-img'));
    expect(screen.getByTestId('expanded-artwork-img').getAttribute('src')).toBe(
      `/api/image-proxy?url=${encodeURIComponent(feedCoverUrl)}`,
    );

    // Error 4 -> clean podcast-initial placeholder (no broken <img> element left in ExpandedPlayer)
    fireEvent.error(screen.getByTestId('expanded-artwork-img'));
    expect(screen.queryByTestId('expanded-artwork-img')).not.toBeInTheDocument();
    const expandedPlaceholder = screen
      .getByTestId('expanded-player')
      .querySelector('.m-expanded-player__artwork-wrap .m-artwork-placeholder');
    expect(expandedPlaceholder).not.toBeNull();
    expect(expandedPlaceholder).toHaveAttribute('data-placeholder-kind', 'initial');
    expect(expandedPlaceholder).toHaveTextContent('S');

    // Closing ExpandedPlayer and navigating across screens keeps playback running uninterrupted
    fireEvent.click(screen.getByTestId('expanded-collapse-btn'));
    await waitFor(() => expect(screen.queryByTestId('expanded-player')).not.toBeInTheDocument());
    expect(mobile.engine.getSnapshot().playing).toBe(true);

    fireEvent.click(screen.getByTestId('detail-back-btn'));
    expect(await screen.findByTestId('subscriptions-screen')).toBeInTheDocument();
    expect(mobile.engine.getSnapshot().playing).toBe(true);

    fireEvent.click(screen.getByTestId('nav-bar-queue'));
    expect(await screen.findByTestId('queue-screen')).toBeInTheDocument();
    expect(mobile.engine.getSnapshot().playing).toBe(true);

    fireEvent.click(screen.getByTestId('nav-bar-subscriptions'));
    expect(await screen.findByTestId('subscriptions-screen')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('subs-add-fab'));
    expect(await screen.findByTestId('add-search-screen')).toBeInTheDocument();
    expect(mobile.engine.getSnapshot().playing).toBe(true);

    vi.restoreAllMocks();
  });

  it('HtmlAudioEngine keeps media elements attached inside hidden document.body park when video surface detaches on ExpandedPlayer close', async () => {
    const htmlEngine = new HtmlAudioEngine();

    await htmlEngine.load({
      episodeKey: 'e_vid_bg',
      source: { kind: 'url', url: 'https://cdn.example.org/40.mp4', mime: 'video/mp4' },
      startMs: 0,
      speed: 1,
      mediaType: 'VIDEO',
      metadata: { title: 'Video Ep', durationMs: 300_000 },
    });

    const park = document.body.querySelector('[data-minipod-media-park="true"]');
    expect(park).not.toBeNull();
    const videoEl = park!.querySelector('video')!;
    expect(videoEl).not.toBeNull();
    expect(document.body.contains(videoEl)).toBe(true);

    // Attach visible surface (ExpandedPlayer opens)
    const surface = document.createElement('div');
    document.body.appendChild(surface);
    htmlEngine.attachVideoSurface(surface);
    expect(surface.contains(videoEl)).toBe(true);

    // Detach visible surface (ExpandedPlayer closes -> ref callback passes `null`)
    htmlEngine.attachVideoSurface(null);
    surface.remove();

    // `<video>` is reparented back into the hidden park inside `document.body`, NEVER detached from Document!
    expect(park!.contains(videoEl)).toBe(true);
    expect(document.body.contains(videoEl)).toBe(true);

    htmlEngine.dispose();
    expect(document.body.querySelector('[data-minipod-media-park="true"]')).toBeNull();
  });

  it('supports direct change seeking and smooth pointer-drag scrubbing without snapping back on live playback ticks in ExpandedPlayer', async () => {
    const mobile = renderMiniPod({ width: 390 });
    fireEvent.click(await screen.findByText('Syntax & Signal'));
    const mobileEpRows = await screen.findAllByTestId(/^episode-row-/);
    fireEvent.click(mobileEpRows[0]!);
    await waitFor(() => expect(mobile.engine.getSnapshot().playing).toBe(true));

    fireEvent.click(await screen.findByTestId('mini-player'));
    const expandedSlider = (await screen.findByTestId('expanded-seek-slider')) as HTMLInputElement;

    const mobileSeekSpy = vi.spyOn(mobile.engine, 'seekTo');

    // Direct change (keyboard / accessibility / non-pointer) seeks immediately
    fireEvent.change(expandedSlider, { target: { value: '60000' } });
    expect(mobileSeekSpy).toHaveBeenCalledTimes(1);
    expect(mobileSeekSpy).toHaveBeenLastCalledWith(60_000);
    expect(mobile.engine.getSnapshot().positionMs).toBe(60_000);
    expect(expandedSlider.value).toBe('60000');

    mobileSeekSpy.mockClear();

    // Pointer drag: pointerDown -> multiple drag changes while live 1s playback ticks arrive -> pointerUp
    fireEvent.pointerDown(expandedSlider);
    fireEvent.change(expandedSlider, { target: { value: '120000' } });
    expect(expandedSlider.value).toBe('120000');
    expect(screen.getByTestId('expanded-player')).toHaveTextContent('2:00');
    expect(mobileSeekSpy).not.toHaveBeenCalled();

    // Live 1s playback tick arrives mid-drag at old position 61_000ms -> slider & clock MUST NOT snap back!
    act(() => {
      mobile.engine.emitPosition(61_000);
    });
    expect(expandedSlider.value).toBe('120000');
    expect(screen.getByTestId('expanded-player')).toHaveTextContent('2:00');

    // Continue dragging to 245_000ms (4:05)
    fireEvent.change(expandedSlider, { target: { value: '245000' } });
    expect(expandedSlider.value).toBe('245000');
    expect(screen.getByTestId('expanded-player')).toHaveTextContent('4:05');
    expect(mobileSeekSpy).not.toHaveBeenCalled();

    // Release finger -> commits a single seekTo(245_000)
    fireEvent.pointerUp(expandedSlider);
    expect(mobileSeekSpy).toHaveBeenCalledTimes(1);
    expect(mobileSeekSpy).toHaveBeenCalledWith(245_000);
    expect(mobile.engine.getSnapshot().positionMs).toBe(245_000);
    expect(expandedSlider.value).toBe('245000');
  });

  it('supports direct change seeking and smooth pointer-drag scrubbing without snapping back on live playback ticks in DesktopPlayerBar', async () => {
    const desktop = renderMiniPod({ width: 1200 });
    fireEvent.click(await screen.findByText('Syntax & Signal'));
    const desktopEpRows = await screen.findAllByTestId(/^episode-row-/);
    fireEvent.click(desktopEpRows[0]!);
    await waitFor(() => expect(desktop.engine.getSnapshot().playing).toBe(true));

    const desktopSlider = screen.getByTestId('desktop-seek-slider') as HTMLInputElement;
    const desktopSeekSpy = vi.spyOn(desktop.engine, 'seekTo');

    fireEvent.change(desktopSlider, { target: { value: '90000' } });
    expect(desktopSeekSpy).toHaveBeenCalledTimes(1);
    expect(desktopSeekSpy).toHaveBeenCalledWith(90_000);
    expect(desktop.engine.getSnapshot().positionMs).toBe(90_000);

    desktopSeekSpy.mockClear();

    fireEvent.pointerDown(desktopSlider);
    fireEvent.change(desktopSlider, { target: { value: '180000' } });
    act(() => {
      desktop.engine.emitPosition(91_000);
    });
    expect(desktopSlider.value).toBe('180000');
    fireEvent.change(desktopSlider, { target: { value: '300000' } });
    expect(desktopSeekSpy).not.toHaveBeenCalled();

    fireEvent.pointerUp(desktopSlider);
    expect(desktopSeekSpy).toHaveBeenCalledTimes(1);
    expect(desktopSeekSpy).toHaveBeenCalledWith(300_000);
    expect(desktop.engine.getSnapshot().positionMs).toBe(300_000);
    expect(desktopSlider.value).toBe('300000');
  });
});
