// Round 18 — data safety + quality honesty (scan 2026-12-25
// partition A/B): A-H3 invalid-registry event survival, A-H2
// derivative promotion flag, A-H1 dimension cap, A-H4 load-window
// edit queue, A-M1 corrupt derivative self-heal, A-M6 compound
// rem= counts, A-M8 slug collisions, A-M11 scoped generations,
// A-M15 blob: embeds, A-M19 missing globals. B-H1 is pinned by
// tests/day-navigation.spec.js (real editor, real day step).
import { describe, it, expect, beforeEach, vi } from 'vitest';

// Controllable IDB write delay for the A-M11 chain test: the
// first annotation write blocks, so the second queues behind it
// with its generation already captured.
const idbDelay = vi.hoisted(() => ({ key: null, release: null, entered: null }));
vi.mock('idb-keyval', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    set: async (key, value) => {
      if (idbDelay.key && key === idbDelay.key && idbDelay.release) {
        const release = idbDelay.release;
        idbDelay.release = null; // block only the first matching write
        idbDelay.entered?.();
        await release.promise;
      }
      return actual.set(key, value);
    },
  };
});

import { clear, set, get, keys } from 'idb-keyval';
import {
  initStorage, exportDatabaseBlob, importDatabase, createDataset,
  switchDataset, deleteDataset, getCurrentDatasetId, setNotes, getNotes,
  setTags, setAnnotations, createGroup, getGroups,
  createEvent, getEvents, scanGroupCounts, scanGroupMatches,
  getStoredThumbFor, getStoredMediumAsync, getEventCellImage,
  flushWeekDoc, setEventCellImage, createDerivative, getImageDimensions,
} from './storage';
import {
  parseBackup, sniffImageDimensions, validateImageBlob,
  isImageSizeAllowed, MAX_IMAGE_DIMENSION,
} from './backupParse.js';
import { parseSearchQuery } from './searchQuery.js';
import { sanitizeRichTextHtml, richTextClipboardMatchers, stripBlobImageEmbeds, inlineBlobImages } from './sanitizeHtml.js';
import { exportChartPng } from './exportChart.js';

const P = 'sb_ds_nifty-50_2026__';
const CURRENT = { id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 };
const OPTS = { currentDataset: CURRENT, datasets: [CURRENT], defaultDatasetId: CURRENT.id };
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const pngBlob = () => new Blob([Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0))], { type: 'image/png' });

const pngHeader = (w, h) => {
  const be = (n) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, // IHDR
    ...be(w), ...be(h), 8, 2, 0, 0, 0, 0, 0, 0, 0,
  ]);
};

beforeEach(async () => {
  idbDelay.key = null;
  idbDelay.release = null;
  idbDelay.entered = null;
  await clear();
  window.localStorage.clear();
  await initStorage();
});

describe('A-H3 init orphan sweep vs invalid registry', () => {
  it('grid/pictures of an invalid-filtered event survive init; true orphans still sweep', async () => {
    await set('sb_events', [
      { id: 'ev-bad', name: '', index: 'Nifty 50' }, // invalid: empty name
      { id: 'ev-ok', name: 'Budget', index: 'Nifty 50' },
    ]);
    const grid = { v: 1, cols: [{ id: 'c1', w: 180 }], rows: [{ id: 'r1', h: 120, cells: {} }] };
    await set('sb_ev_ev-bad', grid);
    await set('sb_ev_ev-bad__img_r1_c1', pngBlob());
    await set('sb_ev_ev-ok', grid);
    await set('sb_ev_ev-gone', grid); // true orphan
    await initStorage();
    const ks = await keys();
    expect(ks).toContain('sb_ev_ev-bad');
    expect(ks).toContain('sb_ev_ev-bad__img_r1_c1');
    expect(ks).toContain('sb_ev_ev-ok');
    expect(ks).not.toContain('sb_ev_ev-gone');
    // Raw registry preserved verbatim too.
    expect(await get('sb_events')).toHaveLength(2);
  });

  it('a registry entry with no usable id stands the sweep down entirely', async () => {
    await set('sb_events', [{ name: 'No id', index: 'Nifty 50' }]);
    await set('sb_ev_ev-mystery', { v: 1, cols: [{ id: 'c1', w: 1 }], rows: [{ id: 'r1', h: 1, cells: {} }] });
    await initStorage();
    expect(await keys()).toContain('sb_ev_ev-mystery');
  });
});

