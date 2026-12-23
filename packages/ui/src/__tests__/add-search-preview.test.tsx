import { fireEvent, screen, waitFor } from '@testing-library/react';
import { MiniPodError, type SearchResult } from '@minipod/core';
import { describe, expect, it, vi } from 'vitest';
import { findAlternativeSearchResult } from '../features/add/AddSearch';
import { renderMiniPod } from './test-helpers';

describe('Unified Add / Search / Top Charts / FeedPreview / 401 / Multi-Feed / OPML', () => {
  it('displays Top Charts when input is empty, switches countries, and filters search across All / Apple / PodcastIndex / fyyd / gpodder', async () => {
    renderMiniPod({ width: 1024 });

    await screen.findByText('Syntax & Signal');
    fireEvent.click(screen.getByTestId('nav-rail-add-fab'));

    // Empty input shows Top Charts
    expect(await screen.findByTestId('top-charts-section')).toBeInTheDocument();
    expect(await screen.findByText('Accidental Tech Podcast')).toBeInTheDocument();

    // Switch Top Charts country to Japan
    fireEvent.change(screen.getByTestId('top-charts-country-select'), {
      target: { value: 'JP' },
    });
    expect(await screen.findByText(/Accidental Tech Podcast \(JP #1\)/)).toBeInTheDocument();

    // Search for "Free Software" — gpodder has weight 0 in `All` (`combined`), selectable alone via `gpodder` chip
    const input = screen.getByTestId('add-search-input');
    fireEvent.change(input, { target: { value: 'Free Software' } });

    fireEvent.click(screen.getByTestId('source-chip-gpodder'));
    expect(await screen.findByText('Free Software Weekly')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('source-chip-fyyd'));
    fireEvent.change(input, { target: { value: 'Open Web' } });
    expect(await screen.findByText('Open Web Craft')).toBeInTheDocument();
  });

  it('detects itpc:// / pcast:// / feed:// URLs, streams episode from FeedPreview without subscribing, then subscribes', async () => {
    const { host, engine } = renderMiniPod({ width: 1024 });

    await screen.findByText('Syntax & Signal');
    const initialSubCount = (await host.feeds.list()).length;

    fireEvent.click(screen.getByTestId('nav-rail-add-fab'));
    const input = await screen.findByTestId('add-search-input');

    fireEvent.change(input, { target: { value: 'itpc://feeds.example.org/indie-synth.xml' } });
    const openUrlBtn = await screen.findByTestId('add-open-url-btn');
    fireEvent.click(openUrlBtn);

    expect(await screen.findByTestId('feed-preview-screen')).toBeInTheDocument();
    expect(screen.getAllByText('Indie Synth').length).toBeGreaterThan(0);

    // Preview episode rows have zero inline buttons; tapping row 0 directly streams WITHOUT subscribing!
    const previewRow0 = screen.getByTestId('preview-ep-row-0');
    expect(previewRow0.querySelectorAll('button')).toHaveLength(0);
    fireEvent.click(previewRow0);
    await waitFor(() => {
      expect(engine.getSnapshot().playing).toBe(true);
    });
    expect((await host.feeds.list()).length).toBe(initialSubCount);

    // Context menu Add-to-Queue on episode 1 in FeedPreview also works without subscribing,
    // and is silent: NO pop-up snackbar (v0.1.40)
    const queueKeysBefore = new Set((await host.queue.list()).map((r) => r.episode.episodeKey));
    fireEvent.contextMenu(screen.getByTestId('preview-ep-row-1'), { clientX: 160, clientY: 220 });
    expect(await screen.findByTestId('preview-ep-context-menu')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('preview-ep-queue-1'));
    let addedKey = '';
    await waitFor(async () => {
      const added = (await host.queue.list()).filter(
        (r) => !queueKeysBefore.has(r.episode.episodeKey),
      );
      expect(added).toHaveLength(1);
      addedKey = added[0]!.episode.episodeKey;
    });
    expect(screen.queryByTestId('snackbar')).toBeNull();
    expect((await host.feeds.list()).length).toBe(initialSubCount);

    // Context menu `Play next` on episode 1 moves it to the queue head, also with NO snackbar
    const idxBeforePlayNext = (await host.queue.list()).findIndex(
      (r) => r.episode.episodeKey === addedKey,
    );
    expect(idxBeforePlayNext).toBeGreaterThan(1);
    fireEvent.contextMenu(screen.getByTestId('preview-ep-row-1'), { clientX: 160, clientY: 260 });
    expect(await screen.findByTestId('preview-ep-context-menu')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('preview-ep-play-next-1'));
    await waitFor(async () => {
      const q = await host.queue.list();
      const idx = q.findIndex((r) => r.episode.episodeKey === addedKey);
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(idx).toBeLessThanOrEqual(1);
    });
    expect(screen.queryByTestId('snackbar')).toBeNull();
    expect((await host.feeds.list()).length).toBe(initialSubCount);

    // Swipe-left on episode 0 in FeedPreview triggers Play Next with in-place row Undo (no snackbar)
    fireEvent.touchStart(previewRow0, { touches: [{ clientX: 260, clientY: 120 }] });
    fireEvent.touchMove(previewRow0, { touches: [{ clientX: 150, clientY: 121 }] });
    fireEvent.touchEnd(previewRow0, { changedTouches: [{ clientX: 140, clientY: 121 }] });
    expect(await screen.findByTestId(/^inline-undo-(?!btn)/)).toHaveTextContent('Playing next');
    expect(screen.queryByTestId('snackbar')).toBeNull();

    // Now click Subscribe -> navigates to PodcastDetail and adds to Subscriptions
    fireEvent.click(screen.getByTestId('preview-subscribe-btn'));
    expect(await screen.findByTestId('podcast-detail-screen')).toBeInTheDocument();
    expect((await host.feeds.list()).length).toBe(initialSubCount + 1);
  });

  it('prompts inline for HTTP 401 Basic Auth credentials and retries feed preview', async () => {
    renderMiniPod({ width: 1024 });

    await screen.findByText('Syntax & Signal');
    fireEvent.click(screen.getByTestId('nav-rail-add-fab'));

    const input = await screen.findByTestId('add-search-input');
    fireEvent.change(input, { target: { value: 'https://private.example.org/feed.xml' } });
    fireEvent.click(await screen.findByTestId('add-open-url-btn'));

    // 401 Auth prompt appears inline
    expect(await screen.findByTestId('preview-auth-form')).toBeInTheDocument();
    expect(screen.getByText(/Subscriber-Only Private Feed/)).toBeInTheDocument();

    // Wrong password keeps auth prompt and shows error
    fireEvent.change(screen.getByTestId('preview-auth-username'), { target: { value: 'alice' } });
    fireEvent.change(screen.getByTestId('preview-auth-password'), { target: { value: 'wrong' } });
    fireEvent.click(screen.getByTestId('preview-auth-retry-btn'));
    expect(await screen.findByTestId('preview-auth-error')).toBeInTheDocument();

    // Valid password resolves the protected feed preview
    fireEvent.change(screen.getByTestId('preview-auth-password'), { target: { value: 's3cr3t!' } });
    fireEvent.click(screen.getByTestId('preview-auth-retry-btn'));
    expect((await screen.findAllByText('Members Bonus Show (Private)')).length).toBeGreaterThan(0);
    expect(screen.getByTestId('preview-subscribe-btn')).toBeInTheDocument();
  });

  it('shows multi-feed HTML discovery radio selector when multiple <link rel="alternate"> feeds exist', async () => {
    renderMiniPod({ width: 1024 });

    await screen.findByText('Syntax & Signal');
    fireEvent.click(screen.getByTestId('nav-rail-add-fab'));

    const input = await screen.findByTestId('add-search-input');
    fireEvent.change(input, { target: { value: 'https://multi.example.org' } });
    fireEvent.click(await screen.findByTestId('add-open-url-btn'));

    expect(await screen.findByTestId('preview-choices-card')).toBeInTheDocument();
    expect(screen.getByText('Engineering Blog Podcast (MP3)')).toBeInTheDocument();
    expect(screen.getByText('Engineering Blog Video Cast (Atom)')).toBeInTheDocument();

    // Select the second (Atom) feed and open it
    fireEvent.click(screen.getByTestId('preview-choice-radio-1'));
    fireEvent.click(screen.getByTestId('preview-open-choice-btn'));

    expect(await screen.findByTestId('preview-subscribe-btn')).toBeInTheDocument();
    expect(screen.getAllByText('Blog Atom').length).toBeGreaterThan(0);
  });

  it('imports OPML subscriptions via checklist and adds local folder virtual feeds', async () => {
    const { host } = renderMiniPod({ width: 1024 });

    await screen.findByText('Syntax & Signal');
    const beforeCount = (await host.feeds.list()).length;

    fireEvent.click(screen.getByTestId('nav-rail-add-fab'));
    fireEvent.click(await screen.findByTestId('add-overflow-btn'));
    fireEvent.click(screen.getByTestId('add-menu-import-opml'));

    expect(await screen.findByTestId('opml-import-dialog')).toBeInTheDocument();
    const sampleOpml = `<?xml version="1.0"?><opml version="2.0"><body>
      <outline text="Show One" xmlUrl="https://feeds.example.org/opml-one.xml" />
      <outline text="Show Two" xmlUrl="https://feeds.example.org/opml-two.xml" />
    </body></opml>`;

    fireEvent.change(screen.getByTestId('opml-xml-textarea'), { target: { value: sampleOpml } });
    fireEvent.click(screen.getByTestId('opml-parse-btn'));

    expect(await screen.findByText('Show One')).toBeInTheDocument();
    expect(screen.getByText('Show Two')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('opml-confirm-import-btn'));
    await waitFor(async () => {
      expect((await host.feeds.list()).length).toBe(beforeCount + 2);
    });

    // Also add a local folder virtual feed
    fireEvent.click(screen.getByTestId('add-overflow-btn'));
    fireEvent.click(screen.getByTestId('add-menu-local-folder'));
    expect(await screen.findByTestId('local-folder-dialog')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('local-folder-path-input'), {
      target: { value: '/home/listener/Lectures' },
    });
    fireEvent.change(screen.getByTestId('local-folder-name-input'), {
      target: { value: 'CS Lectures' },
    });
    fireEvent.click(screen.getByTestId('local-folder-submit-btn'));

    expect(await screen.findByTestId('podcast-detail-screen')).toBeInTheDocument();
    expect((await screen.findAllByText('CS Lectures')).length).toBeGreaterThan(0);
  });

  it('shows feed host in search results, auto-hides unreachable results, and offers one-tap mirror retry or Search all on 403', async () => {
    const { host } = renderMiniPod({ width: 1024 });

    const xyzResult: SearchResult = {
      title: '知行小酒馆',
      author: '有知有行',
      feedUrl: 'https://feed.xyzfm.space/j8yp8gxkmgqr',
      source: 'apple',
    };
    const xmlyResult: SearchResult = {
      title: '知行小酒馆｜关注投资理财，更关注怎样更好地生活',
      author: '有知有行',
      feedUrl: 'https://www.ximalaya.com/album/46199233.xml',
      source: 'podcastindex',
    };
    const appleOnlyBlocked: SearchResult = {
      title: '面基',
      author: '面基',
      feedUrl: 'https://feed.xyzfm.space/6hpdgggtxpxb',
      source: 'apple',
    };

    const querySpy = vi.spyOn(host.search, 'query').mockImplementation(async (text, source) => {
      if (text === '面基') {
        if (source === 'apple') return [appleOnlyBlocked];
        return [
          {
            ...appleOnlyBlocked,
            feedUrl: 'https://rsshub.rssforever.com/xiaoyuzhou/podcast/6388760f22567e8ea6ad070f',
            source: 'podcastindex',
          },
        ];
      }
      if (source === 'apple') return [xyzResult];
      return [xyzResult, xmlyResult];
    });
    const origResolve = host.search.resolveUrl.bind(host.search);
    const resolveSpy = vi.spyOn(host.search, 'resolveUrl').mockImplementation(async (input, creds) => {
      if (input === xyzResult.feedUrl || input === appleOnlyBlocked.feedUrl) {
        throw new MiniPodError('network', 'Feed host (feed.xyzfm.space) blocked access (HTTP 403)', {
          details: { status: 403, reason: 'access-denied', host: 'feed.xyzfm.space' },
        });
      }
      if (input === xmlyResult.feedUrl) {
        return origResolve('https://feeds.example.org/indie-synth.xml', creds);
      }
      return origResolve(input, creds);
    });

    await screen.findByText('Syntax & Signal');
    fireEvent.click(screen.getByTestId('nav-rail-add-fab'));
    const input = await screen.findByTestId('add-search-input');
    fireEvent.change(input, { target: { value: '知行小酒馆' } });

    // Both results render their feed host alongside the author
    expect(await screen.findByTestId('search-result-subtitle-0')).toHaveTextContent(
      '有知有行 · feed.xyzfm.space',
    );
    expect(screen.getByTestId('search-result-subtitle-1')).toHaveTextContent(
      '有知有行 · ximalaya.com',
    );

    // Tapping blocked xyzfm.space result auto-hides it and offers one-tap Try ximalaya.com action
    fireEvent.click(screen.getByTestId('search-result-0'));
    const snackbar = await screen.findByTestId('snackbar');
    expect(snackbar).toHaveTextContent(/feed\.xyzfm\.space/);
    expect(snackbar).toHaveTextContent(/403/);
    expect(screen.getByTestId('add-filtered-unavailable-hint')).toBeInTheDocument();
    expect(screen.getByTestId('search-result-subtitle-0')).toHaveTextContent('ximalaya.com');
    const actionBtn = screen.getByTestId('snackbar-action');
    expect(actionBtn).toHaveTextContent('ximalaya.com');

    // One-tap retry opens the working mirror feed preview
    fireEvent.click(actionBtn);
    expect(await screen.findByTestId('feed-preview-screen')).toBeInTheDocument();

    // Navigate back, search another show under Apple only -> blocked -> offers "Search all"
    fireEvent.click(screen.getByTestId('preview-back-btn'));
    const inputAgain = await screen.findByTestId('add-search-input');
    fireEvent.change(inputAgain, { target: { value: '面基' } });
    fireEvent.click(await screen.findByTestId('source-chip-apple'));
    expect(await screen.findByTestId('search-result-subtitle-0')).toHaveTextContent(
      'feed.xyzfm.space',
    );
    fireEvent.click(screen.getByTestId('search-result-0'));
    const appleAction = await screen.findByTestId('snackbar-action');
    expect(appleAction).toHaveTextContent(/Search all|搜全部来源|すべて検索/);
    fireEvent.click(appleAction);
    expect(await screen.findByTestId('search-result-subtitle-0')).toHaveTextContent(
      'rsshub.rssforever.com',
    );

    querySpy.mockRestore();
    resolveSpy.mockRestore();
  });

  it('opens web search for Xiaoyuzhou/Ximalaya, auto-pastes link on return, and saves custom RSSHub instance', async () => {
    const { host } = renderMiniPod({ width: 1024 });
    const openExtSpy = vi.spyOn(host.files, 'openExternal').mockResolvedValue();
    const origResolve = host.search.resolveUrl.bind(host.search);
    const resolveSpy = vi.spyOn(host.search, 'resolveUrl').mockImplementation(async (input, creds) => {
      if (input.includes('xiaoyuzhoufm.com/podcast/6388760f22567e8ea6ad070f')) {
        return origResolve('https://feeds.example.org/indie-synth.xml', creds);
      }
      return origResolve(input, creds);
    });

    let clipText = 'https://www.xiaoyuzhoufm.com/podcast/6388760f22567e8ea6ad070f';
    const origClipboard = navigator.clipboard;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: vi.fn(async () => clipText),
      },
    });

    try {
      await screen.findByText('Syntax & Signal');
      fireEvent.click(screen.getByTestId('nav-rail-add-fab'));

      // Configure custom RSSHub instance from overflow menu
      fireEvent.click(await screen.findByTestId('add-overflow-btn'));
      fireEvent.click(screen.getByTestId('add-menu-rsshub'));
      expect(await screen.findByTestId('rsshub-dialog')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('rsshub-preset-rsshub.ktachibana.party'));
      fireEvent.click(screen.getByTestId('rsshub-save-btn'));
      await waitFor(async () => {
        expect((await host.settings.get()).rsshubBaseUrl).toBe('https://rsshub.ktachibana.party');
      });

      // Type query -> web search helper appears above results -> click Web: Xiaoyuzhou
      const input = await screen.findByTestId('add-search-input');
      fireEvent.change(input, { target: { value: 'Accidental' } });
      const resultsList = await screen.findByTestId('add-results-list');
      const webHelper = screen.getByTestId('add-web-search-helper');
      expect(
        Boolean(webHelper.compareDocumentPosition(resultsList) & Node.DOCUMENT_POSITION_FOLLOWING),
      ).toBe(true);
      fireEvent.change(input, { target: { value: '面基' } });
      const xyzBtn = await screen.findByTestId('add-web-search-xiaoyuzhou');
      fireEvent.click(xyzBtn);
      expect(openExtSpy).toHaveBeenCalledWith(
        expect.stringContaining('site%3Axiaoyuzhoufm.com%2Fpodcast'),
      );

      // Returning to app triggers automatic clipboard paste & preview resolution
      fireEvent(window, new Event('focus'));
      expect(await screen.findByTestId('feed-preview-screen')).toBeInTheDocument();

      // When silent clipboard read fails on return (e.g. iOS WKWebView), show one-tap return-paste banner
      fireEvent.click(screen.getByTestId('preview-back-btn'));
      const input2 = await screen.findByTestId('add-search-input');
      fireEvent.change(input2, { target: { value: '知行' } });
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          readText: vi.fn(async () => {
            throw new Error('NotAllowedError');
          }),
        },
      });
      fireEvent.click(await screen.findByTestId('add-web-search-ximalaya'));
      expect(openExtSpy).toHaveBeenCalledWith(
        expect.stringContaining('site%3Aximalaya.com%2Falbum'),
      );
      fireEvent(window, new Event('focus'));
      expect(await screen.findByTestId('add-return-paste-btn')).toBeInTheDocument();

      // Suppress unused warning
      clipText = '';
      expect(clipText).toBe('');
    } finally {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: origClipboard,
      });
      openExtSpy.mockRestore();
      resolveSpy.mockRestore();
    }
  });

  it('findAlternativeSearchResult uses strict mirror matching and refuses unrelated short-substring shows on 403', async () => {
    const techGenericOpen: SearchResult = {
      title: '科技｜每日新闻速递',
      author: '新闻电台',
      feedUrl: 'https://feeds.example.com/tech-daily.xml',
      source: 'apple',
    };
    const techMorningBlocked: SearchResult = {
      title: '科技早知道',
      author: '声动活泼',
      feedUrl: 'https://feed.xyzfm.space/techmorning01',
      source: 'podcastindex',
    };
    const aiBriefOpen: SearchResult = {
      title: 'AI: Daily Brief',
      author: 'Tech News',
      feedUrl: 'https://feeds.example.com/ai-brief.xml',
      source: 'apple',
    };
    const brainBlocked: SearchResult = {
      title: 'Brain & Philosophy Podcast',
      author: 'Mind Lab',
      feedUrl: 'https://feed.xyzfm.space/brainphil03',
      source: 'podcastindex',
    };
    const meetupOpen: SearchResult = {
      title: '周末和网友面基翻车实录合集',
      author: '闲聊频道',
      feedUrl: 'https://feeds.example.com/meetup.xml',
      source: 'apple',
    };
    const mianjiBlocked: SearchResult = {
      title: '面基',
      author: '面基',
      feedUrl: 'https://feed.xyzfm.space/mianji05',
      source: 'podcastindex',
    };
    const legitBlocked: SearchResult = {
      title: '知行小酒馆',
      author: '有知有行',
      feedUrl: 'https://feed.xyzfm.space/j8yp8gxkmgqr',
      source: 'apple',
    };
    const legitBrandedOpen: SearchResult = {
      title: '有知有行·知行小酒馆｜关注投资理财',
      author: '有知有行',
      feedUrl: 'https://www.ximalaya.com/album/46199233.xml',
      source: 'podcastindex',
    };

    expect(findAlternativeSearchResult(techMorningBlocked, [techGenericOpen])).toBeUndefined();
    expect(findAlternativeSearchResult(brainBlocked, [aiBriefOpen])).toBeUndefined();
    expect(findAlternativeSearchResult(mianjiBlocked, [meetupOpen])).toBeUndefined();
    expect(findAlternativeSearchResult(legitBlocked, [legitBrandedOpen])).toEqual(legitBrandedOpen);

    // End-to-end UI check: tapping blocked "科技早知道" when "科技｜每日新闻速递" is listed must NOT suggest feeds.example.com
    const { host } = renderMiniPod({ width: 1024 });
    const querySpy = vi.spyOn(host.search, 'query').mockResolvedValue([
      techMorningBlocked,
      techGenericOpen,
    ]);
    const resolveSpy = vi.spyOn(host.search, 'resolveUrl').mockRejectedValue(
      new MiniPodError('network', 'Feed host (feed.xyzfm.space) blocked access (HTTP 403)', {
        details: { status: 403, reason: 'access-denied', host: 'feed.xyzfm.space' },
      }),
    );

    try {
      await screen.findByText('Syntax & Signal');
      fireEvent.click(screen.getByTestId('nav-rail-add-fab'));
      fireEvent.change(await screen.findByTestId('add-search-input'), {
        target: { value: '科技' },
      });

      expect(await screen.findByTestId('search-result-subtitle-0')).toHaveTextContent(
        'feed.xyzfm.space',
      );
      fireEvent.click(screen.getByTestId('search-result-0'));
      const snackbar = await screen.findByTestId('snackbar');
      expect(snackbar).toHaveTextContent(/403/);
      expect(screen.queryByTestId('snackbar-action')).not.toBeInTheDocument();
    } finally {
      querySpy.mockRestore();
      resolveSpy.mockRestore();
    }
  });
});
