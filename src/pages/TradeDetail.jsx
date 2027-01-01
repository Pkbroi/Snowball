import { useRef, useState, useCallback, useEffect, useMemo, useImperativeHandle, forwardRef, lazy, Suspense } from 'react';
import { showAlert, showConfirm } from '../components/appDialogQueue.js';
import { useLenis } from '../hooks/useLenis.js';
import { useNavigate, useParams, useLocation } from 'react-router-dom';
import { getTradeById, DAYS } from '../data/trades.js';
import { getStoredThumb, getStoredImgAsync, reloadStoredImg, resolveMediumAsync, getImageMeta, formatBytes, preloadNeighbourImages, setStoredImg, fileToDataUrl, getNotes, setNotes, normalizeRichTextHtml, getTags, setTags, getTradeDate, setTradeDate, getAnnotations, setAnnotations, getRuleScores, setRuleScores, getParameters, setParameters, flushAllWeekDocs, flushWeekDoc, evictDetailImageUrls, getExtraWeeks, onWeekSaveStatus, isValidTradeDate, healMediumTier, getCurrentDataset } from '../data/storage.js';
import { openMenuFromKeyboard, useMenuPattern } from '../components/useDialogTrap.js';
import { scoreParamMap, scoreVerdict } from '../data/rules.js';
import ErrorBoundary from '../components/ErrorBoundary.jsx';
import { validateDecodableImage, sanitizeAnnotations, drainTruncationWarnings } from '../data/exportChart.js';
import ChartLightbox from '../components/ChartLightbox.jsx';
import ReadOnlyMarks from '../components/ReadOnlyMarks.jsx';
import { sanitizeRichTextHtml, createBlobInlineQueue } from '../data/sanitizeHtml.js';
import { readViewState, writeViewState } from '../data/viewState.js';

// The Quill editor (~200KB) loads only when the notes section is needed
// (perf step 8) — see the mount logic in TradeDetail below. TradeDetail
// itself never imports react-quill-new, so the detail page paints with
// chart + tags first and the editor chunk follows on demand.
const NotesEditor = lazy(() => import('./NotesEditor.jsx'));

/* Placeholder shown while the editor is not yet mounted: the notes as
   read-only text (same bold look), or the hint when empty. Clicking or
   focusing it mounts the real editor — see onMount in TradeDetail. */
// Round 16: sanitiser lives in src/data/sanitizeHtml.js and now guards
// EVERY editor entry (placeholder, NotesEditor mount, remarks modal,
// clipboard paste), not just this placeholder. Re-exported for the
// round-8 spec.
export { sanitizeNotesHtml } from '../data/sanitizeHtml.js';

function NotesPlaceholder({ value, onMount }) {
  if (value) {
    return (
      <div
        data-testid="notes-editor-placeholder"
        role="textbox" aria-label="Notes. Focus to edit" aria-multiline="true"
        tabIndex={0}
        onPointerDown={onMount}
        onFocus={onMount}
        className="flex-1 text-on-surface font-bold min-h-[300px] cursor-text px-3 py-2 [&_img]:max-w-full"
        dangerouslySetInnerHTML={{ __html: sanitizeRichTextHtml(value) }}
      />
    );
  }
  return (
    <div
      data-testid="notes-editor-placeholder"
      tabIndex={0}
      onPointerDown={onMount}
      onFocus={onMount}
      className="flex-1 text-on-surface min-h-[300px] cursor-text px-3 py-2"
    >
      <span className="text-on-surface-variant/70 font-normal">Type notes here… Drag &amp; drop or paste images anytime.</span>
    </div>
  );
}




/* ─── Page ─── */


/* Round 14: annotation preview state lives HERE, not in TradeDetail.
   A drag/resize preview frame used to setAnnotationsState on the
   whole detail page (chart, tags, notes editor tree re-rendered per
   frame). The lightbox reads its own preview copy; persist still
   goes through the parent so the inline marks + storage update. */
/* Round 20 (B-M8): small inputs own their state. Typing a tag or a
   parameter, and the save-status flash, used to re-render the whole
   detail page (chart, marks overlay, tags, Quill subtree) per
   keystroke/timer tick because the state lived in the page root. */
const SaveIndicator = forwardRef(function SaveIndicator(_, ref) {
  const [saveStatus, setSaveStatus] = useState('');
  const timeoutRef = useRef(null);
  useImperativeHandle(ref, () => ({
    trigger() {
      setSaveStatus('Saving...');
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
      timeoutRef.current = setTimeout(() => {
        setSaveStatus('Saved ✓');
        timeoutRef.current = setTimeout(() => setSaveStatus(''), 2000);
      }, 500);
    },
  }), []);
  // Scan fix #3: a failed week-doc write shows "Save failed" (red)
  // until a later write succeeds.
  useEffect(() => onWeekSaveStatus((failed) => {
    if (failed.length > 0) {
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
      setSaveStatus('Save failed');
    } else {
      setSaveStatus((prev) => (prev === 'Save failed' ? '' : prev));
    }
  }), []);
  useEffect(() => () => { if (timeoutRef.current) clearTimeout(timeoutRef.current); }, []);
  return (
    <span aria-live="polite" className={`text-[11px] font-label-md transition-opacity duration-300 ${saveStatus === 'Save failed' ? 'text-[#dc2626]' : saveStatus === 'Saving...' ? 'text-on-surface-variant' : 'text-primary'}`}>
      {saveStatus}
    </span>
  );
});

function TagAddInput({ onAdd }) {
  const [value, setValue] = useState('');
  return (
    <input
      type="text" aria-label="Add tag"
      placeholder="Add tag..."
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && value.trim()) { e.preventDefault(); onAdd(value.trim()); setValue(''); }
      }}
      className="bg-transparent border-none p-0 text-[12px] text-white font-bold focus:outline-none focus:ring-0 placeholder-on-surface-variant w-24"
    />
  );
}

function TagEditInput({ tag, onCommit, onCancel }) {
  const [value, setValue] = useState(tag);
  return (
    <input
      ref={(el) => { if (el && document.activeElement !== el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } }}
      aria-label={`Edit tag ${tag}`}
      type="text"
      data-testid="tag-edit-input"
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') { e.preventDefault(); onCommit(value); }
        else if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
      }}
      onBlur={() => onCommit(value)}
      className="bg-transparent border-none p-0 text-[12px] text-white font-bold focus:outline-none focus:ring-0"
      style={{ width: `${Math.max(value.length, 3) + 1}ch` }}
    />
  );
}

function ParamPointsInput({ param, onCommit }) {
  const [draft, setDraft] = useState(null);
  const cancelledRef = useRef(false);
  return (
    <input
      type="number" min={1} max={99}
      value={draft ?? String(param.points)}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => { const d = draft; setDraft(null); if (!cancelledRef.current && d != null && String(d).trim() !== '') onCommit(param.id, d); cancelledRef.current = false; }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
        // Round 25 B20: Escape cancels the points edit.
        else if (e.key === 'Escape') { cancelledRef.current = true; setDraft(null); e.currentTarget.blur(); }
      }}
      data-testid={`param-points-${param.id}`} aria-label={`Points for ${param.label}`}
      title="Points for this parameter"
      className="w-12 bg-black border border-[#262626] rounded-full px-2 py-1 text-[11px] font-bold text-white text-center focus:outline-none"
    />
  );
}

function ParamAddForm({ onAdd }) {
  const [name, setName] = useState('');
  const [points, setPoints] = useState('1');
  const submit = () => { if (!name.trim()) return; onAdd(name, points); setName(''); setPoints('1'); };
  return (
    <div className="flex items-center gap-2 mt-3" data-testid="param-add-row">
      <input type="text" placeholder="Add parameter..." value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') submit(); }}
        data-testid="param-add-name" aria-label="New parameter name"
        className="flex-1 bg-black border border-[#262626] rounded-full px-3 py-1.5 text-[12px] font-bold text-white placeholder:text-white/60 focus:outline-none" />
      <input type="number" min={1} max={99} value={points}
        onChange={(e) => setPoints(e.target.value)}
        data-testid="param-add-points" aria-label="New parameter points" title="Points"
        className="w-16 bg-black border border-[#262626] rounded-full px-2 py-1.5 text-[12px] font-bold text-white text-center focus:outline-none" />
      <button onClick={submit} disabled={!name.trim()} data-testid="param-add-btn" className="bg-white text-black text-[12px] font-bold rounded-full px-3 py-1.5 disabled:opacity-40 disabled:cursor-not-allowed">Add</button>
    </div>
  );
}

