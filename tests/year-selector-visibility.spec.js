import { test, expect } from '@playwright/test';

// Year selector visibility (2026-12-12): when a saved event or a saved
// group is selected, the year option disappears — a preset view has no
// year variable. While creating a group (normal/search view) it stays.
test.use({ viewport: { width: 1700, height: 950 } });

test('year selector hides for saved group and saved event, shows otherwise', async ({ page }) => {
  test.setTimeout(180000);
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('dataset-year-select')).toBeVisible();

  // Create + save a group from a search — year selector present while creating.
  await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    await s.createGroup('Gapups', 'tag=(gapup)');
  });
  await page.reload();
  await expect(page.getByTestId('dataset-year-select')).toBeVisible({ timeout: 30000 });

  // Select the saved group — year selector gone.
  await page.getByTestId('groups-btn').click();
  await page.locator('[data-testid^="group-item-"]').click();
  await expect(page.getByTestId('dataset-year-select')).toHaveCount(0);

  // Back to None — year selector returns.
  await page.getByTestId('groups-btn').click();
  await page.getByRole('button', { name: 'None' }).click();
  await expect(page.getByTestId('dataset-year-select')).toBeVisible();

  // Saved event selected — year selector gone (already the case).
  await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    await s.createEvent('Budget day', 'Nifty 50');
  });
  await page.reload();
  await expect(page.getByTestId('dataset-year-select')).toBeVisible({ timeout: 30000 });
  await page.getByTestId('dataset-menu-btn').click();
  await page.locator('[data-testid^="menu-event-"]').click();
  await expect(page.getByTestId('dataset-year-select')).toHaveCount(0);
});
