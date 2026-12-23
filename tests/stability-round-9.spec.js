import { test, expect } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';

// Round 9 (backup integrity): grid drop of a corrupt image must not
// destroy the existing chart (decode-validate inside setStoredImg),
// and a manifest-less backup imports with a warning.
test('corrupt grid drop keeps chart and marks; manifest-less import warns', async ({ page }) => {
  test.setTimeout(180000);
  const dialogs = [];
  page.on('dialog', async (d) => { dialogs.push(d.message()); await d.accept(); });
  await page.goto('/');
  await page.getByTestId('add-week-btn').click();
  const cell = page.locator('[data-testid^="day-cell-"]').first();
  await expect(cell).toBeVisible();
  const drop = (b64, name) => page.evaluate(async ({ b64, name }) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const file = new File([bytes], name, { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    const el = document.querySelector('[data-testid^="day-cell-"]');
    for (const type of ['dragenter', 'dragover', 'drop']) {
      el.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
    }
  }, { b64, name });

  await drop(makeChartPng(800, 450).toString('base64'), 'chart.png');
  const img = cell.locator('img');
  await expect(img).toBeVisible({ timeout: 10000 });
  const srcBefore = await img.getAttribute('src');

  // Corrupt PNG (right MIME, garbage bytes) dropped on the chart cell.
  await drop(Buffer.from('not a png, just text bytes here').toString('base64'), 'evil.png');
  await page.waitForTimeout(1500);
  expect(dialogs.join(' ')).toMatch(/Could not save the chart/);
  expect(await img.getAttribute('src')).toBe(srcBefore);

  const out = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    const json = await s.exportDatabase();
    const data = JSON.parse(json);
    const manifest = data.find(([k]) => k === 'sb_backup_manifest')?.[1];
    const bare = JSON.stringify(data.filter(([k]) => k !== 'sb_backup_manifest'));
    const res = await s.importDatabase(bare);
    // Corrupt image inside a backup rejects before any wipe.
    const bad = JSON.stringify([
      ['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]],
      ['sb_current_dataset', 'nifty-50_2026'],
      ['sb_ds_nifty-50_2026__img_w1_Monday', 'data:image/png;base64,' + btoa('garbage bytes not png')],
    ]);
    let badError = '';
    try { await s.importDatabase(bad); } catch (e) { badError = e.message; }
    return { manifestV: manifest?.v, entries: Object.keys(manifest?.entries ?? {}).length, warnings: res.warnings, badError };
  });
  expect(out.manifestV).toBe(2);
  expect(out.entries).toBeGreaterThan(0);
  expect(out.warnings.join(' ')).toMatch(/no checksum manifest/);
  expect(out.badError).toMatch(/not a decodable image/);
});
