import { describe, it, expect, beforeEach } from 'vitest';
import { clear, keys } from 'idb-keyval';
import * as storage from './storage.js';

// Backup trust UX: verify is read-only, the import preview parses
// once and the confirmed import writes that parse, and a preview
// whose registries changed underneath it refuses instead of wiping.
const RED_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAB9AAAAPoCAYAAACGXmWqAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const BACKUP = JSON.stringify([
  ['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]],
  ['sb_current_dataset', 'nifty-50_2026'],
  ['sb_groups', [{ id: 'grp-1', name: 'Gap ups', query: 'tag=gapup' }]],
  ['sb_events', []],
  ['sb_ds_nifty-50_2026__extra_weeks', [{ id: 'week-9', days: [] }]],
  ['sb_ds_nifty-50_2026__wk_week-9', { v: 1, days: { Monday: { tags: ['FromBackup'], notes: '', meta: null } } }],
  ['sb_ds_nifty-50_2026__img_week-9_Monday', RED_PNG],
]);

describe('backup verify / preview (read-only until confirmed)', () => {
  beforeEach(async () => {
    await clear();
    window.localStorage.clear();
    await storage.initStorage();
    storage.setTags('week-1', 'Monday', ['KeepMe']);
    await storage.flushAllWeekDocs();
  });

  it('verifyBackup summarises without writing anything', async () => {
    const before = (await keys()).sort();
    const summary = await storage.verifyBackup(BACKUP);
    expect(summary.scope).toBe('whole');
    expect(summary.datasets.map((d) => d.label)).toEqual(['Nifty 50 · 2026']);
    expect(summary.weeks).toBe(1);
    expect(summary.charts).toBe(1);
    expect(summary.groups).toBe(1);
    expect(summary.events).toBe(0);
    expect(summary.checksumStatus).toBe('none'); // hand-made file: no manifest
    // Nothing imported: same keys, same tags, backup week absent.
    expect((await keys()).sort()).toEqual(before);
    expect(storage.getTags('week-1', 'Monday')).toEqual(['KeepMe']);
    expect(storage.getTags('week-9', 'Monday')).toEqual([]);
  });

  it('verifyBackup rejects a corrupt backup and leaves data untouched', async () => {
    const corrupt = JSON.stringify([
      ['sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]],
      ['sb_current_dataset', 'nifty-50_2026'],
      ['sb_ds_nifty-50_2026__img_week-9_Monday', 'data:image/png;base64,!!!nope!!!'],
    ]);
    await expect(storage.verifyBackup(corrupt)).rejects.toThrow(/corrupted.*Nothing was changed/);
    expect(storage.getTags('week-1', 'Monday')).toEqual(['KeepMe']);
  });

  it('prepare + importPreparedBackup imports the previewed parse (cancel = never calling it)', async () => {
    const prepared = await storage.prepareBackupImport(BACKUP);
    expect(prepared.summary.charts).toBe(1);
    // Preview alone changed nothing (the Cancel path).
    expect(storage.getTags('week-1', 'Monday')).toEqual(['KeepMe']);
    expect(storage.getTags('week-9', 'Monday')).toEqual([]);

    const result = await storage.importPreparedBackup(prepared);
    expect(result.warnings).toBeDefined();
    expect(storage.getTags('week-9', 'Monday')).toEqual(['FromBackup']);
    expect(storage.getTags('week-1', 'Monday')).toEqual([]); // whole-DB restore replaced it
    expect(storage.getGroups().map((g) => g.id)).toEqual(['grp-1']);
  });

  it('a preview refuses to import after the registries changed underneath it', async () => {
    const prepared = await storage.prepareBackupImport(BACKUP);
    await storage.createGroup('Created meanwhile', 'tag=loss');
    await expect(storage.importPreparedBackup(prepared))
      .rejects.toThrow(/changed while the backup preview was open.*nothing was changed/);
    expect(storage.getTags('week-1', 'Monday')).toEqual(['KeepMe']);
    expect(storage.getTags('week-9', 'Monday')).toEqual([]);
  });

  it('an exported backup verifies with checksums OK', async () => {
    const exported = await storage.exportDatabase();
    const summary = await storage.verifyBackup(exported);
    expect(summary.manifestVersion).toBe(2);
    expect(summary.checksumsVerified).toBe(true);
    expect(summary.checksumStatus).toBe('verified');
    expect(summary.warnings).toEqual([]);
  });
});
