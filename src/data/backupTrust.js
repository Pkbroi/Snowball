/* Backup trust UX helpers: the last-export record.
 *
 * Stored in localStorage under sb_last_export — deliberately NOT in
 * IndexedDB, so it is never inside a backup file (export only walks
 * sb_* IndexedDB keys in its allowlist) and importing an old backup
 * cannot resurrect a stale "last export" claim.
 *
 * The record is written when the export blob exists and the download
 * has been triggered. In the packaged app the shell reports the
 * download outcome (downloadFeedback): if the user cancels the Save
 * As dialog (or it is interrupted), the previous record is restored
 * — the line must never claim a backup was saved when it was not.
 * The outcome listener is wired at module level on first use, so the
 * revert still happens if Settings was closed in the meantime. In a
 * plain browser there is no outcome report; triggering the download
 * is the best available signal and the record stands. */
import { onDownloadDone } from './downloadFeedback.js';

export const LAST_EXPORT_KEY = 'sb_last_export';

const local = () => {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
};

/** { at: ISO string, size: bytes, filename } | null. Shape-validated:
 *  a damaged record reads as "no export yet", never crashes Settings. */
export function readLastExport() {
  try {
    const raw = local()?.getItem(LAST_EXPORT_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object') return null;
    if (typeof v.at !== 'string' || Number.isNaN(Date.parse(v.at))) return null;
    if (!Number.isFinite(v.size) || v.size < 0) return null;
    return {
      at: v.at,
      size: v.size,
      filename: typeof v.filename === 'string' ? v.filename : '',
    };
  } catch {
    return null;
  }
}

function writeLastExport(record) {
  try {
    if (record) local()?.setItem(LAST_EXPORT_KEY, JSON.stringify(record));
    else local()?.removeItem(LAST_EXPORT_KEY);
  } catch { /* best-effort: the export itself already happened */ }
}

/** "84.2 MB" / "812 KB" / "940 B" — one decimal, like the export
 *  progress step. */
export function formatBackupSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${Math.round(n)} B`;
}

/** "Last export: 28 Dec, 12:40 · 84.2 MB" (prototype wording). */
export function formatLastExport(record) {
  if (!record) return '';
  const when = new Date(record.at).toLocaleString('en-IN', {
    day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  return `Last export: ${when} · ${formatBackupSize(record.size)}`;
}

let pendingExport = null; // { filename, previous } awaiting shell outcome
let outcomeWired = false;

function wireOutcome() {
  if (outcomeWired) return;
  outcomeWired = true;
  onDownloadDone(({ filename, state }) => {
    if (!pendingExport) return;
    // The user may rename in Save As; with one export pending the
    // report is for it (same rule as downloadFeedback's revoke).
    if (filename && pendingExport.filename && filename !== pendingExport.filename
      && !String(filename).startsWith('snowball-backup-')) return;
    const { previous } = pendingExport;
    pendingExport = null;
    if (state === 'cancelled' || state === 'interrupted') {
      writeLastExport(previous); // nothing was saved: restore the old line
    }
    // completed: the record written at trigger time stands.
  });
}

/** Record a triggered export download. Returns the stored record.
 *  Call only after the blob was created AND the download triggered. */
export function recordLastExport({ size, filename, at = new Date() }) {
  const previous = readLastExport();
  const record = {
    at: (at instanceof Date ? at : new Date(at)).toISOString(),
    size,
    filename: filename ?? '',
  };
  writeLastExport(record);
  pendingExport = { filename: record.filename, previous };
  wireOutcome();
  return record;
}

/* Test seam: forget any pending outcome + wiring between specs. */
export const __resetLastExportForTests = () => {
  pendingExport = null;
  outcomeWired = false;
};
