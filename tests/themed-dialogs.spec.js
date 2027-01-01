import { test, expect } from '@playwright/test';
import { OUT } from './helpers/screenshots.js';
test.use({ viewport: { width: 1700, height: 950 } });
test('themed confirm + alert, safe focus, queue, screenshots', async ({ page }) => {
  const native = [];
  page.on('dialog', async (d) => { native.push(d.message()); await d.dismiss(); });
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  await page.evaluate(async () => {
    const m = await import('/src/components/appDialogQueue.js');
    window.__dialogResults = [];
    m.showConfirm('Delete this column? All cells in the column, including pictures, will be permanently deleted.')
      .then((v) => window.__dialogResults.push(v));
    m.showAlert('Could not download the chart. Please try again.')
      .then(() => window.__dialogResults.push('alert-done'));
  });
  const dialog = page.getByTestId('app-dialog');
  await expect(dialog).toBeVisible();
  await expect(page.getByTestId('app-dialog-message')).toContainText('Delete this column?');
  await expect(page.getByTestId('app-dialog-cancel')).toBeFocused();
  await page.screenshot({ path: `${OUT}/themed-dialog-confirm.png` });
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('app-dialog-message')).toContainText('Could not download');
  await page.screenshot({ path: `${OUT}/themed-dialog-alert.png` });
  await page.getByTestId('app-dialog-ok').click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => window.__dialogResults)).toEqual([false, 'alert-done']);
  expect(native).toEqual([]);
});
