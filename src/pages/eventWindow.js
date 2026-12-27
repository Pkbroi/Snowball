/* Round 14 event-grid 2D windowing math (HIGH 6).
   Pure functions so the budget behaviour is unit-testable without a
   browser: prefix sums over row heights / column widths, binary
   search for the visible span, overscan expansion that shrinks
   until the mounted-cell count fits the budget. The visible span
   itself always mounts (a window smaller than the viewport would
   show holes); the budget only trims overscan. */

export const EVENT_CELL_BUDGET = 900;

export function prefixSums(sizes) {
  const out = new Array(sizes.length + 1);
  out[0] = 0;
  for (let i = 0; i < sizes.length; i++) out[i + 1] = out[i] + sizes[i];
  return out;
}

// First index whose span ends after `pos` (start of the visible span).
function spanStart(prefix, pos) {
  let lo = 0;
  let hi = prefix.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (prefix[mid + 1] <= pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// First index whose span starts at/after `pos` (end, exclusive).
function spanEnd(prefix, pos) {
  let lo = 0;
  let hi = prefix.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (prefix[mid] < pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Visible [start, end) for a viewport span [viewStart, viewEnd) in
 *  grid layout px, expanded by overscan px on both sides. */
export function axisWindow(prefix, viewStart, viewEnd, overscan) {
  const n = prefix.length - 1;
  if (n <= 0) return { start: 0, end: 0 };
  const start = Math.max(0, spanStart(prefix, Math.max(0, viewStart - overscan)));
  const end = Math.min(n, Math.max(start, spanEnd(prefix, viewEnd + overscan)));
  return { start, end };
}

/** 2D window under a mounted-cell budget: start with full overscan,
 *  halve it until rows*cols fits (or overscan is gone). */
export function gridWindow(rowPrefix, colPrefix, view, budget = EVENT_CELL_BUDGET) {
  let overscan = 400;
  for (;;) {
    const rows = axisWindow(rowPrefix, view.top, view.bottom, overscan);
    const cols = axisWindow(colPrefix, view.left, view.right, overscan);
    const cells = (rows.end - rows.start) * (cols.end - cols.start);
    if (cells <= budget || overscan === 0) return { rows, cols, cells, overscan };
    overscan = overscan > 50 ? Math.floor(overscan / 2) : 0;
  }
}

/** Segments to render along one axis: the contiguous window plus any
 *  keep indices outside it (editing/selected/menu/lightbox cell),
 *  WITHOUT mounting everything between. Returns sorted, merged
 *  [start, end) segments. */
export function axisSegments(window, keepIndices, count) {
  const segs = [];
  const start = Math.max(0, Math.min(window.start, count));
  const end = Math.max(start, Math.min(window.end, count));
  if (end > start) segs.push([start, end]);
  for (const i of keepIndices) {
    if (i == null || i < 0 || i >= count) continue;
    if (i >= start && i < end) continue;
    segs.push([i, i + 1]);
  }
  segs.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const seg of segs) {
    const last = merged[merged.length - 1];
    if (last && seg[0] <= last[1]) last[1] = Math.max(last[1], seg[1]);
    else merged.push([...seg]);
  }
  return merged;
}

/** Round 23 B1: object-contain picture rect inside a box — the
 *  displayed picture is letterboxed, so a marks overlay must sit
 *  on this rect, not the whole frame, or marks offset/scale away
 *  from the picture whenever aspects differ. Null for bad input. */
export function containRect(boxW, boxH, natW, natH) {
  if (!(boxW > 0) || !(boxH > 0) || !(natW > 0) || !(natH > 0)) return null;
  const scale = Math.min(boxW / natW, boxH / natH);
  const width = natW * scale;
  const height = natH * scale;
  return { left: (boxW - width) / 2, top: (boxH - height) / 2, width, height };
}

/** Round 23 B3: why deleting this column is blocked, or null.
 *  Roles are positional (first/last = notes, middle = chart), so
 *  a delete must never strand chart detail in a notes column:
 *  first/last are fixed at any size (deleting one at <=2 columns
 *  used to be allowed and left detail unreachable), and deleting
 *  the last middle column (3 -> 2) is blocked while a remaining
 *  cell carries detail. Legacy <=2-column grids keep displaying
 *  exactly as before; only the stranding delete is refused. */
export function columnDeleteBlock(cols, rows, colId) {
  const idx = (cols ?? []).findIndex((c) => c.id === colId);
  if (idx < 0) return 'Column not found';
  if (cols.length <= 1) return 'Cannot delete the last column';
  if (idx === 0 || idx === cols.length - 1) return 'First and last notes columns are fixed';
  if (cols.length - 1 < 3) {
    const stranded = (rows ?? []).some((row) => cols.some((c) => {
      if (c.id === colId) return false;
      const d = row?.cells?.[c.id]?.detail;
      return d && typeof d === 'object'
        && ((typeof d.notes === 'string' && d.notes.trim() !== '')
          || (Array.isArray(d.tags) && d.tags.length > 0));
    }));
    if (stranded) return 'Deleting this column would strand chart detail in a notes column';
  }
  return null;
}
