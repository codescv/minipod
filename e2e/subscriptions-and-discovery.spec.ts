import { expect, test } from '@playwright/test';
import {
  assertNoHorizontalOverflow,
  captureVibeScoutScreenshot,
  openPresetPage,
} from './helpers/minipod';

test.describe('@subscriptions-and-library Home Subscriptions, Podcast Detail & Downloads', () => {
  test('renders seeded subscriptions grid, Latest Episodes timeline, Podcast Detail filters, and Manage Downloads', async ({
    browser,
    baseURL,
  }) => {
    const { context, page, errors, unexpectedExternalUrls } = await openPresetPage(
      browser,
      'desktop',
      '/',
      baseURL,
      'light',
    );
    try {
      await expect(page.getByTestId('desktop-nav-rail')).toBeVisible();
      await expect(page.getByTestId('subscriptions-screen')).toBeVisible();
      await expect(page.getByTestId('subs-grid')).toBeVisible();

      const feedTiles = page.locator('[data-testid^="feed-tile-"]');
      await expect(feedTiles).toHaveCount(3);
      await expect(page.getByTestId('subs-timeline-section')).toBeVisible();
      await expect(page.getByTestId('subs-timeline-list')).toBeVisible();

      // Desktop hides duplicate header Settings gear, shows labeled mark-all button, and reuses 'S' placeholder for Syntax & Signal
      await expect(page.getByTestId('subs-settings-btn')).toHaveCount(0);
      await expect(page.getByTestId('subs-mark-all-played-btn')).toContainText('Mark all as played');
      const syntaxRow = page
        .getByTestId('subs-timeline-list')
        .locator('[data-testid^="episode-row-"]')
        .filter({ hasText: 'SQLite WAL Mode on Desktop' });
      await expect(syntaxRow.locator('.m-artwork-placeholder')).toHaveAttribute(
        'data-placeholder-kind',
        'initial',
      );
      await expect(syntaxRow.locator('.m-artwork-placeholder')).toHaveText('S');

      await assertNoHorizontalOverflow(page, 'subscriptions desktop light');
      await captureVibeScoutScreenshot(page, '01-subscriptions-desktop');

      // Verify desktop NavRail label has comfortable breathing room and never hugs the divider
      const railMetrics = await page.evaluate(() => {
        const rail = document.querySelector('[data-testid="desktop-nav-rail"]');
        const label = document.querySelector('[data-testid="nav-rail-subscriptions"] .m-nav-item__label');
        if (!rail || !label) return null;
        const railRect = rail.getBoundingClientRect();
        const labelRect = label.getBoundingClientRect();
        return {
          leftGap: labelRect.left - railRect.left,
          rightGap: railRect.right - labelRect.right,
          truncated: label.scrollWidth > label.clientWidth + 1,
        };
      });
      expect(railMetrics).not.toBeNull();
      expect(railMetrics!.leftGap).toBeGreaterThanOrEqual(8);
      expect(railMetrics!.rightGap).toBeGreaterThanOrEqual(8);
      expect(railMetrics!.truncated).toBe(false);

      // Open Podcast Detail for "Syntax & Signal" (has downloaded + unplayed episodes)
      await feedTiles.filter({ hasText: 'Syntax & Signal' }).click();
      await expect(page.getByTestId('podcast-detail-screen')).toBeVisible();
      await expect(page.getByTestId('detail-episode-list')).toBeVisible();
      await assertNoHorizontalOverflow(page, 'podcast detail all');

      // Copy feed URL when Clipboard API is restricted: must attempt execCommand fallback and report failure honestly
      await page.evaluate(() => {
        const w = window as unknown as {
          __execCopyCalls?: number;
          __allowExecCopy?: boolean;
          __origClipboardDesc?: PropertyDescriptor | undefined;
          __origExecCommand?: typeof document.execCommand;
        };
        w.__execCopyCalls = 0;
        w.__allowExecCopy = false;
        w.__origClipboardDesc = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
        w.__origExecCommand = document.execCommand;
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: () => Promise.reject(new Error('Clipboard restricted')),
          },
        });
        document.execCommand = ((cmd: string) => {
          if (cmd === 'copy') w.__execCopyCalls = (w.__execCopyCalls ?? 0) + 1;
          return Boolean(w.__allowExecCopy);
        }) as typeof document.execCommand;
      });
      try {
        await page.getByTestId('detail-overflow-btn').click();
        await page.getByTestId('detail-menu-copy-url').click();
        const copyFailSnack = page.locator('[data-testid="snackbar"][data-tone="error"]');
        await expect(copyFailSnack).toContainText('Could not copy to clipboard');
        const execCallsAfterFail = await page.evaluate(
          () => (window as unknown as { __execCopyCalls?: number }).__execCopyCalls ?? 0,
        );
        expect(execCallsAfterFail).toBe(1);
        await copyFailSnack.getByRole('button').click();
        await expect(page.getByTestId('snackbar')).toHaveCount(0);

        // Enable legacy execCommand fallback -> copy succeeds cleanly
        await page.evaluate(() => {
          (window as unknown as { __allowExecCopy?: boolean }).__allowExecCopy = true;
        });
        await page.getByTestId('detail-overflow-btn').click();
        await page.getByTestId('detail-menu-copy-url').click();
        await expect(page.locator('[data-testid="snackbar"][data-tone="info"]')).toContainText(
          'Copied to clipboard',
        );
      } finally {
        await page.evaluate(() => {
          const w = window as unknown as {
            __origClipboardDesc?: PropertyDescriptor | undefined;
            __origExecCommand?: typeof document.execCommand;
          };
          if (w.__origClipboardDesc) {
            Object.defineProperty(navigator, 'clipboard', w.__origClipboardDesc);
          } else {
            delete (navigator as unknown as Record<string, unknown>)['clipboard'];
          }
          if (w.__origExecCommand) {
            document.execCommand = w.__origExecCommand;
          }
        });
      }

      // Cycle all 3 filter chips (Unplayed -> Downloaded -> All)
      await page.getByTestId('filter-chip-unplayed').click();
      await expect(page.getByTestId('detail-episode-list')).toBeVisible();
      await page.getByTestId('filter-chip-downloaded').click();
      await expect(page.getByTestId('detail-episode-list')).toBeVisible();
      await page.getByTestId('filter-chip-all').click();

      // Return to Subscriptions and inspect Manage Downloads
      await page.getByTestId('detail-back-btn').click();
      await expect(page.getByTestId('subscriptions-screen')).toBeVisible();
      await page.getByTestId('subs-manage-downloads').click();
      await expect(page.getByTestId('downloads-screen')).toBeVisible();
      await expect(page.getByTestId('downloads-list')).toBeVisible();
      await assertNoHorizontalOverflow(page, 'downloads desktop');

      await page.getByTestId('downloads-back-btn').click();
      await expect(page.getByTestId('subscriptions-screen')).toBeVisible();

      expect(unexpectedExternalUrls).toEqual([]);
      errors.assertZeroErrors('subscriptions & downloads desktop');
    } finally {
      await context.close();
    }
  });

  test('ignores delayed stale unplayed filter responses when switching rapidly to downloaded in PodcastDetail', async ({
    browser,
    baseURL,
  }) => {
    const { context, page, errors, unexpectedExternalUrls } = await openPresetPage(
      browser,
      'desktop',
      '/',
      baseURL,
      'light',
    );
    try {
      await page.locator('[data-testid^="feed-tile-"]').filter({ hasText: 'Syntax & Signal' }).click();
      await expect(page.getByTestId('podcast-detail-screen')).toBeVisible();
      await expect(page.getByTestId('detail-episode-list')).toContainText('39: SQLite WAL Mode');

      // Delay only the 'unplayed' episodes.list call behind a manual gate while letting 'downloaded' resolve immediately
      await page.evaluate(() => {
        const w = window as unknown as {
          __minipodDevHost: {
            episodes: {
              list: (feedKey: string, filter: string) => Promise<{ items: unknown[] }>;
            };
          };
          __detailFilterTest: {
            unplayedRequested: boolean;
            unplayedResolved: boolean;
            releaseUnplayed: (() => void) | null;
          };
        };
        const host = w.__minipodDevHost;
        const origList = host.episodes.list.bind(host.episodes);
        const state = {
          unplayedRequested: false,
          unplayedResolved: false,
          releaseUnplayed: null as (() => void) | null,
        };
        w.__detailFilterTest = state;
        host.episodes.list = async (feedKey: string, filter: string) => {
          const result = await origList(feedKey, filter);
          if (filter === 'unplayed' && !state.unplayedRequested) {
            state.unplayedRequested = true;
            await new Promise<void>((resolve) => {
              state.releaseUnplayed = resolve;
            });
            state.unplayedResolved = true;
          }
          return result;
        };
      });

      await page.getByTestId('filter-chip-unplayed').click();
      await page.waitForFunction(
        () =>
          Boolean(
            (window as unknown as { __detailFilterTest?: { unplayedRequested: boolean } })
              .__detailFilterTest?.unplayedRequested,
          ),
      );

      // Rapidly switch to Downloaded while the Unplayed request is still pending
      await page.getByTestId('filter-chip-downloaded').click();
      await expect(page.getByTestId('filter-chip-downloaded')).toHaveClass(/is-selected/);
      await expect(page.getByTestId('detail-episode-list').locator('[data-testid^="episode-row-"]')).toHaveCount(1);
      await expect(page.getByTestId('detail-episode-list')).toContainText('42: Zero-Backend Sync');

      // Release the delayed stale Unplayed query and wait for it to finish
      await page.evaluate(() => {
        const state = (
          window as unknown as {
            __detailFilterTest: { releaseUnplayed: (() => void) | null };
          }
        ).__detailFilterTest;
        state.releaseUnplayed?.();
      });
      await page.waitForFunction(
        () =>
          Boolean(
            (window as unknown as { __detailFilterTest?: { unplayedResolved: boolean } })
              .__detailFilterTest?.unplayedResolved,
          ),
      );
      await page.waitForTimeout(60);

      // Stale Unplayed result MUST NOT overwrite the active Downloaded filter list
      await expect(page.getByTestId('filter-chip-downloaded')).toHaveClass(/is-selected/);
      await expect(page.getByTestId('detail-episode-list').locator('[data-testid^="episode-row-"]')).toHaveCount(1);
      await expect(page.getByTestId('detail-episode-list')).toContainText('42: Zero-Backend Sync');
      await expect(page.getByTestId('detail-episode-list')).not.toContainText('39: SQLite WAL Mode');

      expect(unexpectedExternalUrls).toEqual([]);
      errors.assertZeroErrors('podcast detail stale filter guard');
    } finally {
      await context.close();
    }
  });

  test('blocks same-frame duplicate credential saves in PodcastDetail and delete-all downloads in DownloadsPage across light/dark desktop and mobile', async ({
    browser,
    baseURL,
  }) => {
    for (const preset of ['desktop', 'mobile'] as const) {
      const { context, page, errors, unexpectedExternalUrls } = await openPresetPage(
        browser,
        preset,
        '/',
        baseURL,
        preset === 'mobile' ? 'dark' : 'light',
      );
      try {
        await page.evaluate(() => {
          const w = window as unknown as {
            __minipodDevHost: {
              feeds: {
                setCredentials: (feedKey: string, creds: unknown) => Promise<void>;
                refresh: (feedKey: string) => Promise<unknown>;
              };
              episodes: {
                deleteDownload: (episodeKey: string) => Promise<void>;
              };
            };
            __subLockTest: {
              setCredsCalls: number;
              refreshCalls: number;
              deleteCalls: number;
              failNextCreds: boolean;
              failFirstDelete: boolean;
            };
          };
          const host = w.__minipodDevHost;
          const state = {
            setCredsCalls: 0,
            refreshCalls: 0,
            deleteCalls: 0,
            failNextCreds: true,
            failFirstDelete: true,
          };
          w.__subLockTest = state;

          const origSetCreds = host.feeds.setCredentials.bind(host.feeds);
          host.feeds.setCredentials = async (feedKey: string, creds: unknown) => {
            state.setCredsCalls += 1;
            await new Promise((r) => setTimeout(r, 90));
            if (state.failNextCreds) {
              state.failNextCreds = false;
              throw new Error('Credentials storage temporarily locked');
            }
            return origSetCreds(feedKey, creds);
          };

          const origRefresh = host.feeds.refresh.bind(host.feeds);
          host.feeds.refresh = async (feedKey: string) => {
            state.refreshCalls += 1;
            await new Promise((r) => setTimeout(r, 60));
            return origRefresh(feedKey);
          };

          const origDelete = host.episodes.deleteDownload.bind(host.episodes);
          host.episodes.deleteDownload = async (episodeKey: string) => {
            state.deleteCalls += 1;
            const shouldFail = state.failFirstDelete;
            state.failFirstDelete = false;
            await new Promise((r) => setTimeout(r, 90));
            if (shouldFail) {
              throw new Error('Download file locked by OS');
            }
            return origDelete(episodeKey);
          };
        });

        // 1. PodcastDetail credentials dialog: same-frame double click -> disabled in flight,
        // 1 failed call -> inline alert + error snackbar -> retry succeeds with 1 save + 1 refresh.
        await page.locator('[data-testid^="feed-tile-"]').filter({ hasText: 'Syntax & Signal' }).click();
        await expect(page.getByTestId('podcast-detail-screen')).toBeVisible();
        await page.getByTestId('detail-overflow-btn').click();
        await page.getByTestId('detail-menu-credentials').click();
        await expect(page.getByTestId('detail-credentials-dialog')).toBeVisible();
        await page.getByTestId('detail-credentials-username-input').fill('listener');
        await page.getByTestId('detail-credentials-password-input').fill('pw-123');

        await page.evaluate(() => {
          const btn = document.querySelector<HTMLButtonElement>(
            '[data-testid="detail-credentials-save-btn"]',
          );
          btn?.click();
          btn?.click();
        });
        await expect(page.getByTestId('detail-credentials-save-btn')).toBeDisabled();
        await expect(page.getByTestId('detail-credentials-error')).toContainText(
          'Credentials storage temporarily locked',
        );
        await expect(page.locator('[data-testid="snackbar"][data-tone="error"]')).toContainText(
          'Credentials storage temporarily locked',
        );
        await expect(page.getByTestId('detail-credentials-save-btn')).toBeEnabled();
        await assertNoHorizontalOverflow(page, `detail creds error ${preset}`);

        // Verify error dialog renders cleanly in the opposite theme too
        const altTheme = preset === 'mobile' ? 'light' : 'dark';
        await page.emulateMedia({ colorScheme: altTheme });
        await expect(page.locator('html')).toHaveAttribute('data-theme', altTheme);
        await assertNoHorizontalOverflow(page, `detail creds error ${preset} ${altTheme}`);

        const afterCredsFail = await page.evaluate(
          () =>
            (window as unknown as { __subLockTest: { setCredsCalls: number; refreshCalls: number } })
              .__subLockTest,
        );
        expect(afterCredsFail.setCredsCalls).toBe(1);
        expect(afterCredsFail.refreshCalls).toBe(0);

        // Retry with same-frame double click -> strictly 1 additional save + 1 refresh
        await page.evaluate(() => {
          const btn = document.querySelector<HTMLButtonElement>(
            '[data-testid="detail-credentials-save-btn"]',
          );
          btn?.click();
          btn?.click();
        });
        await expect(page.getByTestId('detail-credentials-dialog')).toHaveCount(0);
        await page.waitForFunction(
          () =>
            (window as unknown as { __subLockTest: { refreshCalls: number } }).__subLockTest
              .refreshCalls === 1,
        );
        await page.waitForTimeout(100);
        const afterCredsOk = await page.evaluate(
          () =>
            (window as unknown as { __subLockTest: { setCredsCalls: number; refreshCalls: number } })
              .__subLockTest,
        );
        expect(afterCredsOk.setCredsCalls).toBe(2);
        expect(afterCredsOk.refreshCalls).toBe(1);

        // 2. DownloadsPage delete-all: same-frame double click across 2 seeded downloads ->
        // disabled in flight, strictly 2 deleteDownload calls (not 4), partial failure snackbar,
        // retry removes remaining 1 download with 1 call (3 total) and reaches empty state.
        await page.getByTestId('detail-back-btn').click();
        await expect(page.getByTestId('subscriptions-screen')).toBeVisible();
        await page.getByTestId('subs-manage-downloads').click();
        await expect(page.getByTestId('downloads-screen')).toBeVisible();
        await expect(page.getByTestId('downloads-count')).toHaveText('2');

        await page.evaluate(() => {
          const btn = document.querySelector<HTMLButtonElement>(
            '[data-testid="downloads-delete-all-btn"]',
          );
          btn?.click();
          btn?.click();
        });
        await expect(page.getByTestId('downloads-delete-all-btn')).toBeDisabled();
        await expect(page.locator('[data-testid="snackbar"][data-tone="error"]')).toContainText(
          'Download file locked by OS',
        );
        await expect(page.getByTestId('downloads-count')).toHaveText('1');
        await expect(page.getByTestId('downloads-delete-all-btn')).toBeEnabled();
        await assertNoHorizontalOverflow(page, `downloads delete-all partial error ${preset}`);

        const afterFirstDeleteAll = await page.evaluate(
          () => (window as unknown as { __subLockTest: { deleteCalls: number } }).__subLockTest.deleteCalls,
        );
        expect(afterFirstDeleteAll).toBe(2);

        // Retry same-frame double click -> strictly 1 call for the 1 remaining episode
        await page.evaluate(() => {
          const btn = document.querySelector<HTMLButtonElement>(
            '[data-testid="downloads-delete-all-btn"]',
          );
          btn?.click();
          btn?.click();
        });
        await expect(page.getByTestId('downloads-empty')).toBeVisible();
        const afterRetryDeleteAll = await page.evaluate(
          () => (window as unknown as { __subLockTest: { deleteCalls: number } }).__subLockTest.deleteCalls,
        );
        expect(afterRetryDeleteAll).toBe(3);
        await assertNoHorizontalOverflow(page, `downloads empty ${preset}`);

        expect(unexpectedExternalUrls).toEqual([]);
        errors.assertZeroErrors(`detail credentials & downloads delete-all locks (${preset})`);
      } finally {
        await context.close();
      }
    }
  });

  test('guards PodcastDetail load-older same-frame clicks and surfaces redacted load-older & unsubscribe errors across light/dark desktop and mobile', async ({
    browser,
    baseURL,
  }) => {
    for (const preset of ['desktop', 'mobile'] as const) {
      const { context, page, errors, unexpectedExternalUrls } = await openPresetPage(
        browser,
        preset,
        '/',
        baseURL,
        preset === 'mobile' ? 'dark' : 'light',
      );
      try {
        await page.evaluate(() => {
          const w = window as unknown as {
            __minipodDevHost: {
              feeds: {
                loadOlder: (feedKey: string) => Promise<unknown>;
                unsubscribe: (feedKey: string) => Promise<void>;
              };
            };
            __archiveUnsubTest: {
              loadOlderCalls: number;
              unsubCalls: number;
              failNextLoadOlder: boolean;
              failNextDetailUnsub: boolean;
              failNextGridUnsub: boolean;
            };
          };
          const host = w.__minipodDevHost;
          const state = {
            loadOlderCalls: 0,
            unsubCalls: 0,
            failNextLoadOlder: true,
            failNextDetailUnsub: true,
            failNextGridUnsub: true,
          };
          w.__archiveUnsubTest = state;

          const origLoadOlder = host.feeds.loadOlder.bind(host.feeds);
          host.feeds.loadOlder = async (feedKey: string) => {
            state.loadOlderCalls += 1;
            await new Promise((r) => setTimeout(r, 90));
            if (state.failNextLoadOlder) {
              state.failNextLoadOlder = false;
              throw new Error(
                'Archive page unavailable for https://user:secret_page_pw@feeds.example.org/p2.xml',
              );
            }
            return origLoadOlder(feedKey);
          };

          const origUnsub = host.feeds.unsubscribe.bind(host.feeds);
          host.feeds.unsubscribe = async (feedKey: string) => {
            state.unsubCalls += 1;
            await new Promise((r) => setTimeout(r, 90));
            if (state.failNextDetailUnsub) {
              state.failNextDetailUnsub = false;
              throw new Error('Could not remove feed token=secret_detail_unsub');
            }
            if (state.failNextGridUnsub && state.unsubCalls >= 3) {
              state.failNextGridUnsub = false;
              throw new Error('Could not remove feed api_key=secret_grid_unsub');
            }
            return origUnsub(feedKey);
          };
        });

        // 1. Open Syntax & Signal (has RFC 5005 nextPageUrl) and test same-frame double click on Load older
        await page
          .locator('[data-testid^="feed-tile-"]')
          .filter({ hasText: 'Syntax & Signal' })
          .click();
        await expect(page.getByTestId('podcast-detail-screen')).toBeVisible();
        await expect(page.getByTestId('detail-load-older-btn')).toBeVisible();

        await page.evaluate(() => {
          const btn = document.querySelector<HTMLButtonElement>(
            '[data-testid="detail-load-older-btn"]',
          );
          btn?.click();
          btn?.click();
        });
        await expect(page.getByTestId('detail-load-older-btn')).toBeDisabled();

        const loadOlderErrSnack = page.locator('[data-testid="snackbar"][data-tone="error"]');
        await expect(loadOlderErrSnack).toContainText('Archive page unavailable');
        await expect(loadOlderErrSnack).not.toContainText('secret_page_pw');
        await expect(page.getByTestId('detail-load-older-btn')).toBeEnabled();
        await assertNoHorizontalOverflow(page, `load older error ${preset}`);

        // Check opposite theme renders cleanly with error snackbar visible / layout intact
        const altTheme = preset === 'mobile' ? 'light' : 'dark';
        await page.emulateMedia({ colorScheme: altTheme });
        await expect(page.locator('html')).toHaveAttribute('data-theme', altTheme);
        await assertNoHorizontalOverflow(page, `load older error ${preset} ${altTheme}`);

        const loadOlderAfterFail = await page.evaluate(
          () =>
            (window as unknown as { __archiveUnsubTest: { loadOlderCalls: number } })
              .__archiveUnsubTest.loadOlderCalls,
        );
        expect(loadOlderAfterFail).toBe(1);

        // Dismiss error snackbar and retry Load older with same-frame double click -> strictly 1 additional call
        if ((await loadOlderErrSnack.count()) > 0) {
          await loadOlderErrSnack.getByRole('button').click();
          await expect(page.getByTestId('snackbar')).toHaveCount(0);
        }
        await page.evaluate(() => {
          const btn = document.querySelector<HTMLButtonElement>(
            '[data-testid="detail-load-older-btn"]',
          );
          btn?.click();
          btn?.click();
        });
        await expect(page.getByTestId('detail-episode-list')).toContainText(
          '38: Archive — Designing Calm Interfaces',
        );
        await expect(page.getByTestId('detail-load-older-btn')).toHaveCount(0);
        const loadOlderAfterRetry = await page.evaluate(
          () =>
            (window as unknown as { __archiveUnsubTest: { loadOlderCalls: number } })
              .__archiveUnsubTest.loadOlderCalls,
        );
        expect(loadOlderAfterRetry).toBe(2);

        // 2. PodcastDetail Unsubscribe failure -> same-frame double click fires once, shows redacted error snackbar, stays on screen
        await page.getByTestId('detail-overflow-btn').click();
        await expect(page.getByTestId('detail-menu-unsubscribe')).toBeVisible();
        await page.evaluate(() => {
          const btn = document.querySelector<HTMLButtonElement>(
            '[data-testid="detail-menu-unsubscribe"]',
          );
          btn?.click();
          btn?.click();
        });
        const detailUnsubErr = page.locator('[data-testid="snackbar"][data-tone="error"]');
        await expect(detailUnsubErr).toContainText('Could not remove feed');
        await expect(detailUnsubErr).not.toContainText('secret_detail_unsub');
        await expect(page.getByTestId('podcast-detail-screen')).toBeVisible();
        const unsubAfterDetailFail = await page.evaluate(
          () =>
            (window as unknown as { __archiveUnsubTest: { unsubCalls: number } })
              .__archiveUnsubTest.unsubCalls,
        );
        expect(unsubAfterDetailFail).toBe(1);

        // Dismiss error snackbar & retry detail unsubscribe -> succeeds and returns to SubscriptionsGrid
        if ((await detailUnsubErr.count()) > 0) {
          await detailUnsubErr.getByRole('button').click();
          await expect(page.getByTestId('snackbar')).toHaveCount(0);
        }
        await page.getByTestId('detail-overflow-btn').click();
        await page.getByTestId('detail-menu-unsubscribe').click();
        await expect(page.getByTestId('subscriptions-screen')).toBeVisible();
        await expect(page.locator('[data-testid="snackbar"][data-tone="info"]')).toContainText(
          'Syntax & Signal',
        );
        await expect(page.locator('[data-testid^="feed-tile-"]')).toHaveCount(2);

        // 3. SubscriptionsGrid context menu Unsubscribe failure -> shows redacted error snackbar, keeps tile, then retries cleanly
        const infoSnack = page.locator('[data-testid="snackbar"]');
        if ((await infoSnack.count()) > 0) {
          await infoSnack.getByRole('button').click();
          await expect(page.getByTestId('snackbar')).toHaveCount(0);
        }
        const mdrTile = page
          .locator('[data-testid^="feed-tile-"]')
          .filter({ hasText: 'Minimalist Design Radio' });
        await expect(mdrTile).toBeVisible();
        const mdrTestId = await mdrTile.getAttribute('data-testid');
        const mdrFeedKey = mdrTestId!.replace('feed-tile-', '');

        await mdrTile.click({ button: 'right' });
        await expect(page.getByTestId(`subs-unsubscribe-${mdrFeedKey}`)).toBeVisible();
        await page.evaluate((key) => {
          const btn = document.querySelector<HTMLButtonElement>(
            `[data-testid="subs-unsubscribe-${key}"]`,
          );
          btn?.click();
          btn?.click();
        }, mdrFeedKey);

        const gridUnsubErr = page.locator('[data-testid="snackbar"][data-tone="error"]');
        await expect(gridUnsubErr).toContainText('Could not remove feed');
        await expect(gridUnsubErr).not.toContainText('secret_grid_unsub');
        await expect(mdrTile).toBeVisible();
        await assertNoHorizontalOverflow(page, `grid unsubscribe error ${preset}`);
        const unsubAfterGridFail = await page.evaluate(
          () =>
            (window as unknown as { __archiveUnsubTest: { unsubCalls: number } })
              .__archiveUnsubTest.unsubCalls,
        );
        expect(unsubAfterGridFail).toBe(3);

        if ((await gridUnsubErr.count()) > 0) {
          await gridUnsubErr.getByRole('button').click();
          await expect(page.getByTestId('snackbar')).toHaveCount(0);
        }
        await mdrTile.click({ button: 'right' });
        await page.getByTestId(`subs-unsubscribe-${mdrFeedKey}`).click();
        await expect(page.locator('[data-testid^="feed-tile-"]')).toHaveCount(1);
        await expect(page.locator('[data-testid="snackbar"][data-tone="info"]')).toContainText(
          'Minimalist Design Radio',
        );

        expect(unexpectedExternalUrls).toEqual([]);
        errors.assertZeroErrors(`load-older & unsubscribe guards (${preset})`);
      } finally {
        await context.close();
      }
    }
  });
});

