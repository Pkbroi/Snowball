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
  const totalCols = Number(scope.dataset?.kbCols) || null;
  const row = Number(current.dataset.kbRow);
  const col = Number(current.dataset.kbCol);
  const find = (r, c) => scope.querySelector(`[data-kb-cell][data-kb-row="${r}"][data-kb-col="${c}"]`);
  const rowCells = (r) => scope.querySelectorAll(`[data-kb-cell][data-kb-row="${r}"]`);
  const ctx = { scope, totalRows, totalCols, find, rowCells, current };
  const focusCell = (cell) => { cell.focus(); cell.scrollIntoView({ block: 'nearest' }); };

  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    const dir = e.key === 'ArrowRight' ? 1 : -1;
    const next = find(row, col + dir);
    if (next) { focusCell(next); return true; }
    // Wrap to the next/previous row (Fri -> next Mon). With known
    // columns the wrap column is exact; group rows vary in length,
    // so c = -1 means "last cell of that row" there.
    const r = row + dir;
    if (totalRows && r > totalRows - 1) return true;
    const c = dir > 0 ? 0 : (totalCols ? totalCols - 1 : -1);
    return moveToRow(r, c, ctx);
  }
  if (e.key === 'Home' || e.key === 'End') {
    const scroller = scrollAncestor(current);
    if (scroller) scroller.scrollTop = e.key === 'Home' ? 0 : scroller.scrollHeight;
    retryFocus(e.key === 'Home' ? 0 : (totalRows ? totalRows - 1 : null), col, ctx);
    return true;
  }
  const delta = { ArrowUp: -1, ArrowDown: 1, PageUp: -10, PageDown: 10 }[e.key];
  return moveToRow(row + delta, col, ctx);
}

function scrollAncestor(el) {
  for (let n = el.parentElement; n; n = n.parentElement) {
    const oy = getComputedStyle(n).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && n.scrollHeight > n.clientHeight) return n;
  }
  return document.querySelector('[data-testid="main-scroll-container"]');
}

function pickInRow(r, c, { find, rowCells }) {
  if (c >= 0) {
    const exact = find(r, c);
    if (exact) return exact;
  }
  const cells = rowCells(r);
  if (!cells.length) return null;
  return c < 0 ? cells[cells.length - 1] : cells[Math.min(c, cells.length - 1)];
}

function moveToRow(r, c, ctx) {
  const { totalRows, current } = ctx;
  if (r < 0) return true;
  if (totalRows && r > totalRows - 1) r = totalRows - 1;
  const target = pickInRow(r, c, ctx);
  if (target) { target.focus(); target.scrollIntoView({ block: 'nearest' }); return true; }
  if (!totalRows && r > Number(current.dataset.kbRow) + 10) return true;
  const scroller = scrollAncestor(current);
  if (scroller) scroller.scrollTop += (r - Number(current.dataset.kbRow)) * (current.offsetHeight || 120);
  retryFocus(r, c, ctx);
  return true;
}

function retryFocus(r, c, ctx) {
  let tries = 0;
  const attempt = () => {
    const target = r === null ? null : pickInRow(r, c, ctx);
    if (target) { target.focus(); target.scrollIntoView({ block: 'nearest' }); return; }
    if (++tries < 30) requestAnimationFrame(attempt);
    else document.querySelector('[data-kb-cell]:focus')?.scrollIntoView({ block: 'nearest' });
  };
  requestAnimationFrame(attempt);
}
