// First/last event columns deletable (2027-01-01): role helpers
// + storage delete stamps roles so remaining columns keep type.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { clear } from 'idb-keyval';
import { colRoleOf, stampColumnRoles, columnDeleteBlock } from './eventColumns.js';
import {
  initStorage, createEvent, getEventGrid, saveEventGrid,
  deleteEventColumn, defaultEventGrid, exportDatabase,
} from './storage';

beforeEach(async () => {
  await clear();
  window.localStorage.clear();
  URL.createObjectURL = vi.fn(() => 'blob:mock-1');
  URL.revokeObjectURL = vi.fn();
  await initStorage();
});

describe('colRoleOf / stampColumnRoles', () => {
  it('unstamped grids read positionally; stored role wins anywhere', () => {
    const cols = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    expect(cols.map((c, i) => colRoleOf(c, i, 3))).toEqual(['notes', 'chart', 'notes']);
    expect(colRoleOf({ id: 'x', role: 'chart' }, 0, 3)).toBe('chart');
    expect(colRoleOf({ id: 'x', role: 'notes' }, 1, 3)).toBe('notes');
    expect(colRoleOf({ id: 'x', role: 'bogus' }, 1, 3)).toBe('chart'); // invalid ignored
    expect(colRoleOf({ id: 'x' }, 0, 1)).toBe('notes');
  });
  it('stamp writes effective roles, preserves other fields', () => {
    const stamped = stampColumnRoles([
      { id: 'a', w: 80, heading: 'Week' },
      { id: 'b', w: 225, heading: 'Open', future: 1 },
      { id: 'c', w: 260, role: 'chart' },
    ]);
    expect(stamped).toEqual([
      { id: 'a', w: 80, heading: 'Week', role: 'notes' },
      { id: 'b', w: 225, heading: 'Open', future: 1, role: 'chart' },
      { id: 'c', w: 260, role: 'chart' },
    ]);
  });
  it('only the last remaining column is protected', () => {
    const cols = [{ id: 'a' }, { id: 'b' }];
    expect(columnDeleteBlock(cols, [], 'a')).toBeNull();
    expect(columnDeleteBlock(cols, [], 'b')).toBeNull();
    expect(columnDeleteBlock([{ id: 'a' }], [], 'a')).toMatch(/last column/);
  });
  it('default grid carries explicit roles', () => {
    expect(defaultEventGrid().cols.map((c) => c.role))
      .toEqual(['notes', 'chart', 'chart', 'chart', 'chart', 'chart', 'notes']);
  });
});

describe('deleteEventColumn role transition', () => {
  it('deleting first then last keeps chart columns chart, content intact', async () => {
    const ev = await createEvent('Budget', 'Nifty 50');
    const g = await getEventGrid(ev.id);
    // Simulate a pre-role grid: strip roles, add content/headings.
    g.cols = g.cols.map((c, i) => { const x = { ...c, heading: `H${i + 1}` }; delete x.role; return x; });
    g.rows[0].cells = {
      c1: { t: 'text', v: 'week note' },
      c2: { t: 'image', detail: { notes: '<p>open</p>', tags: ['gapup'] } },
      c7: { t: 'text', v: 'remark' },
    };
    await saveEventGrid(ev.id, g);

    const afterFirst = await deleteEventColumn(ev.id, () => g, 'c1');
    expect(afterFirst.cols.map((c) => c.id)).toEqual(['c2', 'c3', 'c4', 'c5', 'c6', 'c7']);
    expect(afterFirst.cols.map((c) => c.role))
      .toEqual(['chart', 'chart', 'chart', 'chart', 'chart', 'notes']);
    expect(afterFirst.cols.map((c) => c.heading)).toEqual(['H2', 'H3', 'H4', 'H5', 'H6', 'H7']);
    expect(afterFirst.cols.map((c) => c.w)).toEqual([225, 225, 225, 225, 225, 260]);
    expect(afterFirst.rows[0].cells.c2.detail.tags).toEqual(['gapup']);
    expect(afterFirst.rows[0].cells.c7).toEqual({ t: 'text', v: 'remark' });

    const afterLast = await deleteEventColumn(ev.id, () => afterFirst, 'c7');
    expect(afterLast.cols.map((c) => c.role))
      .toEqual(['chart', 'chart', 'chart', 'chart', 'chart']);
    const stored = await getEventGrid(ev.id);
    expect(stored.cols.map((c) => c.id)).toEqual(['c2', 'c3', 'c4', 'c5', 'c6']);
    expect(stored.rows[0].cells.c2.detail.notes).toBe('<p>open</p>');

    // Roles ride the backup export.
    const out = await exportDatabase();
    expect(out).toContain('"role":"chart"');
  });

  it('deletes down to one column and refuses the last', async () => {
    const ev = await createEvent('Small', 'Nifty 50');
    let g = {
      v: 1,
      cols: [{ id: 'a', w: 111 }, { id: 'b', w: 222 }, { id: 'c', w: 333 }],
      rows: [{ id: 'x', h: 99, cells: { b: { t: 'text', v: 'keep' } } }],
      locked: true,
    };
    await saveEventGrid(ev.id, g);
    // Round 26 A5: storage itself refuses while locked.
    const lockedRefused = await deleteEventColumn(ev.id, () => g, 'a');
    expect(lockedRefused.cols).toHaveLength(3);
    g = { ...g, locked: false };
    await saveEventGrid(ev.id, g);
    g = await deleteEventColumn(ev.id, () => g, 'a');
    expect(g.cols.map((c) => [c.id, c.role])).toEqual([['b', 'chart'], ['c', 'notes']]);
    g = await deleteEventColumn(ev.id, () => g, 'c');
    expect(g.cols.map((c) => [c.id, c.role, c.w])).toEqual([['b', 'chart', 222]]);
    expect(g.rows[0].cells.b).toEqual({ t: 'text', v: 'keep' });
    const refused = await deleteEventColumn(ev.id, () => g, 'b');
    expect(refused.cols).toHaveLength(1);
  });
});
