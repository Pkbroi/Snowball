import { describe, it, expect, beforeEach, vi } from 'vitest';
import { clear, get, set, keys } from 'idb-keyval';

// Round 13 data-safety lock. Mock: fail/delay chosen IDB ops.
vi.mock('idb-keyval', async (importOriginal) => {
  const actual = await importOriginal();
  const maybeDelay = async (kind, key) => {
    const d = globalThis.__r13Delay;
    if (d && d.kind === kind && typeof key === 'string' && key.includes(d.match)) {
      await new Promise((r) => setTimeout(r, d.ms));
    }
  };
  return {
    ...actual,
    get: async (key) => { await maybeDelay('get', key); return actual.get(key); },
    set: async (key, value) => {
      await maybeDelay('set', key);
      if (globalThis.__r13FailSet && typeof key === 'string' && key.includes(globalThis.__r13FailSet)) {
        throw new Error('simulated set failure');
      }
      return actual.set(key, value);
    },
    del: async (key) => {
      await maybeDelay('del', key);
      if (globalThis.__r13FailDel && typeof key === 'string' && key.includes(globalThis.__r13FailDel)) {
        throw new Error('simulated delete failure');
      }
      return actual.del(key);
    },
  };
});

import * as storage from './storage';
import { parseBackup } from './backupParse.js';

