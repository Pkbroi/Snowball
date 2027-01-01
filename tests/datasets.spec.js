import { test, expect } from '@playwright/test';
import { createDatasetViaMenu, switchToDataset, expectCurrentIndex, closeMenu } from './helpers/datasets.js';

test.describe('Index / Year datasets', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
  });

  // Round 28 C2: this pins the DOCUMENTED default, it does not mask
  // a rollover bug. DEFAULT_DATASET (2026) is the legacy-migration /
  // damaged-registry / delete-last fallback as well as the fresh-
  // install journal; changing it to the calendar year is the open
  // 2027-rollover product choice. If that choice is made, this test
  // changes with it — deliberately, in the same commit.
  test('fresh profile defaults to the pinned Nifty 50 / 2026 (rollover choice open)', async ({ page }) => {
    await expectCurrentIndex(page, 'Nifty 50');
    await expect(page.getByTestId('dataset-year-select')).toHaveValue('2026');
    // The dataset button sits between the search bar and the year pill.
    const searchBox = await page.getByTestId('search-input').boundingBox();
    const menuBtnBox = await page.getByTestId('dataset-menu-btn').boundingBox();
    const yearBox = await page.getByTestId('dataset-year-select').boundingBox();
    expect(menuBtnBox.x).toBeGreaterThan(searchBox.x + searchBox.width);
    expect(menuBtnBox.x + menuBtnBox.width).toBeLessThanOrEqual(yearBox.x);
    // Its dropdown holds the index list: open it and check the rows.
    await page.getByTestId('dataset-menu-btn').click();
    await expect(page.getByTestId('dataset-menu')).toBeVisible();
    await expect(page.getByTestId('dataset-menu')).toContainText('INDICES');
    await expect(page.getByTestId('menu-index-nifty-50')).toHaveCount(1);
    await expect(page.getByTestId('menu-new-index')).toBeVisible();
  });

  test('adding a week, switching dataset, and switching back keeps each dataset separate', async ({ page }) => {
    await page.getByTestId('add-week-btn').click();
    const row = page.locator('div[data-testid^="week-row-week-custom-"]').first();
    await expect(row).toBeVisible();

    // Create Bank Nifty / 2026 via '+ New index' in the menu.
    await createDatasetViaMenu(page, 'Bank Nifty', 2026);

    // New dataset: empty journal, menu button shows Bank Nifty / 2026.
    await expectCurrentIndex(page, 'Bank Nifty');
    await expect(page.getByTestId('dataset-year-select')).toHaveValue('2026');
    // The newly added index appears in the menu list…
    await page.getByTestId('dataset-menu-btn').click();
    await expect(page.getByTestId('menu-index-bank-nifty')).toHaveCount(1);
    await expect(page.getByTestId('menu-index-nifty-50')).toHaveCount(1);
    await closeMenu(page);
    // …and its year appears in the year pill list.
    const yearOptions = await page.getByTestId('dataset-year-select').locator('option').allTextContents();
    expect(yearOptions).toContain('2026');
    await expect(row).not.toBeVisible();
    await expect(page.locator('div[data-testid^="week-row-week-custom-"]')).toHaveCount(0);

    // Switch back to Nifty 50 / 2026: the week is back.
    await switchToDataset(page, 'Nifty 50', 2026);
    await expectCurrentIndex(page, 'Nifty 50');
    await expect(page.locator('div[data-testid^="week-row-week-custom-"]')).toHaveCount(1);
  });

  test('same index, different year is a separate journal', async ({ page }) => {
    await page.getByTestId('add-week-btn').click();
    await expect(page.locator('div[data-testid^="week-row-week-custom-"]')).toHaveCount(1);

    await createDatasetViaMenu(page, 'Nifty 50', 2025);

    await expect(page.getByTestId('dataset-year-select')).toHaveValue('2025');
    // The newly added year appears in the year pill list.
    const yearOptions = await page.getByTestId('dataset-year-select').locator('option').allTextContents();
    expect(yearOptions).toContain('2025');
    expect(yearOptions).toContain('2026');
    await expect(page.locator('div[data-testid^="week-row-week-custom-"]')).toHaveCount(0);

    await page.getByTestId('dataset-year-select').selectOption('2026');
    await expect(page.locator('div[data-testid^="week-row-week-custom-"]')).toHaveCount(1);
  });

  test('switching index/year stays fast with weeks loaded', async ({ page }) => {
    // Seed 6 weeks in Nifty 50 / 2026, then time both directions of a switch.
    // (6 fits in the viewport — the grid virtualises rows below the fold,
    // so a larger count would under-count in the DOM, not in the data.)
    for (let i = 0; i < 6; i++) await page.getByTestId('add-week-btn').click();
    await expect(page.locator('div[data-testid^="week-row-week-custom-"]')).toHaveCount(6);

    await createDatasetViaMenu(page, 'Bank Nifty', 2026);
    await expectCurrentIndex(page, 'Bank Nifty');

    const t1 = Date.now();
    await switchToDataset(page, 'Nifty 50', 2026);
    await expect(page.locator('div[data-testid^="week-row-week-custom-"]')).toHaveCount(6);
    const switchBackMs = Date.now() - t1;

    const t2 = Date.now();
    await switchToDataset(page, 'Bank Nifty', 2026);
    await expect(page.locator('div[data-testid^="week-row-week-custom-"]')).toHaveCount(0);
    const switchAwayMs = Date.now() - t2;

    // Switching only reloads that dataset's metadata + thumbnails (full
    // images stay lazy), so it must feel instant, not like a reload.
    expect(switchBackMs).toBeLessThan(5000);
    expect(switchAwayMs).toBeLessThan(5000);
  });

  test('adding an existing combination just switches to it', async ({ page }) => {
    await createDatasetViaMenu(page, 'Nifty 50', 2026);
    // No duplicate: the menu lists Nifty 50 once.
    await page.getByTestId('dataset-menu-btn').click();
    await expect(page.getByTestId('menu-index-nifty-50')).toHaveCount(1);
    await closeMenu(page);
    await expectCurrentIndex(page, 'Nifty 50');
  });
});
