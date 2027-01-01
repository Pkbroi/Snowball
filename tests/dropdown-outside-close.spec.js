import { test, expect } from '@playwright/test';
import { OUT } from './helpers/screenshots.js';

// Outside-click close for every dropdown/list (2026-12-28): clicking
// outside an open list closes it; clicking inside (or on its trigger)
// does not; picking an item still works; the outside click itself is
// not swallowed when it lands on another control (the Index/Groups
// backdrops sit below the z-30 header, so header clicks used to leave
// the list open until something was selected from it).
test.use({ viewport: { width: 1700, height: 950 } });

async function seedWeekWithTag(page) {
  await page.goto('/');
  await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(500);
  const weekId = await page.locator('[data-testid^="week-row-"]').first()
    .evaluate((e) => e.getAttribute('data-testid').replace('week-row-', ''));
  await page.evaluate(async (wid) => {
    const s = await import('/src/data/storage.js');
    s.setTags(wid, 'Monday', ['gapup']);
    await s.flushAllWeekDocs();
  }, weekId);
  await page.reload();
  await expect(page.getByTestId('dataset-menu-btn')).toBeVisible({ timeout: 30000 });
  return weekId;
}

test('header lists: outside header click closes, other control still works', async ({ page }) => {
  test.setTimeout(180000);
  await seedWeekWithTag(page);

  // Index list open -> click Groups (header): Index closes, Groups opens.
  await page.getByTestId('dataset-menu-btn').click();
  await expect(page.getByTestId('dataset-menu')).toBeVisible();
  await page.screenshot({ path: `${OUT}/dropdown-outside-close-index.png` });
  await page.getByTestId('groups-btn').click();
  await expect(page.getByTestId('dataset-menu')).toHaveCount(0);
  await expect(page.getByTestId('groups-menu')).toBeVisible();

  // Inside click (menu padding / save form area) stays open; the
  // New-group form inside the popover works and stays.
  await page.getByTestId('groups-new').click();
  await expect(page.getByTestId('group-name-input')).toBeVisible();
  await page.getByTestId('group-name-input').fill('Draft group');
  await expect(page.getByTestId('groups-menu')).toBeVisible();

  // Click Index trigger: Groups closes, Index opens (only one list).
  await page.getByTestId('dataset-menu-btn').click();
  await expect(page.getByTestId('groups-menu')).toHaveCount(0);
  await expect(page.getByTestId('dataset-menu')).toBeVisible();

  // Inside click on the section heading stays; picking closes.
  await page.getByTestId('dataset-menu').click({ position: { x: 20, y: 14 } });
  await expect(page.getByTestId('dataset-menu')).toBeVisible();
  await page.locator('[data-testid^="menu-index-"]').first().click();
  await expect(page.getByTestId('dataset-menu')).toHaveCount(0);

  // Trigger toggles shut.
  await page.getByTestId('dataset-menu-btn').click();
  await expect(page.getByTestId('dataset-menu')).toBeVisible();
  await page.getByTestId('dataset-menu-btn').click();
  await expect(page.getByTestId('dataset-menu')).toHaveCount(0);

  // Outside header control (zoom) closes AND zooms.
  const zoomLabel = await page.getByTestId('zoom-in-btn').getAttribute('aria-label');
  await page.getByTestId('groups-btn').click();
  await expect(page.getByTestId('groups-menu')).toBeVisible();
  await page.getByTestId('zoom-in-btn').click();
  await expect(page.getByTestId('groups-menu')).toHaveCount(0);
  await expect(page.getByTestId('zoom-in-btn')).not.toHaveAttribute('aria-label', zoomLabel);

  // Settings button closes the list and opens Settings; outside
  // click closes Settings (backdrop), inside click stays.
  await page.getByTestId('dataset-menu-btn').click();
  await expect(page.getByTestId('dataset-menu')).toBeVisible();
  await page.getByTestId('settings-btn').click();
  await expect(page.getByTestId('dataset-menu')).toHaveCount(0);
  await expect(page.getByTestId('settings-panel')).toBeVisible();
  await page.getByTestId('settings-panel').click({ position: { x: 30, y: 20 } });
  await expect(page.getByTestId('settings-panel')).toBeVisible();
  await page.mouse.click(60, 500);
  await expect(page.getByTestId('settings-panel')).toHaveCount(0);

  // Keyboard still: arrows + Escape on the Index list.
  await page.getByTestId('dataset-menu-btn').click();
  await expect(page.getByTestId('dataset-menu')).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('dataset-menu')).toHaveCount(0);
  await expect(page.getByTestId('dataset-menu-btn')).toBeFocused();
});

