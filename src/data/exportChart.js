import { MAX_IMAGE_DIMENSION, MAX_IMAGE_PIXELS, isImageSizeAllowed, MAX_ANNOTATIONS, MAX_COMMENT_TEXT } from './backupParse.js';

export { MAX_ANNOTATIONS, MAX_COMMENT_TEXT };

// Full-quality chart export: the stored original image plus the annotation
// marks, composited on a canvas at the image's NATIVE size and saved as a
// lossless PNG.
//
// This is deliberately NOT a screenshot of the lightbox: a screenshot only
// captures screen pixels (~1920x1080 at best) and would bake in the
// toolbar, crosshairs and zoom controls. Here the original is drawn
// 1:1 and every mark is re-drawn from its stored % position, so the
// download is pixel-identical to the original plus the marks, at full
// original resolution. PNG is lossless; JPG would re-compress the chart
// (smudged lines/text) and a PDF would only wrap the same raster.
//
// On-screen sizes are in overlay px (the overlay is sized to the
// displayed picture rect), so every size is multiplied by
// scale = naturalWidth / displayedWidth to reach native px. The export
// always draws the CLEAN marks: no selection highlight, no resize
// handles, no delete button, no crosshairs — and it ignores the current
// pan/zoom, since marks are stored as % of the picture.

const ARROW_STYLE = {
  'arrow-green-up': { color: '#22c55e', dir: 'up' },
  'arrow-green-down': { color: '#22c55e', dir: 'down' },
  'arrow-red-up': { color: '#ef4444', dir: 'up' },
  'arrow-red-down': { color: '#ef4444', dir: 'down' },
  'arrow-yellow': { color: '#eab308', dir: 'down' },
};

// Same arrow polygons as AnnArrow in TradeDetail.jsx (viewBox 0 0 24 32),
// as [x, y] points in viewBox units.
const ARROW_POINTS = {
  up: [[12, 1], [21, 13], [15.5, 13], [15.5, 31], [8.5, 31], [8.5, 13], [3, 13]],
  down: [[12, 31], [3, 19], [8.5, 19], [8.5, 1], [15.5, 1], [15.5, 19], [21, 19]],
};

/* ── Round 8 (HIGH 1 / MED 18 / LOW 37): shared image + mark guards ──
   These live here because this module already owns the annotation
   shapes and the chart-image rendering; TradeDetail, EventGrid and
   ChartLightbox all import them so the rules cannot drift apart. */

const clampPct = (v) => (Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : null);
const clampBox = (v, lo, hi) => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : null);

const ANN_TYPES = new Set([
  'line', 'trendline', 'pencil', 'comment',
  'arrow-green-up', 'arrow-green-down', 'arrow-red-up', 'arrow-red-down', 'arrow-yellow',
]);

/** Filter/clamp a stored annotation array to marks the UI and the
 *  export can safely render. Imported/damaged data can carry nulls,
 *  duplicate ids, non-string comment text, huge comment boxes and
 *  out-of-range coordinates — each used to crash a render or the
 *  download, or make delete-by-id remove two marks at once. Valid
 *  marks pass through with their values intact (coordinates already
 *  in 0–100 are untouched); a duplicate id is renamed, not dropped,
 *  so no mark is lost. */
// Round 14: identity cache. A drag preview rebuilds the marks array
// per frame with only the dragged mark replaced; re-sanitising every
// untouched mark each frame copied a 20k-point pencil twice per frame
// (here + the preview parent). Marks are treated as immutable
// everywhere (every edit maps to a new object), so a raw object that
// was sanitised once sanitises to the SAME object again — which also
// lets the lightbox memoise per mark. WeakMap: no retention leak.
const sanitizeCache = new WeakMap();

// Round 21 C-M8: the 20,000-point pencil cap is right, silence was
// not — a longer imported stroke was cut on load and the next save
// persisted the cut with no word. Each mark id warns once per
// session (sanitize also runs per preview frame, where an alert per
// frame would be worse than the truncation). Callers at load points
// may pass `onTruncate(message)` for immediate delivery; otherwise
// the message queues and the next drainTruncationWarnings() (detail
// / event load effects) surfaces it — the first sanitize often runs
// during render, where alerting is not an option.
export const MAX_PENCIL_POINTS = 20000;
const warnedTruncationIds = new Set();
const queuedTruncationWarnings = [];
// Round 24 C-M6: the warned set is bounded (oldest evicted) and
// keys carry the truncated size/content, so the same mark id on
// another chart truncating differently still warns, and a long
// session cannot grow the set without limit.
const rememberTruncationWarning = (key) => {
  if (warnedTruncationIds.size >= 512) {
    warnedTruncationIds.delete(warnedTruncationIds.values().next().value);
  }
  warnedTruncationIds.add(key);
};
export const drainTruncationWarnings = () => queuedTruncationWarnings.splice(0);

