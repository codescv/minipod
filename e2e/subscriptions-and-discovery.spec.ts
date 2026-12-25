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
      await assertNoHorizontalOverflow(page, 'discovery top charts');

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
});
