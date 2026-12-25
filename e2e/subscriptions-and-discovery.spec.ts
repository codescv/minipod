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

      // Open Podcast Detail for "Syntax & Signal" (has downloaded + unplayed episodes)
      await feedTiles.filter({ hasText: 'Syntax & Signal' }).click();
      await expect(page.getByTestId('podcast-detail-screen')).toBeVisible();
      await expect(page.getByTestId('detail-episode-list')).toBeVisible();
      await assertNoHorizontalOverflow(page, 'podcast detail all');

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
      await assertNoHorizontalOverflow(page, 'discovery search results');
      await captureVibeScoutScreenshot(page, '02-discovery-search-desktop');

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
