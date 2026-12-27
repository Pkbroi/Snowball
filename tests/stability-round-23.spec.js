import { test, expect } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';
import { OUT } from './helpers/screenshots.js';

// Round 23 events replica correctness (scan 2026-12-27 B1, B2/A-M2,
// B3, B7, B8, B10, B11, B12) + user detail fixes: top text in the
// header space above the chart, chart+notes centred, high-res
// (1600px medium) inline chart.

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

test('detail: contain marks, 1600px medium, centred, header top row, tag reset/escape, scroll/focus/session', async ({ page }) => {
  test.setTimeout(240000);
  await seedBase(page);
  const png = makeChartPng(2400, 600); // 4:1 — letterboxed in detail frame
  const evId = await page.evaluate(async ({ pngB64 }) => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Budget Day', 'Nifty 50');
    const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
    await s.setEventCellImage(ev.id, 'r1', 'c2', new File([bytes], 'chart.png', { type: 'image/png' }));
    await s.setEventCellImage(ev.id, 'r1', 'c3', new File([bytes], 'chart2.png', { type: 'image/png' }));
    const g = await s.getEventGrid(ev.id);
    g.cols[1].heading = 'Open';
    // Tall grid so scroll restore is observable.
    for (let i = 5; i <= 30; i++) g.rows.push({ id: `r${i}`, h: 120, cells: {} });
    g.rows[0].cells.c2 = {
      t: 'image',
      ann: [
        { id: 'm1', type: 'line', y: 50 },
        { id: 'm2', type: 'arrow-green-up', x: 25, y: 80 },
      ],
      detail: { notes: '<p>Strong open</p>', tags: ['gapup'] },
    };
    g.rows[0].cells.c3 = { t: 'image', detail: { notes: '', tags: ['loss'] } };
    g.rows[9].cells.c2 = { t: 'image', empty: true, detail: { notes: '<p>deep</p>', tags: [] } };
    await s.saveEventGrid(ev.id, g);
    return ev.id;
  }, { pngB64: png.toString('base64') });
  await page.reload();
  await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible({ timeout: 30000 });
  await openEvent(page, evId);

  // B11: grid img eager + priority split.
  const gridImg = page.getByTestId('event-cell-r1-c2').locator('img');
  await expect(gridImg).toBeVisible();
  await expect(gridImg).toHaveAttribute('loading', 'eager');
  await expect(gridImg).toHaveAttribute('fetchpriority', /high|low/);

  await page.getByTestId('event-cell-r1-c2').dblclick();
  await expect(page.getByTestId('event-detail')).toBeVisible();
  await expect(page.getByTestId('event-detail-title')).toContainText('Open');
  // Focus moved to Back on open (B7).
  await expect(page.getByTestId('event-detail-back')).toBeFocused();

  // B2: inline chart is the 1600px medium (2400 -> 1600), not 480 thumb.
  await expect.poll(async () => page.getByTestId('event-detail-img')
    .evaluate((el) => el.naturalWidth), { timeout: 30000 }).toBe(1600);

  // B1: marks overlay sits on the letterboxed picture rect.
  await expect(page.getByTestId('event-detail-ann-overlay')).toBeVisible();
  const geom = await page.evaluate(() => {
    const frame = document.querySelector('[data-testid="event-detail-chart"]').getBoundingClientRect();
    const overlay = document.querySelector('[data-testid="event-detail-ann-overlay"]').getBoundingClientRect();
    const detail = document.querySelector('[data-testid="event-detail"]').getBoundingClientRect();
    const back = document.querySelector('[data-testid="event-detail-back"]').getBoundingClientRect();
    return { frame, overlay, detail, back, vw: window.innerWidth };
  });
  // 4:1 picture: full frame width, quarter height, centred vertically.
  expect(Math.abs(geom.overlay.width - geom.frame.width)).toBeLessThan(2);
  expect(Math.abs(geom.overlay.height - geom.frame.width / 4)).toBeLessThan(2);
  expect(Math.abs((geom.overlay.top - geom.frame.top)
    - (geom.frame.height - geom.overlay.height) / 2)).toBeLessThan(2);
  // Centred on screen (user fix) and top text in header space:
  // Back sits above the chart with no extra blank row between.
  expect(Math.abs((geom.detail.left + geom.detail.width / 2) - geom.vw / 2)).toBeLessThan(24);
  expect(geom.back.bottom).toBeLessThanOrEqual(geom.frame.top);
  expect(geom.frame.top - geom.back.bottom).toBeLessThan(48);
  await page.screenshot({ path: `${OUT}/event-detail-fixed-wide.png` });

  // Narrow: still centred, chart fully on screen.
  await page.setViewportSize({ width: 1100, height: 850 });
  await page.waitForTimeout(400);
  const narrow = await page.evaluate(() => {
    const detail = document.querySelector('[data-testid="event-detail"]').getBoundingClientRect();
    const frame = document.querySelector('[data-testid="event-detail-chart"]').getBoundingClientRect();
    return { detail, frame, vw: window.innerWidth };
  });
  expect(Math.abs((narrow.detail.left + narrow.detail.width / 2) - narrow.vw / 2)).toBeLessThan(24);
  expect(narrow.frame.left).toBeGreaterThanOrEqual(0);
  expect(narrow.frame.right).toBeLessThanOrEqual(narrow.vw + 1);
  await page.screenshot({ path: `${OUT}/event-detail-fixed-narrow.png` });
  await page.setViewportSize({ width: 1700, height: 950 });

  // B8: Escape cancels a tag edit (blur must not commit it).
  await page.getByTestId('event-detail-tag-gapup').click({ button: 'right' });
  const edit = page.getByTestId('event-detail-tag-edit');
  await expect(edit).toBeVisible();
  await edit.fill('changed');
  await edit.press('Escape');
  await expect(page.getByTestId('event-detail-tag-gapup')).toBeVisible();
  await expect(page.getByTestId('event-detail-tag-changed')).toHaveCount(0);

  // B8: tag draft does not carry across prev/next.
  await page.getByTestId('event-detail-tag-add').fill('drafttag');
  await page.getByTestId('event-detail-next').click();
  await expect(page.getByTestId('event-detail-tag-loss')).toBeVisible();
  await expect(page.getByTestId('event-detail-tag-add')).toHaveValue('');
  await page.getByTestId('event-detail-prev').click();
  await expect(page.getByTestId('event-detail-tag-gapup')).toBeVisible();
  await expect(page.getByTestId('event-detail-tag-add')).toHaveValue('');

  // B7 session: reload while detail open returns to the detail.
  await page.reload();
  await expect(page.getByTestId('event-detail')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('event-detail-tag-gapup')).toBeVisible();
  await page.getByTestId('event-detail-back').click();
  await expect(page.getByTestId('event-heading-row')).toBeVisible();
  // Focus returned to the cell.
  await expect(page.getByTestId('event-cell-r1-c2')).toBeFocused();

  // B7 scroll: open from deep in the grid, Back lands back there.
  await page.evaluate(() => {
    document.querySelector('[data-testid="event-cell-r10-c2"]')
      .scrollIntoView({ block: 'center' });
  });
  await page.waitForTimeout(400);
  const scrollBefore = await page.evaluate(() => document
    .querySelector('[data-testid="main-scroll-container"]').scrollTop);
  expect(scrollBefore).toBeGreaterThan(300);
  await page.getByTestId('event-cell-r10-c2').dblclick();
  await expect(page.getByTestId('event-detail')).toBeVisible();
  await page.getByTestId('event-detail-back').click();
  await expect(page.getByTestId('event-heading-row')).toBeVisible();
  await page.waitForTimeout(500);
  const scrollAfter = await page.evaluate(() => document
    .querySelector('[data-testid="main-scroll-container"]').scrollTop);
  expect(Math.abs(scrollAfter - scrollBefore)).toBeLessThan(160);
  await expect(page.getByTestId('event-cell-r10-c2')).toBeFocused();
});

