import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { clear, get } from 'idb-keyval';

// Scan fix #3: a failed week-doc write used to vanish silently — the
// chain's .catch only logged it, the UI had already said "Saved ✓",
// and the unload stash skipped the week (no pending timer, not queued).
// The mock fails IndexedDB `set` for week-document keys while
// globalThis.__failWk is set, so the failure, the retry, the listener
// notification and the unload stash can all be exercised.
vi.mock('idb-keyval', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    set: (key, value) => {
      if (globalThis.__failWk && typeof key === 'string' && key.includes('wk_')) {
        throw new Error('simulated IndexedDB failure');
      }
      if (globalThis.__deferWk && typeof key === 'string' && key.includes('wk_')) {
        // Stall the write mid-flight: the caller holds the promise until
        // globalThis.__releaseWk() is called.
        return new Promise((resolve, reject) => {
          globalThis.__releaseWk = () => actual.set(key, value).then(resolve, reject);
        });
      }
      if (typeof key === 'string' && key.includes('wk_')) {
        globalThis.__wkPuts = (globalThis.__wkPuts ?? 0) + 1;
      }
      return actual.set(key, value);
    },
  };
});

import { initStorage, setNotes, getNotes, flushAllWeekDocs, getFailedWeekSaves, onWeekSaveStatus } from './storage';

const WEEK = '2026-11-23';
const DAY = 'Monday';
const WK_KEY = 'sb_ds_nifty-50_2026__wk_2026-11-23';

describe('Failed week-doc saves (scan fix #3)', () => {
  let statusCalls = [];
  let unsubscribe = null;

  beforeEach(async () => {
    await clear();
    window.localStorage.clear();
    globalThis.__failWk = false;
    globalThis.__wkPuts = 0;
    await initStorage();
    statusCalls = [];
    unsubscribe = onWeekSaveStatus((failed) => statusCalls.push([...failed]));
  });

  afterEach(() => {
    unsubscribe?.();
    globalThis.__failWk = false;
    globalThis.__deferWk = false;
    globalThis.__releaseWk = null;
  });

  it('a failed write is recorded, notifies listeners, and a later flush retries it', async () => {
    globalThis.__failWk = true;
    setNotes(WEEK, DAY, '<p>important note</p>');
    await flushAllWeekDocs();
    // The write failed: the week is recorded and the listener was told.
    expect(getFailedWeekSaves()).toEqual([WEEK]);
    expect(statusCalls).toContainEqual([WEEK]);
    expect(globalThis.__wkPuts).toBe(0);

    // The failure does not lose the edit in memory, and a later flush
    // (writes working again) retries it and clears the failure.
    globalThis.__failWk = false;
    await flushAllWeekDocs();
    expect(getFailedWeekSaves()).toEqual([]);
    expect(statusCalls).toContainEqual([]);
    expect(globalThis.__wkPuts).toBe(1);
    const doc = await get(WK_KEY);
    expect(doc.days[DAY].notes).toBe('<p>important note</p>');
  });

  it('a failed write is stashed at unload and replayed on the next load', async () => {
    globalThis.__failWk = true;
    setNotes(WEEK, DAY, '<p>unload note</p>');
    await flushAllWeekDocs();
    expect(getFailedWeekSaves()).toEqual([WEEK]);
    expect(await get(WK_KEY)).toBeUndefined();

    // Unload: the stash must include the failed week even though no
    // debounce timer is pending and no chain step is queued.
    window.dispatchEvent(new window.Event('beforeunload'));
    const stashed = JSON.parse(window.localStorage.getItem('sb_pending_week_saves'));
    expect(stashed.entries[WK_KEY].value.days[DAY].notes).toBe('<p>unload note</p>');

    // Writes working again: the next load replays the stash into
    // IndexedDB before anything reads the week docs.
    globalThis.__failWk = false;
    await initStorage();
    const doc = await get(WK_KEY);
    expect(doc.days[DAY].notes).toBe('<p>unload note</p>');
    expect(getNotes(WEEK, DAY)).toBe('<p>unload note</p>');
  });

  it('a save in flight at unload is stashed too', async () => {
    globalThis.__deferWk = true;
    setNotes(WEEK, DAY, '<p>in-flight note</p>');
    // The 500ms debounce fires and the write starts, then stalls on
    // the deferred IndexedDB put — the chain step is in flight.
    await new Promise((r) => setTimeout(r, 700));
    expect(await get(WK_KEY)).toBeUndefined();

    // Unload: the stash must include the in-flight week (the old
    // condition skipped it — no timer, not queued).
    window.dispatchEvent(new window.Event('beforeunload'));
    const stashed = JSON.parse(window.localStorage.getItem('sb_pending_week_saves'));
    expect(stashed.entries[WK_KEY].value.days[DAY].notes).toBe('<p>in-flight note</p>');

    // Release the stalled write; it lands as well.
    globalThis.__deferWk = false;
    await globalThis.__releaseWk();
    await flushAllWeekDocs();
    const doc = await get(WK_KEY);
    expect(doc.days[DAY].notes).toBe('<p>in-flight note</p>');
  });
});
