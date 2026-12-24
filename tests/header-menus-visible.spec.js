import { test, expect } from '@playwright/test';
import './helpers/screenshots.js';

// Regression (2026-12-24): round-12 header overflow-x-auto clipped
// absolutely-positioned dropdowns to the 48px header — index and
// group menus opened in the DOM but were invisible. Menus now
// portal to <body> at fixed anchor coordinates. Assert each menu's
// bounding box is below the header and inside the viewport.
test.use({ viewport: { width: 1400, height: 900 } });

async function expectMenuInViewport(page, testid) {
  const menu = page.getByTestId(testid);
  await expect(menu).toBeVisible();
  const box = await menu.boundingBox();
  expect(box, `${testid} has a bounding box`).not.toBeNull();
  expect(box.y).toBeGreaterThanOrEqual(48); // below the header, not clipped into it
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(1400);
  expect(box.y + box.height).toBeLessThanOrEqual(900);
  expect(box.height).toBeGreaterThan(40);
  return box;
}

test('header dropdowns render visibly below the header', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('add-week-btn').click();
  await expect(page.locator('[data-testid^="day-cell-"]').first()).toBeVisible();
  // Seed a tag so search autocomplete has an item.
  const testid = await page.locator('[data-testid^="day-cell-"]').first().getAttribute('data-testid');
  const weekId = testid.replace('day-cell-', '').replace('-Monday', '');
  await page.evaluate(async (wid) => {
    const s = await import('/src/data/storage.js');
    s.setTags(wid, 'Monday', ['gapup']);
    await s.flushAllWeekDocs();
  }, weekId);
  await page.reload();
  await expect(page.getByTestId('dataset-menu-btn')).toBeVisible();

  // Index menu
  await page.getByTestId('dataset-menu-btn').click();
  await expectMenuInViewport(page, 'dataset-menu');
  await page.screenshot({ path: `test-results/screenshots/header-menus-visible.png` });
  await page.getByTestId('dataset-menu-backdrop').click({ position: { x: 20, y: 400 } });
  await expect(page.getByTestId('dataset-menu')).toHaveCount(0);

  // Year select (native popup; assert the control itself is usable)
  await expect(page.getByTestId('dataset-year-select')).toBeVisible();
  await page.getByTestId('dataset-year-select').focus();
  await expect(page.getByTestId('dataset-year-select')).toBeFocused();

  // Groups menu
  await page.getByTestId('groups-btn').click();
  await expectMenuInViewport(page, 'groups-menu');
  await page.getByTestId('groups-menu-backdrop').click({ position: { x: 20, y: 400 } });
  await expect(page.getByTestId('groups-menu')).toHaveCount(0);

  // Settings panel
  await page.getByTestId('settings-btn').click();
  await expectMenuInViewport(page, 'settings-panel');
  await page.keyboard.press('Escape').catch(() => {});
  await page.mouse.click(30, 500);
  await expect(page.getByTestId('settings-panel')).toHaveCount(0);

  // Search autocomplete
  await page.getByTestId('search-input').click();
  await page.getByTestId('search-input').fill('t');
  await expectMenuInViewport(page, 'search-autocomplete');
});
