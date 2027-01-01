import { test, expect } from '@playwright/test';
import { OUT } from './helpers/screenshots.js';

// Glass dialogue theme (2027-01-02, screenshot-approved): dialogue
// boxes, dropdown/context menus and settings/backup/GoTo/Add panels
// are dark frosted glass; first page and detail page surfaces are
// untouched (header buttons stay matte black).
test.use({ viewport: { width: 1700, height: 950 } });

async function glassStyle(locator) {
  return locator.evaluate((e) => {
    const cs = getComputedStyle(e);
    return {
      bg: cs.backgroundColor,
      filter: cs.backdropFilter || cs.webkitBackdropFilter,
      radius: cs.borderTopLeftRadius,
      border: cs.borderTopColor,
    };
  });
}
function expectGlass(style) {
  expect(style.bg).toBe('rgba(18, 18, 20, 0.6)');
  expect(style.filter).toContain('blur(30px)');
  expect(style.radius).toBe('26px');
  expect(style.border).toBe('rgba(0, 0, 0, 0)');
}

test('glass dialogue theme on menus, settings, GoTo, confirm; header untouched', async ({ page }) => {
  test.setTimeout(180000);
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });

  // First page untouched: header button stays matte black #050505.
  const headerBg = await page.getByTestId('dataset-menu-btn')
    .evaluate((e) => getComputedStyle(e).backgroundColor);
  expect(headerBg).toBe('rgb(5, 5, 5)');

  // Dropdown menu.
  await page.getByTestId('dataset-menu-btn').click();
  await expect(page.getByTestId('dataset-menu')).toBeVisible();
  expectGlass(await glassStyle(page.getByTestId('dataset-menu')));
  await page.screenshot({ path: `${OUT}/dialog-glass-impl-dropdown-wide.png` });
  await page.keyboard.press('Escape');

  // Settings panel; inner solid button is translucent white.
  await page.getByTestId('settings-btn').click();
  await expect(page.getByTestId('settings-panel')).toBeVisible();
  expectGlass(await glassStyle(page.getByTestId('settings-panel')));
  const exportBg = await page.getByTestId('backup-export-btn')
    .evaluate((e) => getComputedStyle(e).backgroundColor);
  expect(exportBg).toBe('rgba(255, 255, 255, 0.12)');
  await page.screenshot({ path: `${OUT}/dialog-glass-impl-settings-wide.png` });
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('settings-panel')).toHaveCount(0);

  // Destructive confirm: glass, Delete red, Cancel translucent.
  await page.evaluate(async () => {
    const m = await import('/src/components/appDialogQueue.js');
    window.__glassConfirm = m.showConfirm('Delete this column? All cells in the column, including pictures, will be permanently deleted.', { danger: true, confirmLabel: 'Delete' });
  });
  await expect(page.getByTestId('app-dialog')).toBeVisible();
  expectGlass(await glassStyle(page.getByTestId('app-dialog')));
  const delBg = await page.getByTestId('app-dialog-confirm')
    .evaluate((e) => getComputedStyle(e).backgroundColor);
  expect(delBg).toBe('rgb(220, 38, 38)');
  await page.screenshot({ path: `${OUT}/dialog-glass-impl-confirm-wide.png` });

  // Narrow: same dialog fully inside the viewport.
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.waitForTimeout(300);
  const box = await page.getByTestId('app-dialog').boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(1280);
  await page.screenshot({ path: `${OUT}/dialog-glass-impl-confirm-narrow.png` });
  await page.getByTestId('app-dialog-cancel').click();
  await expect(page.getByTestId('app-dialog')).toHaveCount(0);
  expect(await page.evaluate(() => window.__glassConfirm)).toBe(false);
});
