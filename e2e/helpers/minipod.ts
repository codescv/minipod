import { mkdirSync, readFileSync } from 'node:fs';
import { basename, resolve, sep } from 'node:path';
import { expect, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';

const APP_VERSION = (
  JSON.parse(readFileSync(resolve(import.meta.dirname, '../../package.json'), 'utf8')) as {
    version: string;
  }
).version;

export interface ViewportPreset {
  readonly name: 'desktop' | 'mobile';
  readonly width: number;
  readonly height: number;
  readonly hasTouch: boolean;
}

export const VIEWPORTS: Readonly<Record<ViewportPreset['name'], ViewportPreset>> = {
  desktop: { name: 'desktop', width: 1280, height: 800, hasTouch: false },
  mobile: { name: 'mobile', width: 390, height: 844, hasTouch: true },
};

export interface ErrorCollector {
  readonly consoleErrors: string[];
  readonly pageErrors: string[];
  assertZeroErrors(label?: string): void;
}

const FALLBACK_COVER_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="240" viewBox="0 0 240 240"><rect width="240" height="240" rx="24" fill="#4f6d7a"/><text x="120" y="132" fill="#fff" font-family="system-ui,sans-serif" font-size="36" text-anchor="middle">Pod</text></svg>';

/**
 * Intercepts EVERY non-loopback HTTP(S) request so MiniPod E2E tests stay
 * 100% offline with ZERO live traffic to GitHub Releases, Apple Podcasts,
 * PodcastIndex, fyyd, gpodder, or external RSS/CDN hosts.
 */
export async function mockExternalNetwork(page: Page): Promise<{
  readonly unexpectedExternalUrls: string[];
}> {
  const unexpectedExternalUrls: string[] = [];

  await page.route('**/*', async (route) => {
    const rawUrl = route.request().url();
    if (
      rawUrl.startsWith('data:') ||
      rawUrl.startsWith('blob:') ||
      rawUrl.startsWith('about:')
    ) {
      await route.continue();
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      await route.continue();
      return;
    }

    if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') {
      await route.continue();
      return;
    }

    // Stub MiniPod's silent startup GitHub Releases check as cleanly up-to-date
    if (parsed.hostname === 'api.github.com' && parsed.pathname.includes('/releases')) {
      const release = {
        tag_name: `v${APP_VERSION}`,
        name: `v${APP_VERSION}`,
        html_url: `https://github.com/codescv/minipod/releases/tag/v${APP_VERSION}`,
        body: '',
        draft: false,
        prerelease: false,
        assets: [],
      };
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: parsed.pathname.endsWith('/latest') ? JSON.stringify(release) : JSON.stringify([release]),
      });
      return;
    }

    if (parsed.hostname === 'github.com' && parsed.pathname.endsWith('releases.atom')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/atom+xml',
        body: `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>tag:github.com,2008:Repository/0/v${APP_VERSION}</id><title>v${APP_VERSION}</title><link href="https://github.com/codescv/minipod/releases/tag/v${APP_VERSION}"/></entry></feed>`,
      });
      return;
    }

    if (route.request().resourceType() === 'image') {
      await route.fulfill({
        status: 200,
        contentType: 'image/svg+xml',
        body: FALLBACK_COVER_SVG,
      });
      return;
    }

    unexpectedExternalUrls.push(rawUrl);
    await route.abort('blockedbyclient');
  });

  return { unexpectedExternalUrls };
}

/** Strict zero `console.error` & `pageerror` collector. */
export function attachErrorCollector(page: Page): ErrorCollector {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    const locUrl = msg.location()?.url ?? '';
    consoleErrors.push(locUrl ? `${text} (${locUrl})` : text);
  });

  page.on('pageerror', (err) => {
    pageErrors.push(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
  });

  return {
    consoleErrors,
    pageErrors,
    assertZeroErrors(label = 'page') {
      expect(pageErrors, `[${label}] uncaught pageerror(s)`).toEqual([]);
      expect(consoleErrors, `[${label}] console.error(s)`).toEqual([]);
    },
  };
}

