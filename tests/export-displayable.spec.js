import { test, expect } from '@playwright/test';

test('displayable-but-strict-undecodable charts export with no warning, import clean', async ({ page }) => {
  await page.goto('/');
  await page.waitForTimeout(2000);
  const result = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    const c = document.createElement('canvas'); c.width = 64; c.height = 48;
    const ctx = c.getContext('2d'); ctx.fillStyle = '#c33'; ctx.fillRect(0, 0, 64, 48);
    const png = Uint8Array.from(atob(c.toDataURL('image/png').split(',')[1]), (ch) => ch.charCodeAt(0));
    const jpg = Uint8Array.from(atob(c.toDataURL('image/jpeg').split(',')[1]), (ch) => ch.charCodeAt(0));
    const noIend = png.slice(0, png.length - 12);
    const badCrc = png.slice();
    const idatAt = png.findIndex((b, i) => b === 0x49 && png[i + 1] === 0x44 && png[i + 2] === 0x41 && png[i + 3] === 0x54);
    const idatLen = (png[idatAt - 4] << 24) | (png[idatAt - 3] << 16) | (png[idatAt - 2] << 8) | png[idatAt - 1];
    badCrc[idatAt + 4 + idatLen] ^= 0xff;
    const noEoi = jpg.slice(0, jpg.length - 2);
    const svgLong = new TextEncoder().encode(
      `<?xml version="1.0"?><!--${'x'.repeat(5000)}--><svg xmlns="http://www.w3.org/2000/svg" width="64" height="48"><rect width="64" height="48" fill="red"/></svg>`);
    const P = 'sb_ds_nifty-50_2026__img_';
    const shapes = [
      [`${P}week-custom-1788068596561_Monday`, noIend, 'image/png'],
      [`${P}week-custom-1788068596561_Tuesday`, badCrc, 'image/png'],
      [`${P}week-custom-1788074789598_Monday`, noEoi, 'image/jpeg'],
      [`${P}week-custom-1788076350113_Thursday`, svgLong, 'image/svg+xml'],
    ];
    const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
    await s.importDatabase(JSON.stringify([
      ['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]],
      ['sb_current_dataset', 'nifty-50_2026'],
      [`${P}w-ok_Friday`, `data:image/png;base64,${b64(png)}`],
    ]));
    const db = await new Promise((res, rej) => {
      const r = indexedDB.open('keyval-store');
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
    await new Promise((res, rej) => {
      const tx = db.transaction('keyval', 'readwrite');
      for (const [k, bytes, mime] of shapes) tx.objectStore('keyval').put(`data:${mime};base64,${b64(bytes)}`, k);
      // 7 genuinely unreadable charts: one summarised warning.
      for (let i = 0; i < 7; i++) {
        tx.objectStore('keyval').put(`data:image/png;base64,${b64(new TextEncoder().encode(`garbage-${i}`))}`, `${P}w-bad${i}_Monday`);
      }
      tx.oncomplete = res; tx.onerror = () => rej(tx.error);
    });
    const blob = await s.exportDatabaseBlob();
    const json = await blob.text();
    const entries = JSON.parse(json);
    const manifest = entries.find(([k]) => k === 'sb_backup_manifest')[1];
    const imp = await s.importDatabase(json);
    return {
      warnings: blob.warnings,
      displayable: manifest.displayable,
      unreadable: manifest.unreadable,
      // SVG long-prolog passes strict validation now; the other
      // three need the display decoder.
      expectedDisplayable: shapes.slice(0, 3).map(([k]) => k).sort(),
      entriesOk: shapes.every(([k, bytes, mime]) =>
        entries.find(([ek]) => ek === k)[1] === `data:${mime};base64,${b64(bytes)}`),
      importWarnings: imp.warnings,
    };
  });
  // Displayable shapes: no unreadable warning, recorded displayable.
  expect(result.displayable).toEqual(result.expectedDisplayable);
  expect(result.entriesOk).toBe(true);
  expect(result.warnings.join(' ')).not.toContain('1788068596561');
  // Genuinely unreadable: still preserved + warned, as ONE line.
  expect(result.unreadable).toHaveLength(7);
  expect(result.warnings).toHaveLength(1);
  expect(result.warnings[0]).toContain('7 charts');
  expect(result.warnings[0]).toContain('and 2 more');
  expect(result.importWarnings).toHaveLength(1);
  expect(result.importWarnings[0]).toContain('7 charts');
});
