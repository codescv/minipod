/**
 * Regression tests for iOS WKWebView long-press context menu disappearing on finger release:
 * - Delayed compatibility `mousedown` on the row after `touchend` / touch `pointerup` must not close the menu.
 * - Delayed compatibility `click` hitting the `.m-menu__item` directly under the finger must not close or trigger it.
 * - `pointercancel` arriving after the 450 ms long-press already fired must not clear `longPressedRef`.
 * - Tiny thumb-roll micro-scrolls (< 12 px) on `.m-shell__stage` before a new press must not dismiss the menu.
 * - Real subsequent taps (inside a menu item or outside to dismiss) work immediately with zero delay.
 */
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderMiniPod } from './test-helpers';

function makeTouchPointerEvent(
  type: 'pointerdown' | 'pointerup' | 'pointercancel',
  x: number,
  y: number,
): Event {
  const ev = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    clientX: x,
    clientY: y,
  });
  Object.defineProperty(ev, 'pointerType', { value: 'touch', configurable: true });
  return ev;
}

function makeTouchEvent(
  type: 'touchstart' | 'touchend' | 'touchcancel',
  x: number,
  y: number,
): Event {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  const touch = { clientX: x, clientY: y, identifier: 1 };
  Object.defineProperty(ev, 'touches', {
    value: type === 'touchstart' ? [touch] : [],
    configurable: true,
  });
  Object.defineProperty(ev, 'changedTouches', {
    value: [touch],
    configurable: true,
  });
  return ev;
}

