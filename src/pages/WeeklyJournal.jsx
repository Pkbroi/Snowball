import { useState, useCallback, useRef, useEffect, useLayoutEffect, useImperativeHandle, forwardRef, memo, useMemo, lazy, Suspense } from 'react';
import { showAlert, showConfirm } from '../components/appDialogQueue.js';
import { useNavigate, useSearchParams, useLocation } from 'react-router-dom';
import { createPortal } from 'react-dom';
import { Virtuoso } from 'react-virtuoso';
import { trades } from '../data/trades.js';
import {
  parseSearchQuery,
  dayMatchesQuery,
  dayOutlineMatchesQuery,
  remarksMatchQuery,
} from '../data/searchQuery.js';
import {
  setStoredImg, getStoredThumb,
  getRemarks, setRemarks, getRemarksPreview,
  getWeekLabel, setWeekLabel,
  getExtraWeeks, setExtraWeeks, deleteWeekData,
  exportDatabaseBlob, prepareBackupImport, verifyBackup, importPreparedBackup, formatDatabase, deleteDataset, deleteIndex, getTradeDate,
  getDatasets, getCurrentDataset, createDataset, switchDataset, renameIndex, datasetLabel,
  getGroups, createGroup, deleteGroup, renameGroup, scanGroupMatches, scanGroupCounts, scanIndexStack, flushAllWeekDocs, getStoredThumbFor, retainGroupThumb, releaseGroupThumb,
  getEvents, createEvent, deleteEvent, renameEvent,
  subscribeThumbsForWeek, setThumbPriorityWeeks, cancelThumbLoad, setVisibleThumbWeeks, isVisibleThumbWeek,
  retainThumbUrl, releaseThumbUrl, noteGridScroll, hintCrossYearPredecode,
  preloadMediumIntent, scheduleVisibleMediumPreload, getSearchIndex, flushWeekDoc, normalizeRichTextHtml,
  hasStoredThumb, hasStoredChart, loadThumb, scheduleThumbEviction, cancelThumbEviction,
  getRuleScores, getParameters, onWeekSaveStatus, setAnnotations, collectIndexTags, healThumbTier, healGroupThumbTier, getSearchDataVersion
} from '../data/storage.js';
import { scoreParamMap, scoreVerdict } from '../data/rules.js';
import { idxSlug } from '../utils/slug.js';
import { handleKbNav, installRovingGrids } from '../utils/kbNav.js';
import { sanitizeRichTextHtml, createBlobInlineQueue } from '../data/sanitizeHtml.js';
import { trackDownload, onDownloadDone } from '../data/downloadFeedback.js';
import { readLastExport, recordLastExport, formatLastExport, formatBackupSize } from '../data/backupTrust.js';
import { useDialogTrap, openMenuFromKeyboard, useMenuPattern } from '../components/useDialogTrap.js';
import { readViewState, writeViewState, removeViewState } from '../data/viewState.js';

/* Package 2 (lazy EventGrid): the event grid + lightbox chunk is
 * no longer parsed on every launch — most launches open on the
 * journal. Prefetch on intent (hover/focus of the Indices/Events
 * control or an event row) and on idle after first paint when
 * events exist, so by click time the chunk is resident. A
 * restored event mode on startup renders the Suspense fallback
 * below (the event panel's own "Loading event…" look) — never
 * the journal grid — for the one local chunk read. */
let eventGridPromise = null;
const preloadEventGrid = () => {
  if (!eventGridPromise) {
    eventGridPromise = import('./EventGrid.jsx');
    eventGridPromise.catch(() => {});
  }
  return eventGridPromise;
};
const EventGrid = lazy(preloadEventGrid);
function EventGridFallback() {
  return (
    <div role="status" data-testid="event-grid-loading"
      className="bg-[#212121] border border-[#262626] rounded-xl shadow-sm flex flex-col h-full min-h-[240px]">
      <div className="py-16 text-center text-on-surface-variant font-label-md text-label-md">Loading event…</div>
    </div>
  );
}

/* Header dropdown anchor (menu-clipping fix): the header scrolls
   horizontally at narrow widths (round 12), and overflow-x:auto
   makes overflow-y compute to auto too — absolutely-positioned
   menus inside it were clipped to the 48px header, open in the
   DOM but invisible. Menus now portal to <body> at fixed
   coordinates from their anchor's rect, recomputed on
   resize/scroll while open. */
function useAnchorRect(open, ref) {
  const [rect, setRect] = useState(null);
  useLayoutEffect(() => {
    if (!open) { setRect(null); return undefined; }
    // Round 19 (B-M6): scroll fires per tick and the state lives in
    // the journal root for groups/autocomplete — unthrottled, every
    // tick re-rendered the whole page. Coalesce to one update per
    // frame and bail when the rect is unchanged (grid scroll does
    // not move a header anchor at all).
    let raf = 0;
    const apply = () => {
      raf = 0;
      if (!ref.current) return;
      const next = ref.current.getBoundingClientRect();
      setRect((prev) => (prev
        && prev.left === next.left && prev.top === next.top
        && prev.width === next.width && prev.height === next.height
        ? prev : next));
    };
    const update = () => { if (!raf) raf = requestAnimationFrame(apply); };
    apply();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [open, ref]);
  return rect;
}

/* Round 20 (B-M3): the search box owns its draft + autocomplete
   state. Draft keystrokes used to re-render the whole journal root
   (header, menus, Virtuoso props) because searchDraft lived there;
   now only this box re-renders, and the committed query reaches the
   parent after the same 100ms debounce. The parent mirrors the
   draft into a ref (for "save current search as group", read when
   that menu opens) and clears via the imperative handle. */
const SearchBox = forwardRef(function SearchBox({ committed, onCommit, disabled, draftRef, placeholder = 'Search… tag=(gapup+loss) + loss', title }, ref) {
  const [draft, setDraft] = useState(committed);
  const timerRef = useRef(null);
  const inputRef = useRef(null);
  const [acTags, setAcTags] = useState([]);
  const [acOpen, setAcOpen] = useState(false);
  const [acIndex, setAcIndex] = useState(0);
  const [acToken, setAcToken] = useState(null); // { start, end, items }
  const acListRef = useRef(null);
  // Round 27 autocomplete races: a load generation (only the
  // latest load may land), an Escape-dismissed flag (a late tag
  // load must not reopen suggestions the user just dismissed),
  // and the blur timer held in a ref so refocus/typing cancels it.
  const acLoadGenRef = useRef(0);
  const acDismissedRef = useRef(false);
  const acBlurTimerRef = useRef(null);
  const acMenuRect = useAnchorRect(acOpen && !!acToken, inputRef);
  // Outside press closes the suggestions at once (2026-12-28, same
  // rule as every dropdown): the input's blur timeout alone left
  // the list up for 120ms — and indefinitely when the press landed
  // somewhere that never took focus. Presses in the input or on a
  // suggestion are the pick/typing path and stay; the press itself
  // is untouched, so the clicked control still works.
  useEffect(() => {
    if (!acOpen) return undefined;
    const onPointerDown = (e) => {
      if (inputRef.current?.contains(e.target)) return;
      if (acListRef.current?.contains(e.target)) return;
      setAcOpen(false);
      setAcToken(null);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [acOpen]);

  const setDraftBoth = useCallback((val) => {
    setDraft(val);
    if (draftRef) draftRef.current = val;
  }, [draftRef]);
  const handleChange = useCallback((val) => {
    setDraftBoth(val);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      onCommit(val);
    }, 100);
  }, [onCommit, setDraftBoth]);
  const clear = useCallback(() => {
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    setDraftBoth('');
    onCommit('');
  }, [onCommit, setDraftBoth]);
  useImperativeHandle(ref, () => ({ clear }), [clear]);
  // Draft follows the committed query when it changes elsewhere
  // (back/forward, dataset switch) — unless a commit is pending.
  useEffect(() => {
    if (timerRef.current) return;
    setDraftBoth(committed);
  }, [committed, setDraftBoth]);
  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    if (acBlurTimerRef.current) clearTimeout(acBlurTimerRef.current);
    acLoadGenRef.current++; // no load lands after unmount
  }, []);

  const acLoad = useCallback(() => {
    const gen = ++acLoadGenRef.current;
    const datasetId = getCurrentDataset().id;
    collectIndexTags().then((tags) => {
      if (acLoadGenRef.current !== gen) return; // superseded load
      if (getCurrentDataset().id !== datasetId) {
        // Dataset switched mid-load: these are the previous
        // index's tags — reload for the current one instead of
        // populating stale suggestions.
        acLoad();
        return;
      }
      setAcTags(tags);
    }).catch(() => {});
  }, []);
  const acCompute = useCallback((value, cursor, tags) => {
    const before = value.slice(0, cursor);
    const m = before.match(/[^\s+,()]*$/);
    const token = m ? m[0] : '';
    const start = cursor - token.length;
    if (!token) { setAcOpen(false); setAcToken(null); return; }
    const lower = token.toLowerCase();
    let items = [];
    let tokenStart = start;
    if (lower.startsWith('tag=')) {
      const prefix = lower.slice(4);
      tokenStart = start + 4; // picking replaces only the tag part
      items = tags.filter((x) => x.name.startsWith(prefix));
    } else if (lower.includes('=')) {
      setAcOpen(false); setAcToken(null); return; // rem= etc: not tags
    } else {
      if ('tag='.startsWith(lower)) items.push({ name: 'tag=', count: null });
      items = items.concat(tags.filter((x) => x.name.startsWith(lower)));
    }
    items = items.slice(0, 8);
    if (items.length === 0) { setAcOpen(false); setAcToken(null); return; }
    // Round 24 B13: a bare-token tag pick inserts tag=<name> (the
    // suggestion searches BY that tag) — unless already inside a
    // tag=(...) group, where the bare name is the correct syntax.
    const inTagGroup = /tag=\([^)]*$/.test(value.slice(0, start).toLowerCase());
    const bareTag = tokenStart === start && !inTagGroup;
    setAcToken({ start: tokenStart, end: cursor, items, bareTag });
    setAcIndex(0);
    setAcOpen(true);
  }, []);
  useEffect(() => {
    const el = inputRef.current;
    if (el && document.activeElement === el && draft && !acDismissedRef.current) {
      acCompute(draft, el.selectionStart ?? draft.length, acTags);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [acTags]);
  const acPick = useCallback((item) => {
    if (!acToken) return;
    const insert = item.name === 'tag=' ? 'tag='
      : acToken.bareTag ? `tag=${item.name} ` : `${item.name} `;
    const next = draft.slice(0, acToken.start) + insert + draft.slice(acToken.end);
    handleChange(next);
    if (item.name === 'tag=') {
      const items = acTags.slice(0, 8);
      if (items.length) { setAcToken({ start: acToken.start + 4, end: acToken.start + 4, items }); setAcIndex(0); setAcOpen(true); }
      else { setAcOpen(false); setAcToken(null); }
    } else { setAcOpen(false); setAcToken(null); }
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (el) { el.focus(); const pos = acToken.start + insert.length; el.setSelectionRange(pos, pos); }
    });
  }, [acToken, draft, handleChange, acTags]);
  const acKeyDown = useCallback((e) => {
    if (!acOpen || !acToken) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); setAcIndex((i) => (i + 1) % acToken.items.length); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setAcIndex((i) => (i - 1 + acToken.items.length) % acToken.items.length); }
    else if (e.key === 'Enter') { e.preventDefault(); acPick(acToken.items[acIndex]); }
    // Round 24 B13: Tab leaves the field (closing suggestions)
    // instead of being trapped into picking one.
    else if (e.key === 'Tab') { setAcOpen(false); setAcToken(null); }
    else if (e.key === 'Escape') { e.preventDefault(); acDismissedRef.current = true; setAcOpen(false); }
  }, [acOpen, acToken, acIndex, acPick]);

  return (
    <div className="relative flex items-center w-full max-w-sm min-w-[150px]">
      <span aria-hidden="true" className="material-symbols-outlined absolute left-3 text-white text-[18px] pointer-events-none">search</span>
      <input
        ref={inputRef}
        type="text"
        role="combobox" aria-label="Search journal" aria-expanded={acOpen && !!acToken}
        aria-controls="search-autocomplete-listbox"
        aria-activedescendant={acOpen && acToken ? `ac-option-${acIndex}` : undefined}
        aria-autocomplete="list"
        data-testid="search-input"
        value={draft}
        disabled={disabled}
        title={disabled ? 'Search does not apply inside a saved group' : title}
        onFocus={() => {
          if (acBlurTimerRef.current) { clearTimeout(acBlurTimerRef.current); acBlurTimerRef.current = null; }
          acLoad();
        }}
        onBlur={() => {
          if (acBlurTimerRef.current) clearTimeout(acBlurTimerRef.current);
          acBlurTimerRef.current = setTimeout(() => {
            acBlurTimerRef.current = null;
            // A blur/refocus/type inside the window must not have
            // this stale timer close fresh suggestions.
            if (document.activeElement !== inputRef.current) setAcOpen(false);
          }, 120);
        }}
        onKeyDown={acKeyDown}
        onChange={(e) => { acDismissedRef.current = false; handleChange(e.target.value); acCompute(e.target.value, e.target.selectionStart ?? e.target.value.length, acTags); }}
        className="w-full bg-black rounded-full border border-black py-1.5 pl-9 pr-8 text-white font-bold placeholder:text-white/50 focus:outline-none focus:ring-2 focus:ring-primary focus:border-transparent font-body-md text-body-md text-[13px] disabled:opacity-40"
        placeholder={placeholder}
      />
      {draft && (
        <button onClick={clear} aria-label="Clear search" title="Clear search" disabled={disabled}
          className="sb-hit-24 absolute right-2 text-white hover:text-primary transition-colors disabled:opacity-40">
          <span aria-hidden="true" className="material-symbols-outlined text-[16px]">close</span>
        </button>
      )}
      {acOpen && acToken && acMenuRect && createPortal(
        <div ref={acListRef} id="search-autocomplete-listbox" role="listbox" aria-label="Tag suggestions" data-testid="search-autocomplete" style={{ position: 'fixed', left: acMenuRect.left, top: acMenuRect.bottom + 6, width: acMenuRect.width }} className="sb-glass-dialog z-50 py-1 overflow-hidden">
          {acToken.items.map((item, i) => (
            <button
              key={item.name} id={`ac-option-${i}`} role="option" aria-selected={i === acIndex} tabIndex={-1}
              data-testid={`ac-item-${item.name}`}
              onMouseDown={(e) => { e.preventDefault(); acPick(item); }}
              onMouseEnter={() => setAcIndex(i)}
              className={`flex w-full items-center justify-between px-3 py-1.5 text-left text-[13px] font-bold transition-colors ${i === acIndex ? 'bg-[#2f2f2f] text-white' : 'text-white/80'}`}
            >
              <span>{item.name}</span>
              {item.count !== null && <span className="text-[11px] text-white/60 tabular-nums">{item.count}</span>}
            </button>
          ))}
        </div>, document.body)}
    </div>
  );
});

// Round 19 (B-M2): group / all-years scan results cached at module
// level so returning from a cell (route remount) paints the same
// rows immediately instead of rescanning + deep-cloning. Keyed by
// storage's search-data version: any edit that can change
// membership bumps it, so a hit is never stale. Result identity is
// stable, which also keeps row memoisation alive across returns.
const uiScanCache = new Map(); // key -> { version, promise, result }
function cachedUiScan(key, run) {
  const version = getSearchDataVersion();
  const hit = uiScanCache.get(key);
  if (hit && hit.version === version) return hit.promise;
  const entry = { version, result: undefined, promise: null };
  entry.promise = Promise.resolve().then(run).then((result) => {
    entry.result = result;
    return result;
  });
  entry.promise.catch(() => { if (uiScanCache.get(key) === entry) uiScanCache.delete(key); });
  uiScanCache.set(key, entry);
  if (uiScanCache.size > 4) uiScanCache.delete(uiScanCache.keys().next().value);
  return entry.promise;
}
function peekUiScan(key) {
  const hit = uiScanCache.get(key);
  return hit && hit.version === getSearchDataVersion() ? hit.result : undefined;
}

// Weekday slots in column order. Rows align days BY NAME (round 8
// LOW33), like the group view already did: a week whose stored days
// are shuffled or missing one must still put Wednesday under
// Wednesday, with an empty placeholder in the missing slot.
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
const EMPTY_DAY_SET = new Set(); // stable identity for row memo (B-M4)
const daysByWeekday = (days, placeholder) =>
  WEEKDAYS.map((name) => (days ?? []).find((d) => d.day === name) ?? placeholder(name));

// Matched count, one unit everywhere: DAYS matching the whole query
// (round 8 MED11). The journal header used to count weeks, the
// group header counted day-outline matches (a rem=-only group read
// "0 matched" over visible rows), and the groups dropdown counted
// full-query days — three numbers for one thing. A rem= term is
// true for every day of its week, so a week matched by a
// remarks-only branch counts all five days, exactly as the
// dropdown's scan counts them; other weeks count the matching
// days the scan returned.
function countGroupMatchedDays(weeks, parsed) {
  // Round 12: count what is actually shown as matched — day-outline
  // matches, plus ONE per week matched only by a rem= branch (its
  // five day cells are empty gaps; counting them read "5 matched"
  // over a row of gaps).
  let n = 0;
  for (const w of weeks ?? []) {
    const remarks = w.days?.find((d) => d.remarks)?.remarks ?? '';
    let days = 0;
    for (const d of w.days ?? []) {
      if (dayOutlineMatchesQuery(parsed, {
        tags: (d.tags ?? []).map((t) => String(t).toLowerCase()),
        notes: String(d.notes ?? '').toLowerCase(), remarks,
      })) days++;
    }
    n += days > 0 ? days : (remarksMatchQuery(parsed, remarks) ? 1 : 0);
  }
  return n;
}

/* ── Evaluation report face ──
   The back of a day cell in Evaluation view: the day's total score,
   one ✓ / ✗ / – chip per parameter (hover shows the parameter name),
   and the followed/broke count. Green when the total is above zero,
   red when below, grey when unscored or zero. */
const EvalReportFace = memo(function EvalReportFace({ scores, params: paramsProp }) {
  // Cross-year cells pass their own dataset's set; the normal grid
  // passes nothing and reads the current dataset's set, as before.
  const params = paramsProp ?? getParameters();
  const { total, followed, broke, answered } = scoreParamMap(params, scores);
  const verdict = scoreVerdict(params, scores);
  return (
    <div
      className={`absolute inset-0 rounded border flex flex-col items-center justify-center gap-[calc(2px*var(--tz))] overflow-hidden ${verdict === 'positive' ? 'bg-[#22c55e]/15 border-[#22c55e]/70' : verdict === 'negative' ? 'bg-[#ef4444]/15 border-[#ef4444]/70' : 'bg-surface-container-lowest border-outline-variant/50'}`}
      style={{ backfaceVisibility: 'hidden', transform: 'rotateY(180deg)' }}
    >
      {answered === 0 ? (
        <span className="text-white/60 font-label-md text-[calc(9px*var(--tz))] uppercase tracking-wide text-center px-[calc(4px*var(--tz))]">Not scored yet</span>
      ) : (
        <>
          <span
            className={`font-bold tabular-nums leading-none ${verdict === 'positive' ? 'text-[#22c55e]' : verdict === 'negative' ? 'text-[#ef4444]' : 'text-white'}`}
            style={{ fontSize: 'calc(24px*var(--tz))' }}
          >
            {total > 0 ? `+${total}` : `${total}`}
          </span>
          <span className="flex flex-wrap items-center justify-center gap-[calc(2px*var(--tz))] px-[calc(4px*var(--tz))]">
            {params.map((param) => {
              const v = scores[param.id] ?? 0;
              return (
                <span
                  key={param.id}
                  title={`${param.short}: ${v === 1 ? 'followed' : v === -1 ? 'broke' : 'n/a'}`}
                  className={`w-[calc(15px*var(--tz))] h-[calc(15px*var(--tz))] flex items-center justify-center rounded-[calc(3px*var(--tz))] font-bold ${v === 1 ? 'bg-[#22c55e] text-black' : v === -1 ? 'bg-[#ef4444] text-white' : 'bg-[#2f2f2f] text-white/50'}`}
                  style={{ fontSize: 'calc(10px*var(--tz))' }}
                >
                  {v === 1 ? '✓' : v === -1 ? '✗' : '–'}
                </span>
              );
            })}
          </span>
          <span className="font-label-md text-[calc(9px*var(--tz))] text-white/50">
            {followed} followed · {broke} broke
          </span>
        </>
      )}
    </div>
  );
});

/* Evaluation score for a day cell's aria-label (invisible batch):
   the report face is visual only, so the label carries the same
   total / followed / broke the face shows. Empty outside
   Evaluation view, where the chart face is what is shown. */
function evaluationAria(evaluation, scores, params) {
  if (!evaluation) return '';
  const { total, followed, broke, answered } = scoreParamMap(params ?? getParameters(), scores ?? {});
  if (answered === 0) return ', evaluation not scored yet';
  return `, evaluation score ${total > 0 ? `+${total}` : total}, ${followed} followed, ${broke} broke`;
}

/* Round 14 flip faces: only the shown face is mounted at rest (both
   faces used to mount in every cell — chart img + report DOM in
   Charts mode, report + hidden img decode in Evaluation). On toggle
   both mount, the rotation starts next frame, and the hidden face
   unmounts once the 0.6s flip settles.
   Round 21 B-M5: at small zoom a toggle flips 100+ mounted cells —
   100+ simultaneous preserve-3d layers with glass shadows. Flips
   starting in the same burst are counted; past FLIP_ANIMATE_MAX
   the swap is instant (one face, no rotation), so a screenful at
   normal zoom still flips and a wall of cells at 50% just swaps.
   Reduced-motion swaps instantly too. */
const FLIP_ANIMATE_MAX = 40;
let flipBurst = { at: 0, count: 0 };
function FlipBox({ evaluation, className, front, back }) {
  const [shown, setShown] = useState(evaluation);
  const [animating, setAnimating] = useState(false);
  const [instant, setInstant] = useState(false);
  const shownRef = useRef(evaluation);
  const timerRef = useRef(null);
  useEffect(() => {
    // Round 27: a previous flip's settle timer must not fire
    // mid-retoggle (it set animating=false and unmounted the
    // hidden face early — a snap), including on the instant /
    // reduced-motion swap path below.
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    if (evaluation === shownRef.current) return undefined;
    const now = performance.now();
    if (now - flipBurst.at > 120) flipBurst = { at: now, count: 0 };
    flipBurst.count++;
    const reduced = typeof window !== 'undefined'
      && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced || flipBurst.count > FLIP_ANIMATE_MAX) {
      shownRef.current = evaluation;
      setInstant(true);
      setShown(evaluation);
      setAnimating(false);
      return undefined;
    }
    setInstant(false);
    setAnimating(true);
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        shownRef.current = evaluation;
        setShown(evaluation);
      });
    });
    timerRef.current = setTimeout(() => { timerRef.current = null; setAnimating(false); }, 750);
    return () => { cancelAnimationFrame(raf1); if (raf2) cancelAnimationFrame(raf2); };
  }, [evaluation]);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
  // Scroll round D: perspective/preserve-3d ONLY while flipping.
  // At rest the shown face is the only mounted face and renders
  // flat (.flip-resting in index.css un-rotates it) — 45 resting
  // 3D layers with glass shadows were pure raster cost per frame.
  const flipping = animating && !instant;
  return (
    <div
      className={`${className}${flipping ? '' : ' flip-resting'}`}
      style={flipping
        ? { transformStyle: 'preserve-3d', transform: `perspective(900px) rotateY(${shown ? 180 : 0}deg)`, transition: 'transform 0.6s ease' }
        : undefined}
    >
      {(!shown || animating) && front}
      {(shown || animating) && back}
    </div>
  );
}



/* ═══════════════════════════════════════════
   Remarks Modal
═══════════════════════════════════════════ */

// The remarks editor (~200KB Quill) loads only when a remarks modal is
// opened (perf step 8) — WeeklyJournal never imports react-quill-new,
// so the journal's initial load carries no editor bundle.
const RemarksEditor = lazy(() => import('./RemarksEditor.jsx'));

// Round 26 B-M2: remarks blob: conversion goes through the shared
// per-key queue (like detail/event notes). Module-level, keyed by
// week: closing and reopening the modal mid-conversion, then
// typing a newer edit, cancels the stale conversion instead of
// it overwriting the newer text when it lands.
const remarksBlobInlineQueue = createBlobInlineQueue();

function RemarksModal({ trade, onClose }) {
  const dialogRef = useDialogTrap();
  // B-M7: uncontrolled editor (like notes) — content is the mount
  // value only; editorKey remounts it solely when a blob: embed was
  // inlined to data: and the editor must show the converted HTML.
  const [content, setContent] = useState(() => sanitizeRichTextHtml(getRemarks(trade.id) ?? trade.remarks ?? ''));
  const [editorKey, setEditorKey] = useState(0);
  const [saveStatus, setSaveStatus] = useState('');
  const timeoutRef = useRef(null);

  // Same mount echo as the detail page's notes (see persistNotes in
  // TradeDetail.jsx): Quill re-serialises the loaded remarks on mount
  // (plain spaces → &nbsp;) and fires onChange for it, so opening the
  // modal used to rewrite the stored remarks without the user typing.
  // Only persist — and only flash the save status — on a real change.
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  // B-M7: cached stored-side normalisation (see persistNotes).
  const remarksNormCacheRef = useRef({ raw: null, norm: null });
  const handleChange = (val) => {
    const save = (html) => {
      const storedRaw = getRemarks(trade.id) ?? '';
      if (html === storedRaw) return;
      const cache = remarksNormCacheRef.current;
      if (cache.raw !== storedRaw) { cache.raw = storedRaw; cache.norm = normalizeRichTextHtml(storedRaw); }
      const norm = normalizeRichTextHtml(html);
      if (norm === cache.norm) return;
      setRemarks(trade.id, html);
      cache.raw = html; cache.norm = norm;
      flashSaving();
    };
    // A-M15 + round 26 B-M2: inline live blob: embeds to data:
    // before storage (stored blob: URLs die on reload) through
    // the shared queue — the old hand-rolled loop only re-checked
    // its latest value for edits that also entered the blob
    // branch, so deleting the image / typing a later non-blob
    // edit saved directly and the older conversion then landed
    // stale HTML over it. A non-blob edit now cancels the
    // pending conversion for this week; a conversion failure
    // shows Save failed instead of vanishing.
    if (/blob:/i.test(val)) {
      remarksBlobInlineQueue.push(trade.id, val, (inlined) => {
        if (mountedRef.current) { setContent(inlined); setEditorKey((k) => k + 1); }
        save(inlined);
      }, () => {
        if (!mountedRef.current) return;
        if (timeoutRef.current) clearTimeout(timeoutRef.current);
        setSaveStatus('Save failed');
      });
      return;
    }
    remarksBlobInlineQueue.cancel(trade.id);
    save(val);
  };
  const flashSaving = () => {

    setSaveStatus('Saving...');
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    timeoutRef.current = setTimeout(() => {
      setSaveStatus('Saved ✓');
      timeoutRef.current = setTimeout(() => setSaveStatus(''), 2000);
    }, 500);
  };

  // Escape closes
  useEffect(() => {
    const fn = (e) => {
      // Don't close if escaping out of Quill's link tooltip etc, but simple escape is fine if we aren't focused.
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', fn);
    return () => document.removeEventListener('keydown', fn);
  }, [onClose]);

  // Scan fix #3: same "Save failed" warning as the detail header — a
  // failed remarks write shows red in the modal until a later write
  // succeeds, instead of the old always-"Saved ✓".
  useEffect(() => onWeekSaveStatus((failed) => {
    if (failed.length > 0) {
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
      setSaveStatus('Save failed');
    } else {
      setSaveStatus((prev) => (prev === 'Save failed' ? '' : prev));
    }
  }), []);

  const weekLabel = getWeekLabel(trade.id) ?? { weekStart: trade.weekStart, weekEnd: trade.weekEnd };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/20 flex items-center justify-center p-4"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        ref={dialogRef} role="dialog" aria-modal="true" aria-label="Remarks"
        className="sb-glass-dialog w-full max-w-4xl flex flex-col animate-expand remarks-modal-container"
        style={{ maxHeight: '90vh' }}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-xl pt-xl pb-md shrink-0">
          <div className="flex items-center gap-3 flex-wrap">
            <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-on-surface-variant">calendar_month</span>
            <span className="font-label-md text-label-md text-on-surface-variant">
              {weekLabel.weekStart} – {weekLabel.weekEnd}
            </span>
            <span className="text-outline-variant">·</span>
            <span className="font-label-md text-label-md text-on-surface">Remarks</span>
            
            <div className="ml-4 w-16 text-left">
              <span aria-live="polite" className={`text-[11px] font-label-md transition-opacity duration-300 ${saveStatus === 'Save failed' ? 'text-[#dc2626]' : saveStatus === 'Saving...' ? 'text-on-surface-variant' : 'text-primary'}`}>
                {saveStatus}
              </span>
            </div>
          </div>
          <button
            onClick={onClose} aria-label="Close remarks"
            className="flex items-center justify-center w-8 h-8 rounded-full bg-[#212121] border border-[#262626] text-on-surface hover:bg-surface-bright transition-colors shrink-0"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[18px]">close</span>
          </button>
        </div>
        <div className="border-t border-[#262626] mx-xl shrink-0" />

        {/* Rich editor */}
        <div className="flex-1 overflow-y-auto p-4 custom-scrollbar">
          <Suspense fallback={<div className="h-full min-h-[350px] text-on-surface-variant px-3 py-2">Loading editor…</div>}>
            <RemarksEditor key={editorKey} value={content} onChange={handleChange} />
          </Suspense>
        </div>
      </div>
    </div>
  );
}

