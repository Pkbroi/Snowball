import { test, expect } from '@playwright/test';
import { expectYear, yearOptionLabels } from './helpers/datasets.js';
import { makeChartPng } from './helpers/chart-png.js';

// Events preview: the header dataset button's dropdown, split into
// Indices and Events, the New event form, and the freeform event
// grid (7-column rows, plain boxes, right-click add-column,
// drag-to-resize, text + picture cells). No sidebar takes margin
// space: the list lives in the button's dropdown. Each test saves a
// real screenshot of the running app to ~/workspace/your_files/ for
// the user to approve before any push.
test.use({ viewport: { width: 1700, height: 950 } });

import { OUT } from './helpers/screenshots.js';

async function seed(page) {
  await page.goto('/');
  // Two years so the menu shows years under the index.
  await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(500);
  await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    await s.createDataset('Nifty 50', 2025);
    await s.switchDataset('nifty-50_2025');
  });
  await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(500);
  // One event with text cells and a picture cell, first column widened.
  const png = makeChartPng(800, 450);
  const { evId, pngSize } = await page.evaluate(async ({ pngB64 }) => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Budget Day 2026', 'Nifty 50');
    const g = await s.getEventGrid(ev.id);
    g.cols[0].w = 320;
    g.rows[0].cells[g.cols[0].id] = { t: 'text', v: 'GDP 7.2%' };
    g.rows[0].cells[g.cols[1].id] = { t: 'text', v: '42' };
    g.rows[1].cells[g.cols[0].id] = { t: 'text', v: 'Fiscal deficit 4.4%' };
    await s.saveEventGrid(ev.id, g);
    const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
    const file = new File([bytes], 'chart.png', { type: 'image/png' });
    await s.setEventCellImage(ev.id, g.rows[0].id, g.cols[2].id, file);
    const g2 = await s.getEventGrid(ev.id);
    g2.rows[0].cells[g2.cols[2].id] = { t: 'image' };
    await s.saveEventGrid(ev.id, g2);
    await s.switchDataset('nifty-50_2026');
    return { evId: ev.id, pngSize: bytes.length };
  }, { pngB64: png.toString('base64') });
  await page.waitForTimeout(1500);
  await page.reload();
  await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible({ timeout: 30000 });
  return { evId, pngSize };
}

async function openMenu(page) {
  await page.getByTestId('dataset-menu-btn').click();
  await expect(page.getByTestId('dataset-menu')).toBeVisible();
}

async function openEvent(page, evId) {
  await openMenu(page);
  await page.getByTestId(`menu-event-${evId}`).click();
  const grid = page.getByTestId('event-grid');
  await expect(grid).toBeVisible();
  await expect(page.locator('[data-testid^="event-cell-"]')).toHaveCount(28);
  return grid;
}

