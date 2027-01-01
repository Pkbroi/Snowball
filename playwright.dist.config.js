// Round 17: e2e smoke against the BUILT bundle (the main suite runs
// the dev server, so a bundle-only break — CSP, chunk, asset path —
// shipped unseen). Serves dist/ with vite preview; the spec also
// asserts the packaged CSP meta is present and enforced.
import { defineConfig, devices } from '@playwright/test';

process.env.SNOWBALL_DIST_SMOKE = '1';

export default defineConfig({
  testDir: './tests',
  testMatch: 'dist-smoke.spec.js',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  timeout: 60 * 1000,
  expect: { timeout: 10 * 1000 },
  use: {
    baseURL: 'http://127.0.0.1:4173',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'npx vite preview --host 127.0.0.1 --port 4173 --strictPort',
    url: 'http://127.0.0.1:4173',
    reuseExistingServer: false,
    timeout: 60 * 1000,
  },
});
