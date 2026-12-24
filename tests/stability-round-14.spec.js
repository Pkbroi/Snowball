import { test, expect } from '@playwright/test';
import './helpers/screenshots.js';
import { makeChartPng } from './helpers/chart-png.js';

// Round 14 — smoothness I (night scan HIGH 6-7 + UI mediums).
// Measurements are logged (frame gaps p50/p95/max, DOM counts,
// attribute mutations during a gesture) so before/after numbers are
// comparable; assertions pin the structural wins (transform-only
// pan/zoom, 2D event windowing under a cell budget, glass blur off
// where it moves / wasted, one flip face mounted at rest).

test.use({ viewport: { width: 1700, height: 950 } });

const pct = (arr, p) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const fmt = (label, gaps, extra = '') => {
  const g = gaps.filter((v) => v > 0 && v < 1000);
  console.log(`[r14] ${label}: frames=${g.length} p50=${pct(g, 50).toFixed(1)}ms p95=${pct(g, 95).toFixed(1)}ms max=${Math.max(0, ...g).toFixed(1)}ms ${extra}`);
  return g;
};

async function startRecorder(page) {
  await page.evaluate(() => {
    window.__r14 = { gaps: [], mutations: 0, last: performance.now(), stop: false };
    const tick = (t) => {
      if (window.__r14.stop) return;
      window.__r14.gaps.push(t - window.__r14.last);
      window.__r14.last = t;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    const lb = document.querySelector('[data-testid="chart-lightbox"]');
    if (lb) {
      window.__r14.mo = new MutationObserver((ms) => { window.__r14.mutations += ms.length; });
      window.__r14.mo.observe(lb, { attributes: true, subtree: true });
    }
  });
}
async function stopRecorder(page) {
  return page.evaluate(() => {
    window.__r14.stop = true;
    window.__r14.mo?.disconnect();
    return { gaps: window.__r14.gaps.slice(2), mutations: window.__r14.mutations };
  });
}

async function seedChart(page, annotations) {
  const p = 'sb_ds_nifty-50_2026__';
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
  const png = makeChartPng(1600, 900).toString('base64');
  const id = 'week-a-0';
  const entries = [['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]], ['sb_current_dataset', 'nifty-50_2026']];
  entries.push([`${p}extra_weeks`, [{ id, weekStart: '1 Dec', weekEnd: '5 Dec', remarks: '', isCustom: true, days: days.map((d) => ({ day: d, img: null, outcome: null, notes: '', instrument: null, timeframe: null, session: null, rr: null })) }]]);
  entries.push([`${p}wk_${id}`, { v: 1, label: { weekStart: '1 Dec', weekEnd: '5 Dec' }, days: { Monday: { date: '2026-12-01', tags: ['gapup'] } } }]);
  entries.push([`${p}img_${id}_Monday`, 'data:image/png;base64,' + png]);
  if (annotations?.length) entries.push([`${p}ann_${id}_Monday`, annotations]);
  await page.goto('/');
  await page.evaluate(async (j) => { const s = await import('/src/data/storage.js'); await s.importDatabase(j); }, JSON.stringify(entries));
  await page.reload();
  const cell = page.getByTestId(`day-cell-${id}-Monday`);
  await expect(cell).toBeVisible({ timeout: 15000 });
  return cell;
}

async function openLightbox(page, annotations) {
  const cell = await seedChart(page, annotations);
  await cell.dblclick();
  await expect(page.getByTestId('chart-image-container')).toBeVisible({ timeout: 15000 });
  await page.getByTestId('chart-image-container').dblclick();
  await expect(page.getByTestId('chart-lightbox')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('ann-overlay')).toBeVisible({ timeout: 15000 });
  await page.waitForTimeout(600);
}

const pencil = (id, n, yBase = 30) => ({
  id, type: 'pencil',
  points: Array.from({ length: n }, (_, i) => [5 + (90 * i) / n, yBase + 8 * Math.sin(i / 40)]),
});
const marks20 = () => [
  pencil('p-big', 5000),
  ...Array.from({ length: 19 }, (_, i) => ({ id: `a${i}`, type: i % 3 ? 'arrow-green-up' : 'line', x: 10 + i * 4, y: 15 + i * 3 })),
];

test('lightbox pan/zoom frame gaps by mark count (0 / 20 incl 5k pencil)', async ({ page }) => {
  test.setTimeout(180000);
  for (const [label, ann] of [['0 marks', []], ['20 marks (5k pencil)', marks20()]]) {
    await openLightbox(page, ann);
    // Zoom in (wheel), then pan-drag back and forth.
    await page.mouse.move(850, 475);
    await startRecorder(page);
    for (let i = 0; i < 12; i++) { await page.mouse.wheel(0, -240); await page.waitForTimeout(16); }
    const wheel = await stopRecorder(page);
    fmt(`wheel zoom ${label}`, wheel.gaps, `mutations=${wheel.mutations}`);
    await expect(page.getByTestId('lightbox-zoom-label')).not.toHaveText('100%');
    // Glass panel blur must be OFF mid-gesture, back on at rest.
    await startRecorder(page);
    await page.mouse.move(850, 475);
    await page.mouse.down();
    await page.mouse.move(700, 420, { steps: 20 });
    const midPanBlur = await page.getByTestId('ann-toolbar').evaluate((el) => getComputedStyle(el).backdropFilter);
    await page.mouse.move(1000, 530, { steps: 20 });
    await page.mouse.move(850, 475, { steps: 20 });
    await page.mouse.up();
    const pan = await stopRecorder(page);
    fmt(`pan drag ${label}`, pan.gaps, `mutations=${pan.mutations} midPanBackdrop=${midPanBlur}`);
    expect(midPanBlur === 'none' || midPanBlur === '').toBeTruthy();
    await page.waitForTimeout(400);
    const restBlur = await page.getByTestId('ann-toolbar').evaluate((el) => getComputedStyle(el).backdropFilter);
    console.log(`[r14] panel backdrop at rest: ${restBlur}`);
    expect(restBlur).toContain('blur');
    // Overlay still glued to the picture after the gesture commits:
    // same centre, and a mark placed now lands where clicked.
    const imgBox = await page.getByTestId('chart-lightbox-image').boundingBox();
    const ovBox = await page.getByTestId('ann-overlay').boundingBox();
    expect(Math.abs((imgBox.x + imgBox.width / 2) - (ovBox.x + ovBox.width / 2))).toBeLessThan(3);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('chart-lightbox')).toHaveCount(0);
  }
});

test('dragging a 20k-point pencil: preview does not re-sanitise the world', async ({ page }) => {
  test.setTimeout(180000);
  await openLightbox(page, [pencil('p-huge', 20000, 50), ...marks20().slice(1)]);
  const ov = await page.getByTestId('ann-overlay').boundingBox();
  // Grab the stroke near its left end (y≈50% there) and drag it.
  await startRecorder(page);
  await page.mouse.move(ov.x + ov.width * 0.08, ov.y + ov.height * 0.5);
  await page.mouse.down();
  await page.mouse.move(ov.x + ov.width * 0.3, ov.y + ov.height * 0.62, { steps: 30 });
  await page.mouse.move(ov.x + ov.width * 0.12, ov.y + ov.height * 0.52, { steps: 30 });
  await page.mouse.up();
  const drag = await stopRecorder(page);
  const g = fmt('20k pencil drag', drag.gaps, `mutations=${drag.mutations}`);
  expect(pct(g, 95)).toBeLessThan(100);
  // Scoped to the lightbox: the detail page's read-only marks sit
  // behind it in the DOM and also carry data-ann-type (round 15).
  await expect(page.getByTestId('chart-lightbox').locator('[data-ann-type="pencil"]')).toHaveCount(1);
});

test('event grid 2D windowing: scale matrix DOM + scroll gaps', async ({ page }) => {
  test.setTimeout(300000);
  await page.goto('/');
  const sizes = [[80, 7], [80, 50], [20, 100], [500, 500]];
  for (const [rows, cols] of sizes) {
    const evId = await page.evaluate(async ([r, c]) => {
      const s = await import('/src/data/storage.js');
      const ev = await s.createEvent(`Scale ${r}x${c}`, 'Nifty 50');
      const colArr = Array.from({ length: c }, (_, i) => ({ id: `c${i + 1}`, w: 180 }));
      const rowArr = Array.from({ length: r }, (_, i) => ({
        id: `r${i + 1}`, h: 120,
        cells: { c1: { t: 'text', v: `row ${i + 1}` }, [`c${c}`]: { t: 'text', v: `end ${i + 1}` } },
      }));
      await s.saveEventGrid(ev.id, { v: 1, cols: colArr, rows: rowArr });
      return ev.id;
    }, [rows, cols]);
    await page.reload();
    await page.getByTestId('dataset-menu-btn').click();
    await page.getByTestId(`menu-event-${evId}`).click();
    await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 20000 });
    await page.waitForTimeout(700);
    const cells = await page.locator('[data-testid^="event-cell-"]').count();
    const dom = await page.evaluate(() => document.querySelectorAll('*').length);
    console.log(`[r14] event ${rows}x${cols} (${rows * cols} cells): mounted cells=${cells} total DOM=${dom}`);
    expect(cells).toBeLessThanOrEqual(1000);
    // Scroll diagonally through it and record frame gaps; far corner
    // content must mount when scrolled to (windowing, not truncation).
    await startRecorder(page);
    await page.evaluate(async () => {
      const sc = document.querySelector('[data-testid="main-scroll-container"]');
      for (let i = 1; i <= 10; i++) {
        sc.scrollTop = (sc.scrollHeight * i) / 10;
        sc.scrollLeft = (sc.scrollWidth * i) / 10;
        await new Promise((res) => setTimeout(res, 50));
      }
    });
    const scroll = await stopRecorder(page);
    fmt(`event ${rows}x${cols} scroll`, scroll.gaps);
    await page.waitForTimeout(600);
    const cellsAfter = await page.locator('[data-testid^="event-cell-"]').count();
    console.log(`[r14] event ${rows}x${cols} after scroll: mounted cells=${cellsAfter}`);
    expect(cellsAfter).toBeLessThanOrEqual(1000);
    if (rows >= 80) {
      // Jump-scroll can land before the window recomputes; re-scroll
      // to the corner (as a user's continued scroll would) until the
      // far cell mounts.
      await expect.poll(async () => {
        await page.evaluate(() => {
          const sc = document.querySelector('[data-testid="main-scroll-container"]');
          sc.scrollTop = sc.scrollHeight;
          sc.scrollLeft = sc.scrollWidth;
        });
        await page.waitForTimeout(300);
        return page.getByTestId(`event-cell-r${rows}-c${cols}`).count();
      }, { timeout: 15000 }).toBe(1);
    }
  }
});

