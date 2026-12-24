import { test, expect } from '@playwright/test';

// Stability round 8, area B (journal): HIGH3 group scroll place,
// HIGH4 kbNav retry scrolling, MED11 rem= remarks + day counts,
// MED25/26/27/28, LOW29-33. See snowball-scan-2026-12-22.md.
test.use({ viewport: { width: 1700, height: 950 } });

const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
const P = 'sb_ds_nifty-50_2026__';

function weekEntry(id, n, { tags = {}, remarks = '' } = {}) {
  return [`${P}wk_${id}`, {
    v: 1,
    label: { weekStart: `Week ${n}`, weekEnd: '' },
    ...(remarks ? { remarks } : {}),
    days: Object.fromEntries(DAYS.map((d) => [d, { tags: tags[d] ?? [] }])),
  }];
}
function extraWeek(id, n, days = DAYS) {
  return {
    id, weekStart: `Week ${n}`, weekEnd: '', remarks: '', isCustom: true,
    days: days.map((d) => ({ day: d, img: null, outcome: null, notes: '', instrument: null, timeframe: null, session: null, rr: null })),
  };
}
async function seed(page, entries, activeGroup = null) {
  await page.goto('/');
  await page.evaluate(async ({ j, g }) => {
    const s = await import('/src/data/storage.js');
    await s.importDatabase(j);
    if (g) sessionStorage.setItem('sb_active_group', g);
  }, { j: JSON.stringify(entries), g: activeGroup });
  await page.reload();
}
const baseEntries = (groups) => [
  ['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]],
  ['sb_current_dataset', 'nifty-50_2026'],
  ['sb_groups', groups],
];
const panelScrollTop = (page) => page.evaluate(() =>
  document.querySelector('[data-testid="group-view"] [data-virtuoso-scroller]')?.scrollTop ?? -1);
async function setPanelScroll(page, top) {
  await page.evaluate((t) => {
    const el = document.querySelector('[data-testid="group-view"] [data-virtuoso-scroller]');
    if (el) el.scrollTop = t;
  }, top);
  await page.waitForTimeout(400);
}

test('HIGH3: group scroll place survives zoom, rename and group switch (keyed by id)', async ({ page }) => {
  test.setTimeout(120000);
  const entries = baseEntries([
    { id: 'grp-a', name: 'Loss days', query: 'tag=loss' },
    { id: 'grp-b', name: 'Breakout days', query: 'tag=breakout' },
  ]);
  const weeks = [];
  for (let w = 0; w < 60; w++) {
    weeks.push(extraWeek(`week-s-${w}`, w + 1));
    entries.push(weekEntry(`week-s-${w}`, w + 1, {
      tags: { Monday: w < 10 ? ['loss', 'breakout'] : ['loss'] },
    }));
  }
  entries.push([`${P}extra_weeks`, weeks]);
  await seed(page, entries, 'grp-a');
  await expect(page.locator('[data-kb-cell]').first()).toBeVisible({ timeout: 30000 });

  await setPanelScroll(page, 3000);
  const before = await panelScrollTop(page);
  expect(before).toBeGreaterThan(2500);
  // Saved under the group id, never under its title.
  const savedKeys = await page.evaluate(() =>
    Object.keys(sessionStorage).filter((k) => k.startsWith('sb_cross_scroll_')));
  expect(savedKeys).toContain('sb_cross_scroll_group-view_grp-a');
  expect(savedKeys.some((k) => k.includes('Loss days'))).toBeFalsy();

  // Zoom remounts Virtuoso: the place is restored, scaled by 1.1,
  // and the remount's scroll-to-0 does not erase it.
  await page.getByTestId('zoom-in-btn').click();
  await expect.poll(() => panelScrollTop(page), { timeout: 10000 })
    .toBeGreaterThan(before * 1.05);
  const zoomed = await panelScrollTop(page);
  expect(zoomed).toBeLessThan(before * 1.16);
  await page.waitForTimeout(500);
  expect(await panelScrollTop(page)).toBeGreaterThan(before * 1.05);

  // Rename: no remount, no jump, place still keyed by id.
  await page.getByTestId('groups-btn').click();
  await page.getByRole('button', { name: 'Rename Loss days' }).click();
  await page.getByTestId('group-rename-input').fill('Loss days renamed');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('group-view')).toContainText('Loss days renamed', { timeout: 15000 });
  await page.waitForTimeout(800);
  expect(Math.abs((await panelScrollTop(page)) - zoomed)).toBeLessThan(80);
  await page.mouse.click(20, 500); // close the groups menu (backdrop)

  // Switch away (starts at its own top) and back: place restored.
  await page.getByTestId('groups-btn').click();
  await page.getByTestId('group-item-grp-b').click();
  await expect(page.getByTestId('group-view')).toContainText('Breakout days', { timeout: 15000 });
  await expect.poll(() => panelScrollTop(page), { timeout: 10000 }).toBeLessThan(50);
  await page.getByTestId('groups-btn').click();
  await page.getByTestId('group-item-grp-a').click();
  await expect(page.getByTestId('group-view')).toContainText('Loss days renamed', { timeout: 15000 });
  await expect.poll(() => panelScrollTop(page), { timeout: 10000 })
    .toBeGreaterThan(zoomed * 0.92);
});

