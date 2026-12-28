import { test, expect } from '@playwright/test';

// Drop .woff files (round-2 improvement 5): the bundle must ship only
// woff2 fonts — no .woff file is ever requested, and Inter still loads
// and renders (all four weights the app imports).
test('only woff2 fonts load; Inter renders in all weights', async ({ page }) => {
  const woffRequests = [];
  page.on('request', (req) => {
    if (/\.woff$/.test(new URL(req.url()).pathname)) woffRequests.push(req.url());
  });
  page.on('response', (res) => {
    if (res.status() >= 400) throw new Error(`failed request: ${res.status()} ${res.url()}`);
  });

  await page.goto('/');
  await expect(page.getByTestId('search-input')).toBeVisible();

  expect(woffRequests).toEqual([]);
  const fonts = await page.evaluate(async () => {
    await document.fonts.ready;
    // A fresh journal renders no week rows, so the 600/700 faces may
    // never have been used yet — check() alone would report them as
    // not loaded. Load each face explicitly: if its woff2 were missing
    // or broken, load() would fail and check() would stay false.
    await Promise.all([
      document.fonts.load('400 16px Inter'),
      document.fonts.load('500 16px Inter'),
      document.fonts.load('600 16px Inter'),
      document.fonts.load('700 16px Inter'),
    ]);
    return {
      inter400: document.fonts.check('400 16px Inter'),
      inter500: document.fonts.check('500 16px Inter'),
      inter600: document.fonts.check('600 16px Inter'),
      inter700: document.fonts.check('700 16px Inter'),
      bodyFont: getComputedStyle(document.body).fontFamily,
    };
  });
  expect(fonts.inter400).toBe(true);
  expect(fonts.inter500).toBe(true);
  expect(fonts.inter600).toBe(true);
  expect(fonts.inter700).toBe(true);
  expect(fonts.bodyFont).toContain('Inter');
});

// Package 2: Inter subset faces carry unicode-range, so a plain
// English page downloads latin only — latin-ext fetches only when a
// latin-ext glyph actually renders.
test('latin-ext downloads only for latin-ext glyphs', async ({ page }) => {
  const fontRequests = [];
  page.on('request', (req) => {
    const p = new URL(req.url()).pathname;
    if (/inter-.*\.woff2$/.test(p)) fontRequests.push(p);
  });
  await page.goto('/');
  await expect(page.getByTestId('search-input')).toBeVisible();
  await page.evaluate(async () => { await document.fonts.ready; });
  await page.waitForTimeout(300);
  expect(fontRequests.some((p) => p.includes('latin-ext'))).toBe(false);
  expect(fontRequests.some((p) => p.includes('inter-latin-'))).toBe(true);
  // A latin-ext glyph (ą U+0105) pulls exactly its subset face.
  await page.evaluate(async () => {
    await document.fonts.load('400 16px Inter', 'ą');
    await document.fonts.load('900 16px Inter', 'A');
  });
  await expect.poll(() => fontRequests.some((p) => p.includes('latin-ext-400'))).toBe(true);
  expect(await page.evaluate(() => document.fonts.check('900 16px Inter'))).toBe(true);
});
