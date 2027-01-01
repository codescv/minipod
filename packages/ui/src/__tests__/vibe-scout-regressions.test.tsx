import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SearchResult } from '@minipod/core';
import { useRouteStore } from '../app/routes';
import { openOpmlImportWithXml } from '../features/add/OpmlImport';
import { copyTextToClipboard } from '../lib/clipboard';
import { extractErrorMessage } from '../lib/errors';
import { useSettingsStore } from '../stores/settings';
import { useSnackbarStore } from '../stores/snackbar';
import { renderMiniPod } from './test-helpers';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function clickTwiceSameFrame(el: HTMLElement): void {
  act(() => {
    el.click();
    el.click();
  });
}

describe('Vibe Scout regressions: IME Escape, clipboard fallback, discovery hierarchy, and clean chapters', () => {
  afterEach(() => {
    useSnackbarStore.getState().clear();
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

  it('extractErrorMessage redacts credentials/tokens before truncating, skips stack-frame lines, and falls back on empty errors', () => {
    expect(extractErrorMessage(new Error('Network offline\n    at foo.ts:1:1'), 'Fallback')).toBe(
      'Network offline',
    );
    expect(extractErrorMessage(new Error('  at fetchFeed (http.ts:42:11)\n  at main.ts:1:1'), 'Fallback')).toBe(
      'Fallback',
    );
    expect(
      extractErrorMessage(
        new Error('Failed fetching https://alice:supersecret@private.example/feed.xml?api_key=abc123456'),
        'Fallback',
      ),
    ).not.toContain('supersecret');
    expect(
      extractErrorMessage(
        new Error('Failed fetching https://alice:supersecret@private.example/feed.xml?api_key=abc123456'),
        'Fallback',
      ),
    ).not.toContain('abc123456');
    expect(extractErrorMessage(new Error('   '), 'Fallback')).toBe('Fallback');
    expect(extractErrorMessage(null, 'Fallback')).toBe('Fallback');
    expect(extractErrorMessage('Permission denied', 'Fallback')).toBe('Permission denied');
    const longMsg = 'x'.repeat(300);
    const clamped = extractErrorMessage(new Error(longMsg), 'Fallback');
    expect(clamped.length).toBeLessThanOrEqual(240);
    expect(clamped.endsWith('…')).toBe(true);
  });

  it('blocks same-frame double clicks via synchronous ref locks across FeedPreview, LocalFolderDialog, OpmlImport, and CloudSyncSetup', async () => {
    const { host } = renderMiniPod({ width: 1200 });
    await screen.findByText('Syntax & Signal');

    // 1. FeedPreview: same-frame double click on Subscribe fires host.feeds.subscribe strictly once
    const origSubscribe = host.feeds.subscribe.bind(host.feeds);
    const subGate = createDeferred<void>();
    const subSpy = vi.spyOn(host.feeds, 'subscribe').mockImplementation(async (previewId) => {
      await subGate.promise;
      return origSubscribe(previewId);
    });

    fireEvent.click(screen.getByTestId('nav-rail-add-fab'));
    fireEvent.change(await screen.findByTestId('add-search-input'), {
      target: { value: 'https://feeds.example.org/double-click-show.xml' },
    });
    fireEvent.click(await screen.findByTestId('add-open-url-btn'));
    const subscribeBtn = await screen.findByTestId('preview-subscribe-btn');

    clickTwiceSameFrame(subscribeBtn);
    expect(subSpy).toHaveBeenCalledTimes(1);
    expect(subscribeBtn).toBeDisabled();

    subGate.resolve();
    expect(await screen.findByTestId('podcast-detail-screen')).toBeInTheDocument();
    subSpy.mockRestore();

    // 2. LocalFolderDialog: same-frame double click on Add fires host.feeds.addLocalFolder strictly once
    const origAddLocal = host.feeds.addLocalFolder.bind(host.feeds);
    const localGate = createDeferred<void>();
    const localSpy = vi.spyOn(host.feeds, 'addLocalFolder').mockImplementation(async (input) => {
      await localGate.promise;
      return origAddLocal(input);
    });

    fireEvent.click(screen.getByTestId('nav-rail-add-fab'));
    fireEvent.click(await screen.findByTestId('add-overflow-btn'));
    fireEvent.click(screen.getByTestId('add-menu-local-folder'));
    expect(await screen.findByTestId('local-folder-dialog')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('local-folder-path-input'), {
      target: { value: '/home/listener/double-click-folder' },
    });
    const localSubmitBtn = screen.getByTestId('local-folder-submit-btn');

    clickTwiceSameFrame(localSubmitBtn);
    expect(localSpy).toHaveBeenCalledTimes(1);
    expect(localSubmitBtn).toBeDisabled();

    localGate.resolve();
    expect(await screen.findByTestId('podcast-detail-screen')).toBeInTheDocument();
    localSpy.mockRestore();

    // 3. OpmlImport: same-frame double click on Parse and Import fires importOpml / subscribeMany strictly once
    const origImportOpml = host.feeds.importOpml.bind(host.feeds);
    const parseGate = createDeferred<void>();
    const parseSpy = vi.spyOn(host.feeds, 'importOpml').mockImplementation(async (xml) => {
      await parseGate.promise;
      return origImportOpml(xml);
    });
    const origSubMany = host.feeds.subscribeMany.bind(host.feeds);
    const importGate = createDeferred<void>();
    const subManySpy = vi.spyOn(host.feeds, 'subscribeMany').mockImplementation(async (urls) => {
      await importGate.promise;
      return origSubMany(urls);
    });

    fireEvent.click(screen.getByTestId('nav-rail-add-fab'));
    fireEvent.click(await screen.findByTestId('add-overflow-btn'));
    fireEvent.click(screen.getByTestId('add-menu-import-opml'));
    expect(await screen.findByTestId('opml-import-dialog')).toBeInTheDocument();
    const opmlXml = `<?xml version="1.0"?><opml version="2.0"><body>
      <outline text="Sync Lock Pod" xmlUrl="https://feeds.example.org/sync-lock-pod.xml" />
    </body></opml>`;
    fireEvent.change(screen.getByTestId('opml-xml-textarea'), { target: { value: opmlXml } });

    const parseBtn = screen.getByTestId('opml-parse-btn');
    clickTwiceSameFrame(parseBtn);
    expect(parseSpy).toHaveBeenCalledTimes(1);
    parseGate.resolve();

    const confirmImportBtn = await screen.findByTestId('opml-confirm-import-btn');
    clickTwiceSameFrame(confirmImportBtn);
    expect(subManySpy).toHaveBeenCalledTimes(1);
    expect(confirmImportBtn).toBeDisabled();

    importGate.resolve();
    await waitFor(() => {
      expect(screen.queryByTestId('opml-import-dialog')).not.toBeInTheDocument();
    });
    parseSpy.mockRestore();
    subManySpy.mockRestore();

    // 4. CloudSyncSetup: same-frame double click on Save (local folder, WebDAV, Gist, Drive) fires configure strictly once
    fireEvent.click(screen.getByTestId('nav-rail-settings'));
    fireEvent.click(await screen.findByTestId('settings-row-provider'));
    expect(await screen.findByTestId('cloud-sync-screen')).toBeInTheDocument();

    const origConfigure = host.sync.configure.bind(host.sync);
    const localSyncGate = createDeferred<void>();
    const configureSpy = vi
      .spyOn(host.sync, 'configure')
      .mockImplementation(async (cfg, secret) => {
        await localSyncGate.promise;
        return origConfigure(cfg, secret);
      });

    fireEvent.click(screen.getByTestId('sync-radio-cloud-folder'));
    fireEvent.change(await screen.findByTestId('sync-local-folder-input'), {
      target: { value: '/home/listener/Dropbox/MiniPod' },
    });
    const localSyncSaveBtn = screen.getByTestId('sync-local-folder-save-btn');
    clickTwiceSameFrame(localSyncSaveBtn);
    expect(configureSpy).toHaveBeenCalledTimes(1);
    expect(localSyncSaveBtn).toBeDisabled();

    localSyncGate.resolve();
    await waitFor(() => {
      expect(localSyncSaveBtn).not.toBeDisabled();
    });

    // Also verify WebDAV same-frame double click
    const webdavGate = createDeferred<void>();
    configureSpy.mockImplementationOnce(async (cfg, secret) => {
      await webdavGate.promise;
      return origConfigure(cfg, secret);
    });
    fireEvent.click(screen.getByTestId('sync-radio-webdav'));
    fireEvent.change(await screen.findByTestId('sync-webdav-url'), {
      target: { value: 'https://cloud.example.org/dav/minipod.json' },
    });
    fireEvent.change(screen.getByTestId('sync-webdav-username'), { target: { value: 'alice' } });
    fireEvent.change(screen.getByTestId('sync-webdav-password'), { target: { value: 'pw' } });
    const webdavSaveBtn = screen.getByTestId('sync-webdav-save-btn');
    clickTwiceSameFrame(webdavSaveBtn);
    expect(configureSpy).toHaveBeenCalledTimes(2);
    expect(webdavSaveBtn).toBeDisabled();
    webdavGate.resolve();
    await waitFor(() => {
      expect(webdavSaveBtn).not.toBeDisabled();
    });

    // Also verify Sync Now and Disconnect same-frame double click
    const origSyncNow = host.sync.syncNow.bind(host.sync);
    const syncNowGate = createDeferred<void>();
    const syncNowSpy = vi.spyOn(host.sync, 'syncNow').mockImplementation(async () => {
      await syncNowGate.promise;
      return origSyncNow();
    });
    const syncNowBtn = await screen.findByTestId('sync-setup-sync-now-btn');
    clickTwiceSameFrame(syncNowBtn);
    expect(syncNowSpy).toHaveBeenCalledTimes(1);
    syncNowGate.resolve();
    await waitFor(() => {
      expect(syncNowBtn).not.toBeDisabled();
    });
    syncNowSpy.mockRestore();

    const origDisconnect = host.sync.disconnect.bind(host.sync);
    const disconnectGate = createDeferred<void>();
    const disconnectSpy = vi.spyOn(host.sync, 'disconnect').mockImplementation(async () => {
      await disconnectGate.promise;
      return origDisconnect();
    });
    const disconnectBtn = screen.getByTestId('sync-setup-disconnect-btn');
    clickTwiceSameFrame(disconnectBtn);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    disconnectGate.resolve();
    await waitFor(() => {
      expect(screen.queryByTestId('sync-setup-disconnect-btn')).not.toBeInTheDocument();
    });
    disconnectSpy.mockRestore();
    configureSpy.mockRestore();
  });

  it('catches backend failures, exits loading state, surfaces inline alert + error snackbar, and allows retry in FeedPreview, LocalFolderDialog, and OpmlImport', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const { host } = renderMiniPod({ width: 1200 });
      await screen.findByText('Syntax & Signal');

      // 1. FeedPreview subscribe failure -> exits loading, shows inline alert + error snackbar, retry succeeds
      const origSubscribe = host.feeds.subscribe.bind(host.feeds);
      const subSpy = vi
        .spyOn(host.feeds, 'subscribe')
        .mockRejectedValueOnce(new Error('Network timeout while subscribing'))
        .mockImplementationOnce((previewId) => origSubscribe(previewId));

      fireEvent.click(screen.getByTestId('nav-rail-add-fab'));
      fireEvent.change(await screen.findByTestId('add-search-input'), {
        target: { value: 'https://feeds.example.org/retry-show.xml' },
      });
      fireEvent.click(await screen.findByTestId('add-open-url-btn'));

      const subscribeBtn = await screen.findByTestId('preview-subscribe-btn');
      fireEvent.click(subscribeBtn);

      const subErr = await screen.findByTestId('preview-subscribe-error');
      expect(subErr).toHaveAttribute('role', 'alert');
      expect(subErr).toHaveTextContent('Network timeout while subscribing');
      expect(subscribeBtn).not.toBeDisabled();
      const subSnack = await screen.findByTestId('snackbar');
      expect(subSnack).toHaveAttribute('data-tone', 'error');
      expect(subSnack).toHaveTextContent('Network timeout while subscribing');

      // Retry succeeds cleanly
      act(() => useSnackbarStore.getState().clear());
      fireEvent.click(subscribeBtn);
      expect(await screen.findByTestId('podcast-detail-screen')).toBeInTheDocument();
      subSpy.mockRestore();

      // 2. LocalFolderDialog failure -> keeps dialog open, exits loading, shows alert + error snackbar, retry succeeds
      const origAddLocal = host.feeds.addLocalFolder.bind(host.feeds);
      const localSpy = vi
        .spyOn(host.feeds, 'addLocalFolder')
        .mockRejectedValueOnce(new Error('Permission denied for folder'))
        .mockImplementationOnce((input) => origAddLocal(input));

      fireEvent.click(screen.getByTestId('nav-rail-add-fab'));
      fireEvent.click(await screen.findByTestId('add-overflow-btn'));
      fireEvent.click(screen.getByTestId('add-menu-local-folder'));
      expect(await screen.findByTestId('local-folder-dialog')).toBeInTheDocument();
      fireEvent.change(screen.getByTestId('local-folder-path-input'), {
        target: { value: '/restricted/folder' },
      });
      const localSubmitBtn = screen.getByTestId('local-folder-submit-btn');
      fireEvent.click(localSubmitBtn);

      const localErr = await screen.findByTestId('local-folder-error');
      expect(localErr).toHaveAttribute('role', 'alert');
      expect(localErr).toHaveTextContent('Permission denied for folder');
      expect(screen.getByTestId('local-folder-dialog')).toBeInTheDocument();
      expect(localSubmitBtn).not.toBeDisabled();
      const localSnack = await screen.findByTestId('snackbar');
      expect(localSnack).toHaveAttribute('data-tone', 'error');
      expect(localSnack).toHaveTextContent('Permission denied for folder');

      // Retry succeeds cleanly
      act(() => useSnackbarStore.getState().clear());
      fireEvent.click(localSubmitBtn);
      expect(await screen.findByTestId('podcast-detail-screen')).toBeInTheDocument();
      localSpy.mockRestore();

      // 3. OpmlImport parse + subscribeMany failure -> keeps dialog open, exits loading, shows alert + error snackbar, retry succeeds
      const origImportOpml = host.feeds.importOpml.bind(host.feeds);
      const parseSpy = vi
        .spyOn(host.feeds, 'importOpml')
        .mockRejectedValueOnce(new Error('Malformed OPML XML'))
        .mockImplementationOnce((raw) => origImportOpml(raw));
      const origSubMany = host.feeds.subscribeMany.bind(host.feeds);
      const subManySpy = vi
        .spyOn(host.feeds, 'subscribeMany')
        .mockRejectedValueOnce(new Error('Storage quota exceeded'))
        .mockImplementationOnce((urls) => origSubMany(urls));

      fireEvent.click(screen.getByTestId('nav-rail-add-fab'));
      fireEvent.click(await screen.findByTestId('add-overflow-btn'));
      fireEvent.click(screen.getByTestId('add-menu-import-opml'));
      expect(await screen.findByTestId('opml-import-dialog')).toBeInTheDocument();

      const validOpml = `<?xml version="1.0"?><opml version="2.0"><body>
        <outline text="Retry OPML Show" xmlUrl="https://feeds.example.org/retry-opml.xml" />
      </body></opml>`;
      fireEvent.change(screen.getByTestId('opml-xml-textarea'), { target: { value: validOpml } });
      fireEvent.click(screen.getByTestId('opml-parse-btn'));

      const parseErr = await screen.findByTestId('opml-error');
      expect(parseErr).toHaveAttribute('role', 'alert');
      expect(parseErr).toHaveTextContent('Malformed OPML XML');
      expect(screen.getByTestId('opml-parse-btn')).not.toBeDisabled();

      // Retry parse -> succeeds -> now test subscribeMany failure
      act(() => useSnackbarStore.getState().clear());
      fireEvent.click(screen.getByTestId('opml-parse-btn'));
      const importBtn = await screen.findByTestId('opml-confirm-import-btn');
      expect(screen.queryByTestId('opml-error')).not.toBeInTheDocument();

      fireEvent.click(importBtn);
      const importErr = await screen.findByTestId('opml-error');
      expect(importErr).toHaveAttribute('role', 'alert');
      expect(importErr).toHaveTextContent('Storage quota exceeded');
      expect(screen.getByTestId('opml-import-dialog')).toBeInTheDocument();
      expect(importBtn).not.toBeDisabled();
      const importSnack = await screen.findByTestId('snackbar');
      expect(importSnack).toHaveAttribute('data-tone', 'error');
      expect(importSnack).toHaveTextContent('Storage quota exceeded');

      // Retry import -> succeeds and closes dialog
      act(() => useSnackbarStore.getState().clear());
      fireEvent.click(importBtn);
      await waitFor(() => {
        expect(screen.queryByTestId('opml-import-dialog')).not.toBeInTheDocument();
      });

      parseSpy.mockRestore();
      subManySpy.mockRestore();

      // 4. Preloaded OPML (`openOpmlImportWithXml`) parses without self-invalidating sessionRef,
      // and resolved per-feed `subscribeMany` failures (all-failed & partial-failed) surface inline + snackbar errors
      const preloadedXml = `<?xml version="1.0"?><opml version="2.0"><body>
        <outline text="Preloaded One" xmlUrl="https://feeds.example.org/preloaded-1.xml" />
        <outline text="Preloaded Two" xmlUrl="https://feeds.example.org/preloaded-2.xml" />
      </body></opml>`;
      const partialSpy = vi
        .spyOn(host.feeds, 'subscribeMany')
        .mockResolvedValueOnce({
          added: 0,
          failed: [
            {
              url: 'https://feeds.example.org/preloaded-1.xml',
              error: { code: 'network', message: 'DNS lookup failed' },
            },
            {
              url: 'https://feeds.example.org/preloaded-2.xml',
              error: { code: 'network', message: 'DNS lookup failed' },
            },
          ],
        })
        .mockResolvedValueOnce({
          added: 1,
          failed: [
            {
              url: 'https://feeds.example.org/preloaded-2.xml',
              error: { code: 'network', message: 'HTTP 503 upstream error' },
            },
          ],
        })
        .mockResolvedValueOnce({ added: 1, failed: [] });

      act(() => {
        openOpmlImportWithXml(preloadedXml);
      });
      expect(await screen.findByText('Preloaded One')).toBeInTheDocument();
      expect(screen.getByText('Preloaded Two')).toBeInTheDocument();

      // All-failed resolved result keeps dialog open and shows error banner
      fireEvent.click(screen.getByTestId('opml-confirm-import-btn'));
      expect(await screen.findByTestId('opml-error')).toHaveTextContent('DNS lookup failed');
      expect(screen.getByTestId('opml-import-dialog')).toBeInTheDocument();

      // Partial-failed resolved result narrows selection to the 1 remaining failed feed and shows error banner
      act(() => useSnackbarStore.getState().clear());
      fireEvent.click(screen.getByTestId('opml-confirm-import-btn'));
      expect(await screen.findByTestId('opml-error')).toHaveTextContent('HTTP 503 upstream error');
      expect(screen.getByTestId('opml-confirm-import-btn')).toHaveTextContent('(1)');

      // Final retry imports the remaining failed feed and closes dialog
      act(() => useSnackbarStore.getState().clear());
      fireEvent.click(screen.getByTestId('opml-confirm-import-btn'));
      await waitFor(() => {
        expect(screen.queryByTestId('opml-import-dialog')).not.toBeInTheDocument();
      });
      expect(partialSpy).toHaveBeenLastCalledWith(['https://feeds.example.org/preloaded-2.xml']);
      partialSpy.mockRestore();

      // Flush microtasks to guarantee zero unhandled rejections escaped
      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('blocks same-frame duplicate OPML export, device name save, sync now, and Agent feedback sends via synchronous ref locks in SettingsPage', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const { host } = renderMiniPod({
        width: 1200,
        hostOptions: {
          initialSettings: {
            sync: {
              provider: { id: 'local-folder', folderPath: '/tmp/minipod-sync' },
              wifiOnly: false,
              deviceName: 'ThinkPad Linux',
            },
          },
        },
      });
      await screen.findByText('Syntax & Signal');
      fireEvent.click(screen.getByTestId('nav-rail-settings'));
      await screen.findByTestId('settings-screen');

      // 1. Export OPML: same-frame double click executes exportOpml & saveTextFile strictly once,
      // handles rejection cleanly without unhandled rejection, and unlocks for retry.
      const origExport = host.feeds.exportOpml.bind(host.feeds);
      const origSave = host.files.saveTextFile.bind(host.files);
      const exportGate1 = createDeferred<void>();
      const exportSpy = vi.spyOn(host.feeds, 'exportOpml').mockImplementationOnce(async () => {
        await exportGate1.promise;
        throw new Error('Disk full while exporting OPML');
      });
      const saveSpy = vi.spyOn(host.files, 'saveTextFile');

      const exportBtn = screen.getByTestId('settings-row-export-opml');
      clickTwiceSameFrame(exportBtn);
      expect(exportSpy).toHaveBeenCalledTimes(1);
      expect(exportBtn).toBeDisabled();

      exportGate1.resolve();
      const exportErrSnack = await screen.findByTestId('snackbar');
      expect(exportErrSnack).toHaveAttribute('data-tone', 'error');
      expect(exportErrSnack).toHaveTextContent('Disk full while exporting OPML');
      expect(exportBtn).not.toBeDisabled();
      expect(saveSpy).toHaveBeenCalledTimes(0);

      act(() => useSnackbarStore.getState().clear());
      const exportGate2 = createDeferred<void>();
      exportSpy.mockImplementationOnce(async () => {
        await exportGate2.promise;
        return origExport();
      });
      saveSpy.mockImplementationOnce(async (name, text, mime) => origSave(name, text, mime));

      clickTwiceSameFrame(exportBtn);
      expect(exportSpy).toHaveBeenCalledTimes(2);
      expect(exportBtn).toBeDisabled();

      exportGate2.resolve();
      const exportOkSnack = await screen.findByTestId('snackbar');
      expect(exportOkSnack).toHaveTextContent('Exported OPML subscriptions');
      expect(saveSpy).toHaveBeenCalledTimes(1);
      expect(exportBtn).not.toBeDisabled();
      exportSpy.mockRestore();
      saveSpy.mockRestore();

      // 2. Save Device Name: same-frame double click calls settings.update strictly once
      act(() => useSnackbarStore.getState().clear());
      const origUpdate = host.settings.update.bind(host.settings);
      const deviceGate = createDeferred<void>();
      const updateSpy = vi.spyOn(host.settings, 'update').mockImplementation(async (patch) => {
        await deviceGate.promise;
        return origUpdate(patch);
      });

      fireEvent.click(screen.getByTestId('settings-row-device-name'));
      fireEvent.change(await screen.findByTestId('settings-device-input'), {
        target: { value: 'Studio Mac' },
      });
      const deviceSaveBtn = screen.getByTestId('settings-device-save-btn');
      clickTwiceSameFrame(deviceSaveBtn);
      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(deviceSaveBtn).toBeDisabled();

      deviceGate.resolve();
      await waitFor(() => {
        expect(screen.queryByTestId('settings-device-dialog')).not.toBeInTheDocument();
      });
      expect(screen.getByText('Studio Mac')).toBeInTheDocument();
      updateSpy.mockRestore();

      // 3. Settings Sync Now: same-frame double click calls host.sync.syncNow strictly once
      const origSyncNow = host.sync.syncNow.bind(host.sync);
      const syncGate = createDeferred<void>();
      const syncNowSpy = vi.spyOn(host.sync, 'syncNow').mockImplementation(async () => {
        await syncGate.promise;
        return origSyncNow();
      });
      const syncNowBtn = screen.getByTestId('settings-sync-now-btn');
      clickTwiceSameFrame(syncNowBtn);
      expect(syncNowSpy).toHaveBeenCalledTimes(1);
      expect(syncNowBtn).toBeDisabled();
      syncGate.resolve();
      await waitFor(() => {
        expect(syncNowBtn).not.toBeDisabled();
      });
      syncNowSpy.mockRestore();

      // 4. Send Feedback (mailto openExternal): same-frame double click calls openExternal strictly once
      const origOpenExternal = host.files.openExternal.bind(host.files);
      const mailGate = createDeferred<void>();
      const openExtSpy = vi.spyOn(host.files, 'openExternal').mockImplementation(async (url) => {
        await mailGate.promise;
        return origOpenExternal(url);
      });

      fireEvent.click(screen.getByTestId('settings-feedback-btn'));
      expect(await screen.findByTestId('settings-feedback-dialog')).toBeInTheDocument();
      fireEvent.change(screen.getByTestId('settings-feedback-email-input'), {
        target: { value: 'agent@example.com' },
      });
      fireEvent.change(screen.getByTestId('settings-feedback-title-input'), {
        target: { value: 'Double submit test' },
      });
      const sendBtn = screen.getByTestId('settings-feedback-send-btn');
      clickTwiceSameFrame(sendBtn);
      expect(openExtSpy).toHaveBeenCalledTimes(1);
      expect(sendBtn).toBeDisabled();

      mailGate.resolve();
      await waitFor(() => {
        expect(screen.queryByTestId('settings-feedback-dialog')).not.toBeInTheDocument();
      });
      expect(host.openedExternalUrls).toHaveLength(1);
      openExtSpy.mockRestore();

      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('discards stale delayed PodcastDetail filter responses when rapidly switching Unplayed -> Downloaded and Unplayed -> Downloaded -> Unplayed', async () => {
    const { host } = renderMiniPod({ width: 1200 });
    await screen.findByText('Syntax & Signal');

    fireEvent.click(screen.getByText('Syntax & Signal'));
    expect(await screen.findByTestId('podcast-detail-screen')).toBeInTheDocument();
    // Wait for initial 'all' load to complete cleanly
    await screen.findByText(/39: SQLite WAL Mode/);

    const feeds = await host.feeds.list();
    const syntax = feeds.find((f) => f.title === 'Syntax & Signal')!;
    const realAll = await host.episodes.list(syntax.feedKey, 'all');
    const realUnplayed = await host.episodes.list(syntax.feedKey, 'unplayed');
    const realDownloaded = await host.episodes.list(syntax.feedKey, 'downloaded');
    expect(realUnplayed.items.length).toBeGreaterThan(realDownloaded.items.length);

    // Phase 1: Delay `unplayed`, resolve `downloaded` immediately, then resolve stale `unplayed` later.
    const delayedUnplayed = createDeferred<typeof realUnplayed>();
    const listSpy = vi.spyOn(host.episodes, 'list').mockImplementation((fk, filter) => {
      if (fk === syntax.feedKey && filter === 'unplayed') {
        return delayedUnplayed.promise;
      }
      if (fk === syntax.feedKey && filter === 'downloaded') {
        return Promise.resolve(realDownloaded);
      }
      return Promise.resolve(realAll);
    });

    fireEvent.click(screen.getByTestId('filter-chip-unplayed'));
    fireEvent.click(screen.getByTestId('filter-chip-downloaded'));

    await waitFor(() => {
      expect(screen.getByTestId('filter-chip-downloaded')).toHaveClass('is-selected');
      expect(screen.getByText(/42: Zero-Backend Sync/)).toBeInTheDocument();
      expect(screen.queryByText(/39: SQLite WAL Mode/)).not.toBeInTheDocument();
      expect(screen.queryByText(/40: Live Studio Walkthrough/)).not.toBeInTheDocument();
    });

    // Resolve the stale delayed 'unplayed' response and flush microtasks
    await act(async () => {
      delayedUnplayed.resolve(realUnplayed);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Current 'downloaded' filter view MUST NOT be overwritten by stale 'unplayed' items
    expect(screen.getByTestId('filter-chip-downloaded')).toHaveClass('is-selected');
    expect(screen.getByText(/42: Zero-Backend Sync/)).toBeInTheDocument();
    expect(screen.queryByText(/39: SQLite WAL Mode/)).not.toBeInTheDocument();
    expect(screen.queryByText(/40: Live Studio Walkthrough/)).not.toBeInTheDocument();

    // Phase 2: Same filter name revisited rapidly (unplayed #1 delayed -> downloaded -> unplayed #2 fresh)
    const staleUnplayedFirst = createDeferred<typeof realUnplayed>();
    let unplayedCalls = 0;
    listSpy.mockImplementation((fk, filter) => {
      if (fk === syntax.feedKey && filter === 'unplayed') {
        unplayedCalls += 1;
        if (unplayedCalls === 1) return staleUnplayedFirst.promise;
        return Promise.resolve(realUnplayed);
      }
      if (fk === syntax.feedKey && filter === 'downloaded') {
        return Promise.resolve(realDownloaded);
      }
      return Promise.resolve(realAll);
    });

    fireEvent.click(screen.getByTestId('filter-chip-unplayed'));
    fireEvent.click(screen.getByTestId('filter-chip-downloaded'));
    fireEvent.click(screen.getByTestId('filter-chip-unplayed'));

    await waitFor(() => {
      expect(screen.getByTestId('filter-chip-unplayed')).toHaveClass('is-selected');
      expect(screen.getByText(/39: SQLite WAL Mode/)).toBeInTheDocument();
    });

    // Resolve older unplayed #1 with an empty stale payload: sequence guard must ignore it
    await act(async () => {
      staleUnplayedFirst.resolve({ items: [] });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText(/39: SQLite WAL Mode/)).toBeInTheDocument();
    expect(screen.queryByTestId('detail-empty')).not.toBeInTheDocument();

    listSpy.mockRestore();
  });

  it('renders unified flat SVG chevron wrappers and aligned settings select classes on SettingsPage and TopCharts', async () => {
    renderMiniPod({ width: 1200 });
    await screen.findByText('Syntax & Signal');

    // Settings selects
    fireEvent.click(screen.getByTestId('nav-rail-settings'));
    await screen.findByTestId('settings-screen');
    for (const testId of ['settings-refresh-select', 'settings-language-select']) {
      const selectEl = screen.getByTestId(testId);
      expect(selectEl).toHaveClass('m-field__input', 'm-select');
      const wrap = selectEl.closest('.m-select-wrap');
      expect(wrap).not.toBeNull();
      expect(wrap).toHaveClass('m-select-wrap--settings');
      expect(wrap!.querySelector('svg.m-select__chevron')).not.toBeNull();
    }

    // TopCharts country select
    fireEvent.click(screen.getByTestId('nav-rail-add-fab'));
    const countrySelect = await screen.findByTestId('top-charts-country-select');
    expect(countrySelect).toHaveClass('m-field__input', 'm-select', 'm-select--compact');
    const countryWrap = countrySelect.closest('.m-select-wrap');
    expect(countryWrap).not.toBeNull();
    expect(countryWrap!.querySelector('svg.m-select__chevron')).not.toBeNull();
  });

  it('blocks same-frame duplicate credential saves and delete-all downloads with synchronous ref locks and surfaces redacted errors cleanly', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const { host } = renderMiniPod({ width: 1200 });
      await screen.findByText('Syntax & Signal');

      // 1. PodcastDetail credentials save: same-frame double click calls setCredentials strictly once,
      // disables Save immediately, catches failures with redacted inline + snackbar error, and retries cleanly.
      fireEvent.click(screen.getByText('Syntax & Signal'));
      expect(await screen.findByTestId('podcast-detail-screen')).toBeInTheDocument();

      const origSetCreds = host.feeds.setCredentials.bind(host.feeds);
      const origRefresh = host.feeds.refresh.bind(host.feeds);

      const failCredsGate = createDeferred<void>();
      const setCredsSpy = vi
        .spyOn(host.feeds, 'setCredentials')
        .mockImplementationOnce(async () => {
          await failCredsGate.promise;
          throw new Error(
            'Keystore locked for https://alice:supersecret@private.example/feed.xml',
          );
        });
      const refreshSpy = vi.spyOn(host.feeds, 'refresh');

      fireEvent.click(screen.getByTestId('detail-overflow-btn'));
      fireEvent.click(await screen.findByTestId('detail-menu-credentials'));
      expect(await screen.findByTestId('detail-credentials-dialog')).toBeInTheDocument();

      fireEvent.change(screen.getByTestId('detail-credentials-username-input'), {
        target: { value: 'alice' },
      });
      fireEvent.change(screen.getByTestId('detail-credentials-password-input'), {
        target: { value: 'secret-pass' },
      });

      const saveCredsBtn = screen.getByTestId('detail-credentials-save-btn');
      clickTwiceSameFrame(saveCredsBtn);
      expect(setCredsSpy).toHaveBeenCalledTimes(1);
      expect(saveCredsBtn).toBeDisabled();
      expect(refreshSpy).toHaveBeenCalledTimes(0);

      failCredsGate.resolve();
      const credsErrBanner = await screen.findByTestId('detail-credentials-error');
      expect(credsErrBanner).toHaveAttribute('role', 'alert');
      expect(credsErrBanner.textContent).toContain('Keystore locked');
      expect(credsErrBanner.textContent).not.toContain('supersecret');
      expect(screen.getByTestId('detail-credentials-dialog')).toBeInTheDocument();
      expect(saveCredsBtn).not.toBeDisabled();
      expect(refreshSpy).toHaveBeenCalledTimes(0);
      const credsErrSnack = await screen.findByTestId('snackbar');
      expect(credsErrSnack).toHaveAttribute('data-tone', 'error');
      expect(credsErrSnack.textContent).not.toContain('supersecret');

      // Editing clears the stale inline error banner
      fireEvent.change(screen.getByTestId('detail-credentials-password-input'), {
        target: { value: 'updated-pass' },
      });
      expect(screen.queryByTestId('detail-credentials-error')).not.toBeInTheDocument();

      // Retry with same-frame double click -> strictly 1 setCredentials + 1 refresh (which catches failure cleanly)
      act(() => useSnackbarStore.getState().clear());
      const okCredsGate = createDeferred<void>();
      setCredsSpy.mockImplementationOnce(async (fk, creds) => {
        await okCredsGate.promise;
        return origSetCreds(fk, creds);
      });
      const refreshFailGate = createDeferred<void>();
      refreshSpy.mockImplementationOnce(async () => {
        await refreshFailGate.promise;
        throw new Error('HTTP 401 unauthorized');
      });

      clickTwiceSameFrame(saveCredsBtn);
      expect(setCredsSpy).toHaveBeenCalledTimes(2);
      expect(saveCredsBtn).toBeDisabled();

      okCredsGate.resolve();
      await waitFor(() => {
        expect(screen.queryByTestId('detail-credentials-dialog')).not.toBeInTheDocument();
      });
      expect(refreshSpy).toHaveBeenCalledTimes(1);

      refreshFailGate.resolve();
      const refreshErrSnack = await screen.findByTestId('snackbar');
      expect(refreshErrSnack).toHaveAttribute('data-tone', 'error');
      expect(refreshErrSnack).toHaveTextContent('HTTP 401 unauthorized');

      setCredsSpy.mockRestore();
      refreshSpy.mockImplementation(origRefresh);
      refreshSpy.mockRestore();

      // 2. DownloadsPage delete-all: same-frame double click triggers strictly 1 delete per episode (2 total, not 4),
      // disables button while in flight, isolates partial failures with error snackbar, and retries cleanly.
      act(() => useSnackbarStore.getState().clear());
      fireEvent.click(screen.getByTestId('detail-back-btn'));
      expect(await screen.findByTestId('subscriptions-screen')).toBeInTheDocument();
      fireEvent.click(await screen.findByTestId('subs-manage-downloads'));
      expect(await screen.findByTestId('downloads-screen')).toBeInTheDocument();
      await waitFor(() => {
        expect(screen.getByTestId('downloads-count')).toHaveTextContent('2');
      });

      const origDeleteDownload = host.episodes.deleteDownload.bind(host.episodes);
      const deleteGate = createDeferred<void>();
      let firstCall = true;
      const deleteSpy = vi
        .spyOn(host.episodes, 'deleteDownload')
        .mockImplementation(async (epKey) => {
          const shouldFail = firstCall;
          firstCall = false;
          await deleteGate.promise;
          if (shouldFail) {
            throw new Error('Disk I/O busy');
          }
          return origDeleteDownload(epKey);
        });

      const deleteAllBtn = screen.getByTestId('downloads-delete-all-btn');
      clickTwiceSameFrame(deleteAllBtn);
      expect(deleteSpy).toHaveBeenCalledTimes(2);
      expect(deleteAllBtn).toBeDisabled();

      deleteGate.resolve();
      const partialErrSnack = await screen.findByTestId('snackbar');
      expect(partialErrSnack).toHaveAttribute('data-tone', 'error');
      expect(partialErrSnack).toHaveTextContent('Disk I/O busy');
      await waitFor(() => {
        expect(screen.getByTestId('downloads-count')).toHaveTextContent('1');
      });
      expect(deleteAllBtn).not.toBeDisabled();

      // Retry delete-all with same-frame double click -> strictly 1 call for the 1 remaining download, silent success
      act(() => useSnackbarStore.getState().clear());
      const retryGate = createDeferred<void>();
      deleteSpy.mockImplementationOnce(async (epKey) => {
        await retryGate.promise;
        return origDeleteDownload(epKey);
      });

      clickTwiceSameFrame(deleteAllBtn);
      expect(deleteSpy).toHaveBeenCalledTimes(3);
      expect(deleteAllBtn).toBeDisabled();

      retryGate.resolve();
      expect(await screen.findByTestId('downloads-empty')).toBeInTheDocument();
      expect(screen.queryByTestId('snackbar')).toBeNull();
      deleteSpy.mockRestore();

      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('guards RSSHub save with synchronous ref lock, rolls back failed settings update with redacted feedback, and prevents scrim right-click or drag-out dismissal', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const { host } = renderMiniPod({ width: 1200 });
      await screen.findByText('Syntax & Signal');

      // Open AddSearch -> RSSHub instance dialog
      fireEvent.click(screen.getByTestId('nav-rail-add-fab'));
      expect(await screen.findByTestId('add-search-screen')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('add-overflow-btn'));
      fireEvent.click(await screen.findByTestId('add-menu-rsshub'));
      const dialog = await screen.findByTestId('rsshub-dialog');
      const scrim = dialog.parentElement as HTMLDivElement;
      expect(scrim).toHaveClass('m-scrim');

      const urlInput = screen.getByTestId('rsshub-url-input') as HTMLInputElement;
      fireEvent.change(urlInput, { target: { value: 'https://bad.rsshub.example' } });

      // Right-click & middle-click on scrim MUST NOT dismiss dialog or lose unsaved draft
      fireEvent.mouseDown(scrim, { button: 2 });
      fireEvent.mouseUp(scrim, { button: 2 });
      fireEvent.contextMenu(scrim, { button: 2 });
      expect(screen.getByTestId('rsshub-dialog')).toBeInTheDocument();
      expect(urlInput.value).toBe('https://bad.rsshub.example');

      fireEvent.mouseDown(scrim, { button: 1 });
      fireEvent.mouseUp(scrim, { button: 1 });
      expect(screen.getByTestId('rsshub-dialog')).toBeInTheDocument();

      // Drag from inside dialog out onto scrim MUST NOT dismiss
      fireEvent.mouseDown(urlInput, { button: 0 });
      fireEvent.mouseUp(scrim, { button: 0 });
      fireEvent.click(scrim, { button: 0 });
      expect(screen.getByTestId('rsshub-dialog')).toBeInTheDocument();
      expect(urlInput.value).toBe('https://bad.rsshub.example');

      // Press on scrim and release inside dialog (even when browser dispatches click on common ancestor scrim) MUST NOT dismiss
      fireEvent.mouseDown(scrim, { button: 0 });
      fireEvent.mouseUp(dialog, { button: 0 });
      fireEvent.click(scrim, { button: 0 });
      expect(screen.getByTestId('rsshub-dialog')).toBeInTheDocument();

      // Same-frame double click on Save when persistence fails -> strictly 1 call, rollback, alert + snackbar, 0 unhandled rejections
      const origUpdate = host.settings.update.bind(host.settings);
      const failGate = createDeferred<void>();
      const updateSpy = vi
        .spyOn(host.settings, 'update')
        .mockImplementationOnce(async () => {
          await failGate.promise;
          throw new Error('Settings write failed token=rsshub_secret_42');
        });

      const saveBtn = screen.getByTestId('rsshub-save-btn');
      clickTwiceSameFrame(saveBtn);
      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(saveBtn).toBeDisabled();

      failGate.resolve();
      const errBanner = await screen.findByTestId('rsshub-error');
      expect(errBanner).toHaveAttribute('role', 'alert');
      expect(errBanner.textContent).toContain('Settings write failed');
      expect(errBanner.textContent).not.toContain('rsshub_secret_42');
      const errSnack = await screen.findByTestId('snackbar');
      expect(errSnack).toHaveAttribute('data-tone', 'error');
      expect(errSnack.textContent).not.toContain('rsshub_secret_42');

      // Optimistic settings write was rolled back cleanly
      expect(useSettingsStore.getState().settings.rsshubBaseUrl).toBeUndefined();
      expect(screen.getByTestId('rsshub-dialog')).toBeInTheDocument();
      expect(saveBtn).not.toBeDisabled();

      // Editing clears stale inline error banner
      fireEvent.change(urlInput, { target: { value: 'https://good.rsshub.example/' } });
      expect(screen.queryByTestId('rsshub-error')).not.toBeInTheDocument();

      // Retry with same-frame double click -> strictly 1 call, persists normalized URL, closes dialog
      act(() => useSnackbarStore.getState().clear());
      const okGate = createDeferred<void>();
      updateSpy.mockImplementationOnce(async (patch) => {
        await okGate.promise;
        return origUpdate(patch);
      });
      clickTwiceSameFrame(saveBtn);
      expect(updateSpy).toHaveBeenCalledTimes(2);
      expect(saveBtn).toBeDisabled();

      okGate.resolve();
      await waitFor(() => {
        expect(screen.queryByTestId('rsshub-dialog')).not.toBeInTheDocument();
      });
      expect(useSettingsStore.getState().settings.rsshubBaseUrl).toBe('https://good.rsshub.example');
      expect((await host.settings.get()).rsshubBaseUrl).toBe('https://good.rsshub.example');
      expect(await screen.findByTestId('snackbar')).toHaveTextContent('RSSHub instance saved');
      updateSpy.mockRestore();

      // Primary left-button press + release on Dialog scrim closes dialog cleanly
      fireEvent.click(screen.getByTestId('add-overflow-btn'));
      fireEvent.click(await screen.findByTestId('add-menu-rsshub'));
      const reopened = await screen.findByTestId('rsshub-dialog');
      const reopenedScrim = reopened.parentElement as HTMLDivElement;
      fireEvent.mouseDown(reopenedScrim, { button: 0 });
      fireEvent.click(reopenedScrim, { button: 0 });
      await waitFor(() => {
        expect(screen.queryByTestId('rsshub-dialog')).not.toBeInTheDocument();
      });

      // BottomSheet scrim ALSO ignores right-click and drag-out, closing only on left-click on scrim
      fireEvent.click(screen.getByTestId('desktop-sleep-btn'));
      const sheet = await screen.findByTestId('sleep-timer-sheet');
      const sheetScrim = sheet.parentElement as HTMLDivElement;
      expect(sheetScrim).toHaveClass('m-scrim--bottom');

      fireEvent.mouseDown(sheetScrim, { button: 2 });
      fireEvent.mouseUp(sheetScrim, { button: 2 });
      fireEvent.contextMenu(sheetScrim, { button: 2 });
      expect(screen.getByTestId('sleep-timer-sheet')).toBeInTheDocument();

      fireEvent.mouseDown(sheet, { button: 0 });
      fireEvent.mouseUp(sheetScrim, { button: 0 });
      fireEvent.click(sheetScrim, { button: 0 });
      expect(screen.getByTestId('sleep-timer-sheet')).toBeInTheDocument();

      fireEvent.mouseDown(sheetScrim, { button: 0 });
      fireEvent.click(sheetScrim, { button: 0 });
      await waitFor(() => {
        expect(screen.queryByTestId('sleep-timer-sheet')).not.toBeInTheDocument();
      });

      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('unifies Settings trailing chevrons, podcast initial placeholders across timeline/queue/player, and Subscriptions header actions on desktop vs mobile', async () => {
    // 1. Desktop (1200px): no duplicate Settings gear, labeled doneAll mark-all button, consistent 'S' placeholders, uniform Settings chevrons
    const desktop = renderMiniPod({ width: 1200 });
    await screen.findByText('Syntax & Signal');

    expect(screen.queryByTestId('subs-settings-btn')).not.toBeInTheDocument();
    expect(screen.getByTestId('nav-rail-settings')).toBeInTheDocument();

    const manageDownloadsBtn = screen.getByTestId('subs-manage-downloads');
    const manageDownloadsPath = manageDownloadsBtn.querySelector('svg path')?.getAttribute('d') ?? '';
    expect(manageDownloadsPath).not.toContain('M12 2C6.48');

    const markAllBtn = screen.getByTestId('subs-mark-all-played-btn');
    expect(markAllBtn).toHaveTextContent('Mark all as played');
    expect(markAllBtn.querySelector('svg')).not.toBeNull();

    // Idle desktop player cover shows generic microphone icon; Syntax & Signal timeline rows show 'S' initial
    const idleCover = screen.getByTestId('desktop-cover-btn');
    expect(idleCover).toHaveAttribute('data-placeholder-kind', 'icon');
    expect(idleCover.querySelector('svg')).not.toBeNull();

    const timelineList = screen.getByTestId('subs-timeline-list');
    const syntaxTimelineRow = Array.from(timelineList.querySelectorAll('[data-testid^="episode-row-"]')).find(
      (el) => el.textContent?.includes('SQLite WAL Mode on Desktop'),
    );
    expect(syntaxTimelineRow).toBeDefined();
    // jsdom does not decode data:image/svg+xml; simulate broken cover load like Chromium does for artworkless/broken covers
    const syntaxRowImg = syntaxTimelineRow!.querySelector('img');
    if (syntaxRowImg) fireEvent.error(syntaxRowImg);
    const rowPlaceholder = syntaxTimelineRow!.querySelector('.m-artwork-placeholder');
    expect(rowPlaceholder).toHaveAttribute('data-placeholder-kind', 'initial');
    expect(rowPlaceholder).toHaveTextContent('S');
    expect(rowPlaceholder?.querySelector('svg')).toBeNull();

    // Queue row for Syntax & Signal reuses 'S' initial, and playing it updates DesktopPlayerBar cover to 'S'
    fireEvent.click(screen.getByTestId('nav-rail-queue'));
    expect(await screen.findByTestId('queue-screen')).toBeInTheDocument();
    const firstQueueRow = await screen.findByTestId('queue-row-0');
    const queueRowImg = firstQueueRow.querySelector('img');
    if (queueRowImg) fireEvent.error(queueRowImg);
    const queuePlaceholder = firstQueueRow.querySelector('.m-artwork-placeholder');
    expect(queuePlaceholder).toHaveAttribute('data-placeholder-kind', 'initial');
    expect(queuePlaceholder).toHaveTextContent('S');

    fireEvent.click(firstQueueRow);
    await waitFor(() => {
      expect(screen.getByTestId('desktop-now-playing-title')).toHaveTextContent('Zero-Backend Sync');
    });
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const cover = screen.getByTestId('desktop-cover-btn');
      if (cover.tagName !== 'IMG') break;
      fireEvent.error(cover);
    }
    await waitFor(() => {
      const activeCover = screen.getByTestId('desktop-cover-btn');
      expect(activeCover).toHaveAttribute('data-placeholder-kind', 'initial');
      expect(activeCover).toHaveTextContent('S');
    });

    // SettingsPage: all 4 clickable rows display a 20px vector chevronRight icon and zero raw `›` characters
    fireEvent.click(screen.getByTestId('nav-rail-settings'));
    const settingsScreen = await screen.findByTestId('settings-screen');
    expect(settingsScreen.querySelectorAll('[data-settings-row]')).toHaveLength(9);
    for (const testId of [
      'settings-row-provider',
      'settings-row-device-name',
      'settings-row-import-opml',
      'settings-row-export-opml',
    ]) {
      const row = screen.getByTestId(testId);
      const chevron = row.querySelector('svg.m-settings-row__chevron');
      expect(chevron).not.toBeNull();
      expect(chevron?.getAttribute('width')).toBe('20');
      expect(chevron?.getAttribute('height')).toBe('20');
      expect(row.textContent).not.toContain('›');
    }

    desktop.unmount();
    useRouteStore.getState().reset();

    // 2. Mobile (390px): subs-settings-btn stays accessible and mark-all-played is a compact icon button
    renderMiniPod({ width: 390 });
    await screen.findByText('Syntax & Signal');
    expect(screen.getByTestId('subs-settings-btn')).toBeInTheDocument();
    const mobileMarkAll = screen.getByTestId('subs-mark-all-played-btn');
    expect(mobileMarkAll).toHaveAttribute('aria-label', 'Mark all as played');
    expect(mobileMarkAll.textContent?.trim()).toBe('');
    expect(mobileMarkAll.querySelector('svg')).not.toBeNull();
  });

  it('rolls back overlapping failed useSettingsStore updates without resurrecting failed keys or clobbering authoritative resets/receives', async () => {
    const { host, unmount } = renderMiniPod({ width: 1200 });
    await screen.findByText('Syntax & Signal');
    unmount();

    const gateA = createDeferred<void>();
    const gateB = createDeferred<void>();
    const updateSpy = vi
      .spyOn(host.settings, 'update')
      .mockImplementationOnce(async () => {
        await gateA.promise;
        throw new Error('fail A');
      })
      .mockImplementationOnce(async () => {
        await gateB.promise;
        throw new Error('fail B');
      });

    const pA = useSettingsStore
      .getState()
      .update(host, { rsshubBaseUrl: 'https://failed-a.example' })
      .catch(() => 'errA');
    const pB = useSettingsStore
      .getState()
      .update(host, { backgroundRefreshHours: 12 })
      .catch(() => 'errB');

    expect(useSettingsStore.getState().settings.rsshubBaseUrl).toBe('https://failed-a.example');
    expect(useSettingsStore.getState().settings.backgroundRefreshHours).toBe(12);

    // Fail A first -> rolls back rsshubBaseUrl only, keeping B's in-flight optimistic value
    gateA.resolve();
    expect(await pA).toBe('errA');
    expect(useSettingsStore.getState().settings.rsshubBaseUrl).toBeUndefined();
    expect(useSettingsStore.getState().settings.backgroundRefreshHours).toBe(12);

    // Fail B second -> rolls back backgroundRefreshHours without resurrecting failed A
    gateB.resolve();
    expect(await pB).toBe('errB');
    expect(useSettingsStore.getState().settings.rsshubBaseUrl).toBeUndefined();
    expect(useSettingsStore.getState().settings.backgroundRefreshHours).toBe(3);

    // Authoritative receive() while an update is in flight prevents stale failure rollback from clobbering it
    const gateC = createDeferred<void>();
    updateSpy.mockImplementationOnce(async () => {
      await gateC.promise;
      throw new Error('fail C');
    });
    const pC = useSettingsStore
      .getState()
      .update(host, { rsshubBaseUrl: 'https://stale-c.example' })
      .catch(() => 'errC');
    useSettingsStore.getState().receive({
      ...useSettingsStore.getState().settings,
      rsshubBaseUrl: 'https://stale-c.example',
    });
    gateC.resolve();
    expect(await pC).toBe('errC');
    expect(useSettingsStore.getState().settings.rsshubBaseUrl).toBe('https://stale-c.example');
    updateSpy.mockRestore();
  });

  it('guards PodcastDetail load-older and unsubscribe (detail & grid) with synchronous ref locks, redacted error snackbars, localized fallbacks, and zero unhandled rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const { host } = renderMiniPod({ width: 1200 });
      await screen.findByText('Syntax & Signal');

      const feeds = await host.feeds.list();
      const syntax = feeds.find((f) => f.title === 'Syntax & Signal')!;
      const mdr = feeds.find((f) => f.title === 'Minimalist Design Radio')!;

      // 1. PodcastDetail Load older episodes: same-frame double click calls loadOlder strictly once,
      // disables immediately, catches secret-bearing & empty errors without unhandled rejections, and retries cleanly.
      fireEvent.click(screen.getByTestId(`feed-tile-${syntax.feedKey}`));
      expect(await screen.findByTestId('podcast-detail-screen')).toBeInTheDocument();
      const loadOlderBtn = await screen.findByTestId('detail-load-older-btn');

      const origLoadOlder = host.feeds.loadOlder.bind(host.feeds);
      const loadOlderFailGate = createDeferred<void>();
      const loadOlderSpy = vi
        .spyOn(host.feeds, 'loadOlder')
        .mockImplementationOnce(async () => {
          await loadOlderFailGate.promise;
          throw new Error(
            'Archive timeout for https://alice:archive_secret_99@feeds.example.org/p2.xml',
          );
        });

      clickTwiceSameFrame(loadOlderBtn);
      expect(loadOlderSpy).toHaveBeenCalledTimes(1);
      expect(loadOlderBtn).toBeDisabled();

      loadOlderFailGate.resolve();
      const loadOlderErrSnack = await screen.findByTestId('snackbar');
      expect(loadOlderErrSnack).toHaveAttribute('data-tone', 'error');
      expect(loadOlderErrSnack.textContent).toContain('Archive timeout');
      expect(loadOlderErrSnack.textContent).not.toContain('archive_secret_99');
      expect(loadOlderBtn).not.toBeDisabled();

      // Empty/opaque error falls back to plain localized message
      act(() => useSnackbarStore.getState().clear());
      loadOlderSpy.mockRejectedValueOnce(new Error('   '));
      fireEvent.click(loadOlderBtn);
      const loadOlderFallbackSnack = await screen.findByTestId('snackbar');
      expect(loadOlderFallbackSnack).toHaveAttribute('data-tone', 'error');
      expect(loadOlderFallbackSnack).toHaveTextContent(
        'Could not load older episodes. Please try again.',
      );
      expect(loadOlderBtn).not.toBeDisabled();

      // Retry with same-frame double click -> strictly 1 call, loads archive episodes and hides button
      act(() => useSnackbarStore.getState().clear());
      const loadOlderOkGate = createDeferred<void>();
      loadOlderSpy.mockImplementationOnce(async (fk) => {
        await loadOlderOkGate.promise;
        return origLoadOlder(fk);
      });
      clickTwiceSameFrame(loadOlderBtn);
      expect(loadOlderSpy).toHaveBeenCalledTimes(3);
      expect(loadOlderBtn).toBeDisabled();

      loadOlderOkGate.resolve();
      expect(await screen.findByText(/38: Archive — Designing Calm Interfaces/)).toBeInTheDocument();
      expect(screen.queryByTestId('detail-load-older-btn')).not.toBeInTheDocument();
      loadOlderSpy.mockRestore();

      // 2. PodcastDetail Unsubscribe: same-frame double click calls unsubscribe strictly once,
      // catches errors cleanly while staying on PodcastDetail, then retries and navigates back.
      const origUnsubscribe = host.feeds.unsubscribe.bind(host.feeds);
      const detailUnsubFailGate = createDeferred<void>();
      const unsubSpy = vi
        .spyOn(host.feeds, 'unsubscribe')
        .mockImplementationOnce(async () => {
          await detailUnsubFailGate.promise;
          throw new Error('Unsubscribe storage busy token=unsub_secret_77');
        });

      fireEvent.click(screen.getByTestId('detail-overflow-btn'));
      const detailUnsubBtn = await screen.findByTestId('detail-menu-unsubscribe');
      clickTwiceSameFrame(detailUnsubBtn);
      expect(unsubSpy).toHaveBeenCalledTimes(1);

      // Reopening overflow menu while unsubscribe is still in flight keeps Unsubscribe disabled
      fireEvent.click(screen.getByTestId('detail-overflow-btn'));
      expect(await screen.findByTestId('detail-menu-unsubscribe')).toBeDisabled();
      fireEvent.keyDown(window, { key: 'Escape' });

      detailUnsubFailGate.resolve();
      const detailUnsubErrSnack = await screen.findByTestId('snackbar');
      expect(detailUnsubErrSnack).toHaveAttribute('data-tone', 'error');
      expect(detailUnsubErrSnack.textContent).toContain('Unsubscribe storage busy');
      expect(detailUnsubErrSnack.textContent).not.toContain('unsub_secret_77');
      expect(screen.getByTestId('podcast-detail-screen')).toBeInTheDocument();

      // Empty error falls back to plain localized message
      act(() => useSnackbarStore.getState().clear());
      unsubSpy.mockRejectedValueOnce(new Error(''));
      fireEvent.click(screen.getByTestId('detail-overflow-btn'));
      const detailUnsubRetry1 = await screen.findByTestId('detail-menu-unsubscribe');
      expect(detailUnsubRetry1).not.toBeDisabled();
      fireEvent.click(detailUnsubRetry1);
      const detailUnsubFallbackSnack = await screen.findByTestId('snackbar');
      expect(detailUnsubFallbackSnack).toHaveAttribute('data-tone', 'error');
      expect(detailUnsubFallbackSnack).toHaveTextContent(
        'Could not unsubscribe. Please try again.',
      );
      expect(screen.getByTestId('podcast-detail-screen')).toBeInTheDocument();

      // Retry succeeds and navigates back to Subscriptions
      act(() => useSnackbarStore.getState().clear());
      unsubSpy.mockImplementationOnce((fk) => origUnsubscribe(fk));
      fireEvent.click(screen.getByTestId('detail-overflow-btn'));
      fireEvent.click(await screen.findByTestId('detail-menu-unsubscribe'));
      expect(await screen.findByTestId('subscriptions-screen')).toBeInTheDocument();
      const detailUnsubOkSnack = await screen.findByTestId('snackbar');
      expect(detailUnsubOkSnack).toHaveAttribute('data-tone', 'info');
      expect(detailUnsubOkSnack).toHaveTextContent('Unsubscribed from "Syntax & Signal"');
      expect(screen.queryByTestId(`feed-tile-${syntax.feedKey}`)).not.toBeInTheDocument();

      // 3. SubscriptionsGrid context menu Unsubscribe: same-frame double click calls unsubscribe strictly once,
      // catches errors cleanly while keeping the tile, then retries and removes it.
      act(() => useSnackbarStore.getState().clear());
      const gridUnsubFailGate = createDeferred<void>();
      unsubSpy.mockImplementationOnce(async () => {
        await gridUnsubFailGate.promise;
        throw new Error('Grid unsubscribe failed api_key=grid_secret_55');
      });

      fireEvent.contextMenu(screen.getByTestId(`feed-tile-${mdr.feedKey}`), {
        clientX: 200,
        clientY: 200,
      });
      const gridUnsubBtn = await screen.findByTestId(`subs-unsubscribe-${mdr.feedKey}`);
      clickTwiceSameFrame(gridUnsubBtn);
      expect(unsubSpy).toHaveBeenCalledTimes(4);

      // Reopening context menu while unsubscribe is still in flight keeps Unsubscribe disabled for that feed
      fireEvent.contextMenu(screen.getByTestId(`feed-tile-${mdr.feedKey}`), {
        clientX: 200,
        clientY: 200,
      });
      expect(await screen.findByTestId(`subs-unsubscribe-${mdr.feedKey}`)).toBeDisabled();
      fireEvent.keyDown(window, { key: 'Escape' });

      gridUnsubFailGate.resolve();
      const gridUnsubErrSnack = await screen.findByTestId('snackbar');
      expect(gridUnsubErrSnack).toHaveAttribute('data-tone', 'error');
      expect(gridUnsubErrSnack.textContent).toContain('Grid unsubscribe failed');
      expect(gridUnsubErrSnack.textContent).not.toContain('grid_secret_55');
      expect(screen.getByTestId(`feed-tile-${mdr.feedKey}`)).toBeInTheDocument();

      // Retry succeeds and removes tile cleanly
      act(() => useSnackbarStore.getState().clear());
      unsubSpy.mockImplementationOnce((fk) => origUnsubscribe(fk));
      fireEvent.contextMenu(screen.getByTestId(`feed-tile-${mdr.feedKey}`), {
        clientX: 200,
        clientY: 200,
      });
      const gridUnsubRetry = await screen.findByTestId(`subs-unsubscribe-${mdr.feedKey}`);
      expect(gridUnsubRetry).not.toBeDisabled();
      fireEvent.click(gridUnsubRetry);

      await waitFor(() => {
        expect(screen.queryByTestId(`feed-tile-${mdr.feedKey}`)).not.toBeInTheDocument();
      });
      const gridUnsubOkSnack = await screen.findByTestId('snackbar');
      expect(gridUnsubOkSnack).toHaveAttribute('data-tone', 'info');
      expect(gridUnsubOkSnack).toHaveTextContent('Unsubscribed from "Minimalist Design Radio"');
      unsubSpy.mockRestore();

      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