function ParamEditForm({ param, onSave, onCancel }) {
  const [name, setName] = useState(param.label);
  const [points, setPoints] = useState(String(param.points));
  return (
    <div className="flex items-center gap-2" data-testid={`param-edit-${param.id}`}>
      <input type="text" value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') onSave(name, points); else if (e.key === 'Escape') onCancel(); }}
        ref={(el) => { if (el && document.activeElement !== el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } }}
        data-testid="param-edit-name" aria-label="Parameter name"
        className="flex-1 bg-black border border-[#262626] rounded-full px-3 py-1.5 text-[12px] font-bold text-white placeholder:text-white/60 focus:outline-none" />
      <input type="number" min={1} max={99} value={points}
        onChange={(e) => setPoints(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') onSave(name, points); else if (e.key === 'Escape') onCancel(); }}
        data-testid="param-edit-points" aria-label="Parameter points" title="Points"
        className="w-16 bg-black border border-[#262626] rounded-full px-2 py-1.5 text-[12px] font-bold text-white text-center focus:outline-none" />
      <button onClick={() => onSave(name, points)} disabled={!name.trim()} data-testid="param-edit-save" className="bg-white text-black text-[12px] font-bold rounded-full px-3 py-1.5 disabled:opacity-40 disabled:cursor-not-allowed">Save</button>
      <button onClick={onCancel} data-testid="param-edit-cancel" className="bg-black text-white/60 border border-[#262626] text-[12px] font-bold rounded-full px-3 py-1.5">Cancel</button>
    </div>
  );
}

function DetailLightbox({ annotations, onPersistAnnotations, ...rest }) {
  const [preview, setPreview] = useState(null);
  return (
    <ChartLightbox
      {...rest}
      annotations={preview ?? annotations}
      onAnnotationsPreview={setPreview}
      onPersistAnnotations={(next) => { setPreview(null); return onPersistAnnotations(next); }}
    />
  );
}

export default function TradeDetail() {
  const navigate  = useNavigate();
  const { id }    = useParams();
  const { state } = useLocation();
  const search = state?.search || '';

  // Apply smooth scrolling to the window for this page
  const lenisRef = useLenis();

  // Resolve trade data — prefer router state, fall back to a rebuild
  // from storage (bug 5): a reload or deep link has no router state,
  // and the old stub getTradeById returned null, so the page showed
  // "Trade not found". Memoised so the trade's identity is stable
  // across renders — effects that depend on `trade` must not re-run
  // (and clobber in-progress edits) on every render.
  const trade = useMemo(() => {
    if (state) return state;
    const t = getTradeById(id);
    if (!t) return null;
    // Day pick: the last-visited day first (the user was
    // looking at it when they reloaded), then the first day with any
    // content, then Monday.
    // B17: last-visited day survives restart, but only for the week
    // it was visited in — a deep link to another week must not
    // inherit a stale day pick.
    const lastWeek = readViewState('sb_last_week_id');
    const lastDay = (!lastWeek || lastWeek === id) ? readViewState('sb_last_day') : null;
    const day = t.days.find((d) => d.day === lastDay)
      ?? t.days.find((d) => d.hasContent)
      ?? t.days[0];
    return { weekId: t.id, weekStart: t.weekStart, weekEnd: t.weekEnd, remarks: t.remarks, day };
  }, [state, id]);

  const handleBack = () => {
    writeViewState('sb_last_week_id', weekId);
    writeViewState('sb_last_day', dayName);
    writeViewState('sb_last_dataset_id', getCurrentDataset().id);
    navigate(search ? `/?q=${encodeURIComponent(search)}` : '/', {
      state: {
        returnWeekId: weekId,
        returnDay: dayName,
        returnDatasetId: getCurrentDataset().id,
        search,
      }
    });
  };

  const fileInputRef = useRef(null);
  const quillRef     = useRef(null);
  const hLineInlineRef = useRef(null);
  const crosshairRafRef = useRef(0);
  const vLineInlineRef = useRef(null);

  const [expanded, setExpanded] = useState(false);

  const saveIndicatorRef = useRef(null);
  const triggerSaveIndicator = useCallback(() => saveIndicatorRef.current?.trigger(), []);

  // Resolve the main chart: localStorage > router state img > static day.img
  const weekId  = trade?.weekId  ?? id;
  const dayName = trade?.day?.day ?? '';
  const dayKeyRef = useRef('');
  dayKeyRef.current = `${weekId}|${dayName}`;

  // LOW 40: history back/forward can change the day while the
  // fullscreen chart is open (the margin arrows/keyboard are blocked
  // by the lightbox, history is not) — the lightbox stayed open with
  // the new day's chart swapped in under the user, marks and all.
  // A day change closes it.
  useEffect(() => { setExpanded(false); }, [weekId, dayName]);

  // Previous / next day — step through the journal in grid order (week
  // rows top to bottom, Monday to Friday inside each week), empty days
  // included: every cell is a day you can open. Monday's previous day
  // is Friday of the week above; Friday's next day is Monday of the
  // week below. The route stays `/trade/<weekId>` with the day in
  // router state, exactly how opening a cell works today, so a reload
  // still lands on the right day (sb_last_day) and Back still returns
  // to the right cell. No remount is needed: the sync effect below
  // ([trade, weekId, dayName]) re-loads chart, notes, tags, annotations
  // and date on a day change, and the image effect re-loads the full
  // image with eviction — the same machinery a deep link uses.
  // LOW 39 + 45: memoised (this rebuilt the whole week×day list on
  // every keystroke render), and a doc-only / meta-less legacy week —
  // one that exists in storage but has no extra_weeks entry — used to
  // be absent from the list, so prev/next were dead even within the
  // week. Such a week steps within itself only: its place in the
  // journal order is unknown, so no cross-week jump is guessed.
  const dayList = useMemo(() => {
    void dayName; // re-derive on day step (round 25 B20)
    const seen = new Set();
    const weeks = getExtraWeeks().filter((w) => {
      if (!w || w.id == null || seen.has(w.id)) return false;
      seen.add(w.id);
      return true;
    });
    const list = weeks.flatMap((w) => DAYS.map((d) => ({ weekId: w.id, day: d })));
    if (weekId && !seen.has(weekId)) return DAYS.map((d) => ({ weekId, day: d }));
    return list;
  }, [weekId, dayName]); // round 25 B20: re-derive on day step
  const dayIndex = dayList.findIndex((p) => p.weekId === weekId && p.day === dayName);
  const prevDay = dayIndex > 0 ? dayList[dayIndex - 1] : null;
  const nextDay = dayIndex >= 0 && dayIndex < dayList.length - 1 ? dayList[dayIndex + 1] : null;
  const goToDay = useCallback((target) => {
    if (!target) return;
    const t = getTradeById(target.weekId);
    if (!t) return;
    const day = t.days.find((d) => d.day === target.day);
    if (!day) return;
    writeViewState('sb_last_week_id', t.id);
    writeViewState('sb_last_day', target.day);
    writeViewState('sb_last_dataset_id', getCurrentDataset().id);
    navigate(`/trade/${t.id}`, {
      state: { weekId: t.id, weekStart: t.weekStart, weekEnd: t.weekEnd, remarks: t.remarks, search, day },
    });
  }, [navigate, search]);

  // Keyboard navigation (2026-12-20): ←/→ step days, same as the
  // margin arrows. Never while typing or with the lightbox open.
  useEffect(() => {
    const fn = (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target;
      // Round 27: Left/Right still step when focus is on the
      // prev/next buttons themselves (clicking one used to kill
      // arrow stepping until focus moved elsewhere).
      const onNavBtn = t?.dataset?.testid === 'prev-day-btn' || t?.dataset?.testid === 'next-day-btn';
      if (!onNavBtn && t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.tagName === 'BUTTON' || t.isContentEditable)) return;
      if (document.querySelector('[data-testid="chart-lightbox"]')) return;
      e.preventDefault();
      goToDay(e.key === 'ArrowLeft' ? prevDay : nextDay);
    };
    window.addEventListener('keydown', fn);
    return () => window.removeEventListener('keydown', fn);
  }, [goToDay, prevDay, nextDay]);

  // chartImg is the fast placeholder: the thumbnail handed over by
  // the journal (or the cached thumb on reload/day-step). Round 19
  // (B-H2): never the full original — the old path awaited it before
  // navigating and decoded it inline, then downgraded to medium
  // (latency + flicker). fullImg is the original, loaded only when
  // fullscreen opens; the lightbox MUST use it — showing the 480px
  // thumbnail at 95vw was the zoom regression (BUG-REPORT.md).
  const [chartImg, setChartImg] = useState(() => trade?.day?.img || getStoredThumb(weekId, dayName) || null);
  const [fullImg, setFullImg] = useState(null);
  const [fullLoaded, setFullLoaded] = useState(false);
  // Medium (1600px) is what the inline chart shows: decoding a 2560px+
  // original just to display it at ~900px wide was the remaining inline
  // jank. The full original is only decoded for the lightbox.
  const [mediumImg, setMediumImg] = useState(null);
  const [mediumLoaded, setMediumLoaded] = useState(false);
  // Image generation (bug 7): every async image continuation checks
  // this epoch before touching state. The image-load effect bumps it
  // on each run (navigation / a new trade), deleteChart bumps it, and
  // persistChart captures it at the start of an upload — so a load
  // that resolves after a delete, or an uploaded medium that lands
  // after the user moved to another day, is dropped instead of
  // resurrecting the old chart or landing on the wrong day. The
  // effect's `cancelled` flag alone could not cover a delete: the
  // effect never re-runs for one, so its continuations stayed live.
  const imgGenRef = useRef(0);
  // Upload sequence (round 8): decode-validation is async, so a slow
  // first upload must not land after a faster second one (or after a
  // delete) and overwrite it. Each persistChart/deleteChart takes the
  // next sequence number; only the latest may mutate anything.
  const uploadSeqRef = useRef(0);
  // Whether any image tier is in hand. The chart container, the
  // Original badge and the double-click-to-expand gate must use this,
  // not chartImg alone: on a reload or deep link (bug 5) there is no
  // preloaded image, so chartImg starts null and the chart only
  // appears once the medium/full tiers land — gating on chartImg
  // alone left the page showing the empty dropzone for a day that
  // has a chart, even with the image cached and the meta loaded.
  // (Declared here, after all three tier states, so none of them is
  // read before its initialization.)
  const hasChart = Boolean(chartImg || mediumImg || fullImg);
  const [imgMeta, setImgMeta] = useState(() => getImageMeta(weekId, dayName));
  const [tags, setTagsState] = useState(() => getTags(weekId, dayName));
  // Right-click a tag chip -> Edit menu; Edit turns the chip into an
  // inline input (same pattern as the Evaluation parameter rows). Both
  // carry the week/day they belong to: the component stays mounted
  // across day changes, and a menu/edit left open must not point at
  // the previous day's tag.
  const [tagMenu, setTagMenu] = useState(null); // { tag, x, y, weekId, dayName }
  const [editingTag, setEditingTag] = useState(null); // { tag, weekId, dayName }
  const tagsRowRef = useRef(null);
  const tagMenuRef = useRef(null);
  // Round 17 menu pattern (Escape/arrows/focus-return) for both
  // right-click menus on this page.
  useMenuPattern({
    open: !!tagMenu, onClose: () => setTagMenu(null), anchorRef: null, menuRef: tagMenuRef,
  });
  const editingTagRef = useRef(null); // commit guard: Enter then blur commits once
  const [tradeDate, setTradeDateState] = useState(() => getTradeDate(weekId, dayName));
  const [pickerValue, setPickerValue] = useState(() => getTradeDate(weekId, dayName));
  const dateInputRef = useRef(null);

  /* ── Chart annotations ──
     Marks live per week+day (storage.js); the fullscreen lightbox and
     its toolkit are the shared ChartLightbox component (also used by
     the event grid). The same marks show read-only on the inline
     chart below. */

  // MED 18 / LOW 37: stored marks are filtered/clamped on the way in
  // (nulls, duplicate ids, huge comment boxes from a damaged import
  // crashed the inline overlay / lightbox / export).
  const [annotations, setAnnotationsState] = useState(() => sanitizeAnnotations(getAnnotations(weekId, dayName)));
  // C-M8: surface queued pencil-truncation warnings once per day
  // load (the sanitize that detected the cut ran during render).
  useEffect(() => {
    const warnings = drainTruncationWarnings();
    if (warnings.length) void showAlert(warnings.join('\n\n'));
  }, [weekId, dayName]);
  const persistAnnotations = useCallback(async (next) => {
    const clean = sanitizeAnnotations(next, (m) => void showAlert(m));
    const queued = drainTruncationWarnings();
    if (queued.length) void showAlert(queued.join('\n'));
    setAnnotationsState(clean);
    // Awaited: a mark placed then a reload in the same instant used to
    // lose the mark. This fires once per gesture (place / drag end /
    // resize end / delete), never per pointermove, so awaiting is cheap.
    await setAnnotations(weekId, dayName, clean);
  }, [weekId, dayName]);

  // Inline chart (notes page): the same marks, read-only, over the chart
  // at the top of the detail page. The inline image is object-contain in
  // a fixed-aspect box — the WHOLE picture is always visible (cover
  // cropped the edges whenever the chart's aspect differed from the
  // box, reported 2026-12-12) — so the overlay is sized to the
  // displayed picture rect (contain math) and % coords map exactly as
  // in the lightbox.
  const inlineContainerRef = useRef(null);
  const inlineImgRef = useRef(null);
  const [inlinePicRect, setInlinePicRect] = useState(null);

  const computeInlinePicRect = useCallback(() => {
    const img = inlineImgRef.current;
    const cont = inlineContainerRef.current;
    if (!img || !cont || !img.naturalWidth) return null;
    const r = cont.getBoundingClientRect();
    const scale = Math.min(r.width / img.naturalWidth, r.height / img.naturalHeight);
    const w = img.naturalWidth * scale;
    const h = img.naturalHeight * scale;
    return { left: (r.width - w) / 2, top: (r.height - h) / 2, width: w, height: h };
  }, []);

  // B-M8: equality bail (a resize tick that doesn't move the picture
  // rect must not re-render the page), one ResizeObserver per chart
  // presence (the old effect rebuilt it on every tier swap and added
  // a duplicate window resize listener — the container RO covers it).
  const updateInlinePicRect = useCallback(() => {
    const next = computeInlinePicRect();
    setInlinePicRect((prev) => (prev && next
      && prev.left === next.left && prev.top === next.top
      && prev.width === next.width && prev.height === next.height ? prev : next));
  }, [computeInlinePicRect]);
  useEffect(() => {
    updateInlinePicRect();
    const cont = inlineContainerRef.current;
    const ro = cont && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateInlinePicRect) : null;
    ro?.observe(cont);
    return () => ro?.disconnect();
  }, [updateInlinePicRect, hasChart]);


  useEffect(() => {
    if (trade) {
      setChartImg(trade.day?.img || getStoredThumb(weekId, dayName) || null);
      setTagsState(getTags(weekId, dayName));
      setAnnotationsState(sanitizeAnnotations(getAnnotations(weekId, dayName)));

      const savedTradeDate = getTradeDate(weekId, dayName);
      setTradeDateState(savedTradeDate);
      setPickerValue(savedTradeDate);
    }
  }, [trade, weekId, dayName]);

  // Perf 3: week-doc saves are debounced 500ms, so leaving the detail
  // page flushes the pending save for this week — a fast navigation
  // must not lose the last keystrokes. Fire-and-forget: the write
  // starts synchronously and completes in the background.
  useEffect(() => () => { flushWeekDoc(weekId); }, [weekId]);

  // Load images in tiers: medium (1600px) first for the inline chart,
  // then the full original for the lightbox. Each tier swaps in only after
  // it has decoded, so there is no flicker. The thumbnail stays as the
  // blurred placeholder until the medium lands.
  useEffect(() => {
    let cancelled = false;
    const gen = ++imgGenRef.current;
    setFullImg(null);
    setFullLoaded(false);
    setMediumImg(null);
    setMediumLoaded(false);
    setImgMeta(getImageMeta(weekId, dayName));
    const placeholder = trade?.day?.img || getStoredThumb(weekId, dayName) || null;

    const preload = (url, onReady, onError) => {
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => {
        if (cancelled || gen !== imgGenRef.current) return;
        // The decode is async: re-check the generation when it
        // resolves, not just when the load fires. Without this a
        // delete landing between onload and decode-resolve let the
        // stale tier through (bug 7, found by the noise-image spec:
        // storage was empty yet the container reappeared).
        const done = () => {
          if (cancelled || gen !== imgGenRef.current) return;
          onReady(url);
        };
        if (typeof img.decode === 'function') img.decode().then(done).catch(done);
        else done();
      };
      img.onerror = () => { if (onError) onError(); /* else keep placeholder / lower tier */ };
      img.src = url;
    };

    // Medium first — fast, and what the user actually sees inline.
    resolveMediumAsync(weekId, dayName).then((medUrl) => {
      if (cancelled || gen !== imgGenRef.current || !medUrl) return;
      const ready = (url) => {
        setMediumImg(url); setMediumLoaded(true);
        setImgMeta(getImageMeta(weekId, dayName));
        preloadNeighbourImages(weekId, dayName);
      };
      if (medUrl === placeholder) { ready(medUrl); return; }
      // A-M1: a medium that sniffs clean but fails to decode
      // (truncated) heals once — tier dropped + regenerated from
      // the original — instead of placeholder forever.
      preload(medUrl, ready, () => {
        healMediumTier(weekId, dayName).then((healed) => {
          if (cancelled || gen !== imgGenRef.current || !healed || healed === medUrl) return;
          preload(healed, ready);
        }).catch(() => {});
      });
    }).catch(() => {});

    // Round 11 lazy full image: the original is NOT decoded on page
    // open any more (it was, for a lightbox the user may never open).
    // It loads when the fullscreen opens (effect below); until then
    // the lightbox shows the medium, blurred-flagged as before.
    return () => {
      cancelled = true;
      // Perf 2: leaving the detail page (or the day changing) drops
      // this day's full + medium object URLs — the IndexedDB Blobs
      // stay, so the next visit re-creates them on demand. Without
      // this every visit leaked both tiers (~15–30 MB over 30 visits).
      evictDetailImageUrls(weekId, dayName);
    };
  }, [weekId, dayName, trade?.day?.img]);

  // Round 11: load the full original only when fullscreen opens.
  useEffect(() => {
    if (!expanded || fullLoaded) return undefined;
    let cancelled = false;
    const gen = imgGenRef.current;
    getStoredImgAsync(weekId, dayName).then((url) => {
      if (cancelled || gen !== imgGenRef.current || !url) return;
      const img = new Image();
      img.decoding = 'async';
      const done = () => {
        if (cancelled || gen !== imgGenRef.current) return;
        setFullImg(url); setFullLoaded(true);
        setImgMeta(getImageMeta(weekId, dayName));
      };
      img.onload = () => { if (typeof img.decode === 'function') img.decode().then(done).catch(done); else done(); };
      img.onerror = done;
      img.src = url;
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [expanded, fullLoaded, weekId, dayName]);

  /* ── Save chart image to localStorage + state ── */
  const persistChart = useCallback(async (fileOrDataUrl) => {
    // HIGH 1: decode-validate BEFORE mutating anything. A corrupt PNG
    // or an unsupported TIFF/HEIC carries an image/* MIME type, and
    // storing it used to overwrite the existing chart, clear its
    // marks and flash "Saved ✓" — the old chart was gone. A rejected
    // file now leaves chart + marks exactly as they were.
    const seq = ++uploadSeqRef.current;
    const startDayKey = dayKeyRef.current;
    // A-M5: no caller decode here — setStoredImg validates as part
    // of deriving (one decode total) and throws before mutating on
    // an unreadable file, so chart + marks stay untouched. This
    // used to decode three times (here, storage assert, worker).
    // Scan fix #4: bump the image generation before storing, like
    // deleteChart does — a replacement used to leave the epoch
    // unchanged, so the OLD chart's tier preload (already fetching)
    // could resolve after the new upload and set state to the
    // now-revoked URL, showing a broken image until the day was
    // re-entered. Only bump while still on the same day: validation
    // is async, and bumping after a day change would cancel the NEW
    // day's tier loads (the stored chart still lands on its own day).
    const sameDay = dayKeyRef.current === startDayKey;
    if (sameDay) imgGenRef.current++;
    // Generation captured up front: if the user deletes the chart or
    // moves to another day while the upload is still in flight, the
    // epoch has moved on and this upload must not touch state (bug 7).
    const gen = sameDay ? imgGenRef.current : -1;
    // Files/Blobs go straight to setStoredImg(), which stores the original
    // Blob losslessly. Do NOT run them through fileToDataUrl() first:
    // that used to compress them (max 1920px / 1MB) before storage.
    const applyUpload = (url) => {
      // Placeholder is the thumb when it exists (B-H2: no full ->
      // medium downgrade flicker inline); full stays for fullscreen.
      setChartImg(getStoredThumb(weekId, dayName) || url); setFullImg(url); setFullLoaded(true); setMediumImg(null); setMediumLoaded(false); setImgMeta(getImageMeta(weekId, dayName));
      // Swap the inline chart to the 1600px medium once it exists (it is
      // generated in the background by setStoredImg, or on demand here).
      // Without this the inline chart stayed on the full 2560px image
      // after every upload, defeating the whole medium tier.
      resolveMediumAsync(weekId, dayName).then((medUrl) => {
        if (gen !== imgGenRef.current) return;
        if (medUrl) { setMediumImg(medUrl); setMediumLoaded(true); }
      }).catch(() => {});
    };
    // Scan fix #5: an upload failure used to fail silently — setStoredImg
    // throwing (IDB/quota) became an unhandled rejection and the chart
    // simply never appeared, while a null return (invalid file) still
    // flashed "Saved ✓". Only flash Saved on a real success.
    let url = null;
    try {
      url = await setStoredImg(weekId, dayName, fileOrDataUrl);
    } catch (e) {
      console.warn('Chart upload failed:', e);
      void showAlert(/not a readable image|Empty image/.test(e?.message ?? '')
        ? 'That file is not a valid image. Please choose another file.'
        : 'Could not save the chart. Please try again.');
      return;
    }
    if (seq !== uploadSeqRef.current && !url) return; // superseded, nothing stored
    if (gen !== imgGenRef.current) {
      // Day changed mid-upload: the new chart is stored, so its old
      // marks must still be cleared for that day.
      if (url) setAnnotations(weekId, dayName, []).catch(() => {});
      return;
    }
    if (!url) {
      void showAlert('That file is not a valid image. Please choose another file.');
      return;
    }
    applyUpload(url);
    // Stability round 4: a new chart starts clean — the old chart's
    // marks must not reappear on it (event grid already drops marks
    // on replace).
    persistAnnotations([]);
    triggerSaveIndicator();
  }, [weekId, dayName, triggerSaveIndicator, persistAnnotations]);

  /* ── Delete main chart ── */
  const deleteChart = useCallback(async () => {
    // Bump the image generation FIRST: any load or upload still in
    // flight belongs to the old chart and must not set state once it
    // resolves (bug 7 — a deleted chart reappearing ~100–500ms later).
    imgGenRef.current++;
    uploadSeqRef.current++; // a still-validating upload must not resurrect it
    // UI updates first so the chart disappears instantly; the storage
    // delete is awaited afterwards, and the pending week-document save
    // (which drops the image meta) is flushed too — a reload in the same
    // instant must not resurrect the chart or its metadata.
    setChartImg(null);
    setFullImg(null);
    setFullLoaded(false);
    setMediumImg(null);
    setMediumLoaded(false);
    setImgMeta(null);
    // Stability round 4: marks belong to the deleted chart — clear
    // them so they don't reappear on the next upload to this day.
    const prevAnnotations = annotations;
    const deleteGen = imgGenRef.current;
    persistAnnotations([]);
    // Scan fix #5: a failed delete used to fail silently — the chart
    // looked deleted but reappeared on reload. Say so, and show the
    // chart again if it is still stored (reloadStoredImg re-reads the
    // rows from IndexedDB, ignoring the 'DELETED' sentinels the delete
    // path wrote before the dels — getStoredImgAsync would return null
    // even though the image is still there).
    try {
      await setStoredImg(weekId, dayName, 'DELETED');
      await flushAllWeekDocs();
    } catch (e) {
      console.warn('Chart delete failed:', e);
      void showAlert('Could not delete the chart. It may reappear when you reload the page.');
      const url = await reloadStoredImg(weekId, dayName).catch(() => null);
      // MED 21: restore the marks to THIS day's storage unconditionally.
      // The old code returned early when the generation had moved on
      // (user changed day while the delete was failing), so the chart
      // came back on reload but its marks — cleared at delete start —
      // were lost for good. Storage restore is day-scoped and safe
      // from any day; only the UI restore is generation-gated. (If the
      // chart really is gone, the restored marks are orphaned until
      // the next upload clears them — harmless.)
      await setAnnotations(weekId, dayName, sanitizeAnnotations(prevAnnotations)).catch(() => {});
      // Round 10 MED21: restore UI when the user is back on THIS day
      // by the time the (slow) reload lands, even if they left and
      // returned meanwhile — the generation check alone left the
      // restored chart invisible until a full reload.
      const backOnDay = dayKeyRef.current === `${weekId}|${dayName}`;
      if (deleteGen !== imgGenRef.current && !backOnDay) return;
      if (url) {
        setChartImg(getStoredThumb(weekId, dayName) || url); setFullImg(url); setFullLoaded(true);
        setImgMeta(getImageMeta(weekId, dayName));
        setAnnotationsState(sanitizeAnnotations(prevAnnotations));
      }
    }
  }, [weekId, dayName, persistAnnotations, annotations]);

  /* ── Main chart file input ── */
  const handleFileChange = (e) => {
    const file = e.target.files?.[0];
    if (file) persistChart(file);
    e.target.value = '';
  };

  /* ── Main chart double-click ── */
  const handleChartDoubleClick = () => {
    if (hasChart) setExpanded(true);
    else fileInputRef.current?.click();
  };

  /* ── Main chart drag-and-drop ── */
  const [chartDragging, setChartDragging] = useState(false);
  const handleChartDrop = async (e) => {
    e.preventDefault();
    setChartDragging(false);
    const file = Array.from(e.dataTransfer.files).find((f) => f.type.startsWith('image/'));
    if (file) persistChart(file);
  };

  /* ── Main chart paste ── */
  const handleChartPaste = async (e) => {
    const file = Array.from(e.clipboardData?.items ?? []).find((i) => i.type.startsWith('image/'))?.getAsFile();
    if (file) {
      e.preventDefault();
      persistChart(file);
    }
  };

  /* ── Notes content (round 18 B-H1) ──
     Derived SYNCHRONOUSLY for the day being rendered. The old
     passive-effect state lagged one render behind a day step:
     the editor remounts keyed by day, so it mounted with the
     PREVIOUS day's notes as its uncontrolled defaultValue,
     which react-quill then ignored corrections to — Thursday
     showed Wednesday's notes, and the mount echo could write
     them over Thursday's. Sanitising is cached by raw value so
     re-renders don't re-parse (notes can embed MB data URLs);
     notesTick only forces a re-read after a drop-fallback
     persist while the editor is unmounted. */
  const [notesTick, setNotesTick] = useState(0);
  // Stable per day: recomputing when rawNotes changes within the
  // same day (the mount-echo save) fed ReactQuill a new
  // defaultValue on every save-indicator render and it recreated
  // the editor root (losing data-testid/focus). The mounted editor
  // owns same-day content; notesTick covers the unmounted
  // drop-fallback persist.
  const notesContent = useMemo(
    () => sanitizeRichTextHtml(trade ? (getNotes(weekId, dayName) ?? trade.day?.notes ?? '') : ''),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [weekId, dayName, notesTick],
  );

  /* ── Rule check (adherence point system) ──
     One score per parameter for this day: followed (+points), broke
     (−points), N/A (no score). Stored per week+day like tags. The
     parameter set itself is the user's own list (see below). */
  const [ruleScores, setRuleScoresState] = useState({});
  useEffect(() => {
    if (trade) {
      setRuleScoresState(getRuleScores(weekId, dayName));
    }
  }, [weekId, dayName, trade]);
  const setRuleScore = useCallback((ruleId, value) => {
    const next = { ...ruleScores };
    if (value === 0) delete next[ruleId];
    else next[ruleId] = value;
    setRuleScoresState(next);
    setRuleScores(weekId, dayName, next);
  }, [weekId, dayName, ruleScores]);

  /* ── Notes / Evaluation flip ──
     The notes section has two faces that never mix: the notes editor,
     and the parameter set that values the day. The Notes/Evaluation
     switch in the header flips between them. */
  // Round 25 B17: Notes/Evaluation flip persists like the journal
  // toggle, instead of resetting on every cell visit; B17 restart
  // round: localStorage via view state, so it survives reopening.
  const [notesView, setNotesView] = useState(() =>
    readViewState('sb_detail_notes_view') === 'evaluation' ? 'evaluation' : 'notes');
  useEffect(() => { writeViewState('sb_detail_notes_view', notesView); }, [notesView]);
  const [evalParams, setEvalParams] = useState(() => getParameters());
  const addParameter = useCallback(async (name, points) => {
    const trimmed = (name || '').trim();
    if (!trimmed) return;
    // Round 25 B20: duplicate parameter names are refused.
    if (evalParams.some((p) => p.label.toLowerCase() === trimmed.toLowerCase())) {
      void showAlert(`A parameter named "${trimmed}" already exists.`);
      return;
    }
    const param = {
      id: `param-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      short: trimmed.slice(0, 12),
      label: trimmed,
      points: Math.max(1, Math.min(99, Number(points) || 1)),
    };
    // Functional update: rapid operations must not lose one another
    // to a stale closure (stability round 4).
    let next;
    setEvalParams((prev) => { next = [...prev, param]; return next; });
    await setParameters(next);
  }, [evalParams]);
  const deleteParameter = useCallback(async (paramId) => {
    let next;
    setEvalParams((prev) => { next = prev.filter((p) => p.id !== paramId); return next; });
    await setParameters(next);
  }, []);
  const setParameterPoints = useCallback(async (paramId, points) => {
    const pts = Math.max(1, Math.min(99, Number(points) || 1));
    let next;
    setEvalParams((prev) => { next = prev.map((p) => (p.id === paramId ? { ...p, points: pts } : p)); return next; });
    await setParameters(next);
  }, []);
  // Scan fix #17: the per-row points input was controlled directly by
  // the stored number, so it could never be cleared to retype — every
  // keystroke re-clamped through setParameterPoints ('' → 1). Hold the
  // text locally and commit on blur/Enter; clearing and leaving the
  // field keeps the old value.
  const addCurrentParameter = (name, points) => {
    if (!name.trim()) return;
    addParameter(name, points);
    setAddOpen(false); // the add line goes away after adding; '+' opens it again
  };
  const ruleSummary = scoreParamMap(evalParams, ruleScores);
  const ruleVerdict = scoreVerdict(evalParams, ruleScores);

  /* ── Parameter add / right-click menu / inline edit ──
     The add row hides behind a '+' button above the panel; a parameter
     is edited or deleted from a right-click menu (Edit / Delete) — the
     × on each row is gone. Edit turns the row into the add-row form
     with that parameter's name and points filled, cursor at the end. */
  const [addOpen, setAddOpen] = useState(false);
  const [ctxMenu, setCtxMenu] = useState(null); // { paramId, x, y } in eval-face coords
  const [editingParamId, setEditingParamId] = useState(null);
  const evalFaceRef = useRef(null);
  const ctxMenuRef = useRef(null);
  const { closeAndReturn: closeParamMenuAndReturn } = useMenuPattern({
    open: !!ctxMenu, onClose: () => setCtxMenu(null), anchorRef: null, menuRef: ctxMenuRef,
  });
  const openParamMenu = useCallback((e, paramId) => {
    e.preventDefault();
    e.stopPropagation();
    const face = evalFaceRef.current;
    const rect = face?.getBoundingClientRect();
    if (!rect) return;
    // Scan fix #18: the menu is positioned absolute INSIDE the
    // Evaluation face, so its coordinates are in the face's content
    // space — the old code forgot the face's scroll offset, so with
    // the panel scrolled the menu opened above where the user
    // right-clicked. Clamp against the scrollable size, not the
    // visible rect.
    const x = Math.max(0, Math.min(e.clientX - rect.left + face.scrollLeft, face.scrollWidth - 160));
    const y = Math.max(0, Math.min(e.clientY - rect.top + face.scrollTop, face.scrollHeight - 120));
    setCtxMenu({ paramId, x, y });
  }, []);
  const startEditParameter = (param) => {
    setCtxMenu(null);
    setEditingParamId(param.id);
  };
  const saveEditParameter = useCallback(async (name, points) => {
    const trimmed = (name || '').trim();
    if (!trimmed || !editingParamId) return;
    if (evalParams.some((p) => p.id !== editingParamId && p.label.toLowerCase() === trimmed.toLowerCase())) {
      void showAlert(`A parameter named "${trimmed}" already exists.`);
      return;
    }
    const pts = Math.max(1, Math.min(99, Number(points) || 1));
    let next;
    setEvalParams((prev) => { next = prev.map((p) => (p.id === editingParamId ? { ...p, label: trimmed, short: trimmed.slice(0, 12), points: pts } : p)); return next; });
    await setParameters(next);
    setEditingParamId(null);
  }, [editingParamId, evalParams]);
  const cancelEditParameter = useCallback(() => setEditingParamId(null), []);

  // Lazy editor mount (perf step 8): the notes section starts as a
  // read-only placeholder; the real Quill editor mounts when the section
  // scrolls into view (200px early, so it is ready by the time the user
  // clicks) or when the user clicks / focuses the placeholder. A click
  // also sets editorAutoFocus, so the mount puts the cursor inside —
  // the click that opens the editor never needs a second click, and no
  // keystroke typed right after it is lost to an unfocused editor.
  const notesSectionRef = useRef(null);
  const [editorMounted, setEditorMounted] = useState(false);
  const editorMountedRef = useRef(false);
  editorMountedRef.current = editorMounted;
  const [editorAutoFocus, setEditorAutoFocus] = useState(false);
  useEffect(() => {
    if (editorMounted) return;
    const el = notesSectionRef.current;
    if (!el) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) setEditorMounted(true);
    }, { rootMargin: '200px' });
    io.observe(el);
    return () => io.disconnect();
  }, [editorMounted]);
  const mountEditor = useCallback((focus) => {
    setEditorMounted(true);
    if (focus) setEditorAutoFocus(true);
  }, []);

  // A read-only visit must not rewrite the stored notes: Quill
  // re-serialises the loaded HTML on mount (plain spaces become &nbsp;)
  // and ReactQuill fires onChange for it, so persistNotes used to save
  // that re-serialisation straight back — the notes changed without the
  // user typing a word, the search index rebuilt, and (before
  // getNotesText decoded entities) a multi-word notes search stopped
  // matching the visited day. Only persist when the value really
  // changed, compared after entity/whitespace normalisation — so a
  // format-only edit (bolding a word) still saves, while the mount
  // echo does not, and the "Saved ✓" flash only fires on a real save.
  const [blobInlineQueue] = useState(createBlobInlineQueue);
  // B-M7: cache the stored value's normalised form — normalising
  // BOTH sides per keystroke is string work over megabytes when
  // notes embed data-URL images. The stored side only changes when
  // we save (cache updated then) or the day changes (raw differs).
  const notesNormCacheRef = useRef({ raw: null, norm: null });
  const persistNotes = useCallback((val) => {
    const save = (html) => {
      const storedRaw = getNotes(weekId, dayName) ?? '';
      if (html !== storedRaw) {
        const cache = notesNormCacheRef.current;
        if (cache.raw !== storedRaw) { cache.raw = storedRaw; cache.norm = normalizeRichTextHtml(storedRaw); }
        const norm = normalizeRichTextHtml(html);
        if (norm !== cache.norm) {
          setNotes(weekId, dayName, html);
          cache.raw = html; cache.norm = norm;
          // B9: a conversion landing after a day step saved the
          // old day — don't flash "Saved" over the new one.
          if (dayKeyRef.current === `${weekId}|${dayName}`) triggerSaveIndicator();
        }
      }
      // Placeholder/drop-fallback path re-reads stored notes.
      if (!editorMountedRef.current) setNotesTick((t) => t + 1);
    };
    // A-M15: a live blob: embed (picture copied from inside the
    // app) is inlined to a data: URL before storage — stored
    // blob: URLs die on reload. Round 22 B9: conversion goes
    // through the shared per-key queue and saves to THIS day
    // (weekId/dayName captured here) even if the user steps to
    // another day mid-conversion — the old code dropped the
    // edit entirely in that window. A later non-blob edit
    // cancels the pending conversion so it cannot overwrite it.
    const dayKey = `${weekId}|${dayName}`;
    if (/blob:/i.test(val)) {
      blobInlineQueue.push(dayKey, val, (inlined) => save(inlined));
      return;
    }
    blobInlineQueue.cancel(dayKey);
    save(val);
  }, [weekId, dayName, triggerSaveIndicator, blobInlineQueue]);

  /* ── Trade Date ── */
  const handleDateChange = (e) => {
    const val = e.target.value;
    if (val) {
      localStorage.setItem('sb_last_trade_date', val);
    }
    setTradeDateState(val);
    setPickerValue(val);
    setTradeDate(weekId, dayName, val);
    triggerSaveIndicator();
  };
  const displayDate = isValidTradeDate(tradeDate) ? tradeDate.split('-').reverse().join('-') : 'Select date';

  /* ── Tags Handling ── */
  const addTag = (tag) => {
      // Bug 11: ignore a tag that already exists (case-insensitive) —
      // "gapup" then "GapUp" used to land as two chips, and removeTag
      // then removed all matches at once. Still clear the input, so
      // the user isn't left holding the rejected text.
      if (tags.some((t) => t.toLowerCase() === tag.toLowerCase())) return;
      const newTags = [...tags, tag];
      setTagsState(newTags);
      setTags(weekId, dayName, newTags);
      triggerSaveIndicator();
  };

  const removeTag = (tagToRemove) => {
    const newTags = tags.filter(t => t !== tagToRemove);
    setTagsState(newTags);
    setTags(weekId, dayName, newTags);
    triggerSaveIndicator();
  };

  /* Right-click a tag chip for an Edit option (requested 2026-12-11).
     The menu is positioned absolute inside the tags row (like the
     Evaluation parameter menu inside its face), so it stays glued to
     the chip while the page scrolls. Edit turns the chip into an
     inline input with the tag filled in, cursor at the end; Enter or
     clicking away commits, Escape cancels. Clearing the text removes
     the tag (same as its ×); renaming onto an existing tag merges
     into it (case-insensitive, like addTag's duplicate guard). The
     rename keeps the tag's place in the row and touches this day
     only — tags are per day. */
  const openTagMenu = (e, tag) => {
    e.preventDefault();
    e.stopPropagation();
    const row = tagsRowRef.current;
    const rect = row?.getBoundingClientRect();
    if (!rect) return;
    const x = Math.max(0, Math.min(e.clientX - rect.left, rect.width - 110));
    const y = e.clientY - rect.top + 4;
    setTagMenu({ tag, x, y, weekId, dayName });
  };
  const startEditTag = (tag) => {
    setTagMenu(null);
    editingTagRef.current = { tag, weekId, dayName };
    setEditingTag({ tag, weekId, dayName });
  };
  const commitEditTag = (value) => {
    const ed = editingTagRef.current;
    if (!ed) return;
    editingTagRef.current = null;
    setEditingTag(null);
    if (ed.weekId !== weekId || ed.dayName !== dayName) return;
    const original = ed.tag;
    const next = (value ?? '').trim();
    if (next === original) return;
    let newTags;
    if (!next || tags.some((t) => t !== original && t.toLowerCase() === next.toLowerCase())) {
      newTags = tags.filter((t) => t !== original);
    } else {
      newTags = tags.map((t) => (t === original ? next : t));
    }
    setTagsState(newTags);
    setTags(weekId, dayName, newTags);
    triggerSaveIndicator();
  };
  const cancelEditTag = () => {
    editingTagRef.current = null;
    setEditingTag(null);
  };



  if (!trade) {
    return (
      <div className="min-h-screen flex items-center justify-center text-on-surface-variant">
        <div className="text-center">
          <span aria-hidden="true" className="material-symbols-outlined text-[48px] mb-4 block">search_off</span>
          <p className="font-headline-md text-headline-md">Trade not found</p>
          <button onClick={handleBack} className="mt-4 text-primary underline font-label-md">
            ← Back to journal
          </button>
        </div>
      </div>
    );
  }

  const { day } = trade;

  return (
    <div
      className="antialiased min-h-screen flex flex-col items-center px-margin-desktop font-sans pt-sm pb-xl"
    >
      {/* Hidden file input for chart upload */}
      <input ref={fileInputRef} type="file" accept="image/*" className="hidden" onChange={handleFileChange} />

      {/* ── Fullscreen lightbox (shared with the event grid) ── */}
      {expanded && (
        <DetailLightbox
          imgSrc={fullImg || mediumImg || chartImg}
          imgBlurred={!fullLoaded}
          annotations={annotations}
          onPersistAnnotations={persistAnnotations}
          onClose={() => setExpanded(false)}
          getOriginalUrl={() => getStoredImgAsync(weekId, dayName)}
          downloadSuggestedName={`Snowball ${[trade?.weekStart, trade?.weekEnd, dayName].filter(Boolean).join(' ') || weekId}.png`.replace(/[\\/:*?"<>|]+/g, '-')}
          showDownload={hasChart}
          lenisRef={lenisRef}
        />
      )}

      {/* ── Back button (Floating) ── */}
      <button 
        onClick={handleBack} 
        data-testid="back-button" 
        aria-label="Back to Journal" 
        className="detail-glass-btn fixed top-4 left-4 md:top-6 md:left-6 z-40 flex items-center gap-1.5 text-on-surface-variant/80 hover:text-primary transition-all bg-[#212121]/50 border border-[#262626]/50 px-3 py-1.5 rounded-full shadow-sm hover:bg-[#212121]/80 hover:shadow-md duration-200"
      >
        <span aria-hidden="true" className="material-symbols-outlined text-[16px]">arrow_back</span>
        <span className="text-[11px] font-medium tracking-wide uppercase">Back</span>
      </button>

      {/* ── Previous / next day (Floating, in the page margins) ── */}
      {/* One arrow in each margin gutter, vertically centred like the
          Back button above — in the space between the chart's edge and
          the page edge, never on top of the chart itself. They stay put
          while the page scrolls, so the day can be changed from anywhere
          on the notes page, and they sit under the lightbox (z-40 vs
          z-[60]) so they can't be hit while the fullscreen chart is open. */}
      {/* Round 27: aria-disabled, not disabled — disabling the
          focused button on the first/last day dropped focus to
          <body> and killed arrow stepping. */}
      <button
        onClick={() => { if (prevDay) goToDay(prevDay); }}
        aria-disabled={!prevDay || undefined}
        data-testid="prev-day-btn"
        aria-label="Previous day"
        title="Previous day"
        style={{ fontVariationSettings: "'FILL' 0, 'wght' 700" }}
        className="detail-glass-btn fixed left-4 md:left-6 top-1/2 -translate-y-1/2 z-40 w-12 h-12 rounded-full bg-[#212121]/50 border border-[#262626]/50 text-white flex items-center justify-center shadow-sm hover:bg-[#212121]/80 hover:shadow-md aria-disabled:opacity-30 aria-disabled:cursor-not-allowed transition-all"
      >
        <span aria-hidden="true" className="material-symbols-outlined text-[26px]">chevron_left</span>
      </button>
      <button
        onClick={() => { if (nextDay) goToDay(nextDay); }}
        aria-disabled={!nextDay || undefined}
        data-testid="next-day-btn"
        aria-label="Next day"
        title="Next day"
        style={{ fontVariationSettings: "'FILL' 0, 'wght' 700" }}
        className="detail-glass-btn fixed right-4 md:right-6 top-1/2 -translate-y-1/2 z-40 w-12 h-12 rounded-full bg-[#212121]/50 border border-[#262626]/50 text-white flex items-center justify-center shadow-sm hover:bg-[#212121]/80 hover:shadow-md aria-disabled:opacity-30 aria-disabled:cursor-not-allowed transition-all"
      >
        <span aria-hidden="true" className="material-symbols-outlined text-[26px]">chevron_right</span>
      </button>

      {/* ── Document container ── */}
      <main
        className="w-full max-w-4xl layer-surface rounded-xl px-xl pt-4 pb-xl flex flex-col animate-expand flex-grow gap-md"
        style={{ animationDelay: '50ms' }}
      >
        {/* Header — compact: tight rows, slim top padding, and -mb-2
            pulls the chart up under the divider. */}
        <div className="flex flex-col gap-1.5 -mb-2" data-testid="detail-header">
          <div className="flex items-center justify-between flex-wrap gap-4">
            <div className="flex items-center gap-2 flex-wrap">
              <div className="glass-capsule flex items-center gap-2 px-3.5 py-1">
              <div
                role="button" tabIndex={0}
                aria-label={`Trade date ${displayDate}. Press Enter to change`}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click(); } }}
                className="flex items-center gap-2 text-on-surface-variant relative cursor-pointer"
                onClick={() => {
                  if (!tradeDate) {
                    // LOW 42: local date, not UTC — toISOString() gave
                    // yesterday between 00:00 and 05:29 IST.
                    const now = new Date();
                    const localToday = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
                    const lastDate = localStorage.getItem('sb_last_trade_date') || localToday;
                    setPickerValue(lastDate);
                  }
                  setTimeout(() => dateInputRef.current?.showPicker?.(), 0);
                }}
              >
                <span className="font-label-md text-label-md text-white font-bold flex items-center gap-2">
                  {displayDate}
                  <span aria-hidden="true" className="material-symbols-outlined text-[18px]">calendar_month</span>
                </span>
                <input
                  type="date" aria-label="Trade date" tabIndex={-1}
                  ref={dateInputRef}
                  value={pickerValue}
                  onChange={handleDateChange}
                  className="absolute opacity-0 pointer-events-none w-0 h-0"
                />
              </div>
              <span className="text-outline-variant">·</span>
              <span className="font-label-md text-label-md text-white font-bold">{day.day}</span>
              </div>
              <div className="ml-2 w-16 text-left">
                <SaveIndicator ref={saveIndicatorRef} />
              </div>
            </div>
            {/* Notes / Evaluation switch — same flip control as the front page */}
            <div className="flex items-center bg-black border border-black rounded-full p-0.5 shrink-0" data-testid="notes-view-toggle">
              <button
                onClick={() => setNotesView('notes')} aria-pressed={notesView === 'notes'}
                data-testid="notes-view-notes-btn"
                className={`text-[12px] font-bold rounded-full px-3 py-1.5 ${notesView === 'notes' ? 'bg-white text-black' : 'text-white/60'}`}
              >
                Notes
              </button>
              <button
                onClick={() => setNotesView('evaluation')} aria-pressed={notesView === 'evaluation'}
                data-testid="notes-view-evaluation-btn"
                className={`text-[12px] font-bold rounded-full px-3 py-1.5 ${notesView === 'evaluation' ? 'bg-white text-black' : 'text-white/60'}`}
              >
                Evaluation
              </button>
            </div>
          </div>
          
          <div className="border-t border-outline-variant" />
        </div>

        {/* ── Main chart ── */}
        <section className="w-full">
          {hasChart ? (
            /* Image present: show with delete button, double-click expands */
            <div
              ref={inlineContainerRef}
              className="glass-cell w-full rounded-lg overflow-hidden border border-outline-variant aspect-[1916/1000] bg-surface-container-lowest relative cursor-crosshair group"
              data-testid="chart-image-container"
              tabIndex={0} role="button"
              aria-label={`${day.day}${displayDate !== 'Select date' ? ` ${displayDate}` : ''} chart${tags.length ? `, tags ${tags.join(', ')}` : ''}${annotations.length ? `, ${annotations.length} mark${annotations.length === 1 ? '' : 's'}` : ''}. Press Enter for fullscreen`}
              onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); handleChartDoubleClick(); } }}
              onDoubleClick={handleChartDoubleClick}
              // Bug 3: this container used to have no drop/paste handlers,
              // so dropping a file onto the existing chart navigated the
              // whole app away to the raw image. Same handlers as the
              // empty dropzone — the drop replaces the chart.
              onDragOver={(e) => { e.preventDefault(); setChartDragging(true); }}
              onDragLeave={() => setChartDragging(false)}
              onDrop={handleChartDrop}
              onPaste={handleChartPaste}
              title="Double-click to expand · drag/drop or paste an image to replace"
              onMouseMove={(e) => {
                // Round 14 crosshair: transform only, one write per
                // frame (was a layout read + top/left writes per event).
                const el = e.currentTarget;
                const cx = e.clientX;
                const cy = e.clientY;
                if (!crosshairRafRef.current) {
                  crosshairRafRef.current = requestAnimationFrame(() => {
                    crosshairRafRef.current = 0;
                    const rect = el.getBoundingClientRect();
                    if (hLineInlineRef.current) hLineInlineRef.current.style.transform = `translate3d(0, ${cy - rect.top}px, 0)`;
                    if (vLineInlineRef.current) vLineInlineRef.current.style.transform = `translate3d(${cx - rect.left}px, 0, 0)`;
                  });
                }
              }}
            >
              {/* Inline Crosshair Lines */}
              <div ref={hLineInlineRef} className="pointer-events-none absolute left-0 right-0 top-0 border-t border-dashed border-white/70 z-20 mix-blend-difference" style={{ transform: 'translate3d(0, -10px, 0)' }} />
              <div ref={vLineInlineRef} className="pointer-events-none absolute top-0 bottom-0 left-0 border-l border-dashed border-white/70 z-20 mix-blend-difference" style={{ transform: 'translate3d(-10px, 0, 0)' }} />

              <img
                ref={inlineImgRef}
                // Medium, else thumb placeholder (full only if neither
                // exists yet — never a full -> medium downgrade, B-H2).
                src={mediumImg || chartImg || fullImg}
                alt={`${day.day}${displayDate !== 'Select date' ? ` ${displayDate}` : ''} chart${tags.length ? `, tags ${tags.join(', ')}` : ''}${annotations.length ? `, ${annotations.length} mark${annotations.length === 1 ? '' : 's'}` : ''}`}
                decoding="async"
                fetchPriority="high"
                draggable={false}
                onLoad={updateInlinePicRect}
                className={`w-full h-full object-contain pointer-events-none transition-opacity duration-300 ${mediumLoaded || fullLoaded ? 'opacity-100' : 'opacity-70'}`}
              />
              {/* Read-only marks over the inline chart — the same arrows,
                  line, comments and pencil strokes from the fullscreen
                  chart, so they stay visible on the notes page. Not
                  interactive: open the fullscreen chart to move, edit or
                  delete a mark. */}
              {hasChart && inlinePicRect && annotations.length > 0 && (
                <div
                  data-testid="inline-ann-overlay"
                  className="absolute z-[5] pointer-events-none"
                  style={{ left: inlinePicRect.left, top: inlinePicRect.top, width: inlinePicRect.width, height: inlinePicRect.height }}
                >
                  <ReadOnlyMarks annotations={annotations} />
                </div>
              )}
              {chartDragging && (
                <div className="absolute inset-0 z-30 pointer-events-none flex flex-col items-center justify-center gap-2 bg-black/60">
                  <span aria-hidden="true" className="material-symbols-outlined text-[48px] text-white">file_upload</span>
                  <p className="font-body-md text-body-md text-white text-center">Drop to replace</p>
                </div>
              )}
              <button
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={(e) => { e.stopPropagation(); deleteChart(); }}
                aria-label="Remove chart picture"
                className="sb-hover-reveal absolute top-2 right-2 flex items-center justify-center w-8 h-8 rounded-full bg-black/60 border border-white/20 text-white opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus:opacity-100 hover:bg-red-900/80 transition-all z-10"
                title="Remove image"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">delete</span>
              </button>
            </div>
          ) : (
            /* No image: drag/drop zone + double-click to pick file */
            <div
              onDoubleClick={handleChartDoubleClick}
              onDragOver={(e) => { e.preventDefault(); setChartDragging(true); }}
              onDragLeave={() => setChartDragging(false)}
              onDrop={handleChartDrop}
              onPaste={handleChartPaste}
              tabIndex={0} role="button"
              aria-label="Upload chart. Press Enter to choose a picture, or paste one"
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleChartDoubleClick(); } }}
              data-testid="chart-dropzone"
              className={`w-full rounded-lg border-2 aspect-[1916/1000] transition-colors flex flex-col items-center justify-center cursor-pointer group focus:outline-none focus:border-primary/50 focus:bg-surface-container-high ${
                chartDragging
                  ? 'border-primary bg-surface-container-high border-solid'
                  : 'border-dashed border-outline-variant bg-surface-container-low hover:bg-surface-container-highest'
              }`}
            >
              <span aria-hidden="true"
                className="material-symbols-outlined text-[48px] text-outline group-hover:text-primary-fixed-dim transition-colors mb-sm"
                style={{ fontVariationSettings: "'FILL' 0" }}
              >
                {chartDragging ? 'file_upload' : 'add_photo_alternate'}
              </span>
              <p className="font-body-md text-body-md text-on-surface-variant group-hover:text-primary transition-colors text-center px-4">
                {chartDragging ? 'Drop to upload' : 'Double-click or Enter to upload · drag & drop · or click here & Ctrl+V'}
              </p>
            </div>
          )}
        </section>

        {/* Original-image badge: proves the stored file was not downscaled */}
        {imgMeta && imgMeta.width && hasChart && (
          <div className="flex justify-end" data-testid="original-badge">
            <span className="text-[11px] font-label-md text-on-surface-variant/70 tabular-nums">
              Original · {imgMeta.width} × {imgMeta.height}
              {imgMeta.size ? ` · ${formatBytes(imgMeta.size)}` : ''}
              {imgMeta.type ? ` · ${imgMeta.type.replace('image/', '').toUpperCase()}` : ''}
            </span>
          </div>
        )}

        {/* Tags — under the chart, on top of the notes section.
            Right-click a chip for Edit; the chip turns into an inline
            input (blue border while editing, like the comment box). */}
        <div ref={tagsRowRef} className="relative flex items-center gap-2 flex-wrap text-sm" data-testid="tags-row">
          {tags.map(tag => (editingTag && editingTag.tag === tag && editingTag.weekId === weekId && editingTag.dayName === dayName ? (
            <span key={tag} className="flex items-center gap-1 bg-[#000000] text-white font-bold border border-[#2962ff] px-2 py-0.5 rounded-md text-[12px]">
              <TagEditInput tag={tag} onCommit={commitEditTag} onCancel={cancelEditTag} />
            </span>
          ) : (
            <span key={tag} data-testid="tag-chip" tabIndex={0} role="button" title="Right-click to edit tag" aria-label={`Tag ${tag}. Shift+F10 to edit`} onContextMenu={(e) => openTagMenu(e, tag)} onKeyDown={(e) => { if (!openMenuFromKeyboard(e, (ev) => openTagMenu(ev, tag)) && e.key === 'Enter') { e.preventDefault(); startEditTag(tag); } }} className="selectable glass-capsule flex items-center gap-1 text-white font-bold px-2.5 py-0.5 text-[12px]">
              {tag}
              <button onClick={() => removeTag(tag)} aria-label={`Remove tag ${tag}`} title={`Remove tag ${tag}`} className="sb-hit-24 text-white/60 hover:text-white mt-0.5">
                <span aria-hidden="true" className="material-symbols-outlined text-[12px]">close</span>
              </button>
            </span>
          )))}
          <TagAddInput onAdd={addTag} />
          {tagMenu && tagMenu.weekId === weekId && tagMenu.dayName === dayName && (
            <div ref={tagMenuRef} role="menu" aria-label="Tag options" data-testid="tag-ctx-menu" className="absolute z-50 bg-black border border-[#262626] rounded-lg p-1.5 flex flex-col gap-1 shadow-lg" style={{ left: tagMenu.x, top: tagMenu.y }}>
              <button
                role="menuitem"
                onClick={() => startEditTag(tagMenu.tag)}
                data-testid="tag-ctx-edit"
                className="text-[12px] font-bold text-white rounded-full px-3 py-1.5 border border-[#262626] hover:bg-[#2f2f2f] text-left"
              >
                Edit
              </button>
            </div>
          )}
        </div>

        {/* ── Notes / freewrite area (seamless blank space, no rectangle) ── */}
        <section
          ref={notesSectionRef}
          className="w-full flex-1 flex flex-col mb-8"
          style={{ perspective: '1200px' }}
          onDragOver={(e) => {
            if (notesView === 'evaluation') return;
            if (Array.from(e.dataTransfer?.types || []).includes('Files')) {
              e.preventDefault();
            }
          }}
          onDrop={async (e) => {
            if (notesView === 'evaluation') return;
            const file = Array.from(e.dataTransfer.files).find((f) => f.type.startsWith('image/'));
            if (file) {
              e.preventDefault();
              e.stopPropagation();
              const dropDayKey = dayKeyRef.current;
              // HIGH 1 (notes): a corrupt/unsupported image must not be
              // embedded as a broken picture in the notes.
              if (!(await validateDecodableImage(file).catch(() => false))) {
                void showAlert('That file is not a valid image. Please choose another file.');
                return;
              }
              const dataUrl = await fileToDataUrl(file).catch(() => null);
              if (!dataUrl) return;
              // The editor instance is shared across day changes: if
              // the day changed while the file converted, inserting
              // now would put the picture in the wrong day's notes.
              if (dayKeyRef.current !== dropDayKey) return;
              const quill = quillRef.current?.getEditor();
              if (quill) {
                const range = quill.getSelection(true) || { index: quill.getLength() };
                quill.insertEmbed(range.index, 'image', dataUrl);
                quill.setSelection(range.index + 1);
              } else {
                persistNotes((getNotes(weekId, dayName) || '') + `<p><img src="${dataUrl}" /></p>`);
              }
            }
          }}
        >
          {/* Notes / Evaluation flip: both faces share one grid
              cell, so the wrapper's height is the taller of the two and
              neither face is ever clipped — the notes face sets it here,
              the panel sets it if the parameter list grows longer. */}
          <div className="relative w-full flex-1 grid" style={{ transformStyle: 'preserve-3d', transform: notesView === 'evaluation' ? 'rotateY(180deg)' : 'rotateY(0deg)', transition: 'transform 0.6s ease' }}>
            {/* Notes face */}
            <div className="col-start-1 row-start-1 w-full flex flex-col" style={{ backfaceVisibility: 'hidden' }} inert={notesView === 'evaluation' ? true : undefined}>
              {editorMounted ? (
                <ErrorBoundary compact message="The notes editor could not load.">
                  <Suspense fallback={<NotesPlaceholder value={notesContent} onMount={() => mountEditor(true)} />}>
                    <NotesEditor dayKey={`${weekId}|${dayName}`} quillRef={quillRef} value={notesContent} onChange={persistNotes} autoFocus={editorAutoFocus} />
                  </Suspense>
                </ErrorBoundary>
              ) : (
                <NotesPlaceholder value={notesContent} onMount={() => mountEditor(true)} />
              )}
            </div>
            {/* Evaluation face: the parameter set that values the day */}
            <div ref={evalFaceRef} className="col-start-1 row-start-1 overflow-y-auto" style={{ backfaceVisibility: 'hidden', transform: 'rotateY(180deg)' }} inert={notesView !== 'evaluation' ? true : undefined}>
              {/* Add-parameter '+' — matte black, white thick +, above the Evaluation line, right margin */}
              <div className="flex justify-end mb-2">
                <button
                  onClick={() => setAddOpen((v) => !v)}
                  data-testid="param-add-toggle-btn" aria-label="Add a parameter" aria-expanded={addOpen}
                  title="Add a parameter"
                  className="w-9 h-9 rounded-full bg-black border border-[#262626] text-white text-[20px] font-bold leading-none flex items-center justify-center hover:bg-[#1a1a1a]"
                >
                  +
                </button>
              </div>
              <div data-testid="eval-panel" className="w-full rounded-xl border border-[#262626] bg-[#212121] px-4 py-3">
                <div className="flex items-center justify-between mb-2">
                  <span className="font-bold text-white text-[14px]">Evaluation</span>
                  <span className="flex items-center gap-2">
                    <span className="text-[11px] font-label-md text-white/50">
                      {ruleSummary.followed} followed · {ruleSummary.broke} broke · {ruleSummary.na} n/a
                    </span>
                    <span aria-live="polite" aria-label={`Evaluation total ${ruleSummary.total}`}
                      data-testid="rule-check-total"
                      className={`text-[13px] font-bold rounded-full px-2.5 py-0.5 tabular-nums ${ruleVerdict === 'positive' ? 'bg-[#22c55e] text-black' : ruleVerdict === 'negative' ? 'bg-[#ef4444] text-white' : 'bg-[#2f2f2f] text-white'}`}
                    >
                      {ruleSummary.total > 0 ? `+${ruleSummary.total}` : `${ruleSummary.total}`}
                    </span>
                  </span>
                </div>
                <div className="flex flex-col gap-1.5">
                  {evalParams.map((param) => {
                    const v = ruleScores[param.id] ?? 0;
                    if (editingParamId === param.id) {
                      return <ParamEditForm key={param.id} param={param} onSave={saveEditParameter} onCancel={cancelEditParameter} />;
                    }
                    return (
                      <div key={param.id} data-testid={`param-row-${param.id}`} tabIndex={0} title="Right-click or Shift+F10 to edit or delete parameter" aria-label={`${param.label}. Shift+F10 for edit or delete`} onContextMenu={(e) => openParamMenu(e, param.id)} onKeyDown={(e) => openMenuFromKeyboard(e, (ev) => openParamMenu(ev, param.id))} className="flex items-center justify-between gap-3">
                        <span className="font-bold text-white text-[13px]">{param.label}</span>
                        <span className="flex items-center gap-1 shrink-0" data-testid={`param-${param.id}`}>
                          <span className="flex items-center gap-1 mr-1">
                            <ParamPointsInput param={param} onCommit={setParameterPoints} />
                            <span className="text-[11px] text-white/50">pts</span>
                          </span>
                          <button aria-pressed={v === 1} aria-label={`${param.label}: followed, plus ${param.points} points`}
                            onClick={() => setRuleScore(param.id, 1)}
                            className={`text-[11px] font-bold rounded-full px-2 py-1 border ${v === 1 ? 'bg-white text-black border-white' : 'bg-black text-white/60 border-[#262626]'}`}
                          >
                            Followed +{param.points}
                          </button>
                          <button aria-pressed={v === -1} aria-label={`${param.label}: broke, minus ${param.points} points`}
                            onClick={() => setRuleScore(param.id, -1)}
                            className={`text-[11px] font-bold rounded-full px-2 py-1 border ${v === -1 ? 'bg-white text-black border-white' : 'bg-black text-white/60 border-[#262626]'}`}
                          >
                            Broke −{param.points}
                          </button>
                          <button aria-pressed={v === 0} aria-label={`${param.label}: not applicable`}
                            onClick={() => setRuleScore(param.id, 0)}
                            className={`text-[11px] font-bold rounded-full px-2 py-1 border ${v === 0 ? 'bg-white text-black border-white' : 'bg-black text-white/60 border-[#262626]'}`}
                          >
                            N/A
                          </button>
                        </span>
                      </div>
                    );
                  })}
                </div>
                {/* Add a parameter — opens under the list from the '+' button above */}
                {addOpen && <ParamAddForm onAdd={addCurrentParameter} />}
                <p className="text-[11px] text-white/60 mt-2">Right-click a parameter to edit or delete.</p>
              </div>
              {/* Right-click menu — Edit / Delete for one parameter */}
              {ctxMenu && (
                <div ref={ctxMenuRef} role="menu" aria-label="Parameter options" data-testid="param-ctx-menu" className="absolute z-50 bg-black border border-[#262626] rounded-lg p-1.5 flex flex-col gap-1 shadow-lg" style={{ left: ctxMenu.x, top: ctxMenu.y }}>
                  <button
                    role="menuitem"
                    onClick={() => { const p = evalParams.find((q) => q.id === ctxMenu.paramId); if (p) startEditParameter(p); }}
                    data-testid="param-ctx-edit"
                    className="text-[12px] font-bold text-white rounded-full px-3 py-1.5 border border-[#262626] hover:bg-[#2f2f2f] text-left"
                  >
                    Edit
                  </button>
                  <button
                    role="menuitem"
                    onClick={async () => {
                      const param = evalParams.find((p) => p.id === ctxMenu.paramId);
                      if (!await showConfirm(`Delete parameter "${param?.label ?? ''}"? Its scores on every day will no longer count.`)) return;
                      deleteParameter(ctxMenu.paramId); closeParamMenuAndReturn();
                    }}
                    data-testid="param-ctx-delete"
                    className="text-[12px] font-bold text-white rounded-full px-3 py-1.5 border border-[#262626] hover:bg-[#2f2f2f] text-left"
                  >
                    Delete
                  </button>
                </div>
              )}
            </div>
          </div>
        </section>
      </main>

    </div>
  );
}
