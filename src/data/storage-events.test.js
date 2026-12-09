import { describe, it, expect, beforeEach } from 'vitest';
import { clear, get } from 'idb-keyval';
import {
  initStorage, getEvents, createEvent, renameEvent, deleteEvent,
  getEventGrid, saveEventGrid, setEventCellImage, getEventCellImage, defaultEventGrid,
} from './storage';

describe('events', () => {
  beforeEach(async () => {
    await clear();
    await initStorage();
  });

  it('starts empty and creates events in order', async () => {
    expect(getEvents()).toEqual([]);
    const a = await createEvent('Budget Day 2026', 'Nifty 50');
    await createEvent('Expiry', 'Bank Nifty');
    expect(getEvents().map((e) => e.name)).toEqual(['Budget Day 2026', 'Expiry']);
    expect(a.index).toBe('Nifty 50');
    // A new event opens with the default grid: 7 columns, 2 rows, all empty.
    const g = await getEventGrid(a.id);
    expect(g.cols).toHaveLength(7);
    expect(g.rows).toHaveLength(2);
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
});
