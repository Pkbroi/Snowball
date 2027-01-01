import { test, expect } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';

// Round 27 UI (scan 2027-01-01 partition B): B-M1 EventGrid first
// paint window, kb Delete on a focused picture, text-cell Escape
// cancels, context-menu delete focus/cancel, GoTo unavailable
// outside the plain journal, detail prev/next keyboard flow,
// lightbox initial focus.
test.use({ viewport: { width: 1700, height: 950 } });

async function seedEvent(page, gridMutator) {
  await page.goto('/');
  await expect(page.getByTestId('dataset-menu-btn')).toBeVisible({ timeout: 30000 });
  await page.getByTestId('add-week-btn').click();
  await expect(page.locator('div[data-testid^="week-row-week-custom-"]')).toHaveCount(1);
  await page.waitForTimeout(500);
  const png = makeChartPng(960, 540);
  const evId = await page.evaluate(async ({ pngB64, mutatorSrc }) => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Budget Day', 'Nifty 50');
    const g = await s.getEventGrid(ev.id);
    // eslint-disable-next-line no-eval
    const mutate = eval(`(${mutatorSrc})`);
    const grid = mutate(g) ?? g;
    await s.saveEventGrid(ev.id, grid);
    const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
    await s.setEventCellImage(ev.id, 'r1', 'c2', new File([bytes], 'chart.png', { type: 'image/png' }));
    const g2 = await s.getEventGrid(ev.id);
    if (g2.rows[0] && g2.cols.some((c) => c.id === 'c2')) {
      g2.rows[0].cells.c2 = { ...(g2.rows[0].cells.c2 ?? {}), t: 'image' };
      delete g2.rows[0].cells.c2.empty;
      await s.saveEventGrid(ev.id, g2);
    }
    return ev.id;
  }, { pngB64: png.toString('base64'), mutatorSrc: gridMutator.toString() });
  await page.reload();
  await expect(page.getByTestId('dataset-menu-btn')).toBeVisible({ timeout: 30000 });
  await page.getByTestId('dataset-menu-btn').click();
  await page.getByTestId(`menu-event-${evId}`).click();
  await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 30000 });
  return evId;
}

test('B-M1 big grid first paint stays within the mounted-cell budget', async ({ page }) => {
  test.setTimeout(180000);
  await seedEvent(page, (_g) => ({
    v: 1,
    cols: Array.from({ length: 20 }, (_, i) => ({ id: `c${i + 1}`, w: 225, heading: '' })),
    rows: Array.from({ length: 200 }, (_, i) => ({ id: `r${i + 1}`, h: 120, cells: {} })),
  }));
  await expect(page.getByTestId('event-grid')).toContainText('200 rows · 20 columns');
  const mounted = await page.getByTestId('event-grid-body')
    .evaluate((el) => Number(el.dataset.mountedCells));
  expect(mounted).toBeGreaterThan(0);
  expect(mounted).toBeLessThanOrEqual(900);
  const domCells = await page.locator('[data-testid^="event-cell-r"]').count();
  expect(domCells).toBeLessThanOrEqual(900);
});

test('kb Delete removes a focused (not mouse-selected) picture; text Escape cancels', async ({ page }) => {
  test.setTimeout(180000);
  await seedEvent(page, (g) => {
    g.rows[0].cells.c1 = { t: 'text', v: 'original note' };
    return g;
  });
  const pic = page.getByTestId('event-cell-r1-c2');
  await expect(pic).toHaveAttribute('data-cell-image', '1');
  // Focus by keyboard path only — no click, so no mouse selection
  // (the delete × must not be showing).
  await pic.focus();
  await expect(page.getByTestId('event-cell-del-img-r1-c2')).toHaveCount(0);
  await page.keyboard.press('Delete');
  await page.getByTestId('app-dialog-confirm').click();
  await expect(pic).not.toHaveAttribute('data-cell-image', '1');

  // Text edit: type over, Escape restores the starting value.
  const note = page.getByTestId('event-cell-r1-c1');
  await note.click();
  const input = page.getByTestId('event-cell-input-r1-c1');
  await expect(input).toBeVisible();
  await input.fill('changed text');
  await page.keyboard.press('Escape');
  await expect(note).toContainText('original note');
  await expect(note).not.toContainText('changed text');
});

test('context-menu delete: cancel keeps menu, confirm lands focus on neighbour; GoTo disabled in event', async ({ page }) => {
  test.setTimeout(180000);
  await seedEvent(page, (_g) => _g);

  // GoTo explains itself instead of silently no-oping in event mode.
  const gotoBtn = page.getByLabel('Go to date filter');
  await expect(gotoBtn).toBeDisabled();
  await expect(gotoBtn).toHaveAttribute('title', /single-year journal/);

  const cell = page.getByTestId('event-cell-r2-c3');
  await cell.click({ button: 'right' });
  await expect(page.getByTestId('ev-ctx-menu')).toBeVisible();
  await page.getByTestId('ev-ctx-del-row').click();
  await page.getByTestId('app-dialog-cancel').click();
  // Cancelling the confirm keeps the menu open.
  await expect(page.getByTestId('ev-ctx-menu')).toBeVisible();
  await expect(page.getByTestId('event-row-r2')).toBeVisible();

  await page.getByTestId('ev-ctx-del-row').click();
  await page.getByTestId('app-dialog-confirm').click();
  await expect(page.getByTestId('event-row-r2')).toHaveCount(0);
  // Focus lands on the surviving neighbour row's same column.
  await expect(page.getByTestId('event-cell-r3-c3')).toBeFocused();
});

test('detail prev/next keep keyboard flow at the edges; lightbox opens focused on Close', async ({ page }) => {
  test.setTimeout(180000);
  await seedEvent(page, (_g) => _g);
  await page.getByTestId('event-cell-r1-c2').dblclick();
  await expect(page.getByTestId('event-detail')).toBeVisible();
  const prev = page.getByTestId('event-detail-prev');
  const next = page.getByTestId('event-detail-next');
  await expect(prev).toHaveAttribute('aria-disabled', 'true');

  // Click Next, then keep stepping with arrows from the button.
  await next.click();
  await expect(next).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  // Now on the last chart column: Next is aria-disabled but focus
  // is retained, and ArrowLeft still steps back.
  await expect(next).toHaveAttribute('aria-disabled', 'true');
  await expect(next).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(next).not.toHaveAttribute('aria-disabled', 'true');

  // Back to the picture chart and open fullscreen: initial focus
  // is Close (Enter closes, never downloads).
  await prev.click();
  await prev.click();
  await prev.click();
  await expect(page.getByTestId('event-detail-img')).toBeVisible();
  await page.getByTestId('event-detail-chart').dblclick();
  await expect(page.getByTestId('chart-lightbox')).toBeVisible();
  await expect(page.getByTestId('lightbox-close-btn')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('chart-lightbox')).toHaveCount(0);
});
