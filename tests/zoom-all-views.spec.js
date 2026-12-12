import { test, expect } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';

// Zoom must actually scale the interface in every view (reported
// 2026-12-12: not working in Groups and Events, not properly in the
// normal interface). Normal grid: the table was width:100%, so zooming
// out shrank only fonts/padding while the chart cells kept filling
// the screen. Groups: the cross-year panel never received --tz, so
// zoom changed nothing. Events: CSS zoom inside a fixed-height
// wrapper clipped/scrolled wrongly. All-years stack shares the normal
// table. Every view: cell size at 50% ≈ half of 100%, at 150% ≈ 1.5×.
test.use({ viewport: { width: 1700, height: 950 } });

const OUT = '/home/hatch/workspace/your_files';

async function cellWidth(page, selector) {
  return page.locator(selector).first().evaluate((el) => el.getBoundingClientRect().width);
}

async function setZoom(page, pct) {
  // Click +/− from the current label to the target percentage.
  for (let guard = 0; guard < 40; guard++) {
    const label = await page.locator('span', { hasText: /^\d+%$/ }).first().textContent();
    const cur = parseInt(label, 10);
    if (cur === pct) return;
    await page.getByTestId(cur < pct ? 'zoom-in-btn' : 'zoom-out-btn').click();
    await page.waitForTimeout(120);
  }
  throw new Error(`zoom stuck, wanted ${pct}%`);
}

test('zoom scales cells in normal, All-years, Groups and Events', async ({ page }) => {
  test.setTimeout(240000);
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  await page.getByTestId('add-week-btn').click();
  await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(500);
  const weekId = await page.locator('[data-testid^="week-row-"]').first()
    .evaluate((el) => el.getAttribute('data-testid').replace('week-row-', ''));
  const png = makeChartPng(800, 450);
  await page.evaluate(async ({ pngB64, weekId }) => {
    const s = await import('/src/data/storage.js');
    const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
    const file = new File([bytes], 'chart.png', { type: 'image/png' });
    s.setTags(weekId, 'Monday', ['gapup']);
    await s.setStoredImg(weekId, 'Monday', file);
    await s.flushAllWeekDocs();
    await s.createGroup('Gapup', 'tag=gapup');
    await s.createEvent('Zoom Event', 'Nifty 50');
  }, { pngB64: png.toString('base64'), weekId });
  await page.reload();
  await expect(page.locator('[data-testid^="day-cell-"]').first()).toBeVisible({ timeout: 30000 });

  const check = async (name, selector) => {
    await setZoom(page, 100);
    await page.waitForTimeout(400);
    const w100 = await cellWidth(page, selector);
    await setZoom(page, 50);
    await page.waitForTimeout(400);
    const w50 = await cellWidth(page, selector);
    await setZoom(page, 150);
    await page.waitForTimeout(400);
    const w150 = await cellWidth(page, selector);
    await setZoom(page, 100);
    await page.waitForTimeout(300);
    console.log(`${name}: 50%=${Math.round(w50)} 100%=${Math.round(w100)} 150%=${Math.round(w150)}`);
    expect(w50).toBeLessThan(w100 * 0.65);
    expect(w50).toBeGreaterThan(w100 * 0.35);
    expect(w150).toBeGreaterThan(w100 * 1.3);
    expect(w150).toBeLessThan(w100 * 1.7);
  };

  // Normal interface.
  await check('normal', '[data-testid^="day-cell-"]');
  await page.screenshot({ path: `${OUT}/zoom-normal-100.png` });

  // All-years stack.
  await page.getByTestId('dataset-year-select').selectOption('__all__');
  await expect(page.getByTestId('all-years-view')).toBeVisible({ timeout: 30000 });
  await check('all-years', '[data-testid^="all-day-cell-"]');
  await page.getByTestId('dataset-year-select').selectOption('2026');

  // Groups.
  await page.getByTestId('groups-btn').click();
  await page.getByText('Gapup', { exact: true }).click();
  await expect(page.getByTestId('group-view')).toBeVisible({ timeout: 30000 });
  await check('groups', '[data-testid^="group-cell-"]');
  await page.screenshot({ path: `${OUT}/zoom-groups-100.png` });
  await page.getByTestId('groups-btn').click();
  await page.getByTestId('groups-none').click();

  // Events.
  await page.getByTestId('dataset-menu-btn').click();
  await page.getByText('Zoom Event', { exact: true }).click();
  await expect(page.locator('[data-testid^="event-cell-"]').first()).toBeVisible({ timeout: 30000 });
  await check('events', '[data-testid^="event-cell-"]');
  await page.screenshot({ path: `${OUT}/zoom-events-100.png` });
});
