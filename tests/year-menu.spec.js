import { test, expect } from '@playwright/test';
import { OUT } from './helpers/screenshots.js';
import { createDatasetViaMenu, selectYear, expectYear } from './helpers/datasets.js';

// Year dropdown white-on-hover (2027-01-02, user photo): the native
// <select> popup is drawn by Windows/Electron unthemed — hovering
// turned the list white and the years invisible. The year pill is
// now a custom glass menu like Index/Groups; hover is translucent
// white on glass, never a white fill.
test.use({ viewport: { width: 1700, height: 950 } });

test('year menu is glass, hover never whites out, All/years/keyboard/outside-close preserved', async ({ page }) => {
  test.setTimeout(180000);
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  await createDatasetViaMenu(page, 'Nifty 50', 2025);
  await expectYear(page, '2025');
  await createDatasetViaMenu(page, 'Nifty 50', 2027);
  await expectYear(page, '2027');
  // No native select remains in the header.
  await expect(page.locator('header select')).toHaveCount(0);

  // Open: All first, then years latest-first, current checked.
  await page.getByTestId('dataset-year-select').click();
  const menu = page.getByTestId('year-menu');
  await expect(menu).toBeVisible();
  await expect(page.locator('[data-testid^="year-option-"]')).toHaveText(['All', '✓2027', '2026', '2025']);
  await expect(page.getByTestId('year-option-2027')).toHaveAttribute('aria-checked', 'true');
  const menuStyle = await menu.evaluate((e) => {
    const cs = getComputedStyle(e);
    return { bg: cs.backgroundColor, filter: cs.backdropFilter || cs.webkitBackdropFilter, radius: cs.borderTopLeftRadius };
  });
  expect(menuStyle.bg).toBe('rgba(16, 16, 20, 0.44)');
  expect(menuStyle.filter).toContain('blur(36px)');
  expect(menuStyle.radius).toBe('26px');

  // Hover a year row: translucent glass highlight, white text —
  // the exact state that turned white/invisible in the photo.
  const row2026 = page.getByTestId('year-option-2026');
  await row2026.hover();
  await page.waitForTimeout(300); // transition-colors settles
  const hoverStyle = await row2026.evaluate((e) => {
    const cs = getComputedStyle(e);
    return { bg: cs.backgroundColor, color: cs.color };
  });
  expect(hoverStyle.bg).not.toBe('rgb(255, 255, 255)');
  expect(hoverStyle.bg).toBe('rgba(255, 255, 255, 0.14)');
  expect(hoverStyle.color).toBe('rgb(255, 255, 255)');
  await expect(row2026).toBeVisible();
  await page.screenshot({ path: `${OUT}/year-menu-hover-wide.png` });

  // Escape closes, focus returns to the pill; ArrowDown reopens on
  // the current year, arrows move, typeahead 'a' lands on All.
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(page.getByTestId('dataset-year-select')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu).toBeVisible();
  await expect(page.getByTestId('year-option-2027')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByTestId('year-option-2026')).toBeFocused();
  await page.keyboard.press('a');
  await expect(page.getByTestId('year-option-all')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(menu).toHaveCount(0);
  await expectYear(page, '__all__');
  await expect(page.getByTestId('dataset-year-select')).toContainText('All');
  await expect(page.getByTestId('all-years-view')).toBeVisible();

  // Pick a year back; view state survives reload.
  await selectYear(page, '2026');
  await expectYear(page, '2026');
  await page.reload();
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  await expectYear(page, '2026');

  // Outside press closes without swallowing the click.
  await page.getByTestId('dataset-year-select').click();
  await expect(menu).toBeVisible();
  await page.getByTestId('search-input').click();
  await expect(menu).toHaveCount(0);
  await expect(page.getByTestId('search-input')).toBeFocused();

  // Narrow: menu stays inside the viewport.
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.getByTestId('dataset-year-select').click();
  await expect(menu).toBeVisible();
  const box = await menu.boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(1280);
  await page.getByTestId('year-option-2025').hover();
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/year-menu-hover-narrow.png` });
  await page.keyboard.press('Escape');
});
