import { existsSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

const CHROME_CANDIDATES = ['/opt/google/chrome/chrome', '/usr/bin/google-chrome'];
const systemChrome = CHROME_CANDIDATES.find((p) => existsSync(p));

export default defineConfig({
  testDir: './e2e',
  timeout: 30_000,
  expect: {
    timeout: 10_000,
  },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:4176',
    headless: true,
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        browserName: 'chromium',
        launchOptions: {
          ...(systemChrome ? { executablePath: systemChrome } : {}),
          args: ['--disable-lcd-text', '--font-render-hinting=full'],
        },
      },
    },
  ],
  webServer: {
    command: 'pnpm --filter @minipod/ui dev --host 127.0.0.1 --port 4176 --strictPort',
    url: 'http://127.0.0.1:4176',
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
