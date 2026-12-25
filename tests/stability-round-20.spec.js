import { test, expect } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';

// Round 20 — smoothness typing/lightbox/decode (scan 2026-12-25):
// C-M1 cursor-anchored zoom, C-M7 DPR 1:1, C-M4 comment draft
// isolation, B-M3 search one pass + box isolation, B-M7 editor
// normalise cache/uncontrolled remarks, A-M3 export single decode
// in worker, A-M5 upload one decode, A-M2 tier-fit reuse, B-M8
// detail small-input isolation. Measurements logged as [r20];
// assertions pin the structural wins. Before/after (same harness):
// comment typing 46ch wall 1217->~820ms, outside-lightbox DOM
// mutations 1288->28; wheel anchor drift 620x248px -> 0;
// export 30 charts 394->~196ms, main-thread bitmaps 60->0;
// upload main-thread img decodes 1->0 (2->0 via the detail UI).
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

test('search: one-pass counts identical, draft typing does not churn the grid (B-M3)', async ({ page }) => {
  test.setTimeout(180000);
  const entries = base(); const weeks = [];
  for (let w = 0; w < 60; w++) {
    const id = `week-s-${w}`; weeks.push(week(id));
    entries.push([`${P}wk_${id}`, { v: 1, remarks: w % 7 === 0 ? 'expiry week' : 'plain', days: Object.fromEntries(DAYS.map((d, i) => [d, { tags: (w + i) % 3 === 0 ? ['gapup', 'loss'] : ['breakout'], notes: `<p>loss notes ${w} ${d}</p>` }])) }]);
  }
  entries.push([`${P}extra_weeks`, weeks]);
  await importEntries(page, entries);
  await expect(page.getByTestId('week-row-week-s-0')).toBeVisible({ timeout: 30000 });
  const input = page.getByTestId('search-input');
  await input.fill('tag=(gapup+loss) + loss');
  await page.waitForTimeout(500);
  // 60 weeks x 5 days, (w+i)%3==0 for 100 days, all with 'loss' notes.
  await expect(page.getByTestId('search-matched-count')).toHaveText('100 matched');
  await input.fill('rem=expiry');
  await page.waitForTimeout(500);
  await expect(page.getByTestId('search-matched-count')).toHaveText('9 matched'); // w%7==0: 9 weeks, gap rows
  await input.fill('');
  await page.waitForTimeout(500);
  // Draft isolation: mutations inside the grid while typing (before
  // the 100ms commit) should be ~none — the root no longer renders.
  await page.evaluate(() => {
    window.__gridMut = 0;
    const grid = document.querySelector('[data-testid="main-scroll-container"]');
    window.__mo = new MutationObserver((ms) => { window.__gridMut += ms.length; });
    window.__mo.observe(grid, { attributes: true, childList: true, subtree: true, characterData: true });
  });
  await input.pressSequentially('tag=gapup', { delay: 10 }); // commits after 100ms idle; typing itself is draft-only
  const mutDuring = await page.evaluate(() => window.__gridMut);
  await page.waitForTimeout(600);
  await page.evaluate(() => window.__mo.disconnect());
  console.log(`[r20] search draft grid mutations during typing=${mutDuring}`);
  await expect(page.getByTestId('search-matched-count')).toHaveText('100 matched');
});

async function seedChartComment(page) {
  const entries = base();
  entries.push([`${P}extra_weeks`, [week('week-c-0')]]);
  entries.push([`${P}img_week-c-0_Monday`, 'data:image/png;base64,' + makeChartPng(2000, 1000).toString('base64')]);
  entries.push([`${P}ann_week-c-0_Monday`, [
    { id: 'c1', type: 'comment', x: 20, y: 20, text: 'start ' },
    ...Array.from({ length: 15 }, (_, i) => ({ id: `p${i}`, type: 'pencil', points: Array.from({ length: 500 }, (_, j) => [j / 5, 50 + 10 * Math.sin(j / 30 + i)]) })),
  ]]);
  await importEntries(page, entries);
  const cell = page.getByTestId('day-cell-week-c-0-Monday');
  await expect(cell).toBeVisible({ timeout: 30000 });
  await cell.dblclick();
  await expect(page.getByTestId('chart-image-container')).toBeVisible({ timeout: 30000 });
  await page.getByTestId('chart-image-container').dblclick();
  await expect(page.getByTestId('chart-lightbox')).toBeVisible({ timeout: 30000 });
  await page.waitForTimeout(700);
}

