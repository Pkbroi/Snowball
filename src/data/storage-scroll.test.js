import { describe, it, expect, beforeEach } from 'vitest';
import { clear, set } from 'idb-keyval';
import {
  initStorage, loadThumbnails, loadThumb, cancelThumbLoad,
  hasStoredChart, hasStoredThumb, hasThumbBlob, getStoredThumb,
  subscribeThumbs, subscribeThumbsForWeek, setThumbPriorityWeeks,
  flushThumbsNotify, setStoredImg, setRemarks, getRemarksPreview,
} from './storage';

// Scroll glitch rounds A–D (report: snowball-scroll-glitch-report.md).
// A: skeleton vs "No Trade" (chartKnown), visible-first preload,
// bounded prioritised queue with dropped unmounted completions,
// coalesced + per-week notifications.
// C: LRU touch / raised cap / no full-res grid fallback.
// D: remarks preview cache correctness.

const P = 'sb_ds_nifty-50_2026__';
const thumbBlob = () => new Blob(
  [Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII='), (c) => c.charCodeAt(0))],
  { type: 'image/png' },
);
const settle = () => new Promise((r) => setTimeout(r, 120));

describe('scroll rounds A–D', () => {
  beforeEach(async () => {
    await clear();
    setThumbPriorityWeeks([]);
    await initStorage();
  });

  it('chartKnown is seeded from the init key scan (skeleton, not No Trade)', async () => {
    await set(`${P}img_week-a_Monday`, thumbBlob());
    await set(`${P}thumb_week-a_Monday`, thumbBlob());
    await initStorage();
    expect(hasStoredChart('week-a', 'Monday')).toBe(true);
    expect(hasStoredThumb('week-a', 'Monday')).toBe(true);
    expect(hasStoredChart('week-a', 'Tuesday')).toBe(false);
    // Delete settles the cell back to truly-empty.
    await setStoredImg('week-a', 'Monday', null);
    expect(hasStoredChart('week-a', 'Monday')).toBe(false);
  });

  it('preload serves priority-hint weeks first within the resident cap', async () => {
    const blob = thumbBlob();
    for (let i = 0; i < 850; i++) {
      await set(`${P}thumb_week-${String(i).padStart(3, '0')}_Monday`, blob);
    }
    // Restored position at the LAST week: key order would preload
    // week-000.. and leave it cold; the hint puts it first.
    setThumbPriorityWeeks(['week-849', 'week-848']);
    await loadThumbnails();
    expect(hasThumbBlob('week-849', 'Monday')).toBe(true);
    expect(hasThumbBlob('week-848', 'Monday')).toBe(true);
    let resident = 0;
    for (let i = 0; i < 850; i++) {
      if (hasThumbBlob(`week-${String(i).padStart(3, '0')}`, 'Monday')) resident++;
    }
    expect(resident).toBeLessThanOrEqual(800);
    expect(resident).toBeGreaterThan(700);
  });

  it('cancelThumbLoad drops the unmounted completion (no cache, no notify)', async () => {
    await set(`${P}thumb_week-x_Monday`, thumbBlob());
    await set(`${P}img_week-x_Monday`, thumbBlob());
    let notified = 0;
    const unsub = subscribeThumbsForWeek('week-x', () => { notified++; });
    const p = loadThumb('week-x', 'Monday');
    cancelThumbLoad('week-x', 'Monday'); // cell unmounted same tick
    await p;
    await settle();
    flushThumbsNotify();
    expect(hasThumbBlob('week-x', 'Monday')).toBe(false);
    expect(notified).toBe(0);
    unsub();
    // A remount re-queues and lands normally.
    await loadThumb('week-x', 'Monday');
    expect(hasThumbBlob('week-x', 'Monday')).toBe(true);
  });

  it('notifications coalesce and per-week listeners only hear their week', async () => {
    for (let i = 0; i < 10; i++) {
      await set(`${P}thumb_week-${i}_Monday`, thumbBlob());
      await set(`${P}img_week-${i}_Monday`, thumbBlob());
    }
    const global = [];
    let week3 = 0;
    let week9 = 0;
    const unsubG = subscribeThumbs((weeks) => global.push([...weeks]));
    const unsub3 = subscribeThumbsForWeek('week-3', () => { week3++; });
    const unsub9 = subscribeThumbsForWeek('week-9', () => { week9++; });
    await Promise.all(Array.from({ length: 10 }, (_, i) => loadThumb(`week-${i}`, 'Monday')));
    await settle();
    flushThumbsNotify();
    // 10 completions, coalesced per frame: far fewer than 10
    // deliveries, and every week is named across them.
    expect(global.length).toBeLessThan(10);
    expect(new Set(global.flat()).size).toBe(10);
    expect(week3).toBe(1);
    expect(week9).toBe(1);
    unsubG(); unsub3(); unsub9();
  });

  it('grid never falls back to the full-res original (legacy, no thumb)', async () => {
    await set(`${P}img_week-legacy_Monday`, thumbBlob());
    await initStorage();
    expect(hasStoredChart('week-legacy', 'Monday')).toBe(true);
    // No thumb resident yet: skeleton (null), never the original.
    if (!hasThumbBlob('week-legacy', 'Monday')) {
      expect(getStoredThumb('week-legacy', 'Monday')).toBeNull();
    }
  });

  it('remarks preview cache stays correct across edits', () => {
    setRemarks('week-r', '<p>first line</p><p>second</p>');
    expect(getRemarksPreview('week-r')).toBe('first line\nsecond');
    expect(getRemarksPreview('week-r')).toBe('first line\nsecond'); // cached
    setRemarks('week-r', '<p>changed</p>');
    expect(getRemarksPreview('week-r')).toBe('changed');
  });
});
