import { test, expect } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';

// All-years fixes (2026-12-12): charts were invisible in a lot of
// stacked cells, and returning from a cell dropped the All selection
// back to a single year. Causes: the stacked cell only loaded its
// thumbnail when the day carried image meta — legacy/imported charts
// have an image but no meta, so they showed No Trade; and allYears was
// plain component state, reset on the detail round trip.
test.use({ viewport: { width: 1700, height: 950 } });

test('legacy chart without meta shows in All; All survives the detail round trip', async ({ page }) => {
  test.setTimeout(180000);
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(500);
  const weekId = await page.locator('[data-testid^="week-row-"]').first()
    .evaluate((el) => el.getAttribute('data-testid').replace('week-row-', ''));

  const png = makeChartPng(800, 450);
  await page.evaluate(async ({ pngB64, weekId }) => {
    const s = await import('/src/data/storage.js');
    const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
    const file = new File([bytes], 'chart.png', { type: 'image/png' });
    await s.setStoredImg(weekId, 'Monday', file);
    await s.flushAllWeekDocs();
    // Strip the image meta from the week document — a legacy chart.
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('keyval-store');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const key = `sb_ds_nifty-50_2026__wk_${weekId}`;
    await new Promise((resolve, reject) => {
      const tx = db.transaction('keyval', 'readwrite');
      const store = tx.objectStore('keyval');
      const getReq = store.get(key);
      getReq.onsuccess = () => {
        const doc = getReq.result;
        if (doc?.days?.Monday) delete doc.days.Monday.meta;
        store.put(doc, key);
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  }, { pngB64: png.toString('base64'), weekId });

  await page.reload();
  await expect(page.locator('[data-testid^="day-cell-"] img').first()).toBeVisible({ timeout: 30000 });

  // All: the legacy chart must be visible in the stacked cell.
  await page.getByTestId('dataset-year-select').selectOption('__all__');
  await expect(page.getByTestId('all-years-view')).toBeVisible({ timeout: 30000 });
  const cell = page.getByTestId(`all-day-cell-nifty-50_2026-${weekId}-Monday`);
  await expect(cell.locator('img')).toBeVisible({ timeout: 15000 });

  // Open it and come back: still All, stack still showing.
  await cell.dblclick();
  await expect(page).toHaveURL(new RegExp(`/trade/${weekId}`), { timeout: 30000 });
  await page.getByLabel('Back to Journal').click();
  await expect(page.getByTestId('dataset-year-select')).toHaveValue('__all__', { timeout: 30000 });
  await expect(page.getByTestId('all-years-view')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId(`all-day-cell-nifty-50_2026-${weekId}-Monday`).locator('img')).toBeVisible({ timeout: 15000 });
});
