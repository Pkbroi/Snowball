import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { makeChartPng } from './helpers/chart-png.js';

// Stability round 3 (2026-12-12): regressions for the scan fixes.
// The headline bug: the ChartLightbox extraction left three calls to
// setAnnotationsState, which no longer existed in that file — every
// mark drag threw on pointermove and the mark stayed frozen until
// release (the final position still saved, so older specs stayed
// green). This spec asserts the mark follows the cursor MID-drag and
// that no page error fires.

async function openLightboxWithChart(page, testInfo) {
  const fixture = path.join(testInfo.outputDir, 'chart-2560x1440.png');
  fs.mkdirSync(testInfo.outputDir, { recursive: true });
  fs.writeFileSync(fixture, makeChartPng(2560, 1440));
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

test.describe('Stability round 3', () => {
  test('a dragged mark follows the cursor mid-drag, with no page errors', async ({ page }, testInfo) => {
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(String(e)));
    await openLightboxWithChart(page, testInfo);
    const overlay = page.getByTestId('ann-overlay');
    const box = await overlay.boundingBox();

    // Place a green arrow at 30%,30%.
    await page.getByTestId('ann-tool-arrow-green-up').click();
    await page.mouse.click(box.x + box.width * 0.3, box.y + box.height * 0.3);
    const mark = page.locator('[data-testid="ann-mark"]').first();
    await expect(mark).toBeVisible();
    const before = await mark.boundingBox();

    // Drag it toward 60%,60% and check the position BEFORE releasing:
    // the preview must track the cursor, not jump on drop.
    await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.6, { steps: 10 });
    const midDrag = await mark.boundingBox();
    expect(midDrag.x).toBeGreaterThan(before.x + box.width * 0.15);
    expect(midDrag.y).toBeGreaterThan(before.y + box.height * 0.15);
    await page.mouse.up();

    const after = await mark.boundingBox();
    expect(Math.abs(after.x - midDrag.x)).toBeLessThan(5);
    expect(pageErrors).toEqual([]);
  });

  test('Ctrl+N does not add a week behind the open Settings panel', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('add-week-btn').click();
    await expect(page.locator('[data-testid^="week-row-"]')).toHaveCount(1);
    await page.getByTestId('settings-btn').click();
    await expect(page.getByTestId('settings-panel')).toBeVisible();
    await page.keyboard.press('Control+n');
    await page.waitForTimeout(400);
    await expect(page.locator('[data-testid^="week-row-"]')).toHaveCount(1);
    // Close settings: the shortcut works again.
    await page.keyboard.press('Escape');
    await page.mouse.click(50, 50);
    await page.keyboard.press('Control+n');
    await expect(page.locator('[data-testid^="week-row-"]')).toHaveCount(2);
  });

  test('adding a week while a date filter is active shows the new row', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('add-week-btn').click();
    await expect(page.locator('[data-testid^="week-row-"]')).toHaveCount(1);
    // A date filter no empty week can pass, restored from the legacy
    // session location (migration) after reload.
    await page.evaluate(() => {
      sessionStorage.setItem('sb_date_filter', JSON.stringify({ type: 'date', date: '2030-01-01' }));
    });
    await page.reload();
    await expect(page.locator('[data-testid^="week-row-"]')).toHaveCount(0);
    await page.getByTestId('add-week-btn').click();
    // The filter is cleared so the new row is visible (both rows show).
    await expect(page.locator('[data-testid^="week-row-"]')).toHaveCount(2);
  });
});
