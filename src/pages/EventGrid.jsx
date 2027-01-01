import { forwardRef, lazy, memo, Suspense, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { showAlert, showConfirm } from '../components/appDialogQueue.js';
import { getEventCellImage, getEventCellMediumImage, healEventMediumTier, getEventCellOriginalUrl, getEventGrid, saveEventGrid, scheduleEventGridSave, revokeEventCellImages, releaseEventCellImage, setEventCellImage, deleteEventCellImage, deleteEventColumn, deleteEventRow, onEventSaveStatus, getFailedEventSaves, healEventThumbTier, normalizeRichTextHtml, fileToDataUrl } from '../data/storage.js';
import { sanitizeAnnotations, validateDecodableImage, drainTruncationWarnings } from '../data/exportChart.js';
import { sanitizeRichTextHtml, createBlobInlineQueue } from '../data/sanitizeHtml.js';
import ChartLightbox from '../components/ChartLightbox.jsx';
import ReadOnlyMarks from '../components/ReadOnlyMarks.jsx';
import { openMenuFromKeyboard, useMenuPattern } from '../components/useDialogTrap.js';
import { prefixSums, gridWindow, axisSegments, containRect, columnDeleteBlock, EVENT_CELL_BUDGET } from './eventWindow.js';
import { parseSearchQuery } from '../data/searchQuery.js';
import { findEventMatches } from '../data/eventSearch.js';
import { readViewState, writeViewState, removeViewState } from '../data/viewState.js';
import { colRoleOf, stampColumnRoles } from '../data/eventColumns.js';

const NotesEditor = lazy(() => import('./NotesEditor.jsx'));
// Replica roles: notes columns are typed text, chart columns
// carry a detail page. A column's stored role wins; grids from
// before roles were stored read positionally (first/last notes,
// middle chart). Delete/add stamp roles first, so first/last
// columns delete like any other and the rest keep their type
// (see data/eventColumns.js).
const cellDetail = (cell) => {
  const seen = new Set();
  const tags = [];
  if (Array.isArray(cell?.detail?.tags)) {
    for (const t of cell.detail.tags) {
      if (typeof t !== 'string') continue;
      const k = t.toLowerCase();
      if (seen.has(k)) continue; // A-L1: duplicates merge, journal-style
      seen.add(k);
      tags.push(t);
    }
  }
  return {
    notes: typeof cell?.detail?.notes === 'string' ? cell.detail.notes : '',
    tags,
  };
};

/* ── Event grid ──
   The freeform grid for one event: plain boxes, no names, no day
   headers, no Week/Remarks columns. Rows always span every column
   (the grid starts 7 columns wide, 2 rows tall). The header + button
   adds a row; right-click a cell to add a column to its left or
   right, or to delete the column / row the cell sits in (each delete
   asks first); drag a grid line — the right edge of a cell, or the
   bottom edge of a row — to resize that column or row; click a cell to type
   text or numbers into it; drop a picture onto a cell, or click the
   cell and paste one, to store it there; click a picture to select
   it, then the × at its top-right to delete it (asks first).
   Double-click a picture to open it fullscreen with the same
   annotation toolkit as the detail page (ChartLightbox); marks are
   stored in the cell ({ t:'image', ann }) and show read-only on the
   cell picture. The lock button in the grid header locks the
   row/column adjustments (grid.locked, persisted per event): while
   locked, resize handles and the structural context-menu actions are
   off, and the header + adds a row with the last row's height;
   content editing (typing, paste, drop, marks) stays available.
   Cell images are stored as original Blobs, never re-encoded.
   The search bar speaks the journal search language over text
   cells, column headings and chart-cell detail notes/tags (see
   eventSearch.js), highlighting matches in the same blue as search
   marking elsewhere, with a count + prev/next jump pill in the
   header. The grid owns its own state and persists each
   change; the parent only opens/closes the event. */

const MIN_COL_W = 60;
const MIN_ROW_H = 40;
const MAX_COL_W = 10000;
const MAX_ROW_H = 10000;
const MAX_COLS = 500;
const MAX_ROWS = 500;

const setCellIn = (g, rowId, colId, cell) => ({
  ...g,
  rows: g.rows.map((r) => {
    if (r.id !== rowId) return r;
    const cells = { ...r.cells };
    if (cell) cells[colId] = cell;
    else delete cells[colId];
    return { ...r, cells };
  }),
});

const stripColumn = (g, colId) => {
  if (!g.cols.some((c) => c.id === colId)) return g;
  return {
    ...g,
    cols: stampColumnRoles(g.cols).filter((c) => c.id !== colId),
    rows: g.rows.map((row) => {
      if (!(colId in row.cells)) return row;
      const cells = { ...row.cells };
      delete cells[colId];
      return { ...row, cells };
    }),
  };
};

const stripRow = (g, rowId) => (
  g.rows.some((r) => r.id === rowId)
    ? { ...g, rows: g.rows.filter((r) => r.id !== rowId) }
    : g
);

/* MED 18: filter/clamp a loaded grid before it renders. A damaged or
   imported grid doc can carry null cells, ann:[null], duplicate
   row/column ids and huge w/h — each used to crash the render
   (cell.v.toLowerCase, ann.length on a non-array) or lay out a
   kilometre-wide column. Valid grids pass through value-identical.
   Round 21 C-M8/A-M17: the 500x500 caps and duplicate/invalid drops
   warn through `onWarn` (load points pass it; the next save persists
   the cut, so silence was data loss), and unknown fields — grid,
   column, row, cell, unknown cell types, cells under unknown
   columns — are preserved verbatim instead of dropped on the next
   save, like week-doc extras. Render guards already tolerate
   unknown cell types (only t:'text'/'image' render content). */
const sanitizeEventGrid = (g, onWarn = null) => {
  const fallback = {
    v: 1,
    cols: [{ id: 'c1', w: 180 }],
    rows: [{ id: 'r1', h: 120, cells: {} }],
  };
  if (!g || typeof g !== 'object' || !Array.isArray(g.cols) || !Array.isArray(g.rows)) return fallback;
  const warn = (msg) => { if (onWarn) onWarn(msg); };
  const seenCols = new Set();
  const cols = [];
  let droppedCols = 0;
  for (const c of g.cols) {
    if (cols.length >= MAX_COLS) { droppedCols++; continue; }
    if (!c || typeof c !== 'object' || c.id == null || c.id === '') { droppedCols++; continue; }
    const id = String(c.id);
    if (seenCols.has(id)) { droppedCols++; continue; }
    seenCols.add(id);
    cols.push({ ...c, id, w: Number.isFinite(c.w) ? Math.max(MIN_COL_W, Math.min(MAX_COL_W, c.w)) : 180, ...(c.heading != null ? { heading: typeof c.heading === 'string' ? c.heading : '' } : {}) });
  }
  if (!cols.length) return fallback;
  if (g.cols.length > MAX_COLS) {
    warn(`This event grid had ${g.cols.length} columns, over the ${MAX_COLS}-column limit, so only the first ${MAX_COLS} columns were kept. The rest could not be kept.`);
  } else if (droppedCols > 0) {
    warn(`${droppedCols} damaged or duplicate column(s) in this event grid could not be kept.`);
  }
  const seenRows = new Set();
  const rows = [];
  let droppedRows = 0;
  for (const r of g.rows) {
    if (rows.length >= MAX_ROWS) { droppedRows++; continue; }
    if (!r || typeof r !== 'object' || r.id == null || r.id === '') { droppedRows++; continue; }
    const id = String(r.id);
    if (seenRows.has(id)) { droppedRows++; continue; }
    seenRows.add(id);
    const cells = {};
    if (r.cells && typeof r.cells === 'object') {
      for (const [colId, cell] of Object.entries(r.cells)) {
        if (!cell || typeof cell !== 'object') continue;
        if (cell.t === 'text' || cell.t === 'image') {
          // Round 22 A-L2: damaged detail/empty shapes used to
          // vanish silently on load+next save (import rejected
          // them, load said nothing). Normalise behaviour-
          // preserving, coerce readable scalars, and warn about
          // anything dropped — the next save persists the cut.
          const { detail, empty, ...rest } = cell;
          let cleanDetail;
          if (detail != null) {
            if (typeof detail !== 'object' || Array.isArray(detail)) {
              warn('An event cell had damaged detail data (notes/tags) that could not be read, so it was removed. The cell and its picture were kept.');
            } else {
              cleanDetail = { ...detail };
              if (detail.notes != null && typeof detail.notes !== 'string') {
                if (typeof detail.notes === 'number' || typeof detail.notes === 'boolean') {
                  cleanDetail.notes = String(detail.notes);
                  warn('An event cell detail note was stored as a non-text value and was converted to text.');
                } else {
                  delete cleanDetail.notes;
                  warn('An event cell detail note was damaged and could not be read, so it was removed.');
                }
              }
              if (detail.tags != null) {
                if (!Array.isArray(detail.tags)) {
                  delete cleanDetail.tags;
                  warn('An event cell detail tag list was damaged and could not be read, so it was removed.');
                } else {
                  const rawTags = detail.tags;
                  const coerced = [];
                  let droppedTags = 0;
                  for (const t of rawTags) {
                    if (typeof t === 'string') coerced.push(t);
                    else if (typeof t === 'number' || typeof t === 'boolean') coerced.push(String(t));
                    else droppedTags++;
                  }
                  if (droppedTags || coerced.length !== rawTags.length
                    || rawTags.some((t) => typeof t !== 'string')) {
                    warn('An event cell had damaged detail tags; readable tags were kept as text and unreadable ones were removed.');
                  }
                  const seenTags = new Set();
                  const deduped = coerced.filter((t) => {
                    const k = t.toLowerCase();
                    if (seenTags.has(k)) return false;
                    seenTags.add(k);
                    return true;
                  });
                  if (deduped.length !== coerced.length) {
                    warn('An event cell had duplicate detail tags, so the duplicates were merged into one.');
                  }
                  cleanDetail.tags = deduped;
                }
              }
              // Render-normalised notes/tags (defaults filled),
              // unknown detail fields preserved.
              cleanDetail = { ...cleanDetail, ...cellDetail({ detail: cleanDetail }) };
            }
          }
          if (empty != null && typeof empty !== 'boolean') {
            warn(`An event cell had a damaged empty flag (${JSON.stringify(empty)}); it is treated as ${empty ? 'empty' : 'not empty'}, as before.`);
          }
          if (cell.t === 'text') {
            const { ann: _ann, ...textRest } = rest;
            cells[colId] = {
              ...textRest,
              t: 'text',
              v: typeof cell.v === 'string' ? cell.v : (Number.isFinite(cell.v) ? String(cell.v) : ''),
              ...(empty ? { empty: true } : {}),
              ...(cleanDetail ? { detail: cleanDetail } : {}),
              ...(cell.ann !== undefined ? { ann: cell.ann } : {}),
            };
          } else {
            const ann = sanitizeAnnotations(cell.ann, onWarn);
            const { ann: _ann, ...imgRest } = rest;
            cells[colId] = {
              ...imgRest, t: 'image',
              ...(empty ? { empty: true } : {}),
              ...(cleanDetail ? { detail: cleanDetail } : {}),
              ...(ann.length ? { ann } : {}),
            };
          }
        } else {
          cells[colId] = cell; // unknown/future cell type: preserved, renders empty
        }
      }
    }
    rows.push({
      ...r,
      id,
      h: Number.isFinite(r.h) ? Math.max(MIN_ROW_H, Math.min(MAX_ROW_H, r.h)) : 120,
      cells,
    });
  }
  if (!rows.length) return fallback;
  if (g.rows.length > MAX_ROWS) {
    warn(`This event grid had ${g.rows.length} rows, over the ${MAX_ROWS}-row limit, so only the first ${MAX_ROWS} rows were kept. The rest could not be kept.`);
  } else if (droppedRows > 0) {
    warn(`${droppedRows} damaged or duplicate row(s) in this event grid could not be kept.`);
  }
  const { cols: _cols, rows: _rows, locked, ...gridRest } = g;
  return { ...gridRest, v: g.v ?? 1, cols, rows, ...(locked ? { locked: true } : {}) };
};

/* MED 19: one memoised cell. The grid used to re-render every cell on
   every keystroke and every picture load (O(n²) across n pictures).
   Props are primitives / stable cell objects and every handler is a
   stable callback, so a cell re-renders only when IT changes. */
const EventCell = memo(function EventCell({
  rowId, colId, rowIndex, colIndex, role, colW, rowH, cell, url, natural,
  isEditing, isSelected, isDragOver, matches, locked, handlers, isVisible, heading = '',
}) {
  const key = `${rowId}|${colId}`;
  const rootRef = useRef(null);
  const isImage = cell?.t === 'image' && !cell.empty;
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return undefined;
    handlers.registerCell(key, el);
    return () => handlers.registerCell(key, null);
  }, [key, handlers, isImage]);

  const ann = isImage && Array.isArray(cell.ann) ? cell.ann : null;
  const detailTags = cellDetail(cell).tags;
  // Round 27: keyed on ROLE + position — after the first notes
  // column is deleted, a chart column landing at index 0 used to
  // inherit the notes column's larger text.
  const notesStyle = role === 'notes' && colIndex === 0
    ? 'p-3 font-bold text-white text-[14px] leading-5 whitespace-pre-wrap break-words overflow-hidden'
    : 'p-3 font-bold text-white text-[13px] leading-snug whitespace-pre-wrap break-words overflow-hidden';
  // Round 27: the text-cell aria-label embedded the full unbounded
  // cell text; cap it (the full text is one Enter away).
  const ariaText = cell?.t === 'text' && typeof cell.v === 'string'
    ? (cell.v.length > 120 ? `${cell.v.slice(0, 120)}…` : cell.v)
    : '';
  // Round 27: text-edit Escape cancels — remember the value the
  // edit started from so Escape can restore it (every keystroke
  // already saved, so blur alone committed).
  const editStartRef = useRef(null);
  useEffect(() => {
    if (isEditing) {
      if (editStartRef.current === null) {
        editStartRef.current = cell?.t === 'text' && typeof cell.v === 'string' ? cell.v : '';
      }
    } else editStartRef.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEditing]);
  // Round 23 B11: a picture cell whose thumb has not landed shows
  // the journal skeleton (never blank glass, never "No Trade");
  // mounted imgs are eager with a visible/overscan priority split,
  // like journal cells.
  const imageBlock = !url ? (
    <div data-testid={`event-cell-skeleton-${rowId}-${colId}`} aria-hidden="true"
      className="absolute inset-0 rounded bg-[#161616]"
      style={{ boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.06), inset 0 1px 0 rgba(255,255,255,0.08)' }} />
  ) : (
    <>
      <img src={url} alt={`${heading ? `${heading} ` : ''}chart picture, row ${rowIndex + 1} column ${colIndex + 1}${detailTags.length ? `, tags ${detailTags.join(', ')}` : ''}${ann?.length ? `, ${ann.length} mark${ann.length === 1 ? '' : 's'}` : ''}`} draggable={false} loading="eager" decoding="async"
        fetchPriority={isVisible ? 'high' : 'low'}
        onLoad={(e) => { const { naturalWidth: w, naturalHeight: h } = e.currentTarget; if (w && h) handlers.imgLoaded(key, w, h); }}
        onError={() => handlers.imgError?.(key, rowId, colId, url)}
        className="w-full h-full object-contain pointer-events-none select-none" />
      {ann?.length > 0 && natural && (() => {
        const rect = containRect(colW, rowH, natural.w, natural.h);
        if (!rect) return null;
        return (
          <div data-testid={`event-ann-overlay-${rowId}-${colId}`} className="absolute z-[5] pointer-events-none"
            style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}>
            <ReadOnlyMarks annotations={ann} testId="event-ann-mark" />
          </div>
        );
      })()}
    </>
  );
  return (
    <div
      ref={rootRef}
      data-testid={`event-cell-${rowId}-${colId}`}
      data-cell-key={key}
      data-cell-role={role}
      data-cell-image={isImage ? '1' : undefined}
      data-kb-cell data-kb-row={rowIndex} data-kb-col={colIndex}
      data-kb-enter={role === 'chart' || isImage ? 'dblclick' : 'click'}
      data-search-match={matches ? '1' : undefined}
      title={role === 'chart'
        ? 'Double-click to open detail · right-click or Shift+F10 for row and column options'
        : isImage
          ? 'Double-click for fullscreen · right-click or Shift+F10 for row and column options'
          : 'Click to edit · right-click or Shift+F10 for row and column options'}
      tabIndex={0} role="button"
      aria-label={isImage
        ? `Row ${rowIndex + 1} column ${colIndex + 1}${heading ? `, ${heading}` : ''}, picture${detailTags.length ? `, tags ${detailTags.join(', ')}` : ''}${ann?.length ? ` with ${ann.length} mark${ann.length === 1 ? '' : 's'}` : ''}. Press Enter to open, Delete to remove, Shift+F10 for row and column options`
        : cell?.t === 'text'
          ? `Row ${rowIndex + 1} column ${colIndex + 1}${heading ? `, ${heading}` : ''}: ${ariaText}. Press Enter to ${role === 'chart' ? 'open detail' : 'edit'}, Shift+F10 for row and column options`
          : `Row ${rowIndex + 1} column ${colIndex + 1}${heading ? `, ${heading}` : ''}, empty ${role}. Press Enter to ${role === 'chart' ? 'open detail' : 'type'}, Shift+F10 for row and column options`}
      className={`${role === 'chart' ? 'glass-cell p-1' : ''} relative shrink-0 border-r border-b border-[#262626] bg-black overflow-hidden outline-none hover:shadow-[inset_0_0_0_1px_rgba(255,255,255,0.3)] ${matches || isDragOver || isSelected ? 'ring-2 ring-inset ring-[#2962ff] z-10' : ''}`}
      // Inline shadow: .glass-cell's box-shadow (later in
      // index.css) overrides Tailwind's ring shadow on chart
      // cells, so the blue match ring never showed there.
      style={{ width: colW, ...(matches || isDragOver || isSelected
        ? { boxShadow: 'inset 0 0 0 2px #2962ff, inset 0 1px 0 rgba(255,255,255,.30), 0 4px 14px rgba(0,0,0,.5)' }
        : {}) }}
      onClick={(e) => handlers.cellClick(e, rowId, colId, cell, role)}
      onDoubleClick={() => handlers.cellDoubleClick(rowId, colId, cell, role)}
      onContextMenu={(e) => handlers.cellContextMenu(e, rowId, colId)}
      onKeyDown={(e) => {
        if (openMenuFromKeyboard(e, (ev) => handlers.cellContextMenu(ev, rowId, colId))) return;
        // Round 27: Delete works on the FOCUSED picture (arrow-key
        // / search-jump arrival), not only a mouse-selected one —
        // the aria-label always advertised it.
        if ((e.key === 'Delete' || e.key === 'Backspace') && isImage) {
          e.preventDefault(); handlers.deletePicture(rowId, colId); return;
        }
        if (e.altKey && !locked && e.key.startsWith('Arrow')) {
          e.preventDefault();
          const step = e.shiftKey ? 1 : 10;
          if (e.key === 'ArrowRight') handlers.resizeBy('col', colId, step);
          else if (e.key === 'ArrowLeft') handlers.resizeBy('col', colId, -step);
          else if (e.key === 'ArrowDown') handlers.resizeBy('row', rowId, step);
          else if (e.key === 'ArrowUp') handlers.resizeBy('row', rowId, -step);
        }
      }}
      onDragOver={(e) => handlers.cellDragOver(e, key)}
      onDragLeave={() => handlers.cellDragLeave(key)}
      onDrop={(e) => handlers.cellDrop(e, rowId, colId, role, cell)}
      onPaste={(e) => handlers.cellPaste(e, rowId, colId, role, cell)}
    >
      {isEditing ? (
        <textarea
          autoFocus aria-label={`Edit row ${rowIndex + 1} column ${colIndex + 1}`}
          data-testid={`event-cell-input-${rowId}-${colId}`}
          value={cell?.t === 'text' && typeof cell.v === 'string' ? cell.v : ''}
          onChange={(e) => handlers.editText(rowId, colId, e.target.value)}
          onBlur={() => handlers.finishEditing()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); e.currentTarget.blur(); }
            else if (e.key === 'Escape') {
              // Cancel, not commit: restore the starting value,
              // then blur (finishEditing saves the restored grid).
              e.preventDefault(); e.stopPropagation();
              if (editStartRef.current !== null) handlers.editText(rowId, colId, editStartRef.current);
              e.currentTarget.blur();
            }
            // Alt+Arrow (cell resize) and Shift+F10 (context menu)
            // belong to the cell, not the editor — while typing
            // they must not bubble out and resize/open the menu.
            else if (e.altKey || e.key === 'F10' || e.key === 'ContextMenu') e.stopPropagation();
          }}
          className={`w-full h-full bg-transparent resize-none outline-none block ${notesStyle}`}
        />
      ) : role === 'chart' ? (
        <div className="absolute inset-1 border border-outline-variant/50 rounded bg-surface-container-lowest overflow-hidden">
          {isImage ? imageBlock
            : cell?.t === 'text' ? <div className="w-full h-full p-2 text-white font-bold text-[13px] whitespace-pre-wrap break-words overflow-hidden">{cell.v}</div>
            : (
              <div className="w-full h-full border border-dashed border-outline-variant/50 rounded flex flex-col items-center justify-center gap-0.5">
                <span className="text-on-surface-variant/70 font-label-md text-[9px] uppercase tracking-wide">No Trade</span>
                <span className="text-on-surface-variant/70 font-label-md text-[8px]">drop / paste</span>
              </div>
            )}
        </div>
      ) : isImage ? imageBlock
      : cell?.t === 'text' ? <div className={`w-full h-full selectable ${notesStyle}`}>{cell.v}</div>
      : null}
      {isSelected && isImage && (() => {
        const scale = natural ? Math.min(colW / natural.w, rowH / natural.h) : null;
        const picW = natural ? natural.w * scale : colW;
        const picH = natural ? natural.h * scale : rowH;
        return (
          <button
            tabIndex={-1}
            data-testid={`event-cell-del-img-${rowId}-${colId}`}
            title="Delete picture" aria-label="Delete picture"
            onClick={(e) => { e.stopPropagation(); handlers.deletePicture(rowId, colId); }}
            onDoubleClick={(e) => e.stopPropagation()}
            className="absolute z-30 w-[24px] h-[24px] rounded-full bg-black border border-white text-white leading-none flex items-center justify-center shadow-[0_1px_4px_rgba(0,0,0,0.8)] hover:bg-[#dc2626]"
            style={{ left: (colW + picW) / 2 - 28, top: (rowH - picH) / 2 + 4 }}
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[16px]">delete</span>
          </button>
        );
      })()}
      {!locked && (
        <>
          <div aria-hidden="true" className="absolute top-0 right-0 w-[6px] h-full cursor-col-resize z-20 hover:bg-white/20"
            onPointerDown={(e) => handlers.startResize(e, 'col', colId)} onClick={(e) => e.stopPropagation()} />
          <div aria-hidden="true" className="absolute bottom-0 left-0 h-[6px] w-full cursor-row-resize z-20 hover:bg-white/20"
            onPointerDown={(e) => handlers.startResize(e, 'row', rowId)} onClick={(e) => e.stopPropagation()} />
        </>
      )}
    </div>
  );
});

