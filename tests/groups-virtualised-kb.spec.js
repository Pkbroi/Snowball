import { test, expect } from '@playwright/test';
test.use({ viewport: { width: 1700, height: 950 } });

// Groups virtualisation + kb direct lookup + natural week order
// (2026-12-22): 200 matching weeks must not render 1,000 cells.
test('200-week group virtualises, orders naturally, arrows cross unmounted rows', async ({ page }) => {
  const p = 'sb_ds_nifty-50_2026__';
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
  const entries = [
    ['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]],
    ['sb_current_dataset', 'nifty-50_2026'],
    ['sb_groups', [{ id: 'grp-big', name: 'Loss days', query: 'tag=loss' }]],
  ];
  const weeks = [];
  for (let w = 0; w < 200; w++) {
    const id = `week-big-${w}`;
    weeks.push({ id, weekStart: `Week ${w + 1}`, weekEnd: '', remarks: '', isCustom: true,
      days: days.map((d) => ({ day: d, img: null, outcome: null, notes: '', instrument: null, timeframe: null, session: null, rr: null })) });
    entries.push([`${p}wk_${id}`, { v: 1, label: { weekStart: `Week ${w + 1} · 2026`, weekEnd: '' },
      days: Object.fromEntries(days.map((d) => [d, { tags: ['loss'] }])) }]);
  }
  entries.push([`${p}extra_weeks`, weeks]);
  await page.goto('/');
  await page.evaluate(async (j) => {
    const s = await import('/src/data/storage.js');
    await s.importDatabase(j);
    sessionStorage.setItem('sb_active_group', 'grp-big');
  }, JSON.stringify(entries));
  await page.reload();
  await expect(page.getByTestId('group-view')).toBeVisible({ timeout: 30000 });
  await expect(page.locator('[data-kb-cell]').first()).toBeVisible({ timeout: 30000 });

  const cells = await page.locator('[data-kb-cell]').count();
  expect(cells).toBeLessThan(100);

  // Natural order: Week 1, Week 2, Week 3 … not 1, 11, 101.
  const heads = await page.locator('[data-testid="group-view"] [data-kb-row="0"], [data-testid="group-view"] [data-kb-row="1"], [data-testid="group-view"] [data-kb-row="2"]')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-testid')));
  expect(heads[0]).toContain('week-big-0');
  expect(heads.some((h) => h.includes('week-big-1-'))).toBeTruthy();
  expect(heads.some((h) => h.includes('week-big-10-'))).toBeFalsy();

  // ArrowDown repeatedly crosses rows that start unmounted.
  await page.locator('[data-kb-row="0"][data-kb-col="0"]').click();
  for (let i = 0; i < 15; i++) { await page.keyboard.press('ArrowDown'); await page.waitForTimeout(60); }
  await expect.poll(() => page.evaluate(() => document.activeElement?.dataset.kbRow)).toBe('15');

  // End reaches the last week; Home returns.
  await page.keyboard.press('End');
  await expect.poll(() => page.evaluate(() => document.activeElement?.dataset.kbRow), { timeout: 10000 }).toBe('199');
  await page.keyboard.press('Home');
  await expect.poll(() => page.evaluate(() => document.activeElement?.dataset.kbRow), { timeout: 10000 }).toBe('0');

  // Scrolling the panel scroller reaches the last week too.
  await page.evaluate(() => {
    const el = document.querySelector('[data-testid="group-view"] [data-virtuoso-scroller]');
    if (el) el.scrollTop = el.scrollHeight;
  });
  await expect(page.locator('[data-kb-row="199"]').first()).toBeVisible({ timeout: 10000 });
});
