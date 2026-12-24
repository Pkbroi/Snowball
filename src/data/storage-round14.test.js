import { describe, it, expect, beforeEach, vi } from 'vitest';
import { clear } from 'idb-keyval';
import { initStorage, createEvent, setEventCellImage, getEventCellImage, releaseEventCellImage } from './storage';
import { sanitizeAnnotations } from './exportChart.js';
import { prefixSums, axisWindow, gridWindow, axisSegments, EVENT_CELL_BUDGET } from '../pages/eventWindow.js';

// Round 14 — smoothness I: preview identity, 2D window budget,
// thumb eviction release.

describe('sanitizeAnnotations identity cache', () => {
  it('untouched marks keep identity across preview rebuilds (20k pencil not re-copied)', () => {
    const pencil = { id: 'p1', type: 'pencil', points: Array.from({ length: 20000 }, (_, i) => [i / 200, 50]) };
    const arrow = { id: 'a1', type: 'arrow-green-up', x: 10, y: 20 };
    const first = sanitizeAnnotations([pencil, arrow]);
    // Preview frame: only the arrow moved (new object), pencil untouched.
    const second = sanitizeAnnotations([pencil, { ...arrow, x: 11 }]);
    expect(second[0]).toBe(first[0]);
    expect(second[0].points).toBe(first[0].points);
    expect(second[1]).not.toBe(first[1]);
    expect(second[1].x).toBe(11);
  });

  it('a sanitised mark re-sanitised is itself (persist round-trip)', () => {
    const [mark] = sanitizeAnnotations([{ id: 'c1', type: 'comment', x: 5, y: 6, text: 'hi' }]);
    expect(sanitizeAnnotations([mark])[0]).toBe(mark);
  });

  it('duplicate ids still rename, and the rename is not cached over the original', () => {
    const a = { id: 'dup', type: 'line', x: 50, y: 10 };
    const b = { id: 'dup', type: 'line', x: 50, y: 20 };
    const out = sanitizeAnnotations([a, b]);
    expect(out.map((m) => m.id)).toEqual(['dup', 'dup-2']);
    // b alone keeps its own id.
    expect(sanitizeAnnotations([b])[0].id).toBe('dup');
    // Same object twice in one array: second is renamed, not dropped.
    const twice = sanitizeAnnotations([a, a]);
    expect(twice.map((m) => m.id)).toEqual(['dup', 'dup-2']);
  });

  it('bad-coord marks stay dropped and id-less marks get positional ids', () => {
    const bad = { id: 'bad', type: 'line', x: 50, y: NaN };
    expect(sanitizeAnnotations([bad])).toEqual([]);
    expect(sanitizeAnnotations([bad])).toEqual([]);
    const noId = { type: 'arrow-yellow', x: 1, y: 2 };
    expect(sanitizeAnnotations([{ id: 'x', type: 'line', y: 1 }, noId])[1].id).toBe('ann-sanitized-1');
    expect(sanitizeAnnotations([noId])[0].id).toBe('ann-sanitized-0');
  });
});

describe('event 2D window math', () => {
  const rows500 = prefixSums(Array(500).fill(120));
  const cols500 = prefixSums(Array(500).fill(180));

  it('axisWindow binary-searches the visible span plus overscan', () => {
    const w = axisWindow(rows500, 1200, 2150, 0);
    expect(w).toEqual({ start: 10, end: 18 });
    const o = axisWindow(rows500, 1200, 2150, 400);
    expect(o.start).toBeLessThan(10);
    expect(o.end).toBeGreaterThan(18);
  });

  it('500x500 window fits the cell budget at desktop viewport', () => {
    const { rows, cols, cells } = gridWindow(rows500, cols500, { top: 0, bottom: 950, left: 0, right: 1700 });
    expect(cells).toBeLessThanOrEqual(EVENT_CELL_BUDGET);
    expect(rows.end - rows.start).toBeLessThan(40);
    expect(cols.end - cols.start).toBeLessThan(40);
  });

  it('far-corner view windows the far corner, not the origin', () => {
    const view = { top: 500 * 120 - 950, bottom: 500 * 120, left: 500 * 180 - 1700, right: 500 * 180 };
    const { rows, cols } = gridWindow(rows500, cols500, view);
    expect(rows.end).toBe(500);
    expect(cols.end).toBe(500);
    expect(rows.start).toBeGreaterThan(450);
  });

  it('keep segments mount the keep cell without everything between', () => {
    const segs = axisSegments({ start: 0, end: 15 }, [499], 500);
    expect(segs).toEqual([[0, 15], [499, 500]]);
    // Keep inside window: no extra segment. Adjacent keep merges.
    expect(axisSegments({ start: 0, end: 15 }, [3], 500)).toEqual([[0, 15]]);
    expect(axisSegments({ start: 0, end: 15 }, [15], 500)).toEqual([[0, 16]]);
    expect(axisSegments({ start: 0, end: 15 }, [null, -1, 999], 500)).toEqual([[0, 15]]);
  });
});

describe('event thumb release (eviction)', () => {
  beforeEach(async () => {
    await clear();
    window.localStorage.clear();
    let n = 0;
    URL.createObjectURL = vi.fn(() => `blob:mock-${++n}`);
    URL.revokeObjectURL = vi.fn();
    await initStorage();
  });

  it('release revokes and drops the cached URL; next read re-creates it', async () => {
    const ev = await createEvent('Evict', 'Nifty 50');
    const png = new Blob([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII='), (c) => c.charCodeAt(0))], { type: 'image/png' });
    await setEventCellImage(ev.id, 'r1', 'c1', png);
    const url1 = await getEventCellImage(ev.id, 'r1', 'c1');
    expect(url1).toBeTruthy();
    expect(await getEventCellImage(ev.id, 'r1', 'c1')).toBe(url1); // cached
    releaseEventCellImage(ev.id, 'r1', 'c1');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(url1);
    const url2 = await getEventCellImage(ev.id, 'r1', 'c1');
    expect(url2).toBeTruthy();
    expect(url2).not.toBe(url1); // re-read from the stored Blob
  });
});
