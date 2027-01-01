import { test, expect } from '@playwright/test';
import { OUT } from './helpers/screenshots.js';

// Right-click Edit in the top dropdown (2027-01-01): right-clicking
// an index or event row shows an Edit button; editing renames only
// the stored name (ids/data/selection preserved), duplicate and
// empty names are refused in place, Escape/outside press cancel or
// close, and normal selection + event delete still work.
test.use({ viewport: { width: 1700, height: 950 } });

test('rename index and event from the dropdown', async ({ page }) => {
  test.setTimeout(180000);
  await page.goto('/');
  await expect(page.getByTestId('dataset-menu-btn')).toBeVisible({ timeout: 30000 });
  await page.getByTestId('add-week-btn').click();
  await expect(page.locator('div[data-testid^="week-row-week-custom-"]')).toHaveCount(1);
  await page.waitForTimeout(800); // extra-weeks save debounce
  const evId = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    await s.createDataset('Bank Nifty', 2026);
    const ev = await s.createEvent('Budget Day', 'Nifty 50');
    await s.createEvent('Expiry', 'Nifty 50');
    return ev.id;
  });
  await page.reload();
  await expect(page.getByTestId('dataset-menu-btn-label')).toHaveText('Nifty 50');

  // Right-click the current index: Edit appears, nothing selected.
  await page.getByTestId('dataset-menu-btn').click();
  await expect(page.getByTestId('dataset-menu')).toBeVisible();
  await page.getByTestId('menu-index-nifty-50').click({ button: 'right' });
  await expect(page.getByTestId('dataset-row-ctx-menu')).toBeVisible();
  await expect(page.getByTestId('dataset-row-edit-btn')).toHaveText(/Edit/);
  await expect(page.getByTestId('dataset-menu')).toBeVisible();
  await page.screenshot({ path: `${OUT}/dropdown-rename-context-menu.png` });

  // Escape closes only the Edit menu; the dropdown stays.
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('dataset-row-ctx-menu')).toHaveCount(0);
  await expect(page.getByTestId('dataset-menu')).toBeVisible();
  await expect(page.getByTestId('menu-index-nifty-50')).toBeFocused();

  // Edit -> duplicate name refused in place, then a valid rename.
  await page.getByTestId('menu-index-nifty-50').click({ button: 'right' });
  await page.getByTestId('dataset-row-edit-btn').click();
  await expect(page.getByTestId('menu-rename-index-input')).toHaveValue('Nifty 50');
  await page.screenshot({ path: `${OUT}/dropdown-rename-index-editor.png` });
  await page.getByTestId('menu-rename-index-input').fill('Bank Nifty');
  await page.getByTestId('menu-rename-index-save').click();
  await expect(page.getByTestId('menu-rename-index-error')).toContainText('already exists');
  await expect(page.getByTestId('menu-rename-index-input')).toBeVisible();
  await page.getByTestId('menu-rename-index-input').fill('Nifty Fifty');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('menu-index-nifty-fifty')).toBeVisible();
  await expect(page.getByTestId('dataset-menu-btn-label')).toHaveText('Nifty Fifty');
  await expect(page.getByTestId('dataset-menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('dataset-menu')).toHaveCount(0);
  await expect(page.getByTestId('dataset-menu-btn')).toBeFocused();
  // Data untouched: the week is still there, and after reload too.
  await expect(page.locator('div[data-testid^="week-row-week-custom-"]')).toHaveCount(1);
  await page.reload();
  await expect(page.getByTestId('dataset-menu-btn-label')).toHaveText('Nifty Fifty');
  await expect(page.locator('div[data-testid^="week-row-week-custom-"]')).toHaveCount(1);

  // Empty name refused; Cancel restores the row.
  await page.getByTestId('dataset-menu-btn').click();
  await page.getByTestId('menu-index-bank-nifty').click({ button: 'right' });
  await page.getByTestId('dataset-row-edit-btn').click();
  await page.getByTestId('menu-rename-index-input').fill('   ');
  await page.getByTestId('menu-rename-index-save').click();
  await expect(page.getByTestId('menu-rename-index-error')).toContainText('required');
  await page.getByTestId('menu-rename-index-cancel').click();
  await expect(page.getByTestId('menu-index-bank-nifty')).toBeVisible();

  // Selection still works both ways (renamed index resolves by id).
  await page.getByTestId('menu-index-bank-nifty').click();
  await expect(page.getByTestId('dataset-menu-btn-label')).toHaveText('Bank Nifty');
  await page.getByTestId('dataset-menu-btn').click();
  await page.getByTestId('menu-index-nifty-fifty').click();
  await expect(page.getByTestId('dataset-menu-btn-label')).toHaveText('Nifty Fifty');

  // Event rename: duplicate refused, Escape cancels the editor.
  await page.getByTestId('dataset-menu-btn').click();
  await page.getByTestId(`menu-event-${evId}`).click({ button: 'right' });
  await expect(page.getByTestId('dataset-row-edit-btn')).toBeVisible();
  await page.getByTestId('dataset-row-edit-btn').click();
  await expect(page.getByTestId('menu-rename-event-input')).toHaveValue('Budget Day');
  await page.getByTestId('menu-rename-event-input').fill('Expiry');
  await page.getByTestId('menu-rename-event-save').click();
  await expect(page.getByTestId('menu-rename-event-error')).toContainText('already exists');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('menu-rename-event-input')).toHaveCount(0);
  await expect(page.getByTestId('dataset-menu')).toBeVisible();
  await expect(page.getByTestId(`menu-event-${evId}`)).toContainText('Budget Day');

  // Keyboard: Shift+F10 on the focused row opens Edit; rename lands.
  await page.getByTestId(`menu-event-${evId}`).focus();
  await page.keyboard.press('Shift+F10');
  await expect(page.getByTestId('dataset-row-ctx-menu')).toBeVisible();
  await page.getByTestId('dataset-row-edit-btn').click();
  await page.getByTestId('menu-rename-event-input').fill('Union Budget');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId(`menu-event-${evId}`)).toContainText('Union Budget');
  await expect(page.getByTestId(`menu-event-${evId}`)).toContainText('Nifty Fifty');

  // Outside press closes the dropdown; rename persists over reload.
  await page.mouse.click(60, 500);
  await expect(page.getByTestId('dataset-menu')).toHaveCount(0);
  await page.reload();
  await page.getByTestId('dataset-menu-btn').click();
  await expect(page.getByTestId(`menu-event-${evId}`)).toContainText('Union Budget');

  // Selecting the renamed event opens it; delete flow still intact.
  await page.getByTestId(`menu-event-${evId}`).click();
  await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('dataset-menu-btn-label')).toHaveText('Union Budget');
  await page.getByTestId('settings-btn').click();
  await expect(page.getByTestId('event-settings')).toBeVisible();
  await expect(page.getByTestId('event-rename-input')).toHaveValue('Union Budget');
  await page.getByTestId('event-delete-btn').click();
  await expect(page.getByTestId('event-delete-confirm-btn')).toBeVisible();
  await page.mouse.click(300, 600); // steps back from confirmation
  await expect(page.getByTestId('event-delete-btn')).toBeVisible();
});