/* ═══════════════════════════════════════════
   OutcomeBadge
═══════════════════════════════════════════ */
const OutcomeBadge = memo(function OutcomeBadge({ outcome }) {
  if (!outcome) return null;
  return (
    <div className={`absolute top-[calc(4px*var(--tz))] right-[calc(4px*var(--tz))] px-[calc(4px*var(--tz))] rounded text-[calc(9px*var(--tz))] font-label-md border border-[#262626]/50 z-10 ${
      outcome === 'W' ? 'bg-[#2f2f2f] text-white' : 'bg-[#2f2f2f] text-white'
    }`}>
      {outcome}
    </div>
  );
});

/* ═══════════════════════════════════════════
   DayCell
═══════════════════════════════════════════ */


// Date capsule (2026-12-23, screenshot-approved): black liquid-glass
// pill, top-right of a cell, bold white "Dec 2" — shown only when a
// date was selected for that day in the detail page.
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
function fmtCapsuleDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso ?? ''));
  if (!m) return '';
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const mon = MONTHS[mo - 1];
  // Round 12: reject impossible dates (2026-02-30, day 99) instead
  // of rendering them; a stored invalid date shows no capsule.
  if (!mon || d < 1 || d > new Date(y, mo, 0).getDate()) return '';
  return `${mon} ${d}`;
}
function DateCapsule({ iso, belowBadge = false }) {
  const label = fmtCapsuleDate(iso);
  if (!label) return null;
  return (
    <div
      data-testid="date-capsule"
      aria-hidden="true"
      className="absolute z-[5] pointer-events-none rounded-full text-white font-bold"
      style={{
        // Round 12: sit below the outcome badge when one is present
        // (same corner — the capsule used to hide underneath it).
        top: belowBadge ? 'calc(20px * var(--tz, 1))' : 'calc(4px * var(--tz, 1))', right: 'calc(4px * var(--tz, 1))',
        padding: 'calc(1.5px * var(--tz, 1)) calc(5px * var(--tz, 1))',
        fontSize: 'calc(6px * var(--tz, 1))', lineHeight: 1.25, letterSpacing: '0.02em',
        background: '#000000',
        
        border: '1px solid rgba(255,255,255,0.18)',
        
      }}
    >{label}</div>
  );
}

// Round 19 (B-M1 mitigation) + scroll round B: thumb URLs already
// decoded once, as a BOUNDED LRU — the old Set was cleared
// wholesale past 600 entries, so a long journal re-faded every
// cell. The grid no longer fades at all (below); this record is
// kept bounded so decoded-URL knowledge survives remounts without
// growing for the session.
const loadedThumbUrls = new Map(); // url -> true, oldest first
const LOADED_THUMB_URLS_MAX = 1200;
const markThumbUrlLoaded = (url) => {
  if (!url) return;
  loadedThumbUrls.delete(url);
  loadedThumbUrls.set(url, true);
  while (loadedThumbUrls.size > LOADED_THUMB_URLS_MAX) {
    loadedThumbUrls.delete(loadedThumbUrls.keys().next().value);
  }
};
/* Scroll round A: neutral loading skeleton for a cell whose chart
 * exists but whose thumbnail is not resident yet — distinct from
 * "No Trade" (truly empty). Static (no pulse animation to raster
 * per cell while scrolling). */
/* Scroll round B: row height is deterministic — day cells are
 * aspect-ratio boxes in fixed columns (80 + 5×minmax(225,1fr) +
 * 260, all ×zoom), remarks are line-capped below cell height.
 * Seeding Virtuoso with it (defaultItemHeight) stops per-row
 * measurement corrections / scrollbar drift, and overscan scales
 * in ROWS (4–6/side) at every zoom instead of fixed px. */
const gridRowHeight = (containerWidth, zoom) => {
  const col = Math.max(225, (Math.max(containerWidth || 1465, 1465) - 342) / 5); // -2: grid border
  return col * (1000 / 1916) * zoom;
};
function ChartSkeleton() {
  return (
    <div data-testid="chart-skeleton" aria-hidden="true"
      className="absolute inset-0 rounded bg-[#161616]"
      style={{ boxShadow: 'inset 0 0 0 1px rgba(255,255,255,0.06), inset 0 1px 0 rgba(255,255,255,0.08)' }} />
  );
}
const DayCell = memo(function DayCell({ day, weekId, weekStart, weekEnd, remarks, searchRef, matchesSearch = false, searchActive = false, thumbsVersion, evaluation = false, rowIndex = 0, colIndex = 0 }) {
  const navigate = useNavigate();
  // Synchronous, zero-latency retrieval from pre-cached memory!
  // NOTE: this is intentionally the 480px THUMBNAIL, not the full image.
  // The grid must never decode full-res charts (that was the scroll-jank
  // cause in the old lazy-load path). The full image is loaded only when
  // navigating to the detail page — see goToDetail() below.
  const [cellImg, setCellImg] = useState(() => getStoredThumb(weekId, day.day) || day.img || null);
  const healedThumbRef = useRef(null); // A-M1: heal each broken thumb URL at most once
  // Scroll round A: chart-exists is known from the init key scan
  // (chartKnown) before first paint, so a not-yet-loaded thumb
  // shows the skeleton, never "No Trade". Recomputed per render:
  // upload/delete flip it via storage, and this cell re-renders on
  // its week's thumb notification.
  const chartExists = !!day.img || hasStoredChart(weekId, day.day) || hasStoredThumb(weekId, day.day);
  const [dragging, setDragging] = useState(false);
  const cellRef = useRef(null);

  // Sync if stored thumbnail or day image changes — or when this week's
  // thumbnails stream in (its per-week thumbsVersion bumps, round-2
  // improvement 1); other weeks' arrivals don't touch this cell.
  useEffect(() => {
    // Round 8 LOW32: a search gap cell renders nothing — don't load
    // (or stream in) its thumbnail until it matches again.
    if (searchActive && !matchesSearch) return;
    const current = getStoredThumb(weekId, day.day) || day.img || null;
    setCellImg(current);
    // Round-2 improvement 4: if this cell's thumb was evicted while it
    // was off-screen, reload it from IndexedDB. The trigger is "thumb
    // Blob missing but known to exist" — not "no image at all" — because
    // the full-image fallback above must never become the grid's image:
    // decoding full-res charts is what made scrolling janky.
    // Load through the bounded prioritised queue when the chart
    // exists but its thumb is not resident — evicted thumbs AND
    // legacy charts whose thumb was never created (loadThumb
    // regenerates those; the grid never falls back to full-res).
    if (!current && (hasStoredThumb(weekId, day.day) || hasStoredChart(weekId, day.day))) {
      loadThumb(weekId, day.day).catch(() => {});
    }
  }, [weekId, day.day, day.img, thumbsVersion, searchActive, matchesSearch]);

  // Lazy thumbnail URLs (perf step 7) + off-screen eviction (round-2
  // improvement 4): when this row scrolls out of view Virtuoso unmounts
  // it — drop its object URL so off-screen thumbnails don't stay in
  // memory, and schedule its Blob for eviction after a 30 s grace
  // period. A remount (zoom change, quick scroll-back) cancels the
  // pending eviction, so the image stays instant. Skipped while the
  // detail page is open: goToDetail handed this very URL to the
  // detail page as its placeholder, and revoking it would blank
  // that image. (HashRouter keeps the route in location.hash: '#/trade/…'.)
  useEffect(() => {
    cancelThumbEviction(weekId, day.day);
    retainThumbUrl(weekId, day.day); // round C: mounted URL retention
    return () => {
      releaseThumbUrl(weekId, day.day);
      cancelThumbLoad(weekId, day.day); // round A: drop unmounted completion
      if (!window.location.hash.startsWith('#/trade/')) {
        // Round 19 (B-M1): do NOT revoke the thumb URL on unmount —
        // a zoom remount (or quick scroll-back) reuses the same URL
        // and its decoded bitmap. scheduleThumbEviction still
        // revokes + drops the Blob after the 30s grace if the cell
        // stays away, so retention stays bounded.
        scheduleThumbEviction(weekId, day.day);
      }
    };
  }, [weekId, day.day]);

  // Hover/focus-intent preload (perf step 9, Package 2 P8): the
  // detail page shows the 1600px medium inline, so if the user
  // pauses on a cell (~100ms — a deliberate hover or keyboard
  // focus, not a scroll-by / arrow pass), queue its medium now
  // and opening the trade feels instant. The bounded intent
  // queue in storage yields while scrolling, so intent during a
  // fling waits for the lull instead of competing (and drops if
  // stale). Timer cancelled on leave/blur/unmount. Empty cells
  // preload nothing; cached mediums are a no-op in the queue.
  const hoverTimerRef = useRef(null);
  const handleMouseEnter = useCallback(() => {
    if (!cellImg) return;
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = setTimeout(() => {
      preloadMediumIntent(weekId, day.day);
    }, 100);
  }, [cellImg, weekId, day.day]);
  const handleMouseLeave = useCallback(() => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);
  useEffect(() => () => {
    if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
  }, []);

  // matchesSearch comes from the parent's search index (built once per
  // search change, see searchHits below) — this cell never runs
  // getNotesText / getTags itself, so typing no longer costs O(n×5)
  // string ops on every keystroke.
  const saveFile = useCallback(async (file) => {
    if (!file?.type.startsWith('image/')) return;
    // Pass the File straight through: setStoredImg() stores the original
    // Blob losslessly and generates the grid thumbnail separately.
    // (Previously this went through fileToDataUrl() -> browser-image-
    // compression, max 1920px / 1MB, before storage.)
    // Scan fix #24: a failed drop/paste used to fail silently — the
    // setStoredImg throw became an unhandled rejection and the cell
    // just stayed empty. Say so.
    let url = null;
    try {
      url = await setStoredImg(weekId, day.day, file);
    } catch (e) {
      console.warn('Chart drop/paste failed:', e);
      void showAlert('Could not save the chart. Please try again.');
      return;
    }
    if (!url) return;
    // Marks belong to their chart (round 5): replacing from the grid
    // clears them, same as the detail page.
    await setAnnotations(weekId, day.day, []).catch(() => {});
    setCellImg(getStoredThumb(weekId, day.day) || url);
  }, [weekId, day.day]);

  const goToDetail = useCallback(() => {
    // Round 19 (B-H2): navigate immediately with the thumbnail as
    // the placeholder. The old path awaited the FULL original from
    // IndexedDB before navigating, then the detail page decoded it
    // inline only to downgrade to the 1600px medium — open latency
    // plus a quality downshift flicker. The medium (hover-preloaded)
    // upgrades the thumb inline; the original loads only for
    // fullscreen, as designed.
    const container = document.querySelector('[data-testid="main-scroll-container"]');
    if (container) {
      writeViewState('sb_scroll_top', container.scrollTop.toString());
      writeViewState('sb_scroll_left', container.scrollLeft.toString());
    }
    writeViewState('sb_last_week_id', weekId);
    writeViewState('sb_last_day', day.day);
    writeViewState('sb_last_dataset_id', getCurrentDataset().id);
    navigate(`/trade/${weekId}`, {
      state: {
        weekId,
        weekStart,
        weekEnd,
        remarks,
        search: searchRef?.current ?? '',
        day: { ...day, img: cellImg },
        scrollLeft: container ? container.scrollLeft : undefined,
        scrollTop: container ? container.scrollTop : undefined,
      },
    });
  }, [navigate, weekId, weekStart, weekEnd, remarks, searchRef, day, cellImg]);

  const handleDrop = async (e) => {
    e.preventDefault(); setDragging(false);
    const file = Array.from(e.dataTransfer.files).find(f => f.type.startsWith('image/'));
    if (file) await saveFile(file);
  };
  const handlePaste = useCallback(async (e) => {
    const imgItem = Array.from(e.clipboardData?.items ?? []).find(i => i.type.startsWith('image/'));
    if (!imgItem) return;
    e.preventDefault();
    const file = imgItem.getAsFile();
    if (file) await saveFile(file);
  }, [saveFile]);

  // Rule-check scores for this day: read fresh on every render —
  // the evaluation toggle re-renders the cells, and a return from the
  // detail page remounts the journal, so the flip always shows the
  // latest scores.
  const ruleScores = evaluation ? getRuleScores(weekId, day.day) : {};

  // Matching-cells search (2026-12-22): while a search is active a
  // non-matching day is an empty gap under its weekday — same size,
  // no chart, no drop/paste, not keyboard-focusable (arrows skip it).
  if (searchActive && !matchesSearch) {
    return (
      <div
        data-testid={`day-gap-${weekId}-${day.day}`}
        data-kb-gap data-kb-row={rowIndex} data-kb-col={colIndex}
        aria-hidden="true"
        className="relative border-r border-[#262626] overflow-hidden aspect-[1916/1000]"
      />
    );
  }

  if (cellImg) {
    return (
      <div
        ref={cellRef}
        tabIndex={0}
        className={`glass-cell relative border-r border-[#262626] overflow-hidden p-[calc(4px*var(--tz))] outline-none cursor-pointer focus:ring-1 focus:ring-inset focus:ring-outline transition-colors hover:shadow-[inset_0_0_0_1px_rgba(255,255,255,0.3)] aspect-[1916/1000] ${matchesSearch ? 'ring-2 ring-inset ring-[#2962ff] bg-[#2962ff]/10' : ''}`}
        data-testid={`day-cell-${weekId}-${day.day}`} data-kb-cell data-kb-row={rowIndex} data-kb-col={colIndex}
        role="button" aria-label={`${day.day}${getTradeDate(weekId, day.day) ? ` ${fmtGroupDate(getTradeDate(weekId, day.day))}` : ''}, chart${day.outcome ? `, outcome ${day.outcome}` : ''}${evaluationAria(evaluation, ruleScores)}. Press Enter to open`}
        onDoubleClick={goToDetail}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onFocus={handleMouseEnter}
        onBlur={handleMouseLeave}
        // Bug 3: the image branch used to have no drop/paste handlers, so
        // dropping a file onto a cell that already had a chart navigated
        // the whole app away to the raw image. Same handlers as the empty
        // branch — the drop replaces the chart (saveFile overwrites it).
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        // Scan fix #12: dragleave also fires when the pointer crosses
        // into a CHILD element (the overlay, the badge), which used to
        // flick the "Drop to replace" overlay off and on. Only clear
        // when the pointer really leaves the cell.
        onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setDragging(false); }}
        onDrop={handleDrop}
        onPaste={handlePaste}
        onClick={() => cellRef.current?.focus()}
        title="Double-click to open detail · drag/drop or paste an image to replace"
      >
        {/* Evaluation flip: the chart face and the report face share
            this box; the toggle rotates the inner wrapper 180°. */}
        <FlipBox evaluation={evaluation} className="absolute inset-[calc(4px*var(--tz))]"
          back={<EvalReportFace scores={ruleScores} />}
          front={(
          <div className="absolute inset-0 border border-outline-variant/50 rounded bg-surface-container-lowest overflow-hidden" style={{ backfaceVisibility: 'hidden' }}>
            {/* object-contain, never cover: cover cropped the chart's
                left/right edges whenever its aspect was wider than the
                cell box (user report 2026-12-25). Whole chart visible,
                letterboxed — same rule as the detail page. */}
            {/* Scroll round B: mounted grid imgs are already
                virtualised — lazy + low priority double-gated them
                and threw away the overscan head start. Eager, and
                NO opacity fade on scroll/remount (pop-in is
                skeleton -> chart, never a 300ms fade).
                Loading round P5: fetchPriority splits visible
                (high) vs overscan (low) so the first screen wins
                decode scheduling over rows not yet on screen. */}
            <img alt={`${day.day}${getTradeDate(weekId, day.day) ? ` ${fmtGroupDate(getTradeDate(weekId, day.day))}` : ''} chart${day.outcome ? `, outcome ${day.outcome}` : ''}`} src={cellImg} decoding="async" loading="eager"
              fetchPriority={isVisibleThumbWeek(weekId) ? 'high' : 'low'} draggable={false} onLoad={() => {
                markThumbUrlLoaded(cellImg);
              }}
              onError={() => {
                // A-M1: truncated thumb that sniffed clean — drop
                // + regenerate from the original, once per URL.
                if (healedThumbRef.current !== cellImg) {
                  healedThumbRef.current = cellImg;
                  healThumbTier(weekId, day.day)
                    .then((url) => { if (url && url !== cellImg) setCellImg(url); })
                    .catch(() => {});
                }
              }}
              className="w-full h-full object-contain opacity-90 hover:opacity-100" />
            <OutcomeBadge outcome={day.outcome} />
          </div>
          )} />
        {!evaluation && <DateCapsule iso={getTradeDate(weekId, day.day)} belowBadge={!!day.outcome} />}
        {dragging && (
          <div className="absolute inset-0 z-10 pointer-events-none flex flex-col items-center justify-center gap-[calc(2px*var(--tz))] bg-black/60">
            <span aria-hidden="true" className="material-symbols-outlined text-[calc(20px*var(--tz))] text-white">file_upload</span>
            <span className="font-label-md text-[calc(9px*var(--tz))] uppercase tracking-wide text-white">Drop to replace</span>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      ref={cellRef}
      tabIndex={0}
      className={`glass-cell relative border-r border-[#262626] overflow-hidden p-[calc(4px*var(--tz))] outline-none cursor-pointer focus:ring-1 focus:ring-inset focus:ring-outline transition-colors hover:shadow-[inset_0_0_0_1px_rgba(255,255,255,0.3)] aspect-[1916/1000] ${matchesSearch ? 'ring-2 ring-inset ring-[#2962ff] bg-[#2962ff]/10' : ''}`}
      data-testid={`day-cell-${weekId}-${day.day}`} data-kb-cell data-kb-row={rowIndex} data-kb-col={colIndex}
      role="button" aria-label={`${day.day}${getTradeDate(weekId, day.day) ? ` ${fmtGroupDate(getTradeDate(weekId, day.day))}` : ''}, ${chartExists ? 'chart loading' : 'no chart'}${evaluationAria(evaluation, ruleScores)}. Press Enter to open`}
      onDoubleClick={goToDetail}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onFocus={handleMouseEnter}
      onBlur={handleMouseLeave}
      onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
      // Scan fix #12: see the image branch — dragleave fires when the
      // pointer crosses into a child element too.
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setDragging(false); }}
      onDrop={handleDrop}
      onPaste={handlePaste}
      onClick={() => cellRef.current?.focus()}
      title="Double-click to open · drag/drop or paste an image · click then Ctrl+V"
    >
      {/* Evaluation flip: same box, report on the back face. */}
      <FlipBox evaluation={evaluation} className="absolute inset-[calc(4px*var(--tz))]"
        back={<EvalReportFace scores={ruleScores} />}
        front={(
        <div className={`absolute inset-0 rounded border flex flex-col items-center justify-center gap-[calc(2px*var(--tz))] transition-colors ${
          dragging
            ? 'border-primary bg-surface-container-high border-solid'
            : chartExists
              ? 'border-outline-variant/50 border-solid bg-surface-container-lowest'
              : 'border-outline-variant/50 border-dashed bg-surface-container-lowest'
        }`} style={{ backfaceVisibility: 'hidden' }}>
          {dragging
            ? <span aria-hidden="true" className="material-symbols-outlined text-[calc(20px*var(--tz))] text-primary">file_upload</span>
            : chartExists
              ? <ChartSkeleton />
              : <>
                  <span className="text-on-surface-variant/70 font-label-md text-[calc(9px*var(--tz))] uppercase tracking-wide text-center px-[calc(4px*var(--tz))]">No Trade</span>
                  <span className="text-on-surface-variant/70 font-label-md text-[calc(8px*var(--tz))] text-center px-[calc(4px*var(--tz))]">drop / paste</span>
                </>
          }
        </div>
        )} />
      {!evaluation && <DateCapsule iso={getTradeDate(weekId, day.day)} />}
    </div>
  );
});

/* ═══════════════════════════════════════════
   WeekRow
═══════════════════════════════════════════ */

// A fresh empty week — the same shape the + button creates. Shared by
// addRow (append) and insertRow (above/below), so a new row is identical
// whichever way it is added.
function createEmptyWeek() {
  return {
    id: `week-custom-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, // random suffix: two rapid clicks must never share an id
    weekStart: '',
    weekEnd:   '',
    remarks:   '',
    days: ['Monday','Tuesday','Wednesday','Thursday','Friday'].map((d) => ({
      day: d, img: null, outcome: null, notes: '', instrument: null, timeframe: null, session: null, rr: null,
    })),
    isCustom: true,
  };
}

const WeekRow = memo(function WeekRow({ trade, onOpenRemarks, onDeleteWeek, onWeekContextMenu, searchRef, searchActive = false, gridCols, matchedDaysKey = '', remarksMatch = false, remarksVersion, evaluation = false, rowIndex = 0 }) {
  // Scroll round A: this row subscribes to ITS week's thumb
  // arrivals only — a completion re-renders this row, not the
  // journal root (the old root thumbsVersions state did).
  const [thumbsVersion, setThumbsVersion] = useState(0);
  useEffect(() => subscribeThumbsForWeek(trade.id, () => setThumbsVersion((v) => v + 1)), [trade.id]);
  const startRef  = useRef(null);
  const endRef    = useRef(null);

  // B-M3: primitive search props (matched weekday names as one
  // string + remarks flag) — a fresh searchHits Set + search string
  // per commit used to defeat this memo for every mounted row even
  // when its hits were unchanged (e.g. a trailing space).

  // The front-page cell shows the first 5 lines of the remarks in bold
  // white; recompute when this week's remarks modal closes (its
  // per-week remarksVersion bumps), because the modal saves straight to
  // storage and nothing else here changes — without it the memoised row
  // would keep showing the old text. Other rows' versions don't move,
  // so their previews are not recomputed (perf step 10).
  const remarksPreview = useMemo(() => getRemarksPreview(trade.id), [trade.id, remarksVersion]);

  // Resolved label (localStorage > static)
  const labelStored = getWeekLabel(trade.id);
  const [weekStart, setWeekStart] = useState(labelStored?.weekStart ?? trade.weekStart);
  const [weekEnd, setWeekEnd] = useState(labelStored?.weekEnd ?? trade.weekEnd);

  // Sync if trade.id changes (Virtuoso reuse)
  useEffect(() => {
    const lbl = getWeekLabel(trade.id);
    setWeekStart(lbl?.weekStart ?? trade.weekStart);
    setWeekEnd(lbl?.weekEnd ?? trade.weekEnd);
  }, [trade.id, trade.weekStart, trade.weekEnd]);

  const saveLabel = (type, val) => {
    const newStart = type === 'start' ? val : weekStart;
    const newEnd = type === 'end' ? val : weekEnd;
    setWeekLabel(trade.id, { weekStart: newStart || trade.weekStart, weekEnd: newEnd || trade.weekEnd });
  };

  const colStyle = gridCols || '80px repeat(5, minmax(225px, 1fr)) 260px';

  return (
    <div 
      className="grid hover:bg-surface-container-high transition-colors group w-full"
      data-testid={`week-row-${trade.id}`}
      style={{ 
        gridTemplateColumns: colStyle, 
      }}
    >

      {/* ── Week label — editable ── */}
      <div data-testid={`week-label-${trade.id}`} onContextMenu={(e) => onWeekContextMenu(e, trade.id)} onKeyDown={(e) => openMenuFromKeyboard(e, (ev) => onWeekContextMenu(ev, trade.id))} title="Right-click or Shift+F10 for row options" className={`p-[calc(12px*var(--tz))] border-r border-outline-variant flex flex-col justify-center gap-[calc(4px*var(--tz))] relative group/del`}>
        {trade.isCustom && (
          <button 
            onClick={() => onDeleteWeek(trade.id)}
            data-testid={`delete-week-${trade.id}`}
            aria-label={`Delete week ${weekStart} ${weekEnd}`}
            className="sb-hit-24 sb-hover-reveal absolute top-1 right-1 opacity-0 group-hover/del:opacity-100 group-focus-within/del:opacity-100 focus:opacity-100 hover:bg-error/20 hover:text-error text-on-surface-variant p-0.5 rounded transition-all"
            title="Delete custom week"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[calc(14px*var(--tz))]">delete</span>
          </button>
        )}
        <input
          ref={startRef}
          type="text"
          aria-label="Week month label"
          placeholder="Month"
          value={weekStart}
          onChange={(e) => { setWeekStart(e.target.value); saveLabel('start', e.target.value); }}
          onBlur={(e) => saveLabel('start', e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === 'ArrowDown') { 
              e.preventDefault(); 
              e.stopPropagation();
              if (endRef.current) {
                endRef.current.focus();
                const len = endRef.current.value.length;
                endRef.current.setSelectionRange(len, len);
              }
            }
          }}
          title="Click to edit"
          className="font-label-md font-bold text-on-surface bg-transparent focus:outline-none focus:bg-surface-container hover:bg-surface-container/30 rounded px-[calc(4px*var(--tz))] py-[calc(2px*var(--tz))] w-full placeholder-on-surface-variant/50 border-0 ring-0 focus:ring-0"
          style={{ fontSize: 'calc(14px * var(--tz))', lineHeight: 'calc(20px * var(--tz))' }}
        />
        <input
          ref={endRef}
          type="text"
          aria-label="Week dates label"
          placeholder="Dates"
          value={weekEnd}
          onChange={(e) => { setWeekEnd(e.target.value); saveLabel('end', e.target.value); }}
          onBlur={(e) => saveLabel('end', e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') { 
              e.preventDefault(); 
              e.stopPropagation();
              e.currentTarget.blur(); 
            }
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              e.stopPropagation();
              if (startRef.current) {
                startRef.current.focus();
                const len = startRef.current.value.length;
                startRef.current.setSelectionRange(len, len);
              }
            }
          }}
          title="Click to edit"
          className="font-label-md font-bold text-on-surface-variant opacity-70 bg-transparent focus:outline-none focus:bg-surface-container hover:bg-surface-container/30 rounded px-[calc(4px*var(--tz))] py-[calc(2px*var(--tz))] w-full placeholder-on-surface-variant/50 border-0 ring-0 focus:ring-0"
          style={{ fontSize: 'calc(14px * var(--tz))', lineHeight: 'calc(20px * var(--tz))' }}
        />
      </div>

      {/* ── Day cells (by weekday name, not array position) ── */}
      {daysByWeekday(trade.days, (day) => ({ day, img: null, outcome: null })).map((day, colIndex) => (
        <DayCell
          key={day.day}
          rowIndex={rowIndex}
          colIndex={colIndex}
          day={day}
          weekId={trade.id}
          weekStart={weekStart}
          weekEnd={weekEnd}
          remarks={trade.remarks}
          searchRef={searchRef}
          matchesSearch={matchedDaysKey ? matchedDaysKey.split(',').includes(day.day) : false}
          searchActive={searchActive}
          thumbsVersion={thumbsVersion}
          evaluation={evaluation}
        />
      ))}

      {/* ── Remarks — click to expand ── */}
      <div 
        className={`p-[calc(12px*var(--tz))] flex items-start relative group/rem cursor-pointer hover:bg-surface-bright transition-colors border-b border-[#262626] ${remarksMatch ? 'ring-2 ring-inset ring-[#2962ff] bg-[#2962ff]/10' : ''}`}
        data-testid={`remarks-cell-${trade.id}`}
        tabIndex={0} role="button" aria-label={`Edit remarks for week ${weekStart} ${weekEnd}`}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpenRemarks(trade); } }}
        onClick={() => { if (!window.getSelection()?.toString()) onOpenRemarks(trade); }}
        title="Click to add or edit remarks"
      >
        <div className="selectable w-full font-body-md text-[calc(13px*var(--tz))] leading-snug text-primary font-bold line-clamp-5 whitespace-pre-line">
          {remarksPreview || <span className="text-on-surface-variant/70 font-normal">Click to add remarks…</span>}
        </div>
        <span aria-hidden="true"
          className="sb-hover-reveal-60 absolute top-[calc(6px*var(--tz))] right-[calc(6px*var(--tz))] opacity-0 group-hover/rem:opacity-60 group-focus-within/rem:opacity-60 transition-opacity text-on-surface-variant p-[calc(2px*var(--tz))] rounded bg-surface-container/50"
        >
          <span aria-hidden="true" className="material-symbols-outlined text-[calc(14px*var(--tz))]">open_in_full</span>
        </span>
      </div>
    </div>
  );
});


