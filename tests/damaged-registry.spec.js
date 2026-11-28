import { test, expect } from '@playwright/test';

// Scan fix #2 (MEDIUM): a damaged backup registry used to lock the app
// out permanently — parseBackup passed sb_datasets / sb_current_dataset
// through unvalidated, and initStorage threw on every launch after the
// import (the old DB was already wiped). The registry is now validated
// before the wipe, and initStorage falls back to the default dataset
// when the stored registry is damaged by any route. The same class is
// guarded at the read sites: a non-array extra_weeks and a non-object
// week label no longer crash the journal render.

const firstCell = '[data-testid^="day-cell-"]';

// idb-keyval cannot be imported as a bare specifier inside page.evaluate,
// so damaged values are written with the raw IndexedDB API. idb-keyval's
// default store is DB 'keyval-store', object store 'keyval'.
async function damageKeys(page, pairs) {
  await page.evaluate(async (pairs) => {
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('keyval-store');
      req.onsuccess = () => {
        const tx = req.result.transaction('keyval', 'readwrite');
        const store = tx.objectStore('keyval');
        for (const [k, v] of pairs) store.put(v, k);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });
  }, pairs);
}

test.describe('Damaged registry / stored shapes (scan fix #2)', () => {
  test('a damaged stored registry falls back to the default dataset instead of locking the app out', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('add-week-btn').click();
    await expect(page.locator(firstCell).first()).toBeVisible();
    const testid = await page.locator(firstCell).first().getAttribute('data-testid');
    const weekId = testid.replace('day-cell-', '').replace('-Monday', '');

    // Damage the registry directly in IndexedDB, the way a bad import
    // (or hand-edited storage) would have left it.
    await damageKeys(page, [
      ['sb_datasets', 'not-an-array'],
      ['sb_current_dataset', 'bank-nifty_2026'],
    ]);

    await page.reload();
    // No startup error screen, the journal renders, and the app lands
    // on the default dataset.
    await expect(page.getByTestId('startup-error')).toHaveCount(0);
    await expect(page.locator(firstCell).first()).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('dataset-index-select')).toHaveValue('Nifty 50');
    // The week survived the recovery (its keys were never touched).
    expect(await page.locator(`[data-testid="week-row-${weekId}"]`).count()).toBe(1);
  });

  test('a damaged stored registry with one valid entry keeps that entry', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('add-week-btn').click();
    await expect(page.locator(firstCell).first()).toBeVisible();

    await damageKeys(page, [
      ['sb_datasets', [
        { id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 },
        'garbage-entry',
        { id: 'bank-nifty_2026', index: 'Bank Nifty' },
      ]],
      ['sb_current_dataset', 'nifty-50_2026'],
    ]);

    await page.reload();
    await expect(page.getByTestId('startup-error')).toHaveCount(0);
    await expect(page.locator(firstCell).first()).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId('dataset-index-select')).toHaveValue('Nifty 50');
  });

  test('importing a backup with a damaged registry is rejected and the journal is untouched', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('add-week-btn').click();
    await expect(page.locator(firstCell).first()).toBeVisible();

    const result = await page.evaluate(async () => {
      const s = await import('/src/data/storage.js');
      const damaged = JSON.stringify([
        ['sb_datasets', 'not-an-array'],
        ['sb_current_dataset', 'nifty-50_2026'],
        ['sb_ds_nifty-50_2026__extra_weeks', [{ id: 'week-x', days: [] }]],
      ]);
      try {
        await s.importDatabase(damaged);
        return { threw: false };
      } catch (e) {
        return { threw: true, message: e.message };
      }
    });
    expect(result.threw).toBe(true);
    expect(result.message).toMatch(/Invalid backup/);

    // The existing week is still there — nothing was wiped.
    await page.reload();
    await expect(page.locator(firstCell).first()).toBeVisible({ timeout: 15000 });
  });

  test('a non-object week label falls back to the trade dates instead of crashing the journal', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('add-week-btn').click();
    const testid = await page.locator(firstCell).first().getAttribute('data-testid');
    const weekId = testid.replace('day-cell-', '').replace('-Monday', '');
    await expect(page.locator(firstCell).first()).toBeVisible();

    await page.evaluate(async ({ weekId }) => {
      const s = await import('/src/data/storage.js');
      // Damage the label shape, then persist it so a reload reads the
      // damaged value back.
      s.setWeekLabel(weekId, 'a-string-not-an-object');
      await s.flushAllWeekDocs();
    }, { weekId });

    await page.reload();
    // The journal renders (no blank page), the week row is still there
    // with its dates fallen back, and search still works: a query that
    // matches nothing filters the row out, clearing it brings it back.
    // (A bare word searches notes only, so 'monday' matches nothing
    // here — the point is the search index builds without throwing on
    // the damaged label.)
    await expect(page.locator(firstCell).first()).toBeVisible({ timeout: 15000 });
    await page.getByTestId('search-input').fill('zzz-nothing-matches');
    await page.waitForTimeout(300);
    await expect(page.locator(firstCell).first()).toHaveCount(0);
    await page.getByTestId('search-input').fill('');
    await page.waitForTimeout(300);
    await expect(page.locator(firstCell).first()).toBeVisible();
  });

  test('a non-array extra_weeks renders the empty state instead of crashing', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('add-week-btn').click();
    await expect(page.locator(firstCell).first()).toBeVisible();

    await damageKeys(page, [['sb_ds_nifty-50_2026__extra_weeks', 'not-an-array']]);

    await page.reload();
    // The app renders (no blank page, no startup error) — the damaged
    // custom-weeks list reads as empty, so the journal shows its empty
    // state, and adding a week still works.
    await expect(page.getByTestId('startup-error')).toHaveCount(0);
    await expect(page.getByText('No entries yet')).toBeVisible({ timeout: 15000 });
    await page.getByTestId('add-week-btn').click();
    await expect(page.locator(firstCell).first()).toBeVisible();
  });
});
