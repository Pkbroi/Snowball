// Round 26 DATA SAFETY (scan 2027-01-01 A1-A7 + B-M2 queue):
// slug-variant index split, duplicate event create/import,
// import-window edit replay, column role validation, lock guards
// in storage, rename rollback error surface, registry validation
// (warn-and-keep readable legacy), remarks blob queue failure.
import { describe, it, expect, beforeEach, vi } from 'vitest';

// Controllable IDB set: block one key (import-window tests) or
// fail a key N times (rename rollback tests).
const idbControl = vi.hoisted(() => ({ delayKey: null, release: null, entered: null, fail: new Map() }));
vi.mock('idb-keyval', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    set: async (key, value) => {
      if (idbControl.delayKey && key === idbControl.delayKey && idbControl.release) {
        const release = idbControl.release;
        idbControl.release = null; // block only the first matching write
        idbControl.entered?.();
        await release.promise;
      }
      const fails = idbControl.fail.get(key) ?? 0;
      if (fails > 0) {
        idbControl.fail.set(key, fails - 1);
        throw new Error(`simulated storage failure on ${key}`);
      }
      return actual.set(key, value);
    },
  };
});

import { clear, get, set } from 'idb-keyval';
import {
  initStorage, getDatasets, createDataset, renameIndex,
  getEvents, createEvent, getEventGrid, saveEventGrid,
  deleteEventColumn, deleteEventRow, setNotes, getNotes,
  exportDatabase, importDatabase, getCurrentDatasetId,
} from './storage';
import { parseBackup, normalizeEventGridForExport } from './backupParse.js';
import { createBlobInlineQueue } from './sanitizeHtml.js';

const CURRENT = { id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 };
const OPTS = {
  currentDataset: CURRENT, datasets: [CURRENT], defaultDatasetId: CURRENT.id,
  currentGroups: [], currentEvents: [],
};
const settle = (ms) => new Promise((r) => setTimeout(r, ms));

beforeEach(async () => {
  idbControl.delayKey = null;
  idbControl.release = null;
  idbControl.entered = null;
  idbControl.fail.clear();
  await clear();
  window.localStorage.clear();
  await initStorage();
});

describe('A1 slug-variant index split', () => {
  it('a variant name for a new year lands under the canonical index', async () => {
    const y2027 = await createDataset('nifty 50', 2027);
    expect(y2027).toMatchObject({ id: 'nifty-50_2027', index: 'Nifty 50', year: 2027 });
    const y2028 = await createDataset('Nifty-50!', 2028);
    expect(y2028).toMatchObject({ id: 'nifty-50_2028', index: 'Nifty 50' });
    expect([...new Set(getDatasets().map((d) => d.index))]).toEqual(['Nifty 50']);
    expect(getDatasets().map((d) => d.year).sort()).toEqual([2026, 2027, 2028]);
  });

  it('legacy slug-matching pair: variant refused by name, exact names still work', async () => {
    await set('sb_datasets', [
      CURRENT,
      { id: 'nifty-50_2025', index: 'Nifty-50', year: 2025 },
    ]);
    await initStorage();
    await expect(createDataset('nifty 50', 2027)).rejects.toThrow(/could mean more than one existing index/);
    const exact = await createDataset('Nifty-50', 2027);
    expect(exact).toMatchObject({ index: 'Nifty-50', year: 2027 });
    const exactCanonical = await createDataset('Nifty 50', 2028);
    expect(exactCanonical).toMatchObject({ index: 'Nifty 50', year: 2028 });
  });
});

