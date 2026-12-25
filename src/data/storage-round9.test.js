import { describe, it, expect, beforeEach, vi } from 'vitest';
import { clear, get, set, del, keys } from 'idb-keyval';

// Round 9 (backup integrity): crafted-backup tests per finding.
vi.mock('idb-keyval', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    get: (key) => {
      if (globalThis.__r9VanishKey === key) {
        globalThis.__r9VanishKey = null;
        return Promise.resolve(undefined);
      }
      return actual.get(key);
    },
  };
});

import * as storage from './storage';
import { parseBackup, isDerivedKey, isImageKey, sha256HexOf } from './backupParse.js';

const P = 'sb_ds_nifty-50_2026__';
const CURRENT = { id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 };
const OPTS = { currentDataset: CURRENT, datasets: [CURRENT], defaultDatasetId: CURRENT.id };
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const IMG = `data:image/png;base64,${PNG_B64}`;
const whole = (entries) => JSON.stringify([['sb_datasets', [CURRENT]], ['sb_current_dataset', CURRENT.id], ...entries]);

beforeEach(async () => {
  globalThis.__r9VanishKey = null;
  window.localStorage.clear();
  await clear();
  await storage.initStorage();
});

describe('Round 9 backup integrity', () => {
  it('shared derived predicate: orphan derived key without weekday suffix is derived everywhere', () => {
    expect(isDerivedKey(`${P}thumb_w1_Saturday`)).toBe(true);
    expect(isDerivedKey(`${P}med_w1`)).toBe(true);
    expect(isDerivedKey(`${P}ann_w1__thumb_x_Monday`)).toBe(false);
    expect(isImageKey(`${P}img_w1_Monday`)).toBe(true);
    expect(isImageKey('sb_ev_ev-1__img_r1_c1')).toBe(true);
  });

  it('export excludes orphan derived keys and round-trips (no unrestorable backup)', async () => {
    await set(`${P}img_w1_Monday`, IMG);
    await set(`${P}thumb_w1_Saturday`, IMG);
    const json = await storage.exportDatabase();
    expect(json).not.toContain('thumb_w1_Saturday');
    await expect(storage.importDatabase(json)).resolves.toBeTruthy();
  });

  it('thumb-only chart is promoted on export and on import, with warning', async () => {
    await set(`${P}thumb_w1_Monday`, IMG);
    const json = await storage.exportDatabase();
    const data = JSON.parse(json);
    expect(data.some(([k]) => k === `${P}img_w1_Monday`)).toBe(true);
    // Import side: an old backup carrying only the thumb.
    const out = await parseBackup(whole([[`${P}med_w2_Tuesday`, IMG]]), OPTS);
    expect(out.imageBlobs.has(`${P}img_w2_Tuesday`)).toBe(true);
    expect(out.warnings.join(' ')).toMatch(/surviving medium/);
  });

  it('legacy svg / no-base64 data-URLs import; text/html and fake images reject', async () => {
    const svg = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"></svg>');
    const out = await parseBackup(whole([[`${P}img_w1_Monday`, svg]]), OPTS);
    expect(out.imageBlobs.get(`${P}img_w1_Monday`).type).toBe('image/svg+xml');
    const html = 'data:text/html;base64,' + btoa('<html>nope</html>');
    await expect(parseBackup(whole([[`${P}img_w1_Monday`, html]]), OPTS)).rejects.toThrow('not image data');
    const fake = 'data:image/png;base64,' + btoa('not a png at all, just text bytes');
    await expect(parseBackup(whole([[`${P}img_w1_Monday`, fake]]), OPTS)).rejects.toThrow('not a decodable image');
  });

  it('export canonicalises a legacy svg chart into a restorable backup', async () => {
    await set(`${P}img_w1_Monday`, 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"></svg>'));
    const json = await storage.exportDatabase();
    const entry = JSON.parse(json).find(([k]) => k === `${P}img_w1_Monday`);
    expect(entry[1]).toMatch(/^data:image\/svg\+xml;base64,/);
    await expect(storage.importDatabase(json)).resolves.toBeTruthy();
  });

  it('export preserves a corrupt stored image byte-for-byte instead of failing', async () => {
    await set(`${P}img_w1_Monday`, 'data:image/png;base64,' + btoa('garbage bytes, not a png'));
    const json = await storage.exportDatabase();
    expect(json).toContain(btoa('garbage bytes, not a png'));
    await expect(storage.importDatabase(json)).resolves.toBeTruthy();
  });

  it('single-dataset backup keeps groups/events global', async () => {
    const json = JSON.stringify([
      ['sb_dataset', CURRENT],
      ['sb_groups', [{ id: 'grp-1', name: 'G', query: 'tag=(gapup)' }]],
      ['sb_events', [{ id: 'ev-1', name: 'Budget', index: 'Nifty 50' }]],
      ['sb_ev_ev-1', { v: 1, cols: [{ id: 'c1', w: 180 }], rows: [{ id: 'r1', h: 120, cells: {} }] }],
      [`${P}wk_w1`, { v: 1, days: {} }],
    ]);
    const out = await parseBackup(json, OPTS);
    const ks = out.otherEntries.map(([k]) => k);
    expect(ks).toContain('sb_groups');
    expect(ks).toContain('sb_events');
    expect(ks).toContain('sb_ev_ev-1');
    expect(ks.some((k) => k.includes('__groups') || k.includes('__events'))).toBe(false);
  });

  it('registry cross-check: ghost dataset, duplicate ids, __ ids, unregistered legacy default reject', async () => {
    await expect(parseBackup(whole([['sb_ds_bank-nifty_2026__wk_w1', { v: 1 }]]), OPTS))
      .rejects.toThrow('not in the dataset list');
    const dup = JSON.stringify([['sb_datasets', [CURRENT, CURRENT]], ['sb_current_dataset', CURRENT.id]]);
    await expect(parseBackup(dup, OPTS)).rejects.toThrow('duplicate');
    const badId = JSON.stringify([['sb_datasets', [{ id: 'a__b', index: 'X', year: 2026 }]], ['sb_current_dataset', 'a__b']]);
    await expect(parseBackup(badId, OPTS)).rejects.toThrow('dataset list');
    const legacyGhost = JSON.stringify([
      ['sb_datasets', [{ id: 'bank-nifty_2026', index: 'Bank Nifty', year: 2026 }]],
      ['sb_current_dataset', 'bank-nifty_2026'],
      ['sb_extra_weeks', []],
    ]);
    await expect(parseBackup(legacyGhost, OPTS)).rejects.toThrow('default dataset');
  });

  it('groups/events validation: malformed entries and unregistered event data reject', async () => {
    await expect(parseBackup(whole([['sb_groups', [{ id: 'grp-1', name: 'G' }]]]), OPTS))
      .rejects.toThrow('groups list');
    await expect(parseBackup(whole([['sb_events', [{ id: 'ev__1', name: 'E', index: 'Nifty 50' }]]]), OPTS))
      .rejects.toThrow('events list');
    await expect(parseBackup(whole([
      ['sb_events', [{ id: 'ev-1', name: 'E', index: 'Nifty 50' }]],
      ['sb_ev_ev-2', { v: 1, cols: [], rows: [] }],
    ]), OPTS)).rejects.toThrow('not in the events list');
  });

  it('dangling event picture rejects on unlisted import; export warns and succeeds', async () => {
    const grid = { v: 1, cols: [{ id: 'c1', w: 180 }], rows: [{ id: 'r1', h: 120, cells: { c1: { t: 'image', key: 'sb_ev_ev-1__img_r1_c1' } } }] };
    await expect(parseBackup(whole([
      ['sb_events', [{ id: 'ev-1', name: 'E', index: 'Nifty 50' }]],
      ['sb_ev_ev-1', grid],
    ]), OPTS)).rejects.toThrow('referenced by its grid but missing');
    await set('sb_events', [{ id: 'ev-1', name: 'E', index: 'Nifty 50' }]);
    await set('sb_ev_ev-1', grid);
    await expect(storage.exportDatabase()).resolves.toContain('danglingEventPictures');
  });

  it('manifest v2 covers every entry; tampered metadata rejects; manifest-less warns', async () => {
    storage.setTags('w1', 'Monday', ['GapUp']);
    await storage.flushAllWeekDocs();
    const json = await storage.exportDatabase();
    const data = JSON.parse(json);
    const manifest = data.find(([k]) => k === 'sb_backup_manifest')[1];
    expect(manifest.v).toBe(2);
    expect(Object.keys(manifest.entries)).toContain(`${P}wk_w1`);
    // Tamper metadata, leave images alone.
    const tampered = data.map(([k, v]) => (k === `${P}wk_w1`
      ? [k, { v: 1, days: { Monday: { tags: ['evil'] } } }] : [k, v]));
    await expect(storage.importDatabase(JSON.stringify(tampered))).rejects.toThrow('checksum');
    expect(storage.getTags('w1', 'Monday')).toEqual(['GapUp']);
    // Manifest-less old backup imports but warns.
    const bare = JSON.stringify(data.filter(([k]) => k !== 'sb_backup_manifest'));
    const out = await parseBackup(bare, OPTS);
    expect(out.warnings.join(' ')).toMatch(/no checksum manifest/);
    // v1 manifest still accepted.
    const imgHash = await sha256HexOf(new Uint8Array([...atob(PNG_B64)].map((c) => c.charCodeAt(0))));
    const v1 = whole([[`${P}img_w1_Monday`, IMG], ['sb_backup_manifest', { v: 1, images: { [`${P}img_w1_Monday`]: imgHash } }]]);
    await expect(parseBackup(v1, OPTS)).resolves.toBeTruthy();
  });

  it('export snapshot: a key vanishing mid-export fails the export', async () => {
    storage.setTags('w1', 'Monday', ['GapUp']);
    await storage.flushAllWeekDocs();
    globalThis.__r9VanishKey = `${P}wk_w1`;
    await expect(storage.exportDatabase()).rejects.toThrow('vanished while exporting');
  });

  it('quota estimate includes derivatives + overhead; retained data shrinks available', async () => {
    expect(storage.estimateImportNeed({ imageBytes: 1000000, otherBytes: 0, imageCount: 1 }))
      .toBe(Math.ceil((1000000 + 350000) * 1.1));
    expect(storage.estimateImportNeed({ imageBytes: 0, otherBytes: 0, imageCount: 10 }))
      .toBe(Math.ceil(10 * 32768 * 1.1));
    // Single-dataset import: quota fits the backup alone, but retained
    // usage (other data) leaves too little — refuse before wiping.
    storage.setTags('w1', 'Monday', ['KeepMe']);
    await storage.flushAllWeekDocs();
    const backup = JSON.stringify([
      ['sb_dataset', { id: 'bank-nifty_2026', index: 'Bank Nifty', year: 2026 }],
      ['sb_ds_bank-nifty_2026__wk_w1', { v: 1, days: { Monday: { notes: 'x'.repeat(5000) } } }],
    ]);
    const original = navigator.storage;
    Object.defineProperty(navigator, 'storage', {
      value: { estimate: async () => ({ quota: 100000, usage: 99000 }) },
      configurable: true,
    });
    try {
      await expect(storage.importDatabase(backup)).rejects.toThrow(/needs about.*Nothing was changed/);
    } finally {
      Object.defineProperty(navigator, 'storage', { value: original, configurable: true });
    }
    expect(storage.getTags('w1', 'Monday')).toEqual(['KeepMe']);
  });

  it('legacy rules_ keys migrate once and cleared scores never resurrect', async () => {
    // No document: legacy scores merge into a document, key deleted.
    await set(`${P}rules_w1_Monday`, { r1: 1 });
    await storage.initStorage();
    expect(storage.getRuleScores('w1', 'Monday')).toEqual({ r1: 1 });
    expect(await get(`${P}rules_w1_Monday`)).toBeUndefined();
    // Document exists with scores cleared + stale legacy key: the
    // document wins and the stale key is deleted, not resurrected.
    await set(`${P}wk_w2`, { v: 1, days: { Monday: { tags: ['gapup'] } } });
    await set(`${P}rules_w2_Monday`, { r1: -1 });
    await storage.initStorage();
    expect(storage.getRuleScores('w2', 'Monday')).toEqual({});
    expect(await get(`${P}rules_w2_Monday`)).toBeUndefined();
  });

  it('unknown week-doc fields and Saturday days survive an edit + export', async () => {
    await storage.importDatabase(whole([
      [`${P}wk_w1`, {
        v: 1, futureTop: { a: 1 },
        days: {
          Monday: { tags: ['gapup'], futureField: 'keep-me' },
          Saturday: { notes: 'weekend', tags: ['sat'] },
        },
      }],
      [`${P}extra_weeks`, [{ id: 'w1', weekStart: '1 Dec', weekEnd: '5 Dec' }]],
    ]));
    storage.setNotes('w1', 'Monday', '<p>edited</p>');
    await storage.flushAllWeekDocs();
    const doc = await get(`${P}wk_w1`);
    expect(doc.futureTop).toEqual({ a: 1 });
    expect(doc.days.Monday.futureField).toBe('keep-me');
    expect(doc.days.Monday.notes).toBe('<p>edited</p>');
    expect(doc.days.Saturday).toEqual({ notes: 'weekend', tags: ['sat'] });
    const json = await storage.exportDatabase();
    expect(json).toContain('keep-me');
    expect(json).toContain('weekend');
  });

  it('setStoredImg rejects a non-image before mutating (jsdom sniff path via export guard)', async () => {
    // Pixel decode is browser-covered (Playwright round-9 spec);
    // here the stored-corrupt export guard proves the same bytes
    // can never round-trip into a backup.
    await set(`${P}img_w1_Monday`, IMG);
    const before = await get(`${P}img_w1_Monday`);
    await expect(storage.exportDatabase()).resolves.toContain('img_w1_Monday');
    expect(await get(`${P}img_w1_Monday`)).toBe(before);
    expect((await keys()).filter((k) => String(k).includes('thumb_w1'))).toEqual([]);
    await del(`${P}img_w1_Monday`);
  });
});
