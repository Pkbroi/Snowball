import { test, expect } from '@playwright/test';

// Right-click a tag chip -> Edit (requested 2026-12-11). The chip turns
// into an inline input; Enter/blur commits, Escape cancels, clearing
// the text removes the tag, renaming onto an existing tag merges.

test.use({ viewport: { width: 1700, height: 950 } });
const OUT = '/home/hatch/workspace/your_files';

async function openDayWithTags(page, tagsToAdd) {
  await page.goto('/');
  await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(500);
  const weekId = await page.locator('[data-testid^="week-row-"]').first()
    .evaluate((e) => e.getAttribute('data-testid').replace('week-row-', ''));
  await page.getByTestId(`day-cell-${weekId}-Monday`).dblclick();
  await expect(page.getByTestId('tags-row')).toBeVisible({ timeout: 30000 });
  const input = page.getByPlaceholder('Add tag...');
  for (const t of tagsToAdd) {
    await input.fill(t);
    await input.press('Enter');
  }
  await expect(page.getByTestId('tag-chip')).toHaveCount(tagsToAdd.length);
  return weekId;
}

async function chipTexts(page) {
  return page.getByTestId('tag-chip').evaluateAll(
    (els) => els.map((e) => e.textContent.replace('close', '').trim()));
}

async function startEdit(page, tag) {
  await page.getByTestId('tag-chip').filter({ hasText: tag }).click({ button: 'right' });
  await expect(page.getByTestId('tag-ctx-menu')).toBeVisible();
  await page.getByTestId('tag-ctx-edit').click();
  const input = page.getByTestId('tag-edit-input');
  await expect(input).toBeVisible();
  await expect(input).toHaveValue(tag);
  return input;
}

test('right-click a tag -> Edit renames it in place and persists', async ({ page }) => {
  test.setTimeout(120000);
  await openDayWithTags(page, ['gapup', 'loss']);

  await page.getByTestId('tag-chip').filter({ hasText: 'gapup' }).click({ button: 'right' });
  await expect(page.getByTestId('tag-ctx-menu')).toBeVisible();
  await page.screenshot({ path: `${OUT}/tag-edit-menu.png` });
  await page.getByTestId('tag-ctx-edit').click();
  const input = page.getByTestId('tag-edit-input');
  await expect(input).toHaveValue('gapup');
  await page.screenshot({ path: `${OUT}/tag-edit-inline.png` });
  await input.fill('gapup2');
  await input.press('Enter');
  await expect(page.getByTestId('tag-edit-input')).toHaveCount(0);
  expect(await chipTexts(page)).toEqual(['gapup2', 'loss']); // place kept

  // Persists across a restart (debounced week-doc save, then reload —
  // the hash route reloads straight back into this day).
  await page.waitForTimeout(900);
  await page.reload();
  await expect(page.getByTestId('tags-row')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('tag-chip')).toHaveCount(2);
  expect(await chipTexts(page)).toEqual(['gapup2', 'loss']);
});

test('Escape cancels the edit; menu closes on outside click and Escape', async ({ page }) => {
  test.setTimeout(120000);
  await openDayWithTags(page, ['gapup', 'loss']);

  const input = await startEdit(page, 'loss');
  await input.fill('xyz');
  await input.press('Escape');
  await expect(page.getByTestId('tag-edit-input')).toHaveCount(0);
  expect(await chipTexts(page)).toEqual(['gapup', 'loss']);

  // Menu closes on Escape without opening the editor.
  await page.getByTestId('tag-chip').filter({ hasText: 'gapup' }).click({ button: 'right' });
  await expect(page.getByTestId('tag-ctx-menu')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('tag-ctx-menu')).toHaveCount(0);
  await expect(page.getByTestId('tag-edit-input')).toHaveCount(0);

  // Menu closes on an outside click.
  await page.getByTestId('tag-chip').filter({ hasText: 'gapup' }).click({ button: 'right' });
  await expect(page.getByTestId('tag-ctx-menu')).toBeVisible();
  await page.mouse.click(60, 60);
  await expect(page.getByTestId('tag-ctx-menu')).toHaveCount(0);
  expect(await chipTexts(page)).toEqual(['gapup', 'loss']);
});

test('renaming onto an existing tag merges; clearing the text removes it', async ({ page }) => {
  test.setTimeout(120000);
  await openDayWithTags(page, ['gapup', 'loss']);

  // Rename gapup -> LOSS: merges into the existing loss chip.
  let input = await startEdit(page, 'gapup');
  await input.fill('LOSS');
  await input.press('Enter');
  expect(await chipTexts(page)).toEqual(['loss']);

  // Clear the text and commit: the tag is removed.
  input = await startEdit(page, 'loss');
  await input.fill('');
  await input.press('Enter');
  await expect(page.getByTestId('tag-chip')).toHaveCount(0);
});
