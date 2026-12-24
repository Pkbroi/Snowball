import { test, expect } from '@playwright/test';

// Stale unload-stash replay. The localStorage safety-net stash
// (sb_pending_week_saves / sb_pending_event_saves) is written on
// visibilitychange->hidden (window minimised) as well as beforeunload,
// but was only ever cleared by the replay at the next startup. So:
// edit -> minimise (stash written) -> restore -> edit again (the save
// lands in IndexedDB) -> close -> reopen: initStorage replayed the
// STALE stash over the newer document and the later edit vanished.
// Reported by the user as "when I add the tag in the chart, it is not
// saving — when I get back to the chart after sometime, the tag is
// not there."
//
// The fix: a successful save clears that week/event's stash entry, so
// the stash only ever holds edits IndexedDB does not have yet.

async function setVisibility(page, state) {
  await page.evaluate((s) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}

// Read one IndexedDB value (keyval-store/keyval) whose key contains
// the needle — used to prove a save really landed before "restarting".
async function readIdbValue(page, needle) {
  return page.evaluate(async (n) => {
    const db = await new Promise((resolve, reject) => {
      const r = indexedDB.open('keyval-store');
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    const keys = await new Promise((resolve, reject) => {
      const r = db.transaction('keyval').objectStore('keyval').getAllKeys();
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    const key = keys.find((k) => typeof k === 'string' && k.includes(n));
    if (!key) return null;
    return new Promise((resolve, reject) => {
      const r = db.transaction('keyval').objectStore('keyval').get(key);
      r.onsuccess = () => resolve(r.result ?? null);
      r.onerror = () => reject(r.error);
    });
  }, needle);
}

test.describe('Stale unload-stash replay', () => {
  test('a tag added after minimising survives a restart', async ({ page }) => {
    test.setTimeout(120000);
    await page.goto('/');
    await page.getByTestId('add-week-btn').click();
    const firstDayCell = page.locator('[data-testid^="day-cell-"]').first();
    await expect(firstDayCell).toBeVisible();
    await firstDayCell.dblclick();
    await expect(page).toHaveURL(/\/trade\/.*/);
    const tagInput = page.getByPlaceholder('Add tag...');
    const chips = page.locator('div:has(> input[placeholder="Add tag..."]) > span');

    // First tag, then "minimise" inside the 500ms debounce: the unload
    // stash is written with the week document as of now.
    await tagInput.fill('first');
    await tagInput.press('Enter');
    await expect(chips).toHaveCount(1);
    // Read the stash in the same task as the hide: round 10's landed
    // write clears its entry per-seq, possibly before a later read.
    const stash = await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      return localStorage.getItem('sb_pending_week_saves');
    });
    expect(stash).not.toBeNull(); // setup check: the stash really was written
    await setVisibility(page, 'visible');

    // Second tag after restoring; its save lands in IndexedDB.
    await tagInput.fill('second');
    await tagInput.press('Enter');
    await expect(chips).toHaveCount(2);
    await expect.poll(async () => {
      const doc = await readIdbValue(page, '__wk_');
      return doc?.days?.Monday?.tags ?? [];
    }, { timeout: 10000 }).toEqual(['first', 'second']);

    // Restart: the stale stash must not revert the week document.
    await page.reload();
    await page.goto('/#/');
    const cell = page.locator('[data-testid^="day-cell-"]').first();
    await expect(cell).toBeVisible({ timeout: 30000 });
    await cell.dblclick();
    await expect(page).toHaveURL(/\/trade\/.*/);
    await expect(chips).toHaveCount(2);
    await expect(chips.filter({ hasText: 'second' })).toHaveCount(1);
  });

  test('event cell text edited after minimising survives a restart', async ({ page }) => {
    test.setTimeout(120000);
    await page.goto('/');
    await page.getByTestId('add-week-btn').click();
    await page.waitForTimeout(500);
    const evId = await page.evaluate(async () => {
      const s = await import('/src/data/storage.js');
      const ev = await s.createEvent('Budget Day 2026', 'Nifty 50');
      return ev.id;
    });
    await page.reload();
    await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible({ timeout: 30000 });

    const openEvent = async () => {
      await page.getByTestId('dataset-menu-btn').click();
      await expect(page.getByTestId('dataset-menu')).toBeVisible();
      await page.getByTestId(`menu-event-${evId}`).click();
      await expect(page.getByTestId('event-grid')).toBeVisible();
    };
    await openEvent();

    const cell = page.getByTestId('event-cell-r1-c1');
    await cell.click();
    const input = page.getByTestId('event-cell-input-r1-c1');
    await expect(input).toBeVisible();
    await input.fill('alpha');
    // Minimise inside the debounce: the stash is written with 'alpha'.
    const stash = await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      return localStorage.getItem('sb_pending_event_saves');
    });
    expect(stash).not.toBeNull(); // setup check
    await setVisibility(page, 'visible');

    // Edit again after restoring; the debounced save lands in IndexedDB.
    await input.fill('beta');
    await expect.poll(async () => {
      const grid = await readIdbValue(page, `sb_ev_${evId}`);
      return grid?.rows?.[0]?.cells?.c1?.v ?? null;
    }, { timeout: 10000 }).toBe('beta');

    // Restart: the stale stash must not revert the grid to 'alpha'.
    // (The event view itself persists across reload.)
    await page.reload();
    await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 30000 });
    await expect(page.getByTestId('event-cell-r1-c1')).toContainText('beta');
  });
});
