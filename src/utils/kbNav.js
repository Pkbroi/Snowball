// Keyboard navigation (2026-12-20; direct lookup 2026-12-22): arrow
// keys move focus between cells marked data-kb-cell with
// data-kb-row / data-kb-col. Grids are virtualised, so a target row
// may not be rendered yet: scroll by the row height and retry until
// it appears. Targets are found by direct row/col attribute lookup
// inside the grid's [data-kb-scope] ancestor, whose data-kb-rows /
// data-kb-cols carry the true bounds — no per-press scan of all
// cells (that grew with group size in the unvirtualised Groups view).
//
// Round 8 (HIGH4/MED26/MED27): the retry now scrolls FURTHER on
// every attempt, by the true row pitch (heading + padding included,
// not just the cell height — Groups PageDown undershot by ~600px),
// so long gap-only stretches are crossed instead of inching forever
// with focus stranded. PageDown into a trailing gap stretch
// back-scans to the last present cell (PageUp mirrors). A retry
// epoch cancels a pending retry when a newer key press — or the
// user clicking/typing elsewhere — supersedes it, so focus is
// never yanked back after the user has moved on.
let kbEpoch = 0;

export function handleKbNav(e, { enterAction = 'dblclick' } = {}) {
  const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', 'Enter', ' '];
  if (!keys.includes(e.key) || e.ctrlKey || e.metaKey || e.altKey) return false;
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return false;
  if (document.querySelector('[data-testid="chart-lightbox"]')) return false;
  const current = document.activeElement?.closest?.('[data-kb-cell]');
  if (!current) return false;
  e.preventDefault();
  // Every handled press supersedes any retry still in flight.
  const epoch = ++kbEpoch;
  if (e.key === 'Enter' || e.key === ' ') {
    // Round 17: Enter/Space is the keyboard alternative to the
    // double-click that opens a cell. A cell can override the
    // dispatched event (event-grid picture cells open fullscreen
    // on Enter, text/empty cells start editing on click).
    const action = current.dataset.kbEnter || enterAction;
    if (action === 'dblclick') sessionStorage.setItem('sb_kb_focus', current.dataset.testid || '');
    current.dispatchEvent(new MouseEvent(action, { bubbles: true }));
    return true;
  }
  const scope = current.closest('[data-kb-scope]') || document;
  const totalRows = Number(scope.dataset?.kbRows) || null;
  const totalCols = Number(scope.dataset?.kbCols) || 5;
  const row = Number(current.dataset.kbRow);
  const col = Number(current.dataset.kbCol);
  const find = (r, c) => scope.querySelector(`[data-kb-cell][data-kb-row="${r}"][data-kb-col="${c}"]`);
  // A row is mounted when any cell OR search gap carries its row
  // (matching-cells search, 2026-12-22: gaps are data-kb-gap, not
  // focusable, and arrows skip them — including whole rem-only rows).
  const rowMounted = (r) => !!scope.querySelector(`[data-kb-row="${r}"]`);
  // Round 25: a mounted search gap (data-kb-gap) is NOT an
  // unmounted column — round 23's window logic treated gaps as
  // off-window, scrolled nowhere, and never wrapped to the next
  // row (search-matching-cells ArrowRight failure).
  const mountedAt = (r, c) => !!scope.querySelector(`[data-kb-row="${r}"][data-kb-col="${c}"]`);
  // Round 27 B-M6: remember where the user started (scroll +
  // focus) BEFORE any speculative scrolling, so a dead-end search
  // (all gaps that way) restores both instead of stranding focus
  // on <body> with the view displaced.
  const startScroller = scrollAncestor(current);
  const ctx = { scope, totalRows, totalCols, find, rowMounted, mountedAt, current, epoch, fromRow: row, fromCol: col,
    startScroll: startScroller ? { top: startScroller.scrollTop, left: startScroller.scrollLeft } : null };

  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    const dir = e.key === 'ArrowRight' ? 1 : -1;
    for (let c = col + dir; c >= 0 && c < totalCols; c += dir) {
      const next = find(row, c);
      if (next) { focusCell(next); return true; }
    }
    // Round 23 B12: columns remain in this direction but none is
    // mounted — the event grid windows columns, so the next column
    // is off-window. Scroll horizontally and retry (the vertical
    // moveToRow shape) instead of wrapping to the next row, which
    // made off-window columns keyboard-unreachable in order.
    // Only a column with NOTHING mounted at this row (no cell, no
    // gap) is off-window; mounted gaps are skipped to the wrap.
    for (let c = col + dir; c >= 0 && c < totalCols; c += dir) {
      if (!mountedAt(row, c)) return moveAcrossWindow(row, c, dir, ctx);
    }
    // At the true edge: wrap to the next/previous row, scanning
    // from its edge and skipping rows with no matching cell. The
    // wrap target sits at the opposite horizontal edge and may be
    // unmounted in a windowed grid — but scroll there only once
    // the first search fails (moveToRow retries), never before
    // knowing a landing exists (B-M6: a failed wrap used to leave
    // the view displaced at the edge).
    ctx.wrapLeft = dir > 0 ? 0 : Number.POSITIVE_INFINITY;
    const cols = dir > 0
      ? Array.from({ length: totalCols }, (_, i) => i)
      : Array.from({ length: totalCols }, (_, i) => totalCols - 1 - i);
    return moveToRow(row + dir, cols, dir, ctx);
  }
  if (e.key === 'Home' || e.key === 'End') {
    // B-M6: search first; moveToRow's retry scrolls to the edge
    // only if the edge rows are not mounted yet, and a gap-only
    // edge restores the starting scroll/focus.
    const dir = e.key === 'Home' ? 1 : -1;
    const start = e.key === 'Home' ? 0 : (totalRows ? totalRows - 1 : row);
    return moveToRow(start, nearestCols(col, totalCols), dir, ctx, true);
  }
  const delta = { ArrowUp: -1, ArrowDown: 1, PageUp: -10, PageDown: 10 }[e.key];
  const dir = delta > 0 ? 1 : -1;
  let target = row + delta;
  if (totalRows) target = Math.max(0, Math.min(totalRows - 1, target));
  else target = Math.max(0, target);
  return moveToRow(target, nearestCols(col, totalCols), dir, ctx);
}

