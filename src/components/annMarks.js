/* Annotation mark constants + helpers shared by ChartLightbox and
   the detail page's read-only inline overlay. */

export const ANN_ARROW_STYLE = {
  'arrow-green-up': { color: '#22c55e', dir: 'up' },
  'arrow-green-down': { color: '#22c55e', dir: 'down' },
  'arrow-red-up': { color: '#ef4444', dir: 'up' },
  'arrow-red-down': { color: '#ef4444', dir: 'down' },
  'arrow-yellow': { color: '#eab308', dir: 'down' },
};

// Topmost point of a stroke — where its right-click delete (×) sits.
// Scan fix #14: a pencil mark with empty points used to crash the
// detail page (points[0] is undefined, so p[1] throws) — and there was
// no error boundary to catch it. Empty points render nothing.
// Round 14: cached by points identity — scanning 20k points to place
// a delete button on every render was wasted work (marks immutable).
const pencilTopCache = new WeakMap();
export const pencilTopPoint = (points) => {
  if (!points?.length) return null;
  let top = pencilTopCache.get(points);
  if (top === undefined) {
    top = points[0];
    for (const p of points) if (p[1] < top[1]) top = p;
    pencilTopCache.set(points, top);
  }
  return top;
};

// Dotted resize handles for comment boxes: 8 handles, sides + corners,
// sitting on the box's own dotted border (no second box around it).
export const RESIZE_DIRS = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
export const RESIZE_HANDLE_POS = {
  nw: '-left-1.5 -top-1.5 cursor-nwse-resize',
  n: 'left-1/2 -top-1.5 -translate-x-1/2 cursor-ns-resize',
  ne: '-right-1.5 -top-1.5 cursor-nesw-resize',
  e: '-right-1.5 top-1/2 -translate-y-1/2 cursor-ew-resize',
  se: '-right-1.5 -bottom-1.5 cursor-nwse-resize',
  s: 'left-1/2 -bottom-1.5 -translate-x-1/2 cursor-ns-resize',
  sw: '-left-1.5 -bottom-1.5 cursor-nesw-resize',
  w: '-left-1.5 top-1/2 -translate-y-1/2 cursor-ew-resize',
};

/* Round 17 keyboard mark movement: pure, clamped like the pointer
   drag (finishAnnDrag) so keyboard and mouse agree on bounds.
   dx/dy are % of the picture. `alt` moves a trend line's second
   endpoint, or resizes a comment box (dx/dy then read as 10px
   steps scaled by the caller into px via altPx). Lines move
   vertically only, as with the pointer. */
const clampPct = (v) => Math.max(0, Math.min(100, v));
export function moveMark(a, dx, dy, { alt = false, altPx = 10 } = {}) {
  if (!a) return a;
  if (a.type === 'line') return { ...a, y: clampPct(a.y + dy) };
  if (a.type === 'trendline') {
    if (alt) return { ...a, x2: clampPct(a.x2 + dx), y2: clampPct(a.y2 + dy) };
    const cdx = Math.max(-Math.min(a.x1, a.x2), Math.min(dx, 100 - Math.max(a.x1, a.x2)));
    const cdy = Math.max(-Math.min(a.y1, a.y2), Math.min(dy, 100 - Math.max(a.y1, a.y2)));
    return { ...a, x1: a.x1 + cdx, y1: a.y1 + cdy, x2: a.x2 + cdx, y2: a.y2 + cdy };
  }
  if (a.type === 'pencil') {
    if (!a.points?.length) return a;
    let minX = 100, maxX = 0, minY = 100, maxY = 0;
    for (const [x, y] of a.points) {
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    }
    const cdx = Math.max(-minX, Math.min(dx, 100 - maxX));
    const cdy = Math.max(-minY, Math.min(dy, 100 - maxY));
    return { ...a, points: a.points.map(([x, y]) => [clampPct(x + cdx), clampPct(y + cdy)]) };
  }
  if (a.type === 'comment' && alt) {
    return {
      ...a,
      w: Math.max(140, (a.w ?? 180) + Math.sign(dx) * altPx),
      h: Math.max(84, (a.h ?? 84) + Math.sign(dy) * altPx),
    };
  }
  return { ...a, x: clampPct(a.x + dx), y: clampPct(a.y + dy) };
}

/* Spoken name for a mark (roving-tab-stop aria-label). Position is
   % across/down the picture, rounded — enough to tell marks apart. */
export function markLabel(a, index, total) {
  const pct = (v) => `${Math.round(v)} percent`;
  const where = `mark ${index + 1} of ${total}`;
  const keys = 'Arrow keys move, Delete removes, Page Down and Page Up switch marks';
  switch (a?.type) {
    case 'line': return `Horizontal line at ${pct(a.y)} down, ${where}. Up and Down move it, Delete removes, Page Down and Page Up switch marks`;
    case 'trendline': return `Trend line from ${pct(a.x1)} across, ${pct(a.y1)} down to ${pct(a.x2)} across, ${pct(a.y2)} down, ${where}. ${keys}, Alt plus arrows moves the second end`;
    case 'pencil': return `Pencil stroke, ${where}. ${keys}`;
    case 'comment': return `Comment${a.text ? `: ${String(a.text).slice(0, 60)}` : ' box'}, ${where}. Enter edits text, ${keys}, Alt plus arrows resizes`;
    case 'arrow-green-up': return `Green up arrow at ${pct(a.x)} across, ${pct(a.y)} down, ${where}. ${keys}`;
    case 'arrow-green-down': return `Green down arrow at ${pct(a.x)} across, ${pct(a.y)} down, ${where}. ${keys}`;
    case 'arrow-red-up': return `Red up arrow at ${pct(a.x)} across, ${pct(a.y)} down, ${where}. ${keys}`;
    case 'arrow-red-down': return `Red down arrow at ${pct(a.x)} across, ${pct(a.y)} down, ${where}. ${keys}`;
    case 'arrow-yellow': return `Yellow marker arrow at ${pct(a.x)} across, ${pct(a.y)} down, ${where}. ${keys}`;
    default: return `Mark, ${where}. ${keys}`;
  }
}
