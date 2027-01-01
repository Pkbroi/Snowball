import { test, expect } from '@playwright/test';
import { selectYear } from './helpers/datasets.js';
import fs from 'node:fs';
import path from 'node:path';
import { makeChartPng } from './helpers/chart-png.js';

// Round 24 — lightbox/shell/perf (scan 2026-12-27 C-M1..M4, C-M6,
// C-M7, C-M8, A-M6, A-M7 + B13-B16). Shell/storage halves are unit
// tests (storage-round24.test.js); these pin the gesture/UI halves.
test.use({ viewport: { width: 1700, height: 950 } });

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
  await expect(page.getByTestId('ann-toolbar')).toBeVisible();
}

test('C-M1/C-M2: comment resize follows the cursor at zoom, arrow stays 26px', async ({ page }, testInfo) => {
  test.setTimeout(120000);
  await openLightboxWithChart(page, testInfo);
  const overlay = page.getByTestId('ann-overlay');
  const box = await overlay.boundingBox();
  await page.getByTestId('ann-tool-comment').click();
  await page.mouse.click(box.x + box.width * 0.35, box.y + box.height * 0.35);
  await page.getByTestId('ann-comment-text').fill('zoom resize');
  await page.getByTestId('ann-tool-arrow-green-up').click();
  const box2 = await overlay.boundingBox();
  await page.mouse.click(box2.x + box2.width * 0.6, box2.y + box2.height * 0.55);
  const arrow = page.locator('[data-testid="ann-mark"][data-ann-type="arrow-green-up"]');
  await expect(arrow).toHaveCount(1);
  // Zoom to ~195% (1.25^3).
  for (let i = 0; i < 3; i++) await page.getByTestId('lightbox-zoom-in').click();
  await expect(page.getByTestId('lightbox-zoom-label')).toHaveText('195%');
  await page.waitForTimeout(300);
  // C-M2: arrow is counter-scaled — still ~26 screen px wide.
  const arrowBox = await arrow.boundingBox();
  expect(arrowBox.width).toBeGreaterThan(20);
  expect(arrowBox.width).toBeLessThan(34);
  // C-M1: east-handle drag of 80 screen px grows the box ~80px.
  const comment = page.locator('[data-testid="ann-mark"][data-ann-type="comment"]');
  const cbox = await comment.boundingBox();
  await page.mouse.click(cbox.x + cbox.width / 2, cbox.y + cbox.height / 2, { button: 'right' });
  await expect(page.getByTestId('ann-comment-resize')).toBeVisible();
  const beforeW = (await comment.boundingBox()).width;
  const east = await page.getByTestId('ann-resize-e').boundingBox();
  await page.mouse.move(east.x + east.width / 2, east.y + east.height / 2);
  await page.mouse.down();
  await page.mouse.move(east.x + east.width / 2 + 80, east.y + east.height / 2, { steps: 10 });
  await page.mouse.up();
  const afterW = (await comment.boundingBox()).width;
  expect(afterW - beforeW).toBeGreaterThan(62);
  expect(afterW - beforeW).toBeLessThan(98);
});

test('C-M4: backdrop timer cannot close a reopened lightbox; clear re-arm is not cut short', async ({ page }, testInfo) => {
  test.setTimeout(120000);
  await openLightboxWithChart(page, testInfo);
  // Backdrop click arms the 260ms close; Escape closes now; reopen
  // inside the window — the old timer must not close the new mount.
  await page.mouse.click(12, 12);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('chart-lightbox')).toHaveCount(0);
  await page.getByTestId('chart-image-container').dblclick();
  await expect(page.getByTestId('chart-lightbox')).toBeVisible();
  await page.waitForTimeout(600);
  await expect(page.getByTestId('chart-lightbox')).toBeVisible();
  // Clear-all: arm, disarm via tool, re-arm at ~2s; at ~3.4s from
  // the FIRST arm it must still be armed (first timer cancelled).
  const overlay = page.getByTestId('ann-overlay');
  const box = await overlay.boundingBox();
  await page.getByTestId('ann-tool-line').click();
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
  await expect(page.locator('[data-testid="ann-mark"]')).toHaveCount(1);
  await page.getByTestId('ann-clear').click();
  await expect(page.getByTestId('ann-clear')).toHaveAttribute('aria-pressed', 'true');
  await page.waitForTimeout(2000);
  await page.getByTestId('ann-tool-select').click(); // disarm
  await expect(page.getByTestId('ann-clear')).toHaveAttribute('aria-pressed', 'false');
  await page.getByTestId('ann-clear').click(); // re-arm
  await expect(page.getByTestId('ann-clear')).toHaveAttribute('aria-pressed', 'true');
  await page.waitForTimeout(1400); // past first arm + 3s
  await expect(page.getByTestId('ann-clear')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('ann-clear').click();
  await expect(page.locator('[data-testid="ann-mark"]')).toHaveCount(0);
});

