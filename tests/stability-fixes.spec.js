import { test, expect } from '@playwright/test';
import { collectAppDialogs } from './helpers/app-dialog.js';
import fs from 'node:fs';
import path from 'node:path';
import { makeChartPng } from './helpers/chart-png.js';
import { createDatasetViaMenu, switchToDataset, expectCurrentIndex, closeMenu } from './helpers/datasets.js';

// Stability-scan fixes round (2026-12-10): M1–M3, L1–L9, T1–T2.
// Each test has a discriminating negative control (it fails with the
// fix reverted); where a control does not discriminate, the test says
// so in its comment. No screenshots are saved here.
test.use({ viewport: { width: 1700, height: 950 } });
test.setTimeout(180000);

async function createEventInPage(page, name, index) {
  return page.evaluate(async ({ name, index }) => {
    const s = await import('/src/data/storage.js');
    return s.createEvent(name, index);
  }, { name, index });
}

async function openEventFromMenu(page, eventId) {
  await page.getByTestId('dataset-menu-btn').click();
  await page.getByTestId(`menu-event-${eventId}`).click();
  await expect(page.getByTestId('event-grid')).toBeVisible();
}

async function eventRows(page) {
  return page.locator('[data-testid^="event-row-"]').count();
}

async function weekRows(page) {
  return page.locator('[data-testid^="week-row-"]').count();
}

async function seedOneGroup(page) {
  await page.goto('/');
  await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(500);
  const [w] = await page.locator('[data-testid^="week-row-"]').evaluateAll(
    (els) => els.map((el) => el.getAttribute('data-testid').replace('week-row-', '')),
  );
  await page.evaluate(async ({ w }) => {
    const s = await import('/src/data/storage.js');
    s.setTags(w, 'Monday', ['gapup']);
    s.setTradeDate(w, 'Monday', '2026-11-23');
    await s.createGroup('Gapup', 'tag=gapup');
    await s.flushAllWeekDocs();
  }, { w });
  await page.reload();
  await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible({ timeout: 30000 });
}

async function openFirstGroup(page) {
  await page.getByTestId('groups-btn').click();
  await page.locator('[data-testid^="group-item-"]').first().click();
  await expect(page.getByTestId('group-view')).toBeVisible();
}

