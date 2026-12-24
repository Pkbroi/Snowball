import { test, expect } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';

// Round 17 keyboard/a11y walkthrough: portal menus, settings trap,
// roving grids, Enter/Space fullscreen+upload paths, annotation
// marks by keyboard, aria state/live regions, reduced motion.
test.use({ viewport: { width: 1700, height: 950 } });

async function seed(page) {
  const p = 'sb_ds_nifty-50_2026__';
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
  const png = makeChartPng(1200, 675).toString('base64');
  const entries = [['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]], ['sb_current_dataset', 'nifty-50_2026']];
  const weeks = [];
  for (let w = 0; w < 4; w++) {
    const id = `week-a-${w}`;
    weeks.push({
      id, weekStart: `${w + 1} Dec`, weekEnd: `${w + 5} Dec`, remarks: '', isCustom: true,
      days: days.map((d) => ({ day: d, img: null, outcome: null, notes: '', instrument: null, timeframe: null, session: null, rr: null })),
    });
    entries.push([`${p}wk_${id}`, {
      v: 1, label: { weekStart: `${w + 1} Dec`, weekEnd: `${w + 5} Dec` }, remarks: '',
      days: w === 0 ? { Monday: { date: '2026-12-01', tags: ['gapup'] } } : {},
    }]);
    for (const d of days) entries.push([`${p}img_${id}_${d}`, 'data:image/png;base64,' + png]);
  }
  entries.push([`${p}extra_weeks`, weeks]);
  entries.push([`${p}ann_week-a-0_Monday`, [
    { id: 'm1', type: 'line', x: 50, y: 50 },
    { id: 'm2', type: 'comment', x: 20, y: 20, text: 'entry here' },
    { id: 'm3', type: 'arrow-green-up', x: 70, y: 60 },
  ]]);
  await page.goto('/');
  await page.evaluate(async (j) => { const s = await import('/src/data/storage.js'); await s.importDatabase(j); }, JSON.stringify(entries));
  // One event with a picture cell for the event-grid keyboard path.
  const ev = await page.evaluate(async (pngB64) => {
    const s = await import('/src/data/storage.js');
    const e = await s.createEvent('Budget Day 2026', 'Nifty 50');
    const g = await s.getEventGrid(e.id);
    const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
    await s.setEventCellImage(e.id, g.rows[0].id, g.cols[0].id, new File([bytes], 'c.png', { type: 'image/png' }));
    g.rows[0].cells[g.cols[0].id] = { t: 'image' };
    g.rows[0].cells[g.cols[1].id] = { t: 'text', v: 'GDP 7.2%' };
    await s.saveEventGrid(e.id, g);
    return { id: e.id, rowId: g.rows[0].id, colIds: g.cols.map((c) => c.id) };
  }, png);
  await page.reload();
  await expect(page.getByTestId('week-row-week-a-0')).toBeVisible({ timeout: 30000 });
  return ev;
}

test('portal menus: Escape/arrows/focus-return/aria; groups popover traps Tab', async ({ page }) => {
  test.setTimeout(120000);
  await seed(page);
  const trigger = page.getByTestId('dataset-menu-btn');
  await expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
  await trigger.focus();
  await page.keyboard.press('Enter');
  const menu = page.getByRole('menu', { name: 'Indices and events' });
  await expect(menu).toBeVisible();
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  // Focus lands on the current index item.
  await expect(page.getByTestId('menu-index-nifty-50')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByTestId('menu-new-index')).toBeFocused();
  await page.keyboard.press('End');
  await expect(page.getByTestId('menu-new-event')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();
  // Tab dismisses instead of escaping into the page behind the portal.
  await page.keyboard.press('Enter');
  await expect(menu).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(menu).toHaveCount(0);

  const groupsBtn = page.getByTestId('groups-btn');
  await groupsBtn.focus();
  await page.keyboard.press('Enter');
  const groups = page.getByRole('dialog', { name: 'Chart groups' });
  await expect(groups).toBeVisible();
  await expect(page.getByTestId('groups-none')).toBeFocused();
  for (let i = 0; i < 8; i++) await page.keyboard.press('Tab');
  expect(await page.evaluate(() => !!document.activeElement?.closest('[data-testid="groups-menu"]'))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(groups).toHaveCount(0);
  await expect(groupsBtn).toBeFocused();

  // Search combobox + listbox semantics.
  const search = page.getByRole('combobox', { name: 'Search journal' });
  await search.click();
  await search.pressSequentially('gap');
  await expect(page.getByRole('listbox', { name: 'Tag suggestions' })).toBeVisible({ timeout: 10000 });
  await expect(search).toHaveAttribute('aria-expanded', 'true');
  await expect(search).toHaveAttribute('aria-activedescendant', 'ac-option-0');
  await page.keyboard.press('Escape');
  await search.fill('tag=gapup');
  await expect(page.getByTestId('search-matched-count')).toHaveAttribute('aria-live', 'polite');
});

test('settings trapped; confirm focuses Cancel; Escape steps back then closes', async ({ page }) => {
  test.setTimeout(120000);
  await seed(page);
  const btn = page.getByTestId('settings-btn');
  await btn.focus();
  await page.keyboard.press('Enter');
  const panel = page.getByRole('dialog', { name: 'Settings' });
  await expect(panel).toBeVisible();
  for (let i = 0; i < 10; i++) await page.keyboard.press('Tab');
  expect(await page.evaluate(() => !!document.activeElement?.closest('[data-testid="settings-panel"]'))).toBe(true);
  await page.getByTestId('format-wipe-btn').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('format-confirm-cancel')).toBeFocused();
  await page.keyboard.press('Escape'); // back out of confirm, panel stays
  await expect(page.getByTestId('format-confirm')).toHaveCount(0);
  await expect(panel).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(btn).toBeFocused();
  // View toggle pressed state.
  await expect(page.getByTestId('view-charts-btn')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('view-evaluation-btn').click();
  await expect(page.getByTestId('view-evaluation-btn')).toHaveAttribute('aria-pressed', 'true');
});

test('roving grid, Space opens day, Enter fullscreen, marks by keyboard', async ({ page }) => {
  test.setTimeout(180000);
  await seed(page);
  // One Tab stop for the whole journal grid.
  await expect.poll(() => page.evaluate(() =>
    [...document.querySelectorAll('[data-kb-scope] [data-kb-cell]')].filter((c) => c.tabIndex === 0).length,
  )).toBe(1);
  const cell = page.getByTestId('day-cell-week-a-0-Monday');
  await expect(cell).toHaveAttribute('role', 'button');
  await expect(cell).toHaveAttribute('aria-label', /Monday.*chart.*Enter to open/);
  await cell.focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('day-cell-week-a-0-Tuesday')).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(cell).toBeFocused();
  await page.keyboard.press(' '); // Space = double-click alternative
  await expect(page.getByTestId('chart-image-container')).toBeVisible({ timeout: 15000 });

  const chart = page.getByTestId('chart-image-container');
  await chart.focus();
  await page.keyboard.press('Enter'); // fullscreen, no double-click
  const lightbox = page.getByRole('dialog', { name: 'Fullscreen chart' });
  await expect(lightbox).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('ann-mark')).toHaveCount(3);
  // One roving Tab stop among marks.
  expect(await page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="ann-mark"]')].filter((m) => m.tabIndex === 0).length)).toBe(1);
  // Tab through the dialog until a mark is focused.
  let onMark = false;
  for (let i = 0; i < 10 && !onMark; i++) {
    await page.keyboard.press('Tab');
    onMark = await page.evaluate(() => document.activeElement?.dataset?.testid === 'ann-mark');
  }
  expect(onMark).toBe(true);
  await expect(page.locator('[data-testid="ann-mark"]:focus')).toHaveAttribute('aria-label', /Horizontal line/);
  // Arrow keys move the line and persist.
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect.poll(() => page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    return s.getAnnotations('week-a-0', 'Monday').find((a) => a.id === 'm1')?.y;
  }), { timeout: 10000 }).toBeGreaterThan(50);
  // PageDown cycles to the comment; Enter edits; Escape returns to the mark.
  await page.keyboard.press('PageDown');
  await expect(page.locator('[data-testid="ann-mark"]:focus')).toHaveAttribute('aria-label', /Comment: entry here/);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('ann-comment-text')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-testid="ann-mark"]:focus')).toHaveAttribute('data-ann-type', 'comment');
  // Delete removes it; focus lands on the neighbour mark.
  await page.keyboard.press('Delete');
  await expect(page.getByTestId('ann-mark')).toHaveCount(2);
  expect(await page.evaluate(() => document.activeElement?.dataset?.testid)).toBe('ann-mark');
  // Escape deselects, Escape again closes; focus returns to the chart.
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(lightbox).toHaveCount(0);
  await expect(chart).toBeFocused();
});