test.describe('@discovery-and-add Discovery, Top Charts, Federated Search & Feed Preview', () => {
  test('browses offline Top Charts, searches federated mock sources, previews a feed, and subscribes', async ({
    browser,
    baseURL,
  }) => {
    const { context, page, errors, unexpectedExternalUrls } = await openPresetPage(
      browser,
      'desktop',
      '/',
      baseURL,
      'light',
    );
    try {
      await page.getByTestId('nav-rail-add-fab').click();
      await expect(page.getByTestId('add-search-screen')).toBeVisible();

      // Empty input renders offline Top Charts backed by MockPlatformHost
      await expect(page.getByTestId('top-charts-section')).toBeVisible();
      await expect(page.getByTestId('top-charts-list')).toBeVisible();
      await expect(page.getByTestId('top-chart-item-0')).toBeVisible();
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
        const countryMetrics = await page.evaluate(() => {
          const select = document.querySelector<HTMLSelectElement>(
            '[data-testid="top-charts-country-select"]',
          );
          if (!select) return null;
          const cs = getComputedStyle(select);
          const rect = select.getBoundingClientRect();
          const chevron = select.parentElement?.querySelector('svg.m-select__chevron');
          const chevronRect = chevron?.getBoundingClientRect() ?? null;
          return {
            appearance: cs.appearance,
            paddingRight: Number.parseFloat(cs.paddingRight),
            hasChevron: Boolean(chevron),
            chevronRightGap: chevronRect ? rect.right - chevronRect.right : -1,
          };
        });
        expect(countryMetrics).not.toBeNull();
        expect(countryMetrics!.appearance).toBe('none');
        expect(countryMetrics!.paddingRight).toBeGreaterThanOrEqual(32);
        expect(countryMetrics!.hasChevron).toBe(true);
        expect(countryMetrics!.chevronRightGap).toBeGreaterThanOrEqual(8);
        await assertNoHorizontalOverflow(page, `discovery top charts ${scheme}`);
      }
      await page.emulateMedia({ colorScheme: 'light' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

      // Type a query -> federated search results + source chips appear
      const searchInput = page.getByTestId('add-search-input');
      await searchInput.fill('Tech');
      await expect(page.getByTestId('add-results-list')).toBeVisible();
      await expect(page.getByTestId('search-result-0')).toBeVisible();
      await expect(page.getByTestId('source-chip-combined')).toBeVisible();
      await expect(page.getByTestId('source-chip-apple')).toBeVisible();
      // Verify 3-tier pill hierarchy (selected filter chip vs outlined web button vs neutral canonical source badge)
      const sourceBadge0 = page.getByTestId('search-result-source-0');
      await expect(sourceBadge0).toHaveText('Apple');
      const pillStyles = await page.evaluate(() => {
        const chip = document.querySelector('[data-testid="source-chip-combined"]');
        const webBtn = document.querySelector('[data-testid="add-web-search-xiaoyuzhou"]');
        const badge = document.querySelector('[data-testid="search-result-source-0"]');
        if (!chip || !webBtn || !badge) return null;
        const csChip = getComputedStyle(chip);
        const csWeb = getComputedStyle(webBtn);
        const csBadge = getComputedStyle(badge);
        return {
          chipBg: csChip.backgroundColor,
          webBg: csWeb.backgroundColor,
          webBorder: csWeb.borderTopWidth,
          badgeBg: csBadge.backgroundColor,
        };
      });
      expect(pillStyles).not.toBeNull();
      expect(pillStyles!.webBg).toBe('rgba(0, 0, 0, 0)');
      expect(pillStyles!.webBorder).not.toBe('0px');
      expect(pillStyles!.badgeBg).not.toBe(pillStyles!.chipBg);
      expect(pillStyles!.badgeBg).not.toBe('rgba(0, 0, 0, 0)');

      await assertNoHorizontalOverflow(page, 'discovery search results');
      await captureVibeScoutScreenshot(page, '02-discovery-search-desktop');

      // Also verify 3-tier pill hierarchy and zero overflow in Dark M3 theme
      await page.emulateMedia({ colorScheme: 'dark' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      const darkPillStyles = await page.evaluate(() => {
        const chip = document.querySelector('[data-testid="source-chip-combined"]');
        const webBtn = document.querySelector('[data-testid="add-web-search-xiaoyuzhou"]');
        const badge = document.querySelector('[data-testid="search-result-source-0"]');
        if (!chip || !webBtn || !badge) return null;
        const csChip = getComputedStyle(chip);
        const csWeb = getComputedStyle(webBtn);
        const csBadge = getComputedStyle(badge);
        return {
          chipBg: csChip.backgroundColor,
          webBg: csWeb.backgroundColor,
          webBorder: csWeb.borderTopWidth,
          badgeBg: csBadge.backgroundColor,
        };
      });
      expect(darkPillStyles).not.toBeNull();
      expect(darkPillStyles!.webBg).toBe('rgba(0, 0, 0, 0)');
      expect(darkPillStyles!.webBorder).not.toBe('0px');
      expect(darkPillStyles!.badgeBg).not.toBe(darkPillStyles!.chipBg);
      expect(darkPillStyles!.badgeBg).not.toBe('rgba(0, 0, 0, 0)');
      await assertNoHorizontalOverflow(page, 'discovery search results dark');
      await page.emulateMedia({ colorScheme: 'light' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

      // Verify IME composition Escape does not dismiss LocalFolderDialog or wipe input
      await page.getByTestId('add-overflow-btn').click();
      await page.getByTestId('add-menu-local-folder').click();
      await expect(page.getByTestId('local-folder-dialog')).toBeVisible();
      const folderInput = page.getByTestId('local-folder-path-input');
      await folderInput.fill('/home/listener/ime-draft');
      await folderInput.focus();
      await folderInput.evaluate((el) => {
        el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'bo' }));
        el.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }),
        );
      });
      await expect(page.getByTestId('local-folder-dialog')).toBeVisible();
      await expect(folderInput).toHaveValue('/home/listener/ime-draft');
      await folderInput.evaluate((el) => {
        el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }));
      });
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('local-folder-dialog')).toHaveCount(0);

      // Open FeedPreview for first search result and subscribe cleanly
      await page.getByTestId('search-result-0').click();
      await expect(page.getByTestId('feed-preview-screen')).toBeVisible();
      await expect(page.getByTestId('preview-episode-list')).toBeVisible();
      await expect(page.getByTestId('preview-subscribe-btn')).toBeVisible();
      await assertNoHorizontalOverflow(page, 'feed preview');

      await page.getByTestId('preview-subscribe-btn').click();
      await expect(page.getByTestId('podcast-detail-screen')).toBeVisible();

      expect(unexpectedExternalUrls).toEqual([]);
      errors.assertZeroErrors('discovery & feed preview');
    } finally {
      await context.close();
    }
  });

  test('prevents same-frame duplicate submits and surfaces backend errors across FeedPreview, LocalFolderDialog, and OpmlImport on desktop and mobile', async ({
    browser,
    baseURL,
  }) => {
    for (const preset of ['desktop', 'mobile'] as const) {
      const { context, page, errors, unexpectedExternalUrls } = await openPresetPage(
        browser,
        preset,
        '/',
        baseURL,
        preset === 'mobile' ? 'dark' : 'light',
      );
      try {
        // Instrument MockPlatformHost to count calls, simulate slow in-flight requests, and inject one-shot failures
        await page.evaluate(() => {
          const w = window as unknown as {
            __minipodDevHost: {
              feeds: {
                subscribe: (id: string) => Promise<unknown>;
                addLocalFolder: (input: unknown) => Promise<unknown>;
                subscribeMany: (urls: readonly string[]) => Promise<unknown>;
              };
            };
            __scoutTest: {
              subscribeCalls: number;
              localCalls: number;
              opmlCalls: number;
              failNextSubscribe: boolean;
              failNextLocal: boolean;
              failNextOpml: boolean;
            };
          };
          const host = w.__minipodDevHost;
          const state = {
            subscribeCalls: 0,
            localCalls: 0,
            opmlCalls: 0,
            failNextSubscribe: true,
            failNextLocal: true,
            failNextOpml: true,
          };
          w.__scoutTest = state;

          const origSub = host.feeds.subscribe.bind(host.feeds);
          host.feeds.subscribe = async (id: string) => {
            state.subscribeCalls += 1;
            await new Promise((r) => setTimeout(r, 80));
            if (state.failNextSubscribe) {
              state.failNextSubscribe = false;
              throw new Error('Subscribe network unavailable');
            }
            return origSub(id);
          };

          const origLocal = host.feeds.addLocalFolder.bind(host.feeds);
          host.feeds.addLocalFolder = async (input: unknown) => {
            state.localCalls += 1;
            await new Promise((r) => setTimeout(r, 80));
            if (state.failNextLocal) {
              state.failNextLocal = false;
              throw new Error('Local folder permission denied');
            }
            return origLocal(input);
          };

          const origSubMany = host.feeds.subscribeMany.bind(host.feeds);
          host.feeds.subscribeMany = async (urls: readonly string[]) => {
            state.opmlCalls += 1;
            await new Promise((r) => setTimeout(r, 80));
            if (state.failNextOpml) {
              state.failNextOpml = false;
              throw new Error('OPML import backend rejected');
            }
            return origSubMany(urls);
          };
        });

        const openAdd = async () => {
          const fabId = preset === 'desktop' ? 'nav-rail-add-fab' : 'subs-add-fab';
          await page.getByTestId(fabId).click();
          await expect(page.getByTestId('add-search-screen')).toBeVisible();
        };

        // 1. FeedPreview: same-frame double click -> 1 failed call -> inline alert + snackbar -> retry succeeds with 1 call
        await openAdd();
        await page.getByTestId('add-search-input').fill('https://feeds.example.org/e2e-lock-show.xml');
        await page.getByTestId('add-open-url-btn').click();
        await expect(page.getByTestId('preview-subscribe-btn')).toBeVisible();

        await page.evaluate(() => {
          const btn = document.querySelector<HTMLButtonElement>('[data-testid="preview-subscribe-btn"]');
          btn?.click();
          btn?.click();
        });
        await expect(page.getByTestId('preview-subscribe-error')).toContainText('Subscribe network unavailable');
        await expect(page.getByTestId('preview-subscribe-btn')).toBeEnabled();
        await assertNoHorizontalOverflow(page, `preview subscribe error ${preset}`);

        const subCallsAfterFail = await page.evaluate(
          () => (window as unknown as { __scoutTest: { subscribeCalls: number } }).__scoutTest.subscribeCalls,
        );
        expect(subCallsAfterFail).toBe(1);

        await page.evaluate(() => {
          const btn = document.querySelector<HTMLButtonElement>('[data-testid="preview-subscribe-btn"]');
          btn?.click();
          btn?.click();
        });
        await expect(page.getByTestId('podcast-detail-screen')).toBeVisible();
        const subCallsAfterRetry = await page.evaluate(
          () => (window as unknown as { __scoutTest: { subscribeCalls: number } }).__scoutTest.subscribeCalls,
        );
        expect(subCallsAfterRetry).toBe(2);

        // Return directly to Add screen (subscribe replaces preview in back stack)
        await page.getByTestId('detail-back-btn').click();
        await expect(page.getByTestId('add-search-screen')).toBeVisible();

        // 2. LocalFolderDialog: same-frame double click -> 1 failed call -> alert -> retry succeeds
        await page.getByTestId('add-overflow-btn').click();
        await page.getByTestId('add-menu-local-folder').click();
        await expect(page.getByTestId('local-folder-dialog')).toBeVisible();
        await page.getByTestId('local-folder-path-input').fill('/home/listener/e2e-audio');

        await page.evaluate(() => {
          const btn = document.querySelector<HTMLButtonElement>('[data-testid="local-folder-submit-btn"]');
          btn?.click();
          btn?.click();
        });
        await expect(page.getByTestId('local-folder-error')).toContainText('Local folder permission denied');
        await expect(page.getByTestId('local-folder-submit-btn')).toBeEnabled();
        await assertNoHorizontalOverflow(page, `local folder error ${preset}`);

        const localCallsAfterFail = await page.evaluate(
          () => (window as unknown as { __scoutTest: { localCalls: number } }).__scoutTest.localCalls,
        );
        expect(localCallsAfterFail).toBe(1);

        await page.evaluate(() => {
          const btn = document.querySelector<HTMLButtonElement>('[data-testid="local-folder-submit-btn"]');
          btn?.click();
          btn?.click();
        });
        await expect(page.getByTestId('podcast-detail-screen')).toBeVisible();
        const localCallsAfterRetry = await page.evaluate(
          () => (window as unknown as { __scoutTest: { localCalls: number } }).__scoutTest.localCalls,
        );
        expect(localCallsAfterRetry).toBe(2);

        // Return directly to Add screen for OPML import
        await page.getByTestId('detail-back-btn').click();
        await expect(page.getByTestId('add-search-screen')).toBeVisible();

        // 3. OpmlImport: same-frame double click -> 1 failed call -> alert -> retry succeeds
        await page.getByTestId('add-overflow-btn').click();
        await page.getByTestId('add-menu-import-opml').click();
        await expect(page.getByTestId('opml-import-dialog')).toBeVisible();
        await page
          .getByTestId('opml-xml-textarea')
          .fill(
            '<?xml version="1.0"?><opml version="2.0"><body><outline text="E2E OPML" xmlUrl="https://feeds.example.org/e2e-opml.xml" /></body></opml>',
          );
        await page.getByTestId('opml-parse-btn').click();
        await expect(page.getByTestId('opml-confirm-import-btn')).toBeVisible();

        await page.evaluate(() => {
          const btn = document.querySelector<HTMLButtonElement>('[data-testid="opml-confirm-import-btn"]');
          btn?.click();
          btn?.click();
        });
        await expect(page.getByTestId('opml-error')).toContainText('OPML import backend rejected');
        await expect(page.getByTestId('opml-confirm-import-btn')).toBeEnabled();
        await assertNoHorizontalOverflow(page, `opml import error ${preset}`);

        const opmlCallsAfterFail = await page.evaluate(
          () => (window as unknown as { __scoutTest: { opmlCalls: number } }).__scoutTest.opmlCalls,
        );
        expect(opmlCallsAfterFail).toBe(1);

        await page.evaluate(() => {
          const btn = document.querySelector<HTMLButtonElement>('[data-testid="opml-confirm-import-btn"]');
          btn?.click();
          btn?.click();
        });
        await expect(page.getByTestId('opml-import-dialog')).toHaveCount(0);
        const opmlCallsAfterRetry = await page.evaluate(
          () => (window as unknown as { __scoutTest: { opmlCalls: number } }).__scoutTest.opmlCalls,
        );
        expect(opmlCallsAfterRetry).toBe(2);

        expect(unexpectedExternalUrls).toEqual([]);
        errors.assertZeroErrors(`sync locks & error feedback (${preset})`);
      } finally {
        await context.close();
      }
    }
  });

  test('guards RSSHub save lock & rollback, ignores right-click or drag-out on Dialog/BottomSheet scrim, and keeps header actions consistent across desktop/mobile light/dark', async ({
    browser,
    baseURL,
  }) => {
    for (const preset of ['desktop', 'mobile'] as const) {
      const { context, page, errors, unexpectedExternalUrls } = await openPresetPage(
        browser,
        preset,
        '/',
        baseURL,
        'light',
      );
      try {
        // 1. Subscriptions header & placeholders in Light and Dark themes
        for (const scheme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme: scheme });
          await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
          if (preset === 'desktop') {
            await expect(page.getByTestId('subs-settings-btn')).toHaveCount(0);
            await expect(page.getByTestId('subs-mark-all-played-btn')).toContainText(
              'Mark all as played',
            );
          } else {
            await expect(page.getByTestId('subs-settings-btn')).toBeVisible();
            await expect(page.getByTestId('subs-mark-all-played-btn')).toHaveAttribute(
              'aria-label',
              'Mark all as played',
            );
          }
          const syntaxTimelineRow = page
            .getByTestId('subs-timeline-list')
            .locator('[data-testid^="episode-row-"]')
            .filter({ hasText: 'SQLite WAL Mode on Desktop' });
          await expect(syntaxTimelineRow.locator('.m-artwork-placeholder')).toHaveText('S');
          await assertNoHorizontalOverflow(page, `subs header & placeholders ${preset} ${scheme}`);
        }
        await page.emulateMedia({ colorScheme: 'light' });
        await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

        // 2. RSSHub save lock + rollback on failure + scrim right-click / drag-out protection
        await page.evaluate(() => {
          const w = window as unknown as {
            __minipodDevHost: {
              settings: { update: (patch: unknown) => Promise<unknown> };
            };
            __rsshubTest: { updateCalls: number; failNext: boolean };
          };
          const host = w.__minipodDevHost;
          w.__rsshubTest = { updateCalls: 0, failNext: true };
          const origUpdate = host.settings.update.bind(host.settings);
          host.settings.update = async (patch: unknown) => {
            w.__rsshubTest.updateCalls += 1;
            await new Promise((r) => setTimeout(r, 80));
            if (w.__rsshubTest.failNext) {
              w.__rsshubTest.failNext = false;
              throw new Error('Disk write failed token=secret999');
            }
            return origUpdate(patch);
          };
        });

        await page.getByTestId(preset === 'desktop' ? 'nav-rail-add-fab' : 'subs-add-fab').click();
        await expect(page.getByTestId('add-search-screen')).toBeVisible();
        await page.getByTestId('add-overflow-btn').click();
        await page.getByTestId('add-menu-rsshub').click();
        await expect(page.getByTestId('rsshub-dialog')).toBeVisible();

        const urlInput = page.getByTestId('rsshub-url-input');
        await urlInput.fill('https://custom.rsshub.example');

        // Right-click & drag-out on Dialog scrim must NOT dismiss
        await page.mouse.click(8, 8, { button: 'right' });
        await expect(page.getByTestId('rsshub-dialog')).toBeVisible();
        await expect(urlInput).toHaveValue('https://custom.rsshub.example');

        const inputBox = await urlInput.boundingBox();
        expect(inputBox).not.toBeNull();
        await page.mouse.move(inputBox!.x + inputBox!.width / 2, inputBox!.y + inputBox!.height / 2);
        await page.mouse.down({ button: 'left' });
        await page.mouse.move(8, 8);
        await page.mouse.up({ button: 'left' });
        await expect(page.getByTestId('rsshub-dialog')).toBeVisible();
        await expect(urlInput).toHaveValue('https://custom.rsshub.example');

        // Drag from scrim INTO dialog (W3C click fires on common ancestor .m-scrim) must NOT dismiss either
        await page.mouse.move(8, 8);
        await page.mouse.down({ button: 'left' });
        await page.mouse.move(inputBox!.x + inputBox!.width / 2, inputBox!.y + inputBox!.height / 2);
        await page.mouse.up({ button: 'left' });
        await expect(page.getByTestId('rsshub-dialog')).toBeVisible();
        await expect(urlInput).toHaveValue('https://custom.rsshub.example');

        // Same-frame double click on Save -> strictly 1 call, redacted error banner + snackbar, settings rolled back
        await page.evaluate(() => {
          const btn = document.querySelector<HTMLButtonElement>('[data-testid="rsshub-save-btn"]');
          btn?.click();
          btn?.click();
        });
        await expect(page.getByTestId('rsshub-error')).toContainText('Disk write failed');
        await expect(page.getByTestId('rsshub-error')).not.toContainText('secret999');
        await expect(page.getByTestId('snackbar')).toHaveAttribute('data-tone', 'error');
        await expect(page.getByTestId('rsshub-save-btn')).toBeEnabled();
        const callsAfterFail = await page.evaluate(
          () => (window as unknown as { __rsshubTest: { updateCalls: number } }).__rsshubTest.updateCalls,
        );
        expect(callsAfterFail).toBe(1);

        // Close via primary left-click on scrim and reopen: draft reflects rolled-back empty setting (not failed URL)
        await page.mouse.click(8, 8, { button: 'left' });
        await expect(page.getByTestId('rsshub-dialog')).toHaveCount(0);

        await page.getByTestId('add-overflow-btn').click();
        await page.getByTestId('add-menu-rsshub').click();
        await expect(page.getByTestId('rsshub-dialog')).toBeVisible();
        await expect(page.getByTestId('rsshub-url-input')).toHaveValue('');

        // Retry save with same-frame double click -> strictly 1 additional call, persists & closes
        await page.getByTestId('rsshub-url-input').fill('https://retry.rsshub.example');
        await page.evaluate(() => {
          const btn = document.querySelector<HTMLButtonElement>('[data-testid="rsshub-save-btn"]');
          btn?.click();
          btn?.click();
        });
        await expect(page.getByTestId('rsshub-dialog')).toHaveCount(0);
        const callsAfterRetry = await page.evaluate(
          () => (window as unknown as { __rsshubTest: { updateCalls: number } }).__rsshubTest.updateCalls,
        );
        expect(callsAfterRetry).toBe(2);

        // 3. BottomSheet scrim right-click & drag-out guard (desktop SleepTimerSheet)
        if (preset === 'desktop') {
          await page.getByTestId('desktop-sleep-btn').click();
          const sleepSheet = page.getByTestId('sleep-timer-sheet');
          await expect(sleepSheet).toBeVisible();
          await page.mouse.click(8, 8, { button: 'right' });
          await expect(sleepSheet).toBeVisible();

          const sheetBox = await sleepSheet.boundingBox();
          expect(sheetBox).not.toBeNull();
          await page.mouse.move(sheetBox!.x + sheetBox!.width / 2, sheetBox!.y + 24);
          await page.mouse.down({ button: 'left' });
          await page.mouse.move(8, 8);
          await page.mouse.up({ button: 'left' });
          await expect(sleepSheet).toBeVisible();

          // Drag from scrim into BottomSheet must NOT dismiss
          await page.mouse.move(8, 8);
          await page.mouse.down({ button: 'left' });
          await page.mouse.move(sheetBox!.x + sheetBox!.width / 2, sheetBox!.y + 24);
          await page.mouse.up({ button: 'left' });
          await expect(sleepSheet).toBeVisible();

          await page.mouse.click(8, 8, { button: 'left' });
          await expect(sleepSheet).toHaveCount(0);

          // Playing an artworkless Syntax & Signal episode updates DesktopPlayerBar cover to 'S'
          await page.getByTestId('nav-rail-subscriptions').click();
          const artworklessRow = page
            .getByTestId('subs-timeline-list')
            .locator('[data-testid^="episode-row-"]')
            .filter({ hasText: 'SQLite WAL Mode on Desktop' });
          await artworklessRow.click();
          await expect(page.getByTestId('desktop-now-playing-title')).toContainText('SQLite WAL Mode');
          await expect(page.getByTestId('desktop-cover-btn')).toHaveAttribute(
            'data-placeholder-kind',
            'initial',
          );
          await expect(page.getByTestId('desktop-cover-btn')).toHaveText('S');
        }

        expect(unexpectedExternalUrls).toEqual([]);
        errors.assertZeroErrors(`rsshub lock, scrim & subs polish (${preset})`);
      } finally {
        await context.close();
      }
    }
  });
});
