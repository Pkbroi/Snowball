import { test, expect } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';

// Event grid editing: paste a picture into a cell, click a picture to
// select it and delete it with the ×, and delete a column / row from
// the right-click menu. Every delete asks for confirmation first.
// Each test saves a real screenshot of the running app to
// ~/workspace/your_files/ for the user to approve before any push.
test.use({ viewport: { width: 1700, height: 950 } });

import { OUT } from './helpers/screenshots.js';

async function seed(page) {
  await page.goto('/');
  // One week, so the journal is not empty after the reload below.
  await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(500);
  const png = makeChartPng(800, 450);
  const { evId } = await page.evaluate(async ({ pngB64 }) => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Budget Day 2026', 'Nifty 50');
    const g = await s.getEventGrid(ev.id);
    // Row 1: text, text, picture. Row 2: text, picture.
    g.rows[0].cells[g.cols[0].id] = { t: 'text', v: 'GDP 7.2%' };
    g.rows[0].cells[g.cols[1].id] = { t: 'text', v: '42' };
    g.rows[1].cells[g.cols[0].id] = { t: 'text', v: 'Fiscal deficit 4.4%' };
    await s.saveEventGrid(ev.id, g);
    const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
    const file = new File([bytes], 'chart.png', { type: 'image/png' });
    await s.setEventCellImage(ev.id, g.rows[0].id, g.cols[2].id, file);
    await s.setEventCellImage(ev.id, g.rows[1].id, g.cols[1].id, file);
    const g2 = await s.getEventGrid(ev.id);
    g2.rows[0].cells[g2.cols[2].id] = { t: 'image' };
    g2.rows[1].cells[g2.cols[1].id] = { t: 'image' };
    await s.saveEventGrid(ev.id, g2);
    return { evId: ev.id };
  }, { pngB64: png.toString('base64') });
  await page.waitForTimeout(1500);
  await page.reload();
  await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible({ timeout: 30000 });
  return { evId };
}

async function openEvent(page, evId) {
  await page.getByTestId('dataset-menu-btn').click();
  await expect(page.getByTestId('dataset-menu')).toBeVisible();
  await page.getByTestId(`menu-event-${evId}`).click();
  const grid = page.getByTestId('event-grid');
  await expect(grid).toBeVisible();
  await expect(page.locator('[data-testid^="event-cell-"]')).toHaveCount(28);
  return grid;
}

