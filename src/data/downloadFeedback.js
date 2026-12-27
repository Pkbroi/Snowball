/* Round 16: download completion feedback + revoke-on-done.
   In the packaged app the main process reports every finished
   download through the preload bridge (window.snowballDownloads):
   filename, saved path, state. That lets Settings show where the
   backup actually landed, and lets blob URLs be revoked when the
   download is DONE instead of on the old fixed timer (1s raced
   large files in round 15; 60s held the blob long past need).
   In a plain browser (dev) there is no bridge: the 60s timer
   fallback keeps the round-15 behaviour. */

// Round 25 C-L18: suggested download name is length-capped,
// trailing dots/spaces trimmed, and always ends .png (PNG bytes
// must not land under a .jpg name from a long event/week label).
export function sanitizeDownloadName(name) {
  let base = String(name ?? 'Snowball chart').replace(/\.png$/i, '');
  base = base.replace(/[\\/:*?"<>|]+/g, '-').replace(/[.\s]+$/, '').trim() || 'Snowball chart';
  if (base.length > 176) base = base.slice(0, 176).replace(/[.\s]+$/, '');
  return `${base}.png`;
}


const FALLBACK_REVOKE_MS = 60000;
const pending = []; // [{ filename, url, timer }]
let bridgeWired = false;

function revoke(entry) {
  const i = pending.indexOf(entry);
  if (i >= 0) pending.splice(i, 1);
  clearTimeout(entry.timer);
  try { URL.revokeObjectURL(entry.url); } catch { /* already revoked */ }
}

function wireBridge() {
  if (bridgeWired) return;
  const bridge = typeof window !== 'undefined' ? window.snowballDownloads : null;
  if (!bridge?.onDone) return;
  bridgeWired = true;
  bridge.onDone(({ filename }) => {
    // Match by filename; the user may rename in the Save As dialog,
    // so fall back to the oldest pending download (downloads are
    // effectively one-at-a-time from this UI).
    // Round 24 C-M8: the rename fallback only fires when exactly
    // one download is pending — with several, guessing revoked
    // the wrong blob URL.
    const entry = pending.find((p) => p.filename === filename)
      || (pending.length === 1 ? pending[0] : null);
    if (entry) revoke(entry);
  });
}

/** Track a blob download the page just started: revoke its URL when
 *  the shell reports completion, or after the fallback timer when
 *  there is no shell (browser dev) / the report never arrives. */
export function trackDownload(url, filename) {
  wireBridge();
  const entry = { filename, url, timer: null };
  entry.timer = setTimeout(() => revoke(entry), FALLBACK_REVOKE_MS);
  pending.push(entry);
  return entry;
}

/** Subscribe to finished downloads (saved-path feedback). Returns an
 *  unsubscribe function; a no-op outside the packaged shell. */
export function onDownloadDone(callback) {
  const bridge = typeof window !== 'undefined' ? window.snowballDownloads : null;
  if (!bridge?.onDone || typeof callback !== 'function') return () => {};
  return bridge.onDone(callback);
}

/* Test seam: how many downloads are still holding a blob URL. */
export const pendingDownloadCount = () => pending.length;