/* Round 19 (C-M3): annotation preview state lives HERE, not in
   EventGrid — a lightbox drag/resize/keyboard-move preview used to
   setState on the whole grid, rebuilding the mounted window (up to
   900 cells) every frame. Same isolation DetailLightbox gave the
   detail page in round 14. Persist still goes through the parent. */
function EventLightbox({ annotations, onPersistAnnotations, ...rest }) {
  const [preview, setPreview] = useState(null);
  return (
    <ChartLightbox
      {...rest}
      annotations={preview ?? annotations}
      onAnnotationsPreview={(ann) => setPreview(sanitizeAnnotations(ann))}
      onPersistAnnotations={(next) => { setPreview(null); return onPersistAnnotations(next); }}
    />
  );
}

/* Round 25 heading keystrokes: local draft, commit debounced /
   on blur / on unmount — a keystroke used to setGrid and
   re-render the whole mounted window + prefix sums. External
   heading changes sync in while not focused. */
const HeadingInput = memo(function HeadingInput({ colId, heading, label, testId, tabIndex, onCommit, onFinish }) {
  const [draft, setDraft] = useState(heading);
  const draftRef = useRef(heading);
  const timerRef = useRef(null);
  const focusedRef = useRef(false);
  useEffect(() => {
    if (!focusedRef.current) { setDraft(heading); draftRef.current = heading; }
  }, [heading]);
  const commit = useCallback(() => {
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    onCommit(colId, draftRef.current);
  }, [colId, onCommit]);
  useEffect(() => () => {
    if (timerRef.current) { clearTimeout(timerRef.current); onCommit(colId, draftRef.current); }
  }, [colId, onCommit]);
  return (
    <input value={draft}
      aria-label={draft ? `${label}: ${draft}` : label}
      title={draft ? `${draft} — right-click for column options` : 'Right-click for column options'}
      data-testid={testId}
      tabIndex={tabIndex}
      onFocus={() => { focusedRef.current = true; }}
      onChange={(e) => {
        setDraft(e.target.value); draftRef.current = e.target.value;
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(commit, 400);
      }}
      onBlur={() => { focusedRef.current = false; commit(); onFinish(); }}
      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
      className="w-full bg-transparent outline-none border-0 font-label-md font-bold text-white uppercase tracking-wider text-[14px] leading-5 p-2 placeholder-transparent" />
  );
});

/* Chart-cell detail page (replica): chart in a glass frame
   (double-click = fullscreen toolkit), tags as deep-black capsules
   under the chart, rich-text notes below — same arrangement/style
   as the journal detail page. Data lives in cell.detail. Round 23:
   Back/title/prev-next live in the panel header row above (the
   space was already there; a second top row only pushed the chart
   down), and the inline chart is the 1600px medium tier. */
