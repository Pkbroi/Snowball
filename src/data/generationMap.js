/**
 * Bounded generation map (round 28 C8).
 *
 * Per-key generation counters (dataset / event / group-thumb epoch)
 * guard async writes and loads: a caller captures generation(id)
 * before an await and drops its result if the value changed (the
 * dataset/event/cell was wiped, deleted or replaced meanwhile).
 * The plain Maps behind them grew one entry per id ever touched
 * and were never pruned — tiny, but session-unbounded.
 *
 * Pruning a plain counter map is NOT safe: capture 0 for a fresh
 * id, delete it (bump to 1), prune the entry, recreate the id —
 * generation reads 0 again and the pre-delete write lands in the
 * recreated dataset. So values here come from one monotonic
 * sequence, and absent ids read a `floor` that only ever moves to
 * a fresh sequence value nobody has captured:
 *  - bump(id) assigns ++seq (never a per-key count);
 *  - pruning the oldest entries (past `max`) sets floor = ++seq,
 *    so every capture taken before the prune — whether it read an
 *    assigned value or the old floor — now mismatches;
 *  - clear() drops all entries and likewise raises the floor, so
 *    in-flight captures from before the clear stay stale.
 * A capture can therefore only match while its entry (or the
 * floor it read) is untouched — exactly the old semantics, with
 * at most `max` entries retained.
 */
export function createGenerationMap({ max = 512 } = {}) {
  const entries = new Map(); // id -> assigned sequence value, oldest first
  let seq = 0;
  let floor = 0;
  const cap = Math.max(1, max);
  return {
    get(id) {
      return entries.get(id) ?? floor;
    },
    bump(id) {
      entries.delete(id); // re-insert as newest
      entries.set(id, ++seq);
      while (entries.size > cap) {
        entries.delete(entries.keys().next().value);
        floor = ++seq; // fresh value: pre-prune captures mismatch
      }
      return entries.get(id);
    },
    clear() {
      entries.clear();
      floor = ++seq;
    },
    get size() {
      return entries.size;
    },
  };
}