// Synthetic paste, same shape as tests/chart-cell-drop.spec.js: a real
// DataTransfer holding a PNG File, carried on a ClipboardEvent.
async function dispatchPaste(page, selector, b64, filename = 'chart.png') {
  await page.evaluate(async ({ selector, b64, filename }) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const file = new File([bytes], filename, { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    const el = document.querySelector(selector);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, { selector, b64, filename });
}

test.describe('Event grid editing', () => {
  test('paste a picture into a cell', async ({ page }) => {
    test.setTimeout(180000);
    const { evId } = await seed(page);
    await openEvent(page, evId);
    // Click the empty 4th cell of row 1 (opens its text editor, as a
    // real Ctrl+V would follow), then paste a picture into it.
    const cell = page.getByTestId('event-cell-r1-c4');
    await cell.click();
    await dispatchPaste(page, '[data-testid="event-cell-r1-c4"]', makeChartPng(800, 450).toString('base64'));
    await expect(cell.locator('img')).toBeVisible();
    // The pasted picture is selected, with its delete button.
    await expect(page.getByTestId('event-cell-del-img-r1-c4')).toBeVisible();
    await page.screenshot({ path: `${OUT}/events-paste-picture.png` });
    // It persists: the Blob is in IndexedDB after a reload.
    await page.waitForTimeout(800);
    await page.reload();
    const blob = await page.evaluate(async ({ evId }) => {
      const s = await import('/src/data/storage.js');
      return (await s.getEventCellBlob(evId, 'r1', 'c4')) != null;
    }, { evId });
    expect(blob).toBe(true);
  });

  test('click a picture to select it, then delete it with the ×', async ({ page }) => {
    test.setTimeout(180000);
    const { evId } = await seed(page);
    await openEvent(page, evId);
    const cell = page.getByTestId('event-cell-r1-c3');
    await expect(cell.locator('img')).toBeVisible();
    // No delete button before the click.
    await expect(page.getByTestId('event-cell-del-img-r1-c3')).toHaveCount(0);
    await cell.click();
    await expect(page.getByTestId('event-cell-del-img-r1-c3')).toBeVisible();
    await page.screenshot({ path: `${OUT}/events-picture-selected.png` });
    // Dismissing the confirmation keeps the picture. The dialog is
    // armed before the click: Playwright's click() blocks on an open
    // native dialog, so the handler must already be listening.
    await page.getByTestId('event-cell-del-img-r1-c3').click();
    await page.getByTestId('app-dialog-cancel').click();
    await expect(cell.locator('img')).toBeVisible();
    // Accepting deletes it: the cell is empty and the Blob is gone.
    // (The accept already happened in the armed handler above.)
    await page.getByTestId('event-cell-del-img-r1-c3').click();
    await page.getByTestId('app-dialog-confirm').click();
    await expect(cell.locator('img')).toHaveCount(0);
    await page.waitForTimeout(800);
    const blob = await page.evaluate(async ({ evId }) => {
      const s = await import('/src/data/storage.js');
      return (await s.getEventCellBlob(evId, 'r1', 'c3')) != null;
    }, { evId });
    expect(blob).toBe(false);
  });

  test('right-click menu deletes a column (asks first)', async ({ page }) => {
    test.setTimeout(180000);
    const { evId } = await seed(page);
    const grid = await openEvent(page, evId);
    await expect(grid).toContainText('4 rows · 7 columns');
    await page.getByTestId('event-cell-r1-c2').click({ button: 'right' });
    const menu = page.getByTestId('ev-ctx-menu');
    await expect(menu).toBeVisible();
    await expect(menu).toContainText('Add column left');
    await expect(menu).toContainText('Add column right');
    await expect(menu).toContainText('Delete column');
    await expect(menu).toContainText('Delete row');
    await page.screenshot({ path: `${OUT}/events-context-menu.png` });
    // Dismissing the confirmation keeps the column. The dialog is
    // armed before the click: Playwright's click() blocks on an open
    // native dialog, so the handler must already be listening.
    await page.getByTestId('ev-ctx-del-col').click();
    await page.getByTestId('app-dialog-cancel').click();
    await expect(grid).toContainText('4 rows · 7 columns');
    // Dismissing leaves the menu open, and the open menu covers the
    // cell — Escape closes it before right-clicking again.
    await page.keyboard.press('Escape');
    // Accepting deletes column c2: '42' goes, the row-2 picture in
    // that column goes with it (Blob gone), the row-1 picture survives.
    // (The accept already happened in the armed handler above.)
    await page.getByTestId('event-cell-r1-c2').click({ button: 'right' });
    await expect(page.getByTestId('ev-ctx-menu')).toBeVisible();
    await page.getByTestId('ev-ctx-del-col').click();
    await page.getByTestId('app-dialog-confirm').click();
    await expect(grid).toContainText('4 rows · 6 columns');
    await expect(grid).not.toContainText('42');
    await expect(grid).toContainText('GDP 7.2%');
    await expect(page.getByTestId('event-cell-r1-c3').locator('img')).toBeVisible();
    const gone = await page.evaluate(async ({ evId }) => {
      const s = await import('/src/data/storage.js');
      return (await s.getEventCellBlob(evId, 'r2', 'c2')) == null;
    }, { evId });
    expect(gone).toBe(true);
    await page.screenshot({ path: `${OUT}/events-delete-column.png` });
  });

  test('right-click menu deletes a row (asks first)', async ({ page }) => {
    test.setTimeout(180000);
    const { evId } = await seed(page);
    const grid = await openEvent(page, evId);
    await expect(grid).toContainText('4 rows · 7 columns');
    await page.getByTestId('event-cell-r2-c1').click({ button: 'right' });
    await expect(page.getByTestId('ev-ctx-menu')).toBeVisible();
    // Dismissing the confirmation keeps the row. The dialog is armed
    // before the click: Playwright's click() blocks on an open native
    // dialog, so the handler must already be listening.
    await page.getByTestId('ev-ctx-del-row').click();
    await page.getByTestId('app-dialog-cancel').click();
    await expect(grid).toContainText('4 rows · 7 columns');
    // Dismissing leaves the menu open, and the open menu covers the
    // cell — Escape closes it before right-clicking again.
    await page.keyboard.press('Escape');
    // Accepting deletes row 2: its text and its picture go with it.
    // (The accept already happened in the armed handler above.)
    await page.getByTestId('event-cell-r2-c1').click({ button: 'right' });
    await expect(page.getByTestId('ev-ctx-menu')).toBeVisible();
    await page.getByTestId('ev-ctx-del-row').click();
    await page.getByTestId('app-dialog-confirm').click();
    await expect(grid).toContainText('3 rows · 7 columns');
    await expect(grid).not.toContainText('Fiscal deficit 4.4%');
    await expect(grid).toContainText('GDP 7.2%');
    const gone = await page.evaluate(async ({ evId }) => {
      const s = await import('/src/data/storage.js');
      return (await s.getEventCellBlob(evId, 'r2', 'c2')) == null;
    }, { evId });
    expect(gone).toBe(true);
  });
});