function focusCell(cell) {
  setRovingCell(cell);
  cell.focus();
  // Round 23 B12: inline nearest too, so a cell reached across the
  // column window is actually in view horizontally (scroll-margin
  // in index.css clears the sticky heading row).
  cell.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

// Round 23 B12: horizontal scroll-and-retry for a target column
// outside the mounted window. Each retry scrolls further (cell
// width, capped at ~one viewport so columns are never jumped
// over); a newer press or focus landing elsewhere cancels, like
// moveToRow. Pinned at the scroll boundary with the target still
// unmounted (gap-only columns): scan onward in dir, then give up
// with focus restored to the starting cell.
function moveAcrossWindow(row, targetCol, dir, ctx) {
  const { totalCols, find, current, epoch } = ctx;
  const scroller = scrollAncestor(current);
  const step = Math.max(current.offsetWidth || 120,
    Math.min((scroller?.clientWidth || 600) * 0.9, (current.offsetWidth || 120) * 4));
  let tries = 0;
  const attempt = () => {
    if (epoch !== kbEpoch) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== current) return;
    for (let c = targetCol; c >= 0 && c < totalCols; c += dir) {
      const next = find(row, c);
      if (next) { focusCell(next); return; }
      // Only the nearest unmounted column blocks: mounted cells
      // beyond a gap would have been found by the first scan, so
      // stop at the first missing column and keep scrolling.
      break;
    }
    if (++tries >= 90) { restoreAcrossStart(); return; }
    if (scroller) {
      const before = scroller.scrollLeft;
      scroller.scrollLeft += dir * step;
      if (scroller.scrollLeft === before) {
        // Pinned: everything that way is mounted or absent.
        for (let c = targetCol; c >= 0 && c < totalCols; c += dir) {
          const next = find(row, c);
          if (next) { focusCell(next); return; }
        }
        restoreAcrossStart();
        return;
      }
    }
    requestAnimationFrame(attempt);
  };
  // B-M6: a failed crossing puts scroll + focus back where the
  // press started, not wherever the retries scrolled to.
  const restoreAcrossStart = () => {
    if (scroller && ctx.startScroll) scroller.scrollLeft = ctx.startScroll.left;
    if (current.isConnected) focusCell(current);
  };
  if (scroller) scroller.scrollLeft += dir * step;
  requestAnimationFrame(attempt);
  return true;
}

