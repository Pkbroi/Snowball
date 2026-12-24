import { test, expect } from '@playwright/test';

// Round 17: smoke against the built dist bundle (playwright.dist.
// config.js serves it). Skipped in the dev-server suite.
test.skip(!process.env.SNOWBALL_DIST_SMOKE, 'dist-only smoke (npm run test:e2e:dist)');
test.use({ viewport: { width: 1700, height: 950 } });

test('built bundle loads under packaged CSP, journal + menus work', async ({ page }) => {
  const violations = [];
  page.on('console', (msg) => {
    if (/Content Security Policy/i.test(msg.text())) violations.push(msg.text());
  });
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  const csp = await page.evaluate(() =>
    document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content ?? '');
  expect(csp).toContain("default-src 'none'");
  expect(csp).not.toContain('unsafe-eval');
  // A remote image injected into the page must not load.
  const remoteLoaded = await page.evaluate(async () => {
    const img = document.createElement('img');
    img.src = 'https://example.com/should-not-load.png';
    document.body.appendChild(img);
    await new Promise((r) => setTimeout(r, 800));
    const loaded = img.complete && img.naturalWidth > 0;
    img.remove();
    return loaded;
  });
  expect(remoteLoaded).toBe(false);
  // Keyboard menu pattern works in the bundle too.
  await page.getByTestId('dataset-menu-btn').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menu', { name: 'Indices and events' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('dataset-menu-btn')).toBeFocused();
  expect(violations.filter((v) => !v.includes('example.com'))).toEqual([]);
});
