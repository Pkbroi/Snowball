import { test, expect } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';
import './helpers/screenshots.js';

// Round 25 residue: B9 remainder (event-detail arrow stepping /
// Escape / zoom scaling), heading keystroke draft, B17 persistence
// validation, C-L3 toolbar focus hand-off. Search-gap kbNav wrap
// is pinned by search-matching-cells + storage-round25 unit tests.

test.use({ viewport: { width: 1700, height: 950 } });

async function seedEvent(page) {
  await page.goto('/');
  await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(500);
  const png = makeChartPng(1200, 700);
  const evId = await page.evaluate(async ({ pngB64 }) => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Round25', 'Nifty 50');
    const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
    await s.setEventCellImage(ev.id, 'r1', 'c2', new File([bytes], 'a.png', { type: 'image/png' }));
    await s.setEventCellImage(ev.id, 'r1', 'c3', new File([bytes], 'b.png', { type: 'image/png' }));
    const g = await s.getEventGrid(ev.id);
    g.cols[1].heading = 'Open';
    g.cols[2].heading = 'Close';
    g.rows[0].cells.c2 = { t: 'image', detail: { notes: '', tags: ['first'] } };
    g.rows[0].cells.c3 = { t: 'image', detail: { notes: '', tags: ['second'] } };
    await s.saveEventGrid(ev.id, g);
    return ev.id;
  }, { pngB64: png.toString('base64') });
  await page.reload();
  await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible({ timeout: 30000 });
  await page.getByTestId('dataset-menu-btn').click();
  await page.getByTestId(`menu-event-${evId}`).click();
  await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 30000 });
  return evId;
}

test('event detail: arrow stepping, Escape to grid, zoom scales width, heading draft commits', async ({ page }) => {
  test.setTimeout(180000);
  await seedEvent(page);

  // Heading draft: type, blur commits and persists.
  const heading = page.locator('[data-testid^="event-heading-input-"]').nth(1);
  await heading.click();
  await heading.fill('Opening');
  await heading.blur();
  await page.waitForTimeout(700);
  await expect(heading).toHaveValue('Opening');

  await page.getByTestId('event-cell-r1-c2').dblclick();
  await expect(page.getByTestId('event-detail-tag-first')).toBeVisible();
  // Focus the chart frame, ArrowRight steps, focus lands on new frame.
  await page.getByTestId('event-detail-chart').click();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('event-detail-tag-second')).toBeVisible();
  await expect(page.getByTestId('event-detail-chart')).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByTestId('event-detail-tag-first')).toBeVisible();
  // Escape returns to the grid.
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('event-detail')).toHaveCount(0);
  await expect(page.getByTestId('event-grid')).toBeVisible();

  // Zoom scales detail width beyond the 920px base.
  await page.evaluate(() => sessionStorage.setItem('sb_zoom', '1.5'));
  await page.reload();
  await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 30000 });
  await page.getByTestId('event-cell-r1-c2').dblclick();
  await expect(page.getByTestId('event-detail')).toBeVisible();
  const w = await page.getByTestId('event-detail').evaluate((el) => el.getBoundingClientRect().width);
  expect(w).toBeGreaterThan(1100);
});

test('persistence validation: bad date filter and stale event id are dropped', async ({ page }) => {
  test.setTimeout(120000);
  await page.goto('/');
  await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    sessionStorage.setItem('sb_date_filter', JSON.stringify({ type: 'range', from: 'nope', to: 42 }));
    sessionStorage.setItem('sb_active_event', 'event-that-does-not-exist');
  });
  await page.reload();
  await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible({ timeout: 30000 });
  await page.waitForTimeout(500);
  // Seeded in sessionStorage above (legacy location): migration +
  // validation must drop them from BOTH stores.
  const stored = await page.evaluate(() => ({
    filter: localStorage.getItem('sb_date_filter') ?? sessionStorage.getItem('sb_date_filter'),
    event: localStorage.getItem('sb_active_event') ?? sessionStorage.getItem('sb_active_event'),
  }));
  expect(stored.filter).toBeNull();
  expect(stored.event).toBeNull();
});

test('lightbox toolbar delete hands focus to Select tool (C-L3)', async ({ page }) => {
  test.setTimeout(180000);
  await seedEvent(page);
  await page.getByTestId('event-cell-r1-c2').dblclick();
  await expect(page.getByTestId('event-detail')).toBeVisible();
  await page.getByTestId('event-detail-chart').dblclick();
  await expect(page.getByTestId('chart-lightbox')).toBeVisible({ timeout: 30000 });
  await page.getByTestId('ann-tool-arrow-green-up').click();
  const overlay = page.getByTestId('ann-overlay');
  const box = await overlay.boundingBox();
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.locator('[data-testid="ann-mark"]')).toHaveCount(1);
  await page.locator('[data-testid="ann-mark"]').first().click();
  await expect(page.getByTestId('ann-delete')).toBeEnabled();
  await page.getByTestId('ann-delete').click();
  await expect(page.locator('[data-testid="ann-mark"]')).toHaveCount(0);
  await expect(page.getByTestId('ann-tool-select')).toBeFocused();
});
