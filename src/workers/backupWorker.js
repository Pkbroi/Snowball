/** backupWorker — backup parse/validate off the main thread.
 * Round 11: split out of imageWorker so a long backup parse (or its
 * timeout) can never kill in-flight thumbnail/medium derivation,
 * and vice versa. Message:
 *   { id, buffer, currentDataset, datasets, defaultDatasetId }
 *     → { id, ...parsed } | { id, parseError }
 * `buffer` is transferred zero-copy; text is decoded here. */
import { parseBackup } from '../data/backupParse.js';

self.onmessage = async (e) => {
  const { id, buffer, currentDataset, datasets, defaultDatasetId } = e.data || {};
  try {
    const jsonString = new TextDecoder().decode(buffer);
    const parsed = await parseBackup(jsonString, { currentDataset, datasets, defaultDatasetId });
    self.postMessage({ id, ...parsed });
  } catch (err) {
    self.postMessage({ id, parseError: String(err && err.message ? err.message : err) });
  }
};
