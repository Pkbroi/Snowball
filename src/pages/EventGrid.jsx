import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { getEventCellImage, getEventGrid, saveEventGrid, scheduleEventGridSave, revokeEventCellImages, setEventCellImage, deleteEventCellImage, deleteEventColumn, deleteEventRow, onEventSaveStatus, getFailedEventSaves } from '../data/storage.js';
import ChartLightbox from '../components/ChartLightbox.jsx';
import ReadOnlyMarks from '../components/ReadOnlyMarks.jsx';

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
  const gridRef = useRef(null);
  gridRef.current = grid;
  const resizeCleanupRef = useRef(null); // L7: active resize-drag listener cleanup

  useImperativeHandle(ref, () => ({
    addRow() {
      const g = gridRef.current;
      if (!g) return;
      // Locked: the new row copies the last row's height, so the
      // locked-in dimensions carry down the grid.
      const h = g.locked && g.rows.length ? g.rows[g.rows.length - 1].h : 120;
      const next = { ...g, rows: [...g.rows, { id: `r${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, h, cells: {} }] };
      setGrid(next);
      saveEventGrid(event.id, next);
    },
  }), [event.id]);

  // A different event opened: load its grid, clear editing/menu/images.
  useEffect(() => {
    let cancelled = false;
    setGrid(null);
    setEditing(null);
    setMenu(null);
    setSelected(null);
    setLightboxCell(null);
    setImgUrls({});
    setImgNatural({});
    getEventGrid(event.id).then((g) => { if (!cancelled) setGrid(g); });
    return () => { cancelled = true; };
  }, [event.id]);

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

  // Load the stored picture for every image cell that has none yet.
  useEffect(() => {
    if (!grid) return;
    let cancelled = false;
    const needed = [];
    for (const row of grid.rows) {
      for (const col of grid.cols) {
        if (row.cells[col.id]?.t === 'image' && !imgUrls[`${row.id}|${col.id}`]) needed.push([row.id, col.id]);
      }
    }
    if (!needed.length) return;
    (async () => {
      const settled = await Promise.allSettled(needed.map(async ([r, c]) => [`${r}|${c}`, await getEventCellImage(event.id, r, c)]));
      const entries = settled.filter((s) => s.status === 'fulfilled').map((s) => s.value);
      // Stability round 4: only fill cells still missing a URL — a
      // picture replaced while its load was in flight must not be
      // overwritten by the old URL resolving late.
      if (!cancelled) setImgUrls((prev) => {
        const next = { ...prev };
        for (const [k, u] of entries) if (u && !next[k]) next[k] = u;
        return next;
      });
    })();
    return () => { cancelled = true; };
    // imgUrls intentionally not a dep: the check above is the guard, and
    // getEventCellImage caches by module Map, so a repeat load is cheap.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [grid, event.id]);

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

  const update = (next) => {
    setGrid(next);
    saveEventGrid(event.id, next);
  };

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
  const persistCellAnnotations = async (rowId, colId, ann) => {
    const g = gridRef.current;
    if (!g) return;
    const next = setCellIn(g, rowId, colId, { t: 'image', ann });
    setGrid(next);
    scheduleEventGridSave(event.id, next);
  };

  const addColumn = (side) => {
    if (!menu) return;
    const g = gridRef.current;
    if (!g) return;
    const idx = g.cols.findIndex((c) => c.id === menu.colId);
    const at = side === 'left' ? idx : idx + 1;
    const cols = [...g.cols];
    cols.splice(at, 0, { id: `c${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, w: 180 });
    setMenu(null);
    update({ ...g, cols });
  };

  // Delete the column / row the right-clicked cell sits in. Both ask
  // first: a column or row holds every cell in it, pictures included.
  const deleteColumn = async () => {
    if (!menu) return;
    const g = gridRef.current;
    if (!g || g.cols.length <= 1) return;
    if (!window.confirm('Delete this column? All cells in the column, including pictures, will be permanently deleted.')) return;
    const { colId } = menu;
    setMenu(null);
    setSelected(null);
    setGrid(await deleteEventColumn(event.id, () => gridRef.current, colId));
  };

  const deleteRow = async () => {
    if (!menu) return;
    const g = gridRef.current;
    if (!g || g.rows.length <= 1) return;
    if (!window.confirm('Delete this row? All cells in the row, including pictures, will be permanently deleted.')) return;
    const { rowId } = menu;
    setMenu(null);
    setSelected(null);
    setGrid(await deleteEventRow(event.id, () => gridRef.current, rowId));
  };

  // Delete the selected picture (the × on a selected picture cell).
  // Asks first, like the column/row deletes.
  const deletePicture = async (rowId, colId) => {
    if (!window.confirm('Delete this picture?')) return;
    // Grid first, Blob second: a crash between the two then leaves an
    // orphan Blob (harmless) instead of a cell claiming a picture
    // whose Blob is gone.
    const g = gridRef.current;
    if (g) update(setCellIn(g, rowId, colId, undefined));
    setSelected(null);
    setImgUrls((prev) => {
      const next = { ...prev };
      delete next[`${rowId}|${colId}`];
      return next;
    });
    setImgNatural((prev) => {
      const next = { ...prev };
      delete next[`${rowId}|${colId}`];
      return next;
    });
    await deleteEventCellImage(event.id, rowId, colId);
  };

  // Paste a picture into a cell: click the cell (it takes focus, or
  // its text editor opens), then Ctrl+V. An image in the clipboard
  // replaces the cell's content, like a drop does; anything else
  // (plain text) is left alone so text pastes keep working in the
  // editor. The pasted picture ends up selected, ready to delete.
  const onCellPaste = async (e, rowId, colId) => {
    const imgItem = Array.from(e.clipboardData?.items ?? []).find((i) => i.type.startsWith('image/'));
    if (!imgItem) return;
    e.preventDefault();
    const file = imgItem.getAsFile();
    if (!file) return;
    let url;
    try {
      url = await setEventCellImage(event.id, rowId, colId, file);
    } catch (err) {
      console.warn('Event picture paste failed:', err);
      alert('Could not save the picture. Please try again.');
      return;
    }
    setImgUrls((prev) => ({ ...prev, [`${rowId}|${colId}`]: url }));
    setImgNatural((prev) => { const next = { ...prev }; delete next[`${rowId}|${colId}`]; return next; });
    setEditing(null);
    setSelected({ rowId, colId });
    const g = gridRef.current;
    if (g) update(setCellIn(g, rowId, colId, { t: 'image' }));
  };

  const startResize = (e, kind, id) => {
    e.preventDefault();
    e.stopPropagation();
    const g = gridRef.current;
    if (!g) return;
    const startPos = kind === 'col' ? e.clientX : e.clientY;
    const startSize = kind === 'col'
      ? (g.cols.find((c) => c.id === id)?.w ?? 180)
      : (g.rows.find((r) => r.id === id)?.h ?? 120);
    let moved = false;
    const onMove = (ev) => {
      if (gridRef.current?.locked) return; // locked mid-drag: stop resizing
      const d = ((kind === 'col' ? ev.clientX : ev.clientY) - startPos) / (zoom || 1);
      if (Math.abs(d) > 1) moved = true;
      const size = Math.max(kind === 'col' ? MIN_COL_W : MIN_ROW_H, Math.round(startSize + d));
      setGrid((prev) => {
        if (!prev) return prev;
        return kind === 'col'
          ? { ...prev, cols: prev.cols.map((c) => (c.id === id ? { ...c, w: size } : c)) }
          : { ...prev, rows: prev.rows.map((r) => (r.id === id ? { ...r, h: size } : r)) };
      });
    };
    const onUp = () => {
      removeListeners();
      if (moved && gridRef.current) saveEventGrid(event.id, gridRef.current);
    };
    const onCancel = () => {
      removeListeners();
      if (moved && gridRef.current) saveEventGrid(event.id, gridRef.current);
    };
    const removeListeners = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      if (resizeCleanupRef.current === removeListeners) resizeCleanupRef.current = null;
    };
    resizeCleanupRef.current = removeListeners;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  };

  const onCellContextMenu = (e, rowId, colId) => {
    e.preventDefault();
    setMenu({
      x: Math.min(e.clientX, window.innerWidth - 220),
      y: Math.min(e.clientY, window.innerHeight - 200),
      rowId,
      colId,
    });
  };

  const onCellDrop = async (e, rowId, colId) => {
    e.preventDefault();
    setDragOver(null);
    const file = [...(e.dataTransfer.files ?? [])].find((f) => f.type.startsWith('image/'));
    if (!file) return;
    // L6: a failed drop used to be an unhandled rejection and the cell
    // just stayed empty. Say so (covers the empty-file rejection too).
    let url;
    try {
      url = await setEventCellImage(event.id, rowId, colId, file);
    } catch (err) {
      console.warn('Event picture drop failed:', err);
      alert('Could not save the picture. Please try again.');
      return;
    }
    setEditing((cur) => (cur?.rowId === rowId && cur?.colId === colId ? null : cur));
    setImgUrls((prev) => ({ ...prev, [`${rowId}|${colId}`]: url }));
    setImgNatural((prev) => { const next = { ...prev }; delete next[`${rowId}|${colId}`]; return next; });
    const g = gridRef.current;
    if (g) update(setCellIn(g, rowId, colId, { t: 'image' }));
  };

  const q = (search ?? '').trim().toLowerCase();

  return (
    <div
      data-testid="event-grid"
      className="bg-[#212121] border border-[#424242] rounded-xl shadow-sm flex flex-col"
      data-kb-scope
      data-kb-rows={grid?.rows.length ?? 0}
      data-kb-cols={grid?.cols.length ?? 0}
      // Zoom (2026-12-12): --tz was never set here, so the panel kept
      // its 100% width at every zoom and the zoomed grid scrolled
      // inside a nested box. Panel now scales like the normal table;
      // the grid itself keeps CSS zoom (resize math divides by it).
      style={{ '--tz': zoom || 1, width: 'calc(100% * var(--tz))', minWidth: 'calc(1481px * var(--tz))' }}
    >
      <div className="flex items-center gap-[calc(12px*var(--tz))] px-[calc(16px*var(--tz))] py-[calc(12px*var(--tz))] border-b border-[#424242] flex-wrap">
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
          className={`flex items-center justify-center w-9 h-9 rounded-full border transition-colors ${locked ? 'bg-white text-black border-white' : 'bg-black text-white border-[#424242] hover:bg-[#2f2f2f]'}`}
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
          <div style={{ zoom: zoom || 1 }} className="inline-block">
            {grid.rows.map((row, rowIndex) => (
              <div key={row.id} data-testid={`event-row-${row.id}`} className="flex relative" style={{ height: row.h }}>
                {grid.cols.map((col, colIndex) => {
                  const cell = row.cells[col.id];
                  const key = `${row.id}|${col.id}`;
                  const isEditing = editing?.rowId === row.id && editing?.colId === col.id;
                  const isSelected = selected?.rowId === row.id && selected?.colId === col.id;
                  const matches = q !== '' && cell?.t === 'text' && cell.v.toLowerCase().includes(q);
                  return (
                    <div
                      key={col.id}
                      data-testid={`event-cell-${row.id}-${col.id}`}
                      data-kb-cell data-kb-row={rowIndex} data-kb-col={colIndex}
                      tabIndex={0}
                      className={`relative shrink-0 border border-[#424242] bg-black overflow-hidden outline-none ${matches ? 'ring-2 ring-[#2962ff] z-10' : ''} ${dragOver === key ? 'ring-2 ring-[#2962ff] z-10' : ''} ${isSelected ? 'ring-2 ring-[#2962ff] z-10' : ''}`}
                      style={{ width: col.w }}
                      onClick={(e) => {
                        if (cell?.t === 'image') {
                          // Clicking a picture selects it (blue ring +
                          // × to delete); it takes focus so Ctrl+V can
                          // paste a replacement picture into it.
                          setEditing(null);
                          setSelected({ rowId: row.id, colId: col.id });
                          e.currentTarget.focus();
                          return;
                        }
                        setSelected(null);
                        setEditing({ rowId: row.id, colId: col.id });
                      }}
                      onDoubleClick={() => {
                        // Double-click a picture: fullscreen with the
                        // same annotation toolkit as the detail page.
                        if (cell?.t === 'image') setLightboxCell({ rowId: row.id, colId: col.id });
                      }}
                      onContextMenu={(e) => onCellContextMenu(e, row.id, col.id)}
                      onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; setDragOver(key); }}
                      onDragLeave={() => setDragOver((k) => (k === key ? null : k))}
                      onDrop={(e) => onCellDrop(e, row.id, col.id)}
                      onPaste={(e) => onCellPaste(e, row.id, col.id)}
                    >
                      {isEditing ? (
                        <textarea
                          autoFocus
                          data-testid={`event-cell-input-${row.id}-${col.id}`}
                          value={cell?.t === 'text' ? cell.v : ''}
                          onChange={(e) => {
                            const v = e.target.value;
                            // M2: save while typing (debounced in storage),
                            // not only on blur — closing the window
                            // mid-edit used to lose the un-blurred text.
                            const next = gridRef.current ? setCellIn(gridRef.current, row.id, col.id, v === '' ? undefined : { t: 'text', v }) : null;
                            if (!next) return;
                            setGrid(next);
                            scheduleEventGridSave(event.id, next);
                          }}
                          onBlur={() => { setEditing(null); if (gridRef.current) saveEventGrid(event.id, gridRef.current); }}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); e.currentTarget.blur(); }
                            if (e.key === 'Escape') e.currentTarget.blur();
                          }}
                          className="w-full h-full bg-transparent resize-none outline-none text-white font-bold text-[13px] p-2 block"
                        />
                      ) : cell?.t === 'image' ? (
                        <>
                          <img
                            src={imgUrls[key]}
                            alt=""
                            draggable={false}
                            onLoad={(e) => {
                              const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
                              setImgNatural((prev) => (prev[key]?.w === w && prev[key]?.h === h ? prev : { ...prev, [key]: { w, h } }));
                            }}
                            className="w-full h-full object-contain pointer-events-none select-none"
                          />
                          {/* Marks from the fullscreen chart, read-only,
                              over the displayed picture (contain math). */}
                          {cell.ann?.length > 0 && imgNatural[key] && (() => {
                            const nat = imgNatural[key];
                            const scale = Math.min(col.w / nat.w, row.h / nat.h);
                            const w = nat.w * scale;
                            const h = nat.h * scale;
                            return (
                              <div
                                data-testid={`event-ann-overlay-${row.id}-${col.id}`}
                                className="absolute z-[5] pointer-events-none"
                                style={{ left: (col.w - w) / 2, top: (row.h - h) / 2, width: w, height: h }}
                              >
                                <ReadOnlyMarks annotations={cell.ann} testId="event-ann-mark" />
                              </div>
                            );
                          })()}
                        </>
                      ) : cell?.t === 'text' ? (
                        <div className="w-full h-full p-2 text-white font-bold text-[13px] whitespace-pre-wrap break-words overflow-hidden">
                          {cell.v}
                        </div>
                      ) : null}
                      {/* Selected picture: × at the picture's own
                          top-right corner deletes it (asks first). The
                          picture is object-contain, so the corner is
                          computed from the displayed picture rect, not
                          the cell corner. */}
                      {isSelected && cell?.t === 'image' && (() => {
                        const nat = imgNatural[key];
                        const scale = nat ? Math.min(col.w / nat.w, row.h / nat.h) : null;
                        const picW = nat ? nat.w * scale : col.w;
                        const picH = nat ? nat.h * scale : row.h;
                        return (
                          <button
                            data-testid={`event-cell-del-img-${row.id}-${col.id}`}
                            title="Delete picture"
                            aria-label="Delete picture"
                            onClick={(e) => { e.stopPropagation(); deletePicture(row.id, col.id); }}
                            onDoubleClick={(e) => e.stopPropagation()}
                            className="absolute z-30 w-[24px] h-[24px] rounded-full bg-black border border-white text-white leading-none flex items-center justify-center shadow-[0_1px_4px_rgba(0,0,0,0.8)] hover:bg-[#dc2626]"
                            style={{ left: (col.w + picW) / 2 - 28, top: (row.h - picH) / 2 + 4 }}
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
                            onPointerDown={(e) => startResize(e, 'col', col.id)}
                            onClick={(e) => e.stopPropagation()}
                          />
                          <div
                            className="absolute bottom-0 left-0 h-[6px] w-full cursor-row-resize z-20 hover:bg-white/20"
                            onPointerDown={(e) => startResize(e, 'row', row.id)}
                            onClick={(e) => e.stopPropagation()}
                          />
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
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
            className="fixed z-50 rounded-lg border border-[#424242] bg-black px-1.5 py-1 shadow-2xl"
            style={{ left: menu.x, top: menu.y }}
          >
            <button
              data-testid="ev-ctx-add-left"
              disabled={locked}
              title={locked ? 'Locked — unlock to adjust rows/columns' : undefined}
              onClick={() => addColumn('left')}
              className="flex w-full items-center rounded-full border border-[#424242] px-4 py-1.5 text-left font-label-md font-bold text-white hover:bg-[#2f2f2f] transition-colors whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ fontSize: '14px' }}
            >
              Add column left
            </button>
            <div className="mx-2 h-px bg-[#424242]" />
            <button
              data-testid="ev-ctx-add-right"
              disabled={locked}
              title={locked ? 'Locked — unlock to adjust rows/columns' : undefined}
              onClick={() => addColumn('right')}
              className="flex w-full items-center rounded-full border border-[#424242] px-4 py-1.5 text-left font-label-md font-bold text-white hover:bg-[#2f2f2f] transition-colors whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ fontSize: '14px' }}
            >
              Add column right
            </button>
            <div className="mx-2 h-px bg-[#424242]" />
            <button
              data-testid="ev-ctx-del-col"
              disabled={locked || (grid?.cols.length ?? 0) <= 1}
              title={locked ? 'Locked — unlock to adjust rows/columns' : (grid?.cols.length ?? 0) <= 1 ? 'Cannot delete the last column' : undefined}
              onClick={() => deleteColumn()}
              className="flex w-full items-center rounded-full border border-[#424242] px-4 py-1.5 text-left font-label-md font-bold text-white hover:bg-[#2f2f2f] transition-colors whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed"
              style={{ fontSize: '14px' }}
            >
              Delete column
            </button>
            <div className="mx-2 h-px bg-[#424242]" />
            <button
              data-testid="ev-ctx-del-row"
              disabled={locked || (grid?.rows.length ?? 0) <= 1}
              title={locked ? 'Locked — unlock to adjust rows/columns' : (grid?.rows.length ?? 0) <= 1 ? 'Cannot delete the last row' : undefined}
              onClick={() => deleteRow()}
              className="flex w-full items-center rounded-full border border-[#424242] px-4 py-1.5 text-left font-label-md font-bold text-white hover:bg-[#2f2f2f] transition-colors whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed"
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
            imgSrc={url}
            annotations={cell.ann ?? []}
            onPersistAnnotations={(ann) => persistCellAnnotations(rowId, colId, ann)}
            onAnnotationsPreview={(ann) => { const g = gridRef.current; if (g) setGrid(setCellIn(g, rowId, colId, { t: 'image', ann })); }}
            onClose={() => { setLightboxCell(null); if (gridRef.current) saveEventGrid(event.id, gridRef.current); }}
            getOriginalUrl={async () => url}
            downloadSuggestedName={`Snowball ${event.name}.png`.replace(/[\\/:*?"<>|]+/g, '-')}
          />
        );
      })()}
    </div>
  );
});

export default EventGrid;
