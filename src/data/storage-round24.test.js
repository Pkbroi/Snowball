// Round 24 — lightbox/shell/perf (scan 2026-12-27 C-M1..M4, C-M6,
// C-M7, C-M8, A-M6, A-M7 + B13-B16 cheap LOWs). Pure/storage halves
// here; gesture/UI behaviour is pinned by
// tests/stability-round-24.spec.js.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { clear, get, set } from 'idb-keyval';
import {
  initStorage, loadThumbnails, setThumbPriorityWeeks, setVisibleThumbWeeks,
  thumbPredecodeStats, getStoredThumbFor, healGroupThumbTier,
} from './storage';
import { validateImageBlobDetailed } from './backupParse.js';
import {
  sanitizeAnnotations, drainTruncationWarnings, MAX_PENCIL_POINTS,
} from './exportChart.js';
import helpers from '../../main-helpers.cjs';

const { crashDecision, gpuFlagDecision, GPU_OFF_TTL_MS, downloadDecision } = helpers;
const P = 'sb_ds_nifty-50_2026__';
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const pngBlob = () => new Blob(
  [Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0))], { type: 'image/png' });
const settle = (ms = 200) => new Promise((r) => setTimeout(r, ms));

describe('C-M7 GPU flag expiry + crash kinds', () => {
  const now = 2_000_000_000_000;
  it('fresh flag disables, expired flag retries', () => {
    const fresh = JSON.stringify({ disabledAt: now - 1000 });
    expect(gpuFlagDecision({ content: fresh, now })).toMatchObject({ disabled: true, expired: false });
    const old = JSON.stringify({ disabledAt: now - GPU_OFF_TTL_MS - 1 });
    expect(gpuFlagDecision({ content: old, now })).toMatchObject({ disabled: false, expired: true });
  });
  it('legacy plain-text flag ages by mtime; unknown age stays off', () => {
    expect(gpuFlagDecision({ content: 'disabled after repeated GPU crashes\n', mtimeMs: now - GPU_OFF_TTL_MS - 1, now }).expired).toBe(true);
    expect(gpuFlagDecision({ content: 'disabled\n', mtimeMs: now - 1000, now }).disabled).toBe(true);
    expect(gpuFlagDecision({ content: 'disabled\n', now }).disabled).toBe(true);
  });
  it('renderer crashes do not arm the GPU-off offer', () => {
    const r1 = crashDecision(null, now, 'renderer');
    const r2 = crashDecision({ ...r1, kind: 'renderer' }, now + 1000, 'renderer');
    expect(r2.count).toBe(2);
    expect(r2.suggestDisableGpu).toBe(false);
    // A GPU crash after renderer crashes starts its own count.
    const g1 = crashDecision({ ...r2, kind: 'renderer' }, now + 2000, 'gpu');
    expect(g1.count).toBe(1);
    const g2 = crashDecision({ ...g1, kind: 'gpu' }, now + 3000, 'gpu');
    expect(g2).toMatchObject({ count: 2, suggestDisableGpu: true });
  });
});

describe('C-M8 download restriction + path disclosure', () => {
  it('only app blob downloads (json/png) proceed', () => {
    expect(downloadDecision({ url: 'blob:file:///x', filename: 'snowball-backup-2026-12-27.json' }))
      .toEqual({ allowed: true, disclosePath: true });
    expect(downloadDecision({ url: 'blob:file:///x', filename: 'Snowball week Monday.png' }))
      .toEqual({ allowed: true, disclosePath: false });
    expect(downloadDecision({ url: 'https://evil.example/x.json', filename: 'x.json' }).allowed).toBe(false);
    expect(downloadDecision({ url: 'blob:file:///x', filename: 'payload.exe' }).allowed).toBe(false);
    expect(downloadDecision({ url: 'data:text/html,hi', filename: 'x.png' }).allowed).toBe(false);
    expect(downloadDecision({}).allowed).toBe(false);
  });
});

describe('C-M6 truncation warnings are content-scoped', () => {
  it('same pencil id truncating differently warns again', () => {
    drainTruncationWarnings();
    const pts = (n, x) => Array.from({ length: n }, (_, i) => [x + (i % 10) / 10, 50]);
    sanitizeAnnotations([{ id: 'r24-pencil', type: 'pencil', points: pts(MAX_PENCIL_POINTS + 5, 1) }]);
    sanitizeAnnotations([{ id: 'r24-pencil', type: 'pencil', points: pts(MAX_PENCIL_POINTS + 9, 2) }]);
    // Identical repeat stays suppressed (per-frame sanitize).
    sanitizeAnnotations([{ id: 'r24-pencil', type: 'pencil', points: pts(MAX_PENCIL_POINTS + 9, 2) }]);
    expect(drainTruncationWarnings()).toHaveLength(2);
  });
  it('same comment id with different oversize text warns again', () => {
    drainTruncationWarnings();
    sanitizeAnnotations([{ id: 'r24-comment', type: 'comment', x: 1, y: 1, text: 'a'.repeat(10050) }]);
    sanitizeAnnotations([{ id: 'r24-comment', type: 'comment', x: 1, y: 1, text: 'b'.repeat(10060) }]);
    expect(drainTruncationWarnings()).toHaveLength(2);
  });
});