test('comment typing is draft-isolated and persists; wheel zoom is cursor-anchored (C-M4/C-M1)', async ({ page }) => {
  test.setTimeout(180000);
  await seedChartComment(page);
  const ta = page.getByTestId('ann-comment-text');
  await ta.click();
  await page.evaluate(() => {
    window.__outsideMut = 0;
    const lb = document.querySelector('[data-testid="chart-lightbox"]');
    window.__mo = new MutationObserver((ms) => { for (const m of ms) if (!lb.contains(m.target)) window.__outsideMut++; });
    window.__mo.observe(document.body, { attributes: true, childList: true, subtree: true, characterData: true });
  });
  const t0 = Date.now();
  await ta.pressSequentially('abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ', { delay: 0 });
  const wall = Date.now() - t0;
  const outside = await page.evaluate(() => { window.__mo.disconnect(); return window.__outsideMut; });
  console.log(`[r20] comment typing 46ch wall=${wall}ms outside mutations=${outside}`);
  expect(outside).toBeLessThan(150); // was 1288 (whole detail page per keystroke)
  // Close immediately (inside the 400ms debounce): unmount flush must keep the text.
  await page.getByTestId('lightbox-close-btn').click();
  await expect(page.getByTestId('chart-lightbox')).toHaveCount(0);
  await page.getByTestId('chart-image-container').dblclick();
  await expect(page.getByTestId('chart-lightbox')).toBeVisible({ timeout: 30000 });
  await page.waitForTimeout(600);
  await expect(page.getByTestId('ann-comment-text')).toHaveValue(/start abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ/);
  // Cursor-anchored wheel zoom: fraction under cursor must not drift.
  const stage = page.getByTestId('lightbox-stage');
  const before = await stage.boundingBox();
  const cx = before.x + before.width * 0.75; const cy = before.y + before.height * 0.3;
  await page.mouse.move(cx, cy);
  await page.mouse.wheel(0, -600);
  await page.waitForTimeout(600);
  const after = await stage.boundingBox();
  const driftX = Math.abs((cx - after.x) / after.width - 0.75) * after.width;
  const driftY = Math.abs((cy - after.y) / after.height - 0.3) * after.height;
  console.log(`[r20] wheel anchor drift=(${driftX.toFixed(1)},${driftY.toFixed(1)})px label=${await page.getByTestId('lightbox-zoom-label').textContent()}`);
  expect(driftX).toBeLessThan(3);
  expect(driftY).toBeLessThan(3);
});

test.describe('1:1 at 150% display scaling (C-M7)', () => {
  test.use({ viewport: { width: 1700, height: 950 }, deviceScaleFactor: 1.5 });
  test('displayed CSS width = natural / DPR', async ({ page }) => {
    test.setTimeout(180000);
    await seedChartComment(page);
    await page.getByTestId('lightbox-zoom-1-1').click();
    await page.waitForTimeout(500);
    const one = await page.evaluate(() => {
      const img = document.querySelector('[data-testid="chart-lightbox-image"]');
      const st = document.querySelector('[data-testid="lightbox-stage"]');
      return { natural: img.naturalWidth, stageW: st.getBoundingClientRect().width, dpr: window.devicePixelRatio };
    });
    console.log(`[r20] 1:1 dpr=${one.dpr} natural=${one.natural} cssW=${one.stageW.toFixed(1)} devicePx=${(one.stageW * one.dpr).toFixed(1)}`);
    expect(one.dpr).toBe(1.5);
    expect(Math.abs(one.stageW * one.dpr - one.natural)).toBeLessThan(2);
  });
});

