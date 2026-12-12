import { test, expect } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';

// Evaluation flip in the cross-year views: the Charts/Evaluation toggle
// used to do nothing in All-years and group views — the cells always
// showed charts. The cells now flip to the report face like DayCell,
// with the day's scores and its own dataset's parameter set.
test.use({ viewport: { width: 1700, height: 950 } });

const OUT = '/home/hatch/workspace/your_files';

async function weekIdsOnPage(page) {
  return page.locator('[data-testid^="week-row-"]').evaluateAll(
    (els) => els.map((el) => el.getAttribute('data-testid').replace('week-row-', '')),
  );
}

// The 3D flip wrapper is the first child div of a group cell; its inline
// transform is exactly 'rotateY(180deg)' in Evaluation mode, 'rotateY(0deg)'
// in Charts mode — the report face is always in the DOM, so text alone
// cannot prove the flip happened.
async function flipTransform(page, testid) {
  return page.getByTestId(testid).locator(':scope > div').first().evaluate((el) => el.style.transform);
}

async function seed(page) {
  await page.goto('/');
  await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(500);
  const [w26] = await weekIdsOnPage(page);
  const png = makeChartPng(800, 450);
  await page.evaluate(async ({ pngB64, w26 }) => {
    const s = await import('/src/data/storage.js');
    const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
    const file = new File([bytes], 'chart.png', { type: 'image/png' });
    s.setWeekLabel(w26, { weekStart: '23 Nov 2026', weekEnd: '27 Nov 2026' });
    s.setTags(w26, 'Monday', ['gapup', 'loss']);
    s.setTradeDate(w26, 'Monday', '2026-11-23');
    s.setTags(w26, 'Tuesday', ['breakout']);
    s.setTradeDate(w26, 'Tuesday', '2026-11-24');
    // Monday scored: setup + risk followed, stop loss broke → +1.
    s.setRuleScores(w26, 'Monday', { setup: 1, risk: 1, stoploss: -1 });
    // Tuesday unscored → "Not scored yet".
    for (const d of ['Monday', 'Tuesday']) await s.setStoredImg(w26, d, file);
    await s.flushAllWeekDocs();
  }, { pngB64: png.toString('base64'), w26 });

  // 2025: one week, Monday scored -2 (setup + risk broke).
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
    s.setTradeDate(w25, 'Monday', '2025-11-24');
    s.setRuleScores(w25, 'Monday', { setup: -1, risk: -1 });
    await s.setStoredImg(w25, 'Monday', file);
    await s.flushAllWeekDocs();
    await s.createGroup('Loss days', 'tag=loss');
    await s.switchDataset('nifty-50_2026');
  }, { pngB64: png.toString('base64'), w25 });

  await page.waitForTimeout(1500);
  await page.reload();
  await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible({ timeout: 30000 });
  return { w26, w25 };
}

test.setTimeout(180000);

test('All-years cells flip to the evaluation report', async ({ page }) => {
  const { w26, w25 } = await seed(page);
  // Open All years from the year pill.
  await page.getByTestId('dataset-year-select').selectOption('__all__');
  await expect(page.getByTestId('dataset-year-select')).toHaveValue('__all__');
  const mon26 = `all-day-cell-nifty-50_2026-${w26}-Monday`;
  const tue26 = `all-day-cell-nifty-50_2026-${w26}-Tuesday`;
  const mon25 = `all-day-cell-nifty-50_2025-${w25}-Monday`;
  await expect(page.getByTestId(mon26)).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId(mon25)).toBeVisible({ timeout: 30000 });
  // Charts mode: no flip.
  expect(await flipTransform(page, mon26)).toBe('rotateY(0deg)');
  // Switch to Evaluation.
  await page.getByTestId('view-evaluation-btn').click();
  expect(await flipTransform(page, mon26)).toBe('rotateY(180deg)');
  await expect(page.getByTestId(mon26)).toContainText('+1');
  await expect(page.getByTestId(mon26)).toContainText('2 followed · 1 broke');
  await expect(page.getByTestId(tue26)).toContainText('Not scored yet');
  await expect(page.getByTestId(mon25)).toContainText('-2');
  await expect(page.getByTestId(mon25)).toContainText('0 followed · 2 broke');
  // Let the 0.6s flip finish before the screenshot.
  await page.waitForTimeout(700);
  await page.screenshot({ path: `${OUT}/evaluation-all-years.png` });
});

test('Group cells flip to the evaluation report', async ({ page }) => {
  const { w26 } = await seed(page);
  // Open the Loss days group from the Groups dropdown.
  await page.getByTestId('groups-btn').click();
  await page.getByText('Loss days', { exact: true }).click();
  const mon26 = `group-cell-nifty-50_2026-${w26}-Monday`;
  await expect(page.getByTestId(mon26)).toBeVisible({ timeout: 30000 });
  expect(await flipTransform(page, mon26)).toBe('rotateY(0deg)');
  await page.getByTestId('view-evaluation-btn').click();
  expect(await flipTransform(page, mon26)).toBe('rotateY(180deg)');
  await expect(page.getByTestId(mon26)).toContainText('+1');
  // Let the 0.6s flip finish before the screenshot.
  await page.waitForTimeout(700);
  await page.screenshot({ path: `${OUT}/evaluation-group.png` });
});
