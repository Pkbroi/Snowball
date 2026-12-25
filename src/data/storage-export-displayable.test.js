import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  sniffImageMime, validateImageBlobDetailed, summariseWarnings, parseBackup,
} from './backupParse.js';

const enc = (s) => new TextEncoder().encode(s);
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const pngBytes = () => Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0));

describe('sniff accepts displayable shapes export used to warn on', () => {
  it('SVG with long prolog/comment before root', () => {
    const svg = enc(`<?xml version="1.0"?><!--${'x'.repeat(5000)}--><svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>`);
    expect(sniffImageMime(svg)).toBe('image/svg+xml');
  });
  it('HTML with inline svg later is not an image', () => {
    expect(sniffImageMime(enc('<html><body><svg></svg></body></html>'))).toBeNull();
  });
  it('AVIF brand family + CUR + JPEG SOI', () => {
    const ftyp = (brand) => new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, ...enc(brand), 0, 0, 0, 0]);
    expect(sniffImageMime(ftyp('avci'))).toBe('image/avif');
    expect(sniffImageMime(ftyp('miaf'))).toBe('image/avif');
    expect(sniffImageMime(ftyp('mif2'))).toBe('image/heic');
    expect(sniffImageMime(new Uint8Array([0, 0, 2, 0, 1, 0]))).toBe('image/x-icon');
    expect(sniffImageMime(new Uint8Array([0xff, 0xd8, 0x00, 0x10]))).toBe('image/jpeg');
  });
});

describe('validateImageBlobDetailed display fallback', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  const stubImg = (ok) => {
    vi.stubGlobal('navigator', { userAgent: 'Chrome' }); // not jsdom: display fallback active
    vi.stubGlobal('Image', class {
      set src(_v) {
        this.naturalWidth = ok ? 64 : 0;
        this.naturalHeight = ok ? 48 : 0;
        queueMicrotask(() => (ok ? this.onload?.() : this.onerror?.()));
      }
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:stub');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  };
  it('strict decode fails, display succeeds -> viaDisplay', async () => {
    stubImg(true);
    const blob = new Blob([pngBytes()], { type: 'image/png' });
    const out = await validateImageBlobDetailed(blob, pngBytes(), async () => ({ ok: false }));
    expect(out).toEqual({ mime: 'image/png', viaDisplay: true });
  });
  it('both fail -> genuinely unreadable still throws', async () => {
    stubImg(false);
    const blob = new Blob([pngBytes()], { type: 'image/png' });
    await expect(validateImageBlobDetailed(blob, pngBytes(), async () => ({ ok: false })))
      .rejects.toThrow('cannot be decoded');
  });
  it('SVG with onload word in comment/text is inert; real handler rejected', async () => {
    const inert = enc('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><!-- onload= javascript: --><text>onload = x</text></svg>');
    await expect(validateImageBlobDetailed(new Blob([inert], { type: 'image/svg+xml' }), inert))
      .resolves.toEqual({ mime: 'image/svg+xml', viaDisplay: false });
    const active = enc('<svg xmlns="http://www.w3.org/2000/svg" onload="x()" width="8" height="8"></svg>');
    await expect(validateImageBlobDetailed(new Blob([active], { type: 'image/svg+xml' }), active))
      .rejects.toThrow('active content');
  });
});

describe('summariseWarnings', () => {
  it('7 unreadable charts collapse to one counted line with short list', () => {
    const keys = [
      'week-custom-1788068596561_Monday', 'week-custom-1788068596561_Tuesday',
      'week-custom-1788074789598_Monday', 'week-custom-1788076350113_Thursday',
      'week-custom-1788079116175_Friday', 'week-custom-1788081805703_Tuesday',
      'week-custom-1788081812822_Monday',
    ].map((w) => `sb_ds_nifty-50_2026__img_${w}`);
    const warnings = keys.map((k) => `The chart stored under "${k}" could not be read as an image; its exact bytes were preserved in the backup (that one chart may not display, but no data was lost).`);
    const out = summariseWarnings(warnings);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('7 charts');
    expect(out[0]).toContain('img_week-custom-1788068596561_Monday');
    expect(out[0]).toContain('and 2 more');
    expect(out[0]).not.toContain('sb_ds_nifty-50_2026__');
  });
  it('single warning unchanged', () => {
    const w = 'The chart stored under "sb_ds_nifty-50_2026__img_w1_Monday" could not be read as an image; its exact bytes were preserved.';
    expect(summariseWarnings([w])).toEqual([w]);
  });
});

describe('manifest.displayable import', () => {
  it('restores byte-for-byte with no warning; non-image key rejected', async () => {
    const CURRENT = { id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 };
    const OPTS = { currentDataset: CURRENT, datasets: [CURRENT], defaultDatasetId: CURRENT.id };
    const key = 'sb_ds_nifty-50_2026__img_week-custom-1788068596561_Monday';
    const truncated = pngBytes().slice(0, 20); // strict decode fails; export proved display
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', truncated))]
      .map((b) => b.toString(16).padStart(2, '0')).join('');
    const json = JSON.stringify([
      ['sb_datasets', [CURRENT]], ['sb_current_dataset', CURRENT.id],
      [key, `data:image/png;base64,${btoa(String.fromCharCode(...truncated))}`],
      ['sb_backup_manifest', { v: 1, images: { [key]: hash }, displayable: [key] }],
    ]);
    const out = await parseBackup(json, OPTS);
    expect([...new Uint8Array(await out.imageBlobs.get(key).arrayBuffer())]).toEqual([...truncated]);
    expect(out.warnings.join(' ')).not.toContain('could not be read');
    const crafted = JSON.stringify([
      ['sb_datasets', [CURRENT]], ['sb_current_dataset', CURRENT.id],
      ['sb_backup_manifest', { v: 1, images: {}, displayable: ['sb_ds_nifty-50_2026__wk_w1'] }],
    ]);
    await expect(parseBackup(crafted, OPTS)).rejects.toThrow('not an image entry');
  });
});
