import { test, expect } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';
import { OUT } from './helpers/screenshots.js';

// 2027-01-01: first/last event columns delete like any other.
// Remaining columns keep their type (chart stays chart with its
// detail), headings, widths and content; lock still blocks;
// the last remaining column is protected.
test.use({ viewport: { width: 1700, height: 950 } });

async function seed(page) {
  await page.goto('/');
  await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(500);
  const png = makeChartPng(960, 540);
  const ids = await page.evaluate(async ({ pngB64 }) => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Budget Day', 'Nifty 50');
    const g = await s.getEventGrid(ev.id);
    // Pre-role shape (existing events): roles must stamp on delete.
    g.cols = g.cols.map((c, i) => { const x = { ...c, heading: ['Week', 'Open', '', '', '', '', 'Remark'][i] }; delete x.role; return x; });
    g.rows[0].cells.c1 = { t: 'text', v: 'Budget' };
    g.rows[0].cells.c7 = { t: 'text', v: 'Watch RBI' };
    await s.saveEventGrid(ev.id, g);
    const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
    await s.setEventCellImage(ev.id, 'r1', 'c2', new File([bytes], 'chart.png', { type: 'image/png' }));
    const g2 = await s.getEventGrid(ev.id);
    g2.rows[0].cells.c2 = { t: 'image', detail: { notes: '<p>Strong open</p>', tags: ['gapup'] } };
    await s.saveEventGrid(ev.id, g2);
    // Existing custom event, locked.
    const old = await s.createEvent('Old Event', 'Nifty 50');
    await s.saveEventGrid(old.id, {
      v: 1, locked: true,
      cols: [{ id: 'a', w: 111 }, { id: 'b', w: 222 }, { id: 'c', w: 333 }],
      rows: [{ id: 'x', h: 99, cells: { a: { t: 'text', v: 'keep me' }, b: { t: 'text', v: 'chart text' } } }],
    });
    return { evId: ev.id, oldId: old.id };
  }, { pngB64: png.toString('base64') });
  await page.reload();
  await expect(page.getByTestId('dataset-menu-btn')).toBeVisible({ timeout: 30000 });
  return ids;
}

async function openEvent(page, evId) {
  await page.getByTestId('dataset-menu-btn').click();
  await page.getByTestId(`menu-event-${evId}`).click();
  await expect(page.getByTestId('event-grid')).toBeVisible();
}

async function deleteColumn(page, cellTestId) {
  await page.getByTestId(cellTestId).click({ button: 'right' });
  await expect(page.getByTestId('ev-ctx-del-col')).toBeEnabled();
  await page.getByTestId('ev-ctx-del-col').click();
  await page.getByTestId('app-dialog-confirm').click();
}

const rowRoles = (page, row) => page.evaluate((r) => [...document.querySelectorAll(`[data-testid^="event-cell-${r}-"]`)]
  .map((el) => el.dataset.cellRole), row);

test('delete first/last event columns; types, detail, lock, minimum preserved', async ({ page }) => {
  test.setTimeout(240000);
  const { evId, oldId } = await seed(page);
  await openEvent(page, evId);
  await expect(page.getByTestId('event-grid')).toContainText('4 rows · 7 columns');

  // Delete FIRST column (notes, heading Week, text Budget).
  await deleteColumn(page, 'event-cell-r1-c1');
  await expect(page.getByTestId('event-grid')).toContainText('4 rows · 6 columns');
  expect(await rowRoles(page, 'r1')).toEqual(['chart', 'chart', 'chart', 'chart', 'chart', 'notes']);
  await expect(page.getByTestId('event-heading-input-c2')).toHaveValue('Open');
  await expect(page.getByTestId('event-cell-r1-c7')).toContainText('Watch RBI');
  const widths = await page.evaluate(() => [...document.querySelectorAll('[data-testid^="event-heading-c"]')]
    .map((el) => Math.round(el.getBoundingClientRect().width)));
  expect(widths).toEqual([225, 225, 225, 225, 225, 260]);
  // Former second column is still a chart: detail opens at the edge,
  // prev disabled, next steps to the next chart column.
  await page.getByTestId('event-cell-r1-c2').dblclick();
  await expect(page.getByTestId('event-detail')).toBeVisible();
  await expect(page.getByTestId('event-detail-tag-gapup')).toBeVisible();
  await expect(page.getByTestId('event-detail-prev')).toBeDisabled();
  await expect(page.getByTestId('event-detail-next')).toBeEnabled();
  await page.getByTestId('event-detail-next').click();
  await expect(page.getByTestId('event-detail-tag-gapup')).toHaveCount(0);
  await page.getByTestId('event-detail-back').click();

  // Delete LAST column (notes, heading Remark).
  await deleteColumn(page, 'event-cell-r1-c7');
  await expect(page.getByTestId('event-grid')).toContainText('4 rows · 5 columns');
  expect(await rowRoles(page, 'r1')).toEqual(['chart', 'chart', 'chart', 'chart', 'chart']);
  await page.screenshot({ path: `${OUT}/event-delete-edge-columns.png` });

  // Add column at the new left edge works (chart edge, not notes).
  await page.getByTestId('event-cell-r1-c2').click({ button: 'right' });
  await expect(page.getByTestId('ev-ctx-add-left')).toBeEnabled();
  await page.getByTestId('ev-ctx-add-left').click();
  await expect(page.getByTestId('event-grid')).toContainText('4 rows · 6 columns');
  expect(await rowRoles(page, 'r1')).toEqual(['chart', 'chart', 'chart', 'chart', 'chart', 'chart']);

  // Persistence across reload.
  await page.waitForTimeout(900);
  await page.reload();
  await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('event-grid')).toContainText('4 rows · 6 columns');
  expect(await rowRoles(page, 'r1')).toEqual(['chart', 'chart', 'chart', 'chart', 'chart', 'chart']);
  await expect(page.getByTestId('event-heading-input-c2')).toHaveValue('Open');

  // Search still finds detail tags after edge deletes.
  await page.getByTestId('search-input').fill('tag=gapup');
  await expect(page.getByTestId('event-cell-r1-c2')).toHaveAttribute('data-search-match', '1');
  await page.getByTestId('search-input').fill('');

  // Existing locked event: delete disabled while locked, enabled
  // after unlock, remaining types preserved.
  await openEvent(page, oldId);
  await expect(page.getByTestId('event-lock-btn')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('event-cell-x-a').click({ button: 'right' });
  await expect(page.getByTestId('ev-ctx-del-col')).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.getByTestId('event-lock-btn').click();
  await deleteColumn(page, 'event-cell-x-a');
  await expect(page.getByTestId('event-grid')).toContainText('1 row · 2 columns');
  expect(await rowRoles(page, 'x')).toEqual(['chart', 'notes']);
  await expect(page.getByTestId('event-cell-x-b')).toContainText('chart text');

  // Delete down to the minimum: last column protected.
  await deleteColumn(page, 'event-cell-x-c');
  await expect(page.getByTestId('event-grid')).toContainText('1 row · 1 column');
  expect(await rowRoles(page, 'x')).toEqual(['chart']);
  await page.getByTestId('event-cell-x-b').click({ button: 'right' });
  await expect(page.getByTestId('ev-ctx-del-col')).toBeDisabled();
  await expect(page.getByTestId('ev-ctx-del-col')).toHaveAttribute('title', /last column/);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(900);
  await page.reload();
  await expect(page.getByTestId('event-grid')).toContainText('1 row · 1 column');
  expect(await rowRoles(page, 'x')).toEqual(['chart']);
});