describe('A2 duplicate event names', () => {
  it('create refuses a duplicate (case-insensitive) before any write', async () => {
    await createEvent('Budget Day', 'Nifty 50');
    const before = await get('sb_events');
    await expect(createEvent('budget day', 'Bank Nifty')).rejects.toThrow(/already exists/);
    await expect(createEvent('  Budget Day  ', 'Nifty 50')).rejects.toThrow(/already exists/);
    expect(await get('sb_events')).toEqual(before);
    expect(getEvents()).toHaveLength(1);
  });

  it('import keeps legacy duplicates with a warning, never rejects the restore', async () => {
    const json = JSON.stringify([
      ['sb_datasets', [CURRENT]],
      ['sb_current_dataset', CURRENT.id],
      ['sb_groups', []],
      ['sb_events', [
        { id: 'ev-a', name: 'Budget Day', index: 'Nifty 50' },
        { id: 'ev-b', name: 'budget day', index: 'Nifty 50' },
      ]],
      ['sb_ev_ev-a', { v: 1, cols: [{ id: 'c1' }], rows: [{ id: 'r1', cells: {} }] }],
      ['sb_ev_ev-b', { v: 1, cols: [{ id: 'c1' }], rows: [{ id: 'r1', cells: {} }] }],
    ]);
    const out = await parseBackup(json, OPTS);
    const events = out.otherEntries.find(([k]) => k === 'sb_events')[1];
    expect(events.map((e) => e.id)).toEqual(['ev-a', 'ev-b']); // both kept
    expect(out.warnings.join(' ')).toMatch(/more than one event named "Budget Day"/);
  });
});

describe('A3 edits queued during import', () => {
  it('whole-database import discards window edits instead of replaying onto imported data', async () => {
    const ev = await createEvent('Budget Day', 'Nifty 50');
    setNotes('w1', 'Monday', '<p>imported note</p>');
    await settle(700); // week-doc debounce
    const backup = await exportDatabase();
    const importedGrid = await getEventGrid(ev.id);

    let releaseImport;
    let enteredImport;
    idbControl.delayKey = 'sb_datasets';
    idbControl.release = { promise: new Promise((r) => { releaseImport = r; }) };
    const entered = new Promise((r) => { enteredImport = r; });
    idbControl.entered = enteredImport;
    const importing = importDatabase(backup);
    await entered; // wipe window: globalWipe up, registry write blocked
    setNotes('w1', 'Monday', '<p>stale edit during import</p>');
    const staleGrid = { ...importedGrid, cols: importedGrid.cols.map((c) => ({ ...c, heading: 'STALE' })) };
    await saveEventGrid(ev.id, staleGrid);
    await saveEventGrid('ev-orphan', staleGrid);
    releaseImport();
    await importing;

    expect(getNotes('w1', 'Monday')).toBe('<p>imported note</p>');
    const grid = await getEventGrid(ev.id);
    expect(grid.cols.map((c) => c.heading)).toEqual(importedGrid.cols.map((c) => c.heading));
    expect(await get('sb_ev_ev-orphan')).toBeUndefined(); // no orphan resurrection
  });

  it('single-dataset import still replays edits for surviving data', async () => {
    const bank = await createDataset('Bank Nifty', 2026);
    const ev = await createEvent('Budget Day', 'Nifty 50');
    const grid = await getEventGrid(ev.id);
    const json = JSON.stringify([
      ['sb_dataset', { id: bank.id, index: 'Bank Nifty', year: 2026 }],
      [`sb_ds_${bank.id}__wk_w9`, { v: 1, days: { Monday: { notes: '<p>bank note</p>' } } }],
    ]);
    let releaseImport;
    let enteredImport;
    idbControl.delayKey = `sb_ds_${bank.id}__wk_w9`;
    idbControl.release = { promise: new Promise((r) => { releaseImport = r; }) };
    const entered = new Promise((r) => { enteredImport = r; });
    idbControl.entered = enteredImport;
    const importing = importDatabase(json);
    await entered;
    // Surviving event + surviving current dataset edits queue.
    const editedGrid = { ...grid, cols: grid.cols.map((c, i) => (i === 1 ? { ...c, heading: 'Kept' } : c)) };
    await saveEventGrid(ev.id, editedGrid);
    setNotes('w1', 'Tuesday', '<p>surviving note</p>');
    releaseImport();
    await importing;

    expect(getCurrentDatasetId()).toBe(bank.id);
    expect((await getEventGrid(ev.id)).cols[1].heading).toBe('Kept');
    const niftyDoc = await get('sb_ds_nifty-50_2026__wk_w1');
    expect(niftyDoc.days.Tuesday.notes).toBe('<p>surviving note</p>');
  });
});

