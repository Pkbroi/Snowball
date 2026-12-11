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
export const pencilTopPoint = (points) => {
  if (!points?.length) return null;
  let top = points[0];
  for (const p of points) if (p[1] < top[1]) top = p;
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
