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

  test('blocks same-frame duplicate OPML export, device save, and feedback send, and aligns custom SVG selects across light/dark desktop and mobile', async ({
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
        await page.evaluate(() => {
          const w = window as unknown as {
            __minipodDevHost: {
              feeds: { exportOpml: () => Promise<string> };
              files: {
                saveTextFile: (name: string, text: string, mime?: string) => Promise<void>;
                openExternal: (url: string) => Promise<void>;
              };
              settings: { update: (patch: unknown) => Promise<unknown> };
            };
            __settingsLockTest: {
              exportCalls: number;
              saveCalls: number;
              deviceUpdateCalls: number;
              openExternalCalls: number;
            };
          };
          const host = w.__minipodDevHost;
          const counts = {
            exportCalls: 0,
            saveCalls: 0,
            deviceUpdateCalls: 0,
            openExternalCalls: 0,
          };
          w.__settingsLockTest = counts;

          const origExport = host.feeds.exportOpml.bind(host.feeds);
          host.feeds.exportOpml = async () => {
            counts.exportCalls += 1;
            await new Promise((r) => setTimeout(r, 80));
            return origExport();
          };

          const origSave = host.files.saveTextFile.bind(host.files);
          host.files.saveTextFile = async (name: string, text: string, mime?: string) => {
            counts.saveCalls += 1;
            return origSave(name, text, mime);
          };

          const origUpdate = host.settings.update.bind(host.settings);
          host.settings.update = async (patch: unknown) => {
            counts.deviceUpdateCalls += 1;
            await new Promise((r) => setTimeout(r, 80));
            return origUpdate(patch);
          };

          const origOpenExt = host.files.openExternal.bind(host.files);
          host.files.openExternal = async (url: string) => {
            counts.openExternalCalls += 1;
            await new Promise((r) => setTimeout(r, 80));
            return origOpenExt(url);
          };
        });

        await page
          .getByTestId(preset === 'desktop' ? 'nav-rail-settings' : 'subs-settings-btn')
          .click();
        await expect(page.getByTestId('settings-screen')).toBeVisible();

        // Check unified flat SVG chevron & aligned widths in Light and Dark themes
        for (const scheme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme: scheme });
          await expect(page.locator('html')).toHaveAttribute('data-theme', scheme);
          const selectMetrics = await page.evaluate(() => {
            const refresh = document.querySelector<HTMLSelectElement>(
              '[data-testid="settings-refresh-select"]',
            );
            const lang = document.querySelector<HTMLSelectElement>(
              '[data-testid="settings-language-select"]',
            );
            if (!refresh || !lang) return null;
            const measure = (el: HTMLSelectElement) => {
              const cs = getComputedStyle(el);
              const rect = el.getBoundingClientRect();
              const chevron = el.parentElement?.querySelector('svg.m-select__chevron');
              const chevronRect = chevron?.getBoundingClientRect() ?? null;
              const chevronCs = chevron ? getComputedStyle(chevron) : null;
              return {
                appearance: cs.appearance,
                paddingRight: Number.parseFloat(cs.paddingRight),
                left: rect.left,
                right: rect.right,
                width: rect.width,
                hasChevron: Boolean(chevron),
                chevronRightGap: chevronRect ? rect.right - chevronRect.right : -1,
                chevronPointerEvents: chevronCs?.pointerEvents ?? '',
              };
            };
            return {
              refresh: measure(refresh),
              lang: measure(lang),
            };
          });
          expect(selectMetrics).not.toBeNull();
          expect(selectMetrics!.refresh.appearance).toBe('none');
          expect(selectMetrics!.lang.appearance).toBe('none');
          expect(selectMetrics!.refresh.paddingRight).toBeGreaterThanOrEqual(32);
          expect(selectMetrics!.lang.paddingRight).toBeGreaterThanOrEqual(32);
          expect(selectMetrics!.refresh.hasChevron).toBe(true);
          expect(selectMetrics!.lang.hasChevron).toBe(true);
          expect(selectMetrics!.refresh.chevronPointerEvents).toBe('none');
          expect(selectMetrics!.lang.chevronPointerEvents).toBe('none');
          expect(selectMetrics!.refresh.chevronRightGap).toBeGreaterThanOrEqual(8);
          expect(selectMetrics!.lang.chevronRightGap).toBeGreaterThanOrEqual(8);
          expect(Math.abs(selectMetrics!.refresh.left - selectMetrics!.lang.left)).toBeLessThanOrEqual(1);
          expect(Math.abs(selectMetrics!.refresh.width - selectMetrics!.lang.width)).toBeLessThanOrEqual(1);

          // Check all 4 clickable settings rows use unified 20px vector chevrons and zero tiny text `›`
          const rowChevronMetrics = await page.evaluate(() => {
            const ids = [
              'settings-row-provider',
              'settings-row-device-name',
              'settings-row-import-opml',
              'settings-row-export-opml',
            ];
            return ids.map((id) => {
              const row = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
              const svg = row?.querySelector<SVGSVGElement>('svg.m-settings-row__chevron');
              const rect = svg?.getBoundingClientRect() ?? null;
              return {
                id,
                hasRawGlyph: Boolean(row?.textContent?.includes('›')),
                hasSvg: Boolean(svg),
                width: rect ? rect.width : 0,
                height: rect ? rect.height : 0,
              };
            });
          });
          for (const item of rowChevronMetrics) {
            expect(item.hasRawGlyph, `${item.id} should not render raw text chevron`).toBe(false);
            expect(item.hasSvg, `${item.id} should render vector chevron`).toBe(true);
            expect(item.width).toBeGreaterThanOrEqual(18);
            expect(item.height).toBeGreaterThanOrEqual(18);
          }

          await assertNoHorizontalOverflow(page, `settings selects ${preset} ${scheme}`);
        }

        await page.emulateMedia({ colorScheme: 'light' });
        await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

        // 1. Export OPML same-frame double click -> strictly 1 export & 1 save
        await page.evaluate(() => {
          const btn = document.querySelector<HTMLButtonElement>(
            '[data-testid="settings-row-export-opml"]',
          );
          btn?.click();
          btn?.click();
        });
        await expect(page.getByTestId('snackbar')).toContainText('Exported OPML subscriptions');
        const afterExport = await page.evaluate(
          () =>
            (
              window as unknown as {
                __settingsLockTest: { exportCalls: number; saveCalls: number };
              }
            ).__settingsLockTest,
        );
        expect(afterExport.exportCalls).toBe(1);
        expect(afterExport.saveCalls).toBe(1);

        // 2. Save Device Name same-frame double click -> strictly 1 update
        await page.getByTestId('settings-row-device-name').click();
        await expect(page.getByTestId('settings-device-dialog')).toBeVisible();
        await page.getByTestId('settings-device-input').fill(`Desk ${preset}`);
        await page.evaluate(() => {
          const btn = document.querySelector<HTMLButtonElement>(
            '[data-testid="settings-device-save-btn"]',
          );
          btn?.click();
          btn?.click();
        });
        await expect(page.getByTestId('settings-device-dialog')).toHaveCount(0);
        const afterDevice = await page.evaluate(
          () =>
            (
              window as unknown as {
                __settingsLockTest: { deviceUpdateCalls: number };
              }
            ).__settingsLockTest.deviceUpdateCalls,
        );
        expect(afterDevice).toBe(1);

        // 3. Feedback send same-frame double click -> strictly 1 openExternal mailto launch
        await page.getByTestId('settings-feedback-btn').click();
        await expect(page.getByTestId('settings-feedback-dialog')).toBeVisible();
        await page.getByTestId('settings-feedback-email-input').fill('agent@example.com');
        await page.getByTestId('settings-feedback-title-input').fill('Double click lock check');
        await page.evaluate(() => {
          const btn = document.querySelector<HTMLButtonElement>(
            '[data-testid="settings-feedback-send-btn"]',
          );
          btn?.click();
          btn?.click();
        });
        await expect(page.getByTestId('settings-feedback-dialog')).toHaveCount(0);
        const afterFeedback = await page.evaluate(
          () =>
            (
              window as unknown as {
                __settingsLockTest: { openExternalCalls: number };
              }
            ).__settingsLockTest.openExternalCalls,
        );
        expect(afterFeedback).toBe(1);

        expect(unexpectedExternalUrls).toEqual([]);
        errors.assertZeroErrors(`settings double-submit & selects (${preset})`);
      } finally {
        await context.close();
      }
    }
  });
});
