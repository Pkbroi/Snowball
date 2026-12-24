import { test, expect } from '@playwright/test';
import './helpers/screenshots.js';
import { makeChartPng } from './helpers/chart-png.js';

// Round 12 keyboard-only walkthrough + UI correctness.
test.use({ viewport: { width: 1700, height: 950 } });

async function seed(page) {
  const p = 'sb_ds_nifty-50_2026__';
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
  const png = makeChartPng(1200, 675).toString('base64');
  const entries = [['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]], ['sb_current_dataset', 'nifty-50_2026']];
  const weeks = [];
  for (let w = 0; w < 6; w++) {
    const id = `week-a-${w}`;
    weeks.push({
      id, weekStart: `${w + 1} Dec`, weekEnd: `${w + 5} Dec`, remarks: w === 0 ? 'expiry week' : '', isCustom: true,
      days: days.map((d) => ({ day: d, img: null, outcome: w === 0 && d === 'Monday' ? 'W' : null, notes: '', instrument: null, timeframe: null, session: null, rr: null })),
    });
    const dated = w === 0
      ? { Monday: { date: '2026-12-01', tags: ['gapup'] }, Tuesday: { date: '2026-02-30' } }
      : {};
    entries.push([`${p}wk_${id}`, { v: 1, label: { weekStart: `${w + 1} Dec`, weekEnd: `${w + 5} Dec` }, remarks: w === 0 ? 'expiry week' : '', days: dated }]);
    for (const d of days) entries.push([`${p}img_${id}_${d}`, 'data:image/png;base64,' + png]);
  }
  entries.push([`${p}extra_weeks`, weeks]);
  await page.goto('/');
  await page.evaluate(async (j) => { const s = await import('/src/data/storage.js'); await s.importDatabase(j); }, JSON.stringify(entries));
  await page.reload();
  await expect(page.getByTestId('week-row-week-a-0')).toBeVisible({ timeout: 30000 });
}

test('capsule below badge, invalid date hidden, footer + rem count, sticky header', async ({ page }) => {
  await seed(page);
  const caps = page.getByTestId('date-capsule');
  await expect(caps).toHaveCount(1); // Feb 30 rejected
  await expect(caps.first()).toHaveText('Dec 1');
  const top = await caps.first().evaluate((el) => parseFloat(getComputedStyle(el).top));
  expect(top).toBeGreaterThan(10); // below outcome badge
  await expect(page.getByTestId('journal-footer')).toContainText('6 weeks');
  // rem= counts the week once
  await page.getByTestId('search-input').fill('rem=expiry');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('search-matched-count')).toHaveText('1 matched', { timeout: 10000 });
  await expect(page.getByTestId('journal-footer')).toContainText('1 of 6 weeks');
  await page.getByTestId('search-input').fill('');
  // sticky weekday header stays after scroll
  await page.evaluate(() => { document.querySelector('[data-testid="main-scroll-container"]').scrollTop = 900; });
  await page.waitForTimeout(500);
  const box = await page.getByTestId('weekday-header').boundingBox();
  const cont = await page.getByTestId('main-scroll-container').boundingBox();
  expect(Math.abs(box.y - cont.y)).toBeLessThan(3);
  await page.screenshot({ path: `test-results/screenshots/round-12-wide.png` });
});

test('keyboard: week menu, remarks dialog trap/return, lightbox dblclick zoom + keyboard zoom', async ({ page }) => {
  await seed(page);
  // Shift+F10 on week label inputs opens insert menu, focus inside
  await page.getByTestId('week-label-week-a-0').locator('input').first().focus();
  await page.keyboard.press('Shift+F10');
  await expect(page.getByTestId('week-ctx-menu')).toBeVisible();
  await expect(page.getByTestId('ctx-add-above')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('week-ctx-menu')).toHaveCount(0);
  // Remarks via keyboard, dialog traps Tab, Escape returns focus
  const rem = page.getByTestId('remarks-cell-week-a-0');
  await rem.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Remarks' });
  await expect(dialog).toBeVisible({ timeout: 15000 });
  for (let i = 0; i < 6; i++) await page.keyboard.press('Tab');
  expect(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(rem).toBeFocused();
  // Detail -> lightbox: double-click zooms instead of closing (no marks)
  await page.getByTestId('day-cell-week-a-0-Monday').dblclick();
  await expect(page.getByTestId('chart-image-container')).toBeVisible({ timeout: 15000 });
  // tag chip keyboard edit
  const chip = page.getByTestId('tag-chip').first();
  await chip.focus();
  await page.keyboard.press('Shift+F10');
  await expect(page.getByTestId('tag-ctx-menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByTestId('chart-image-container').dblclick();
  await expect(page.getByTestId('chart-lightbox')).toBeVisible({ timeout: 15000 });
  const overlay = page.getByTestId('ann-overlay');
  await overlay.dblclick();
  await page.waitForTimeout(500);
  await expect(page.getByTestId('chart-lightbox')).toBeVisible();
  await expect(page.getByTestId('lightbox-zoom-label')).toHaveText('200%');
  await page.keyboard.press('+');
  await expect(page.getByTestId('lightbox-zoom-label')).toHaveText('250%');
  await page.keyboard.press('0');
  await expect(page.getByTestId('lightbox-zoom-label')).toHaveText('100%');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('chart-lightbox')).toHaveCount(0);
});

test('narrow header does not clip controls', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 900 });
  await seed(page);
  await expect(page.getByTestId('settings-btn')).toBeVisible();
  await expect(page.getByTestId('search-input')).toBeVisible();
  await page.screenshot({ path: `test-results/screenshots/round-12-narrow.png` });
});
