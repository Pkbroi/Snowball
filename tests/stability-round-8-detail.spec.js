import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import { makeChartPng } from './helpers/chart-png.js';

// Stability round 8, area C (detail / event / lightbox / main):
// HIGH 1 corrupt/unsupported image must not destroy the existing
// chart/picture or its marks; MED 16-24 and LOW 37,39-45 fixes.

test.use({ viewport: { width: 1700, height: 950 } });

const firstCell = '[data-testid^="day-cell-"]';
const TIFF_BYTES = [0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00];
const CORRUPT_PNG = [...Buffer.from('this is not a png at all, just text bytes')];

function collectDialogs(page) {
  const messages = [];
  page.on('dialog', async (d) => {
    messages.push(d.message());
    await d.accept();
  });
  return messages;
}

async function dispatchDrop(page, selector, bytes, name, type) {
  await page.evaluate(({ selector, bytes, name, type }) => {
    const file = new File([new Uint8Array(bytes)], name, { type });
    const dt = new DataTransfer();
    dt.items.add(file);
    const el = document.querySelector(selector);
    for (const t of ['dragenter', 'dragover', 'drop']) {
      el.dispatchEvent(new DragEvent(t, { dataTransfer: dt, bubbles: true, cancelable: true }));
    }
  }, { selector, bytes, name, type });
}

async function openDetailWithChart(page) {
  await page.goto('/');
  await page.getByTestId('add-week-btn').click();
  await page.locator(firstCell).first().dblclick();
  await expect(page.getByTestId('chart-dropzone')).toBeVisible({ timeout: 15000 });
  await page.locator('input[type="file"]').first().setInputFiles({
    name: 'chart.png', mimeType: 'image/png', buffer: makeChartPng(800, 450),
  });
  await expect(page.getByTestId('chart-image-container')).toBeVisible({ timeout: 15000 });
  const weekId = page.url().match(/trade\/([^/?#]+)/)[1];
  return weekId;
}

async function seedMarks(page, weekId) {
  await page.evaluate(async ({ weekId }) => {
    const s = await import('/src/data/storage.js');
    await s.setAnnotations(weekId, 'Monday', [
      { id: 'm1', type: 'line', x: 50, y: 50 },
      { id: 'm2', type: 'comment', x: 10, y: 10, text: 'held the level' },
    ]);
  }, { weekId });
}

async function seedEvent(page, grid, pictures = []) {
  await page.goto('/');
  await page.getByTestId('add-week-btn').click();
  const evId = await page.evaluate(async ({ grid, pictures, pngB64 }) => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Budget Day 2026', 'Nifty 50');
    if (grid) await s.saveEventGrid(ev.id, grid);
    const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
    for (const [rowId, colId] of pictures) {
      await s.setEventCellImage(ev.id, rowId, colId, new File([bytes], 'chart.png', { type: 'image/png' }));
    }
    return ev.id;
  }, { grid, pictures, pngB64: makeChartPng(800, 450).toString('base64') });
  await page.waitForTimeout(600);
  await page.reload();
  // Journal or (when re-seeding) the previously open event — either
  // way the dataset menu button is the way into the new event.
  await expect(page.getByTestId('dataset-menu-btn')).toBeVisible({ timeout: 30000 });
  return evId;
}

async function openEvent(page, evId) {
  await page.getByTestId('dataset-menu-btn').click();
  await expect(page.getByTestId('dataset-menu')).toBeVisible();
  await page.getByTestId(`menu-event-${evId}`).click();
  await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 15000 });
}

const normalGrid = (cells) => ({
  v: 1,
  cols: [{ id: 'c1', w: 180 }, { id: 'c2', w: 180 }, { id: 'c3', w: 180 }],
  rows: [
    { id: 'r1', h: 120, cells: cells.r1 ?? {} },
    { id: 'r2', h: 120, cells: cells.r2 ?? {} },
  ],
});

