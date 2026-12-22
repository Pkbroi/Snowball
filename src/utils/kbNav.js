// Keyboard navigation (2026-12-20; direct lookup 2026-12-22): arrow
// keys move focus between cells marked data-kb-cell with
// data-kb-row / data-kb-col. Grids are virtualised, so a target row
// may not be rendered yet: scroll by the row height and retry until
// it appears. Targets are found by direct row/col attribute lookup
// inside the grid's [data-kb-scope] ancestor, whose data-kb-rows /
// data-kb-cols carry the true bounds — no per-press scan of all
// cells (that grew with group size in the unvirtualised Groups view).
export function handleKbNav(e, { enterAction = 'dblclick' } = {}) {
  const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', 'Enter'];
  if (!keys.includes(e.key) || e.ctrlKey || e.metaKey || e.altKey) return false;
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return false;
  if (document.querySelector('[data-testid="chart-lightbox"]')) return false;
  const current = document.activeElement?.closest?.('[data-kb-cell]');
  if (!current) return false;
  e.preventDefault();
  if (e.key === 'Enter') {
    if (enterAction === 'dblclick') sessionStorage.setItem('sb_kb_focus', current.dataset.testid || '');
    current.dispatchEvent(new MouseEvent(enterAction, { bubbles: true }));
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
  const ctx = { scope, totalRows, totalCols, find, rowMounted, current };

  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    const dir = e.key === 'ArrowRight' ? 1 : -1;
    for (let c = col + dir; c >= 0 && c < totalCols; c += dir) {
      const next = find(row, c);
      if (next) { focusCell(next); return true; }
    }
    // Wrap to the next/previous row, scanning from its edge and
    // skipping rows with no matching cell.
    const cols = dir > 0
      ? Array.from({ length: totalCols }, (_, i) => i)
      : Array.from({ length: totalCols }, (_, i) => totalCols - 1 - i);
    return moveToRow(row + dir, cols, dir, ctx);
  }
  if (e.key === 'Home' || e.key === 'End') {
    const scroller = scrollAncestor(current);
    if (scroller) scroller.scrollTop = e.key === 'Home' ? 0 : scroller.scrollHeight;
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

function focusCell(cell) { cell.focus(); cell.scrollIntoView({ block: 'nearest' }); }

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
    const oy = getComputedStyle(n).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && n.scrollHeight > n.clientHeight) return n;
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

// Move to row r (then further in dir while rows are gap-only),
// focusing the first present cell by column preference. Unmounted
// target rows (virtualised) scroll into view and retry.
function moveToRow(r, cols, dir, ctx, fromEdge = false) {
  const { totalRows, current } = ctx;
  const search = () => {
    for (let rr = r; rr >= 0 && (!totalRows || rr < totalRows); rr += dir) {
      const picked = pickInRow(rr, cols, ctx);
      if (picked && picked !== 'empty') return picked;
      if (picked === null) return null; // unmounted: caller scrolls/retries
      // gap-only row: keep going in dir
    }
    return 'none';
  };
  const found = search();
  if (found && found !== 'none') { focusCell(found); return true; }
  if (found === 'none') return true; // no present cell that way: stay
  if (!totalRows && Math.abs(r - Number(current.dataset.kbRow)) > 10 && !fromEdge) return true;
  const scroller = scrollAncestor(current);
  if (scroller) {
    if (fromEdge) scroller.scrollTop = dir > 0 ? 0 : scroller.scrollHeight;
    else scroller.scrollTop += (r - Number(current.dataset.kbRow)) * (current.offsetHeight || 120);
  }
  let tries = 0;
  const attempt = () => {
    const picked = search();
    if (picked && picked !== 'none') { focusCell(picked); return; }
    if (picked === 'none') return;
    if (++tries < 30) requestAnimationFrame(attempt);
  };
  requestAnimationFrame(attempt);
  return true;
}