describe('iOS WKWebView long-press context menu release guards', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if ('PointerEvent' in window) {
      delete (window as unknown as Record<string, unknown>).PointerEvent;
    }
  });

  it('keeps ep-context-menu open when iOS WKWebView emits compatibility mousedown/click on finger release, and allows immediate real tap afterwards', async () => {
    // Simulate real iOS WKWebView where PointerEvent exists.
    Object.defineProperty(window, 'PointerEvent', {
      value: MouseEvent,
      configurable: true,
      writable: true,
    });

    const { host, engine } = renderMiniPod({ width: 390 });
    await screen.findByText('Syntax & Signal');
    const feeds = await host.feeds.list();
    fireEvent.click(screen.getByTestId(`feed-tile-${feeds[0]!.feedKey}`));
    const page = await host.episodes.list(feeds[0]!.feedKey, 'all');
    const ep = page.items[0]!.episode;
    const row = await screen.findByTestId(`episode-row-${ep.episodeKey}`);

    vi.useFakeTimers();
    // 1. Finger down on row
    fireEvent(row, makeTouchPointerEvent('pointerdown', 220, 300));
    fireEvent(row, makeTouchEvent('touchstart', 220, 300));

    // 2. Hold >= 450 ms -> menu portals in while finger is still pressed
    act(() => {
      vi.advanceTimersByTime(460);
    });
    expect(screen.getByTestId('ep-context-menu')).toBeInTheDocument();

    // 3. Hold another 400 ms (user sees menu, then lifts finger)
    act(() => {
      vi.advanceTimersByTime(400);
    });
    fireEvent(row, makeTouchPointerEvent('pointerup', 220, 300));
    const touchEndEv = makeTouchEvent('touchend', 220, 300);
    fireEvent(row, touchEndEv);
    expect(touchEndEv.defaultPrevented).toBe(true);

    // 4. iOS WKWebView emits delayed compatibility mousedown on the row AND ghost click on item 0
    act(() => {
      vi.advanceTimersByTime(30);
    });
    fireEvent.mouseDown(row, { clientX: 220, clientY: 300 });
    expect(screen.getByTestId('ep-context-menu')).toBeInTheDocument();

    const queueBtn = screen.getByTestId(`ep-queue-btn-${ep.episodeKey}`);
    fireEvent.click(queueBtn);
    // Ghost click on the item directly under the finger must be suppressed!
    expect(screen.getByTestId('ep-context-menu')).toBeInTheDocument();
    expect(engine.getSnapshot().playing).toBe(false);

    // Ghost click on underlying row must also not play the episode
    fireEvent.click(row);
    expect(screen.getByTestId('ep-context-menu')).toBeInTheDocument();
    expect(engine.getSnapshot().playing).toBe(false);

    // 5. Real user tap on "View details" just 100 ms later works immediately!
    act(() => {
      vi.advanceTimersByTime(100);
    });
    const detailsBtn = screen.getByTestId(`ep-view-details-${ep.episodeKey}`);
    fireEvent(detailsBtn, makeTouchPointerEvent('pointerdown', 220, 360));
    fireEvent(detailsBtn, makeTouchEvent('touchstart', 220, 360));
    fireEvent(detailsBtn, makeTouchPointerEvent('pointerup', 220, 360));
    fireEvent(detailsBtn, makeTouchEvent('touchend', 220, 360));
    fireEvent.click(detailsBtn);
    vi.useRealTimers();

    expect(screen.queryByTestId('ep-context-menu')).not.toBeInTheDocument();
    expect(await screen.findByTestId('episode-detail-sheet')).toBeInTheDocument();
  });

  it('survives mid-hold pointercancel + fallback mousedown (when PointerEvent is absent) and dismisses cleanly on outside pointerdown', async () => {
    const { host, engine } = renderMiniPod({ width: 390 });
    await screen.findByText('Syntax & Signal');
    const feeds = await host.feeds.list();
    fireEvent.click(screen.getByTestId(`feed-tile-${feeds[0]!.feedKey}`));
    const page = await host.episodes.list(feeds[0]!.feedKey, 'all');
    const ep = page.items[0]!.episode;
    const row = await screen.findByTestId(`episode-row-${ep.episodeKey}`);

    vi.useFakeTimers();
    fireEvent(row, makeTouchPointerEvent('pointerdown', 180, 260));
    fireEvent(row, makeTouchEvent('touchstart', 180, 260));
    act(() => {
      vi.advanceTimersByTime(460);
    });
    expect(screen.getByTestId('ep-context-menu')).toBeInTheDocument();

    // iOS fires pointercancel at ~500 ms while finger is still down
    act(() => {
      vi.advanceTimersByTime(50);
    });
    fireEvent(row, makeTouchPointerEvent('pointercancel', 180, 260));
    // Finger lifts -> touchend + delayed mousedown + click
    const touchEndEv = makeTouchEvent('touchend', 180, 260);
    fireEvent(row, touchEndEv);
    expect(touchEndEv.defaultPrevented).toBe(true);
    fireEvent.mouseDown(row, { clientX: 180, clientY: 260 });
    fireEvent.click(row);

    expect(screen.getByTestId('ep-context-menu')).toBeInTheDocument();
    expect(engine.getSnapshot().playing).toBe(false);

    // Real outside tap dismisses immediately
    fireEvent(document.body, makeTouchPointerEvent('pointerdown', 20, 20));
    vi.useRealTimers();

    expect(screen.queryByTestId('ep-context-menu')).not.toBeInTheDocument();
  });

  it('ignores tiny thumb-roll micro-scrolls (< 12 px) on lift, but dismisses on real scroll (>= 12 px)', async () => {
    const { host } = renderMiniPod({ width: 390 });
    await screen.findByText('Syntax & Signal');
    const feeds = await host.feeds.list();
    fireEvent.click(screen.getByTestId(`feed-tile-${feeds[0]!.feedKey}`));
    const page = await host.episodes.list(feeds[0]!.feedKey, 'all');
    const ep = page.items[0]!.episode;
    const row = await screen.findByTestId(`episode-row-${ep.episodeKey}`);
    const stage = document.querySelector('.m-shell__stage') as HTMLElement;
    expect(stage).not.toBeNull();
    stage.scrollTop = 100;

    vi.useFakeTimers();
    fireEvent(row, makeTouchPointerEvent('pointerdown', 180, 260));
    act(() => {
      vi.advanceTimersByTime(460);
    });
    expect(screen.getByTestId('ep-context-menu')).toBeInTheDocument();

    // 4 px thumb-roll micro-scroll on release -> menu stays open
    stage.scrollTop = 104;
    fireEvent.scroll(stage);
    expect(screen.getByTestId('ep-context-menu')).toBeInTheDocument();

    // Real 30 px scroll -> menu closes
    stage.scrollTop = 130;
    fireEvent.scroll(stage);
    vi.useRealTimers();

    expect(screen.queryByTestId('ep-context-menu')).not.toBeInTheDocument();
  });

  it('protects SubscriptionsGrid tile long-press menu across pointercancel and touch release', async () => {
    const { host } = renderMiniPod({ width: 390 });
    await screen.findByText('Syntax & Signal');
    const feeds = await host.feeds.list();
    const tile = screen.getByTestId(`feed-tile-${feeds[0]!.feedKey}`);

    vi.useFakeTimers();
    fireEvent(tile, makeTouchPointerEvent('pointerdown', 90, 180));
    act(() => {
      vi.advanceTimersByTime(460);
    });
    expect(screen.getByTestId('subs-context-menu')).toBeInTheDocument();

    // Duplicate native contextmenu right after 450 ms long-press with (0, 0) must not jump menu
    fireEvent.contextMenu(tile, { clientX: 0, clientY: 0 });
    fireEvent(tile, makeTouchPointerEvent('pointercancel', 90, 180));
    fireEvent(tile, makeTouchEvent('touchend', 90, 180));
    fireEvent.mouseDown(tile, { clientX: 90, clientY: 180 });
    fireEvent.click(tile);
    vi.useRealTimers();

    expect(screen.getByTestId('subs-context-menu')).toBeInTheDocument();
    expect(screen.queryByTestId('podcast-detail-screen')).not.toBeInTheDocument();

    // Real tap on first menu item works
    const openBtn = screen.getByTestId('subs-context-menu').querySelector('[role="menuitem"]')!;
    fireEvent(openBtn, makeTouchPointerEvent('pointerdown', 100, 200));
    fireEvent.click(openBtn);
    await waitFor(() => {
      expect(screen.queryByTestId('subs-context-menu')).not.toBeInTheDocument();
    });
  });
});
