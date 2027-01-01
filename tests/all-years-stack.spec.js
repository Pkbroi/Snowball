import { test, expect } from '@playwright/test';
import { selectYear } from './helpers/datasets.js';
import { makeChartPng } from './helpers/chart-png.js';

// All-years stacked rows (2026-12-12): selecting All in the year pill
// stacks the years' chunks in the normal journal table — latest year
// first, previous year below it — instead of the old cross-year panel
// where older years (2022) were effectively unreachable. Same
// interface, just stacked; virtualised like the normal grid.
test.use({ viewport: { width: 1700, height: 950 } });

import { OUT } from './helpers/screenshots.js';

async function weekIdsOnPage(page) {
  return page.locator('[data-testid^="week-row-"]').evaluateAll(
    (els) => els.map((el) => el.getAttribute('data-testid').replace('week-row-', '')),
  );
}

async function seedYear(page, year, weeks) {
  await page.evaluate(async (y) => {
    const s = await import('/src/data/storage.js');
    await s.createDataset('Nifty 50', y);
    await s.switchDataset(`nifty-50_${y}`);
  }, year);
  await page.reload();
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  for (let i = 0; i < weeks; i++) await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(500);
  return weekIdsOnPage(page);
}

test('All stacks year chunks latest-first and the oldest year opens', async ({ page }) => {
  test.setTimeout(180000);
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  // Default dataset is Nifty 50 · 2026 with no weeks; add two.
  await page.getByTestId('add-week-btn').click();
  await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(500);
  const w26 = await weekIdsOnPage(page);
  const w24 = await seedYear(page, 2024, 2);
  const w22 = await seedYear(page, 2022, 2);

  const png = makeChartPng(800, 450);
  await page.evaluate(async ({ pngB64, w22first }) => {
    const s = await import('/src/data/storage.js');
    const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
    const file = new File([bytes], 'chart.png', { type: 'image/png' });
    s.setWeekLabel(w22first, { weekStart: '3 Jan 2022', weekEnd: '7 Jan 2022' });
    s.setTags(w22first, 'Monday', ['gapup']);
    await s.setStoredImg(w22first, 'Monday', file);
    await s.flushAllWeekDocs();
    await s.switchDataset('nifty-50_2026');
  }, { pngB64: png.toString('base64'), w22first: w22[0] });
  await page.reload();
  await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible({ timeout: 30000 });

  await selectYear(page, '__all__');
  await expect(page.getByTestId('all-years-view')).toBeVisible({ timeout: 30000 });
  await expect(page.locator('[data-testid^="all-week-row-"]')).toHaveCount(6, { timeout: 30000 });

  // Chunk order: 2026 rows, then 2024, then 2022 — each chunk in its
  // own year's row order.
  const rowIds = await page.locator('[data-testid^="all-week-row-"]').evaluateAll(
    (els) => els.map((e) => e.getAttribute('data-testid')));
  expect(rowIds).toEqual([
    ...w26.map((id) => `all-week-row-nifty-50_2026-${id}`),
    ...w24.map((id) => `all-week-row-nifty-50_2024-${id}`),
    ...w22.map((id) => `all-week-row-nifty-50_2022-${id}`),
  ]);
  await expect(page.getByTestId(`all-week-year-nifty-50_2022-${w22[0]}`)).toHaveText('2022');
  await page.screenshot({ path: `${OUT}/all-years-stack.png` });

  // Search runs across the stack with the blue perimeter.
  await page.getByTestId('search-input').fill('tag=gapup');
  await expect(page.locator('[data-testid^="all-week-row-"]')).toHaveCount(1);
  await expect(page.getByTestId(`all-day-cell-nifty-50_2022-${w22[0]}-Monday`)).toHaveClass(/ring-\[#2962ff\]/);
  await page.getByTestId('search-input').fill('');
  await expect(page.locator('[data-testid^="all-week-row-"]')).toHaveCount(6);

  // Double-clicking the 2022 chart opens its detail page in 2022.
  await page.getByTestId(`all-day-cell-nifty-50_2022-${w22[0]}-Monday`).dblclick();
  await expect(page).toHaveURL(new RegExp(`/trade/${w22[0]}`), { timeout: 30000 });
});