function EventDetail({ cellKey, cell, url, thumbUrl, zoom, heading = '', onStep, onBack, onFullscreen, onReplace, onUpdateDetail, onUpdateNotes, onImgError }) {
  const detail = cellDetail(cell);
  const [tagDraft, setTagDraft] = useState('');
  const [editingTag, setEditingTag] = useState(null);
  // Round 23 B8: Escape cancels a tag edit — the ref is cleared
  // first so the unmount-blur cannot commit what Escape cancelled
  // (journal editingTagRef shape).
  const editingTagRef = useRef(null);
  // Round 23 B1: natural size is keyed to the cell + URL, so a
  // stale size from the previous chart can never place this
  // chart's marks before its own image loads.
  const [natural, setNatural] = useState(null); // { key, url, w, h }
  const frameRef = useRef(null);
  const [frameSize, setFrameSize] = useState(null);
  const quillRef = useRef(null);
  // Round 26 B-M4: this component is keyed by cell — stepping to
  // another chart unmounts it. A notes image drop still converting
  // at that moment must not insert into whatever editor is current
  // when it lands (TradeDetail's drop-day guard, event form).
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  const isImage = cell?.t === 'image' && !cell.empty;
  const ann = isImage && Array.isArray(cell.ann) ? cell.ann : [];
  const setTags = (tags) => onUpdateDetail({ ...detail, tags });
  // Round 23 B8: tag draft/editing/natural reset per cell — the
  // parent keys this component by cellKey, so prev/next remounts
  // with fresh state instead of carrying them across charts.
  useEffect(() => {
    const el = frameRef.current;
    if (!el) return undefined;
    const measure = () => setFrameSize((prev) => {
      const r = el.getBoundingClientRect();
      return prev && prev.w === r.width && prev.h === r.height ? prev : { w: r.width, h: r.height };
    });
    measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, []);
  // Round 25 B9: after an arrow-key step the old frame unmounted
  // and focus fell to <body>; land on the new chart frame so the
  // next arrow works. First open focuses Back instead (parent).
  useEffect(() => {
    if (document.activeElement === document.body) frameRef.current?.focus({ preventScroll: true });
  }, []);
  const displayUrl = url || thumbUrl;
  const picRect = natural && natural.key === cellKey && natural.url === displayUrl && frameSize
    ? containRect(frameSize.w, frameSize.h, natural.w, natural.h)
    : null;
  return (
    <div data-testid="event-detail" className="p-4 pt-3 flex flex-col gap-3 mx-auto w-full"
      style={{ maxWidth: `min(100%, ${Math.round(920 * (zoom || 1))}px)` }}
      onKeyDown={(e) => {
        // Round 25 B9: Left/Right step charts, Escape returns to
        // the grid — never while typing or on a button/control.
        const t = e.target;
        if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.tagName === 'BUTTON' || t.isContentEditable)) return;
        if (document.querySelector('[data-testid="chart-lightbox"]')) return;
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); onStep?.(e.key === 'ArrowLeft' ? -1 : 1); }
        else if (e.key === 'Escape') { e.preventDefault(); onBack?.(); }
      }}>
      <div ref={frameRef} data-testid="event-detail-chart" tabIndex={0}
        role="button" aria-label={`${heading ? `${heading} ` : ''}chart${detail.tags.length ? `, tags ${detail.tags.join(', ')}` : ''}. Press Enter for fullscreen, or drop or paste a chart to replace`}
        className="glass-cell relative border border-[#262626] bg-black overflow-hidden aspect-[1916/1000] cursor-pointer outline-none"
        title="Double-click for fullscreen · drop or paste a chart to replace"
        onDoubleClick={() => { if (isImage) onFullscreen(); }}
        onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget && isImage) { e.preventDefault(); onFullscreen(); } }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => { e.preventDefault(); const f = [...(e.dataTransfer.files ?? [])].find((x) => x.type.startsWith('image/')); if (f) onReplace(f); }}
        onPaste={(e) => { const it = Array.from(e.clipboardData?.items ?? []).find((i) => i.type.startsWith('image/')); const f = it?.getAsFile(); if (f) { e.preventDefault(); onReplace(f); } }}
        onClick={(e) => e.currentTarget.focus()}>
        {isImage && displayUrl ? (
          <>
            <img src={displayUrl} alt={`${heading ? `${heading} ` : 'Event '}chart picture${detail.tags.length ? `, tags ${detail.tags.join(', ')}` : ''}${ann.length ? `, ${ann.length} mark${ann.length === 1 ? '' : 's'}` : ''}`} draggable={false} loading="eager" decoding="async" fetchPriority="high"
              data-testid="event-detail-img"
              className="absolute inset-0 w-full h-full object-contain"
              onLoad={(e) => setNatural({ key: cellKey, url: displayUrl, w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
              onError={() => onImgError?.(displayUrl)} />
            {ann.length > 0 && picRect && (
              <div data-testid="event-detail-ann-overlay" className="absolute z-[5] pointer-events-none"
                style={{ left: picRect.left, top: picRect.top, width: picRect.width, height: picRect.height }}>
                <ReadOnlyMarks annotations={ann} testId="event-detail-mark" />
              </div>
            )}
          </>
        ) : isImage ? (
          <div data-testid="event-detail-skeleton" aria-hidden="true"
            className="absolute inset-0 rounded bg-[#161616]"
            style={{ boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.06), inset 0 1px 0 rgba(255,255,255,0.08)' }} />
        ) : cell?.t === 'text' ? (
          <div className="absolute inset-0 p-4 text-white font-bold whitespace-pre-wrap overflow-auto">{cell.v}</div>
        ) : (
          <div className="absolute inset-2 border border-dashed border-outline-variant/50 rounded flex flex-col items-center justify-center gap-1">
            <span className="text-on-surface-variant/70 font-label-md text-[11px] uppercase tracking-wide">No Trade</span>
            <span className="text-on-surface-variant/70 font-label-md text-[10px]">drop / paste a chart</span>
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2" data-testid="event-detail-tags">
        {detail.tags.map((tag, i) => (
          <span key={`${tag}-${i}`} data-testid={`event-detail-tag-${tag}`} title="Right-click to edit tag"
            className="selectable bg-black text-white font-black text-[12px] rounded-full pl-3 pr-1.5 py-1 border border-white/20 flex items-center gap-1"
            onContextMenu={(e) => { e.preventDefault(); editingTagRef.current = i; setEditingTag(i); }}>
            {editingTag === i ? (
              <input autoFocus defaultValue={tag} aria-label={`Edit tag ${tag}`} data-testid="event-detail-tag-edit"
                className="bg-transparent outline-none font-black text-[12px] w-24"
                onBlur={(e) => {
                  if (editingTagRef.current !== i) return; // Escape already cancelled
                  editingTagRef.current = null;
                  const v = e.target.value.trim(); setEditingTag(null);
                  if (!v) { setTags(detail.tags.filter((_, j) => j !== i)); return; }
                  const dup = detail.tags.some((t, j) => j !== i && t.toLowerCase() === v.toLowerCase());
                  setTags(dup ? detail.tags.filter((_, j) => j !== i) : detail.tags.map((t, j) => (j === i ? v : t)));
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur();
                  if (e.key === 'Escape') { editingTagRef.current = null; setEditingTag(null); }
                }} />
            ) : tag}
            <button aria-label={`Delete tag ${tag}`} title={`Delete tag ${tag}`} onClick={() => setTags(detail.tags.filter((_, j) => j !== i))}
              className="sb-hit-24 text-white/70 hover:text-white px-1">×</button>
          </span>
        ))}
        <input value={tagDraft} onChange={(e) => setTagDraft(e.target.value)} placeholder="Add tag..."
          aria-label="Add tag" data-testid="event-detail-tag-add"
          onKeyDown={(e) => { if (e.key === 'Enter' && tagDraft.trim()) { const v = tagDraft.trim(); if (!detail.tags.some((t) => t.toLowerCase() === v.toLowerCase())) setTags([...detail.tags, v]); setTagDraft(''); } }}
          className="bg-transparent border-none text-[12px] text-white font-bold focus:outline-none placeholder-on-surface-variant w-24" />
      </div>
      <div data-testid="event-detail-notes" className="bg-black border border-[#262626] rounded-xl min-h-[260px] flex flex-col px-3 py-2"
        onDragOver={(e) => { if (Array.from(e.dataTransfer?.types || []).includes('Files')) e.preventDefault(); }}
        onDrop={async (e) => {
          // B6: dropping an image file on event notes did nothing;
          // journal detail inserts it (validated, exact bytes as
          // a data: URL through the same notes pipeline).
          const file = Array.from(e.dataTransfer.files).find((f) => f.type.startsWith('image/'));
          if (!file) return;
          e.preventDefault();
          e.stopPropagation();
          // B-M4: capture this cell + editor; bail if the detail
          // stepped away (unmounted) or the editor was replaced
          // while validation/conversion ran.
          const dropCellKey = cellKey;
          const dropEditor = quillRef.current?.getEditor?.() ?? null;
          const stillThisCell = () => mountedRef.current && dropCellKey === cellKey
            && (quillRef.current?.getEditor?.() ?? null) === dropEditor;
          if (!(await validateDecodableImage(file).catch(() => false))) {
            if (stillThisCell()) void showAlert('That file is not a valid image. Please choose another file.');
            return;
          }
          if (!stillThisCell()) return;
          const dataUrl = await fileToDataUrl(file).catch(() => null);
          if (!dataUrl || !stillThisCell()) return;
          const quill = quillRef.current?.getEditor();
          if (quill) {
            const range = quill.getSelection(true) || { index: quill.getLength() };
            quill.insertEmbed(range.index, 'image', dataUrl);
            quill.setSelection(range.index + 1);
          } else {
            onUpdateNotes((detail.notes || '') + `<p><img src="${dataUrl}" /></p>`);
          }
        }}>
        <Suspense fallback={<div className="p-3 text-white/60 font-bold">Loading notes…</div>}>
          <NotesEditor quillRef={quillRef} value={detail.notes} dayKey={cellKey}
            onChange={(html) => onUpdateNotes(html)} />
        </Suspense>
      </div>
    </div>
  );
}

const EventGrid = forwardRef(function EventGrid({ event, search, zoom }, ref) {
  const [grid, setGrid] = useState(null); // null = loading
  const [editing, setEditing] = useState(null); // { rowId, colId }
  const [menu, setMenu] = useState(null); // { x, y, rowId, colId }
  const [selected, setSelected] = useState(null); // { rowId, colId } — a clicked picture cell, ready to delete
  const [dragOver, setDragOver] = useState(null); // `${rowId}|${colId}`
  const [imgUrls, setImgUrls] = useState({});
  const [imgNatural, setImgNatural] = useState({}); // key -> { w, h } natural size, for the marks overlay
  const [lightboxCell, setLightboxCell] = useState(null); // { rowId, colId } — picture open fullscreen
  const [detailCell, setDetailCell] = useState(null); // { rowId, colId } — chart detail page open
  const [detailMediumUrls, setDetailMediumUrls] = useState({}); // key -> 1600px medium URL (round 23 B2)
  const [returnCell, setReturnCell] = useState(null); // cell to refocus after detail closes (round 23 B7)
  // Current prev/next match, keyed by event+query so a new query
  // starts the cycle from the top without an effect reset. The
  // target is kept mounted as a segment for the jump.
  const [searchJump, setSearchJump] = useState(null); // { key, index, target }
  const searchJumpTokenRef = useRef(0);
  const searchJumpKey = `${event.id}\u0000${search ?? ''}`;
  const searchJumpKeyRef = useRef(searchJumpKey);
  useEffect(() => { searchJumpKeyRef.current = searchJumpKey; }, [searchJumpKey]);
  const searchJumpIndex = searchJump?.key === searchJumpKey ? searchJump.index : -1;
  const searchJumpTarget = searchJump?.key === searchJumpKey ? searchJump.target : null;
  const [saveFailed, setSaveFailed] = useState(false);
  const [visibleKeys, setVisibleKeys] = useState(() => new Set()); // cells near the viewport (MED 19 lazy fetch)
  // Round 14 2D windowing (HIGH 6): only a window of rows AND
  // columns mounts, under a mounted-cell budget; spacers keep total
  // height/width and the scrollbars honest. Editing/menu/selected/
  // lightbox cells mount as non-contiguous keep segments (the old
  // row window expanded contiguously, mounting everything between
  // the viewport and a selected picture). kbNav scrolls + retries
  // for unmounted target cells, which then enter the window.
  // Round 27 B-M1: seed EMPTY — the old 80x50 seed mounted up to
  // 4,000 cells for one frame on a big grid before the rAF window
  // recompute shrank it to the 900 budget. The load handler below
  // computes the real first window synchronously with the grid.
  const [win, setWin] = useState({ rows: { start: 0, end: 0 }, cols: { start: 0, end: 0 } });
  const gridBodyRef = useRef(null);
  const [lightboxOriginalEntry, setLightboxOriginalEntry] = useState(null); // { key, url }
  const [lightboxOriginalSettledKey, setLightboxOriginalSettledKey] = useState(null);
  const gridRef = useRef(null);
  gridRef.current = grid;
  const resizeCleanupRef = useRef(null); // L7: active resize-drag listener cleanup
  const menuRef = useRef(null);
  menuRef.current = menu;
  const evMenuRef = useRef(null);
  // Round 17 menu pattern for the cell context menu.
  const { closeAndReturn: closeEvMenuAndReturn } = useMenuPattern({
    open: !!menu, onClose: () => setMenu(null), anchorRef: null, menuRef: evMenuRef,
  });
  const editingRef = useRef(null);
  editingRef.current = editing;
  const selectedRef = useRef(null);
  selectedRef.current = selected;
  const lightboxCellRef = useRef(null);
  lightboxCellRef.current = lightboxCell;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const eventIdRef = useRef(event.id);
  eventIdRef.current = event.id;
  // MED 20: negative cache — a picture cell whose Blob is missing
  // used to re-hit IndexedDB on every grid change / keystroke.
  const missingKeysRef = useRef(new Set());
  const healedEventThumbsRef = useRef(new Set()); // A-M1 heal-once per broken URL
  const loadingKeysRef = useRef(new Set());
  const pictureSeqRef = useRef(new Map()); // key -> latest replace/delete sequence
  const deletingPictureRef = useRef(new Set());
  const structuralBusyRef = useRef(false);
  const cellElsRef = useRef(new Map());
  const detailScrollRef = useRef(null); // { top, left } grid scroll saved on detail open (B7)
  const pendingReturnRef = useRef(null); // { rowId, colId, top, left } restore after grid remounts
  const dragOverRef = useRef(null);
  const healedEventMediumsRef = useRef(new Set());
  const observerRef = useRef(null);
  const allVisibleRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // Apply a grid to state AND the ref immediately: async handlers
  // (structural-delete merge, picture delete) read gridRef between
  // renders and must see the latest edit, not the last rendered one.
  const applyGrid = useCallback((next) => {
    gridRef.current = next;
    setGrid(next);
  }, []);

  const update = useCallback((next) => {
    applyGrid(next);
    return saveEventGrid(event.id, next);
  }, [applyGrid, event.id]);

  /* Package 2 (update coalescing): picture ARRIVALS — thumb URL
   * loads, natural-size reports, detail-medium arrivals, healed
   * thumb swaps — used to setState once per picture, re-rendering
   * the whole grid (window math + segment build + mounted-cell
   * reconcile) per arrival on event open/scroll. They now queue
   * into pending maps and flush ONCE per animation frame (60 ms
   * timer races the frame so a throttled/background rAF cannot
   * strand them). NOT coalesced, deliberately: grid edits and
   * saves (heading commits already debounce in HeadingInput;
   * resize already rAF-coalesces; text/structural edits apply +
   * save immediately), and every REMOVAL (delete/replace/prune/
   * event switch) — a stale picture must never linger a frame,
   * and removals cancel any pending arrival for their key. */
  const pendingImgRef = useRef({ urls: new Map(), natural: new Map(), mediums: new Map() });
  const imgFlushRafRef = useRef(0);
  const imgFlushTimerRef = useRef(null);
  const flushPendingImg = useCallback(() => {
    if (imgFlushRafRef.current) cancelAnimationFrame(imgFlushRafRef.current);
    imgFlushRafRef.current = 0;
    if (imgFlushTimerRef.current) { clearTimeout(imgFlushTimerRef.current); imgFlushTimerRef.current = null; }
    const pending = pendingImgRef.current;
    if (!pending.urls.size && !pending.natural.size && !pending.mediums.size) return;
    const { urls, natural, mediums } = pending;
    pendingImgRef.current = { urls: new Map(), natural: new Map(), mediums: new Map() };
    if (urls.size) {
      setImgUrls((prev) => {
        let next = prev;
        for (const [key, entry] of urls) {
          const applies = entry.replaceIf !== undefined
            ? prev[key] === entry.replaceIf
            : !prev[key];
          if (applies && prev[key] !== entry.url) {
            if (next === prev) next = { ...prev };
            next[key] = entry.url;
          }
        }
        return next;
      });
    }
    if (natural.size) {
      setImgNatural((prev) => {
        let next = prev;
        for (const [key, dims] of natural) {
          if (prev[key]?.w !== dims.w || prev[key]?.h !== dims.h) {
            if (next === prev) next = { ...prev };
            next[key] = dims;
          }
        }
        return next;
      });
    }
    if (mediums.size) {
      setDetailMediumUrls((prev) => {
        let next = prev;
        for (const [key, url] of mediums) {
          if (prev[key] !== url) {
            if (next === prev) next = { ...prev };
            next[key] = url;
          }
        }
        return next;
      });
    }
  }, []);
  const scheduleImgFlush = useCallback(() => {
    if (imgFlushRafRef.current || imgFlushTimerRef.current) return;
    if (typeof requestAnimationFrame === 'function') {
      imgFlushRafRef.current = requestAnimationFrame(flushPendingImg);
    }
    imgFlushTimerRef.current = setTimeout(flushPendingImg, 60);
  }, [flushPendingImg]);
  const queueImgUrl = useCallback((key, url, replaceIf = undefined) => {
    pendingImgRef.current.urls.set(key, { url, replaceIf });
    scheduleImgFlush();
  }, [scheduleImgFlush]);
  const queueImgNatural = useCallback((key, w, h) => {
    pendingImgRef.current.natural.set(key, { w, h });
    scheduleImgFlush();
  }, [scheduleImgFlush]);
  const queueDetailMedium = useCallback((key, url) => {
    pendingImgRef.current.mediums.set(key, url);
    scheduleImgFlush();
  }, [scheduleImgFlush]);
  const cancelPendingImg = useCallback((key) => {
    pendingImgRef.current.urls.delete(key);
    pendingImgRef.current.natural.delete(key);
    pendingImgRef.current.mediums.delete(key);
  }, []);
  const clearPendingImg = useCallback(() => {
    pendingImgRef.current = { urls: new Map(), natural: new Map(), mediums: new Map() };
    if (imgFlushRafRef.current) cancelAnimationFrame(imgFlushRafRef.current);
    imgFlushRafRef.current = 0;
    if (imgFlushTimerRef.current) { clearTimeout(imgFlushTimerRef.current); imgFlushTimerRef.current = null; }
  }, []);
  useEffect(() => clearPendingImg, [clearPendingImg]);

  // Prefix sums + id->index maps for windowing. Rebuilt only when
  // row heights / column widths / structure change — a text
  // keystroke keeps the same sizes array identity via the deps.
  const rowSizes = useMemo(() => (grid ? grid.rows.map((r) => r.h) : []), [grid?.rows]);
  const colSizes = useMemo(() => (grid ? grid.cols.map((c) => c.w) : []), [grid?.cols]);
  const rowPrefix = useMemo(() => prefixSums(rowSizes), [rowSizes]);
  const colPrefix = useMemo(() => prefixSums(colSizes), [colSizes]);
  const rowIndexById = useMemo(() => new Map((grid?.rows ?? []).map((r, i) => [r.id, i])), [grid?.rows]);
  const colIndexById = useMemo(() => new Map((grid?.cols ?? []).map((c, i) => [c.id, i])), [grid?.cols]);
  const prefixRef = useRef({ rowPrefix, colPrefix });
  prefixRef.current = { rowPrefix, colPrefix };

  useImperativeHandle(ref, () => ({
    addRow() {
      const g = gridRef.current;
      if (!g) return;
      if (g.rows.length >= MAX_ROWS) { // round 23 B10: cap feedback, not silent
        void showAlert(`This event already has the maximum ${MAX_ROWS} rows.`);
        return;
      }
      // Locked: the new row copies the last row's height, so the
      // locked-in dimensions carry down the grid.
      const h = g.locked && g.rows.length ? g.rows[g.rows.length - 1].h : 120;
      const next = { ...g, rows: [...g.rows, { id: `r${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, h, cells: {} }] };
      update(next);
    },
  }), [update]);

  // A different event opened: load its grid, clear editing/menu/images.
  useEffect(() => {
    let cancelled = false;
    setGrid(null);
    gridRef.current = null;
    setEditing(null);
    setMenu(null);
    setSelected(null);
    setLightboxCell(null);
    setDetailCell(null);
    setDetailMediumUrls({});
    setWin({ rows: { start: 0, end: 0 }, cols: { start: 0, end: 0 } }); // B-M1
    setReturnCell(null);
    detailScrollRef.current = null;
    pendingReturnRef.current = null;
    clearPendingImg(); // Package 2: no arrival from the old event lands here
    setImgUrls({});
    setImgNatural({});
    setVisibleKeys(new Set());
    missingKeysRef.current = new Set();
    loadingKeysRef.current = new Set();
    pictureSeqRef.current = new Map();
    deletingPictureRef.current = new Set();
    structuralBusyRef.current = false;
    getEventGrid(event.id).then((g) => {
      if (cancelled) return;
      // C-M8: caps/drops on load are named once, before the next
      // save persists the cut.
      const warnings = [];
      const clean = sanitizeEventGrid(g, (m) => warnings.push(m));
      // B-M1: first window computed NOW (budget-capped), in the
      // same batch as the grid, so the first cell render is
      // already windowed. Geometry is the viewport at the origin;
      // the scroll-driven recompute corrects it next frame if the
      // restored scroll place is elsewhere.
      {
        const z = zoomRef.current || 1;
        const rp = prefixSums(clean.rows.map((r) => r.h));
        const cp = prefixSums(clean.cols.map((c) => c.w));
        if (clean.rows.length * clean.cols.length <= EVENT_CELL_BUDGET) {
          setWin({ rows: { start: 0, end: clean.rows.length }, cols: { start: 0, end: clean.cols.length } });
        } else {
          const { rows, cols } = gridWindow(rp, cp, {
            top: 0, left: 0,
            bottom: (typeof window !== 'undefined' ? window.innerHeight : 900) / z,
            right: (typeof window !== 'undefined' ? window.innerWidth : 1400) / z,
          });
          setWin({ rows, cols });
        }
      }
      applyGrid(clean);
      if (warnings.length) void showAlert(warnings.join('\n\n'));
      // Round 23 B7: reload while detail was open returns to that
      // detail (view state, validated against the loaded grid —
      // a deleted row/column or a notes cell without detail falls
      // back to the grid and clears the stale entry).
      try {
        const saved = JSON.parse(readViewState(`sb_event_detail_${event.id}`) || 'null');
        if (saved?.rowId && saved?.colId) {
          const colIdx = clean.cols.findIndex((c) => c.id === saved.colId);
          const cell = clean.rows.find((r) => r.id === saved.rowId)?.cells[saved.colId];
          const openable = colIdx >= 0 && (colRoleOf(clean.cols[colIdx], colIdx, clean.cols.length) === 'chart'
            || (cell?.detail && typeof cell.detail === 'object'));
          if (openable) {
            detailScrollRef.current = {
              top: Number.isFinite(saved.top) ? saved.top : 0,
              left: Number.isFinite(saved.left) ? saved.left : 0,
            };
            setDetailCell({ rowId: saved.rowId, colId: saved.colId });
          } else {
            removeViewState(`sb_event_detail_${event.id}`);
          }
        }
      } catch { /* view state is best-effort */ }
    });
    return () => { cancelled = true; };
  }, [event.id, applyGrid, clearPendingImg]);

  // L4: leaving the event frees its picture URLs (the module cache is
  // cleared too, so reopening the event re-reads the Blobs instead of
  // reusing a revoked URL).
  useEffect(() => () => revokeEventCellImages(event.id), [event.id]);

  // L7: a resize drag interrupted by pointercancel (or an unmount
  // mid-drag) used to leave its window listeners attached, so later
  // pointer moves kept resizing. The cancel listener and this cleanup
  // remove them.
  useEffect(() => () => { resizeCleanupRef.current?.(); }, []);

  // L5: surface a failed grid save in the header, like the week-doc
  // "Save failed" indicator — the cell already shows the new content,
  // so without this a failed write looks saved.
  useEffect(() => {
    setSaveFailed(getFailedEventSaves().includes(event.id));
    return onEventSaveStatus((failed) => setSaveFailed(failed.includes(event.id)));
  }, [event.id]);

  // MED 19: fetch a picture only when its cell nears the viewport.
  // Round 19 (C-M2): visibleKeys tracks PICTURE cells NEAR the
  // viewport only — it used to accumulate every cell ever visited
  // (text/empty included) and the picture-load effect scanned all
  // of it on every grid change/keystroke. Keys leave the set when
  // the cell scrolls away or unmounts; scrolling back re-adds.
  const registerCell = useCallback((key, el) => {
    if (el) {
      cellElsRef.current.set(key, el);
      observerRef.current?.observe(el);
      if (allVisibleRef.current && el.dataset.cellImage === '1') {
        setVisibleKeys((prev) => (prev.has(key) ? prev : new Set(prev).add(key)));
      }
    } else {
      const prev = cellElsRef.current.get(key);
      if (prev) observerRef.current?.unobserve(prev);
      cellElsRef.current.delete(key);
      setVisibleKeys((prevSet) => {
        if (!prevSet.has(key)) return prevSet;
        const next = new Set(prevSet);
        next.delete(key);
        return next;
      });
    }
  }, []);

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') {
      allVisibleRef.current = true;
      setVisibleKeys(new Set(
        [...cellElsRef.current.entries()]
          .filter(([, el]) => el.dataset.cellImage === '1')
          .map(([k]) => k),
      ));
      return undefined;
    }
    const io = new IntersectionObserver((entries) => {
      const add = [];
      const remove = [];
      for (const en of entries) {
        const k = en.target.dataset.cellKey;
        if (!k) continue;
        if (en.isIntersecting && en.target.dataset.cellImage === '1') add.push(k);
        else remove.push(k);
      }
      if (!add.length && !remove.length) return;
      setVisibleKeys((prev) => {
        let next = prev;
        for (const k of add) {
          if (!next.has(k)) { if (next === prev) next = new Set(prev); next.add(k); }
        }
        for (const k of remove) {
          if (next.has(k)) { if (next === prev) next = new Set(prev); next.delete(k); }
        }
        return next;
      });
    }, { rootMargin: '300px' }); // round 11: tighter preload margin
    observerRef.current = io;
    cellElsRef.current.forEach((el) => io.observe(el));
    return () => { io.disconnect(); observerRef.current = null; };
  }, []);

  // Load the stored picture for every visible image cell that has
  // none yet. MED 20: missing Blobs are negative-cached and in-flight
  // loads are tracked. Round 14: iterate the VISIBLE keys (mounted
  // window), not rows x cols — this effect re-runs per keystroke and
  // per loaded picture, and used to scan the whole grid each time.
  useEffect(() => {
    if (!grid) return;
    const eventId = event.id;
    const needed = [];
    const consider = (rowId, colId) => {
      const key = `${rowId}|${colId}`;
      if (imgUrls[key] || missingKeysRef.current.has(key) || loadingKeysRef.current.has(key)) return;
      const row = grid.rows[rowIndexById.get(rowId) ?? -1];
      if (row?.cells[colId]?.t !== 'image' || row.cells[colId].empty) return;
      needed.push([rowId, colId, key]);
    };
    for (const key of visibleKeys) {
      const sep = key.lastIndexOf('|');
      if (sep > 0) consider(key.slice(0, sep), key.slice(sep + 1));
    }
    if (lightboxCell) consider(lightboxCell.rowId, lightboxCell.colId);
    if (detailCell) consider(detailCell.rowId, detailCell.colId);
    if (!needed.length) return;
    needed.forEach(async ([rowId, colId, key]) => {
      loadingKeysRef.current.add(key);
      try {
        const url = await getEventCellImage(eventId, rowId, colId);
        if (eventIdRef.current !== eventId) return;
        if (!url) {
          missingKeysRef.current.add(key); // MED 20 negative cache
          return;
        }
        // Only fill a cell that is still an image cell and still has
        // no URL — a picture replaced/deleted while its load was in
        // flight must not be overwritten by the old URL landing late.
        const cur = gridRef.current?.rows.find((r) => r.id === rowId)?.cells[colId];
        if (cur?.t !== 'image' || cur.empty) return;
        queueImgUrl(key, url); // Package 2: coalesced per frame
      } catch {
        if (eventIdRef.current === eventId) missingKeysRef.current.add(key);
      } finally {
        loadingKeysRef.current.delete(key);
      }
    });
  }, [grid, event.id, visibleKeys, lightboxCell, detailCell, imgUrls, rowIndexById, queueImgUrl]);

  // Round 14: compute the mounted 2D window from scroll position
  // (binary search over prefix sums, rAF-coalesced). Small grids
  // mount whole. Keep cells are handled at render as segments, so
  // they never expand this window.
  const computeWindowRef = useRef(null);
  useEffect(() => {
    let raf = 0;
    const compute = () => {
      raf = 0;
      const g = gridRef.current;
      const el = gridBodyRef.current;
      if (!g || !el) return;
      if (g.rows.length * g.cols.length <= EVENT_CELL_BUDGET) {
        setWin((prev) => (prev.rows.start === 0 && prev.rows.end === g.rows.length
          && prev.cols.start === 0 && prev.cols.end === g.cols.length
          ? prev
          : { rows: { start: 0, end: g.rows.length }, cols: { start: 0, end: g.cols.length } }));
        return;
      }
      const rect = el.getBoundingClientRect();
      const z = zoomRef.current || 1;
      const view = {
        top: Math.max(0, -rect.top) / z,
        left: Math.max(0, -rect.left) / z,
      };
      view.bottom = view.top + window.innerHeight / z;
      view.right = view.left + window.innerWidth / z;
      const { rows, cols } = gridWindow(prefixRef.current.rowPrefix, prefixRef.current.colPrefix, view);
      setWin((prev) => (prev.rows.start === rows.start && prev.rows.end === rows.end
        && prev.cols.start === cols.start && prev.cols.end === cols.end
        ? prev
        : { rows, cols }));
    };
    computeWindowRef.current = () => { if (!raf) raf = requestAnimationFrame(compute); };
    const onScroll = () => computeWindowRef.current();
    compute();
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    return () => {
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);
  // Recompute when the grid structure/sizes or zoom change (the
  // scroll listener covers movement; this covers resize drags,
  // add/delete row/column, event switch, zoom steps).
  useEffect(() => { computeWindowRef.current?.(); }, [rowPrefix, colPrefix, zoom]);

  // Round 14 thumb eviction + prune, O(visited thumbs) not
  // O(rows x cols): drop URL/natural/visible state for cells that
  // are no longer image cells, and release thumbs far outside the
  // mounted window (visited pictures used to stay resident all
  // session). Keep cells and a generous margin stay instant.
  useEffect(() => {
    if (!grid) return;
    const keepKeys = new Set();
    for (const c of [editing, menu, selected, lightboxCell, detailCell, returnCell, searchJumpTarget]) {
      if (c) keepKeys.add(`${c.rowId}|${c.colId}`);
    }
    const rowLo = win.rows.start - 40;
    const rowHi = win.rows.end + 40;
    const colLo = win.cols.start - 40;
    const colHi = win.cols.end + 40;
    const dead = [];
    const urlCount = Object.keys(imgUrls).length;
    for (const key of Object.keys(imgUrls)) {
      if (keepKeys.has(key)) continue;
      const sep = key.lastIndexOf('|');
      const rowId = key.slice(0, sep);
      const colId = key.slice(sep + 1);
      const row = grid.rows[rowIndexById.get(rowId) ?? -1];
      if (row?.cells[colId]?.t !== 'image' || row.cells[colId].empty) { dead.push(key); continue; }
      if (urlCount > 200) {
        const ri = rowIndexById.get(rowId) ?? -1;
        const ci = colIndexById.get(colId) ?? -1;
        if (ri < rowLo || ri >= rowHi || ci < colLo || ci >= colHi) dead.push(key);
      }
    }
    if (!dead.length) return;
    const deadSet = new Set(dead);
    dead.forEach((key) => {
      cancelPendingImg(key);
      const sep = key.lastIndexOf('|');
      releaseEventCellImage(event.id, key.slice(0, sep), key.slice(sep + 1));
      missingKeysRef.current.delete(key);
    });
    setImgUrls((prev) => {
      const next = { ...prev };
      dead.forEach((k) => delete next[k]);
      return next;
    });
    setImgNatural((prev) => {
      if (!dead.some((k) => k in prev)) return prev;
      const next = { ...prev };
      dead.forEach((k) => delete next[k]);
      return next;
    });
    setVisibleKeys((prev) => {
      if (!dead.some((k) => prev.has(k))) return prev;
      const next = new Set(prev);
      deadSet.forEach((k) => next.delete(k));
      return next;
    });
  }, [grid, win, imgUrls, editing, menu, selected, lightboxCell, detailCell, returnCell, searchJumpTarget, rowIndexById, colIndexById, event.id, cancelPendingImg]);

  // Round 11: fullscreen shows the ORIGINAL; grid shows the thumb.
  // Round 21 C-L1: until the original lands the thumb is blurred
  // (detail already did this; the event thumb showed soft/unblurred
  // briefly, looking like the final quality). Pending clears on
  // settle either way, so a missing original never blurs forever.
  useEffect(() => {
    if (!lightboxCell) return undefined;
    let cancelled = false; let url = null;
    const cellKey = `${lightboxCell.rowId}|${lightboxCell.colId}`;
    getEventCellOriginalUrl(event.id, lightboxCell.rowId, lightboxCell.colId)
      .then((u) => { url = u; if (!cancelled) { setLightboxOriginalEntry({ key: cellKey, url: u }); setLightboxOriginalSettledKey(cellKey); } else if (u) URL.revokeObjectURL(u); })
      .catch(() => { if (!cancelled) setLightboxOriginalSettledKey(cellKey); });
    return () => { cancelled = true; if (url) URL.revokeObjectURL(url); };
  }, [lightboxCell, event.id]);
  // Keyed by cell: a stale original from the previous picture can
  // never show for this one while its own original loads.
  const lightboxOriginal = lightboxCell
    && lightboxOriginalEntry?.key === `${lightboxCell.rowId}|${lightboxCell.colId}`
    ? lightboxOriginalEntry.url : null;
  const lightboxOriginalPending = !!lightboxCell && !lightboxOriginal
    && lightboxOriginalSettledKey !== `${lightboxCell.rowId}|${lightboxCell.colId}`;

  // Round 23 B2/A-M2: detail inline chart is the 1600px medium
  // (thumb shows until it lands; a missing/failed medium falls
  // back to the thumb, never blank). Keyed by cell, so stepping
  // never shows the previous chart's medium.
  useEffect(() => {
    if (!detailCell || !grid) return undefined;
    const { rowId, colId } = detailCell;
    const cell = grid.rows.find((r) => r.id === rowId)?.cells[colId];
    if (cell?.t !== 'image' || cell.empty) return undefined;
    const key = `${rowId}|${colId}`;
    if (detailMediumUrls[key]) return undefined;
    let cancelled = false;
    getEventCellMediumImage(event.id, rowId, colId).then((url) => {
      if (!cancelled && url) {
        queueDetailMedium(key, url); // Package 2: coalesced per frame
      }
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [detailCell, grid, event.id, detailMediumUrls, queueDetailMedium]);

  // Round 23 B7: open detail saving the grid scroll place (ref +
  // view state, so reload/restart returns here); Back restores scroll and
  // returns focus to the cell. The return cell mounts as a keep
  // segment so focus lands even outside the column/row window.
  const openDetail = useCallback((rowId, colId) => {
    const scroller = document.querySelector('[data-testid="main-scroll-container"]');
    const pos = { top: scroller?.scrollTop ?? 0, left: scroller?.scrollLeft ?? 0 };
    detailScrollRef.current = pos;
    try {
      writeViewState(`sb_event_detail_${event.id}`,
        JSON.stringify({ rowId, colId, ...pos }));
    } catch { /* best-effort */ }
    const key = `${rowId}|${colId}`;
    setVisibleKeys((prev) => (prev.has(key) ? prev : new Set(prev).add(key)));
    setDetailCell({ rowId, colId });
  }, [event.id]);
  const closeDetail = useCallback(() => {
    const dc = detailCell;
    try { removeViewState(`sb_event_detail_${event.id}`); } catch { /* ignore */ }
    if (gridRef.current) saveEventGrid(event.id, gridRef.current);
    if (dc) {
      pendingReturnRef.current = { ...dc, ...(detailScrollRef.current ?? { top: 0, left: 0 }) };
      setReturnCell(dc);
    }
    setDetailCell(null);
  }, [detailCell, event.id]);
  // Focus the Back control when detail first opens (not on step).
  const detailWasOpenRef = useRef(false);
  useEffect(() => {
    if (detailCell && !detailWasOpenRef.current) {
      detailWasOpenRef.current = true;
      requestAnimationFrame(() => {
        document.querySelector('[data-testid="event-detail-back"]')?.focus();
      });
    }
    if (!detailCell) detailWasOpenRef.current = false;
  }, [detailCell]);
  // After Back, the grid remounts: restore scroll, then focus.
  useEffect(() => {
    if (detailCell || !pendingReturnRef.current || !grid) return undefined;
    const pending = pendingReturnRef.current;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      const scroller = document.querySelector('[data-testid="main-scroll-container"]');
      if (scroller) { scroller.scrollTop = pending.top; scroller.scrollLeft = pending.left; }
      computeWindowRef.current?.();
      raf2 = requestAnimationFrame(() => {
        const el = cellElsRef.current.get(`${pending.rowId}|${pending.colId}`)
          || document.querySelector(`[data-testid="event-cell-${pending.rowId}-${pending.colId}"]`);
        if (el) { el.focus(); el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
        pendingReturnRef.current = null;
        setReturnCell(null);
      });
    });
    return () => { cancelAnimationFrame(raf1); if (raf2) cancelAnimationFrame(raf2); };
  }, [detailCell, grid]);

  // Escape closes the context menu, and clears a selected picture.
  // Not while the fullscreen chart is open: Escape there belongs to
  // the lightbox (disarm tool / close), and clearing the selection
  // behind it removed the dustbin when the user came back.
  useEffect(() => {
    if (lightboxCell) return;
    if (!menu && !selected) return;
    const fn = (e) => {
      if (e.key !== 'Escape') return;
      // Menu open: the menu pattern owns Escape (close + focus
      // return) and stops it reaching here; selection survives.
      if (menu) return;
      setSelected(null);
    };
    document.addEventListener('keydown', fn);
    return () => document.removeEventListener('keydown', fn);
  }, [menu, selected, lightboxCell]);

  const locked = !!grid?.locked;
  const toggleLock = () => {
    const g = gridRef.current;
    if (!g) return;
    setMenu(null);
    update({ ...g, locked: !g.locked });
  };

  // Marks from the fullscreen chart persist inside the cell. The
  // write is debounced like text typing — comment typing used to
  // write the whole grid document to IndexedDB per keystroke. The
  // pending grid is flushed when the lightbox closes (onClose below)
  // and the unload stash covers a close inside the debounce window.
  const persistCellAnnotations = useCallback(async (rowId, colId, ann) => {
    const g = gridRef.current;
    if (!g) return;
    const clean = sanitizeAnnotations(ann, (m) => void showAlert(m));
    // Round 24 C-M6: warnings queued by a preview sanitize surface
    // here, in context, instead of on a later detail-page load.
    const queued = drainTruncationWarnings();
    if (queued.length) void showAlert(queued.join('\n'));
    const cur = g.rows.find((r) => r.id === rowId)?.cells[colId];
    // A-M4: spread the current cell — unknown/future fields and
    // detail survive an annotation save; only ann changes.
    const { ann: _oldAnn, ...curRest } = cur ?? {};
    const next = setCellIn(g, rowId, colId, { ...curRest, t: 'image', ...(clean.length ? { ann: clean } : {}) });
    applyGrid(next);
    scheduleEventGridSave(event.id, next);
  }, [applyGrid, event.id]);

  const addColumn = useCallback((side) => {
    const m = menuRef.current;
    if (!m) return;
    const g = gridRef.current;
    if (!g || g.locked) return; // round 26 A5: lock guard in the callback, not only the menu button
    if (g.cols.length >= MAX_COLS) { // round 23 B10: cap feedback
      setMenu(null);
      void showAlert(`This event already has the maximum ${MAX_COLS} columns.`);
      return;
    }
    const idx = g.cols.findIndex((c) => c.id === m.colId);
    if (idx < 0) return;
    // A5: notes-edge side block in the callback too (menu title
    // explains it; a programmatic caller must not insert outside
    // a notes edge column).
    if ((side === 'left' && idx === 0 && colRoleOf(g.cols[0], 0, g.cols.length) === 'notes')
      || (side === 'right' && idx === g.cols.length - 1
        && colRoleOf(g.cols[idx], idx, g.cols.length) === 'notes')) return;
    // A new column is a chart column landing exactly on the
    // side asked for — except outside a notes edge column,
    // where the menu disables that side (notes stay outermost
    // until deleted). Existing roles are stamped first so an
    // unstamped legacy grid keeps its types after insertion.
    const at = side === 'left' ? idx : idx + 1;
    const cols = stampColumnRoles(g.cols);
    cols.splice(at, 0, { id: `c${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, w: 225, heading: '', role: 'chart' });
    setMenu(null);
    update({ ...g, cols });
  }, [update]);

  // MED 22: structural delete edit window. The storage delete saves
  // the stripped grid, deletes the picture Blobs, then re-reads and
  // saves again — an edit made in that window (or in the final-save
  // window after it) used to be overwritten by setGrid(result), or a
  // debounced save of the pre-delete grid resurrected the column/row.
  // Here the result is MERGED with whatever the grid is now: strip
  // the deleted column/row from the current grid (preserving every
  // other edit), make that the pending debounced save first (so a
  // stale timer can only ever write the merged grid), then save it.
  // One structural delete at a time, so two merges cannot interleave.
  const runStructuralDelete = useCallback(async (kind, targetId) => {
    if (structuralBusyRef.current) return;
    const startGrid = gridRef.current;
    if (!startGrid || startGrid.locked) return; // A5
    structuralBusyRef.current = true;
    try {
      const result = kind === 'col'
        ? await deleteEventColumn(event.id, () => gridRef.current, targetId)
        : await deleteEventRow(event.id, () => gridRef.current, targetId);
      const strip = kind === 'col' ? stripColumn : stripRow;
      const stillThere = (g) => (kind === 'col'
        ? g?.cols.some((c) => c.id === targetId)
        : g?.rows.some((r) => r.id === targetId));
      if (!result || stillThere(result)) {
        // The delete did not persist (grid save failed / last column):
        // keep the current grid with all its edits; only adopt the
        // result when nothing changed meanwhile.
        if (result && gridRef.current === startGrid) applyGrid(sanitizeEventGrid(result));
        return;
      }
      // The column/row is gone in storage. Drop its picture state.
      const deadKeys = [];
      for (const row of startGrid.rows) {
        for (const col of startGrid.cols) {
          if ((kind === 'col' && col.id === targetId) || (kind === 'row' && row.id === targetId)) {
            deadKeys.push(`${row.id}|${col.id}`);
          }
        }
      }
      if (deadKeys.length) {
        deadKeys.forEach((k) => { cancelPendingImg(k); missingKeysRef.current.delete(k); loadingKeysRef.current.delete(k); });
        setImgUrls((prev) => {
          const next = { ...prev };
          deadKeys.forEach((k) => delete next[k]);
          return next;
        });
        setImgNatural((prev) => {
          const next = { ...prev };
          deadKeys.forEach((k) => delete next[k]);
          return next;
        });
      }
      if (gridRef.current === startGrid) {
        applyGrid(sanitizeEventGrid(result));
        return;
      }
      for (let i = 0; i < 5; i++) {
        const current = gridRef.current;
        const merged = strip(current, targetId);
        if (merged === current) {
          // Already stripped (edits landed on the merged grid): make
          // sure the latest grid is the pending save, then done.
          scheduleEventGridSave(event.id, current);
          break;
        }
        applyGrid(merged);
        scheduleEventGridSave(event.id, merged);
        await saveEventGrid(event.id, merged);
        if (gridRef.current === merged) break;
        // Edited again during the save: loop and strip the newest.
      }
    } finally {
      structuralBusyRef.current = false;
    }
  }, [applyGrid, event.id, cancelPendingImg]);

  // Delete the column / row the right-clicked cell sits in. Both ask
  // first: a column or row holds every cell in it, pictures included.
  // Round 27: after a structural delete, focus lands on a
  // surviving neighbour cell (the opener cell is gone; returning
  // focus to it dropped focus to <body>). Retries a few frames
  // while the window remounts; a neighbour outside the window
  // mounts via the returnCell keep segment.
  const focusAfterStructuralDelete = useCallback((rowId, colId) => {
    if (!rowId || !colId) return;
    setReturnCell({ rowId, colId });
    let tries = 0;
    const attempt = () => {
      const el = cellElsRef.current.get(`${rowId}|${colId}`)
        || document.querySelector(`[data-testid="event-cell-${rowId}-${colId}"]`);
      if (el) {
        el.focus();
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        setReturnCell((cur) => (cur?.rowId === rowId && cur?.colId === colId ? null : cur));
        return;
      }
      if (++tries < 30) requestAnimationFrame(attempt);
      else setReturnCell((cur) => (cur?.rowId === rowId && cur?.colId === colId ? null : cur));
    };
    requestAnimationFrame(attempt);
  }, []);

  const deleteColumn = useCallback(async () => {
    const m = menuRef.current;
    if (!m || structuralBusyRef.current) return;
    const g = gridRef.current;
    if (!g || g.locked) return; // A5
    // Only the last remaining column is protected; roles are
    // stamped by the delete, so detail is never stranded.
    if (columnDeleteBlock(g.cols, g.rows, m.colId)) return;
    if (!await showConfirm('Delete this column? All cells in the column, including pictures, will be permanently deleted.')) return;
    const { colId, rowId } = m;
    // Neighbour that survives: next column, else previous; same
    // row when the menu came from a cell, else the first row.
    const colIdx = g.cols.findIndex((c) => c.id === colId);
    const neighbourCol = g.cols[colIdx + 1] ?? g.cols[colIdx - 1];
    const neighbourRowId = rowId && g.rows.some((r) => r.id === rowId) ? rowId : g.rows[0]?.id;
    setMenu(null);
    setSelected(null);
    if (editingRef.current?.colId === colId) setEditing(null);
    await runStructuralDelete('col', colId);
    if (neighbourCol && neighbourRowId) focusAfterStructuralDelete(neighbourRowId, neighbourCol.id);
  }, [runStructuralDelete, focusAfterStructuralDelete]);

  const deleteRow = useCallback(async () => {
    const m = menuRef.current;
    if (!m || structuralBusyRef.current) return;
    const g = gridRef.current;
    if (!g || g.locked || g.rows.length <= 1) return; // A5
    if (!await showConfirm('Delete this row? All cells in the row, including pictures, will be permanently deleted.')) return;
    const { rowId, colId } = m;
    const rowIdx = g.rows.findIndex((r) => r.id === rowId);
    const neighbourRow = g.rows[rowIdx + 1] ?? g.rows[rowIdx - 1];
    setMenu(null);
    setSelected(null);
    if (editingRef.current?.rowId === rowId) setEditing(null);
    await runStructuralDelete('row', rowId);
    if (neighbourRow && colId) focusAfterStructuralDelete(neighbourRow.id, colId);
  }, [runStructuralDelete, focusAfterStructuralDelete]);

  // Delete the selected picture (the × on a selected picture cell).
  // Asks first, like the column/row deletes.
  const deletePicture = useCallback(async (rowId, colId) => {
    const key = `${rowId}|${colId}`;
    if (deletingPictureRef.current.has(key)) return;
    if (!await showConfirm('Delete this picture?')) return;
    deletingPictureRef.current.add(key);
    pictureSeqRef.current.set(key, (pictureSeqRef.current.get(key) ?? 0) + 1);
    try {
      const g = gridRef.current;
      if (!g) return;
      const cell = g.rows.find((r) => r.id === rowId)?.cells[colId];
      // A-M4: deleting the picture removes the picture + its
      // marks only — detail and unknown/future cell fields stay
      // on an empty placeholder. A plain picture cell with
      // nothing else to keep is removed outright, as before.
      const { ann: _ann, ...cellRest } = cell ?? {};
      const keepPlaceholder = Object.keys(cellRest).some((k) => k !== 't' && k !== 'empty');
      const stripped = keepPlaceholder ? { ...cellRest, t: 'image', empty: true } : undefined;
      const next = setCellIn(g, rowId, colId, stripped);
      applyGrid(next);
      // MED 16: grid first, CONFIRMED, Blob second. The old code fired
      // the grid save and deleted the Blob immediately — a failed grid
      // save left a cell claiming a picture whose Blob was gone.
      // Making the stripped grid the pending debounced save first also
      // stops a stale typing timer resurrecting the cell afterwards.
      scheduleEventGridSave(event.id, next);
      await saveEventGrid(event.id, next);
      if (getFailedEventSaves().includes(event.id)) {
        // Grid not persisted: keep the picture (cell + Blob + marks).
        // Round 22 A-M1/B5: with detail/unknown fields the stripped
        // cell is a truthy placeholder, so the old `!curCell` guard
        // restored nothing and the next save orphaned the picture
        // despite the "kept" alert. Restore whenever the cell is
        // still absent or still the stripped placeholder (merging
        // any detail edited meanwhile); a cell the user has since
        // replaced with a new picture is left alone.
        const cur = gridRef.current;
        const curCell = cur?.rows.find((r) => r.id === rowId)?.cells[colId];
        const stillStripped = !curCell || (curCell.t === 'image' && curCell.empty);
        if (cur && stillStripped && cell) {
          const restoredCell = curCell
            ? { ...curCell, ...cell, ...(curCell.detail ? { detail: curCell.detail } : {}) }
            : cell;
          if (!curCell?.detail && !cell.detail) delete restoredCell.detail;
          delete restoredCell.empty;
          const restored = setCellIn(cur, rowId, colId, restoredCell);
          applyGrid(restored);
          scheduleEventGridSave(event.id, restored);
        }
        void showAlert('Could not delete the picture. It has been kept — please try again.');
        return;
      }
      setSelected(null);
      cancelPendingImg(key); // Package 2: pending arrival must not resurrect it
      missingKeysRef.current.delete(key);
      loadingKeysRef.current.delete(key);
      setImgUrls((prev) => {
        const n = { ...prev };
        delete n[key];
        return n;
      });
      setImgNatural((prev) => {
        const n = { ...prev };
        delete n[key];
        return n;
      });
      setDetailMediumUrls((prev) => { const n = { ...prev }; delete n[key]; return n; });
      // A Blob delete failing now leaves only a harmless orphan.
      await deleteEventCellImage(event.id, rowId, colId).catch((err) => {
        console.warn('Event picture Blob delete failed (orphan left):', err);
      });
      // Edits made while deleting are the pending save, not the
      // stripped grid the immediate save just wrote.
      if (gridRef.current && gridRef.current !== next) {
        scheduleEventGridSave(event.id, gridRef.current);
      }
    } finally {
      deletingPictureRef.current.delete(key);
    }
  }, [applyGrid, event.id, cancelPendingImg]);

  // HIGH 1: decode-validate a pasted/dropped picture BEFORE storing
  // it. A corrupt PNG or unsupported TIFF/HEIC used to overwrite the
  // cell's existing picture (and its marks) with an undisplayable
  // file. Rejection leaves picture + marks untouched and says so.
  const replacePicture = useCallback(async (file, rowId, colId, { select = false } = {}) => {
    const key = `${rowId}|${colId}`;
    const seq = (pictureSeqRef.current.get(key) ?? 0) + 1;
    pictureSeqRef.current.set(key, seq);
    // A-M5: no caller decode — setEventCellImage validates as part
    // of deriving its thumbnail (one decode) and throws before
    // mutating on an unreadable file (picture + marks untouched).
    let url;
    try {
      url = await setEventCellImage(event.id, rowId, colId, file);
    } catch (err) {
      console.warn('Event picture save failed:', err);
      void showAlert(/not a readable image|Empty image/.test(err?.message ?? '')
        ? 'That file is not a valid image. Please choose another file.'
        : 'Could not save the picture. Please try again.');
      return;
    }
    // Switched event while storing: the picture is in its own
    // event's storage; never write this grid over another event's.
    if (!mountedRef.current) return;
    if (pictureSeqRef.current.get(key) !== seq) return; // a newer replace/delete won
    const g = gridRef.current;
    // The row/column may have been deleted while validating/storing:
    // never resurrect a cell into a grid that no longer has it.
    if (!g || !g.rows.some((r) => r.id === rowId) || !g.cols.some((c) => c.id === colId)) return;
    cancelPendingImg(key); // Package 2: supersede any pending arrival
    missingKeysRef.current.delete(key);
    loadingKeysRef.current.delete(key);
    setDetailMediumUrls((prev) => { const n = { ...prev }; delete n[key]; return n; });
    setImgUrls((prev) => ({ ...prev, [key]: url }));
    setImgNatural((prev) => { const n = { ...prev }; delete n[key]; return n; });
    setEditing((cur) => (cur?.rowId === rowId && cur?.colId === colId ? null : cur));
    if (select) setSelected({ rowId, colId });
    // A new picture starts clean: the old picture's marks go with
    // it. A-M4: detail and unknown/future fields (and a legacy
    // text value) survive the replace — only ann/empty clear.
    const curCell = g.rows.find((r) => r.id === rowId)?.cells[colId];
    const { ann: _oldAnn, empty: _empty, ...curRest } = curCell ?? {};
    update(setCellIn(g, rowId, colId, { ...curRest, t: 'image' }));
  }, [event.id, update, cancelPendingImg]);

  // Paste a picture into a cell: click the cell (it takes focus, or
  // its text editor opens), then Ctrl+V. An image in the clipboard
  // replaces the cell's content, like a drop does; anything else
  // (plain text) is left alone so text pastes keep working in the
  // editor. The pasted picture ends up selected, ready to delete.
  const onCellPaste = useCallback(async (e, rowId, colId, role, cell) => {
    if (role === 'notes' && !(cell?.t === 'image' && !cell.empty)) return;
    const imgItem = Array.from(e.clipboardData?.items ?? []).find((i) => i.type.startsWith('image/'));
    if (!imgItem) return;
    e.preventDefault();
    const file = imgItem.getAsFile();
    if (!file) return;
    await replacePicture(file, rowId, colId, { select: true });
  }, [replacePicture]);

  const onCellDrop = useCallback(async (e, rowId, colId, role, cell) => {
    e.preventDefault();
    dragOverRef.current = null; setDragOver(null);
    if (role === 'notes' && !(cell?.t === 'image' && !cell.empty)) return;
    const file = [...(e.dataTransfer.files ?? [])].find((f) => f.type.startsWith('image/'));
    if (!file) return;
    await replacePicture(file, rowId, colId);
  }, [replacePicture]);

  const startResize = useCallback((e, kind, id) => {
    // LOW 44: only the primary button resizes. A right-click on a
    // handle used to start a resize AND open the context menu, and a
    // second pointer starting a drag leaked the first drag's window
    // listeners (its cleanup ref was overwritten).
    if (e.button !== 0 || resizeCleanupRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    const g = gridRef.current;
    if (!g) return;
    const pointerId = e.pointerId;
    const startPos = kind === 'col' ? e.clientX : e.clientY;
    const startSize = kind === 'col'
      ? (g.cols.find((c) => c.id === id)?.w ?? 180)
      : (g.rows.find((r) => r.id === id)?.h ?? 120);
    let moved = false;
    // Round 14 rAF resize: pointermove can fire far faster than
    // frames; applying each one re-rendered the mounted window and
    // rebuilt prefix sums per event. Coalesce to one apply/frame.
    let pendingSize = null;
    let resizeRaf = 0;
    const applySize = () => {
      resizeRaf = 0;
      if (pendingSize == null) return;
      const size = pendingSize;
      pendingSize = null;
      setGrid((prev) => {
        if (!prev) return prev;
        const next = kind === 'col'
          ? { ...prev, cols: prev.cols.map((c) => (c.id === id ? { ...c, w: size } : c)) }
          : { ...prev, rows: prev.rows.map((r) => (r.id === id ? { ...r, h: size } : r)) };
        gridRef.current = next;
        return next;
      });
    };
    const onMove = (ev) => {
      if (ev.pointerId !== pointerId) return;
      if (gridRef.current?.locked) return; // locked mid-drag: stop resizing
      const d = ((kind === 'col' ? ev.clientX : ev.clientY) - startPos) / (zoomRef.current || 1);
      if (Math.abs(d) > 1) moved = true;
      pendingSize = Math.max(
        kind === 'col' ? MIN_COL_W : MIN_ROW_H,
        Math.min(kind === 'col' ? MAX_COL_W : MAX_ROW_H, Math.round(startSize + d)),
      );
      if (!resizeRaf) resizeRaf = requestAnimationFrame(applySize);
    };
    const finish = (ev) => {
      if (ev && ev.pointerId !== pointerId) return;
      removeListeners();
      if (resizeRaf) { cancelAnimationFrame(resizeRaf); resizeRaf = 0; }
      applySize(); // land the final size before saving
      if (moved && gridRef.current) saveEventGrid(event.id, gridRef.current);
    };
    const removeListeners = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      if (resizeCleanupRef.current === removeListeners) resizeCleanupRef.current = null;
    };
    resizeCleanupRef.current = removeListeners;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  }, [event.id]);

  const handlers = useMemo(() => ({
    registerCell,
    deletePicture,
    startResize,
    cellPaste: onCellPaste,
    cellDrop: onCellDrop,
    cellClick: (e, rowId, colId, cell, role) => {
      if (role === 'chart' && !(cell?.t === 'image' && !cell.empty)) {
        setEditing(null); setSelected({ rowId, colId }); e.currentTarget.focus(); return;
      }
      if (cell?.t === 'image' && !cell.empty) {
        // Clicking a picture selects it (blue ring +
        // × to delete); it takes focus so Ctrl+V can
        // paste a replacement picture into it.
        setEditing(null);
        setSelected({ rowId, colId });
        e.currentTarget.focus();
        return;
      }
      setSelected(null);
      setEditing({ rowId, colId });
    },
    cellDoubleClick: (rowId, colId, cell, role) => {
      // Round 23 B3: a detail-bearing cell opens its detail even
      // in a notes column (legacy <=2-col grids, imported detail)
      // — detail is never stranded. A plain notes picture still
      // fullscreens as before (carryover display preserved).
      if (role === 'chart' || (cell?.detail && typeof cell.detail === 'object')) {
        openDetail(rowId, colId);
        return;
      }
      // Notes-column picture (existing events): fullscreen as before.
      if (cell?.t === 'image' && !cell.empty) {
        const key = `${rowId}|${colId}`;
        setVisibleKeys((prev) => (prev.has(key) ? prev : new Set(prev).add(key)));
        setLightboxCell({ rowId, colId });
      }
    },
    cellContextMenu: (e, rowId, colId) => {
      e.preventDefault();
      setMenu({
        // Round 27: clamp with a lower bound too — a viewport
        // narrower than the assumed menu width put left/top
        // negative, off-screen.
        x: Math.max(8, Math.min(e.clientX, window.innerWidth - 220)),
        y: Math.max(8, Math.min(e.clientY, window.innerHeight - 200)),
        rowId,
        colId,
      });
    },
    // Round 23 B10: heading right-click is a COLUMN menu, not the
    // row-1 cell menu ("Delete row" there deleted the first row).
    headingContextMenu: (e, colId) => {
      e.preventDefault();
      setMenu({
        x: Math.max(8, Math.min(e.clientX, window.innerWidth - 220)),
        y: Math.max(8, Math.min(e.clientY, window.innerHeight - 200)),
        rowId: null,
        colId,
        heading: true,
      });
    },
    // Round 23 B11: dragover fires per pointer move — only a real
    // target change may set state.
    cellDragOver: (e, key) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      if (dragOverRef.current !== key) { dragOverRef.current = key; setDragOver(key); }
    },
    cellDragLeave: (key) => {
      if (dragOverRef.current === key) { dragOverRef.current = null; setDragOver(null); }
    },
    editText: (rowId, colId, v) => {
      // M2: save while typing (debounced in storage),
      // not only on blur — closing the window
      // mid-edit used to lose the un-blurred text.
      // A-M4: spread the current cell — clearing the text must
      // not delete detail/unknown fields riding on it; a cell
      // with nothing else to keep is removed outright, as before.
      const curCell = gridRef.current?.rows.find((r) => r.id === rowId)?.cells[colId];
      const { empty: _empty, ...curRest } = curCell ?? {};
      const keepCell = Object.keys(curRest).some((k) => k !== 't' && k !== 'v');
      const next = gridRef.current
        ? setCellIn(gridRef.current, rowId, colId,
          v === '' && !keepCell ? undefined : { ...curRest, t: 'text', v })
        : null;
      if (!next) return;
      applyGrid(next);
      scheduleEventGridSave(event.id, next);
    },
    resizeBy: (kind, id, delta) => {
      const g = gridRef.current;
      if (!g || g.locked) return;
      const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
      const next = kind === 'col'
        ? { ...g, cols: g.cols.map((c) => (c.id === id ? { ...c, w: clamp(c.w + delta, MIN_COL_W, MAX_COL_W) } : c)) }
        : { ...g, rows: g.rows.map((r) => (r.id === id ? { ...r, h: clamp(r.h + delta, MIN_ROW_H, MAX_ROW_H) } : r)) };
      applyGrid(next);
      // Round 23 B11: Alt+Arrow key-repeat resizes apply at once
      // but save debounced (scheduleEventGridSave), not per repeat.
      scheduleEventGridSave(event.id, next);
    },
    finishEditing: () => {
      setEditing(null);
      if (gridRef.current) saveEventGrid(event.id, gridRef.current);
    },
    editHeading: (colId, heading) => {
      // Round 26 B-M5: HeadingInput commits a pending draft on
      // unmount — deleting the column/event (or switching event,
      // whose default column ids collide) while the debounce was
      // pending used to schedule a save for a grid/column that no
      // longer exists. Only commit onto this event's still-present
      // column, and only when the heading actually changed.
      if (eventIdRef.current !== event.id) return;
      const g = gridRef.current; if (!g) return;
      const col = g.cols.find((c) => c.id === colId);
      if (!col || (typeof col.heading === 'string' ? col.heading : '') === heading) return;
      const next = { ...g, cols: g.cols.map((c) => (c.id === colId ? { ...c, heading } : c)) };
      applyGrid(next); scheduleEventGridSave(event.id, next);
    },
    finishHeading: () => {
      if (eventIdRef.current !== event.id) return; // B-M5
      if (gridRef.current) saveEventGrid(event.id, gridRef.current);
    },
    imgLoaded: (key, w, h) => {
      queueImgNatural(key, w, h); // Package 2: coalesced per frame
    },
    // A-M1: truncated event thumb that sniffed clean — drop +
    // regenerate from the original, once per broken URL.
    imgError: (key, rowId, colId, brokenUrl) => {
      if (healedEventThumbsRef.current.has(brokenUrl)) return;
      healedEventThumbsRef.current.add(brokenUrl);
      healEventThumbTier(event.id, rowId, colId).then((url) => {
        if (url && url !== brokenUrl) {
          queueImgUrl(key, url, brokenUrl); // Package 2: coalesced, swap-if-broken
        }
      }).catch(() => {});
    },
  }), [registerCell, deletePicture, startResize, onCellPaste, onCellDrop, applyGrid, event.id, openDetail, queueImgUrl, queueImgNatural]);

  // Event search (see eventSearch.js): whole-query matches over
  // headings (own entries) + cells, in reading order. Recomputed
  // when the grid or query changes; a content-free query is null
  // and highlights nothing.
  const parsedSearch = useMemo(() => parseSearchQuery(search), [search]);
  const searchMatches = useMemo(
    () => (grid && parsedSearch ? findEventMatches(parsedSearch, grid) : []),
    [grid, parsedSearch],
  );
  const matchedCellKeys = useMemo(() => new Set(
    searchMatches.filter((m) => m.kind === 'cell').map((m) => `${m.rowId}|${m.colId}`),
  ), [searchMatches]);
  const matchedHeadingIds = useMemo(() => new Set(
    searchMatches.filter((m) => m.kind === 'heading').map((m) => m.colId),
  ), [searchMatches]);
  // Round 27: the jump index goes stale when edits shrink/move
  // the match list — cycling then restarted from a meaningless
  // position. The stored target must still BE the match at the
  // stored index; otherwise the cycle restarts from the top.
  const jumpTargetStillValid = searchJumpTarget != null
    && searchJumpIndex >= 0 && searchJumpIndex < searchMatches.length
    && searchMatches[searchJumpIndex].kind === searchJumpTarget.kind
    && searchMatches[searchJumpIndex].rowId === searchJumpTarget.rowId
    && searchMatches[searchJumpIndex].colId === searchJumpTarget.colId;
  const effectiveJumpIndex = jumpTargetStillValid ? searchJumpIndex : -1;

  const updateDetail = useCallback((rowId, colId, detail) => {
    const g = gridRef.current; if (!g) return;
    const cur = g.rows.find((r) => r.id === rowId)?.cells[colId];
    // Round 22 A-M3/B4: a legacy text cell (or unknown/future
    // type) in a chart column keeps its type and content when
    // detail notes/tags are added — the old code replaced it
    // with an empty image cell and destroyed the text on the
    // first keystroke. Only a truly empty cell becomes the
    // empty-image placeholder.
    const base = cur ?? { t: 'image', empty: true };
    const next = setCellIn(g, rowId, colId, { ...base, detail });
    applyGrid(next); scheduleEventGridSave(event.id, next);
  }, [applyGrid, event.id]);

  // Round 22 B6: event-detail notes go through the same
  // blob:-inline + sanitize pipeline as journal notes. A live
  // blob: embed is inlined to data: before storage (stored
  // blob: died on reload); conversion is queued per cell so
  // stepping to another cell mid-conversion still saves this
  // cell's edit to this cell; the mount echo is suppressed so
  // merely opening detail never rewrites (or creates) detail.
  const [notesInlineQueue] = useState(createBlobInlineQueue);
  const updateDetailNotes = useCallback((rowId, colId, html) => {
    const key = `${rowId}|${colId}`;
    const save = (raw) => {
      const clean = sanitizeRichTextHtml(raw);
      const g = gridRef.current; if (!g) return;
      const cur = g.rows.find((r) => r.id === rowId)?.cells[colId];
      const stored = cellDetail(cur).notes;
      if (normalizeRichTextHtml(clean) === normalizeRichTextHtml(stored)) return; // mount echo
      updateDetail(rowId, colId, { ...cellDetail(cur), notes: clean });
    };
    if (/blob:/i.test(html)) {
      notesInlineQueue.push(key, html, save);
      return;
    }
    notesInlineQueue.cancel(key);
    save(html);
  }, [updateDetail, notesInlineQueue]);

  const stepDetail = useCallback((dir) => {
    const g = gridRef.current; const dc = detailCell; if (!g || !dc) return;
    const idx = g.cols.findIndex((c) => c.id === dc.colId);
    // Step to the next CHART column (roles, not positions —
    // edge columns may be chart after a notes column delete).
    let nextIdx = idx + dir;
    while (nextIdx >= 0 && nextIdx < g.cols.length
      && colRoleOf(g.cols[nextIdx], nextIdx, g.cols.length) !== 'chart') nextIdx += dir;
    if (nextIdx < 0 || nextIdx >= g.cols.length) return;
    if (gridRef.current) saveEventGrid(event.id, gridRef.current);
    const nextCell = { rowId: dc.rowId, colId: g.cols[nextIdx].id };
    try {
      writeViewState(`sb_event_detail_${event.id}`,
        JSON.stringify({ ...nextCell, ...(detailScrollRef.current ?? { top: 0, left: 0 }) }));
    } catch { /* best-effort */ }
    setDetailCell(nextCell);
  }, [detailCell, event.id]);

  const detailOpen = !!(detailCell && grid
    && grid.rows.some((r) => r.id === detailCell.rowId)
    && grid.cols.some((c) => c.id === detailCell.colId));
  const detailColIdx = detailOpen ? grid.cols.findIndex((c) => c.id === detailCell.colId) : -1;
  const detailHeading = detailOpen ? (grid.cols[detailColIdx]?.heading ?? '') : '';
  const detailHasPrev = detailOpen && grid.cols.some((c, i) => i < detailColIdx && colRoleOf(c, i, grid.cols.length) === 'chart');
  const detailHasNext = detailOpen && grid.cols.some((c, i) => i > detailColIdx && colRoleOf(c, i, grid.cols.length) === 'chart');

  // Prev/next search jump: cycles the reading-order matches,
  // scrolls the container to the target, then focuses it (heading
  // input or cell). A virtualised/unmounted target is kept mounted
  // as a segment (searchJumpTarget, like returnCell) and the focus
  // retries per frame until it lands; the geometry scroll happens
  // first so the window itself also moves to the match.
  const jumpToSearchMatch = (dir) => {
    if (!searchMatches.length || !grid) return;
    const nextIndex = effectiveJumpIndex < 0
      ? (dir > 0 ? 0 : searchMatches.length - 1)
      : ((effectiveJumpIndex + dir) % searchMatches.length + searchMatches.length) % searchMatches.length;
    const target = searchMatches[nextIndex];
    setSearchJump({ key: searchJumpKey, index: nextIndex, target });
    if (detailOpen) {
      // Jump returns to the grid (no pending-return restore: the
      // match, not the detail cell, is where focus/scroll land).
      try { removeViewState(`sb_event_detail_${event.id}`); } catch { /* ignore */ }
      if (gridRef.current) saveEventGrid(event.id, gridRef.current);
      pendingReturnRef.current = null;
      setReturnCell(null);
      setDetailCell(null);
    }
    const token = ++searchJumpTokenRef.current;
    // Round 27: a user pointer press or wheel during the retry
    // loop cancels the jump — it used to yank focus back for up
    // to ~60 frames after the user clicked/scrolled elsewhere.
    // (Presses on the jump buttons themselves start a fresh jump
    // on click, superseding this token anyway.)
    const cancelJump = (e) => {
      if (e.target?.closest?.('[data-testid="event-search-prev"], [data-testid="event-search-next"]')) return;
      if (searchJumpTokenRef.current === token) searchJumpTokenRef.current++;
      cleanupCancel();
    };
    const cleanupCancel = () => {
      document.removeEventListener('pointerdown', cancelJump, true);
      document.removeEventListener('wheel', cancelJump, true);
    };
    document.addEventListener('pointerdown', cancelJump, true);
    document.addEventListener('wheel', cancelJump, true);
    let attempts = 0;
    let geometryScrolled = false;
    const lookup = () => (target.kind === 'heading'
      ? document.querySelector(`[data-testid="event-heading-input-${target.colId}"]`)
      : cellElsRef.current.get(`${target.rowId}|${target.colId}`)
        || document.querySelector(`[data-testid="event-cell-${target.rowId}-${target.colId}"]`));
    const scrollGeometry = () => {
      const scroller = document.querySelector('[data-testid="main-scroll-container"]');
      const body = gridBodyRef.current;
      if (!scroller || !body) return false;
      const z = zoomRef.current || 1;
      const sRect = scroller.getBoundingClientRect();
      const bRect = body.getBoundingClientRect();
      const headingH = document.querySelector('[data-testid="event-heading-row"]')
        ?.getBoundingClientRect().height ?? 41 * z;
      const x = (bRect.left - sRect.left) + scroller.scrollLeft + colPrefix[target.colIndex] * z;
      const y = (bRect.top - sRect.top) + scroller.scrollTop
        + (target.kind === 'heading' ? 0 : headingH + rowPrefix[target.rowIndex] * z);
      const w = (colPrefix[target.colIndex + 1] - colPrefix[target.colIndex]) * z;
      const h = target.kind === 'heading' ? headingH
        : (rowPrefix[target.rowIndex + 1] - rowPrefix[target.rowIndex]) * z;
      scroller.scrollTo({
        left: Math.max(0, x - Math.max(0, (scroller.clientWidth - w) / 2)),
        top: Math.max(0, y - Math.max(0, (scroller.clientHeight - h) / 2)),
      });
      computeWindowRef.current?.();
      return true;
    };
    const attempt = () => {
      if (searchJumpTokenRef.current !== token || searchJumpKeyRef.current !== searchJumpKey) {
        cleanupCancel();
        return;
      }
      const el = lookup();
      if (el) {
        el.scrollIntoView({ block: 'center', inline: 'center' });
        el.focus({ preventScroll: true });
        cleanupCancel();
        return;
      }
      if (!geometryScrolled) geometryScrolled = scrollGeometry();
      if (++attempts < 60) requestAnimationFrame(attempt);
      else cleanupCancel();
    };
    requestAnimationFrame(attempt);
  };

  return (
    <div
      role="region" aria-label={`Event grid ${event.name}`}
      data-testid="event-grid"
      data-visible-picture-keys={visibleKeys.size}
      className="bg-[#212121] border border-[#262626] rounded-xl shadow-sm flex flex-col"
      data-kb-scope
      data-kb-rows={grid?.rows.length ?? 0}
      data-kb-cols={grid?.cols.length ?? 0}
      // Zoom (2026-12-12): --tz was never set here, so the panel kept
      // its 100% width at every zoom and the zoomed grid scrolled
      // inside a nested box. Panel now scales like the normal table;
      // the grid itself keeps CSS zoom (resize math divides by it).
      // Round 23 (user): detail centres on screen — the grid's
      // 1481px min-width pushed chart+notes right on narrower
      // windows. Detail drops the min-width/zoom width so the
      // 920px column centres in the visible scroll container.
      style={detailOpen
        ? { '--tz': zoom || 1, width: '100%', minWidth: 0 }
        : { '--tz': zoom || 1, width: 'calc(100% * var(--tz))', minWidth: 'calc(1481px * var(--tz))' }}
    >
      <div className="flex items-center gap-[calc(12px*var(--tz))] px-[calc(16px*var(--tz))] py-[calc(12px*var(--tz))] border-b border-[#262626] flex-wrap">
        {detailOpen && (
          <>
            <button data-testid="event-detail-back" onClick={closeDetail}
              className="bg-[#050505] text-white font-black text-[13px] rounded-full px-4 py-2 border border-white/20 hover:bg-[#2f2f2f]">← Back</button>
            <span className="bg-black text-white font-black text-[13px] rounded-full px-4 py-2 border border-white/20" data-testid="event-detail-title" title={detailHeading || event.name}>
              {detailHeading || event.name}
            </span>
          </>
        )}
        <span className="font-bold text-white text-[calc(15px*var(--tz))]" title={event.name}>{event.name}</span>
        <span className="text-white/50 text-[calc(12px*var(--tz))] font-bold">{event.index}</span>
        <span className="text-white/50 text-[calc(12px*var(--tz))]">
          {grid ? `${grid.rows.length} row${grid.rows.length === 1 ? '' : 's'} · ${grid.cols.length} column${grid.cols.length === 1 ? '' : 's'}` : 'Loading…'}
        </span>
        {/* Lock the row/column adjustments: while locked, resizing and
            structural changes are off and + adds a row with the last
            row's height. Content editing stays available. It sits in
            the left cluster next to the count — at the panel's far
            right it fell off-screen on narrower windows (the panel is
            at least 1481px wide), and the user could not find it. */}
        <button
          data-testid="event-lock-btn"
          disabled={!grid}
          title={locked ? 'Unlock row/column adjustments' : 'Lock row/column adjustments'}
          aria-label={locked ? 'Unlock row/column adjustments' : 'Lock row/column adjustments'}
          aria-pressed={locked}
          onClick={toggleLock}
          className={`flex items-center justify-center w-9 h-9 rounded-full border transition-colors ${locked ? 'bg-white text-black border-white' : 'bg-black text-white border-[#262626] hover:bg-[#2f2f2f]'}`}
        >
          <span aria-hidden="true" className="material-symbols-outlined text-[20px]">{locked ? 'lock' : 'lock_open'}</span>
        </button>
        {saveFailed && (
          <span role="alert" data-testid="event-save-failed" className="text-[#ef4444] text-[12px] font-bold">Save failed</span>
        )}
        {parsedSearch && grid && (
          <span data-testid="event-search-matches"
            className="flex items-center gap-2 rounded-full border border-[#2962ff] bg-black px-3 py-1 text-[12px] font-bold text-white whitespace-nowrap">
            <span aria-live="polite">{searchMatches.length} {searchMatches.length === 1 ? 'match' : 'matches'}</span>
            <span aria-hidden="true" className="text-white/50 font-bold">heading · detail notes · tags</span>
            {effectiveJumpIndex >= 0 && searchMatches.length > 0 && (
              <span className="sr-only" aria-live="polite">Match {effectiveJumpIndex + 1} of {searchMatches.length}</span>
            )}
            <button data-testid="event-search-prev" disabled={!searchMatches.length}
              aria-label="Previous search match" title="Previous search match"
              onClick={() => jumpToSearchMatch(-1)}
              className="flex items-center justify-center w-6 h-6 rounded-full text-white hover:bg-[#2f2f2f] disabled:opacity-40 disabled:cursor-not-allowed">
              <span aria-hidden="true">↑</span>
            </button>
            <button data-testid="event-search-next" disabled={!searchMatches.length}
              aria-label="Next search match" title="Next search match"
              onClick={() => jumpToSearchMatch(1)}
              className="flex items-center justify-center w-6 h-6 rounded-full text-white hover:bg-[#2f2f2f] disabled:opacity-40 disabled:cursor-not-allowed">
              <span aria-hidden="true">↓</span>
            </button>
          </span>
        )}
        {detailOpen && (
          <>
            {/* Round 27: aria-disabled, not disabled — disabling the
                focused button at the first/last chart dropped focus
                to <body> and killed arrow stepping. */}
            <span className="flex-1" />
            <button data-testid="event-detail-prev" aria-disabled={!detailHasPrev || undefined} onClick={() => { if (detailHasPrev) stepDetail(-1); }} aria-label="Previous chart"
              onKeyDown={(e) => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); stepDetail(e.key === 'ArrowLeft' ? -1 : 1); } }}
              className={`bg-[#050505] text-white font-black rounded-full w-9 h-9 border border-white/20 ${detailHasPrev ? '' : 'opacity-30 cursor-not-allowed'}`}>←</button>
            <button data-testid="event-detail-next" aria-disabled={!detailHasNext || undefined} onClick={() => { if (detailHasNext) stepDetail(1); }} aria-label="Next chart"
              onKeyDown={(e) => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); stepDetail(e.key === 'ArrowLeft' ? -1 : 1); } }}
              className={`bg-[#050505] text-white font-black rounded-full w-9 h-9 border border-white/20 ${detailHasNext ? '' : 'opacity-30 cursor-not-allowed'}`}>→</button>
          </>
        )}
      </div>
      {grid === null ? (
        <div role="status" className="py-16 text-center text-on-surface-variant font-label-md text-label-md">Loading event…</div>
      ) : detailOpen ? (() => {
        const { rowId, colId } = detailCell;
        const cell = grid.rows.find((r) => r.id === rowId)?.cells[colId];
        const key = `${rowId}|${colId}`;
        return (
          <EventDetail
            key={key}
            cellKey={key}
            cell={cell}
            url={detailMediumUrls[key]}
            thumbUrl={imgUrls[key]}
            zoom={zoom}
            heading={detailHeading}
            onStep={stepDetail}
            onBack={closeDetail}
            onFullscreen={() => setLightboxCell({ rowId, colId })}
            onReplace={(file) => replacePicture(file, rowId, colId)}
            onUpdateDetail={(detail) => updateDetail(rowId, colId, detail)}
            onUpdateNotes={(html) => updateDetailNotes(rowId, colId, html)}
            onImgError={(brokenUrl) => {
              // Medium that sniffed clean but will not decode:
              // heal once, else thumb fallback shows.
              if (detailMediumUrls[key] !== brokenUrl) return;
              if (healedEventMediumsRef.current.has(brokenUrl)) {
                setDetailMediumUrls((prev) => { const n = { ...prev }; delete n[key]; return n; });
                return;
              }
              healedEventMediumsRef.current.add(brokenUrl);
              healEventMediumTier(event.id, rowId, colId).then((url) => {
                setDetailMediumUrls((prev) => {
                  const n = { ...prev };
                  if (url && url !== brokenUrl) n[key] = url; else delete n[key];
                  return n;
                });
              }).catch(() => {});
            }}
          />
        );
      })() : (
        <div>
          <div ref={gridBodyRef} style={{ zoom: zoom || 1, width: colPrefix[grid.cols.length] }} className="inline-block" data-testid="event-grid-body"
            data-mounted-rows={win.rows.end - win.rows.start}
            data-mounted-cols={win.cols.end - win.cols.start}
            data-mounted-cells={(win.rows.end - win.rows.start) * (win.cols.end - win.cols.start)}>
            {/* Round 23 B10: heading row windows with the columns
                (was all 500 inputs mounted, each a Tab stop). One
                Tab stop (first mounted heading); spacers keep
                geometry; right-click is a column menu. */}
            <div data-testid="event-heading-row" className="sticky top-0 z-20 flex bg-black border-b border-[#262626]">
              {(() => {
                const keepColIdx = [editing, menu, selected, lightboxCell, returnCell, searchJumpTarget]
                  .filter(Boolean).map((c) => colIndexById.get(c.colId));
                const segs = axisSegments(win.cols, keepColIdx, grid.cols.length);
                const out = [];
                let cursor = 0;
                let tabStopUsed = false;
                for (const [cs, ce] of segs) {
                  if (cs > cursor) {
                    out.push(<div key={`hsp-${cursor}`} aria-hidden="true" className="shrink-0" style={{ width: colPrefix[cs] - colPrefix[cursor] }} />);
                  }
                  for (let colIndex = cs; colIndex < ce; colIndex++) {
                    const col = grid.cols[colIndex];
                    const isTabStop = !tabStopUsed;
                    tabStopUsed = true;
                    out.push(
                      <div key={col.id} data-testid={`event-heading-${col.id}`}
                        data-search-match={matchedHeadingIds.has(col.id) ? '1' : undefined}
                        className={`relative shrink-0 border-r border-[#262626] flex items-center ${matchedHeadingIds.has(col.id) ? 'ring-2 ring-inset ring-[#2962ff] z-10' : ''}`}
                        style={{ width: col.w }}
                        onContextMenu={(e) => handlers.headingContextMenu(e, col.id)}>
                        <HeadingInput colId={col.id}
                          heading={typeof col.heading === 'string' ? col.heading : ''}
                          label={`Heading column ${colIndex + 1}`}
                          testId={`event-heading-input-${col.id}`}
                          tabIndex={isTabStop ? 0 : -1}
                          onCommit={handlers.editHeading}
                          onFinish={handlers.finishHeading} />
                        {!locked && (
                          <div aria-hidden="true" className="absolute top-0 right-0 w-[6px] h-full cursor-col-resize z-20 hover:bg-white/20"
                            onPointerDown={(e) => handlers.startResize(e, 'col', col.id)} onClick={(e) => e.stopPropagation()} />
                        )}
                      </div>,
                    );
                  }
                  cursor = ce;
                }
                if (cursor < grid.cols.length) {
                  out.push(<div key="hsp-end" aria-hidden="true" className="shrink-0" style={{ width: colPrefix[grid.cols.length] - colPrefix[cursor] }} />);
                }
                return out;
              })()}
            </div>
            {(() => {
              // Keep cells (editing/menu/selected/lightbox) mount as
              // non-contiguous segments; spacers preserve geometry.
              const keepCells = [editing, menu, selected, lightboxCell, detailCell, returnCell, searchJumpTarget].filter((c) => c && c.rowId);
              const keepRowIdx = keepCells.map((c) => rowIndexById.get(c.rowId));
              const rowSegs = axisSegments(win.rows, keepRowIdx, grid.rows.length);
              const out = [];
              let cursor = 0;
              for (const [segStart, segEnd] of rowSegs) {
                if (segStart > cursor) {
                  out.push(<div key={`rsp-${cursor}`} aria-hidden="true" style={{ height: rowPrefix[segStart] - rowPrefix[cursor] }} />);
                }
                for (let rowIndex = segStart; rowIndex < segEnd; rowIndex++) {
                  const row = grid.rows[rowIndex];
                  const keepColIdx = keepCells
                    .filter((c) => c.rowId === row.id)
                    .map((c) => colIndexById.get(c.colId));
                  const colSegs = axisSegments(win.cols, keepColIdx, grid.cols.length);
                  const rowOut = [];
                  let colCursor = 0;
                  for (const [cs, ce] of colSegs) {
                    if (cs > colCursor) {
                      rowOut.push(<div key={`csp-${colCursor}`} aria-hidden="true" className="shrink-0" style={{ width: colPrefix[cs] - colPrefix[colCursor] }} />);
                    }
                    for (let colIndex = cs; colIndex < ce; colIndex++) {
                      const col = grid.cols[colIndex];
                      const cell = row.cells[col.id];
                      const key = `${row.id}|${col.id}`;
                      rowOut.push(
                        <EventCell
                          key={col.id}
                          rowId={row.id}
                          colId={col.id}
                          rowIndex={rowIndex}
                          colIndex={colIndex}
                          role={colRoleOf(col, colIndex, grid.cols.length)}
                          colW={col.w}
                          rowH={row.h}
                          cell={cell}
                          url={imgUrls[key]}
                          natural={imgNatural[key]}
                          isEditing={editing?.rowId === row.id && editing?.colId === col.id}
                          isSelected={selected?.rowId === row.id && selected?.colId === col.id}
                          isDragOver={dragOver === key}
                          matches={matchedCellKeys.has(key)}
                          heading={typeof col.heading === 'string' ? col.heading : ''}
                          locked={locked}
                          handlers={handlers}
                          isVisible={visibleKeys.has(key)}
                        />,
                      );
                    }
                    colCursor = ce;
                  }
                  if (colCursor < grid.cols.length) {
                    rowOut.push(<div key="csp-end" aria-hidden="true" className="shrink-0" style={{ width: colPrefix[grid.cols.length] - colPrefix[colCursor] }} />);
                  }
                  out.push(
                    <div key={row.id} data-testid={`event-row-${row.id}`} className="flex relative" style={{ height: row.h }}>
                      {rowOut}
                    </div>,
                  );
                }
                cursor = segEnd;
              }
              if (cursor < grid.rows.length) {
                out.push(<div key="rsp-end" aria-hidden="true" style={{ height: rowPrefix[grid.rows.length] - rowPrefix[cursor] }} />);
              }
              return out;
            })()}
          </div>
        </div>
      )}

      {/* Cell context menu — add a column to the left or right of this
          cell, or delete the column / row this cell sits in. The deletes
          ask for confirmation first (see deleteColumn / deleteRow), and
          are disabled when only one column / row is left. */}
      {menu && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setMenu(null)} onContextMenu={(e) => { e.preventDefault(); setMenu(null); }} onWheel={() => setMenu(null)} />
          <div
            ref={evMenuRef} role="menu" aria-label="Row and column options"
            data-testid="ev-ctx-menu"
            className="fixed z-50 rounded-lg border border-[#262626] bg-black px-1.5 py-1 shadow-2xl"
            style={{ left: menu.x, top: menu.y }}
          >
            {(() => {
              // Round 23 B10/B3: accurate side labels + cap +
              // delete-block reason. A new column always lands in
              // the middle, so "left" of the first column / "right"
              // of the last would insert on the opposite side of
              // the label — those sides are disabled with the why.
              const menuColIdx = grid?.cols.findIndex((c) => c.id === menu.colId) ?? -1;
              const atCap = (grid?.cols.length ?? 0) >= MAX_COLS;
              const leftBlocked = !!grid && menuColIdx === 0
                && colRoleOf(grid.cols[0], 0, grid.cols.length) === 'notes';
              const rightBlocked = !!grid && menuColIdx === grid.cols.length - 1
                && colRoleOf(grid.cols[grid.cols.length - 1], grid.cols.length - 1, grid.cols.length) === 'notes';
              const delBlock = grid ? columnDeleteBlock(grid.cols, grid.rows, menu.colId) : null;
              const addTitle = (blocked, side) => locked
                ? 'Locked — unlock to adjust rows/columns'
                : atCap ? `This event already has the maximum ${MAX_COLS} columns`
                : blocked ? `New chart columns go on the inner side of the ${side} notes column`
                : undefined;
              return (
                <>
            <button
              role="menuitem"
              data-testid="ev-ctx-add-left"
              disabled={locked || atCap || leftBlocked}
              title={addTitle(leftBlocked, 'first')}
              onClick={() => { addColumn('left'); closeEvMenuAndReturn(); }}
              className="flex w-full items-center rounded-full border border-[#262626] px-4 py-1.5 text-left font-label-md font-bold text-white hover:bg-[#2f2f2f] transition-colors whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ fontSize: '14px' }}
            >
              Add column left
            </button>
            <div className="mx-2 h-px bg-[#262626]" />
            <button
              role="menuitem" data-testid="ev-ctx-add-right"
              disabled={locked || atCap || rightBlocked}
              title={addTitle(rightBlocked, 'last')}
              onClick={() => { addColumn('right'); closeEvMenuAndReturn(); }}
              className="flex w-full items-center rounded-full border border-[#262626] px-4 py-1.5 text-left font-label-md font-bold text-white hover:bg-[#2f2f2f] transition-colors whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ fontSize: '14px' }}
            >
              Add column right
            </button>
            <div className="mx-2 h-px bg-[#262626]" />
            <button
              role="menuitem" data-testid="ev-ctx-del-col"
              disabled={locked || !!delBlock}
              title={locked ? 'Locked — unlock to adjust rows/columns' : (delBlock ?? undefined)}
              onClick={() => { deleteColumn(); }}
              className="flex w-full items-center rounded-full border border-[#262626] px-4 py-1.5 text-left font-label-md font-bold text-white hover:bg-[#2f2f2f] transition-colors whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ fontSize: '14px' }}
            >
              Delete column
            </button>
            {!menu.heading && (
              <>
                <div className="mx-2 h-px bg-[#262626]" />
                <button
                  role="menuitem" data-testid="ev-ctx-del-row"
                  disabled={locked || (grid?.rows.length ?? 0) <= 1}
                  title={locked ? 'Locked — unlock to adjust rows/columns' : (grid?.rows.length ?? 0) <= 1 ? 'Cannot delete the last row' : undefined}
                  onClick={() => { deleteRow(); }}
                  className="flex w-full items-center rounded-full border border-[#262626] px-4 py-1.5 text-left font-label-md font-bold text-white hover:bg-[#2f2f2f] transition-colors whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed"
                  style={{ fontSize: '14px' }}
                >
                  Delete row
                </button>
              </>
            )}
                </>
              );
            })()}
          </div>
        </>
      )}

      {/* Fullscreen chart — double-click a picture. Same lightbox and
          toolkit as the detail page; marks persist inside the cell. */}
      {lightboxCell && grid && (() => {
        const { rowId, colId } = lightboxCell;
        const cell = grid.rows.find((r) => r.id === rowId)?.cells[colId];
        if (cell?.t !== 'image' || cell.empty) return null;
        const url = imgUrls[`${rowId}|${colId}`];
        return (
          <EventLightbox
            imgSrc={lightboxOriginal || url}
            imgBlurred={lightboxOriginalPending && !lightboxOriginal}
            annotations={cell.ann ?? []}
            onPersistAnnotations={(ann) => persistCellAnnotations(rowId, colId, ann)}
            onClose={() => { setLightboxCell(null); if (gridRef.current) saveEventGrid(event.id, gridRef.current); }}
            getOriginalUrl={async () => lightboxOriginal || getEventCellOriginalUrl(event.id, rowId, colId)}
            downloadSuggestedName={`Snowball ${event.name}.png`.replace(/[\\/:*?"<>|]+/g, '-')}
          />
        );
      })()}
    </div>
  );
});

export default EventGrid;
