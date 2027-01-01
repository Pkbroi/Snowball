import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { makeChartPng } from './helpers/chart-png.js';

// Tests for the chart download button (lightbox, next to the close button):
// the chart downloads as a lossless PNG at its FULL original size, with
// the annotation marks baked in — never a screenshot of the lightbox.
// The save location is asked every time (native Save As dialog); the
// anchor-download fallback is covered too. The fixture is a 2560x1440
// dark chart (background rgb(10,10,10), blue grid lines every 40px), so
// a black line, a green arrow, white comment text and a pencil stroke
// are all distinguishable from the background by pixel colour.

async function openLightboxWithChart(page, testInfo, { width = 2560, height = 1440 } = {}) {
  const fixture = path.join(testInfo.outputDir, `chart-${width}x${height}.png`);
  fs.mkdirSync(testInfo.outputDir, { recursive: true });
  fs.writeFileSync(fixture, makeChartPng(width, height));
  await page.goto('/');
  await page.getByTestId('add-week-btn').click();
  const firstDayCell = page.locator('[data-testid^="day-cell-"]').first();
  await expect(firstDayCell).toBeVisible();
  await firstDayCell.dblclick();
  await expect(page).toHaveURL(/\/trade\/.*/);
  await page.locator('input[type="file"]').first().setInputFiles(fixture);
  await expect(page.getByTestId('chart-image-container')).toBeVisible({ timeout: 15000 });
  await page.getByTestId('chart-image-container').dblclick();
  await expect(page.getByTestId('chart-lightbox')).toBeVisible();
  await expect(page.getByTestId('ann-overlay')).toBeVisible({ timeout: 15000 });
}

// One of every mark type: a horizontal line, a trend line, a green up
// arrow, a comment with text, and a pencil stroke.
async function placeAllMarks(page) {
  const overlay = page.getByTestId('ann-overlay');
  const box = await overlay.boundingBox();
  const at = (px, py) => [box.x + (box.width * px) / 100, box.y + (box.height * py) / 100];

  await page.getByTestId('ann-tool-line').click();
  await page.mouse.click(...at(50, 70));
  await expect(page.locator('[data-testid="ann-mark"][data-ann-type="line"]')).toHaveCount(1);

  await page.getByTestId('ann-tool-trendline').click();
  await page.mouse.click(...at(55, 15));
  await page.mouse.click(...at(85, 40));
  await expect(page.locator('[data-testid="ann-mark"][data-ann-type="trendline"]')).toHaveCount(1);

  await page.getByTestId('ann-tool-arrow-green-up').click();
  await page.mouse.click(...at(30, 30));
  await expect(page.locator('[data-testid="ann-mark"][data-ann-type="arrow-green-up"]')).toHaveCount(1);

  await page.getByTestId('ann-tool-comment').click();
  await page.mouse.click(...at(60, 60));
  await page.getByTestId('ann-comment-text').fill('held the level');
  await page.keyboard.press('Escape');

  await page.getByTestId('ann-tool-pencil').click();
  const [sx, sy] = at(20, 80);
  const [ex, ey] = at(40, 70);
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(ex, ey, { steps: 12 });
  await page.mouse.up();
  await expect(page.locator('[data-testid="ann-mark"][data-ann-type="pencil"]')).toHaveCount(1);
}

