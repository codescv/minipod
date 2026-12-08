/**
 * Verification of unified notification auto-dismiss durations:
 * - Bottom snackbar without action button: 1000ms (1s)
 * - Bottom snackbar with action button (including cross-device sync): 3000ms (3s)
 * - In-place swipe inline Undo bars (EpisodeRow play-next / mark-played, QueueList remove, FeedPreview play-next): 3000ms (3s)
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SnackbarHost } from '../components/m3';
import {
  INLINE_UNDO_DURATION_MS,
  SNACKBAR_ACTION_DURATION_MS,
  SNACKBAR_DEFAULT_DURATION_MS,
  showSnackbar,
} from '../stores/snackbar';
import { renderMiniPod } from './test-helpers';

describe('Snackbar & Inline Undo Durations', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('auto-dismisses plain snackbars after 1s and action snackbars after 3s', () => {
    vi.useFakeTimers();
    render(<SnackbarHost />);

    act(() => {
      showSnackbar('Copied to clipboard');
    });
    expect(screen.getByTestId('snackbar')).toHaveTextContent('Copied to clipboard');

    act(() => {
      vi.advanceTimersByTime(SNACKBAR_DEFAULT_DURATION_MS - 1);
    });
    expect(screen.getByTestId('snackbar')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByTestId('snackbar')).toBeNull();

    act(() => {
      showSnackbar('Removed from queue', {
        action: { label: 'Undo', run: () => undefined },
      });
    });
    expect(screen.getByTestId('snackbar')).toHaveTextContent('Removed from queue');
    expect(screen.getByTestId('snackbar-action')).toHaveTextContent('Undo');

    act(() => {
      vi.advanceTimersByTime(SNACKBAR_ACTION_DURATION_MS - 1);
    });
    expect(screen.getByTestId('snackbar')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByTestId('snackbar')).toBeNull();
  });

  it('auto-dismisses cross-device sync action snackbars (playing Jump & paused Undo) after 3s', async () => {
    const { host, engine } = renderMiniPod({ width: 1024 });

    fireEvent.click(await screen.findByText('Syntax & Signal'));
    const epRows = await screen.findAllByTestId(/^episode-row-/);
    fireEvent.click(epRows[0]!);
    await waitFor(() => expect(engine.getSnapshot().playing).toBe(true));
    const loadedKey = engine.getSnapshot().episodeKey!;

    vi.useFakeTimers();

    // Playing state -> Jump snackbar dismisses at 3000ms
    act(() => {
      host.simulateRemoteProgress(loadedKey, 900_000, 'Pixel 9');
    });
    expect(screen.getByTestId('snackbar')).toHaveTextContent('Pixel 9 is at 15:00');

    act(() => {
      vi.advanceTimersByTime(2999);
    });
    expect(screen.getByTestId('snackbar')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByTestId('snackbar')).toBeNull();

    // Paused state -> Undo snackbar dismisses at 3000ms
    act(() => {
      engine.pause();
    });
    act(() => {
      host.simulateRemoteProgress(loadedKey, 900_000, 'Pixel 9');
    });
    expect(screen.getByTestId('snackbar')).toHaveTextContent('Resumed from Pixel 9 at 15:00');

    act(() => {
      vi.advanceTimersByTime(2999);
    });
    expect(screen.getByTestId('snackbar')).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByTestId('snackbar')).toBeNull();
  });

  it('auto-dismisses EpisodeRow inline Undo bars (swipe-left Play Next & swipe-right Mark Played) after 3s', async () => {
    renderMiniPod({ width: 1024 });

    fireEvent.click(await screen.findByText('Syntax & Signal'));
    const epRows = await screen.findAllByTestId(/^episode-row-/);
    const row0 = epRows[0]!;
    const row1 = epRows[1]!;

    vi.useFakeTimers();

    // Swipe-left -> Play Next inline Undo
    act(() => {
      fireEvent.touchStart(row0, { touches: [{ clientX: 260, clientY: 120 }] });
      fireEvent.touchMove(row0, { touches: [{ clientX: 150, clientY: 120 }] });
      fireEvent.touchEnd(row0, { changedTouches: [{ clientX: 140, clientY: 120 }] });
    });
    expect(screen.getByTestId(/^inline-undo-(?!btn)/)).toHaveTextContent('Playing next');

    act(() => {
      vi.advanceTimersByTime(INLINE_UNDO_DURATION_MS - 1);
    });
    expect(screen.getByTestId(/^inline-undo-(?!btn)/)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByTestId(/^inline-undo-(?!btn)/)).toBeNull();

    // Swipe-right -> Mark Played inline Undo
    act(() => {
      fireEvent.touchStart(row1, { touches: [{ clientX: 100, clientY: 120 }] });
      fireEvent.touchMove(row1, { touches: [{ clientX: 220, clientY: 120 }] });
      fireEvent.touchEnd(row1, { changedTouches: [{ clientX: 230, clientY: 120 }] });
    });
    expect(screen.getByTestId(/^inline-undo-(?!btn)/)).toHaveTextContent(
      'Marked played and removed',
    );

    act(() => {
      vi.advanceTimersByTime(INLINE_UNDO_DURATION_MS - 1);
    });
    expect(screen.getByTestId(/^inline-undo-(?!btn)/)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByTestId(/^inline-undo-(?!btn)/)).toBeNull();
  });

  it('auto-dismisses QueueList swipe-left inline Undo bar after 3s', async () => {
    renderMiniPod({ width: 1024 });

    fireEvent.click(await screen.findByTestId('nav-rail-queue'));
    const rows = await screen.findAllByTestId(/^queue-row-/);
    expect(rows.length).toBeGreaterThan(0);

    vi.useFakeTimers();

    act(() => {
      fireEvent.touchStart(rows[0]!, { touches: [{ clientX: 260, clientY: 120 }] });
      fireEvent.touchMove(rows[0]!, { touches: [{ clientX: 140, clientY: 120 }] });
      fireEvent.touchEnd(rows[0]!, { changedTouches: [{ clientX: 130, clientY: 120 }] });
    });
    expect(screen.getByTestId(/^inline-undo-(?!btn)/)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(INLINE_UNDO_DURATION_MS - 1);
    });
    expect(screen.getByTestId(/^inline-undo-(?!btn)/)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByTestId(/^inline-undo-(?!btn)/)).toBeNull();
  });

  it('auto-dismisses FeedPreview swipe-left inline Undo bar after 3s', async () => {
    renderMiniPod({ width: 1024 });

    await screen.findByText('Syntax & Signal');
    fireEvent.click(screen.getByTestId('nav-rail-add-fab'));
    const input = await screen.findByTestId('add-search-input');
    fireEvent.change(input, { target: { value: 'https://indie.example/feed.xml' } });
    fireEvent.click(await screen.findByTestId('add-open-url-btn'));
    const previewRow0 = await screen.findByTestId('preview-ep-row-0');

    vi.useFakeTimers();

    await act(async () => {
      fireEvent.touchStart(previewRow0, { touches: [{ clientX: 260, clientY: 120 }] });
      fireEvent.touchMove(previewRow0, { touches: [{ clientX: 140, clientY: 120 }] });
      fireEvent.touchEnd(previewRow0, { changedTouches: [{ clientX: 130, clientY: 120 }] });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId(/^inline-undo-(?!btn)/)).toHaveTextContent('Playing next');

    act(() => {
      vi.advanceTimersByTime(INLINE_UNDO_DURATION_MS - 1);
    });
    expect(screen.getByTestId(/^inline-undo-(?!btn)/)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByTestId(/^inline-undo-(?!btn)/)).toBeNull();
  });
});