test('B13: a query with no terms shows no matched count', async ({ page }) => {
  test.setTimeout(120000);
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    for (let i = 0; i < 100 && s.getDatasets().length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    const days = () => ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']
      .map((d) => ({ day: d, img: null, outcome: null, notes: '' }));
    await s.setExtraWeeks([{ id: 'r24w1', weekStart: '15 Dec', weekEnd: '19 Dec', remarks: '', isCustom: true, days: days() }]);
    s.setTags('r24w1', 'Monday', ['gapup']);
    await s.flushAllWeekDocs();
  });
  await page.reload();
  const input = page.getByTestId('search-input');
  await input.fill('tag=');
  await page.waitForTimeout(400);
  await expect(page.getByTestId('search-matched-count')).toHaveCount(0);
  await input.fill('+');
  await page.waitForTimeout(400);
  await expect(page.getByTestId('search-matched-count')).toHaveCount(0);
  await input.fill('tag=gapup');
  await expect(page.getByTestId('search-matched-count')).toHaveText('1 matched');
});

test('B15: All-years return highlight lands on the right year for a repeated week id', async ({ page }) => {
  test.setTimeout(180000);
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  const png = makeChartPng(800, 450);
  await page.evaluate(async (pngB64) => {
    const s = await import('/src/data/storage.js');
    for (let i = 0; i < 100 && s.getDatasets().length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    const days = () => ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']
      .map((d) => ({ day: d, img: null, outcome: null, notes: '' }));
    const week = () => ({ id: 'week-same', weekStart: '15 Dec', weekEnd: '19 Dec', remarks: '', isCustom: true, days: days() });
    // Same week id in both years.
    await s.setExtraWeeks([week()]);
    await s.createDataset('Nifty 50', 2025);
    await s.switchDataset('nifty-50_2025');
    await s.setExtraWeeks([week()]);
    const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
    await s.setStoredImg('week-same', 'Monday', new File([bytes], 'chart.png', { type: 'image/png' }));
    await s.flushAllWeekDocs();
    await s.switchDataset('nifty-50_2026');
  }, png.toString('base64'));
  await page.reload();
  await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible({ timeout: 30000 });
  await selectYear(page, '__all__');
  await expect(page.getByTestId('all-years-view')).toBeVisible({ timeout: 30000 });
  const cell2025 = page.getByTestId('all-day-cell-nifty-50_2025-week-same-Monday');
  await expect(cell2025).toBeVisible({ timeout: 30000 });
  await cell2025.dblclick();
  await expect(page).toHaveURL(/\/trade\/week-same/);
  await page.getByTestId('back-button').click();
  await expect(page.getByTestId('all-years-view')).toBeVisible({ timeout: 30000 });
  // The white return outline is on the 2025 cell, not the 2026 one.
  await expect.poll(async () => page.evaluate(() => {
    const el = document.querySelector('[data-testid="all-day-cell-nifty-50_2025-week-same-Monday"]');
    return el ? el.style.outline : 'missing';
  }), { timeout: 15000 }).toContain('2px');
  const outline2026 = await page.evaluate(() => {
    const el = document.querySelector('[data-testid="all-day-cell-nifty-50_2026-week-same-Monday"]');
    return el ? el.style.outline : 'missing';
  });
  expect(outline2026).not.toContain('2px');
});
