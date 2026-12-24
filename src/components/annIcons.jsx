import { memo } from 'react';

/* Annotation mark icons + shared mark-rendering pieces, used by the
   fullscreen ChartLightbox toolbar/overlay and the detail page's
   read-only inline overlay. Extracted from TradeDetail.jsx
   2026-12-11 so the event grid's fullscreen chart shares the
   exact same toolkit. */

// Thick filled arrow for chart annotations (toolbar + placed marks).
// dir 'up' | 'down'; the tip is the point that lands on the chart.
export function AnnArrow({ color, dir = 'up', size = 26, fill = false }) {
  const d = dir === 'up'
    ? 'M12 1 L21 13 H15.5 V31 H8.5 V13 H3 Z'
    : 'M12 31 L3 19 H8.5 V1 H15.5 V19 H21 Z';
  return (
    <svg width={fill ? '100%' : size} height={fill ? '100%' : (size * 32) / 24} viewBox="0 0 24 32" aria-hidden="true">
      <path d={d} fill={color} stroke="rgba(0,0,0,0.5)" strokeWidth="1" />
    </svg>
  );
}

// Pencil icon for the toolbar: a black pencil with a thin white outline,
// so it reads on the dark toolbar (and stays black on the white active pill).
export function AnnPencil({ size = 20 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04c.39-.39.39-1.02 0-1.41l-2.34-2.34c-.39-.39-1.02-.39-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z" fill="#000000" stroke="#ffffff" strokeWidth="1" />
    </svg>
  );
}

// Trend line icon for the toolbar (TradingView-style): a diagonal line
// with a dot at each end, black with a white outline like the pencil.
export function AnnTrendline({ size = 20 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <line x1="5" y1="19" x2="19" y2="5" stroke="#ffffff" strokeWidth="3.5" strokeLinecap="round" />
      <line x1="5" y1="19" x2="19" y2="5" stroke="#000000" strokeWidth="2" strokeLinecap="round" />
      <circle cx="5" cy="19" r="2.6" fill="#000000" stroke="#ffffff" strokeWidth="1" />
      <circle cx="19" cy="5" r="2.6" fill="#000000" stroke="#ffffff" strokeWidth="1" />
    </svg>
  );
}

// A freehand pencil stroke: points are [[x, y], ...] in % of the displayed
// picture. A bold black core over a wider white edge, so the black stays
// visible on dark charts. vector-effect keeps the stroke width in px even
// though the viewBox is stretched to the picture rect.
// Round 14: the points string for a 20k-point stroke is ~300KB of
// text; building it per render (every preview frame, every pan
// re-render) was pure waste when the stroke itself did not change.
// Cache by points-array identity (marks are immutable) + memo.
const pointsStringCache = new WeakMap();
export const pencilPointsString = (points) => {
  if (!Array.isArray(points)) return '';
  let d = pointsStringCache.get(points);
  if (d === undefined) {
    d = points.map(([x, y]) => `${x},${y}`).join(' ');
    pointsStringCache.set(points, d);
  }
  return d;
};

export const PencilStroke = memo(function PencilStroke({ points, selected }) {
  const d = pencilPointsString(points);
  return (
    <svg className="pointer-events-none absolute inset-0 h-full w-full" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      <polyline points={d} fill="none" stroke="#ffffff" strokeWidth="8" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
      <polyline points={d} fill="none" stroke={selected ? '#fbbf24' : '#000000'} strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
});