describe('A-M7 size before display decode', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  it('JPEG SOF beyond the 64KB head: oversize refused before <img>', async () => {
    // SOI + two large APP1 segments push SOF0 past 64KB; SOF
    // declares 20000x20000. Strict decode fails (damaged tail).
    const seg = (marker, payloadLen) => {
      const b = new Uint8Array(4 + payloadLen);
      b[0] = 0xff; b[1] = marker;
      const len = payloadLen + 2;
      b[2] = (len >> 8) & 0xff; b[3] = len & 0xff;
      return b;
    };
    const sof = new Uint8Array([0xff, 0xc0, 0x00, 0x11, 0x08, 0x4e, 0x20, 0x4e, 0x20, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
    const bytes = new Uint8Array(2 + 40004 + 40004 + sof.length);
    bytes.set([0xff, 0xd8], 0);
    bytes.set(seg(0xe1, 40000), 2);
    bytes.set(seg(0xe1, 40000), 40006);
    bytes.set(sof, 80010);
    let imgConstructed = false;
    vi.stubGlobal('navigator', { userAgent: 'Chrome' });
    vi.stubGlobal('Image', class { constructor() { imgConstructed = true; } });
    const blob = new Blob([bytes], { type: 'image/jpeg' });
    // knownBytes null: only the 64KB head is sniffed up front.
    await expect(validateImageBlobDetailed(blob, null, async () => ({ ok: false })))
      .rejects.toMatchObject({ code: 'IMAGE_TOO_LARGE' });
    expect(imgConstructed).toBe(false);
  });
});

describe('A-M6 pre-decode inflight + B14 cross-year heal', () => {
  beforeEach(async () => {
    await clear();
    window.localStorage.clear();
    let n = 0;
    URL.createObjectURL = vi.fn(() => `blob:mock-${++n}`);
    URL.revokeObjectURL = vi.fn();
    setThumbPriorityWeeks([]);
    setVisibleThumbWeeks([]);
    await initStorage();
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('A-M6: queued pre-decode keys survive a clear and reschedule', async () => {
    let releaseDecode;
    const gate = new Promise((r) => { releaseDecode = r; });
    class FakeImage {
      constructor() { this.naturalWidth = 480; this.naturalHeight = 270; }
      set src(v) { this._src = v; }
      get src() { return this._src; }
      decode() { return gate; }
    }
    vi.stubGlobal('Image', FakeImage);
    const weeks = Array.from({ length: 6 }, (_, i) => `week-r24-${i}`);
    for (const w of weeks) {
      for (const d of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']) {
        await set(`${P}thumb_${w}_${d}`, pngBlob());
        await set(`${P}img_${w}_${d}`, pngBlob());
      }
    }
    setVisibleThumbWeeks(weeks);
    setThumbPriorityWeeks(weeks);
    await loadThumbnails();
    await settle(300);
    // Concurrency 4 gated: the rest sit queued with inflight keys.
    expect(thumbPredecodeStats().queued).toBeGreaterThan(0);
    // Switch-equivalent clear drops the queue…
    await initStorage();
    expect(thumbPredecodeStats().queued).toBe(0);
    // …and the same thumbs can pre-decode again afterwards.
    releaseDecode();
    setVisibleThumbWeeks(weeks);
    setThumbPriorityWeeks(weeks);
    await loadThumbnails();
    await settle(500);
    expect(thumbPredecodeStats().count).toBeGreaterThan(4);
  });

  it('B14: healGroupThumbTier drops the tier and regenerates a URL', async () => {
    await set(`${P}thumb_week-heal_Monday`, pngBlob());
    await set(`${P}img_week-heal_Monday`, pngBlob());
    const first = await getStoredThumbFor('nifty-50_2026', 'week-heal', 'Monday');
    expect(first).toBeTruthy();
    const healed = await healGroupThumbTier('nifty-50_2026', 'week-heal', 'Monday');
    expect(healed).toBeTruthy();
    expect(healed).not.toBe(first);
    // Original untouched.
    expect(await get(`${P}img_week-heal_Monday`)).toBeTruthy();
  });
});
