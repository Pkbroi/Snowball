/* View state that survives an app restart (ledger B17).
 *
 * Search, All-years, the selected group/event, Evaluation mode,
 * zoom, date filter, scroll places and the return-from-cell target
 * used to live in sessionStorage, so closing and reopening the app
 * reset the journal to a plain single-year Charts view at the top.
 * They now live in localStorage under the SAME keys: a restart
 * restores exactly what a reload restored. Callers keep their own
 * validation (round 25 B17: stale group/event ids, malformed date
 * filters and out-of-range zoom are dropped at read time), so a
 * value that no longer matches the data cannot hijack the view.
 *
 * Legacy migration: a value still in sessionStorage (written by a
 * build before this change, in the same session) is the freshest
 * copy, so it wins once, is copied to localStorage, and the session
 * copy is removed. Writes always go to localStorage and clear any
 * session copy, so a cleared value can never resurrect from the
 * legacy store. Removal clears both stores.
 *
 * Deliberately NOT here: sb_kb_focus (keyboard focus restore) stays
 * session-only — it is a transient "where the cursor was" hint for
 * returning from a cell in the same session, not a view the user
 * chose, and restoring focus days later would hijack fresh
 * navigation. */

const store = (name) => {
  try {
    return typeof window !== 'undefined' ? window[name] : null;
  } catch {
    return null; // storage disabled / opaque origin: view state is best-effort
  }
};

export function readViewState(key) {
  const session = store('sessionStorage');
  const local = store('localStorage');
  try {
    const legacy = session?.getItem(key);
    if (legacy != null) {
      // Migrate once: the session copy is from this session (or a
      // pre-upgrade build) and is fresher than anything local.
      try { local?.setItem(key, legacy); } catch { /* quota: keep reading it */ }
      try { session?.removeItem(key); } catch { /* ignore */ }
      return legacy;
    }
    return local?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function writeViewState(key, value) {
  try { store('localStorage')?.setItem(key, String(value)); } catch { /* best-effort */ }
  try { store('sessionStorage')?.removeItem(key); } catch { /* ignore */ }
}

export function removeViewState(key) {
  try { store('localStorage')?.removeItem(key); } catch { /* ignore */ }
  try { store('sessionStorage')?.removeItem(key); } catch { /* ignore */ }
}
