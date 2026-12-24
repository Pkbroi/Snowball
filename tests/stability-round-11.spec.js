import { test, expect } from '@playwright/test';
import './helpers/screenshots.js';
import { makeChartPng } from './helpers/chart-png.js';

test.use({ viewport: { width: 1700, height: 950 } });

async function seedChart(page) {
  const p = 'sb_ds_nifty-50_2026__';
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
  const png = makeChartPng(1600, 900).toString('base64');
  const id = 'week-a-0';
  const entries = [['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]], ['sb_current_dataset', 'nifty-50_2026']];
  entries.push([`${p}extra_weeks`, [{ id, weekStart: '1 Dec', weekEnd: '5 Dec', remarks: '', isCustom: true, days: days.map((d) => ({ day: d, img: null, outcome: null, notes: '', instrument: null, timeframe: null, session: null, rr: null })) }]]);
  entries.push([`${p}wk_${id}`, { v: 1, label: { weekStart: '1 Dec', weekEnd: '5 Dec' }, days: { Monday: { date: '2026-12-01', tags: ['gapup'] } } }]);
  entries.push([`${p}img_${id}_Monday`, 'data:image/png;base64,' + png]);
  await page.goto('/');
  await page.evaluate(async (j) => { const s = await import('/src/data/storage.js'); await s.importDatabase(j); }, JSON.stringify(entries));
  await page.reload();
  const cell = page.getByTestId(`day-cell-${id}-Monday`);
  await expect(cell).toBeVisible({ timeout: 15000 });
  return cell;
}

test('fullscreen liquid glass: panels, buttons, active tool', async ({ page }) => {
  const cell = await seedChart(page);
  await cell.dblclick();
  await expect(page.getByTestId('chart-image-container')).toBeVisible({ timeout: 15000 });
  await page.getByTestId('chart-image-container').dblclick();
  await expect(page.getByTestId('chart-lightbox')).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(1200);
  const toolbar = page.getByTestId('ann-toolbar');
  await expect(toolbar).toHaveClass(/lb-glass-panel/);
  await expect(page.getByTestId('lightbox-zoom-controls')).toHaveClass(/lb-glass-panel/);
  await expect(page.getByTestId('chart-download-btn')).toHaveClass(/lb-glass-btn/);
  // Select tool starts active: solid white.
  const selectBtn = page.getByTestId('ann-tool-select');
  await expect(selectBtn).toHaveClass(/lb-glass-active/);
  const bg = await selectBtn.evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(bg).toBe('rgb(255, 255, 255)');
  // Arrow colours kept. Tool symbols float on the panel (matte
  // change 2026-12-24): lb-float-btn, not glass circles.
  const arrow = page.getByTestId('ann-tool-arrow-green-up');
  await expect(arrow).toHaveClass(/lb-float-btn/);
  await page.screenshot({ path: `test-results/screenshots/lightbox-liquid-glass-after.png` });
  // Switching tool moves the active mark.
  await page.getByTestId('ann-tool-pencil').click();
  await expect(page.getByTestId('ann-tool-pencil')).toHaveClass(/lb-glass-active/);
  await expect(selectBtn).not.toHaveClass(/lb-glass-active/);
});

test('event grid virtualises tall grids (DOM count)', async ({ page }) => {
  await page.goto('/');
  const evId = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Tall Event', 'Nifty 50');
    const cols = Array.from({ length: 7 }, (_, i) => ({ id: `c${i + 1}`, w: 180 }));
    const rows = Array.from({ length: 200 }, (_, i) => ({
      id: `r${i + 1}`, h: 120,
      cells: { c1: { t: 'text', v: `row ${i + 1}` } },
    }));
    await s.saveEventGrid(ev.id, { v: 1, cols, rows });
    return ev.id;
  });
  await page.reload();
  await page.getByTestId('dataset-menu-btn').click();
  await page.getByTestId(`menu-event-${evId}`).click();
  await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(800);
  const mounted = await page.locator('[data-testid^="event-row-"]').count();
  const cells = await page.locator('[data-testid^="event-cell-"]').count();
  console.log(`event grid 200 rows: mounted rows=${mounted} cells=${cells} (before: 200 rows / 1400 cells)`);
  expect(mounted).toBeLessThan(80);
  expect(cells).toBeLessThan(560);
  await expect(page.getByTestId('event-grid')).toContainText('200 rows');
});
