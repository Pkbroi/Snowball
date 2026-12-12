import { test, expect } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';

// Chart groups preview, round 2: year "All", group "None" by default,
// and the All-years view the search runs in before a group is saved.
// Each test also saves a real screenshot of the running app to
// ~/workspace/your_files/ for the user to approve before any push.
test.use({ viewport: { width: 1700, height: 950 } });

const OUT = '/home/hatch/workspace/your_files';

async function weekIdsOnPage(page) {
  return page.locator('[data-testid^="week-row-"]').evaluateAll(
    (els) => els.map((el) => el.getAttribute('data-testid').replace('week-row-', '')),
  );
}

async function seed(page) {
  await page.goto('/');
  // 2026: two weeks.
  await page.getByTestId('add-week-btn').click();
  await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(500);
  const [w26a, w26b] = await weekIdsOnPage(page);
  const png = makeChartPng(800, 450);
  await page.evaluate(async ({ pngB64, w26a, w26b }) => {
    const s = await import('/src/data/storage.js');
    const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
    const file = new File([bytes], 'chart.png', { type: 'image/png' });
    s.setWeekLabel(w26a, { weekStart: '23 Nov 2026', weekEnd: '27 Nov 2026' });
    s.setWeekLabel(w26b, { weekStart: '30 Nov 2026', weekEnd: '4 Dec 2026' });
    s.setTags(w26a, 'Monday', ['gapup', 'loss']);
    s.setNotes(w26a, 'Monday', '<p>gapup then faded all day</p>');
    s.setTradeDate(w26a, 'Monday', '2026-11-23');
    s.setTags(w26a, 'Tuesday', ['breakout']);
    s.setNotes(w26a, 'Tuesday', '<p>clean breakout above 25,100</p>');
    s.setTradeDate(w26a, 'Tuesday', '2026-11-24');
    s.setTags(w26a, 'Wednesday', ['gapup']);
    s.setTradeDate(w26a, 'Wednesday', '2026-11-25');
    s.setTags(w26b, 'Monday', ['gapup', 'loss']);
    s.setNotes(w26b, 'Monday', '<p>gapup sold off again</p>');
    s.setTradeDate(w26b, 'Monday', '2026-11-30');
    s.setTags(w26b, 'Thursday', ['loss']);
    s.setTradeDate(w26b, 'Thursday', '2026-12-03');
    for (const [w, d] of [[w26a, 'Monday'], [w26a, 'Tuesday'], [w26a, 'Wednesday'], [w26b, 'Monday'], [w26b, 'Thursday']]) {
      await s.setStoredImg(w, d, file);
    }
    await s.flushAllWeekDocs();
  }, { pngB64: png.toString('base64'), w26a, w26b });

  // 2025: one week, same pattern a year earlier.
  await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    await s.createDataset('Nifty 50', 2025);
    await s.switchDataset('nifty-50_2025');
  });
  await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(500);
  const [w25] = await weekIdsOnPage(page);
  await page.evaluate(async ({ pngB64, w25 }) => {
    const s = await import('/src/data/storage.js');
    const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
    const file = new File([bytes], 'chart.png', { type: 'image/png' });
    s.setWeekLabel(w25, { weekStart: '24 Nov 2025', weekEnd: '28 Nov 2025' });
    s.setTags(w25, 'Monday', ['gapup', 'loss']);
    s.setNotes(w25, 'Monday', '<p>same gapup fade a year ago</p>');
    s.setTradeDate(w25, 'Monday', '2025-11-24');
    s.setTags(w25, 'Friday', ['breakout']);
    s.setTradeDate(w25, 'Friday', '2025-11-28');
    for (const d of ['Monday', 'Friday']) await s.setStoredImg(w25, d, file);
    await s.flushAllWeekDocs();
    await s.createGroup('Gapup + Loss', 'tag=(gapup+loss)');
    await s.createGroup('Breakouts', 'tag=breakout');
    await s.createGroup('Loss days', 'tag=loss');
    await s.switchDataset('nifty-50_2026');
  }, { pngB64: png.toString('base64'), w25 });

  await page.waitForTimeout(1500);
  await page.reload();
  await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible({ timeout: 30000 });
  await expect(page.locator('[data-testid^="day-cell-"] img').first()).toBeVisible({ timeout: 15000 });
  return { w26a, w26b, w25 };
}

async function selectAllYears(page) {
  await page.getByTestId('dataset-year-select').selectOption('__all__');
  await expect(page.getByTestId('dataset-year-select')).toHaveValue('__all__');
  const view = page.getByTestId('all-years-view');
  await expect(view).toBeVisible();
  return view;
}