test('heading menu, side labels, delete guard, legacy detail, cap/window', async ({ page }) => {
  test.setTimeout(240000);
  await seedBase(page);
  const ids = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Guard Event', 'Nifty 50');
    // Legacy 2-column grid with detail in a notes column.
    const legacy = await s.createEvent('Legacy Two', 'Nifty 50');
    await s.saveEventGrid(legacy.id, {
      v: 1,
      cols: [{ id: 'a', w: 300 }, { id: 'b', w: 300 }],
      rows: [{ id: 'x', h: 120, cells: { a: { t: 'text', v: 'old note', detail: { notes: '<p>kept</p>', tags: ['old'] } } } }],
    });
    // 3-column grid, detail in first column: deleting the only
    // chart column would strand it.
    const three = await s.createEvent('Three Col', 'Nifty 50');
    await s.saveEventGrid(three.id, {
      v: 1,
      cols: [{ id: 'a', w: 200 }, { id: 'b', w: 225 }, { id: 'c', w: 200 }],
      rows: [{ id: 'x', h: 120, cells: { a: { t: 'image', empty: true, detail: { notes: '<p>d</p>', tags: [] } } } }],
    });
    // 500-column cap grid.
    const wide = await s.createEvent('Wide Cap', 'Nifty 50');
    await s.saveEventGrid(wide.id, {
      v: 1,
      cols: Array.from({ length: 500 }, (_, i) => ({ id: `c${i}`, w: 225, heading: '' })),
      rows: Array.from({ length: 4 }, (_, i) => ({ id: `r${i}`, h: 120, cells: {} })),
    });
    return { evId: ev.id, legacyId: legacy.id, threeId: three.id, wideId: wide.id };
  });
  await page.reload();
  await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible({ timeout: 30000 });
  await openEvent(page, ids.evId);

  // B10: heading right-click is a column menu — no Delete row.
  await page.getByTestId('event-heading-c2').click({ button: 'right' });
  await expect(page.getByTestId('ev-ctx-menu')).toBeVisible();
  await expect(page.getByTestId('ev-ctx-del-row')).toHaveCount(0);
  await expect(page.getByTestId('ev-ctx-del-col')).toBeEnabled();
  await page.keyboard.press('Escape');

  // B10/B3: first column — add-left + delete disabled with reasons.
  await page.getByTestId('event-cell-r1-c1').click({ button: 'right' });
  await expect(page.getByTestId('ev-ctx-add-left')).toBeDisabled();
  await expect(page.getByTestId('ev-ctx-add-right')).toBeEnabled();
  await expect(page.getByTestId('ev-ctx-del-col')).toBeDisabled();
  await expect(page.getByTestId('ev-ctx-del-col')).toHaveAttribute('title', /fixed/);
  await page.keyboard.press('Escape');
  // Last column — add-right disabled.
  await page.getByTestId('event-cell-r1-c7').click({ button: 'right' });
  await expect(page.getByTestId('ev-ctx-add-right')).toBeDisabled();
  await expect(page.getByTestId('ev-ctx-add-left')).toBeEnabled();
  await page.keyboard.press('Escape');

  // B11 dragover ring + Alt+Arrow resize (debounced save lands).
  await page.evaluate(() => {
    const el = document.querySelector('[data-testid="event-cell-r2-c2"]');
    const dt = new DataTransfer();
    el.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    el.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
  });
  await expect(page.getByTestId('event-cell-r2-c2')).toHaveClass(/ring-\[#2962ff\]/);
  await page.getByTestId('event-cell-r1-c2').focus();
  await page.keyboard.press('Alt+ArrowRight');
  await page.keyboard.press('Alt+ArrowRight');
  await page.waitForTimeout(900);
  const colW = await page.evaluate(async (id) => {
    const s = await import('/src/data/storage.js');
    return (await s.getEventGrid(id)).cols[1].w;
  }, ids.evId);
  expect(colW).toBe(245); // 225 + 2x10

  // Legacy 2-col: display preserved, detail reachable.
  await openEvent(page, ids.legacyId);
  await expect(page.getByTestId('event-grid')).toContainText('1 row · 2 columns');
  await expect(page.getByTestId('event-cell-x-a')).toContainText('old note');
  await page.getByTestId('event-cell-x-a').dblclick();
  await expect(page.getByTestId('event-detail')).toBeVisible();
  await expect(page.getByTestId('event-detail-tag-old')).toBeVisible();
  await page.getByTestId('event-detail-back').click();

  // B3 strand guard.
  await openEvent(page, ids.threeId);
  await page.getByTestId('event-cell-x-b').click({ button: 'right' });
  await expect(page.getByTestId('ev-ctx-del-col')).toBeDisabled();
  await expect(page.getByTestId('ev-ctx-del-col')).toHaveAttribute('title', /strand/);
  await page.keyboard.press('Escape');

  // B10 cap + heading windowing/tab stops.
  await openEvent(page, ids.wideId);
  await expect(page.getByTestId('event-grid')).toContainText('500 columns');
  const headingCount = await page.locator('[data-testid^="event-heading-input-"]').count();
  expect(headingCount).toBeLessThan(100);
  const tabStops = await page.evaluate(() => [...document
    .querySelectorAll('[data-testid^="event-heading-input-"]')]
    .filter((el) => el.tabIndex === 0).length);
  expect(tabStops).toBe(1);
  await page.locator('[data-testid^="event-cell-r0-"]').first().click({ button: 'right' });
  await expect(page.getByTestId('ev-ctx-add-right')).toBeDisabled();
  await expect(page.getByTestId('ev-ctx-add-right')).toHaveAttribute('title', /maximum 500/);
  await page.keyboard.press('Escape');
});

