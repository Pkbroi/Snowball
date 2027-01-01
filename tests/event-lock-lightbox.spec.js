import { test, expect } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';

// Event grid lock + fullscreen chart (2026-12-11): the lock button in
// the grid header locks row/column adjustments (persisted per event);
// while locked, resize handles and structural menu actions are off and
// the header + adds a row with the last row's height. Double-clicking
// a picture opens it fullscreen with the detail page's annotation
// toolkit (shared ChartLightbox); marks persist in the cell and show
// read-only on the cell picture. Screenshots saved for user approval.
test.use({ viewport: { width: 1700, height: 950 } });

import { OUT } from './helpers/screenshots.js';

async function seed(page) {
  await page.goto('/');
  await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(500);
  const png = makeChartPng(1200, 675);
  const { evId, rowIds, colIds } = await page.evaluate(async ({ pngB64 }) => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Budget Day 2026', 'Nifty 50');
    const g = await s.getEventGrid(ev.id);
    // Custom dimensions, as if adjusted by hand.
    g.cols.forEach((c, i) => { c.w = [260, 340, 460, 180, 180, 180, 180][i]; });
    g.rows = g.rows.slice(0, 2); // existing-event shape
    g.rows[0].h = 240;
    g.rows[1].h = 170;
    g.rows[0].cells[g.cols[0].id] = { t: 'text', v: 'GDP 7.2%' };
    g.rows[0].cells[g.cols[1].id] = { t: 'text', v: 'Fiscal deficit 4.4%' };
    g.rows[1].cells[g.cols[0].id] = { t: 'text', v: 'Capex +11%' };
    const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
    const file = new File([bytes], 'chart.png', { type: 'image/png' });
    await s.setEventCellImage(ev.id, g.rows[0].id, g.cols[2].id, file);
    await s.setEventCellImage(ev.id, g.rows[1].id, g.cols[1].id, file);
    g.rows[0].cells[g.cols[2].id] = {
      t: 'image',
      ann: [
        { id: 'm1', type: 'line', x: 50, y: 35 },
        { id: 'm2', type: 'arrow-green-up', x: 30, y: 62 },
        { id: 'm3', type: 'trendline', x1: 15, y1: 75, x2: 80, y2: 25 },
      ],
    };
    g.rows[1].cells[g.cols[1].id] = { t: 'image' };
    await s.saveEventGrid(ev.id, g);
    return { evId: ev.id, rowIds: g.rows.map((r) => r.id), colIds: g.cols.map((c) => c.id) };
  }, { pngB64: png.toString('base64') });
  await page.waitForTimeout(1500);
  await page.reload();
  await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible({ timeout: 30000 });
  return { evId, rowIds, colIds };
}

async function openEvent(page, evId) {
  await page.getByTestId('dataset-menu-btn').click();
  await expect(page.getByTestId('dataset-menu')).toBeVisible();
  await page.getByTestId(`menu-event-${evId}`).click();
  const grid = page.getByTestId('event-grid');
  await expect(grid).toBeVisible();
  return grid;
}

