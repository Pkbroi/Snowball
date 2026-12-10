import { test, expect } from '@playwright/test';
import { createDatasetViaMenu, switchToDataset, expectCurrentIndex, idxSlug } from './helpers/datasets.js';

// Bug 9: switching datasets left stale filter state behind — the
// pending search-debounce timer was never cancelled (so the typed
// search re-applied to the new dataset within 100ms), and the date
// filter was never reset. handleSwitchDataset must clear both.
async function createBankNifty(page) {
  await createDatasetViaMenu(page, 'Bank Nifty', 2026);
  await expectCurrentIndex(page, 'Bank Nifty');
}

// Switch datasets in-page, without Playwright's actionability waits,
// so the switch lands inside the search debounce window (100ms).
// The menu button opens the dropdown; waitForSelector returns as soon
// as React renders the index row, then the row is clicked directly.
// The index click lands on the latest year (2026 here, in both
// datasets), so no year-pill step is needed.
async function switchDatasetFast(page, index) {
  const slug = idxSlug(index);
  await page.evaluate(() => {
    document.querySelector('[data-testid="dataset-menu-btn"]').click();
  });
  await page.waitForSelector(`[data-testid="menu-index-${slug}"]`, { timeout: 2000 });
  await page.evaluate(({ slug }) => {
    document.querySelector(`[data-testid="menu-index-${slug}"]`).click();
  }, { slug });
}

test.describe('Dataset switch clears filters (bug 9)', () => {
  test('a search typed just before the switch does not follow to the new dataset', async ({ page }) => {
    await page.goto('/');
    await createBankNifty(page);
    await switchToDataset(page, 'Nifty 50', 2026);
    await expectCurrentIndex(page, 'Nifty 50');

    // Type, then switch inside the 100ms debounce window: the pending
    // commit must be cancelled, not applied to Bank Nifty afterwards.
    await page.getByTestId('search-input').fill('gapup');
    await switchDatasetFast(page, 'Bank Nifty');
    await expectCurrentIndex(page, 'Bank Nifty');
    await page.waitForTimeout(300); // past the debounce window
    await expect(page.getByTestId('search-input')).toHaveValue('');
  });

  test('an active date filter does not follow to the new dataset', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('add-week-btn').click();
    await expect(page.locator('div[data-testid^="week-row-week-custom-"]')).toHaveCount(1);
    await createBankNifty(page);
    await switchToDataset(page, 'Nifty 50', 2026);
    await expectCurrentIndex(page, 'Nifty 50');

    // Apply a date filter that matches nothing, so the row is hidden
    // and the filter dot shows on the calendar button.
    await page.locator('button[title="Go to date filter"]').click();
    await page.locator('input[type="date"]').first().fill('2020-01-01');
    await page.getByRole('button', { name: 'Go to', exact: true }).click();
    await expect(page.locator('div[data-testid^="week-row-week-custom-"]')).toHaveCount(0);
    await expect(page.locator('button[title="Go to date filter"] span.bg-primary')).toHaveCount(1);

    await switchToDataset(page, 'Bank Nifty', 2026);
    await expectCurrentIndex(page, 'Bank Nifty');
    // The filter is gone: no dot, and switching back shows the row again.
    await expect(page.locator('button[title="Go to date filter"] span.bg-primary')).toHaveCount(0);
    await switchToDataset(page, 'Nifty 50', 2026);
    await expect(page.locator('div[data-testid^="week-row-week-custom-"]')).toHaveCount(1);
  });
});
