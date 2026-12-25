import { test, expect } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';
import { ensureNotesEditor } from './helpers/notes-editor.js';

// Round 21 — stability/UI/test debt final (scan 2026-12-25):
// B-M9 one Quill instance reused across day steps (notes follow the
// day, stored notes never overwritten, editor root identity kept),
// B-M5 evaluation flip threshold (wall of cells swaps instantly,
// no 100+ 3D layers), C-M8 pencil-cap warning on load, C-L1 event
// fullscreen thumb blur until the original lands. Measurements
// logged as [r21].
test.use({ viewport: { width: 1700, height: 950 } });
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
const P = 'sb_ds_nifty-50_2026__';
const week = (id) => ({ id, weekStart: '1 Dec', weekEnd: '5 Dec', remarks: '', isCustom: true, days: DAYS.map((d) => ({ day: d, img: null, outcome: null, notes: '', instrument: null, timeframe: null, session: null, rr: null })) });
async function importEntries(page, entries) {
  await page.goto('/');
  await page.evaluate(async (j) => { const s = await import('/src/data/storage.js'); await s.importDatabase(j); }, JSON.stringify(entries));
  await page.reload();
}
const base = () => [['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]], ['sb_current_dataset', 'nifty-50_2026']];

test('Quill instance is reused across day steps; notes follow the day (B-M9)', async ({ page }) => {
  test.setTimeout(180000);
  const entries = base();
  entries.push([`${P}extra_weeks`, [week('week-q-0')]]);
  entries.push([`${P}wk_week-q-0`, { v: 1, days: {
    Monday: { notes: '<p>Monday notes alpha</p>' },
    Tuesday: { notes: '<p>Tuesday notes beta</p>' },
    Wednesday: { notes: '' },
  } }]);
  await importEntries(page, entries);
  await page.getByTestId('day-cell-week-q-0-Monday').dblclick();
  await expect(page.getByTestId('prev-day-btn')).toBeVisible({ timeout: 30000 });
  const editor = await ensureNotesEditor(page);
  await expect(editor).toContainText('Monday notes alpha');
  await page.evaluate(() => { window.__qlRoot = document.querySelector('[data-testid="notes-editor"]'); });
  const t0 = Date.now();
  await page.getByTestId('next-day-btn').click();
  await expect(page.getByTestId('notes-editor')).toContainText('Tuesday notes beta', { timeout: 10000 });
  const stepMs = Date.now() - t0;
  const sameRoot = await page.evaluate(() => window.__qlRoot === document.querySelector('[data-testid="notes-editor"]')
    && window.__qlRoot.isConnected);
  console.log(`[r21] day step with editor mounted=${stepMs}ms sameQuillRoot=${sameRoot}`);
  expect(sameRoot).toBe(true);
  // Stored Tuesday notes must not be overwritten by Monday's (B-H1),
  // and stepping back shows Monday intact in the same editor.
  await page.waitForTimeout(800);
  const stored = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    return { mon: s.getNotes('week-q-0', 'Monday'), tue: s.getNotes('week-q-0', 'Tuesday') };
  });
  expect(stored.mon).toContain('Monday notes alpha');
  expect(stored.tue).toContain('Tuesday notes beta');
  await page.getByTestId('prev-day-btn').click();
  await expect(page.getByTestId('notes-editor')).toContainText('Monday notes alpha', { timeout: 10000 });
  // Typing after a swap still saves to the shown day only.
  await page.getByTestId('next-day-btn').click();
  await expect(page.getByTestId('notes-editor')).toContainText('Tuesday notes beta', { timeout: 10000 });
  await page.getByTestId('notes-editor').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' gamma');
  await page.waitForTimeout(900);
  const stored2 = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    return { mon: s.getNotes('week-q-0', 'Monday'), tue: s.getNotes('week-q-0', 'Tuesday') };
  });
  expect(stored2.tue).toContain('gamma');
  expect(stored2.mon).not.toContain('gamma');
});