describe('A-H2 derivative promotion is flagged', () => {
  it('thumb-only chart: export warning + manifest.promoted, import warns not-full-quality', async () => {
    await set(`${P}thumb_w1_Monday`, `data:image/png;base64,${PNG_B64}`);
    const blob = await exportDatabaseBlob();
    expect(blob.warnings.join(' ')).toMatch(/original of .*w1_Monday is missing.*thumbnail copy was backed up instead.*not at full original quality/);
    const json = await blob.text();
    const manifest = JSON.parse(json).find(([k]) => k === 'sb_backup_manifest')[1];
    expect(manifest.promoted).toEqual({ [`${P}img_w1_Monday`]: 'thumbnail' });
    const out = await parseBackup(json, OPTS);
    expect(out.warnings.join(' ')).toMatch(/not at full original quality/);
    expect(out.imageBlobs.has(`${P}img_w1_Monday`)).toBe(true);
  });

  it('medium wins over thumb and is named as medium', async () => {
    await set(`${P}thumb_w1_Monday`, `data:image/png;base64,${PNG_B64}`);
    await set(`${P}med_w1_Monday`, `data:image/png;base64,${PNG_B64}`);
    const blob = await exportDatabaseBlob();
    const manifest = JSON.parse(await blob.text()).find(([k]) => k === 'sb_backup_manifest')[1];
    expect(manifest.promoted).toEqual({ [`${P}img_w1_Monday`]: 'medium' });
  });
});

describe('A-H1 dimension/pixel cap', () => {
  it('sniffs dimensions from headers without decoding', () => {
    expect(sniffImageDimensions(pngHeader(20000, 20000))).toEqual({ width: 20000, height: 20000 });
    expect(sniffImageDimensions(pngHeader(800, 450))).toEqual({ width: 800, height: 450 });
    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xc8, 0x00, 0, 0]);
    expect(sniffImageDimensions(gif)).toEqual({ width: 320, height: 200 });
    // JPEG: SOI + APP0 + SOF0
    const jpg = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
      0xff, 0xc0, 0, 17, 8, 0x04, 0x38, 0x07, 0x80, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1,
    ]);
    expect(sniffImageDimensions(jpg)).toEqual({ width: 1920, height: 1080 });
    // WebP VP8X
    const webp = new Uint8Array(30);
    webp.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58]);
    webp[24] = 0xff; webp[25] = 0x07; // width-1 = 2047
    webp[27] = 0xff; webp[28] = 0x03; // height-1 = 1023
    expect(sniffImageDimensions(webp)).toEqual({ width: 2048, height: 1024 });
    expect(isImageSizeAllowed(MAX_IMAGE_DIMENSION, 100)).toBe(true);
    expect(isImageSizeAllowed(20000, 20000)).toBe(false);
    expect(isImageSizeAllowed(10000, 10001)).toBe(false); // >100MP
  });

  it('validateImageBlob refuses oversize by header, before decode', async () => {
    const blob = new Blob([pngHeader(20000, 20000)], { type: 'image/png' });
    await expect(validateImageBlob(blob)).rejects.toMatchObject({ code: 'IMAGE_TOO_LARGE' });
  });

  it('stored oversize chart: export preserves + flags, import restores byte-identical', async () => {
    const bytes = pngHeader(20000, 20000);
    const key = `${P}img_w-huge_Monday`;
    await set(key, new Blob([bytes], { type: 'image/png' }));
    const blob = await exportDatabaseBlob();
    expect(blob.warnings.join(' ')).toContain('20000x20000');
    const json = await blob.text();
    const manifest = JSON.parse(json).find(([k]) => k === 'sb_backup_manifest')[1];
    expect(manifest.oversize).toEqual([key]);
    expect(manifest.unreadable).toBeUndefined();
    const out = await parseBackup(json, OPTS);
    expect([...new Uint8Array(await out.imageBlobs.get(key).arrayBuffer())]).toEqual([...bytes]);
    expect(out.warnings.join(' ')).toContain('20000x20000');
    await expect(importDatabase(json)).resolves.toBeTruthy();
  });

  it('unlisted oversize image in a backup rejects pre-wipe', async () => {
    const b64 = btoa(String.fromCharCode(...pngHeader(20000, 20000)));
    const json = JSON.stringify([
      ['sb_datasets', [CURRENT]], ['sb_current_dataset', CURRENT.id],
      ['sb_groups', []], ['sb_events', []],
      [`${P}img_w1_Monday`, `data:image/png;base64,${b64}`],
    ]);
    await expect(parseBackup(json, OPTS)).rejects.toThrow(/20000x20000.*over the/);
  });

  it('PNG download refuses an oversize canvas instead of OOM', async () => {
    await expect(exportChartPng({ naturalWidth: 20000, naturalHeight: 20000 }, [], 900))
      .rejects.toThrow(/over the 16384px/);
  });
});