/* Backup preview / verify result (backup trust UX): shown after a
 * backup file has been parsed and validated, BEFORE anything is
 * wiped. Import mode: Cancel leaves the database untouched,
 * "Import this backup" runs the prepared (single-parse) import.
 * Verify mode: read-only check, Close only. */
function BackupPreviewDialog({ mode, filename, size, summary, onCancel, onConfirm }) {
  const dialogRef = useDialogTrap();
  const cancelRef = useRef(null);
  // Focus Cancel/Close first: Enter by reflex must never import.
  useEffect(() => { cancelRef.current?.focus(); }, []);
  const checksumText = summary.checksumStatus === 'verified'
    ? (summary.manifestVersion === 1
      ? 'Image checksums verified (older backup format)'
      : 'All verified')
    : summary.checksumStatus === 'none'
      ? 'No checksum manifest — contents not verified'
      : 'Could not be verified in this browser';
  const warnings = [...summary.warnings];
  if (summary.skippedEmptyImages.length > 0) {
    warnings.push(`${summary.skippedEmptyImages.length} empty image${summary.skippedEmptyImages.length === 1 ? '' : 's'} (0-byte) ${mode === 'import' ? 'will be' : 'would be'} skipped; the rest ${mode === 'import' ? 'imports' : 'would import'} normally.`);
  }
  const row = (label, value, testid, valueClass = 'text-white') => (
    <div className="flex items-baseline justify-between gap-4 py-2 border-b border-[#262626]">
      <span className="text-white/60 text-[13px]">{label}</span>
      <span data-testid={testid} className={`${valueClass} font-bold text-[13px] text-right`}>{value}</span>
    </div>
  );
  return (
    <div className="fixed inset-0 z-[70] bg-black/20 flex items-center justify-center p-4"
      onClick={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <div ref={dialogRef} role="dialog" aria-modal="true"
        aria-label={mode === 'import' ? 'Backup preview' : 'Backup verification result'}
        data-testid="backup-preview"
        className="sb-glass-dialog w-[480px] max-w-[calc(100vw-2rem)] max-h-[calc(100vh-3rem)] overflow-y-auto custom-scrollbar p-5 flex flex-col">
        <h2 className="text-white font-bold text-[16px]">
          {mode === 'import' ? 'Backup preview' : (summary.checksumStatus === 'verified' ? 'Backup verified' : 'Backup checked')}
        </h2>
        <p className="text-white/60 text-[12px] mt-0.5 break-all">
          {filename}{size ? ` · ${formatBackupSize(size)}` : ''} · {mode === 'import' ? 'nothing imported yet' : 'nothing imported — your journal was not changed'}
        </p>
        <div className="mt-3 border-t border-[#262626]">
          {row('Datasets', summary.datasets.map((d) => d.label).join(', ') || '—', 'backup-preview-datasets')}
          {row('Weeks', summary.weeks, 'backup-preview-weeks')}
          {row('Charts', summary.eventPictures > 0
            ? `${summary.charts} · + ${summary.eventPictures} event picture${summary.eventPictures === 1 ? '' : 's'}`
            : summary.charts, 'backup-preview-charts')}
          {row('Events', summary.events, 'backup-preview-events')}
          {row('Groups', summary.groups, 'backup-preview-groups')}
          {row('Checksums', checksumText, 'backup-preview-checksums',
            summary.checksumStatus === 'verified' ? 'text-[#4ade80]' : 'text-[#fbbf24]')}
          {row('Warnings', warnings.length === 0 ? 'None' : warnings.length, 'backup-preview-warnings')}
        </div>
        {warnings.length > 0 && (
          <div data-testid="backup-preview-warning-list" className="mt-2 flex flex-col gap-1.5 max-h-32 overflow-y-auto custom-scrollbar">
            {warnings.map((w, i) => (
              <p key={i} className="text-[#fbbf24] text-[12px] leading-snug">{w}</p>
            ))}
          </div>
        )}
        {mode === 'import' && (
          <p className="text-[#dc2626] font-bold text-[13px] leading-snug mt-3">
            {summary.scope === 'whole'
              ? 'Importing replaces your entire local database. Do not close the app until it completes.'
              : `This restores ${summary.datasets[0]?.label ?? 'one dataset'} only; other datasets are untouched. Groups and events are merged with your current ones, not overwritten.`}
          </p>
        )}
        <div className="flex gap-3 mt-4">
          <button ref={cancelRef} data-testid="backup-preview-cancel" onClick={onCancel}
            className="flex-1 py-2 bg-black hover:bg-[#1a1a1a] border border-[#262626] rounded-lg text-white font-bold transition-colors">
            {mode === 'import' ? 'Cancel' : 'Close'}
          </button>
          {mode === 'import' && (
            <button data-testid="backup-preview-confirm" onClick={onConfirm}
              className="flex-1 py-2 bg-white hover:bg-white/90 rounded-lg text-black font-bold transition-colors">
              Import this backup
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/* ═══════════════════════════════════════════
   Settings Modal
═══════════════════════════════════════════ */
function SettingsModal({ onClose }) {
  // Round 17: settings was the one panel Tab could escape from
  // (scan ledger). Same trap + focus return as every dialog.
  const dialogRef = useDialogTrap();
  const fileInputRef = useRef(null);
  const verifyInputRef = useRef(null);
  const confirmCancelRef = useRef(null);

  /**
   * op: { status: 'idle' | 'exporting' | 'importing', step: string, done: number, total: number }
   * Controls all loading states and progress rendering.
   */
  const [op, setOp] = useState({ status: 'idle', step: '', done: 0, total: 0 });
  // Round 16: where the backup actually landed (shell reports it via
  // the preload bridge; empty in browser dev).
  const [savedPath, setSavedPath] = useState('');
  // Backup trust UX: last-export line (localStorage, never inside a
  // backup), the last verify result, a plain inline error, and the
  // parsed-but-not-imported preview.
  const [lastExport, setLastExport] = useState(() => readLastExport());
  const [verifyResult, setVerifyResult] = useState(null); // { filename, summary }
  const [backupError, setBackupError] = useState('');
  const [preview, setPreview] = useState(null); // { mode, filename, size, summary, prepared? }
  useEffect(() => onDownloadDone(({ filename, path, state }) => {
    if (!filename.startsWith('snowball-backup-')) return;
    if (state === 'completed' && path) setSavedPath(path);
    else if (state === 'cancelled') setSavedPath('Download cancelled — nothing was saved.');
    else if (state === 'interrupted') setSavedPath('Download interrupted — the backup was not saved.');
    // A cancelled/interrupted download reverts the last-export record
    // (backupTrust); refresh the line after that listener has run.
    setTimeout(() => setLastExport(readLastExport()), 0);
  }), []);
  const isBusy = op.status !== 'idle';
  // confirm: null | 'wipe' | 'deleteDataset' | 'delete' — the in-panel data-loss confirmation step.
  const [confirm, setConfirm] = useState(null);

  useEffect(() => {
    const handleEsc = (e) => {
      // Block Escape while an operation is running to prevent accidental cancellation
      if (e.key === 'Escape' && !isBusy) {
        // Escape first backs out of the backup preview, then the
        // confirmation step, then closes the panel.
        if (preview) setPreview(null);
        else if (confirm) setConfirm(null);
        else onClose();
      }
    };
    document.addEventListener('keydown', handleEsc);
    return () => document.removeEventListener('keydown', handleEsc);
  }, [onClose, isBusy, confirm, preview]);

  const currentDs = getCurrentDataset();

  // Round 17: entering the data-loss confirmation moves focus to
  // Cancel — Enter/Space by reflex must never confirm a wipe.
  useEffect(() => {
    if (confirm) confirmCancelRef.current?.focus();
  }, [confirm]);

  const handleExport = async () => {
    try {
      setOp({ status: 'exporting', step: 'Reading database…', done: 0, total: 0 });
      // Yield so React can paint the loading state before the async work begins
      await new Promise(r => setTimeout(r, 0));

      // Round 15 M6: streamed Blob parts straight to the download —
      // no whole-file string + Blob copy in heap.
      const blob = await exportDatabaseBlob((done, total) => {
        setOp(s => ({ ...s, step: `Exporting images… ${done} / ${total}`, done, total }));
      });

      setOp(s => ({ ...s, step: `Preparing download… (${(blob.size / 1048576).toFixed(1)} MB)`, done: s.total, total: s.total }));
      await new Promise(r => setTimeout(r, 0));

      setSavedPath('');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `snowball-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      // Round 16: revoke when the shell reports the download done
      // (saved path shown below); 60s timer fallback in browser dev
      // (round 15: 1s raced large downloads).
      trackDownload(url, a.download);
      // Last-export line: recorded now the blob exists and the
      // download was triggered; a shell-reported cancel reverts it.
      setLastExport(recordLastExport({ size: blob.size, filename: a.download }));

      setOp({ status: 'idle', step: '', done: 0, total: 0 });
      // Preserved-unreadable warnings: backup downloaded, but name
      // any chart whose exact bytes were preserved without being
      // readable as an image — never silent, never blocking.
      const exportWarnings = blob.warnings ?? [];
      if (exportWarnings.length > 0) {
        // Summarised upstream (count + short list per kind);
        // one line each here, never a wall of paragraphs.
        void showAlert(`Backup downloaded.\n\n${exportWarnings.join('\n')}`);
      }
    } catch (err) {
      console.error('Export failed:', err);
      setOp({ status: 'idle', step: '', done: 0, total: 0 });
      void showAlert(`Export failed: ${err.message}`);
    }
  };

  // Import step 1: parse + validate the chosen file and show the
  // preview. Nothing is wiped or written until "Import this
  // backup" is confirmed; Cancel discards the prepared parse.
  // The File itself is passed in: the parse transfers its bytes to
  // the worker (zero-copy) instead of turning the whole backup into
  // a main-thread string first.
  const handleImportFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = ''; // same file can be re-selected
    setBackupError('');
    try {
      setOp({ status: 'checking', step: 'Checking backup…', done: 0, total: 0 });
      await new Promise(r => setTimeout(r, 0));
      const prepared = await prepareBackupImport(file);
      setOp({ status: 'idle', step: '', done: 0, total: 0 });
      setPreview({ mode: 'import', filename: file.name, size: file.size, summary: prepared.summary, prepared });
    } catch (err) {
      console.error('Backup check failed:', err);
      setOp({ status: 'idle', step: '', done: 0, total: 0 });
      setBackupError(`This backup could not be imported: ${err.message}`);
    }
  };

  // Verify-only: same parse + validation, summary shown, parsed
  // data discarded. Read-only — no DB writes, nothing imported.
  const handleVerifyFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    setBackupError('');
    try {
      setOp({ status: 'checking', step: 'Verifying backup…', done: 0, total: 0 });
      await new Promise(r => setTimeout(r, 0));
      const summary = await verifyBackup(file);
      setOp({ status: 'idle', step: '', done: 0, total: 0 });
      setVerifyResult({ filename: file.name, summary });
      setPreview({ mode: 'verify', filename: file.name, size: file.size, summary });
    } catch (err) {
      console.error('Backup verify failed:', err);
      setOp({ status: 'idle', step: '', done: 0, total: 0 });
      setVerifyResult(null);
      setBackupError(`This backup could not be verified: ${err.message}`);
    }
  };

  // Import step 2 (confirmed from the preview): the single parse
  // from step 1 is written — quota preflight, wipe, restore, reload,
  // exactly as the old one-shot import did after parsing.
  const handleConfirmImport = async () => {
    const prepared = preview?.prepared;
    if (!prepared) { setPreview(null); return; }
    setPreview(null);
    setBackupError('');
    try {
      setOp({ status: 'importing', step: 'Restoring backup…', done: 0, total: 0 });
      await new Promise(r => setTimeout(r, 0));
      const result = await importPreparedBackup(prepared, (done, total) => {
        setOp(s => ({
          ...s,
          step: `Restoring images… ${done} / ${total}`,
          done,
          total,
        }));
      });
      // L6: a backup with 0-byte images still imports; warn about the
      // skipped pictures before the reload (the cells keep their
      // metadata but no picture — re-upload the originals).
      const skipped = result?.skippedEmptyImages ?? [];
      const notes = [...(result?.warnings ?? [])];
      if (skipped.length > 0) {
        const shown = skipped.slice(0, 3).join('\n');
        notes.push(`${skipped.length} empty image${skipped.length === 1 ? ' was' : 's were'} skipped (0-byte files are not valid pictures):\n${shown}${skipped.length > 3 ? `\n…and ${skipped.length - 3} more` : ''}`);
      }
      if (notes.length > 0) await showAlert(`Import finished.\n\n${notes.join('\n')}`);
      setOp(s => ({ ...s, step: 'Finishing up…' }));
      window.location.reload();
    } catch (err) {
      console.error('Import failed:', err);
      setOp({ status: 'idle', step: '', done: 0, total: 0 });
      await showAlert(`Import failed: ${err.message}`);
      // If the old database was already wiped, the screen still shows its
      // data from memory — reload so the UI matches what's actually stored.
      if (err.wiped) window.location.reload();
    }
  };

  // Wipe only the current (index, year) combination — other indexes and years are untouched.
  const handleWipe = async () => {
    if (isBusy) return;
    try {
      setOp({ status: 'wiping', step: `Wiping ${datasetLabel(currentDs)}…`, done: 0, total: 0 });
      await formatDatabase();
      window.location.reload();
    } catch (err) {
      console.error(err);
      setOp({ status: 'idle', step: '', done: 0, total: 0 });
      void showAlert('Failed to wipe data.');
    }
  };

  // Delete the whole index — every year — with all its data.
  const handleDelete = async () => {
    if (isBusy) return;
    try {
      setOp({ status: 'deleting', step: `Deleting ${currentDs.index}…`, done: 0, total: 0 });
      await deleteIndex(currentDs.index);
      window.location.reload();
    } catch (err) {
      console.error(err);
      setOp({ status: 'idle', step: '', done: 0, total: 0 });
      void showAlert('Failed to delete index.');
    }
  };

  // Delete only the current (index, year) combination — other years of the index are untouched.
  const handleDeleteDataset = async () => {
    if (isBusy) return;
    try {
      setOp({ status: 'deleting', step: `Deleting ${datasetLabel(currentDs)}…`, done: 0, total: 0 });
      await deleteDataset(currentDs.id);
      window.location.reload();
    } catch (err) {
      console.error(err);
      setOp({ status: 'idle', step: '', done: 0, total: 0 });
      void showAlert('Failed to delete dataset.');
    }
  };

  const pct = op.total > 0 ? Math.round((op.done / op.total) * 100) : 0;

  return (
    <div
      className="fixed inset-0 z-50"
      onClick={(e) => { if (e.target === e.currentTarget && !isBusy) onClose(); }}
    >
      {/* Panel: top-right corner, just under the 48px header, above the Remarks column. */}
      <div
        ref={dialogRef} role="dialog" aria-modal="true" aria-label="Settings"
        data-testid="settings-panel"
        className="sb-glass-dialog absolute top-[60px] right-4 w-[380px] max-w-[calc(100vw-2rem)] max-h-[calc(100vh-76px)] overflow-y-auto custom-scrollbar flex flex-col p-4 gap-3"
      >
        {/* Header */}
        <div className="flex items-center justify-between">
          <h2 className="text-white font-bold text-[16px]">Settings</h2>
          <button
            onClick={() => { if (!isBusy) onClose(); }}
            disabled={isBusy}
            aria-label="Close settings"
            className="w-7 h-7 flex items-center justify-center rounded-full bg-black border border-[#262626] text-white hover:bg-[#1a1a1a] disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[16px]">close</span>
          </button>
        </div>
        <div className="border-t border-[#262626]" />

        {/* ── Progress panel (shown while exporting, importing, wiping or deleting) ── */}
        {isBusy && (
          <div className="flex flex-col items-center gap-3 py-4 px-2">
            <span aria-hidden="true" className="material-symbols-outlined text-[32px] text-white animate-spin select-none">
              progress_activity
            </span>
            {/* Round 27: no aria-live on the per-image step string
                (chatter on large backups); the progressbar below
                carries the value for assistive tech. */}
            <p className="text-white font-bold text-center leading-snug">{op.step}</p>

            {op.total > 0 && (
              <div className="w-full flex flex-col gap-1.5">
                {/* Progress bar */}
                <div className="w-full bg-[#2f2f2f] rounded-full h-2 overflow-hidden">
                  <div
                    role="progressbar" aria-label="Backup progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}
                    className="h-full bg-white rounded-full transition-all duration-300 ease-out"
                    style={{ width: `${pct}%` }}
                  />
                </div>
                {/* Count + percentage */}
                <div className="flex justify-between text-[11px] text-white/60 tabular-nums">
                  <span>{op.done} / {op.total}</span>
                  <span>{pct}%</span>
                </div>
              </div>
            )}

            {(op.status === 'exporting' || op.status === 'importing' || op.status === 'checking') && (
              <p className="text-[11px] text-white/60 text-center mt-1">
                {op.status === 'exporting'
                  ? 'Please keep this window open while exporting.'
                  : op.status === 'checking'
                    ? 'Reading and validating the backup file. Nothing is being changed.'
                    : 'Please keep this window open while importing.'}
              </p>
            )}
          </div>
        )}

        {/* ── Confirmation step (after tapping a Format option) ── */}
        {!isBusy && confirm && (
          <div data-testid="format-confirm" className="flex flex-col gap-3 py-1">
            <h3 data-testid="format-confirm-title" className="text-white font-bold text-[15px]">
              {confirm === 'wipe' ? `Wipe ${datasetLabel(currentDs)}` : confirm === 'deleteDataset' ? `Delete ${datasetLabel(currentDs)}` : `Delete ${currentDs.index} — all years`}
            </h3>
            <p className="text-[#dc2626] font-bold text-[13px] leading-snug">
              {confirm === 'wipe'
                ? `This will permanently wipe every week, remark and chart for ${datasetLabel(currentDs)} only. Other indexes and years are untouched. This cannot be undone.`
                : confirm === 'deleteDataset'
                  ? `This will permanently delete ${datasetLabel(currentDs)} — all weeks, remarks and charts — and remove it from the list. Other years of ${currentDs.index} are untouched. This cannot be undone.`
                  : `This will permanently delete ${currentDs.index} for every year — all weeks, remarks and charts. This cannot be undone.`}
            </p>
            <div className="flex gap-3">
              <button
                ref={confirmCancelRef}
                data-testid="format-confirm-cancel"
                onClick={() => setConfirm(null)}
                className="flex-1 py-2 bg-black hover:bg-[#1a1a1a] border border-[#262626] rounded-lg text-white font-bold flex items-center justify-center transition-colors"
              >
                Cancel
              </button>
              <button
                data-testid="format-confirm-ok"
                onClick={confirm === 'wipe' ? handleWipe : confirm === 'deleteDataset' ? handleDeleteDataset : handleDelete}
                className="flex-1 py-2 bg-[#dc2626] hover:bg-[#b91c1c] rounded-lg text-white font-bold flex items-center justify-center transition-colors"
              >
                {confirm === 'wipe' ? `Yes, wipe ${datasetLabel(currentDs)}` : confirm === 'deleteDataset' ? `Yes, delete ${datasetLabel(currentDs)}` : `Yes, delete ${currentDs.index}`}
              </button>
            </div>
          </div>
        )}

        {/* ── Normal controls (hidden while busy or confirming) ── */}
        {!isBusy && !confirm && (
          <div className="flex flex-col gap-3 py-1">
            {/* Export */}
            <div>
              <h3 className="text-white font-bold text-[13px] tracking-wide">EXPORT DATABASE</h3>
              <p className="text-white/60 text-[13px] mb-2">
                Your whole journal — every index and every year — in one file, images at <strong className="text-white">full quality</strong>.
              </p>
              <button
                data-testid="backup-export-btn"
                onClick={handleExport}
                className="w-full py-2 bg-black hover:bg-[#1a1a1a] border border-[#262626] rounded-lg text-white font-bold flex items-center justify-center gap-2 transition-colors"
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[18px]">download</span>
                Export as JSON
              </button>
              {lastExport && (
                <p aria-live="polite" data-testid="last-export" className="text-white/60 text-[12px] mt-2">
                  {formatLastExport(lastExport)}
                </p>
              )}
              {verifyResult && (
                <p aria-live="polite" data-testid="backup-verify-result"
                  className={`text-[12px] mt-1 font-bold ${verifyResult.summary.checksumStatus === 'verified' ? 'text-[#4ade80]' : 'text-[#fbbf24]'}`}>
                  {verifyResult.summary.checksumStatus === 'verified'
                    ? 'Verified — checksums OK'
                    : verifyResult.summary.checksumStatus === 'none'
                      ? 'Checked — no checksum manifest in that file'
                      : 'Checked — checksums could not be verified'}
                  {verifyResult.summary.warnings.length > 0
                    ? ` · ${verifyResult.summary.warnings.length} warning${verifyResult.summary.warnings.length === 1 ? '' : 's'}`
                    : ''}
                  <span className="text-white/60 font-normal"> ({verifyResult.filename})</span>
                </p>
              )}
              {savedPath && (
                <p aria-live="polite" data-testid="backup-saved-path" title={savedPath} className="text-white/60 text-[12px] mt-2 break-all">
                  {savedPath.startsWith('/') || /^[A-Za-z]:/.test(savedPath) ? `Saved to: ${savedPath}` : savedPath}
                </p>
              )}
            </div>

            <div className="border-t border-[#262626]" />

            {/* Import + verify */}
            <div>
              <h3 className="text-white font-bold text-[13px] tracking-wide">IMPORT DATABASE</h3>
              <p className="text-[#dc2626] font-bold text-[13px] mb-1">
                Warning: Importing replaces your entire local database.
              </p>
              <p className="text-white/60 text-[12px] mb-2">
                Preview first; nothing changes until you confirm.
              </p>
              <input type="file" ref={fileInputRef} data-testid="backup-import-input" accept=".json" className="hidden" onChange={handleImportFile} />
              <input type="file" ref={verifyInputRef} data-testid="backup-verify-input" accept=".json" className="hidden" onChange={handleVerifyFile} />
              <div className="flex gap-2">
                <button
                  data-testid="backup-import-btn"
                  onClick={() => fileInputRef.current?.click()}
                  className="flex-1 py-2 px-1 bg-black hover:bg-[#1a1a1a] border border-[#262626] rounded-lg text-white font-bold text-[13px] whitespace-nowrap flex items-center justify-center gap-1.5 transition-colors"
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[18px]">upload</span>
                  Import JSON Backup
                </button>
                <button
                  data-testid="backup-verify-btn"
                  onClick={() => verifyInputRef.current?.click()}
                  className="flex-1 py-2 px-1 bg-black hover:bg-[#1a1a1a] border border-[#262626] rounded-lg text-white font-bold text-[13px] whitespace-nowrap flex items-center justify-center gap-1.5 transition-colors"
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[18px]">lock</span>
                  Verify a backup
                </button>
              </div>
              {backupError && (
                <p role="alert" data-testid="backup-error" className="text-[#dc2626] font-bold text-[12px] leading-snug mt-2">
                  {backupError}
                </p>
              )}
            </div>

            <div className="border-t border-[#262626]" />

            {/* Format */}
            <div>
              <h3 className="text-white font-bold text-[13px] tracking-wide">FORMAT</h3>
              <div className="flex flex-col gap-1.5 mt-2">
                <button
                  data-testid="format-wipe-btn"
                  onClick={() => setConfirm('wipe')}
                  className="w-full py-1.5 px-3 bg-black hover:bg-[#1a1a1a] border border-[#262626] rounded-lg text-white font-bold flex items-center gap-2 transition-colors text-left"
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-[#dc2626]">warning</span>
                  <span className="flex flex-col items-start leading-tight">
                    <span>Wipe {datasetLabel(currentDs)}</span>
                    <span className="text-white/60 font-normal text-[12px]">Wipe this Index × Year only</span>
                  </span>
                </button>
                <button
                  data-testid="format-delete-dataset-btn"
                  onClick={() => setConfirm('deleteDataset')}
                  className="w-full py-1.5 px-3 bg-black hover:bg-[#1a1a1a] border border-[#262626] rounded-lg text-white font-bold flex items-center gap-2 transition-colors text-left"
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-[#dc2626]">warning</span>
                  <span className="flex flex-col items-start leading-tight">
                    <span>Delete {datasetLabel(currentDs)}</span>
                    <span className="text-white/60 font-normal text-[12px]">Delete this Index × Year only</span>
                  </span>
                </button>
                <button
                  data-testid="format-delete-btn"
                  onClick={() => setConfirm('delete')}
                  className="w-full py-1.5 px-3 bg-black hover:bg-[#1a1a1a] border border-[#262626] rounded-lg text-white font-bold flex items-center gap-2 transition-colors text-left"
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[18px] text-[#dc2626]">warning</span>
                  <span className="flex flex-col items-start leading-tight">
                    <span>Delete {currentDs.index} — all years</span>
                    <span className="text-white/60 font-normal text-[12px]">Delete this index with all its data</span>
                  </span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
      {preview && (
        <BackupPreviewDialog
          mode={preview.mode}
          filename={preview.filename}
          size={preview.size}
          summary={preview.summary}
          onCancel={() => setPreview(null)}
          onConfirm={handleConfirmImport}
        />
      )}
    </div>
  );

}

/* ═══════════════════════════════════════════
   GoTo Modal
═══════════════════════════════════════════ */
function GoToModal({ onClose, onApply }) {
  const dialogRef = useDialogTrap();
  const [tab, setTab] = useState('date'); // 'date' | 'range'
  const [dateVal, setDateVal] = useState('');
  const [rangeFrom, setRangeFrom] = useState('');
  const [rangeTo, setRangeTo] = useState('');

  useEffect(() => {
    const fn = (e) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', fn);
    return () => document.removeEventListener('keydown', fn);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-[60] bg-black/20 flex items-center justify-center p-4" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Go to" className="sb-glass-dialog p-6 w-[340px] flex flex-col gap-4 animate-expand">
        <div className="flex justify-between items-center mb-2">
          <h2 className="font-headline-sm text-on-surface font-bold">Go to</h2>
          <button onClick={onClose} aria-label="Close go to" className="text-on-surface-variant hover:text-on-surface transition-colors p-1 rounded-full hover:bg-surface-bright">
            <span aria-hidden="true" className="material-symbols-outlined text-[20px]">close</span>
          </button>
        </div>

        {/* Tabs */}
        {/* Round 27: full tab pattern — panels, aria-controls,
            roving tabindex, Left/Right/Home/End walk. */}
        <div role="tablist" aria-label="Go to mode" className="flex gap-4 border-b border-outline-variant font-label-md"
          onKeyDown={(e) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
            e.preventDefault();
            const next = e.key === 'Home' ? 'date' : e.key === 'End' ? 'range'
              : (tab === 'date' ? 'range' : 'date');
            setTab(next);
            requestAnimationFrame(() => document.getElementById(`goto-tab-${next}`)?.focus());
          }}>
          <button
            id="goto-tab-date" role="tab" aria-selected={tab === 'date'}
            aria-controls="goto-panel-date" tabIndex={tab === 'date' ? 0 : -1}
            className={`pb-2 ${tab === 'date' ? 'text-primary border-b-2 border-primary' : 'text-on-surface-variant hover:text-on-surface'}`}
            onClick={() => setTab('date')}
          >
            Date
          </button>
          <button
            id="goto-tab-range" role="tab" aria-selected={tab === 'range'}
            aria-controls="goto-panel-range" tabIndex={tab === 'range' ? 0 : -1}
            className={`pb-2 ${tab === 'range' ? 'text-primary border-b-2 border-primary' : 'text-on-surface-variant hover:text-on-surface'}`}
            onClick={() => setTab('range')}
          >
            Custom range
          </button>
        </div>

        {/* Form content */}
        {tab === 'date' ? (
          <div id="goto-panel-date" role="tabpanel" aria-labelledby="goto-tab-date" className="flex flex-col gap-2 py-2">
            <input
              type="date"
              aria-label="Date"
              value={dateVal}
              onChange={(e) => setDateVal(e.target.value)}
              className="w-full bg-surface-container-low border border-outline-variant rounded-md py-2 px-3 text-on-surface focus:outline-none focus:border-primary"
            />
          </div>
        ) : (
          <div id="goto-panel-range" role="tabpanel" aria-labelledby="goto-tab-range" className="flex flex-col gap-3 py-2">
            <div className="flex flex-col gap-1">
              <label className="text-on-surface-variant text-[12px] font-label-sm">From</label>
              <input
                type="date"
                aria-label="From date"
                value={rangeFrom}
                onChange={(e) => setRangeFrom(e.target.value)}
                className="w-full bg-surface-container-low border border-outline-variant rounded-md py-2 px-3 text-on-surface focus:outline-none focus:border-primary"
              />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-on-surface-variant text-[12px] font-label-sm">To</label>
              <input
                type="date"
                aria-label="To date"
                value={rangeTo}
                onChange={(e) => setRangeTo(e.target.value)}
                className="w-full bg-surface-container-low border border-outline-variant rounded-md py-2 px-3 text-on-surface focus:outline-none focus:border-primary"
              />
            </div>
          </div>
        )}

        {/* Footer */}
        <div className="flex justify-end gap-2 mt-4">
          <button onClick={onClose} className="px-4 py-2 rounded-lg border border-outline-variant text-on-surface font-label-md hover:bg-surface-variant transition-colors">
            Cancel
          </button>
          <button
            // Bug 10: the button used to close the modal even when the
            // form was incomplete, silently applying nothing. It stays
            // disabled until the active tab's form is complete.
            // Scan fix #10: an inverted range (From after To) used to
            // pass the completeness check and empty the journal. ISO
            // date strings compare correctly as strings.
            disabled={tab === 'date' ? !dateVal : !(rangeFrom && rangeTo && rangeFrom <= rangeTo)}
            onClick={() => {
              if (tab === 'date' && dateVal) onApply({ type: 'date', date: dateVal });
              else if (tab === 'range' && rangeFrom && rangeTo && rangeFrom <= rangeTo) onApply({ type: 'range', from: rangeFrom, to: rangeTo });
              onClose();
            }}
            className="px-4 py-2 rounded-lg bg-surface-variant text-on-surface font-label-md hover:bg-surface-bright transition-colors shadow-sm disabled:opacity-40 disabled:cursor-not-allowed"
          >
            Go to
          </button>
        </div>
      </div>
    </div>
  );
}

/* ═══════════════════════════════════════════
   Add Dataset Modal — new (index, year) combination
═══════════════════════════════════════════ */
function AddDatasetModal({ onClose, onCreated }) {
  const dialogRef = useDialogTrap();
  const [indexName, setIndexName] = useState('');
  const [year, setYear] = useState(new Date().getFullYear());
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const existingIndexes = [...new Set(getDatasets().map((d) => d.index))];

  useEffect(() => {
    const fn = (e) => { if (e.key === 'Escape' && !saving) onClose(); };
    document.addEventListener('keydown', fn);
    return () => document.removeEventListener('keydown', fn);
  }, [onClose, saving]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setSaving(true);
    try {
      const ds = await createDataset(indexName, year);
      await onCreated(ds.id);
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] bg-black/20 flex items-center justify-center p-4" onClick={(e) => { if (e.target === e.currentTarget && !saving) onClose(); }}>
      <form ref={dialogRef} role="dialog" aria-modal="true" aria-label="Add index or year" onSubmit={handleSubmit} className="sb-glass-dialog p-6 w-[340px] flex flex-col gap-4 animate-expand">
        <div className="flex justify-between items-center">
          <h2 className="font-headline-sm text-on-surface font-bold">Add index / year</h2>
          <button type="button" onClick={onClose} disabled={saving} aria-label="Close" className="bg-black text-white hover:bg-[#1a1a1a] transition-colors p-1.5 rounded-full disabled:opacity-30">
            <span aria-hidden="true" className="material-symbols-outlined text-[20px]">close</span>
          </button>
        </div>
        <p className="text-on-surface-variant text-[13px]">
          A new combination starts with an empty journal. Your other indexes and years are untouched.
        </p>
        <label className="flex flex-col gap-1.5">
          <span className="text-[12px] font-label-md text-on-surface-variant">Index</span>
          <input
            data-testid="add-dataset-index-input"
            list="dataset-index-list"
            value={indexName}
            onChange={(e) => setIndexName(e.target.value)}
            placeholder="e.g. Bank Nifty"
            autoFocus
            className="w-full bg-[#2f2f2f] rounded-full border border-[#262626] px-4 py-2 text-on-surface placeholder:text-on-surface-variant focus:outline-none focus:ring-2 focus:ring-primary text-[13px]"
          />
          <datalist id="dataset-index-list">
            {existingIndexes.map((idx) => <option key={idx} value={idx} />)}
          </datalist>
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-[12px] font-label-md text-on-surface-variant">Year</span>
          <input
            data-testid="add-dataset-year-input"
            type="number"
            min={2000}
            max={2100}
            value={year}
            onChange={(e) => setYear(e.target.value)}
            className="w-full bg-[#2f2f2f] rounded-full border border-[#262626] px-4 py-2 text-on-surface focus:outline-none focus:ring-2 focus:ring-primary text-[13px]"
          />
        </label>
        {error && <p role="alert" className="text-error text-[13px]" data-testid="add-dataset-error">{error}</p>}
        <button
          type="submit"
          data-testid="add-dataset-submit"
          disabled={saving}
          className="w-full py-2 bg-black text-white rounded-full font-label-md font-bold hover:bg-[#1a1a1a] transition-colors disabled:opacity-50"
        >
          {saving ? 'Adding…' : 'Add dataset'}
        </button>
      </form>
    </div>
  );
}

/* ── Group day cell ──
   One matching day inside the group view. It looks like a DayCell
   (same border, aspect, hover edge) but its chart comes from ANY
   dataset via getStoredThumbFor — the group spans years, so the
   current-dataset thumbnail cache cannot serve it. The caption names
   the day, its date and the tags that made it match. */
function fmtGroupDate(iso) {
  if (!iso) return '';
  const d = new Date(`${iso}T12:00:00`);
  return Number.isNaN(d.getTime()) || fmtCapsuleDate(iso) === '' ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}
// Round 14: group/all cells memoised. Scan results rebuild week/day
// objects on every rescan/search keystroke, so identity compare
// never hits — compare the fields the cell actually renders.
const sameCrossCell = (a, b) => (
  a.evaluation === b.evaluation
  && a.rowIndex === b.rowIndex
  && a.colIndex === b.colIndex
  && a.onOpen === b.onOpen
  && a.week.datasetId === b.week.datasetId
  && a.week.weekId === b.week.weekId
  && a.week.params === b.week.params
  && a.day.day === b.day.day
  && a.day.hasChart === b.day.hasChart
  && a.day.date === b.day.date
  && a.day.rules === b.day.rules
  && (a.day.tags ?? []).join('\u0001') === (b.day.tags ?? []).join('\u0001')
);
/* Round 24 B14: cross-year thumb load with bounded retry + heal.
   A failed load used to settle the cell on "No Trade" until
   remount, and a truncated thumb that sniffed clean was never
   regenerated (the journal DayCell heals; group/all did not).
   Null/reject while a chart exists retries twice with backoff;
   an <img> error heals the tier once per URL. */
function useCrossThumb(week, day, enabled) {
  const [thumbState, setThumbState] = useState({ key: '', url: null });
  const cellKey = `${week.datasetId}|${week.weekId}|${day.day}`;
  const thumb = thumbState.key === cellKey ? thumbState.url : null;
  const healedRef = useRef('');
  useEffect(() => {
    let cancelled = false;
    let timer = null;
    retainGroupThumb(week.datasetId, week.weekId, day.day);
    if (enabled) {
      const attempt = (n) => {
        getStoredThumbFor(week.datasetId, week.weekId, day.day)
          .then((u) => {
            if (cancelled) return;
            if (u) { setThumbState({ key: cellKey, url: u }); return; }
            if (day.hasChart !== false && n < 2) {
              timer = setTimeout(() => { if (!cancelled) attempt(n + 1); }, n === 0 ? 600 : 1800);
              return;
            }
            setThumbState({ key: cellKey, url: null });
          })
          .catch(() => {
            if (cancelled) return;
            if (n < 2) timer = setTimeout(() => { if (!cancelled) attempt(n + 1); }, n === 0 ? 600 : 1800);
            else setThumbState({ key: cellKey, url: null });
          });
      };
      attempt(0);
    }
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      releaseGroupThumb(week.datasetId, week.weekId, day.day);
    };
  }, [cellKey, week.datasetId, week.weekId, day.day, day.hasChart, enabled]);
  const onThumbError = useCallback(() => {
    if (!thumb || healedRef.current === thumb) return;
    healedRef.current = thumb;
    healGroupThumbTier(week.datasetId, week.weekId, day.day)
      .then((url) => { if (url && url !== thumb) setThumbState({ key: cellKey, url }); })
      .catch(() => {});
  }, [thumb, cellKey, week.datasetId, week.weekId, day.day]);
  return { thumb, thumbState, cellKey, onThumbError };
}
const GroupDayCell = memo(function GroupDayCell({ week, day, onOpen, evaluation = false, rowIndex = 0, colIndex = 0 }) {
  // Round 8 MED25: key the thumb to this cell (same pattern as
  // AllYearDayCell) — Virtuoso reuses the component for another
  // week/day while scrolling, and the old unkeyed state showed the
  // previous cell's chart until the new thumb landed. A failed load
  // settles on "No Trade" instead of an unhandled rejection.
  const { thumb, thumbState, cellKey, onThumbError } = useCrossThumb(week, day, true);
  return (
    <div
      data-testid={`group-cell-${week.datasetId}-${week.weekId}-${day.day}`}
      data-kb-cell data-kb-row={rowIndex} data-kb-col={colIndex} tabIndex={0}
      role="button" aria-label={`${day.day}${day.date ? ` ${fmtGroupDate(day.date)}` : ''}${day.tags?.length ? `, tags ${day.tags.join(', ')}` : ''}${evaluationAria(evaluation, day.rules ?? {}, week.params)}. Press Enter to open`}
      onClick={(e) => e.currentTarget.focus()}
      onDoubleClick={() => onOpen(week, day, thumb)}
      className="glass-cell relative border border-[#262626] rounded overflow-hidden aspect-[1916/1000] cursor-pointer bg-black hover:shadow-[inset_0_0_0_1px_rgba(255,255,255,0.3)] transition-shadow"
      title="Double-click to open"
    >
      {/* Evaluation flip: same 3D flip as DayCell — the chart face and
          the report face share this box, the toggle rotates it 180°.
          The caption stays outside the flip so the day/date stays
          readable in both modes. */}
      <FlipBox evaluation={evaluation} className="absolute inset-0"
        back={<EvalReportFace scores={day.rules ?? {}} params={week.params} />}
        front={(
        <div className="absolute inset-0 overflow-hidden" style={{ backfaceVisibility: 'hidden' }}>
          {thumb ? (
            <img alt={`${day.day}${day.date ? ` ${fmtGroupDate(day.date)}` : ''} chart${day.tags?.length ? `, tags ${day.tags.join(', ')}` : ''}`} src={thumb} decoding="async" loading="eager" draggable={false} onError={onThumbError}
              fetchPriority={isVisibleThumbWeek(`${week.datasetId}|${week.weekId}`) ? 'high' : 'low'}
              className="w-full h-full object-contain opacity-90" />
          ) : thumbState.key !== cellKey && day.hasChart !== false ? (
            <ChartSkeleton />
          ) : (
            <div className="w-full h-full flex items-center justify-center">
              <span className="text-white/60 font-label-md text-[calc(11px*var(--tz,1))] uppercase tracking-wide">No Trade</span>
            </div>
          )}
        </div>
        )} />
      {!evaluation && <DateCapsule iso={day.date} />}
      <div className="absolute bottom-0 left-0 right-0 bg-black/70 px-[calc(8px*var(--tz,1))] py-[calc(4px*var(--tz,1))]">
        <div className="text-white text-[calc(12px*var(--tz,1))] font-bold leading-tight">{day.day}{day.date ? ` · ${fmtGroupDate(day.date)}` : ''}</div>
        {day.tags.length > 0 && (
          <div className="text-white/60 text-[calc(11px*var(--tz,1))] leading-tight truncate" title={day.tags.join(' · ')}>{day.tags.join(' · ')}</div>
        )}
      </div>
    </div>
  );
}, sameCrossCell);

/* ── Cross-year view ──
   The panel shared by the group view and the All-years view: one
   section per week (dataset + week label on the header line), days as
   GroupDayCells. The group view passes the group's matches; the
   All-years view passes every day of the index — or the search matches
   when a search is active. */
function CrossYearView({ testid, scrollId, title, subtitle, totalText, emptyText, weeks, onOpen, actionLabel, onAction, evaluation = false, zoom = 1 }) {
  // Virtualised (2026-12-22): a 200-week group used to render all
  // 1,000 cells / ~10,660 DOM nodes at once. Rows now mount only
  // near the viewport, in the panel's own scroller (header fixed
  // above it), keyed by zoom: round 19 probe (B-M1) showed
  // react-virtuoso has no size-tree invalidation — mounted across a
  // zoom, unmounted rows keep old-zoom sizes and the total drifts.
  // Mitigation: zoom steps coalesce into one commit (see zoomStep),
  // so rapid zooming remounts once, not per 0.1 step.
  //
  // Scroll place (round 8 HIGH3): keyed by the group's ID, not its
  // title — renaming a group used to remount the list at the top and
  // strand the saved position under the old name. Zoom remounts
  // Virtuoso, so the position is restored (scaled by the zoom
  // ratio) with retries while the fresh list measures itself, and
  // saving is suppressed during the restore so the remount's
  // scroll-to-0 can never overwrite the saved place. The same
  // restore runs on group switch and on return from a cell.
  const virtuosoRef = useRef(null);
  const panelRef = useRef(null);
  const [panelWidth, setPanelWidth] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 0));
  useEffect(() => {
    const el = panelRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => setPanelWidth(el.clientWidth));
    ro.observe(el);
    setPanelWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  // Cross-year row = heading + caption cell row (round B overscan).
  const crossRowHeight = gridRowHeight(panelWidth / (zoom || 1), zoom) + 72 * zoom;
  const scrollKey = `sb_cross_scroll_${testid}_${scrollId ?? title}`;
  const lastKnownRef = useRef(null); // { key, top, zoom } — latest real position
  const pendingSaveRef = useRef(null);
  const saveRafRef = useRef(null);
  const lastSaveAtRef = useRef(0);
  const scrollClassTimerRef = useRef(null);
  // Never leave html.sb-scrolling stuck on unmount mid-scroll
  // (it would keep dialogue glass opaque / transitions off).
  useEffect(() => () => {
    if (scrollClassTimerRef.current) clearTimeout(scrollClassTimerRef.current);
    document.documentElement.classList.remove('sb-scrolling');
  }, []);
  const restoringRef = useRef(false);
  const restoreEpochRef = useRef(0);
  const restoredForRef = useRef('');
  const restoreTargetRef = useRef(null); // { id, target }

  const writeSaved = useCallback((key, top, z) => {
    writeViewState(key, JSON.stringify({ top, zoom: z }));
  }, []);
  const flushSave = useCallback(() => {
    if (saveRafRef.current) { clearTimeout(saveRafRef.current); saveRafRef.current = null; }
    const pending = pendingSaveRef.current;
    pendingSaveRef.current = null;
    if (pending) writeSaved(pending.key, pending.top, pending.zoom);
  }, [writeSaved]);
  // Flush a throttled save when leaving (unmount / group switch /
  // tab hide) so the last scroll position is never lost.
  useEffect(() => flushSave, [scrollKey, flushSave]);
  useEffect(() => {
    const onHide = () => { if (document.visibilityState === 'hidden') flushSave(); };
    document.addEventListener('visibilitychange', onHide);
    return () => document.removeEventListener('visibilitychange', onHide);
  }, [flushSave]);

  useLayoutEffect(() => {
    const restoreId = `${scrollKey}|${zoom}`;
    if (!weeks || weeks.length === 0) {
      // No scroller yet. Suppress saving until the restore below
      // runs, so the list mounting at 0 cannot erase the place.
      if (restoredForRef.current !== restoreId) restoringRef.current = true;
      return undefined;
    }
    if (restoredForRef.current !== restoreId) {
      restoredForRef.current = restoreId;
      let target = 0;
      const known = lastKnownRef.current;
      if (known && known.key === scrollKey && known.top > 0) {
        target = known.zoom ? known.top * (zoom / known.zoom) : known.top;
      } else {
        try {
          // Fall back to the pre-round-8 title key once, so a place
          // saved before this fix is still found (then re-saved by id).
          const saved = JSON.parse(
            readViewState(scrollKey)
            || (scrollId ? readViewState(`sb_cross_scroll_${testid}_${title}`) : null)
            || 'null',
          );
          if (saved && Number.isFinite(saved.top) && saved.top > 0) target = Number.isFinite(saved.zoom) && saved.zoom > 0 ? saved.top * (zoom / saved.zoom) : saved.top;
        } catch { /* corrupted saved position: start at top */ }
      }
      restoreTargetRef.current = { id: restoreId, target };
      lastKnownRef.current = { key: scrollKey, top: target, zoom };
      if (!(target > 0)) {
        restoringRef.current = false;
        return undefined;
      }
    } else if (!restoringRef.current) {
      return undefined; // already restored for this group+zoom (rename, rescan)
    }
    // Restore with retries: the fresh Virtuoso measures its rows
    // over the next frames and clamps scrollTop until its total
    // height can hold the target. Saving stays suppressed until
    // the target sticks (or the list bottom clamps it).
    restoringRef.current = true;
    const epoch = ++restoreEpochRef.current;
    const { target } = restoreTargetRef.current;
    let frames = 0;
    let raf = null;
    const settle = () => {
      restoringRef.current = false;
      const scroller = panelRef.current?.querySelector('[data-virtuoso-scroller]');
      const top = scroller ? scroller.scrollTop : target;
      lastKnownRef.current = { key: scrollKey, top, zoom };
      pendingSaveRef.current = null;
      writeSaved(scrollKey, top, zoom);
    };
    const attempt = () => {
      if (epoch !== restoreEpochRef.current) return; // user took over
      const scroller = panelRef.current?.querySelector('[data-virtuoso-scroller]');
      if (scroller) {
        const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
        const want = maxTop > 0 ? Math.min(target, maxTop) : target;
        if (Math.abs(scroller.scrollTop - want) > 2) {
          virtuosoRef.current?.scrollTo({ top: want });
        }
        const reached = Math.abs(scroller.scrollTop - want) <= 2;
        // Clamped at a still-growing bottom: keep retrying briefly
        // in case the measured height catches up with the target.
        if (reached && target <= maxTop + 2) { settle(); return; }
      }
      if (++frames >= 60) { settle(); return; }
      raf = requestAnimationFrame(attempt);
    };
    attempt();
    return () => { if (raf) cancelAnimationFrame(raf); };
    // title is deliberately not a dependency: a rename must not
    // re-restore (or remount) anything.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [weeks, scrollKey, zoom, scrollId, testid, writeSaved]);

  // The user grabbing the scroll (wheel / touch / nav keys) during
  // a restore wins immediately — never fight them for the place.
  const cancelRestore = useCallback(() => {
    if (!restoringRef.current) return;
    restoringRef.current = false;
    restoreEpochRef.current++; // stop the retry loop, not just saving
    const scroller = panelRef.current?.querySelector('[data-virtuoso-scroller]');
    if (scroller) {
      lastKnownRef.current = { key: scrollKey, top: scroller.scrollTop, zoom };
    }
  }, [scrollKey, zoom]);

  return (
    <div
      ref={panelRef}
      role="region" aria-label={title}
      data-testid={testid}
      data-kb-scope
      data-kb-rows={weeks?.length ?? 0}
      data-kb-cols={5}
      onWheel={cancelRestore}
      onTouchStart={cancelRestore}
      onKeyDown={(e) => {
        if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) cancelRestore();
      }}
      className="bg-[#212121] border border-[#262626] rounded-xl shadow-sm flex flex-col h-full min-h-0"
      // Zoom (2026-12-12): --tz was never set on this panel, so the
      // zoom buttons changed nothing in Groups. Same true-zoom width
      // as the normal table; inner sizes scale via calc(* var(--tz)).
      // Round 8 MED28: height is 100% of the workspace, not
      // 100vh-48px — the fixed height plus a horizontal scrollbar
      // made the outer container scroll vertically too (double
      // scroll, clipped bottom). minWidth matches the journal's
      // 225px day-cell minimum (5×225 + 4×8 gaps + 2×16 padding),
      // not the stale copied 1481px.
      style={{ '--tz': zoom, width: 'calc(100% * var(--tz))', minWidth: 'calc(1189px * var(--tz))', height: '100%' }}
    >
      <div className="flex items-center gap-[calc(12px*var(--tz))] px-[calc(16px*var(--tz))] py-[calc(12px*var(--tz))] border-b border-[#262626] flex-wrap shrink-0">
        <span className="font-bold text-white text-[calc(15px*var(--tz))]" title={title}>{title}</span>
        {subtitle && <span className="text-white/50 text-[calc(12px*var(--tz))] font-bold">{subtitle}</span>}
        <span className="text-white/50 text-[calc(12px*var(--tz))]">{totalText}</span>
        <button
          onClick={onAction}
          className="ml-auto rounded-full bg-black border border-black px-[calc(12px*var(--tz))] py-[calc(6px*var(--tz))] text-[calc(12px*var(--tz))] font-bold text-white hover:bg-[#1a1a1a] transition-colors"
        >
          {actionLabel}
        </button>
      </div>
      {weeks === null ? (
        <div role="status" className="py-16 text-center text-on-surface-variant font-label-md text-label-md">Loading matches…</div>
      ) : weeks.length === 0 ? (
        <div className="py-16 text-center text-on-surface-variant font-label-md text-label-md">{emptyText}</div>
      ) : (
        <Virtuoso
          ref={virtuosoRef}
          key={`${testid}-${scrollId ?? title}-${zoom}`}
          data={weeks}
          // Round 27: key rows by week identity, not index, so
          // insert/delete/reorder cannot reuse a row component
          // (label/thumb/drag state) for a different week.
          computeItemKey={(index, week) => `${week.datasetId}|${week.weekId}`}
          style={{ flex: '1 1 auto', minHeight: 0 }}
          className="custom-scrollbar"
          overscan={{ main: crossRowHeight * 3, reverse: crossRowHeight * 3 }}
          increaseViewportBy={{ top: crossRowHeight * 2, bottom: crossRowHeight * 2 }}
          rangeChanged={(range) => {
            // P5: exact visible weeks for the fetchPriority split.
            setVisibleThumbWeeks(weeks.slice(range.startIndex, range.endIndex + 1)
              .map((w) => `${w.datasetId}|${w.weekId}`));
            // Package 2: All/Groups pre-decode parity — warm decode
            // for visible + overscan cross-year cells already
            // URL-resident (arrivals schedule themselves in storage).
            hintCrossYearPredecode(
              weeks.slice(Math.max(0, range.startIndex - 2), range.endIndex + 4)
                .flatMap((w) => WEEKDAYS.map((dayName) => ({ datasetId: w.datasetId, weekId: w.weekId, dayName }))),
            );
          }}
          defaultItemHeight={crossRowHeight}
          onScroll={(e) => {
            // Suppressed while restoring (a transient 0 must not
            // erase the saved place); otherwise throttled to
            // 250ms + flush on hide/unmount (scroll round D —
            // was a storage write per frame).
            noteGridScroll();
            const scroller = e.currentTarget;
            scroller.classList.add('sb-scrolling');
            // GPU-crash fix: html-level class lets open dialogue/
            // menu glass drop its backdrop blur while cells move
            // under it (portals live outside the scroller).
            document.documentElement.classList.add('sb-scrolling');
            if (scrollClassTimerRef.current) clearTimeout(scrollClassTimerRef.current);
            scrollClassTimerRef.current = setTimeout(() => {
              scroller.classList.remove('sb-scrolling');
              document.documentElement.classList.remove('sb-scrolling');
            }, 160);
            if (restoringRef.current) return;
            const top = scroller.scrollTop;
            lastKnownRef.current = { key: scrollKey, top, zoom };
            pendingSaveRef.current = { key: scrollKey, top, zoom };
            const now = Date.now();
            if (now - lastSaveAtRef.current >= 250) {
              lastSaveAtRef.current = now;
              flushSave();
            } else if (!saveRafRef.current) {
              saveRafRef.current = setTimeout(() => {
                saveRafRef.current = null;
                lastSaveAtRef.current = Date.now();
                flushSave();
              }, 250 - (now - lastSaveAtRef.current));
            }
          }}
          itemContent={(rowIndex, week) => {
            // Round 8 MED11: a rem=-only week gaps every day; show
            // the remarks that matched (the scan carries them on
            // each day) so the row explains itself, highlighted
            // like the journal's remarks cell.
            const remarksText = week.days?.find((d) => d.remarks)?.remarks;
            const remOnly = !!remarksText && !week.days.some((d) => d.matched !== false);
            return (
              <div key={`${week.datasetId}|${week.weekId}`} className="border-b border-[#262626] px-[calc(16px*var(--tz))] py-[calc(12px*var(--tz))]">
                <div className="font-bold text-white text-[calc(13px*var(--tz))] mb-[calc(8px*var(--tz))]">
                  {datasetLabel(week.dataset)}{week.label ? ` — ${week.label}` : ''}
                </div>
                {remOnly && (
                  <div
                    data-testid={`group-remarks-${week.datasetId}-${week.weekId}`}
                    className="selectable mb-[calc(8px*var(--tz))] rounded px-[calc(8px*var(--tz))] py-[calc(6px*var(--tz))] ring-2 ring-inset ring-[#2962ff] bg-[#2962ff]/10 text-primary font-bold text-[calc(13px*var(--tz))] leading-snug whitespace-pre-line"
                  >
                    {remarksText}
                  </div>
                )}
                <div className="grid grid-cols-5 gap-[calc(8px*var(--tz))]">
                  {/* Matching-cells search (2026-12-22): five weekday
                      slots — a matching cell sits under its weekday,
                      unmatched days are empty spacers. */}
                  {WEEKDAYS.map((dayName, colIndex) => {
                    const day = week.days.find((d) => d.day === dayName);
                    return day && day.matched !== false ? (
                      <GroupDayCell key={dayName} week={week} day={day} onOpen={onOpen} evaluation={evaluation} rowIndex={rowIndex} colIndex={colIndex} />
                    ) : (
                      <div key={dayName} data-testid={`group-gap-${week.datasetId}-${week.weekId}-${dayName}`}
                        data-kb-gap data-kb-row={rowIndex} data-kb-col={colIndex}
                        aria-hidden="true" className="aspect-[1916/1000]" />
                    );
                  })}
                </div>
              </div>
            );
          }}
        />
      )}
    </div>
  );
}

/* ── All-years stacked rows (2026-12-12) ──
   Selecting All in the year pill stacks the years' rows in the normal
   journal table: latest year's rows first, then the previous year's
   chunk below it, and so on — same interface, just stacked. These
   rows mirror WeekRow/DayCell exactly (same columns, cells, blue
   search perimeter, evaluation flip) but read across datasets, so
   they are browse-only: double-click opens the day (switching to its
   year), remarks click opens that year's remarks. Editing happens in
   the year's own view / detail page, as before. Virtualised like the
   normal grid, so every year stays reachable by scrolling. */
const AllYearDayCell = memo(function AllYearDayCell({ week, day, onOpen, matchesSearch = false, searchActive = false, evaluation = false, rowIndex = 0, colIndex = 0 }) {
  const { thumb, thumbState, cellKey, onThumbError } = useCrossThumb(
    week, day, !!(day.hasChart && !(searchActive && !matchesSearch)),
  );
  // Matching-cells search (2026-12-22): empty gap, as in DayCell.
  if (searchActive && !matchesSearch) {
    return (
      <div
        data-testid={`all-day-gap-${week.datasetId}-${week.weekId}-${day.day}`}
        data-kb-gap data-kb-row={rowIndex} data-kb-col={colIndex}
        aria-hidden="true"
        className="relative border-r border-[#262626] overflow-hidden aspect-[1916/1000]"
      />
    );
  }
  return (
    <div
      data-testid={`all-day-cell-${week.datasetId}-${week.weekId}-${day.day}`}
      data-kb-cell data-kb-row={rowIndex} data-kb-col={colIndex} tabIndex={0}
      role="button" aria-label={`${day.day}${day.date ? ` ${fmtGroupDate(day.date)}` : ''}, ${day.hasChart ? 'chart' : 'no chart'}${evaluationAria(evaluation, day.rules ?? {}, week.params)}. Press Enter to open`}
      onClick={(e) => e.currentTarget.focus()}
      onDoubleClick={() => onOpen(week, day, thumb)}
      title="Double-click to open"
      className={`glass-cell relative border-r border-[#262626] overflow-hidden p-[calc(4px*var(--tz))] outline-none cursor-pointer transition-colors hover:shadow-[inset_0_0_0_1px_rgba(255,255,255,0.3)] aspect-[1916/1000] ${matchesSearch ? 'ring-2 ring-inset ring-[#2962ff] bg-[#2962ff]/10' : ''}`}
    >
      <FlipBox evaluation={evaluation} className="absolute inset-[calc(4px*var(--tz))]"
        back={<EvalReportFace scores={day.rules ?? {}} params={week.params} />}
        front={(
        <div className={`absolute inset-0 rounded border overflow-hidden ${thumb || (day.hasChart && thumbState.key !== cellKey) ? 'border-outline-variant/50 bg-surface-container-lowest' : 'border-outline-variant/50 border-dashed bg-surface-container-lowest flex flex-col items-center justify-center gap-[calc(2px*var(--tz))]'}`} style={{ backfaceVisibility: 'hidden' }}>
          {thumb ? (
            <img alt={`${day.day}${day.date ? ` ${fmtGroupDate(day.date)}` : ''} chart`} src={thumb} decoding="async" loading="eager" draggable={false} onError={onThumbError}
              fetchPriority={isVisibleThumbWeek(`${week.datasetId}|${week.weekId}`) ? 'high' : 'low'}
              className="w-full h-full object-contain opacity-90 hover:opacity-100" />
          ) : day.hasChart && thumbState.key !== cellKey ? (
            <ChartSkeleton />
          ) : (
            <span className="text-on-surface-variant/70 font-label-md text-[calc(9px*var(--tz))] uppercase tracking-wide text-center px-[calc(4px*var(--tz))]">No Trade</span>
          )}
        </div>
        )} />
      {!evaluation && <DateCapsule iso={day.date} />}
    </div>
  );
}, (a, b) => sameCrossCell(a, b)
  && a.matchesSearch === b.matchesSearch
  && a.searchActive === b.searchActive
  && a.day.hasChart === b.day.hasChart);

// Round 19 (B-M4): matched flags arrive precomputed from the
// parent's single stack-search pass — the row used to re-run
// dayOutlineMatchesQuery + tag lowercasing per day on every render.
const AllYearRow = memo(function AllYearRow({ week, gridCols, matchedDays = null, remarksMatch = false, onOpen, onOpenRemarks, evaluation = false, rowIndex = 0 }) {
  return (
    <div
      className="grid hover:bg-surface-container-high transition-colors group w-full"
      data-testid={`all-week-row-${week.datasetId}-${week.weekId}`}
      style={{ gridTemplateColumns: gridCols }}
    >
      {/* Week label — same Month/Dates lines as the normal row, with
          the year under them so the stacked chunks stay identifiable. */}
      <div className="p-[calc(12px*var(--tz))] border-r border-outline-variant flex flex-col justify-center gap-[calc(4px*var(--tz))]">
        <div className="font-label-md font-bold text-on-surface px-[calc(4px*var(--tz))] py-[calc(2px*var(--tz))] w-full" style={{ fontSize: 'calc(14px * var(--tz))', lineHeight: 'calc(20px * var(--tz))' }}>
          {week.weekStart || 'Month'}
        </div>
        <div className="font-label-md font-bold text-on-surface-variant opacity-70 px-[calc(4px*var(--tz))] py-[calc(2px*var(--tz))] w-full" style={{ fontSize: 'calc(14px * var(--tz))', lineHeight: 'calc(20px * var(--tz))' }}>
          {week.weekEnd || 'Dates'}
        </div>
        <div data-testid={`all-week-year-${week.datasetId}-${week.weekId}`} className="font-label-md font-bold text-white/60 px-[calc(4px*var(--tz))] w-full" style={{ fontSize: 'calc(11px * var(--tz))', lineHeight: 'calc(14px * var(--tz))' }}>
          {week.dataset.year}
        </div>
      </div>
      {daysByWeekday(week.days, (day) => ({ day, tags: [], notes: '', hasChart: false, rules: {} })).map((day, colIndex) => (
        <AllYearDayCell
          key={day.day}
          rowIndex={rowIndex}
          colIndex={colIndex}
          week={week}
          day={day}
          onOpen={onOpen}
          matchesSearch={matchedDays ? matchedDays.has(day.day) : false}
          searchActive={matchedDays !== null}
          evaluation={evaluation}
        />
      ))}
      <div
        className={`p-[calc(12px*var(--tz))] flex items-start relative group/rem cursor-pointer hover:bg-surface-bright transition-colors border-b border-[#262626] ${remarksMatch ? 'ring-2 ring-inset ring-[#2962ff] bg-[#2962ff]/10' : ''}`}
        data-testid={`all-remarks-cell-${week.datasetId}-${week.weekId}`}
        tabIndex={0} role="button" aria-label={`Edit remarks for week ${week.weekStart} ${week.weekEnd}`}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpenRemarks(week); } }}
        onClick={() => { if (!window.getSelection()?.toString()) onOpenRemarks(week); }}
        title="Click to add or edit remarks"
      >
        <div className="selectable w-full font-body-md text-[calc(13px*var(--tz))] leading-snug text-primary font-bold line-clamp-5 whitespace-pre-line">
          {week.remarksPreview || <span className="text-on-surface-variant/70 font-normal">Click to add remarks…</span>}
        </div>
      </div>
    </div>
  );
});

/* ── Year menu: custom glass list, NOT a native <select> ──
   2027-01-02 (user photo): the native select popup is drawn by
   Windows/Electron, unthemed — hovering turned the list white and
   the years invisible, clearing only when the cursor left. CSS
   cannot theme that popup reliably in Electron, so the year pill
   is now the same portal glass menu as Index/Groups: All first,
   then years latest-first, current marked, hover/focus translucent
   white on glass (never a white fill). Keyboard: Enter/Space or
   Arrow keys open, arrows/Home/End move, typeahead by first
   character, Enter picks, Escape/Tab/outside press close with
   focus returning to the pill (useMenuPattern). */
function YearMenu({ years, value, disabled, onPick }) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef(null);
  const btnRef = useRef(null);
  const menuRef = useRef(null);
  const menuRect = useAnchorRect(open, anchorRef);
  const close = useCallback(() => setOpen(false), []);
  const { closeAndReturn } = useMenuPattern({
    open, onClose: close, anchorRef: btnRef, menuRef, initial: 'current',
  });
  const options = [
    { value: '__all__', label: 'All' },
    ...years.map((y) => ({ value: String(y), label: String(y) })),
  ];
  const current = options.find((o) => o.value === String(value)) ?? options[0];
  const pick = (v) => () => { onPick(v); closeAndReturn(); };
  const rowCls = (active) => `flex w-full items-center gap-2 px-3 py-2 rounded-lg text-[13px] font-bold text-left transition-colors ${active ? 'bg-white/10 text-white' : 'text-white/80 hover:bg-white/10 hover:text-white focus:bg-white/10 focus:text-white'}`;
  return (
    <div className="relative shrink-0" ref={anchorRef}>
      <button
        ref={btnRef}
        type="button"
        data-testid="dataset-year-select"
        data-value={current.value}
        aria-label="Year"
        aria-haspopup="menu" aria-expanded={open}
        disabled={disabled}
        onClick={() => { if (open) close(); else setOpen(true); }}
        onKeyDown={(e) => {
          if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
            e.preventDefault();
            if (!open) setOpen(true);
          }
        }}
        className="sb-glass-header-btn appearance-none bg-black border border-black rounded-full pl-3 pr-7 py-1.5 text-[13px] font-label-md font-bold text-white focus:outline-none focus:ring-2 focus:ring-primary cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
      >
        {current.label}
        <span aria-hidden="true" className="material-symbols-outlined absolute right-2 top-1/2 -translate-y-1/2 text-[16px] text-white pointer-events-none">expand_more</span>
      </button>
      {open && (
        <>
          {createPortal(<div data-testid="year-menu-backdrop" className="fixed inset-0 z-20" onClick={close} onContextMenu={(e) => { e.preventDefault(); close(); }} />, document.body)}
          {menuRect && createPortal(
          <div
            ref={menuRef} role="menu" aria-label="Year"
            data-testid="year-menu"
            onKeyDown={(e) => {
              // Typeahead, like the native select: 'a' -> All,
              // a digit -> first year starting with it, cycling.
              if (e.key.length !== 1 || e.metaKey || e.ctrlKey || e.altKey) return;
              const items = [...(menuRef.current?.querySelectorAll('[data-menu-item]') ?? [])];
              const start = items.indexOf(document.activeElement);
              const ordered = [...items.slice(start + 1), ...items.slice(0, start + 1)];
              const hit = ordered.find((el) => el.textContent.trim().toLowerCase().startsWith(e.key.toLowerCase()));
              if (hit) { e.preventDefault(); hit.focus(); }
            }}
            style={{ position: 'fixed', left: Math.max(8, Math.min(menuRect.left, window.innerWidth - 148)), top: menuRect.bottom + 8, minWidth: Math.max(140, menuRect.width) }}
            className="sb-glass-dialog z-50 max-h-[70vh] overflow-y-auto custom-scrollbar py-1 px-1"
          >
            {options.map((o) => {
              const active = o.value === current.value;
              return (
                <button
                  key={o.value} type="button" role="menuitemradio" data-menu-item
                  aria-checked={active}
                  aria-current={active ? 'true' : undefined}
                  data-testid={`year-option-${o.value === '__all__' ? 'all' : o.value}`}
                  data-value={o.value}
                  onClick={pick(o.value)}
                  className={rowCls(active)}
                >
                  <span className="w-4 shrink-0 text-center">{active ? '✓' : ''}</span>
                  <span>{o.label}</span>
                </button>
              );
            })}
          </div>, document.body)}
        </>
      )}
    </div>
  );
}

/* ── Dataset menu: the index list, split into Indices and Events ──
   The header button shows the current index (or the open event's
   name); its dropdown is the top-down list. INDICES is a flat list
   of index names — no per-index expansion: the year pill in the
   header picks the year (and All), and the Charts/Evaluation toggle
   picks the mode. EVENTS lists the event grids. Each section ends
   with its own New option, inside the same dropdown — there is no
   sidebar taking margin space. */
function DatasetMenu({ datasets, currentDataset, activeEventId, events, onOpenDataset, onOpenEvent, onNewIndex, onNewEvent, onRenameIndex, onRenameEvent }) {
  const [open, setOpen] = useState(false);
  // Right-click Edit (2027-01-01): context = { kind:'index'|'event',
  // key (index name | event id), name, x, y } | null; editing is the
  // same target while its inline rename field is showing. The context
  // menu and editor render INSIDE the dropdown portal, so the menu
  // pattern's outside-press close never fires on their own presses.
  const [context, setContext] = useState(null);
  const [editing, setEditing] = useState(null); // { kind, key, name, seq }
  const [draft, setDraft] = useState('');
  const [editError, setEditError] = useState('');
  // Round 26 B-M3: saving is scoped to ONE editor (by seq), not
  // shared — closing/reopening the dropdown mid-save and starting
  // a rename on another row used to freeze the second editor
  // behind the first save's flag, and the first completion then
  // cleared/stole focus from/dropped its error into the second.
  const [savingSeq, setSavingSeq] = useState(null);
  const editSeqRef = useRef(0);
  const saving = savingSeq !== null && editing !== null && savingSeq === editing.seq;
  const anchorRef = useRef(null);
  const btnRef = useRef(null);
  const menuRef = useRef(null);
  const contextRef = useRef(null);
  const editInputRef = useRef(null);
  const menuRect = useAnchorRect(open, anchorRef);
  const closeAll = useCallback(() => {
    editSeqRef.current++; // invalidate any in-flight save's side-effects
    setOpen(false); setContext(null); setEditing(null); setEditError('');
  }, []);
  // Round 17 portal-menu pattern: Escape/focus-return/arrows/aria
  // (Tab used to escape into the page behind the portal).
  const { closeAndReturn } = useMenuPattern({
    open, onClose: closeAll, anchorRef: btnRef, menuRef, initial: 'current',
  });
  const indices = [...new Set(datasets.map((d) => d.index))];
  const rowCls = (active) => `flex w-full items-center gap-2 px-2 py-1.5 rounded-lg text-[13px] font-bold text-left transition-colors ${active ? 'bg-white/10 text-white' : 'text-white/70 hover:bg-white/5 hover:text-white'}`;
  const activeEvent = events.find((e) => e.id === activeEventId);
  const label = activeEvent ? activeEvent.name : currentDataset.index;
  const pick = (fn) => () => { fn(); closeAndReturn(); };
  const rowTestId = (kind, key) => (kind === 'index' ? `menu-index-${idxSlug(key)}` : `menu-event-${key}`);
  const focusRow = (kind, key) => {
    requestAnimationFrame(() => {
      menuRef.current?.querySelector(`[data-testid="${rowTestId(kind, key)}"]`)?.focus();
    });
  };
  const openContext = (e, kind, key, name) => {
    e.preventDefault();
    e.stopPropagation();
    editSeqRef.current++; // B-M3: an in-flight save no longer owns the UI
    setEditing(null); setEditError('');
    setContext({ kind, key, name, x: e.clientX, y: e.clientY });
  };
  // A press anywhere outside the little Edit menu dismisses it (the
  // dropdown itself follows its own outside-press rule; a press on
  // another row then still selects that row, a right-press opens
  // that row's Edit menu instead).
  useEffect(() => {
    if (!context) return undefined;
    const onPointerDown = (e) => {
      if (!contextRef.current?.contains(e.target)) setContext(null);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [context]);
  const startEdit = () => {
    if (!context) return;
    setDraft(context.name); setEditError('');
    setEditing({ ...context, seq: ++editSeqRef.current }); setContext(null);
  };
  const cancelEdit = () => {
    if (!editing || saving) return;
    const { kind, key } = editing;
    editSeqRef.current++;
    setEditing(null); setEditError('');
    focusRow(kind, key);
  };
  const saveEdit = async () => {
    if (!editing || saving) return;
    const target = editing;
    const clean = draft.trim();
    if (!clean) { setEditError(target.kind === 'index' ? 'Index name is required.' : 'Event name is required.'); return; }
    if (clean === target.name) { cancelEdit(); return; }
    setSavingSeq(target.seq); setEditError('');
    // B-M3: completion side-effects (clear editor, focus, error)
    // apply only while THIS editor is still the active one — the
    // dropdown may have closed/reopened and another rename may be
    // in progress by the time the storage write lands. The rename
    // itself still completes in storage either way.
    const stillActive = () => editSeqRef.current === target.seq;
    try {
      if (target.kind === 'index') await onRenameIndex(target.key, clean);
      else await onRenameEvent(target.key, clean);
      if (!stillActive()) return;
      setEditing(null);
      focusRow(target.kind, target.kind === 'index' ? clean : target.key);
    } catch (err) {
      if (!stillActive()) return;
      setEditError(err?.message ?? 'Could not rename. Please try again.');
      // Keep focus in the editor so Escape cancels the rename
      // instead of closing the whole dropdown.
      requestAnimationFrame(() => { editInputRef.current?.focus(); editInputRef.current?.select(); });
    } finally {
      setSavingSeq((prev) => (prev === target.seq ? null : prev));
    }
  };
  const renderEditor = (kind, sublabel) => (
    <div
      data-testid={`menu-rename-${kind}`}
      data-escape-self data-tab-self
      className="px-2 py-1.5 rounded-lg bg-white/5"
      onKeyDown={(e) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelEdit(); }
        if (e.key === 'Tab') {
          // Keep Tab inside the little rename form (input/Save/Cancel).
          const items = [...e.currentTarget.querySelectorAll('input:not([disabled]), button:not([disabled])')];
          if (!items.length) return;
          e.preventDefault(); e.stopPropagation();
          const i = items.indexOf(document.activeElement);
          items[(i + (e.shiftKey ? -1 : 1) + items.length) % items.length]?.focus();
        }
      }}
    >
      <span className="text-[11px] font-bold tracking-wider text-white/50">
        {kind === 'index' ? 'EDIT INDEX NAME' : 'EDIT EVENT NAME'}
      </span>
      <div className="flex items-center gap-1.5 mt-1">
        <input
          autoFocus ref={editInputRef}
          data-testid={`menu-rename-${kind}-input`}
          aria-label={kind === 'index' ? 'Index name' : 'Event name'}
          value={draft}
          aria-disabled={saving}
          onChange={(e) => { if (!saving) { setDraft(e.target.value); setEditError(''); } }}
          onFocus={(e) => e.target.select()}
          onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); saveEdit(); } }}
          className="flex-1 min-w-0 bg-[#2f2f2f] border border-[#262626] rounded px-2 py-1 text-[13px] font-bold text-white focus:outline-none focus:border-white disabled:opacity-50"
        />
        <button
          data-testid={`menu-rename-${kind}-save`}
          aria-disabled={saving}
          onClick={saveEdit}
          className="shrink-0 bg-black border border-black text-white text-[12px] font-bold rounded-full px-3 py-1 hover:bg-[#1a1a1a] transition-colors disabled:opacity-50"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
        <button
          data-testid={`menu-rename-${kind}-cancel`}
          aria-disabled={saving}
          onClick={cancelEdit}
          className="shrink-0 bg-black border border-[#262626] text-white text-[12px] font-bold rounded-full px-3 py-1 hover:bg-[#1a1a1a] transition-colors disabled:opacity-50"
        >
          Cancel
        </button>
      </div>
      {sublabel && <div className="text-white/50 text-[11px] font-bold mt-1">{sublabel}</div>}
      {editError && <p role="alert" data-testid={`menu-rename-${kind}-error`} className="text-[#dc2626] text-[12px] font-bold mt-1">{editError}</p>}
    </div>
  );
  return (
    <div className="relative shrink-0" ref={anchorRef}>
      <button
        ref={btnRef}
        data-testid="dataset-menu-btn"
        aria-label="Index and events"
        aria-haspopup="menu" aria-expanded={open}
        onMouseEnter={preloadEventGrid}
        onFocus={preloadEventGrid}
        onClick={() => { if (open) closeAll(); else setOpen(true); }}
        className="sb-glass-header-btn appearance-none bg-black border border-black rounded-full pl-3 pr-7 py-1.5 text-[13px] font-label-md font-bold text-white focus:outline-none focus:ring-2 focus:ring-primary cursor-pointer max-w-[200px] flex items-center gap-1"
      >
        <span data-testid="dataset-menu-btn-label" className="truncate" title={label}>{label}</span>
        <span aria-hidden="true" className="material-symbols-outlined absolute right-2 top-1/2 -translate-y-1/2 text-[16px] text-white pointer-events-none">expand_more</span>
      </button>
      {open && (
        <>
          {createPortal(<div data-testid="dataset-menu-backdrop" className="fixed inset-0 z-20" onClick={closeAll} onContextMenu={(e) => { e.preventDefault(); closeAll(); }} />, document.body)}
          {menuRect && createPortal(
          <div
            ref={menuRef} role="menu" aria-label="Indices and events"
            data-testid="dataset-menu"
            onScroll={() => { if (context) setContext(null); }}
            style={{ position: 'fixed', left: Math.max(8, Math.min(menuRect.left, window.innerWidth - 308)), top: menuRect.bottom + 8 }}
            className="sb-glass-dialog z-50 w-[300px] max-h-[70vh] overflow-y-auto custom-scrollbar py-2 px-1"
          >
            <div aria-hidden="true" className="text-[11px] font-bold tracking-wider text-white/50 px-2 pt-1 pb-2">INDICES</div>
            {indices.map((idx) => {
              const isCurrent = idx === currentDataset.index;
              if (editing?.kind === 'index' && editing.key === idx) {
                return <div key={idx}>{renderEditor('index')}</div>;
              }
              return (
                <button
                  key={idx} role="menuitem"
                  data-testid={`menu-index-${idxSlug(idx)}`}
                  aria-current={isCurrent && !activeEventId ? 'true' : undefined}
                  aria-keyshortcuts="Shift+F10"
                  title="Right-click to edit name"
                  onClick={pick(() => onOpenDataset(idx))}
                  onContextMenu={(e) => openContext(e, 'index', idx, idx)}
                  onKeyDown={(e) => openMenuFromKeyboard(e, (ev) => openContext(ev, 'index', idx, idx))}
                  className={rowCls(isCurrent && !activeEventId)}
                >
                  <span className="truncate" title={idx}>{idx}</span>
                </button>
              );
            })}
            <button role="menuitem" data-testid="menu-new-index" onClick={pick(onNewIndex)} className={rowCls(false)}>
              <span className="text-[16px] font-black leading-none shrink-0 w-[18px] text-center">+</span>
              <span>New index</span>
            </button>
            <div aria-hidden="true" className="text-[11px] font-bold tracking-wider text-white/50 px-2 pt-3 pb-2">EVENTS</div>
            {events.map((ev) => (
              editing?.kind === 'event' && editing.key === ev.id
                ? <div key={ev.id}>{renderEditor('event', ev.index)}</div>
                : (
                  <button
                    key={ev.id} role="menuitem"
                    data-testid={`menu-event-${ev.id}`}
                    aria-keyshortcuts="Shift+F10"
                    title="Right-click to edit name"
                    onMouseEnter={preloadEventGrid}
                    onFocus={preloadEventGrid}
                    onClick={pick(() => onOpenEvent(ev))}
                    onContextMenu={(e) => openContext(e, 'event', ev.id, ev.name)}
                    onKeyDown={(e) => openMenuFromKeyboard(e, (ev2) => openContext(ev2, 'event', ev.id, ev.name))}
                    className={`${rowCls(activeEventId === ev.id)} flex-col !items-start !gap-0 py-2`}
                  >
                    <span className="truncate w-full" title={ev.name}>{ev.name}</span>
                    <span className="text-white/50 text-[11px] font-bold">{ev.index}</span>
                  </button>
                )
            ))}
            <button role="menuitem" data-testid="menu-new-event" onMouseEnter={preloadEventGrid} onFocus={preloadEventGrid} onClick={pick(onNewEvent)} className={rowCls(false)}>
              <span className="text-[16px] font-black leading-none shrink-0 w-[18px] text-center">+</span>
              <span>New event</span>
            </button>
            {context && (
              <div
                ref={contextRef} role="menu"
                aria-label={`Edit ${context.name}`}
                data-testid="dataset-row-ctx-menu"
                data-escape-self
                style={{
                  position: 'fixed', zIndex: 60,
                  left: Math.max(8, Math.min(context.x, window.innerWidth - 168)),
                  top: Math.max(8, Math.min(context.y, window.innerHeight - 64)),
                }}
                className="sb-glass-dialog px-1.5 py-1"
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault(); e.stopPropagation();
                    const { kind, key } = context;
                    setContext(null); focusRow(kind, key);
                  }
                }}
              >
                <button
                  autoFocus role="menuitem"
                  data-testid="dataset-row-edit-btn"
                  onClick={startEdit}
                  className="flex w-[140px] items-center gap-2 rounded-full border border-[#262626] px-4 py-1.5 text-left text-[14px] font-label-md font-bold text-white hover:bg-[#2f2f2f] transition-colors"
                >
                  <span aria-hidden="true" className="material-symbols-outlined text-[16px]">edit</span>
                  Edit
                </button>
              </div>
            )}
          </div>, document.body)}
        </>
      )}
    </div>
  );
}

