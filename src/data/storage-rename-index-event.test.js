import { describe, it, expect, beforeEach } from 'vitest';
import { clear, get } from 'idb-keyval';
import {
  initStorage, getDatasets, getCurrentDataset, createDataset, renameIndex,
  getEvents, createEvent, renameEvent, createGroup, getGroups, exportDatabase,
} from './storage';

// Right-click Edit in the top dropdown (2027-01-01): renaming an
// index or event changes only the stored name — dataset/event ids
// (and everything keyed by them) are preserved.
describe('rename index / event from the dropdown', () => {
  beforeEach(async () => {
    await clear();
    await initStorage();
  });

  it('renames every year of an index, keeping dataset ids and the current pointer', async () => {
    await createDataset('Nifty 50', 2025);
    await createDataset('Bank Nifty', 2026);
    const ev = await createEvent('Budget Day', 'Nifty 50');
    const other = await createEvent('Expiry', 'Bank Nifty');
    const group = await createGroup('Gaps', 'tag=gapup');
    const idsBefore = getDatasets().map((d) => d.id).sort();

    await renameIndex('Nifty 50', 'Nifty Fifty');

    expect(getDatasets().map((d) => d.id).sort()).toEqual(idsBefore);
    expect(getDatasets().filter((d) => d.index === 'Nifty Fifty').map((d) => d.year).sort())
      .toEqual([2025, 2026]);
    expect(getCurrentDataset()).toMatchObject({ id: 'nifty-50_2026', index: 'Nifty Fifty' });
    expect(await get('sb_current_dataset')).toBe('nifty-50_2026');
    // Events filed under the index follow it; other events do not.
    expect(getEvents().find((e) => e.id === ev.id).index).toBe('Nifty Fifty');
    expect(getEvents().find((e) => e.id === other.id).index).toBe('Bank Nifty');
    expect(getGroups()).toEqual([group]);
    // Re-adding the renamed pair returns the existing journal (same
    // pre-rename id) instead of creating a duplicate.
    const again = await createDataset('Nifty Fifty', 2026);
    expect(again.id).toBe('nifty-50_2026');
    expect(getDatasets().filter((d) => d.index === 'Nifty Fifty')).toHaveLength(2);
  });

  it('refuses empty, duplicate and slug-colliding index names without writing', async () => {
    await createDataset('Bank Nifty', 2026);
    const before = await get('sb_datasets');
    await expect(renameIndex('Nifty 50', '   ')).rejects.toThrow(/required/);
    await expect(renameIndex('Nifty 50', 'bank nifty')).rejects.toThrow(/already exists/);
    await expect(renameIndex('Nifty 50', 'Bank-Nifty!')).rejects.toThrow(/already exists/);
    await expect(renameIndex('Nope', 'Whatever')).rejects.toThrow(/no longer exists/);
    expect(await get('sb_datasets')).toEqual(before);
    expect(getCurrentDataset().index).toBe('Nifty 50');
    // Same name is a no-op, not an error.
    await renameIndex('Nifty 50', 'Nifty 50');
    expect(getCurrentDataset().index).toBe('Nifty 50');
  });

  it('renames an event keeping its id; empty/duplicate refused without writing', async () => {
    const a = await createEvent('Budget Day', 'Nifty 50');
    const b = await createEvent('Expiry', 'Nifty 50');
    await renameEvent(a.id, 'Union Budget');
    expect(getEvents().find((e) => e.id === a.id).name).toBe('Union Budget');
    const before = await get('sb_events');
    await expect(renameEvent(a.id, '  ')).rejects.toThrow(/required/);
    await expect(renameEvent(a.id, 'expiry')).rejects.toThrow(/already exists/);
    await expect(renameEvent('ev-missing', 'X')).rejects.toThrow(/no longer exists/);
    expect(await get('sb_events')).toEqual(before);
    expect(getEvents().find((e) => e.id === b.id).name).toBe('Expiry');
  });

  it('backup carries the new names under the original ids', async () => {
    const ev = await createEvent('Budget Day', 'Nifty 50');
    await renameIndex('Nifty 50', 'Nifty Fifty');
    await renameEvent(ev.id, 'Union Budget');
    const out = await exportDatabase();
    expect(out).toContain('"id":"nifty-50_2026"');
    expect(out).toContain('"index":"Nifty Fifty"');
    expect(out).toContain(`"id":"${ev.id}"`);
    expect(out).toContain('"name":"Union Budget"');
  });
});
