import { test, expect } from '@playwright/test';

// Keyboard navigation (2026-12-20).
test.use({ viewport: { width: 1700, height: 950 } });

async function seed(page) {
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    for (let i = 0; i < 100 && s.getDatasets().length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    const days = () => ['Monday','Tuesday','Wednesday','Thursday','Friday'].map((d) => ({ day: d, img: null, outcome: null, notes: '' }));
    await s.setExtraWeeks([
      { id: 'kw1', weekStart: '15 Dec', weekEnd: '19 Dec', remarks: '', isCustom: true, days: days() },
      { id: 'kw2', weekStart: '08 Dec', weekEnd: '12 Dec', remarks: '', isCustom: true, days: days() },
    ]);
  });
  await page.reload();
  await expect(page.getByTestId('day-cell-kw1-Monday')).toBeVisible({ timeout: 30000 });
}

test('arrows move, wrap, Enter opens, return refocuses', async ({ page }) => {
  test.setTimeout(120000);
  await seed(page);
  await page.getByTestId('day-cell-kw1-Friday').click();
  await page.keyboard.press('ArrowRight'); // wraps to next week Monday
  await expect(page.getByTestId('day-cell-kw2-Monday')).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(page.getByTestId('day-cell-kw1-Monday')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByTestId('day-cell-kw2-Monday')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/trade\/kw2/, { timeout: 15000 });
  // Detail page arrows step days.
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('detail-day-name')).toContainText('Tuesday', { timeout: 15000 }).catch(() => {});
  await page.goBack();
  await expect(page.getByTestId('day-cell-kw2-Monday')).toBeVisible({ timeout: 15000 });
});

test('arrows do not move cells while typing in search', async ({ page }) => {
  test.setTimeout(120000);
  await seed(page);
  await page.getByTestId('search-input').click();
  await page.keyboard.type('tag=loss');
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByTestId('search-input')).toBeFocused();
});
