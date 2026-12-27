import { test, expect } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';

// Round 22 data safety (scan 2026-12-27): A-M1/B5 delete-picture
// rollback with detail, A-M3/B4 legacy text preserved on detail
// edit, A-M4 unknown cell fields preserved by cell handlers,
// A-L1 tag rename merge, A-L2 sanitize warning honesty, B6
// event-detail notes image pipeline.

test.use({ viewport: { width: 1700, height: 950 } });

async function seedBase(page) {
  await page.goto('/');
  await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(500);
}

async function openEvent(page, evId) {
  await page.getByTestId('dataset-menu-btn').click();
  await expect(page.getByTestId('dataset-menu')).toBeVisible();
  await page.getByTestId(`menu-event-${evId}`).click();
  await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 30000 });
}

async function storedGrid(page, evId) {
  return page.evaluate(async (id) => {
    const s = await import('/src/data/storage.js');
    return s.getEventGrid(id);
  }, evId);
}

test('legacy text chart cell survives detail notes/tags; tag rename merges; notes image inlines', async ({ page }) => {
  test.setTimeout(180000);
  await seedBase(page);
  const evId = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Legacy Event', 'Nifty 50');
    const g = await s.getEventGrid(ev.id);
    g.rows[0].cells.c2 = {
      t: 'text', v: 'legacy chart text', futureCell: { keep: 7 },
      detail: { notes: '', tags: ['gapup', 'loss'] },
    };
    await s.saveEventGrid(ev.id, g);
    return ev.id;
  });
  await page.reload();
  await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible({ timeout: 30000 });
  await openEvent(page, evId);
  await expect(page.getByTestId('event-cell-r1-c2')).toContainText('legacy chart text');
  await page.getByTestId('event-cell-r1-c2').dblclick();
  await expect(page.getByTestId('event-detail')).toBeVisible();
  await expect(page.getByTestId('event-detail-chart')).toContainText('legacy chart text');
  await expect(page.getByTestId('event-detail-tag-gapup')).toBeVisible();
  await expect(page.getByTestId('event-detail-tag-loss')).toBeVisible();

  // Rename gapup -> LOSS merges into the existing tag (A-L1).
  await page.getByTestId('event-detail-tag-gapup').click({ button: 'right' });
  const edit = page.getByTestId('event-detail-tag-edit');
  await expect(edit).toBeVisible();
  await edit.fill('LOSS');
  await edit.press('Enter');
  await expect(page.getByTestId('event-detail-tag-gapup')).toHaveCount(0);
  await expect(page.getByTestId('event-detail-tag-loss')).toBeVisible();
  await expect(page.locator('span[data-testid^="event-detail-tag-"]')).toHaveCount(1);

  // Type detail notes: legacy text must not be destroyed (A-M3).
  const editor = page.locator('[data-testid="event-detail-notes"] .ql-editor');
  await editor.click();
  await editor.pressSequentially('Detail note typed over legacy text.');
  await page.waitForTimeout(900);

  // Drop an image file on the notes (B6): stored as data:, never blob:.
  const png = makeChartPng(400, 225);
  await page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const file = new File([bytes], 'note.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    document.querySelector('[data-testid="event-detail-notes"]')
      .dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, png.toString('base64'));
  await expect(editor.locator('img')).toHaveCount(1, { timeout: 15000 });
  await page.waitForTimeout(900);
  await page.getByTestId('event-detail-back').click();
  await expect(page.getByTestId('event-cell-r1-c2')).toContainText('legacy chart text');

  const grid = await storedGrid(page, evId);
  const cell = grid.rows[0].cells.c2;
  expect(cell.t).toBe('text');
  expect(cell.v).toBe('legacy chart text');
  expect(cell.futureCell).toEqual({ keep: 7 });
  expect(cell.detail.tags).toEqual(['loss']);
  expect(cell.detail.notes.replace(/&nbsp;/g, ' ')).toContain('Detail note typed');
  expect(cell.detail.notes).toContain('data:image/png');
  expect(cell.detail.notes).not.toContain('blob:');

  // Reload: text, tag, notes image all still there.
  await page.reload();
  await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 30000 });
  await page.getByTestId('event-cell-r1-c2').dblclick();
  await expect(page.getByTestId('event-detail-chart')).toContainText('legacy chart text');
  await expect(page.locator('[data-testid="event-detail-notes"] .ql-editor img')).toHaveCount(1, { timeout: 15000 });
});

