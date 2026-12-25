// Round 21 — stability/UI/test debt final (scan 2026-12-25):
// C-M8 cap warnings, A-M7 chart-only weeks, A-M9 export scope /
// non-JSON, A-M10 preserved fidelity + manifest cross-checks,
// A-M12 delete rollback/abort, A-M17 event-grid extras, A-M18
// wrong-type week fields, A-M20 unknown backup keys. Browser-side
// behaviour (event thumb blur, flip threshold, Quill reuse) is
// pinned by tests/stability-round-21.spec.js.
import { describe, it, expect, beforeEach, vi } from 'vitest';

// Controllable IDB failures for the A-M12 rollback tests.
const idbFail = vi.hoisted(() => ({ getKey: null, delKey: null }));
vi.mock('idb-keyval', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    get: async (key) => {
      if (idbFail.getKey && key === idbFail.getKey) throw new Error('injected get failure');
      return actual.get(key);
    },
    del: async (key) => {
      if (idbFail.delKey && key === idbFail.delKey) {
        idbFail.delKey = null; // fail once: rollback writes must land
        throw new Error('injected del failure');
      }
      return actual.del(key);
    },
  };
});

import { clear, set, get, keys } from 'idb-keyval';
import {
  initStorage, exportDatabaseBlob, importDatabase, deleteDataset,
  createDataset, getDatasets, setNotes, flushWeekDoc, getEventGrid,
  scanDays, scanIndexStack,
} from './storage';
import { parseBackup } from './backupParse.js';
import { sanitizeAnnotations, drainTruncationWarnings, MAX_PENCIL_POINTS } from './exportChart.js';

const P = 'sb_ds_nifty-50_2026__';
const CURRENT = { id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 };
const OPTS = { currentDataset: CURRENT, datasets: [CURRENT], defaultDatasetId: CURRENT.id };
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const pngBlob = () => new Blob([Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0))], { type: 'image/png' });

beforeEach(async () => {
  idbFail.getKey = null;
  idbFail.delKey = null;
  drainTruncationWarnings();
  await clear();
  window.localStorage.clear();
  await initStorage();
});

describe('C-M8 pencil cap warning', () => {
  it('warns once per mark, queues without a callback, slices to the cap', () => {
    const points = Array.from({ length: MAX_PENCIL_POINTS + 500 }, (_, i) => [i % 100, i % 100]);
    const mark = { id: 'pencil-r21', type: 'pencil', points };
    const [out] = sanitizeAnnotations([mark]);
    expect(out.points).toHaveLength(MAX_PENCIL_POINTS);
    const queued = drainTruncationWarnings();
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatch(/20,500 points.*20,000-point limit/);
    // Same mark again (identity cache / re-sanitize): no second warning.
    sanitizeAnnotations([mark], () => { throw new Error('must not warn twice'); });
    expect(drainTruncationWarnings()).toHaveLength(0);
  });
  it('delivers immediately when a callback is passed', () => {
    const points = Array.from({ length: MAX_PENCIL_POINTS + 1 }, () => [1, 1]);
    const seen = [];
    sanitizeAnnotations([{ id: 'pencil-r21b', type: 'pencil', points }], (m) => seen.push(m));
    expect(seen).toHaveLength(1);
    expect(drainTruncationWarnings()).toHaveLength(0);
  });
});

describe('A-M7 chart-only weeks', () => {
  it('appear in scanDays and the All-years stack with hasChart', async () => {
    await set(`${P}img_wchart_Monday`, pngBlob());
    await set(`${P}thumb_wchart_Wednesday`, pngBlob());
    const weeks = await scanDays({ parsed: null });
    const w = weeks.find((x) => x.weekId === 'wchart');
    expect(w).toBeTruthy();
    expect(w.days.find((d) => d.day === 'Monday').hasChart).toBe(true);
    expect(w.days.find((d) => d.day === 'Tuesday').hasChart).toBe(false);
    const stack = await scanIndexStack('Nifty 50');
    const sw = stack.find((x) => x.weekId === 'wchart');
    expect(sw).toBeTruthy();
    expect(sw.days.find((d) => d.day === 'Wednesday').hasChart).toBe(true);
  });
});

