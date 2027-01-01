import { memo, useRef, useState, useCallback, useEffect, useMemo } from 'react';
import { AnnArrow, AnnPencil, AnnTrendline, PencilStroke, pencilPointsString } from './annIcons.jsx';
import { pencilTopPoint, RESIZE_DIRS, RESIZE_HANDLE_POS, ANN_ARROW_STYLE, moveMark, markLabel } from './annMarks.js';
import { exportChartPng, sanitizeAnnotations, MAX_COMMENT_TEXT, MAX_PENCIL_POINTS, drainTruncationWarnings } from '../data/exportChart.js';
import { useDialogTrap } from './useDialogTrap.js';
import { trackDownload, sanitizeDownloadName } from '../data/downloadFeedback.js';
import { anchoredPan, oneToOneZoom } from './lightboxZoom.js';

/* ── Fullscreen chart lightbox with the annotation toolkit ──
   Extracted from TradeDetail.jsx 2026-12-11 so the event grid's
   fullscreen chart is the SAME lightbox as the detail page's: crosshair,
   pan/zoom (wheel, pinch, double-click, bottom zoom controls), the
   icon toolbar floating centre-top, download-with-marks, and every
   mark type (line, trendline, pencil, arrows, comment). The parent
   owns the marks array and its persistence; mounting = opening (tool,
   selection and zoom start fresh each open). */

/* Round 14 per-mark memo: a mark re-renders only when its own mark
   object (identity-preserved by sanitizeAnnotations), selection,
   menu, tool or focus changes. A drag preview / pan commit / typing
   in one comment no longer re-renders every other mark — a 20k-point
   pencil in particular is never re-joined or re-sanitised per frame. */