export function sanitizeAnnotations(input, onTruncate = null) {
  if (!Array.isArray(input)) return [];
  // Round 22 C-M5: cap mark count (comment text capped per mark
  // below). Warn once per (first mark, count) per session — the
  // same crafted list re-sanitised per preview frame must not
  // alert per frame, and the capped output re-sanitises clean.
  if (input.length > MAX_ANNOTATIONS) {
    const warnKey = `count:${input[0]?.id ?? ''}:${input.length}`;
    if (!warnedTruncationIds.has(warnKey)) {
      rememberTruncationWarning(warnKey);
      const msg = `This chart had ${input.length.toLocaleString()} marks, over the ${MAX_ANNOTATIONS.toLocaleString()}-mark limit, so only the first ${MAX_ANNOTATIONS.toLocaleString()} were kept. The rest could not be kept.`;
      if (onTruncate) onTruncate(msg); else queuedTruncationWarnings.push(msg);
    }
    input = input.slice(0, MAX_ANNOTATIONS);
  }
  const seen = new Set();
  const out = [];
  input.forEach((raw, index) => {
    if (!raw || typeof raw !== 'object' || !ANN_TYPES.has(raw.type)) return;
    const cached = sanitizeCache.get(raw);
    if (cached !== undefined) {
      if (!cached) return; // sanitised away last time (bad coords)
      if (!seen.has(cached.id)) {
        seen.add(cached.id);
        out.push(cached);
        return;
      }
      // Same object twice in one array: fall through so the duplicate
      // id rename below still applies (and is not cached over).
    }
    let id = (typeof raw.id === 'string' && raw.id) || Number.isFinite(raw.id)
      ? String(raw.id)
      : `ann-sanitized-${index}`;
    if (seen.has(id)) {
      let n = 2;
      while (seen.has(`${id}-${n}`)) n++;
      id = `${id}-${n}`;
    }
    seen.add(id);
    const before = out.length;
    // Only cache under the mark's own id: a generated/renamed id
    // depends on position/duplicates, not on the object itself.
    const cacheable = (typeof raw.id === 'string' && raw.id === id) || (Number.isFinite(raw.id) && String(raw.id) === id);
    if (raw.type === 'line') {
      const y = clampPct(raw.y);
      if (y == null) { if (cacheable) sanitizeCache.set(raw, null); return; }
      out.push({ id, type: 'line', x: clampPct(raw.x) ?? 50, y });
    } else if (raw.type === 'trendline') {
      const [x1, y1, x2, y2] = [clampPct(raw.x1), clampPct(raw.y1), clampPct(raw.x2), clampPct(raw.y2)];
      if ([x1, y1, x2, y2].some((v) => v == null)) { if (cacheable) sanitizeCache.set(raw, null); return; }
      out.push({ id, type: 'trendline', x1, y1, x2, y2 });
    } else if (raw.type === 'pencil') {
      const valid = (Array.isArray(raw.points) ? raw.points : [])
        .filter((pt) => Array.isArray(pt) && Number.isFinite(pt[0]) && Number.isFinite(pt[1]));
      const pencilWarnKey = `pencil:${id}:${valid.length}:${valid[0]?.[0]},${valid[0]?.[1]}:${valid[valid.length - 1]?.[0]},${valid[valid.length - 1]?.[1]}`;
      if (valid.length > MAX_PENCIL_POINTS && !warnedTruncationIds.has(pencilWarnKey)) {
        rememberTruncationWarning(pencilWarnKey);
        const msg = `A pencil mark had ${valid.length.toLocaleString()} points, over the ${MAX_PENCIL_POINTS.toLocaleString()}-point limit, so it was shortened to the first ${MAX_PENCIL_POINTS.toLocaleString()} points. The rest of that stroke could not be kept.`;
        if (onTruncate) onTruncate(msg); else queuedTruncationWarnings.push(msg);
      }
      const points = valid
        .slice(0, MAX_PENCIL_POINTS)
        .map(([px, py]) => [clampPct(px), clampPct(py)]);
      if (!points.length) { if (cacheable) sanitizeCache.set(raw, null); return; }
      out.push({ id, type: 'pencil', points });
    } else if (raw.type === 'comment') {
      const x = clampPct(raw.x);
      const y = clampPct(raw.y);
      if (x == null || y == null) { if (cacheable) sanitizeCache.set(raw, null); return; }
      // Round 22 C-M5: comment text cap, warned once per mark.
      let text = typeof raw.text === 'string' ? raw.text : '';
      if (text.length > MAX_COMMENT_TEXT) {
        const warnKey = `comment:${id}:${text.length}:${text.slice(0, 32)}`;
        if (!warnedTruncationIds.has(warnKey)) {
          rememberTruncationWarning(warnKey);
          const msg = `A comment mark had ${text.length.toLocaleString()} characters, over the ${MAX_COMMENT_TEXT.toLocaleString()}-character limit, so it was shortened to fit. The rest of that text could not be kept.`;
          if (onTruncate) onTruncate(msg); else queuedTruncationWarnings.push(msg);
        }
        text = text.slice(0, MAX_COMMENT_TEXT);
      }
      const ann = { id, type: 'comment', x, y, text };
      const w = clampBox(raw.w, 40, 4000);
      const h = clampBox(raw.h, 24, 4000);
      if (w != null) ann.w = w;
      if (h != null) ann.h = h;
      out.push(ann);
    } else {
      const x = clampPct(raw.x);
      const y = clampPct(raw.y);
      if (x == null || y == null) { if (cacheable) sanitizeCache.set(raw, null); return; }
      out.push({ id, type: raw.type, x, y });
    }
    if (cacheable && out.length > before) {
      sanitizeCache.set(raw, out[out.length - 1]);
      // A sanitised mark re-sanitised (persist path) is itself.
      sanitizeCache.set(out[out.length - 1], out[out.length - 1]);
    }
  });
  return out;
}