describe('A-M17 event grid normalisation', () => {
  it('preserves unknown fields/types and dedupes ids first-wins', async () => {
    await set('sb_ev_ev1', {
      v: 2, futureGridField: { x: 1 },
      cols: [{ id: 'c1', w: 180, futureCol: 'a' }, { id: 'c1', w: 999 }, { id: 'c2', w: 200 }],
      rows: [
        { id: 'r1', h: 120, futureRow: true, cells: {
          c1: { t: 'text', v: 'hi', futureCell: 7 },
          c2: { t: 'future-type', payload: [1, 2] },
          cGone: { t: 'text', v: 'orphan col cell' },
        } },
        { id: 'r1', h: 999, cells: {} },
      ],
    });
    const g = await getEventGrid('ev1');
    expect(g.v).toBe(2);
    expect(g.futureGridField).toEqual({ x: 1 });
    expect(g.cols).toHaveLength(2);
    expect(g.cols[0]).toMatchObject({ id: 'c1', w: 180, futureCol: 'a' });
    expect(g.rows).toHaveLength(1);
    expect(g.rows[0].futureRow).toBe(true);
    expect(g.rows[0].cells.c1).toMatchObject({ t: 'text', v: 'hi', futureCell: 7 });
    expect(g.rows[0].cells.c2).toEqual({ t: 'future-type', payload: [1, 2] });
    expect(g.rows[0].cells.cGone.v).toBe('orphan col cell');
  });
});

describe('A-M18 wrong-type week fields', () => {
  it('survive an unrelated edit; editing the field supersedes', async () => {
    await set(`${P}wk_w1`, {
      v: 1, label: 42, remarks: { odd: true },
      days: { Monday: { notes: 123, tags: ['ok', 5], date: 20261225, rules: [1], meta: 'x' } },
    });
    await initStorage();
    setNotes('w1', 'Tuesday', '<p>unrelated</p>');
    await flushWeekDoc('w1');
    let doc = await get(`${P}wk_w1`);
    expect(doc.label).toBe(42);
    expect(doc.remarks).toEqual({ odd: true });
    expect(doc.days.Monday.notes).toBe(123);
    expect(doc.days.Monday.tags).toEqual(['ok', 5]);
    expect(doc.days.Monday.date).toBe(20261225);
    expect(doc.days.Monday.rules).toEqual([1]);
    expect(doc.days.Monday.meta).toBe('x');
    expect(doc.days.Tuesday.notes).toContain('unrelated');
    setNotes('w1', 'Monday', '<p>real notes</p>');
    await flushWeekDoc('w1');
    doc = await get(`${P}wk_w1`);
    expect(doc.days.Monday.notes).toContain('real notes');
    expect(doc.days.Monday.tags).toEqual(['ok', 5]); // still preserved
  });
});

describe('A-M9 export scope + non-JSON', () => {
  it('names out-of-scope keys and exports non-JSON without blocking', async () => {
    await set('sb_future_global', { hello: 1 });
    await set(`${P}odd_bigint`, 12345678901234567890n);
    await set(`${P}odd_date`, new Date('2026-12-25T00:00:00Z'));
    const blob = await exportDatabaseBlob();
    const warnings = blob.warnings.join('\n');
    expect(warnings).toMatch(/sb_future_global/);
    expect(warnings).toMatch(/odd_bigint/);
    const entries = JSON.parse(await blob.text());
    const manifest = entries.find(([k]) => k === 'sb_backup_manifest')[1];
    expect(manifest.nonJsonValues).toContain(`${P}odd_bigint`);
    expect(entries.some(([k]) => k === 'sb_future_global')).toBe(false);
    const out = await parseBackup(JSON.stringify(entries), OPTS);
    expect(out.warnings.join('\n')).toMatch(/odd_bigint.*text form/);
  });
});