describe('A-H4 sync edit in the load window', () => {
  it('edit typed during init queues and replays onto the loaded doc, other fields intact', async () => {
    await set(`${P}wk_w1`, {
      v: 1, remarks: '<p>keep me</p>',
      days: { Monday: { notes: '<p>old</p>', tags: ['gapup'] }, Tuesday: { notes: '<p>tue</p>' } },
    });
    const loading = initStorage(); // do not await: edit inside the window
    setNotes('w1', 'Monday', '<p>typed during load</p>');
    setTags('w1', 'Tuesday', ['breakout']);
    await loading;
    expect(getNotes('w1', 'Monday')).toBe('<p>typed during load</p>');
    const doc = await get(`${P}wk_w1`);
    expect(doc.remarks).toBe('<p>keep me</p>');
    expect(doc.days.Monday.notes).toBe('<p>typed during load</p>');
    expect(doc.days.Monday.tags).toEqual(['gapup']); // not clobbered by a partial doc
    expect(doc.days.Tuesday.notes).toBe('<p>tue</p>');
    expect(doc.days.Tuesday.tags).toEqual(['breakout']);
  });

  it('edit during a dataset switch lands in the dataset on screen, not the new one', async () => {
    await set(`${P}wk_w1`, { v: 1, days: { Monday: { notes: '<p>old</p>' } } });
    await initStorage();
    const other = await createDataset('Bank Nifty', 2026);
    const switching = switchDataset(other.id);
    setNotes('w1', 'Monday', '<p>typed during switch</p>');
    await switching;
    expect(getCurrentDatasetId()).toBe(other.id);
    const docA = await get(`${P}wk_w1`);
    expect(docA.days.Monday.notes).toBe('<p>typed during switch</p>');
    const docB = await get(`sb_ds_${other.id}__wk_w1`);
    expect(docB?.days?.Monday?.notes).toBeUndefined();
    await switchDataset(CURRENT.id);
    expect(getNotes('w1', 'Monday')).toBe('<p>typed during switch</p>');
  });
});

describe('A-M1 corrupt derivative self-heal', () => {
  it('corrupt medium is deleted and reported missing so regeneration is reached', async () => {
    await set(`${P}img_w1_Monday`, pngBlob());
    await set(`${P}med_w1_Monday`, new Blob(['garbage, not an image'], { type: 'image/webp' }));
    await initStorage();
    expect(await getStoredMediumAsync('w1', 'Monday')).toBeNull();
    expect(await get(`${P}med_w1_Monday`)).toBeUndefined();
  });

  it('corrupt group thumb is deleted, not served', async () => {
    await set(`${P}img_w1_Monday`, pngBlob());
    await set(`${P}thumb_w1_Monday`, new Blob(['garbage'], { type: 'image/webp' }));
    await initStorage();
    await getStoredThumbFor(CURRENT.id, 'w1', 'Monday');
    const thumb = await get(`${P}thumb_w1_Monday`);
    // Deleted (jsdom cannot derive) or replaced — never the garbage.
    if (thumb instanceof Blob) {
      expect(await thumb.text()).not.toBe('garbage');
    } else {
      expect(thumb).toBeUndefined();
    }
  });

  it('corrupt event thumb falls back to the original picture', async () => {
    const ev = await createEvent('Budget', 'Nifty 50');
    await set(`sb_ev_${ev.id}__img_r1_c1`, pngBlob());
    await set(`sb_ev_${ev.id}__thumb_r1_c1`, new Blob(['garbage'], { type: 'image/webp' }));
    const url = await getEventCellImage(ev.id, 'r1', 'c1');
    expect(typeof url).toBe('string');
    expect(url.startsWith('blob:')).toBe(true);
    const thumb = await get(`sb_ev_${ev.id}__thumb_r1_c1`);
    if (thumb instanceof Blob) expect(await thumb.text()).not.toBe('garbage');
  });
});