test('lock button locks adjustments; + copies the last row height', async ({ page }) => {
  test.setTimeout(120000);
  const { evId, rowIds, colIds } = await seed(page);
  await openEvent(page, evId);

  const lockBtn = page.getByTestId('event-lock-btn');
  await expect(lockBtn).toBeVisible();
  await expect(lockBtn).toContainText('lock_open');
  // The lock button must be on-screen even in a narrow window (the
  // panel is >=1481px wide; at the far right it fell off-screen and
  // the user could not find it).
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.waitForTimeout(400);
  const lockBox = await lockBtn.boundingBox();
  expect(lockBox.x + lockBox.width).toBeLessThan(1280);
  await page.screenshot({ path: `${OUT}/event-lock-narrow.png` });
  await page.setViewportSize({ width: 1700, height: 950 });
  await page.waitForTimeout(400);
  // Marks show read-only on the cell picture.
  await expect(page.getByTestId(`event-ann-overlay-${rowIds[0]}-${colIds[2]}`)).toBeVisible();
  await expect(page.locator('[data-testid="event-ann-mark"]')).toHaveCount(3);
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${OUT}/event-lock-unlocked.png` });

  // Lock it.
  await lockBtn.click();
  await expect(lockBtn).toContainText('lock');
  await expect(lockBtn).not.toContainText('lock_open');
  await expect(lockBtn).toHaveAttribute('aria-pressed', 'true');

  // Structural menu actions are disabled while locked.
  await page.getByTestId(`event-cell-${rowIds[0]}-${colIds[0]}`).click({ button: 'right' });
  await expect(page.getByTestId('ev-ctx-menu')).toBeVisible();
  await expect(page.getByTestId('ev-ctx-add-left')).toBeDisabled();
  await expect(page.getByTestId('ev-ctx-add-right')).toBeDisabled();
  await expect(page.getByTestId('ev-ctx-del-col')).toBeDisabled();
  await expect(page.getByTestId('ev-ctx-del-row')).toBeDisabled();
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/event-lock-locked.png` });
  await page.keyboard.press('Escape');

  // + adds a row with the last row's height (170), not the 120 default.
  await page.getByTestId('add-week-btn').click();
  const rows = page.locator('[data-testid^="event-row-"]');
  await expect(rows).toHaveCount(3);
  const heights = await rows.evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
  expect(Math.abs(heights[2] - heights[1])).toBeLessThan(2);
  expect(Math.abs(heights[1] - 170)).toBeLessThan(2);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/event-lock-addrow.png` });

  // Lock + new row survive a reload.
  await page.waitForTimeout(1200);
  await page.reload();
  // Round 5: the open event itself survives reload.
  await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('event-lock-btn')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-testid^="event-row-"]')).toHaveCount(3);

  // Unlock: menu actions work again.
  await page.getByTestId('event-lock-btn').click();
  await expect(page.getByTestId('event-lock-btn')).toHaveAttribute('aria-pressed', 'false');
  await page.getByTestId(`event-cell-${rowIds[0]}-${colIds[0]}`).click({ button: 'right' });
  // Round 23 B10: add-left of the first column stays disabled
  // (notes edge); add-right + delete re-enable on unlock.
  await expect(page.getByTestId('ev-ctx-add-right')).toBeEnabled();
  await page.keyboard.press('Escape');
});

test('single-click selects a picture; × sits at the picture corner and deletes', async ({ page }) => {
  test.setTimeout(120000);
  const { evId, rowIds, colIds } = await seed(page);
  await openEvent(page, evId);

  const cell = page.getByTestId(`event-cell-${rowIds[1]}-${colIds[1]}`);
  await cell.click();
  const del = page.getByTestId(`event-cell-del-img-${rowIds[1]}-${colIds[1]}`);
  await expect(del).toBeVisible();
  // The picture is letterboxed in the cell; the × must hug the
  // picture's top-right corner, not the cell's.
  const cellBox = await cell.boundingBox();
  const delBox = await del.boundingBox();
  expect(cellBox.x + cellBox.width - (delBox.x + delBox.width)).toBeGreaterThan(8);
  expect(Math.abs(delBox.y - cellBox.y)).toBeLessThan(12);
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${OUT}/event-picture-delete-btn.png` });

  await del.click();
  await page.getByTestId('app-dialog-confirm').click();
  await expect(del).toBeHidden();
  await expect(cell.locator('img')).toHaveCount(0);
});

test('double-click a picture opens fullscreen with the toolkit; marks persist', async ({ page }) => {
  test.setTimeout(120000);
  const { evId, rowIds, colIds } = await seed(page);
  await openEvent(page, evId);

  const cell = page.getByTestId(`event-cell-${rowIds[0]}-${colIds[2]}`);
  await cell.dblclick();
  // Replica: double-click opens the detail page; fullscreen inside it.
  await expect(page.getByTestId('event-detail')).toBeVisible();
  await page.getByTestId('event-detail-chart').dblclick();
  const lb = page.getByTestId('chart-lightbox');
  await expect(lb).toBeVisible();
  await expect(page.getByTestId('ann-toolbar')).toBeVisible();
  await expect(page.getByTestId('chart-lightbox-image')).toBeVisible();
  // Seeded marks are in the fullscreen chart too.
  await expect(page.locator('[data-testid="ann-mark"]')).toHaveCount(3);
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${OUT}/event-fullscreen-chart.png` });

  // Place a horizontal line with the toolbar tool.
  await page.getByTestId('ann-tool-line').click();
  const overlay = page.getByTestId('ann-overlay');
  const box = await overlay.boundingBox();
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.55);
  await expect(page.locator('[data-testid="ann-mark"]')).toHaveCount(4);
  await page.waitForTimeout(800);

  // Close; the new mark shows read-only on the cell and survives reload.
  await page.keyboard.press('Escape');
  await expect(lb).toBeHidden();
  await page.getByTestId('event-detail-back').click();
  await expect(page.locator('[data-testid="event-ann-mark"]')).toHaveCount(4);
  await page.waitForTimeout(1200);
  await page.reload();
  // Round 5: the open event itself survives reload.
  await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 30000 });
  await expect(page.locator('[data-testid="event-ann-mark"]')).toHaveCount(4);
});
