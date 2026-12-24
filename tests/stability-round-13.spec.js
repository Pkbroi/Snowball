import { test, expect } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';

// Round 13 data-safety lock, in a real browser: queued chart write
// across a switch, export-during-edit value snapshot, dangling event
// picture, concurrent registry creates.
test.use({ viewport: { width: 1500, height: 900 } });

async function seed(page) {
  const png = makeChartPng(800, 450).toString('base64');
  const entries = [
    ['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]],
    ['sb_current_dataset', 'nifty-50_2026'],
    ['sb_ds_nifty-50_2026__extra_weeks', [{
      id: 'week-a', weekStart: '1 Dec', weekEnd: '5 Dec', isCustom: true,
      days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'].map((d) => ({ day: d, img: null, outcome: null, notes: '', instrument: null, timeframe: null, session: null, rr: null })),
    }]],
    ['sb_ds_nifty-50_2026__wk_week-a', { v: 1, label: { weekStart: '1 Dec', weekEnd: '5 Dec' }, days: { Monday: { notes: '<p>v1</p>' } } }],
    ['sb_ds_nifty-50_2026__img_week-a_Monday', 'data:image/png;base64,' + png],
  ];
  await page.goto('/');
  await page.evaluate(async (j) => {
    const s = await import('/src/data/storage.js');
    await s.importDatabase(j);
  }, JSON.stringify(entries));
  await page.reload();
  await expect(page.getByTestId('week-row-week-a')).toBeVisible({ timeout: 30000 });
}

test('queued chart replace across a switch lands in its own dataset only', async ({ page }) => {
  await seed(page);
  const result = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    const other = await s.createDataset('Bank Nifty', 2026);
    const mk = async (w) => {
      const c = document.createElement('canvas');
      c.width = w; c.height = 90;
      c.getContext('2d').fillRect(0, 0, w, 90);
      return new Promise((r) => c.toBlob(r, 'image/png'));
    };
    const first = s.setStoredImg('week-a', 'Monday', await mk(160));
    const second = s.setStoredImg('week-a', 'Monday', await mk(320)); // queued
    await s.switchDataset(other.id);
    await Promise.all([first, second]);
    const read = (key) => new Promise((resolve) => {
      const req = indexedDB.open('keyval-store');
      req.onsuccess = () => {
        const tx = req.result.transaction('keyval', 'readonly');
        const g = tx.objectStore('keyval').get(key);
        g.onsuccess = () => resolve(g.result ? g.result.size : null);
        g.onerror = () => resolve(null);
      };
      req.onerror = () => resolve(null);
    });
    return {
      current: s.getCurrentDatasetId(),
      mine: await read('sb_ds_nifty-50_2026__img_week-a_Monday'),
      theirs: await read(`sb_ds_${other.id}__img_week-a_Monday`),
      cached: s.getStoredImg('week-a', 'Monday'),
    };
  });
  expect(result.current).toBe('bank-nifty_2026');
  expect(result.mine).toBeGreaterThan(0);
  expect(result.theirs).toBeNull();
  expect(result.cached).toBeNull();
});

test('edit during export fails loudly; dangling event picture fails export; concurrent creates keep all', async ({ page }) => {
  await seed(page);
  const result = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    // Export with an edit landing mid-export (progress callback).
    let edited = false;
    let exportError = null;
    try {
      await s.exportDatabase(() => {
        if (!edited) {
          edited = true;
          s.setNotes('week-a', 'Monday', '<p>v2 mid-export</p>');
          s.flushAllWeekDocs();
        }
      });
    } catch (e) { exportError = e.message; }
    const clean = await s.exportDatabase();
    // Dangling event picture: image cell, no picture stored.
    const ev = await s.createEvent('Budget', 'Nifty 50');
    await s.saveEventGrid(ev.id, {
      v: 1, cols: [{ id: 'c1', w: 180 }],
      rows: [{ id: 'r1', h: 120, cells: { c1: { t: 'image' } } }],
    });
    let danglingError = null;
    try { await s.exportDatabase(); } catch (e) { danglingError = e.message; }
    await s.deleteEvent(ev.id);
    // Concurrent creates.
    const [g1, g2] = await Promise.all([s.createGroup('A', 'tag=a'), s.createGroup('B', 'tag=b')]);
    return {
      exportError,
      cleanHasV2: clean.includes('v2 mid-export'),
      danglingError,
      groups: s.getGroups().map((g) => g.id).sort(),
      created: [g1.id, g2.id].sort(),
    };
  });
  expect(result.exportError).toMatch(/changed while exporting/);
  expect(result.cleanHasV2).toBe(true);
  expect(result.danglingError).toMatch(/referenced by its grid but missing/);
  expect(result.groups).toEqual(result.created);
  // Journal still renders after all of it.
  await page.reload();
  await expect(page.getByTestId('week-row-week-a')).toBeVisible({ timeout: 30000 });
});
