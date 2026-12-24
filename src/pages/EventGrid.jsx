import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { getEventCellImage, getEventCellOriginalUrl, getEventGrid, saveEventGrid, scheduleEventGridSave, revokeEventCellImages, setEventCellImage, deleteEventCellImage, deleteEventColumn, deleteEventRow, onEventSaveStatus, getFailedEventSaves } from '../data/storage.js';
import { validateDecodableImage, sanitizeAnnotations } from '../data/exportChart.js';
import ChartLightbox from '../components/ChartLightbox.jsx';
import ReadOnlyMarks from '../components/ReadOnlyMarks.jsx';
import { openMenuFromKeyboard } from '../components/useDialogTrap.js';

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
   kilometre-wide column. Valid grids pass through value-identical. */
const sanitizeEventGrid = (g) => {
  const fallback = {
    v: 1,
    cols: [{ id: 'c1', w: 180 }],
    rows: [{ id: 'r1', h: 120, cells: {} }],
  };
  if (!g || typeof g !== 'object' || !Array.isArray(g.cols) || !Array.isArray(g.rows)) return fallback;
  const seenCols = new Set();
  const cols = [];
  for (const c of g.cols) {
    if (!c || typeof c !== 'object' || c.id == null || c.id === '') continue;
    const id = String(c.id);
    if (seenCols.has(id)) continue;
    seenCols.add(id);
    cols.push({ id, w: Number.isFinite(c.w) ? Math.max(MIN_COL_W, Math.min(MAX_COL_W, c.w)) : 180 });
    if (cols.length >= MAX_COLS) break;
  }
  if (!cols.length) return fallback;
  const colIds = new Set(cols.map((c) => c.id));
  const seenRows = new Set();
  const rows = [];
  for (const r of g.rows) {
    if (!r || typeof r !== 'object' || r.id == null || r.id === '') continue;
    const id = String(r.id);
    if (seenRows.has(id)) continue;
    seenRows.add(id);
    const cells = {};
    if (r.cells && typeof r.cells === 'object') {
      for (const [colId, cell] of Object.entries(r.cells)) {
        if (!colIds.has(colId) || !cell || typeof cell !== 'object') continue;
        if (cell.t === 'text') {
          cells[colId] = {
            t: 'text',
            v: typeof cell.v === 'string' ? cell.v : (Number.isFinite(cell.v) ? String(cell.v) : ''),
          };
        } else if (cell.t === 'image') {
          const ann = sanitizeAnnotations(cell.ann);
          cells[colId] = ann.length ? { t: 'image', ann } : { t: 'image' };
        }
      }
    }
    rows.push({
      id,
      h: Number.isFinite(r.h) ? Math.max(MIN_ROW_H, Math.min(MAX_ROW_H, r.h)) : 120,
      cells,
    });
    if (rows.length >= MAX_ROWS) break;
  }
  if (!rows.length) return fallback;
  return { v: 1, cols, rows, ...(g.locked ? { locked: true } : {}) };
};

/* MED 19: one memoised cell. The grid used to re-render every cell on
   every keystroke and every picture load (O(n²) across n pictures).
   Props are primitives / stable cell objects and every handler is a
   stable callback, so a cell re-renders only when IT changes. */
