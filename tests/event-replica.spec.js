import { test, expect } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';
import { OUT } from './helpers/screenshots.js';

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
    g.rows[0].cells.c1 = { t: 'text', v: 'Budget' };
    g.rows[0].cells.c7 = { t: 'text', v: 'Watch RBI' };
    await s.saveEventGrid(ev.id, g);
    const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
    await s.setEventCellImage(ev.id, 'r1', 'c2', new File([bytes], 'chart.png', { type: 'image/png' }));
    const g2 = await s.getEventGrid(ev.id);
    g2.rows[0].cells.c2 = { t: 'image' };
    await s.saveEventGrid(ev.id, g2);
    // Existing event: custom counts/sizes/lock/content, restyle-only.
    const old = await s.createEvent('Old Event', 'Nifty 50');
    await s.saveEventGrid(old.id, {
      v: 1, locked: true,
      cols: [{ id: 'a', w: 111 }, { id: 'b', w: 222 }, { id: 'c', w: 333 }],
      rows: [{ id: 'x', h: 99, cells: { a: { t: 'text', v: 'keep me' } } }],
    });
    return { evId: ev.id, oldId: old.id };
  }, { pngB64: png.toString('base64') });
  await page.reload();
  await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible({ timeout: 30000 });
  return ids;
}

async function openEvent(page, evId) {
  await page.getByTestId('dataset-menu-btn').click();
  await page.getByTestId(`menu-event-${evId}`).click();
  await expect(page.getByTestId('event-grid')).toBeVisible();
}

test('events replica: headings, notes, chart detail, roles, carryover', async ({ page }) => {
  test.setTimeout(180000);
  const { evId, oldId } = await seed(page);
  await openEvent(page, evId);
  await expect(page.getByTestId('event-grid')).toContainText('4 rows · 7 columns');
  await expect(page.locator('[data-testid^="event-cell-r"]')).toHaveCount(28);
  await expect(page.getByTestId('event-cell-r1-c1')).toHaveAttribute('data-cell-role', 'notes');
  await expect(page.getByTestId('event-cell-r1-c2')).toHaveAttribute('data-cell-role', 'chart');
  await expect(page.getByTestId('event-cell-r1-c7')).toHaveAttribute('data-cell-role', 'notes');
  const widths = await page.evaluate(() => [...document.querySelectorAll('[data-testid^="event-heading-c"]')]
    .map((el) => Math.round(el.getBoundingClientRect().width)));
  expect(widths).toEqual([80, 225, 225, 225, 225, 225, 260]);

  // Headings start empty, editable, saved.
  await expect(page.getByTestId('event-heading-input-c2')).toHaveValue('');
  await page.getByTestId('event-heading-input-c1').fill('Week');
  await page.getByTestId('event-heading-input-c2').fill('Open');
  await page.getByTestId('event-heading-input-c2').blur();
  await page.waitForTimeout(800);

  // Notes columns typed-text editing.
  await page.getByTestId('event-cell-r2-c7').click();
  await page.getByTestId('event-cell-input-r2-c7').fill('Second remark');
  await page.getByTestId('event-cell-input-r2-c7').blur();
  await expect(page.getByTestId('event-cell-r2-c7')).toContainText('Second remark');
  await page.screenshot({ path: `${OUT}/event-replica-wide.png` });

  // Double-click chart cell -> detail page; tags + notes persist.
  await page.getByTestId('event-cell-r1-c2').dblclick();
  await expect(page.getByTestId('event-detail')).toBeVisible();
  await expect(page.getByTestId('event-detail-title')).toContainText('Open');
  await page.getByTestId('event-detail-tag-add').fill('gapup');
  await page.getByTestId('event-detail-tag-add').press('Enter');
  await expect(page.getByTestId('event-detail-tag-gapup')).toBeVisible();
  const editor = page.locator('[data-testid="event-detail-notes"] .ql-editor');
  await editor.click();
  await editor.pressSequentially('Strong open, watch follow-through.');
  await page.waitForTimeout(900);
  await page.screenshot({ path: `${OUT}/event-replica-detail.png` });
  // Fullscreen inside detail.
  await page.getByTestId('event-detail-chart').dblclick();
  await expect(page.getByTestId('chart-lightbox')).toBeVisible({ timeout: 15000 });
  await page.keyboard.press('Escape');
  await page.getByTestId('event-detail-back').click();
  await expect(page.getByTestId('event-heading-row')).toBeVisible();

  // Reload: heading/detail/notes survived.
  await page.reload();
  await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('event-heading-input-c2')).toHaveValue('Open');
  await page.getByTestId('event-cell-r1-c2').dblclick();
  await expect(page.getByTestId('event-detail-tag-gapup')).toBeVisible();
  await expect(page.locator('[data-testid="event-detail-notes"] .ql-editor')).toContainText('Strong open');
  await page.getByTestId('event-detail-back').click();

  // Add column from first column lands in the middle; first/last
  // delete enabled (2027-01-01). Round 23 B10: "add left" of the first column is
  // disabled (it inserted on the right of the label); add-right
  // is the accurate side.
  await page.getByTestId('event-cell-r1-c1').click({ button: 'right' });
  await expect(page.getByTestId('ev-ctx-del-col')).toBeEnabled();
  await expect(page.getByTestId('ev-ctx-add-left')).toBeDisabled();
  await page.getByTestId('ev-ctx-add-right').click();
  await expect(page.getByTestId('event-grid')).toContainText('4 rows · 8 columns');
  const roles = await page.evaluate(() => [...document.querySelectorAll('[data-testid^="event-cell-r1-"]')]
    .map((el) => el.dataset.cellRole));
  expect(roles).toEqual(['notes', 'chart', 'chart', 'chart', 'chart', 'chart', 'chart', 'notes']);

  // Narrow screenshot.
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT}/event-replica-narrow.png` });

  // Existing event carryover: counts/sizes/lock/content untouched.
  await openEvent(page, oldId);
  await expect(page.getByTestId('event-grid')).toContainText('1 row · 3 columns');
  await expect(page.getByTestId('event-cell-x-a')).toContainText('keep me');
  await expect(page.getByTestId('event-lock-btn')).toHaveAttribute('aria-pressed', 'true');
  const oldWidths = await page.evaluate(() => [...document.querySelectorAll('[data-testid^="event-heading-"]')]
    .filter((el) => !el.dataset.testid.includes('input') && el.dataset.testid !== 'event-heading-row')
    .map((el) => Math.round(el.getBoundingClientRect().width)));
  expect(oldWidths).toEqual([111, 222, 333]);
});
