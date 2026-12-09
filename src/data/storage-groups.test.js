import { describe, it, expect, beforeEach } from 'vitest';
import { clear, set } from 'idb-keyval';
import { initStorage, getGroups, createGroup, renameGroup, deleteGroup, scanGroupMatches, scanDays } from './storage';
import { parseSearchQuery } from './searchQuery';

describe('Chart groups (sb_groups)', () => {
  beforeEach(async () => {
    await clear();
    await initStorage();
  });

  it('starts empty and creates groups in order', async () => {
    expect(getGroups()).toEqual([]);
    const g = await createGroup('Gapup + Loss', 'tag=(gapup+loss)');
    expect(g.name).toBe('Gapup + Loss');
    expect(g.query).toBe('tag=(gapup+loss)');
    expect(getGroups().length).toBe(1);
    await createGroup('Breakouts', 'tag=breakout');
    expect(getGroups().map((x) => x.name)).toEqual(['Gapup + Loss', 'Breakouts']);
  });

  it('requires a name and a query', async () => {
    await expect(createGroup('', 'tag=gapup')).rejects.toThrow('Group name is required.');
    await expect(createGroup('x', '')).rejects.toThrow('Group query is required.');
  });

  it('renames and deletes', async () => {
    const g = await createGroup('Old', 'tag=gapup');
    await renameGroup(g.id, 'New');
    expect(getGroups()[0].name).toBe('New');
    await deleteGroup(g.id);
    expect(getGroups()).toEqual([]);
  });

  it('scan matches days across datasets by the same language as search', async () => {
    // Seed two datasets' week documents straight into IndexedDB, then
    // re-init so the registry (and the groups guard) loads from disk.
    await set('sb_datasets', [
      { id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 },
      { id: 'nifty-50_2025', index: 'Nifty 50', year: 2025 },
    ]);
    await set('sb_ds_nifty-50_2026__wk_week-a', {
      v: 1, label: { weekStart: '2026-11-23', weekEnd: '2026-11-27' }, remarks: '',
      days: {
        Monday: { tags: ['gapup', 'loss'], notes: '<p>gapup then faded</p>', meta: { width: 800, height: 450 } },
        Tuesday: { tags: ['breakout'], notes: '<p>clean breakout</p>', meta: { width: 800, height: 450 } },
      },
    });
    await set('sb_ds_nifty-50_2025__wk_week-b', {
      v: 1, label: { weekStart: '2025-11-24', weekEnd: '2025-11-28' }, remarks: '',
      days: {
        Monday: { tags: ['gapup', 'loss'], notes: '<p>same pattern a year ago</p>', meta: { width: 800, height: 450 } },
        Wednesday: { tags: ['gapup'], notes: '<p>gapup only</p>' },
      },
    });
    await initStorage();
    const matches = await scanGroupMatches(parseSearchQuery('tag=(gapup+loss)'));
    expect(matches.length).toBe(2); // one week per year
    expect(matches.flatMap((w) => w.days.map((d) => d.day))).toEqual(['Monday', 'Monday']);
    expect(matches.map((w) => w.datasetId).sort()).toEqual(['nifty-50_2025', 'nifty-50_2026']);
    // A day with gapup but without loss does not match.
    expect(matches.flatMap((w) => w.days).some((d) => d.day === 'Wednesday')).toBe(false);
    // The matching days carry their chart flag and tags.
    expect(matches.flatMap((w) => w.days).every((d) => d.hasChart)).toBe(true);
    expect(matches.flatMap((w) => w.days)[0].tags).toEqual(['gapup', 'loss']);
  });

  it('scanDays with no query returns every day of one index, all years', async () => {
    await set('sb_datasets', [
      { id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 },
      { id: 'nifty-50_2025', index: 'Nifty 50', year: 2025 },
      { id: 'bank-nifty_2026', index: 'Bank Nifty', year: 2026 },
    ]);
    await set('sb_ds_nifty-50_2026__wk_week-a', {
      v: 1, label: { weekStart: '2026-11-23', weekEnd: '2026-11-27' }, remarks: '',
      days: {
        Monday: { tags: ['gapup', 'loss'], notes: '<p>gapup then faded</p>', meta: { width: 800, height: 450 } },
        Tuesday: { tags: ['breakout'], notes: '<p>clean breakout</p>', meta: { width: 800, height: 450 } },
      },
    });
    await set('sb_ds_nifty-50_2025__wk_week-b', {
      v: 1, label: { weekStart: '2025-11-24', weekEnd: '2025-11-28' }, remarks: '',
      days: {
        Monday: { tags: ['gapup', 'loss'], notes: '<p>same pattern a year ago</p>', meta: { width: 800, height: 450 } },
      },
    });
    await set('sb_ds_bank-nifty_2026__wk_week-c', {
      v: 1, label: { weekStart: '2026-11-23', weekEnd: '2026-11-27' }, remarks: '',
      days: { Monday: { tags: ['gapup'], notes: '<p>other index</p>', meta: { width: 800, height: 450 } } },
    });
    await initStorage();
    // One index, all years: both Nifty weeks, each expanded to five days.
    const nifty = await scanDays({ index: 'Nifty 50' });
    expect(nifty.length).toBe(2);
    expect(nifty.map((w) => w.datasetId).sort()).toEqual(['nifty-50_2025', 'nifty-50_2026']);
    expect(nifty.every((w) => w.days.length === 5)).toBe(true);
    expect(nifty.flatMap((w) => w.days).filter((d) => d.hasChart).length).toBe(3);
    // The other index is excluded, and an unknown index matches nothing.
    expect(await scanDays({ index: 'Bank Nifty' })).toHaveLength(1);
    expect(await scanDays({ index: 'Sensex' })).toEqual([]);
    // A query narrows the same scan to matching days only.
    const gapupLoss = await scanDays({ index: 'Nifty 50', parsed: parseSearchQuery('tag=(gapup+loss)') });
    expect(gapupLoss.flatMap((w) => w.days)).toHaveLength(2);
  });

  it('scanDays with no query still includes a fresh empty week', async () => {
    await set('sb_datasets', [{ id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 }]);
    await set('sb_ds_nifty-50_2026__extra_weeks', [
      { id: 'week-empty', weekStart: '', weekEnd: '', remarks: '', days: [], isCustom: true },
    ]);
    await initStorage();
    const weeks = await scanDays({ index: 'Nifty 50' });
    expect(weeks).toHaveLength(1);
    expect(weeks[0].weekId).toBe('week-empty');
    expect(weeks[0].days).toHaveLength(5);
    expect(weeks[0].days.every((d) => !d.hasChart)).toBe(true);
    // But it can never match a query: no tags, no notes.
    expect(await scanDays({ index: 'Nifty 50', parsed: parseSearchQuery('tag=gapup') })).toEqual([]);
  });
});