/* Round 17 roving tabindex for grids: one Tab stop per grid, arrows
   move inside it (the old every-cell tabIndex=0 made Tab walk the
   whole mounted window). React renders cells tabIndex=0 and never
   rewrites the attribute while the prop is unchanged, so the roving
   state is kept in the DOM: the roving cell carries data-kb-roving
   and tabIndex 0, every other mounted cell is demoted to -1.
   Virtualised lists mount fresh cells (tabIndex 0) as they scroll,
   so a coalesced MutationObserver re-demotes newcomers and, if the
   roving cell unmounted, promotes the first mounted cell so Tab can
   always re-enter the grid. */
function setRovingCell(cell) {
  const scope = cell.closest('[data-kb-scope]') || document;
  for (const el of scope.querySelectorAll('[data-kb-cell]')) {
    if (el === cell) { el.tabIndex = 0; el.dataset.kbRoving = '1'; }
    else { el.tabIndex = -1; delete el.dataset.kbRoving; }
  }
}

let rovingInstalled = false;
export function installRovingGrids() {
  if (rovingInstalled || typeof document === 'undefined') return;
  rovingInstalled = true;
  document.addEventListener('focusin', (e) => {
    const cell = e.target?.closest?.('[data-kb-cell]');
    if (cell) setRovingCell(cell);
  });
  let queued = false;
  const reconcile = () => {
    queued = false;
    for (const scope of document.querySelectorAll('[data-kb-scope]')) {
      const roving = scope.querySelector('[data-kb-cell][data-kb-roving]');
      // Scroll round D: skip reconciliation when nothing in this
      // grid has focus and its roving Tab stop already exists —
      // scroll mount bursts used to scan every mounted cell per
      // frame for a grid nobody was keyboarding in. Focus entry
      // (focusin -> setRovingCell) re-demotes newcomers, and a
      // scope whose roving cell unmounted still reconciles below.
      if (roving && !scope.contains(document.activeElement)) continue;
      const cells = scope.querySelectorAll('[data-kb-cell]');
      if (!cells.length) continue;
      if (roving) {
        for (const el of cells) if (el !== roving && el.tabIndex !== -1) el.tabIndex = -1;
      } else if (!scope.querySelector('[data-kb-cell][tabindex="0"]')) {
        cells[0].tabIndex = 0;
        cells[0].dataset.kbRoving = '1';
      } else {
        // First entry (nothing roving yet): keep the first tabbable
        // cell as the grid's Tab stop, demote the rest.
        let kept = false;
        for (const el of cells) {
          if (!kept && el.tabIndex === 0) { kept = true; el.dataset.kbRoving = '1'; }
          else el.tabIndex = -1;
        }
      }
    }
  };
  const schedule = window.requestAnimationFrame
    ? window.requestAnimationFrame.bind(window)
    : (cb) => setTimeout(cb, 0);
  const queue = () => {
    if (queued) return;
    queued = true;
    schedule(reconcile);
  };
  // Scroll round D: scoped — mutations outside any grid (header,
  // menus, modals) never schedule a reconciliation scan.
  new MutationObserver((mutations) => {
    for (const m of mutations) {
      const t = m.target;
      if (t && t.nodeType === 1 && t.closest?.('[data-kb-scope]')) { queue(); return; }
    }
  }).observe(document.body, { childList: true, subtree: true });
  queue();
}