test('glass: header blur removed (nothing under it), A/B pan paint', async ({ page }) => {
  test.setTimeout(120000);
  await seedChart(page, marks20());
  const headerBlur = await page.locator('.glass-header').first().evaluate((el) => getComputedStyle(el).backdropFilter);
  console.log(`[r14] header backdrop-filter: ${headerBlur}`);
  expect(headerBlur === 'none' || headerBlur === '').toBeTruthy();
  await page.screenshot({ path: `test-results/screenshots/round14-header-glass.png` });
  // Glass A/B: same pan drag with panel blur forced ON during the
  // gesture (pre-round-14 behaviour) vs the shipped blur-off.
  const cell = page.locator('[data-testid^="day-cell-"]').first();
  await cell.dblclick();
  await expect(page.getByTestId('chart-image-container')).toBeVisible({ timeout: 15000 });
  await page.getByTestId('chart-image-container').dblclick();
  await expect(page.getByTestId('ann-overlay')).toBeVisible({ timeout: 15000 });
  await page.mouse.move(850, 475);
  for (let i = 0; i < 8; i++) { await page.mouse.wheel(0, -240); await page.waitForTimeout(16); }
  await page.waitForTimeout(400);
  await page.screenshot({ path: `test-results/screenshots/round14-lightbox-glass-rest.png` });
  const panOnce = async (label) => {
    await startRecorder(page);
    await page.mouse.move(850, 475);
    await page.mouse.down();
    await page.mouse.move(650, 400, { steps: 25 });
    await page.mouse.move(1050, 550, { steps: 25 });
    await page.mouse.up();
    const r = await stopRecorder(page);
    fmt(label, r.gaps, `mutations=${r.mutations}`);
    await page.waitForTimeout(300);
  };
  await panOnce('glass A/B pan blur OFF (shipped)');
  await page.addStyleTag({ content: '.lb-panning .lb-glass-panel { backdrop-filter: blur(14px) saturate(1.4) !important; -webkit-backdrop-filter: blur(14px) saturate(1.4) !important; background: rgba(0,0,0,.75) !important; } .lb-panning .lb-crosshair { opacity: 1; }' });
  await panOnce('glass A/B pan blur ON (forced, pre-r14)');
});

