import { expect } from '@playwright/test';
import { idxSlug } from '../../src/utils/slug.js';

export { idxSlug }; // re-exported so existing imports keep working

// The header dataset button opens the top-down list, split into
// Indices and Events. These helpers drive it the way a user does.

// 'Nifty 50' -> 'nifty-50', the slug used in menu test ids. Shared
// with the app (T1) — the helper used to replace only whitespace, so
// "S&P 500" slugged to "s&p-500" here but "s-p-500" in the app.

async function openMenu(page) {
  const menu = page.getByTestId('dataset-menu');
  if ((await menu.count()) === 0) {
    await page.getByTestId('dataset-menu-btn').click();
  }
  await expect(menu).toBeVisible();
}

export async function createDatasetViaMenu(page, index, year) {
  await openMenu(page);
  await page.getByTestId('menu-new-index').click();
  await page.getByTestId('add-dataset-index-input').fill(index);
  await page.getByTestId('add-dataset-year-input').fill(String(year));
  await page.getByTestId('add-dataset-submit').click();
}

// Open an index/year. The menu lists indices only — clicking one
// switches to that index's latest year; the year then comes from the
// year pill in the header.
export async function switchToDataset(page, index, year) {
  await openMenu(page);
  await page.getByTestId(`menu-index-${idxSlug(index)}`).click();
  await expectCurrentIndex(page, index);
  const currentYear = await page.getByTestId('dataset-year-select').getAttribute('data-value');
  if (Number(currentYear) !== year) {
    await selectYear(page, String(year));
    await expectYear(page, String(year));
  }
}

// Year pill is a custom glass menu (2027-01-02: the native select
// popup turned white on hover in Electron, years invisible).
// data-value carries '__all__' or the year, like the old select.
export async function selectYear(page, value) {
  await page.getByTestId('dataset-year-select').click();
  await expect(page.getByTestId('year-menu')).toBeVisible();
  await page.getByTestId(`year-option-${value === '__all__' ? 'all' : value}`).click();
  await expect(page.getByTestId('year-menu')).toHaveCount(0);
}

export async function expectYear(page, value, options) {
  await expect(page.getByTestId('dataset-year-select'))
    .toHaveAttribute('data-value', String(value), options);
}

export async function yearOptionLabels(page) {
  await page.getByTestId('dataset-year-select').click();
  await expect(page.getByTestId('year-menu')).toBeVisible();
  const labels = await page.locator('[data-testid^="year-option-"]').allTextContents();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('year-menu')).toHaveCount(0);
  return labels.map((t) => t.replace('✓', '').trim());
}

export async function expectCurrentIndex(page, index) {
  await expect(page.getByTestId('dataset-menu-btn-label')).toHaveText(index);
}

// The open menu's backdrop covers the header, so the menu button
// itself cannot be clicked again to close it (the backdrop takes the
// click, which also closes the menu). Close it through the backdrop.
// T2: scoped to the dataset menu's own backdrop — the old selector
// (first div.fixed.inset-0.z-40) could close the Groups menu's
// backdrop instead when that menu was open. A dispatched click, not
// a pointer click: the backdrop's centre can sit under the open
// dropdown (z-50 over the z-40 backdrop), so a real click is
// intercepted by the menu itself.
export async function closeMenu(page) {
  const backdrop = page.getByTestId('dataset-menu-backdrop');
  if ((await backdrop.count()) > 0) await backdrop.dispatchEvent('click');
  await expect(page.getByTestId('dataset-menu')).toHaveCount(0);
}

// Round 28 C2 seed hardening: the event-search / round-23 seeds used
// to click add-week, sleep 500 ms, reload and wait for a week row —
// ledgered as a "2027 rollover" failure, but rerun on 2027-01-01
// (real clock, trace on) passed 5/5: nothing in the seed path reads
// the calendar year. The real brittleness was the sleep + assuming
// reload lands on the journal. These helpers pin the intended
// dataset explicitly (the documented fresh-profile default, Nifty
// 50 / 2026 — see DEFAULT_DATASET) and wait on journal-ready
// controls instead of sleeping, so the seed is year-agnostic: it
// passes whatever the wall clock says, and fails loudly naming the
// dataset if the default ever changes on purpose.
export async function expectJournalReady(page) {
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  await expect(page.locator('[data-testid^="week-row-"]').first())
    .toBeVisible({ timeout: 30000 });
}

export async function seedDefaultJournalWeek(page) {
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  await expectCurrentIndex(page, 'Nifty 50');
  await expectYear(page, '2026');
  await page.getByTestId('add-week-btn').click();
  await expectJournalReady(page);
}
