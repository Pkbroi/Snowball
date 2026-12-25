import { describe, it, expect, beforeEach, vi } from 'vitest';
import { clear, get, set } from 'idb-keyval';
import {
  initStorage, scanDays, setNotes, flushAllWeekDocs,
  getStoredThumbFor, retainGroupThumb, releaseGroupThumb,
  ensureMedium, deleteEventCellImage, exportDatabase, createEvent, saveEventGrid,
} from './storage';
import { isDerivedKey, parseBackup } from './backupParse.js';

// Header dims 2000x1000 (round 20 A-M2: a 1x1 chart fits every
// tier and stores no thumb/medium; tier tests need a big chart).
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAB9AAAAPoCAQAAAAsV60hAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const OPTS = {
  currentDataset: { id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 },
  datasets: [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }],
  defaultDatasetId: 'nifty-50_2026',
};
const whole = (extra) => JSON.stringify([
  ['sb_datasets', OPTS.datasets],
  ['sb_current_dataset', 'nifty-50_2026'],
  ['sb_events', [{ id: 'ev-1', name: 'Budget', index: 'Nifty 50' }]],
  ['sb_ev_ev-1', { v: 1, cols: [{ id: 'c1', w: 180 }], rows: [{ id: 'r1', h: 120, cells: { c1: { t: 'image', key: 'sb_ev_ev-1__img_r1_c1' } } }] }],
  ...extra,
]);

describe('round 11 perf/glass storage', () => {
  beforeEach(async () => {
    await clear();
    window.localStorage.clear();
    let n = 0;
    URL.createObjectURL = vi.fn(() => `blob:mock-${++n}`);
    URL.revokeObjectURL = vi.fn();
    await initStorage();
  });

  it('event thumb is a derived key: dropped when original present, promoted when alone', async () => {
    expect(isDerivedKey('sb_ev_ev-1__thumb_r1_c1')).toBe(true);
    const withImg = await parseBackup(whole([
      ['sb_ev_ev-1__img_r1_c1', PNG],
      ['sb_ev_ev-1__thumb_r1_c1', PNG],
    ]), OPTS);
    expect([...withImg.imageBlobs.keys()]).toEqual(['sb_ev_ev-1__img_r1_c1']);
    const thumbOnly = await parseBackup(whole([
      ['sb_ev_ev-1__thumb_r1_c1', PNG],
    ]), OPTS);
    expect([...thumbOnly.imageBlobs.keys()]).toEqual(['sb_ev_ev-1__img_r1_c1']);
    expect(thumbOnly.warnings.join(' ')).toMatch(/thumbnail copy was restored/);
  });

  it('export excludes event thumbs', async () => {
    const ev = await createEvent('Budget', 'Nifty 50');
    await saveEventGrid(ev.id, { v: 1, cols: [{ id: 'c1', w: 180 }], rows: [{ id: 'r1', h: 120, cells: { c1: { t: 'image', key: `sb_ev_${ev.id}__img_r1_c1` } } }] });
    const blob = await (await fetch(PNG)).blob().catch(() => null);
    const pngBlob = blob && blob.size ? blob : new Blob([Uint8Array.from(atob(PNG.split(',')[1]), (c) => c.charCodeAt(0))], { type: 'image/png' });
    await set(`sb_ev_${ev.id}__img_r1_c1`, pngBlob);
    await set(`sb_ev_${ev.id}__thumb_r1_c1`, pngBlob);
    const out = await exportDatabase();
    expect(out).toContain(`sb_ev_${ev.id}__img_r1_c1`);
    expect(out).not.toContain('__thumb_');
  });

  it('scan cache: clone isolation + invalidation on edit', async () => {
    await set('sb_ds_nifty-50_2026__wk_week-a', {
      v: 1, label: { weekStart: '1 Dec', weekEnd: '5 Dec' },
      days: { Monday: { tags: ['gapup'], notes: '<p>one</p>' } },
    });
    await initStorage();
    const first = await scanDays({});
    const week = first.find((w) => w.weekId === 'week-a');
    expect(week.days[0].notes).toContain('one');
    week.days[0].notes = 'poisoned';
    const second = await scanDays({});
    expect(second.find((w) => w.weekId === 'week-a').days[0].notes).toContain('one');
    setNotes('week-a', 'Monday', '<p>two</p>');
    await flushAllWeekDocs();
    const third = await scanDays({});
    expect(third.find((w) => w.weekId === 'week-a').days[0].notes).toContain('two');
  });

  it('group thumb never falls back to the full original', async () => {
    const pngBlob = new Blob([Uint8Array.from(atob(PNG.split(',')[1]), (c) => c.charCodeAt(0))], { type: 'image/png' });
    await set('sb_ds_nifty-50_2026__img_week-a_Monday', pngBlob);
    // jsdom cannot derive (createDerivative hands the source back,
    // which the round-11 path rejects as "not a thumb"): the cell
    // must get null, never the original's URL.
    const url = await getStoredThumbFor('nifty-50_2026', 'week-a', 'Monday');
    expect(url).toBeNull();
  });

  it('mounted group thumbs survive LRU eviction', async () => {
    const pngBlob = new Blob([Uint8Array.from(atob(PNG.split(',')[1]), (c) => c.charCodeAt(0))], { type: 'image/png' });
    retainGroupThumb('nifty-50_2026', 'week-0', 'Monday');
    const urls = [];
    for (let i = 0; i < 210; i++) {
      await set(`sb_ds_nifty-50_2026__thumb_week-${i}_Monday`, pngBlob);
      urls.push(await getStoredThumbFor('nifty-50_2026', `week-${i}`, 'Monday'));
    }
    // Retained first entry still cached (same URL, no new object URL).
    const again = await getStoredThumbFor('nifty-50_2026', 'week-0', 'Monday');
    expect(again).toBe(urls[0]);
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(urls[0]);
    releaseGroupThumb('nifty-50_2026', 'week-0', 'Monday');
  });

  it('medium reuse ≤1600px: original reused, no medium tier stored', async () => {
    const pngBlob = new Blob([Uint8Array.from(atob(PNG.split(',')[1]), (c) => c.charCodeAt(0))], { type: 'image/png' });
    await set('sb_ds_nifty-50_2026__wk_week-a', {
      v: 1, days: { Monday: { meta: { width: 1200, height: 675, size: pngBlob.size, type: 'image/png' } } },
    });
    await set('sb_ds_nifty-50_2026__img_week-a_Monday', pngBlob);
    await initStorage();
    const url = await ensureMedium('week-a', 'Monday');
    expect(url).toMatch(/^blob:mock-/);
    expect(await get('sb_ds_nifty-50_2026__med_week-a_Monday')).toBeUndefined();
  });

  it('deleting an event picture deletes its thumb too', async () => {
    const pngBlob = new Blob([Uint8Array.from(atob(PNG.split(',')[1]), (c) => c.charCodeAt(0))], { type: 'image/png' });
    await set('sb_ev_ev-1__img_r1_c1', pngBlob);
    await set('sb_ev_ev-1__thumb_r1_c1', pngBlob);
    await deleteEventCellImage('ev-1', 'r1', 'c1');
    expect(await get('sb_ev_ev-1__img_r1_c1')).toBeUndefined();
    expect(await get('sb_ev_ev-1__thumb_r1_c1')).toBeUndefined();
  });
});