// Column preference for vertical moves: same weekday first, then
// nearest present cell either side.
function nearestCols(col, totalCols) {
  const cols = [col];
  for (let d = 1; d < totalCols; d++) {
    if (col - d >= 0) cols.push(col - d);
    if (col + d < totalCols) cols.push(col + d);
  }
  return cols;
}

function scrollAncestor(el) {
  for (let n = el.parentElement; n; n = n.parentElement) {
    const cs = getComputedStyle(n);
    if (((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && n.scrollHeight > n.clientHeight)
      || ((cs.overflowX === 'auto' || cs.overflowX === 'scroll') && n.scrollWidth > n.clientWidth)) return n;
  }
  return document.querySelector('[data-testid="main-scroll-container"]');
}

// First present cell in row r following the column preference, or
// null. 'empty' when the row is mounted but holds only gaps.
function pickInRow(r, cols, { find, rowMounted }) {
  for (const c of cols) {
    const cell = find(r, c);
    if (cell) return cell;
  }
  return rowMounted(r) ? 'empty' : null;
}

// Min/max mounted row in the scope (virtualised lists mount a
// contiguous window). Only mounted nodes are queried, so this stays
// cheap however large the group is.
function mountedRange(scope) {
  let min = Infinity;
  let max = -Infinity;
  for (const el of scope.querySelectorAll('[data-kb-row]')) {
    const r = Number(el.dataset.kbRow);
    if (Number.isFinite(r)) { if (r < min) min = r; if (r > max) max = r; }
  }
  return max >= min ? { min, max } : null;
}

// True row pitch: distance between two mounted rows' tops divided
// by their row distance. The cell height alone undershoots in
// Groups, where each row also carries a heading and padding.
// Falls back to total-height/rows, then the cell height.
function rowPitch(ctx, scroller) {
  const { scope, current, totalRows } = ctx;
  const firstByRow = new Map();
  for (const el of scope.querySelectorAll('[data-kb-row]')) {
    const r = Number(el.dataset.kbRow);
    if (Number.isFinite(r) && !firstByRow.has(r)) firstByRow.set(r, el);
  }
  const rows = [...firstByRow.keys()].sort((a, b) => a - b);
  if (rows.length >= 2) {
    const lo = rows[0];
    const hi = rows[rows.length - 1];
    if (hi > lo) {
      const pitch = Math.abs(
        firstByRow.get(hi).getBoundingClientRect().top
        - firstByRow.get(lo).getBoundingClientRect().top,
      ) / (hi - lo);
      if (pitch > 0) return pitch;
    }
  }
  if (scroller && totalRows) {
    const pitch = scroller.scrollHeight / totalRows;
    if (pitch > 0) return pitch;
  }
  return current.offsetHeight || 120;
}

// Move to row r (then further in dir while rows are gap-only),
// focusing the first present cell by column preference. Unmounted
// target rows (virtualised) scroll into view and retry, scrolling
// further on every retry. If the scan reaches the boundary through
// gap-only rows (PageDown into a trailing gap stretch), it
// back-scans for the last present cell that still makes progress
// past the starting row; with none, focus stays.
function moveToRow(r, cols, dir, ctx, fromEdge = false) {
  const { totalRows, current, epoch, fromRow, scope } = ctx;
  const inBounds = (rr) => rr >= 0 && (!totalRows || rr < totalRows);

  // Scan from r in dir. Returns a cell, 'none' (boundary reached
  // through mounted gap rows), or null (an unmounted row blocks the
  // scan — caller scrolls further and retries). When scrolling has
  // carried the mounted window past r, the scan jumps to the
  // window edge — but only with continuity: the window must overlap
  // the rows already scanned (scannedEdge), proving nothing between
  // was skipped. Without that, End pressed before the bottom rows
  // render would "find" a cell near the old window instead.
  let scannedEdge = r;
  const search = () => {
    let range = null;
    for (let rr = r; inBounds(rr); rr += dir) {
      // Row-wrap (B-M6): if this row is mounted but its edge
      // column is outside the column window, do not settle for a
      // mid-window cell — block so the retry scrolls to the edge
      // and the true edge cell mounts.
      if (ctx.wrapLeft != null && ctx.rowMounted(rr) && !ctx.mountedAt(rr, cols[0])) return null;
      const picked = pickInRow(rr, cols, ctx);
      if (picked && picked !== 'empty') return picked;
      if (picked === null) {
        range ??= mountedRange(scope);
        if (range) {
          const span = range.max - range.min + 1;
          if (dir > 0 && rr < range.min && range.min <= scannedEdge + span + 2) { rr = range.min - dir; continue; }
          if (dir < 0 && rr > range.max && range.max >= scannedEdge - span - 2) { rr = range.max - dir; continue; }
        }
        return null;
      }
      // gap-only row: keep going in dir
      scannedEdge = dir > 0 ? Math.max(scannedEdge, rr) : Math.min(scannedEdge, rr);
    }
    return 'none';
  };

  // Back-scan from the boundary against dir, for the nearest
  // present cell strictly past the starting row. Returns a cell,
  // 'none' (nothing between the start and the boundary), or null
  // (unmounted rows still hide part of that stretch).
  let backScannedEdge = null;
  const backSearch = () => {
    if (!totalRows) return 'none';
    const boundary = dir > 0 ? totalRows - 1 : 0;
    backScannedEdge ??= boundary;
    let range = null;
    for (let rr = boundary; inBounds(rr) && (rr - fromRow) * dir > 0; rr -= dir) {
      const picked = pickInRow(rr, cols, ctx);
      if (picked && picked !== 'empty') return picked;
      if (picked === null) {
        range ??= mountedRange(scope);
        if (range) {
          const span = range.max - range.min + 1;
          if (dir > 0 && rr > range.max && range.max >= backScannedEdge - span - 2) { rr = range.max + dir; continue; }
          if (dir < 0 && rr < range.min && range.min <= backScannedEdge + span + 2) { rr = range.min + dir; continue; }
        }
        return null;
      }
      backScannedEdge = dir > 0 ? Math.min(backScannedEdge, rr) : Math.max(backScannedEdge, rr);
    }
    return 'none';
  };

  const scroller = scrollAncestor(current);
  // A dead-end search (trailing gaps, retries exhausted) may have
  // scrolled the starting cell out of the mounted window, dropping
  // focus to <body>. Put the user back where they started (both
  // axes, B-M6) instead of stranding them with no focus at all.
  const restoreStart = () => {
    const displaced = scroller && ctx.startScroll
      && (scroller.scrollTop !== ctx.startScroll.top || scroller.scrollLeft !== ctx.startScroll.left);
    if (current.isConnected && document.activeElement === current && !displaced) return;
    if (scroller && ctx.startScroll) {
      scroller.scrollTop = ctx.startScroll.top;
      scroller.scrollLeft = ctx.startScroll.left;
    }
    if (current.isConnected) { focusCell(current); return; }
    let t = 0;
    const again = () => {
      if (epoch !== kbEpoch) return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== current) return;
      const cell = pickInRow(ctx.fromRow, nearestCols(ctx.fromCol, ctx.totalCols), ctx);
      if (cell && cell !== 'empty') { focusCell(cell); return; }
      if (++t < 60) requestAnimationFrame(again);
    };
    requestAnimationFrame(again);
  };

  const found = search();
  if (found && found !== 'none') { focusCell(found); return true; }
  if (found === 'none' && fromEdge) { restoreStart(); return true; } // gap-only edge: stay put
  if (found === 'none') {
    const back = backSearch();
    if (back && back !== 'none') { focusCell(back); return true; }
    if (back === 'none') { restoreStart(); return true; } // trailing gaps: stay
  }
  if (!totalRows && Math.abs(r - fromRow) > 10 && !fromEdge) { restoreStart(); return true; }

  const pitch = rowPitch(ctx, scroller);
  // Each retry scrolls at most ~one viewport: the mounted window
  // (viewport + overscan) is taller than that, so rows are never
  // jumped over unscanned, yet a long gap stretch is crossed in a
  // handful of frames instead of one row per frame.
  const viewport = scroller?.clientHeight || pitch * 4;
  const step = Math.max(pitch, Math.min(viewport * 0.9, Math.abs(r - fromRow) * pitch || pitch));

  let phase = found === 'none' ? 'back' : 'forward';
  if (scroller && phase === 'forward' && ctx.wrapLeft != null) {
    // Row-wrap: the landing column is at the opposite edge and
    // unmounted; scroll there now that the first search failed.
    scroller.scrollLeft = ctx.wrapLeft === Number.POSITIVE_INFINITY
      ? scroller.scrollWidth : ctx.wrapLeft;
  }
  if (scroller && phase === 'forward') {
    if (fromEdge) scroller.scrollTop = dir > 0 ? 0 : scroller.scrollHeight;
    else {
      // First jump aims at the target row by true pitch, capped so
      // a pitch estimate that runs long (variable-height event
      // rows) cannot leapfrog present rows unscanned; retries
      // cover the rest.
      const jump = Math.min(Math.abs(r - fromRow) * pitch, viewport * 2);
      scroller.scrollTop += dir * jump;
    }
  }

  let tries = 0;
  let edgeReached = false;
  const attempt = () => {
    // MED27: a newer press, or focus landing anywhere else (click,
    // typing), cancels this retry. Focus on <body> does not: the
    // starting cell unmounts as the list scrolls away from it.
    if (epoch !== kbEpoch) return;
    const active = document.activeElement;
    if (active && active !== document.body && active !== current) return;

    const picked = phase === 'forward' ? search() : backSearch();
    if (picked && picked !== 'none') { focusCell(picked); return; }
    if (picked === 'none') {
      if (phase === 'forward' && !fromEdge) { phase = 'back'; }
      else { restoreStart(); return; } // no present cell that way: stay
    }
    if (++tries >= 90) { restoreStart(); return; }
    if (scroller) {
      // Home/End: stay pinned to the edge until its rows actually
      // mount (stepping away early would strand the scan mid-list);
      // once the edge window is in, step inward like any search.
      if (fromEdge && phase === 'forward' && !edgeReached) {
        const range = mountedRange(scope);
        edgeReached = !!range && totalRows
          && (dir > 0 ? range.min === 0 : range.max === totalRows - 1);
        if (!edgeReached) {
          scroller.scrollTop = dir > 0 ? 0 : scroller.scrollHeight;
          requestAnimationFrame(attempt);
          return;
        }
      }
      // Scroll further every retry — forward while seeking, back
      // toward the start while back-scanning the trailing gaps.
      const scrollDir = phase === 'forward' ? dir : -dir;
      const before = scroller.scrollTop;
      scroller.scrollTop += scrollDir * step;
      if (scroller.scrollTop === before && phase === 'forward' && !fromEdge) {
        // Pinned at the scroll boundary: everything past here is
        // mounted (or absent), so one last scan, then back-scan.
        const last = search();
        if (last && last !== 'none') { focusCell(last); return; }
        phase = 'back';
      }
    }
    requestAnimationFrame(attempt);
  };
  requestAnimationFrame(attempt);
  return true;
}
