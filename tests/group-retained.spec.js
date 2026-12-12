import { test, expect } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';

// Saved group retained (2026-12-12): entering a cell from a selected
// group and coming back reset to the default index/year instead of
// staying in the group. The selection must stay until changed.
test.use({ viewport: { width: 1700, height: 950 } });

test('selected group survives entering a cell and coming back', async ({ page }) => {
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
    await s.setStoredImg(weekId, 'Monday', new File([bytes], 'chart.png', { type: 'image/png' }));
    await s.setTags(weekId, 'Monday', ['gapup']);
    await s.flushAllWeekDocs();
    await s.createGroup('Gapups', 'tag=(gapup)');
  }, { pngB64: png.toString('base64'), weekId });

  await page.reload();
  await expect(page.getByTestId('groups-btn')).toBeVisible({ timeout: 30000 });
  await page.getByTestId('groups-btn').click();
  await page.locator('[data-testid^="group-item-"]').click();
  await expect(page.getByTestId('group-view')).toBeVisible({ timeout: 30000 });
  const cell = page.locator(`[data-testid^="group-cell-"][data-testid$="-${weekId}-Monday"]`);
  await expect(cell.locator('img')).toBeVisible({ timeout: 15000 });

  await cell.dblclick();
  await expect(page).toHaveURL(new RegExp(`/trade/${weekId}`), { timeout: 30000 });
  await page.getByLabel('Back to Journal').click();

  // Still in the group: group view showing, year selector hidden.
  await expect(page.getByTestId('group-view')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('groups-btn')).toContainText('Gapups');
  await expect(page.getByTestId('dataset-year-select')).toHaveCount(0);

  // And after a reload, until changed.
  await page.reload();
  await expect(page.getByTestId('group-view')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('groups-btn')).toContainText('Gapups');
});