describe('A-M6 scanGroupCounts compound rem=', () => {
  it('counts agree with membership for AND/OR rem= compounds', async () => {
    const seed = (week, remarks, monTags) => set(`${P}wk_${week}`, {
      v: 1, remarks,
      days: { Monday: { tags: monTags, notes: '<p>n</p>' } },
    });
    await seed('wa', '<p>fed day</p>', ['x']); // rem + tag
    await seed('wb', '<p>fed day</p>', []); // rem only
    await seed('wc', '<p>quiet</p>', ['x']); // tag only
    await initStorage();
    const groups = [
      await createGroup('and', 'tag=x + rem=fed'),
      await createGroup('or', 'rem=fed, tag=x'),
      await createGroup('rem', 'rem=fed'),
      await createGroup('tag', 'tag=x'),
    ];
    const counts = await scanGroupCounts(groups);
    // Reference: per-group membership scan, outline days or 1.
    for (const g of groups) {
      const m = await scanGroupMatches(parseSearchQuery(g.query));
      const expected = m.reduce((n, w) => {
        const matched = w.days.filter((d) => d.matched !== false).length;
        return n + (matched > 0 ? matched : 1);
      }, 0);
      expect(counts[g.id]).toBe(expected);
    }
    expect(counts[groups[0].id]).toBe(1); // wa only
    expect(counts[groups[1].id]).toBe(3); // wa outline + wb rem-only + wc outline
    expect(counts[groups[2].id]).toBe(2); // wa + wb, once each
    expect(counts[groups[3].id]).toBe(2); // wa + wc Mondays
  });
});

describe('A-M8 slug collisions', () => {
  it('a case/slug variant is the same index, never a second journal (round 26 A1)', async () => {
    // Superseded by round 26 A1: the variant used to be refused
    // for the same year yet created a split second index for a
    // different year. Now it resolves to the canonical index:
    // same year is the idempotent re-add, a new year lands under
    // the canonical name.
    const variantSameYear = await createDataset('Nifty-50', 2026);
    expect(variantSameYear).toMatchObject({ id: CURRENT.id, index: 'Nifty 50' });
    const again = await createDataset('Nifty 50', 2026);
    expect(again.id).toBe(CURRENT.id);
    const y2025 = await createDataset('nifty 50!', 2025);
    expect(y2025).toMatchObject({ id: 'nifty-50_2025', index: 'Nifty 50' });
  });
});

describe('A-M11 queued writes for surviving data', () => {
  it('event picture queued during delete of a different dataset still lands', async () => {
    const other = await createDataset('Bank Nifty', 2026);
    const ev = await createEvent('Budget', 'Nifty 50');
    // Block deleteDataset at its registry write — after
    // assertNoCollateralFailedSaves settled, before the wipe.
    // A picture write queued in that window used to capture the
    // global saveGeneration, see the delete bump it, and drop
    // silently (promise resolved as if saved) even though the
    // event survives a dataset delete.
    let releaseRegistry;
    let enteredRegistry;
    idbDelay.key = 'sb_datasets';
    idbDelay.release = { promise: new Promise((r) => { releaseRegistry = r; }) };
    const entered = new Promise((r) => { enteredRegistry = r; });
    idbDelay.entered = enteredRegistry;
    const deleting = deleteDataset(other.id);
    await entered;
    const picture = setEventCellImage(ev.id, 'r1', 'c1', pngBlob());
    releaseRegistry();
    await deleting;
    const url = await picture;
    expect(typeof url).toBe('string');
    const stored = await get(`sb_ev_${ev.id}__img_r1_c1`);
    expect(stored instanceof Blob).toBe(true);
    expect(stored.size).toBe(pngBlob().size);
  });

  it('annotation write for the surviving dataset lands across a delete of another', async () => {
    const other = await createDataset('Bank Nifty', 2026);
    const marks = [{ id: 'a', type: 'line', x: 50, y: 40 }];
    const writing = setAnnotations('w1', 'Monday', marks);
    await deleteDataset(other.id);
    await writing;
    expect(await get(`${P}ann_w1_Monday`)).toEqual(marks);
  });
});