/* Round 16 image dimension cap: a tiny file can declare enormous
   dimensions (a 20000x20000 PNG compresses to almost nothing and
   expands to >1GB decoded). Charts are screenshots — 16384px a side
   / 100MP total is far beyond any real one, and anything past it is
   rejected at intake instead of OOM-ing the renderer on display.
   Round 18 A-H1: the constants/predicate moved to backupParse.js
   (the pure module import/export validation runs in) and are
   re-exported here, so upload, import, export and download all
   enforce exactly the same cap. */
export { MAX_IMAGE_DIMENSION, MAX_IMAGE_PIXELS, isImageSizeAllowed };

/** Decode-validate an image BEFORE anything is mutated (HIGH 1).
 *  A MIME type alone proves nothing: a corrupt PNG, a TIFF or a HEIC
 *  file all carry an image/* type, and storing one used to overwrite
 *  the existing chart/picture (and clear its marks) with a file the
 *  app cannot display. Resolves true only when the browser can load
 *  AND decode the pixels — the same capability the chart display
 *  itself needs. Accepts a File/Blob or a data:image URL string. */
export async function validateDecodableImage(input) {
  let url = null;
  let revoke = false;
  if (typeof Blob !== 'undefined' && input instanceof Blob) {
    if (input.size === 0) return false;
    if (input.type && !input.type.startsWith('image/')) return false;
    url = URL.createObjectURL(input);
    revoke = true;
  } else if (typeof input === 'string' && input.startsWith('data:image/')) {
    url = input;
  } else {
    return false;
  }
  try {
    return await new Promise((resolve) => {
      const img = new Image();
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      // A pathological file must not hang the upload forever.
      const timer = setTimeout(() => done(false), 60000);
      img.onload = () => {
        // Dimension cap first (round 16): natural size is known at
        // load, before decode() forces the full pixel expansion.
        if (!isImageSizeAllowed(img.naturalWidth, img.naturalHeight)) { done(false); return; }
        // onload can fire for a truncated file that only partially
        // decoded; decode() is the stricter check.
        if (typeof img.decode === 'function') img.decode().then(() => done(true)).catch(() => done(false));
        else done(true);
      };
      img.onerror = () => done(false);
      img.src = url;
    });
  } finally {
    if (revoke) URL.revokeObjectURL(url);
  }
}

