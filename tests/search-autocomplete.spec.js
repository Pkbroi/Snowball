import { test, expect } from '@playwright/test';

// Search autocomplete (2026-12-20).
test.use({ viewport: { width: 1700, height: 950 } });

test('tag autocomplete: tag= option, narrowing, pick, fresh phrase', async ({ page }) => {
  test.setTimeout(120000);
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    for (let i = 0; i < 100 && s.getDatasets().length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    const days = () => ['Monday','Tuesday','Wednesday','Thursday','Friday'].map((d) => ({ day: d, img: null, outcome: null, notes: '' }));
    await s.setExtraWeeks([{ id: 'aw1', weekStart: '15 Dec', weekEnd: '19 Dec', remarks: '', isCustom: true, days: days() }]);
    s.setTags('aw1', 'Monday', ['trend', 'trap', 'gapup']);
    s.setTags('aw1', 'Tuesday', ['trend', 'loss']);
    await s.flushAllWeekDocs();
  });
  await page.reload();
  const input = page.getByTestId('search-input');
  await input.click();
  await page.keyboard.type('t');
  await expect(page.getByTestId('ac-item-tag=')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('ac-item-trend')).toBeVisible();
  await expect(page.getByTestId('ac-item-trap')).toBeVisible();
  await page.keyboard.type('r');
  await expect(page.getByTestId('ac-item-trend')).toBeVisible();
  await expect(page.getByTestId('ac-item-trap')).toBeVisible();
  await page.keyboard.type('e');
  await expect(page.getByTestId('ac-item-trap')).toHaveCount(0);
  await page.getByTestId('ac-item-trend').click();
  await expect(input).toHaveValue('tag=trend '); // round 24 B13: bare pick searches by tag
  // Fresh phrase after the space.
  await page.keyboard.type('g');
  await expect(page.getByTestId('ac-item-gapup')).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(input).toHaveValue('tag=trend tag=gapup ');
  // tag= path.
  await input.fill('');
  await page.keyboard.type('t');
  await page.getByTestId('ac-item-tag=').click();
  await expect(input).toHaveValue('tag=');
  await page.keyboard.type('lo');
  await expect(page.getByTestId('ac-item-loss')).toBeVisible();
  // Round 24 B13: Tab leaves the field instead of picking.
  await page.keyboard.press('Tab');
  await expect(input).toHaveValue('tag=lo');
  await expect(input).not.toBeFocused();
});
