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

// Open an index/year from the menu. The current index is always
// expanded (the menu adds it on switch), and a created index is
// expanded when it becomes current, so its year row is in the DOM —
// except after a page reload, which re-expands only the current
// index: expand it first in that case.
export async function switchToDataset(page, index, year) {
  await openMenu(page);
  const yearRow = page.getByTestId(`menu-year-${idxSlug(index)}-${year}`);
  if ((await yearRow.count()) === 0) {
    await page.getByTestId(`menu-index-${idxSlug(index)}`).click();
  }
  await yearRow.click();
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
