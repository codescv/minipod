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

  test('blocks same-frame double submit on CloudSyncSetup and renders error banner cleanly in light and dark themes', async ({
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
      await page.evaluate(() => {
        const w = window as unknown as {
          __minipodDevHost: {
            sync: {
              configure: (cfg: unknown, secret?: unknown) => Promise<unknown>;
            };
          };
          __syncTest: { calls: number; failNext: boolean };
        };
        const host = w.__minipodDevHost;
        w.__syncTest = { calls: 0, failNext: true };
        const origConfigure = host.sync.configure.bind(host.sync);
        host.sync.configure = async (cfg: unknown, secret?: unknown) => {
          w.__syncTest.calls += 1;
          await new Promise((r) => setTimeout(r, 80));
          if (w.__syncTest.failNext) {
            w.__syncTest.failNext = false;
            throw new Error('Sync folder is read-only');
          }
          return origConfigure(cfg, secret);
        };
      });

      await page.getByTestId('nav-rail-settings').click();
      await page.getByTestId('settings-row-provider').click();
      await expect(page.getByTestId('cloud-sync-screen')).toBeVisible();

      await page.getByTestId('sync-radio-cloud-folder').click();
      await page.getByTestId('sync-local-folder-input').fill('/home/listener/CloudSync');

      await page.evaluate(() => {
        const btn = document.querySelector<HTMLButtonElement>('[data-testid="sync-local-folder-save-btn"]');
        btn?.click();
        btn?.click();
      });

      await expect(page.getByTestId('sync-setup-error')).toContainText('Sync folder is read-only');
      await expect(page.getByTestId('sync-local-folder-save-btn')).toBeEnabled();
      const callsAfterFail = await page.evaluate(
        () => (window as unknown as { __syncTest: { calls: number } }).__syncTest.calls,
      );
      expect(callsAfterFail).toBe(1);
      await assertNoHorizontalOverflow(page, 'cloud sync error light');

      // Verify error banner remains clean in dark mode
      await page.emulateMedia({ colorScheme: 'dark' });
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await assertNoHorizontalOverflow(page, 'cloud sync error dark');

      // Retry with same-frame double click -> succeeds with exactly 1 additional call
      await page.evaluate(() => {
        const btn = document.querySelector<HTMLButtonElement>('[data-testid="sync-local-folder-save-btn"]');
        btn?.click();
        btn?.click();
      });
      await expect(page.getByTestId('sync-setup-sync-now-btn')).toBeVisible();
      await expect(page.getByTestId('sync-setup-error')).toHaveCount(0);
      const callsAfterRetry = await page.evaluate(
        () => (window as unknown as { __syncTest: { calls: number } }).__syncTest.calls,
      );
      expect(callsAfterRetry).toBe(2);

      expect(unexpectedExternalUrls).toEqual([]);
      errors.assertZeroErrors('cloud sync double-submit lock');
    } finally {
      await context.close();
    }
  });
});
