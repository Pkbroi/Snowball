// Keyboard navigation (2026-12-20): arrow keys move focus between
// cells marked data-kb-cell with data-kb-row / data-kb-col. The
// journal grid is virtualised, so a target row may not be rendered
// yet: scroll by the row height and retry until it appears.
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
    sessionStorage.setItem('sb_kb_focus', current.dataset.testid || '');
    current.dispatchEvent(new MouseEvent(enterAction, { bubbles: true }));
    return true;
  }
  const cells = [...document.querySelectorAll('[data-kb-cell]')];
  const row = Number(current.dataset.kbRow);
  const col = Number(current.dataset.kbCol);
  const maxRow = Math.max(...cells.map((c) => Number(c.dataset.kbRow)));
  const find = (r, c) => cells.find((x) => Number(x.dataset.kbRow) === r && Number(x.dataset.kbCol) === c);
  const focusCell = (cell) => { cell.focus(); cell.scrollIntoView({ block: 'nearest' }); };

  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    const i = cells.indexOf(current);
    const next = cells[i + (e.key === 'ArrowRight' ? 1 : -1)];
    if (next) { focusCell(next); return true; }
    // Edge of rendered window: fall through to row move below.
    const r = row + (e.key === 'ArrowRight' ? 1 : -1);
    const c = e.key === 'ArrowRight' ? 0 : 4;
    return moveToRow(r, c, current, find);
  }
  if (e.key === 'Home' || e.key === 'End') {
    const container = document.querySelector('[data-testid="main-scroll-container"]');
    if (container) container.scrollTop = e.key === 'Home' ? 0 : container.scrollHeight;
    retryFocus(e.key === 'Home' ? 0 : null, col);
    return true;
  }
  const delta = { ArrowUp: -1, ArrowDown: 1, PageUp: -10, PageDown: 10 }[e.key];
  return moveToRow(row + delta, col, current, find, maxRow);
}

function moveToRow(r, c, current, find, maxRow) {
  if (r < 0) return true;
  const target = find(r, c) || find(r, 0);
  if (target) { target.focus(); target.scrollIntoView({ block: 'nearest' }); return true; }
  if (maxRow !== undefined && r > maxRow + 10) return true;
  const container = document.querySelector('[data-testid="main-scroll-container"]');
  if (container) container.scrollTop += (r - Number(current.dataset.kbRow)) * (current.offsetHeight || 120);
  retryFocus(r, c);
  return true;
}

function retryFocus(r, c) {
  let tries = 0;
  const attempt = () => {
    const cells = [...document.querySelectorAll('[data-kb-cell]')];
    const target = r === null
      ? cells[cells.length - 1]
      : cells.find((x) => Number(x.dataset.kbRow) === r && Number(x.dataset.kbCol) === c)
        || cells.find((x) => Number(x.dataset.kbRow) === r);
    if (target) { target.focus(); target.scrollIntoView({ block: 'nearest' }); return; }
    if (++tries < 30) requestAnimationFrame(attempt);
  };
  requestAnimationFrame(attempt);
}