test('event grid: Enter fullscreen on picture, edit on text, menu + Alt-resize', async ({ page }) => {
  test.setTimeout(180000);
  const ev = await seed(page);
  await page.getByTestId('dataset-menu-btn').click();
  await page.getByTestId(`menu-event-${ev.id}`).click();
  await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 15000 });
  const pic = page.getByTestId(`event-cell-${ev.rowId}-${ev.colIds[0]}`);
  await expect(pic).toHaveAttribute('aria-label', /picture.*Enter for fullscreen/);
  await pic.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Fullscreen chart' })).toBeVisible({ timeout: 15000 });
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('chart-lightbox')).toHaveCount(0);
  // Text cell: Enter edits.
  const text = page.getByTestId(`event-cell-${ev.rowId}-${ev.colIds[1]}`);
  await text.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId(`event-cell-input-${ev.rowId}-${ev.colIds[1]}`)).toBeFocused();
  await page.keyboard.press('Escape');
  // Context menu by keyboard, Escape returns focus to the cell.
  await text.focus();
  await page.keyboard.press('Shift+F10');
  await expect(page.getByRole('menu', { name: 'Row and column options' })).toBeVisible();
  await expect(page.getByTestId('ev-ctx-add-left')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByTestId('ev-ctx-add-right')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('ev-ctx-menu')).toHaveCount(0);
  await expect(text).toBeFocused();
  // Alt+Arrow resizes the column (pointer-handle alternative).
  const before = await text.evaluate((el) => el.offsetWidth);
  await page.keyboard.press('Alt+ArrowRight');
  await expect.poll(() => text.evaluate((el) => el.offsetWidth)).toBeGreaterThan(before);
  // Event settings trapped + Escape.
  await page.getByTestId('settings-btn').click();
  await expect(page.getByRole('dialog', { name: 'Event settings' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('event-settings')).toHaveCount(0);
});

test('ligatures hidden from AT, overscroll contained, reduced motion stops spinner', async ({ page }) => {
  test.setTimeout(120000);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await seed(page);
  const icons = await page.evaluate(() =>
    [...document.querySelectorAll('.material-symbols-outlined')]
      .map((el) => el.getAttribute('aria-hidden')));
  expect(icons.length).toBeGreaterThan(5);
  expect(icons.every((v) => v === 'true')).toBe(true);
  const motion = await page.evaluate(() => {
    const el = document.createElement('span');
    el.className = 'animate-spin';
    document.body.appendChild(el);
    const name = getComputedStyle(el).animationName;
    el.remove();
    return name;
  });
  expect(motion).toBe('none');
  await page.getByTestId('settings-btn').click();
  await expect(page.getByTestId('settings-panel')).toBeVisible();
  expect(await page.getByTestId('settings-panel').evaluate(
    (el) => getComputedStyle(el).overscrollBehavior)).toBe('contain');
});
