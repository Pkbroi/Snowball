import { describe, it, expect } from 'vitest';
import { parseBackup, summariseParsedBackup, sha256HexOf } from './backupParse.js';

// parseBackup is the shared backup parser used by importDatabase on both
// paths (image worker, and the main-thread fallback when there is no
// worker). These tests pin the bug-1 validation contract: a corrupt
// backup throws BEFORE anything is wiped, with the same errors the old
// inline importDatabase threw, and each of the three backup shapes
// normalises to the right wipe target and entries.

const CURRENT = { id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 };
const OPTS = { currentDataset: CURRENT, datasets: [CURRENT], defaultDatasetId: CURRENT.id };
// A 1x1 transparent PNG (70 bytes) — a real decodable image for the tests.
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const IMG = `data:image/png;base64,${TINY_PNG_B64}`;
const P = 'sb_ds_nifty-50_2026__';

describe('parseBackup', () => {
  it('parses a whole-database backup: images become Blobs, metadata stays, wipeAll', async () => {
    const json = JSON.stringify([
      ['sb_datasets', [CURRENT]],
      ['sb_current_dataset', CURRENT.id],
      [`${P}img_w1_Monday`, IMG],
      [`${P}wk_w1`, { v: 1, label: 'Week 1', days: {} }],
      [`${P}extra_weeks`, [{ id: 'w1' }]],
    ]);
    const out = await parseBackup(json, OPTS);
    expect(out.wipeAll).toBe(true);
    expect(out.wipePrefix).toBeNull();
    expect(out.importTargetId).toBeNull();
    expect(out.imageBlobs).toBeInstanceOf(Map);
    expect(out.imageBlobs.size).toBe(1);
    const blob = out.imageBlobs.get(`${P}img_w1_Monday`);
    expect(blob).toBeInstanceOf(Blob);
    expect(blob.size).toBe(70);
    expect(blob.type).toBe('image/png');
    expect(out.otherEntries.map(([k]) => k)).toEqual(
      expect.arrayContaining(['sb_datasets', 'sb_current_dataset', `${P}wk_w1`, `${P}extra_weeks`]),
    );
    // Image entries are not in otherEntries.
    expect(out.otherEntries.some(([k]) => k === `${P}img_w1_Monday`)).toBe(false);
  });

  it('parses a single-dataset backup: wipePrefix + importTargetId, other datasets untouched', async () => {
    const json = JSON.stringify([
      ['sb_dataset', { id: 'bank-nifty_2026', index: 'Bank Nifty', year: 2026 }],
      ['sb_ds_bank-nifty_2026__img_w1_Monday', IMG],
      ['sb_ds_bank-nifty_2026__wk_w1', { v: 1, days: {} }],
    ]);
    const out = await parseBackup(json, OPTS);
    expect(out.wipeAll).toBe(false);
    expect(out.wipePrefix).toBe('sb_ds_bank-nifty_2026__');
    expect(out.importTargetId).toBe('bank-nifty_2026');
    expect(out.imageBlobs.size).toBe(1);
    // The new dataset is registered and selected.
    expect(out.otherEntries).toContainEqual([
      'sb_datasets',
      [CURRENT, { id: 'bank-nifty_2026', index: 'Bank Nifty', year: 2026 }],
    ]);
    expect(out.otherEntries).toContainEqual(['sb_current_dataset', 'bank-nifty_2026']);
  });

  it('migrates legacy flat keys under the current dataset prefix', async () => {
    const json = JSON.stringify([
      ['sb_img_w1_Monday', IMG],
      ['sb_extra_weeks', [{ id: 'w1' }]],
    ]);
    const out = await parseBackup(json, OPTS);
    expect(out.wipeAll).toBe(false);
    expect(out.wipePrefix).toBe(P);
    expect(out.importTargetId).toBe(CURRENT.id);
    expect(out.imageBlobs.has(`${P}img_w1_Monday`)).toBe(true);
    expect(out.otherEntries).toContainEqual([`${P}extra_weeks`, [{ id: 'w1' }]]);
  });

  it('rejects corrupt JSON', async () => {
    await expect(parseBackup('{not json', OPTS)).rejects.toThrow('could not parse JSON');
  });

  it('rejects a non-array backup', async () => {
    await expect(parseBackup('{"a":1}', OPTS)).rejects.toThrow('expected a JSON array');
  });

  it('rejects a non-pair entry', async () => {
    await expect(parseBackup(JSON.stringify([42]), OPTS)).rejects.toThrow(
      'expected a JSON array of [key, value] pairs',
    );
    await expect(parseBackup(JSON.stringify([['sb_x']]), OPTS)).rejects.toThrow(
      'expected a JSON array of [key, value] pairs',
    );
  });

  it('rejects an empty backup instead of wiping the current dataset', async () => {
    // [] used to pass the no-Snowball-data guard and take the legacy
    // path: wipe the current dataset, write nothing.
    await expect(parseBackup('[]', OPTS)).rejects.toThrow('contains no Snowball data');
  });

  it('dedupes duplicate keys (last wins) so validation sees what gets written', async () => {
    const json = JSON.stringify([
      ['sb_datasets', [CURRENT]],
      ['sb_datasets', 'malformed-second-copy'],
    ]);
    // The malformed second copy is the one that would land in
    // IndexedDB, so it is the one validation must reject.
    await expect(parseBackup(json, OPTS)).rejects.toThrow('sb_datasets');
  });

  it('rejects a backup with no Snowball keys', async () => {
    await expect(parseBackup(JSON.stringify([['other_key', 1]]), OPTS)).rejects.toThrow(
      'contains no Snowball data',
    );
  });

  it('rejects a backup that mixes datasets', async () => {
    const json = JSON.stringify([
      ['sb_dataset', { id: 'bank-nifty_2026', index: 'Bank Nifty', year: 2026 }],
      ['sb_ds_bank-nifty_2026__wk_w1', { v: 1, days: {} }],
      ['sb_ds_nifty-50_2026__wk_w1', { v: 1, days: {} }],
    ]);
    await expect(parseBackup(json, OPTS)).rejects.toThrow('mixes data from multiple');
  });

  it('rejects a corrupt image (bad base64) but skips an empty image (L6)', async () => {
    const bad = JSON.stringify([['sb_datasets', [CURRENT]], [`${P}img_w1_Monday`, 'data:image/png;base64,!!!not-base64!!!']]);
    await expect(parseBackup(bad, OPTS)).rejects.toThrow('is corrupted (bad base64 data)');
    // A 0-byte image used to fail the whole import; now it is skipped
    // (the cell keeps its metadata but no picture) and reported.
    const empty = JSON.stringify([['sb_datasets', [CURRENT]], [`${P}img_w1_Monday`, 'data:image/png;base64,']]);
    const out = await parseBackup(empty, OPTS);
    expect(out.imageBlobs.has(`${P}img_w1_Monday`)).toBe(false);
    expect(out.skippedEmptyImages).toEqual([`${P}img_w1_Monday`]);
    // And the entry is dropped entirely — not stored as a metadata row.
    expect(out.otherEntries.some(([k]) => k === `${P}img_w1_Monday`)).toBe(false);
  });

  it('skips thumbnails (they are regenerated after import)', async () => {
    const json = JSON.stringify([
      ['sb_datasets', [CURRENT]],
      [`${P}img_w1_Monday`, IMG],
      [`${P}thumb_w1_Monday`, IMG],
    ]);
    const out = await parseBackup(json, OPTS);
    expect(out.imageBlobs.size).toBe(1);
    expect(out.imageBlobs.has(`${P}img_w1_Monday`)).toBe(true);
    // The thumb entry is dropped entirely (not an image, not metadata).
    expect(out.otherEntries.some(([k]) => k.includes('thumb_'))).toBe(false);
  });

  // Scan fix #2: a damaged registry used to pass through unvalidated and
  // lock the app out on every launch after the import (the old DB was
  // already wiped). The registry is now validated before the wipe.
  it('rejects a whole-database backup whose dataset list is not an array', async () => {
    const json = JSON.stringify([
      ['sb_datasets', 'nifty-50_2026'],
      ['sb_current_dataset', CURRENT.id],
      [`${P}img_w1_Monday`, IMG],
    ]);
    await expect(parseBackup(json, OPTS)).rejects.toThrow('dataset list');
  });

  it('rejects a whole-database backup with an empty dataset list', async () => {
    const json = JSON.stringify([
      ['sb_datasets', []],
      ['sb_current_dataset', CURRENT.id],
      [`${P}img_w1_Monday`, IMG],
    ]);
    await expect(parseBackup(json, OPTS)).rejects.toThrow('dataset list');
  });

  it('rejects a whole-database backup with a malformed dataset entry', async () => {
    const json = JSON.stringify([
      ['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50' }]],
      ['sb_current_dataset', 'nifty-50_2026'],
      [`${P}img_w1_Monday`, IMG],
    ]);
    await expect(parseBackup(json, OPTS)).rejects.toThrow('dataset list');
  });

  it('rejects a whole-database backup whose current dataset names nothing in the list', async () => {
    const json = JSON.stringify([
      ['sb_datasets', [CURRENT]],
      ['sb_current_dataset', 'bank-nifty_2026'],
      [`${P}img_w1_Monday`, IMG],
    ]);
    await expect(parseBackup(json, OPTS)).rejects.toThrow('current dataset');
  });

  it('accepts a whole-database backup with no current-dataset entry (falls back to the first)', async () => {
    const json = JSON.stringify([
      ['sb_datasets', [CURRENT]],
      [`${P}img_w1_Monday`, IMG],
    ]);
    const out = await parseBackup(json, OPTS);
    expect(out.wipeAll).toBe(true);
  });

  it('rejects a single-dataset backup with a malformed dataset marker', async () => {
    const json = JSON.stringify([
      ['sb_dataset', { id: 'bank-nifty_2026', index: 'Bank Nifty' }],
      ['sb_ds_bank-nifty_2026__wk_w1', { v: 1, days: {} }],
    ]);
    await expect(parseBackup(json, OPTS)).rejects.toThrow('dataset marker');
  });
});