const AnnMark = memo(function AnnMark({ a, selected, menuOpen, annTool, focus, h, tabIndex = -1, label }) {
  // Round 17: marks are one roving Tab stop. Focus selects the
  // mark; arrows move it, Delete removes it, PageUp/PageDown (or
  // [ ]) switch marks — see markKeyDown in the parent. The delete
  // x / resize handles stay pointer-only (tabIndex -1): the
  // keyboard paths above cover them without extra tab stops.
  const kb = {
    tabIndex,
    'data-ann-id': a.id,
    role: a.type === 'comment' ? 'group' : 'button',
    'aria-pressed': a.type === 'comment' ? undefined : selected,
    'aria-label': label,
    title: 'Right-click for mark options',
    onFocus: (e) => { if (e.target === e.currentTarget) h.markFocus(a); },
    onKeyDown: (e) => h.markKeyDown(e, a),
  };
  // The × button a right-clicked mark shows at its top-right corner
  // (at a pencil stroke's topmost point). Black with a white ring so
  // it reads on light and dark charts alike.
  const deleteBtn = (positionClass, positionStyle) => (
    menuOpen ? (
      <button tabIndex={-1}
        data-testid="ann-mark-delete"
        aria-label="Delete this mark"
        title="Delete this mark"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => { e.stopPropagation(); h.deleteAnn(a.id); }}
        className={`sb-hit-24 absolute z-10 pointer-events-auto flex items-center justify-center rounded-full bg-black text-white ring-1 ring-white shadow-md ${positionClass}`}
        style={{ width: 'calc(20px * var(--lb-inv, 1))', height: 'calc(20px * var(--lb-inv, 1))', ...positionStyle }}
      >
        <span aria-hidden="true" className="material-symbols-outlined leading-none" style={{ fontSize: 'calc(14px * var(--lb-inv, 1))' }}>close</span>
      </button>
    ) : null
  );
  if (a.type === 'line') {
    return (
      <div key={a.id} data-testid="ann-mark" data-ann-type="line" {...kb}
        className="absolute left-0 right-0 cursor-move touch-none"
        style={{ top: `${a.y}%`, height: 'calc(12px * var(--lb-inv, 1))', transform: 'translateY(-50%)' }}
        onPointerDown={(e) => { if (annTool === 'select') h.onAnnPointerDown(e, a); }}
        onContextMenu={(e) => h.onAnnContextMenu(e, a)}
        onPointerMove={h.onAnnPointerMove}
        onPointerUp={h.onAnnPointerUp}
                      onPointerCancel={h.onAnnPointerCancel}
      >
        <div className="absolute left-0 right-0 top-1/2 -translate-y-1/2 bg-white" style={{ height: 'calc(6px * var(--lb-inv, 1))', boxShadow: '0 1px 4px rgba(0,0,0,0.65)' }}>
          <div className={`absolute left-0 right-0 top-1/2 -translate-y-1/2 ${selected ? 'bg-amber-400' : 'bg-black'}`} style={{ height: `calc(${selected ? 3 : 2}px * var(--lb-inv, 1))` }} />
        </div>
        {selected && (
          <>
            <div className="absolute left-0 top-1/2 -translate-y-1/2 -translate-x-1/2 bg-amber-400 rounded-sm" style={{ width: 'calc(10px * var(--lb-inv, 1))', height: 'calc(10px * var(--lb-inv, 1))' }} />
            <div className="absolute right-0 top-1/2 -translate-y-1/2 translate-x-1/2 bg-amber-400 rounded-sm" style={{ width: 'calc(10px * var(--lb-inv, 1))', height: 'calc(10px * var(--lb-inv, 1))' }} />
          </>
        )}
        {deleteBtn('right-2 -top-3')}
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
      <div key={end} aria-hidden="true"
        data-testid={`ann-trendline-dot-${end}`}
        className="pointer-events-auto absolute rounded-full bg-white border-[#2962ff] shadow cursor-grab touch-none"
        style={{ left: `${x}%`, top: `${y}%`, transform: 'translate(-50%, -50%)', width: 'calc(14px * var(--lb-inv, 1))', height: 'calc(14px * var(--lb-inv, 1))', borderWidth: 'calc(2px * var(--lb-inv, 1))' }}
        onMouseDown={(e) => e.stopPropagation()}
        onPointerDown={(e) => h.startTrendEndDrag(e, a, end)}
        onPointerMove={h.onTrendEndPointerMove}
        onPointerUp={h.onTrendEndPointerUp}
        onPointerCancel={h.onTrendEndPointerUp}
      />
    );
    return (
      <div key={a.id} data-testid="ann-mark" data-ann-type="trendline" {...kb}
        className="absolute inset-0 pointer-events-none"
        onMouseDown={(e) => h.trendMouseDown(e, a)}
        onPointerMove={(e) => h.trendPointerMove(e, a)}
        onPointerUp={h.trendPointerUp}
        onPointerCancel={h.trendPointerCancel}
      >
        <svg className="absolute inset-0 h-full w-full" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <line x1={a.x1} y1={a.y1} x2={a.x2} y2={a.y2} fill="none" stroke={selected ? '#fbbf24' : '#2962ff'} strokeWidth={selected ? 3 : 2.5} strokeLinecap="round" vectorEffect="non-scaling-stroke" style={{ pointerEvents: 'none', filter: 'drop-shadow(0 1px 3px rgba(0,0,0,0.65))' }} />
          <line x1={a.x1} y1={a.y1} x2={a.x2} y2={a.y2} fill="none" stroke="rgba(0,0,0,0)" strokeWidth="18" strokeLinecap="round" vectorEffect="non-scaling-stroke"
            style={{ pointerEvents: 'stroke', cursor: 'move' }}
            onPointerDown={(e) => h.trendBodyPointerDown(e, a)}
            onContextMenu={(e) => h.onAnnContextMenu(e, a)}
          />
        </svg>
        {selected && (<>{dot('start', a.x1, a.y1)}{dot('end', a.x2, a.y2)}</>)}
        {deleteBtn('', { left: `${top.x}%`, top: `${top.y}%`, transform: 'translate(-50%, -50%)' })}
      </div>
    );
  }
  if (a.type === 'comment') {
    return (
      <div key={a.id} data-testid="ann-mark" data-ann-type="comment" {...kb}
        className="absolute rounded-full"
        style={{ left: `${a.x}%`, top: `${a.y}%`, width: `calc(${a.w ?? 180}px * var(--lb-inv, 1))`, height: a.h ? `calc(${a.h}px * var(--lb-inv, 1))` : undefined }}
        onPointerDown={(e) => h.commentPointerDown(e, a)}
        onMouseDown={(e) => h.commentMouseDown(e, a)}
        onPointerMove={(e) => h.commentPointerMove(e, a)}
        onPointerUp={h.commentPointerUp}
        onPointerCancel={h.commentPointerCancel}
        onDoubleClick={(e) => {
          e.stopPropagation();
          e.preventDefault();
          if (annTool !== 'select') return;
          h.placeCursorInComment(e);
        }}
        onContextMenu={(e) => h.onAnnContextMenu(e, a)}
      >
        {/* LOW 43: grow signature is the full text + box
            size — text LENGTH alone went stale when a
            same-length edit changed the line count. */}
        <textarea
          tabIndex={-1} aria-label="Comment text"
          data-testid="ann-comment-text"
          value={a.text ?? ''}
          maxLength={MAX_COMMENT_TEXT}
          rows={2}
          placeholder="Type a comment…"
          ref={(el) => { if (!el) return; const sig = `${a.h ?? ''}|${a.w ?? ''}|${typeof a.text === 'string' ? a.text : ''}`; if (el.__growSig !== sig) { el.__growSig = sig; if (a.h) el.style.height = ''; else h.autoGrowComment(el); } if (focus) { el.focus(); h.clearFocus(); } }}
          onChange={(e) => { h.updateAnnText(a.id, e.target.value, e.target); }}
          onBlur={() => h.flushAnnText?.()}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => { if (e.key === 'Escape') { e.currentTarget.closest('[data-testid="ann-mark"]')?.focus(); } e.stopPropagation(); }}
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
          style={{ fontSize: 'calc(13px * var(--lb-inv, 1))', padding: 'calc(8px * var(--lb-inv, 1))', ...(a.h ? {} : { minHeight: 'calc(48px * var(--lb-inv, 1))', maxHeight: 'calc(200px * var(--lb-inv, 1))' }) }}
          className={`block w-full ${a.h ? 'h-full max-h-none min-h-0' : ''} overflow-y-auto resize-none rounded-full bg-black/85 ${menuOpen ? 'border-2 border-dotted border-amber-400 focus:border-amber-400' : selected ? 'border border-[#2962ff] focus:border-[#2962ff]' : 'border border-white/40 focus:border-[#2962ff]'} focus:[box-shadow:none] font-bold text-white outline-none placeholder:text-white/60 placeholder:font-bold`}
        />
        {deleteBtn('right-3 top-0 -translate-y-1/2')}
        {menuOpen && (
          <div data-testid="ann-comment-resize" className="pointer-events-none absolute inset-0 z-20">
            {RESIZE_DIRS.map((dir) => (
              <button tabIndex={-1}
                key={dir}
                data-testid={`ann-resize-${dir}`}
                aria-label={`Resize comment ${dir}`}
                onPointerDown={(e) => h.startResize(e, a, dir)}
                onPointerMove={h.onResizePointerMove}
                onPointerUp={h.onResizePointerUp}
                onPointerCancel={h.onResizePointerUp}
                style={{ width: 'calc(12px * var(--lb-inv, 1))', height: 'calc(12px * var(--lb-inv, 1))' }}
                className={`pointer-events-auto absolute rounded-[2px] bg-white border border-black shadow ${RESIZE_HANDLE_POS[dir]}`}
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
      <div key={a.id} data-testid="ann-mark" data-ann-type="pencil" {...kb}
        className="absolute inset-0 pointer-events-none"
      >
        <PencilStroke points={a.points} selected={selected} />
        {/* Wide invisible hit stroke so the line is easy to
            grab, right-click and drag — the visible stroke
            itself is only a few px wide. */}
        <svg className="absolute inset-0 h-full w-full" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <polyline
            points={pencilPointsString(a.points)}
            fill="none" stroke="rgba(0,0,0,0)" strokeWidth="18"
            strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke"
            style={{ pointerEvents: 'stroke', cursor: 'move' }}
            onPointerDown={(e) => { if (annTool === 'select') h.onAnnPointerDown(e, a); }}
            onContextMenu={(e) => h.onAnnContextMenu(e, a)}
            onPointerMove={h.onAnnPointerMove}
            onPointerUp={h.onAnnPointerUp}
                      onPointerCancel={h.onAnnPointerCancel}
          />
        </svg>
        {/* Scan fix #14: top is null for an empty-points
            stroke — no × button (nothing to delete at). */}
        {top && deleteBtn('', { left: `${top[0]}%`, top: `${top[1]}%`, transform: 'translate(-50%, -50%)' })}
      </div>
    );
  }
  const style = ANN_ARROW_STYLE[a.type];
  if (!style) return null;
  const isUp = style.dir === 'up';
  return (
    <div key={a.id} data-testid="ann-mark" data-ann-type={a.type} {...kb}
      className={`absolute cursor-move touch-none ${selected ? 'outline outline-2 outline-white rounded-sm' : ''}`}
      style={{ left: `${a.x}%`, top: `${a.y}%`, width: 'calc(26px * var(--lb-inv, 1))', height: 'calc(34.6667px * var(--lb-inv, 1))', transform: isUp ? 'translate(-50%, 0)' : 'translate(-50%, -100%)', filter: 'drop-shadow(0 1px 3px rgba(0,0,0,0.7))' }}
      onPointerDown={(e) => { if (annTool === 'select') h.onAnnPointerDown(e, a); }}
      onContextMenu={(e) => h.onAnnContextMenu(e, a)}
      onPointerMove={h.onAnnPointerMove}
      onPointerUp={h.onAnnPointerUp}
                      onPointerCancel={h.onAnnPointerCancel}
    >
      <AnnArrow color={style.color} dir={style.dir} size={26} fill />
      {deleteBtn('right-0 top-0 translate-x-1/2 -translate-y-1/2')}
    </div>
  );

});

export default function ChartLightbox({ imgSrc, imgBlurred = false, annotations: rawAnnotations, onPersistAnnotations, onAnnotationsPreview, onClose, getOriginalUrl, downloadSuggestedName, showDownload = true, lenisRef }) {
  // MED 18 / LOW 37: never render/persist a malformed stored mark
  // (null, duplicate id, huge comment box, bad coords) — filter/clamp
  // once here so every handler below works on safe shapes, and the
  // first edit persists the cleaned array back.
  const baseAnnotations = useMemo(() => sanitizeAnnotations(rawAnnotations), [rawAnnotations]);
  // Round 24 C-M6: truncation warnings queued by a render-time
  // sanitize (here or the event grid) surface when the lightbox
  // opens, in context — not on some later detail-page load.
  useEffect(() => {
    const warnings = drainTruncationWarnings();
    if (warnings.length) alert(warnings.join('\n'));
  }, []);
  // Round 20 (C-M4): comment typing is a LOCAL draft. Each keystroke
  // used to persist through the parent, re-rendering the whole detail
  // page / event grid (chart, tags, notes, read-only marks) per
  // character. Now typing updates only this lightbox's draft overlay;
  // the parent persist is debounced (and flushed on blur/close/
  // unmount, and merged into any other persist, so no text is lost).
  const [annDrafts, setAnnDrafts] = useState({}); // id -> { text, h? }
  const annDraftsRef = useRef({});
  const annDraftTimerRef = useRef(null);
  const annotations = useMemo(() => {
    const ids = Object.keys(annDrafts);
    if (!ids.length) return baseAnnotations;
    return baseAnnotations.map((a) => {
      const d = annDrafts[a.id];
      return d ? { ...a, text: d.text, ...(d.h != null ? { h: d.h } : {}) } : a;
    });
  }, [baseAnnotations, annDrafts]);
  const annotationsRef = useRef(annotations);
  annotationsRef.current = annotations;
  // Drafts the parent has caught up with are dropped, so a later
  // external change to that comment is never masked by a stale draft.
  useEffect(() => {
    const drafts = annDraftsRef.current;
    const stale = Object.keys(drafts).filter((id) => {
      const base = baseAnnotations.find((a) => a.id === id);
      return !base || (base.text === drafts[id].text && (drafts[id].h == null || base.h === drafts[id].h));
    });
    if (stale.length) {
      const next = { ...drafts };
      for (const id of stale) delete next[id];
      annDraftsRef.current = next;
      setAnnDrafts(next);
    }
  }, [baseAnnotations]);
  const hLineRef = useRef(null);
  const vLineRef = useRef(null);
  const crosshairPosRef = useRef({ x: -10, y: -10 });
  const crosshairRafRef = useRef(0);
  const onCloseRef = useRef(onClose);
  useEffect(() => { onCloseRef.current = onClose; });

  // Round 14 pan/zoom (HIGH 7): the picture + annotation overlay live
  // in one "stage" sized to the fit rect; a gesture writes ONE
  // transform to that stage via ref, coalesced to animation frames.
  // No React state changes per pointer/wheel event (the old code
  // re-rendered the whole lightbox twice per event: setLbZoom/Pan,
  // then a ResizeObserver teardown + setPicRect), no layout reads
  // (container size is cached by the one ResizeObserver), and the
  // glass panels drop their backdrop blur while the chart moves
  // under them (.lb-panning). State commits once, at gesture end
  // (pointer up, or 160ms after the last wheel/pinch tick), which
  // syncs the zoom label / picRect the rest of the component reads.
  const [lbZoom, setLbZoom] = useState(1); // committed zoom (label)
  const [toolbarFocusTool, setToolbarFocusTool] = useState(null); // round 25 C-L3 roving tab stop
  const [, setLbPan] = useState({ x: 0, y: 0 }); // committed pan
  const [fitRect, setFitRect] = useState(null); // picture rect at zoom 1
  const lbImgRef = useRef(null);
  const lbContainerRef = useRef(null);
  const stageRef = useRef(null);
  const zoomLabelRef = useRef(null);
  const contSizeRef = useRef(null); // cached container size (no layout reads per move)
  const picRectRef = useRef(null); // live displayed rect, gesture-fresh
  const gestureRafRef = useRef(0);
  const commitTimerRef = useRef(null);
  const dialogTrapRef = useDialogTrap();
  const setLbContainer = useCallback((el) => { lbContainerRef.current = el; dialogTrapRef.current = el; }, [dialogTrapRef]);
  const lbPointers = useRef(new Map());
  const lbLastPinch = useRef(0);
  const lbLastPinchMid = useRef(null); // C-M1 pinch anchor
  const lbDragged = useRef(false);
  const lbDownAt = useRef(null); // round 12: cumulative pan distance
  const lbDownTargetRef = useRef(null); // round 24: pre-capture press target
  const lbCloseTimer = useRef(null); // round 12: click-close waits out a double-click
  const lbZoomRef = useRef(1);
  const lbPanRef = useRef({ x: 0, y: 0 });
  const annActionsRef = useRef({});

  const measureContainer = useCallback(() => {
    const cont = lbContainerRef.current;
    if (!cont) return null;
    // clientWidth/Height, not getBoundingClientRect: the open
    // animation scales the container, and a rect measured mid-
    // animation poisoned the cached size (1:1 zoom read 211%).
    contSizeRef.current = { width: cont.clientWidth, height: cont.clientHeight };
    return contSizeRef.current;
  }, []);

  // Clamp pan so the zoomed image can't be dragged off-screen.
  const clampLbPan = useCallback((pan, zoom) => {
    const img = lbImgRef.current;
    const size = contSizeRef.current ?? measureContainer();
    if (!img || !size || !img.naturalWidth) return pan;
    const fit = Math.min(size.width / img.naturalWidth, size.height / img.naturalHeight);
    const maxX = Math.max(0, (img.naturalWidth * fit * zoom - size.width) / 2);
    const maxY = Math.max(0, (img.naturalHeight * fit * zoom - size.height) / 2);
    return { x: Math.max(-maxX, Math.min(maxX, pan.x)), y: Math.max(-maxY, Math.min(maxY, pan.y)) };
  }, [measureContainer]);

  // Displayed picture rect (viewport px) from refs only — pure math,
  // safe to call per pointermove.
  const computePicRect = useCallback(() => {
    const img = lbImgRef.current;
    const size = contSizeRef.current ?? measureContainer();
    if (!img || !size || !img.naturalWidth) return null;
    const fit = Math.min(size.width / img.naturalWidth, size.height / img.naturalHeight);
    const w = img.naturalWidth * fit * lbZoomRef.current;
    const h = img.naturalHeight * fit * lbZoomRef.current;
    return {
      left: (size.width - w) / 2 + lbPanRef.current.x,
      top: (size.height - h) / 2 + lbPanRef.current.y,
      width: w, height: h,
    };
  }, [measureContainer]);

  const writeStage = useCallback((gesturing) => {
    const stage = stageRef.current;
    if (stage) {
      stage.style.transform = `translate(${lbPanRef.current.x}px, ${lbPanRef.current.y}px) scale(${lbZoomRef.current})`;
    }
    if (zoomLabelRef.current) zoomLabelRef.current.textContent = `${Math.round(lbZoomRef.current * 100)}%`;
    // Counter-scale for fixed-size marks (comment box, arrows, line
    // thickness, handles): the stage transform would otherwise grow
    // them with zoom; before round 14 they stayed constant px.
    lbContainerRef.current?.style.setProperty('--lb-inv', String(1 / lbZoomRef.current));
    lbContainerRef.current?.classList.toggle('lb-panning', !!gesturing);
  }, []);

  const commitLb = useCallback(() => {
    if (commitTimerRef.current) { clearTimeout(commitTimerRef.current); commitTimerRef.current = null; }
    if (gestureRafRef.current) { cancelAnimationFrame(gestureRafRef.current); gestureRafRef.current = 0; }
    writeStage(false);
    setLbZoom(lbZoomRef.current);
    setLbPan({ ...lbPanRef.current });
  }, [writeStage]);

  const applyLbZoom = useCallback((zoom, pan, min = 1, commit = false) => {
    const z = Math.max(min, Math.min(8, zoom));
    lbZoomRef.current = z;
    lbPanRef.current = clampLbPan(pan ?? lbPanRef.current, z);
    picRectRef.current = computePicRect();
    if (commit) { commitLb(); return; }
    // Gesture tick: one transform write per frame at most, blur off,
    // commit when the gesture goes idle.
    if (!gestureRafRef.current) {
      gestureRafRef.current = requestAnimationFrame(() => {
        gestureRafRef.current = 0;
        writeStage(true);
      });
    }
    if (commitTimerRef.current) clearTimeout(commitTimerRef.current);
    commitTimerRef.current = setTimeout(commitLb, 160);
  }, [clampLbPan, computePicRect, commitLb, writeStage]);

  // Round 20 (C-M1): zoom keeping the picture point under the
  // anchor fixed (cursor for wheel/double-click, pinch midpoint for
  // pinch, container centre for buttons/keyboard). The pan is
  // computed for the CLAMPED zoom, then clampLbPan still bounds it
  // (at the edges the anchor necessarily drifts a little).
  const applyAnchoredZoom = useCallback((zoom, anchorFrom, anchorTo = anchorFrom, commit = false) => {
    const img = lbImgRef.current;
    const size = contSizeRef.current ?? measureContainer();
    if (!img || !size || !img.naturalWidth || !anchorFrom) { applyLbZoom(zoom, undefined, 1, commit); return; }
    const fit = Math.min(size.width / img.naturalWidth, size.height / img.naturalHeight);
    const z = Math.max(1, Math.min(8, zoom));
    const pan = anchoredPan({
      containerW: size.width, containerH: size.height,
      fitW: img.naturalWidth * fit, fitH: img.naturalHeight * fit,
      zoom: lbZoomRef.current, pan: lbPanRef.current, newZoom: z,
      anchorFrom, anchorTo,
    });
    applyLbZoom(z, pan, 1, commit);
  }, [applyLbZoom, measureContainer]);
  const centreAnchor = useCallback(() => {
    const size = contSizeRef.current ?? measureContainer();
    return size ? { x: size.width / 2, y: size.height / 2 } : null;
  }, [measureContainer]);

  // Fit rect + cached container size: measured on mount, on image
  // load and on container resize ONLY — never per zoom frame (the
  // old effect depended on lbZoom/lbPan and rebuilt its
  // ResizeObserver every frame).
  const updateFit = useCallback(() => {
    const size = measureContainer();
    const img = lbImgRef.current;
    if (!size || !img?.naturalWidth) return;
    const fit = Math.min(size.width / img.naturalWidth, size.height / img.naturalHeight);
    const w = img.naturalWidth * fit;
    const h = img.naturalHeight * fit;
    setFitRect({ left: (size.width - w) / 2, top: (size.height - h) / 2, width: w, height: h });
    lbPanRef.current = clampLbPan(lbPanRef.current, lbZoomRef.current);
    picRectRef.current = computePicRect();
    writeStage(false);
  }, [measureContainer, clampLbPan, computePicRect, writeStage]);

  useEffect(() => {
    updateFit();
    const cont = lbContainerRef.current;
    const ro = cont && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateFit) : null;
    ro?.observe(cont);
    window.addEventListener('resize', updateFit);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', updateFit);
      if (commitTimerRef.current) clearTimeout(commitTimerRef.current);
      if (gestureRafRef.current) cancelAnimationFrame(gestureRafRef.current);
    };
  }, [updateFit, imgSrc]);

  const lbZoomToOneToOne = useCallback(() => {
    const img = lbImgRef.current;
    const size = contSizeRef.current ?? measureContainer();
    if (!img || !size || !img.naturalWidth) return;
    const fit = Math.min(size.width / img.naturalWidth, size.height / img.naturalHeight);
    // Scan fix #20: for a chart smaller than the viewport, fit > 1, so
    // 1/fit is below the usual zoom floor of 1 and the button used to
    // no-op. Pass it as the floor so 1:1 pixels are reachable.
    // Round 20 (C-M7): true 1:1 is one image pixel per DEVICE pixel —
    // at 125/150% Windows scaling the old CSS-px maths resampled the
    // chart and the label lied by the devicePixelRatio.
    const z = oneToOneZoom(fit, window.devicePixelRatio);
    applyLbZoom(z, { x: 0, y: 0 }, Math.min(1, z), true);
  }, [applyLbZoom, measureContainer]);

  const lbResetZoom = useCallback(() => applyLbZoom(1, { x: 0, y: 0 }, 1, true), [applyLbZoom]);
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
  // Round 24 C-M4: the close timer dies with this mount — backdrop
  // click, Escape, reopen inside 260ms used to let the OLD timer
  // close the NEW lightbox.
  useEffect(() => () => cancelLbClose(), [cancelLbClose]);

  // Wheel zoom (non-passive: the browser would otherwise scroll the page
  // behind the lightbox) and pinch zoom via pointer events.
  useEffect(() => {
    const cont = lbContainerRef.current;
    if (!cont) return;
    const onWheel = (e) => {
      // Round 27: wheel over a comment textarea / input scrolls
      // the text, not the chart; Ctrl/Cmd+wheel is the browser's
      // own zoom and must not compound with lightbox zoom.
      if (e.ctrlKey || e.metaKey) return;
      if (e.target?.closest?.('textarea, input, [contenteditable]')) return;
      e.preventDefault();
      // C-M1: zoom into the candle under the cursor.
      applyAnchoredZoom(lbZoomRef.current * Math.exp(-e.deltaY * 0.0015), { x: e.clientX, y: e.clientY });
    };
    cont.addEventListener('wheel', onWheel, { passive: false });
    return () => cont.removeEventListener('wheel', onWheel);
  }, [applyAnchoredZoom]);


  const onLbPointerDown = (e) => {
    lbDownTargetRef.current = e.target;
    // Round 24 C-M3: capture so a release outside the window still
    // delivers pointerup here instead of stranding the pointer
    // entry. Only for the pan surface itself — capturing a toolbar/
    // zoom button press retargets its click to the container,
    // which reads as a backdrop click and closes the lightbox.
    if (!e.target.closest?.('button, textarea, input, [data-testid="ann-mark"]')) {
      try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch { /* synthetic/inactive pointer */ }
    }
    lbPointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    lbDragged.current = false;
    lbDownAt.current = { x: e.clientX, y: e.clientY };
    if (lbPointers.current.size === 2) {
      const pts = [...lbPointers.current.values()];
      lbLastPinch.current = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      lbLastPinchMid.current = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
    }
  };
  const onLbPointerMove = (e) => {
    const prev = lbPointers.current.get(e.pointerId);
    if (!prev) return;
    // Round 24 C-M3: no buttons held = the release was missed
    // (outside the window); plain hover must not pan.
    if (e.pointerType === 'mouse' && !(e.buttons & 1)) {
      lbPointers.current.delete(e.pointerId);
      if (lbPointers.current.size < 2) { lbLastPinch.current = 0; lbLastPinchMid.current = null; }
      if (lbPointers.current.size === 0) commitLb();
      return;
    }
    lbPointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (lbPointers.current.size === 2) {
      const pts = [...lbPointers.current.values()];
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      const mid = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
      if (lbLastPinch.current > 0 && dist > 0) {
        // C-M1: anchor on the pinch midpoint (old -> new, so the
        // picture follows the fingers as they move, not just spread).
        applyAnchoredZoom(lbZoomRef.current * (dist / lbLastPinch.current), lbLastPinchMid.current ?? mid, mid);
      }
      lbLastPinch.current = dist;
      lbLastPinchMid.current = mid;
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
    if (lbPointers.current.size < 2) { lbLastPinch.current = 0; lbLastPinchMid.current = null; }
    if (lbPointers.current.size === 0) commitLb(); // gesture end: one state commit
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
      // Round 27: Ctrl/Cmd/Alt chords belong to the browser/OS
      // (Ctrl+0 / Ctrl+- browser zoom compounded with lightbox
      // zoom; Ctrl+Delete is word-delete in text fields).
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      // Delete / Backspace removes the selected mark (never while typing).
      if ((e.key === 'Delete' || e.key === 'Backspace') && ae?.tagName !== 'TEXTAREA' && ae?.tagName !== 'INPUT' && !ae?.isContentEditable) {
        annActionsRef.current.deleteSelected?.();
      }
      // Round 12 keyboard zoom (never while typing).
      if (ae?.tagName !== 'TEXTAREA' && ae?.tagName !== 'INPUT' && !ae?.isContentEditable) {
        if (e.key === '+' || e.key === '=') applyAnchoredZoom(lbZoomRef.current * 1.25, centreAnchor(), undefined, true);
        else if (e.key === '-' || e.key === '_') applyAnchoredZoom(lbZoomRef.current / 1.25, centreAnchor(), undefined, true);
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
  }, [lenisRef, applyAnchoredZoom, centreAnchor, lbResetZoom]);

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
  const [rovingAnnId, setRovingAnnId] = useState(null); // round 17 roving tab stop
  const kbMoveTimerRef = useRef(null);
  const kbMovePendingRef = useRef(null);
  const [clearArmed, setClearArmedState] = useState(false);
  const clearArmTimerRef = useRef(null);
  // Round 24 C-M4: disarming cancels the pending auto-disarm, so
  // arm -> disarm -> re-arm inside 3s is not cut short by the
  // first timer; unmount clears it too (no setState after unmount).
  const setClearArmed = useCallback((armed) => {
    if (clearArmTimerRef.current) { clearTimeout(clearArmTimerRef.current); clearArmTimerRef.current = null; }
    setClearArmedState(armed);
    if (armed) clearArmTimerRef.current = setTimeout(() => { clearArmTimerRef.current = null; setClearArmedState(false); }, 3000);
  }, []);
  useEffect(() => () => { if (clearArmTimerRef.current) clearTimeout(clearArmTimerRef.current); }, []);
  const annDragRef = useRef(null);
  // The stroke currently being drawn with the pencil (live preview).
  // Round 14: preview writes the polyline points attribute directly
  // (incrementally appended string) — no state, no re-render, no
  // re-joining the whole stroke per frame.
  const [pencilDrawing, setPencilDrawing] = useState(false);
  const pencilDrawRef = useRef(null);
  const draftLineRefs = useRef([]);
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

  useEffect(() => () => {
    if (kbMoveTimerRef.current) clearTimeout(kbMoveTimerRef.current);
    if (kbMovePendingRef.current) {
      const next = kbMovePendingRef.current;
      kbMovePendingRef.current = null;
      onPersistAnnotations(next);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Marks persist through the parent (detail page: per week+day;
  // event grid: inside the cell). Awaited by the parent — a mark
  // placed then a reload in the same instant must not lose it.
  // C-M4: any non-typing persist carries the draft text with it
  // (handlers build `next` from the draft-merged annotations) and
  // cancels the pending typing persist. The draft itself is dropped
  // by the catch-up effect once the parent state lands.
  const persistAnnotations = useCallback((next) => {
    if (annDraftTimerRef.current) { clearTimeout(annDraftTimerRef.current); annDraftTimerRef.current = null; }
    return onPersistAnnotations(next);
  }, [onPersistAnnotations]);
  const flushAnnText = useCallback(() => {
    if (annDraftTimerRef.current) { clearTimeout(annDraftTimerRef.current); annDraftTimerRef.current = null; }
    if (Object.keys(annDraftsRef.current).length) onPersistAnnotations(annotationsRef.current);
  }, [onPersistAnnotations]);
  // Close/unmount mid-typing must not lose the draft.
  useEffect(() => () => {
    if (annDraftTimerRef.current) clearTimeout(annDraftTimerRef.current);
    if (Object.keys(annDraftsRef.current).length) onPersistAnnotations(annotationsRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
    if (!showDownload || !picRectRef.current || downloadingRef.current) return;
    downloadingRef.current = true;
    setDownloading(true);
    const suggestedName = sanitizeDownloadName(downloadSuggestedName);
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
      return exportChartPng(img, annotations, picRectRef.current.width / lbZoomRef.current);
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
        trackDownload(blobUrl, suggestedName); // round 16: revoke on download-done (60s fallback)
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
  }, [showDownload, annotations, getOriginalUrl, downloadSuggestedName]);

  const pointToPct = useCallback((clientX, clientY) => {
    // Live rect from refs: correct mid-gesture, no layout read.
    const r = computePicRect() ?? picRectRef.current;
    if (!r || r.width <= 0 || r.height <= 0) return null;
    return {
      x: Math.max(0, Math.min(100, ((clientX - r.left) / r.width) * 100)),
      y: Math.max(0, Math.min(100, ((clientY - r.top) / r.height) * 100)),
    };
  }, [computePicRect]);

  const placeAnnotation = useCallback((e) => {
    if (annTool === 'pencil') return; // the pencil draws via its own pointer handlers
    const p = pointToPct(e.clientX, e.clientY);
    if (!p) return;
    justPlacedRef.current = Date.now();
    const nid = `ann_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    if (annTool === 'line') {
      persistAnnotations([...annotations, { id: nid, type: 'line', x: 50, y: p.y }]);
    } else if (annTool === 'comment') {
      // Round 25 C-L1: clamp by the box's screen size against the
      // fit rect (was a flat 86%, overflowing narrow/portrait fits).
      const r = picRectRef.current;
      const zoom = lbZoomRef.current || 1;
      const maxX = r?.width ? Math.max(0, 100 - (180 / (r.width / zoom)) * 100) : 86;
      const maxY = r?.height ? Math.max(0, 100 - (72 / (r.height / zoom)) * 100) : 86;
      persistAnnotations([...annotations, { id: nid, type: 'comment', x: Math.min(p.x, maxX), y: Math.min(p.y, maxY), text: '' }]);
      setSelectedAnnId(nid);
      setFocusAnnId(nid);
    } else {
      // Round 25 C-L1: arrows at x/y=100 hung half off the picture.
      const clampPct = (v) => Math.max(2, Math.min(98, v));
      persistAnnotations([...annotations, { id: nid, type: annTool, x: clampPct(p.x), y: clampPct(p.y) }]);
    }
    // One-shot tools: placing once deselects, so the next click does
    // nothing until the tool is picked again (comment already disarmed
    // here too, so the cursor can go straight into typing).
    setAnnTool('select');
    setClearArmed(false);
  }, [annTool, annotations, persistAnnotations, pointToPct, setClearArmed]);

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
    if (Math.hypot(p.x - d.x1, p.y - d.y1) < 1.5 / (lbZoomRef.current || 1)) return; // round 25 C-L2
    trendDraftRef.current = null;
    setTrendDraft(null);
    justPlacedRef.current = Date.now();
    const nid = `ann_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    persistAnnotations([...annotations, { id: nid, type: 'trendline', x1: d.x1, y1: d.y1, x2: p.x, y2: p.y }]);
    setAnnTool('select');
    setClearArmed(false);
  }, [annotations, persistAnnotations, pointToPct, setClearArmed]);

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
    if (!d || d.pointerId !== e.pointerId || !picRectRef.current) return;
    if (e.pointerType === 'mouse' && !(e.buttons & 1)) { trendEndRef.current = null; return; }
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
    pencilDrawRef.current = { id: nid, pointerId: e.pointerId, points: [[p.x, p.y]], str: `${p.x},${p.y}` };
    setPencilDrawing(true);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const movePencilDraw = (e) => {
    // Round 25 C-L2: replay coalesced pointer samples so fast
    // strokes keep their shape instead of going angular.
    const coalesced = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : null;
    if (coalesced && coalesced.length > 1) {
      for (const ce of coalesced) movePencilDraw(ce);
      return;
    }
    const d = pencilDrawRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    // Round 24 C-M6: stop at the cap WHILE drawing — the stroke
    // used to grow unbounded and be silently cut on persist.
    if (d.points.length >= MAX_PENCIL_POINTS) return;
    if (e.pointerType === 'mouse' && !(e.buttons & 1)) { endPencilDraw(e); return; }
    const p = pointToPct(e.clientX, e.clientY);
    if (!p) return;
    const last = d.points[d.points.length - 1];
    if (last && Math.hypot(p.x - last[0], p.y - last[1]) < 0.15 / (lbZoomRef.current || 1)) return; // round 25 C-L2 zoom-aware
    d.points.push([p.x, p.y]);
    d.str += ` ${p.x},${p.y}`;
    schedulePreview(() => {
      const cur = pencilDrawRef.current;
      if (!cur) return;
      for (const el of draftLineRefs.current) el?.setAttribute('points', cur.str);
    });
  };
  const endPencilDraw = (e) => {
    const d = pencilDrawRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    pencilDrawRef.current = null;
    cancelPreview();
    // A tap with no drag is a dot, not an empty stroke.
    const pts = d.points.length < 2 ? [d.points[0], d.points[0]] : d.points;
    setPencilDrawing(false);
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
        setPencilDrawing(false);
        return true;
      },
      deleteSelected: () => { deleteSelectedAnn(); },
      reset: () => { setAnnTool('select'); setSelectedAnnId(null); setAnnMenuId(null); setClearArmed(false); pencilDrawRef.current = null; setPencilDrawing(false); },
    };
  }, [annTool, selectedAnnId, deleteSelectedAnn, setClearArmed]);

  // Drag a mark in select mode (lines move vertically only).
  // Round 14: the preview is a CSS transform on the mark element —
  // the old code rebuilt the whole marks array per frame (a 20k-point
  // pencil remapped + re-sanitised in the parent, twice) and
  // re-rendered the lightbox + detail page behind it. The clamped
  // delta is computed per move (pure math); the new marks array is
  // built ONCE, on release.
  const annDragRafRef = useRef(0);
  const pencilBounds = (points) => {
    let minX = 100, maxX = 0, minY = 100, maxY = 0;
    for (const [x, y] of points ?? []) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    return { minX, maxX, minY, maxY };
  };
  const beginAnnDrag = (e, ann, extra = {}) => {
    const el = e.currentTarget?.closest?.('[data-testid="ann-mark"]') ?? e.currentTarget;
    annDragRef.current = {
      id: ann.id, pointerId: e.pointerId,
      startX: e.clientX, startY: e.clientY,
      origX: ann.x, origY: ann.y, origPoints: ann.points ?? null,
      bounds: ann.type === 'pencil' ? pencilBounds(ann.points) : null,
      el, origTransform: el?.style?.transform ?? '',
      moved: false, dxPct: 0, dyPct: 0, ...extra,
    };
    // Promote the mark to its own layer for the drag: transforming a
    // 20k-point SVG without one repaints the stroke every frame.
    if (el) el.style.willChange = 'transform';
    lbContainerRef.current?.classList.add('lb-panning');
    return annDragRef.current;
  };
  const onAnnPointerDown = (e, ann) => {
    if (annTool !== 'select' || e.button !== 0) return;
    e.stopPropagation();
    setSelectedAnnId(ann.id);
    setAnnMenuId(null);
    setClearArmed(false);
    beginAnnDrag(e, ann);
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onAnnPointerMove = (e) => {
    const d = annDragRef.current;
    const rect = picRectRef.current;
    if (!d || d.pointerId !== e.pointerId || !rect) return;
    // Round 24 C-M3: missed release — hover must not drag the mark.
    if (e.pointerType === 'mouse' && !(e.buttons & 1)) { finishAnnDrag(false); return; }
    const rawDx = ((e.clientX - d.startX) / rect.width) * 100;
    const rawDy = ((e.clientY - d.startY) / rect.height) * 100;
    if (Math.abs(e.clientX - d.startX) + Math.abs(e.clientY - d.startY) > 2) d.moved = true;
    const ann = annotations.find((a) => a.id === d.id);
    if (!ann) return;
    // Same clamping the stored coords always had, applied to the
    // delta so the preview and the persisted mark agree exactly.
    let dx = rawDx;
    let dy = rawDy;
    if (ann.type === 'line') {
      dx = 0;
      dy = Math.max(0, Math.min(100, d.origY + rawDy)) - d.origY;
    } else if (ann.type === 'trendline') {
      const ox1 = d.origX1 ?? ann.x1, oy1 = d.origY1 ?? ann.y1, ox2 = d.origX2 ?? ann.x2, oy2 = d.origY2 ?? ann.y2;
      dx = Math.max(-Math.min(ox1, ox2), Math.min(rawDx, 100 - Math.max(ox1, ox2)));
      dy = Math.max(-Math.min(oy1, oy2), Math.min(rawDy, 100 - Math.max(oy1, oy2)));
    } else if (ann.type === 'pencil' && d.bounds) {
      dx = Math.max(-d.bounds.minX, Math.min(rawDx, 100 - d.bounds.maxX));
      dy = Math.max(-d.bounds.minY, Math.min(rawDy, 100 - d.bounds.maxY));
    } else {
      dx = Math.max(0, Math.min(100, d.origX + rawDx)) - d.origX;
      dy = Math.max(0, Math.min(100, d.origY + rawDy)) - d.origY;
    }
    d.dxPct = dx;
    d.dyPct = dy;
    if (!annDragRafRef.current) {
      annDragRafRef.current = requestAnimationFrame(() => {
        annDragRafRef.current = 0;
        const cur = annDragRef.current;
        const r = picRectRef.current;
        if (!cur?.el || !r) return;
        // Overlay-local px: the stage transform scales them by zoom.
        const px = (cur.dxPct / 100) * (r.width / lbZoomRef.current);
        const py = (cur.dyPct / 100) * (r.height / lbZoomRef.current);
        cur.el.style.transform = `${cur.origTransform} translate(${px}px, ${py}px)`;
      });
    }
  };
  const finishAnnDrag = (persist) => {
    const d = annDragRef.current;
    if (!d) return;
    annDragRef.current = null;
    if (annDragRafRef.current) { cancelAnimationFrame(annDragRafRef.current); annDragRafRef.current = 0; }
    if (d.el) { d.el.style.transform = d.origTransform; d.el.style.willChange = ''; }
    lbContainerRef.current?.classList.remove('lb-panning');
    if (!persist || !d.moved) return;
    const clamp01 = (v) => Math.max(0, Math.min(100, v));
    const next = annotations.map((a) => {
      if (a.id !== d.id) return a;
      if (a.type === 'line') return { ...a, y: clamp01(d.origY + d.dyPct) };
      if (a.type === 'trendline') {
        const ox1 = d.origX1 ?? a.x1, oy1 = d.origY1 ?? a.y1, ox2 = d.origX2 ?? a.x2, oy2 = d.origY2 ?? a.y2;
        return { ...a, x1: ox1 + d.dxPct, y1: oy1 + d.dyPct, x2: ox2 + d.dxPct, y2: oy2 + d.dyPct };
      }
      if (a.type === 'pencil' && d.origPoints) {
        return { ...a, points: d.origPoints.map(([px, py]) => [clamp01(px + d.dxPct), clamp01(py + d.dyPct)]) };
      }
      return { ...a, x: clamp01(d.origX + d.dxPct), y: clamp01(d.origY + d.dyPct) };
    });
    persistAnnotations(next);
  };
  const onAnnPointerUp = (e) => {
    const d = annDragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    finishAnnDrag(true);
  };
  const onAnnPointerCancel = (e) => {
    const d = annDragRef.current;
    if (!d || d.pointerId !== e.pointerId) return;
    finishAnnDrag(false);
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
        taEl.style.height = `${Math.min(need, 200 / lbZoomRef.current)}px`;
      } else if (need * lbZoomRef.current > ann.h) {
        // Stored h is displayed px (counter-scaled render); scrollHeight
        // is overlay-local, so convert before comparing/storing.
        const topPx = (ann.y / 100) * (picRectRef.current?.height ?? 0);
        const maxH = picRectRef.current ? Math.max(84, picRectRef.current.height - topPx) : 400;
        nextH = Math.max(84, Math.min(need * lbZoomRef.current, maxH));
        taEl.style.height = '';
      } else {
        taEl.style.height = '';
      }
    }
    // C-M4: draft locally, persist debounced — the parent page /
    // event grid does not re-render per keystroke.
    const nextDrafts = { ...annDraftsRef.current, [id]: { text, ...(nextH != null ? { h: nextH } : (annDraftsRef.current[id]?.h != null ? { h: annDraftsRef.current[id].h } : {})) } };
    annDraftsRef.current = nextDrafts;
    setAnnDrafts(nextDrafts);
    if (annDraftTimerRef.current) clearTimeout(annDraftTimerRef.current);
    annDraftTimerRef.current = setTimeout(() => {
      annDraftTimerRef.current = null;
      onPersistAnnotations(annotationsRef.current);
    }, 400);
  }, [annotations, onPersistAnnotations]);

  // Grow a comment box to fit its text (up to 200px, then it scrolls).
  const autoGrowComment = (el) => {
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200 / lbZoomRef.current)}px`;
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
    const origH = ann.h ?? ((boxEl?.offsetHeight ?? 120) * lbZoomRef.current);
    resizeDragRef.current = {
      id: ann.id, pointerId: e.pointerId, dir,
      startX: e.clientX, startY: e.clientY,
      origX: ann.x, origY: ann.y, origW, origH, latest: null,
    };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onResizePointerMove = (e) => {
    const d = resizeDragRef.current;
    // Round 24 C-M1: stored w/h are SCREEN px (the box renders
    // calc(w px * --lb-inv) inside the zoom-scaled stage), so the
    // pointer delta is used raw and the picture bounds are the
    // displayed (zoomed) rect. Dividing by zoom made the dragged
    // edge lag the cursor at any zoom != 1.
    const picRect = picRectRef.current
      ? { width: picRectRef.current.width, height: picRectRef.current.height }
      : null;
    if (!d || d.pointerId !== e.pointerId || !picRect) return;
    if (e.pointerType === 'mouse' && !(e.buttons & 1)) { resizeDragRef.current = null; return; }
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


  // Double-click-then-drag arming for trend lines / comment boxes
  // (Chromium reports pointerdown detail as 0, so the count is read
  // from mousedown): the second press arms a move that only starts
  // once the pointer actually moves.
  const trendMouseDown = (e, a) => {
    e.stopPropagation();
    if (annTool !== 'select' || e.button !== 0) return;
    if (e.detail === 2) {
      trendMoveRef.current = { id: a.id, startX: e.clientX, startY: e.clientY, origX1: a.x1, origY1: a.y1, origX2: a.x2, origY2: a.y2 };
    }
  };
  const trendPointerMove = (e, a) => {
    if (trendEndRef.current) return;
    const m = trendMoveRef.current;
    if (m && m.id === a.id && (e.buttons & 1)) {
      if (Math.hypot(e.clientX - m.startX, e.clientY - m.startY) > 7) {
        trendMoveRef.current = null;
        beginAnnDrag(e, a, { startX: m.startX, startY: m.startY, origX1: m.origX1, origY1: m.origY1, origX2: m.origX2, origY2: m.origY2, moved: true });
        e.currentTarget.setPointerCapture?.(e.pointerId);
        onAnnPointerMove(e);
      }
      return;
    }
    onAnnPointerMove(e);
  };
  const trendPointerUp = (e) => { trendMoveRef.current = null; onAnnPointerUp(e); };
  const trendPointerCancel = (e) => { trendMoveRef.current = null; onAnnPointerCancel(e); };
  const commentMouseDown = (e, a) => {
    e.stopPropagation();
    if (annTool !== 'select' || e.button !== 0) return;
    if (e.detail === 2) {
      dblDragRef.current = { id: a.id, startX: e.clientX, startY: e.clientY, origX: a.x, origY: a.y };
    }
  };
  const commentPointerMove = (e, a) => {
    const d = dblDragRef.current;
    if (d && d.id === a.id && (e.buttons & 1)) {
      if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) > 7) {
        dblDragRef.current = null;
        beginAnnDrag(e, a, { startX: d.startX, startY: d.startY, origX: d.origX, origY: d.origY, moved: true });
        e.currentTarget.setPointerCapture?.(e.pointerId);
        onAnnPointerMove(e);
      }
      return;
    }
    onAnnPointerMove(e);
  };
  const commentPointerUp = (e) => { dblDragRef.current = null; onAnnPointerUp(e); };
  const commentPointerCancel = (e) => { dblDragRef.current = null; onAnnPointerCancel(e); };
  const commentPointerDown = (e, a) => {
    // Bug 8: swallow only in select mode; with a draw tool armed let
    // it bubble to the overlay so the mark is placed / stroke starts.
    if (annTool === 'select') {
      e.stopPropagation();
      if (e.button === 0 && !e.target.closest('textarea')) onAnnPointerDown(e, a);
    }
  };
  const trendBodyPointerDown = (e, a) => {
    if (annTool !== 'select') return;
    e.stopPropagation();
    setSelectedAnnId(a.id);
    setAnnMenuId(null);
    setClearArmed(false);
    // Capture so the double-click-drag's moves keep reaching this
    // mark's container after the pointer leaves the thin line.
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };

  /* Round 17 keyboard marks: focus selects; arrows move (Shift =
     fine 0.1%, Alt = trendline second end / comment resize);
     PageDown/PageUp and [ ] cycle; Enter edits a comment; Delete
     removes and focus lands on the neighbouring mark. Moves
     preview immediately and persist after 300ms idle (key repeat
     must not write storage per press; unmount flushes). */
  const focusMarkEl = (id) => {
    requestAnimationFrame(() => {
      lbContainerRef.current
        ?.querySelector(`[data-testid="ann-mark"][data-ann-id="${CSS.escape(String(id))}"]`)
        ?.focus();
    });
  };
  const markFocus = (a) => {
    setRovingAnnId(a.id);
    setSelectedAnnId(a.id);
    setClearArmed(false);
  };
  const markKeyDown = (e, a) => {
    if (e.target !== e.currentTarget) return; // typing in comment
    const idx = annotations.findIndex((m) => m.id === a.id);
    const cycle = (dir) => {
      const next = annotations[(idx + dir + annotations.length) % annotations.length];
      if (next) { setRovingAnnId(next.id); setSelectedAnnId(next.id); focusMarkEl(next.id); }
    };
    if (e.key === 'PageDown' || e.key === ']') { e.preventDefault(); e.stopPropagation(); cycle(1); return; }
    if (e.key === 'PageUp' || e.key === '[') { e.preventDefault(); e.stopPropagation(); cycle(-1); return; }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault(); e.stopPropagation();
      setSelectedAnnId(a.id);
      if (a.type === 'comment') e.currentTarget.querySelector('textarea')?.focus();
      return;
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault(); e.stopPropagation();
      const neighbour = annotations[idx + 1] ?? annotations[idx - 1] ?? null;
      deleteAnn(a.id);
      if (neighbour) { setRovingAnnId(neighbour.id); setSelectedAnnId(neighbour.id); focusMarkEl(neighbour.id); }
      else lbContainerRef.current?.querySelector('[data-testid="lightbox-close-btn"]')?.focus();
      return;
    }
    if (!e.key.startsWith('Arrow')) return;
    e.preventDefault(); e.stopPropagation();
    const step = e.shiftKey ? 0.1 : 1;
    const dx = e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0;
    const dy = e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0;
    const base = kbMovePendingRef.current ?? annotations;
    const next = base.map((m) => (m.id === a.id
      ? moveMark(m, dx, dy, { alt: e.altKey, altPx: e.shiftKey ? 1 : 10 })
      : m));
    kbMovePendingRef.current = next;
    onAnnotationsPreview?.(next);
    if (kbMoveTimerRef.current) clearTimeout(kbMoveTimerRef.current);
    kbMoveTimerRef.current = setTimeout(() => {
      kbMoveTimerRef.current = null;
      const pending = kbMovePendingRef.current;
      kbMovePendingRef.current = null;
      if (pending) persistAnnotations(pending);
    }, 300);
  };

  // Round 14 per-mark memo: one stable handler bundle for every mark.
  // The delegates read the latest closures from a ref, so a mark
  // re-renders only when ITS mark/selection/menu/tool/focus changes —
  // not on every preview frame or pan commit.
  const markHandlersRef = useRef({});
  markHandlersRef.current = {
    onAnnPointerDown, onAnnPointerMove, onAnnPointerUp, onAnnPointerCancel,
    onAnnContextMenu, deleteAnn, startTrendEndDrag, onTrendEndPointerMove,
    onTrendEndPointerUp, trendMouseDown, trendPointerMove, trendPointerUp,
    trendPointerCancel, trendBodyPointerDown, commentMouseDown,
    commentPointerMove, commentPointerUp, commentPointerCancel,
    commentPointerDown, placeCursorInComment, updateAnnText, flushAnnText,
    autoGrowComment, startResize, onResizePointerMove, onResizePointerUp,
    clearFocus: () => setFocusAnnId(null),
    markFocus, markKeyDown,
  };
  const markHandlers = useMemo(() => {
    const o = {};
    for (const k of Object.keys(markHandlersRef.current)) {
      o[k] = (...args) => markHandlersRef.current[k]?.(...args);
    }
    return o;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // One toolbar button: icon only, no text. Active tool inverts to white.
  const annToolBtn = (tool, label, content) => (
    <button
      key={tool} tabIndex={(toolbarFocusTool ?? annTool) === tool ? 0 : -1}
      onFocus={() => setToolbarFocusTool(tool)}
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
          onClick={(e) => {
            if (e.target !== e.currentTarget || lbDragged.current) return;
            if (lbDownTargetRef.current === e.currentTarget) { scheduleLbClose(); return; }
            // Round 25: pointer capture retargets the overlay's
            // click to this container, so the overlay onClick
            // (empty-chart close / menu dismiss) never fired —
            // annotations empty-click test. Handle it here with
            // the same guards.
            if (lbDownTargetRef.current?.dataset?.testid === 'ann-overlay'
              && annTool === 'select' && Date.now() - justPlacedRef.current > 300) {
              setAnnMenuId(null);
              if (annotations.length === 0) scheduleLbClose();
            }
          }}
          onMouseMove={(e) => {
            // Round 14 crosshair: transform only, coalesced to one
            // write per frame (was top/left layout writes per event
            // on full-viewport mix-blend lines).
            crosshairPosRef.current = { x: e.clientX, y: e.clientY };
            if (!crosshairRafRef.current) {
              crosshairRafRef.current = requestAnimationFrame(() => {
                crosshairRafRef.current = 0;
                const pos = crosshairPosRef.current;
                if (hLineRef.current) hLineRef.current.style.transform = `translate3d(0, ${pos.y}px, 0)`;
                if (vLineRef.current) vLineRef.current.style.transform = `translate3d(${pos.x}px, 0, 0)`;
              });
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
            if (lbZoomRef.current > 1) lbResetZoom(); else applyAnchoredZoom(2, { x: e.clientX, y: e.clientY }, undefined, true);
          }}
        >
          {/* Crosshair Lines */}
          <div ref={hLineRef} className="lb-crosshair pointer-events-none fixed left-0 right-0 top-0 border-t border-dashed border-white/70 z-40 mix-blend-difference" style={{ transform: 'translate3d(0, -10px, 0)' }} />
          <div ref={vLineRef} className="lb-crosshair pointer-events-none fixed top-0 bottom-0 left-0 border-l border-dashed border-white/70 z-40 mix-blend-difference" style={{ transform: 'translate3d(-10px, 0, 0)' }} />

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
              <span aria-hidden="true" className="material-symbols-outlined">download</span>
            </button>
          )}

          <button
            data-initial-focus
            onClick={onClose} aria-label="Close fullscreen chart" data-testid="lightbox-close-btn"
            className="lb-glass-btn absolute top-4 right-4 flex items-center justify-center w-10 h-10 rounded-full transition-colors z-[60] cursor-default"
          >
            <span aria-hidden="true" className="material-symbols-outlined">close</span>
          </button>

          {/* ── Annotation toolbar — icons only, floating on top of the zoomed chart ── */}
          {fitRect && (
            <div
              role="toolbar" aria-label="Annotation tools"
              data-testid="ann-toolbar"
              className="lb-glass-panel absolute top-[6px] left-1/2 -translate-x-1/2 z-[70] flex flex-row items-center gap-1 rounded-full p-1.5"
              onClick={(e) => e.stopPropagation()}
              onPointerDown={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                // Round 17 toolbar roving: one Tab stop (the active
                // tool), Left/Right walk the tools.
                if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
                const btns = [...e.currentTarget.querySelectorAll('button:not([disabled])')];
                const i = btns.indexOf(document.activeElement);
                if (i < 0) return;
                e.preventDefault();
                btns[(i + (e.key === 'ArrowRight' ? 1 : -1) + btns.length) % btns.length]?.focus();
              }}
            >
              {annToolBtn('select', 'Select / move', <span aria-hidden="true" className="material-symbols-outlined text-[20px]">near_me</span>)}
              {annToolBtn('line', 'Horizontal line', <span aria-hidden="true" className="material-symbols-outlined text-[20px]">horizontal_rule</span>)}
              {annToolBtn('trendline', 'Trend line — click twice to draw', <AnnTrendline size={20} />)}
              {annToolBtn('pencil', 'Pencil — draw freehand', <AnnPencil size={20} />)}
              <div className="h-6 border-l border-outline-variant/50" />
              {annToolBtn('arrow-green-up', 'Green up arrow — entry', <AnnArrow color="#22c55e" dir="up" size={20} />)}
              {annToolBtn('arrow-green-down', 'Green down arrow — entry', <AnnArrow color="#22c55e" dir="down" size={20} />)}
              {annToolBtn('arrow-red-up', 'Red up arrow — exit', <AnnArrow color="#ef4444" dir="up" size={20} />)}
              {annToolBtn('arrow-red-down', 'Red down arrow — exit', <AnnArrow color="#ef4444" dir="down" size={20} />)}
              {annToolBtn('arrow-yellow', 'Yellow marker arrow', <AnnArrow color="#eab308" dir="down" size={20} />)}
              {annToolBtn('comment', 'Comment box', <span aria-hidden="true" className="material-symbols-outlined text-[20px]">add_comment</span>)}
              <div className="h-6 border-l border-outline-variant/50" />
              <button tabIndex={-1} data-testid="ann-delete" title="Delete selected mark" aria-label="Delete selected mark" disabled={!selectedAnnId} onClick={(e) => { e.stopPropagation(); const bar = e.currentTarget.closest('[data-testid="ann-toolbar"]'); deleteSelectedAnn(); bar?.querySelector('[data-testid="ann-tool-select"]')?.focus(); }} className="lb-float-btn w-9 h-9 rounded-full flex items-center justify-center disabled:opacity-30 transition-colors">
                <span aria-hidden="true" className="material-symbols-outlined text-[20px]">delete</span>
              </button>
              <button tabIndex={-1} data-testid="ann-clear" aria-pressed={clearArmed} title={clearArmed ? 'Tap again to clear all marks' : 'Clear all marks'} aria-label="Clear all marks" disabled={annotations.length === 0} onClick={(e) => { e.stopPropagation(); if (clearArmed) { annDragRef.current = null; resizeDragRef.current = null; trendEndRef.current = null; persistAnnotations([]); setSelectedAnnId(null); setAnnMenuId(null); setClearArmed(false); e.currentTarget.closest('[data-testid="ann-toolbar"]')?.querySelector('[data-testid="ann-tool-select"]')?.focus(); } else { setClearArmed(true); } }} className={`lb-float-btn w-9 h-9 rounded-full flex items-center justify-center transition-colors disabled:opacity-30 ${clearArmed ? 'lb-glass-armed' : ''}`}>
                <span aria-hidden="true" className="material-symbols-outlined text-[20px]">delete_sweep</span>
              </button>
            </div>
          )}
          {/* Round 14 stage: picture + overlay in one box sized to
              the fit rect; pan/zoom is ONE transform on this stage
              (written via ref, see applyLbZoom) so marks stay glued
              to the chart with no re-render and no re-layout. The
              transform is deliberately NOT in the style prop — React
              must never overwrite the gesture-written value. Before
              the image decodes the stage fills the viewport and the
              image object-contains as before. */}
          <div
            ref={stageRef}
            data-testid="lightbox-stage"
            className="absolute z-30"
            style={fitRect
              ? { left: fitRect.left, top: fitRect.top, width: fitRect.width, height: fitRect.height, transformOrigin: 'center center', willChange: lbZoom > 1 ? 'transform' : 'auto' }
              : { inset: 0, transformOrigin: 'center center' }}
          >
          <img
            ref={lbImgRef}
            src={imgSrc}
            alt={`Chart fullscreen${annotations.length ? `, ${annotations.length} mark${annotations.length === 1 ? '' : 's'}` : ''}`}
            data-testid="chart-lightbox-image"
            decoding="async"
            fetchPriority="high"
            draggable={false}
            onClick={(e) => e.stopPropagation()}
            onLoad={updateFit}
            className={`pointer-events-none h-full w-full object-contain transition-opacity duration-200 ${imgBlurred ? 'opacity-60 blur-[2px]' : 'opacity-100'}`}
          />
          {/* ── Annotation overlay — sized to the displayed picture so % coords track pan/zoom ── */}
          {fitRect && (
            <div
              role="group" aria-label={annotations.length ? `Annotation marks, ${annotations.length}. Tab to a mark, arrow keys move it` : 'Annotation overlay'}
              data-testid="ann-overlay"
              className="absolute inset-0 z-40"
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
              {(() => { const rovingId = (rovingAnnId && annotations.some((m) => m.id === rovingAnnId) ? rovingAnnId : annotations[0]?.id); return annotations.map((a, i) => (
                <AnnMark
                  key={a.id}
                  a={a}
                  selected={a.id === selectedAnnId}
                  menuOpen={annMenuId === a.id}
                  annTool={annTool}
                  focus={focusAnnId === a.id}
                  tabIndex={rovingId === a.id ? 0 : -1}
                  label={markLabel(a, i, annotations.length)}
                  h={markHandlers}
                />
              )); })()}
              {/* The stroke being drawn right now (live preview). */}
              {pencilDrawing && (
                <svg className="pointer-events-none absolute inset-0 h-full w-full" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                  <polyline ref={(el) => { draftLineRefs.current[0] = el; if (el && pencilDrawRef.current) el.setAttribute('points', pencilDrawRef.current.str); }} fill="none" stroke="#ffffff" strokeWidth="8" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
                  <polyline ref={(el) => { draftLineRefs.current[1] = el; if (el && pencilDrawRef.current) el.setAttribute('points', pencilDrawRef.current.str); }} fill="none" stroke="#000000" strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
                </svg>
              )}
              {/* The trend line being drawn right now: a dashed preview
                  from the pinned first point to the cursor, with a dot
                  on the pinned point. */}
              {trendDraft && (
                <>
                  <svg data-testid="ann-trendline-draft" className="pointer-events-none absolute inset-0 h-full w-full" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                    <line x1={trendDraft.x1} y1={trendDraft.y1} x2={trendDraft.x2} y2={trendDraft.y2} fill="none" stroke="#2962ff" strokeWidth="2.5" strokeDasharray="6 4" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
                  </svg>
                  <div className="pointer-events-none absolute rounded-full bg-white border-[#2962ff]" style={{ left: `${trendDraft.x1}%`, top: `${trendDraft.y1}%`, transform: 'translate(-50%, -50%)', width: 'calc(12px * var(--lb-inv, 1))', height: 'calc(12px * var(--lb-inv, 1))', borderWidth: 'calc(2px * var(--lb-inv, 1))' }} />
                </>
              )}
            </div>
          )}
          </div>
          {/* Zoom controls */}
          <div className="lb-glass-panel absolute bottom-4 left-1/2 -translate-x-1/2 z-[60] flex items-center gap-1 rounded-full px-2 py-1" data-testid="lightbox-zoom-controls">
            <button onClick={(e) => { e.stopPropagation(); applyAnchoredZoom(lbZoomRef.current / 1.25, centreAnchor(), undefined, true); }} data-testid="lightbox-zoom-out" aria-label="Zoom out" className="lb-glass-btn w-8 h-8 rounded-full flex items-center justify-center"><span aria-hidden="true" className="material-symbols-outlined text-[18px]">zoom_out</span></button>
            <button onClick={(e) => { e.stopPropagation(); lbResetZoom(); }} data-testid="lightbox-zoom-fit" aria-label="Fit to screen" className="lb-glass-btn px-2 h-8 rounded-full text-[12px] font-label-md"><span ref={zoomLabelRef} aria-live="polite" data-testid="lightbox-zoom-label">{Math.round(lbZoom * 100)}%</span></button>
            <button onClick={(e) => { e.stopPropagation(); applyAnchoredZoom(lbZoomRef.current * 1.25, centreAnchor(), undefined, true); }} data-testid="lightbox-zoom-in" aria-label="Zoom in" className="lb-glass-btn w-8 h-8 rounded-full flex items-center justify-center"><span aria-hidden="true" className="material-symbols-outlined text-[18px]">zoom_in</span></button>
            <button onClick={(e) => { e.stopPropagation(); lbZoomToOneToOne(); }} data-testid="lightbox-zoom-1-1" aria-label="Show at 1:1 pixels" title="1:1 pixels" className="lb-glass-btn px-2 h-8 rounded-full text-[12px] font-label-md">1:1</button>
          </div>
        </div>
  );
}