const EventCell = memo(function EventCell({
  rowId, colId, rowIndex, colIndex, colW, rowH, cell, url, natural,
  isEditing, isSelected, isDragOver, matches, locked, handlers,
}) {
  const key = `${rowId}|${colId}`;
  const rootRef = useRef(null);
  // MED 19: report viewport proximity so the parent only fetches a
  // picture Blob when its cell is near the screen (lazy), instead of
  // decoding every full-res original on open.
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return undefined;
    handlers.registerCell(key, el);
    return () => handlers.registerCell(key, null);
  }, [key, handlers]);

  const ann = cell?.t === 'image' && Array.isArray(cell.ann) ? cell.ann : null;
  return (
    <div
      ref={rootRef}
      data-testid={`event-cell-${rowId}-${colId}`}
      data-cell-key={key}
      data-kb-cell data-kb-row={rowIndex} data-kb-col={colIndex}
      tabIndex={0}
      className={`relative shrink-0 border border-[#262626] bg-black overflow-hidden outline-none ${matches ? 'ring-2 ring-[#2962ff] z-10' : ''} ${isDragOver ? 'ring-2 ring-[#2962ff] z-10' : ''} ${isSelected ? 'ring-2 ring-[#2962ff] z-10' : ''}`}
      style={{ width: colW }}
      onClick={(e) => handlers.cellClick(e, rowId, colId, cell)}
      onDoubleClick={() => handlers.cellDoubleClick(rowId, colId, cell)}
      onContextMenu={(e) => handlers.cellContextMenu(e, rowId, colId)}
      onKeyDown={(e) => openMenuFromKeyboard(e, (ev) => handlers.cellContextMenu(ev, rowId, colId))}
      onDragOver={(e) => handlers.cellDragOver(e, key)}
      onDragLeave={() => handlers.cellDragLeave(key)}
      onDrop={(e) => handlers.cellDrop(e, rowId, colId)}
      onPaste={(e) => handlers.cellPaste(e, rowId, colId)}
    >
      {isEditing ? (
        <textarea
          autoFocus
          data-testid={`event-cell-input-${rowId}-${colId}`}
          value={cell?.t === 'text' && typeof cell.v === 'string' ? cell.v : ''}
          onChange={(e) => handlers.editText(rowId, colId, e.target.value)}
          onBlur={() => handlers.finishEditing()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); e.currentTarget.blur(); }
            if (e.key === 'Escape') e.currentTarget.blur();
          }}
          className="w-full h-full bg-transparent resize-none outline-none text-white font-bold text-[13px] p-2 block"
        />
      ) : cell?.t === 'image' ? (
        <>
          <img
            src={url}
            alt=""
            draggable={false}
            loading="lazy"
            decoding="async"
            onLoad={(e) => {
              const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
              if (w && h) handlers.imgLoaded(key, w, h);
            }}
            className="w-full h-full object-contain pointer-events-none select-none"
          />
          {/* Marks from the fullscreen chart, read-only,
              over the displayed picture (contain math). */}
          {ann?.length > 0 && natural && (() => {
            const scale = Math.min(colW / natural.w, rowH / natural.h);
            const w = natural.w * scale;
            const h = natural.h * scale;
            return (
              <div
                data-testid={`event-ann-overlay-${rowId}-${colId}`}
                className="absolute z-[5] pointer-events-none"
                style={{ left: (colW - w) / 2, top: (rowH - h) / 2, width: w, height: h }}
              >
                <ReadOnlyMarks annotations={ann} testId="event-ann-mark" />
              </div>
            );
          })()}
        </>
      ) : cell?.t === 'text' ? (
        <div className="w-full h-full p-2 text-white font-bold text-[13px] whitespace-pre-wrap break-words overflow-hidden">
          {typeof cell.v === 'string' ? cell.v : ''}
        </div>
      ) : null}
      {/* Selected picture: × at the picture's own
          top-right corner deletes it (asks first). The
          picture is object-contain, so the corner is
          computed from the displayed picture rect, not
          the cell corner. */}
      {isSelected && cell?.t === 'image' && (() => {
        const scale = natural ? Math.min(colW / natural.w, rowH / natural.h) : null;
        const picW = natural ? natural.w * scale : colW;
        const picH = natural ? natural.h * scale : rowH;
        return (
          <button
            data-testid={`event-cell-del-img-${rowId}-${colId}`}
            title="Delete picture"
            aria-label="Delete picture"
            onClick={(e) => { e.stopPropagation(); handlers.deletePicture(rowId, colId); }}
            onDoubleClick={(e) => e.stopPropagation()}
            className="absolute z-30 w-[24px] h-[24px] rounded-full bg-black border border-white text-white leading-none flex items-center justify-center shadow-[0_1px_4px_rgba(0,0,0,0.8)] hover:bg-[#dc2626]"
            style={{ left: (colW + picW) / 2 - 28, top: (rowH - picH) / 2 + 4 }}
          >
            <span className="material-symbols-outlined text-[16px]">delete</span>
          </button>
        );
      })()}
      {/* Column/row resize handles — off while locked. */}
      {!locked && (
        <>
          <div
            className="absolute top-0 right-0 w-[6px] h-full cursor-col-resize z-20 hover:bg-white/20"
            onPointerDown={(e) => handlers.startResize(e, 'col', colId)}
            onClick={(e) => e.stopPropagation()}
          />
          <div
            className="absolute bottom-0 left-0 h-[6px] w-full cursor-row-resize z-20 hover:bg-white/20"
            onPointerDown={(e) => handlers.startResize(e, 'row', rowId)}
            onClick={(e) => e.stopPropagation()}
          />
        </>
      )}
    </div>
  );
});

