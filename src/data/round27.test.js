import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { handleKbNav } from '../utils/kbNav.js';
import { findEventMatches, strippedNotesCacheStats } from './eventSearch.js';
import { parseSearchQuery } from './searchQuery.js';
import { readViewState, writeViewState } from './viewState.js';

// Round 27 UI (scan 2027-01-01 partition B): B-M6 kbNav restore,
// B-M7 event-search cache bounds + per-cell memo, view-state
// migration quota.

describe('B-M7 stripped-notes cache is byte-bounded', () => {
  it('never retains more than the byte budget, however large the notes', () => {
    const big = 'x'.repeat(600_000);
    const cols = [{ id: 'c1', heading: '' }];
    for (let i = 0; i < 12; i++) {
      const grid = {
        cols,
        rows: [{
          id: `r${i}`,
          cells: { c1: { t: 'image', detail: { tags: [], notes: `<p>${big}${i} needle</p>` } } },
        }],
      };
      expect(findEventMatches('needle', grid)).toHaveLength(1);
      const stats = strippedNotesCacheStats();
      expect(stats.bytes).toBeLessThanOrEqual(stats.maxBytes);
    }
  });

  it('per-cell memo: an edited (replaced) cell re-evaluates, unchanged cells keep results', () => {
    const parsed = parseSearchQuery('gapup');
    const cellA = { t: 'text', v: 'gapup held' };
    const cellB = { t: 'text', v: 'quiet day' };
    const grid = {
      cols: [{ id: 'c1', heading: '' }, { id: 'c2', heading: '' }],
      rows: [{ id: 'r1', cells: { c1: cellA, c2: cellB } }],
    };
    expect(findEventMatches(parsed, grid).map((m) => m.colId)).toEqual(['c1']);
    // Same objects, same query: memo hit, same answer.
    expect(findEventMatches(parsed, grid).map((m) => m.colId)).toEqual(['c1']);
    // Immutable edit replaces cellB: the new object must evaluate
    // fresh (a stale memo would keep it unmatched).
    const grid2 = {
      ...grid,
      rows: [{ id: 'r1', cells: { c1: cellA, c2: { t: 'text', v: 'gapup again' } } }],
    };
    expect(findEventMatches(parsed, grid2).map((m) => m.colId)).toEqual(['c1', 'c2']);
  });
});

describe('view-state migration under quota failure', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });
  afterEach(() => vi.restoreAllMocks());

  it('keeps the session copy when the local migration write fails', () => {
    window.sessionStorage.setItem('sb_zoom', '1.5');
    const realSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (k, v) {
      if (this === window.localStorage && k === 'sb_zoom') throw new Error('QuotaExceededError');
      return realSet.call(this, k, v);
    });
    expect(readViewState('sb_zoom')).toBe('1.5');
    // The only surviving copy must not be deleted.
    expect(window.sessionStorage.getItem('sb_zoom')).toBe('1.5');
  });

  it('write falls back to sessionStorage when local is full', () => {
    const realSet = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (k, v) {
      if (this === window.localStorage) throw new Error('QuotaExceededError');
      return realSet.call(this, k, v);
    });
    writeViewState('sb_search', 'tag=gapup');
    expect(window.sessionStorage.getItem('sb_search')).toBe('tag=gapup');
    vi.restoreAllMocks();
    // And it migrates back to local once space frees up.
    expect(readViewState('sb_search')).toBe('tag=gapup');
    expect(window.localStorage.getItem('sb_search')).toBe('tag=gapup');
    expect(window.sessionStorage.getItem('sb_search')).toBeNull();
  });
});

describe('B-M6 kbNav dead-end restore', () => {
  let scroller;
  const cell = (row, col, testid) => {
    const el = document.createElement('div');
    el.dataset.kbCell = '';
    el.dataset.kbRow = String(row);
    el.dataset.kbCol = String(col);
    el.dataset.testid = testid;
    el.tabIndex = 0;
    return el;
  };
  const gap = (row, col) => {
    const el = document.createElement('div');
    el.dataset.kbGap = '';
    el.dataset.kbRow = String(row);
    el.dataset.kbCol = String(col);
    return el;
  };
  const press = (key) => {
    const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    Object.defineProperty(e, 'target', { value: document.activeElement });
    return handleKbNav(e);
  };

  beforeEach(() => {
    document.body.innerHTML = '';
    Element.prototype.scrollIntoView = vi.fn();
    scroller = document.createElement('div');
    scroller.dataset.testid = 'main-scroll-container';
    document.body.appendChild(scroller);
  });
  afterEach(() => { document.body.innerHTML = ''; });

  it('Home over gap-only rows does not displace scroll or lose focus', () => {
    const scope = document.createElement('div');
    scope.dataset.kbScope = '';
    scope.dataset.kbRows = '3';
    scope.dataset.kbCols = '1';
    scope.append(gap(0, 0), gap(1, 0));
    const start = cell(2, 0, 'start');
    scope.appendChild(start);
    scroller.appendChild(scope);
    scroller.scrollTop = 500;
    start.focus();
    expect(press('Home')).toBe(true);
    // The only present cell is the starting one; the view must
    // not have been scrolled to the top looking for it.
    expect(scroller.scrollTop).toBe(500);
    expect(document.activeElement).toBe(start);
  });

  it('ArrowRight wrap with nowhere to land restores scroll + focus', () => {
    const scope = document.createElement('div');
    scope.dataset.kbScope = '';
    scope.dataset.kbRows = '1';
    scope.dataset.kbCols = '3';
    scope.append(gap(0, 0), gap(0, 1));
    const start = cell(0, 2, 'start');
    scope.appendChild(start);
    scroller.appendChild(scope);
    scroller.scrollLeft = 300;
    scroller.scrollTop = 120;
    start.focus();
    expect(press('ArrowRight')).toBe(true);
    expect(scroller.scrollLeft).toBe(300);
    expect(scroller.scrollTop).toBe(120);
    expect(document.activeElement).toBe(start);
  });

  it('ArrowRight wrap lands on the next row edge cell when present', () => {
    const scope = document.createElement('div');
    scope.dataset.kbScope = '';
    scope.dataset.kbRows = '2';
    scope.dataset.kbCols = '2';
    const start = cell(0, 1, 'start');
    const edge = cell(1, 0, 'edge');
    scope.append(gap(0, 0), start, edge, gap(1, 1));
    scroller.appendChild(scope);
    start.focus();
    expect(press('ArrowRight')).toBe(true);
    expect(document.activeElement).toBe(edge);
  });
});
