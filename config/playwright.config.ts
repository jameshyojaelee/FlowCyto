import { defineConfig } from '@playwright/test';
import os from 'node:os';

const baseURL = 'http://127.0.0.1:4173';
const localWorkers = Math.min(6, Math.max(2, Math.floor((os.availableParallelism?.() ?? os.cpus().length) / 2)));

export default defineConfig({
  testDir: '../e2e',
  outputDir: '../test-results',
  fullyParallel: true,
  workers: process.env.CI ? 2 : localWorkers,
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