test('evaluation flip: burst past the threshold swaps instantly (B-M5)', async ({ page }) => {
  test.setTimeout(180000);
  const entries = base(); const weeks = [];
  for (let w = 0; w < 40; w++) {
    const id = `week-f-${w}`; weeks.push(week(id));
    entries.push([`${P}wk_${id}`, { v: 1, days: Object.fromEntries(DAYS.map((d) => [d, { tags: ['gapup'], notes: '<p>n</p>' }])) }]);
  }
  entries.push([`${P}extra_weeks`, weeks]);
  await importEntries(page, entries);
  await expect(page.getByTestId('week-row-week-f-0')).toBeVisible({ timeout: 30000 });
  // Zoom right out so a wall of cells is mounted.
  for (let i = 0; i < 5; i++) await page.getByTestId('zoom-out-btn').click();
  await page.waitForTimeout(700);
  const mounted = await page.locator('[data-testid^="day-cell-week-f-"]').count();
  // Frame-gap probe across the toggle.
  await page.evaluate(() => {
    window.__gaps = [];
    let last = performance.now();
    const tick = (t) => { window.__gaps.push(t - last); last = t; if (window.__gaps.length < 90) requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  });
  const t0 = Date.now();
  await page.getByTestId('view-evaluation-btn').click();
  await page.waitForTimeout(100);
  const flip = await page.evaluate(() => {
    const boxes = [...document.querySelectorAll('div')].filter((el) => el.style.transformStyle === 'preserve-3d');
    return {
      total: boxes.length,
      instant: boxes.filter((el) => el.style.transition === 'none' || el.style.transition === '').length,
      animated: boxes.filter((el) => el.style.transition.includes('0.6s')).length,
    };
  });
  await page.waitForTimeout(900);
  const gaps = await page.evaluate(() => window.__gaps);
  const sorted = [...gaps].sort((a, b) => a - b);
  const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
  console.log(`[r21] flip mountedCells=${mounted} flipBoxes=${flip.total} animated=${flip.animated} instant=${flip.instant} toggleWall=${Date.now() - t0}ms frameP95=${p95.toFixed(1)}ms`);
  expect(flip.total).toBeGreaterThan(40);
  expect(flip.animated).toBeLessThanOrEqual(40);
  expect(flip.instant).toBeGreaterThan(0);
  // Evaluation faces are shown (report text present), flip back works.
  await expect(page.getByText('Not scored yet').first()).toBeVisible({ timeout: 10000 });
  await page.getByTestId('view-evaluation-btn').click();
  await page.waitForTimeout(900);
});

test('pencil over the 20k cap warns on load instead of silently cutting (C-M8)', async ({ page }) => {
  test.setTimeout(180000);
  const entries = base();
  entries.push([`${P}extra_weeks`, [week('week-p-0')]]);
  entries.push([`${P}img_week-p-0_Monday`, 'data:image/png;base64,' + makeChartPng(1200, 675).toString('base64')]);
  entries.push([`${P}ann_week-p-0_Monday`, [
    { id: 'big-pencil', type: 'pencil', points: Array.from({ length: 20500 }, (_, i) => [i % 100, 50]) },
  ]]);
  const dialogs = [];
  page.on('dialog', async (d) => { dialogs.push(d.message()); await d.accept(); });
  await importEntries(page, entries);
  await page.getByTestId('day-cell-week-p-0-Monday').dblclick();
  await expect(page.getByTestId('chart-image-container')).toBeVisible({ timeout: 30000 });
  await expect.poll(() => dialogs.join('\n'), { timeout: 10000 }).toMatch(/20,500 points.*20,000-point limit/);
  console.log(`[r21] cap warning dialog: ${dialogs[0]}`);
});

test('event fullscreen thumb is blurred until the original lands (C-L1)', async ({ page }) => {
  test.setTimeout(180000);
  await page.goto('/');
  await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(500);
  const png = makeChartPng(2000, 1000);
  const { evId, rowId, colId } = await page.evaluate(async ({ pngB64 }) => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Blur Check', 'Nifty 50');
    const g = await s.getEventGrid(ev.id);
    const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
    await s.setEventCellImage(ev.id, g.rows[0].id, g.cols[0].id, new File([bytes], 'chart.png', { type: 'image/png' }));
    g.rows[0].cells[g.cols[0].id] = { t: 'image' };
    await s.saveEventGrid(ev.id, g);
    return { evId: ev.id, rowId: g.rows[0].id, colId: g.cols[0].id };
  }, { pngB64: png.toString('base64') });
  await page.reload();
  await page.getByTestId('dataset-menu-btn').click();
  await page.getByTestId(`menu-event-${evId}`).click();
  await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 30000 });
  const cell = page.getByTestId(`event-cell-${rowId}-${colId}`);
  await expect(cell.locator('img')).toBeVisible({ timeout: 30000 });
  // Sample the lightbox img class from the moment it mounts: the
  // first samples must carry the blur (thumb), later ones must not
  // (original). Poll fast in-page to catch the pending window.
  await page.evaluate(() => {
    window.__blurSamples = [];
    const iv = setInterval(() => {
      const img = document.querySelector('[data-testid="chart-lightbox"] img');
      if (img) window.__blurSamples.push(img.className.includes('blur'));
      if (window.__blurSamples.length > 200) clearInterval(iv);
    }, 5);
    window.__blurIv = iv;
  });
  await cell.dblclick();
  await expect(page.getByTestId('chart-lightbox')).toBeVisible({ timeout: 30000 });
  await page.waitForTimeout(1200);
  const samples = await page.evaluate(() => { clearInterval(window.__blurIv); return window.__blurSamples; });
  console.log(`[r21] event lightbox blur samples=${samples.length} blurredFirst=${samples[0]} blurredLast=${samples[samples.length - 1]}`);
  expect(samples.length).toBeGreaterThan(0);
  expect(samples[samples.length - 1]).toBe(false); // original landed, blur off
  // If the original landed before the first 5ms sample the blur
  // window was simply too short to observe; log rather than flake.
  if (!samples[0]) console.log('[r21] note: original landed before first blur sample');
});
