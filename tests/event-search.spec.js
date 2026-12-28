import { test, expect } from '@playwright/test';

// Package 1: event search speaks the journal language (bare word /
// tag= / rem= over text cells, headings and detail notes/tags),
// with a count pill and prev/next jump in the event header; the
// remarks modal's configured Quill toolbar is no longer hidden by
// the global toolbar rule.
test.use({ viewport: { width: 1700, height: 950 } });

async function seedEvent(page) {
  await page.goto('/');
  await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(500);
  const evId = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Budget Day', 'Nifty 50');
    const cols = [
      { id: 'c1', w: 80, heading: 'Week' },
      { id: 'c2', w: 225, heading: 'Opening' },
      { id: 'c3', w: 225, heading: 'Follow-through' },
      { id: 'c4', w: 225, heading: '' },
      { id: 'c5', w: 225, heading: '' },
      { id: 'c6', w: 225, heading: '' },
      { id: 'c7', w: 260, heading: 'Remarks' },
    ];
    // 200 rows x 7 cols is over the mounted-cell budget, so the
    // last row starts virtualised/unmounted.
    const rows = Array.from({ length: 200 }, (_, i) => ({ id: `r${i + 1}`, h: 120, cells: {} }));
    rows[0].cells.c2 = { t: 'image', empty: true, detail: { tags: ['gapup'], notes: '<p>gapup held</p>' } };
    rows[1].cells.c7 = { t: 'text', v: 'gapup held' };
    rows[199].cells.c7 = { t: 'text', v: 'needle far away' };
    await s.saveEventGrid(ev.id, { v: 1, cols, rows });
    return ev.id;
  });
  await page.reload();
  await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible({ timeout: 30000 });
  await page.getByTestId('dataset-menu-btn').click();
  await page.getByTestId(`menu-event-${evId}`).click();
  await expect(page.getByTestId('event-grid')).toBeVisible();
}

test('event search: language, count pill, jump incl. virtualised match', async ({ page }) => {
  test.setTimeout(180000);
  await seedEvent(page);

  const search = page.getByTestId('search-input');
  await expect(search).toHaveAttribute('placeholder', 'Search event… tag=gapup + word');

  // Bare word: detail notes + text cell (tags are not bare-word hits).
  await search.fill('gapup');
  // Clear button keeps its absolute placement; its hit area is 24px.
  const clearStyle = await page.getByLabel('Clear search').evaluate((el) => ({
    position: getComputedStyle(el).position,
    pseudoWidth: getComputedStyle(el, '::after').width,
  }));
  expect(clearStyle).toEqual({ position: 'absolute', pseudoWidth: '24px' });
  await expect(page.getByTestId('event-search-matches')).toContainText('2 matches');
  await expect(page.getByTestId('event-cell-r1-c2')).toHaveClass(/ring-\[#2962ff\]/);
  // The ring must actually paint on a glass chart cell, not just
  // be a class .glass-cell's shadow overrides.
  await expect.poll(() => page.getByTestId('event-cell-r1-c2')
    .evaluate((el) => getComputedStyle(el).boxShadow)).toContain('41, 98, 255');
  await expect(page.getByTestId('event-cell-r2-c7')).toHaveClass(/ring-\[#2962ff\]/);

  // tag= reads detail tags exactly.
  await search.fill('tag=gapup');
  await expect(page.getByTestId('event-search-matches')).toContainText('1 match');
  await expect(page.getByTestId('event-cell-r1-c2')).toHaveClass(/ring-\[#2962ff\]/);
  await expect(page.getByTestId('event-cell-r2-c7')).not.toHaveClass(/ring-\[#2962ff\]/);

  // Heading is its own match; jump focuses the heading input.
  await search.fill('opening');
  await expect(page.getByTestId('event-search-matches')).toContainText('1 match');
  await expect(page.getByTestId('event-heading-c2')).toHaveClass(/ring-\[#2962ff\]/);
  await page.getByTestId('event-search-next').click();
  await expect(page.getByTestId('event-heading-input-c2')).toBeFocused();

  // Zero matches: pill shows 0, jump buttons disabled.
  await search.fill('zzz-nothing');
  await expect(page.getByTestId('event-search-matches')).toContainText('0 matches');
  await expect(page.getByTestId('event-search-prev')).toBeDisabled();
  await expect(page.getByTestId('event-search-next')).toBeDisabled();

  // Virtualised far match: unmounted before the jump, focused after.
  await search.fill('needle');
  await expect(page.getByTestId('event-search-matches')).toContainText('1 match');
  await expect(page.getByTestId('event-cell-r200-c7')).toHaveCount(0);
  await page.getByTestId('event-search-next').click();
  await expect(page.getByTestId('event-cell-r200-c7')).toBeFocused({ timeout: 10000 });
  // Prev cycles (single match wraps to itself).
  await page.getByTestId('event-search-prev').click();
  await expect(page.getByTestId('event-cell-r200-c7')).toBeFocused({ timeout: 10000 });
});

test('remarks modal shows its configured toolbar', async ({ page }) => {
  test.setTimeout(120000);
  await page.goto('/');
  await expect(page.getByTestId('search-input'))
    .toHaveAttribute('placeholder', 'Search… tag=(gapup+loss) + loss');
  await page.getByTestId('add-week-btn').click();
  // Hover-only controls reveal on focus-within too (invisible batch).
  await page.getByLabel('Week month label').first().focus();
  await expect.poll(() => page.locator('[data-testid^="delete-week-"]').first()
    .evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
  await page.locator('[data-testid^="remarks-cell-"]').first().focus();
  await expect.poll(() => page.locator('.sb-hover-reveal-60').first()
    .evaluate((el) => getComputedStyle(el).opacity)).toBe('0.6');
  await page.locator('[data-testid^="remarks-cell-"]').first().click();
  await expect(page.locator('.remarks-modal-container')).toBeVisible();
  const toolbar = page.locator('.remarks-editor .ql-toolbar');
  await expect(toolbar).toBeVisible();
  await expect(toolbar.locator('button.ql-bold')).toBeVisible();
  await expect(toolbar.locator('button.ql-italic')).toBeVisible();
  await expect(toolbar.locator('.ql-picker')).toBeVisible();
});