/* ── Staged download errors ────────────────────────────────────
   A failed chart download used to surface one generic alert
   ("Could not download the chart. Please try again.") whatever
   broke — picker refusal, missing original, decode, oversize,
   write — so neither the user nor a bug report could name the
   step. Failures now carry `stage` + `userMessage`; the
   lightbox alerts the message (see chartDownload.js). */
export function chartDownloadError(stage, userMessage, cause) {
  const err = new Error(userMessage);
  err.stage = stage;
  err.userMessage = userMessage;
  if (cause !== undefined) err.cause = cause;
  return err;
}

const decodeError = (cause) => chartDownloadError(
  'decode',
  'Could not download the chart: the stored original could not be decoded, so no PNG was created. The chart in your journal is unchanged.',
  cause,
);

const tooLargeError = (width, height) => chartDownloadError(
  'too-large',
  `Could not download the chart: this chart is ${width}x${height}, over the ${MAX_IMAGE_DIMENSION}px / ${MAX_IMAGE_PIXELS / 1_000_000}MP limit, so it cannot be rendered to a PNG here. The stored original is unchanged.`,
);

/** Load the stored original for PNG export, display-proven.
 *
 *  The old path was `img.src = url; await img.decode()` and any
 *  decode() rejection failed the download — stricter than the
 *  display itself. A legacy chart with a damaged tail / bad CRC
 *  / missing IEND-EOI can paint fine in the lightbox (the <img>
 *  decoder tolerates it, the same tolerance backup export
 *  records as manifest.displayable) yet fail a strict decode.
 *  Here onload with a natural size is proof the chart displays;
 *  decode() is still awaited when it succeeds (pixels ready for
 *  the canvas), but its rejection no longer overrides that
 *  proof. Only a load error, a zero natural size, or a timeout
 *  with nothing loaded is a decode failure.
 *
 *  The dimension cap is checked at onload, BEFORE decode()
 *  expands an oversize chart's pixels (exportChartPng re-checks
 *  before allocating the canvas). */
export function loadChartImage(url, { createImage, timeoutMs = 60000 } = {}) {
  if (!url) {
    return Promise.reject(chartDownloadError(
      'original',
      'Could not download the chart: the original chart could not be found in storage, so no PNG was created. The chart in your journal is unchanged.',
    ));
  }
  return new Promise((resolve, reject) => {
    const img = createImage ? createImage() : new Image();
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const loadedSize = () => img.naturalWidth > 0 && img.naturalHeight > 0;
    // True when the size may proceed; rejects too-large otherwise.
    const sizeAllowed = () => {
      if (isImageSizeAllowed(img.naturalWidth, img.naturalHeight)) return true;
      done(reject, tooLargeError(img.naturalWidth, img.naturalHeight));
      return false;
    };
    const timer = setTimeout(() => {
      // A slow strict decode of a chart that already loaded (a
      // large chart) is display-proven; only nothing-loaded is
      // a failure.
      if (img.complete && loadedSize()) {
        if (sizeAllowed()) done(resolve, img);
      } else {
        done(reject, decodeError(new Error('timed out loading the original chart')));
      }
    }, timeoutMs);
    img.onload = () => {
      if (!loadedSize()) { done(reject, decodeError()); return; }
      if (!sizeAllowed()) return;
      if (typeof img.decode !== 'function') { done(resolve, img); return; }
      let decoding;
      try {
        decoding = img.decode();
      } catch {
        done(resolve, img); // display-proven; strict decode refused
        return;
      }
      Promise.resolve(decoding).then(
        () => { if (sizeAllowed()) done(resolve, img); },
        (e) => {
          // Display-proven fallback: the chart loaded with a
          // natural size, so it paints — export what displays.
          if (loadedSize()) {
            if (sizeAllowed()) done(resolve, img);
          } else {
            done(reject, decodeError(e));
          }
        },
      );
    };
    img.onerror = (e) => done(reject, decodeError(e instanceof Error ? e : undefined));
    try {
      img.src = url;
    } catch (e) {
      done(reject, decodeError(e));
    }
  });
}

function drawLine(ctx, ann, W, H, scale) {
  const y = (ann.y / 100) * H;
  const thickness = 2 * scale;
  // Same as the on-screen line: a wider white edge under the black core,
  // so the line stays visible on dark charts in the download too.
  const edge = 6 * scale;
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.65)';
  ctx.shadowBlur = 4 * scale;
  ctx.shadowOffsetY = 1 * scale;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, y - edge / 2, W, edge);
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, y - thickness / 2, W, thickness);
  ctx.restore();
}

