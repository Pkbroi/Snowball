// Round 19 (B-M2): the journal's module-level group/all-years scan
// cache is keyed by getSearchDataVersion() — pin that membership-
// changing writers bump it, so a cached scan can never go stale.
import { describe, it, expect, beforeEach } from 'vitest';
import { clear } from 'idb-keyval';
import {
  initStorage, getSearchDataVersion, setTags, setNotes, setExtraWeeks,
} from './storage';

const CURRENT = { id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 };
const OPTS = { currentDataset: CURRENT, datasets: [CURRENT], defaultDatasetId: CURRENT.id };

describe('round 19 scan-cache version', () => {
  beforeEach(async () => {
    await clear();
    await initStorage(OPTS);
  });

  it('bumps on tag/notes/week writes', () => {
    const v0 = getSearchDataVersion();
    setTags('week-1', 'Monday', ['gapup']);
    const v1 = getSearchDataVersion();
    expect(v1).toBeGreaterThan(v0);
    setNotes('week-1', 'Monday', '<p>hello</p>');
    expect(getSearchDataVersion()).toBeGreaterThan(v1);
    const v2 = getSearchDataVersion();
    setExtraWeeks([{ id: 'week-1', weekStart: '', weekEnd: '', remarks: '', days: [], isCustom: true }]);
    expect(getSearchDataVersion()).toBeGreaterThan(v2);
  });
});