test('HIGH4/MED26/MED27: PageDown crosses long gap stretches, back-scans trailing gaps, retry cancels', async ({ page }) => {
  test.setTimeout(120000);
  const entries = baseEntries([
    { id: 'grp-mix', name: 'Loss or expiry', query: 'tag=loss , rem=expiry' },
  ]);
  const weeks = [];
  const present = new Set([0, 30, 38]);
  for (let w = 0; w < 80; w++) {
    weeks.push(extraWeek(`week-k-${w}`, w + 1));
    entries.push(present.has(w)
      ? weekEntry(`week-k-${w}`, w + 1, { tags: { Monday: ['loss'] } })
      : weekEntry(`week-k-${w}`, w + 1, { remarks: 'expiry week' }));
  }
  entries.push([`${P}extra_weeks`, weeks]);
  await seed(page, entries, 'grp-mix');
  await expect(page.locator('[data-kb-row="0"][data-kb-col="0"]')).toBeVisible({ timeout: 30000 });

  // PageDown from row 0: target row 10 is gap-only for 20 more
  // rows — the retry must keep scrolling until row 30 mounts.
  await page.locator('[data-kb-row="0"][data-kb-col="0"]').click();
  await page.keyboard.press('PageDown');
  await expect.poll(() => page.evaluate(() => document.activeElement?.dataset.kbRow),
    { timeout: 15000 }).toBe('30');

  // PageDown from row 30: target row 40 is in the trailing gap
  // stretch — back-scan lands on row 38, the last present cell.
  await page.keyboard.press('PageDown');
  await expect.poll(() => page.evaluate(() => document.activeElement?.dataset.kbRow),
    { timeout: 15000 }).toBe('38');

  // PageDown again: nothing present past row 38 — focus stays on
  // row 38 (the dead-end search must not strand it on <body>).
  await page.keyboard.press('PageDown');
  await page.waitForTimeout(2500);
  await expect.poll(() => page.evaluate(() => document.activeElement?.dataset.kbRow),
    { timeout: 10000 }).toBe('38');

  // MED27: a pending retry must not yank focus after the user
  // moves on. Start a long PageDown, focus elsewhere at once.
  await page.evaluate(() => {
    const scroller = document.querySelector('[data-testid="group-view"] [data-virtuoso-scroller]');
    if (scroller) scroller.scrollTop = 0;
  });
  await page.waitForTimeout(600);
  await page.locator('[data-kb-row="0"][data-kb-col="0"]').click();
  await page.evaluate(() => {
    const cell = document.querySelector('[data-kb-row="0"][data-kb-col="0"]');
    cell.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true }));
    document.querySelector('[data-testid="groups-btn"]').focus();
  });
  await page.waitForTimeout(1500);
  expect(await page.evaluate(() => document.activeElement?.dataset.testid)).toBe('groups-btn');
});

test('MED11: rem= group shows remarks on gap rows; counts are days everywhere', async ({ page }) => {
  test.setTimeout(120000);
  const entries = baseEntries([
    { id: 'grp-rem', name: 'Expiry weeks', query: 'rem=expiry' },
    { id: 'grp-gap', name: 'Gapup days', query: 'tag=gapup' },
  ]);
  entries.push(weekEntry('week-r-0', 1, { tags: { Monday: ['gapup'], Wednesday: ['gapup'] } }));
  entries.push(weekEntry('week-r-1', 2, { remarks: 'expiry week' }));
  entries.push(weekEntry('week-r-2', 3, { tags: { Tuesday: ['gapup'] } }));
  entries.push([`${P}extra_weeks`, [extraWeek('week-r-0', 1), extraWeek('week-r-1', 2), extraWeek('week-r-2', 3)]]);
  await seed(page, entries);
  await expect(page.getByTestId('week-row-week-r-0')).toBeVisible({ timeout: 30000 });

  // Journal header counts days, not weeks: 3 gapup days in 2 weeks.
  await page.getByTestId('search-input').fill('tag=gapup');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('search-matched-count')).toHaveText('3 matched', { timeout: 10000 });
  // Round 12: rem= counts the matched WEEK once (gap row), everywhere.
  await page.getByTestId('search-input').fill('rem=expiry');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('search-matched-count')).toHaveText('1 matched', { timeout: 10000 });
  await expect(page.getByTestId('remarks-cell-week-r-1')).toContainText('expiry week');

  // Dropdown and opened group agree, and the gap row shows remarks.
  await page.getByTestId('groups-btn').click();
  await expect(page.getByTestId('group-item-grp-rem')).toContainText('1', { timeout: 15000 });
  await page.getByTestId('group-item-grp-rem').click();
  const view = page.getByTestId('group-view');
  await expect(view).toContainText('1 matched', { timeout: 15000 });
  await expect(page.getByTestId('group-remarks-nifty-50_2026-week-r-1'))
    .toContainText('expiry week');
  for (const d of DAYS) {
    await expect(page.getByTestId(`group-gap-nifty-50_2026-week-r-1-${d}`)).toBeVisible();
  }
  await expect(view.locator('[data-kb-cell]')).toHaveCount(0);
});

