import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { clear, set } from 'idb-keyval';
import {
  initStorage, loadThumbnails, loadThumb, cancelThumbLoad,
  hasThumbBlob, setThumbPriorityWeeks, setVisibleThumbWeeks,
  isVisibleThumbWeek, subscribeThumbsForWeek, flushThumbsNotify,
  thumbPredecodeStats, getStoredThumbFor, hintCrossYearPredecode,
} from './storage';

// Loading option B (proposal snowball-loading-proposal.md):
// P5 visible registry, P3 batched/concurrency-16 queue,
// P4 cancelled completions kept, P2 phased preload,
// P1 bounded pre-decode. Thumbs stay 480px; originals untouched.

const P = 'sb_ds_nifty-50_2026__';
const thumbBlob = () => new Blob(
  [Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII='), (c) => c.charCodeAt(0))],
  { type: 'image/png' },
);
const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));

describe('loading option B', () => {
  beforeEach(async () => {
    await clear();
    setThumbPriorityWeeks([]);
    setVisibleThumbWeeks([]);
    await initStorage();
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('P5: visible registry is exact, separate from the hint', () => {
    setThumbPriorityWeeks(['w1', 'w2', 'w3']);
    setVisibleThumbWeeks(['w2', 'ds|w9']);
    expect(isVisibleThumbWeek('w2')).toBe(true);
    expect(isVisibleThumbWeek('w1')).toBe(false); // overscan hint only
    expect(isVisibleThumbWeek('ds|w9')).toBe(true);
    setVisibleThumbWeeks([]);
    expect(isVisibleThumbWeek('w2')).toBe(false);
  });

  it('P3: many concurrent thumb loads all land (batched queue)', async () => {
    const blob = thumbBlob();
    for (let i = 0; i < 40; i++) {
      await set(`${P}thumb_week-b${i}_Monday`, blob);
      await set(`${P}img_week-b${i}_Monday`, blob);
    }
    await Promise.all(Array.from({ length: 40 }, (_, i) => loadThumb(`week-b${i}`, 'Monday')));
    for (let i = 0; i < 40; i++) expect(hasThumbBlob(`week-b${i}`, 'Monday')).toBe(true);
  });

  it('P3: cross-year thumb loads share the batch and land', async () => {
    const blob = thumbBlob();
    for (let i = 0; i < 10; i++) {
      await set(`${P}thumb_week-g${i}_Tuesday`, blob);
      await set(`${P}img_week-g${i}_Tuesday`, blob);
    }
    const urls = await Promise.all(
      Array.from({ length: 10 }, (_, i) => getStoredThumbFor('nifty-50_2026', `week-g${i}`, 'Tuesday')),
    );
    expect(urls.every((u) => typeof u === 'string' && u.length > 0)).toBe(true);
  });

  it('P4: cancelled load completion is kept, notify skipped', async () => {
    await set(`${P}thumb_week-x_Monday`, thumbBlob());
    await set(`${P}img_week-x_Monday`, thumbBlob());
    let notified = 0;
    const unsub = subscribeThumbsForWeek('week-x', () => { notified++; });
    const p = loadThumb('week-x', 'Monday');
    cancelThumbLoad('week-x', 'Monday'); // unmount same tick
    await p;
    await settle();
    flushThumbsNotify();
    expect(hasThumbBlob('week-x', 'Monday')).toBe(true); // kept (was dropped pre-P4)
    expect(notified).toBe(0);
    unsub();
  });

  it('P2: preload phase 1 is hint-bounded, phase 2 fills on idle', async () => {
    const blob = thumbBlob();
    for (let i = 0; i < 300; i++) {
      await set(`${P}thumb_week-${String(i).padStart(3, '0')}_Monday`, blob);
    }
    setThumbPriorityWeeks(['week-299', 'week-298']);
    const progress = [];
    await loadThumbnails((done) => progress.push(done));
    // First progress report is a phase-1 batch (<=16), and an
    // intermediate report stays within the 90-thumb phase-1 cap
    // before phase 2 takes the resident set to all 300.
    expect(progress[0]).toBeLessThanOrEqual(16);
    expect(progress.some((n) => n <= 90)).toBe(true);
    expect(progress[progress.length - 1]).toBe(300);
    expect(hasThumbBlob('week-299', 'Monday')).toBe(true);
    let resident = 0;
    for (let i = 0; i < 300; i++) {
      if (hasThumbBlob(`week-${String(i).padStart(3, '0')}`, 'Monday')) resident++;
    }
    expect(resident).toBe(300);
  });

  it('P1: pre-decode warms hint weeks and stays bounded', async () => {
    // jsdom Image never decodes blob URLs; stub a decoding Image.
    class FakeImage {
      constructor() { this.naturalWidth = 480; this.naturalHeight = 270; }
      set src(v) { this._src = v; }
      get src() { return this._src; }
      decode() { return Promise.resolve(); }
    }
    vi.stubGlobal('Image', FakeImage);
    const blob = thumbBlob();
    const weeks = Array.from({ length: 30 }, (_, i) => `week-p${i}`);
    for (const w of weeks) {
      for (const d of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']) {
        await set(`${P}thumb_${w}_${d}`, blob);
        await set(`${P}img_${w}_${d}`, blob);
      }
    }
    setVisibleThumbWeeks(weeks.slice(0, 6));
    setThumbPriorityWeeks(weeks.slice(0, 18));
    await loadThumbnails();
    await settle(400);
    const stats = thumbPredecodeStats();
    expect(stats.count).toBeGreaterThan(0);
    expect(stats.count).toBeLessThanOrEqual(120);
    expect(stats.bytes).toBeLessThanOrEqual(48 * 1024 * 1024);
  });

  it('Package 2: cross-year (All/Groups) thumbs pre-decode under the shared cap', async () => {
    class FakeImage {
      constructor() { this.naturalWidth = 480; this.naturalHeight = 270; }
      set src(v) { this._src = v; }
      get src() { return this._src; }
      decode() { return Promise.resolve(); }
    }
    vi.stubGlobal('Image', FakeImage);
    const blob = thumbBlob();
    const other = 'sb_ds_nifty-50_2025__';
    for (let w = 0; w < 6; w++) {
      for (const d of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']) {
        await set(`${other}thumb_week-c${w}_${d}`, blob);
        await set(`${other}img_week-c${w}_${d}`, blob);
      }
    }
    setVisibleThumbWeeks(['nifty-50_2025|week-c0', 'nifty-50_2025|week-c1']);
    const urls = await Promise.all(
      Array.from({ length: 6 }, (_, w) => getStoredThumbFor('nifty-50_2025', `week-c${w}`, 'Monday')),
    );
    expect(urls.every((u) => typeof u === 'string')).toBe(true);
    hintCrossYearPredecode(
      Array.from({ length: 6 }, (_, w) => ({ datasetId: 'nifty-50_2025', weekId: `week-c${w}`, dayName: 'Monday' })),
    );
    await settle(300);
    const stats = thumbPredecodeStats();
    expect(stats.crossYear).toBeGreaterThan(0);
    expect(stats.count).toBeLessThanOrEqual(120);
    expect(stats.bytes).toBeLessThanOrEqual(48 * 1024 * 1024);
    // Switch/init clears cross-year decodes with the group cache.
    await initStorage();
    await settle(100);
    expect(thumbPredecodeStats().crossYear).toBe(0);
  });
});
