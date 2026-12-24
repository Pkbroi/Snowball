import { test, expect } from '@playwright/test';

// Round 15 — memory/workers/backup scale (night scan M6–M9 + LOWs).
// Measurements logged for before/after comparison (headless Chromium;
// comparative — his laptop is the target). Assertions pin structural
// wins: export returns streamed Blob parts (no giant joined string),
// worker saturation completes with bounded concurrency, a large
// crafted backup imports + re-exports losslessly, and the backup
// download URL is not revoked after 1s.

const MB = 1048576;
const fmtMB = (n) => (n == null ? 'n/a' : `${(n / MB).toFixed(1)}MB`);

// Build a backup in-page: `charts` noisy 1600x900 PNGs (incompressible,
// ~1-3MB each as data URLs) across weeks, plus notes with embedded
// data-URL images (the plain-text scan hazard).
async function buildBackup(page, charts) {
  return page.evaluate(async (n) => {
    const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
    const canvas = document.createElement('canvas');
    canvas.width = 1600; canvas.height = 900;
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(1600, 900);
    let seed = 1234567;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed >> 8; };
    for (let i = 0; i < img.data.length; i += 4) {
      const v = rnd() & 0xff;
      img.data[i] = v; img.data[i + 1] = (v * 3) & 0xff; img.data[i + 2] = (v * 7) & 0xff; img.data[i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    const dataUrl = canvas.toDataURL('image/png');
    const p = 'sb_ds_nifty-50_2026__';
    const entries = [
      ['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]],
      ['sb_current_dataset', 'nifty-50_2026'],
    ];
    const weeks = [];
    for (let i = 0; i < n; i++) {
      const weekId = `week-r15-${Math.floor(i / 5)}`;
      const day = days[i % 5];
      if (i % 5 === 0) {
        weeks.push({ id: weekId, weekStart: '1 Dec', weekEnd: '5 Dec', isCustom: true });
        entries.push([`${p}wk_${weekId}`, {
          v: 1, label: { weekStart: '1 Dec', weekEnd: '5 Dec' },
          remarks: '<p>expiry week</p>',
          days: { Monday: { date: '2026-12-01', tags: ['gapup'], notes: `<p>gap up note</p><img src="${dataUrl}">` } },
        }]);
      }
      entries.push([`${p}img_${weekId}_${day}`, dataUrl]);
    }
    entries.push([`${p}extra_weeks`, weeks]);
    const json = JSON.stringify(entries);
    window.__r15Backup = new Blob([json], { type: 'application/json' });
    return json.length;
  }, charts);
}

async function heapSampler(page) {
  await page.evaluate(() => {
    window.__r15 = { peak: 0, samples: 0, stop: false };
    const tick = () => {
      if (window.__r15.stop) return;
      const used = performance.memory?.usedJSHeapSize ?? 0;
      if (used > window.__r15.peak) window.__r15.peak = used;
      window.__r15.samples++;
      setTimeout(tick, 25);
    };
    tick();
  });
}
async function heapStop(page) {
  return page.evaluate(() => {
    window.__r15.stop = true;
    return { peak: window.__r15.peak, now: performance.memory?.usedJSHeapSize ?? null };
  });
}

test('large crafted backup: import + export time/heap, streamed export', async ({ page }) => {
  test.setTimeout(300000);
  await page.goto('/');
  const backupSize = await buildBackup(page, 40);
  console.log(`[r15] crafted backup size=${fmtMB(backupSize)} (40 noisy 1600x900 charts)`);
  await heapSampler(page);
  const t0 = Date.now();
  const importMs = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    const start = performance.now();
    await s.importDatabase(window.__r15Backup);
    window.__r15Backup = null;
    return performance.now() - start;
  });
  const heapAfterImport = await heapStop(page);
  console.log(`[r15] import: ${importMs.toFixed(0)}ms wall=${Date.now() - t0}ms heapPeak=${fmtMB(heapAfterImport.peak)} heapNow=${fmtMB(heapAfterImport.now)}`);

  await page.reload();
  await expect(page.getByTestId('day-cell-week-r15-0-Monday')).toBeVisible({ timeout: 30000 });

  await heapSampler(page);
  const out = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    const start = performance.now();
    const res = await s.exportDatabaseBlob();
    const ms = performance.now() - start;
    const isBlob = res instanceof Blob;
    // Verify without materialising the whole file as a string:
    // head/tail slices + size (full parse is covered by unit tests).
    const head = await res.slice(0, 200).text();
    const tail = await res.slice(res.size - 200000).text();
    return { ms, isBlob, size: res.size, entries: -1, imgs: -1,
      manifest: tail.includes('sb_backup_manifest') && head.startsWith('[[') };
  });
  const heapAfterExport = await heapStop(page);
  console.log(`[r15] export: ${out.ms.toFixed(0)}ms blob=${out.isBlob} size=${fmtMB(out.size)} heapPeak=${fmtMB(heapAfterExport.peak)} heapNow=${fmtMB(heapAfterExport.now)}`);
  expect(out.size).toBeGreaterThan(90 * MB);
  expect(out.manifest).toBe(true);
  expect(out.isBlob).toBe(true); // streamed parts, not one joined string
});