test('delete-picture failure with detail rolls back: picture kept in UI and storage', async ({ page }) => {
  test.setTimeout(180000);
  await page.addInitScript(() => {
    const origPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      if (window.__failEventSaves && typeof key === 'string' && key.startsWith('sb_ev_')
        && !key.includes('__img_') && !key.includes('__thumb_')) {
        throw new Error('simulated IndexedDB failure');
      }
      return origPut.call(this, value, key);
    };
  });
  await seedBase(page);
  const png = makeChartPng(800, 450);
  const evId = await page.evaluate(async (b64) => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Rollback Event', 'Nifty 50');
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    await s.setEventCellImage(ev.id, 'r1', 'c2', new File([bytes], 'chart.png', { type: 'image/png' }));
    const g = await s.getEventGrid(ev.id);
    g.rows[0].cells.c2 = {
      t: 'image', futureCell: 'keep-me',
      detail: { notes: '<p>keep notes</p>', tags: ['gapup'] },
    };
    await s.saveEventGrid(ev.id, g);
    return ev.id;
  }, png.toString('base64'));
  await page.reload();
  await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible({ timeout: 30000 });
  await openEvent(page, evId);
  const cell = page.getByTestId('event-cell-r1-c2');
  await expect(cell.locator('img')).toBeVisible({ timeout: 15000 });
  await cell.click();
  await expect(page.getByTestId('event-cell-del-img-r1-c2')).toBeVisible();

  await page.evaluate(() => { window.__failEventSaves = true; });
  const dialogs = [];
  page.on('dialog', async (d) => { dialogs.push(d.message()); await d.accept(); });
  await page.getByTestId('event-cell-del-img-r1-c2').click();
  await expect.poll(() => dialogs.join(' '), { timeout: 15000 }).toMatch(/It has been kept/);
  // Picture restored in the UI despite the detail placeholder (A-M1).
  await expect(cell.locator('img')).toBeVisible();

  // Saves work again; a heading edit flushes the restored grid.
  await page.evaluate(() => { window.__failEventSaves = false; });
  await page.getByTestId('event-heading-input-c2').fill('Open');
  await page.getByTestId('event-heading-input-c2').blur();
  await page.waitForTimeout(1000);
  const grid = await storedGrid(page, evId);
  expect(grid.rows[0].cells.c2.t).toBe('image');
  expect(grid.rows[0].cells.c2.empty).toBeUndefined();
  expect(grid.rows[0].cells.c2.futureCell).toBe('keep-me');
  expect(grid.rows[0].cells.c2.detail.tags).toEqual(['gapup']);

  await page.reload();
  await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('event-cell-r1-c2').locator('img')).toBeVisible({ timeout: 15000 });
});

test('unknown cell fields survive replace / annotation / text-clear; damaged detail warns on load', async ({ page }) => {
  test.setTimeout(180000);
  await seedBase(page);
  const png = makeChartPng(800, 450);
  const { evId, damagedId } = await page.evaluate(async (b64) => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Fields Event', 'Nifty 50');
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    await s.setEventCellImage(ev.id, 'r1', 'c3', new File([bytes], 'chart.png', { type: 'image/png' }));
    const g = await s.getEventGrid(ev.id);
    g.rows[0].cells.c1 = { t: 'text', v: 'clear me', futureCell: 1, detail: { notes: '<p>n</p>', tags: ['x'] } };
    g.rows[0].cells.c3 = {
      t: 'image', futureCell: { deep: [1] },
      ann: [{ id: 'old', type: 'line', x: 50, y: 50 }],
      detail: { notes: '', tags: ['gapup'] },
    };
    await s.saveEventGrid(ev.id, g);
    const damaged = await s.createEvent('Damaged Event', 'Nifty 50');
    const dg = await s.getEventGrid(damaged.id);
    dg.rows[0].cells.c2 = { t: 'image', empty: 'yes', detail: 'damaged-string' };
    await s.saveEventGrid(damaged.id, dg);
    return { evId: ev.id, damagedId: damaged.id };
  }, png.toString('base64'));
  await page.reload();
  await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible({ timeout: 30000 });
  await openEvent(page, evId);

  // Text-clear keeps detail + unknown fields (A-M4).
  await page.getByTestId('event-cell-r1-c1').click();
  const input = page.getByTestId('event-cell-input-r1-c1');
  await input.fill('');
  await input.blur();
  await page.waitForTimeout(800);
  let grid = await storedGrid(page, evId);
  expect(grid.rows[0].cells.c1).toMatchObject({
    t: 'text', v: '', futureCell: 1, detail: { tags: ['x'] },
  });

  // Replace picture keeps detail + unknown fields, clears marks.
  const cell = page.getByTestId('event-cell-r1-c3');
  await expect(cell.locator('img')).toBeVisible({ timeout: 15000 });
  await cell.click();
  await page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const file = new File([bytes], 'new.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    document.querySelector('[data-testid="event-cell-r1-c3"]')
      .dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, makeChartPng(640, 360).toString('base64'));
  await page.waitForTimeout(1200);
  grid = await storedGrid(page, evId);
  expect(grid.rows[0].cells.c3.futureCell).toEqual({ deep: [1] });
  expect(grid.rows[0].cells.c3.detail.tags).toEqual(['gapup']);
  expect(grid.rows[0].cells.c3.ann).toBeUndefined();

  // Annotation save keeps unknown fields + detail.
  await cell.dblclick();
  await expect(page.getByTestId('event-detail')).toBeVisible();
  await page.getByTestId('event-detail-chart').dblclick();
  await expect(page.getByTestId('chart-lightbox')).toBeVisible({ timeout: 15000 });
  await page.getByTestId('ann-tool-line').click();
  const box = await page.getByTestId('chart-lightbox').boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(800);
  await page.keyboard.press('Escape');
  await page.getByTestId('event-detail-back').click();
  await page.waitForTimeout(800);
  grid = await storedGrid(page, evId);
  expect(grid.rows[0].cells.c3.futureCell).toEqual({ deep: [1] });
  expect(grid.rows[0].cells.c3.detail.tags).toEqual(['gapup']);
  expect(grid.rows[0].cells.c3.ann?.length).toBeGreaterThan(0);

  // Damaged detail/empty warns on load instead of vanishing silently (A-L2).
  const dialogs = [];
  page.on('dialog', async (d) => { dialogs.push(d.message()); await d.accept(); });
  await openEvent(page, damagedId);
  await expect.poll(() => dialogs.join(' '), { timeout: 15000 }).toMatch(/damaged detail|empty flag/);
  await expect(page.getByTestId('event-grid')).toBeVisible();
});
