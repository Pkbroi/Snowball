import { test, expect } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';

// Round 26 DATA SAFETY (scan 2027-01-01): A1 slug-variant index
// split at rollover, A2 duplicate event create, B-M3 rename
// close/reopen race, B-M4 event-detail notes drop landing in the
// wrong cell, B-M5 heading commit after column delete.
test.use({ viewport: { width: 1700, height: 950 } });

async function seedBase(page) {
  await page.goto('/');
  await expect(page.getByTestId('dataset-menu-btn')).toBeVisible({ timeout: 30000 });
  await page.getByTestId('add-week-btn').click();
  await expect(page.locator('div[data-testid^="week-row-week-custom-"]')).toHaveCount(1);
  await page.waitForTimeout(800);
}

async function openEvent(page, evId) {
  await page.getByTestId('dataset-menu-btn').click();
  await expect(page.getByTestId('dataset-menu')).toBeVisible();
  await page.getByTestId(`menu-event-${evId}`).click();
  await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 30000 });
}

test('A1 variant index name adds the year under the canonical index; A2 duplicate event refused', async ({ page }) => {
  test.setTimeout(180000);
  await seedBase(page);
  const evId = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Budget Day', 'Nifty 50');
    return ev.id;
  });
  await page.reload();
  await expect(page.getByTestId('dataset-menu-btn-label')).toHaveText('Nifty 50');

  // A2: creating a second "budget day" is refused in the modal.
  await page.getByTestId('dataset-menu-btn').click();
  await page.getByTestId('menu-new-event').click();
  await page.getByTestId('new-event-name-input').fill('budget day');
  await page.getByTestId('new-event-index-input').fill('Nifty 50');
  await page.getByTestId('new-event-save-btn').click();
  await expect(page.getByTestId('new-event-error')).toContainText('already exists');
  await page.keyboard.press('Escape');

  // A1: "nifty 50" + 2027 is the same index's new year, not a
  // second index holding only 2027.
  await page.getByTestId('dataset-menu-btn').click();
  await page.getByTestId('menu-new-index').click();
  await page.getByTestId('add-dataset-index-input').fill('nifty 50');
  await page.getByTestId('add-dataset-year-input').fill('2027');
  await page.getByTestId('add-dataset-submit').click();
  await expect(page.getByTestId('dataset-menu-btn-label')).toHaveText('Nifty 50');
  await expect(page.getByTestId('dataset-year-select')).toHaveValue('2027');
  await page.getByTestId('dataset-menu-btn').click();
  await expect(page.locator('[data-testid^="menu-index-"]')).toHaveCount(1);
  await expect(page.getByTestId(`menu-event-${evId}`)).toBeVisible();
  await page.keyboard.press('Escape');
  // 2026 history is one year-pill step away, week intact.
  await page.getByTestId('dataset-year-select').selectOption('2026');
  await expect(page.locator('div[data-testid^="week-row-week-custom-"]')).toHaveCount(1);
});

test('B-M3 rename completion does not clear a second editor opened mid-save', async ({ page }) => {
  test.setTimeout(180000);
  // Delay the sb_datasets put's transaction ~2.5s (keep-alive gets)
  // so the first rename is genuinely in flight while we reopen.
  await page.addInitScript(() => {
    const origPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      const req = origPut.call(this, value, key);
      if (window.__delayDatasetsPut && key === 'sb_datasets') {
        window.__delayDatasetsPut = false;
        const store = this;
        const until = Date.now() + 2500;
        const keep = () => {
          if (Date.now() < until) {
            const g = store.get(key);
            g.onsuccess = keep;
          }
        };
        req.onsuccess = keep;
      }
      return req;
    };
  });
  await seedBase(page);
  const evId = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    await s.createDataset('Bank Nifty', 2026);
    const ev = await s.createEvent('Budget Day', 'Nifty 50');
    return ev.id;
  });
  await page.reload();
  await expect(page.getByTestId('dataset-menu-btn-label')).toHaveText('Nifty 50');

  await page.evaluate(() => { window.__delayDatasetsPut = true; });
  await page.getByTestId('dataset-menu-btn').click();
  await page.getByTestId('menu-index-nifty-50').click({ button: 'right' });
  await page.getByTestId('dataset-row-edit-btn').click();
  await page.getByTestId('menu-rename-index-input').fill('Nifty Fifty');
  await page.keyboard.press('Enter'); // save starts, IDB write delayed

  // Close and reopen mid-save; start a second rename and type.
  await page.mouse.click(60, 500);
  await expect(page.getByTestId('dataset-menu')).toHaveCount(0);
  await page.getByTestId('dataset-menu-btn').click();
  await expect(page.getByTestId('dataset-menu')).toBeVisible();
  await page.getByTestId(`menu-event-${evId}`).click({ button: 'right' });
  await page.getByTestId('dataset-row-edit-btn').click();
  await page.getByTestId('menu-rename-event-input').fill('Union Budget');

  // First save lands during this wait: it must not clear the
  // second editor, steal its draft, or drop an error into it.
  await page.waitForTimeout(4000);
  await expect(page.getByTestId('menu-rename-event-input')).toBeVisible();
  await expect(page.getByTestId('menu-rename-event-input')).toHaveValue('Union Budget');
  await expect(page.getByTestId('menu-rename-event-error')).toHaveCount(0);

  await page.keyboard.press('Enter');
  await expect(page.getByTestId(`menu-event-${evId}`)).toContainText('Union Budget');
  await expect(page.getByTestId('menu-index-nifty-fifty')).toBeVisible();
});