test('kbNav ArrowRight crosses the event column window', async ({ page }) => {
  test.setTimeout(240000);
  await seedBase(page);
  const evId = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Wide Kb', 'Nifty 50');
    await s.saveEventGrid(ev.id, {
      v: 1,
      cols: Array.from({ length: 60 }, (_, i) => ({ id: `c${i}`, w: 225, heading: '' })),
      rows: Array.from({ length: 30 }, (_, i) => ({ id: `r${i}`, h: 120, cells: {} })),
    });
    return ev.id;
  });
  await page.reload();
  await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible({ timeout: 30000 });
  await openEvent(page, evId);
  const mountedCols = await page.getByTestId('event-grid-body')
    .getAttribute('data-mounted-cols');
  await page.getByTestId('event-cell-r0-c1').focus();
  for (let i = 0; i < 25; i++) {
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(60);
  }
  await page.waitForTimeout(600);
  const state = await page.evaluate(() => ({
    col: Number(document.activeElement?.dataset?.kbCol),
    row: Number(document.activeElement?.dataset?.kbRow),
    scrollLeft: document.querySelector('[data-testid="main-scroll-container"]').scrollLeft,
  }));
  // Crossed well past the first mounted window, same row, scrolled.
  expect(state.row).toBe(0);
  expect(state.col).toBeGreaterThanOrEqual(20);
  expect(state.scrollLeft).toBeGreaterThan(0);
  expect(Number(mountedCols)).toBeLessThan(60);
});
