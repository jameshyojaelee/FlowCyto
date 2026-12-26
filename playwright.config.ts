import { defineConfig } from '@playwright/test';

const baseURL = 'http://127.0.0.1:4173';

export default defineConfig({
  testDir: './e2e',
  workers: process.env.CI ? 1 : 2,
  use: {
    baseURL,
    browserName: 'chromium',
    viewport: { width: 1920, height: 1080 },
    locale: 'en-US',
  },
  webServer: {
    command: 'npm exec --offline -w @flowcyto/web -- vite preview --host 127.0.0.1 --port 4173 --strictPort',
    url: baseURL,
    reuseExistingServer: false,
  },
});
