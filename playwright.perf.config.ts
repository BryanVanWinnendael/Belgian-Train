import { defineConfig, devices } from 'playwright/test';

/**
 * `npm run perf`: measures the production build served by the real server, because the
 * Vite dev server ships unbundled modules and says nothing about real load times.
 * Uses the feed from `.env` and `data/` (run `npm run build:data` first for the fast path).
 * Set PERF_FIXTURE=1 to run against the small offline fixture feed instead.
 */
const fixture = process.env.PERF_FIXTURE === '1';

export default defineConfig({
  testDir: './e2e',
  testMatch: 'perf.spec.ts',
  timeout: 240_000,
  expect: { timeout: 60_000 },
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: 'http://127.0.0.1:3201',
    ...devices['Desktop Chrome'],
    viewport: { width: 1280, height: 800 },
    // Headless Chromium otherwise renders WebGL in software (SwiftShader), which turns every
    // map frame into a long task and says nothing about a real browser. The spec records the
    // renderer so a software fallback is visible in the results.
    launchOptions: { args: ['--ignore-gpu-blocklist', '--enable-gpu', '--use-angle=default'] },
  },
  webServer: {
    command: 'npm run build -w @belgiantrain/web && npx tsx server/src/index.ts',
    url: 'http://127.0.0.1:3201/api/health',
    timeout: 240_000,
    reuseExistingServer: false,
    env: {
      PORT: '3201',
      LOG_LEVEL: 'warn',
      ...(fixture
        ? { IRAIL_FIXTURE: 'fixtures/irail.json', DEMO_TIME: '08:15', COMPOSITION_ENABLED: 'false' }
        : {}),
    },
  },
});
