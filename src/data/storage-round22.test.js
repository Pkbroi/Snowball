// Round 22 — data safety (scan 2026-12-27): A-H1 batched thumb
// guards, A-M5 unknown event cell types in backup, A-L2/A-L3
// detail/empty export honesty, C-M5 mark/comment caps, B6/B9
// blob-inline queue. UI-side fixes (delete rollback, legacy text
// preservation, tag merge, event notes pipeline) are pinned by
// tests/stability-round-22.spec.js.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Gate getMany AFTER snapshotting values: models a batched read
// whose transaction read the old value while a switch/delete
// lands before apply runs (the A-H1 window).
const gate = vi.hoisted(() => ({ armed: false, release: null, entered: null }));
vi.mock('idb-keyval', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getMany: async (keys) => {
      const vals = await actual.getMany(keys);
      if (gate.armed) {
        gate.armed = false;
        await new Promise((resolve) => { gate.release = resolve; gate.entered?.(); });
      }
      return vals;
    },
  };
});

import { clear, set, get } from 'idb-keyval';
import {
  initStorage, loadThumb, hasThumbBlob, getStoredThumbFor,
  createDataset, switchDataset, clearStoredImg, createEvent,
  saveEventGrid, getEventGrid, exportDatabaseBlob, importDatabase,
} from './storage';
import { parseBackup, validateBackupShapes, normalizeEventGridForExport, MAX_ANNOTATIONS, MAX_COMMENT_TEXT } from './backupParse.js';
import { sanitizeAnnotations, drainTruncationWarnings } from './exportChart.js';
import { createBlobInlineQueue } from './sanitizeHtml.js';

const P = 'sb_ds_nifty-50_2026__';
const CURRENT = { id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 };
const OPTS = { currentDataset: CURRENT, datasets: [CURRENT], defaultDatasetId: CURRENT.id };
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const pngBlob = () => new Blob([Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0))], { type: 'image/png' });
const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));

