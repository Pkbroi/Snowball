import { test, expect } from '@playwright/test';

test('truncated stored chart: export succeeds with warning, bytes preserved', async ({ page }) => {
  await page.goto('/');
  await page.waitForTimeout(2000);
  const result = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    const { set } = await import('/node_modules/idb-keyval/dist/index.js').catch(() => ({}));
    // Seed via backup import of a readable chart, then corrupt the
    // stored bytes directly in IndexedDB (legacy-chart simulation).
    const c = document.createElement('canvas'); c.width = 8; c.height = 8;
    c.getContext('2d').fillRect(0, 0, 8, 8);
    const png = c.toDataURL('image/png').split(',')[1];
    const key = 'sb_ds_nifty-50_2026__img_week-custom-1788068596561_Monday';
    await s.importDatabase(JSON.stringify([
      ['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]],
      ['sb_current_dataset', 'nifty-50_2026'],
      [key, `data:image/png;base64,${png}`],
    ]));
    const truncated = Uint8Array.from(atob(png), (c) => c.charCodeAt(0)).slice(0, 20);
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('keyval-store');
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
    await new Promise((res, rej) => {
      const tx = db.transaction('keyval', 'readwrite');
      tx.objectStore('keyval').put(`data:image/png;base64,${btoa(String.fromCharCode(...truncated))}`, key);
      tx.oncomplete = res; tx.onerror = () => rej(tx.error);
    });
    const blob = await s.exportDatabaseBlob();
    const json = await blob.text();
    const entries = JSON.parse(json);
    const manifest = entries.find(([k]) => k === 'sb_backup_manifest')[1];
    // Round-trip: import must accept and restore.
    const imp = await s.importDatabase(json);
    return {
      warnings: blob.warnings,
      unreadable: manifest.unreadable,
      entry: entries.find(([k]) => k === key)[1],
      expected: `data:image/png;base64,${btoa(String.fromCharCode(...truncated))}`,
      importWarnings: imp.warnings,
    };
  });
  expect(result.warnings.join(' ')).toContain('img_week-custom-1788068596561_Monday');
  expect(result.unreadable).toEqual(['sb_ds_nifty-50_2026__img_week-custom-1788068596561_Monday']);
  expect(result.entry).toBe(result.expected);
  expect(result.importWarnings.join(' ')).toContain('preserved and restored');
});
