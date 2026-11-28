import { test, expect } from '@playwright/test';
import { ensureNotesEditor } from './helpers/notes-editor.js';

// Scan fix #3: a failed week-doc write used to show "Saved ✓" and lose
// the edit silently. The header now shows a red "Save failed" until a
// later write succeeds. The failure is forced by making every
// IndexedDB put for a week-document key throw (the registry and other
// keys are untouched, so the app starts normally).

const firstCell = '[data-testid^="day-cell-"]';

test.describe('Week-doc save failure is surfaced (scan fix #3)', () => {
  test('typing notes when the week-doc write fails shows "Save failed" in the header', async ({ page }) => {
    await page.addInitScript(() => {
      const origPut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        if (typeof key === 'string' && key.includes('wk_')) {
          throw new Error('simulated IndexedDB failure');
        }
        return origPut.call(this, value, key);
      };
    });

    await page.goto('/');
    await page.getByTestId('add-week-btn').click();
    await page.locator(firstCell).first().dblclick();
    const editor = await ensureNotesEditor(page);
    await editor.click();
    await editor.pressSequentially('hello failing save', { delay: 20 });

    // The 500ms debounce fires, the write fails, and the header shows
    // the failure instead of the old always-"Saved ✓".
    await expect(page.getByText('Save failed')).toBeVisible({ timeout: 10000 });
    await expect(page.getByText('Saved ✓')).toHaveCount(0);
    // The edit itself is still in the editor (memCache is intact).
    await expect(editor).toContainText('hello failing save');
  });
});
