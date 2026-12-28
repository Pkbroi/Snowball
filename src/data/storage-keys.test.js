import { describe, it, expect, beforeEach, vi } from 'vitest';
import { clear, set } from 'idb-keyval';

// Counting `keys()` calls needs a wrapper: vi.spyOn cannot touch an ESM
// module namespace ("not configurable"), so the whole idb-keyval module
// is mocked here with a pass-through that counts `keys()` invocations
// on a global. Every other export delegates to the real implementation,
// so storage behaviour is unchanged — only the count is observable.
// (This file is separate from storage.test.js so the mock touches
// nothing else.)
vi.mock('idb-keyval', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    keys: (...args) => {
      globalThis.__idbKeysCalls = (globalThis.__idbKeysCalls ?? 0) + 1;
      return actual.keys(...args);
    },
  };
});

import { initStorage, scanKeysWithPrefixes } from './storage';

describe('Key scans on startup (round-2 improvement 3)', () => {
  beforeEach(async () => {
    await clear();
    await initStorage();
    globalThis.__idbKeysCalls = 0;
  });

  it('initStorage does no full-store keys() scan (Package 2 scoped scan)', async () => {
    await initStorage();
    // Package 2: startup reads only the current dataset prefix +
    // sb_ev_* via IDBKeyRange bounds (scanKeysWithPrefixes), so
    // idb-keyval's full-store keys() is never called on the
    // normal path. (Round 15 M8 had it down to one full scan;
    // the legacy no-registry migration still full-scans, by
    // design — it needs every flat key.)
    expect(globalThis.__idbKeysCalls).toBe(0);
  });

  it('scanKeysWithPrefixes returns exactly the prefixed keys', async () => {
    await set('sb_ds_nifty-50_2026__wk_a', { v: 1 });
    await set('sb_ds_nifty-50_2025__wk_b', { v: 1 });
    await set('sb_ev_ev1__img_r1_c1', 'x');
    await set('sb_groups', []);
    const got = await scanKeysWithPrefixes(['sb_ds_nifty-50_2026__', 'sb_ev_']);
    expect(got.sort()).toEqual(['sb_ds_nifty-50_2026__wk_a', 'sb_ev_ev1__img_r1_c1']);
    // Other datasets' keys are untouched and still readable.
    await initStorage();
    const other = await scanKeysWithPrefixes(['sb_ds_nifty-50_2025__']);
    expect(other).toEqual(['sb_ds_nifty-50_2025__wk_b']);
  });
});
