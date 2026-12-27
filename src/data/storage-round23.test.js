// Round 23 — events replica correctness (scan 2026-12-27 B1, B2/A-M2,
// B3, B7, B8, B10, B11, B12 + user detail centring/top-row/high-res).
// Pure math + storage tier + kbNav here; UI behaviour is pinned by
// tests/stability-round-23.spec.js.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { clear, get, set } from 'idb-keyval';
import {
  initStorage, createEvent, saveEventGrid, setEventCellImage,
  getEventCellMediumImage, deleteEventCellImage, exportDatabase,
} from './storage';
import { isDerivedKey, parseBackup } from './backupParse.js';
import { containRect, columnDeleteBlock } from '../pages/eventWindow.js';
import { handleKbNav } from '../utils/kbNav.js';

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const pngBlob = () => new Blob(
  [Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0))], { type: 'image/png' });
const OPTS = {
  currentDataset: { id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 },
  datasets: [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }],
  defaultDatasetId: 'nifty-50_2026',
};

beforeEach(async () => {
  await clear();
  window.localStorage.clear();
  let n = 0;
  URL.createObjectURL = vi.fn(() => `blob:mock-${++n}`);
  URL.revokeObjectURL = vi.fn();
  await initStorage();
});

describe('B1 containRect letterbox math', () => {
  it('wide picture in detail frame: bars top/bottom, full width', () => {
    // 2400x600 (4:1) in 888x464 frame (1916/1000-ish)
    const r = containRect(888, 464, 2400, 600);
    expect(r.width).toBeCloseTo(888);
    expect(r.height).toBeCloseTo(222);
    expect(r.left).toBeCloseTo(0);
    expect(r.top).toBeCloseTo(121);
  });
  it('tall picture: bars left/right, full height', () => {
    const r = containRect(888, 464, 600, 1200);
    expect(r.height).toBeCloseTo(464);
    expect(r.width).toBeCloseTo(232);
    expect(r.left).toBeCloseTo(328);
    expect(r.top).toBeCloseTo(0);
  });
  it('exact aspect fills; bad input is null', () => {
    expect(containRect(800, 400, 1600, 800)).toEqual({ left: 0, top: 0, width: 800, height: 400 });
    expect(containRect(0, 400, 1600, 800)).toBeNull();
    expect(containRect(800, 400, 0, 800)).toBeNull();
  });
});

describe('B3 column delete guard', () => {
  const cols = (ids) => ids.map((id) => ({ id, w: 200 }));
  const rowsWith = (cells) => [{ id: 'r1', h: 120, cells }];
  it('first/last fixed at any size, incl. legacy 2-col', () => {
    expect(columnDeleteBlock(cols(['a', 'b', 'c']), rowsWith({}), 'a')).toMatch(/fixed/);
    expect(columnDeleteBlock(cols(['a', 'b', 'c']), rowsWith({}), 'c')).toMatch(/fixed/);
    expect(columnDeleteBlock(cols(['a', 'b']), rowsWith({}), 'a')).toMatch(/fixed/);
    expect(columnDeleteBlock(cols(['a', 'b']), rowsWith({}), 'b')).toMatch(/fixed/);
    expect(columnDeleteBlock(cols(['a']), rowsWith({}), 'a')).toMatch(/last column/);
  });
  it('middle delete allowed while a chart column remains', () => {
    expect(columnDeleteBlock(cols(['a', 'b', 'c', 'd']), rowsWith({}), 'b')).toBeNull();
    expect(columnDeleteBlock(cols(['a', 'b', 'c']), rowsWith({}), 'b')).toBeNull();
  });
  it('last middle delete blocked when remaining cell carries detail', () => {
    const rows = rowsWith({ a: { t: 'image', detail: { notes: '<p>x</p>', tags: [] } } });
    expect(columnDeleteBlock(cols(['a', 'b', 'c']), rows, 'b')).toMatch(/strand/);
    const tagRows = rowsWith({ c: { t: 'text', v: 'n', detail: { notes: '', tags: ['gapup'] } } });
    expect(columnDeleteBlock(cols(['a', 'b', 'c']), tagRows, 'b')).toMatch(/strand/);
    // Empty detail object strands nothing.
    const emptyRows = rowsWith({ a: { t: 'image', detail: { notes: '', tags: [] } } });
    expect(columnDeleteBlock(cols(['a', 'b', 'c']), emptyRows, 'b')).toBeNull();
  });
});