test('search autocomplete: inside stays, outside closes at once, pick works', async ({ page }) => {
  test.setTimeout(180000);
  await seedWeekWithTag(page);
  const input = page.getByTestId('search-input');
  await input.click();
  await page.keyboard.type('g');
  await expect(page.getByTestId('search-autocomplete')).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId('ac-item-gapup')).toBeVisible();
  // Click back inside the input: list stays.
  await input.click();
  await expect(page.getByTestId('search-autocomplete')).toBeVisible();
  // Outside press on a header control closes immediately (no blur wait)
  // and the control still works.
  await page.getByTestId('groups-btn').click();
  await expect(page.getByTestId('search-autocomplete')).toHaveCount(0);
  await expect(page.getByTestId('groups-menu')).toBeVisible();
  await page.mouse.click(60, 500);
  await expect(page.getByTestId('groups-menu')).toHaveCount(0);
  // Pick still works.
  await input.click();
  await input.fill('');
  await page.keyboard.type('g');
  await expect(page.getByTestId('ac-item-gapup')).toBeVisible({ timeout: 15000 });
  await page.getByTestId('ac-item-gapup').click();
  await expect(input).toHaveValue('tag=gapup ');
  await expect(page.getByTestId('search-autocomplete')).toHaveCount(0);
});

test('week context menu: inside stays, outside closes, pick works', async ({ page }) => {
  test.setTimeout(180000);
  const weekId = await seedWeekWithTag(page);
  const rows = page.locator('[data-testid^="week-row-"]');
  await expect(rows).toHaveCount(1);

  await page.getByTestId(`week-label-${weekId}`).click({ button: 'right', position: { x: 6, y: 6 } });
  await expect(page.getByTestId('week-ctx-menu')).toBeVisible();
  await page.getByTestId('week-ctx-menu').click({ position: { x: 3, y: 20 } });
  await expect(page.getByTestId('week-ctx-menu')).toBeVisible();
  await page.mouse.click(900, 700);
  await expect(page.getByTestId('week-ctx-menu')).toHaveCount(0);
  await expect(rows).toHaveCount(1);

  await page.getByTestId(`week-label-${weekId}`).click({ button: 'right', position: { x: 6, y: 6 } });
  await expect(page.getByTestId('week-ctx-menu')).toBeVisible();
  await page.getByTestId('ctx-add-below').click();
  await expect(page.getByTestId('week-ctx-menu')).toHaveCount(0);
  await expect(rows).toHaveCount(2);
});

test('event menu + event settings: inside stays, outside closes, pick works', async ({ page }) => {
  test.setTimeout(180000);
  await seedWeekWithTag(page);
  const evId = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Budget Day', 'Nifty 50');
    return ev.id;
  });
  await page.reload();
  await page.getByTestId('dataset-menu-btn').click();
  await page.getByTestId(`menu-event-${evId}`).click();
  await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('event-grid')).toContainText('7 columns');

  // Cell context menu.
  await page.getByTestId('event-cell-r1-c2').click({ button: 'right' });
  await expect(page.getByTestId('ev-ctx-menu')).toBeVisible();
  await page.getByTestId('ev-ctx-menu').click({ position: { x: 3, y: 20 } });
  await expect(page.getByTestId('ev-ctx-menu')).toBeVisible();
  await page.mouse.click(1500, 850);
  await expect(page.getByTestId('ev-ctx-menu')).toHaveCount(0);
  await page.getByTestId('event-cell-r1-c2').click({ button: 'right' });
  await expect(page.getByTestId('ev-ctx-menu')).toBeVisible();
  await page.getByTestId('ev-ctx-add-right').click();
  await expect(page.getByTestId('ev-ctx-menu')).toHaveCount(0);
  await expect(page.getByTestId('event-grid')).toContainText('8 columns');

  // Event settings panel: inside stays, outside closes.
  await page.getByTestId('settings-btn').click();
  await expect(page.getByTestId('event-settings')).toBeVisible();
  await page.getByTestId('event-rename-input').click();
  await expect(page.getByTestId('event-settings')).toBeVisible();
  await page.mouse.click(300, 600);
  await expect(page.getByTestId('event-settings')).toHaveCount(0);

  // Delete confirmation: outside press steps back, panel stays;
  // settings button toggles the panel shut.
  await page.getByTestId('settings-btn').click();
  await expect(page.getByTestId('event-settings')).toBeVisible();
  await page.getByTestId('event-delete-btn').click();
  await expect(page.getByTestId('event-delete-confirm-btn')).toBeVisible();
  await page.mouse.click(300, 600);
  await expect(page.getByTestId('event-settings')).toBeVisible();
  await expect(page.getByTestId('event-delete-confirm-btn')).toHaveCount(0);
  await expect(page.getByTestId('event-delete-btn')).toBeVisible();
  await page.getByTestId('settings-btn').click();
  await expect(page.getByTestId('event-settings')).toHaveCount(0);
});

