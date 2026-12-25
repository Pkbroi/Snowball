import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { clear, get, set, del, keys } from 'idb-keyval';

// Round 8, area A (data layer): HIGH2, MED5-MED10, MED12, LOW34/36/38.
// Failure injection via globalThis predicates, like
// storage-weekdoc-failure.test.js: a predicate returning true makes
// that IndexedDB operation throw; __r8DeferGet stalls one get.
vi.mock('idb-keyval', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    set: (key, value) => {
      if (globalThis.__r8FailSet?.(key)) throw new Error('simulated IndexedDB set failure');
      return actual.set(key, value);
    },
    del: (key) => {
      if (globalThis.__r8FailDel?.(key)) throw new Error('simulated IndexedDB del failure');
      return actual.del(key);
    },
    get: (key) => {
      if (globalThis.__r8DeferGet?.(key)) {
        globalThis.__r8DeferGet = null; // one-shot
        // Capture the value now, deliver it only on release: a read
        // that started before a replace but lands after it.
        return actual.get(key).then((v) => new Promise((resolve) => {
          globalThis.__r8ReleaseGet = () => resolve(v);
        }));
      }
      return actual.get(key);
    },
  };
});

import * as storage from './storage';
import { parseBackup } from './backupParse.js';
import { parseSearchQuery } from './searchQuery.js';

const P = 'sb_ds_nifty-50_2026__';
// Header dims 2000x1000 (round 20 A-M2: a 1x1 chart fits every
// tier and stores no thumb/medium; tier tests need a big chart).
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAB9AAAAPoCAYAAACGXmWqAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const pngFile = () => new File(
  [Uint8Array.from(atob(PNG.split(',')[1]), (c) => c.charCodeAt(0))],
  'chart.png', { type: 'image/png' },
);
const CURRENT = { id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 };
const OPTS = { currentDataset: CURRENT, datasets: [CURRENT], defaultDatasetId: CURRENT.id };