describe('A-M10 preserved fidelity + manifest trust', () => {
  it('restores Blob mime and typed-array shape exactly', async () => {
    await set(`${P}odd_blob`, new Blob(['hello'], { type: 'application/x-custom' }));
    await set(`${P}odd_typed`, new Uint16Array([513, 1027]));
    const blob = await exportDatabaseBlob();
    const json = await blob.text();
    await clear();
    await initStorage();
    await importDatabase(json);
    const restoredBlob = await get(`${P}odd_blob`);
    expect(restoredBlob).toBeInstanceOf(Blob);
    expect(restoredBlob.type).toBe('application/x-custom');
    expect(await restoredBlob.text()).toBe('hello');
    const restoredTyped = await get(`${P}odd_typed`);
    expect(restoredTyped.constructor.name).toBe('Uint16Array'); // cross-realm via fake IDB clone
    expect([...restoredTyped]).toEqual([513, 1027]);
  });
  it('rejects preserve-lists naming the wrong kind of key', async () => {
    const crafted = JSON.stringify([
      ['sb_datasets', [CURRENT]],
      ['sb_current_dataset', CURRENT.id],
      [`${P}wk_w1`, 'data:application/octet-stream;base64,aGk='],
      ['sb_backup_manifest', { v: 2, images: {}, entries: {}, preservedNonImages: [`${P}img_w1_Monday`] }],
    ]);
    await expect(parseBackup(crafted, OPTS)).rejects.toThrow(/preserved non-image.*image entry/);
    const crafted2 = JSON.stringify([
      ['sb_datasets', [CURRENT]],
      ['sb_current_dataset', CURRENT.id],
      ['sb_backup_manifest', { v: 2, images: {}, entries: {}, unreadable: [`${P}wk_w1`] }],
    ]);
    await expect(parseBackup(crafted2, OPTS)).rejects.toThrow(/preserved image.*not an image entry/);
  });
});

describe('A-M20 unknown backup keys', () => {
  it('drops unknown sb_* with a warning; known legacy keys still migrate', async () => {
    const json = JSON.stringify([
      ['sb_dataset', CURRENT],
      ['sb_current_dataset', CURRENT.id],
      ['sb_future_thing', { x: 1 }],
      ['sb_notes_w1_Monday', '<p>legacy</p>'],
    ]);
    const out = await parseBackup(json, OPTS);
    const ks = out.otherEntries.map(([k]) => k);
    expect(ks).not.toContain(`${P}current_dataset`);
    expect(ks).not.toContain(`${P}future_thing`);
    expect(ks).toContain(`${P}notes_w1_Monday`);
    expect(out.warnings.join('\n')).toMatch(/sb_future_thing/);
  });
});

describe('A-M12 delete rollback', () => {
  it('snapshot read failure aborts deleteDataset untouched', async () => {
    const ds = await createDataset('Bank Nifty', 2026);
    await set(`sb_ds_${ds.id}__wk_w1`, { v: 1, days: {} });
    idbFail.getKey = `sb_ds_${ds.id}__wk_w1`;
    await expect(deleteDataset(ds.id)).rejects.toThrow(/could not be deleted safely/);
    idbFail.getKey = null;
    expect(getDatasets().some((d) => d.id === ds.id)).toBe(true);
    expect(await get(`sb_ds_${ds.id}__wk_w1`)).toBeTruthy();
  });
  it('mid-wipe failure restores registry AND data', async () => {
    const ds = await createDataset('Bank Nifty', 2026);
    await set(`sb_ds_${ds.id}__wk_w1`, { v: 1, days: { Monday: { notes: '<p>keep</p>' } } });
    await set(`sb_ds_${ds.id}__img_w1_Monday`, pngBlob());
    idbFail.delKey = `sb_ds_${ds.id}__wk_w1`;
    await expect(deleteDataset(ds.id)).rejects.toThrow(/injected del failure/);
    expect(getDatasets().some((d) => d.id === ds.id)).toBe(true);
    const doc = await get(`sb_ds_${ds.id}__wk_w1`);
    expect(doc.days.Monday.notes).toContain('keep');
    expect(await get(`sb_ds_${ds.id}__img_w1_Monday`)).toBeInstanceOf(Blob);
    expect(await keys()).toContain(`sb_ds_${ds.id}__wk_w1`);
  });
});