test('detail tag + parameter menus: inside stays, outside closes, pick works', async ({ page }) => {
  test.setTimeout(180000);
  const weekId = await seedWeekWithTag(page);
  await page.getByTestId(`day-cell-${weekId}-Monday`).dblclick();
  await expect(page.getByTestId('tags-row')).toBeVisible({ timeout: 30000 });

  // Tag menu.
  await page.getByTestId('tag-chip').filter({ hasText: 'gapup' }).click({ button: 'right' });
  await expect(page.getByTestId('tag-ctx-menu')).toBeVisible();
  await page.getByTestId('tag-ctx-menu').click({ position: { x: 20, y: 5 } });
  await expect(page.getByTestId('tag-ctx-menu')).toBeVisible();
  await page.mouse.click(60, 60);
  await expect(page.getByTestId('tag-ctx-menu')).toHaveCount(0);
  await page.getByTestId('tag-chip').filter({ hasText: 'gapup' }).click({ button: 'right' });
  await page.getByTestId('tag-ctx-edit').click();
  await expect(page.getByTestId('tag-edit-input')).toHaveValue('gapup');
  await page.keyboard.press('Escape');

  // Parameter menu (Evaluation face).
  await page.getByTestId('notes-view-evaluation-btn').click();
  await expect(page.getByTestId('eval-panel')).toBeVisible({ timeout: 15000 });
  const row = page.locator('[data-testid^="param-row-"]').first();
  await expect(row).toBeVisible();
  const openParamMenu = async () => {
    await row.click({ button: 'right', position: { x: 30, y: 10 } });
    await expect(page.getByTestId('param-ctx-menu')).toBeVisible({ timeout: 5000 });
  };
  await openParamMenu();
  await page.getByTestId('param-ctx-menu').click({ position: { x: 20, y: 5 } });
  await expect(page.getByTestId('param-ctx-menu')).toBeVisible();
  await page.mouse.click(60, 60);
  await expect(page.getByTestId('param-ctx-menu')).toHaveCount(0);
  await openParamMenu();
  await page.getByTestId('param-ctx-edit').click();
  await expect(page.getByTestId('param-edit-name')).toBeVisible({ timeout: 5000 });
});

test('remarks toolbar header picker: outside click closes, pick works', async ({ page }) => {
  test.setTimeout(180000);
  const weekId = await seedWeekWithTag(page);
  await page.getByTestId(`remarks-cell-${weekId}`).click();
  await expect(page.locator('.remarks-modal-container')).toBeVisible({ timeout: 30000 });
  const picker = page.locator('.remarks-editor .ql-picker');
  await expect(picker).toBeVisible({ timeout: 15000 });
  await picker.locator('.ql-picker-label').click();
  await expect(picker).toHaveClass(/ql-expanded/);
  // Click in the editor (outside the picker): list closes, modal stays.
  await page.locator('.remarks-modal-container .ql-editor').click();
  await expect(picker).not.toHaveClass(/ql-expanded/);
  await expect(page.locator('.remarks-modal-container')).toBeVisible();
  // Pick still works.
  await picker.locator('.ql-picker-label').click();
  await expect(picker).toHaveClass(/ql-expanded/);
  await picker.locator('.ql-picker-item[data-value="2"]').click();
  await expect(picker).not.toHaveClass(/ql-expanded/);
  await page.keyboard.press('Escape');
  await expect(page.locator('.remarks-modal-container')).toHaveCount(0);
});