test.describe('Round 8 detail/event', () => {
  test('HIGH1: corrupt PNG and TIFF replace leave chart + marks intact (detail)', async ({ page }) => {
    test.setTimeout(180000);
    const dialogs = collectDialogs(page);
    const weekId = await openDetailWithChart(page);
    await seedMarks(page, weekId);
    await page.reload();
    await expect(page.getByTestId('chart-image-container')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('inline-ann-mark')).toHaveCount(2, { timeout: 15000 });

    await dispatchDrop(page, '[data-testid="chart-image-container"]', CORRUPT_PNG, 'bad.png', 'image/png');
    await expect.poll(() => dialogs.length, { timeout: 10000 }).toBe(1);
    expect(dialogs[0]).toMatch(/not a valid image/);
    await dispatchDrop(page, '[data-testid="chart-image-container"]', TIFF_BYTES, 'scan.tiff', 'image/tiff');
    await expect.poll(() => dialogs.length, { timeout: 10000 }).toBe(2);
    expect(dialogs[1]).toMatch(/not a valid image/);

    // Old chart still displayed, marks still there, nothing saved over.
    const natural = await page.evaluate(() => document.querySelector('[data-testid="chart-image-container"] img')?.naturalWidth);
    expect(natural).toBeGreaterThan(0);
    await expect(page.getByTestId('inline-ann-mark')).toHaveCount(2);
    await expect(page.getByText('Saved ✓')).toHaveCount(0);
    const stored = await page.evaluate(async ({ weekId }) => {
      const s = await import('/src/data/storage.js');
      return { meta: s.getImageMeta(weekId, 'Monday'), ann: s.getAnnotations(weekId, 'Monday').length };
    }, { weekId });
    expect(stored.meta?.width).toBe(800);
    expect(stored.ann).toBe(2);

    await page.reload();
    await expect(page.getByTestId('chart-image-container')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('inline-ann-mark')).toHaveCount(2, { timeout: 15000 });
  });

  test('HIGH1+MED18/19/20: malformed event grid renders clamped; corrupt/TIFF keep picture; missing blob negative-cached', async ({ page }) => {
    test.setTimeout(180000);
    await page.addInitScript(() => {
      window.__missingGets = 0;
      const origGet = IDBObjectStore.prototype.get;
      IDBObjectStore.prototype.get = function (key) {
        if (typeof key === 'string' && key.includes('__img_r1_c2')) window.__missingGets++;
        return origGet.call(this, key);
      };
    });
    const dialogs = collectDialogs(page);
    const malformed = {
      v: 1,
      cols: [{ id: 'c1', w: 999999 }, { id: 'c1', w: 180 }, { id: 'c2', w: 180 }, { id: 'c3', w: 180 }],
      rows: [
        {
          id: 'r1', h: 999999,
          cells: {
            c1: {
              t: 'image',
              ann: [
                null,
                { id: 'm', type: 'line', x: 50, y: 50 },
                { id: 'm', type: 'comment', x: 10, y: 10, text: 'hi', w: 999999, h: 999999 },
                { id: 'bad', type: 'comment', x: 'x', y: 1, text: 123 },
                { id: 'p', type: 'pencil', points: 'nope' },
              ],
            },
            c2: { t: 'image' },
            c3: { t: 'text', v: 'hello' },
          },
        },
        { id: 'r1', h: 120, cells: { c3: { t: 'text', v: 'dup row' } } },
        { id: 'r2', h: 120, cells: { c3: { t: 'text', v: 42 } } },
      ],
    };
    const evId = await seedEvent(page, malformed, [['r1', 'c1']]);
    await openEvent(page, evId);
    const grid = page.getByTestId('event-grid');
    // Duplicate col/row dropped: 3 cols, 2 rows. No crash.
    await expect(grid).toContainText('2 rows · 3 columns');
    await expect(grid).toContainText('hello');
    await expect(grid).not.toContainText('dup row');
    const cell = page.getByTestId('event-cell-r1-c1');
    await expect(cell.locator('img')).toBeVisible({ timeout: 15000 });
    expect(await cell.locator('img').getAttribute('loading')).toBe('lazy');
    expect(await cell.locator('img').getAttribute('decoding')).toBe('async');
    // Huge w/h clamped.
    const box = await cell.boundingBox();
    expect(box.width).toBeLessThanOrEqual(10000);
    // ann:[null, dup ids, bad shapes] -> the 2 valid marks render.
    await expect(page.getByTestId('event-ann-mark')).toHaveCount(2, { timeout: 15000 });

    const blobSize = () => page.evaluate(async ({ evId }) => {
      const s = await import('/src/data/storage.js');
      const blob = await s.getEventCellBlob(evId, 'r1', 'c1');
      const g = await s.getEventGrid(evId);
      return { size: blob?.size ?? null, ann: g.rows[0].cells.c1.ann?.length ?? null };
    }, { evId });
    const before = await blobSize();
    expect(before.size).toBeGreaterThan(0);

    await dispatchDrop(page, '[data-testid="event-cell-r1-c1"]', CORRUPT_PNG, 'bad.png', 'image/png');
    await expect.poll(() => dialogs.length, { timeout: 10000 }).toBe(1);
    expect(dialogs[0]).toMatch(/not a valid image/);
    await dispatchDrop(page, '[data-testid="event-cell-r1-c1"]', TIFF_BYTES, 'scan.tiff', 'image/tiff');
    await expect.poll(() => dialogs.length, { timeout: 10000 }).toBe(2);
    await expect(cell.locator('img')).toBeVisible();
    await expect(page.getByTestId('event-ann-mark')).toHaveCount(2);
    expect(await blobSize()).toEqual(before);

    // MED 20: a missing picture Blob is fetched once, not per keystroke.
    const ev2 = await seedEvent(page, normalGrid({
      r1: { c1: { t: 'image' }, c2: { t: 'image' }, c3: { t: 'text', v: 'note' } },
    }), [['r1', 'c1']]);
    await openEvent(page, ev2);
    await expect(page.getByTestId('event-cell-r1-c1').locator('img')).toBeVisible({ timeout: 15000 });
    await page.waitForTimeout(800);
    expect(await page.evaluate(() => window.__missingGets)).toBe(1);
    await page.getByTestId('event-cell-r1-c3').click();
    await page.keyboard.type('xyz');
    await page.waitForTimeout(900);
    expect(await page.evaluate(() => window.__missingGets)).toBe(1);
  });

  test('MED16: event picture delete with a failing grid save keeps cell + Blob, then recovers', async ({ page }) => {
    test.setTimeout(180000);
    await page.addInitScript(() => {
      window.__failEventGridSave = false;
      const origPut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        if (window.__failEventGridSave && typeof key === 'string'
          && key.startsWith('sb_ev_') && !key.includes('__img_')) {
          throw new Error('simulated IndexedDB failure');
        }
        return origPut.call(this, value, key);
      };
    });
    const dialogs = collectDialogs(page);
    const evId = await seedEvent(page, normalGrid({
      r1: { c1: { t: 'image', ann: [{ id: 'm1', type: 'line', x: 50, y: 50 }] } },
    }), [['r1', 'c1']]);
    await openEvent(page, evId);
    const cell = page.getByTestId('event-cell-r1-c1');
    await expect(cell.locator('img')).toBeVisible({ timeout: 15000 });
    await cell.click();
    await expect(page.getByTestId('event-cell-del-img-r1-c1')).toBeVisible();

    await page.evaluate(() => { window.__failEventGridSave = true; });
    await page.getByTestId('event-cell-del-img-r1-c1').click();
    await expect.poll(() => dialogs.length, { timeout: 10000 }).toBe(2); // confirm + alert
    expect(dialogs[1]).toMatch(/Could not delete the picture/);
    // Picture, marks and Blob all kept.
    await expect(cell.locator('img')).toBeVisible();
    const kept = await page.evaluate(async ({ evId }) => {
      const s = await import('/src/data/storage.js');
      const blob = await s.getEventCellBlob(evId, 'r1', 'c1');
      const g = await s.getEventGrid(evId);
      return { blob: blob != null, cell: g.rows[0].cells.c1?.t ?? null };
    }, { evId });
    expect(kept).toEqual({ blob: true, cell: 'image' });

    // Save healthy again: the same delete now goes through.
    await page.evaluate(() => { window.__failEventGridSave = false; });
    await page.getByTestId('event-cell-del-img-r1-c1').click();
    await expect(cell.locator('img')).toHaveCount(0, { timeout: 10000 });
    const gone = await page.evaluate(async ({ evId }) => {
      const s = await import('/src/data/storage.js');
      return (await s.getEventCellBlob(evId, 'r1', 'c1')) == null;
    }, { evId });
    expect(gone).toBe(true);
  });

  test('MED17/18/24 + LOW37: sanitiser allowlist, mark sanitising, export guards, nav guard', async ({ page }) => {
    test.setTimeout(120000);
    await page.goto('/');
    const out = await page.evaluate(async () => {
      const detail = await import('/src/pages/TradeDetail.jsx');
      const exp = await import('/src/data/exportChart.js');
      const html = detail.sanitizeNotesHtml(
        '<p class="ql-align-center evil" onclick="x()">hi <strong>bold</strong></p>'
        + '<img src="https://evil.example/x.png" srcset="https://evil.example/y.png 2x">'
        + '<img src="data:image/png;base64,AAAA" alt="ok">'
        + '<video autoplay src="https://evil.example/v.mp4"></video><audio autoplay></audio>'
        + '<a href="file:///etc/passwd">f</a><a href="https://example.com">ok</a>'
        + '<script>alert(1)</script><div>unwrap</div>',
      );
      const canvas = document.createElement('canvas');
      canvas.width = 400; canvas.height = 300;
      canvas.getContext('2d').fillRect(0, 0, 400, 300);
      const pngBlob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
      const valid = await exp.validateDecodableImage(pngBlob);
      const corrupt = await exp.validateDecodableImage(new File(['not a png'], 'x.png', { type: 'image/png' }));
      const tiff = await exp.validateDecodableImage(new File([new Uint8Array([0x49, 0x49, 0x2a, 0])], 'x.tiff', { type: 'image/tiff' }));
      const marks = exp.sanitizeAnnotations([
        null,
        { id: 'm', type: 'line', x: 50, y: 150 },
        { id: 'm', type: 'comment', x: 10, y: 10, text: 42, w: 999999 },
        { type: 'pencil', points: [[1, 2], ['x', 3], [200, -5]] },
        { id: 'z', type: 'nope', x: 1, y: 1 },
      ]);
      const img = new Image();
      img.src = URL.createObjectURL(pngBlob);
      await img.decode();
      const exported = await exp.exportChartPng(img, [
        null,
        { id: 'c', type: 'comment', x: 5, y: 5, text: 'supercalifragilisticexpialidocioussupercalifragilistic' },
        { id: 'd', type: 'comment', x: 5, y: 50, text: 123 },
      ], 400);
      return {
        html, valid, corrupt, tiff,
        markIds: marks.map((m) => m.id),
        lineY: marks[0]?.y,
        commentW: marks[1]?.w,
        commentText: marks[1]?.text,
        pencilPoints: marks[2]?.points,
        exportedType: exported.type,
        exportedSize: exported.size,
      };
    });
    expect(out.html).not.toContain('evil.example');
    expect(out.html).not.toContain('srcset');
    expect(out.html).not.toContain('autoplay');
    expect(out.html).not.toContain('file:');
    expect(out.html).not.toContain('script');
    expect(out.html).not.toContain('onclick');
    expect(out.html).toContain('data:image/png');
    expect(out.html).toContain('<strong>bold</strong>');
    expect(out.html).toContain('ql-align-center');
    expect(out.html).toContain('https://example.com');
    expect(out.html).toContain('unwrap');
    expect(out.valid).toBe(true);
    expect(out.corrupt).toBe(false);
    expect(out.tiff).toBe(false);
    expect(new Set(out.markIds).size).toBe(out.markIds.length);
    expect(out.lineY).toBe(100);
    expect(out.commentW).toBe(4000);
    expect(out.commentText).toBe('');
    expect(out.pencilPoints).toEqual([[1, 2], [100, 0]]);
    expect(out.exportedType).toBe('image/png');
    expect(out.exportedSize).toBeGreaterThan(0);

    // MED 24 / LOW 41 / LOW 45: main-process guards (Electron itself
    // cannot be driven from Playwright; assert the exact-path logic).
    const main = fs.readFileSync(new URL('../main.cjs', import.meta.url), 'utf8');
    expect(main).not.toContain("endsWith('/dist/index.html')");
    expect(main).toContain("path.join(__dirname, 'dist', 'index.html')");
    expect(main).toContain('isMainFrame');
    expect(main).toContain('render-process-gone');
    expect(main).toContain("mainWindow.on('minimize', stopBlocker)");
  });

  test('MED23: download picker opens first, double-run blocked, write failure aborts', async ({ page }) => {
    test.setTimeout(180000);
    await page.addInitScript(() => {
      window.__pickerCalls = 0;
      window.__abortCalls = 0;
      window.__releasePicker = null;
      window.showSaveFilePicker = () => {
        window.__pickerCalls++;
        return new Promise((resolve) => {
          window.__releasePicker = () => resolve({
            createWritable: async () => ({
              write: async () => { throw new Error('disk full'); },
              close: async () => {},
              abort: async () => { window.__abortCalls++; },
            }),
          });
        });
      };
    });
    const dialogs = collectDialogs(page);
    await openDetailWithChart(page);
    await page.getByTestId('chart-image-container').dblclick();
    await expect(page.getByTestId('chart-lightbox')).toBeVisible();
    await expect(page.getByTestId('ann-overlay')).toBeVisible({ timeout: 15000 });

    await page.getByTestId('chart-download-btn').click();
    // Picker was invoked in the click gesture, before the export finished.
    await expect.poll(() => page.evaluate(() => window.__pickerCalls), { timeout: 10000 }).toBe(1);
    // A second click while the picker is open starts nothing.
    await page.evaluate(() => document.querySelector('[data-testid="chart-download-btn"]').click());
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => window.__pickerCalls)).toBe(1);
    expect(await page.getByTestId('chart-download-btn').isDisabled()).toBe(true);

    await page.evaluate(() => window.__releasePicker());
    await expect.poll(() => dialogs.length, { timeout: 10000 }).toBe(1);
    // Staged message: the PNG was created, the write failed.
    expect(dialogs[0]).toMatch(/Could not download the chart: the PNG was created but could not be written to the file you picked/);
    expect(await page.evaluate(() => window.__abortCalls)).toBe(1);
    await expect(page.getByTestId('chart-lightbox')).toBeVisible();
    await expect.poll(() => page.getByTestId('chart-download-btn').isDisabled()).toBe(false);
  });

  test('MED21: failed chart delete + day change still restores the marks', async ({ page }) => {
    test.setTimeout(180000);
    await page.addInitScript(() => {
      window.__failDelete = false;
      window.__delayImgGet = false;
      const origDelete = IDBObjectStore.prototype.delete;
      IDBObjectStore.prototype.delete = function (key) {
        if (window.__failDelete && typeof key === 'string'
          && (key.includes('img_') || key.includes('thumb_') || key.includes('med_') || key.includes('meta_'))) {
          throw new Error('simulated IndexedDB failure');
        }
        return origDelete.call(this, key);
      };
      const origGet = IDBObjectStore.prototype.get;
      IDBObjectStore.prototype.get = function (key) {
        const req = origGet.call(this, key);
        if (!window.__delayImgGet || typeof key !== 'string' || !key.includes('img_')) return req;
        const fake = { result: undefined, error: null };
        Object.defineProperty(fake, 'onsuccess', {
          set(fn) { req.onsuccess = () => { fake.result = req.result; setTimeout(fn, 900); }; },
        });
        Object.defineProperty(fake, 'onerror', {
          set(fn) { req.onerror = () => { fake.error = req.error; fn(); }; },
        });
        return fake;
      };
    });
    const dialogs = collectDialogs(page);
    const weekId = await openDetailWithChart(page);
    await seedMarks(page, weekId);
    await page.reload();
    await expect(page.getByTestId('inline-ann-mark')).toHaveCount(2, { timeout: 15000 });

    await page.evaluate(() => { window.__failDelete = true; window.__delayImgGet = true; });
    await page.getByTestId('chart-image-container').hover();
    await page.locator('button[title="Remove image"]').click({ force: true });
    // Change day while the failed delete is still resolving.
    await page.getByTestId('next-day-btn').click();
    await expect.poll(() => dialogs.length, { timeout: 15000 }).toBe(1);
    expect(dialogs[0]).toMatch(/Could not delete the chart/);
    await page.evaluate(() => { window.__failDelete = false; window.__delayImgGet = false; });
    await page.waitForTimeout(500);
    await page.getByTestId('prev-day-btn').click();
    await expect(page.getByTestId('chart-image-container')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('inline-ann-mark')).toHaveCount(2, { timeout: 15000 });
  });

  test('LOW39/40: doc-only week steps within itself; history day-nav closes the lightbox', async ({ page }) => {
    test.setTimeout(180000);
    const weekId = await openDetailWithChart(page);
    // Remove the extra_weeks entry: the week now exists only through
    // its stored chart/meta (legacy doc-only shape).
    await page.evaluate(async () => {
      const s = await import('/src/data/storage.js');
      await s.setExtraWeeks([]);
    });
    await page.reload();
    await expect(page.getByTestId('chart-image-container')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('prev-day-btn')).toBeDisabled();
    await expect(page.getByTestId('next-day-btn')).toBeEnabled();
    await page.getByTestId('next-day-btn').click();
    await expect(page.getByTestId('chart-dropzone')).toBeVisible({ timeout: 15000 });
    await page.getByTestId('prev-day-btn').click();
    await expect(page.getByTestId('chart-image-container')).toBeVisible({ timeout: 15000 });

    await page.getByTestId('chart-image-container').dblclick();
    await expect(page.getByTestId('chart-lightbox')).toBeVisible();
    await page.goBack(); // Tuesday, same component instance
    await expect(page.getByTestId('chart-lightbox')).toHaveCount(0, { timeout: 10000 });
    await expect(page.getByTestId('chart-dropzone')).toBeVisible({ timeout: 15000 });
    await page.goForward(); // Monday again, lightbox stays closed
    await expect(page.getByTestId('chart-image-container')).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('chart-lightbox')).toHaveCount(0);
    expect(weekId).toBeTruthy();
  });

});