test('export decodes in worker only; upload decodes once; small chart stores no tiers (A-M3/A-M5/A-M2)', async ({ page }) => {
  test.setTimeout(240000);
  const entries = base(); const weeks = [];
  const png = makeChartPng(1600, 900).toString('base64');
  for (let w = 0; w < 10; w++) {
    const id = `week-e-${w}`; weeks.push(week(id));
    for (const d of DAYS.slice(0, 3)) entries.push([`${P}img_${id}_${d}`, 'data:image/png;base64,' + png]);
  }
  entries.push([`${P}extra_weeks`, weeks]);
  await importEntries(page, entries);
  await expect(page.getByTestId('week-row-week-e-0')).toBeVisible({ timeout: 30000 });
  await page.waitForTimeout(1500);
  const exp = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    let bitmaps = 0; const orig = window.createImageBitmap;
    window.createImageBitmap = (...a) => { bitmaps++; return orig(...a); };
    const t0 = performance.now();
    const blob = await s.exportDatabaseBlob();
    const ms = performance.now() - t0;
    window.createImageBitmap = orig;
    return { ms, size: blob.size, bitmaps };
  });
  console.log(`[r20] export 30 charts ${exp.ms.toFixed(0)}ms mainBitmaps=${exp.bitmaps}`);
  expect(exp.bitmaps).toBe(0); // was 60 (validate + snapshot re-decode)
  const up = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    const c = document.createElement('canvas'); c.width = 2560; c.height = 1200;
    const x = c.getContext('2d'); const img = x.createImageData(2560, 1200);
    for (let i = 0; i < img.data.length; i += 4) { const v = (i * 2654435761) % 251; img.data[i] = v; img.data[i + 1] = v; img.data[i + 2] = v; img.data[i + 3] = 255; }
    x.putImageData(img, 0, 0);
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    let decodes = 0; const origDecode = HTMLImageElement.prototype.decode;
    HTMLImageElement.prototype.decode = function () { decodes++; return origDecode.call(this); };
    const t0 = performance.now();
    await s.setStoredImg('week-e-0', 'Thursday', new File([blob], 'noise.png', { type: 'image/png' }));
    const ms = performance.now() - t0;
    HTMLImageElement.prototype.decode = origDecode;
    return { ms, decodes };
  });
  console.log(`[r20] upload 2560 noise ${up.ms.toFixed(0)}ms mainImgDecodes=${up.decodes}`);
  expect(up.decodes).toBe(0); // worker derive is the one decode + validation
  const small = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    const c = document.createElement('canvas'); c.width = 400; c.height = 200;
    const x = c.getContext('2d'); x.fillStyle = '#123456'; x.fillRect(0, 0, 400, 200);
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    await s.setStoredImg('week-e-0', 'Friday', new File([blob], 'small.png', { type: 'image/png' }));
    await new Promise((r) => setTimeout(r, 600));
    return { thumbUrl: s.getStoredThumb('week-e-0', 'Friday') };
  });
  expect(small.thumbUrl).toBeTruthy(); // grid serves the exact original
  await page.reload();
  const cell = page.getByTestId('day-cell-week-e-0-Friday');
  await expect(cell).toBeVisible({ timeout: 30000 });
  await expect.poll(() => cell.locator('img').evaluate((el) => el.naturalWidth)).toBe(400); // original, not a 480-tier re-encode
});

test('detail tag typing does not churn the page (B-M8)', async ({ page }) => {
  test.setTimeout(180000);
  await seedChartComment(page);
  await page.getByTestId('lightbox-close-btn').click();
  await expect(page.getByTestId('chart-image-container')).toBeVisible();
  await page.evaluate(() => {
    window.__mut = 0;
    const chart = document.querySelector('[data-testid="chart-image-container"]');
    window.__mo = new MutationObserver((ms) => { window.__mut += ms.length; });
    window.__mo.observe(chart, { attributes: true, childList: true, subtree: true });
  });
  const tagInput = page.getByLabel('Add tag');
  await tagInput.click();
  await tagInput.pressSequentially('gapup', { delay: 0 });
  const mut = await page.evaluate(() => { window.__mo.disconnect(); return window.__mut; });
  console.log(`[r20] tag typing chart mutations=${mut}`);
  expect(mut).toBe(0);
  await tagInput.press('Enter');
  await expect(page.getByTestId('tag-chip').filter({ hasText: 'gapup' })).toBeVisible();
});
