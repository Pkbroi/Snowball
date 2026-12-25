import { test, expect } from '@playwright/test';

// Round 19 — smoothness transitions + journal cell crop fix.
// USER: first-page cells cut a little of the chart's left edge
// (object-cover cropped wide charts). B-H2 cell open, B-M1 zoom
// remount mitigation, B-M2 restore cancel, C-M2 event visibleKeys.

async function seedChart(page, w = 2000, h = 800) {
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(400);
  const weekId = await page.locator('[data-testid^="week-row-"]').first()
    .evaluate((el) => el.getAttribute('data-testid').replace('week-row-', ''));
  await page.evaluate(async ({ weekId, w, h }) => {
    const s = await import('/src/data/storage.js');
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const x = c.getContext('2d');
    x.fillStyle = '#101418'; x.fillRect(0, 0, w, h);
    x.fillStyle = '#ff2222'; x.fillRect(0, 0, 36, h); x.fillRect(w - 36, 0, 36, h);
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    await s.setStoredImg(weekId, 'Monday', new File([blob], 'wide.png', { type: 'image/png' }));
    await s.flushAllWeekDocs();
  }, { weekId, w, h });
  await page.reload();
  await page.waitForTimeout(600);
  await page.evaluate(() => {
    const el = document.querySelector('[data-testid="main-scroll-container"]');
    if (el) { el.scrollTop = 0; el.scrollLeft = 0; }
  });
  const cell = page.locator(`[data-testid="day-cell-${weekId}-Monday"]`);
  await expect(cell).toBeVisible({ timeout: 30000 });
  await expect.poll(() => cell.locator('img').evaluate((el) => el.complete && el.naturalWidth > 0)).toBe(true);
  return { weekId, cell };
}

test('journal cell shows the whole chart: object-contain, edges not cropped', async ({ page }) => {
  test.setTimeout(120000);
  const { cell } = await seedChart(page);
  const fit = await cell.locator('img').evaluate((el) => getComputedStyle(el).objectFit);
  expect(fit).toBe('contain');
});

test('cell open: inline chart never decodes the full original then downgrades (B-H2)', async ({ page }) => {
  test.setTimeout(120000);
  const { cell } = await seedChart(page, 2560, 1100);
  // Record every inline naturalWidth from the moment of the click.
  await page.evaluate(() => {
    window.__widths = [];
    window.__rec = setInterval(() => {
      const img = document.querySelector('[data-testid="chart-image-container"] img');
      if (img && img.naturalWidth) window.__widths.push(img.naturalWidth);
    }, 10);
  });
  await cell.dblclick();
  await expect(page.getByTestId('chart-image-container')).toBeVisible({ timeout: 30000 });
  await expect.poll(
    () => page.evaluate(() => document.querySelector('[data-testid="chart-image-container"] img')?.naturalWidth),
    { timeout: 30000 },
  ).toBe(1600); // medium lands
  const widths = await page.evaluate(() => { clearInterval(window.__rec); return window.__widths; });
  expect(widths.length).toBeGreaterThan(0);
  expect(Math.max(...widths)).toBeLessThanOrEqual(1600); // never 2560 inline
});

test('rapid zoom steps coalesce into one commit, label immediate, rows render (B-M1 mitigation)', async ({ page }) => {
  test.setTimeout(120000);
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  for (let i = 0; i < 30; i++) await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(600);
  await page.evaluate(() => {
    document.querySelector('[data-testid="main-scroll-container"]').scrollTop = 0;
  });
  await page.waitForTimeout(400);
  // Five rapid clicks: pending label shows 150% at once; the layout
  // commits once after the coalesce window (one Virtuoso remount).
  for (let i = 0; i < 5; i++) await page.getByTestId('zoom-in-btn').click();
  await expect(page.getByTestId('zoom-in-btn')).toHaveAttribute('aria-label', /150 percent/);
  await page.waitForTimeout(700);
  const cellW = await page.locator('[data-testid^="day-cell-"]').first()
    .evaluate((el) => el.getBoundingClientRect().width);
  expect(cellW).toBeGreaterThan(300); // 225 * 1.5 = 337.5
  await page.evaluate(() => {
    document.querySelector('[data-testid="main-scroll-container"]').scrollTop = 1e9;
  });
  await page.waitForTimeout(800);
  expect(await page.locator('[data-testid^="week-row-"]').count()).toBeGreaterThanOrEqual(5);
});

test('return restore cancels on user scroll input (B-M2)', async ({ page }) => {
  test.setTimeout(120000);
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  for (let i = 0; i < 30; i++) await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(600);
  const container = page.getByTestId('main-scroll-container');
  await container.evaluate((el) => { el.scrollTop = el.scrollHeight / 2; });
  await page.waitForTimeout(700);
  const midRow = await page.locator('[data-testid^="week-row-"]').nth(2)
    .evaluate((el) => el.getAttribute('data-testid').replace('week-row-', ''));
  await page.getByTestId(`day-cell-${midRow}-Monday`).dblclick();
  await expect(page.getByLabel('Back to Journal')).toBeVisible({ timeout: 30000 });
  await page.getByLabel('Back to Journal').click();
  // Immediately grab the scroll: wheel + jump to top. The restore
  // loop must not yank the position back to the saved middle.
  await container.evaluate((el) => {
    el.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -500 }));
    el.scrollTop = 0;
  });
  await page.waitForTimeout(900);
  const top = await container.evaluate((el) => el.scrollTop);
  expect(top).toBeLessThan(200);
});

test('event grid visible picture keys stay bounded after visiting many text cells (C-M2)', async ({ page }) => {
  test.setTimeout(120000);
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  const evId = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Round19 Event', 'Nifty 50');
    const g = await s.getEventGrid(ev.id);
    while (g.cols.length < 20) g.cols.push({ id: `c${g.cols.length}x`, w: 180 });
    while (g.rows.length < 80) g.rows.push({ id: `r${g.rows.length}x`, h: 110, cells: {} });
    g.rows.forEach((r, ri) => g.cols.forEach((c, ci) => { r.cells[c.id] = { t: 'text', v: `${ri}-${ci}` }; }));
    await s.saveEventGrid(ev.id, g);
    return ev.id;
  });
  await page.reload();
  await page.getByTestId('dataset-menu-btn').click();
  await page.getByTestId(`menu-event-${evId}`).click();
  const grid = page.getByTestId('event-grid');
  await expect(grid).toBeVisible({ timeout: 30000 });
  await page.evaluate(async () => {
    const el = document.querySelector('[data-testid="main-scroll-container"]');
    for (let y = 0; y <= 8000; y += 900) {
      el.scrollTop = y; el.scrollLeft = Math.min(y, 2500);
      await new Promise((r) => setTimeout(r, 80));
    }
    el.scrollTop = 0; el.scrollLeft = 0;
  });
  await page.waitForTimeout(500);
  // Text cells are never tracked: zero picture keys after visiting ~all.
  await expect(grid).toHaveAttribute('data-visible-picture-keys', '0');
  // Typing still works.
  const first = page.locator('[data-testid^="event-cell-"]').first();
  await first.click();
  const editor = page.locator('[data-testid^="event-cell-input-"]').first();
  await expect(editor).toBeVisible();
  await editor.pressSequentially('hello', { delay: 0 });
  await expect(editor).toHaveValue(/hello/);
});