function drawArrow(ctx, ann, W, H, scale) {
  const style = ARROW_STYLE[ann.type];
  if (!style) return;
  const w = 26 * scale;
  const h = (26 * 32 / 24) * scale;
  const k = w / 24; // viewBox units -> native px
  const cx = (ann.x / 100) * W;
  const top = style.dir === 'up' ? (ann.y / 100) * H : (ann.y / 100) * H - h;
  const left = cx - w / 2;
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.7)';
  ctx.shadowBlur = 3 * scale;
  ctx.shadowOffsetY = 1 * scale;
  ctx.beginPath();
  ARROW_POINTS[style.dir].forEach(([px, py], i) => {
    const x = left + px * k;
    const y = top + py * k;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.closePath();
  ctx.fillStyle = style.color;
  ctx.strokeStyle = 'rgba(0,0,0,0.5)';
  ctx.lineWidth = Math.max(1, k);
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

function wrapText(ctx, text, maxWidth) {
  const lines = [];
  const width = Math.max(1, maxWidth);
  // LOW 37: a single word wider than the box (a long tag/URL/number)
  // used to overflow and clip at the box edge. Break it by character
  // so every line fits, the way the textarea wraps on screen.
  const breakWord = (word) => {
    const parts = [];
    let part = '';
    for (const ch of word) {
      if (part && ctx.measureText(part + ch).width > width) {
        parts.push(part);
        part = ch;
      } else {
        part += ch;
      }
    }
    if (part) parts.push(part);
    return parts.length ? parts : [''];
  };
  for (const paragraph of String(text ?? '').split('\n')) {
    const words = paragraph.split(/\s+/).filter(Boolean);
    if (words.length === 0) { lines.push(''); continue; }
    let line = '';
    for (const word of words) {
      const chunks = ctx.measureText(word).width > width ? breakWord(word) : [word];
      for (const chunk of chunks) {
        const next = line ? `${line} ${chunk}` : chunk;
        if (ctx.measureText(next).width <= width) line = next;
        else { lines.push(line); line = chunk; }
      }
    }
    lines.push(line);
  }
  return lines;
}

function drawComment(ctx, ann, W, H, scale) {
  // LOW 37: a malformed (non-string) comment text used to crash the
  // whole export on .trim().
  const text = (typeof ann.text === 'string' ? ann.text : '').trim();
  // An empty comment carries no content — the box alone would be a black
  // rectangle with nothing in it, so it is left out of the export.
  if (!text) return;
  const x = (ann.x / 100) * W;
  const y = (ann.y / 100) * H;
  const fontSize = 13 * scale;
  const padding = 8 * scale;
  // Same corner radius as the comment box on screen (rounded-full in
  // this theme is 12px), so the download matches the chart.
  const radius = 12 * scale;
  const lineHeight = 13 * 1.5 * scale; // textarea inherits line-height 1.5
  const boxW = (clampBox(ann.w, 40, 4000) ?? 180) * scale;
  ctx.save();
  ctx.font = `700 ${fontSize}px Inter, sans-serif`;
  const textWidth = boxW - padding * 2;
  const lines = wrapText(ctx, text, textWidth);
  const contentH = lines.length * lineHeight;
  // On screen the box auto-grows up to 200px, then scrolls; a resized
  // box keeps its stored height instead.
  const storedH = clampBox(ann.h, 24, 4000);
  const boxH = storedH
    ? storedH * scale
    : Math.min(Math.max(contentH + padding * 2, 48 * scale), 200 * scale);
  ctx.beginPath();
  ctx.roundRect(x, y, boxW, boxH, radius);
  ctx.fillStyle = 'rgba(0,0,0,0.85)';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.4)';
  ctx.lineWidth = Math.max(1, scale);
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.textBaseline = 'top';
  // Clip the text to the box so a fixed-height box never overflows it,
  // the way the textarea's overflow does on screen.
  ctx.beginPath();
  ctx.rect(x + padding, y + padding, textWidth, boxH - padding * 2);
  ctx.clip();
  lines.forEach((line, i) => {
    ctx.fillText(line, x + padding, y + padding + i * lineHeight);
  });
  ctx.restore();
}

function drawTrendline(ctx, ann, W, H, scale) {
  const x1 = (ann.x1 / 100) * W;
  const y1 = (ann.y1 / 100) * H;
  const x2 = (ann.x2 / 100) * W;
  const y2 = (ann.y2 / 100) * H;
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.65)';
  ctx.shadowBlur = 3 * scale;
  ctx.shadowOffsetY = 1 * scale;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.strokeStyle = '#2962ff';
  ctx.lineWidth = 2.5 * scale;
  ctx.lineCap = 'round';
  ctx.stroke();
  ctx.restore();
}