/** Creates an isolated context for a viewport preset with offline routes and strict error tracking. */
export async function openPresetPage(
  browser: Browser,
  preset: ViewportPreset['name'],
  path = '/',
  baseURL = 'http://127.0.0.1:4176',
  colorScheme: 'light' | 'dark' = 'light',
): Promise<{
  context: BrowserContext;
  page: Page;
  errors: ErrorCollector;
  unexpectedExternalUrls: string[];
}> {
  const vp = VIEWPORTS[preset];
  const context = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    hasTouch: vp.hasTouch,
    colorScheme,
    baseURL,
  });
  const page = await context.newPage();
  const errors = attachErrorCollector(page);
  const { unexpectedExternalUrls } = await mockExternalNetwork(page);
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await page.getByTestId('app-shell').waitFor({ state: 'visible' });
  return { context, page, errors, unexpectedExternalUrls };
}

/** Asserts that the page has zero unintentional horizontal overflow. */
export async function assertNoHorizontalOverflow(page: Page, label = 'viewport'): Promise<void> {
  const metrics = await page.evaluate(() => ({
    innerWidth: window.innerWidth,
    docScrollWidth: document.documentElement.scrollWidth,
    bodyScrollWidth: document.body.scrollWidth,
  }));
  expect(
    metrics.docScrollWidth,
    `[${label}] documentElement.scrollWidth (${metrics.docScrollWidth}) > innerWidth (${metrics.innerWidth})`,
  ).toBeLessThanOrEqual(metrics.innerWidth + 1);
  expect(
    metrics.bodyScrollWidth,
    `[${label}] body.scrollWidth (${metrics.bodyScrollWidth}) > innerWidth (${metrics.innerWidth})`,
  ).toBeLessThanOrEqual(metrics.innerWidth + 1);
}

/** Asserts a floating menu/popover stays completely inside viewport bounds. */
export async function assertWithinViewport(locator: Locator, page: Page, label = 'element'): Promise<void> {
  await expect(locator).toBeVisible();
  const box = await locator.boundingBox();
  const viewport = page.viewportSize();
  expect(box, `[${label}] should have a bounding box`).not.toBeNull();
  expect(viewport, `[${label}] page should have viewport size`).not.toBeNull();
  if (!box || !viewport) return;
  expect(box.x, `[${label}] left edge clipped (${box.x})`).toBeGreaterThanOrEqual(-1);
  expect(box.y, `[${label}] top edge clipped (${box.y})`).toBeGreaterThanOrEqual(-1);
  expect(box.x + box.width, `[${label}] right edge overflows (${box.x + box.width} > ${viewport.width})`).toBeLessThanOrEqual(
    viewport.width + 1,
  );
  expect(box.y + box.height, `[${label}] bottom edge overflows (${box.y + box.height} > ${viewport.height})`).toBeLessThanOrEqual(
    viewport.height + 1,
  );
}

/**
 * Captures a settled PNG screenshot when `VIBE_SCOUT_MEDIA_DIR` (or
 * `SCREENSHOT_DIR`) is set; strictly a no-op during normal `pnpm test:e2e` runs.
 * Refuses to write inside CitC (`/google/src/` or `/Volumes/google/src/`).
 */
export async function captureVibeScoutScreenshot(page: Page, name: string): Promise<string | null> {
  const rawDir = (process.env.VIBE_SCOUT_MEDIA_DIR ?? process.env.SCREENSHOT_DIR ?? '').trim();
  if (!rawDir) return null;

  const resolvedDir = resolve(rawDir);
  if (/^\/(?:Volumes\/)?google\/src\//.test(resolvedDir)) {
    throw new Error(`Refusing to write Vibe Scout screenshot inside CitC: ${resolvedDir}`);
  }

  const safeBase = basename(name.trim()).replace(/[^A-Za-z0-9._-]/g, '_');
  if (!safeBase || /^\.+$/.test(safeBase)) {
    throw new Error(`Invalid screenshot name: ${JSON.stringify(name)}`);
  }
  const fileName = safeBase.toLowerCase().endsWith('.png') ? safeBase : `${safeBase}.png`;
  const outPath = resolve(resolvedDir, fileName);
  if (!outPath.startsWith(`${resolvedDir}${sep}`)) {
    throw new Error(`Screenshot path escaped target directory: ${outPath}`);
  }

  mkdirSync(resolvedDir, { recursive: true, mode: 0o700 });
  await page.evaluate(() => document.fonts?.ready).catch(() => undefined);
  await page.screenshot({ path: outPath, fullPage: false, animations: 'disabled' });
  return outPath;
}