test('MED28: group panel does not double-scroll at narrow width', async ({ page }) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width: 1300, height: 800 });
  const entries = baseEntries([{ id: 'grp-a', name: 'Loss days', query: 'tag=loss' }]);
  const weeks = [];
  for (let w = 0; w < 40; w++) {
    weeks.push(extraWeek(`week-n-${w}`, w + 1));
    entries.push(weekEntry(`week-n-${w}`, w + 1, { tags: { Monday: ['loss'] } }));
  }
  entries.push([`${P}extra_weeks`, weeks]);
  await seed(page, entries, 'grp-a');
  await expect(page.locator('[data-kb-cell]').first()).toBeVisible({ timeout: 30000 });
  const dims = await page.evaluate(() => {
    const outer = document.querySelector('[data-testid="main-scroll-container"]');
    const panel = document.querySelector('[data-testid="group-view"]');
    const scroller = panel.querySelector('[data-virtuoso-scroller]');
    return {
      outerScrollH: outer.scrollHeight, outerClientH: outer.clientHeight,
      outerScrollW: outer.scrollWidth, outerClientW: outer.clientWidth,
      panelW: panel.getBoundingClientRect().width,
      scrollerScrollH: scroller.scrollHeight, scrollerClientH: scroller.clientHeight,
    };
  });
  // Only the panel scroller scrolls vertically; the outer container
  // fits the panel exactly, and the panel fits the narrow window
  // (minWidth is the 225px-cell minimum, not the stale 1481px).
  expect(dims.scrollerScrollH).toBeGreaterThan(dims.scrollerClientH);
  expect(dims.outerScrollH).toBeLessThanOrEqual(dims.outerClientH + 2);
  expect(dims.outerScrollW).toBeLessThanOrEqual(dims.outerClientW + 2);
  expect(dims.panelW).toBeLessThanOrEqual(1300);
});

test('LOW33: journal aligns days by weekday name, missing day gets its slot', async ({ page }) => {
  test.setTimeout(120000);
  const entries = baseEntries([]);
  const shuffled = ['Wednesday', 'Monday', 'Friday', 'Tuesday']; // no Thursday
  entries.push([`${P}extra_weeks`, [extraWeek('week-w-0', 1, shuffled)]]);
  await seed(page, entries);
  await expect(page.getByTestId('week-row-week-w-0')).toBeVisible({ timeout: 30000 });
  const boxes = {};
  for (const d of DAYS) {
    boxes[d] = await page.getByTestId(`day-cell-week-w-0-${d}`).boundingBox();
    expect(boxes[d]).toBeTruthy();
  }
  for (let i = 1; i < DAYS.length; i++) {
    expect(boxes[DAYS[i]].x).toBeGreaterThan(boxes[DAYS[i - 1]].x);
  }
});

test('LOW29: return focus waits for the group scan and lands on the cell', async ({ page }) => {
  test.setTimeout(120000);
  const entries = baseEntries([{ id: 'grp-a', name: 'Loss days', query: 'tag=loss' }]);
  const weeks = [];
  for (let w = 0; w < 30; w++) {
    weeks.push(extraWeek(`week-f-${w}`, w + 1));
    entries.push(weekEntry(`week-f-${w}`, w + 1, { tags: { Monday: ['loss'] } }));
  }
  entries.push([`${P}extra_weeks`, weeks]);
  await seed(page, entries, 'grp-a');
  await expect(page.locator('[data-kb-cell]').first()).toBeVisible({ timeout: 30000 });
  await page.evaluate(() => {
    sessionStorage.setItem('sb_kb_focus', 'group-cell-nifty-50_2026-week-f-0-Monday');
  });
  await page.reload();
  await expect(page.getByTestId('group-cell-nifty-50_2026-week-f-0-Monday'))
    .toBeFocused({ timeout: 15000 });
});
