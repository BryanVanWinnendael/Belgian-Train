import { defineConfig, devices } from 'playwright/test';

/**
 * E2E servers run on dedicated ports so a normal `npm run dev` session can stay open.
 * The fixture feed is anchored at a fixed demo time, which keeps the tests deterministic.
 */
export default defineConfig({
  testDir: './e2e',
  // perf.spec.ts runs against the production build via `npm run perf`.
  testIgnore: 'perf.spec.ts',
  timeout: 90_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:5174',
    trace: 'retain-on-failure',
  },
  webServer: [
    {
      command: 'npm run dev -w @belgiantrain/server',
      url: 'http://127.0.0.1:3101/api/health',
      timeout: 120_000,
      reuseExistingServer: false,
      env: {
        PORT: '3101',
        // Offline iRail fixture: no network requests, deterministic trains.
        IRAIL_FIXTURE: 'fixtures/irail.json',
        DEMO_TIME: '08:15',
        LOG_LEVEL: 'warn',
        COMPOSITION_ENABLED: 'false',
      },
    },
    {
      command: 'npm run dev -w @belgiantrain/web -- --port 5174 --strictPort',
      url: 'http://127.0.0.1:5174',
      timeout: 120_000,
      reuseExistingServer: false,
      env: { API_TARGET: 'http://127.0.0.1:3101' },
    },
  ],
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1280, height: 800 } } },
    { name: 'mobile', use: { ...devices['Pixel 7'] } },
  ],
});
