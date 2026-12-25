// Round 20 — smoothness typing/lightbox/decode (scan 2026-12-25):
// C-M1 cursor/pinch-anchored zoom, C-M7 DPR 1:1, B-M3 search
// outline cache, A-M2 tier-fit original reuse, A-M3 export worker
// decode hook, A-M5 derive-first upload (no tier stored for a
// chart that fits the tier). Browser-side behaviour (comment draft
// isolation, search-box isolation, anchored wheel) is pinned by
// tests/stability-round-20.spec.js.
import { describe, it, expect, beforeEach } from 'vitest';
import { clear, get } from 'idb-keyval';
import { initStorage, createDerivative, setStoredImg, exportDatabaseBlob } from './storage';
import { validateImageBlob } from './backupParse.js';
import { parseSearchQuery, dayOutlineMatchesQuery, dayMatchesQuery } from './searchQuery.js';
import { anchoredPan, picRectFor, oneToOneZoom } from '../components/lightboxZoom.js';

const P = 'sb_ds_nifty-50_2026__';
const CURRENT = { id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 };
const OPTS = { currentDataset: CURRENT, datasets: [CURRENT], defaultDatasetId: CURRENT.id };
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const pngBlob = () => new Blob([Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0))], { type: 'image/png' });
/** PNG signature + IHDR with the given dims (header-sniffable). */
const pngHeader = (w, h) => {
  const b = new Uint8Array(32);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  b.set([0, 0, 0, 13], 8);
  b.set([0x49, 0x48, 0x44, 0x52], 12); // IHDR
  const dv = new DataView(b.buffer);
  dv.setUint32(16, w); dv.setUint32(20, h);
  return new Blob([b], { type: 'image/png' });
};

describe('round 20 lightbox zoom geometry (C-M1/C-M7)', () => {
  const base = { containerW: 1700, containerH: 950, fitW: 1600, fitH: 800 };
  it('wheel zoom keeps the picture point under the cursor fixed', () => {
    const anchor = { x: 1300, y: 300 };
    const before = picRectFor({ ...base, zoom: 1, pan: { x: 0, y: 0 } });
    const fx = (anchor.x - before.left) / before.width;
    const fy = (anchor.y - before.top) / before.height;
    const pan = anchoredPan({ ...base, zoom: 1, pan: { x: 0, y: 0 }, newZoom: 2.5, anchorFrom: anchor, anchorTo: anchor });
    const after = picRectFor({ ...base, zoom: 2.5, pan });
    expect((anchor.x - after.left) / after.width).toBeCloseTo(fx, 10);
    expect((anchor.y - after.top) / after.height).toBeCloseTo(fy, 10);
  });
  it('pinch zoom follows the moving midpoint', () => {
    const from = { x: 800, y: 400 };
    const to = { x: 900, y: 460 };
    const before = picRectFor({ ...base, zoom: 1.5, pan: { x: 40, y: -20 } });
    const fx = (from.x - before.left) / before.width;
    const pan = anchoredPan({ ...base, zoom: 1.5, pan: { x: 40, y: -20 }, newZoom: 3, anchorFrom: from, anchorTo: to });
    const after = picRectFor({ ...base, zoom: 3, pan });
    expect((to.x - after.left) / after.width).toBeCloseTo(fx, 10);
  });
  it('centre anchor (buttons) keeps the centre point fixed', () => {
    const centre = { x: 850, y: 475 };
    const pan = anchoredPan({ ...base, zoom: 2, pan: { x: 100, y: 50 }, newZoom: 2.5, anchorFrom: centre, anchorTo: centre });
    expect(pan.x).toBeCloseTo(125, 10); // pan scales with zoom ratio
    expect(pan.y).toBeCloseTo(62.5, 10);
  });
  it('1:1 divides by devicePixelRatio', () => {
    expect(oneToOneZoom(0.5, 1)).toBe(2);
    expect(oneToOneZoom(0.5, 1.25)).toBeCloseTo(1.6, 10);
    expect(oneToOneZoom(0.5, 1.5)).toBeCloseTo(4 / 3, 10);
    expect(oneToOneZoom(0.5, 0)).toBe(2); // bogus DPR falls back to 1
  });
});

describe('round 20 search outline cache (B-M3)', () => {
  it('outline drops rem= terms, repeatedly and correctly', () => {
    const parsed = parseSearchQuery('tag=gapup + rem=expiry');
    const day = { tags: ['gapup'], notes: '', remarks: 'nope' };
    for (let i = 0; i < 5; i++) expect(dayOutlineMatchesQuery(parsed, day)).toBe(true);
    expect(dayMatchesQuery(parsed, day)).toBe(false); // rem term fails full match
    expect(dayOutlineMatchesQuery(parsed, { tags: [], notes: '', remarks: 'expiry' })).toBe(false);
    const remOnly = parseSearchQuery('rem=expiry');
    expect(dayOutlineMatchesQuery(remOnly, day)).toBe(false);
  });
});

describe('round 20 tier-fit reuse + upload (A-M2/A-M5)', () => {
  beforeEach(async () => {
    await clear();
    await initStorage(OPTS);
  });
  it('createDerivative returns null (reuse) when the original fits the tier', async () => {
    expect(await createDerivative(pngHeader(400, 200), { maxDim: 480, quality: 0.8 })).toBeNull();
    expect(await createDerivative(pngHeader(1200, 600), { maxDim: 1600, quality: 0.85 })).toBeNull();
  });
  it('small chart upload stores the original and NO re-encoded tiers', async () => {
    const url = await setStoredImg('week-s', 'Monday', pngBlob());
    expect(url).toBeTruthy();
    expect(await get(`${P}img_week-s_Monday`)).toBeInstanceOf(Blob);
    expect(await get(`${P}thumb_week-s_Monday`)).toBeUndefined();
    expect(await get(`${P}med_week-s_Monday`)).toBeUndefined();
  });
  it('export of a small chart still round-trips its exact bytes', async () => {
    await setStoredImg('week-s', 'Monday', pngBlob());
    const blob = await exportDatabaseBlob();
    const text = await blob.text();
    expect(text).toContain(`data:image/png;base64,${PNG_B64}`);
  });
});

describe('round 20 export worker decode hook (A-M3)', () => {
  it('validateImageBlob uses decodeFn and enforces the cap from its dims', async () => {
    let calls = 0;
    const mime = await validateImageBlob(pngBlob(), null, async () => { calls++; return { ok: true, width: 1, height: 1 }; });
    expect(mime).toBe('image/png');
    expect(calls).toBe(1);
    await expect(validateImageBlob(pngBlob(), null, async () => ({ ok: false })))
      .rejects.toThrow('cannot be decoded');
    await expect(validateImageBlob(pngBlob(), null, async () => ({ ok: true, width: 20000, height: 10 })))
      .rejects.toThrow(/over the/);
  });
});