test.describe('Events preview', () => {
  test('dataset button dropdown splits the list into Indices and Events', async ({ page }) => {
    test.setTimeout(180000);
    await seed(page);
    // The header shows the current index on the button, no sidebar.
    await expect(page.getByTestId('dataset-menu-btn-label')).toHaveText('Nifty 50');
    await expectYear(page, '2026');
    await expect(page.getByTestId('sidebar')).toHaveCount(0);
    await openMenu(page);
    const menu = page.getByTestId('dataset-menu');
    await expect(menu).toContainText('INDICES');
    await expect(menu).toContainText('Nifty 50');
    // Flat list only: no per-index expansion — no year rows, no All,
    // no Evaluations in the menu. Years live in the year pill, the
    // mode in the Charts/Evaluation toggle. (The event name "Budget
    // Day 2026" contains a year, so check the removed row testids,
    // not the menu text.)
    await expect(page.locator('[data-testid^="menu-year-"]')).toHaveCount(0);
    await expect(page.locator('[data-testid^="menu-all-"]')).toHaveCount(0);
    await expect(page.locator('[data-testid^="menu-eval-"]')).toHaveCount(0);
    await expect(menu).not.toContainText('All');
    await expect(menu).not.toContainText('Evaluations');
    await expect(menu).toContainText('New index');
    await expect(menu).toContainText('EVENTS');
    await expect(menu).toContainText('Budget Day 2026');
    await expect(menu).toContainText('New event');
    // The year pill still carries the years and All — custom glass
    // menu since 2027-01-02 (native select popup turned white on
    // hover in Electron). Opening it closes the dataset menu
    // (outside press), so check the current-row mark first.
    await expect(page.getByTestId('menu-index-nifty-50')).toHaveAttribute('aria-current', 'true');
    const yearLabels = await yearOptionLabels(page);
    expect(yearLabels).toContain('All');
    expect(yearLabels).toContain('2025');
    await page.screenshot({ path: `${OUT}/events-menu.png` });
  });

  test('New event form asks for the event name, then the index name', async ({ page }) => {
    test.setTimeout(180000);
    await seed(page);
    await openMenu(page);
    await page.getByTestId('menu-new-event').click();
    await expect(page.getByTestId('new-event-name-input')).toBeVisible();
    await page.getByTestId('new-event-name-input').fill('RBI Policy');
    await page.getByTestId('new-event-index-input').fill('Nifty 50');
    await page.screenshot({ path: `${OUT}/events-new-form.png` });
    await page.getByTestId('new-event-save-btn').click();
    const grid = page.getByTestId('event-grid');
    await expect(grid).toBeVisible();
    await expect(grid).toContainText('RBI Policy');
    await expect(grid).toContainText('4 rows · 7 columns');
    await expect(page.locator('[data-testid^="event-cell-"]')).toHaveCount(28);
    // The top bar in event mode has no year pill and no Charts/Evaluation toggle.
    await expect(page.getByTestId('dataset-year-select')).toHaveCount(0);
    await expect(page.getByTestId('view-mode-toggle')).toHaveCount(0);
    // The rest of the buttons are still there, and the dataset button
    // now shows the open event's name.
    await expect(page.getByTestId('dataset-menu-btn-label')).toHaveText('RBI Policy');
    await expect(page.getByTestId('search-input')).toBeVisible();
    await expect(page.getByTestId('add-week-btn')).toBeVisible();
    await expect(page.getByTestId('settings-btn')).toBeVisible();
  });

  test('event grid: text and picture cells, drag-to-resize, right-click add column', async ({ page }) => {
    test.setTimeout(180000);
    const { evId, pngSize } = await seed(page);
    const grid = await openEvent(page, evId);
    await expect(grid).toContainText('Budget Day 2026');
    await expect(grid).toContainText('Nifty 50');
    await expect(grid).toContainText('GDP 7.2%');
    await expect(grid).toContainText('Fiscal deficit 4.4%');
    // The picture cell shows its stored image, byte for byte.
    await expect(page.locator('[data-testid^="event-cell-"] img').first()).toBeVisible({ timeout: 15000 });
    const storedSize = await page.evaluate(async ({ evId }) => {
      const s = await import('/src/data/storage.js');
      const g = await s.getEventGrid(evId);
      const blob = await s.getEventCellBlob(evId, g.rows[0].id, g.cols[2].id);
      return blob ? blob.size : -1;
    }, { evId });
    expect(storedSize).toBe(pngSize);
    // Drag the first column's right edge 100px wider.
    const firstCell = page.locator('[data-testid^="event-cell-"]').first();
    const box = await firstCell.boundingBox();
    await page.mouse.move(box.x + box.width - 2, box.y + 30);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width + 98, box.y + 30, { steps: 5 });
    await page.mouse.up();
    const grown = await firstCell.boundingBox();
    expect(grown.width).toBeGreaterThan(400);
    // Right-click a cell: add a column to its left or right.
    await page.locator('[data-testid^="event-cell-"]').first().click({ button: 'right' });
    const menu = page.getByTestId('ev-ctx-menu');
    await expect(menu).toBeVisible();
    await expect(menu).toContainText('Add column left');
    await expect(menu).toContainText('Add column right');
    await page.screenshot({ path: `${OUT}/events-grid.png` });
  });

  test('adding a column and a row, and typing into a cell', async ({ page }) => {
    test.setTimeout(180000);
    const { evId } = await seed(page);
    await openEvent(page, evId);
    // Type into a cell: click, type, blur commits it.
    const cell = page.locator('[data-testid^="event-cell-"]').first();
    await cell.click();
    const input = page.locator('[data-testid^="event-cell-input-"]').first();
    await expect(input).toBeVisible();
    await input.fill('GDP 7.4%');
    await input.blur();
    await expect(page.getByTestId('event-grid')).toContainText('GDP 7.4%');
    // Right-click → Add column right: 7 columns become 8.
    await cell.click({ button: 'right' });
    await page.getByTestId('ev-ctx-add-right').click();
    await expect(page.locator('[data-testid^="event-cell-"]')).toHaveCount(32);
    await expect(page.getByTestId('event-grid')).toContainText('4 rows · 8 columns');
    // The header + adds a row: 4 rows become 5.
    await page.getByTestId('add-week-btn').click();
    await expect(page.locator('[data-testid^="event-cell-"]')).toHaveCount(40);
    await expect(page.getByTestId('event-grid')).toContainText('5 rows · 8 columns');
    await page.screenshot({ path: `${OUT}/events-grid-column-added.png` });
  });

  test('creating a new index while an event is open leaves event mode', async ({ page }) => {
    test.setTimeout(180000);
    const { evId } = await seed(page);
    await openEvent(page, evId);
    await openMenu(page);
    await page.getByTestId('menu-new-index').click();
    await page.getByTestId('add-dataset-index-input').fill('Bank Nifty');
    await page.getByTestId('add-dataset-year-input').fill('2026');
    await page.getByTestId('add-dataset-submit').click();
    // The new index opens as a journal, not inside the event grid.
    await expect(page.getByTestId('event-grid')).toHaveCount(0);
    await expect(page.getByTestId('dataset-menu-btn-label')).toHaveText('Bank Nifty');
    await expectYear(page, '2026');
  });
});
