import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { makeChartPng } from './helpers/chart-png.js';

// Aesthetic preview specs (line white edge, single blue #2962ff, day-cell
// hover shadow). Each test also saves a real screenshot of the running app
// to ~/workspace/your_files/ for the user to approve before any push.
test.use({ viewport: { width: 1280, height: 800 } });

const OUT = '/home/hatch/workspace/your_files';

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

async function seedNotesAndSearch(page, word) {
  await page.goto('/');
  await page.getByTestId('add-week-btn').click();
  const firstDayCell = page.locator('[data-testid^="day-cell-"]').first();
  await expect(firstDayCell).toBeVisible();
  const testid = await firstDayCell.getAttribute('data-testid');
  const weekId = testid.replace('day-cell-', '').replace('-Monday', '');
  await page.evaluate(async ({ weekId, word }) => {
    const s = await import('/src/data/storage.js');
    s.setNotes(weekId, 'Monday', `<p>${word} breakout day</p>`);
    await s.flushAllWeekDocs();
  }, { weekId, word });
  await page.waitForTimeout(1500);
  await page.reload();
  await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible();
  await page.getByTestId('search-input').fill(word);
  const cell = page.locator(`[data-testid="day-cell-${weekId}-Monday"]`);
  await expect(cell).toHaveClass(/ring-\[#2962ff\]/, { timeout: 5000 });
  return { weekId, cell };
}

test.describe('Aesthetic preview', () => {
  test('line has a white edge under its core, in the lightbox and inline', async ({ page }, testInfo) => {
    await openLightboxWithChart(page, testInfo);
    const overlay = page.getByTestId('ann-overlay');
    await page.getByTestId('ann-tool-line').click();
    const box = await overlay.boundingBox();
    await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
    const mark = page.locator('[data-testid="ann-mark"][data-ann-type="line"]');
    await expect(mark).toHaveCount(1);
    const edge = mark.locator('> div').first();
    await expect(edge).toHaveClass(/bg-white/);
    await expect(edge).toHaveClass(/h-\[6px\]/);
    // Right after placement the line is unselected, so the core is black.
    await expect(edge.locator('> div')).toHaveClass(/bg-black/);
    await page.screenshot({ path: `${OUT}/aesthetic-line.png` });
    // Clicking the line selects it: the core turns amber over the same edge.
    await mark.click({ position: { x: 100, y: 6 } });
    await expect(edge.locator('> div')).toHaveClass(/bg-amber-400/);
    // Close the lightbox and check the read-only inline chart: same edge,
    // black core (unselected).
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('chart-lightbox')).toHaveCount(0);
    const inline = page.locator('[data-testid="inline-ann-mark"][data-ann-type="line"]');
    await expect(inline).toHaveCount(1);
    await expect(inline.locator('> div').first()).toHaveClass(/bg-white/);
    await expect(inline.locator('> div > div')).toHaveClass(/bg-black/);
    await page.screenshot({ path: `${OUT}/aesthetic-line-inline.png` });
  });

  test('search marking uses the single blue #2962ff', async ({ page }) => {
    const { cell } = await seedNotesAndSearch(page, 'gapup');
    await expect(cell).toHaveClass(/ring-\[#2962ff\]/);
    await page.screenshot({ path: `${OUT}/aesthetic-blue-search.png` });
  });

  test('selected comment border uses the single blue #2962ff', async ({ page }, testInfo) => {
    await openLightboxWithChart(page, testInfo);
    const overlay = page.getByTestId('ann-overlay');
    await page.getByTestId('ann-tool-comment').click();
    const box = await overlay.boundingBox();
    await page.mouse.click(box.x + box.width * 0.3, box.y + box.height * 0.3);
    const textarea = page.getByTestId('ann-comment-text');
    await expect(textarea).toBeVisible();
    await textarea.fill('breakout above 25,100');
    await expect(textarea).toHaveClass(/border-\[#2962ff\]/);
    await page.screenshot({ path: `${OUT}/aesthetic-blue-comment.png` });
  });

  test('hovering a day cell shows the inset shadow and keeps the blue ring', async ({ page }) => {
    const { weekId, cell } = await seedNotesAndSearch(page, 'gapup');
    await cell.hover();
    const shadow = await cell.evaluate((el) => getComputedStyle(el).boxShadow);
    expect(shadow).toContain('rgba(255, 255, 255, 0.3)');
    // The search-marking ring survives the hover: the blue is still there.
    expect(shadow).toContain('41, 98, 255');
    await expect(cell).toHaveClass(/ring-\[#2962ff\]/);
    // Screenshot an unmatched cell instead: on the matched cell the blue
    // ring hides the white hover edge, so hover Tuesday to show it alone.
    const plain = page.locator(`[data-testid="day-cell-${weekId}-Tuesday"]`);
    await plain.hover();
    const plainShadow = await plain.evaluate((el) => getComputedStyle(el).boxShadow);
    expect(plainShadow).toContain('rgba(255, 255, 255, 0.3)');
    await page.screenshot({ path: `${OUT}/aesthetic-hover.png` });
  });
});
