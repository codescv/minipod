import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SearchResult } from '@minipod/core';
import { copyTextToClipboard } from '../lib/clipboard';
import { renderMiniPod } from './test-helpers';

describe('Vibe Scout regressions: IME Escape, clipboard fallback, discovery hierarchy, and clean chapters', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('ignores Escape during IME composition in Dialog, BottomSheet, Menu, and ContextMenu without losing form state', async () => {
    const { host } = renderMiniPod({ width: 1200 });
    await screen.findByText('Syntax & Signal');

    // 1. Dialog (LocalFolderDialog): Escape while composing MUST NOT dismiss or clear inputs
    fireEvent.click(screen.getByTestId('nav-rail-add-fab'));
    fireEvent.click(await screen.findByTestId('add-overflow-btn'));
    fireEvent.click(screen.getByTestId('add-menu-local-folder'));
    expect(await screen.findByTestId('local-folder-dialog')).toBeInTheDocument();

    const pathInput = screen.getByTestId('local-folder-path-input') as HTMLInputElement;
    fireEvent.change(pathInput, { target: { value: '/home/listener/podcasts' } });

    // Synthetic compositionstart + Escape (both with and without isComposing / keyCode 229)
    fireEvent.compositionStart(pathInput);
    fireEvent.keyDown(pathInput, { key: 'Escape', isComposing: true });
    expect(screen.getByTestId('local-folder-dialog')).toBeInTheDocument();
    expect(pathInput.value).toBe('/home/listener/podcasts');

    fireEvent.keyDown(pathInput, { key: 'Escape' });
    expect(screen.getByTestId('local-folder-dialog')).toBeInTheDocument();
    expect(pathInput.value).toBe('/home/listener/podcasts');

    fireEvent.compositionEnd(pathInput);
    // keyCode 229 alone (WebKit/Chromium IME quirk) must also be ignored
    fireEvent.keyDown(pathInput, { key: 'Escape', keyCode: 229 });
    expect(screen.getByTestId('local-folder-dialog')).toBeInTheDocument();

    // Non-composing Escape closes the dialog cleanly
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('local-folder-dialog')).not.toBeInTheDocument();
    });

    // 2. Menu (add-overflow-btn): Escape while composing MUST NOT dismiss
    fireEvent.click(screen.getByTestId('add-overflow-btn'));
    expect(await screen.findByTestId('add-menu-rsshub')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape', isComposing: true });
    expect(screen.getByTestId('add-menu-rsshub')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('add-menu-rsshub')).not.toBeInTheDocument();
    });

    // 3. ContextMenu & BottomSheet (EpisodeRow): Escape while composing MUST NOT dismiss
    fireEvent.click(screen.getByTestId('nav-rail-subscriptions'));
    await screen.findByText('Syntax & Signal');
    const feeds = await host.feeds.list();
    const syntax = feeds.find((f) => f.title === 'Syntax & Signal')!;

    fireEvent.contextMenu(screen.getByTestId(`feed-tile-${syntax.feedKey}`), {
      clientX: 200,
      clientY: 200,
    });
    expect(await screen.findByTestId('subs-context-menu')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape', isComposing: true });
    expect(screen.getByTestId('subs-context-menu')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('subs-context-menu')).not.toBeInTheDocument();
    });

    // BottomSheet (`episode-detail-sheet`)
    fireEvent.click(screen.getByTestId(`feed-tile-${syntax.feedKey}`));
    const firstRow = (await screen.findAllByTestId(/^episode-row-/))[0]!;
    const firstEpKey = firstRow.getAttribute('data-testid')!.replace('episode-row-', '');
    fireEvent.contextMenu(firstRow, { clientX: 200, clientY: 200 });
    fireEvent.click(await screen.findByTestId(`ep-view-details-${firstEpKey}`));
    expect(await screen.findByTestId('episode-detail-sheet')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape', isComposing: true });
    expect(screen.getByTestId('episode-detail-sheet')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('episode-detail-sheet')).not.toBeInTheDocument();
    });
  });

  it('copyTextToClipboard falls back to execCommand when Clipboard API fails and reports failure honestly', async () => {
    const origClipboard = navigator.clipboard;
    const origExecCommand = document.execCommand;
    try {
      // 1. Modern Clipboard API succeeds
      const writeTextOk = vi.fn(async () => undefined);
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: writeTextOk },
      });
      expect(await copyTextToClipboard('https://example.org/feed.xml')).toBe(true);
      expect(writeTextOk).toHaveBeenCalledWith('https://example.org/feed.xml');

      // 2. Modern Clipboard API rejects -> falls back to document.execCommand('copy')
      const writeTextFail = vi.fn(async () => {
        throw new Error('NotAllowedError');
      });
      const execOk = vi.fn(() => true);
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: writeTextFail },
      });
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        writable: true,
        value: execOk,
      });

      expect(await copyTextToClipboard('https://example.org/fallback.xml')).toBe(true);
      expect(writeTextFail).toHaveBeenCalledTimes(1);
      expect(execOk).toHaveBeenCalledWith('copy');
      expect(document.querySelectorAll('textarea')).toHaveLength(0);

      // 3. Both paths fail -> returns false cleanly
      const execFail = vi.fn(() => false);
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        writable: true,
        value: execFail,
      });
      expect(await copyTextToClipboard('https://example.org/fail.xml')).toBe(false);
      expect(execFail).toHaveBeenCalledWith('copy');
      expect(document.querySelectorAll('textarea')).toHaveLength(0);

      // 4. Throwing navigator.clipboard getter never rejects and falls back cleanly
      const execAfterGetterThrow = vi.fn(() => true);
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        get() {
          throw new DOMException('Blocked by sandbox', 'SecurityError');
        },
      });
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        writable: true,
        value: execAfterGetterThrow,
      });
      expect(await copyTextToClipboard('https://example.org/sandbox.xml')).toBe(true);
      expect(execAfterGetterThrow).toHaveBeenCalledWith('copy');
      expect(document.querySelectorAll('textarea')).toHaveLength(0);

      // 5. Non-secure context skips Async Clipboard API to preserve synchronous user activation
      const origSecureContext = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
      const writeTextUnused = vi.fn(async () => undefined);
      const execNonSecure = vi.fn(() => true);
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: writeTextUnused },
      });
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        writable: true,
        value: execNonSecure,
      });
      Object.defineProperty(window, 'isSecureContext', {
        configurable: true,
        value: false,
      });
      try {
        expect(await copyTextToClipboard('https://example.org/http.xml')).toBe(true);
        expect(writeTextUnused).not.toHaveBeenCalled();
        expect(execNonSecure).toHaveBeenCalledWith('copy');
      } finally {
        if (origSecureContext) {
          Object.defineProperty(window, 'isSecureContext', origSecureContext);
        } else {
          delete (window as unknown as Record<string, unknown>)['isSecureContext'];
        }
      }
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: origClipboard,
      });
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        writable: true,
        value: origExecCommand,
      });
    }
  });

  it('shows failure snackbar (never false success) in PodcastDetail and SubscriptionsGrid when clipboard is blocked, and succeeds via fallback', async () => {
    const origClipboard = navigator.clipboard;
    const origExecCommand = document.execCommand;
    try {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: vi.fn(async () => {
            throw new Error('NotAllowedError');
          }),
        },
      });
      let allowFallback = false;
      const execSpy = vi.fn(() => allowFallback);
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        writable: true,
        value: execSpy,
      });

      const { host } = renderMiniPod({ width: 1200 });
      await screen.findByText('Syntax & Signal');
      const feeds = await host.feeds.list();
      const syntax = feeds.find((f) => f.title === 'Syntax & Signal')!;

      // SubscriptionsGrid context menu copy URL -> both fail -> error snackbar
      fireEvent.contextMenu(screen.getByTestId(`feed-tile-${syntax.feedKey}`), {
        clientX: 180,
        clientY: 180,
      });
      fireEvent.click(await screen.findByTestId(`subs-copy-url-${syntax.feedKey}`));
      const gridFailSnack = await screen.findByTestId('snackbar');
      expect(gridFailSnack).toHaveTextContent('Could not copy to clipboard');
      expect(gridFailSnack).toHaveAttribute('data-tone', 'error');
      expect(execSpy).toHaveBeenCalledWith('copy');
      fireEvent.click(gridFailSnack.querySelector('button')!);
      await waitFor(() => expect(screen.queryByTestId('snackbar')).toBeNull());

      // PodcastDetail overflow menu copy URL -> both fail -> error snackbar
      fireEvent.click(screen.getByTestId(`feed-tile-${syntax.feedKey}`));
      expect(await screen.findByTestId('podcast-detail-screen')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('detail-overflow-btn'));
      fireEvent.click(await screen.findByTestId('detail-menu-copy-url'));
      const detailFailSnack = await screen.findByTestId('snackbar');
      expect(detailFailSnack).toHaveTextContent('Could not copy to clipboard');
      expect(detailFailSnack).toHaveAttribute('data-tone', 'error');
      fireEvent.click(detailFailSnack.querySelector('button')!);
      await waitFor(() => expect(screen.queryByTestId('snackbar')).toBeNull());

      // Enable legacy execCommand fallback -> PodcastDetail copy URL succeeds
      allowFallback = true;
      fireEvent.click(screen.getByTestId('detail-overflow-btn'));
      fireEvent.click(await screen.findByTestId('detail-menu-copy-url'));
      const detailOkSnack = await screen.findByTestId('snackbar');
      expect(detailOkSnack).toHaveTextContent('Copied to clipboard');
      expect(detailOkSnack).toHaveAttribute('data-tone', 'info');
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: origClipboard,
      });
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        writable: true,
        value: origExecCommand,
      });
    }
  });

  it('distinguishes discovery filter chips, outlined external web buttons, and neutral canonical source badges', async () => {
    const { host } = renderMiniPod({ width: 1200 });
    const mockResults: SearchResult[] = [
      {
        title: 'Apple Show',
        author: 'Host A',
        feedUrl: 'https://feeds.example.org/a.xml',
        source: 'apple',
      },
      {
        title: 'Index Show',
        author: 'Host B',
        feedUrl: 'https://feeds.example.org/b.xml',
        source: 'podcastindex',
      },
    ];
    vi.spyOn(host.search, 'query').mockResolvedValue(mockResults);

    await screen.findByText('Syntax & Signal');
    fireEvent.click(screen.getByTestId('nav-rail-add-fab'));
    fireEvent.change(await screen.findByTestId('add-search-input'), {
      target: { value: 'Tech' },
    });

    await screen.findByTestId('add-results-list');

    // Active filter chip keeps tonal selected class
    expect(screen.getByTestId('source-chip-combined')).toHaveClass('m-chip', 'is-selected');

    // External web search buttons use outlined variant (not tonal)
    const xyzBtn = screen.getByTestId('add-web-search-xiaoyuzhou');
    const xmlyBtn = screen.getByTestId('add-web-search-ximalaya');
    expect(xyzBtn).toHaveClass('m-btn--outlined');
    expect(xyzBtn).not.toHaveClass('m-btn--tonal');
    expect(xmlyBtn).toHaveClass('m-btn--outlined');
    expect(xmlyBtn).not.toHaveClass('m-btn--tonal');

    // Read-only source badges use neutral muted styling and canonical capitalization matching chips
    const badge0 = screen.getByTestId('search-result-source-0');
    const badge1 = screen.getByTestId('search-result-source-1');
    expect(badge0).toHaveClass('m-pill-badge', 'm-pill-badge--neutral');
    expect(badge0).toHaveTextContent('Apple');
    expect(badge1).toHaveClass('m-pill-badge', 'm-pill-badge--neutral');
    expect(badge1).toHaveTextContent('PodcastIndex');
  });

  it('hides internal technical chapter source abbreviations (PSC / PI_JSON) from ChaptersList', async () => {
    renderMiniPod({ width: 1200 });
    fireEvent.click(await screen.findByText('Syntax & Signal'));
    const epRows = await screen.findAllByTestId(/^episode-row-/);
    fireEvent.click(epRows[0]!);

    fireEvent.click(screen.getByTestId('desktop-chapters-btn'));
    const chaptersList = await screen.findByTestId('chapters-list');

    expect(screen.getByTestId('chapter-item-0')).toHaveTextContent('Cold Open & Problem Statement');
    expect(screen.getByTestId('chapter-item-1')).toHaveTextContent('Hybrid Logical Clocks Explained');
    expect(chaptersList).not.toHaveTextContent(/\b(PSC|PI_JSON|ID3|VORBIS|MP4)\b/);
    expect(chaptersList.querySelectorAll('.m-pill-badge')).toHaveLength(0);
  });
});