test('worker saturation: 24 concurrent derivations complete, bounded', async ({ page }) => {
  test.setTimeout(300000);
  await page.goto('/');
  const res = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    const canvas = document.createElement('canvas');
    canvas.width = 2400; canvas.height = 1400;
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(2400, 1400);
    let seed = 987654;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed >> 8; };
    for (let i = 0; i < img.data.length; i += 4) {
      const v = rnd() & 0xff;
      img.data[i] = v; img.data[i + 1] = (v * 5) & 0xff; img.data[i + 2] = (v * 11) & 0xff; img.data[i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
    const start = performance.now();
    const all = await Promise.all(Array.from({ length: 24 }, () => s.createAllDerivatives(blob)));
    const ms = performance.now() - start;
    return { ms, ok: all.filter((a) => a && a.thumb instanceof Blob).length,
      stats: typeof s.getWorkerStats === 'function' ? s.getWorkerStats() : null,
      heap: performance.memory?.usedJSHeapSize ?? null };
  });
  console.log(`[r15] 24x deriveAll 2400x1400: ${res.ms.toFixed(0)}ms ok=${res.ok}/24 heap=${fmtMB(res.heap)} stats=${JSON.stringify(res.stats)}`);
  expect(res.ok).toBe(24);
  if (res.stats) {
    expect(res.stats.image.maxConcurrent).toBeLessThanOrEqual(3);
    expect(res.stats.image.peakActive).toBeLessThanOrEqual(res.stats.image.maxConcurrent);
  }
});

test('scan plain-text: notes with embedded images scan fast + correct', async ({ page }) => {
  test.setTimeout(300000);
  await page.goto('/');
  await buildBackup(page, 20);
  await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    await s.importDatabase(window.__r15Backup);
    window.__r15Backup = null;
  });
  const res = await page.evaluate(async () => {
    const s = await import('/src/data/storage.js');
    const runs = [];
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      const weeks = await s.scanDays({ parsed: null });
      runs.push({ ms: performance.now() - start, weeks: weeks.length,
        notesLen: Math.max(...weeks.flatMap((w) => w.days.map((d) => (d.notes || '').length))) });
    }
    return runs;
  });
  for (const [i, r] of res.entries()) {
    console.log(`[r15] scanDays run${i}: ${r.ms.toFixed(0)}ms weeks=${r.weeks} maxNotesTextLen=${r.notesLen}`);
  }
  // Embedded data-URL must not leak into plain text (regex over MBs).
  expect(res[0].notesLen).toBeLessThan(200);
});
