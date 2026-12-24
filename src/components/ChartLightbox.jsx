import { useRef, useState, useCallback, useEffect, useMemo } from 'react';
import { AnnArrow, AnnPencil, AnnTrendline, PencilStroke } from './annIcons.jsx';
import { pencilTopPoint, RESIZE_DIRS, RESIZE_HANDLE_POS, ANN_ARROW_STYLE } from './annMarks.js';
import { exportChartPng, sanitizeAnnotations } from '../data/exportChart.js';
import { useDialogTrap } from './useDialogTrap.js';

/* ── Fullscreen chart lightbox with the annotation toolkit ──
   Extracted from TradeDetail.jsx 2026-12-11 so the event grid's
   fullscreen chart is the SAME lightbox as the detail page's: crosshair,
   pan/zoom (wheel, pinch, double-click, bottom zoom controls), the
   icon toolbar floating centre-top, download-with-marks, and every
   mark type (line, trendline, pencil, arrows, comment). The parent
   owns the marks array and its persistence; mounting = opening (tool,
   selection and zoom start fresh each open). */
export default function ChartLightbox({ imgSrc, imgBlurred = false, annotations: rawAnnotations, onPersistAnnotations, onAnnotationsPreview, onClose, getOriginalUrl, downloadSuggestedName, showDownload = true, lenisRef }) {
  // MED 18 / LOW 37: never render/persist a malformed stored mark
  // (null, duplicate id, huge comment box, bad coords) — filter/clamp
  // once here so every handler below works on safe shapes, and the
  // first edit persists the cleaned array back.
  const annotations = useMemo(() => sanitizeAnnotations(rawAnnotations), [rawAnnotations]);
  const hLineRef = useRef(null);
  const vLineRef = useRef(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => { onCloseRef.current = onClose; });

  // Lightbox pan/zoom: scale is a multiplier on the fit size (1 = fit),
  // pan is in CSS pixels, both applied as one GPU transform so zooming
  // never re-decodes or re-lays-out the image.
  const [lbZoom, setLbZoom] = useState(1);
  const [lbPan, setLbPan] = useState({ x: 0, y: 0 });
  const lbImgRef = useRef(null);
  const lbContainerRef = useRef(null);
  const dialogTrapRef = useDialogTrap();
  const setLbContainer = useCallback((el) => { lbContainerRef.current = el; dialogTrapRef.current = el; }, [dialogTrapRef]);
  const lbPointers = useRef(new Map());
  const lbLastPinch = useRef(0);
  const lbDragged = useRef(false);
  const lbDownAt = useRef(null); // round 12: cumulative pan distance
  const lbCloseTimer = useRef(null); // round 12: click-close waits out a double-click
  const lbZoomRef = useRef(1);
  const lbPanRef = useRef({ x: 0, y: 0 });
  // Annotation actions (disarm / delete-selected / reset), assigned by the
  // annotation state block below — the Escape handler above the state
  // declarations calls through this ref so it never closes over stale
  // tool/selection values.
  const annActionsRef = useRef({});

  // Clamp pan so the zoomed image can't be dragged off-screen.
  const clampLbPan = useCallback((pan, zoom) => {
    const img = lbImgRef.current;
    const cont = lbContainerRef.current;
    if (!img || !cont || !img.naturalWidth) return pan;
    const rect = cont.getBoundingClientRect();
    const fit = Math.min(rect.width / img.naturalWidth, rect.height / img.naturalHeight);
    const dispW = img.naturalWidth * fit * zoom;
    const dispH = img.naturalHeight * fit * zoom;
    const maxX = Math.max(0, (dispW - rect.width) / 2);
    const maxY = Math.max(0, (dispH - rect.height) / 2);
    return { x: Math.max(-maxX, Math.min(maxX, pan.x)), y: Math.max(-maxY, Math.min(maxY, pan.y)) };
  }, []);

  const applyLbZoom = useCallback((zoom, pan, min = 1) => {
    const z = Math.max(min, Math.min(8, zoom));
    const p = clampLbPan(pan ?? lbPanRef.current, z);
    lbZoomRef.current = z;
    lbPanRef.current = p;
    setLbZoom(z);
    setLbPan(p);
  }, [clampLbPan]);

  const lbZoomToOneToOne = useCallback(() => {
    const img = lbImgRef.current;
    const cont = lbContainerRef.current;
    if (!img || !cont || !img.naturalWidth) return;
    const rect = cont.getBoundingClientRect();
    const fit = Math.min(rect.width / img.naturalWidth, rect.height / img.naturalHeight);
    // Scan fix #20: for a chart smaller than the viewport, fit > 1, so
    // 1/fit is below the usual zoom floor of 1 and the button used to
    // no-op. Pass 1/fit as the floor so 1:1 pixels are reachable.
    applyLbZoom(1 / fit, { x: 0, y: 0 }, Math.min(1, 1 / fit));
  }, [applyLbZoom]);

  const lbResetZoom = useCallback(() => applyLbZoom(1, { x: 0, y: 0 }), [applyLbZoom]);
  // Round 12: a click on the backdrop/picture closes only after a
  // short wait, so the first click of a double-click zoom no longer
  // closes the lightbox (previously with no marks it always did).
  const scheduleLbClose = useCallback(() => {
    if (lbCloseTimer.current) clearTimeout(lbCloseTimer.current);
    lbCloseTimer.current = setTimeout(() => onCloseRef.current(), 260);
  }, []);
  const cancelLbClose = useCallback(() => {
    if (lbCloseTimer.current) { clearTimeout(lbCloseTimer.current); lbCloseTimer.current = null; }
  }, []);

  // Wheel zoom (non-passive: the browser would otherwise scroll the page
  // behind the lightbox) and pinch zoom via pointer events.
  useEffect(() => {
    const cont = lbContainerRef.current;
    if (!cont) return;
    const onWheel = (e) => {
      e.preventDefault();
      applyLbZoom(lbZoomRef.current * Math.exp(-e.deltaY * 0.0015));
    };
    cont.addEventListener('wheel', onWheel, { passive: false });
    return () => cont.removeEventListener('wheel', onWheel);
  }, [applyLbZoom]);


  const onLbPointerDown = (e) => {
    lbPointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    lbDragged.current = false;
    lbDownAt.current = { x: e.clientX, y: e.clientY };
    if (lbPointers.current.size === 2) {
      const pts = [...lbPointers.current.values()];
      lbLastPinch.current = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    }
  };
  const onLbPointerMove = (e) => {
    const prev = lbPointers.current.get(e.pointerId);
    if (!prev) return;
    lbPointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (lbPointers.current.size === 2) {
      const pts = [...lbPointers.current.values()];
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      if (lbLastPinch.current > 0 && dist > 0) {
        applyLbZoom(lbZoomRef.current * (dist / lbLastPinch.current));
      }
      lbLastPinch.current = dist;
      return;
    }
    // Drag to pan (only meaningful when zoomed in).
    const dx = e.clientX - prev.x;
    const dy = e.clientY - prev.y;
    // Round 12: cumulative from pointer-down — a slow pan in small
    // steps used to stay under the per-move threshold and the
    // release click closed the lightbox.
    if (lbDownAt.current && Math.hypot(e.clientX - lbDownAt.current.x, e.clientY - lbDownAt.current.y) > 4) lbDragged.current = true;
    if (lbZoomRef.current > 1) {
      applyLbZoom(lbZoomRef.current, { x: lbPanRef.current.x + dx, y: lbPanRef.current.y + dy });
    }
  };
  const onLbPointerUp = (e) => {
    lbPointers.current.delete(e.pointerId);
    if (lbPointers.current.size < 2) lbLastPinch.current = 0;
  };

  // Lightbox: Escape closes, background scroll is locked, and Lenis is
  // stopped while open so wheel input cannot scroll the page behind it.
  useEffect(() => {
    const onKey = (e) => {
      // While typing in a comment box, Escape only leaves the box.
      const ae = document.activeElement;
      if (e.key === 'Escape' && ae && (ae.tagName === 'TEXTAREA' || ae.tagName === 'INPUT' || ae.isContentEditable)) { ae.blur(); return; }
      // With a tool armed or a mark selected, Escape disarms/deselects
      // instead of closing the lightbox.
      if (e.key === 'Escape' && annActionsRef.current.disarm?.()) return;
      if (e.key === 'Escape') onCloseRef.current();
      // Delete / Backspace removes the selected mark (never while typing).
      if ((e.key === 'Delete' || e.key === 'Backspace') && ae?.tagName !== 'TEXTAREA' && ae?.tagName !== 'INPUT' && !ae?.isContentEditable) {
        annActionsRef.current.deleteSelected?.();
      }
      // Round 12 keyboard zoom (never while typing).
      if (ae?.tagName !== 'TEXTAREA' && ae?.tagName !== 'INPUT' && !ae?.isContentEditable) {
        if (e.key === '+' || e.key === '=') applyLbZoom(lbZoomRef.current * 1.25);
        else if (e.key === '-' || e.key === '_') applyLbZoom(lbZoomRef.current / 1.25);
        else if (e.key === '0') lbResetZoom();
      }
    };
    document.addEventListener('keydown', onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    lenisRef?.current?.stop();
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = prevOverflow;
      lenisRef?.current?.start();
    };
  }, [lenisRef, applyLbZoom, lbResetZoom]);

  /* ── Chart annotations (lightbox only) ─────────────────────────────
     A mark is { id, type, x, y, text? } with x/y in % of the displayed
     picture. Types: 'line' (TradingView-style horizontal line),
     'arrow-green-up' | 'arrow-green-down' (entry), 'arrow-red-up' |
     'arrow-red-down' (exit), 'arrow-yellow' (spot marker), 'comment',
     and 'pencil' — a freehand stroke, { id, type: 'pencil', points }
     with points as [[x, y], ...] in % of the picture. 'trendline' is a
     TradingView-style diagonal line, { id, type: 'trendline', x1, y1,
     x2, y2 } with both endpoints in %: two clicks draw it (the first
     pins the start, the second pins the end, with a dashed preview
     following the cursor in between); double-click and drag moves the
     whole line; when it is selected, a dot shows at each end, and
     dragging a dot stretches that end to where it is dropped. Stored per
     week+day (storage.js) so marks survive reload and are included in
     the whole-database backup. The overlay is sized to the displayed
     picture rect, so % coords stay glued to the chart under pan/zoom.
     The toolbar is icons only and floats on top of the zoomed chart.
     Other tools are one-shot; the pencil stays armed stroke after
     stroke until it is tapped again (or Escape). A comment box carries
     an optional w/h in px once it has been resized. A double-click on
     a comment places the text cursor (and selects the word); holding
     the second press and dragging moves the whole box instead — the
     text area covers the box, so a plain drag could never grab it.
     Right-clicking a comment turns the box's own border dotted and
     shows 8 handles on its perimeter for free-form resizing, with the
     delete (×) button riding on the top dotted line near the right
     end — there is no second box around it. ─────────────────────── */
  const [annTool, setAnnTool] = useState('select');
  const [selectedAnnId, setSelectedAnnId] = useState(null);
  // Mark showing its right-click delete (×) button, if any.
  const [annMenuId, setAnnMenuId] = useState(null);
  const [focusAnnId, setFocusAnnId] = useState(null);
  const [clearArmed, setClearArmed] = useState(false);
  const [picRect, setPicRect] = useState(null);
  const annDragRef = useRef(null);
  // The stroke currently being drawn with the pencil (live preview).
  const [pencilDraft, setPencilDraft] = useState(null);
  const pencilDrawRef = useRef(null);
  // A double-click press on a comment box that may become a move-drag.
  const dblDragRef = useRef(null);
  // A resize drag on a comment box's dotted frame.
  const resizeDragRef = useRef(null);
  // The trend line's first point is set; the second follows the cursor.
  const [trendDraft, setTrendDraft] = useState(null);
  const trendDraftRef = useRef(null);
  // Round 11 annotation preview rAF/local draft: pointermove can
  // fire far faster than frames; drafts live in refs (local) and
  // state/preview updates coalesce to one per animation frame.
  const previewRafRef = useRef(0);
  const previewPendingRef = useRef(null);
  const schedulePreview = (fn) => {
    previewPendingRef.current = fn;
    if (previewRafRef.current) return;
    previewRafRef.current = requestAnimationFrame(() => {
      previewRafRef.current = 0;
      const run = previewPendingRef.current;
      previewPendingRef.current = null;
      run?.();
    });
  };
  const cancelPreview = () => {
    if (previewRafRef.current) cancelAnimationFrame(previewRafRef.current);
    previewRafRef.current = 0;
    previewPendingRef.current = null;
  };
  // A double-click press on a trend line that may become a move-drag.
  const trendMoveRef = useRef(null);
  // An endpoint-dot drag on a selected trend line.
  const trendEndRef = useRef(null);
  // A click that places a mark fires on the nearest common ancestor of
  // the mousedown/mouseup targets — the overlay, not the new mark — so
  // without this the click right after placing a comment (which disarms
  // to select) would look like an empty select-mode click and close the
  // lightbox. Placement stamps the time; the close handler ignores
  // clicks in the same gesture (the follow-up click lands <50ms later).
  const justPlacedRef = useRef(0);

  // Marks persist through the parent (detail page: per week+day;
  // event grid: inside the cell). Awaited by the parent — a mark
  // placed then a reload in the same instant must not lose it.
  const persistAnnotations = onPersistAnnotations;

  // Download the chart at full original quality, with the annotation
  // marks baked in. The export composites on a native-size canvas from
  // the stored original (see src/data/exportChart.js) — it never
  // screenshots the lightbox, so no pixels are lost to the screen size
  // and no toolbar, crosshair or selection highlight ends up in the file.
  // The save location is asked EVERY time: the native Save As dialog
  // (showSaveFilePicker) opens with the PNG name already filled in, so
  // the user picks the folder and filename. If the dialog API is not
  // available, it falls back to a plain download into the Downloads
  // folder, the way the backup export already does. Cancelling the
  // dialog (AbortError) just leaves the lightbox as it was.
  // MED 23: one download at a time. A double-click used to run two
  // exports and open two Save As dialogs racing for the same file.
  const downloadingRef = useRef(false);
  const [downloading, setDownloading] = useState(false);
  const downloadChart = useCallback(async () => {
    if (!showDownload || !picRect || downloadingRef.current) return;
    downloadingRef.current = true;
    setDownloading(true);
    const suggestedName = downloadSuggestedName;
    // MED 23: open the Save As picker FIRST, synchronously inside the
    // click gesture. The old order exported first (decode + native-size
    // PNG encode can take seconds), by which time the user-activation
    // window had expired and the picker could be refused. The export
    // runs while the dialog is open; cancelling discards it. No
    // writable is created until the blob exists, so a failed export
    // never truncates the file the user picked.
    let pickerPromise = null;
    if (window.showSaveFilePicker) {
      try {
        pickerPromise = window.showSaveFilePicker({
          suggestedName,
          types: [{ description: 'PNG image', accept: { 'image/png': ['.png'] } }],
        });
      } catch (e) {
        pickerPromise = Promise.reject(e);
      }
      // Handled below via allSettled; this only silences the
      // unhandled-rejection warning if the export throws first.
      pickerPromise.catch(() => {});
    }
    const exportPromise = (async () => {
      const url = await getOriginalUrl();
      if (!url) throw new Error('Original chart unavailable');
      const img = new Image();
      img.src = url;
      await img.decode();
      // Fit width, not the zoomed width: mark sizes in the export must
      // not depend on the zoom level at download time.
      return exportChartPng(img, annotations, picRect.width / lbZoomRef.current);
    })();
    exportPromise.catch(() => {});
    try {
      const [pickerResult, exportResult] = await Promise.allSettled([
        pickerPromise ?? Promise.resolve(null),
        exportPromise,
      ]);
      // Cancelling the Save As dialog (AbortError) just leaves the
      // lightbox as it was — even if the export also failed.
      if (pickerResult.status === 'rejected' && pickerResult.reason?.name === 'AbortError') return;
      if (pickerResult.status === 'rejected') throw pickerResult.reason;
      if (exportResult.status === 'rejected') throw exportResult.reason;
      const blob = exportResult.value;
      const handle = pickerResult.value;
      if (handle) {
        const writable = await handle.createWritable();
        try {
          await writable.write(blob);
          await writable.close();
        } catch (e) {
          // MED 23: abort the writable on any write/close failure so
          // the existing file is left untouched instead of truncated
          // to the partial write.
          try { await writable.abort(); } catch { /* already closed/aborted */ }
          throw e;
        }
      } else {
        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = suggestedName;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
      }
    } catch (e) {
      // Any failure (picker refused, original could not be decoded,
      // export failed, write failed) is said out loud, not swallowed.
      if (e?.name === 'AbortError') return;
      console.warn('Chart download failed:', e);
      alert('Could not download the chart. Please try again.');
    } finally {
      downloadingRef.current = false;
      setDownloading(false);
    }
  }, [showDownload, picRect, annotations, getOriginalUrl, downloadSuggestedName]);

  // Displayed picture rect (viewport px): the lightbox image is
  // object-contain in a full-viewport box, scaled by fit*zoom about the
  // centre, then panned — same math as clampLbPan.
  const computePicRect = useCallback(() => {
    const img = lbImgRef.current;
    const cont = lbContainerRef.current;
    if (!img || !cont || !img.naturalWidth) return null;
    const r = cont.getBoundingClientRect();
    const fit = Math.min(r.width / img.naturalWidth, r.height / img.naturalHeight);
    const w = img.naturalWidth * fit * lbZoomRef.current;
    const h = img.naturalHeight * fit * lbZoomRef.current;
    return {
      left: (r.width - w) / 2 + lbPanRef.current.x,
      top: (r.height - h) / 2 + lbPanRef.current.y,
      width: w, height: h,
    };
  }, []);

  useEffect(() => {
    const update = () => setPicRect(computePicRect());
    update();
    const cont = lbContainerRef.current;
    const ro = cont ? new ResizeObserver(update) : null;
    ro?.observe(cont);
    window.addEventListener('resize', update);
    return () => { ro?.disconnect(); window.removeEventListener('resize', update); };
  }, [computePicRect, lbZoom, lbPan, imgSrc]);

  const pointToPct = useCallback((clientX, clientY) => {
    const r = picRect;
    if (!r || r.width <= 0 || r.height <= 0) return null;
    return {
      x: Math.max(0, Math.min(100, ((clientX - r.left) / r.width) * 100)),
      y: Math.max(0, Math.min(100, ((clientY - r.top) / r.height) * 100)),
    };
  }, [picRect]);

  const placeAnnotation = useCallback((e) => {
    if (annTool === 'pencil') return; // the pencil draws via its own pointer handlers
    const p = pointToPct(e.clientX, e.clientY);
    if (!p) return;
    justPlacedRef.current = Date.now();
    const nid = `ann_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    if (annTool === 'line') {
      persistAnnotations([...annotations, { id: nid, type: 'line', x: 50, y: p.y }]);
    } else if (annTool === 'comment') {
      persistAnnotations([...annotations, { id: nid, type: 'comment', x: Math.min(p.x, 86), y: Math.min(p.y, 86), text: '' }]);
      setSelectedAnnId(nid);
      setFocusAnnId(nid);
    } else {
      persistAnnotations([...annotations, { id: nid, type: annTool, x: p.x, y: p.y }]);
    }
    // One-shot tools: placing once deselects, so the next click does
    // nothing until the tool is picked again (comment already disarmed
    // here too, so the cursor can go straight into typing).
    setAnnTool('select');
    setClearArmed(false);
  }, [annTool, annotations, persistAnnotations, pointToPct]);

  // Trend line (TradingView-style): two clicks set the endpoints — the
  // first click pins the start, the second pins the end and stores the
  // line. While the second point is pending, a dashed preview follows
  // the cursor. A second click within ~1.5% of the first is ignored (a
  // double-click at one spot is not a line).
  const handleTrendlineClick = useCallback((e) => {
    const p = pointToPct(e.clientX, e.clientY);
    if (!p) return;
    const d = trendDraftRef.current;
    if (!d) {
      trendDraftRef.current = { x1: p.x, y1: p.y, x2: p.x, y2: p.y };
      setTrendDraft({ ...trendDraftRef.current });
      return;
    }
    if (Math.hypot(p.x - d.x1, p.y - d.y1) < 1.5) return;
    trendDraftRef.current = null;
    setTrendDraft(null);
    justPlacedRef.current = Date.now();
    const nid = `ann_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    persistAnnotations([...annotations, { id: nid, type: 'trendline', x1: d.x1, y1: d.y1, x2: p.x, y2: p.y }]);
    setAnnTool('select');
    setClearArmed(false);
  }, [annotations, persistAnnotations, pointToPct]);

  const moveTrendDraft = (e) => {
    const d = trendDraftRef.current;
    if (!d) return;
    const p = pointToPct(e.clientX, e.clientY);
    if (!p) return;
    d.x2 = p.x;
    d.y2 = p.y;
    schedulePreview(() => { if (trendDraftRef.current) setTrendDraft({ ...trendDraftRef.current }); });
  };

  // Leaving the trendline tool cancels a half-drawn line (Escape, the
  // tool button toggled off, or the line just placed).
  useEffect(() => {
    if (annTool !== 'trendline') {
      trendDraftRef.current = null;
      setTrendDraft(null);
    }
  }, [annTool]);

  // Stretch a selected trend line by its endpoint dots: grab a dot and
  // the line extends to wherever it is dropped. The dot stops
  // propagation, so the line-body handlers never see the drag.
  const startTrendEndDrag = (e, ann, end) => {
    if (annTool !== 'select' || e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    setSelectedAnnId(ann.id);
    setAnnMenuId(null);
    trendEndRef.current = { id: ann.id, end, pointerId: e.pointerId, latest: null };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onTrendEndPointerMove = (e) => {
    const d = trendEndRef.current;
    if (!d || d.pointerId !== e.pointerId || !picRect) return;
    const p = pointToPct(e.clientX, e.clientY);
    if (!p) return;
    const next = annotations.map((a) => {
      if (a.id !== d.id) return a;
      return d.end === 'start' ? { ...a, x1: p.x, y1: p.y } : { ...a, x2: p.x, y2: p.y };
    });
    d.latest = next;
    schedulePreview(() => onAnnotationsPreview?.(d.latest ?? next));
  };
  const onTrendEndPointerUp = (e) => {
    const d = trendEndRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    trendEndRef.current = null;
    if (d.latest) persistAnnotations(d.latest);
  };

  // Pencil drawing: pointerdown starts a stroke, pointermove extends it,
  // pointerup stores it. Unlike the one-shot tools, the pencil stays
  // armed afterwards — tap the pencil button again (or Escape) to stop.
  const startPencilDraw = (e) => {
    const p = pointToPct(e.clientX, e.clientY);
    if (!p) return;
    const nid = `ann_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    pencilDrawRef.current = { id: nid, pointerId: e.pointerId, points: [[p.x, p.y]] };
    setPencilDraft([[p.x, p.y]]);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const movePencilDraw = (e) => {
    const d = pencilDrawRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    const p = pointToPct(e.clientX, e.clientY);
    if (!p) return;
    const last = d.points[d.points.length - 1];
    if (last && Math.hypot(p.x - last[0], p.y - last[1]) < 0.15) return;
    d.points.push([p.x, p.y]);
    schedulePreview(() => { if (pencilDrawRef.current) setPencilDraft([...pencilDrawRef.current.points]); });
  };
  const endPencilDraw = (e) => {
    const d = pencilDrawRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    pencilDrawRef.current = null;
    cancelPreview();
    // A tap with no drag is a dot, not an empty stroke.
    const pts = d.points.length < 2 ? [d.points[0], d.points[0]] : d.points;
    setPencilDraft(null);
    justPlacedRef.current = Date.now();
    persistAnnotations([...annotations, { id: d.id, type: 'pencil', points: pts }]);
  };

  const deleteAnn = useCallback((id) => {
    if (annDragRef.current?.id === id) annDragRef.current = null;
    if (resizeDragRef.current?.id === id) resizeDragRef.current = null;
    if (trendEndRef.current?.id === id) trendEndRef.current = null;
    persistAnnotations(annotations.filter((a) => a.id !== id));
    if (selectedAnnId === id) setSelectedAnnId(null);
    setAnnMenuId(null);
  }, [annotations, persistAnnotations, selectedAnnId]);

  const deleteSelectedAnn = useCallback(() => {
    if (!selectedAnnId) return false;
    deleteAnn(selectedAnnId);
    return true;
  }, [selectedAnnId, deleteAnn]);

  // Actions the document-level Escape/Delete handler calls through.
  useEffect(() => {
    annActionsRef.current = {
      disarm: () => {
        if (annTool === 'select' && !selectedAnnId) return false;
        setAnnTool('select');
        setSelectedAnnId(null);
        setAnnMenuId(null);
        setClearArmed(false);
        // Scan fix #16: Escape mid-stroke used to leave the half-drawn
        // pencil stroke on screen (the draft and the in-progress ref
        // were never cleared here) — the next stroke then continued it.
        pencilDrawRef.current = null;
        setPencilDraft(null);
        return true;
      },
      deleteSelected: () => { deleteSelectedAnn(); },
      reset: () => { setAnnTool('select'); setSelectedAnnId(null); setAnnMenuId(null); setClearArmed(false); pencilDrawRef.current = null; setPencilDraft(null); },
    };
  }, [annTool, selectedAnnId, deleteSelectedAnn]);

  // Drag a mark in select mode (lines move vertically only).
  const onAnnPointerDown = (e, ann) => {
    if (annTool !== 'select' || e.button !== 0) return;
    e.stopPropagation();
    setSelectedAnnId(ann.id);
    setAnnMenuId(null);
    setClearArmed(false);
    annDragRef.current = {
      id: ann.id, pointerId: e.pointerId,
      startX: e.clientX, startY: e.clientY,
      origX: ann.x, origY: ann.y, origPoints: ann.points ?? null, moved: false, latest: null,
    };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onAnnPointerMove = (e) => {
    const d = annDragRef.current;
    if (!d || d.pointerId !== e.pointerId || !picRect) return;
    const dxPct = ((e.clientX - d.startX) / picRect.width) * 100;
    const dyPct = ((e.clientY - d.startY) / picRect.height) * 100;
    if (Math.abs(e.clientX - d.startX) + Math.abs(e.clientY - d.startY) > 2) d.moved = true;
    const clamp01 = (v) => Math.max(0, Math.min(100, v));
    const next = annotations.map((a) => {
      if (a.id !== d.id) return a;
      if (a.type === 'line') return { ...a, y: clamp01(d.origY + dyPct) };
      if (a.type === 'trendline') {
        // Move the whole line: shift both endpoints by the same delta,
        // clamped so neither endpoint leaves the chart.
        const ox1 = d.origX1 ?? a.x1, oy1 = d.origY1 ?? a.y1, ox2 = d.origX2 ?? a.x2, oy2 = d.origY2 ?? a.y2;
        const dx = Math.max(-Math.min(ox1, ox2), Math.min(dxPct, 100 - Math.max(ox1, ox2)));
        const dy = Math.max(-Math.min(oy1, oy2), Math.min(dyPct, 100 - Math.max(oy1, oy2)));
        return { ...a, x1: ox1 + dx, y1: oy1 + dy, x2: ox2 + dx, y2: oy2 + dy };
      }
      if (a.type === 'pencil' && d.origPoints) return { ...a, points: d.origPoints.map(([px, py]) => [clamp01(px + dxPct), clamp01(py + dyPct)]) };
      return { ...a, x: clamp01(d.origX + dxPct), y: clamp01(d.origY + dyPct) };
    });
    d.latest = next;
    schedulePreview(() => onAnnotationsPreview?.(d.latest ?? next));
  };
  const onAnnPointerUp = (e) => {
    const d = annDragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    annDragRef.current = null;
    if (d.moved && d.latest) persistAnnotations(d.latest);
  };

  // Typing in a comment box grows it downward to fit the text.
  // - No fixed height yet: the old auto-grow — the textarea's own inline
  //   height follows its scrollHeight, up to 200px, then it scrolls.
  // - Fixed height (the box was resized): if the text needs more room
  //   than the box has, the stored h grows to fit (capped by the room
  //   left on the chart); if it fits, the inline height is cleared so
  //   the textarea fills the box via h-full. The inline height must
  //   never be left stale: it beats the h-full class, so a box resized
  //   taller would otherwise leave the text box behind at its old
  //   height — the "second box" the vertical resize showed.
  const updateAnnText = useCallback((id, text, taEl) => {
    const ann = annotations.find((a) => a.id === id);
    if (!ann) return;
    let nextH;
    if (taEl) {
      taEl.style.height = 'auto';
      const need = taEl.scrollHeight;
      if (!ann.h) {
        taEl.style.height = `${Math.min(need, 200)}px`;
      } else if (need > ann.h) {
        const topPx = (ann.y / 100) * (picRect?.height ?? 0);
        const maxH = picRect ? Math.max(84, picRect.height - topPx) : 400;
        nextH = Math.max(84, Math.min(need, maxH));
        taEl.style.height = '';
      } else {
        taEl.style.height = '';
      }
    }
    persistAnnotations(annotations.map((a) => (a.id === id ? { ...a, text, ...(nextH != null ? { h: nextH } : {}) } : a)));
  }, [annotations, persistAnnotations, picRect]);

  // Grow a comment box to fit its text (up to 200px, then it scrolls).
  const autoGrowComment = (el) => {
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  };

  // Right-click a mark: select it and show its delete (×) button at its
  // top-right corner. The button is the only thing that shows it — a
  // plain left-click select does not.
  const onAnnContextMenu = (e, ann) => {
    e.preventDefault();
    e.stopPropagation();
    setSelectedAnnId(ann.id);
    setAnnMenuId(ann.id);
  };

  // Double-click a comment box: focus its text and put the caret where
  // the click landed, selecting the word there — the way a double-click
  // in a text field behaves. Done by hand (caretRangeFromPoint) because
  // the box's pointer handling would otherwise swallow the browser's
  // own word selection.
  const placeCursorInComment = (e) => {
    const ta = e.currentTarget.querySelector('textarea');
    if (!ta) return;
    ta.focus();
    const text = ta.value;
    let off = null;
    const doc = ta.ownerDocument;
    // Scan fix #9: the old guard `ta.contains(range.startContainer)`
    // always failed for a <textarea> — caretRangeFromPoint returns a
    // range inside the textarea's shadow DOM, which contains() cannot
    // see — so the offset always fell back to text.length and every
    // double-click selected the LAST word. Accept the range when the
    // click point is inside the textarea's own box instead.
    const r = ta.getBoundingClientRect();
    const overTextarea = e.clientX >= r.left && e.clientX <= r.right
      && e.clientY >= r.top && e.clientY <= r.bottom;
    if (overTextarea) {
      if (doc.caretRangeFromPoint) {
        const range = doc.caretRangeFromPoint(e.clientX, e.clientY);
        if (range) off = range.startOffset;
      } else if (doc.caretPositionFromPoint) {
        const pos = doc.caretPositionFromPoint(e.clientX, e.clientY);
        if (pos) off = pos.offset;
      }
    }
    if (off == null) off = text.length;
    let s = off, en = off;
    while (s > 0 && /\S/.test(text[s - 1])) s--;
    while (en < text.length && /\S/.test(text[en])) en++;
    ta.setSelectionRange(s, en);
  };

  // Resize a comment box by dragging the handles on its own dotted
  // border. Width/height are px; x/y stay in % of the picture. The box
  // is kept inside the chart, and the size is stored on the mark (w/h)
  // so it survives reload like the other marks.
  const startResize = (e, ann, dir) => {
    if (annTool !== 'select' || e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    const boxEl = e.currentTarget.closest('[data-ann-type="comment"]');
    const origW = ann.w ?? 180;
    const origH = ann.h ?? boxEl?.offsetHeight ?? 120;
    resizeDragRef.current = {
      id: ann.id, pointerId: e.pointerId, dir,
      startX: e.clientX, startY: e.clientY,
      origX: ann.x, origY: ann.y, origW, origH, latest: null,
    };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onResizePointerMove = (e) => {
    const d = resizeDragRef.current;
    if (!d || d.pointerId !== e.pointerId || !picRect) return;
    const dxPx = e.clientX - d.startX;
    const dyPx = e.clientY - d.startY;
    const minW = 140, minH = 84;
    let w = d.origW, h = d.origH, x = d.origX, y = d.origY;
    if (d.dir.includes('e')) w = Math.max(minW, d.origW + dxPx);
    if (d.dir.includes('w')) {
      w = Math.max(minW, d.origW - dxPx);
      x = d.origX + ((d.origW - w) / picRect.width) * 100;
    }
    if (d.dir.includes('s')) h = Math.max(minH, d.origH + dyPx);
    if (d.dir.includes('n')) {
      h = Math.max(minH, d.origH - dyPx);
      y = d.origY + ((d.origH - h) / picRect.height) * 100;
    }
    // Keep the box inside the picture (only the sides being dragged).
    if (d.dir.includes('w') && x < 0) { w = d.origW + (d.origX / 100) * picRect.width; x = 0; }
    if (d.dir.includes('n') && y < 0) { h = d.origH + (d.origY / 100) * picRect.height; y = 0; }
    const maxW = picRect.width - (x / 100) * picRect.width;
    if ((d.dir.includes('e') || d.dir.includes('w')) && w > maxW) w = Math.max(minW, maxW);
    const maxH = picRect.height - (y / 100) * picRect.height;
    if ((d.dir.includes('n') || d.dir.includes('s')) && h > maxH) h = Math.max(minH, maxH);
    // Only the dimension being dragged is stored: a sideways drag must
    // not freeze the height (an untouched h keeps the box auto-growing
    // as text is typed), and a vertical drag must not touch the width.
    const next = annotations.map((a) => {
      if (a.id !== d.id) return a;
      const out = { ...a };
      if (d.dir.includes('e') || d.dir.includes('w')) { out.w = Math.round(w); out.x = x; }
      if (d.dir.includes('n') || d.dir.includes('s')) { out.h = Math.round(h); out.y = y; }
      return out;
    });
    d.latest = next;
    schedulePreview(() => onAnnotationsPreview?.(d.latest ?? next));
  };
  const onResizePointerUp = (e) => {
    const d = resizeDragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    resizeDragRef.current = null;
    if (d.latest) persistAnnotations(d.latest);
  };

  // The × button a right-clicked mark shows at its top-right corner
  // (at a pencil stroke's topmost point). Black with a white ring so it
  // reads on light and dark charts alike. positionStyle pins it for
  // marks whose box is the whole overlay, like a pencil stroke.
  const annDeleteBtn = (ann, positionClass, positionStyle) => (
    annMenuId === ann.id ? (
      <button
        data-testid="ann-mark-delete"
        aria-label="Delete this mark"
        title="Delete this mark"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => { e.stopPropagation(); deleteAnn(ann.id); }}
        style={positionStyle}
        className={`absolute z-10 pointer-events-auto flex h-5 w-5 items-center justify-center rounded-full bg-black text-white ring-1 ring-white shadow-md ${positionClass}`}
      >
        <span className="material-symbols-outlined text-[14px] leading-none">close</span>
      </button>
    ) : null
  );

  // One toolbar button: icon only, no text. Active tool inverts to white.
  const annToolBtn = (tool, label, content) => (
    <button
      key={tool}
      data-testid={`ann-tool-${tool}`}
      title={label}
      aria-label={label}
      aria-pressed={annTool === tool}
      onClick={(ev) => {
        ev.stopPropagation();
        setAnnTool(annTool === tool ? 'select' : tool);
        setSelectedAnnId(null);
        setAnnMenuId(null);
        setClearArmed(false);
      }}
      className={`lb-float-btn w-9 h-9 rounded-full flex items-center justify-center transition-colors ${annTool === tool ? 'lb-glass-active' : ''}`}
    >
      {content}
    </button>
  );

  return (
        <div
          data-testid="chart-lightbox"
          ref={setLbContainer} role="dialog" aria-modal="true" aria-label="Fullscreen chart"
          className="fixed inset-0 z-50 bg-black/95 flex items-center justify-center animate-expand cursor-crosshair touch-none select-none"
          onClick={(e) => { if (e.target === e.currentTarget && !lbDragged.current) scheduleLbClose(); }}
          onMouseMove={(e) => {
            if (hLineRef.current && vLineRef.current) {
              hLineRef.current.style.top = `${e.clientY}px`;
              vLineRef.current.style.left = `${e.clientX}px`;
            }
          }}
          onPointerDown={onLbPointerDown}
          onPointerMove={onLbPointerMove}
          onPointerUp={onLbPointerUp}
          onPointerCancel={onLbPointerUp}
          onDoubleClick={(e) => {
            // Scan fix #8: only the picture itself (or the backdrop)
            // toggles zoom. Double-clicking a toolbar button, a zoom
            // control, or an annotation mark used to toggle zoom as
            // well, because the event bubbled up here unchecked.
            const t = e.target;
            const onPicture = t === e.currentTarget
              || t?.closest?.('[data-testid="chart-lightbox-image"]')
              || t?.dataset?.testid === 'ann-overlay';
            if (!onPicture) return;
            cancelLbClose();
            if (lbZoomRef.current > 1) lbResetZoom(); else applyLbZoom(2);
          }}
        >
          {/* Crosshair Lines */}
          <div ref={hLineRef} className="pointer-events-none fixed left-0 right-0 border-t border-dashed border-white/70 z-40 mix-blend-difference" style={{ top: '-10px' }} />
          <div ref={vLineRef} className="pointer-events-none fixed top-0 bottom-0 border-l border-dashed border-white/70 z-40 mix-blend-difference" style={{ left: '-10px' }} />

          {showDownload && (
            <button
              onClick={(e) => { e.stopPropagation(); downloadChart(); }}
              onPointerDown={(e) => e.stopPropagation()}
              disabled={downloading}
              data-testid="chart-download-btn"
              title="Download chart with markers (full quality PNG)"
              aria-label="Download chart with markers"
              className="lb-glass-btn absolute top-4 right-16 flex items-center justify-center w-10 h-10 rounded-full transition-colors z-[60] cursor-default disabled:opacity-40"
            >
              <span className="material-symbols-outlined">download</span>
            </button>
          )}

          <button
            onClick={onClose} aria-label="Close fullscreen chart" data-testid="lightbox-close-btn"
            className="lb-glass-btn absolute top-4 right-4 flex items-center justify-center w-10 h-10 rounded-full transition-colors z-[60] cursor-default"
          >
            <span className="material-symbols-outlined">close</span>
          </button>

          {/* ── Annotation toolbar — icons only, floating on top of the zoomed chart ── */}
          {picRect && (
            <div
              data-testid="ann-toolbar"
              className="lb-glass-panel absolute top-[6px] left-1/2 -translate-x-1/2 z-[70] flex flex-row items-center gap-1 rounded-full p-1.5"
              onClick={(e) => e.stopPropagation()}
              onPointerDown={(e) => e.stopPropagation()}
            >
              {annToolBtn('select', 'Select / move', <span className="material-symbols-outlined text-[20px]">near_me</span>)}
              {annToolBtn('line', 'Horizontal line', <span className="material-symbols-outlined text-[20px]">horizontal_rule</span>)}
              {annToolBtn('trendline', 'Trend line — click twice to draw', <AnnTrendline size={20} />)}
              {annToolBtn('pencil', 'Pencil — draw freehand', <AnnPencil size={20} />)}
              <div className="h-6 border-l border-outline-variant/50" />
              {annToolBtn('arrow-green-up', 'Green up arrow — entry', <AnnArrow color="#22c55e" dir="up" size={20} />)}
              {annToolBtn('arrow-green-down', 'Green down arrow — entry', <AnnArrow color="#22c55e" dir="down" size={20} />)}
              {annToolBtn('arrow-red-up', 'Red up arrow — exit', <AnnArrow color="#ef4444" dir="up" size={20} />)}
              {annToolBtn('arrow-red-down', 'Red down arrow — exit', <AnnArrow color="#ef4444" dir="down" size={20} />)}
              {annToolBtn('arrow-yellow', 'Yellow marker arrow', <AnnArrow color="#eab308" dir="down" size={20} />)}
              {annToolBtn('comment', 'Comment box', <span className="material-symbols-outlined text-[20px]">add_comment</span>)}
              <div className="h-6 border-l border-outline-variant/50" />
              <button data-testid="ann-delete" title="Delete selected mark" aria-label="Delete selected mark" disabled={!selectedAnnId} onClick={(e) => { e.stopPropagation(); deleteSelectedAnn(); }} className="lb-float-btn w-9 h-9 rounded-full flex items-center justify-center disabled:opacity-30 transition-colors">
                <span className="material-symbols-outlined text-[20px]">delete</span>
              </button>
              <button data-testid="ann-clear" title={clearArmed ? 'Tap again to clear all marks' : 'Clear all marks'} aria-label="Clear all marks" disabled={annotations.length === 0} onClick={(e) => { e.stopPropagation(); if (clearArmed) { annDragRef.current = null; resizeDragRef.current = null; trendEndRef.current = null; persistAnnotations([]); setSelectedAnnId(null); setAnnMenuId(null); setClearArmed(false); } else { setClearArmed(true); setTimeout(() => setClearArmed(false), 3000); } }} className={`lb-float-btn w-9 h-9 rounded-full flex items-center justify-center transition-colors disabled:opacity-30 ${clearArmed ? 'lb-glass-armed' : ''}`}>
                <span className="material-symbols-outlined text-[20px]">delete_sweep</span>
              </button>
            </div>
          )}
          {/* Full-res source, sized to FILL the viewport (not its natural
              480px thumbnail size). w-full/h-full + object-contain scales
              the image up to the viewport while preserving aspect ratio;
              the old maxHeight/maxWidth-only sizing left a small image
              centred at its natural size. While the full image is still
              decoding, the thumbnail shows blurred as a placeholder.
              Zoom/pan is a single GPU transform on this element — the
              image is never re-decoded while zooming. */}
          <img
            ref={lbImgRef}
            src={imgSrc}
            alt="Chart fullscreen"
            data-testid="chart-lightbox-image"
            decoding="async"
            fetchPriority="high"
            draggable={false}
            onClick={(e) => e.stopPropagation()}
            onLoad={() => setPicRect(computePicRect())}
            style={{ transform: `translate(${lbPan.x}px, ${lbPan.y}px) scale(${lbZoom})`, transformOrigin: 'center center' }}
            className={`relative z-30 pointer-events-none h-full w-full object-contain transition-opacity duration-200 ${imgBlurred ? 'opacity-60 blur-[2px]' : 'opacity-100'}`}
          />
          {/* ── Annotation overlay — sized to the displayed picture so % coords track pan/zoom ── */}
          {picRect && (
            <div
              data-testid="ann-overlay"
              className="absolute z-40"
              style={{ left: picRect.left, top: picRect.top, width: picRect.width, height: picRect.height }}
              onPointerDown={(e) => {
                if (annTool === 'pencil' && e.button === 0) {
                  // The pencil draws freehand: pointerdown starts the
                  // stroke, pointermove extends it, pointerup stores it.
                  e.preventDefault();
                  e.stopPropagation();
                  startPencilDraw(e);
                  return;
                }
                if (annTool === 'trendline' && e.button === 0) {
                  // Two clicks pin the trend line's endpoints (see
                  // handleTrendlineClick); the second click stores it.
                  e.preventDefault();
                  e.stopPropagation();
                  handleTrendlineClick(e);
                  return;
                }
                if (annTool !== 'select' && e.button === 0) {
                  // preventDefault stops the compatibility mousedown whose
                  // default action would blur the comment box React just
                  // focused during this same pointerdown.
                  e.preventDefault();
                  e.stopPropagation();
                  placeAnnotation(e);
                }
                // Select mode: let the event bubble to the container (pan / backdrop close).
                // A right-click never places — it is for the mark menu instead.
              }}
              onPointerMove={(e) => { movePencilDraw(e); moveTrendDraft(e); }}
              onPointerUp={endPencilDraw}
              onPointerCancel={endPencilDraw}
              onClick={(e) => {
                if (annTool !== 'select' || e.target !== e.currentTarget || lbDragged.current || Date.now() - justPlacedRef.current <= 300) return;
                // An empty click dismisses the right-click delete button,
                // and closes the lightbox only while no mark is on the
                // chart yet — once a mark is there, it does nothing
                // (close with the × button or Escape instead).
                setAnnMenuId(null);
                if (annotations.length === 0) scheduleLbClose();
              }}
            >
              {annotations.map((a) => {
                const selected = a.id === selectedAnnId;
                if (a.type === 'line') {
                  return (
                    <div key={a.id} data-testid="ann-mark" data-ann-type="line"
                      className="absolute left-0 right-0 cursor-move touch-none"
                      style={{ top: `${a.y}%`, height: 12, transform: 'translateY(-50%)' }}
                      onPointerDown={(e) => { if (annTool === 'select') onAnnPointerDown(e, a); }}
                      onContextMenu={(e) => onAnnContextMenu(e, a)}
                      onPointerMove={onAnnPointerMove}
                      onPointerUp={onAnnPointerUp}
                    >
                      <div className="absolute left-0 right-0 top-1/2 -translate-y-1/2 h-[6px] bg-white" style={{ boxShadow: '0 1px 4px rgba(0,0,0,0.65)' }}>
                        <div className={`absolute left-0 right-0 top-1/2 -translate-y-1/2 ${selected ? 'h-[3px] bg-amber-400' : 'h-[2px] bg-black'}`} />
                      </div>
                      {selected && (
                        <>
                          <div className="absolute left-0 top-1/2 -translate-y-1/2 -translate-x-1/2 w-2.5 h-2.5 bg-amber-400 rounded-sm" />
                          <div className="absolute right-0 top-1/2 -translate-y-1/2 translate-x-1/2 w-2.5 h-2.5 bg-amber-400 rounded-sm" />
                        </>
                      )}
                      {annDeleteBtn(a, 'right-2 -top-3')}
                    </div>
                  );
                }
                if (a.type === 'trendline') {
                  // TradingView-style diagonal line: a blue segment with
                  // a wide invisible hit line so it is easy to grab and
                  // right-click. A plain click selects it (showing the
                  // endpoint dots); double-click and drag moves the whole
                  // line; dragging a dot stretches that end. The delete
                  // (×) rides on the higher endpoint.
                  const top = a.y1 <= a.y2 ? { x: a.x1, y: a.y1 } : { x: a.x2, y: a.y2 };
                  const dot = (end, x, y) => (
                    <div key={end}
                      data-testid={`ann-trendline-dot-${end}`}
                      className="pointer-events-auto absolute h-3.5 w-3.5 rounded-full bg-white border-2 border-[#2962ff] shadow cursor-grab touch-none"
                      style={{ left: `${x}%`, top: `${y}%`, transform: 'translate(-50%, -50%)' }}
                      onMouseDown={(e) => e.stopPropagation()}
                      onPointerDown={(e) => startTrendEndDrag(e, a, end)}
                      onPointerMove={onTrendEndPointerMove}
                      onPointerUp={onTrendEndPointerUp}
                      onPointerCancel={onTrendEndPointerUp}
                    />
                  );
                  return (
                    <div key={a.id} data-testid="ann-mark" data-ann-type="trendline"
                      className="absolute inset-0 pointer-events-none"
                      onMouseDown={(e) => {
                        e.stopPropagation();
                        if (annTool !== 'select' || e.button !== 0) return;
                        if (e.detail === 2) {
                          // Same double-click-then-drag as a comment box
                          // (Chromium reports pointerdown detail as 0, so
                          // the count is read from mousedown): the second
                          // press arms a move that only starts once the
                          // pointer actually moves.
                          trendMoveRef.current = { id: a.id, startX: e.clientX, startY: e.clientY, origX1: a.x1, origY1: a.y1, origX2: a.x2, origY2: a.y2 };
                        }
                      }}
                      onPointerMove={(e) => {
                        if (trendEndRef.current) return;
                        const m = trendMoveRef.current;
                        if (m && m.id === a.id && (e.buttons & 1)) {
                          if (Math.hypot(e.clientX - m.startX, e.clientY - m.startY) > 7) {
                            // The double-click became a drag: move the line.
                            trendMoveRef.current = null;
                            annDragRef.current = { id: m.id, pointerId: e.pointerId, startX: m.startX, startY: m.startY, origX1: m.origX1, origY1: m.origY1, origX2: m.origX2, origY2: m.origY2, origPoints: null, moved: true, latest: null };
                            e.currentTarget.setPointerCapture?.(e.pointerId);
                            onAnnPointerMove(e);
                          }
                          return;
                        }
                        onAnnPointerMove(e);
                      }}
                      onPointerUp={(e) => { trendMoveRef.current = null; onAnnPointerUp(e); }}
                      onPointerCancel={(e) => { trendMoveRef.current = null; onAnnPointerUp(e); }}
                    >
                      <svg className="absolute inset-0 h-full w-full" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                        <line x1={a.x1} y1={a.y1} x2={a.x2} y2={a.y2} fill="none" stroke={selected ? '#fbbf24' : '#2962ff'} strokeWidth={selected ? 3 : 2.5} strokeLinecap="round" vectorEffect="non-scaling-stroke" style={{ pointerEvents: 'none', filter: 'drop-shadow(0 1px 3px rgba(0,0,0,0.65))' }} />
                        <line x1={a.x1} y1={a.y1} x2={a.x2} y2={a.y2} fill="none" stroke="rgba(0,0,0,0)" strokeWidth="18" strokeLinecap="round" vectorEffect="non-scaling-stroke"
                          style={{ pointerEvents: 'stroke', cursor: 'move' }}
                          onPointerDown={(e) => {
                            if (annTool !== 'select') return;
                            e.stopPropagation();
                            setSelectedAnnId(a.id);
                            setAnnMenuId(null);
                            setClearArmed(false);
                            // Capture so the double-click-drag's moves keep
                            // reaching this mark's container after the
                            // pointer leaves the thin line — without it,
                            // moves target the overlay and the move never
                            // starts.
                            e.currentTarget.setPointerCapture?.(e.pointerId);
                          }}
                          onContextMenu={(e) => onAnnContextMenu(e, a)}
                        />
                      </svg>
                      {selected && (<>{dot('start', a.x1, a.y1)}{dot('end', a.x2, a.y2)}</>)}
                      {annDeleteBtn(a, '', { left: `${top.x}%`, top: `${top.y}%`, transform: 'translate(-50%, -50%)' })}
                    </div>
                  );
                }
                if (a.type === 'comment') {
                  return (
                    <div key={a.id} data-testid="ann-mark" data-ann-type="comment"
                      className="absolute rounded-full"
                      style={{ left: `${a.x}%`, top: `${a.y}%`, width: a.w ?? 180, height: a.h ?? undefined }}
                      onPointerDown={(e) => {
                        // Bug 8: swallow the event only in select mode,
                        // where the box itself handles the pointer
                        // (drag-to-move, text editing). With a draw tool
                        // armed, let it bubble to the overlay so the
                        // mark is placed / the pencil stroke starts at
                        // the click; the overlay preventDefaults, so the
                        // textarea never steals focus for the tool.
                        if (annTool === 'select') {
                          e.stopPropagation();
                          if (e.button === 0 && !e.target.closest('textarea')) onAnnPointerDown(e, a);
                        }
                      }}
                      onMouseDown={(e) => {
                        e.stopPropagation();
                        if (annTool !== 'select' || e.button !== 0) return;
                        if (e.detail === 2) {
                          // Chromium reports pointerdown detail as 0, so the
                          // click count is read from mousedown instead: the
                          // second press of a double-click arms a move that
                          // only starts once the pointer actually moves (see
                          // onPointerMove); a still double-click places the
                          // cursor instead (see onDoubleClick).
                          dblDragRef.current = { id: a.id, startX: e.clientX, startY: e.clientY, origX: a.x, origY: a.y };
                        }
                      }}
                      onPointerMove={(e) => {
                        const d = dblDragRef.current;
                        if (d && d.id === a.id && (e.buttons & 1)) {
                          if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) > 7) {
                            // The double-click became a drag: move the box.
                            dblDragRef.current = null;
                            annDragRef.current = { id: d.id, pointerId: e.pointerId, startX: d.startX, startY: d.startY, origX: d.origX, origY: d.origY, origPoints: null, moved: true, latest: null };
                            e.currentTarget.setPointerCapture?.(e.pointerId);
                            onAnnPointerMove(e);
                          }
                          return;
                        }
                        onAnnPointerMove(e);
                      }}
                      onPointerUp={(e) => {
                        dblDragRef.current = null;
                        onAnnPointerUp(e);
                      }}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        e.preventDefault();
                        if (annTool !== 'select') return;
                        placeCursorInComment(e);
                      }}
                      onContextMenu={(e) => onAnnContextMenu(e, a)}
                    >
                      {/* LOW 43: grow signature is the full text + box
                          size — text LENGTH alone went stale when a
                          same-length edit changed the line count. */}
                      <textarea
                        data-testid="ann-comment-text"
                        value={a.text ?? ''}
                        rows={2}
                        placeholder="Type a comment…"
                        ref={(el) => { if (!el) return; const sig = `${a.h ?? ''}|${a.w ?? ''}|${typeof a.text === 'string' ? a.text : ''}`; if (el.__growSig !== sig) { el.__growSig = sig; if (a.h) el.style.height = ''; else autoGrowComment(el); } if (a.id === focusAnnId) { el.focus(); setFocusAnnId(null); } }}
                        onChange={(e) => { updateAnnText(a.id, e.target.value, e.target); }}
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => { if (e.key === 'Escape') e.currentTarget.blur(); e.stopPropagation(); }}
                        // One perimeter only, on the textarea's own border:
                        // blue while typing or selected, white when unselected.
                        // (The wrapper used to carry a second, white ring-2
                        // that hung 6px below the box — the textarea sits on
                        // the text baseline, so the wrapper is taller than
                        // it — reading as a shadow box behind the blue one.
                        // And the forms plugin's blue focus ring is killed
                        // with focus:[box-shadow:none], so focus adds no
                        // second outline either. The amber dotted border
                        // stays for the right-click resize state.)
                        className={`block w-full ${a.h ? 'h-full max-h-none min-h-0' : 'min-h-[48px] max-h-[200px]'} overflow-y-auto resize-none rounded-full bg-black/85 ${annMenuId === a.id ? 'border-2 border-dotted border-amber-400 focus:border-amber-400' : selected ? 'border border-[#2962ff] focus:border-[#2962ff]' : 'border border-white/40 focus:border-[#2962ff]'} focus:[box-shadow:none] p-2 text-[13px] font-bold text-white outline-none placeholder:text-white/40 placeholder:font-bold`}
                      />
                      {annDeleteBtn(a, 'right-3 top-0 -translate-y-1/2')}
                      {annMenuId === a.id && (
                        <div data-testid="ann-comment-resize" className="pointer-events-none absolute inset-0 z-20">
                          {RESIZE_DIRS.map((dir) => (
                            <button
                              key={dir}
                              data-testid={`ann-resize-${dir}`}
                              aria-label={`Resize comment ${dir}`}
                              onPointerDown={(e) => startResize(e, a, dir)}
                              onPointerMove={onResizePointerMove}
                              onPointerUp={onResizePointerUp}
                              onPointerCancel={onResizePointerUp}
                              className={`pointer-events-auto absolute h-3 w-3 rounded-[2px] bg-white border border-black shadow ${RESIZE_HANDLE_POS[dir]}`}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  );
                }
                if (a.type === 'pencil') {
                  const top = pencilTopPoint(a.points);
                  return (
                    <div key={a.id} data-testid="ann-mark" data-ann-type="pencil"
                      className="absolute inset-0 pointer-events-none"
                    >
                      <PencilStroke points={a.points} selected={selected} />
                      {/* Wide invisible hit stroke so the line is easy to
                          grab, right-click and drag — the visible stroke
                          itself is only a few px wide. */}
                      <svg className="absolute inset-0 h-full w-full" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                        <polyline
                          points={(Array.isArray(a.points) ? a.points : []).map(([x, y]) => `${x},${y}`).join(' ')}
                          fill="none" stroke="rgba(0,0,0,0)" strokeWidth="18"
                          strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke"
                          style={{ pointerEvents: 'stroke', cursor: 'move' }}
                          onPointerDown={(e) => { if (annTool === 'select') onAnnPointerDown(e, a); }}
                          onContextMenu={(e) => onAnnContextMenu(e, a)}
                          onPointerMove={onAnnPointerMove}
                          onPointerUp={onAnnPointerUp}
                        />
                      </svg>
                      {/* Scan fix #14: top is null for an empty-points
                          stroke — no × button (nothing to delete at). */}
                      {top && annDeleteBtn(a, '', { left: `${top[0]}%`, top: `${top[1]}%`, transform: 'translate(-50%, -50%)' })}
                    </div>
                  );
                }
                const style = ANN_ARROW_STYLE[a.type];
                if (!style) return null;
                const isUp = style.dir === 'up';
                return (
                  <div key={a.id} data-testid="ann-mark" data-ann-type={a.type}
                    className={`absolute cursor-move touch-none ${selected ? 'outline outline-2 outline-white rounded-sm' : ''}`}
                    style={{ left: `${a.x}%`, top: `${a.y}%`, transform: isUp ? 'translate(-50%, 0)' : 'translate(-50%, -100%)', filter: 'drop-shadow(0 1px 3px rgba(0,0,0,0.7))' }}
                    onPointerDown={(e) => { if (annTool === 'select') onAnnPointerDown(e, a); }}
                    onContextMenu={(e) => onAnnContextMenu(e, a)}
                    onPointerMove={onAnnPointerMove}
                    onPointerUp={onAnnPointerUp}
                  >
                    <AnnArrow color={style.color} dir={style.dir} size={26} />
                    {annDeleteBtn(a, 'right-0 top-0 translate-x-1/2 -translate-y-1/2')}
                  </div>
                );
              })}
              {/* The stroke being drawn right now (live preview). */}
              {pencilDraft && <PencilStroke points={pencilDraft} selected={false} />}
              {/* The trend line being drawn right now: a dashed preview
                  from the pinned first point to the cursor, with a dot
                  on the pinned point. */}
              {trendDraft && (
                <>
                  <svg data-testid="ann-trendline-draft" className="pointer-events-none absolute inset-0 h-full w-full" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                    <line x1={trendDraft.x1} y1={trendDraft.y1} x2={trendDraft.x2} y2={trendDraft.y2} fill="none" stroke="#2962ff" strokeWidth="2.5" strokeDasharray="6 4" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
                  </svg>
                  <div className="pointer-events-none absolute h-3 w-3 rounded-full bg-white border-2 border-[#2962ff]" style={{ left: `${trendDraft.x1}%`, top: `${trendDraft.y1}%`, transform: 'translate(-50%, -50%)' }} />
                </>
              )}
            </div>
          )}
          {/* Zoom controls */}
          <div className="lb-glass-panel absolute bottom-4 left-1/2 -translate-x-1/2 z-[60] flex items-center gap-1 rounded-full px-2 py-1" data-testid="lightbox-zoom-controls">
            <button onClick={(e) => { e.stopPropagation(); applyLbZoom(lbZoomRef.current / 1.25); }} data-testid="lightbox-zoom-out" aria-label="Zoom out" className="lb-glass-btn w-8 h-8 rounded-full flex items-center justify-center"><span className="material-symbols-outlined text-[18px]">zoom_out</span></button>
            <button onClick={(e) => { e.stopPropagation(); lbResetZoom(); }} data-testid="lightbox-zoom-fit" aria-label="Fit to screen" className="lb-glass-btn px-2 h-8 rounded-full text-[12px] font-label-md"><span data-testid="lightbox-zoom-label">{Math.round(lbZoom * 100)}%</span></button>
            <button onClick={(e) => { e.stopPropagation(); applyLbZoom(lbZoomRef.current * 1.25); }} data-testid="lightbox-zoom-in" aria-label="Zoom in" className="lb-glass-btn w-8 h-8 rounded-full flex items-center justify-center"><span className="material-symbols-outlined text-[18px]">zoom_in</span></button>
            <button onClick={(e) => { e.stopPropagation(); lbZoomToOneToOne(); }} data-testid="lightbox-zoom-1-1" aria-label="Show at 1:1 pixels" title="1:1 pixels" className="lb-glass-btn px-2 h-8 rounded-full text-[12px] font-label-md">1:1</button>
          </div>
        </div>
  );
}