describe('backup summary (verify / import preview)', () => {
  it('counts datasets, weeks, charts, events and groups from a whole-database backup', async () => {
    const json = JSON.stringify([
      ['sb_datasets', [CURRENT, { id: 'nifty-50_2025', index: 'Nifty 50', year: 2025 }]],
      ['sb_current_dataset', CURRENT.id],
      ['sb_groups', [{ id: 'grp-1', name: 'Gap ups', query: 'tag=gapup' }]],
      ['sb_events', [{ id: 'ev-1', name: 'Budget', index: 'Nifty 50' }]],
      ['sb_ev_ev-1', { cols: [{ id: 'c1' }], rows: [{ id: 'r1', cells: {} }] }],
      [`${P}extra_weeks`, [{ id: 'w1' }, { id: 'w2' }]],
      [`${P}wk_w1`, { v: 1, days: {} }],
      [`${P}img_w1_Monday`, IMG],
      [`${P}img_w1_Tuesday`, IMG],
      ['sb_ds_nifty-50_2025__wk_w9', { v: 1, days: {} }],
      ['sb_ds_nifty-50_2025__img_w9_Friday', IMG],
    ]);
    const parsed = await parseBackup(json, OPTS);
    const s = summariseParsedBackup(parsed);
    expect(s.scope).toBe('whole');
    expect(s.datasets.map((d) => d.label)).toEqual(['Nifty 50 · 2026', 'Nifty 50 · 2025']);
    expect(s.weeks).toBe(3); // w1 + w2 (extra) in 2026, w9 in 2025
    expect(s.charts).toBe(3);
    expect(s.eventPictures).toBe(0);
    expect(s.events).toBe(1);
    expect(s.groups).toBe(1);
    // No manifest: status is 'none' and the warning is carried through.
    expect(s.manifestVersion).toBeNull();
    expect(s.checksumStatus).toBe('none');
    expect(s.warnings.join(' ')).toMatch(/no checksum manifest/);
  });

  it('reports verified checksums for a manifested backup, and rejects a tampered one', async () => {
    const entries = [
      ['sb_datasets', [CURRENT]],
      ['sb_current_dataset', CURRENT.id],
      ['sb_groups', []],
      ['sb_events', []],
      [`${P}wk_w1`, { v: 1, days: {} }],
      [`${P}img_w1_Monday`, IMG],
    ];
    const imgBytes = Uint8Array.from(atob(TINY_PNG_B64), (c) => c.charCodeAt(0));
    const manifest = { v: 2, images: {}, entries: {} };
    for (const [k, v] of entries) {
      manifest.entries[k] = await sha256HexOf(JSON.stringify(v));
    }
    manifest.images[`${P}img_w1_Monday`] = await sha256HexOf(imgBytes);
    manifest.entries[`${P}img_w1_Monday`] = manifest.images[`${P}img_w1_Monday`];
    const good = JSON.stringify([...entries, ['sb_backup_manifest', manifest]]);
    const s = summariseParsedBackup(await parseBackup(good, OPTS));
    expect(s.manifestVersion).toBe(2);
    expect(s.checksumsVerified).toBe(true);
    expect(s.checksumStatus).toBe('verified');
    expect(s.warnings).toEqual([]);

    const tampered = JSON.stringify([
      ['sb_datasets', [CURRENT]],
      ['sb_current_dataset', CURRENT.id],
      ['sb_groups', []],
      ['sb_events', []],
      [`${P}wk_w1`, { v: 1, days: {}, remarks: 'changed after export' }],
      [`${P}img_w1_Monday`, IMG],
      ['sb_backup_manifest', manifest],
    ]);
    await expect(parseBackup(tampered, OPTS)).rejects.toThrow(/checksum/);
  });

  it('summarises a single-dataset backup with its target label', async () => {
    const json = JSON.stringify([
      ['sb_dataset', { id: 'bank-nifty_2026', index: 'Bank Nifty', year: 2026 }],
      ['sb_ds_bank-nifty_2026__wk_w1', { v: 1, days: {} }],
      ['sb_ds_bank-nifty_2026__img_w1_Monday', IMG],
    ]);
    const parsed = await parseBackup(json, OPTS);
    const s = summariseParsedBackup(parsed, { knownDatasets: [CURRENT] });
    expect(s.scope).toBe('single');
    expect(s.charts).toBe(1);
    expect(s.weeks).toBe(1);
  });
});