test('B-M4 notes image drop stepped away mid-conversion lands in neither cell; normal drop still works', async ({ page }) => {
  test.setTimeout(180000);
  await seedBase(page);
  const evId = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Budget Day', 'Nifty 50');
    return ev.id;
  });
  await page.reload();
  await openEvent(page, evId);
  await page.getByTestId('event-cell-r1-c2').dblclick();
  await expect(page.getByTestId('event-detail')).toBeVisible();
  await expect(page.locator('[data-testid="event-detail-notes"] .ql-editor')).toBeVisible({ timeout: 30000 });

  const png = makeChartPng(400, 225);
  // Drop, then step to the next chart in the same tick — before
  // validation/conversion can insert.
  await page.evaluate((b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const file = new File([bytes], 'note.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    document.querySelector('[data-testid="event-detail-notes"]')
      .dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
    document.querySelector('[data-testid="event-detail-next"]').click();
  }, png.toString('base64'));
  await page.waitForTimeout(2000);
  await expect(page.locator('[data-testid="event-detail-notes"] .ql-editor img')).toHaveCount(0);

  const notesOf = () => page.evaluate(async (id) => {
    const s = await import('/src/data/storage.js');
    const g = await s.getEventGrid(id);
    return [g.rows[0].cells.c2?.detail?.notes ?? '', g.rows[0].cells.c3?.detail?.notes ?? ''];
  }, evId);
  const [c2Notes, c3Notes] = await notesOf();
  expect(c2Notes).not.toContain('<img');
  expect(c3Notes).not.toContain('<img');

  // A drop that stays on its cell still inserts.
  await page.getByTestId('event-detail-prev').click();
  await page.evaluate((b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const file = new File([bytes], 'note.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    document.querySelector('[data-testid="event-detail-notes"]')
      .dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, png.toString('base64'));
  await expect(page.locator('[data-testid="event-detail-notes"] .ql-editor img')).toHaveCount(1, { timeout: 15000 });
});

test('B-M5 pending heading commit does not resurrect a deleted column', async ({ page }) => {
  test.setTimeout(180000);
  await seedBase(page);
  const evId = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Budget Day', 'Nifty 50');
    const g = await s.getEventGrid(ev.id);
    g.cols = g.cols.map((c, i) => ({ ...c, heading: `H${i + 1}` }));
    await s.saveEventGrid(ev.id, g);
    return ev.id;
  });
  await page.reload();
  await openEvent(page, evId);
  await expect(page.getByTestId('event-grid')).toContainText('7 columns');

  // Type a heading (400ms debounce pending), delete its column now.
  await page.getByTestId('event-heading-input-c2').fill('PendingHeading');
  await page.getByTestId('event-cell-r1-c2').click({ button: 'right' });
  await expect(page.getByTestId('ev-ctx-del-col')).toBeEnabled();
  await page.getByTestId('ev-ctx-del-col').click();
  await page.getByTestId('app-dialog-confirm').click();
  await expect(page.getByTestId('event-grid')).toContainText('6 columns');
  await page.waitForTimeout(1500); // debounce + unmount commit window

  const stored = await page.evaluate(async (id) => {
    const s = await import('/src/data/storage.js');
    return s.getEventGrid(id);
  }, evId);
  expect(stored.cols.map((c) => c.id)).not.toContain('c2');
  expect(stored.cols.map((c) => c.heading)).not.toContain('PendingHeading');
  await page.reload();
  await expect(page.getByTestId('event-grid')).toContainText('6 columns', { timeout: 30000 });
  await expect(page.getByTestId('event-heading-input-c2')).toHaveCount(0);
});
