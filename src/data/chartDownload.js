import {
  chartDownloadError, exportChartPng, loadChartImage,
} from './exportChart.js';

export { chartDownloadError };

/* Fullscreen chart download orchestration (journal detail and
   event detail share ChartLightbox, so both paths run this).
 *
 * The reported failure: in the packaged Electron app the chart
 * displayed fine, yet download alerted "Could not download the
 * chart. Please try again." The old code opened
 * window.showSaveFilePicker first and THREW any non-AbortError
 * rejection — no fallback. In Electron (file:// origin, deny-all
 * permission handlers in main.cjs) the File System Access picker
 * can exist yet refuse with SecurityError / NotAllowedError,
 * while a plain anchor blob download works: main's will-download
 * handler shows the Save As dialog for it, exactly as the backup
 * export already relies on. In Electron the picker dialog can
 * actually open and accept a filename, then createWritable is
 * refused — falling back then showed a SECOND Save dialog after
 * the user had already saved once (reported 2027-01-01). So in
 * Electron (preload bridge present) the picker is never opened:
 * anchor only, exactly one will-download Save As per click. In a
 * plain browser a picker refusal before any handle exists falls
 * back to the anchor; once a handle exists (dialog shown), no
 * fallback ever runs. Only an AbortError (the user cancelling
 * the picker) is silent, as before.
 *
 * Every other failure names its stage in the alert — original
 * unavailable / decode / too large / PNG encode / write — instead
 * of one generic message that hid which step broke. */

export const isAbortError = (e) => e?.name === 'AbortError';

/** The picker to use, or undefined for anchor-only. Electron is
 *  detected by the preload bridge (window.snowballDownloads):
 *  there the anchor download reaches will-download's Save As, and
 *  opening showSaveFilePicker first risks the double dialog
 *  above. Bound to the window (platform receiver requirement). */
export function pickSaveFilePicker(win) {
  if (!win || win.snowballDownloads) return undefined;
  return typeof win.showSaveFilePicker === 'function'
    ? win.showSaveFilePicker.bind(win)
    : undefined;
}

/** The alert text for a failed download: the staged message when
 *  the failure carries one, the old generic line otherwise. */
export function downloadErrorMessage(e) {
  return e?.userMessage || 'Could not download the chart. Please try again.';
}

/** Build the PNG blob: read the stored original, load it
 *  display-proven (see loadChartImage), composite at native size
 *  with marks baked in (see exportChartPng). */
export async function createChartPngBlob({
  getOriginalUrl, annotations, displayedWidth, createImage, loadTimeoutMs,
}) {
  let url;
  try {
    url = await getOriginalUrl();
  } catch (e) {
    throw chartDownloadError(
      'original',
      'Could not download the chart: the original chart could not be read from storage, so no PNG was created. The chart in your journal is unchanged — please try again.',
      e,
    );
  }
  if (!url) {
    throw chartDownloadError(
      'original',
      'Could not download the chart: the original chart could not be found in storage, so no PNG was created. The chart in your journal is unchanged.',
    );
  }
  const img = await loadChartImage(url, { createImage, timeoutMs: loadTimeoutMs });
  return exportChartPng(img, annotations, displayedWidth);
}

const writeError = (cause) => chartDownloadError(
  'write',
  'Could not download the chart: the PNG was created but could not be written to the file you picked. Check that the folder is writable and the disk is not full, then try again. Any existing file was left untouched.',
  cause,
);

/** Write the blob through a picker handle. Any write/close
 *  failure aborts the writable, so the picked file is left
 *  untouched instead of truncated to the partial write. No
 *  fallback after this point: a handle means the Save dialog
 *  was already shown, and an anchor fallback would show a
 *  second one. */
export async function writeBlobToHandle(handle, blob) {
  let writable = null;
  try {
    writable = await handle.createWritable();
  } catch (e) {
    if (isAbortError(e)) throw e;
    throw writeError(e);
  }
  try {
    await writable.write(blob);
    await writable.close();
  } catch (e) {
    try { await writable.abort(); } catch { /* already closed/aborted */ }
    if (isAbortError(e)) throw e;
    throw writeError(e);
  }
}

/** Run one chart download. Deliberately NOT an async function:
 *  the Save As picker must open synchronously inside the click
 *  gesture (the export can take seconds; by then the
 *  user-activation window has expired and the picker may be
 *  refused for that reason alone). The export runs while the
 *  dialog is open; cancelling discards it. No writable is
 *  created until the blob exists, so a failed export never
 *  truncates the file the user picked.
 *
 *  showSaveFilePicker must be bound by the caller (the platform
 *  method requires its window receiver). anchorDownload(blob,
 *  suggestedName) starts the plain download — in Electron that
 *  is what reaches will-download and its Save As dialog.
 *
 *  Resolves { status: 'picker' | 'anchor' | 'fallback' |
 *  'cancelled' }; rejects with a staged chartDownloadError. */
export function runChartDownload({
  suggestedName, exportBlob, showSaveFilePicker, anchorDownload, onPickerRefused,
}) {
  let pickerPromise = null;
  if (typeof showSaveFilePicker === 'function') {
    try {
      pickerPromise = Promise.resolve(showSaveFilePicker({
        suggestedName,
        types: [{ description: 'PNG image', accept: { 'image/png': ['.png'] } }],
      }));
    } catch (e) {
      pickerPromise = Promise.reject(e);
    }
    // Handled below via allSettled; this only silences the
    // unhandled-rejection warning if the export throws first.
    pickerPromise.catch(() => {});
  }
  let exportPromise;
  try {
    exportPromise = Promise.resolve(exportBlob());
  } catch (e) {
    exportPromise = Promise.reject(e);
  }
  exportPromise.catch(() => {});

  return (async () => {
    const [pickerResult, exportResult] = await Promise.allSettled([
      pickerPromise ?? Promise.resolve(null),
      exportPromise,
    ]);
    // Cancelling the Save As dialog just leaves the lightbox as
    // it was — even if the export also failed.
    if (pickerResult.status === 'rejected' && isAbortError(pickerResult.reason)) {
      return { status: 'cancelled' };
    }
    // A failed export is the actionable failure, picker refusal
    // or not: there is no PNG to fall back with.
    if (exportResult.status === 'rejected') throw exportResult.reason;
    const blob = exportResult.value;

    const fallBackToAnchor = async (pickerError) => {
      if (pickerError) onPickerRefused?.(pickerError);
      try {
        await anchorDownload(blob, suggestedName);
      } catch (e) {
        if (isAbortError(e)) return { status: 'cancelled' };
        throw chartDownloadError(
          'write',
          'Could not download the chart: the PNG was created but the save could not be started. Please try again.',
          e,
        );
      }
      return pickerError
        ? { status: 'fallback', pickerError }
        : { status: 'anchor' };
    };

    if (pickerResult.status === 'fulfilled' && pickerResult.value) {
      try {
        await writeBlobToHandle(pickerResult.value, blob);
        return { status: 'picker' };
      } catch (e) {
        if (isAbortError(e)) return { status: 'cancelled' };
        // Dialog already shown: never fall back (second dialog).
        throw e;
      }
    }
    // No picker API, a picker that resolved no handle, or a
    // non-Abort picker refusal: anchor download. In Electron
    // this still asks Save As every time (will-download).
    return fallBackToAnchor(
      pickerResult.status === 'rejected' ? pickerResult.reason : null,
    );
  })();
}