test.describe('Round 8 detail (IST)', () => {
  test.use({ timezoneId: 'Asia/Kolkata' });

  test('LOW42: default trade date is the local date, not UTC', async ({ page }) => {
    test.setTimeout(120000);
    await page.addInitScript(() => {
      const RealDate = Date;
      const fixed = RealDate.parse('2026-01-01T19:00:00Z'); // 2026-01-02 00:30 IST
      class FakeDate extends RealDate {
        constructor(...args) { super(...(args.length ? args : [fixed])); }
        static now() { return fixed; }
      }
      window.Date = FakeDate;
    });
    await page.goto('/');
    await page.getByTestId('add-week-btn').click();
    await page.locator(firstCell).first().dblclick();
    await expect(page.getByTestId('chart-dropzone')).toBeVisible({ timeout: 15000 });
    await page.evaluate(() => localStorage.removeItem('sb_last_trade_date'));
    await page.getByText('Select date').click();
    const value = await page.locator('input[type="date"]').inputValue();
    // 00:30 IST on 2 Jan; the UTC date is still 1 Jan.
    expect(value).toBe('2026-01-02');
  });
});

test.describe('Round 8 event (continued)', () => {

  test('LOW44: right-click on a resize handle opens the menu without resizing', async ({ page }) => {
    test.setTimeout(180000);
    const evId = await seedEvent(page, normalGrid({
      r1: { c1: { t: 'text', v: 'a' }, c2: { t: 'text', v: 'b' } },
    }));
    await openEvent(page, evId);
    const cell = page.getByTestId('event-cell-r1-c1');
    const before = await cell.boundingBox();
    await page.mouse.move(before.x + before.width - 2, before.y + before.height / 2);
    await page.mouse.down({ button: 'right' });
    await page.mouse.move(before.x + before.width + 140, before.y + before.height / 2, { steps: 8 });
    await page.mouse.up({ button: 'right' });
    await expect(page.getByTestId('ev-ctx-menu')).toBeVisible({ timeout: 10000 });
    const after = await cell.boundingBox();
    expect(Math.abs(after.width - before.width)).toBeLessThanOrEqual(1);
    await page.keyboard.press('Escape');
  });
});