/* ── New event modal ──
   The space to fill in the name of the event, then the index name,
   then Save. Same popup style as Add index / year. Saving creates
   the event (in the separate events format) and opens its grid. */
function NewEventModal({ onClose, onCreated }) {
  const dialogRef = useDialogTrap();
  const [eventName, setEventName] = useState('');
  const [indexName, setIndexName] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const existingIndexes = [...new Set(getDatasets().map((d) => d.index))];

  useEffect(() => {
    const fn = (e) => { if (e.key === 'Escape' && !saving) onClose(); };
    document.addEventListener('keydown', fn);
    return () => document.removeEventListener('keydown', fn);
  }, [onClose, saving]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setSaving(true);
    try {
      const ev = await createEvent(eventName, indexName);
      await onCreated(ev);
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] bg-black/20 flex items-center justify-center p-4" onClick={(e) => { if (e.target === e.currentTarget && !saving) onClose(); }}>
      <form ref={dialogRef} role="dialog" aria-modal="true" aria-label="New event" onSubmit={handleSubmit} className="sb-glass-dialog p-6 w-[340px] flex flex-col gap-4 animate-expand">
        <div className="flex justify-between items-center">
          <h2 className="font-headline-sm text-on-surface font-bold">New event</h2>
          <button type="button" onClick={onClose} disabled={saving} aria-label="Close" className="bg-black text-white hover:bg-[#1a1a1a] transition-colors p-1.5 rounded-full disabled:opacity-30">
            <span aria-hidden="true" className="material-symbols-outlined text-[20px]">close</span>
          </button>
        </div>
        <p className="text-on-surface-variant text-[13px]">
          An event is a freeform grid of plain boxes — text, numbers or pictures — for one specific event. It is stored separately from your index journals.
        </p>
        <label className="flex flex-col gap-1.5">
          <span className="text-[12px] font-label-md text-on-surface-variant">Event name</span>
          <input
            data-testid="new-event-name-input"
            value={eventName}
            onChange={(e) => setEventName(e.target.value)}
            placeholder="e.g. Budget Day 2026"
            autoFocus
            className="w-full bg-[#2f2f2f] rounded-full border border-[#262626] px-4 py-2 text-on-surface placeholder:text-on-surface-variant focus:outline-none focus:ring-2 focus:ring-primary text-[13px]"
          />
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-[12px] font-label-md text-on-surface-variant">Index</span>
          <input
            data-testid="new-event-index-input"
            list="new-event-index-list"
            value={indexName}
            onChange={(e) => setIndexName(e.target.value)}
            placeholder="e.g. Nifty 50"
            className="w-full bg-[#2f2f2f] rounded-full border border-[#262626] px-4 py-2 text-on-surface placeholder:text-on-surface-variant focus:outline-none focus:ring-2 focus:ring-primary text-[13px]"
          />
          <datalist id="new-event-index-list">
            {existingIndexes.map((idx) => <option key={idx} value={idx} />)}
          </datalist>
        </label>
        {error && <p role="alert" className="text-error text-[13px]" data-testid="new-event-error">{error}</p>}
        <button
          type="submit"
          data-testid="new-event-save-btn"
          disabled={saving || !eventName.trim() || !indexName.trim()}
          className="w-full bg-black text-white font-bold rounded-full py-2 hover:bg-[#1a1a1a] transition-colors disabled:opacity-30"
        >
          {saving ? 'Saving…' : 'Save event'}
        </button>
      </form>
    </div>
  );
}