function pngDimensions(buf) {
  if (buf.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw new Error('not a PNG');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

// Draws the downloaded PNG into an in-page canvas and samples pixels.
// The fixture background is rgb(10,10,10); grid lines are rgb(74,143,255).
async function samplePng(page, filePath) {
  const b64 = fs.readFileSync(filePath).toString('base64');
  return await page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const data = (x0, y0, w, h) => ctx.getImageData(x0, y0, w, h).data;
    const countWhere = (x0, y0, x1, y1, pred) => {
      const d = data(x0, y0, x1 - x0, y1 - y0);
      let n = 0;
      for (let i = 0; i < d.length; i += 4) if (pred(d[i], d[i + 1], d[i + 2])) n++;
      return n;
    };
    // Darkest pixel in the line's column near y=70% (the line is 4px
    // thick at native size; the click lands within a px or two of 70%).
    let darkest = 255 * 3;
    const col = data(1280, 1000, 1, 16);
    for (let i = 0; i < col.length; i += 4) darkest = Math.min(darkest, col[i] + col[i + 1] + col[i + 2]);
    return {
      width: img.naturalWidth,
      height: img.naturalHeight,
      lineDarkest: darkest,
      // Trend line blue #2962ff (41,98,255) near its midpoint (1792, 396):
      // grid blue (74,143,255) fails r<60 and g<120; background fails b>240.
      trendlineBlue: countWhere(1700, 330, 1900, 460, (r, g, b) => r < 60 && g > 80 && g < 120 && b > 240),
      // Green arrow body: g high, r/b low. Grid blue (74,143,255) fails g>150.
      arrowGreen: countWhere(740, 430, 800, 505, (r, g, b) => g > 150 && r < 100 && b < 150),
      // White comment text: all channels >200. Grid blue fails r>200.
      commentWhite: countWhere(1552, 880, 1850, 920, (r, g, b) => r > 200 && g > 200 && b > 200),
      // Pencil white edge around the stroke midpoint (768, 1080).
      pencilWhite: countWhere(700, 1040, 840, 1120, (r, g, b) => r > 200 && g > 200 && b > 200),
    };
  }, b64);
}

// ── Picker-refused / legacy / event helpers ──────────────────────
// In the packaged Electron app (file://, deny-all permission
// handlers) showSaveFilePicker can exist yet refuse with a
// non-AbortError (SecurityError / NotAllowedError). The anchor
// download is then the path that reaches Electron's will-download
// Save As dialog — the same path the backup export uses.
async function refusePicker(page, { sync = false, name = 'SecurityError' } = {}) {
  await page.addInitScript(({ sync: s, name: n }) => {
    window.__pickerCalls = 0;
    window.showSaveFilePicker = s
      ? () => { window.__pickerCalls++; throw new DOMException('Refused.', n); }
      : async () => { window.__pickerCalls++; throw new DOMException('Refused.', n); };
  }, { sync, name });
}

function collectDialogs(page) {
  const dialogs = [];
  page.on('dialog', async (d) => { dialogs.push(d.message()); await d.accept(); });
  return dialogs;
}

async function downloadViaAnchor(page, testInfo, filename) {
  const downloadPromise = page.waitForEvent('download', { timeout: 20000 });
  await page.getByTestId('chart-download-btn').click();
  const download = await downloadPromise;
  const outPath = path.join(testInfo.outputDir, filename);
  await download.saveAs(outPath);
  return { download, outPath, buf: fs.readFileSync(outPath) };
}

async function placeLineMark(page) {
  const overlay = page.getByTestId('ann-overlay');
  const box = await overlay.boundingBox();
  await page.getByTestId('ann-tool-line').click();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height * 0.7);
  await expect(page.locator('[data-testid="ann-mark"][data-ann-type="line"]')).toHaveCount(1);
}

// Generic pixel probe for non-2560 fixtures: native dims, the
// darkest pixel in the centre column around the 70% line mark,
// and a centre pixel (dark background or blue grid, never white).
async function sampleGeneric(page, filePath) {
  const b64 = fs.readFileSync(filePath).toString('base64');
  return await page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const cx = Math.floor(img.naturalWidth / 2);
    const y0 = Math.floor(img.naturalHeight * 0.68);
    const col = ctx.getImageData(cx, y0, 1, Math.floor(img.naturalHeight * 0.04)).data;
    let darkest = 255 * 3;
    for (let i = 0; i < col.length; i += 4) darkest = Math.min(darkest, col[i] + col[i + 1] + col[i + 2]);
    const centre = ctx.getImageData(cx, Math.floor(img.naturalHeight / 2), 1, 1).data;
    return {
      width: img.naturalWidth, height: img.naturalHeight, lineDarkest: darkest,
      centre: [centre[0], centre[1], centre[2]],
    };
  }, b64);
}