describe('Round 8 data layer', () => {
  beforeEach(async () => {
    globalThis.__r8FailSet = null;
    globalThis.__r8FailDel = null;
    globalThis.__r8DeferGet = null;
    window.localStorage.clear();
    await clear();
    await storage.initStorage();
  });

  afterEach(async () => {
    globalThis.__r8FailSet = null;
    globalThis.__r8FailDel = null;
    globalThis.__r8DeferGet = null;
    // Recover any failed-save state a test left behind so the next
    // test starts clean (module state survives clear()).
    await storage.flushAllWeekDocs().catch(() => {});
    await storage.flushPendingEventGrids().catch(() => {});
  });

  it('HIGH2: chart replace deletes the stored thumb+medium before regenerating', async () => {
    // Old tiers as legacy strings so they are readable back in jsdom.
    await set(`${P}img_w1_Monday`, PNG);
    await set(`${P}thumb_w1_Monday`, 'OLD-THUMB');
    await set(`${P}med_w1_Monday`, 'OLD-MEDIUM');
    await storage.setStoredImg('w1', 'Monday', pngFile());
    // Medium === original in jsdom, so no new medium is stored: the
    // old one must be GONE, not left showing the previous chart.
    expect(await get(`${P}med_w1_Monday`)).toBeUndefined();
    // Thumb was regenerated (jsdom derivative = source Blob, which
    // fake-indexeddb clones to a plain object) — never the old value.
    expect(await get(`${P}thumb_w1_Monday`)).not.toBe('OLD-THUMB');
    expect(storage.hasStoredThumb('w1', 'Monday')).toBe(true);
  });

  it('MED5: export detects a failed annotation write, then succeeds after a good one', async () => {
    globalThis.__r8FailSet = (k) => typeof k === 'string' && k.includes('__ann_');
    await expect(storage.setAnnotations('w1', 'Monday', [{ id: 'a1', type: 'line', x: 1, y: 2 }]))
      .rejects.toThrow('simulated');
    globalThis.__r8FailSet = null;
    // The retained chain rejection must fail the export (dead code before).
    await expect(storage.exportDatabase()).rejects.toThrow('marks or event pictures');
    // A later successful write for the same day replaces the record.
    await storage.setAnnotations('w1', 'Monday', [{ id: 'a1', type: 'line', x: 1, y: 2 }]);
    await expect(storage.exportDatabase()).resolves.toContain('__ann_w1_Monday');
  });

  it('MED5: export detects a failed event-picture write', async () => {
    const ev = await storage.createEvent('Budget', 'Nifty 50');
    globalThis.__r8FailSet = (k) => typeof k === 'string' && k.includes('__img_');
    await expect(storage.setEventCellImage(ev.id, 'r1', 'c1', pngFile())).rejects.toThrow('simulated');
    globalThis.__r8FailSet = null;
    await expect(storage.exportDatabase()).rejects.toThrow('marks or event pictures');
    await storage.setEventCellImage(ev.id, 'r1', 'c1', pngFile());
    // (jsdom fake-indexeddb clones the stored Blob to a plain object,
    // so remove the picture before exporting — the successful chain
    // record is what this asserts; byte export is Playwright-covered.)
    await storage.deleteEventCellImage(ev.id, 'r1', 'c1');
    await expect(storage.exportDatabase()).resolves.toBeTruthy();
  });

  it('MED6+LOW38: scans include an unmigrated old-format dataset, with extra_weeks label', async () => {
    await set('sb_datasets', [CURRENT, { id: 'nifty-50_2025', index: 'Nifty 50', year: 2025 }]);
    const Q = 'sb_ds_nifty-50_2025__';
    // Old per-key format only — no wk_ document, never opened/migrated.
    await set(`${Q}tags_old-week_Monday`, ['gapup', 'loss']);
    await set(`${Q}notes_old-week_Monday`, '<p>legacy faded</p>');
    await set(`${Q}date_old-week_Monday`, '2025-11-24');
    await set(`${Q}rem_old-week`, '<p>fed legacy</p>');
    await set(`${Q}extra_weeks`, [{ id: 'old-week', weekStart: '2025-11-24', weekEnd: '2025-11-28' }]);
    await storage.initStorage(); // current stays 2026; 2025 stays unmigrated

    const matches = await storage.scanGroupMatches(parseSearchQuery('tag=(gapup+loss)'));
    expect(matches).toHaveLength(1);
    expect(matches[0].datasetId).toBe('nifty-50_2025');
    expect(matches[0].label).toBe('2025-11-24 – 2025-11-28'); // LOW38
    expect(matches[0].days[0].date).toBe('2025-11-24');

    const stack = await storage.scanIndexStack('Nifty 50');
    const old = stack.find((w) => w.datasetId === 'nifty-50_2025');
    expect(old.weekStart).toBe('2025-11-24');
    expect(old.days[0].tags).toEqual(['gapup', 'loss']);
    expect(old.remarks).toContain('fed legacy');

    const tags = await storage.collectIndexTags();
    expect(tags).toContainEqual({ name: 'gapup', count: 1 });
    expect(tags).toContainEqual({ name: 'loss', count: 1 });
  });

  it('MED10: group scans/counts flush pending week saves', async () => {
    storage.setTags('w1', 'Monday', ['gapup']);
    // No flush, no waiting out the 500ms debounce.
    const matches = await storage.scanGroupMatches(parseSearchQuery('tag=gapup'));
    expect(matches.flatMap((w) => w.days)).toHaveLength(1);
    storage.setTags('w1', 'Tuesday', ['gapup']);
    const counts = await storage.scanGroupCounts([{ id: 'g1', query: 'tag=gapup' }]);
    expect(counts.g1).toBe(2);
  });

  it('MED7: Format refuses to discard a failed event save, data intact', async () => {
    const ev = await storage.createEvent('Budget', 'Nifty 50');
    storage.setTags('w1', 'Monday', ['KeepMe']);
    await storage.flushAllWeekDocs();
    globalThis.__r8FailSet = (k) => k === `sb_ev_${ev.id}`;
    await storage.saveEventGrid(ev.id, { v: 1, cols: [{ id: 'c1', w: 100 }], rows: [{ id: 'r1', h: 50, cells: {} }] });
    expect(storage.getFailedEventSaves()).toEqual([ev.id]);
    await expect(storage.formatDatabase()).rejects.toThrow('cancelled and nothing was changed');
    expect(storage.getTags('w1', 'Monday')).toEqual(['KeepMe']); // not wiped
    // Storage recovers: the retry inside Format lands the event edit,
    // then the wipe proceeds.
    globalThis.__r8FailSet = null;
    await storage.formatDatabase();
    expect(storage.getTags('w1', 'Monday')).toEqual([]);
    expect((await storage.getEventGrid(ev.id)).cols).toHaveLength(1);
  });

  it('MED7: deleting another dataset refuses to discard a failed current save', async () => {
    await storage.createDataset('Bank Nifty', 2026);
    globalThis.__r8FailSet = (k) => typeof k === 'string' && k.includes('__wk_');
    storage.setNotes('w1', 'Monday', '<p>unsaved</p>');
    await storage.flushAllWeekDocs();
    expect(storage.getFailedWeekSaves()).toEqual(['w1']);
    await expect(storage.deleteDataset('bank-nifty_2026')).rejects.toThrow('cancelled');
    expect(storage.getDatasets().map((d) => d.id)).toContain('bank-nifty_2026');
    globalThis.__r8FailSet = null;
    await storage.flushAllWeekDocs(); // recover
    await storage.deleteDataset('bank-nifty_2026');
    expect(storage.getDatasets().map((d) => d.id)).not.toContain('bank-nifty_2026');
    expect(storage.getNotes('w1', 'Monday')).toBe('<p>unsaved</p>');
  });

  it('MED7: single-dataset import over another dataset refuses a failed current save', async () => {
    globalThis.__r8FailSet = (k) => typeof k === 'string' && k.includes('__wk_');
    storage.setNotes('w1', 'Monday', '<p>unsaved</p>');
    await storage.flushAllWeekDocs();
    const backup = JSON.stringify([
      ['sb_dataset', { id: 'bank-nifty_2026', index: 'Bank Nifty', year: 2026 }],
      ['sb_ds_bank-nifty_2026__wk_w9', { v: 1, days: {} }],
    ]);
    await expect(storage.importDatabase(backup)).rejects.toThrow('cancelled');
    expect(storage.getCurrentDataset().id).toBe('nifty-50_2026');
    globalThis.__r8FailSet = null;
    await storage.flushAllWeekDocs();
  });

  it('MED8: garbage under an __img_ key cannot bypass the manifest', async () => {
    const json = JSON.stringify([
      ['sb_datasets', [CURRENT]],
      [`${P}img_w1_Monday`, PNG],
      [`${P}img_w1_Tuesday`, 'garbage-not-image-data'],
      ['sb_backup_manifest', { v: 1, images: { [`${P}img_w1_Monday`]: 'a'.repeat(64) } }],
    ]);
    await expect(parseBackup(json, OPTS)).rejects.toThrow('not image data');
    const obj = JSON.stringify([
      ['sb_datasets', [CURRENT]],
      [`${P}img_w1_Monday`, { nope: true }],
    ]);
    await expect(parseBackup(obj, OPTS)).rejects.toThrow('not image data');
  });

  it('MED8: a data-URL under an ann_ key is rejected, not stored as a Blob', async () => {
    const json = JSON.stringify([
      ['sb_datasets', [CURRENT]],
      [`${P}ann_w1_Monday`, PNG],
    ]);
    await expect(parseBackup(json, OPTS)).rejects.toThrow('not an image entry');
  });

  it('MED9: underscore week id exports without tiers and round-trips; old manifested thumb restores', async () => {
    await set(`${P}img_my_week_Monday`, PNG);
    await set(`${P}thumb_my_week_Monday`, PNG);
    await set(`${P}med_my_week_Monday`, PNG);
    storage.setTags('my_week', 'Monday', ['gapup']);
    const backup = await storage.exportDatabase();
    const entries = JSON.parse(backup);
    const exportedKeys = entries.map(([k]) => k);
    expect(exportedKeys).toContain(`${P}img_my_week_Monday`);
    expect(exportedKeys.some((k) => k.includes('__thumb_') || k.includes('__med_'))).toBe(false);
    const manifest = entries.find(([k]) => k === 'sb_backup_manifest')[1].images;
    expect(Object.keys(manifest)).toEqual([`${P}img_my_week_Monday`]);
    await expect(storage.importDatabase(backup)).resolves.toBeTruthy();
    expect(storage.getTags('my_week', 'Monday')).toEqual(['gapup']);

    // A backup written by the old exporter (thumb present AND
    // manifested) must restore too: the derived manifest entry is
    // ignored, the thumb regenerated.
    const oldBackup = JSON.stringify([
      ['sb_datasets', [CURRENT]],
      ['sb_current_dataset', CURRENT.id],
      [`${P}img_my_week_Monday`, PNG],
      [`${P}thumb_my_week_Monday`, PNG],
      ['sb_backup_manifest', {
        v: 1,
        images: {
          [`${P}img_my_week_Monday`]: manifest[`${P}img_my_week_Monday`],
          [`${P}thumb_my_week_Monday`]: manifest[`${P}img_my_week_Monday`],
        },
      }],
    ]);
    const parsed = await parseBackup(oldBackup, OPTS);
    expect([...parsed.imageBlobs.keys()]).toEqual([`${P}img_my_week_Monday`]);
  });

  it('MED12: a failed week delete does not poison later saves', async () => {
    storage.setTags('w1', 'Monday', ['gapup']);
    storage.setNotes('w1', 'Monday', '<p>keep</p>');
    await storage.flushAllWeekDocs();
    globalThis.__r8FailDel = (k) => k === `${P}wk_w1`;
    await expect(storage.deleteWeekData('w1')).rejects.toThrow('simulated');
    globalThis.__r8FailDel = null;
    // Metadata restored, and a later edit actually saves.
    expect(storage.getTags('w1', 'Monday')).toEqual(['gapup']);
    storage.setNotes('w1', 'Monday', '<p>edited after failed delete</p>');
    await storage.flushAllWeekDocs();
    const doc = await get(`${P}wk_w1`);
    expect(doc.days.Monday.notes).toBe('<p>edited after failed delete</p>');
    expect(doc.days.Monday.tags).toEqual(['gapup']);
  });

  it('MED12: a failed event delete does not poison later saves', async () => {
    const ev = await storage.createEvent('Budget', 'Nifty 50');
    globalThis.__r8FailDel = (k) => k === `sb_ev_${ev.id}`;
    await expect(storage.deleteEvent(ev.id)).rejects.toThrow('simulated');
    globalThis.__r8FailDel = null;
    expect(storage.getEvents().map((e) => e.id)).toContain(ev.id);
    const grid = { v: 1, cols: [{ id: 'c1', w: 111 }], rows: [{ id: 'r1', h: 50, cells: {} }] };
    await storage.saveEventGrid(ev.id, grid);
    expect((await storage.getEventGrid(ev.id)).cols[0].w).toBe(111);
    // And a retry of the delete now works.
    await storage.deleteEvent(ev.id);
    expect(storage.getEvents().map((e) => e.id)).not.toContain(ev.id);
  });

  it('LOW34: a medium read landing after a chart replace is not cached', async () => {
    await set(`${P}img_w1_Monday`, PNG);
    await set(`${P}med_w1_Monday`, PNG); // old medium, legacy string form
    globalThis.__r8DeferGet = (k) => k === `${P}med_w1_Monday`;
    const pending = storage.getStoredMediumAsync('w1', 'Monday');
    // Replace the chart while the medium read is in flight.
    await storage.setStoredImg('w1', 'Monday', pngFile());
    globalThis.__r8ReleaseGet();
    await expect(pending).resolves.toBeNull();
    expect(storage.getStoredMedium('w1', 'Monday')).toBeNull();
  });

  it('LOW36: cross-year thumb cache evicts least-recently-used, not first-loaded', async () => {
    for (let i = 0; i < 200; i++) {
      await set(`${P}thumb_w${i}_Monday`, PNG);
      await storage.getStoredThumbFor(CURRENT.id, `w${i}`, 'Monday');
    }
    // Touch w0 so it is most-recently-used, then overflow by one.
    await storage.getStoredThumbFor(CURRENT.id, 'w0', 'Monday');
    await set(`${P}thumb_w200_Monday`, PNG);
    await storage.getStoredThumbFor(CURRENT.id, 'w200', 'Monday');
    // Remove both from IndexedDB: a cached URL still serves, an
    // evicted one falls back to nothing.
    await del(`${P}thumb_w0_Monday`);
    await del(`${P}thumb_w1_Monday`);
    expect(await storage.getStoredThumbFor(CURRENT.id, 'w0', 'Monday')).toBe(PNG);
    expect(await storage.getStoredThumbFor(CURRENT.id, 'w1', 'Monday')).toBeNull();
    expect((await keys()).length).toBeGreaterThan(0);
  });
});
