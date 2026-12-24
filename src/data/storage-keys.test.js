import { describe, it, expect, beforeEach, vi } from 'vitest';
import { clear } from 'idb-keyval';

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

import { initStorage } from './storage';

describe('Key scans on startup (round-2 improvement 3)', () => {
  beforeEach(async () => {
    await clear();
    await initStorage();
    globalThis.__idbKeysCalls = 0;
  });

  it('initStorage scans the keys once in total (round 15 M8)', async () => {
    await initStorage();
    // One scan total: the metadata load's key list is handed to the
    // background thumbnail load (round 15). Before that the thumbnail
    // load scanned again (two), and before round-2 improvement 3 the
    // week-doc migration ran its own scan as well (three).
    expect(globalThis.__idbKeysCalls).toBe(1);
  });
});
