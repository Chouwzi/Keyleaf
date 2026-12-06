import fs from 'node:fs';
import { defineConfig } from '@playwright/test';
import { readE2eConfig } from './helpers/env';

if (!process.env.PLAYWRIGHT_BROWSERS_PATH && process.platform === 'win32') {
  const cachedPath = 'D:\\Caches\\ms-playwright';
  if (fs.existsSync(cachedPath)) {
    process.env.PLAYWRIGHT_BROWSERS_PATH = cachedPath;
  }
}

const cfg = readE2eConfig();
const baseURL = cfg.webUrl ?? `http://127.0.0.1:${cfg.webPort}`;

const webServerCommand =
  cfg.webMode === 'preview'
    ? `bun run --cwd "${cfg.appRoot}" build && bun run --cwd "${cfg.appRoot}" vite preview --host 127.0.0.1 --port ${cfg.webPort} --strictPort`
    : `bun run --cwd "${cfg.appRoot}" vite --host 127.0.0.1 --port ${cfg.webPort} --strictPort`;

export default defineConfig({
  testDir: '.',
  testMatch: [
    'contract.spec.ts',
    'tier1/**/*.spec.ts',
    'tier2/**/*.spec.ts',
    'tier3/**/*.spec.ts',
    'tier4/**/*.spec.ts',
    'tier5/**/*.spec.ts',
  ],
  fullyParallel: false,
  workers: process.env.E2E_WORKERS ? Math.max(1, Number(process.env.E2E_WORKERS)) : 2,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  timeout: 120_000,
  reporter: [['list']],
  use: {
    baseURL,
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      use: {
        browserName: 'chromium',
        viewport: { width: 1244, height: 780 },
      },
    },
  ],
  webServer: cfg.webUrl
    ? undefined
    : {
        command: webServerCommand,
        url: baseURL,
        reuseExistingServer: !process.env.CI,
        timeout: 60_000,
        env:
          cfg.webMode === 'preview'
            ? { E2E_ALLOW_LOCAL_AI_PROXY: '1' }
            : undefined,
      },
});