describe('A-M15 blob: notes embeds', () => {
  it('sanitiser drops blob: imgs, keeps data:; matcher lets live blob: into the editor', () => {
    const out = sanitizeRichTextHtml(
      '<p>hi</p><img src="blob:http://localhost/abc"><img src="data:image/png;base64,AAAA">',
    );
    expect(out).not.toContain('blob:');
    expect(out).toContain('data:image/png');
    class FakeDelta { constructor(ops = []) { this.ops = ops; } }
    const matchers = Object.fromEntries(richTextClipboardMatchers(FakeDelta));
    const delta = new FakeDelta([{ insert: { image: 'blob:x' } }]);
    expect(matchers.img({ getAttribute: () => 'blob:http://localhost/abc' }, delta)).toBe(delta);
  });

  it('setNotes strips a blob: embed instead of persisting it dead', async () => {
    setNotes('w1', 'Monday', '<p>hi</p><img src="blob:http://localhost/abc">');
    expect(getNotes('w1', 'Monday')).not.toContain('blob:');
    await flushWeekDoc('w1');
    const doc = await get(`${P}wk_w1`);
    expect(JSON.stringify(doc)).not.toContain('blob:');
    expect(stripBlobImageEmbeds('<p>x</p>')).toBe('<p>x</p>');
  });

  it('inlineBlobImages converts a live blob: embed to exact data: bytes', async () => {
    const bytes = Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0));
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ blob: async () => new Blob([bytes], { type: 'image/png' }) });
    try {
      const out = await inlineBlobImages('<p>hi</p><img src="blob:http://localhost/abc">');
      expect(out).toContain(`data:image/png;base64,${PNG_B64}`);
      expect(out).not.toContain('blob:');
    } finally {
      globalThis.fetch = originalFetch;
    }
    // Unfetchable embeds drop, never persist dead.
    globalThis.fetch = async () => { throw new Error('gone'); };
    try {
      const out = await inlineBlobImages('<p>hi</p><img src="blob:http://localhost/dead">');
      expect(out).not.toContain('blob:');
      expect(out).not.toContain('<img');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('A-M19 missing globals are not silently cleared', () => {
  it('whole-DB backup without sb_groups/sb_events/sb_current_dataset keeps current globals', async () => {
    const group = await createGroup('Gapups', 'tag=gapup');
    const ev = await createEvent('Budget', 'Nifty 50');
    const json = JSON.stringify([
      ['sb_datasets', [CURRENT]],
      [`${P}wk_w1`, { v: 1, days: { Monday: { notes: '<p>restored</p>' } } }],
    ]);
    const out = await parseBackup(json, {
      ...OPTS, currentGroups: getGroups(), currentEvents: getEvents(),
    });
    expect(out.warnings.join(' ')).toMatch(/no groups list.*kept/);
    expect(out.warnings.join(' ')).toMatch(/no events list.*kept/);
    expect(out.warnings.join(' ')).toMatch(/did not name a current dataset/);
    const res = await importDatabase(json);
    expect(res.warnings.join(' ')).toMatch(/kept/);
    expect(getGroups().map((g) => g.id)).toContain(group.id);
    expect(getEvents().map((e) => e.id)).toContain(ev.id);
    expect(getCurrentDatasetId()).toBe(CURRENT.id);
    expect(getNotes('w1', 'Monday')).toBe('<p>restored</p>');
    // The event grid survived the wipe too.
    expect(await get(`sb_ev_${ev.id}`)).toBeTruthy();
  });

  it('a manifest listing sb_groups that the file lacks still rejects as truncated', async () => {
    const json = JSON.stringify([
      ['sb_datasets', [CURRENT]], ['sb_current_dataset', CURRENT.id], ['sb_events', []],
      ['sb_backup_manifest', {
        v: 2, images: {},
        entries: { sb_datasets: 'x', sb_current_dataset: 'x', sb_events: 'x', sb_groups: 'x' },
      }],
    ]);
    await expect(parseBackup(json, OPTS)).rejects.toThrow(/missing from the file/);
  });
});

describe('A-H1 oversize derivative guard', () => {
  it('derivative generation refuses oversize without decode; dims from header', async () => {
    const blob = new Blob([pngHeader(20000, 20000)], { type: 'image/png' });
    expect(await createDerivative(blob)).toBeNull();
    expect(await getImageDimensions(blob)).toEqual({ width: 20000, height: 20000 });
  });
});