describe('B2/A-M2 event medium tier', () => {
  it('medium is a derived key: excluded with original, promoted alone', async () => {
    expect(isDerivedKey('sb_ev_ev-1__med_r1_c1')).toBe(true);
    const whole = (extra) => JSON.stringify([
      ['sb_datasets', OPTS.datasets],
      ['sb_current_dataset', 'nifty-50_2026'],
      ['sb_events', [{ id: 'ev-1', name: 'Budget', index: 'Nifty 50' }]],
      ['sb_ev_ev-1', { v: 1, cols: [{ id: 'c1', w: 180 }], rows: [{ id: 'r1', h: 120, cells: { c1: { t: 'image' } } }] }],
      ...extra,
    ]);
    const PNG = `data:image/png;base64,${PNG_B64}`;
    const withImg = await parseBackup(whole([
      ['sb_ev_ev-1__img_r1_c1', PNG],
      ['sb_ev_ev-1__med_r1_c1', PNG],
      ['sb_ev_ev-1__thumb_r1_c1', PNG],
    ]), OPTS);
    expect([...withImg.imageBlobs.keys()]).toEqual(['sb_ev_ev-1__img_r1_c1']);
    const medOnly = await parseBackup(whole([
      ['sb_ev_ev-1__med_r1_c1', PNG],
      ['sb_ev_ev-1__thumb_r1_c1', PNG],
    ]), OPTS);
    expect([...medOnly.imageBlobs.keys()]).toEqual(['sb_ev_ev-1__img_r1_c1']);
    expect(medOnly.warnings.join(' ')).toMatch(/medium copy was restored/);
  });

  it('detail medium serves a URL, original untouched, export excludes med', async () => {
    const ev = await createEvent('Budget', 'Nifty 50');
    await saveEventGrid(ev.id, {
      v: 1, cols: [{ id: 'c1', w: 180 }, { id: 'c2', w: 225 }, { id: 'c3', w: 260 }],
      rows: [{ id: 'r1', h: 120, cells: { c2: { t: 'image' } } }],
    });
    const file = new File([pngBlob()], 'chart.png', { type: 'image/png' });
    await setEventCellImage(ev.id, 'r1', 'c2', file);
    const before = await get(`sb_ev_${ev.id}__img_r1_c2`);
    const url = await getEventCellMediumImage(ev.id, 'r1', 'c2');
    expect(url).toMatch(/^blob:mock-/);
    // Cached: second call same URL, no new object URL.
    expect(await getEventCellMediumImage(ev.id, 'r1', 'c2')).toBe(url);
    const after = await get(`sb_ev_${ev.id}__img_r1_c2`);
    expect(after.size).toBe(before.size);
    // Seed a stored medium tier: export must exclude it.
    await set(`sb_ev_${ev.id}__med_r1_c2`, pngBlob());
    const out = await exportDatabase();
    expect(out).toContain(`sb_ev_${ev.id}__img_r1_c2`);
    expect(out).not.toContain('__med_');
    // Deleting the picture deletes thumb + medium too.
    await set(`sb_ev_${ev.id}__thumb_r1_c2`, pngBlob());
    await deleteEventCellImage(ev.id, 'r1', 'c2');
    expect(await get(`sb_ev_${ev.id}__img_r1_c2`)).toBeUndefined();
    expect(await get(`sb_ev_${ev.id}__thumb_r1_c2`)).toBeUndefined();
    expect(await get(`sb_ev_${ev.id}__med_r1_c2`)).toBeUndefined();
  });

  it('medium for a missing picture is null (thumb fallback in UI)', async () => {
    const ev = await createEvent('Budget', 'Nifty 50');
    await expect(getEventCellMediumImage(ev.id, 'r1', 'c2')).resolves.toBeNull();
  });
});

describe('B12 kbNav horizontal window crossing', () => {
  const press = (key) => {
    const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    Object.defineProperty(e, 'target', { value: document.activeElement });
    return handleKbNav(e);
  };
  it('ArrowRight scrolls horizontally and focuses the unmounted next column', async () => {
    Element.prototype.scrollIntoView = () => {};
    document.body.innerHTML = `
      <div data-testid="main-scroll-container" style="overflow:auto">
        <div data-kb-scope data-kb-rows="2" data-kb-cols="10">
          <div data-testid="c0" data-kb-cell data-kb-row="0" data-kb-col="0" tabIndex="0"></div>
        </div>
      </div>`;
    const scroller = document.querySelector('[data-testid="main-scroll-container"]');
    Object.defineProperty(scroller, 'scrollWidth', { value: 5000, configurable: true });
    Object.defineProperty(scroller, 'clientWidth', { value: 800, configurable: true });
    Object.defineProperty(scroller, 'scrollHeight', { value: 2000, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true });
    const c0 = document.querySelector('[data-testid="c0"]');
    Object.defineProperty(c0, 'offsetWidth', { value: 225, configurable: true });
    c0.focus();
    expect(press('ArrowRight')).toBe(true);
    // It scrolled right instead of wrapping to row 1.
    expect(scroller.scrollLeft).toBeGreaterThan(0);
    // The window mounts the next column; the retry focuses it.
    const c1 = document.createElement('div');
    c1.dataset.testid = 'c1';
    c1.dataset.kbCell = '';
    c1.dataset.kbRow = '0';
    c1.dataset.kbCol = '1';
    c1.tabIndex = 0;
    document.querySelector('[data-kb-scope]').appendChild(c1);
    await new Promise((r) => setTimeout(r, 80));
    expect(document.activeElement).toBe(c1);
  });

  it('ArrowRight at the true last column still wraps to the next row', () => {
    Element.prototype.scrollIntoView = () => {};
    document.body.innerHTML = `
      <div data-testid="main-scroll-container" style="overflow:auto">
        <div data-kb-scope data-kb-rows="2" data-kb-cols="2">
          <div data-testid="a" data-kb-cell data-kb-row="0" data-kb-col="1" tabIndex="0"></div>
          <div data-testid="b" data-kb-cell data-kb-row="1" data-kb-col="0" tabIndex="0"></div>
        </div>
      </div>`;
    const a = document.querySelector('[data-testid="a"]');
    a.focus();
    expect(press('ArrowRight')).toBe(true);
    expect(document.activeElement.dataset.testid).toBe('b');
  });
});
