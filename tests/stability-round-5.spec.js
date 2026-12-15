import { test, expect } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';

// Stability round 5 headlines.
test.use({ viewport: { width: 1700, height: 950 } });

test('typeless image blob backs up and restores', async ({ page }) => {
  test.setTimeout(180000);
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  const png = makeChartPng(400, 200);
  const out = await page.evaluate(async (pngB64) => {
    const s = await import('/src/data/storage.js');
    for (let i = 0; i < 100 && s.getDatasets().length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
    await s.setStoredImg('wtypeless', 'Monday', new Blob([bytes], { type: '' }));
    const json = await s.exportDatabase();
    await s.importDatabase(new File([json], 'b.json', { type: 'application/json' }));
    return !!(await s.getStoredImgAsync('wtypeless', 'Monday'));
  }, png.toString('base64'));
  expect(out).toBe(true);
});

test('open event survives reload', async ({ page }) => {
  test.setTimeout(180000);
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  const evId = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    for (let i = 0; i < 100 && s.getDatasets().length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    const ev = await s.createEvent('Budget Day', 'Nifty 50');
    return ev.id;
  });
  await page.reload();
  await page.getByTestId('dataset-menu-btn').click();
  await page.getByTestId(`menu-event-${evId}`).click();
  await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 15000 });
  await page.reload();
  await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 15000 });
});
