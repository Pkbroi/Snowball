import { test, expect } from '@playwright/test';
import { selectYear } from './helpers/datasets.js';
import { makeChartPng } from './helpers/chart-png.js';

// Stability round 4 headline fixes:
// 1. Marks belong to their chart — replacing/deleting clears them.
// 2. Opening an other-year cell from All+search keeps the search.
// 3. A remarks-only week matches a rem= group query.
test.use({ viewport: { width: 1700, height: 950 } });

test('replacing a chart clears its marks', async ({ page }) => {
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
    await s.setAnnotations(weekId, 'Monday', [{ id: 'a1', type: 'line', x1: 10, x2: 90, y: 50 }]);
    await s.flushAllWeekDocs();
  }, { pngB64: png.toString('base64'), weekId });

  await page.reload();
  await page.locator(`[data-testid="day-cell-${weekId}-Monday"]`).dblclick();
  await expect(page).toHaveURL(new RegExp(`/trade/${weekId}`), { timeout: 30000 });
  const marks = await page.evaluate(async (weekId) => {
    const s = await import('/src/data/storage.js');
    return s.getAnnotations(weekId, 'Monday').length;
  }, weekId);
  expect(marks).toBe(1);

  // Replace via the file input on the detail page.
  const fileInput = page.locator('input[type="file"][accept*="image"]').first();
  await fileInput.setInputFiles({ name: 'new.png', mimeType: 'image/png', buffer: png });
  await page.waitForTimeout(1500);
  const after = await page.evaluate(async (weekId) => {
    const s = await import('/src/data/storage.js');
    return s.getAnnotations(weekId, 'Monday').length;
  }, weekId);
  expect(after).toBe(0);
});

test('search survives opening an other-year cell from All', async ({ page }) => {
  test.setTimeout(180000);
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    await s.createDataset('Nifty 50', 2022);
    await s.switchDataset('nifty-50_2022');
    await s.setExtraWeeks([{ id: 'w2022', weekStart: '03 Jan', weekEnd: '07 Jan', remarks: '', isCustom: true, days: ['Monday','Tuesday','Wednesday','Thursday','Friday'].map((d) => ({ day: d, img: null, outcome: null, notes: '' })) }]);
    await s.setTags('w2022', 'Monday', ['gapup']);
    await s.flushAllWeekDocs();
    await s.switchDataset('nifty-50_2026');
  });
  await page.reload();
  await expect(page.getByTestId('dataset-year-select')).toBeVisible({ timeout: 30000 });
  await selectYear(page, '__all__');
  await expect(page.getByTestId('all-years-view')).toBeVisible({ timeout: 30000 });
  const search = page.getByTestId('search-input');
  await search.fill('tag=(gapup)');
  const cell = page.getByTestId('all-day-cell-nifty-50_2022-w2022-Monday');
  await expect(cell).toBeVisible({ timeout: 15000 });
  await cell.dblclick();
  await expect(page).toHaveURL(/\/trade\/w2022/, { timeout: 30000 });
  await page.getByLabel('Back to Journal').click();
  await expect(page.getByTestId('all-years-view')).toBeVisible({ timeout: 30000 });
  await expect(search).toHaveValue('tag=(gapup)');
});

test('remarks-only week matches a rem= group', async ({ page }) => {
  test.setTimeout(180000);
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  const count = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    const { parseSearchQuery } = await import('/src/data/searchQuery.js');
    await s.setExtraWeeks([{ id: 'wrem', weekStart: '05 Jan', weekEnd: '09 Jan', remarks: '', isCustom: true, days: ['Monday','Tuesday','Wednesday','Thursday','Friday'].map((d) => ({ day: d, img: null, outcome: null, notes: '' })) }]);
    await s.setRemarks('wrem', '<p>expiry week</p>');
    await s.flushAllWeekDocs();
    const matches = await s.scanDays({ parsed: parseSearchQuery('rem=expiry') });
    return matches.reduce((n, w) => n + w.days.length, 0);
  });
  expect(count).toBeGreaterThan(0);
});