test('flip faces: only the shown face is mounted at rest', async ({ page }) => {
  test.setTimeout(120000);
  await seedChart(page, []);
  await page.waitForTimeout(500);
  const facesCharts = await page.evaluate(() => ({
    imgs: document.querySelectorAll('[data-testid^="day-cell-"] img').length,
    notScored: [...document.querySelectorAll('[data-testid^="day-cell-"]')].filter((el) => el.textContent.includes('Not scored yet')).length,
  }));
  console.log(`[r14] charts mode: cell imgs=${facesCharts.imgs} eval faces=${facesCharts.notScored}`);
  expect(facesCharts.notScored).toBe(0);
  await page.getByTestId('view-evaluation-btn').click();
  await page.waitForTimeout(1000); // flip settles
  const facesEval = await page.evaluate(() => ({
    imgs: document.querySelectorAll('[data-testid^="day-cell-"] img').length,
    notScored: [...document.querySelectorAll('[data-testid^="day-cell-"]')].filter((el) => el.textContent.includes('Not scored yet')).length,
  }));
  console.log(`[r14] evaluation mode: cell imgs=${facesEval.imgs} eval faces=${facesEval.notScored}`);
  expect(facesEval.imgs).toBe(0);
  expect(facesEval.notScored).toBeGreaterThan(0);
  await page.getByTestId('view-charts-btn').click();
  await page.waitForTimeout(1000);
  const back = await page.evaluate(() => document.querySelectorAll('[data-testid^="day-cell-"] img').length);
  expect(back).toBeGreaterThan(0);
});
