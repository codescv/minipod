import { expect, test } from '@playwright/test';
import {
  assertNoHorizontalOverflow,
  assertWithinViewport,
  captureVibeScoutScreenshot,
  openPresetPage,
} from './helpers/minipod';

test.describe('@player @queue Player Transport, Chapters SideSheet, Sleep Timer & Unified Queue', () => {
  test('plays from unified queue on desktop, controls transport/speed/sleep/chapters, and opens clamped context menu', async ({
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
      await page.getByTestId('nav-rail-queue').click();
      await expect(page.getByTestId('queue-screen')).toBeVisible();
      await expect(page.getByTestId('queue-list')).toBeVisible();
      await expect(page.getByTestId('queue-row-0')).toBeVisible();
      await expect(page.getByTestId('queue-row-2')).toBeVisible();

      // Idle DesktopPlayerBar shows generic microphone icon; artworkless Syntax & Signal queue row shows 'S'
      await expect(page.getByTestId('desktop-cover-btn')).toHaveAttribute('data-placeholder-kind', 'icon');
      const firstQueuePlaceholder = page.getByTestId('queue-row-0').locator('.m-artwork-placeholder');
      await expect(firstQueuePlaceholder).toHaveAttribute('data-placeholder-kind', 'initial');
      await expect(firstQueuePlaceholder).toHaveText('S');

      // Click first queued episode ("42: Zero-Backend Sync...") to load & start playback
      await page.getByTestId('queue-row-0').click();
      await expect(page.getByTestId('desktop-player-bar')).toBeVisible();
      await expect(page.getByTestId('desktop-now-playing-title')).toContainText('Zero-Backend Sync');

      // Cycle playback speed and verify text updates
      const speedBtn = page.getByTestId('desktop-speed-btn');
      const initialSpeed = (await speedBtn.textContent()) ?? '';
      await speedBtn.click();
      await expect(speedBtn).not.toHaveText(initialSpeed);

      // Open Chapters & Shownotes SideSheet (clean titles without raw PSC / PI_JSON technical badges)
      await page.getByTestId('desktop-chapters-btn').click();
      await expect(page.getByTestId('desktop-side-sheet')).toBeVisible();
      const chaptersList = page.getByTestId('chapters-list');
      await expect(chaptersList).toBeVisible();
      await expect(page.getByTestId('chapter-item-0')).toBeVisible();
      await expect(chaptersList.locator('.m-pill-badge')).toHaveCount(0);
      await expect(chaptersList).not.toContainText(/\b(PSC|PI_JSON|ID3|VORBIS|MP4)\b/);
      await assertNoHorizontalOverflow(page, 'queue + player + chapters desktop');
      await captureVibeScoutScreenshot(page, '03-player-queue-desktop');

      // Verify clean chapters & zero overflow in Dark M3 theme too
      await page.emulateMedia({ colorScheme: 'dark' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await expect(chaptersList.locator('.m-pill-badge')).toHaveCount(0);
      await assertNoHorizontalOverflow(page, 'queue + player + chapters desktop dark');
      await page.emulateMedia({ colorScheme: 'light' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

      // Switch SideSheet to Shownotes tab
      await page.getByTestId('sidesheet-tab-shownotes').click();
      await expect(page.getByTestId('shownotes-content')).toBeVisible();

      // Open & configure Sleep Timer sheet, then turn off
      await page.getByTestId('desktop-sleep-btn').click();
      await expect(page.getByTestId('sleep-timer-sheet')).toBeVisible();
      await page.getByTestId('sleep-opt-15').click();
      await expect(page.getByTestId('sleep-timer-sheet')).toHaveCount(0);
      await page.getByTestId('desktop-sleep-btn').click();
      await expect(page.getByTestId('sleep-remaining-badge')).toBeVisible();
      await page.getByTestId('sleep-opt-off').click();
      await expect(page.getByTestId('sleep-timer-sheet')).toHaveCount(0);

      // Right-click a queue row -> viewport-clamped context menu
      await page.getByTestId('queue-row-1').click({ button: 'right' });
      const ctxMenu = page.getByTestId('queue-context-menu');
      await assertWithinViewport(ctxMenu, page, 'queue-context-menu');
      await page.keyboard.press('Escape');
      await expect(ctxMenu).toHaveCount(0);

      expect(unexpectedExternalUrls).toEqual([]);
      errors.assertZeroErrors('player & queue desktop');
    } finally {
      await context.close();
    }
  });

  test('renders mobile compact shell with MiniPlayer and ExpandedPlayer BottomSheet cleanly', async ({
    browser,
    baseURL,
  }) => {
    const { context, page, errors, unexpectedExternalUrls } = await openPresetPage(
      browser,
      'mobile',
      '/',
      baseURL,
      'light',
    );
    try {
      await expect(page.getByTestId('mobile-nav-bar')).toBeVisible();
      await page.getByTestId('nav-bar-queue').click();
      await expect(page.getByTestId('queue-screen')).toBeVisible();
      await page.getByTestId('queue-row-0').click();

      // MiniPlayer docks above bottom nav bar on compact mobile viewports
      const miniPlayer = page.getByTestId('mini-player');
      await expect(miniPlayer).toBeVisible();
      await assertNoHorizontalOverflow(page, 'mobile mini-player');

      // Tap MiniPlayer to open full-height ExpandedPlayer
      await miniPlayer.click();
      await expect(page.getByTestId('expanded-player')).toBeVisible();
      await expect(page.getByTestId('expanded-play-pause-btn')).toBeVisible();
      await expect(page.getByTestId('expanded-seek-slider')).toBeVisible();
      await assertNoHorizontalOverflow(page, 'mobile expanded-player');

      await page.getByTestId('expanded-collapse-btn').click();
      await expect(page.getByTestId('expanded-player')).toHaveCount(0);

      expect(unexpectedExternalUrls).toEqual([]);
      errors.assertZeroErrors('player & queue mobile');
    } finally {
      await context.close();
    }
  });
});
