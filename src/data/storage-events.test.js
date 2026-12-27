import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { clear, get, set } from 'idb-keyval';

// L5: mirror the week-doc failure mock (storage-weekdoc-failure.test.js)
// — fail IndexedDB `set` for event keys while globalThis.__failEv is
// set, so the failure, the retry and the listener notification can all
// be exercised.
vi.mock('idb-keyval', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    set: (key, value) => {
      if (globalThis.__failEv && typeof key === 'string' && key.startsWith('sb_ev_')) {
        throw new Error('simulated IndexedDB failure');
      }
      return actual.set(key, value);
    },
  };
});
import {
  initStorage, getEvents, createEvent, renameEvent, deleteEvent,
  getEventGrid, saveEventGrid, scheduleEventGridSave, setEventCellImage, getEventCellImage, defaultEventGrid,
  onEventSaveStatus, getFailedEventSaves, deleteEventColumn, deleteEventRow,
} from './storage';

describe('events', () => {
  beforeEach(async () => {
    await clear();
    globalThis.__failEv = false;
    await initStorage();
  });

  afterEach(() => {
    globalThis.__failEv = false;
  });

  it('starts empty and creates events in order', async () => {
    expect(getEvents()).toEqual([]);
    const a = await createEvent('Budget Day 2026', 'Nifty 50');
    await createEvent('Expiry', 'Bank Nifty');
    expect(getEvents().map((e) => e.name)).toEqual(['Budget Day 2026', 'Expiry']);
    expect(a.index).toBe('Nifty 50');
    // Replica default: 7 columns (80 + 5x225 chart + 260), 4 rows, empty headings, all empty.
    const g = await getEventGrid(a.id);
    expect(g.cols).toHaveLength(7);
    expect(g.rows).toHaveLength(4);
    expect(g.cols.map((c) => c.w)).toEqual([80, 225, 225, 225, 225, 225, 260]);
    expect(g.cols.map((c) => c.heading)).toEqual(['', '', '', '', '', '', '']);
    expect(g.rows.every((r) => Object.keys(r.cells).length === 0)).toBe(true);
  });

  it('name and index are required', async () => {
    await expect(createEvent('', 'Nifty 50')).rejects.toThrow();
    await expect(createEvent('X', '')).rejects.toThrow();
    await expect(createEvent('  ', 'Nifty 50')).rejects.toThrow();
  });

  it('rename and delete', async () => {
    const ev = await createEvent('Old', 'Nifty 50');
    await renameEvent(ev.id, 'New');
    expect(getEvents()[0].name).toBe('New');
    await deleteEvent(ev.id);
    expect(getEvents()).toEqual([]);
    // Deleting removes the grid too: a fresh read returns the default.
    expect(await getEventGrid(ev.id)).toEqual(defaultEventGrid());
  });

  it('grid round-trips text cells and column widths', async () => {
    const ev = await createEvent('E', 'Nifty 50');
    const g = await getEventGrid(ev.id);
    g.cols[0].w = 320;
    g.rows[0].cells[g.cols[0].id] = { t: 'text', v: 'GDP 7.2%' };
    g.rows[0].cells[g.cols[1].id] = { t: 'text', v: '42' };
    await saveEventGrid(ev.id, g);
    const back = await getEventGrid(ev.id);
    expect(back.cols[0].w).toBe(320);
    expect(back.rows[0].cells[g.cols[0].id]).toEqual({ t: 'text', v: 'GDP 7.2%' });
    expect(back.rows[0].cells[g.cols[1].id]).toEqual({ t: 'text', v: '42' });
  });

  it('image cells store the original Blob and read back', async () => {
    const ev = await createEvent('E', 'Nifty 50');
    const bytes = new Uint8Array([137, 80, 78, 71]);
    const file = new File([bytes], 'chart.png', { type: 'image/png' });
    const url = await setEventCellImage(ev.id, 'r1', 'c1', file);
    expect(typeof url).toBe('string');
    expect(url.length).toBeGreaterThan(0);
    // The stored value is the file itself. (Fake IndexedDB in jsdom
    // structured-clones Blobs to plain objects, so the byte check lives
    // in the Playwright spec, where IndexedDB is real.)
    const stored = await get(`sb_ev_${ev.id}__img_r1_c1`);
    expect(stored).toBeTruthy();
    expect(await getEventCellImage(ev.id, 'r1', 'c1')).toBe(url);
    // Deleting the event removes its images.
    await deleteEvent(ev.id);
    expect(await get(`sb_ev_${ev.id}__img_r1_c1`)).toBeUndefined();
  });

  it('scheduled text saves debounce: nothing lands until 500ms after the last keystroke (M2)', async () => {
    const ev = await createEvent('E', 'Nifty 50');
    const g = await getEventGrid(ev.id);
    const next = { ...g, rows: g.rows.map((r, i) => (i === 0 ? { ...r, cells: { ...r.cells, [g.cols[0].id]: { t: 'text', v: 'typed' } } } : r)) };
    scheduleEventGridSave(ev.id, next);
    // Immediately: the write has not run yet.
    expect((await getEventGrid(ev.id)).rows[0].cells[g.cols[0].id]).toBeUndefined();
    // After the debounce: the text is stored, without any blur.
    await new Promise((r) => setTimeout(r, 650));
    expect((await getEventGrid(ev.id)).rows[0].cells[g.cols[0].id]).toEqual({ t: 'text', v: 'typed' });
  });

  it('re-dropping a picture on a cell revokes the previous object URL (L4)', async () => {
    const ev = await createEvent('E', 'Nifty 50');
    const file1 = new File([new Uint8Array([1])], 'a.png', { type: 'image/png' });
    const file2 = new File([new Uint8Array([2])], 'b.png', { type: 'image/png' });
    const url1 = await setEventCellImage(ev.id, 'r1', 'c1', file1);
    const spy = vi.spyOn(URL, 'revokeObjectURL');
    try {
      const url2 = await setEventCellImage(ev.id, 'r1', 'c1', file2);
      expect(url2).not.toBe(url1);
      // The old URL must be revoked, not orphaned in the cache.
      expect(spy).toHaveBeenCalledWith(url1);
      expect(await getEventCellImage(ev.id, 'r1', 'c1')).toBe(url2);
    } finally {
      spy.mockRestore();
    }
  });

  it('setEventCellImage rejects a 0-byte file instead of storing it (L6)', async () => {
    const ev = await createEvent('E', 'Nifty 50');
    const empty = new File([], 'empty.png', { type: 'image/png' });
    await expect(setEventCellImage(ev.id, 'r1', 'c1', empty)).rejects.toThrow('Empty image file');
    expect(await get(`sb_ev_${ev.id}__img_r1_c1`)).toBeUndefined();
    expect(await getEventCellImage(ev.id, 'r1', 'c1')).toBeNull();
  });

  it('a failed grid save is recorded, notifies listeners, and a later save retries it (L5)', async () => {
    const ev = await createEvent('E', 'Nifty 50');
    const calls = [];
    const unsub = onEventSaveStatus((failed) => calls.push([...failed]));
    try {
      const g = await getEventGrid(ev.id);
      globalThis.__failEv = true;
      await saveEventGrid(ev.id, g);
      expect(getFailedEventSaves()).toEqual([ev.id]);
      expect(calls).toContainEqual([ev.id]);
      // The stored grid is untouched (still the default) — the edit
      // lives only in memory until a write succeeds.
      expect(await getEventGrid(ev.id)).toEqual(defaultEventGrid());
      globalThis.__failEv = false;
      await saveEventGrid(ev.id, g);
      expect(getFailedEventSaves()).toEqual([]);
      expect(calls).toContainEqual([]);
    } finally {
      unsub();
      globalThis.__failEv = false;
    }
  });

  it('an un-blurred edit survives unload via the localStorage stash + replay (M2)', async () => {
    const ev = await createEvent('E', 'Nifty 50');
    const g = await getEventGrid(ev.id);
    const next = { ...g, rows: g.rows.map((r, i) => (i === 0 ? { ...r, cells: { ...r.cells, [g.cols[0].id]: { t: 'text', v: 'mid-edit' } } } : r)) };
    scheduleEventGridSave(ev.id, next);
    // Unload before the debounce fires: the stash must hold the grid.
    window.dispatchEvent(new Event('beforeunload'));
    const stashed = JSON.parse(localStorage.getItem('sb_pending_event_saves') ?? '{}');
    expect(stashed.entries[ev.id]?.value.rows[0].cells[g.cols[0].id]).toEqual({ t: 'text', v: 'mid-edit' });
    // Simulate the unload write NOT landing (round 10: a landed
    // write now clears its stash entry per-seq): wipe IndexedDB,
    // restore the stash as it was at unload, reload — replay restores.
    const stashRaw = localStorage.getItem('sb_pending_event_saves');
    await new Promise((r) => setTimeout(r, 100));
    await clear();
    localStorage.setItem('sb_pending_event_saves', stashRaw);
    await initStorage();
    expect(localStorage.getItem('sb_pending_event_saves')).toBeNull();
    expect((await getEventGrid(ev.id)).rows[0].cells[g.cols[0].id]).toEqual({ t: 'text', v: 'mid-edit' });
  });

  it('a malformed stored grid is normalised instead of crash-looping the journal', async () => {
    const ev = await createEvent('E', 'Nifty 50');
    await set(`sb_ev_${ev.id}`, {
      v: 1,
      locked: 'yes',
      cols: [{ id: 'c1' }, { id: 'c2', w: 'wide' }, null, { w: 100 }],
      rows: [
        { id: 'r1' }, // no cells, no h
        { id: 'r2', h: 90, cells: { c1: { t: 'text' }, c2: { t: 'image', ann: { nope: true } } } },
        null,
      ],
    });
    const g = await getEventGrid(ev.id);
    expect(g.locked).toBe(true);
    expect(g.cols).toEqual([{ id: 'c1', w: 180 }, { id: 'c2', w: 180 }]);
    expect(g.rows[0]).toEqual({ id: 'r1', h: 120, cells: {} });
    expect(g.rows[1].cells.c1).toEqual({ t: 'text', v: '' });
    expect(g.rows[1].cells.c2).toEqual({ t: 'image' }); // non-array ann dropped
    // An empty cols list would brick the grid: default shape instead.
    await set(`sb_ev_${ev.id}`, { v: 1, cols: [], rows: [] });
    expect(await getEventGrid(ev.id)).toEqual(defaultEventGrid());
  });

  it('column delete saves the grid before deleting pictures: a failed save keeps both (round 7)', async () => {
    const ev = await createEvent('E', 'Nifty 50');
    const g0 = await getEventGrid(ev.id);
    const [c1, c2] = g0.cols;
    const r1 = g0.rows[0];
    await setEventCellImage(ev.id, r1.id, c1.id, new File([new Uint8Array([1])], 'a.png', { type: 'image/png' }));
    const grid = { ...g0, rows: g0.rows.map((r, i) => (i === 0 ? { ...r, cells: { [c1.id]: { t: 'image' } } } : r)) };
    await saveEventGrid(ev.id, grid);
    // Grid save fails: the picture Blob must NOT be deleted first.
    globalThis.__failEv = true;
    const refused = await deleteEventColumn(ev.id, () => grid, c1.id);
    expect(refused.cols.map((c) => c.id)).toContain(c1.id); // still there, retryable
    globalThis.__failEv = false;
    expect(await get(`sb_ev_${ev.id}__img_${r1.id}_${c1.id}`)).toBeTruthy();
    expect((await getEventGrid(ev.id)).cols.map((c) => c.id)).toContain(c1.id);
    // Save works again: column and picture both go, other columns stay.
    const next = await deleteEventColumn(ev.id, () => grid, c1.id);
    expect(next.cols.map((c) => c.id)).not.toContain(c1.id);
    expect(next.cols.map((c) => c.id)).toContain(c2.id);
    expect(await get(`sb_ev_${ev.id}__img_${r1.id}_${c1.id}`)).toBeUndefined();
    expect((await getEventGrid(ev.id)).cols.map((c) => c.id)).not.toContain(c1.id);
  });

  it('two rapid column deletes cannot take the last column or its picture (round 7)', async () => {
    const ev = await createEvent('E', 'Nifty 50');
    const grid = {
      v: 1, locked: false,
      cols: [{ id: 'c1', w: 180 }, { id: 'c2', w: 180 }],
      rows: [{ id: 'r1', h: 120, cells: { c1: { t: 'image' }, c2: { t: 'image' } } }],
    };
    await saveEventGrid(ev.id, grid);
    await setEventCellImage(ev.id, 'r1', 'c1', new File([new Uint8Array([1])], 'a.png', { type: 'image/png' }));
    await setEventCellImage(ev.id, 'r1', 'c2', new File([new Uint8Array([2])], 'b.png', { type: 'image/png' }));
    // Both deletes start from the same grid object, as two fast
    // right-click deletes do before the UI ref updates.
    const [a, b] = await Promise.all([
      deleteEventColumn(ev.id, () => grid, 'c1'),
      deleteEventColumn(ev.id, () => grid, 'c2'),
    ]);
    expect(a.cols.map((c) => c.id)).toEqual(['c2']);
    expect(b.cols.map((c) => c.id)).toEqual(['c2']); // last column refused
    expect(await get(`sb_ev_${ev.id}__img_r1_c1`)).toBeUndefined();
    expect(await get(`sb_ev_${ev.id}__img_r1_c2`)).toBeTruthy(); // its picture survives
    expect((await getEventGrid(ev.id)).cols.map((c) => c.id)).toEqual(['c2']);
  });

  it('row delete is grid-first too, and never takes the last row (round 7)', async () => {
    const ev = await createEvent('E', 'Nifty 50');
    const grid = {
      v: 1, locked: false,
      cols: [{ id: 'c1', w: 180 }],
      rows: [
        { id: 'r1', h: 120, cells: { c1: { t: 'image' } } },
        { id: 'r2', h: 120, cells: { c1: { t: 'image' } } },
      ],
    };
    await saveEventGrid(ev.id, grid);
    await setEventCellImage(ev.id, 'r1', 'c1', new File([new Uint8Array([1])], 'a.png', { type: 'image/png' }));
    await setEventCellImage(ev.id, 'r2', 'c1', new File([new Uint8Array([2])], 'b.png', { type: 'image/png' }));
    const [a, b] = await Promise.all([
      deleteEventRow(ev.id, () => grid, 'r1'),
      deleteEventRow(ev.id, () => grid, 'r2'),
    ]);
    expect(a.rows.map((r) => r.id)).toEqual(['r2']);
    expect(b.rows.map((r) => r.id)).toEqual(['r2']);
    expect(await get(`sb_ev_${ev.id}__img_r1_c1`)).toBeUndefined();
    expect(await get(`sb_ev_${ev.id}__img_r2_c1`)).toBeTruthy();
  });
});