test.describe('Chart groups preview', () => {
  test('group starts at None on open, dropdown lists groups with counts', async ({ page }) => {
    test.setTimeout(180000);
    await seed(page);
    // No group is selected when the software opens.
    await expect(page.getByTestId('groups-btn')).toHaveText('None');
    await page.getByTestId('groups-btn').click();
    const menu = page.getByTestId('groups-menu');
    await expect(menu).toBeVisible();
    await expect(page.getByTestId('groups-none')).toContainText('✓None');
    await expect(menu).toContainText('Gapup + Loss');
    await expect(menu).toContainText('Breakouts');
    await expect(menu).toContainText('Loss days');
    // Counts are scanned across years: 3 gapup+loss days, 2 breakouts, 4 loss days.
    await expect(menu).toContainText('Gapup + Loss3');
    await expect(menu).toContainText('Breakouts2');
    await expect(menu).toContainText('Loss days4');
    await page.screenshot({ path: `${OUT}/groups-dropdown.png` });
  });

  test('year All shows every chart of the index, all years', async ({ page }) => {
    test.setTimeout(180000);
    await seed(page);
    const view = await selectAllYears(page);
    // Stacked rows in the normal table (2026-12-12): the 2026 chunk
    // first, the 2025 chunk below it, year shown in each week cell.
    await expect(view).toContainText('2026');
    await expect(view).toContainText('2025');
    const rowIds = await page.locator('[data-testid^="all-week-row-"]').evaluateAll(
      (els) => els.map((e) => e.getAttribute('data-testid')));
    expect(rowIds).toHaveLength(3);
    expect(rowIds[0]).toContain('nifty-50_2026');
    expect(rowIds[1]).toContain('nifty-50_2026');
    expect(rowIds[2]).toContain('nifty-50_2025');
    // Three weeks × five days (empty days show as No Trade, like the grid).
    await expect(page.locator('[data-testid^="all-day-cell-"]')).toHaveCount(15);
    await expect(page.locator('[data-testid^="all-day-cell-"] img').first()).toBeVisible({ timeout: 15000 });
    await page.screenshot({ path: `${OUT}/groups-all-years.png` });
  });

  test('in All years, the search runs across years', async ({ page }) => {
    test.setTimeout(180000);
    await seed(page);
    const view = await selectAllYears(page);
    await page.getByTestId('search-input').fill('tag=(gapup+loss)');
    // Same as the single-year grid: matching week rows stay, matching
    // cells get the blue perimeter (3 days across the two years).
    await expect(page.locator('[data-testid^="all-week-row-"]')).toHaveCount(3);
    await expect.poll(async () => page.evaluate(() => [...document.querySelectorAll('[data-testid^="all-day-cell-"]')]
      .filter((el) => el.className.includes('ring-[#2962ff]')).length)).toBe(3);
    await page.screenshot({ path: `${OUT}/groups-all-search.png` });
  });

  test('saving the All-years search as a group', async ({ page }) => {
    test.setTimeout(180000);
    await seed(page);
    await selectAllYears(page);
    await page.getByTestId('search-input').fill('tag=(gapup+loss)');
    await expect(page.locator('[data-testid^="all-week-row-"]')).toHaveCount(3);
    await page.getByTestId('groups-btn').click();
    await expect(page.getByTestId('groups-menu')).toBeVisible();
    await page.getByTestId('groups-save-search').click();
    await expect(page.getByTestId('group-query-input')).toHaveValue('tag=(gapup+loss)');
    await page.getByTestId('group-name-input').fill('Gapup Loss');
    await page.screenshot({ path: `${OUT}/groups-all-save.png` });
    await page.getByTestId('group-save-btn').click();
    const view = page.getByTestId('group-view');
    await expect(view).toBeVisible();
    await expect(view).toContainText('Gapup Loss');
    await expect(view).toContainText('3 matched');
    await expect(page.getByTestId('groups-btn')).toHaveText('Gapup Loss');
  });

  test('group view shows matching charts from both years', async ({ page }) => {
    test.setTimeout(180000);
    const { w25 } = await seed(page);
    await page.getByTestId('groups-btn').click();
    await expect(page.getByTestId('groups-menu')).toBeVisible();
    await page.getByTestId('groups-menu').getByText('Gapup + Loss', { exact: true }).click();
    const view = page.getByTestId('group-view');
    await expect(view).toBeVisible();
    await expect(view).toContainText('3 matched');
    await expect(view).toContainText('Nifty 50 · 2026');
    await expect(view).toContainText('Nifty 50 · 2025');
    await expect(page.locator('[data-testid^="group-cell-"]')).toHaveCount(3);
    await expect(page.locator('[data-testid^="group-cell-"] img').first()).toBeVisible({ timeout: 15000 });
    await page.screenshot({ path: `${OUT}/groups-view.png` });
    // Opening a 2025 cell switches the dataset, then opens the detail page.
    await page.locator(`[data-testid^="group-cell-nifty-50_2025-${w25}-Monday"]`).dblclick();
    await expect(page).toHaveURL(/\/trade\/.*/);
    await page.goBack();
    // Still in the saved group on return — and the year selector is
    // hidden there (preset view, no year variable; 2026-12-12).
    await expect(page.getByTestId('group-view')).toBeVisible();
    await expect(page.getByTestId('dataset-year-select')).toHaveCount(0);
  });
});