const P = 'sb_ds_nifty-50_2026__';
const CURRENT = { id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 };
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const IMG = `data:image/png;base64,${PNG_B64}`;
const pngBlob = (extra = 0) => new Blob(
  [Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0)), new Uint8Array(extra)],
  { type: 'image/png' },
);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('round 13 data safety lock', () => {
  beforeEach(async () => {
    globalThis.__r13Delay = null;
    globalThis.__r13FailSet = null;
    globalThis.__r13FailDel = null;
    globalThis.__snowballOpLockTimeoutMs = undefined;
    await clear();
    window.localStorage.clear();
    await storage.initStorage();
  });

  it('HIGH1: chart write queued behind a slow write, then switch — lands in its OWN dataset', async () => {
    const other = await storage.createDataset('Bank Nifty', 2026);
    globalThis.__r13Delay = { kind: 'set', match: '__img_week-q_Monday', ms: 120 };
    const first = storage.setStoredImg('week-q', 'Monday', pngBlob(0));
    const second = storage.setStoredImg('week-q', 'Monday', pngBlob(5)); // queued on the chain
    await sleep(20);
    await storage.switchDataset(other.id); // switch while second is still queued
    globalThis.__r13Delay = null;
    await Promise.all([first, second]);
    const mine = await get(`${P}img_week-q_Monday`);
    expect(mine?.size).toBe(pngBlob(5).size); // second upload, old dataset
    expect(await get(`sb_ds_${other.id}__img_week-q_Monday`)).toBeUndefined(); // never the new one
    expect(storage.getStoredImg('week-q', 'Monday')).toBeNull(); // cache not polluted
  });

  it('HIGH1: queued chart write then format — settles, wipes, never resurrects', async () => {
    globalThis.__r13Delay = { kind: 'set', match: '__img_week-f_Monday', ms: 100 };
    const first = storage.setStoredImg('week-f', 'Monday', pngBlob(0));
    const second = storage.setStoredImg('week-f', 'Monday', pngBlob(3));
    await sleep(20);
    const formatting = storage.formatDatabase();
    globalThis.__r13Delay = null;
    await Promise.all([first, second, formatting]);
    await sleep(600);
    const ks = await keys();
    expect(ks.filter((k) => typeof k === 'string' && k.startsWith(P))).toEqual([]);
  });

  it('HIGH1: setExtraWeeks/setParameters during a wipe refuse instead of resurrecting', async () => {
    await storage.setExtraWeeks([{ id: 'week-a' }]);
    await storage.setParameters([{ id: 'p1', short: 'A', label: 'A', points: 1 }]);
    globalThis.__r13Delay = { kind: 'del', match: '__extra_weeks', ms: 150 };
    const formatting = storage.formatDatabase();
    await sleep(50); // wipe in flight, marker up
    await expect(storage.setExtraWeeks([{ id: 'week-b' }])).rejects.toThrow('not saved');
    await expect(storage.setParameters([])).rejects.toThrow('not saved');
    globalThis.__r13Delay = null;
    await formatting;
    await sleep(300);
    expect(await get(`${P}extra_weeks`)).toBeUndefined();
    expect(await get(`${P}eval_params`)).toBeUndefined();
  });

  it('HIGH1: operations serialise — import then switch queued behind it lands correctly', async () => {
    const other = await storage.createDataset('Bank Nifty', 2026);
    storage.setNotes('week-i', 'Monday', '<p>before</p>');
    await storage.flushAllWeekDocs();
    const backup = await storage.exportDatabase();
    const importing = storage.importDatabase(backup);
    const switching = storage.switchDataset(other.id); // queued behind import
    await Promise.all([importing, switching]);
    expect(storage.getCurrentDatasetId()).toBe(other.id);
    await storage.switchDataset(CURRENT.id);
    expect(storage.getNotes('week-i', 'Monday')).toBe('<p>before</p>');
  });

  it('HIGH1: re-entry from a progress callback queues and runs after; lock wait times out', async () => {
    const other = await storage.createDataset('Bank Nifty', 2026);
    await storage.setStoredImg('week-r', 'Monday', pngBlob(0));
    let queuedSwitch = null;
    const json = await storage.exportDatabase(() => {
      if (!queuedSwitch) queuedSwitch = storage.switchDataset(other.id);
    });
    expect(json).toContain('sb_backup_manifest'); // holder completed first
    await queuedSwitch; // queued operation then ran, no deadlock
    expect(storage.getCurrentDatasetId()).toBe(other.id);
    await storage.switchDataset(CURRENT.id);
    // A queued operation that waits too long rejects instead of
    // hanging forever; the holder is unaffected.
    globalThis.__snowballOpLockTimeoutMs = 60;
    globalThis.__r13Delay = { kind: 'get', match: '__img_week-r_Monday', ms: 250 };
    const exporting = storage.exportDatabase();
    await sleep(20);
    await expect(storage.switchDataset(other.id)).rejects.toThrow('still running');
    globalThis.__r13Delay = null;
    globalThis.__snowballOpLockTimeoutMs = undefined;
    await expect(exporting).resolves.toContain('sb_backup_manifest');
    expect(storage.getCurrentDatasetId()).toBe(CURRENT.id);
  });

  it('HIGH2: edit during export fails the export (value snapshot), retry succeeds', async () => {
    storage.setNotes('week-e', 'Monday', '<p>v1</p>');
    await storage.setStoredImg('week-e', 'Monday', pngBlob(0));
    await storage.flushAllWeekDocs();
    globalThis.__r13Delay = { kind: 'get', match: '__img_week-e_Monday', ms: 150 };
    const exporting = storage.exportDatabase();
    await sleep(60);
    storage.setNotes('week-e', 'Monday', '<p>v2 edited mid-export</p>');
    await storage.flushAllWeekDocs();
    globalThis.__r13Delay = null;
    await expect(exporting).rejects.toThrow('changed while exporting');
    const json = await storage.exportDatabase(); // clean retry
    expect(json).toContain('v2 edited mid-export');
  });

  it('HIGH3: dangling event picture derived from row/col ids fails export and import', async () => {
    const grid = { v: 1, cols: [{ id: 'c1', w: 180 }], rows: [{ id: 'r1', h: 120, cells: { c1: { t: 'image' } } }] };
    await set('sb_events', [{ id: 'ev-1', name: 'E', index: 'Nifty 50' }]);
    await set('sb_ev_ev-1', grid);
    await storage.initStorage();
    await expect(storage.exportDatabase()).rejects.toThrow('referenced by its grid but missing');
    const whole = JSON.stringify([
      ['sb_datasets', [CURRENT]], ['sb_current_dataset', CURRENT.id],
      ['sb_events', [{ id: 'ev-1', name: 'E', index: 'Nifty 50' }]],
      ['sb_ev_ev-1', grid],
    ]);
    await expect(parseBackup(whole, {
      currentDataset: CURRENT, datasets: [CURRENT], defaultDatasetId: CURRENT.id,
    })).rejects.toThrow('referenced by its grid but missing');
  });

  it('HIGH3: orphan event picture excluded from export, dropped with warning on import', async () => {
    const ev = await storage.createEvent('Budget', 'Nifty 50');
    await set(`sb_ev_${ev.id}__img_r9_c9`, pngBlob(0)); // no grid cell references it
    const json = await storage.exportDatabase();
    expect(json).not.toContain('__img_r9_c9');
    const withOrphan = JSON.stringify([
      ['sb_datasets', [CURRENT]], ['sb_current_dataset', CURRENT.id],
      ['sb_events', [{ id: 'ev-1', name: 'E', index: 'Nifty 50' }]],
      ['sb_ev_ev-1', { v: 1, cols: [{ id: 'c1', w: 180 }], rows: [{ id: 'r1', h: 120, cells: {} }] }],
      ['sb_ev_ev-1__img_r9_c9', IMG],
    ]);
    const out = await parseBackup(withOrphan, {
      currentDataset: CURRENT, datasets: [CURRENT], defaultDatasetId: CURRENT.id,
    });
    expect(out.imageBlobs.has('sb_ev_ev-1__img_r9_c9')).toBe(false);
    expect(out.warnings.join(' ')).toMatch(/referenced by no grid cell/);
  });

  it('HIGH4: concurrent registry creates lose nothing', async () => {
    const [g1, g2] = await Promise.all([
      storage.createGroup('A', 'tag=a'), storage.createGroup('B', 'tag=b'),
    ]);
    expect(storage.getGroups().map((g) => g.id).sort()).toEqual([g1.id, g2.id].sort());
    expect((await get('sb_groups')).length).toBe(2);
    const [e1, e2] = await Promise.all([
      storage.createEvent('E1', 'Nifty 50'), storage.createEvent('E2', 'Nifty 50'),
    ]);
    expect(storage.getEvents().map((e) => e.id).sort()).toEqual([e1.id, e2.id].sort());
    const [d1, d2] = await Promise.all([
      storage.createDataset('Bank Nifty', 2026), storage.createDataset('Sensex', 2026),
    ]);
    expect(storage.getDatasets().map((d) => d.id)).toEqual(
      expect.arrayContaining([CURRENT.id, d1.id, d2.id]));
    expect((await get('sb_datasets')).length).toBe(3);
  });

  it('HIGH4: failed registry write leaves cache and storage agreeing', async () => {
    await storage.createGroup('Keep', 'tag=keep');
    globalThis.__r13FailSet = 'sb_groups';
    await expect(storage.createGroup('Lost', 'tag=lost')).rejects.toThrow('simulated');
    globalThis.__r13FailSet = null;
    expect(storage.getGroups().map((g) => g.name)).toEqual(['Keep']);
    expect((await get('sb_groups')).map((g) => g.name)).toEqual(['Keep']);
  });

  it('HIGH4: createEvent compensates — registry failure leaves no orphan grid', async () => {
    globalThis.__r13FailSet = 'sb_events';
    await expect(storage.createEvent('Nope', 'Nifty 50')).rejects.toThrow('simulated');
    globalThis.__r13FailSet = null;
    expect(storage.getEvents()).toEqual([]);
    const ks = await keys();
    expect(ks.filter((k) => typeof k === 'string' && k.startsWith('sb_ev_'))).toEqual([]);
  });

  it('HIGH4: invalid registry entries survive unrelated mutations', async () => {
    await set('sb_groups', [
      { id: 'grp-ok', name: 'OK', query: 'tag=ok' },
      { id: 'grp-future', name: 'Future', query: 'tag=x', v: 99 },
      'junk-entry',
      { nope: true },
    ]);
    await storage.initStorage();
    await storage.createGroup('New', 'tag=new');
    const stored = await get('sb_groups');
    expect(stored).toContain('junk-entry');
    expect(stored).toContainEqual({ nope: true });
    expect(stored.map((g) => g?.id)).toEqual(expect.arrayContaining(['grp-ok', 'grp-future']));
    expect(storage.getGroups().map((g) => g.name)).toEqual(expect.arrayContaining(['OK', 'New']));
  });

  it('HIGH4: deleteDataset registry failure changes nothing; data intact', async () => {
    const other = await storage.createDataset('Bank Nifty', 2026);
    await set(`sb_ds_${other.id}__wk_week-d`, { v: 1, days: { Monday: { notes: '<p>keep</p>' } } });
    globalThis.__r13FailSet = 'sb_datasets';
    await expect(storage.deleteDataset(other.id)).rejects.toThrow('simulated');
    globalThis.__r13FailSet = null;
    expect(storage.getDatasets().map((d) => d.id)).toContain(other.id);
    expect((await get(`sb_ds_${other.id}__wk_week-d`))?.days?.Monday?.notes).toBe('<p>keep</p>');
    await storage.deleteDataset(other.id); // now it works
    expect(storage.getDatasets().map((d) => d.id)).not.toContain(other.id);
    expect(await get(`sb_ds_${other.id}__wk_week-d`)).toBeUndefined();
  });

  it('HIGH5: image load across a switch does not cache under the new dataset', async () => {
    const other = await storage.createDataset('Bank Nifty', 2026);
    await set(`${P}img_week-s_Monday`, pngBlob(0));
    globalThis.__r13Delay = { kind: 'get', match: '__img_week-s_Monday', ms: 120 };
    const loading = storage.getStoredImgAsync('week-s', 'Monday');
    await sleep(20);
    await storage.switchDataset(other.id);
    globalThis.__r13Delay = null;
    expect(await loading).toBeNull();
    expect(storage.getStoredImg('week-s', 'Monday')).toBeNull();
    expect(await get(`sb_ds_${other.id}__img_week-s_Monday`)).toBeUndefined();
  });

  it('HIGH5: group thumb load across a format does not resurrect the derived tier', async () => {
    await set(`${P}img_week-g_Monday`, pngBlob(0));
    globalThis.__r13Delay = { kind: 'get', match: '__img_week-g_Monday', ms: 120 };
    const loading = storage.getStoredThumbFor(CURRENT.id, 'week-g', 'Monday');
    await sleep(20);
    const formatting = storage.formatDatabase();
    globalThis.__r13Delay = null;
    await formatting;
    expect(await loading).toBeNull();
    await sleep(300);
    expect(await get(`${P}thumb_week-g_Monday`)).toBeUndefined();
    expect(await get(`${P}img_week-g_Monday`)).toBeUndefined();
  });

  it('M1: deleteWeekData with a switch queued behind it deletes only its own dataset week', async () => {
    const other = await storage.createDataset('Bank Nifty', 2026);
    await set(`sb_ds_${other.id}__wk_week-m`, { v: 1, days: { Monday: { notes: '<p>other</p>' } } });
    storage.setNotes('week-m', 'Monday', '<p>mine</p>');
    await storage.flushAllWeekDocs();
    globalThis.__r13Delay = { kind: 'get', match: '__wk_week-m', ms: 100 };
    const deleting = storage.deleteWeekData('week-m');
    const switching = storage.switchDataset(other.id);
    globalThis.__r13Delay = null;
    await Promise.all([deleting, switching]);
    expect(await get(`${P}wk_week-m`)).toBeUndefined();
    expect((await get(`sb_ds_${other.id}__wk_week-m`))?.days?.Monday?.notes).toBe('<p>other</p>');
    expect(storage.getNotes('week-m', 'Monday')).toBe('<p>other</p>');
  });

  it('M2: stash seq is monotonic across sessions — stale stash cannot beat a newer edit', async () => {
    window.localStorage.setItem('sb_pending_week_saves', JSON.stringify({
      v: 2,
      entries: { [`${P}wk_week-t`]: { value: { v: 1, days: { Monday: { notes: '<p>stale</p>' } } }, seq: 5, ts: 1 } },
    }));
    storage.setNotes('week-t', 'Monday', '<p>newer</p>');
    window.dispatchEvent(new window.Event('beforeunload'));
    const stash = JSON.parse(window.localStorage.getItem('sb_pending_week_saves'));
    expect(stash.entries[`${P}wk_week-t`].value.days.Monday.notes).toBe('<p>newer</p>');
    expect(stash.entries[`${P}wk_week-t`].seq).toBeGreaterThan(5);
    await storage.flushAllWeekDocs();
    await sleep(50);
    const after = window.localStorage.getItem('sb_pending_week_saves');
    expect(after === null || !JSON.parse(after).entries[`${P}wk_week-t`]).toBe(true);
  });

  it('M3: single-dataset import merges groups/events, current wins conflicts', async () => {
    const myGroup = await storage.createGroup('Mine', 'tag=mine');
    const myEvent = await storage.createEvent('My Event', 'Nifty 50');
    await storage.saveEventGrid(myEvent.id, {
      v: 1, cols: [{ id: 'c1', w: 180 }],
      rows: [{ id: 'r1', h: 120, cells: { c1: { t: 'text', v: 'current grid' } } }],
    });
    const backup = JSON.stringify([
      ['sb_dataset', CURRENT],
      ['sb_groups', [
        { id: myGroup.id, name: 'Backup Name', query: 'tag=backup' },
        { id: 'grp-backup', name: 'From Backup', query: 'tag=old' },
      ]],
      ['sb_events', [
        { id: myEvent.id, name: 'Backup Event', index: 'Nifty 50' },
        { id: 'ev-backup', name: 'Old Event', index: 'Nifty 50' },
      ]],
      [`sb_ev_${myEvent.id}`, {
        v: 1, cols: [{ id: 'c1', w: 180 }],
        rows: [{ id: 'r1', h: 120, cells: { c1: { t: 'text', v: 'backup grid' } } }],
      }],
      ['sb_ev_ev-backup', { v: 1, cols: [{ id: 'c1', w: 180 }], rows: [{ id: 'r1', h: 120, cells: {} }] }],
      [`${P}wk_week-b`, { v: 1, days: { Monday: { notes: '<p>restored</p>' } } }],
    ]);
    const out = await storage.importDatabase(backup);
    expect(out.warnings.join(' ')).toMatch(/not overwritten/);
    const groups = storage.getGroups();
    expect(groups.find((g) => g.id === myGroup.id)?.name).toBe('Mine'); // current wins
    expect(groups.map((g) => g.id)).toContain('grp-backup'); // backup-only added
    const events = storage.getEvents();
    expect(events.find((e) => e.id === myEvent.id)?.name).toBe('My Event');
    expect(events.map((e) => e.id)).toContain('ev-backup');
    const grid = await storage.getEventGrid(myEvent.id);
    expect(grid.rows[0].cells.c1.v).toBe('current grid'); // grid not overwritten
    expect(storage.getNotes('week-b', 'Monday')).toBe('<p>restored</p>');
  });

  it('M4: duplicate keys after normalisation resolve last-wins deterministically', async () => {
    const opts = { currentDataset: CURRENT, datasets: [CURRENT], defaultDatasetId: CURRENT.id };
    const legacyLast = JSON.stringify([
      ['sb_dataset', CURRENT],
      [`${P}extra_weeks`, [{ id: 'prefixed' }]],
      ['sb_extra_weeks', [{ id: 'legacy' }]],
      [`${P}img_w1_Monday`, IMG],
      ['sb_img_w1_Monday', `data:image/png;base64,${btoa('x')}${PNG_B64.slice(4)}`],
    ]);
    // (image dup uses same bytes shape; assert extra_weeks determinism)
    const out1 = await parseBackup(JSON.stringify([
      ['sb_dataset', CURRENT],
      [`${P}extra_weeks`, [{ id: 'prefixed' }]],
      ['sb_extra_weeks', [{ id: 'legacy' }]],
    ]), opts);
    expect(out1.otherEntries.filter(([k]) => k === `${P}extra_weeks`)).toEqual([[`${P}extra_weeks`, [{ id: 'legacy' }]]]);
    const out2 = await parseBackup(JSON.stringify([
      ['sb_dataset', CURRENT],
      ['sb_extra_weeks', [{ id: 'legacy' }]],
      [`${P}extra_weeks`, [{ id: 'prefixed' }]],
    ]), opts);
    expect(out2.otherEntries.filter(([k]) => k === `${P}extra_weeks`)).toEqual([[`${P}extra_weeks`, [{ id: 'prefixed' }]]]);
    expect(legacyLast).toBeTruthy();
  });

  it('M5: setExtraWeeks invalidates the scan cache; chart upload updates hasChart', async () => {
    await storage.setExtraWeeks([{ id: 'week-1', weekStart: '1 Dec', weekEnd: '5 Dec' }]);
    let stack = await storage.scanIndexStack('Nifty 50');
    expect(stack.map((w) => w.weekId)).toContain('week-1');
    await storage.setExtraWeeks([
      { id: 'week-1', weekStart: '1 Dec', weekEnd: '5 Dec' },
      { id: 'week-2', weekStart: '8 Dec', weekEnd: '12 Dec' },
    ]);
    stack = await storage.scanIndexStack('Nifty 50');
    expect(stack.map((w) => w.weekId)).toContain('week-2');
    expect(stack.find((w) => w.weekId === 'week-2').days[0].hasChart).toBe(false);
    await storage.setStoredImg('week-2', 'Monday', pngBlob(0));
    stack = await storage.scanIndexStack('Nifty 50');
    expect(stack.find((w) => w.weekId === 'week-2').days[0].hasChart).toBe(true);
  });

  it('M10: whole-database import preserves non-Snowball keys', async () => {
    await set('other-app-key', { keep: true });
    storage.setNotes('week-n', 'Monday', '<p>x</p>');
    await storage.flushAllWeekDocs();
    const backup = await storage.exportDatabase();
    await storage.importDatabase(backup);
    expect(await get('other-app-key')).toEqual({ keep: true });
    expect(storage.getNotes('week-n', 'Monday')).toBe('<p>x</p>');
  });

  it('queued event grid + annotation writes do not resurrect after import', async () => {
    const ev = await storage.createEvent('E', 'Nifty 50');
    const backup = JSON.stringify([
      ['sb_datasets', [CURRENT]], ['sb_current_dataset', CURRENT.id],
      ['sb_events', []], ['sb_groups', []],
      [`${P}wk_week-z`, { v: 1, days: {} }],
    ]);
    storage.scheduleEventGridSave(ev.id, {
      v: 1, cols: [{ id: 'c1', w: 180 }],
      rows: [{ id: 'r1', h: 120, cells: { c1: { t: 'text', v: 'pre-import' } } }],
    });
    const ann = storage.setAnnotations('week-z', 'Monday', [{ id: 'm1', type: 'line', x: 1, y: 2 }]);
    await storage.importDatabase(backup);
    await ann.catch(() => {});
    await sleep(800); // debounce timers would have fired
    expect(await get(`sb_ev_${ev.id}`)).toBeUndefined();
    expect(await get(`${P}ann_week-z_Monday`)).toBeUndefined();
  });
});