function drawPencil(ctx, ann, W, H, scale) {
  const pts = (Array.isArray(ann.points) ? ann.points : [])
    .filter((pt) => Array.isArray(pt) && Number.isFinite(pt[0]) && Number.isFinite(pt[1]))
    .map(([px, py]) => [(clampPct(px) / 100) * W, (clampPct(py) / 100) * H]);
  if (pts.length === 0) return;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const trace = (width, color) => {
    ctx.beginPath();
    ctx.moveTo(pts[0][0], pts[0][1]);
    for (const [x, y] of pts.slice(1)) ctx.lineTo(x, y);
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.stroke();
  };
  if (pts.length === 1) {
    // A tap with no drag is a dot, not an empty stroke.
    ctx.beginPath();
    ctx.arc(pts[0][0], pts[0][1], 4 * scale, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(pts[0][0], pts[0][1], 2.25 * scale, 0, Math.PI * 2);
    ctx.fillStyle = '#000000';
    ctx.fill();
    ctx.restore();
    return;
  }
  // Same as the on-screen stroke: a wider white edge under a bold black core.
  trace(8 * scale, '#ffffff');
  trace(4.5 * scale, '#000000');
  ctx.restore();
}

// Draws one stored mark onto ctx. W/H are the canvas (native) size.
// The mark is sanitised first: a malformed entry (null, bad coords,
// non-string text) is skipped, never a crashed export (LOW 37).
export function drawAnnotation(ctx, rawAnn, W, H, scale) {
  const [ann] = sanitizeAnnotations([rawAnn]);
  if (!ann || !Number.isFinite(scale) || scale <= 0) return;
  if (ann.type === 'line') drawLine(ctx, ann, W, H, scale);
  else if (ann.type === 'trendline') drawTrendline(ctx, ann, W, H, scale);
  else if (ann.type === 'comment') drawComment(ctx, ann, W, H, scale);
  else if (ann.type === 'pencil') drawPencil(ctx, ann, W, H, scale);
  else drawArrow(ctx, ann, W, H, scale);
}

// Renders img (an <img> showing the ORIGINAL chart) plus annotations to a
// canvas at the image's native size and returns a lossless PNG Blob.
// displayedWidth is the on-screen picture width in px (picRect.width) —
// the scale that maps overlay px to native px.
export function exportChartPng(img, annotations, displayedWidth) {
  if (!img?.naturalWidth || !img?.naturalHeight) {
    return Promise.reject(decodeError(new Error('PNG export failed: image not decoded')));
  }
  // Round 18 A-H1: same cap as upload/import — a stored oversize
  // chart (preserved in backups, never rejected there) must not
  // allocate a native-size canvas that OOMs the renderer. The
  // original bytes stay untouched in storage/backup.
  if (!isImageSizeAllowed(img.naturalWidth, img.naturalHeight)) {
    return Promise.reject(tooLargeError(img.naturalWidth, img.naturalHeight));
  }
  const encodeError = (cause) => chartDownloadError(
    'encode',
    'Could not download the chart: the PNG could not be created from the chart (it may be too large for the available memory). The stored original is unchanged — please try again.',
    cause,
  );
  const canvas = document.createElement('canvas');
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.reject(encodeError(new Error('no 2d canvas context')));
  try {
    ctx.drawImage(img, 0, 0);
  } catch (e) {
    // The image loaded but its pixels cannot be drawn: that is
    // the decode stage failing, not the PNG encode.
    return Promise.reject(decodeError(e));
  }
  const scale = Number.isFinite(displayedWidth) && displayedWidth > 0
    ? img.naturalWidth / displayedWidth
    : 1;
  try {
    for (const ann of sanitizeAnnotations(annotations)) drawAnnotation(ctx, ann, canvas.width, canvas.height, scale);
  } catch (e) {
    return Promise.reject(encodeError(e));
  }
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(encodeError(new Error('canvas.toBlob returned null')))),
        'image/png',
      );
    } catch (e) {
      reject(encodeError(e));
    }
  });
}
