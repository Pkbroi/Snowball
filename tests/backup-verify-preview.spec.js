import { test, expect } from '@playwright/test';
import { selectYear } from './helpers/datasets.js';
import fs from 'node:fs';
import path from 'node:path';

// Backup trust UX + view-state restart persistence (Package 1 A+B):
// verify is read-only, import shows a preview and Cancel leaves the
// database untouched, last-export is recorded, and closing/reopening
// (simulated: sessionStorage cleared, localStorage kept, reload)
// restores search / All-years / group / Evaluation / zoom / scroll.

test.use({ viewport: { width: 1700, height: 950 } });

const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const P = 'sb_ds_nifty-50_2026__';

const backupWithWeek = (weekId, tag) => JSON.stringify([
  ['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]],
  ['sb_current_dataset', 'nifty-50_2026'],
  ['sb_groups', [{ id: 'grp-1', name: 'Gapups', query: 'tag=gapup' }]],
  ['sb_events', []],
  [`${P}extra_weeks`, [{ id: weekId, weekStart: '', weekEnd: '', remarks: '', days: [], isCustom: true }]],
  [`${P}wk_${weekId}`, { v: 1, label: { weekStart: '2026-11-23', weekEnd: '2026-11-27' }, remarks: '', days: { Monday: { tags: [tag], notes: '', meta: null } } }],
  [`${P}img_${weekId}_Monday`, TINY_PNG],
]);

async function seed(page, json) {
  await page.evaluate(async (j) => {
    const s = await import('/src/data/storage.js');
    await s.importDatabase(j);
  }, json);
  await page.reload();
  await expect(page.getByTestId('search-input')).toBeVisible({ timeout: 30000 });
}

test('verify is read-only, preview Cancel leaves data, confirm imports, last export recorded', async ({ page }, testInfo) => {
  test.setTimeout(180000);
  fs.mkdirSync(testInfo.outputDir, { recursive: true });
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  await seed(page, backupWithWeek('week-9', 'gapup'));
  await expect(page.getByTestId('week-row-week-9')).toBeVisible({ timeout: 30000 });

  // Export: download lands and the last-export line is recorded.
  await page.getByTestId('settings-btn').click();
  await expect(page.getByTestId('last-export')).toHaveCount(0);
  const downloadPromise = page.waitForEvent('download');
  await page.getByTestId('backup-export-btn').click();
  const download = await downloadPromise;
  const exportPath = path.join(testInfo.outputDir, 'exported.json');
  await download.saveAs(exportPath);
  await expect(page.getByTestId('last-export')).toContainText('Last export:');
  const recorded = await page.evaluate(() => JSON.parse(localStorage.getItem('sb_last_export')));
  expect(recorded.size).toBe(fs.statSync(exportPath).size);
  expect(recorded.filename).toMatch(/^snowball-backup-.*\.json$/);
  await page.keyboard.press('Escape');

  // Replace the journal with different data.
  await seed(page, backupWithWeek('week-10', 'loss'));
  await expect(page.getByTestId('week-row-week-10')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('week-row-week-9')).toHaveCount(0);

  // Verify the exported file: summary + checksums, nothing imported.
  await page.getByTestId('settings-btn').click();
  await expect(page.getByTestId('last-export')).toContainText('Last export:'); // survives reload
  await page.getByTestId('backup-verify-input').setInputFiles(exportPath);
  await expect(page.getByTestId('backup-preview')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('backup-preview')).toContainText('nothing imported');
  await expect(page.getByTestId('backup-preview-datasets')).toContainText('Nifty 50 · 2026');
  await expect(page.getByTestId('backup-preview-charts')).toHaveText('1');
  await expect(page.getByTestId('backup-preview-groups')).toHaveText('1');
  await expect(page.getByTestId('backup-preview-checksums')).toHaveText('All verified');
  await expect(page.getByTestId('backup-preview-confirm')).toHaveCount(0); // verify has no import action
  await page.getByTestId('backup-preview-cancel').click();
  await expect(page.getByTestId('backup-verify-result')).toContainText('Verified — checksums OK');
  await expect(page.getByTestId('week-row-week-10')).toBeVisible();
  await expect(page.getByTestId('week-row-week-9')).toHaveCount(0);

  // A corrupt file verifies as a plain error; data untouched.
  const corruptPath = path.join(testInfo.outputDir, 'corrupt.json');
  fs.writeFileSync(corruptPath, JSON.stringify([
    ['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]],
    ['sb_current_dataset', 'nifty-50_2026'],
    [`${P}img_week-9_Monday`, 'data:image/png;base64,!!!nope!!!'],
  ]));
  await page.getByTestId('backup-verify-input').setInputFiles(corruptPath);
  await expect(page.getByTestId('backup-error')).toContainText('could not be verified', { timeout: 30000 });
  await expect(page.getByTestId('week-row-week-10')).toBeVisible();

  // Import preview + Cancel: database untouched.
  await page.getByTestId('backup-import-input').setInputFiles(exportPath);
  await expect(page.getByTestId('backup-preview')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('backup-preview')).toContainText('nothing imported yet');
  await expect(page.getByTestId('backup-preview')).toContainText('replaces your entire local database');
  await page.getByTestId('backup-preview-cancel').click();
  await expect(page.getByTestId('backup-preview')).toHaveCount(0);
  await expect(page.getByTestId('week-row-week-10')).toBeVisible();
  await expect(page.getByTestId('week-row-week-9')).toHaveCount(0);
  await page.keyboard.press('Escape');

  // Import preview + confirm: the previewed backup lands.
  await page.getByTestId('settings-btn').click();
  await page.getByTestId('backup-import-input').setInputFiles(exportPath);
  await expect(page.getByTestId('backup-preview')).toBeVisible({ timeout: 30000 });
  await Promise.all([
    page.waitForLoadState('load'),
    page.getByTestId('backup-preview-confirm').click(),
  ]);
  await expect(page.getByTestId('week-row-week-9')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('week-row-week-10')).toHaveCount(0);
});

test('restart restores search, All-years, Evaluation, zoom and scroll; then group and event', async ({ page }) => {
  test.setTimeout(240000);
  const weeks26 = Array.from({ length: 30 }, (_, i) => `week-r-${i}`);
  const entries = [
    ['sb_datasets', [
      { id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 },
      { id: 'nifty-50_2025', index: 'Nifty 50', year: 2025 },
    ]],
    ['sb_current_dataset', 'nifty-50_2026'],
    ['sb_groups', [{ id: 'grp-1', name: 'Gapups', query: 'tag=gapup' }]],
    ['sb_events', []],
    [`${P}extra_weeks`, weeks26.map((id) => ({ id, weekStart: '', weekEnd: '', remarks: '', days: [], isCustom: true }))],
    ...weeks26.map((id) => [`${P}wk_${id}`, {
      v: 1, label: { weekStart: '2026-01-05', weekEnd: '2026-01-09' }, remarks: '',
      days: { Monday: { tags: ['gapup'], notes: '', meta: null } },
    }]),
    ['sb_ds_nifty-50_2025__extra_weeks', [{ id: 'week-old', weekStart: '', weekEnd: '', remarks: '', days: [], isCustom: true }]],
    ['sb_ds_nifty-50_2025__wk_week-old', {
      v: 1, label: { weekStart: '2025-01-06', weekEnd: '2025-01-10' }, remarks: '',
      days: { Monday: { tags: ['gapup'], notes: '', meta: null } },
    }],
  ];
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  await seed(page, JSON.stringify(entries));
  const evId = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    const ev = await s.createEvent('Restart Event', 'Nifty 50');
    return ev.id;
  });
  await page.reload();
  await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible({ timeout: 30000 });

  // Set up the view: All-years + search + Evaluation + zoom + scroll.
  await selectYear(page, '__all__');
  await expect(page.getByTestId('all-years-view')).toBeVisible({ timeout: 30000 });
  await page.getByTestId('search-input').fill('tag=gapup');
  await page.waitForTimeout(800);
  await page.getByTestId('view-evaluation-btn').click();
  await page.getByTestId('zoom-in-btn').click();
  await page.waitForTimeout(400);
  await page.getByTestId('zoom-in-btn').click();
  await page.waitForTimeout(400);
  await expect(page.getByTestId('zoom-in-btn')).toHaveAttribute('aria-label', /120 percent/);
  const container = page.getByTestId('main-scroll-container');
  await container.evaluate((el) => { el.scrollTop = 1500; el.dispatchEvent(new Event('scroll')); });
  await page.waitForTimeout(700); // throttled scroll write flushes
  const beforeTop = await container.evaluate((el) => el.scrollTop);
  expect(beforeTop).toBeGreaterThan(800);
  expect(Number(await page.evaluate(() => localStorage.getItem('sb_scroll_top')))).toBeGreaterThan(800);

  // Simulate closing and reopening the app.
  await page.evaluate(() => sessionStorage.clear());
  await page.reload();
  await expect(page.getByTestId('all-years-view')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('search-input')).toHaveValue('tag=gapup');
  await expect(page.getByTestId('view-evaluation-btn')).toHaveClass(/bg-white/);
  await expect(page.getByTestId('zoom-in-btn')).toHaveAttribute('aria-label', /120 percent/);
  await expect.poll(
    () => page.getByTestId('main-scroll-container').evaluate((el) => el.scrollTop),
    { timeout: 15000 },
  ).toBeGreaterThan(800);

  // Selected group + its cross-scroll place survive restart too.
  await page.getByTestId('groups-btn').click();
  await page.locator('[data-testid^="group-item-"]').first().click();
  await expect(page.getByTestId('group-view')).toBeVisible({ timeout: 30000 });
  await page.evaluate(() => {
    const scroller = document.querySelector('[data-testid="group-view"] [data-virtuoso-scroller]');
    if (scroller) { scroller.scrollTop = 1200; scroller.dispatchEvent(new Event('scroll')); }
  });
  await page.waitForTimeout(700);
  const savedCross = await page.evaluate(() => localStorage.getItem('sb_cross_scroll_group-view_grp-1'));
  expect(JSON.parse(savedCross || '{}').top).toBeGreaterThan(500);
  await page.evaluate(() => sessionStorage.clear());
  await page.reload();
  await expect(page.getByTestId('group-view')).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId('groups-btn')).toContainText('Gapups');
  await expect.poll(
    () => page.evaluate(() => document
      .querySelector('[data-testid="group-view"] [data-virtuoso-scroller]')?.scrollTop ?? 0),
    { timeout: 15000 },
  ).toBeGreaterThan(500);

  // Active event survives restart.
  await page.getByTestId('dataset-menu-btn').click();
  await page.getByTestId(`menu-event-${evId}`).click();
  await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 30000 });
  await page.evaluate(() => sessionStorage.clear());
  await page.reload();
  await expect(page.getByTestId('event-grid')).toBeVisible({ timeout: 30000 });
});
