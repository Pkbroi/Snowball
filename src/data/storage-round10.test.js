import { describe, it, expect, beforeEach, vi } from 'vitest';
import { clear, get, set, keys, del } from 'idb-keyval';

// Round 10 async guards. Mock: fail del for a chosen key substring,
// count ann puts.
vi.mock('idb-keyval', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    set: (key, value) => {
      if (typeof key === 'string' && key.includes('__ann_')) {
        globalThis.__annPuts = (globalThis.__annPuts ?? 0) + 1;
      }
      return actual.set(key, value);
    },
    del: (key) => {
      if (globalThis.__failDel && typeof key === 'string' && key.includes(globalThis.__failDel)) {
        throw new Error('simulated delete failure');
      }
      return actual.del(key);
    },
  };
});

import {
  initStorage, createDataset, switchDataset, getCurrentDatasetId,
  setNotes, getNotes, flushAllWeekDocs, deleteWeekData, setExtraWeeks,
  setAnnotations, getAnnotations, createEvent, deleteEvent, getEvents,
  scheduleEventGridSave, getEventGrid, formatDatabase, exportDatabase, importDatabase,
} from './storage';

const DS = 'sb_ds_nifty-50_2026__';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('round 10 async guards', () => {
  beforeEach(async () => {
    await clear();
    window.localStorage.clear();
    globalThis.__failDel = null;
    globalThis.__annPuts = 0;
    await initStorage();
  });

  it('HIGH4: a week-save timer firing after a switch writes the OLD dataset, never deletes the new one', async () => {
    const other = await createDataset('Bank Nifty', 2026);
    // Same week id with a doc in the other dataset.
    await set(`sb_ds_${other.id}__wk_week-x`, { v: 1, days: { Monday: { notes: '<p>other</p>' } } });
    setNotes('week-x', 'Monday', '<p>mine</p>');
    // Switch before the 500ms debounce fires (flush inside switch
    // writes the snapshot under the old prefix).
    await switchDataset(other.id);
    await sleep(700);
    expect((await get(`${DS}wk_week-x`))?.days?.Monday?.notes).toBe('<p>mine</p>');
    expect((await get(`sb_ds_${other.id}__wk_week-x`))?.days?.Monday?.notes).toBe('<p>other</p>');
    expect(getNotes('week-x', 'Monday')).toBe('<p>other</p>');
  });

  it('HIGH3: overlapping switches land on the last requested dataset', async () => {
    const a = await createDataset('Bank Nifty', 2026);
    const b = await createDataset('Sensex', 2026);
    await Promise.all([switchDataset(a.id), switchDataset(b.id), switchDataset(a.id)]);
    expect(getCurrentDatasetId()).toBe(a.id);
  });

  it('HIGH6: deleteWeekData dead marker is dataset-scoped; rollback restores annotations', async () => {
    const other = await createDataset('Bank Nifty', 2026);
    setNotes('week-y', 'Monday', '<p>keep</p>');
    await setAnnotations('week-y', 'Monday', [{ id: 'm1', type: 'line', x: 1, y: 2 }]);
    await flushAllWeekDocs();
    await sleep(400); // ann coalesce lands
    expect(await get(`${DS}ann_week-y_Monday`)).toHaveLength(1);
    // Fail the ann delete midway: whole week must roll back.
    globalThis.__failDel = '__ann_week-y';
    await expect(deleteWeekData('week-y')).rejects.toThrow();
    globalThis.__failDel = null;
    expect(await get(`${DS}ann_week-y_Monday`)).toHaveLength(1);
    expect(getAnnotations('week-y', 'Monday')).toHaveLength(1);
    expect(getNotes('week-y', 'Monday')).toBe('<p>keep</p>');
    // Saves work again after rollback.
    setNotes('week-y', 'Monday', '<p>keep2</p>');
    await flushAllWeekDocs();
    expect((await get(`${DS}wk_week-y`))?.days?.Monday?.notes).toBe('<p>keep2</p>');
    // Delete for real, then same week id in the OTHER dataset saves.
    await deleteWeekData('week-y');
    await switchDataset(other.id);
    setNotes('week-y', 'Monday', '<p>other dataset</p>');
    await flushAllWeekDocs();
    expect((await get(`sb_ds_${other.id}__wk_week-y`))?.days?.Monday?.notes).toBe('<p>other dataset</p>');
  });

  it('HIGH8: corrupt stash cannot delete the registry or resurrect a deleted dataset', async () => {
    await set('sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]);
    window.localStorage.setItem('sb_pending_week_saves', JSON.stringify({
      v: 2,
      entries: {
        sb_datasets: { value: null, seq: 9 },
        'sb_ds_ghost_2020__wk_week-z': { value: { v: 1, days: {} }, seq: 9 },
        [`${DS}wk_week-z`]: { value: { v: 1, days: { Monday: { notes: '<p>ok</p>' } } }, seq: 1 },
        [`${DS}wk_bad`]: { value: 'not-a-doc', seq: 1 },
      },
    }));
    await initStorage();
    expect(await get('sb_datasets')).toHaveLength(1);
    expect(await get('sb_ds_ghost_2020__wk_week-z')).toBeUndefined();
    expect((await get(`${DS}wk_week-z`))?.days?.Monday?.notes).toBe('<p>ok</p>');
    expect(await get(`${DS}wk_bad`)).toBeUndefined();
  });

  it('HIGH8: stash merges — an unreplayed entry survives a later stash write', async () => {
    window.localStorage.setItem('sb_pending_week_saves', JSON.stringify({
      v: 2,
      entries: { [`${DS}wk_other-week`]: { value: { v: 1, days: {} }, seq: 3 } },
    }));
    setNotes('week-m', 'Monday', '<p>pending</p>');
    window.dispatchEvent(new window.Event('beforeunload'));
    const stash = JSON.parse(window.localStorage.getItem('sb_pending_week_saves'));
    expect(stash.entries[`${DS}wk_other-week`]).toBeTruthy();
    expect(stash.entries[`${DS}wk_week-m`]?.value?.days?.Monday?.notes).toBe('<p>pending</p>');
  });

  it('annotation writes coalesce and stash on unload', async () => {
    for (let i = 0; i < 10; i++) {
      setAnnotations('week-a', 'Monday', [{ id: 'm', type: 'comment', text: `t${i}` }]);
    }
    window.dispatchEvent(new window.Event('beforeunload'));
    const stash = JSON.parse(window.localStorage.getItem('sb_pending_ann_saves'));
    expect(stash.entries[`${DS}ann_week-a_Monday`]?.value?.[0]?.text).toBe('t9');
    await sleep(500);
    expect(globalThis.__annPuts).toBe(1); // one write for 10 edits
    expect((await get(`${DS}ann_week-a_Monday`))?.[0]?.text).toBe('t9');
  });

  it('event schedule after delete does not resurrect the grid', async () => {
    const ev = await createEvent('E', 'Nifty 50');
    const g = await getEventGrid(ev.id);
    await deleteEvent(ev.id);
    scheduleEventGridSave(ev.id, g);
    await sleep(700);
    expect(await get(`sb_ev_${ev.id}`)).toBeUndefined();
    expect(getEvents()).toHaveLength(0);
  });

  it('HIGH7: format clears before wipe — a save scheduled during format cannot resurrect', async () => {
    setNotes('week-f', 'Monday', '<p>before</p>');
    await flushAllWeekDocs();
    const formatting = formatDatabase();
    setNotes('week-f', 'Monday', '<p>during</p>');
    await formatting;
    await sleep(700);
    const remaining = (await keys()).filter((k) => typeof k === 'string' && k.startsWith(DS));
    expect(remaining.filter((k) => k.includes('wk_week-f'))).toHaveLength(0);
    // And the dataset is usable afterwards.
    setNotes('week-f', 'Monday', '<p>after</p>');
    await flushAllWeekDocs();
    expect((await get(`${DS}wk_week-f`))?.days?.Monday?.notes).toBe('<p>after</p>');
  });

  it('export flushes coalesced annotations into the backup', async () => {
    setAnnotations('week-e', 'Tuesday', [{ id: 'm', type: 'line', x: 1, y: 1 }]);
    const backup = await exportDatabase();
    expect(backup).toContain('ann_week-e_Tuesday');
  });

  it('recreated week id saves again after delete', async () => {
    setNotes('week-r', 'Monday', '<p>one</p>');
    await flushAllWeekDocs();
    await deleteWeekData('week-r');
    await setExtraWeeks([{ id: 'week-r', weekStart: '', weekEnd: '', days: [] }]);
    setNotes('week-r', 'Monday', '<p>two</p>');
    await flushAllWeekDocs();
    expect((await get(`${DS}wk_week-r`))?.days?.Monday?.notes).toBe('<p>two</p>');
  });
});

describe('round 10 urgent: legacy stored image shapes export clean', () => {
  const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const pngBytes = () => Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0));
  const shapes = () => {
    const b = pngBytes();
    return {
      ArrayBuffer: b.buffer.slice(0),
      Uint8Array: b,
      'Uint8Array view with offset': (() => { const big = new Uint8Array(b.length + 4); big.set(b, 4); return big.subarray(4); })(),
      Int16Array: new Int16Array(b.buffer.slice(0)),
      DataView: new DataView(b.buffer.slice(0)),
      'number array': [...b],
      'array-like object': { ...Object.fromEntries([...b].entries()), length: b.length },
      'bare base64': PNG_B64,
      'bare base64 url-safe with whitespace': PNG_B64.replace(/\+/g, '-').replace(/\//g, '_').replace(/(.{16})/g, '$1\n'),
      'Node Buffer JSON': { type: 'Buffer', data: [...b] },
      'wrapped {data, type}': { data: PNG_B64, type: 'image/png' },
      'wrapped {base64, mime}': { base64: PNG_B64, mime: 'image/png' },
      'wrapped {bytes}': { bytes: b },
      'wrapped {src: data-url}': { src: `data:image/png;base64,${PNG_B64}` },
      'nested wrapper': { content: { data: [...b] } },
    };
  };
  for (const [name, value] of Object.entries(shapes())) {
    it(`exports + re-imports byte-for-byte: ${name}`, async () => {
      const key = `${DS}img_week-custom-1788068596561_Monday`;
      await set(key, value);
      const json = await exportDatabase();
      const entry = JSON.parse(json).find(([k]) => k === key);
      expect(entry[1]).toBe(`data:image/png;base64,${PNG_B64}`);
      await expect(importDatabase(json)).resolves.toBeTruthy();
      // Restored bytes proof via parseBackup (fake-idb cannot clone
      // jsdom Blobs, so a second export is not meaningful here).
      const { parseBackup } = await import('./backupParse.js');
      const out = await parseBackup(json, {
        currentDataset: { id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 },
        datasets: [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }],
        defaultDatasetId: 'nifty-50_2026',
      });
      expect([...new Uint8Array(await out.imageBlobs.get(key).arrayBuffer())]).toEqual([...pngBytes()]);
    });
  }
  it('raw SVG text and wrapped SVG export clean', async () => {
    await del(`${DS}img_week-custom-1788068596561_Monday`); // fake-idb Blob residue
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"></svg>';
    await set(`${DS}img_w-svg_Monday`, svg);
    await set(`${DS}img_w-svg_Tuesday`, { data: svg, type: 'image/svg+xml' });
    const json = await exportDatabase();
    expect(json).toContain('data:image/svg+xml;base64,');
    await expect(importDatabase(json)).resolves.toBeTruthy();
  });
  it('garbage shapes preserved exactly, never blocking export', async () => {
    await del(`${DS}img_week-custom-1788068596561_Monday`); // fake-idb Blob residue
    await set(`${DS}img_w-bad_Monday`, { data: 'aGVsbG8gd29ybGQ=' }); // "hello world"
    let json = await exportDatabase();
    expect(json).toContain('aGVsbG8gd29ybGQ=');
    await expect(importDatabase(json)).resolves.toBeTruthy();
    await set(`${DS}img_w-bad_Monday`, { nope: 42 });
    json = await exportDatabase();
    expect(json).toContain('rawValues');
    await expect(importDatabase(json)).resolves.toBeTruthy();
  });
  it('import accepts bare-base64 / byte-array image entries', async () => {
    await del(`${DS}img_week-custom-1788068596561_Monday`); // fake-idb Blob residue
    const json = JSON.stringify([
      ['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]],
      ['sb_current_dataset', 'nifty-50_2026'],
      [`${DS}img_w-imp_Monday`, PNG_B64],
      [`${DS}img_w-imp_Tuesday`, [...pngBytes()]],
    ]);
    await expect(importDatabase(json)).resolves.toBeTruthy();
    expect(await get(`${DS}img_w-imp_Monday`)).toBeTruthy();
    expect(await get(`${DS}img_w-imp_Tuesday`)).toBeTruthy();
  });
});