test.describe('Stability fixes (2026-12-10)', () => {
  test('M2: text typed in an event cell survives a reload without blur', async ({ page }) => {
    await page.goto('/');
    const ev = await createEventInPage(page, 'Budget Day 2026', 'Nifty 50');
    await openEventFromMenu(page, ev.id);
    const firstCell = page.locator('[data-testid^="event-cell-"]').first();
    await firstCell.click();
    const input = page.locator('[data-testid^="event-cell-input-"]').first();
    await input.pressSequentially('mid-edit GDP 7.2%', { delay: 20 });
    // Reload WITHOUT blurring: the debounce has not fired yet, so only
    // the unload stash can save the text. Negative control: without
    // the stash, the cell is empty after the reload.
    await page.reload();
    // The journal has no weeks in this fresh profile, so wait for the
    // header (which is always there) instead of a week row.
    await expect(page.getByTestId('dataset-menu-btn')).toBeVisible({ timeout: 30000 });
    await openEventFromMenu(page, ev.id);
    await expect(page.getByText('mid-edit GDP 7.2%')).toBeVisible();
  });

  test('M3: Ctrl+N in event mode adds an event row, not a journal week', async ({ page }) => {
    await page.goto('/');
    const ev = await createEventInPage(page, 'RBI Policy', 'Nifty 50');
    await openEventFromMenu(page, ev.id);
    expect(await eventRows(page)).toBe(2);
    await page.keyboard.press('Control+n');
    await expect(page.locator('[data-testid^="event-row-"]')).toHaveCount(3);
    // No stray week in the journal: switch back and count week rows.
    // The menu lists indices only — clicking the current index closes
    // the event and lands back on the journal.
    await page.getByTestId('dataset-menu-btn').click();
    await page.getByTestId('menu-index-nifty-50').click();
    await expect(page.getByTestId('event-grid')).toHaveCount(0);
    expect(await weekRows(page)).toBe(0);
  });

  test('L1: adding a week while a group is open clears the group and shows the new week', async ({ page }) => {
    await seedOneGroup(page);
    await openFirstGroup(page);
    await page.getByTestId('add-week-btn').click();
    // The group clears, so the single-year grid (seeded week + new
    // empty week) is shown. Negative control: without the clear the
    // group view stays and no week row appears.
    await expect(page.getByTestId('group-view')).toHaveCount(0);
    await expect(page.locator('[data-testid^="week-row-"]')).toHaveCount(2);
  });

  test('L2: group and All-years cannot both be on', async ({ page }) => {
    await seedOneGroup(page);
    // Pick All, then a group: the year pill must leave All behind.
    await page.getByTestId('dataset-year-select').selectOption('__all__');
    await expect(page.getByTestId('all-years-view')).toBeVisible();
    await openFirstGroup(page);
    await expect(page.getByTestId('group-view')).toBeVisible();
    // Year pill hides in a saved group (2026-12-12); All is off.
    await expect(page.getByTestId('dataset-year-select')).toHaveCount(0);
    await expect(page.getByTestId('all-years-view')).toHaveCount(0);
    // Clear the group, then All: the group stays cleared.
    await page.getByTestId('groups-btn').click();
    await page.getByTestId('groups-none').click();
    await page.getByTestId('dataset-year-select').selectOption('__all__');
    await expect(page.getByTestId('all-years-view')).toBeVisible();
    await expect(page.getByTestId('group-view')).toHaveCount(0);
    await expect(page.getByTestId('groups-btn')).toHaveText('None');
  });

  test('L3: picking All from the year pill clears the date filter but keeps the search', async ({ page }) => {
    await seedOneGroup(page);
    // A second year, so All actually spans years (2025 -> all years).
    await page.evaluate(async () => {
      const s = await import('/src/data/storage.js');
      await s.createDataset('Nifty 50', 2025);
      await s.switchDataset('nifty-50_2025');
    });
    await page.reload();
    await expect(page.getByTestId('dataset-menu-btn')).toBeVisible({ timeout: 30000 });
    // Set a date filter via the GoTo modal (the white dot appears).
    await page.locator('button[title="Go to date filter"]').click();
    await page.locator('input[type="date"]').first().fill('2026-11-23');
    await page.getByRole('button', { name: 'Go to', exact: true }).click();
    await expect(page.locator('button[title="Go to date filter"] span.bg-primary')).toHaveCount(1);
    // Type a search too — All-years keeps it as its query.
    await page.getByTestId('search-input').fill('gapup');
    await page.waitForTimeout(300);
    // All now comes from the year pill (the menu no longer lists it).
    await page.getByTestId('dataset-year-select').selectOption('__all__');
    await expect(page.getByTestId('all-years-view')).toBeVisible();
    // Date filter cleared (the dot is gone); search kept.
    await expect(page.locator('button[title="Go to date filter"] span.bg-primary')).toHaveCount(0);
    await expect(page.getByTestId('search-input')).toHaveValue('gapup');
  });

  test('L4: leaving an event revokes its picture URLs', async ({ page }) => {
    await page.goto('/');
    const ev = await createEventInPage(page, 'Budget Day 2026', 'Nifty 50');
    await page.evaluate(async ({ evId, pngB64 }) => {
      const s = await import('/src/data/storage.js');
      const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
      const file = new File([bytes], 'chart.png', { type: 'image/png' });
      await s.setEventCellImage(evId, 'r1', 'c1', file);
      const g = await s.getEventGrid(evId);
      g.rows[0].cells[g.cols[0].id] = { t: 'image' };
      await s.saveEventGrid(evId, g);
    }, { evId: ev.id, pngB64: makeChartPng(800, 450).toString('base64') });
    await openEventFromMenu(page, ev.id);
    const img = page.locator('[data-testid="event-grid"] img').first();
    await expect(img).toBeVisible();
    const src = await img.getAttribute('src');
    expect(src).toMatch(/^blob:/);
    // Leaving the event unmounts the grid: the URL must be revoked,
    // so fetching it fails. Negative control: without the unmount
    // cleanup the fetch still succeeds. The menu lists indices only —
    // clicking the current index closes the event.
    await page.getByTestId('dataset-menu-btn').click();
    await page.getByTestId('menu-index-nifty-50').click();
    await expect(page.getByTestId('event-grid')).toHaveCount(0);
    const ok = await page.evaluate(async (u) => {
      try { const r = await fetch(u); return r.ok; } catch { return false; }
    }, src);
    expect(ok).toBe(false);
  });

  test('L5: a failing event-grid save shows "Save failed", and a later save clears it', async ({ page }) => {
    await page.addInitScript(() => {
      const origPut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        if (window.__failEventSaves && typeof key === 'string' && key.startsWith('sb_ev_')) {
          throw new Error('simulated IndexedDB failure');
        }
        return origPut.call(this, value, key);
      };
    });
    await page.goto('/');
    const ev = await createEventInPage(page, 'Budget Day 2026', 'Nifty 50');
    await openEventFromMenu(page, ev.id);
    await page.evaluate(() => { window.__failEventSaves = true; });
    const firstCell = page.locator('[data-testid^="event-cell-"]').first();
    await firstCell.click();
    const input = page.locator('[data-testid^="event-cell-input-"]').first();
    await input.pressSequentially('will not save', { delay: 20 });
    // The 500ms debounce fires, the write fails, and the header shows
    // the failure instead of silently keeping the (unsaved) text.
    await expect(page.getByTestId('event-save-failed')).toBeVisible({ timeout: 10000 });
    // Writes working again: the next keystroke retries and clears it.
    await page.evaluate(() => { window.__failEventSaves = false; });
    await input.pressSequentially(' now it saves', { delay: 20 });
    await expect(page.getByTestId('event-save-failed')).toHaveCount(0, { timeout: 10000 });
    // The text itself persisted this time.
    const v = await page.evaluate(async (evId) => {
      const s = await import('/src/data/storage.js');
      const g = await s.getEventGrid(evId);
      return g.rows[0].cells[g.cols[0].id]?.v;
    }, ev.id);
    expect(v).toBe('will not save now it saves');
  });

  test('L6: a backup with a 0-byte image still imports, with a warning about the skipped picture', async ({ page }, testInfo) => {
    const backup = [
      ['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]],
      ['sb_current_dataset', 'nifty-50_2026'],
      ['sb_ds_nifty-50_2026__extra_weeks', [{ id: 'week-x', weekStart: '', weekEnd: '', remarks: '', days: [], isCustom: true }]],
      ['sb_ds_nifty-50_2026__wk_week-x', { v: 1, label: { weekStart: '2026-11-23', weekEnd: '2026-11-27' }, remarks: '', days: { Monday: { tags: ['gapup'], notes: '<p>gapup day</p>', meta: { width: 800, height: 450 } } } }],
      ['sb_ds_nifty-50_2026__img_week-x_Monday', 'data:image/png;base64,'],
    ];
    const backupPath = path.join(testInfo.outputDir, 'backup-empty-img.json');
    fs.mkdirSync(testInfo.outputDir, { recursive: true });
    fs.writeFileSync(backupPath, JSON.stringify(backup));
    await page.goto('/');
    await page.getByTestId('settings-btn').click();
    const dialogs = collectAppDialogs(page);
    await page.getByTestId('backup-import-input').setInputFiles(backupPath);
    await expect(page.getByTestId('backup-preview')).toBeVisible({ timeout: 15000 });
    await Promise.all([
      page.waitForLoadState('load'),
      page.getByTestId('backup-preview-confirm').click(),
    ]);
    // The import succeeded but warned about the skipped empty picture.
    // Negative control: without the skip, the import throws "is empty"
    // and no warning dialog appears (the failure alert says "Import
    // failed" instead).
    await expect.poll(() => dialogs.join(' '), { timeout: 15000 }).toMatch(/empty image/i);
    const message = dialogs.join(' ');
    expect(message).toMatch(/empty image/i);
    await expect(page.getByTestId('search-input')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('[data-testid="week-row-week-x"]')).toHaveCount(1);
  });

  test('L7: cancelling a resize drag stops resizing', async ({ page }) => {
    await page.goto('/');
    const ev = await createEventInPage(page, 'Budget Day 2026', 'Nifty 50');
    await openEventFromMenu(page, ev.id);
    const firstCell = page.locator('[data-testid^="event-cell-"]').first();
    const box = await firstCell.boundingBox();
    // Start a column drag from the cell's right edge.
    await page.mouse.move(box.x + box.width - 3, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width + 47, box.y + box.height / 2, { steps: 5 });
    const widened = await firstCell.evaluate((el) => el.getBoundingClientRect().width);
    expect(widened).toBeGreaterThan(200); // 180 + ~50
    // Cancel the drag, then move the pointer further: the width must
    // not change. Negative control: without the pointercancel listener
    // the later moves keep resizing the column.
    await page.evaluate(() => window.dispatchEvent(new PointerEvent('pointercancel')));
    await page.mouse.move(box.x + box.width + 147, box.y + box.height / 2, { steps: 5 });
    const afterCancel = await firstCell.evaluate((el) => el.getBoundingClientRect().width);
    expect(afterCancel).toBeCloseTo(widened, 0);
    await page.mouse.up();
  });

  test('T1: the dataset helper slugs "S&P 500" the same way as the app', async ({ page }) => {
    await page.goto('/');
    await createDatasetViaMenu(page, 'S&P 500', 2026);
    await expectCurrentIndex(page, 'S&P 500');
    // Switch away and back with the helper: the old helper slug
    // "s&p-500" never matched the app's "s-p-500" menu rows, so the
    // switch back failed. Negative control: with the old helper the
    // second switchToDataset times out finding menu-index-s-p-500.
    await switchToDataset(page, 'Nifty 50', 2026);
    await expectCurrentIndex(page, 'Nifty 50');
    await switchToDataset(page, 'S&P 500', 2026);
    await expectCurrentIndex(page, 'S&P 500');
  });

  test('T2: closeMenu only closes the dataset menu, not the Groups menu', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('groups-btn').click();
    await expect(page.getByTestId('groups-menu')).toBeVisible();
    // The dataset menu is closed; closeMenu must leave the Groups
    // menu alone. Negative control: the old closeMenu clicked the
    // first div.fixed.inset-0.z-40 — the Groups backdrop — and
    // closed the Groups menu.
    await closeMenu(page);
    await expect(page.getByTestId('groups-menu')).toBeVisible();
  });

  test('L9: double-clicking a group cell during a dataset switch does not open the wrong dataset', async ({ page }) => {
    // Wait for the app's initial initStorage inside one evaluate: the
    // module cache is empty for the first ~100ms, and seeding before
    // it is populated lets a late init clobber the registry mid-seed.
    const waitForInit = () => page.evaluate(async () => {
      const s = await import('/src/data/storage.js');
      for (let i = 0; i < 100; i++) {
        if (s.getDatasets().length > 0) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error('initStorage did not populate the dataset registry');
    });
    await page.goto('/');
    await waitForInit();
    const groupId = await page.evaluate(async () => {
      const s = await import('/src/data/storage.js');
      await s.createDataset('Nifty 50', 2025);
      await s.switchDataset('nifty-50_2025');
      await s.setExtraWeeks([{ id: 'week-2025', weekStart: '', weekEnd: '', remarks: '', days: [], isCustom: true }]);
      s.setWeekLabel('week-2025', { weekStart: '2025-11-24', weekEnd: '2025-11-28' });
      s.setTags('week-2025', 'Monday', ['gapup']);
      s.setNotes('week-2025', 'Monday', '<p>gapup 2025</p>');
      s.setTradeDate('week-2025', 'Monday', '2025-11-24');
      await s.flushAllWeekDocs();
      await s.createDataset('Bank Nifty', 2026);
      await s.switchDataset('nifty-50_2026');
      const g = await s.createGroup('Gapup', 'tag=gapup');
      return g.id;
    });
    await page.reload();
    await waitForInit();
    await page.getByTestId('groups-btn').click();
    await page.getByTestId(`group-item-${groupId}`).click();
    const cell = page.getByTestId('group-cell-nifty-50_2025-week-2025-Monday');
    await expect(cell).toBeVisible();
    // Stall the switch: a pending week-doc save in the current dataset,
    // and delay every IndexedDB transaction's completion by 800ms, so
    // the switch's flush (which the switch awaits before flipping the
    // current dataset) stays in flight. idb-keyval resolves set() on
    // transaction completion, so wrapping the oncomplete setter on
    // IDBTransaction.prototype stalls the promise without blocking the
    // thread — the double-click below can still land in the window.
    await page.evaluate(() => {
      window.__slowSwitch = true;
      const desc = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete');
      window.__txOncompleteDesc = desc;
      Object.defineProperty(IDBTransaction.prototype, 'oncomplete', {
        configurable: true,
        get() { return desc.get.call(this); },
        set(fn) {
          desc.set.call(this, window.__slowSwitch && fn ? (...a) => setTimeout(() => fn(...a), 800) : fn);
        },
      });
    });
    await page.evaluate(async () => {
      const s = await import('/src/data/storage.js');
      // A pending (debounced, not yet fired) week-doc save: the switch's
      // flush fires it immediately and awaits it.
      s.setTags('week-2026', 'Monday', ['pending']);
    });
    // Start a switch to Bank Nifty from the menu; it stalls on the
    // flush. (The year pill hides in a saved group since 2026-12-12,
    // so the menu is the switch a user can start from a group.)
    await page.getByTestId('dataset-menu-btn').click();
    await page.getByTestId('menu-index-bank-nifty').click();
    // While the switch is in flight, double-click the group cell.
    // Negative control: without the L9 bail, handleSwitchDataset
    // returns early on the switching guard and the cell navigates
    // immediately into the still-current dataset — "Trade not found".
    await cell.dblclick();
    await expect(page.getByText('Trade not found')).toHaveCount(0);
    // Let the switch land (it clears the group), reopen the group,
    // then open the cell for real: it opens in 2025.
    await page.evaluate(() => {
      window.__slowSwitch = false;
      Object.defineProperty(IDBTransaction.prototype, 'oncomplete', window.__txOncompleteDesc);
    });
    await expect(page.getByTestId('dataset-menu-btn-label')).toHaveText('Bank Nifty', { timeout: 10000 });
    await page.getByTestId('groups-btn').click();
    await page.getByTestId(`group-item-${groupId}`).click();
    await expect(cell).toBeVisible();
    await cell.dblclick();
    await expect(page).toHaveURL(/\/trade\/week-2025/);
    await expect(page.locator('body')).toContainText('gapup 2025');
  });
});