describe('A4 column role validation', () => {
  const gridWithBadRole = () => ({
    v: 1,
    cols: [
      { id: 'c1', w: 80, heading: 'Week', role: 123 },
      { id: 'c2', w: 225, heading: 'Open', role: 'bogus' },
      { id: 'c3', w: 260, heading: 'Remark', role: 'chart' },
    ],
    rows: [{ id: 'r1', h: 120, cells: {} }],
  });

  it('export normalises an invalid role to the positional reading, with a warning', () => {
    const warnings = [];
    const out = normalizeEventGridForExport(gridWithBadRole(), (m) => warnings.push(m));
    expect(out.cols.map((c) => c.role)).toEqual(['notes', 'chart', 'chart']);
    expect(warnings).toHaveLength(2);
    expect(warnings.join(' ')).toMatch(/damaged type/);
    // Valid/absent roles pass through identical.
    const clean = { v: 1, cols: [{ id: 'a' }, { id: 'b', role: 'notes' }], rows: [{ id: 'r', cells: {} }] };
    expect(normalizeEventGridForExport(clean)).toBe(clean);
  });

  it('import warn-and-normalises an invalid role instead of rejecting or keeping it', async () => {
    const json = JSON.stringify([
      ['sb_datasets', [CURRENT]],
      ['sb_current_dataset', CURRENT.id],
      ['sb_groups', []],
      ['sb_events', [{ id: 'ev-a', name: 'Budget', index: 'Nifty 50' }]],
      ['sb_ev_ev-a', gridWithBadRole()],
    ]);
    const out = await parseBackup(json, OPTS);
    const grid = out.otherEntries.find(([k]) => k === 'sb_ev_ev-a')[1];
    expect(grid.cols.map((c) => c.role)).toEqual(['notes', 'chart', 'chart']);
    expect(out.warnings.join(' ')).toMatch(/damaged type/);
  });
});

describe('A5 lock guards in storage', () => {
  it('locked grid refuses column and row delete; unlocked deletes', async () => {
    const ev = await createEvent('Locked', 'Nifty 50');
    const g = {
      v: 1, locked: true,
      cols: [{ id: 'a', w: 111 }, { id: 'b', w: 222 }],
      rows: [{ id: 'x', h: 99, cells: {} }, { id: 'y', h: 99, cells: {} }],
    };
    await saveEventGrid(ev.id, g);
    expect((await deleteEventColumn(ev.id, () => g, 'a')).cols).toHaveLength(2);
    expect((await deleteEventRow(ev.id, () => g, 'x')).rows).toHaveLength(2);
    expect((await getEventGrid(ev.id)).cols).toHaveLength(2); // nothing persisted

    const unlocked = { ...g, locked: false };
    await saveEventGrid(ev.id, unlocked);
    expect((await deleteEventRow(ev.id, () => unlocked, 'x')).rows).toHaveLength(1);
  });
});

describe('A6 rename-index rollback failure surface', () => {
  it('events write fails, rollback succeeds: original error, registries agree', async () => {
    await createEvent('Budget Day', 'Nifty 50');
    idbControl.fail.set('sb_events', 1);
    await expect(renameIndex('Nifty 50', 'Nifty Fifty'))
      .rejects.toThrow(/simulated storage failure on sb_events/);
    expect(getDatasets().every((d) => d.index === 'Nifty 50')).toBe(true);
    expect(getEvents()[0].index).toBe('Nifty 50');
  });

  it('rollback also fails: combined error names the partial state', async () => {
    await createEvent('Budget Day', 'Nifty 50');
    // Datasets write lands, then the events write is blocked so
    // its failure + the rollback failure can be armed mid-flight.
    let releaseRollback;
    idbControl.delayKey = 'sb_events';
    idbControl.release = { promise: new Promise((r) => { releaseRollback = r; }) };
    idbControl.entered = () => {
      // Events write is blocked; arm its failure + rollback failure,
      // then let it proceed into the failure.
      idbControl.fail.set('sb_events', 1);
      idbControl.fail.set('sb_datasets', 1);
      releaseRollback();
    };
    await expect(renameIndex('Nifty 50', 'Nifty Fifty'))
      .rejects.toThrow(/renamed to "Nifty Fifty" in the journal list.*rolling the journal list back also failed/s);
    // Partial state is exactly what the error names.
    expect(getDatasets().every((d) => d.index === 'Nifty Fifty')).toBe(true);
    expect(getEvents()[0].index).toBe('Nifty 50');
  });
});

