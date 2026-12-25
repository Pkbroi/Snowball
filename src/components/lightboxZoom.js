/* Round 20 (C-M1/C-M7): pure pan/zoom geometry for the lightbox.
   The stage is the fit rect (picture at zoom 1) with transform
   translate(pan) scale(zoom), origin centre — so the displayed
   picture rect is: centre = container centre + pan,
   size = fit size * zoom. These helpers keep the picture point
   under an anchor (cursor / pinch midpoint) fixed across a zoom
   change, the way TradingView zooms into the candle under the
   cursor instead of the screen centre. */

/** Displayed picture rect for a zoom/pan pair. */
export function picRectFor({ containerW, containerH, fitW, fitH, zoom, pan }) {
  const w = fitW * zoom;
  const h = fitH * zoom;
  return { left: (containerW - w) / 2 + pan.x, top: (containerH - h) / 2 + pan.y, width: w, height: h };
}

/**
 * Pan for `newZoom` such that the picture point under `anchorFrom`
 * (container px, before the zoom) lands under `anchorTo` (after).
 * Wheel: anchorFrom === anchorTo === cursor. Pinch: the old and
 * new midpoints, so the picture also follows the fingers moving.
 * Buttons/keyboard: both anchors are the container centre.
 */
export function anchoredPan({ containerW, containerH, fitW, fitH, zoom, pan, newZoom, anchorFrom, anchorTo }) {
  const before = picRectFor({ containerW, containerH, fitW, fitH, zoom, pan });
  if (!before.width || !before.height || !newZoom) return pan;
  const fx = (anchorFrom.x - before.left) / before.width;
  const fy = (anchorFrom.y - before.top) / before.height;
  const w = fitW * newZoom;
  const h = fitH * newZoom;
  const left = anchorTo.x - fx * w;
  const top = anchorTo.y - fy * h;
  return { x: left - (containerW - w) / 2, y: top - (containerH - h) / 2 };
}

/**
 * Zoom at which one image pixel is one DEVICE pixel (C-M7): the
 * fit scale maps image px to CSS px, and CSS px are scaled by
 * devicePixelRatio on screen (125/150% Windows scaling), so true
 * 1:1 divides by the ratio. At DPR 1 this is the old 1/fit.
 */
export function oneToOneZoom(fit, devicePixelRatio) {
  const dpr = devicePixelRatio > 0 ? devicePixelRatio : 1;
  return 1 / (fit * dpr);
}
