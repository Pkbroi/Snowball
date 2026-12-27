import { forwardRef, lazy, memo, Suspense, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { getEventCellImage, getEventCellOriginalUrl, getEventGrid, saveEventGrid, scheduleEventGridSave, revokeEventCellImages, releaseEventCellImage, setEventCellImage, deleteEventCellImage, deleteEventColumn, deleteEventRow, onEventSaveStatus, getFailedEventSaves, healEventThumbTier } from '../data/storage.js';
import { sanitizeAnnotations } from '../data/exportChart.js';
import ChartLightbox from '../components/ChartLightbox.jsx';
import ReadOnlyMarks from '../components/ReadOnlyMarks.jsx';
import { openMenuFromKeyboard, useMenuPattern } from '../components/useDialogTrap.js';
import { prefixSums, gridWindow, axisSegments, EVENT_CELL_BUDGET } from './eventWindow.js';

const NotesEditor = lazy(() => import('./NotesEditor.jsx'));
// Replica roles: first/last columns are typed-text notes, every
// middle column is a chart cell with a detail page. Roles follow
// position; add/delete keep first/last fixed (see addColumn).
const colRole = (colIndex, totalCols) => (colIndex === 0 || colIndex === totalCols - 1 ? 'notes' : 'chart');
const cellDetail = (cell) => ({
  notes: typeof cell?.detail?.notes === 'string' ? cell.detail.notes : '',
  tags: Array.isArray(cell?.detail?.tags) ? cell.detail.tags.filter((t) => typeof t === 'string') : [],
});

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
   The search bar highlights matching text cells (same blue as search
   marking elsewhere). The grid owns its own state and persists each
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
    cols: g.cols.filter((c) => c.id !== colId),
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
        if (cell.t === 'text') {
          cells[colId] = {
            ...cell,
            t: 'text',
            v: typeof cell.v === 'string' ? cell.v : (Number.isFinite(cell.v) ? String(cell.v) : ''),
          };
        } else if (cell.t === 'image') {
          const ann = sanitizeAnnotations(cell.ann, onWarn);
          const { ann: _ann, detail, empty, ...rest } = cell;
          cells[colId] = {
            ...rest, t: 'image',
            ...(empty ? { empty: true } : {}),
            ...(detail && typeof detail === 'object' ? { detail: { ...detail, ...cellDetail(cell) } } : {}),
            ...(ann.length ? { ann } : {}),
          };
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
  rowId, colId, rowIndex, colIndex, totalCols, colW, rowH, cell, url, natural,
  isEditing, isSelected, isDragOver, matches, locked, handlers,
}) {
  const key = `${rowId}|${colId}`;
  const rootRef = useRef(null);
  const role = colRole(colIndex, totalCols);
  const isImage = cell?.t === 'image' && !cell.empty;
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return undefined;
    handlers.registerCell(key, el);
    return () => handlers.registerCell(key, null);
  }, [key, handlers, isImage]);

  const ann = isImage && Array.isArray(cell.ann) ? cell.ann : null;
  const notesStyle = colIndex === 0
    ? 'p-3 font-bold text-white text-[14px] leading-5 whitespace-pre-wrap break-words overflow-hidden'
    : 'p-3 font-bold text-white text-[13px] leading-snug whitespace-pre-wrap break-words overflow-hidden';
  const imageBlock = (
    <>
      <img src={url} alt="" draggable={false} loading="lazy" decoding="async"
        onLoad={(e) => { const { naturalWidth: w, naturalHeight: h } = e.currentTarget; if (w && h) handlers.imgLoaded(key, w, h); }}
        onError={() => handlers.imgError?.(key, rowId, colId, url)}
        className="w-full h-full object-contain pointer-events-none select-none" />
      {ann?.length > 0 && natural && (() => {
        const scale = Math.min(colW / natural.w, rowH / natural.h);
        const w = natural.w * scale; const h = natural.h * scale;
        return (
          <div data-testid={`event-ann-overlay-${rowId}-${colId}`} className="absolute z-[5] pointer-events-none"
            style={{ left: (colW - w) / 2, top: (rowH - h) / 2, width: w, height: h }}>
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
      tabIndex={0} role="button"
      aria-label={isImage
        ? `Row ${rowIndex + 1} column ${colIndex + 1}, picture${ann?.length ? ` with ${ann.length} mark${ann.length === 1 ? '' : 's'}` : ''}. Press Enter to open, Delete to remove, Shift+F10 for row and column options`
        : cell?.t === 'text'
          ? `Row ${rowIndex + 1} column ${colIndex + 1}: ${cell.v}. Press Enter to ${role === 'chart' ? 'open detail' : 'edit'}, Shift+F10 for row and column options`
          : `Row ${rowIndex + 1} column ${colIndex + 1}, empty ${role}. Press Enter to ${role === 'chart' ? 'open detail' : 'type'}, Shift+F10 for row and column options`}
      className={`${role === 'chart' ? 'glass-cell p-1' : ''} relative shrink-0 border-r border-b border-[#262626] bg-black overflow-hidden outline-none hover:shadow-[inset_0_0_0_1px_rgba(255,255,255,0.3)] ${matches || isDragOver || isSelected ? 'ring-2 ring-inset ring-[#2962ff] z-10' : ''}`}
      style={{ width: colW }}
      onClick={(e) => handlers.cellClick(e, rowId, colId, cell, role)}
      onDoubleClick={() => handlers.cellDoubleClick(rowId, colId, cell, role)}
      onContextMenu={(e) => handlers.cellContextMenu(e, rowId, colId)}
      onKeyDown={(e) => {
        if (openMenuFromKeyboard(e, (ev) => handlers.cellContextMenu(ev, rowId, colId))) return;
        if ((e.key === 'Delete' || e.key === 'Backspace') && isSelected && isImage) {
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
            if (e.key === 'Escape') e.currentTarget.blur();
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
      : cell?.t === 'text' ? <div className={`w-full h-full ${notesStyle}`}>{cell.v}</div>
      : null}
      {isSelected && isImage && (() => {
        const scale = natural ? Math.min(colW / natural.w, rowH / natural.h) : null;
        const picW = natural ? natural.w * scale : colW;
        const picH = natural ? natural.h * scale : rowH;
        return (
          <button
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

/* Chart-cell detail page (replica): chart in a glass frame
   (double-click = fullscreen toolkit), tags as deep-black capsules
   under the chart, rich-text notes below — same arrangement/style
   as the journal detail page. Data lives in cell.detail. */
function EventDetail({ eventName, heading, cellKey, cell, url, onBack, onFullscreen, onReplace, onUpdateDetail, onStep, canStep }) {
  const detail = cellDetail(cell);
  const [tagDraft, setTagDraft] = useState('');
  const [editingTag, setEditingTag] = useState(null);
  const [natural, setNatural] = useState(null);
  const quillRef = useRef(null);
  const isImage = cell?.t === 'image' && !cell.empty;
  const ann = isImage && Array.isArray(cell.ann) ? cell.ann : [];
  const setTags = (tags) => onUpdateDetail({ ...detail, tags });
  return (
    <div data-testid="event-detail" className="p-4 flex flex-col gap-3 max-w-[920px] mx-auto w-full">
      <div className="flex items-center gap-3">
        <button data-testid="event-detail-back" onClick={onBack}
          className="bg-[#050505] text-white font-black text-[13px] rounded-full px-4 py-2 border border-white/20 hover:bg-[#2f2f2f]">← Back</button>
        <span className="bg-black text-white font-black text-[13px] rounded-full px-4 py-2 border border-white/20" data-testid="event-detail-title">
          {heading || eventName}
        </span>
        <span className="flex-1" />
        <button data-testid="event-detail-prev" disabled={!canStep.prev} onClick={() => onStep(-1)} aria-label="Previous chart"
          className="bg-[#050505] text-white font-black rounded-full w-9 h-9 border border-white/20 disabled:opacity-30">←</button>
        <button data-testid="event-detail-next" disabled={!canStep.next} onClick={() => onStep(1)} aria-label="Next chart"
          className="bg-[#050505] text-white font-black rounded-full w-9 h-9 border border-white/20 disabled:opacity-30">→</button>
      </div>
      <div data-testid="event-detail-chart" tabIndex={0}
        className="glass-cell relative border border-[#262626] bg-black overflow-hidden aspect-[1916/1000] cursor-pointer outline-none"
        title="Double-click for fullscreen · drop or paste a chart to replace"
        onDoubleClick={() => { if (isImage) onFullscreen(); }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => { e.preventDefault(); const f = [...(e.dataTransfer.files ?? [])].find((x) => x.type.startsWith('image/')); if (f) onReplace(f); }}
        onPaste={(e) => { const it = Array.from(e.clipboardData?.items ?? []).find((i) => i.type.startsWith('image/')); const f = it?.getAsFile(); if (f) { e.preventDefault(); onReplace(f); } }}
        onClick={(e) => e.currentTarget.focus()}>
        {isImage && url ? (
          <>
            <img src={url} alt="" draggable={false} className="absolute inset-0 w-full h-full object-contain"
              onLoad={(e) => setNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })} />
            {ann.length > 0 && natural && (
              <div className="absolute inset-0 pointer-events-none"><ReadOnlyMarks annotations={ann} testId="event-detail-mark" /></div>
            )}
          </>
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
          <span key={`${tag}-${i}`} data-testid={`event-detail-tag-${tag}`}
            className="bg-black text-white font-black text-[12px] rounded-full pl-3 pr-1.5 py-1 border border-white/20 flex items-center gap-1"
            onContextMenu={(e) => { e.preventDefault(); setEditingTag(i); }}>
            {editingTag === i ? (
              <input autoFocus defaultValue={tag} aria-label={`Edit tag ${tag}`} data-testid="event-detail-tag-edit"
                className="bg-transparent outline-none font-black text-[12px] w-24"
                onBlur={(e) => { const v = e.target.value.trim(); setEditingTag(null); setTags(v ? detail.tags.map((t, j) => (j === i ? v : t)) : detail.tags.filter((_, j) => j !== i)); }}
                onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setEditingTag(null); }} />
            ) : tag}
            <button aria-label={`Delete tag ${tag}`} onClick={() => setTags(detail.tags.filter((_, j) => j !== i))}
              className="text-white/70 hover:text-white px-1">×</button>
          </span>
        ))}
        <input value={tagDraft} onChange={(e) => setTagDraft(e.target.value)} placeholder="Add tag..."
          aria-label="Add tag" data-testid="event-detail-tag-add"
          onKeyDown={(e) => { if (e.key === 'Enter' && tagDraft.trim()) { if (!detail.tags.includes(tagDraft.trim())) setTags([...detail.tags, tagDraft.trim()]); setTagDraft(''); } }}
          className="bg-transparent border-none text-[12px] text-white font-bold focus:outline-none placeholder-on-surface-variant w-24" />
      </div>
      <div data-testid="event-detail-notes" className="bg-black border border-[#262626] rounded-xl min-h-[260px] flex flex-col px-3 py-2">
        <Suspense fallback={<div className="p-3 text-white/60 font-bold">Loading notes…</div>}>
          <NotesEditor quillRef={quillRef} value={detail.notes} dayKey={cellKey}
            onChange={(html) => onUpdateDetail({ ...cellDetail(cell), notes: html })} />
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
  const [saveFailed, setSaveFailed] = useState(false);
  const [visibleKeys, setVisibleKeys] = useState(() => new Set()); // cells near the viewport (MED 19 lazy fetch)
  // Round 14 2D windowing (HIGH 6): only a window of rows AND
  // columns mounts, under a mounted-cell budget; spacers keep total
  // height/width and the scrollbars honest. Editing/menu/selected/
  // lightbox cells mount as non-contiguous keep segments (the old
  // row window expanded contiguously, mounting everything between
  // the viewport and a selected picture). kbNav scrolls + retries
  // for unmounted target cells, which then enter the window.
  const [win, setWin] = useState({ rows: { start: 0, end: 80 }, cols: { start: 0, end: 50 } });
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
      if (!g || g.rows.length >= MAX_ROWS) return; // round 11 cap = sanitise cap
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
      applyGrid(sanitizeEventGrid(g, (m) => warnings.push(m)));
      if (warnings.length) alert(warnings.join('\n\n'));
    });
    return () => { cancelled = true; };
  }, [event.id, applyGrid]);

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
        setImgUrls((prev) => (prev[key] ? prev : { ...prev, [key]: url }));
      } catch {
        if (eventIdRef.current === eventId) missingKeysRef.current.add(key);
      } finally {
        loadingKeysRef.current.delete(key);
      }
    });
  }, [grid, event.id, visibleKeys, lightboxCell, detailCell, imgUrls, rowIndexById]);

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
    for (const c of [editing, menu, selected, lightboxCell, detailCell]) {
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
  }, [grid, win, imgUrls, editing, menu, selected, lightboxCell, detailCell, rowIndexById, colIndexById, event.id]);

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
    const clean = sanitizeAnnotations(ann);
    const cur = g.rows.find((r) => r.id === rowId)?.cells[colId];
    const next = setCellIn(g, rowId, colId, { ...(cur?.detail ? { detail: cur.detail } : {}), t: 'image', ...(clean.length ? { ann: clean } : {}) });
    applyGrid(next);
    scheduleEventGridSave(event.id, next);
  }, [applyGrid, event.id]);

  const addColumn = useCallback((side) => {
    const m = menuRef.current;
    if (!m) return;
    const g = gridRef.current;
    if (!g) return;
    if (g.cols.length >= MAX_COLS) { setMenu(null); return; } // round 11 cap
    const idx = g.cols.findIndex((c) => c.id === m.colId);
    if (idx < 0) return;
    // First/last are fixed notes columns: a new column always
    // lands in the middle as a chart column.
    const at = Math.max(1, Math.min(g.cols.length - 1, side === 'left' ? idx : idx + 1));
    const cols = [...g.cols];
    cols.splice(at, 0, { id: `c${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, w: 225, heading: '' });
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
    if (!startGrid) return;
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
        deadKeys.forEach((k) => { missingKeysRef.current.delete(k); loadingKeysRef.current.delete(k); });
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
  }, [applyGrid, event.id]);

  // Delete the column / row the right-clicked cell sits in. Both ask
  // first: a column or row holds every cell in it, pictures included.
  const deleteColumn = useCallback(async () => {
    const m = menuRef.current;
    if (!m || structuralBusyRef.current) return;
    const g = gridRef.current;
    if (!g || g.cols.length <= 1) return;
    const delIdx = g.cols.findIndex((c) => c.id === m.colId);
    if (g.cols.length > 2 && (delIdx === 0 || delIdx === g.cols.length - 1)) return; // fixed notes columns
    if (!window.confirm('Delete this column? All cells in the column, including pictures, will be permanently deleted.')) return;
    const { colId } = m;
    setMenu(null);
    setSelected(null);
    if (editingRef.current?.colId === colId) setEditing(null);
    await runStructuralDelete('col', colId);
  }, [runStructuralDelete]);

  const deleteRow = useCallback(async () => {
    const m = menuRef.current;
    if (!m || structuralBusyRef.current) return;
    const g = gridRef.current;
    if (!g || g.rows.length <= 1) return;
    if (!window.confirm('Delete this row? All cells in the row, including pictures, will be permanently deleted.')) return;
    const { rowId } = m;
    setMenu(null);
    setSelected(null);
    if (editingRef.current?.rowId === rowId) setEditing(null);
    await runStructuralDelete('row', rowId);
  }, [runStructuralDelete]);

  // Delete the selected picture (the × on a selected picture cell).
  // Asks first, like the column/row deletes.
  const deletePicture = useCallback(async (rowId, colId) => {
    const key = `${rowId}|${colId}`;
    if (deletingPictureRef.current.has(key)) return;
    if (!window.confirm('Delete this picture?')) return;
    deletingPictureRef.current.add(key);
    pictureSeqRef.current.set(key, (pictureSeqRef.current.get(key) ?? 0) + 1);
    try {
      const g = gridRef.current;
      if (!g) return;
      const cell = g.rows.find((r) => r.id === rowId)?.cells[colId];
      const next = setCellIn(g, rowId, colId, cell?.detail ? { t: 'image', empty: true, detail: cell.detail } : undefined);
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
        const cur = gridRef.current;
        const curCell = cur?.rows.find((r) => r.id === rowId)?.cells[colId];
        if (cur && !curCell && cell) {
          const restored = setCellIn(cur, rowId, colId, cell);
          applyGrid(restored);
          scheduleEventGridSave(event.id, restored);
        }
        alert('Could not delete the picture. It has been kept — please try again.');
        return;
      }
      setSelected(null);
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
  }, [applyGrid, event.id]);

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
      alert(/not a readable image|Empty image/.test(err?.message ?? '')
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
    missingKeysRef.current.delete(key);
    loadingKeysRef.current.delete(key);
    setImgUrls((prev) => ({ ...prev, [key]: url }));
    setImgNatural((prev) => { const n = { ...prev }; delete n[key]; return n; });
    setEditing((cur) => (cur?.rowId === rowId && cur?.colId === colId ? null : cur));
    if (select) setSelected({ rowId, colId });
    // A new picture starts clean: the old picture's marks go with it.
    const curCell = g.rows.find((r) => r.id === rowId)?.cells[colId];
    update(setCellIn(g, rowId, colId, { t: 'image', ...(curCell?.detail ? { detail: curCell.detail } : {}) }));
  }, [event.id, update]);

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
    if (role === 'notes' && !(cell?.t === 'image' && !cell.empty)) { setDragOver(null); return; }
    setDragOver(null);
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
      if (role === 'chart') {
        const key = `${rowId}|${colId}`;
        setVisibleKeys((prev) => (prev.has(key) ? prev : new Set(prev).add(key)));
        setDetailCell({ rowId, colId });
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
        x: Math.min(e.clientX, window.innerWidth - 220),
        y: Math.min(e.clientY, window.innerHeight - 200),
        rowId,
        colId,
      });
    },
    cellDragOver: (e, key) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; setDragOver(key); },
    cellDragLeave: (key) => setDragOver((k) => (k === key ? null : k)),
    editText: (rowId, colId, v) => {
      // M2: save while typing (debounced in storage),
      // not only on blur — closing the window
      // mid-edit used to lose the un-blurred text.
      const next = gridRef.current ? setCellIn(gridRef.current, rowId, colId, v === '' ? undefined : { t: 'text', v }) : null;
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
      saveEventGrid(event.id, next);
    },
    finishEditing: () => {
      setEditing(null);
      if (gridRef.current) saveEventGrid(event.id, gridRef.current);
    },
    editHeading: (colId, heading) => {
      const g = gridRef.current; if (!g) return;
      const next = { ...g, cols: g.cols.map((c) => (c.id === colId ? { ...c, heading } : c)) };
      applyGrid(next); scheduleEventGridSave(event.id, next);
    },
    finishHeading: () => { if (gridRef.current) saveEventGrid(event.id, gridRef.current); },
    imgLoaded: (key, w, h) => {
      setImgNatural((prev) => (prev[key]?.w === w && prev[key]?.h === h ? prev : { ...prev, [key]: { w, h } }));
    },
    // A-M1: truncated event thumb that sniffed clean — drop +
    // regenerate from the original, once per broken URL.
    imgError: (key, rowId, colId, brokenUrl) => {
      if (healedEventThumbsRef.current.has(brokenUrl)) return;
      healedEventThumbsRef.current.add(brokenUrl);
      healEventThumbTier(event.id, rowId, colId).then((url) => {
        if (url && url !== brokenUrl) {
          setImgUrls((prev) => (prev[key] === brokenUrl ? { ...prev, [key]: url } : prev));
        }
      }).catch(() => {});
    },
  }), [registerCell, deletePicture, startResize, onCellPaste, onCellDrop, applyGrid, event.id]);

  const q = (search ?? '').trim().toLowerCase();

  const updateDetail = useCallback((rowId, colId, detail) => {
    const g = gridRef.current; if (!g) return;
    const cur = g.rows.find((r) => r.id === rowId)?.cells[colId];
    const base = cur?.t === 'image' ? cur : { t: 'image', empty: true };
    const next = setCellIn(g, rowId, colId, { ...base, detail });
    applyGrid(next); scheduleEventGridSave(event.id, next);
  }, [applyGrid, event.id]);

  const stepDetail = useCallback((dir) => {
    const g = gridRef.current; const dc = detailCell; if (!g || !dc) return;
    const idx = g.cols.findIndex((c) => c.id === dc.colId);
    const nextIdx = idx + dir;
    if (nextIdx < 1 || nextIdx > g.cols.length - 2) return;
    if (gridRef.current) saveEventGrid(event.id, gridRef.current);
    setDetailCell({ rowId: dc.rowId, colId: g.cols[nextIdx].id });
  }, [detailCell, event.id]);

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
      style={{ '--tz': zoom || 1, width: 'calc(100% * var(--tz))', minWidth: 'calc(1481px * var(--tz))' }}
    >
      <div className="flex items-center gap-[calc(12px*var(--tz))] px-[calc(16px*var(--tz))] py-[calc(12px*var(--tz))] border-b border-[#262626] flex-wrap">
        <span className="font-bold text-white text-[calc(15px*var(--tz))]">{event.name}</span>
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
      </div>
      {grid === null ? (
        <div role="status" className="py-16 text-center text-on-surface-variant font-label-md text-label-md">Loading event…</div>
      ) : detailCell && grid.rows.some((r) => r.id === detailCell.rowId) && grid.cols.some((c) => c.id === detailCell.colId) ? (() => {
        const { rowId, colId } = detailCell;
        const colIdx = grid.cols.findIndex((c) => c.id === colId);
        const cell = grid.rows.find((r) => r.id === rowId)?.cells[colId];
        return (
          <EventDetail
            eventName={event.name}
            heading={grid.cols[colIdx]?.heading ?? ''}
            cellKey={`${rowId}|${colId}`}
            cell={cell}
            url={imgUrls[`${rowId}|${colId}`]}
            onBack={() => { setDetailCell(null); if (gridRef.current) saveEventGrid(event.id, gridRef.current); }}
            onFullscreen={() => setLightboxCell({ rowId, colId })}
            onReplace={(file) => replacePicture(file, rowId, colId)}
            onUpdateDetail={(detail) => updateDetail(rowId, colId, detail)}
            onStep={stepDetail}
            canStep={{ prev: colIdx > 1, next: colIdx < grid.cols.length - 2 }}
          />
        );
      })() : (
        <div>
          <div ref={gridBodyRef} style={{ zoom: zoom || 1, width: colPrefix[grid.cols.length] }} className="inline-block" data-testid="event-grid-body"
            data-mounted-rows={win.rows.end - win.rows.start}
            data-mounted-cols={win.cols.end - win.cols.start}
            data-mounted-cells={(win.rows.end - win.rows.start) * (win.cols.end - win.cols.start)}>
            <div data-testid="event-heading-row" className="sticky top-0 z-20 flex bg-black border-b border-[#262626]">
              {grid.cols.map((col, colIndex) => (
                <div key={col.id} data-testid={`event-heading-${col.id}`}
                  className="relative shrink-0 border-r border-[#262626] flex items-center"
                  style={{ width: col.w }}
                  onContextMenu={(e) => handlers.cellContextMenu(e, grid.rows[0].id, col.id)}>
                  <input value={typeof col.heading === 'string' ? col.heading : ''}
                    aria-label={`Heading column ${colIndex + 1}`}
                    data-testid={`event-heading-input-${col.id}`}
                    onChange={(e) => handlers.editHeading(col.id, e.target.value)}
                    onBlur={() => handlers.finishHeading()}
                    onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                    className="w-full bg-transparent outline-none border-0 font-label-md font-bold text-white uppercase tracking-wider text-[14px] leading-5 p-2 placeholder-transparent" />
                  {!locked && (
                    <div aria-hidden="true" className="absolute top-0 right-0 w-[6px] h-full cursor-col-resize z-20 hover:bg-white/20"
                      onPointerDown={(e) => handlers.startResize(e, 'col', col.id)} onClick={(e) => e.stopPropagation()} />
                  )}
                </div>
              ))}
            </div>
            {(() => {
              // Keep cells (editing/menu/selected/lightbox) mount as
              // non-contiguous segments; spacers preserve geometry.
              const keepCells = [editing, menu, selected, lightboxCell, detailCell].filter(Boolean);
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
                          totalCols={grid.cols.length}
                          colW={col.w}
                          rowH={row.h}
                          cell={cell}
                          url={imgUrls[key]}
                          natural={imgNatural[key]}
                          isEditing={editing?.rowId === row.id && editing?.colId === col.id}
                          isSelected={selected?.rowId === row.id && selected?.colId === col.id}
                          isDragOver={dragOver === key}
                          matches={q !== '' && cell?.t === 'text' && typeof cell.v === 'string' && cell.v.toLowerCase().includes(q)}
                          locked={locked}
                          handlers={handlers}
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
            <button
              role="menuitem"
              data-testid="ev-ctx-add-left"
              disabled={locked}
              title={locked ? 'Locked — unlock to adjust rows/columns' : undefined}
              onClick={() => { addColumn('left'); closeEvMenuAndReturn(); }}
              className="flex w-full items-center rounded-full border border-[#262626] px-4 py-1.5 text-left font-label-md font-bold text-white hover:bg-[#2f2f2f] transition-colors whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ fontSize: '14px' }}
            >
              Add column left
            </button>
            <div className="mx-2 h-px bg-[#262626]" />
            <button
              role="menuitem" data-testid="ev-ctx-add-right"
              disabled={locked}
              title={locked ? 'Locked — unlock to adjust rows/columns' : undefined}
              onClick={() => { addColumn('right'); closeEvMenuAndReturn(); }}
              className="flex w-full items-center rounded-full border border-[#262626] px-4 py-1.5 text-left font-label-md font-bold text-white hover:bg-[#2f2f2f] transition-colors whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ fontSize: '14px' }}
            >
              Add column right
            </button>
            <div className="mx-2 h-px bg-[#262626]" />
            <button
              role="menuitem" data-testid="ev-ctx-del-col"
              disabled={locked || (grid?.cols.length ?? 0) <= 1 || ((grid?.cols.length ?? 0) > 2 && (() => { const i = grid.cols.findIndex((c) => c.id === menu.colId); return i === 0 || i === grid.cols.length - 1; })())}
              title={locked ? 'Locked — unlock to adjust rows/columns' : (grid?.cols.length ?? 0) <= 1 ? 'Cannot delete the last column' : 'First and last notes columns are fixed'}
              onClick={() => { deleteColumn(); closeEvMenuAndReturn(); }}
              className="flex w-full items-center rounded-full border border-[#262626] px-4 py-1.5 text-left font-label-md font-bold text-white hover:bg-[#2f2f2f] transition-colors whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ fontSize: '14px' }}
            >
              Delete column
            </button>
            <div className="mx-2 h-px bg-[#262626]" />
            <button
              role="menuitem" data-testid="ev-ctx-del-row"
              disabled={locked || (grid?.rows.length ?? 0) <= 1}
              title={locked ? 'Locked — unlock to adjust rows/columns' : (grid?.rows.length ?? 0) <= 1 ? 'Cannot delete the last row' : undefined}
              onClick={() => { deleteRow(); closeEvMenuAndReturn(); }}
              className="flex w-full items-center rounded-full border border-[#262626] px-4 py-1.5 text-left font-label-md font-bold text-white hover:bg-[#2f2f2f] transition-colors whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ fontSize: '14px' }}
            >
              Delete row
            </button>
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