/* ── Event settings ──
   In event mode the settings button opens this instead of the
   dataset Settings panel (wipe/delete-index mean nothing for an
   event): rename the event, or delete it with the red data-loss
   confirmation. */
function EventSettingsPanel({ event, onClose, onRenamed, onDeleted }) {
  // Round 17: trapped like Settings (was Tab-escapable, no Escape).
  const dialogRef = useDialogTrap();
  const panelRef = useRef(null);
  const [name, setName] = useState(event.name);
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    const fn = (e) => {
      if (e.key !== 'Escape' || saving) return;
      if (confirming) setConfirming(false);
      else onClose();
    };
    document.addEventListener('keydown', fn);
    return () => document.removeEventListener('keydown', fn);
  }, [onClose, confirming, saving]);
  // Outside press closes, like the Settings panel's backdrop click
  // and every dropdown (2026-12-28) — this panel has no backdrop,
  // so it used to stay up until its × was clicked. Mirrors Escape:
  // while the delete confirmation is showing, an outside press
  // only steps back from the confirmation; while a rename is
  // saving it does nothing. The settings button itself is exempt
  // (its click toggles the panel), and the press is never blocked,
  // so the clicked control still works.
  useEffect(() => {
    const onPointerDown = (e) => {
      if (saving) return;
      if (panelRef.current?.contains(e.target)) return;
      if (e.target?.closest?.('[data-testid="settings-btn"]')) return;
      if (confirming) setConfirming(false);
      else onClose();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [onClose, confirming, saving]);
  return (
    <div ref={(el) => { dialogRef.current = el; panelRef.current = el; }} role="dialog" aria-modal="false" aria-label="Event settings" data-testid="event-settings" className="sb-glass-dialog fixed right-4 top-[60px] z-50 w-[320px] max-w-[calc(100vw-2rem)] p-4 flex flex-col gap-3">
      <div className="flex justify-between items-center">
        <span className="font-bold text-white text-[14px]">Event settings</span>
        <button onClick={onClose} aria-label="Close settings" className="w-7 h-7 flex items-center justify-center rounded-full text-white/60 hover:text-white hover:bg-[#2f2f2f] transition-colors">
          <span aria-hidden="true" className="material-symbols-outlined text-[18px]">close</span>
        </button>
      </div>
      <label className="flex flex-col gap-1.5">
        <span className="text-[12px] font-label-md text-white/50">Event name</span>
        <input
          data-testid="event-rename-input"
          value={name}
          onChange={(e) => setName(e.target.value)}
          className="w-full bg-[#212121] border border-[#262626] rounded px-2 py-1.5 text-[13px] font-bold text-white focus:outline-none focus:border-white"
        />
      </label>
      <button
        data-testid="event-rename-btn"
        disabled={saving || !name.trim() || name.trim() === event.name}
        onClick={async () => {
          setSaving(true);
          try {
            const ev = await renameEvent(event.id, name);
            if (ev) onRenamed(ev);
          } catch (err) { void showAlert(err?.message ?? 'Could not rename the event. Please try again.'); }
          finally { setSaving(false); }
        }}
        className="w-full bg-black border border-black text-white font-bold rounded-full py-2 hover:bg-[#1a1a1a] transition-colors disabled:opacity-30"
      >
        Rename
      </button>
      {!confirming ? (
        <button
          data-testid="event-delete-btn"
          onClick={() => setConfirming(true)}
          className="w-full bg-black border border-[#dc2626] text-[#dc2626] font-bold rounded-full py-2 hover:bg-[#dc2626]/10 transition-colors"
        >
          Delete event
        </button>
      ) : (
        <div className="flex flex-col gap-2">
          <p className="text-[#dc2626] text-[13px] font-bold">Delete “{event.name}”? The grid and its pictures are gone for good.</p>
          <div className="flex gap-2">
            <button
              data-testid="event-delete-confirm-btn"
              onClick={async () => { try { await deleteEvent(event.id); onDeleted(); } catch { void showAlert('Could not delete the event. Please try again.'); } }}
              className="flex-1 bg-[#dc2626] text-white font-bold rounded-full py-2 hover:opacity-90 transition-colors"
            >
              Delete
            </button>
            <button
              onClick={() => setConfirming(false)}
              className="flex-1 bg-black border border-[#262626] text-white font-bold rounded-full py-2 hover:bg-[#1a1a1a] transition-colors"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/* ═══════════════════════════════════════════
   WeeklyJournal Page
═══════════════════════════════════════════ */
export default function WeeklyJournal() {
  const [allTrades, setAllTrades] = useState(() => [...trades, ...getExtraWeeks()]);
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const search = searchParams.get('q') || '';
  const setSearch = useCallback((val) => {
    // Stability round 4: mirror into view state so returning
    // from a cell (Back navigates to plain '/') restores the search
    // instead of dropping it. B17: localStorage, so it also
    // survives closing and reopening the app.
    if (val) writeViewState('sb_search', val);
    else removeViewState('sb_search');
    if (val) {
      setSearchParams({ q: val });
    } else {
      setSearchParams({});
    }
  }, [setSearchParams]);
  useEffect(() => {
    if (!searchParams.get('q')) {
      const saved = readViewState('sb_search');
      if (saved) setSearchParams({ q: saved }, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // B-M3: draft + autocomplete live in SearchBox; the parent keeps
  // only the committed query, a draft mirror ref (save-as-group) and
  // a stable search ref DayCell reads at click time (memo-safe).
  const searchDraftRef = useRef(search);
  const searchBoxRef = useRef(null);
  const searchRef = useRef(search);
  searchRef.current = search;
  const clearSearch = useCallback(() => {
    if (searchBoxRef.current) searchBoxRef.current.clear();
    else { searchDraftRef.current = ''; setSearch(''); }
  }, [setSearch]);
  const [remarksModal, setRemarksModal] = useState(null);  // trade object | null
  // Per-week versions (perf step 10): bumped for ONE week when its
  // remarks modal closes, so only that memoised WeekRow re-reads the
  // remarks it just saved (the modal writes to storage directly, and no
  // other prop of the row changes on close). Previously a single global
  // counter was passed to every row, so closing any modal recomputed
  // every row's preview.
  const [remarksVersions, setRemarksVersions] = useState({});
  // Scroll round A: no root thumbsVersions state — each WeekRow
  // subscribes to its own week (subscribeThumbsForWeek), and
  // notifications coalesce per frame in storage, so a thumb burst
  // re-renders only the arriving rows.
  const [showSettings, setShowSettings] = useState(false);
  // Round 17 roving tabindex: one Tab stop per grid (kbNav.js).
  useEffect(() => { installRovingGrids(); }, []);
  const [showGoTo, setShowGoTo] = useState(false);
  // Right-click menu on a Week cell: { weekId, x, y } | null. Position is
  // the cursor, clamped into the viewport when the menu opens.
  const [weekCtxMenu, setWeekCtxMenu] = useState(null);
  const weekCtxMenuRef = useRef(null);
  const [datasets, setDatasets] = useState(() => getDatasets());
  const [currentDataset, setCurrentDataset] = useState(() => getCurrentDataset());
  const [showAddDataset, setShowAddDataset] = useState(false);
  const [switchingDataset, setSwitchingDataset] = useState(false);

  // Chart groups — saved property queries across every index/year.
  const [groups, setGroups] = useState(() => getGroups());
  const [groupsOpen, setGroupsOpen] = useState(false);
  const groupsAnchorRef = useRef(null);
  const groupsBtnRef = useRef(null);
  const groupsMenuRef = useRef(null);
  // Round 17: groups popover carries a form (rename/save), so Tab
  // cycles inside it; Escape returns focus to the groups button.
  const { closeAndReturn: closeGroupsAndReturn } = useMenuPattern({
    open: groupsOpen, onClose: () => setGroupsOpen(false),
    anchorRef: groupsBtnRef, menuRef: groupsMenuRef, trap: true,
  });
  // Week insert-row context menu: same pattern, opener = focused
  // week-label input (Shift+F10) or wherever focus was (right-click).
  const { closeAndReturn: closeWeekCtxAndReturn } = useMenuPattern({
    open: !!weekCtxMenu, onClose: () => setWeekCtxMenu(null),
    anchorRef: null, menuRef: weekCtxMenuRef,
  });
  const groupsMenuRect = useAnchorRect(groupsOpen, groupsAnchorRef);
  // Selected group persists in view state (like All/Evaluation):
  // entering a cell and coming back remounts the journal, and the
  // group must stay selected until the user changes it (reported
  // 2026-12-12 — it reset to the default index/year).
  const [activeGroupId, setActiveGroupId] = useState(() => {
    const saved = readViewState('sb_active_group');
    return saved && getGroups().some((g) => g.id === saved) ? saved : null;
  });
  useEffect(() => {
    if (activeGroupId) writeViewState('sb_active_group', activeGroupId);
    else removeViewState('sb_active_group');
  }, [activeGroupId]);
  // Round 19 (B-M2): seed from the module scan cache so returning
  // from a cell paints matches immediately (no Loading flash/rescan)
  // when nothing changed while away.
  const [groupMatches, setGroupMatches] = useState(() => {
    const g = getGroups().find((x) => x.id === activeGroupId);
    return g ? (peekUiScan(`group|${g.id}|${g.query}`) ?? null) : null;
  });
  // Which group groupMatches belongs to (round 8 LOW31): switching
  // groups used to show the previous group's matches under the new
  // title until the rescan landed. Render only matches owned by
  // the active group; anything else is "Loading matches…".
  const [groupMatchesForId, setGroupMatchesForId] = useState(() => (groupMatches ? activeGroupId : null));
  const [groupCounts, setGroupCounts] = useState({});
  const [showNewGroup, setShowNewGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [newGroupQuery, setNewGroupQuery] = useState('');
  const [renamingGroupId, setRenamingGroupId] = useState(null);
  const [renameDraft, setRenameDraft] = useState('');
  const activeGroup = groups.find((g) => g.id === activeGroupId) ?? null;

  // Year = All: the years' rows stacked in the normal table, latest
  // year first (scanIndexStack). Persisted in view state
  // (like viewMode): opening a cell and coming back remounts the
  // journal, and All must still be selected on return (reported
  // 2026-12-12 — it fell back to a single year).
  const [allYears, setAllYears] = useState(() => readViewState('sb_all_years') === '1');
  useEffect(() => {
    writeViewState('sb_all_years', allYears ? '1' : '0');
  }, [allYears]);
  const [allYearsStack, setAllYearsStack] = useState(
    () => peekUiScan(`stack|${getCurrentDataset().index}`) ?? null,
  ); // null = not scanned yet (round 19: cache-seeded on return)
  const [stackRefresh, setStackRefresh] = useState(0);

  const [dateFilter, setDateFilter] = useState(() => {
    // Round 25 B17: shape-validate the restored filter — a stale/
    // damaged value used to flow into the row filter unchecked.
    try {
      const saved = readViewState('sb_date_filter');
      const v = saved ? JSON.parse(saved) : null;
      const iso = (x) => typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x);
      if (v?.type === 'date' && iso(v.date)) return { type: 'date', date: v.date };
      if (v?.type === 'range' && iso(v.from) && iso(v.to) && v.from <= v.to) {
        return { type: 'range', from: v.from, to: v.to };
      }
      if (saved) removeViewState('sb_date_filter');
      return null;
    } catch {
      return null;
    }
  });

  const [tableZoom, setTableZoom] = useState(() => {
    const saved = readViewState('sb_zoom');
    const parsed = saved ? parseFloat(saved) : 1.0;
    // Scan fix #31: the clamp here used to accept up to 4.0 while
    // zoomIn caps at 3.0 (and '+' disables at >= 4.0) — a saved 3.5
    // left the zoom stuck above the button's own ceiling. One ceiling.
    return !isNaN(parsed) && parsed >= 0.5 && parsed <= 3.0 ? parsed : 1.0;
  });

  const tableZoomRef = useRef(tableZoom);
  tableZoomRef.current = tableZoom;
  const gridBottomRef = useRef(null);
  const virtuosoRef = useRef(null);

  // Charts vs Evaluation view: 'charts' keeps the current grid;
  // 'evaluation' flips every day cell to its rule-check report.
  // Persisted in view state (same pattern as sb_zoom): the journal
  // remounts when the user comes back from a cell, and a plain useState
  // default would reset the mode to Charts on every return trip.
  const [viewMode, setViewMode] = useState(() =>
    readViewState('sb_view_mode') === 'evaluation' ? 'evaluation' : 'charts',
  );
  const evaluation = viewMode === 'evaluation';
  useEffect(() => {
    writeViewState('sb_view_mode', viewMode);
  }, [viewMode]);
  // True only until the first mount commits: a zoom change remounts
  // Virtuoso (key={tableZoom} below) and must NOT re-apply
  // initialTopMostItemIndex, or the list would jump back to the top.
  const isFirstVirtuosoMount = useRef(true);
  useEffect(() => { isFirstVirtuosoMount.current = false; });

  // Preserve the scroll position across the Virtuoso remount that a
  // committed zoom change triggers: unmounting the list briefly
  // empties the container, so the browser clamps scrollTop to 0. The
  // saved position (captured before the commit) is scaled by the
  // zoom ratio so the same rows stay in view. useLayoutEffect runs
  // before paint, so there is no flash of the top of the list.
  const prevZoomRef = useRef(tableZoom);
  useLayoutEffect(() => {
    if (prevZoomRef.current === tableZoom) return;
    const ratio = tableZoom / prevZoomRef.current;
    prevZoomRef.current = tableZoom;
    const container = scrollContainerRef.current;
    const savedTop = zoomScrollTopRef.current;
    const savedLeft = zoomScrollLeftRef.current;
    if (!container || (savedTop <= 0 && savedLeft <= 0)) return;
    const targetTop = savedTop * ratio;
    const targetLeft = savedLeft * ratio;
    // Rows re-measure over the next few frames; until the total
    // height can hold the target, the browser clamps the assignment.
    // Retry until it sticks (or 10 frames pass, or another zoom
    // change supersedes this one).
    let attempts = 0;
    const restore = () => {
      const el = scrollContainerRef.current;
      if (!el || prevZoomRef.current !== tableZoom) return;
      if (el.scrollTop !== targetTop) el.scrollTop = targetTop;
      if (el.scrollLeft !== targetLeft) el.scrollLeft = targetLeft;
      if ((el.scrollTop !== targetTop || el.scrollLeft !== targetLeft) && attempts++ < 10) {
        requestAnimationFrame(restore);
      }
    };
    restore();
    requestAnimationFrame(restore);
  }, [tableZoom]);
  const scrollContainerRef = useRef(null);
  const scrollContentRef = useRef(null);  // Lenis content node (inner wrapper)
  const [scrollParent, setScrollParent] = useState(null);
  // Seeded from the window width so the FIRST Virtuoso render
  // already carries a near-exact defaultItemHeight (the container
  // is full-viewport width); ResizeObserver refines it after.
  const [gridWidth, setGridWidth] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 0));
  useEffect(() => {
    if (!scrollParent || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => setGridWidth(scrollParent.clientWidth));
    ro.observe(scrollParent);
    setGridWidth(scrollParent.clientWidth);
    return () => ro.disconnect();
  }, [scrollParent]);
  const scrollPos = useRef({ top: 0, left: 0 });

  // B17: the return target now survives restart (localStorage), so
  // validate it like the other restored state: a dataset that no
  // longer exists (deleted, or replaced by an import) or a
  // non-weekday day must not hijack a fresh open — drop the stale
  // target instead of highlighting/scrolling to a wrong cell.
  const rawTargetWeekId = location.state?.returnWeekId || readViewState('sb_last_week_id');
  const rawTargetDay = location.state?.returnDay || readViewState('sb_last_day');
  // Round 24 B15: week ids repeat across datasets — the return
  // target carries its dataset so All-years highlight/initial
  // index cannot land on the same week id in the wrong year.
  const rawTargetDatasetId = location.state?.returnDatasetId || readViewState('sb_last_dataset_id');
  const targetStale = Boolean(rawTargetWeekId) && (
    (rawTargetDatasetId && !getDatasets().some((d) => d.id === rawTargetDatasetId))
    || (rawTargetDay && !WEEKDAYS.includes(rawTargetDay))
  );
  const targetWeekId = targetStale ? null : rawTargetWeekId;
  const targetDay = targetStale ? null : rawTargetDay;
  const targetDatasetId = targetStale ? null : rawTargetDatasetId;
  useEffect(() => {
    if (!targetStale) return;
    removeViewState('sb_last_week_id');
    removeViewState('sb_last_day');
    removeViewState('sb_last_dataset_id');
  }, [targetStale]);

  const isRestoringRef = useRef(Boolean(readViewState('sb_scroll_left') || readViewState('sb_scroll_top') || targetWeekId));
  // Scan fix #25: epoch for the scroll-restore loop below — a dataset
  // switch bumps it to cancel an in-flight restore of the OLD list's
  // position (the loop reads its targets once, so removing the
  // saved keys alone would not stop it).
  const restoreEpochRef = useRef(0);

  // No Lenis here: the journal grid uses NATIVE scrolling. Virtuoso is
  // built for native scroll, and Lenis smoothing the same container was
  // the main source of scroll fight / lag (it re-rendered rows on every
  // smooth-scroll tick). Lenis lives on for window scrolling in
  // TradeDetail only. Scroll restoration below is a direct assignment,
  // which is safe now that nothing owns the scroll position.
  // Ref callback — called by React with the DOM node once it mounts
  const scrollContainerRefCallback = useCallback((node) => {
    if (node) {
      scrollContainerRef.current = node;
      setScrollParent(node);
    }
  }, []);

  /* ── Switch index/year dataset: reloads the grid with that dataset's weeks ── */
  const handleSwitchDataset = useCallback(async (id, { preserveSearch = false } = {}) => {
    if (id === getCurrentDataset().id || switchingDataset) return false;
    setSwitchingDataset(true);
    try {
      await switchDataset(id);
      setDatasets(getDatasets());
      setCurrentDataset(getCurrentDataset());
      setAllTrades([...trades, ...getExtraWeeks()]);
      // Bug 9: clear the search through clearSearch, not setSearch('') —
      // a search typed just before the switch leaves a debounce timer
      // pending, and that timer would re-apply the old search to the
      // new dataset within 100ms. And reset the date filter, which
      // belongs to the dataset just left, not the one just opened.
      // Stability round 4: a browse-open from All/group (other-year
      // cell) returns to the same view — its search must survive.
      if (!preserveSearch) {
        clearSearch();
        setDateFilter(null);
        removeViewState('sb_date_filter');
      }
      removeViewState('sb_last_week_id');
      removeViewState('sb_last_day');
      removeViewState('sb_last_dataset_id');
      // Scan fix #25: the old dataset's scroll position must not be
      // restored onto the new one. Remove the saved keys AND cancel
      // the in-flight restore loop (it captured its targets when it
      // started, so the key removal alone would not stop it).
      removeViewState('sb_scroll_top');
      removeViewState('sb_scroll_left');
      restoreEpochRef.current++;
      isRestoringRef.current = false;
      if (!preserveSearch) scrollContainerRef.current?.scrollTo({ top: 0, left: 0 });
      return true;
    } catch (err) {
      // A failed switch used to be a silent unhandled rejection: the
      // UI kept showing the old dataset while storage may have moved.
      console.warn('Dataset switch failed:', err);
      void showAlert(err?.message ?? 'Could not switch dataset. Please try again.');
      setDatasets(getDatasets());
      setCurrentDataset(getCurrentDataset());
      setAllTrades([...trades, ...getExtraWeeks()]);
      return false;
    } finally {
      setSwitchingDataset(false);
    }
  }, [switchingDataset, clearSearch]);

  // ── Chart groups ──
  const refreshGroups = useCallback(() => setGroups(getGroups()), []);
  const clearGroup = useCallback(() => { setActiveGroupId(null); setGroupMatches(null); }, []);

  // ── Events: freeform grids, separate from Index × Year datasets ──
  const [events, setEvents] = useState(() => getEvents());
  const [activeEventId, setActiveEventId] = useState(() => readViewState('sb_active_event'));
  useEffect(() => {
    if (activeEventId) writeViewState('sb_active_event', activeEventId);
    else removeViewState('sb_active_event');
  }, [activeEventId]);
  const [showNewEvent, setShowNewEvent] = useState(false);
  const activeEvent = events.find((e) => e.id === activeEventId) ?? null;
  // Round 25 B17: a restored event id that no longer exists is
  // dropped instead of being written back forever.
  useEffect(() => {
    if (activeEventId && !events.some((e) => e.id === activeEventId)) {
      setActiveEventId(null);
    }
  }, [activeEventId, events]);
  const eventMode = activeEvent !== null;
  // Package 2: idle-prefetch the event chunk after first paint
  // when events exist (intent prefetch covers the no-events-yet
  // create path). Restored event mode loads it immediately via
  // lazy() behind the fallback — no journal flash.
  useEffect(() => {
    if (eventMode || events.length === 0) return undefined;
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(() => preloadEventGrid(), { timeout: 3000 });
      return () => window.cancelIdleCallback?.(id);
    }
    const t = setTimeout(preloadEventGrid, 1500);
    return () => clearTimeout(t);
  }, [eventMode, events.length]);
  const eventGridRef = useRef(null);
  const refreshEvents = useCallback(() => setEvents(getEvents()), []);
  const openEvent = useCallback((ev) => {
    setActiveGroupId(null);
    setAllYears(false);
    setActiveEventId(ev.id);
  }, []);
  const closeEvent = useCallback(() => setActiveEventId(null), []);
  // Right-click Edit in the dropdown: rename only the stored name —
  // dataset/event ids (and everything keyed by them) stay put, so
  // selection, groups, search and view state carry over untouched.
  const renameIndexFromMenu = useCallback(async (oldName, newName) => {
    await renameIndex(oldName, newName);
    setDatasets(getDatasets());
    setCurrentDataset(getCurrentDataset());
    refreshEvents(); // events filed under the index follow its name
  }, [refreshEvents]);
  const renameEventFromMenu = useCallback(async (id, newName) => {
    await renameEvent(id, newName);
    refreshEvents();
  }, [refreshEvents]);
  // The menu picks the index only — the year pill picks the year (and
  // All). Another index lands on its latest year; the current index
  // is a no-op (it just closes an open event, if any).
  const openDatasetFromMenu = useCallback((index) => {
    if (index === getCurrentDataset().index) { closeEvent(); clearGroup(); return; }
    // Look the dataset up by index+year: a renamed index keeps its
    // pre-rename dataset ids, so the id cannot be derived from the
    // (new) name.
    const target = datasets.filter((d) => d.index === index)
      .sort((a, b) => b.year - a.year)[0];
    if (!target) return;
    // Leave event/group only once the switch lands — a stalled or
    // failed switch must not strand the user out of their view.
    handleSwitchDataset(target.id).then((ok) => {
      if (ok) { closeEvent(); clearGroup(); }
    });
  }, [closeEvent, clearGroup, datasets, handleSwitchDataset]);
  const addEventRow = useCallback(() => { eventGridRef.current?.addRow(); }, []);
  // Scan the active group's matches across every dataset.
  useEffect(() => {
    if (!activeGroupId) { setGroupMatches(null); setGroupMatchesForId(null); return; }
    const group = groups.find((g) => g.id === activeGroupId);
    if (!group) { setGroupMatches(null); setGroupMatchesForId(null); return; }
    let cancelled = false;
    // Round 19 (B-M2): module-cached by data version — return from a
    // cell reuses the same result object, no rescan/clone.
    cachedUiScan(`group|${group.id}|${group.query}`, () => scanGroupMatches(parseSearchQuery(group.query)))
      .then((m) => { if (!cancelled) { setGroupMatches(m); setGroupMatchesForId(activeGroupId); } })
      .catch((e) => { console.warn('Group scan failed:', e); if (!cancelled) { setGroupMatches([]); setGroupMatchesForId(activeGroupId); } });
    return () => { cancelled = true; };
  }, [activeGroupId, groups]);
  // Matches are only shown under their own group's title (LOW31).
  // A rename keeps the same id and query, so its matches stay
  // valid through the rescan; a switch shows Loading, not stale rows.
  const visibleGroupMatches = groupMatchesForId === activeGroupId ? groupMatches : null;
  // All-years stack: every week row of the index, years stacked
  // latest-first. Scanned once per entry/refresh (search then filters
  // the stack in memory, same semantics as the single-year grid — a
  // week shows when any day matches, matching cells get the blue
  // perimeter). Pending week saves flush first so the current year's
  // chunk never reads stale documents. allTrades is a dep so a week
  // added with + rescans into the view.
  useEffect(() => {
    if (!allYears || activeGroup) { setAllYearsStack(null); return; }
    let cancelled = false;
    flushAllWeekDocs()
      .catch(() => {})
      .then(() => cachedUiScan(`stack|${currentDataset.index}`, () => scanIndexStack(currentDataset.index)))
      .then((m) => { if (!cancelled) setAllYearsStack(m); })
      .catch((e) => { console.warn('All-years scan failed:', e); if (!cancelled) setAllYearsStack([]); });
    return () => { cancelled = true; };
  }, [allYears, activeGroup, currentDataset.index, allTrades, stackRefresh]);
  // Match counts for the dropdown — scanned when it opens, so the list
  // shows how many days each group holds across all years. One scan
  // bucketed over all groups (L8), not one scan per group.
  useEffect(() => {
    if (!groupsOpen) return;
    let cancelled = false;
    scanGroupCounts(groups).then((c) => { if (!cancelled) setGroupCounts(c); }).catch(() => {});
    return () => { cancelled = true; };
  }, [groupsOpen, groups]);
  const saveNewGroup = useCallback(async () => {
    let g;
    try { g = await createGroup(newGroupName, newGroupQuery); }
    catch { void showAlert('Could not save the group. Please try again.'); return; }
    refreshGroups();
    setShowNewGroup(false);
    setNewGroupName('');
    setNewGroupQuery('');
    closeEvent(); // activating a group leaves an open event behind too
    setAllYears(false); // L2: activating a group leaves All-years behind
    setActiveGroupId(g.id);
    setGroupsOpen(false);
  }, [newGroupName, newGroupQuery, refreshGroups]);
  const removeGroup = useCallback(async (id) => {
    const g = groups.find((x) => x.id === id);
    if (!await showConfirm(`Delete the group "${g?.name ?? ''}"? The saved search will be removed; no charts are deleted.`)) return;
    try { await deleteGroup(id); } catch { void showAlert('Could not delete the group. Please try again.'); return; }
    refreshGroups();
    removeViewState(`sb_cross_scroll_group-view_${id}`); // B17: no orphan scroll keys in localStorage
    if (id === activeGroupId) { setActiveGroupId(null); setGroupMatches(null); }
  }, [activeGroupId, groups, refreshGroups]);
  const renameCancelledRef = useRef(false);
  const saveRename = useCallback(async () => {
    if (renameCancelledRef.current) { renameCancelledRef.current = false; setRenamingGroupId(null); return; }
    if (renamingGroupId && renameDraft.trim()) {
      try { await renameGroup(renamingGroupId, renameDraft.trim()); refreshGroups(); }
      catch { void showAlert('Could not rename the group. Please try again.'); }
    }
    setRenamingGroupId(null);
  }, [renamingGroupId, renameDraft, refreshGroups]);
  // Open a group cell: the detail page only knows the current dataset,
  // so switch first when the cell lives in another year, then navigate
  // the way DayCell does (thumbnail placeholder, no full preload).
  const groupNavEpochRef = useRef(0);
  const openGroupCell = useCallback(async (week, dayEntry, thumb = null) => {
    const epoch = ++groupNavEpochRef.current;
    const container = document.querySelector('[data-testid="main-scroll-container"]');
    if (container) {
      writeViewState('sb_scroll_top', container.scrollTop.toString());
      writeViewState('sb_scroll_left', container.scrollLeft.toString());
    }
    if (week.datasetId !== currentDataset.id) {
      await handleSwitchDataset(week.datasetId, { preserveSearch: true });
      // L9: a second switch may have landed while this one was in
      // flight (double-clicking a group cell during a switch). If the
      // current dataset is no longer the cell's, navigating would open
      // the detail page in the wrong dataset ("Trade not found") — bail.
      if (getCurrentDataset().id !== week.datasetId) return;
      if (epoch !== groupNavEpochRef.current) return; // a newer click wins
    }
    // Round 19 (B-H2): no full-original await — navigate with the
    // cell's thumbnail as placeholder; medium upgrades inline, the
    // original loads only for fullscreen.
    writeViewState('sb_last_week_id', week.weekId);
    writeViewState('sb_last_day', dayEntry.day);
    writeViewState('sb_last_dataset_id', week.datasetId);
    const [weekStart = '', weekEnd = ''] = (week.label || '').split(' – ');
    navigate(`/trade/${week.weekId}`, {
      state: {
        weekId: week.weekId,
        weekStart,
        weekEnd,
        remarks: '',
        search,
        day: { day: dayEntry.day, img: thumb },
      },
    });
  }, [currentDataset.id, handleSwitchDataset, navigate, search]);
  // Multi-frame restoration to ensure Virtuoso and layout dimensions have settled
  useEffect(() => {
    if (!scrollParent) return;

    const savedLeft = readViewState('sb_scroll_left');
    const savedTop = readViewState('sb_scroll_top');
    const targetLeft = savedLeft ? parseFloat(savedLeft) : null;
    const targetTop = savedTop ? parseFloat(savedTop) : null;

    if (targetLeft === null && targetTop === null && !targetWeekId) {
      isRestoringRef.current = false;
      return;
    }

    // Scan fix #25: captured epoch — if a dataset switch bumps
    // restoreEpochRef while this loop is running, the loop stops
    // instead of restoring the old list's position onto the new one.
    const epoch = restoreEpochRef.current;
    let attempts = 0;
    // Stability round 4: All/group scans can take well over 250ms on
    // a big journal — keep trying (up to ~5s) while the view is still
    // loading, instead of clamping the saved position away.
    const maxAttempts = 300;
    let animationFrameId = null;
    const finishRestore = () => {
      scrollPos.current = { top: scrollParent.scrollTop, left: scrollParent.scrollLeft };
      isRestoringRef.current = false;
    };

    const tryRestore = () => {
      if (epoch !== restoreEpochRef.current) return;
      attempts++;
      const container = scrollParent;
      if (!container) return;

      let cellEl = null;
      if (targetWeekId && targetDay) {
        // Normal cell, or the stacked All-years cell (its testid
        // carries the dataset id before the week id).
        // Round 27: the plain day-cell fallback only applies when
        // the target dataset IS the one on screen (week ids repeat
        // across datasets — a stale sb_last_* highlighted the
        // same-id cell in the wrong year).
        cellEl = (targetDatasetId && (container.querySelector(`[data-testid="all-day-cell-${targetDatasetId}-${targetWeekId}-${targetDay}"]`)
            || container.querySelector(`[data-testid="group-cell-${targetDatasetId}-${targetWeekId}-${targetDay}"]`)))
          || ((!targetDatasetId || targetDatasetId === getCurrentDataset().id)
            && container.querySelector(`[data-testid="day-cell-${targetWeekId}-${targetDay}"]`))
          || (!targetDatasetId && (container.querySelector(`[data-testid^="all-day-cell-"][data-testid$="-${targetWeekId}-${targetDay}"]`)
            || container.querySelector(`[data-testid^="group-cell-"][data-testid$="-${targetWeekId}-${targetDay}"]`)));
      }

      let restored = false;

      // 1. Restore scrollLeft if grid has expanded
      if (targetLeft !== null && !isNaN(targetLeft) && container.scrollWidth > container.clientWidth) {
        container.scrollLeft = targetLeft;
        restored = true;
      }

      // 2. Restore scrollTop if list has rendered
      if (targetTop !== null && !isNaN(targetTop) && container.scrollHeight > container.clientHeight) {
        container.scrollTop = targetTop;
        restored = true;
      }

      // 3. If cell element is located, ensure it is in view and highlight it
      if (cellEl) {
        const cellRect = cellEl.getBoundingClientRect();
        const contRect = container.getBoundingClientRect();
        const inHView = cellRect.left >= contRect.left && cellRect.right <= contRect.right;
        const inVView = cellRect.top >= contRect.top && cellRect.bottom <= contRect.bottom;

        if (!inHView || !inVView || targetLeft === null) {
          cellEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        }

        // Return highlight via inline outline, NOT ring classes: the
        // old classList add/remove of ring-2 also removed the search
        // ring's ring-2 (same class), so the visited cell lost its
        // blue search perimeter when the highlight expired, while the
        // search was still on (reported 2026-12-12). Inline style
        // composes with the ring and clears cleanly.
        cellEl.style.outline = '2px solid #ffffff';
        cellEl.style.outlineOffset = '2px';
        // Round 25 B18: Virtuoso can recycle this node for another
        // week inside the 2s window — clear the outline as soon as
        // the node's identity changes, not only at expiry.
        const outlinedId = cellEl.dataset.testid;
        const outlineTimer = setInterval(() => {
          if (!cellEl.isConnected || cellEl.dataset.testid !== outlinedId) {
            cellEl.style.outline = ''; cellEl.style.outlineOffset = '';
            clearInterval(outlineTimer);
          }
        }, 100);
        setTimeout(() => {
          clearInterval(outlineTimer);
          if (cellEl && cellEl.dataset.testid === outlinedId) {
            cellEl.style.outline = ''; cellEl.style.outlineOffset = '';
          }
        }, 2000);

        finishRestore();
        return;
      }

      // View rendered and position applied, cell simply not in the
      // current filter — stop once loading placeholders are gone.
      // Round 19 (B-M2): probe the status node, not a textContent
      // walk of the whole grid every frame. B17 restart: the
      // no-target finish must also wait out loading — restoring
      // into a still-loading All-years stack clamped scrollTop to
      // ~0 and finished before the rows arrived, losing the place.
      const stillLoading = !!container.querySelector('[data-testid="group-view"] [role="status"], [data-testid="all-years-view"] [role="status"]');
      // B17 restart: Virtuoso's total height grows as rows measure,
      // so an early assignment can clamp far short of the target
      // (measured: 66px of 1500px in All-years). Only finish once
      // the target is actually reached, or after ~60 frames clamped
      // against a genuinely shorter list.
      const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
      const reachedTop = targetTop === null || isNaN(targetTop)
        || container.scrollTop >= Math.min(targetTop, maxTop) - 2;
      const clampedShort = targetTop !== null && !isNaN(targetTop) && targetTop > maxTop + 2;
      if (restored && !targetWeekId && attempts >= 3 && !stillLoading
        && reachedTop && (!clampedShort || attempts >= 60)) {
        finishRestore();
        return;
      }
      if (restored && targetWeekId && !stillLoading && attempts >= 30) {
        finishRestore();
        return;
      }

      if (attempts < maxAttempts) {
        animationFrameId = requestAnimationFrame(tryRestore);
      } else {
        if (targetLeft !== null && !isNaN(targetLeft)) container.scrollLeft = targetLeft;
        if (targetTop !== null && !isNaN(targetTop)) container.scrollTop = targetTop;
        finishRestore();
      }
    };

    // Round 19 (B-M2): the user grabbing the scroll during restore
    // wins immediately — the loop used to yank them back for up to
    // ~0.5s (CrossYearView already cancelled; the main grid did not).
    const cancelOnInput = (e) => {
      // Round 25 B18: Space typed in search / a click on a header
      // control must not cancel scroll restore.
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      if (e.type === 'pointerdown' && t?.closest?.('button, a, [role="menu"], [role="dialog"]')) return;
      if (e.type === 'keydown'
        && !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(e.key)) return;
      if (epoch !== restoreEpochRef.current) return;
      restoreEpochRef.current++;
      if (animationFrameId) cancelAnimationFrame(animationFrameId);
      finishRestore();
    };
    scrollParent.addEventListener('wheel', cancelOnInput, { passive: true });
    scrollParent.addEventListener('touchstart', cancelOnInput, { passive: true });
    scrollParent.addEventListener('pointerdown', cancelOnInput);
    window.addEventListener('keydown', cancelOnInput);

    animationFrameId = requestAnimationFrame(tryRestore);

    return () => {
      if (animationFrameId) cancelAnimationFrame(animationFrameId);
      scrollParent.removeEventListener('wheel', cancelOnInput);
      scrollParent.removeEventListener('touchstart', cancelOnInput);
      scrollParent.removeEventListener('pointerdown', cancelOnInput);
      window.removeEventListener('keydown', cancelOnInput);
    };
  }, [scrollParent, targetWeekId, targetDay, targetDatasetId]);

  // Persist scroll position on unmount — but only while the container is
  // still in the document. This cleanup runs after the node is detached,
  // and a detached scroll container reports scrollTop/scrollLeft as 0;
  // writing that clobbered the position goToDetail() had just saved, so
  // coming back from a cell always started at the top of the journal.
  useEffect(() => {
    return () => {
      const el = scrollContainerRef.current;
      if (el?.isConnected && !isRestoringRef.current) {
        writeViewState('sb_scroll_top', el.scrollTop.toString());
        writeViewState('sb_scroll_left', el.scrollLeft.toString());
      }
    };
  }, []);

  useEffect(() => {
    writeViewState('sb_zoom', tableZoom.toString());
  }, [tableZoom]);

  useEffect(() => {
    if (dateFilter) {
      writeViewState('sb_date_filter', JSON.stringify(dateFilter));
    } else {
      removeViewState('sb_date_filter');
    }
  }, [dateFilter]);

  const scrollWriteRef = useRef({ last: 0, timer: null, pending: null });
  const scrollClassTimerRef = useRef(null);
  // Never leave html.sb-scrolling stuck on unmount mid-scroll
  // (it would keep dialogue glass opaque / transitions off).
  useEffect(() => () => {
    if (scrollClassTimerRef.current) clearTimeout(scrollClassTimerRef.current);
    document.documentElement.classList.remove('sb-scrolling');
  }, []);
  const flushScrollWrite = useCallback(() => {
    const w = scrollWriteRef.current;
    if (w.timer) { clearTimeout(w.timer); w.timer = null; }
    const pending = w.pending;
    w.pending = null;
    if (pending && pending.el.isConnected) {
      writeViewState('sb_scroll_top', pending.top.toString());
      writeViewState('sb_scroll_left', pending.left.toString());
      w.last = Date.now();
    }
  }, []);
  // Flush the throttled scroll write when the tab hides (round D).
  useEffect(() => {
    const onHide = () => { if (document.visibilityState === 'hidden') flushScrollWrite(); };
    document.addEventListener('visibilitychange', onHide);
    return () => document.removeEventListener('visibilitychange', onHide);
  }, [flushScrollWrite]);
  const handleScroll = useCallback((e) => {
    const el = e.target;
    noteGridScroll(); // backfill/hover yield while scrolling (round C)
    // Scrolling class disables hover transitions under a stationary
    // cursor (round D); removed 160ms after the last scroll event.
    el.classList.add('sb-scrolling');
    document.documentElement.classList.add('sb-scrolling');
    if (scrollClassTimerRef.current) clearTimeout(scrollClassTimerRef.current);
    scrollClassTimerRef.current = setTimeout(() => {
      el.classList.remove('sb-scrolling');
      document.documentElement.classList.remove('sb-scrolling');
    }, 160);
    if (isRestoringRef.current) return;
    const top = el.scrollTop;
    const left = el.scrollLeft;
    scrollPos.current = { top, left };
    // Round D: persist at most every 250ms (leading + trailing),
    // flushed on hide/unmount — was two synchronous sessionStorage
    // writes per animation frame while scrolling.
    const w = scrollWriteRef.current;
    w.pending = { el, top, left };
    const now = Date.now();
    if (now - w.last >= 250) {
      flushScrollWrite();
    } else if (!w.timer) {
      w.timer = setTimeout(flushScrollWrite, 250 - (now - w.last));
    }
  }, [flushScrollWrite]);

  // Scroll position captured BEFORE a zoom change: resizing rows
  // can clamp scrollTop (zoom-out shrinks the total), which would
  // overwrite scrollPos.current via handleScroll. So the pre-zoom
  // position must be saved here, at the moment the user zooms.
  const zoomScrollTopRef = useRef(0);
  const zoomScrollLeftRef = useRef(0);
  const captureZoomScroll = useCallback(() => {
    zoomScrollTopRef.current = scrollContainerRef.current?.scrollTop ?? 0;
    zoomScrollLeftRef.current = scrollContainerRef.current?.scrollLeft ?? 0;
  }, []);
  // Round 19 (B-M1 mitigation): a committed zoom remounts Virtuoso
  // (probe above — no size-tree invalidation exists), so rapid
  // steps coalesce: the label shows the pending zoom immediately,
  // the layout commits once, 100ms after the last step. Five quick
  // clicks = one remount, not five. Ctrl+wheel already coalesces
  // its own ticks and commits immediately via zoomStep(dir, true).
  const [pendingZoom, setPendingZoom] = useState(null);
  const pendingZoomRef = useRef(null);
  const zoomTimerRef = useRef(null);
  const displayZoom = pendingZoom ?? tableZoom;
  const zoomStep = useCallback((dir, immediate = false) => {
    captureZoomScroll();
    const base = pendingZoomRef.current ?? tableZoomRef.current;
    const next = Math.max(0.5, Math.min(3.0, parseFloat((base + dir * 0.1).toFixed(1))));
    if (immediate) {
      if (zoomTimerRef.current) { clearTimeout(zoomTimerRef.current); zoomTimerRef.current = null; }
      pendingZoomRef.current = null;
      setPendingZoom(null);
      setTableZoom(next);
      return;
    }
    pendingZoomRef.current = next;
    setPendingZoom(next);
    if (zoomTimerRef.current) clearTimeout(zoomTimerRef.current);
    zoomTimerRef.current = setTimeout(() => {
      zoomTimerRef.current = null;
      const target = pendingZoomRef.current;
      pendingZoomRef.current = null;
      setPendingZoom(null);
      if (target !== null) setTableZoom(target);
    }, 100);
  }, [captureZoomScroll]);
  const zoomIn = useCallback(() => zoomStep(1), [zoomStep]);
  const zoomOut = useCallback(() => zoomStep(-1), [zoomStep]);
  useEffect(() => () => { if (zoomTimerRef.current) clearTimeout(zoomTimerRef.current); }, []);

  /* ── Add new row ── */
  const addRow = useCallback(async () => {
    const newWeek = createEmptyWeek();

    const extras = [...getExtraWeeks(), newWeek];
    // Start the IndexedDB write, update the UI instantly, then await the
    // write — adding a week then reloading in the same instant used to
    // lose the new week.
    const saved = setExtraWeeks(extras);
    setAllTrades([...trades, ...extras]);
    try { await saved; } catch (e) {
      // Round 24 B16: roll the UI back to storage (setExtraWeeks
      // already rolled its cache back) — the optimistic row used
      // to stay, inviting a duplicate on "try again".
      console.warn('Add week failed:', e);
      if (getCurrentDataset().id === currentDataset.id) setAllTrades([...trades, ...getExtraWeeks()]);
      void showAlert('Could not save the new week, so it was not added. Please try again.');
      return;
    }

    // Stability round 4: in All the new row sits in the current
    // year's chunk, not at the stack bottom — leave All so the row
    // is where the scroll lands.
    setAllYears(false);

    // Scan fix #7: adding a row while searching used to silently show
    // nothing — the new empty week fails the search filter, so the
    // journal looked unchanged. Clear the search first (same as a
    // dataset switch, bug 9) so the new row is visible.
    clearSearch();

    // L1: same as the search — a new empty week can never match the
    // active group, so adding a week while a group is open used to
    // silently show nothing. Clear the group so the new row is visible.
    clearGroup();

    // Same again for the GoTo date filter: a new empty week has no
    // trade dates, so the filter hid it and + looked broken.
    setDateFilter(null);
    removeViewState('sb_date_filter');

    // Scroll the new row into view
    setTimeout(() => {
      gridBottomRef.current?.scrollIntoView({ behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'end' });
    }, 80);
  }, [clearSearch, clearGroup, currentDataset.id]);

  /* ── Insert a row above / below a given row ── */
  const insertRow = useCallback(async (weekId, position) => {
    const extras = getExtraWeeks();
    const index = extras.findIndex((w) => w.id === weekId);
    if (index === -1) return;
    const newWeek = createEmptyWeek();
    const next = [...extras];
    next.splice(position === 'above' ? index : index + 1, 0, newWeek);
    // Same discipline as addRow: update the UI instantly from memory,
    // then await the IndexedDB write.
    const saved = setExtraWeeks(next);
    setAllTrades([...trades, ...next]);
    try { await saved; } catch (e) {
      console.warn('Insert week failed:', e);
      if (getCurrentDataset().id === currentDataset.id) setAllTrades([...trades, ...getExtraWeeks()]);
      void showAlert('Could not save the new week, so it was not added. Please try again.');
      return;
    }

    // Scan fix #7: same as addRow — an inserted row is empty, so while
    // searching it would be filtered out and the journal would look
    // unchanged. Clear the search so the new row is visible.
    clearSearch();
    clearGroup();
    setDateFilter(null);
    removeViewState('sb_date_filter');

    // The new row sits next to the clicked row, which is already
    // visible, so only scroll when it landed off-screen.
    requestAnimationFrame(() => {
      document.querySelector(`[data-testid="week-row-${newWeek.id}"]`)?.scrollIntoView({ behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest' });
    });
  }, [clearSearch, clearGroup, currentDataset.id]);

  /* ── Delete row ── */
  const deleteRow = useCallback(async (weekId) => {
    if (await showConfirm('Are you sure you want to delete this custom week? All associated notes and remarks will be permanently deleted.')) {
      const extras = getExtraWeeks().filter(w => w.id !== weekId);
      // Start both IndexedDB writes, update the UI instantly, then await
      // them — deleting a week then reloading in the same instant used to
      // resurrect it.
      const saved = setExtraWeeks(extras);
      const removed = deleteWeekData(weekId);
      setAllTrades([...trades, ...extras]);
      try { await Promise.all([saved, removed]); } catch (e) {
        // Round 24 B16: resync the UI with the stored week list —
        // a failed delete used to hide the row until reload.
        console.warn('Delete week failed:', e);
        if (getCurrentDataset().id === currentDataset.id) setAllTrades([...trades, ...getExtraWeeks()]);
        void showAlert('Could not delete the week. Please check it and try again.');
      }
    }
  }, [currentDataset.id]);

  /* ── Week-cell context menu (right-click → insert row above/below) ── */
  const handleWeekContextMenu = useCallback((e, weekId) => {
    // Right-clicks on the Month/Dates inputs keep the browser's native
    // text menu (cut/copy/paste); everywhere else in the cell opens the
    // insert menu.
    if (e.target && e.target.tagName === 'INPUT') return;
    e.preventDefault();
    // Clamp the menu into the viewport so it never runs off the right
    // or bottom edge. The menu sizes to its labels (~120px wide,
    // ~75px tall for the two options), so the margins stay small.
    const x = Math.max(8, Math.min(e.clientX, window.innerWidth - 130));
    const y = Math.max(8, Math.min(e.clientY, window.innerHeight - 85));
    setWeekCtxMenu({ weekId, x, y });
  }, []);

  // Outside press / Escape close via useMenuPattern (a right-click
  // on another Week cell closes on the press, then its contextmenu
  // re-opens at the new cell). Scroll still closes here: the menu
  // is fixed-positioned and would detach from its row.
  useEffect(() => {
    if (!weekCtxMenu) return;
    const onScroll = () => setWeekCtxMenu(null);
    window.addEventListener('scroll', onScroll, true);
    return () => window.removeEventListener('scroll', onScroll, true);
  }, [weekCtxMenu]);

  /* ── Keyboard shortcuts ── */
  useEffect(() => {
    const handleKeyDown = (e) => {
      const ctrl = e.ctrlKey || e.metaKey;
      if (!ctrl) return;
      // Bug 12: ignore shortcuts while the user is typing — Ctrl+N in
      // the search box used to add a week, and Ctrl+= / Ctrl+- zoomed
      // the grid mid-keystroke. The Quill editor is contentEditable,
      // so it is covered too.
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      // No shortcuts behind an open modal or the fullscreen chart:
      // Ctrl+N used to add a row unseen behind Settings/GoTo, and
      // behind the event lightbox.
      if (showSettings || remarksModal || showGoTo || showAddDataset || showNewEvent || showNewGroup) return;
      if (document.querySelector('[data-testid="chart-lightbox"]')) return;

      // Ctrl+N — add new row (an event row in event mode, M3: the
      // shortcut used to add a journal week even with an event open)
      if (e.key.toLowerCase() === 'n') {
        // Scan fix #23: holding Ctrl+N used to add a week per key
        // repeat (a held key fires many keydowns). One press, one row.
        if (e.repeat) return;
        e.preventDefault();
        if (eventMode) addEventRow();
        else addRow();
        return;
      }

      // Ctrl++ / Ctrl+= — zoom in  ('+' requires Shift on most keyboards, '=' is the unshifted key)
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        zoomIn();
        return;
      }

      // Ctrl+- — zoom out
      if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        zoomOut();
        return;
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [addRow, addEventRow, eventMode, zoomIn, zoomOut, showSettings, remarksModal, showGoTo, showAddDataset, showNewEvent, showNewGroup]);

  /* ── Keyboard navigation (2026-12-20) ── */
  useEffect(() => {
    const fn = (e) => {
      if (showSettings || remarksModal || showGoTo || showAddDataset || showNewEvent || showNewGroup) return;
      handleKbNav(e, { enterAction: eventMode ? 'click' : 'dblclick' });
    };
    window.addEventListener('keydown', fn);
    return () => window.removeEventListener('keydown', fn);
  }, [showSettings, remarksModal, showGoTo, showAddDataset, showNewEvent, showNewGroup, eventMode]);

  // Return from a day opened with Enter: focus lands back on its cell.
  // Round 8 LOW29: 60 frames (~1s) expired before a large group
  // scan finished, so the cell never got focus. Wait up to ~15s,
  // but stand down the moment the user focuses anything themselves.
  useEffect(() => {
    const testid = sessionStorage.getItem('sb_kb_focus');
    if (!testid) return undefined;
    // Removed only once settled: dev StrictMode mounts effects
    // twice, and removing it on the first mount left the second
    // with nothing to focus.
    let tries = 0;
    let raf = null;
    const attempt = () => {
      const active = document.activeElement;
      if (active && active !== document.body) {
        sessionStorage.removeItem('sb_kb_focus'); // user moved on
        return;
      }
      const el = document.querySelector(`[data-testid="${CSS.escape(testid)}"]`);
      if (el) {
        sessionStorage.removeItem('sb_kb_focus');
        el.focus({ preventScroll: true });
        return;
      }
      if (++tries < 900) raf = requestAnimationFrame(attempt);
      else sessionStorage.removeItem('sb_kb_focus');
    };
    raf = requestAnimationFrame(attempt);
    return () => { if (raf) cancelAnimationFrame(raf); };
  }, []);

  /* ── Ctrl+Wheel to Zoom ── */
  useEffect(() => {
    // Scan fix #6: a Ctrl+wheel flick fires many wheel events (one per
    // tick), and every tick used to change tableZoom and re-run the
    // zoom scroll-restore. Coalesce into at most one 0.1 step per 120ms,
    // accumulating the direction of the ticks in between.
    let lastStepAt = 0;
    let pendingDir = 0;
    let timer = null;
    const step = () => {
      timer = null;
      lastStepAt = performance.now();
      const dir = pendingDir;
      pendingDir = 0;
      if (dir > 0) zoomStep(-1, true);
      else if (dir < 0) zoomStep(1, true);
    };
    const handleWheel = (e) => {
      if (e.ctrlKey) {
        // Behind a modal / the fullscreen chart, Ctrl+wheel is not
        // grid zoom (in the lightbox it zooms the chart itself).
        if (showSettings || remarksModal || showGoTo || showAddDataset || showNewEvent || showNewGroup) return;
        if (document.querySelector('[data-testid="chart-lightbox"]')) return;
        e.preventDefault();
        pendingDir += e.deltaY > 0 ? 1 : -1;
        if (!timer) {
          const wait = Math.max(0, 120 - (performance.now() - lastStepAt));
          timer = setTimeout(step, wait);
        }
      }
    };
    window.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      window.removeEventListener('wheel', handleWheel);
      if (timer) clearTimeout(timer);
    };
  }, [zoomStep, showSettings, remarksModal, showGoTo, showAddDataset, showNewEvent, showNewGroup]);

  /* ── Search filter & Date filter (Memoized for high performance) ── */
  // Lowercased search index (round-2 improvement 2): built once per data
  // change by getSearchIndex and cached in storage — the row filter and
  // the highlight below used to re-run the notes/remarks regexes and
  // re-lowercase every haystack on every search, twice over. Only built
  // when there is a query, so a journal that is never searched pays
  // nothing for it. Aligned with allTrades by position.
  const searchIndex = useMemo(() => (search.trim() ? getSearchIndex(allTrades) : null), [allTrades, search]);

  // Parsed tag search language (2026-11-27, see src/data/searchQuery.js):
  // tag=(gapup+loss) for days with both tags, tag=(gapup+loss) + loss to
  // also require 'loss' in the notes, '+' = AND, ',' = OR. Null when the
  // query is empty or has no terms — then search filters nothing.
  const parsedQuery = useMemo(() => parseSearchQuery(search), [search]);

  // Round 20 (B-M3): ONE pass over weeks x days computes the shown
  // rows, each week's matched days + remarks flag (primitive props
  // for WeekRow memo), and the header matched-day count. This was
  // three full passes (filtered / searchHits / matchedDayCount),
  // each re-evaluating the parsed query over every day.
  const journalSearch = useMemo(() => {
    const matchedByWeek = new Map();
    const remarksByWeek = new Map();
    const filtered = [];
    let count = 0;
    const active = !!(search.trim() && parsedQuery && searchIndex);
    for (let i = 0; i < allTrades.length; i++) {
      const t = allTrades[i];
      if (dateFilter) {
        const cellDates = t.days.map((d) => getTradeDate(t.id, d.day)).filter((d) => d !== '');
        const passes = cellDates.length > 0 && (dateFilter.type === 'date'
          ? cellDates.some((d) => d >= dateFilter.date)
          : cellDates.some((d) => d >= dateFilter.from && d <= dateFilter.to));
        if (!passes) continue;
      }
      if (!active) { filtered.push(t); continue; }
      const e = searchIndex[i];
      if (!e) continue;
      const matched = [];
      let anyFull = false;
      for (const [dayName, de] of Object.entries(e.days)) {
        const entry = { tags: de.tags, notes: de.notes, remarks: e.remarks };
        if (dayMatchesQuery(parsedQuery, entry)) anyFull = true;
        if (dayOutlineMatchesQuery(parsedQuery, entry)) matched.push(dayName);
      }
      if (!anyFull) continue;
      filtered.push(t);
      if (matched.length) matchedByWeek.set(t.id, matched.join(','));
      const rem = remarksMatchQuery(parsedQuery, e.remarks);
      if (rem) remarksByWeek.set(t.id, true);
      count += matched.length > 0 ? matched.length : (rem ? 1 : 0);
    }
    return { filtered, matchedByWeek, remarksByWeek, count };
  }, [allTrades, dateFilter, search, searchIndex, parsedQuery]);
  const filtered = journalSearch.filtered;

  // All-years stack filtered by the search, exactly like the
  // single-year grid: a week row shows when any of its days matches
  // the whole query (rem= reads the week's remarks). Round 19
  // (B-M4): ONE pass also precomputes each shown week's matched
  // days, remarks flag and the header count — rows and the count
  // used to each re-run the matching (with tag lowercasing) on
  // every render/commit.
  const stackSearch = useMemo(() => {
    if (!allYearsStack) return { weeks: null, matchedByWeek: null, remarksByWeek: null, count: 0 };
    if (!search.trim() || !parsedQuery) {
      return { weeks: allYearsStack, matchedByWeek: null, remarksByWeek: null, count: 0 };
    }
    const weeks = [];
    const matchedByWeek = new Map();
    const remarksByWeek = new Map();
    let count = 0;
    for (const w of allYearsStack) {
      const key = `${w.datasetId}|${w.weekId}`;
      const matched = new Set();
      let anyFull = false;
      for (const d of w.days) {
        const entry = {
          tags: d.tags.map((t) => String(t).toLowerCase()), notes: d.notes, remarks: w.remarks,
        };
        if (dayMatchesQuery(parsedQuery, entry)) anyFull = true;
        if (dayOutlineMatchesQuery(parsedQuery, entry)) matched.add(d.day);
      }
      if (!anyFull) continue;
      weeks.push(w);
      matchedByWeek.set(key, matched);
      const rem = remarksMatchQuery(parsedQuery, w.remarks);
      remarksByWeek.set(key, rem);
      count += matched.size > 0 ? matched.size : (rem ? 1 : 0);
    }
    return { weeks, matchedByWeek, remarksByWeek, count };
  }, [allYearsStack, search, parsedQuery]);
  const filteredStack = stackSearch.weeks;

  // Header matched count in DAYS (MED11), from the one pass above
  // (all-years: the stack pass). Day-outline matches, plus one per
  // week matched only by a rem= branch (gap row).
  const matchedDayCount = allYears ? stackSearch.count : journalSearch.count;

  // Round 19 (B-M4): group header count memoised — it was computed
  // inline in JSX (parse + O(weeks x days) with tag lowercasing) on
  // EVERY root render (zoom, thumb batches, menu hover...).
  const groupMatchedCount = useMemo(
    () => (activeGroup ? countGroupMatchedDays(visibleGroupMatches, parseSearchQuery(activeGroup.query)) : 0),
    [visibleGroupMatches, activeGroup],
  );

  // Remarks click in the stack: switch to that week’s year first (the
  // modal edits the current dataset), then open. The stack rescans on
  // modal close so the preview shows the edit.
  const openStackRemarks = useCallback(async (week) => {
    if (week.datasetId !== currentDataset.id) {
      await handleSwitchDataset(week.datasetId, { preserveSearch: true });
      if (getCurrentDataset().id !== week.datasetId) return;
    }
    setRemarksModal({ id: week.weekId, remarks: '' });
  }, [currentDataset.id, handleSwitchDataset]);

  const gridTemplateColumns = 'calc(80px * var(--tz)) repeat(5, minmax(calc(225px * var(--tz)), 1fr)) calc(260px * var(--tz))';
  const rowHeight = gridRowHeight(gridWidth, tableZoom);

  const initialIndex = useMemo(() => {
    if (!targetWeekId) return 0;
    if (allYears) {
      const stack = filteredStack ?? [];
      const idx = targetDatasetId
        ? stack.findIndex((w) => w.datasetId === targetDatasetId && w.weekId === targetWeekId)
        : stack.findIndex((w) => w.weekId === targetWeekId);
      return idx >= 0 ? idx : 0;
    }
    const idx = filtered.findIndex((t) => t.id === targetWeekId);
    return idx >= 0 ? idx : 0;
  }, [filtered, filteredStack, allYears, targetWeekId, targetDatasetId]);

  // Scroll round A: publish the visible/restored weeks as the
  // thumb priority hint — preload, the load queue and backfill
  // all serve these first. Updated on mount/restore and as the
  // visible range moves (rangeChanged below).
  useEffect(() => {
    const list = allYears ? (filteredStack ?? []) : filtered;
    const ids = list
      .slice(Math.max(0, initialIndex - 2), initialIndex + 16)
      .map((t) => (allYears ? t.weekId : t.id));
    if (ids.length) setThumbPriorityWeeks(ids);
  }, [allYears, filtered, filteredStack, initialIndex]);
  // P5: seed the exact-visible set during render so the first
  // screen's imgs mount fetchPriority=high (rangeChanged only
  // fires after Virtuoso measures). Guarded by initial position:
  // root re-renders while scrolled deep must not reset it to the
  // restored slice — handleRangeChanged owns it from then on.
  const visibleSeedRef = useRef('');
  {
    const seedKey = `${allYears ? 'all' : 'year'}|${initialIndex}`;
    if (visibleSeedRef.current !== seedKey) {
      visibleSeedRef.current = seedKey;
      const list = allYears ? (filteredStack ?? []) : filtered;
      setVisibleThumbWeeks(list
        .slice(initialIndex, initialIndex + 8)
        .map((t) => (allYears ? `${t.datasetId}|${t.weekId}` : t.id)));
    }
  }
  const allYearsRef = useRef(allYears); allYearsRef.current = allYears;
  const filteredRef = useRef(filtered); filteredRef.current = filtered;
  const filteredStackRef = useRef(filteredStack); filteredStackRef.current = filteredStack;
  const hintRangeRef = useRef('');
  const handleRangeChanged = useCallback((range) => {
    const key = `${range.startIndex}-${range.endIndex}`;
    if (hintRangeRef.current === key) return;
    hintRangeRef.current = key;
    const list = allYearsRef.current ? (filteredStackRef.current ?? []) : filteredRef.current;
    const ids = list
      .slice(Math.max(0, range.startIndex - 2), range.endIndex + 7)
      .map((t) => (allYearsRef.current ? t.weekId : t.id));
    if (ids.length) setThumbPriorityWeeks(ids);
    if (allYearsRef.current) {
      // Package 2: All-years pre-decode parity (see CrossYearView).
      hintCrossYearPredecode(
        list.slice(Math.max(0, range.startIndex - 2), range.endIndex + 7)
          .flatMap((w) => WEEKDAYS.map((dayName) => ({ datasetId: w.datasetId, weekId: w.weekId, dayName }))),
      );
    }
    // P5: exact visible slice (no overscan) for fetchPriority.
    setVisibleThumbWeeks(list
      .slice(range.startIndex, range.endIndex + 1)
      .map((t) => (allYearsRef.current ? `${t.datasetId}|${t.weekId}` : t.id)));
    if (!allYearsRef.current) {
      // Package 2 P8: idle visible-row medium pass (bounded,
      // scroll-yielding in storage) so a detail open after a
      // fling/backfill is instant-medium, not an upgrade.
      scheduleVisibleMediumPreload(
        list.slice(range.startIndex, range.endIndex + 1).map((t) => t.id),
      );
    }
  }, []);

  return (
    <>
      {/* ── Remarks modal ── */}
      {remarksModal && (
        <RemarksModal trade={remarksModal} onClose={() => { flushWeekDoc(remarksModal.id); setRemarksVersions((prev) => ({ ...prev, [remarksModal.id]: (prev[remarksModal.id] ?? 0) + 1 })); if (allYears) setStackRefresh((n) => n + 1); setRemarksModal(null); }} />
      )}

      {/* ── Settings modal ── */}
      {showSettings && (eventMode ? (
        <EventSettingsPanel
          event={activeEvent}
          onClose={() => setShowSettings(false)}
          onRenamed={() => refreshEvents()}
          onDeleted={() => { if (activeEvent) removeViewState(`sb_event_detail_${activeEvent.id}`); refreshEvents(); closeEvent(); setShowSettings(false); }}
        />
      ) : (
        <SettingsModal onClose={() => setShowSettings(false)} />
      ))}
      {showAddDataset && <AddDatasetModal onClose={() => setShowAddDataset(false)} onCreated={(id) => { closeEvent(); handleSwitchDataset(id); }} />}
      {showNewEvent && <NewEventModal onClose={() => setShowNewEvent(false)} onCreated={(ev) => { refreshEvents(); openEvent(ev); }} />}
      
      {/* ── GoTo modal ── */}
      {showGoTo && <GoToModal onClose={() => setShowGoTo(false)} onApply={(f) => { if (!allYears && !activeGroup && !eventMode) setDateFilter(f); }} />}

      {/* ── Week context menu — right-click a Week cell ── */}
      {weekCtxMenu && (
        <div
          ref={weekCtxMenuRef} role="menu" aria-label="Week row options"
          data-testid="week-ctx-menu"
          className="sb-glass-dialog fixed z-50 px-1.5 py-1"
          style={{ left: weekCtxMenu.x, top: weekCtxMenu.y }}
        >
          <button
            role="menuitem"
            data-testid="ctx-add-above"
            onClick={() => { insertRow(weekCtxMenu.weekId, 'above'); closeWeekCtxAndReturn(); }}
            className="flex w-full items-center rounded-full border border-[#262626] px-4 py-1.5 text-left font-label-md font-bold text-white hover:bg-[#2f2f2f] transition-colors"
            style={{ fontSize: '14px' }}
          >
            Add above
          </button>
          <div className="mx-2 h-px bg-[#262626]" />
          <button
            role="menuitem"
            data-testid="ctx-add-below"
            onClick={() => { insertRow(weekCtxMenu.weekId, 'below'); closeWeekCtxAndReturn(); }}
            className="flex w-full items-center rounded-full border border-[#262626] px-4 py-1.5 text-left font-label-md font-bold text-white hover:bg-[#2f2f2f] transition-colors"
            style={{ fontSize: '14px' }}
          >
            Add below
          </button>
        </div>
      )}

      <div className="flex h-screen w-full">
        <main className="flex-1 flex flex-col h-full bg-black relative overflow-hidden">

          {/* Top App Bar */}
          <header className="glass-header bg-[#212121] border-b border-[#262626] flex items-center w-full px-md md:px-lg h-12 shrink-0 z-30 gap-4 overflow-x-auto custom-scrollbar">
            {/* Left: title + search */}
            <div className="flex items-center gap-4 flex-1 min-w-[230px]">
              <span className="font-headline-lg text-headline-lg font-bold text-primary shrink-0 max-[1150px]:hidden">Snowball</span>

              {/* Inline search bar — matte black with bold white text (unchanged) */}
              <SearchBox ref={searchBoxRef} committed={search} onCommit={setSearch} disabled={!!activeGroup} draftRef={searchDraftRef}
                placeholder={eventMode ? 'Search event… tag=gapup + word' : undefined}
                title={eventMode
                  ? 'Searching this event (headings, cell text, detail notes and tags) — the same query carries back to the journal'
                  : 'Searching the journal — the same query carries into an event when you open one'} />
              {search && parsedQuery && !eventMode && !activeGroup && (
                <span aria-live="polite" data-testid="search-matched-count" className="text-[11px] font-label-sm text-on-surface-variant shrink-0 whitespace-nowrap">
                  {matchedDayCount} matched
                </span>
              )}
              
              <button
                onClick={() => setShowGoTo(true)}
                disabled={allYears || !!activeGroup || eventMode}
                aria-label="Go to date filter" aria-haspopup="dialog" aria-pressed={!!dateFilter}
                className="sb-glass-header-btn p-1.5 ml-2 hover:bg-surface-bright rounded text-on-surface-variant transition-colors flex items-center justify-center relative disabled:opacity-40 disabled:cursor-not-allowed"
                title={(allYears || activeGroup || eventMode)
                  ? 'Go to date filter applies to the single-year journal — leave All years / group / event view to use it'
                  : 'Go to date filter'}
              >
                <span aria-hidden="true" className="material-symbols-outlined text-[20px]">calendar_month</span>
                {dateFilter && <span className="absolute top-1 right-1 w-2 h-2 bg-primary rounded-full"></span>}
              </button>
              {dateFilter && (
                <button 
                  onClick={() => setDateFilter(null)}
                  className="sb-glass-header-btn text-[11px] text-error hover:underline font-label-md shrink-0"
                >
                  Clear filter
                </button>
              )}
            </div>

            {/* Centre: index + year — between the search bar and the zoom controls.
                The dataset button shows the current index (or the open
                event's name); its dropdown is the top-down list, split
                into Indices and Events, each with its own New option.
                The year pill is a quick switcher for the open index, and
                it hides in event mode, where there is no year. */}
            <div className="flex items-center gap-2 shrink-0" data-testid="dataset-selector">
              <DatasetMenu
                datasets={datasets}
                currentDataset={currentDataset}
                activeEventId={activeEventId}
                events={events}
                onOpenDataset={openDatasetFromMenu}
                onOpenEvent={openEvent}
                onNewIndex={() => setShowAddDataset(true)}
                onNewEvent={() => setShowNewEvent(true)}
                onRenameIndex={renameIndexFromMenu}
                onRenameEvent={renameEventFromMenu}
              />
              {/* Year option: hidden in a saved event or saved group —
                  a preset view has no year variable. It stays while
                  creating a group (normal/search view). */}
              {!eventMode && !activeGroup && (
              <YearMenu
                years={datasets.filter((d) => d.index === currentDataset.index).map((d) => d.year).sort((a, b) => b - a)}
                value={allYears ? '__all__' : currentDataset.year}
                disabled={switchingDataset}
                onPick={(picked) => {
                  if (picked === '__all__') {
                    clearGroup();
                    // L3: entering All used to come from the menu,
                    // which cleared the date filter (the filter has
                    // no effect in the All-years view). The menu
                    // entry point is gone, so the year pill does it.
                    setDateFilter(null);
                    removeViewState('sb_date_filter');
                    setAllYears(true);
                    return;
                  }
                  // By lookup, not derived id: renamed indexes
                  // keep their pre-rename dataset ids.
                  const targetId = datasets.find((d) => d.index === currentDataset.index && d.year === Number(picked))?.id;
                  if (!targetId) return;
                  if (targetId === currentDataset.id) { setAllYears(false); return; }
                  // Leave All only once the switch lands — a failed
                  // switch must not dump the user out of All.
                  handleSwitchDataset(targetId).then((ok) => { if (ok) setAllYears(false); });
                }}
              />
              )}
            </div>

            {/* Groups — saved property queries across every index/year */}
            <div className="relative shrink-0" data-testid="groups-selector" ref={groupsAnchorRef}>
              <div className="flex items-center gap-1">
                <button
                  ref={groupsBtnRef}
                  data-testid="groups-btn"
                  aria-label="Chart groups"
                  aria-haspopup="dialog" aria-expanded={groupsOpen}
                  onClick={() => setGroupsOpen((o) => !o)}
                  title={activeGroup ? activeGroup.name : undefined}
                  className="sb-glass-header-btn appearance-none bg-black border border-black rounded-full pl-3 pr-7 py-1.5 text-[13px] font-label-md font-bold text-white focus:outline-none focus:ring-2 focus:ring-primary cursor-pointer max-w-[180px] truncate"
                >
                  {activeGroup ? activeGroup.name : 'None'}
                </button>
                <span aria-hidden="true" className="material-symbols-outlined absolute right-2 top-1/2 -translate-y-1/2 text-[16px] text-white pointer-events-none">expand_more</span>
              </div>
              {groupsOpen && (
                <>
                  {createPortal(<div data-testid="groups-menu-backdrop" className="fixed inset-0 z-20" onClick={() => setGroupsOpen(false)} />, document.body)}
                  {groupsMenuRect && createPortal(
                  <div
                    ref={groupsMenuRef} role="dialog" aria-label="Chart groups"
                    data-testid="groups-menu"
                    style={{ position: 'fixed', left: Math.max(8, Math.min(groupsMenuRect.right - 320, window.innerWidth - 328)), top: groupsMenuRect.bottom + 8 }}
                    className="sb-glass-dialog z-50 w-[320px] max-h-[70vh] overflow-y-auto custom-scrollbar py-1"
                  >
                    <button
                      data-menu-item aria-current={!activeGroupId ? 'true' : undefined}
                      data-testid="groups-none"
                      onClick={() => { clearGroup(); closeGroupsAndReturn(); }}
                      className="flex w-full items-center px-3 py-2 text-left text-[13px] font-bold text-white hover:bg-[#2f2f2f] transition-colors"
                    >
                      {!activeGroupId && <span className="mr-1">✓</span>}None
                    </button>
                    {groups.map((g) => (
                      <div key={g.id} className="flex items-center px-1 hover:bg-[#2f2f2f] transition-colors">
                        {renamingGroupId === g.id ? (
                          <input
                            autoFocus data-escape-self aria-label={`Rename group ${g.name}`}
                            data-testid="group-rename-input"
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onKeyDown={(e) => { if (e.key === 'Enter') saveRename(); if (e.key === 'Escape') { renameCancelledRef.current = true; setRenamingGroupId(null); } }}
                            onBlur={saveRename}
                            className="flex-1 min-w-0 my-1 mx-2 bg-[#212121] border border-[#262626] rounded px-2 py-1 text-[13px] font-bold text-white focus:outline-none focus:border-white"
                          />
                        ) : (
                          <>
                            <button
                              data-menu-item aria-current={g.id === activeGroupId ? 'true' : undefined}
                              data-testid={`group-item-${g.id}`}
                              onClick={() => { closeEvent(); setAllYears(false); setActiveGroupId(g.id); closeGroupsAndReturn(); }}
                              className={`flex-1 min-w-0 flex items-center gap-2 px-2 py-2 text-left text-[13px] font-bold ${g.id === activeGroupId ? 'text-white' : 'text-white/80'}`}
                            >
                              {g.id === activeGroupId && <span className="shrink-0">✓</span>}
                              <span className="truncate" title={g.name}>{g.name}</span>
                              <span className="ml-auto shrink-0 text-[11px] font-bold text-white/50 tabular-nums">
                                {groupCounts[g.id] ?? '…'}
                              </span>
                            </button>
                            <button
                              onClick={() => { renameCancelledRef.current = false; setRenamingGroupId(g.id); setRenameDraft(g.name); }}
                              aria-label={`Rename ${g.name}`}
                              className="w-7 h-7 shrink-0 flex items-center justify-center rounded-full text-white/50 hover:text-white transition-colors"
                            >
                              <span aria-hidden="true" className="material-symbols-outlined text-[16px]">edit</span>
                            </button>
                            <button
                              data-testid={`group-delete-${g.id}`}
                              onClick={() => removeGroup(g.id)}
                              aria-label={`Delete ${g.name}`}
                              className="w-7 h-7 shrink-0 flex items-center justify-center rounded-full text-white/50 hover:text-[#ef4444] transition-colors"
                            >
                              <span aria-hidden="true" className="material-symbols-outlined text-[16px]">close</span>
                            </button>
                          </>
                        )}
                      </div>
                    ))}
                    <div className="mx-2 my-1 h-px bg-[#262626]" />
                    {searchDraftRef.current.trim() && (
                      <button
                        data-menu-item data-testid="groups-save-search"
                        onClick={() => { setNewGroupQuery(searchDraftRef.current.trim()); setShowNewGroup(true); }}
                        className="flex w-full items-center px-3 py-2 text-left text-[13px] font-bold text-white hover:bg-[#2f2f2f] transition-colors"
                      >
                        Save current search as group
                      </button>
                    )}
                    <button
                      data-menu-item data-testid="groups-new"
                      onClick={() => { setNewGroupQuery(searchDraftRef.current.trim()); setShowNewGroup(true); }}
                      className="flex w-full items-center px-3 py-2 text-left text-[13px] font-bold text-white hover:bg-[#2f2f2f] transition-colors"
                    >
                      + New group
                    </button>
                    {showNewGroup && (
                      <div className="px-3 py-2 border-t border-[#262626] space-y-2">
                        <input
                          aria-label="Group name"
                          data-testid="group-name-input"
                          value={newGroupName}
                          onChange={(e) => setNewGroupName(e.target.value)}
                          placeholder="Group name"
                          className="w-full bg-[#212121] border border-[#262626] rounded px-2 py-1.5 text-[13px] font-bold text-white placeholder:text-white/60 focus:outline-none focus:border-white"
                        />
                        <input
                          aria-label="Group search query"
                          data-testid="group-query-input"
                          value={newGroupQuery}
                          onChange={(e) => setNewGroupQuery(e.target.value)}
                          placeholder="tag=(gapup+loss) + loss"
                          className="w-full bg-[#212121] border border-[#262626] rounded px-2 py-1.5 text-[13px] text-white placeholder:text-white/60 focus:outline-none focus:border-white"
                        />
                        <div className="flex gap-2">
                          <button
                            data-testid="group-save-btn"
                            onClick={saveNewGroup}
                            disabled={!newGroupName.trim() || !newGroupQuery.trim()}
                            className="flex-1 rounded-full bg-white px-3 py-1.5 text-[12px] font-bold text-black disabled:opacity-30"
                          >
                            Save group
                          </button>
                          <button
                            onClick={() => setShowNewGroup(false)}
                            className="rounded-full bg-[#2f2f2f] px-3 py-1.5 text-[12px] font-bold text-white"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </div>, document.body)}
                </>
              )}
            </div>

            {/* Right: zoom + add-row + settings */}
            <div className="flex items-center gap-2 text-on-surface-variant shrink-0">
              {/* Charts / Evaluation switch — hidden in event mode, where
                  there is no chart grid to evaluate. */}
              {!eventMode && (
              <div className="sb-glass-header-btn flex items-center bg-black border border-black rounded-full p-0.5" data-testid="view-mode-toggle">
                <button
                  onClick={() => setViewMode('charts')} aria-pressed={viewMode === 'charts'}
                  data-testid="view-charts-btn"
                  className={`sb-glass-header-inner text-[12px] font-bold rounded-full px-3 py-1.5 ${viewMode === 'charts' ? 'bg-white text-black' : 'text-white/60'}`}
                >
                  Charts
                </button>
                <button
                  onClick={() => setViewMode('evaluation')} aria-pressed={viewMode === 'evaluation'}
                  data-testid="view-evaluation-btn"
                  className={`sb-glass-header-inner text-[12px] font-bold rounded-full px-3 py-1.5 ${viewMode === 'evaluation' ? 'bg-white text-black' : 'text-white/60'}`}
                >
                  Evaluation
                </button>
              </div>
              )}
              {/* Zoom controls */}
              <div className="sb-glass-header-btn flex items-center gap-1 bg-black border border-black rounded-full px-1 py-0.5" data-testid="zoom-controls">
                <button
                  onClick={zoomOut}
                  data-testid="zoom-out-btn"
                  aria-label={`Zoom out, currently ${Math.round(displayZoom * 100)} percent`}
                  disabled={displayZoom <= 0.5}
                  className="sb-glass-header-inner w-8 h-8 flex items-center justify-center rounded text-white font-bold leading-none hover:bg-surface-bright transition-colors disabled:opacity-30 disabled:cursor-not-allowed select-none"
                  title={`Zoom out (${Math.round(displayZoom * 100)}%)`}
                  style={{ fontSize: '22px', fontWeight: 900 }}
                >
                  −
                </button>
                <span aria-hidden="true" className="text-[11px] font-bold text-white w-9 text-center select-none tabular-nums">
                  {Math.round(displayZoom * 100)}%
                </span>
                <button
                  onClick={zoomIn}
                  data-testid="zoom-in-btn"
                  aria-label={`Zoom in, currently ${Math.round(displayZoom * 100)} percent`}
                  disabled={displayZoom >= 3.0}
                  className="sb-glass-header-inner w-8 h-8 flex items-center justify-center rounded text-white font-bold leading-none hover:bg-surface-bright transition-colors disabled:opacity-30 disabled:cursor-not-allowed select-none"
                  title={`Zoom in (${Math.round(displayZoom * 100)}%)`}
                  style={{ fontSize: '22px', fontWeight: 900 }}
                >
                  +
                </button>
              </div>

              {/* Add new week row — in event mode it adds a 7-column row to the event grid */}
              <button
                onClick={eventMode ? addEventRow : addRow}
                data-testid="add-week-btn"
                aria-label={eventMode ? 'Add row to event' : 'Add new week'}
                className="sb-glass-header-btn flex items-center justify-center w-9 h-9 rounded-full border border-black transition-colors hover:opacity-90 active:scale-95"
                style={{ backgroundColor: '#000000', color: '#ffffff', fontSize: '22px', fontWeight: 900, lineHeight: 1 }}
                title={eventMode ? 'Add row to event'
                  : (activeGroup || allYears || search || dateFilter)
                    ? 'Add new week (Ctrl+N) — clears search, group, All years and date filter so the new row is visible'
                    : 'Add new week (Ctrl+N)'}
              >
                +
              </button>

              <button onClick={() => setShowSettings((o) => !o)} data-testid="settings-btn" aria-label="Settings" aria-haspopup="dialog" aria-expanded={showSettings} className="sb-glass-header-btn w-9 h-9 flex items-center justify-center rounded-full bg-black border border-black text-white hover:bg-[#1a1a1a] transition-colors" title="Settings">
                <span aria-hidden="true" className="material-symbols-outlined">settings</span>
              </button>
            </div>
          </header>

          {/* Workspace — scrolls only on the inner grid area */}
          <div
            ref={scrollContainerRefCallback}
            data-testid="main-scroll-container"
            onScroll={handleScroll}
            className="flex-1 overflow-auto custom-scrollbar w-full"
          >
            <div ref={scrollContentRef} className="w-full h-full">

              {/* Grid (h-full so the group panel's height:100% is
                  the workspace height — MED28 double scroll) */}
              <div className="w-full h-full">
              {eventMode ? (
                <Suspense fallback={<EventGridFallback />}>
                  <EventGrid key={activeEvent.id} ref={eventGridRef} event={activeEvent} search={search} zoom={tableZoom} />
                </Suspense>
              ) : activeGroup ? (
                <CrossYearView
                  testid="group-view"
                  scrollId={activeGroup.id}
                  title={activeGroup.name}
                  subtitle={activeGroup.query}
                  totalText={`${groupMatchedCount} matched`}
                  emptyText={`No days match “${activeGroup.query}” yet`}
                  weeks={visibleGroupMatches}
                  onOpen={openGroupCell}
                  actionLabel="Show all charts"
                  onAction={clearGroup}
                  evaluation={evaluation}
                  zoom={tableZoom}
                />
              ) : (() => {
                // Normal grid — and, when the year pill is All, the
                // stacked years in the same table (latest year's rows,
                // then the previous year's chunk below, and so on).
                // Zoom is REAL layout scaling, not CSS `zoom`: the grid
                // carries a --tz variable and every size is calc(Npx *
                // var(--tz)). CSS `zoom` made Virtuoso measure rows in
                // visual px (getBoundingClientRect) while scrolling in
                // layout px — the mismatch accumulated down the list and
                // rows vanished from 110% up (worse at 120%). With layout
                // scaling, measured == scrolled at every zoom, and
                // WeekRow props (and their memo) still never change.

                return (
                  <div
                    data-testid={allYears ? 'all-years-view' : undefined}
                    role="region" aria-label={allYears ? 'All years journal grid' : 'Journal grid'}
                    data-kb-scope
                    data-kb-rows={allYears ? (filteredStack?.length ?? 0) : filtered.length}
                    data-kb-cols={5}
                    className="bg-[#212121] border border-[#262626] rounded-xl shadow-sm flex flex-col custom-scrollbar"
                    style={{
                      '--tz': tableZoom,
                      // True zoom (2026-12-12): the table width scales
                      // with --tz too. At width:100% zooming out shrank
                      // only fonts/padding/min-columns while the 1fr
                      // day cells kept filling the screen — cells at
                      // 50% measured BIGGER than at 100%. Now 50% is
                      // half the width, 150% is 1.5× (horizontal scroll).
                      width: 'calc(100% * var(--tz))',
                      minWidth: 'calc(1465px * var(--tz))',
                    }}
                  >
                    {/* Header row — matte black with bold white text (unchanged) */}
                    <div
                      data-testid="weekday-header"
                      className="sticky top-0 z-20 grid border-b border-[#262626] bg-black font-label-md font-bold text-white uppercase tracking-wider w-full"
                      style={{
                        gridTemplateColumns,
                        fontSize: 'calc(14px * var(--tz))',
                        lineHeight: 'calc(20px * var(--tz))',
                      }}
                    >
                      <div className="p-[calc(8px*var(--tz))] border-r border-[#262626] flex items-center">Week</div>
                      {['Monday','Tuesday','Wednesday','Thursday','Friday'].map((day) => (
                        <div key={day} className="p-[calc(8px*var(--tz))] border-r border-[#262626] flex items-center justify-between">
                          {day}
                          <span aria-hidden="true" className="material-symbols-outlined text-[calc(14px*var(--tz))] opacity-50">calendar_today</span>
                        </div>
                      ))}
                      <div className="p-[calc(8px*var(--tz))] flex items-center">Remarks</div>
                    </div>

                    {/* Data rows */}
                    <div className="flex flex-col divide-y divide-[#262626] w-full">
                      {allYears && filteredStack === null ? (
                        <div role="status" className="py-16 text-center text-on-surface-variant font-label-md text-label-md">Loading all years…</div>
                      ) : (allYears ? filteredStack.length : filtered.length) > 0 ? (
                        <Virtuoso
                          ref={virtuosoRef}
                          // Round 19 (B-M1) probe: keeping Virtuoso
                          // mounted across zoom does NOT work with
                          // react-virtuoso 4.18 — unmounted rows keep
                          // sizes measured at the old zoom, so the
                          // total height drifts as you scroll
                          // (measured 352px over 30 rows at 150%;
                          // fixedItemHeight/heightEstimates updates
                          // and data-identity changes do not reset
                          // its size tree). Remount per COMMITTED
                          // zoom stays; the mitigation is coalescing
                          // rapid steps into one commit (zoomStep
                          // below) + thumb-URL retention across the
                          // remount (DayCell). Ledgered in BUG-REPORT.
                          key={`${tableZoom}-${allYears ? 'all' : 'year'}`}
                          customScrollParent={scrollParent}
                          data={allYears ? filteredStack : filtered}
                          computeItemKey={(index, trade) => (allYears ? `${trade.datasetId}|${trade.weekId}` : trade.id)}
                          initialTopMostItemIndex={isFirstVirtuosoMount.current ? initialIndex : undefined}
                          // Scroll round B: overscan scaled to ROWS
                          // (2 + 2 = 4 rows/side at every zoom; the
                          // old fixed 200+200px was ~2.8 rows at
                          // 100% and under one row at 300%), eager
                          // imgs pre-decode inside it, and the
                          // deterministic row height seeds Virtuoso
                          // so total height/scrollbar don't drift
                          // while rows measure.
                          overscan={{ main: rowHeight * 2, reverse: rowHeight * 2 }}
                          increaseViewportBy={{ top: rowHeight * 2, bottom: rowHeight * 2 }}
                          defaultItemHeight={rowHeight}
                          rangeChanged={handleRangeChanged}
                          itemContent={(index, trade) => allYears ? (
                            <AllYearRow
                              rowIndex={index}
                              key={`${trade.datasetId}|${trade.weekId}`}
                              week={trade}
                              gridCols={gridTemplateColumns}
                              matchedDays={stackSearch.matchedByWeek ? (stackSearch.matchedByWeek.get(`${trade.datasetId}|${trade.weekId}`) ?? EMPTY_DAY_SET) : null}
                              remarksMatch={stackSearch.remarksByWeek?.get(`${trade.datasetId}|${trade.weekId}`) ?? false}
                              onOpen={openGroupCell}
                              onOpenRemarks={openStackRemarks}
                              evaluation={evaluation}
                            />
                          ) : (
                            <WeekRow 
                              rowIndex={index}
                              key={trade.id} 
                              trade={trade} 
                              onOpenRemarks={setRemarksModal} 
                              onDeleteWeek={deleteRow} 
                              onWeekContextMenu={handleWeekContextMenu}
                              searchRef={searchRef}
                              searchActive={!!(search.trim() && parsedQuery)}
                              gridCols={gridTemplateColumns}
                              matchedDaysKey={journalSearch.matchedByWeek.get(trade.id) ?? ''}
                              remarksMatch={journalSearch.remarksByWeek.get(trade.id) ?? false}
                              remarksVersion={remarksVersions[trade.id] ?? 0}
                              evaluation={evaluation}
                            />
                          )}
                        />
                      ) : (
                        <div className="py-16 text-center text-on-surface-variant font-label-md text-label-md">
                          {/* Scan fix #11: a date filter hiding every row
                              used to say "No entries yet", which reads as
                              an empty journal. Name the filter instead. */}
                          {search ? `No rows matched "${search}"` : dateFilter ? 'No rows in this date range — clear the date filter to see all weeks' : 'No entries yet — click + to add a week'}
                        </div>
                      )}
                      <div ref={gridBottomRef} />
                    </div>
                  </div>
                );
              })()}
              </div>{/* end grid wrapper */}
              {!eventMode && !activeGroup && (
                <div data-testid="journal-footer" className="py-6 text-center text-[12px] font-semibold tracking-[0.08em] text-[#9a9a9a]">
                  {currentDataset.index} · {allYears ? 'All years' : currentDataset.year} · {(() => { const shown = allYears ? (filteredStack?.length ?? 0) : filtered.length; const total = allYears ? null : allTrades.length; return total !== null && shown !== total ? `${shown} of ${total} weeks` : `${shown} ${shown === 1 ? 'week' : 'weeks'}`; })()}
                </div>
              )}

            </div>
          </div>

        </main>
      </div>
    </>
  );
}
