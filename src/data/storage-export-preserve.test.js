import { describe, it, expect, beforeEach } from 'vitest';
import { clear, get, set } from 'idb-keyval';
import { initStorage, exportDatabase, exportDatabaseBlob, importDatabase } from './storage';
import { parseBackup } from './backupParse.js';

const P = 'sb_ds_nifty-50_2026__';
const CURRENT = { id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 };
const OPTS = { currentDataset: CURRENT, datasets: [CURRENT], defaultDatasetId: CURRENT.id };
// 1x1 PNG
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const b64 = (bytes) => btoa(String.fromCharCode(...bytes));

describe('export preserves unreadable stored charts (2026-12-25)', () => {
  beforeEach(async () => {
    await clear();
    window.localStorage.clear();
    await initStorage();
  });

  it.each([
    ['unknown format', new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9])],
    ['heic (undecodable here)', new Uint8Array([0,0,0,24,0x66,0x74,0x79,0x70,0x68,0x65,0x69,0x63,0,0,0,0])],
    ['corrupt header', new TextEncoder().encode('garbage bytes, not a png at all')],
  ])('%s: export succeeds, warning named, import restores byte-identical', async (_name, bytes) => {
    const key = `${P}img_week-custom-1788068596561_Monday`;
    await set(key, `data:image/png;base64,${b64(bytes)}`);
    await set(`${P}img_w-ok_Tuesday`, `data:image/png;base64,${PNG_B64}`);
    const blob = await exportDatabaseBlob();
    expect(blob.warnings.join(' ')).toContain(key);
    const json = await blob.text();
    const entries = JSON.parse(json);
    const manifest = entries.find(([k]) => k === 'sb_backup_manifest')[1];
    expect(manifest.unreadable).toEqual([key]);
    expect(entries.find(([k]) => k === key)[1]).toMatch(new RegExp(`^data:image/[a-z+.-]+;base64,${b64(bytes).replace(/[+/=]/g, '\\$&')}$`));
    const out = await parseBackup(json, OPTS);
    expect([...new Uint8Array(await out.imageBlobs.get(key).arrayBuffer())]).toEqual([...bytes]);
    expect(out.warnings.join(' ')).toContain(key);
    await expect(importDatabase(json)).resolves.toBeTruthy();
  });

  it('value with no extractable bytes preserved as exact JSON', async () => {
    const key = `${P}img_w-bad_Monday`;
    await set(key, { nope: 42 });
    const blob = await exportDatabaseBlob();
    expect(blob.warnings.join(' ')).toContain(key);
    const json = await blob.text();
    const manifest = JSON.parse(json).find(([k]) => k === 'sb_backup_manifest')[1];
    expect(manifest.rawValues).toEqual([key]);
    const out = await parseBackup(json, OPTS);
    expect(out.otherEntries.find(([k]) => k === key)[1]).toEqual({ nope: 42 });
    await expect(importDatabase(json)).resolves.toBeTruthy();
  });

  it('normal export unchanged: no warnings, no preserved manifest fields', async () => {
    await set(`${P}img_w1_Monday`, `data:image/png;base64,${PNG_B64}`);
    const blob = await exportDatabaseBlob();
    expect(blob.warnings).toEqual([]);
    const manifest = JSON.parse(await blob.text()).find(([k]) => k === 'sb_backup_manifest')[1];
    expect(manifest.unreadable).toBeUndefined();
    expect(manifest.rawValues).toBeUndefined();
  });

  it('unlisted corrupt image in a backup still rejects import', async () => {
    const json = JSON.stringify([
      ['sb_datasets', [CURRENT]], ['sb_current_dataset', CURRENT.id],
      [`${P}img_w1_Monday`, `data:image/png;base64,${btoa('not a png')}`],
    ]);
    await expect(parseBackup(json, OPTS)).rejects.toThrow('not a decodable image');
  });

  it('orphan event picture preserved through export+import', async () => {
    await set('sb_events', [{ id: 'ev-1', name: 'E', index: 'Nifty 50' }]);
    await set('sb_ev_ev-1', { v: 1, cols: [{ id: 'c1', w: 180 }], rows: [{ id: 'r1', h: 120, cells: {} }] });
    await set('sb_ev_ev-1__img_r9_c9', `data:image/png;base64,${PNG_B64}`);
    await initStorage();
    const blob = await exportDatabaseBlob();
    expect(blob.warnings.join(' ')).toMatch(/preserved exactly/);
    const json = await blob.text();
    expect(json).toContain('sb_ev_ev-1__img_r9_c9');
    const out = await parseBackup(json, OPTS);
    expect(out.imageBlobs.has('sb_ev_ev-1__img_r9_c9')).toBe(true);
  });

  it('dangling event picture warns, export+import of the rest succeeds', async () => {
    await set('sb_events', [{ id: 'ev-1', name: 'E', index: 'Nifty 50' }]);
    await set('sb_ev_ev-1', { v: 1, cols: [{ id: 'c1', w: 180 }], rows: [{ id: 'r1', h: 120, cells: { c1: { t: 'image' } } }] });
    await initStorage();
    const blob = await exportDatabaseBlob();
    expect(blob.warnings.join(' ')).toMatch(/already missing/);
    const out = await parseBackup(await blob.text(), OPTS);
    expect(out.warnings.join(' ')).toMatch(/already missing/);
  });

  it('binary under a non-image key preserved', async () => {
    await set(`${P}meta_w1_Monday`, new Uint8Array([9, 8, 7]));
    const json = await exportDatabase();
    const out = await parseBackup(json, OPTS);
    const v = out.otherEntries.find(([k]) => k === `${P}meta_w1_Monday`)[1];
    // Round 21 A-M10: exact shape restored (Uint8Array), not a bare Blob.
    expect(v.constructor.name).toBe('Uint8Array');
    expect([...v]).toEqual([9, 8, 7]);
  });

  it('event replica headings + detail (incl. empty chart) round-trip losslessly', async () => {
    const grid = {
      v: 1, locked: true,
      cols: [
        { id: 'c1', w: 80, heading: 'Week' },
        { id: 'c2', w: 225, heading: 'Open' },
        { id: 'c3', w: 225, heading: '' },
        { id: 'c4', w: 260, heading: 'Remarks' },
      ],
      rows: [{ id: 'r1', h: 120, cells: {
        c1: { t: 'text', v: 'Budget' },
        c2: { t: 'image', detail: { notes: '<p>gap up</p>', tags: ['gapup', 'loss'] } },
        c3: { t: 'image', empty: true, detail: { notes: '<p>waiting</p>', tags: [] } },
        c4: { t: 'text', v: 'watch RBI' },
      } }],
    };
    await set('sb_events', [{ id: 'ev-1', name: 'Budget', index: 'Nifty 50', createdAt: 1 }]);
    await set('sb_ev_ev-1', grid);
    await set('sb_ev_ev-1__img_r1_c2', `data:image/png;base64,${PNG_B64}`);
    const json = await exportDatabase();
    const out = await parseBackup(json, OPTS);
    expect(out.otherEntries.find(([k]) => k === 'sb_ev_ev-1')[1]).toEqual(grid);
    await expect(importDatabase(json)).resolves.toBeTruthy();
    expect(await get('sb_ev_ev-1')).toEqual(grid);
  });
});
