import fs from 'node:fs';
import { defineConfig } from '@playwright/test';

if (!process.env.PLAYWRIGHT_BROWSERS_PATH && process.platform === 'win32') {
  const cachedPath = 'D:\\Caches\\ms-playwright';
  if (fs.existsSync(cachedPath)) {
    process.env.PLAYWRIGHT_BROWSERS_PATH = cachedPath;
  }
}

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  workers: 4,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:4173',
    locale: 'en-US',
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'tablet-landscape',
      use: {
        browserName: 'chromium',
        viewport: { width: 1244, height: 780 },
      },
    },
    {
      name: 'tablet-split',
      use: {
        browserName: 'chromium',
        viewport: { width: 600, height: 780 },
      },
    },
    {
      name: 'tablet-portrait',
      use: {
        browserName: 'chromium',
        viewport: { width: 780, height: 1244 },
      },
    },
    {
      name: 'webkit-mobile',
      use: {
        browserName: 'webkit',
        viewport: { width: 390, height: 844 },
        hasTouch: true,
        isMobile: true,
      },
    },
  ],
  webServer: {
    command: 'bun run preview',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  },
});
