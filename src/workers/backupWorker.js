/** backupWorker — backup parse/validate off the main thread.
 * Round 11: split out of imageWorker so a long backup parse (or its
 * timeout) can never kill in-flight thumbnail/medium derivation,
 * and vice versa. Message:
 *   { id, buffer, currentDataset, datasets, defaultDatasetId,
 *     currentGroups, currentEvents }
 *     → { id, ...parsed } | { id, parseError }
 *     → { id, heartbeat: true } every 5s while working (round 15 M6:
 *       the main thread extends the deadline on each beat, so a
 *       large-but-alive parse is never killed by a fixed cap and
 *       re-parsed on the main thread; 60s of silence = stuck).
 * `buffer` is transferred zero-copy; text is decoded here.
 * Round 15 also forwards currentGroups/currentEvents — they were in
 * the payload but never destructured, so the round-13 single-dataset
 * merge ran against empty lists on the worker path. */
import { parseBackup } from '../data/backupParse.js';

self.onmessage = async (e) => {
  const { id, buffer, currentDataset, datasets, defaultDatasetId, currentGroups, currentEvents, currentGroupsRaw, currentEventsRaw } = e.data || {};
  const beat = setInterval(() => {
    try { self.postMessage({ id, heartbeat: true }); } catch { /* main gone */ }
  }, 5000);
  try {
    const jsonString = new TextDecoder().decode(buffer);
    const parsed = await parseBackup(jsonString, {
      currentDataset, datasets, defaultDatasetId, currentGroups, currentEvents, currentGroupsRaw, currentEventsRaw,
    });
    self.postMessage({ id, ...parsed });
  } catch (err) {
    self.postMessage({ id, parseError: String(err && err.message ? err.message : err) });
  } finally {
    clearInterval(beat);
  }
};
