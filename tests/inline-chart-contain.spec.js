import { test, expect } from '@playwright/test';

// Notes-page chart must show the WHOLE picture: object-contain, never
// cover-cropped edges (reported 2026-12-12).
test('inline chart is contain-fitted, edges visible', async ({ page }) => {
  test.setTimeout(180000);
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(500);
  const weekId = await page.locator('[data-testid^="week-row-"]').first()
    .evaluate((el) => el.getAttribute('data-testid').replace('week-row-', ''));
  await page.evaluate(async (weekId) => {
    const s = await import('/src/data/storage.js');
    // Wide chart (aspect 2.5 vs box 1.916): cover would crop left/right.
    const c = document.createElement('canvas');
    c.width = 2000; c.height = 800;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#111'; ctx.fillRect(0, 0, 2000, 800);
    ctx.fillStyle = '#f00'; ctx.fillRect(0, 0, 40, 800); ctx.fillRect(1960, 0, 40, 800);
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    await s.setStoredImg(weekId, 'Monday', new File([blob], 'wide.png', { type: 'image/png' }));
    await s.setAnnotations(weekId, 'Monday', [{ id: 'a1', type: 'line', x1: 0, x2: 100, y: 50 }]);
    await s.flushAllWeekDocs();
  }, weekId);
  await page.reload();
  await page.locator(`[data-testid="day-cell-${weekId}-Monday"]`).dblclick();
  const container = page.getByTestId('chart-image-container');
  await expect(container).toBeVisible({ timeout: 30000 });
  const img = container.locator('img').first();
  await expect.poll(() => img.evaluate((el) => getComputedStyle(el).objectFit)).toBe('contain');
  // Marks overlay = displayed picture rect: full width, letterboxed height.
  const overlay = page.getByTestId('inline-ann-overlay');
  await expect(overlay).toBeVisible({ timeout: 15000 });
  const cb = await container.boundingBox();
  const ob = await overlay.boundingBox();
  expect(Math.abs(ob.width - cb.width)).toBeLessThan(6);
  expect(ob.height).toBeLessThan(cb.height - 20);
  expect(Math.abs((ob.y - cb.y) - (cb.height - ob.height) / 2)).toBeLessThan(6);
});
