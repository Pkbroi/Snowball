import { test, expect } from '@playwright/test';
import './helpers/screenshots.js';
import { makeChartPng } from './helpers/chart-png.js';
test.use({ viewport: { width: 1700, height: 950 } });
test('date capsule shows only on dated cells', async ({ page }) => {
  const p = 'sb_ds_nifty-50_2026__';
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
  const png = makeChartPng(1200, 675).toString('base64');
  const entries = [['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]], ['sb_current_dataset', 'nifty-50_2026']];
  const weeks = [];
  const labels = [['1 Dec', '5 Dec'], ['8 Dec', '12 Dec'], ['15 Dec', '19 Dec']];
  for (let w = 0; w < 3; w++) {
    const id = `week-a-${w}`;
    weeks.push({ id, weekStart: labels[w][0], weekEnd: labels[w][1], remarks: '', isCustom: true, days: days.map((d) => ({ day: d, img: null, outcome: null, notes: '', instrument: null, timeframe: null, session: null, rr: null })) });
    const dated = w < 2 ? Object.fromEntries(days.map((d, i) => [d, { date: `2026-12-${String(w * 7 + i + 1).padStart(2, '0')}` }])) : {};
    entries.push([`${p}wk_${id}`, { v: 1, label: { weekStart: labels[w][0], weekEnd: labels[w][1] }, days: dated }]);
    for (const d of days) entries.push([`${p}img_${id}_${d}`, 'data:image/png;base64,' + png]);
  }
  entries.push([`${p}extra_weeks`, weeks]);
  await page.goto('/');
  await page.evaluate(async (j) => { const s = await import('/src/data/storage.js'); await s.importDatabase(j); }, JSON.stringify(entries));
  await page.reload();
  await page.waitForTimeout(3000);
  const caps = page.getByTestId('date-capsule');
  await expect(caps).toHaveCount(10);
  await expect(caps.first()).toHaveText('Dec 1');
  await expect(caps.nth(1)).toHaveText('Dec 2');
  await page.screenshot({ path: `test-results/screenshots/date-capsule-after.png` });
});
