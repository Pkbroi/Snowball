import { test, expect } from '@playwright/test';
import './helpers/screenshots.js';

// Matching-cells search (2026-12-22): search shows only matching
// cells, each under its weekday column, empty gaps elsewhere —
// journal, All-years and Groups. Zero-match weeks hidden, rem= row
// kept with remarks highlighted and day gaps, arrows skip gaps,
// clearing search restores the full grid.
test.use({ viewport: { width: 1700, height: 950 } });

async function seed(page) {
  const p = 'sb_ds_nifty-50_2026__';
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
  const entries = [
    ['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]],
    ['sb_current_dataset', 'nifty-50_2026'],
    ['sb_groups', [{ id: 'grp-g', name: 'Gapup days', query: 'tag=gapup' }]],
  ];
  // w0: Mon+Wed gapup · w1: Tue+Fri gapup · w2: remarks only · w3: nothing
  const tags = [
    [['gapup', 'loss'], ['breakout'], ['gapup'], [], ['loss']],
    [[], ['gapup'], [], [], ['gapup', 'loss']],
    [[], [], [], [], []],
    [['breakout'], [], [], [], []],
  ];
  const weeks = [];
  for (let w = 0; w < 4; w++) {
    const id = `week-m-${w}`;
    weeks.push({
      id, weekStart: `${w + 1} Dec 2026`, weekEnd: `${w + 5} Dec`, remarks: '', isCustom: true,
      days: days.map((d) => ({ day: d, img: null, outcome: null, notes: '', instrument: null, timeframe: null, session: null, rr: null })),
    });
    entries.push([`${p}wk_${id}`, {
      v: 1,
      label: { weekStart: `${w + 1} Dec 2026`, weekEnd: `${w + 5} Dec 2026` },
      ...(w === 2 ? { remarks: 'expiry week' } : {}),
      days: Object.fromEntries(days.map((d, i) => [d, { tags: tags[w][i] }])),
    }]);
  }
  entries.push([`${p}extra_weeks`, weeks]);
  await page.goto('/');
  await page.evaluate(async (j) => {
    const s = await import('/src/data/storage.js');
    await s.importDatabase(j);
  }, JSON.stringify(entries));
  await page.reload();
  await expect(page.getByTestId('week-row-week-m-0')).toBeVisible({ timeout: 30000 });
}

test('journal search: matching cells only, weekday gaps, arrows skip, clear restores', async ({ page }) => {
  await seed(page);
  await page.getByTestId('search-input').fill('tag=gapup');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(600);

  // Only weeks with a match; matching cells present with blue ring.
  await expect(page.getByTestId('week-row-week-m-0')).toBeVisible();
  await expect(page.getByTestId('week-row-week-m-1')).toBeVisible();
  await expect(page.getByTestId('week-row-week-m-2')).toHaveCount(0);
  await expect(page.getByTestId('week-row-week-m-3')).toHaveCount(0);
  await expect(page.getByTestId('day-cell-week-m-0-Monday')).toHaveClass(/ring-\[#2962ff\]/);
  await expect(page.getByTestId('day-cell-week-m-0-Wednesday')).toBeVisible();
  // Non-matching days are gaps, not cells.
  for (const d of ['Tuesday', 'Thursday', 'Friday']) {
    await expect(page.getByTestId(`day-gap-week-m-0-${d}`)).toBeVisible();
    await expect(page.getByTestId(`day-cell-week-m-0-${d}`)).toHaveCount(0);
  }
  // Wednesday sits in the Wednesday column (right of the Tuesday gap).
  const tue = await page.getByTestId('day-gap-week-m-0-Tuesday').boundingBox();
  const wed = await page.getByTestId('day-cell-week-m-0-Wednesday').boundingBox();
  expect(wed.x).toBeGreaterThan(tue.x + tue.width - 2);

  await page.screenshot({ path: `test-results/screenshots/search-journal-matching-cells-after.png` });

  // Arrows skip gaps: Mon -> Wed (over Tue gap), Wed -> next row Tue
  // (wrap over Mon gap), Down from Wed -> nearest present below (Tue).
  await page.getByTestId('day-cell-week-m-0-Monday').click();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('day-cell-week-m-0-Wednesday')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('day-cell-week-m-1-Tuesday')).toBeFocused();
  await page.getByTestId('day-cell-week-m-0-Wednesday').click();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByTestId('day-cell-week-m-1-Tuesday')).toBeFocused();

  // Clearing search restores the full grid exactly.
  await page.getByTestId('search-input').fill('');
  await page.waitForTimeout(600);
  await expect(page.getByTestId('week-row-week-m-3')).toBeVisible();
  await expect(page.getByTestId('day-cell-week-m-0-Tuesday')).toBeVisible();
  await expect(page.locator('[data-kb-gap]')).toHaveCount(0);
});

test('rem= search: row kept, remarks highlighted, day cells are gaps', async ({ page }) => {
  await seed(page);
  await page.getByTestId('search-input').fill('rem=expiry');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(600);
  await expect(page.getByTestId('week-row-week-m-2')).toBeVisible();
  await expect(page.getByTestId('week-row-week-m-0')).toHaveCount(0);
  await expect(page.getByTestId('remarks-cell-week-m-2')).toHaveClass(/ring-\[#2962ff\]/);
  await expect(page.getByTestId('remarks-cell-week-m-2')).toContainText('expiry week');
  for (const d of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']) {
    await expect(page.getByTestId(`day-gap-week-m-2-${d}`)).toBeVisible();
  }
});

test('groups: matching cells in weekday slots with spacers', async ({ page }) => {
  await seed(page);
  await page.evaluate(() => sessionStorage.setItem('sb_active_group', 'grp-g'));
  await page.reload();
  await page.waitForTimeout(1500);
  await expect(page.getByTestId('group-cell-nifty-50_2026-week-m-0-Monday')).toBeVisible();
  await expect(page.getByTestId('group-cell-nifty-50_2026-week-m-0-Wednesday')).toBeVisible();
  for (const d of ['Tuesday', 'Thursday', 'Friday']) {
    await expect(page.getByTestId(`group-gap-nifty-50_2026-week-m-0-${d}`)).toBeVisible();
  }
  const tue = await page.getByTestId('group-gap-nifty-50_2026-week-m-0-Tuesday').boundingBox();
  const wed = await page.getByTestId('group-cell-nifty-50_2026-week-m-0-Wednesday').boundingBox();
  expect(wed.x).toBeGreaterThan(tue.x + tue.width - 2);
  expect(Math.abs(wed.y - tue.y)).toBeLessThan(2);
  await page.screenshot({ path: `test-results/screenshots/search-groups-matching-cells-after.png` });
});
