import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30_000,
  use: {
    baseURL: 'http://127.0.0.1:3200',
    trace: 'on-first-retry',
  },
  webServer: {
    command: 'npx tsx src/index.ts --mock-chat --port 3200',
    url: 'http://127.0.0.1:3200/api/health',
    reuseExistingServer: false,
    timeout: 15_000,
  },
});