// Replace the stored original's bytes in IndexedDB with a
// displayable-but-damaged legacy variant (the upload path's strict
// validation would refuse these, so they can only arrive via old
// storage / backup restore — exactly the user's legacy charts).
// scope: 'journal' (sb_ds_…__img_…) or 'event' (sb_ev_…__img_…).
async function damageStoredOriginal(page, scope, kind) {
  return await page.evaluate(async ({ scope, kind }) => {
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('keyval-store');
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
    const tx = (mode) => db.transaction('keyval', mode).objectStore('keyval');
    const keys = await new Promise((res, rej) => {
      const r = tx('readonly').getAllKeys();
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
    const key = keys.find((k) => typeof k === 'string' && k.includes('__img_')
      && (scope === 'event' ? k.startsWith('sb_ev_') : k.startsWith('sb_ds_')));
    if (!key) throw new Error(`no stored original for ${scope}: ${keys.join(',')}`);
    const value = await new Promise((res, rej) => {
      const r = tx('readonly').get(key);
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
    let bytes; let type;
    if (value instanceof Blob) { bytes = new Uint8Array(await value.arrayBuffer()); type = value.type; }
    else if (typeof value === 'string' && value.startsWith('data:')) {
      type = value.slice(5, value.indexOf(';'));
      bytes = Uint8Array.from(atob(value.split(',')[1]), (c) => c.charCodeAt(0));
    } else throw new Error(`unexpected stored shape ${typeof value}`);
    const before = bytes.length;
    if (kind === 'png-no-iend') bytes = bytes.slice(0, bytes.length - 12);
    else if (kind === 'png-bad-crc') {
      bytes = bytes.slice();
      const at = bytes.findIndex((b, i) => b === 0x49 && bytes[i + 1] === 0x44 && bytes[i + 2] === 0x41 && bytes[i + 3] === 0x54);
      const len = (bytes[at - 4] << 24) | (bytes[at - 3] << 16) | (bytes[at - 2] << 8) | bytes[at - 1];
      bytes[at + 4 + len] ^= 0xff;
    } else if (kind === 'jpg-no-eoi') bytes = bytes.slice(0, bytes.length - 2);
    else throw new Error(`unknown damage ${kind}`);
    await new Promise((res, rej) => {
      const r = tx('readwrite').put(new Blob([bytes], { type }), key);
      r.onsuccess = () => res(); r.onerror = () => rej(r.error);
    });
    return { key, before, after: bytes.length, type };
  }, { scope, kind });
}

async function reopenJournalLightbox(page) {
  await page.reload();
  await expect(page.getByTestId('chart-image-container')).toBeVisible({ timeout: 30000 });
  await page.getByTestId('chart-image-container').dblclick();
  await expect(page.getByTestId('chart-lightbox')).toBeVisible();
  await expect(page.getByTestId('ann-overlay')).toBeVisible({ timeout: 15000 });
}

// Upload a canvas-made JPEG/WebP chart (dark bg + blue grid, like
// the PNG fixture) and open it fullscreen.
async function openLightboxWithCanvasImage(page, type, width, height) {
  await page.goto('/');
  const b64 = await page.evaluate(({ type, width, height }) => {
    const c = document.createElement('canvas');
    c.width = width; c.height = height;
    const x = c.getContext('2d');
    x.fillStyle = 'rgb(10,10,10)'; x.fillRect(0, 0, width, height);
    x.fillStyle = 'rgb(74,143,255)';
    for (let i = 0; i < width; i += 40) x.fillRect(i, 0, 1, height);
    for (let i = 0; i < height; i += 40) x.fillRect(0, i, width, 1);
    return c.toDataURL(type, 0.92).split(',')[1];
  }, { type, width, height });
  const ext = type === 'image/jpeg' ? 'jpg' : 'webp';
  await page.getByTestId('add-week-btn').click();
  const firstDayCell = page.locator('[data-testid^="day-cell-"]').first();
  await expect(firstDayCell).toBeVisible();
  await firstDayCell.dblclick();
  await expect(page).toHaveURL(/\/trade\/.*/);
  await page.locator('input[type="file"]').first().setInputFiles({
    name: `chart.${ext}`, mimeType: type, buffer: Buffer.from(b64, 'base64'),
  });
  await expect(page.getByTestId('chart-image-container')).toBeVisible({ timeout: 15000 });
  await page.getByTestId('chart-image-container').dblclick();
  await expect(page.getByTestId('chart-lightbox')).toBeVisible();
  await expect(page.getByTestId('ann-overlay')).toBeVisible({ timeout: 15000 });
}

// Seed an event with one chart cell, open its detail page, then
// the fullscreen lightbox inside it (the event download path).
async function openEventLightbox(page, pngBuffer, { damage = null } = {}) {
  await page.goto('/');
  await page.getByTestId('add-week-btn').click();
  await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible({ timeout: 30000 });
  await page.waitForTimeout(500);
  const evId = await page.evaluate(async (pngB64) => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Budget Day', 'Nifty 50');
    const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
    await s.setEventCellImage(ev.id, 'r1', 'c2', new File([bytes], 'chart.png', { type: 'image/png' }));
    const g = await s.getEventGrid(ev.id);
    g.rows[0].cells.c2 = { t: 'image' };
    await s.saveEventGrid(ev.id, g);
    // The added week's doc save is debounced; flush it so the
    // reload below cannot land on an empty journal under load.
    await s.flushAllWeekDocs();
    return ev.id;
  }, pngBuffer.toString('base64'));
  if (damage) await damageStoredOriginal(page, 'event', damage);
  await page.reload();
  // The seeded event is what matters here, not the week row
  // (its save can still be in flight under load).
  await expect(page.getByTestId('dataset-menu-btn')).toBeVisible({ timeout: 30000 });
  await page.getByTestId('dataset-menu-btn').click();
  await page.getByTestId(`menu-event-${evId}`).click();
  await expect(page.getByTestId('event-grid')).toBeVisible();
  await page.getByTestId('event-cell-r1-c2').dblclick();
  await expect(page.getByTestId('event-detail')).toBeVisible();
  await page.getByTestId('event-detail-chart').dblclick();
  await expect(page.getByTestId('chart-lightbox')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('ann-overlay')).toBeVisible({ timeout: 15000 });
  return evId;
}

test.describe('Chart download (full-quality PNG with markers)', () => {
  // NOTE on the Save As dialog: in a real browser and in the Electron
  // app the native dialog appears. Headless Chromium cannot show it —
  // it aborts showSaveFilePicker immediately (AbortError, "The user
  // aborted a request"), so no filechooser event ever fires and the
  // dialog cannot be driven here. The first test therefore stubs only
  // the picker itself (the OS UI, not app code) with a fake handle that
  // captures the blob the app hands it; the PNG the app produces is
  // then verified byte-for-byte from disk, exactly as a real save would
  // write it. The cancel and fallback tests cover the other two paths.
  test('Save As dialog writes a full-size PNG with every mark baked in', async ({ page }, testInfo) => {
    await page.addInitScript(() => {
      window.__pickerOpts = null;
      window.__savedBlob = null;
      window.showSaveFilePicker = async (opts) => {
        window.__pickerOpts = opts;
        return {
          createWritable: async () => ({
            write: async (blob) => { window.__savedBlob = blob; },
            close: async () => {},
          }),
        };
      };
    });
    await openLightboxWithChart(page, testInfo);
    await placeAllMarks(page);
    await page.getByTestId('chart-download-btn').click();
    await expect.poll(() => page.evaluate(() => !!window.__savedBlob), { timeout: 10000 }).toBe(true);
    const opts = await page.evaluate(() => window.__pickerOpts);
    expect(opts.suggestedName).toMatch(/^Snowball .*\.png$/);
    expect(opts.types[0].accept['image/png']).toContain('.png');

    // The blob the app handed to the picker, written out as a real file.
    const outPath = path.join(testInfo.outputDir, 'downloaded-chart.png');
    const b64 = await page.evaluate(async () => {
      const buf = await window.__savedBlob.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let s = '';
      for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return btoa(s);
    });
    fs.writeFileSync(outPath, Buffer.from(b64, 'base64'));

    const buf = fs.readFileSync(outPath);
    expect(pngDimensions(buf)).toEqual({ width: 2560, height: 1440 });
    const s = await samplePng(page, outPath);
    expect(s.width).toBe(2560);
    expect(s.height).toBe(1440);
    expect(s.lineDarkest).toBeLessThanOrEqual(6); // the black line
    expect(s.trendlineBlue).toBeGreaterThan(50); // the blue trend line
    expect(s.arrowGreen).toBeGreaterThan(50);
    expect(s.commentWhite).toBeGreaterThan(20);
    expect(s.pencilWhite).toBeGreaterThan(100);
  });

  test('cancelling the Save As dialog leaves the lightbox exactly as it was', async ({ page }, testInfo) => {
    await page.addInitScript(() => {
      window.showSaveFilePicker = async () => {
        throw new DOMException('The user aborted a request.', 'AbortError');
      };
    });
    await openLightboxWithChart(page, testInfo);
    await placeAllMarks(page);
    await page.getByTestId('chart-download-btn').click();
    await page.waitForTimeout(500);
    await expect(page.getByTestId('chart-lightbox')).toBeVisible();
    await expect(page.locator('[data-testid="ann-mark"]')).toHaveCount(5);
  });

  // Reported 2027-01-01: TWO Save dialogs one after another in
  // the packaged app — picker dialog accepted a name, then
  // createWritable refused and the anchor fallback showed
  // will-download's dialog again. With the Electron preload
  // bridge present the picker must never open: exactly one
  // download (one Save As) per click.
  test('Electron bridge: picker never opens, exactly one download', async ({ page }, testInfo) => {
    test.setTimeout(180000);
    await page.addInitScript(() => {
      window.snowballDownloads = { onDone: () => () => {} };
      window.__pickerCalls = 0;
      window.showSaveFilePicker = async () => {
        window.__pickerCalls++;
        return { createWritable: async () => { throw new DOMException('Refused.', 'NotAllowedError'); } };
      };
    });
    const dialogs = collectDialogs(page);
    await openLightboxWithChart(page, testInfo);
    let downloads = 0;
    page.on('download', () => { downloads++; });
    const { download, buf } = await downloadViaAnchor(page, testInfo, 'electron-one-dialog.png');
    expect(download.suggestedFilename()).toMatch(/^Snowball .*\.png$/);
    expect(pngDimensions(buf)).toEqual({ width: 2560, height: 1440 });
    await page.waitForTimeout(1000);
    expect(downloads).toBe(1);
    expect(await page.evaluate(() => window.__pickerCalls)).toBe(0);
    expect(dialogs).toEqual([]);
  });

  test('without the dialog API it falls back to a Downloads-folder download', async ({ page }, testInfo) => {
    await page.addInitScript(() => {
      window.showSaveFilePicker = undefined;
    });
    await openLightboxWithChart(page, testInfo);
    await placeAllMarks(page);
    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('chart-download-btn').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/^Snowball .*\.png$/);
    const outPath = path.join(testInfo.outputDir, 'fallback-chart.png');
    await download.saveAs(outPath);
    expect(pngDimensions(fs.readFileSync(outPath))).toEqual({ width: 2560, height: 1440 });
    const s = await samplePng(page, outPath);
    expect(s.lineDarkest).toBeLessThanOrEqual(6);
    expect(s.arrowGreen).toBeGreaterThan(50);
  });

  // The reported bug: Electron fullscreen, chart displays fine, no
  // marks, download alerts "Could not download the chart". The
  // picker exists but refuses (non-AbortError) and there was NO
  // fallback. It must fall back to the anchor download, which in
  // Electron reaches will-download and still asks Save As.
  test('picker refused (SecurityError) falls back to anchor download with every mark', async ({ page }, testInfo) => {
    test.setTimeout(180000);
    await refusePicker(page);
    const dialogs = collectDialogs(page);
    await openLightboxWithChart(page, testInfo);
    await placeAllMarks(page);
    const { download, outPath, buf } = await downloadViaAnchor(page, testInfo, 'picker-refused.png');
    expect(download.suggestedFilename()).toMatch(/^Snowball .*\.png$/);
    expect(buf.length).toBeGreaterThan(10000);
    expect(pngDimensions(buf)).toEqual({ width: 2560, height: 1440 });
    const s = await samplePng(page, outPath);
    expect(s.lineDarkest).toBeLessThanOrEqual(6);
    expect(s.trendlineBlue).toBeGreaterThan(50);
    expect(s.arrowGreen).toBeGreaterThan(50);
    expect(s.commentWhite).toBeGreaterThan(20);
    expect(s.pencilWhite).toBeGreaterThan(100);
    expect(dialogs).toEqual([]);
    expect(await page.evaluate(() => window.__pickerCalls)).toBe(1);
  });

  test('picker throwing synchronously (NotAllowedError), no marks, still downloads', async ({ page }, testInfo) => {
    test.setTimeout(180000);
    await refusePicker(page, { sync: true, name: 'NotAllowedError' });
    const dialogs = collectDialogs(page);
    await openLightboxWithChart(page, testInfo);
    const { download, outPath, buf } = await downloadViaAnchor(page, testInfo, 'picker-sync-refused.png');
    expect(download.suggestedFilename()).toMatch(/^Snowball .*\.png$/);
    expect(pngDimensions(buf)).toEqual({ width: 2560, height: 1440 });
    const s = await sampleGeneric(page, outPath);
    expect(s.width).toBe(2560);
    expect(s.height).toBe(1440);
    // No marks: nothing black-with-white-edge at the 70% line spot.
    expect(s.lineDarkest).toBeGreaterThan(20);
    expect(dialogs).toEqual([]);
  });

  test('legacy displayable PNG (missing IEND, then bad IDAT CRC) downloads with its line mark', async ({ page }, testInfo) => {
    test.setTimeout(180000);
    await refusePicker(page);
    const dialogs = collectDialogs(page);
    await openLightboxWithChart(page, testInfo);
    await placeLineMark(page);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('chart-lightbox')).toBeHidden();

    for (const kind of ['png-no-iend', 'png-bad-crc']) {
      const swapped = await damageStoredOriginal(page, 'journal', kind);
      expect(swapped.type).toBe('image/png');
      await reopenJournalLightbox(page);
      await expect(page.locator('[data-testid="ann-mark"][data-ann-type="line"]')).toHaveCount(1);
      const { outPath, buf } = await downloadViaAnchor(page, testInfo, `legacy-${kind}.png`);
      expect(pngDimensions(buf)).toEqual({ width: 2560, height: 1440 });
      const s = await sampleGeneric(page, outPath);
      expect(s.lineDarkest).toBeLessThanOrEqual(6); // line baked in
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('chart-lightbox')).toBeHidden();
    }
    expect(dialogs).toEqual([]);
  });

  test('JPEG chart, then legacy JPEG missing EOI, downloads at native size with mark', async ({ page }, testInfo) => {
    test.setTimeout(180000);
    await refusePicker(page);
    const dialogs = collectDialogs(page);
    await openLightboxWithCanvasImage(page, 'image/jpeg', 1920, 1080);
    await placeLineMark(page);
    const first = await downloadViaAnchor(page, testInfo, 'jpeg-chart.png');
    expect(pngDimensions(first.buf)).toEqual({ width: 1920, height: 1080 });
    expect((await sampleGeneric(page, first.outPath)).lineDarkest).toBeLessThanOrEqual(30);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('chart-lightbox')).toBeHidden();

    const swapped = await damageStoredOriginal(page, 'journal', 'jpg-no-eoi');
    expect(swapped.type).toBe('image/jpeg');
    expect(swapped.after).toBe(swapped.before - 2);
    await reopenJournalLightbox(page);
    const second = await downloadViaAnchor(page, testInfo, 'legacy-jpeg-chart.png');
    expect(pngDimensions(second.buf)).toEqual({ width: 1920, height: 1080 });
    expect((await sampleGeneric(page, second.outPath)).lineDarkest).toBeLessThanOrEqual(30);
    expect(dialogs).toEqual([]);
  });

  test('WebP chart with no marks downloads as native-size PNG when picker refused', async ({ page }, testInfo) => {
    test.setTimeout(180000);
    await refusePicker(page);
    const dialogs = collectDialogs(page);
    await openLightboxWithCanvasImage(page, 'image/webp', 1600, 900);
    const { outPath, buf } = await downloadViaAnchor(page, testInfo, 'webp-chart.png');
    expect(pngDimensions(buf)).toEqual({ width: 1600, height: 900 });
    const s = await sampleGeneric(page, outPath);
    expect(s.width).toBe(1600);
    expect(s.height).toBe(900);
    expect(dialogs).toEqual([]);
  });

  test('large wide chart (6000x2000), no marks, picker refused: native-size PNG', async ({ page }, testInfo) => {
    test.setTimeout(180000);
    await refusePicker(page);
    const dialogs = collectDialogs(page);
    await openLightboxWithChart(page, testInfo, { width: 6000, height: 2000 });
    const { download, outPath, buf } = await downloadViaAnchor(page, testInfo, 'large-wide.png');
    expect(download.suggestedFilename()).toMatch(/^Snowball .*\.png$/);
    expect(buf.length).toBeGreaterThan(10000);
    expect(pngDimensions(buf)).toEqual({ width: 6000, height: 2000 });
    const s = await sampleGeneric(page, outPath);
    expect(s.width).toBe(6000);
    expect(s.height).toBe(2000);
    expect(dialogs).toEqual([]);
  });

  test('event detail fullscreen: picker refused falls back, line mark baked in', async ({ page }, testInfo) => {
    test.setTimeout(180000);
    await refusePicker(page);
    const dialogs = collectDialogs(page);
    await openEventLightbox(page, makeChartPng(1920, 1080));
    await placeLineMark(page);
    const { download, outPath, buf } = await downloadViaAnchor(page, testInfo, 'event-picker-refused.png');
    expect(download.suggestedFilename()).toBe('Snowball Budget Day.png');
    expect(pngDimensions(buf)).toEqual({ width: 1920, height: 1080 });
    expect((await sampleGeneric(page, outPath)).lineDarkest).toBeLessThanOrEqual(6);
    expect(dialogs).toEqual([]);
  });

  test('event detail fullscreen: legacy PNG missing IEND, no marks, picker refused', async ({ page }, testInfo) => {
    test.setTimeout(180000);
    await refusePicker(page);
    const dialogs = collectDialogs(page);
    await openEventLightbox(page, makeChartPng(1920, 1080), { damage: 'png-no-iend' });
    const { download, outPath, buf } = await downloadViaAnchor(page, testInfo, 'event-legacy.png');
    expect(download.suggestedFilename()).toBe('Snowball Budget Day.png');
    expect(pngDimensions(buf)).toEqual({ width: 1920, height: 1080 });
    const s = await sampleGeneric(page, outPath);
    expect(s.width).toBe(1920);
    expect(s.lineDarkest).toBeGreaterThan(20); // no marks
    expect(dialogs).toEqual([]);
  });

});
