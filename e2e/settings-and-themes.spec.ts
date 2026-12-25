import { expect, test } from '@playwright/test';
import {
  assertNoHorizontalOverflow,
  captureVibeScoutScreenshot,
  openPresetPage,
} from './helpers/minipod';

test.describe('@settings-and-sync Settings, Cloud Sync, Agent Feedback & Light/Dark M3 Themes', () => {
  test('renders 9-row Settings in Light and Dark themes, Cloud Sync setup, and Agent Feedback dialog', async ({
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
      await page.getByTestId('nav-rail-settings').click();
      await expect(page.getByTestId('settings-screen')).toBeVisible();
      await expect(page.locator('[data-settings-row]')).toHaveCount(9);

      // Verify Light M3 theme tokens & capture Light Settings screenshot
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
      const lightSurface = await page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-surface').trim(),
      );
      expect(lightSurface.length).toBeGreaterThan(0);
      await assertNoHorizontalOverflow(page, 'settings desktop light');
      await captureVibeScoutScreenshot(page, '04-settings-light');

      // Flip OS colorScheme -> dark: verify live M3 Dark theme switch & capture Dark screenshot
      await page.emulateMedia({ colorScheme: 'dark' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      const darkSurface = await page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-surface').trim(),
      );
      expect(darkSurface).not.toBe(lightSurface);
      await assertNoHorizontalOverflow(page, 'settings desktop dark');
      await captureVibeScoutScreenshot(page, '05-settings-dark');

      // Switch back to Light and exercise Wi-Fi toggle, Device Name dialog, Cloud Sync & Feedback
      await page.emulateMedia({ colorScheme: 'light' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

      const wifiSwitch = page.getByTestId('settings-switch-wifi-only');
      const beforeWifi = await wifiSwitch.getAttribute('aria-checked');
      await wifiSwitch.click();
      await expect(wifiSwitch).toHaveAttribute(
        'aria-checked',
        beforeWifi === 'true' ? 'false' : 'true',
      );

      // Open Cloud Sync Setup and verify zero-cost provider cards
      await page.getByTestId('settings-row-provider').click();
      await expect(page.getByTestId('cloud-sync-screen')).toBeVisible();
      await expect(page.getByTestId('sync-card-off')).toBeVisible();
      await expect(page.getByTestId('sync-card-cloud-folder')).toBeVisible();
      await expect(page.getByTestId('sync-card-webdav')).toBeVisible();
      await assertNoHorizontalOverflow(page, 'cloud sync setup');
      await page.getByTestId('sync-back-btn').click();
      await expect(page.getByTestId('settings-screen')).toBeVisible();

      // Open & cancel Agent Feedback dialog
      await page.getByTestId('settings-feedback-btn').click();
      await expect(page.getByTestId('settings-feedback-dialog')).toBeVisible();
      await expect(page.getByTestId('settings-feedback-subject-preview')).toBeVisible();
      await assertNoHorizontalOverflow(page, 'settings feedback dialog');
      await page.getByTestId('settings-feedback-cancel-btn').click();
      await expect(page.getByTestId('settings-feedback-dialog')).toHaveCount(0);

      expect(unexpectedExternalUrls).toEqual([]);
      errors.assertZeroErrors('settings, cloud sync & themes');
    } finally {
      await context.close();
    }
  });
});
