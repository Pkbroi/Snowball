import { defineConfig, devices } from '@playwright/test';

// Round 21 C-M5 (test-config honesty): traces are retained on
// failure locally (trace:'on-first-retry' with retries:0 never
// fired, so local failures had no trace), and the dev server is
// NOT silently reused — a stale server could green the suite
// against old code. Set SNOWBALL_REUSE_SERVER=1 to opt back in.
// Packaged-shell specs (electron-packaging, stability-round-16,
// dist-smoke) need a built dist/; `npm run test:e2e:packaged`
// builds + verifies first so they run instead of skipping.
export default defineConfig({
  testDir: './tests',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  // Round 25 C-L17: cap local workers (host-CPU count was the
  // load condition behind known flakes); list + junit alongside
  // html so a run's result is readable without opening a report.
  workers: process.env.CI ? 1 : 2,
  // Round 28 C11: explicit global budgets instead of Playwright's
  // 30s/5s defaults (specs that genuinely need longer keep their
  // own test.setTimeout). A hung spec still fails bounded.
  timeout: 60 * 1000,
  expect: { timeout: 10 * 1000 },
  reporter: [['list'], ['html', { open: 'never' }], ['junit', { outputFile: 'test-results/junit.xml' }]],
  use: {
    baseURL: 'http://127.0.0.1:5173',
    trace: 'retain-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    command: 'npm run dev',
    url: 'http://127.0.0.1:5173',
    reuseExistingServer: process.env.SNOWBALL_REUSE_SERVER === '1',
    timeout: 120 * 1000,
  },
});