beforeEach(async () => {
  gate.armed = false; gate.release = null; gate.entered = null;
  drainTruncationWarnings();
  await clear();
  window.localStorage.clear();
  await initStorage();
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('A-H1 batched thumb guards captured before getMany', () => {
  it('journal: switch during the batch read does not cache the old dataset thumb under the new one', async () => {
    const other = await createDataset('Bank Nifty', 2026);
    await set(`${P}thumb_week-h1_Monday`, pngBlob());
    await set(`${P}img_week-h1_Monday`, pngBlob());
    const entered = new Promise((r) => { gate.entered = r; });
    gate.armed = true;
    const load = loadThumb('week-h1', 'Monday');
    await entered; // batch read snapshot taken, apply not yet run
    await switchDataset(other.id);
    gate.release();
    await load;
    await settle();
    // Same week/day in the new dataset must not show the old chart.
    expect(hasThumbBlob('week-h1', 'Monday')).toBe(false);
  });

  it('cross-year: delete during the batch read does not resurrect the thumb', async () => {
    await set(`${P}thumb_week-h2_Tuesday`, pngBlob());
    await set(`${P}img_week-h2_Tuesday`, pngBlob());
    const entered = new Promise((r) => { gate.entered = r; });
    gate.armed = true;
    const load = getStoredThumbFor('nifty-50_2026', 'week-h2', 'Tuesday');
    await entered;
    await clearStoredImg('week-h2', 'Tuesday');
    gate.release();
    await expect(load).resolves.toBeNull();
    await expect(getStoredThumbFor('nifty-50_2026', 'week-h2', 'Tuesday')).resolves.toBeNull();
  });

  it('journal: delete during the batch read does not cache the deleted thumb', async () => {
    await set(`${P}thumb_week-h3_Wednesday`, pngBlob());
    await set(`${P}img_week-h3_Wednesday`, pngBlob());
    const entered = new Promise((r) => { gate.entered = r; });
    gate.armed = true;
    const load = loadThumb('week-h3', 'Wednesday');
    await entered;
    await clearStoredImg('week-h3', 'Wednesday');
    gate.release();
    await load;
    await settle();
    expect(hasThumbBlob('week-h3', 'Wednesday')).toBe(false);
  });
});

describe('A-M5 unknown event cell types in backup', () => {
  const gridWithUnknown = () => ({
    v: 3,
    cols: [{ id: 'c1', w: 180 }, { id: 'c2', w: 225 }, { id: 'c3', w: 260 }],
    rows: [{ id: 'r1', h: 120, cells: {
      c1: { t: 'text', v: 'note' },
      c2: { t: 'video', src: 'future://clip', payload: { frames: [1, 2, 3] }, detail: 'raw-future-detail' },
      c3: { t: 'image', empty: true, detail: { notes: '<p>x</p>', tags: ['gapup'] } },
    } }],
  });

  it('validateBackupShapes accepts unknown types, still rejects typeless cells', () => {
    expect(() => validateBackupShapes([['sb_ev_e1', gridWithUnknown()]])).not.toThrow();
    expect(() => validateBackupShapes([
      ['sb_ev_e1', { cols: [{ id: 'c1' }], rows: [{ id: 'r1', cells: { c1: { payload: 1 } } }] }],
    ])).toThrow(/no type/);
  });

  it('parseBackup preserves an unknown cell byte-faithful', async () => {
    const backup = JSON.stringify([
      ['sb_datasets', OPTS.datasets],
      ['sb_current_dataset', 'nifty-50_2026'],
      ['sb_events', [{ id: 'e1', name: 'E', index: 'Nifty 50' }]],
      ['sb_ev_e1', gridWithUnknown()],
    ]);
    const { otherEntries } = await parseBackup(backup, OPTS);
    const grid = otherEntries.find(([k]) => k === 'sb_ev_e1')[1];
    expect(grid.rows[0].cells.c2).toEqual(gridWithUnknown().rows[0].cells.c2);
  });

  it('export -> import round-trips unknown cells and damaged detail/empty (A-L3)', async () => {
    const ev = await createEvent('Future Event', 'Nifty 50');
    const grid = gridWithUnknown();
    // Damaged known-shape fields beside the unknown cell.
    grid.rows[0].cells.c3 = { t: 'image', empty: 'yes', detail: 'damaged-string' };
    grid.rows[0].cells.c1 = { t: 'text', v: 'note', detail: { notes: 42, tags: ['gapup', 7, null] } };
    await saveEventGrid(ev.id, grid);
    const blob = await exportDatabaseBlob();
    const warnings = blob.warnings ?? [];
    expect(warnings.join(' ')).toMatch(/empty flag|detail/);
    const json = await blob.text();
    // Stored data untouched by the export normalisation.
    const stored = await get(`sb_ev_${ev.id}`);
    expect(stored.rows[0].cells.c3.empty).toBe('yes');
    // Own backup re-imports (pre-fix: import rejected it).
    await importDatabase(json);
    const restored = await getEventGrid(ev.id);
    expect(restored.rows[0].cells.c2).toEqual(gridWithUnknown().rows[0].cells.c2);
    expect(restored.rows[0].cells.c3.empty).toBe(true);
    expect(restored.rows[0].cells.c3.detail).toBeUndefined();
    expect(restored.rows[0].cells.c1.detail.notes).toBe('42');
    expect(restored.rows[0].cells.c1.detail.tags).toEqual(['gapup', '7']);
  });

  it('normalizeEventGridForExport leaves valid and unknown cells identical', () => {
    const grid = gridWithUnknown();
    const warnings = [];
    const out = normalizeEventGridForExport(grid, (m) => warnings.push(m));
    expect(out).toBe(grid);
    expect(warnings).toEqual([]);
  });
});

describe('C-M5 mark-count / comment-length caps warn, never silent', () => {
  it('sanitizeAnnotations caps count and comment text with warnings', () => {
    const marks = Array.from({ length: MAX_ANNOTATIONS + 25 }, (_, i) => (
      { id: `m${i}`, type: 'line', x: 10, y: 20 }
    ));
    const seen = [];
    const out = sanitizeAnnotations(marks, (m) => seen.push(m));
    expect(out).toHaveLength(MAX_ANNOTATIONS);
    expect(seen.join(' ')).toMatch(/2,025 marks.*2,000-mark limit/);
    // Capped output re-sanitises without a second warning.
    sanitizeAnnotations(out, () => { throw new Error('must not warn'); });

    const long = { id: 'c-long', type: 'comment', x: 5, y: 6, text: 'x'.repeat(MAX_COMMENT_TEXT + 500) };
    const seen2 = [];
    const [comment] = sanitizeAnnotations([long], (m) => seen2.push(m));
    expect(comment.text).toHaveLength(MAX_COMMENT_TEXT);
    expect(seen2.join(' ')).toMatch(/10,500 characters.*10,000-character limit/);
  });

  it('parseBackup caps crafted ann_ lists and event marks with import warnings', async () => {
    const marks = Array.from({ length: MAX_ANNOTATIONS + 10 }, (_, i) => (
      { id: `m${i}`, type: 'comment', x: 1, y: 2, text: i === 0 ? 'y'.repeat(MAX_COMMENT_TEXT + 1) : 'ok' }
    ));
    const backup = JSON.stringify([
      ['sb_datasets', OPTS.datasets],
      ['sb_current_dataset', 'nifty-50_2026'],
      ['sb_events', [{ id: 'e1', name: 'E', index: 'Nifty 50' }]],
      ['sb_ev_e1', {
        cols: [{ id: 'c1', w: 180 }],
        rows: [{ id: 'r1', h: 120, cells: { c1: { t: 'image', empty: true, ann: marks } } }],
      }],
      [`${P}ann_week1_Monday`, marks],
    ]);
    const { otherEntries, warnings } = await parseBackup(backup, OPTS);
    const ann = otherEntries.find(([k]) => k === `${P}ann_week1_Monday`)[1];
    expect(ann).toHaveLength(MAX_ANNOTATIONS);
    expect(ann[0].text).toHaveLength(MAX_COMMENT_TEXT);
    const grid = otherEntries.find(([k]) => k === 'sb_ev_e1')[1];
    expect(grid.rows[0].cells.c1.ann).toHaveLength(MAX_ANNOTATIONS);
    expect(warnings.join(' ')).toMatch(/mark limit/);
    expect(warnings.join(' ')).toMatch(/character limit/);
  });
});

describe('B6/B9 blob-inline queue', () => {
  it('saves each key to its own apply, latest wins per key, cancel supersedes', async () => {
    let fetchCalls = 0;
    vi.stubGlobal('fetch', async () => {
      fetchCalls++;
      await settle(30); // conversion window: step to another key meanwhile
      return { blob: async () => pngBlob() };
    });
    const queue = createBlobInlineQueue();
    const applied = [];
    const p1 = queue.push('day-a', '<p><img src="blob:one"></p>', (html) => applied.push(['a', html]));
    const p2 = queue.push('day-b', '<p><img src="blob:two"></p>', (html) => applied.push(['b', html]));
    await Promise.all([p1, p2]);
    // Day A saved to day A even though B queued during conversion.
    expect(applied.map(([k]) => k)).toEqual(['a', 'b']);
    expect(applied[0][1]).toContain('data:image/png;base64,');
    expect(applied[0][1]).not.toContain('blob:');

    // Latest value per key wins; a cancel stops a stale conversion.
    applied.length = 0;
    const p3 = queue.push('day-a', '<p>v1 <img src="blob:x"></p>', (html) => applied.push(['a', html]));
    const p4 = queue.push('day-a', '<p>v2 <img src="blob:y"></p>', (html) => applied.push(['a', html]));
    await Promise.all([p3, p4]);
    expect(applied).toHaveLength(1);
    expect(applied[0][1]).toContain('v2');

    applied.length = 0;
    const p5 = queue.push('day-a', '<p><img src="blob:z"></p>', (html) => applied.push(['a', html]));
    queue.cancel('day-a'); // later non-blob edit saved directly
    await p5;
    await settle(60);
    expect(applied).toEqual([]);
    expect(fetchCalls).toBeGreaterThan(0);
  });
});
