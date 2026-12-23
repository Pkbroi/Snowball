import { test, expect } from '@playwright/test';
import { makeChartPng } from './helpers/chart-png.js';

// Backup quality: export carries a SHA-256 manifest; import verifies
// every image byte-for-byte and rejects a tampered backup before wiping.
test('backup manifest verifies images and rejects tampering', async ({ page }) => {
  test.setTimeout(180000);
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  await page.getByTestId('add-week-btn').click();
  await page.waitForTimeout(500);
  const weekId = await page.locator('[data-testid^="week-row-"]').first()
    .evaluate((el) => el.getAttribute('data-testid').replace('week-row-', ''));
  const png = makeChartPng(800, 450);
  const out = await page.evaluate(async ({ pngB64, weekId }) => {
    const s = await import('/src/data/storage.js');
    const bytes = Uint8Array.from(atob(pngB64), (c) => c.charCodeAt(0));
    await s.setStoredImg(weekId, 'Monday', new File([bytes], 'chart.png', { type: 'image/png' }));
    await s.flushAllWeekDocs();
    const json = await s.exportDatabase();
    const hasManifest = json.includes('sb_backup_manifest');
    // Tamper one base64 character inside the image payload.
    const data = JSON.parse(json);
    const imgEntry = data.find(([k]) => k.includes('__img_'));
    const v = imgEntry[1];
    const pos = v.indexOf(',') + 100;
    imgEntry[1] = v.slice(0, pos) + (v[pos] === 'A' ? 'B' : 'A') + v.slice(pos + 1);
    let tamperError = '';
    try {
      await s.importDatabase(new File([JSON.stringify(data)], 'b.json', { type: 'application/json' }));
    } catch (err) { tamperError = err.message; }
    // Clean backup still imports and the chart survives.
    await s.importDatabase(new File([json], 'b.json', { type: 'application/json' }));
    const url = await s.getStoredImgAsync(weekId, 'Monday');
    return { hasManifest, tamperError, restored: !!url };
  }, { pngB64: png.toString('base64'), weekId });
  expect(out.hasManifest).toBe(true);
  expect(out.tamperError).toMatch(/checksum|not a decodable image/); // round 9: decode-validate may catch it first
  expect(out.restored).toBe(true);
});

test('legacy data-URL chart exports with manifest and restores', async ({ page }) => {
  test.setTimeout(180000);
  await page.goto('/');
  await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
  const out = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    for (let i = 0; i < 100 && s.getDatasets().length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    // Seed a legacy chart directly in IndexedDB as a data-URL string.
    const c = document.createElement('canvas');
    c.width = 64; c.height = 32;
    c.getContext('2d').fillRect(0, 0, 64, 32);
    const dataUrl = c.toDataURL('image/png');
    await new Promise((resolve, reject) => {
      const req = indexedDB.open('keyval-store');
      req.onsuccess = () => {
        const tx = req.result.transaction('keyval', 'readwrite');
        tx.objectStore('keyval').put(dataUrl, 'sb_ds_nifty-50_2026__img_legacyweek_Monday');
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });
    const json = await s.exportDatabase();
    const data = JSON.parse(json);
    const manifest = data.find(([k]) => k === 'sb_backup_manifest')?.[1];
    const inManifest = !!manifest?.images?.['sb_ds_nifty-50_2026__img_legacyweek_Monday'];
    await s.importDatabase(new File([json], 'b.json', { type: 'application/json' }));
    const url = await s.getStoredImgAsync('legacyweek', 'Monday');
    return { inManifest, restored: !!url };
  });
  expect(out.inManifest).toBe(true);
  expect(out.restored).toBe(true);
});