const EventGrid = forwardRef(function EventGrid({ event, search, zoom }, ref) {
  const [grid, setGrid] = useState(null); // null = loading
  const [editing, setEditing] = useState(null); // { rowId, colId }
  const [menu, setMenu] = useState(null); // { x, y, rowId, colId }
  const [selected, setSelected] = useState(null); // { rowId, colId } — a clicked picture cell, ready to delete
  const [dragOver, setDragOver] = useState(null); // `${rowId}|${colId}`
  const [imgUrls, setImgUrls] = useState({});
  const [imgNatural, setImgNatural] = useState({}); // key -> { w, h } natural size, for the marks overlay
  const [lightboxCell, setLightboxCell] = useState(null); // { rowId, colId } — picture open fullscreen
  const [saveFailed, setSaveFailed] = useState(false);
  const [visibleKeys, setVisibleKeys] = useState(() => new Set()); // cells near the viewport (MED 19 lazy fetch)
  // Round 11 row virtualisation: only a window of rows mounts when
  // the grid is tall; spacers keep total height/scrollbar honest.
  // kbNav already scrolls + retries for unmounted target rows.
  const [rowWindow, setRowWindow] = useState({ start: 0, end: 80 });
  const gridBodyRef = useRef(null);
  const [lightboxOriginal, setLightboxOriginal] = useState(null);
  const gridRef = useRef(null);
  gridRef.current = grid;
  const resizeCleanupRef = useRef(null); // L7: active resize-drag listener cleanup
  const menuRef = useRef(null);
  menuRef.current = menu;
  const editingRef = useRef(null);
  editingRef.current = editing;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const eventIdRef = useRef(event.id);
  eventIdRef.current = event.id;
  // MED 20: negative cache — a picture cell whose Blob is missing
  // used to re-hit IndexedDB on every grid change / keystroke.
  const missingKeysRef = useRef(new Set());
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
    setImgUrls({});
    setImgNatural({});
    setVisibleKeys(new Set());
    missingKeysRef.current = new Set();
    loadingKeysRef.current = new Set();
    pictureSeqRef.current = new Map();
    deletingPictureRef.current = new Set();
    structuralBusyRef.current = false;
    getEventGrid(event.id).then((g) => { if (!cancelled) applyGrid(sanitizeEventGrid(g)); });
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
  // Cells register their element; the observer marks keys visible
  // (once visible, always — the Blob is then cached anyway).
  const registerCell = useCallback((key, el) => {
    if (el) {
      cellElsRef.current.set(key, el);
      observerRef.current?.observe(el);
      if (allVisibleRef.current) {
        setVisibleKeys((prev) => (prev.has(key) ? prev : new Set(prev).add(key)));
      }
    } else {
      const prev = cellElsRef.current.get(key);
      if (prev) observerRef.current?.unobserve(prev);
      cellElsRef.current.delete(key);
    }
  }, []);

  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') {
      allVisibleRef.current = true;
      setVisibleKeys(new Set(cellElsRef.current.keys()));
      return undefined;
    }
    const io = new IntersectionObserver((entries) => {
      const fresh = entries.filter((en) => en.isIntersecting).map((en) => en.target.dataset.cellKey).filter(Boolean);
      if (!fresh.length) return;
      setVisibleKeys((prev) => {
        if (fresh.every((k) => prev.has(k))) return prev;
        const next = new Set(prev);
        fresh.forEach((k) => next.add(k));
        return next;
      });
    }, { rootMargin: '300px' }); // round 11: tighter preload margin
    observerRef.current = io;
    cellElsRef.current.forEach((el) => io.observe(el));
    return () => { io.disconnect(); observerRef.current = null; };
  }, []);

  // Load the stored picture for every visible image cell that has
  // none yet. MED 20: missing Blobs are negative-cached and in-flight
  // loads are tracked, so typing / grid changes never re-fetch them.
  useEffect(() => {
    if (!grid) return;
    const eventId = event.id;
    const needed = [];
    for (const row of grid.rows) {
      for (const col of grid.cols) {
        const key = `${row.id}|${col.id}`;
        if (row.cells[col.id]?.t !== 'image') continue;
        if (imgUrls[key] || missingKeysRef.current.has(key) || loadingKeysRef.current.has(key)) continue;
        const wanted = visibleKeys.has(key)
          || (lightboxCell?.rowId === row.id && lightboxCell?.colId === col.id);
        if (wanted) needed.push([row.id, col.id, key]);
      }
    }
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
        if (cur?.t !== 'image') return;
        setImgUrls((prev) => (prev[key] ? prev : { ...prev, [key]: url }));
      } catch {
        if (eventIdRef.current === eventId) missingKeysRef.current.add(key);
      } finally {
        loadingKeysRef.current.delete(key);
      }
    });
    // imgUrls is read for the missing check; including it re-runs the
    // scan once per loaded picture, which is exactly when the next
    // batch may become needed.
  }, [grid, event.id, visibleKeys, lightboxCell, imgUrls]);

  // Round 11: compute the mounted row window from scroll position.
  useEffect(() => {
    if (!grid || grid.rows.length <= 80) { setRowWindow({ start: 0, end: grid?.rows.length ?? 0 }); return undefined; }
    let raf = 0;
    const compute = () => {
      raf = 0;
      const el = gridBodyRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const z = zoomRef.current || 1;
      const viewTop = Math.max(0, -rect.top) / z;
      const viewBottom = viewTop + window.innerHeight / z;
      let acc = 0; let start = 0; let end = grid.rows.length;
      for (let i = 0; i < grid.rows.length; i++) {
        const h = grid.rows[i].h;
        if (acc + h < viewTop - 600) start = i + 1;
        if (acc > viewBottom + 600) { end = i; break; }
        acc += h;
      }
      // Always mount rows being edited / menu'd / selected / open.
      const keep = [editingRef.current?.rowId, menuRef.current?.rowId, selected?.rowId, lightboxCell?.rowId];
      for (const id of keep) {
        const i = grid.rows.findIndex((r) => r.id === id);
        if (i >= 0) { start = Math.min(start, i); end = Math.max(end, i + 1); }
      }
      setRowWindow((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(compute); };
    compute();
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    return () => { document.removeEventListener('scroll', onScroll, true); window.removeEventListener('resize', onScroll); if (raf) cancelAnimationFrame(raf); };
  }, [grid, selected, lightboxCell]);

  // Round 11: prune picture URL/natural state for cells that are no
  // longer image cells (maps only grew before).
  useEffect(() => {
    if (!grid) return;
    const live = new Set();
    for (const row of grid.rows) for (const col of grid.cols) {
      if (row.cells[col.id]?.t === 'image') live.add(`${row.id}|${col.id}`);
    }
    setImgUrls((prev) => {
      const dead = Object.keys(prev).filter((k) => !live.has(k));
      if (!dead.length) return prev;
      const next = { ...prev }; dead.forEach((k) => delete next[k]); return next;
    });
    setImgNatural((prev) => {
      const dead = Object.keys(prev).filter((k) => !live.has(k));
      if (!dead.length) return prev;
      const next = { ...prev }; dead.forEach((k) => delete next[k]); return next;
    });
  }, [grid]);

  // Round 11: fullscreen shows the ORIGINAL; grid shows the thumb.
  useEffect(() => {
    if (!lightboxCell) { setLightboxOriginal(null); return undefined; }
    let cancelled = false; let url = null;
    getEventCellOriginalUrl(event.id, lightboxCell.rowId, lightboxCell.colId)
      .then((u) => { url = u; if (!cancelled) setLightboxOriginal(u); else if (u) URL.revokeObjectURL(u); })
      .catch(() => {});
    return () => { cancelled = true; if (url) URL.revokeObjectURL(url); };
  }, [lightboxCell, event.id]);

  // Escape closes the context menu, and clears a selected picture.
  // Not while the fullscreen chart is open: Escape there belongs to
  // the lightbox (disarm tool / close), and clearing the selection
  // behind it removed the dustbin when the user came back.
  useEffect(() => {
    if (lightboxCell) return;
    if (!menu && !selected) return;
    const fn = (e) => {
      if (e.key !== 'Escape') return;
      setMenu(null);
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
    const next = setCellIn(g, rowId, colId, clean.length ? { t: 'image', ann: clean } : { t: 'image' });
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
    const at = side === 'left' ? idx : idx + 1;
    const cols = [...g.cols];
    cols.splice(at, 0, { id: `c${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, w: 180 });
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
      const next = setCellIn(g, rowId, colId, undefined);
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
    const valid = await validateDecodableImage(file).catch(() => false);
    if (pictureSeqRef.current.get(key) !== seq) return; // superseded
    // Switched event while validating: abort rather than write this
    // (now stale) grid over the old event's stored grid.
    if (!mountedRef.current) return;
    if (!valid) {
      alert('That file is not a valid image. Please choose another file.');
      return;
    }
    let url;
    try {
      url = await setEventCellImage(event.id, rowId, colId, file);
    } catch (err) {
      console.warn('Event picture save failed:', err);
      alert('Could not save the picture. Please try again.');
      return;
    }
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
    update(setCellIn(g, rowId, colId, { t: 'image' }));
  }, [event.id, update]);

  // Paste a picture into a cell: click the cell (it takes focus, or
  // its text editor opens), then Ctrl+V. An image in the clipboard
  // replaces the cell's content, like a drop does; anything else
  // (plain text) is left alone so text pastes keep working in the
  // editor. The pasted picture ends up selected, ready to delete.
  const onCellPaste = useCallback(async (e, rowId, colId) => {
    const imgItem = Array.from(e.clipboardData?.items ?? []).find((i) => i.type.startsWith('image/'));
    if (!imgItem) return;
    e.preventDefault();
    const file = imgItem.getAsFile();
    if (!file) return;
    await replacePicture(file, rowId, colId, { select: true });
  }, [replacePicture]);

  const onCellDrop = useCallback(async (e, rowId, colId) => {
    e.preventDefault();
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
    const onMove = (ev) => {
      if (ev.pointerId !== pointerId) return;
      if (gridRef.current?.locked) return; // locked mid-drag: stop resizing
      const d = ((kind === 'col' ? ev.clientX : ev.clientY) - startPos) / (zoomRef.current || 1);
      if (Math.abs(d) > 1) moved = true;
      const size = Math.max(
        kind === 'col' ? MIN_COL_W : MIN_ROW_H,
        Math.min(kind === 'col' ? MAX_COL_W : MAX_ROW_H, Math.round(startSize + d)),
      );
      setGrid((prev) => {
        if (!prev) return prev;
        const next = kind === 'col'
          ? { ...prev, cols: prev.cols.map((c) => (c.id === id ? { ...c, w: size } : c)) }
          : { ...prev, rows: prev.rows.map((r) => (r.id === id ? { ...r, h: size } : r)) };
        gridRef.current = next;
        return next;
      });
    };
    const finish = (ev) => {
      if (ev && ev.pointerId !== pointerId) return;
      removeListeners();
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
    cellClick: (e, rowId, colId, cell) => {
      if (cell?.t === 'image') {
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
    cellDoubleClick: (rowId, colId, cell) => {
      // Double-click a picture: fullscreen with the
      // same annotation toolkit as the detail page.
      if (cell?.t === 'image') {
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
    finishEditing: () => {
      setEditing(null);
      if (gridRef.current) saveEventGrid(event.id, gridRef.current);
    },
    imgLoaded: (key, w, h) => {
      setImgNatural((prev) => (prev[key]?.w === w && prev[key]?.h === h ? prev : { ...prev, [key]: { w, h } }));
    },
  }), [registerCell, deletePicture, startResize, onCellPaste, onCellDrop, applyGrid, event.id]);

  const q = (search ?? '').trim().toLowerCase();

  return (
    <div
      data-testid="event-grid"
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
          <span className="material-symbols-outlined text-[20px]">{locked ? 'lock' : 'lock_open'}</span>
        </button>
        {saveFailed && (
          <span data-testid="event-save-failed" className="text-[#ef4444] text-[12px] font-bold">Save failed</span>
        )}
      </div>
      {grid === null ? (
        <div className="py-16 text-center text-on-surface-variant font-label-md text-label-md">Loading event…</div>
      ) : (
        <div className="p-[calc(16px*var(--tz))]">
          <div ref={gridBodyRef} style={{ zoom: zoom || 1 }} className="inline-block" data-testid="event-grid-body" data-mounted-rows={Math.min(rowWindow.end, grid.rows.length) - rowWindow.start}>
            {rowWindow.start > 0 && (
              <div aria-hidden="true" style={{ height: grid.rows.slice(0, rowWindow.start).reduce((a, r) => a + r.h, 0) }} />
            )}
            {grid.rows.slice(rowWindow.start, rowWindow.end).map((row, i) => { const rowIndex = rowWindow.start + i; return (
              <div key={row.id} data-testid={`event-row-${row.id}`} className="flex relative" style={{ height: row.h }}>
                {grid.cols.map((col, colIndex) => {
                  const cell = row.cells[col.id];
                  const key = `${row.id}|${col.id}`;
                  return (
                    <EventCell
                      key={col.id}
                      rowId={row.id}
                      colId={col.id}
                      rowIndex={rowIndex}
                      colIndex={colIndex}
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
                    />
                  );
                })}
              </div>
            ); })}
            {rowWindow.end < grid.rows.length && (
              <div aria-hidden="true" style={{ height: grid.rows.slice(rowWindow.end).reduce((a, r) => a + r.h, 0) }} />
            )}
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
            data-testid="ev-ctx-menu"
            className="fixed z-50 rounded-lg border border-[#262626] bg-black px-1.5 py-1 shadow-2xl"
            style={{ left: menu.x, top: menu.y }}
          >
            <button
              autoFocus
              data-testid="ev-ctx-add-left"
              disabled={locked}
              title={locked ? 'Locked — unlock to adjust rows/columns' : undefined}
              onClick={() => addColumn('left')}
              className="flex w-full items-center rounded-full border border-[#262626] px-4 py-1.5 text-left font-label-md font-bold text-white hover:bg-[#2f2f2f] transition-colors whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ fontSize: '14px' }}
            >
              Add column left
            </button>
            <div className="mx-2 h-px bg-[#262626]" />
            <button
              data-testid="ev-ctx-add-right"
              disabled={locked}
              title={locked ? 'Locked — unlock to adjust rows/columns' : undefined}
              onClick={() => addColumn('right')}
              className="flex w-full items-center rounded-full border border-[#262626] px-4 py-1.5 text-left font-label-md font-bold text-white hover:bg-[#2f2f2f] transition-colors whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ fontSize: '14px' }}
            >
              Add column right
            </button>
            <div className="mx-2 h-px bg-[#262626]" />
            <button
              data-testid="ev-ctx-del-col"
              disabled={locked || (grid?.cols.length ?? 0) <= 1}
              title={locked ? 'Locked — unlock to adjust rows/columns' : (grid?.cols.length ?? 0) <= 1 ? 'Cannot delete the last column' : undefined}
              onClick={() => deleteColumn()}
              className="flex w-full items-center rounded-full border border-[#262626] px-4 py-1.5 text-left font-label-md font-bold text-white hover:bg-[#2f2f2f] transition-colors whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ fontSize: '14px' }}
            >
              Delete column
            </button>
            <div className="mx-2 h-px bg-[#262626]" />
            <button
              data-testid="ev-ctx-del-row"
              disabled={locked || (grid?.rows.length ?? 0) <= 1}
              title={locked ? 'Locked — unlock to adjust rows/columns' : (grid?.rows.length ?? 0) <= 1 ? 'Cannot delete the last row' : undefined}
              onClick={() => deleteRow()}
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
        if (cell?.t !== 'image') return null;
        const url = imgUrls[`${rowId}|${colId}`];
        return (
          <ChartLightbox
            imgSrc={lightboxOriginal || url}
            annotations={cell.ann ?? []}
            onPersistAnnotations={(ann) => persistCellAnnotations(rowId, colId, ann)}
            onAnnotationsPreview={(ann) => { const g = gridRef.current; if (g) applyGrid(setCellIn(g, rowId, colId, { t: 'image', ann: sanitizeAnnotations(ann) })); }}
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