describe('A7 registry validation (warn-and-keep readable legacy)', () => {
  it('duplicate pair + fractional year + padded names: kept, trimmed, warned', async () => {
    const json = JSON.stringify([
      ['sb_datasets', [
        { id: 'nifty-50_2026', index: ' Nifty 50 ', year: 2026 },
        { id: 'nifty-copy_2026', index: 'Nifty 50', year: 2026 },
        { id: 'sensex_2026', index: 'Sensex', year: 2026.5 },
      ]],
      ['sb_current_dataset', 'nifty-50_2026'],
      ['sb_groups', []],
      ['sb_events', [{ id: 'ev-a', name: ' Budget ', index: ' Nifty 50 ' }]],
      ['sb_ev_ev-a', { v: 1, cols: [{ id: 'c1' }], rows: [{ id: 'r1', cells: {} }] }],
    ]);
    const out = await parseBackup(json, OPTS);
    const registry = out.otherEntries.find(([k]) => k === 'sb_datasets')[1];
    expect(registry).toHaveLength(3); // nothing dropped
    expect(registry[0].index).toBe('Nifty 50'); // trimmed: renameable again
    expect(registry[2].year).toBe(2026.5); // kept exactly
    const events = out.otherEntries.find(([k]) => k === 'sb_events')[1];
    expect(events[0]).toMatchObject({ name: 'Budget', index: 'Nifty 50' });
    const warnings = out.warnings.join(' ');
    expect(warnings).toMatch(/two journals for "Nifty 50 · 2026"/);
    expect(warnings).toMatch(/fractional year/);
    expect(warnings).toMatch(/trimmed/);
  });

  it('all-whitespace index/event names are unreadable and reject', async () => {
    const badRegistry = JSON.stringify([
      ['sb_datasets', [{ id: 'x_2026', index: '   ', year: 2026 }]],
      ['sb_current_dataset', 'x_2026'],
    ]);
    await expect(parseBackup(badRegistry, OPTS)).rejects.toThrow(/dataset list/);
    const badMarker = JSON.stringify([
      ['sb_dataset', { id: 'x_2026', index: '  ', year: 2026 }],
      ['sb_ds_x_2026__wk_w1', { v: 1, days: {} }],
    ]);
    await expect(parseBackup(badMarker, OPTS)).rejects.toThrow(/dataset marker/);
  });
});

describe('B-M2 remarks blob queue mechanism', () => {
  it('a later non-blob edit (cancel) stops the stale conversion applying', async () => {
    vi.stubGlobal('fetch', async () => {
      await settle(30);
      return { blob: async () => new Blob(['x'], { type: 'image/png' }) };
    });
    const queue = createBlobInlineQueue();
    const applied = [];
    const p = queue.push('w1', '<p>old <img src="blob:one"></p>', (html) => applied.push(html));
    queue.cancel('w1'); // remarks: newer non-blob edit saved directly
    await p;
    await settle(60);
    expect(applied).toEqual([]);
    vi.unstubAllGlobals();
  });

  it('apply failure surfaces through onError and the queue keeps working', async () => {
    vi.stubGlobal('fetch', async () => ({ blob: async () => new Blob(['x'], { type: 'image/png' }) }));
    const queue = createBlobInlineQueue();
    const errors = [];
    await queue.push('w1', '<p><img src="blob:one"></p>',
      () => { throw new Error('save exploded'); },
      (err) => errors.push(err.message));
    expect(errors).toEqual(['save exploded']);
    const applied = [];
    await queue.push('w2', '<p><img src="blob:two"></p>', (html) => applied.push(html));
    expect(applied[0]).toContain('data:image/png');
    vi.unstubAllGlobals();
  });
});
