/**
 * backupParse — pure backup parsing/validation, shared by the main thread
 * and the image worker.
 *
 * importDatabase used to do all of this on the main thread: a synchronous
 * JSON.parse of the whole backup (100 MB of base64 freezes for seconds),
 * then the validation, normalisation and base64→Blob decode. That work
 * now runs in the image worker (see imageWorker.js `parseBackup` branch),
 * so importing a large backup no longer freezes the UI. The main thread
 * falls back to calling parseBackup directly when there is no worker
 * (jsdom, old browsers) or the worker call fails — one function, one
 * source of truth for the validation, so the bug-1 guarantees hold on
 * both paths: a corrupt backup throws BEFORE anything is wiped, with the
 * same error messages, and the caller never wipes on a failed import.
 *
 * Pure by design: no IndexedDB, no DOM, no module state. The caller
 * passes the current dataset, the registry and the default dataset id,
 * because the normalisation needs them and the worker cannot read the
 * main thread's module state.
 */

/* Round 22 C-M5: annotation caps. Sanitize capped pencil points
   and comment box size but not mark count or comment text — a
   crafted/damaged backup with 50k marks or a 5MB comment imported
   and then taxed every render, keystroke lookup and PNG export.
   Caps are generous for real charts (2,000 marks, 10,000 comment
   characters) and always warn when they cut (sanitizeAnnotations
   on load/persist, parseBackup on import) — never silent loss.
   Defined here (the pure module) so import and sanitize enforce
   exactly the same numbers. */
export const MAX_ANNOTATIONS = 2000;
export const MAX_COMMENT_TEXT = 10000;

/** Parse a data-URL into { mime, bytes }. Handles the legacy forms
 *  the old slice-based parser mangled: no ';base64' (percent-encoded
 *  SVG/text payloads), parameters before ';base64', and a missing
 *  mime. Throws on anything that is not a well-formed data URL. */
export function parseDataURL(dataURL) {
  const m = /^data:([^;,]*((?:;[^;,=]+(?:=[^;,]*)?)*)),([\s\S]*)$/.exec(String(dataURL));
  if (!m) throw new Error('not a data URL');
  const mime = (m[1] || 'text/plain').toLowerCase();
  const params = m[2] || '';
  const payload = m[3];
  let bytes;
  if (/(^|;)base64($|;)/i.test(params)) {
    bytes = base64ToBytesChunked(payload);
  } else {
    bytes = new TextEncoder().encode(decodeURIComponent(payload));
  }
  return { mime, bytes };
}

/** Base64 -> bytes in 32K-char chunks (round 15 M6): the old decode
 *  built one binary string the size of the whole image, then copied
 *  it byte by byte into a Uint8Array — two full-size buffers per
 *  chart on top of the data-URL string itself. Chunked atob into a
 *  preallocated array keeps one bytes buffer. Throws on bad base64,
 *  like atob. */
export function base64ToBytesChunked(b64) {
  const clean = /\s/.test(b64) ? b64.replace(/\s/g, '') : b64;
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const out = new Uint8Array(Math.max(0, Math.floor(clean.length * 3 / 4) - pad));
  const CHUNK = 32768; // multiple of 4: chunk boundaries stay aligned
  let written = 0;
  for (let i = 0; i < clean.length; i += CHUNK) {
    const binary = atob(clean.slice(i, i + CHUNK));
    for (let j = 0; j < binary.length; j++) out[written++] = binary.charCodeAt(j);
  }
  return written === out.length ? out : out.slice(0, written);
}

/** Bytes -> base64 in chunks (round 15 M6): export used to hold the
 *  Blob, its ArrayBuffer, a FileReader data-URL and the joined file
 *  string at once. This encodes from the ONE bytes buffer the caller
 *  already hashed. */
export function bytesToBase64(bytes) {
  const CHUNK = 32766; // multiple of 3: no padding mid-stream
  const parts = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK, bytes.length));
    const binary = String.fromCharCode(...slice);
    parts.push(btoa(binary));
  }
  return parts.join('');
}

/** Convert a data-URL string directly to a Blob, byte-for-byte. */
export function dataURLtoBlob(dataURL) {
  const { mime, bytes } = parseDataURL(dataURL);
  return new Blob([bytes], { type: mime });
}

/** Sniff the real image type from magic bytes (null = not an image
 *  this app can display). A declared MIME type proves nothing: a
 *  text/html payload or random bytes under an image key used to
 *  export/import cleanly and restore as a broken chart. */
export function sniffImageMime(bytes) {
  if (!bytes || bytes.length < 4) return null;
  const starts = (...sig) => sig.every((b, i) => bytes[i] === b);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return 'image/png';
  // JPEG SOI alone: some encoders' first segment marker is not
  // 0xff-prefixed in the third byte the old sniff demanded, yet
  // <img> displays them (2026-12-25 export-warning fix).
  if (starts(0xff, 0xd8)) return 'image/jpeg';
  if (starts(0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes.length >= 12
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  if (starts(0x42, 0x4d)) return 'image/bmp';
  if (starts(0x00, 0x00, 0x01, 0x00) || starts(0x00, 0x00, 0x02, 0x00)) return 'image/x-icon'; // ICO + CUR
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    // AVIF/HEIF brand family: encoders emit avci/avcs/miaf/mif2/
    // msf1 as well as avif/avis; the old two-brand sniff called
    // displayable AVIFs "not image data".
    if (['avif', 'avis', 'avci', 'avcs', 'miaf'].includes(brand)) return 'image/avif';
    if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'mif2', 'msf1'].includes(brand)) return 'image/heic';
  }
  // SVG is text: XML prolog / DOCTYPE / comments / processing
  // instructions, then an <svg root. The old 1KB head missed
  // SVGs with a long prolog/comment that <img> displays fine;
  // scan 64KB and require <svg as the first element (after
  // prolog constructs), so HTML with an inline <svg> later in
  // the body is still not an image.
  const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.slice(0, 65536));
  const stripped = head.replace(/^\uFEFF/, '').trimStart()
    .replace(/^(?:<\?xml[\s\S]*?\?>|<!DOCTYPE[^>]*>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|\s+)+/i, '');
  if (/^<svg[\s>]/i.test(stripped)) return 'image/svg+xml';
  return null;
}

/* Round 18 A-H1: ONE dimension/pixel cap for every intake path.
 * Upload/drop enforced 16384px / 100MP (exportChart) but import and
 * export decode-validation had no cap: a tiny-compressed
 * 20000x20000 PNG in a backup was fully decoded in batches on
 * import, stored, then decoded again on display/download — an OOM
 * waiting for a file. The constants live here (the pure module the
 * backup worker also runs); exportChart re-exports them so the
 * upload cap and the backup cap can never drift apart. */
export const MAX_IMAGE_DIMENSION = 16384;
export const MAX_IMAGE_PIXELS = 100_000_000;
export const isImageSizeAllowed = (width, height) =>
  Number.isFinite(width) && Number.isFinite(height)
  && width > 0 && height > 0
  && width <= MAX_IMAGE_DIMENSION && height <= MAX_IMAGE_DIMENSION
  && width * height <= MAX_IMAGE_PIXELS;

/** Read pixel dimensions from the image HEADER, without decoding.
 *  The cap must bite before createImageBitmap expands the pixels.
 *  Covers PNG/JPEG/GIF/WebP/BMP/ICO/SVG/AVIF(ispe); returns null
 *  when the header carries no readable size (caller then checks
 *  the decoded bitmap's size, still before storing anything). */
export function sniffImageDimensions(bytes, mime = sniffImageMime(bytes)) {
  if (!bytes || bytes.length < 10 || !mime) return null;
  const u16le = (o) => bytes[o] | (bytes[o + 1] << 8);
  const u16be = (o) => (bytes[o] << 8) | bytes[o + 1];
  const u32le = (o) => (bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16) | (bytes[o + 3] << 24)) >>> 0;
  const u32be = (o) => ((bytes[o] << 24) | (bytes[o + 1] << 16) | (bytes[o + 2] << 8) | bytes[o + 3]) >>> 0;
  const ok = (width, height) => (width > 0 && height > 0 ? { width, height } : null);
  try {
    if (mime === 'image/png' && bytes.length >= 24) return ok(u32be(16), u32be(20)); // IHDR
    if (mime === 'image/gif') return ok(u16le(6), u16le(8));
    if (mime === 'image/bmp' && bytes.length >= 26) {
      const dib = u32le(14);
      if (dib >= 40) return ok(Math.abs(u32le(18) | 0), Math.abs(u32le(22) | 0));
      return ok(u16le(18), u16le(20)); // BITMAPCOREHEADER
    }
    if (mime === 'image/x-icon') return ok(bytes[6] || 256, bytes[7] || 256);
    if (mime === 'image/jpeg') {
      // Walk segments to the first SOFn (start of frame).
      let o = 2;
      while (o + 9 < bytes.length) {
        if (bytes[o] !== 0xff) { o++; continue; }
        const marker = bytes[o + 1];
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return ok(u16be(o + 7), u16be(o + 5));
        }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { o += 2; continue; }
        const len = u16be(o + 2);
        if (len < 2) return null;
        o += 2 + len;
      }
      return null;
    }
    if (mime === 'image/webp' && bytes.length >= 30) {
      const fourcc = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
      if (fourcc === 'VP8X') {
        const w = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
        const h = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
        return ok(w, h);
      }
      if (fourcc === 'VP8L' && bytes[20] === 0x2f) {
        const bits = u32le(21);
        return ok(1 + (bits & 0x3fff), 1 + ((bits >> 14) & 0x3fff));
      }
      if (fourcc === 'VP8 ' && bytes.length >= 30) {
        return ok(u16le(26) & 0x3fff, u16le(28) & 0x3fff);
      }
      return null;
    }
    if (mime === 'image/avif') {
      // Find the ispe box (image spatial extents) in the head.
      const limit = Math.min(bytes.length - 12, 1048576);
      for (let o = 4; o < limit; o++) {
        if (bytes[o] === 0x69 && bytes[o + 1] === 0x73 && bytes[o + 2] === 0x70 && bytes[o + 3] === 0x65) {
          return ok(u32be(o + 8), u32be(o + 12)); // version/flags, then w/h
        }
      }
      return null;
    }
    if (mime === 'image/svg+xml') {
      const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.slice(0, 4096));
      const tag = /<svg\b[^>]*>/i.exec(head)?.[0] ?? '';
      const num = (name) => {
        const m = new RegExp(`\\b${name}\\s*=\\s*["']\\s*([0-9]*\\.?[0-9]+)(?:px)?\\s*["']`, 'i').exec(tag);
        return m ? Math.ceil(Number(m[1])) : null;
      };
      const w = num('width');
      const h = num('height');
      if (w && h) return ok(w, h);
      const vb = /viewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)\s*["']/i.exec(tag);
      if (vb) return ok(Math.ceil(Number(vb[1])), Math.ceil(Number(vb[2])));
      return null;
    }
  } catch { return null; }
  return null;
}

/** Canonicalise ANY legacy stored image shape to a Blob, byte-for-
 *  byte (round 10 urgent: a real journal export failed at 18/317 on
 *  a chart stored in a shape round 9 didn't recognise — neither
 *  Blob nor data: string). Plausible shapes from older builds /
 *  migrations / structured-clone quirks:
 *    Blob/File · ArrayBuffer/SharedArrayBuffer · any TypedArray or
 *    DataView · number[] · array-like {0..n,length} · data: URL ·
 *    bare base64 (standard or URL-safe, whitespace tolerated) ·
 *    raw SVG/XML text · blob: URL (fetched) · plain objects wrapping
 *    any of these under data/base64/bytes/buffer/content/value/src/
 *    url/image/blob/file, with optional type/mime/contentType hint
 *    (incl. Node Buffer JSON {type:'Buffer',data:[...]}).
 *  Returns a Blob, or null when no bytes can be extracted. Callers
 *  still decode-validate (validateImageBlob) — canonicalising is
 *  never a licence to skip validation or drop the image. */
const base64ToBytes = (str) => {
  const clean = String(str).replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!clean || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return null;
  const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
  try {
    return base64ToBytesChunked(padded);
  } catch { return null; }
};
const bytesFromValue = async (value, depth) => {
  if (value == null || depth > 4) return null;
  // Realm-agnostic Blob/ArrayBuffer detection: structured clone
  // (IndexedDB, worker) can hand back another realm's constructors,
  // where instanceof fails — plausibly the original stored shape.
  const tag = Object.prototype.toString.call(value);
  if (tag === '[object Blob]' || tag === '[object File]'
    || (typeof value.arrayBuffer === 'function' && typeof value.size === 'number'
      && typeof value.type === 'string' && typeof value.slice === 'function')) {
    return { bytes: new Uint8Array(await value.arrayBuffer()), mime: value.type || null };
  }
  if (tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]'
    || (typeof value.byteLength === 'number' && typeof value.slice === 'function'
      && !ArrayBuffer.isView(value))) {
    return { bytes: new Uint8Array(value), mime: null };
  }
  if (ArrayBuffer.isView(value)) {
    return { bytes: new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice(), mime: null };
  }
  if (typeof value === 'string') {
    const str = value.trim();
    if (str.startsWith('data:')) {
      try { const { mime, bytes } = parseDataURL(str); return { bytes, mime: mime.split(';')[0] }; } catch { return null; }
    }
    if (str.startsWith('blob:') && typeof fetch === 'function') {
      try {
        const blob = await (await fetch(str)).blob();
        return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: blob.type || null };
      } catch { return null; }
    }
    if (str.startsWith('<')) {
      return { bytes: new TextEncoder().encode(str), mime: 'image/svg+xml' };
    }
    const bytes = base64ToBytes(str);
    return bytes ? { bytes, mime: null } : null;
  }
  if (Array.isArray(value)) {
    if (value.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      return { bytes: Uint8Array.from(value), mime: null };
    }
    return null;
  }
  if (typeof value === 'object') {
    const mimeHint = [value.type, value.mime, value.mimeType, value.contentType]
      .find((t) => typeof t === 'string' && t.startsWith('image/')) ?? null;
    for (const field of ['data', 'base64', 'bytes', 'buffer', 'content', 'value', 'src', 'url', 'image', 'blob', 'file']) {
      if (value[field] != null && value[field] !== value) {
        const inner = await bytesFromValue(value[field], depth + 1);
        if (inner) return { bytes: inner.bytes, mime: inner.mime ?? mimeHint };
      }
    }
    // Array-like {0:.., 1:.., length:n} (serialised typed array).
    if (Number.isInteger(value.length) && value.length > 0 && value.length <= 268435456) {
      const bytes = new Uint8Array(value.length);
      for (let i = 0; i < value.length; i++) {
        const n = value[i];
        if (!Number.isInteger(n) || n < 0 || n > 255) return null;
        bytes[i] = n;
      }
      return { bytes, mime: mimeHint };
    }
  }
  return null;
};
export async function canonicaliseStoredImage(value) {
  if (value instanceof Blob) return value;
  // Cross-realm Blob: rebuild in this realm from its bytes below.
  const found = await bytesFromValue(value, 0);
  if (!found || found.bytes.length === 0) return null;
  const mime = sniffImageMime(found.bytes) ?? found.mime ?? 'image/png';
  return new Blob([found.bytes], { type: mime });
}

/** Canonicalise AND hand back the bytes (round 15 M6): export/import
 *  hash the bytes, so the old shape — canonicalise to a Blob, then
 *  blob.arrayBuffer() to get the bytes back — held two copies of
 *  every chart. Here a legacy shape decodes once into `bytes` and
 *  the Blob wraps that same buffer; a stored Blob is read once.
 *  Returns { blob, bytes, mime } or null. */
export async function canonicaliseStoredImageBytes(value) {
  if (value instanceof Blob) {
    if (value.size === 0) return null;
    const bytes = new Uint8Array(await value.arrayBuffer());
    return { blob: value, bytes, mime: value.type || null };
  }
  const found = await bytesFromValue(value, 0);
  if (!found || found.bytes.length === 0) return null;
  const mime = sniffImageMime(found.bytes) ?? found.mime ?? 'image/png';
  return { blob: new Blob([found.bytes], { type: mime }), bytes: found.bytes, mime };
}

/** Decode-validate an image Blob: magic bytes must say image, and
 *  where the platform can decode off-DOM (main thread + worker both
 *  have createImageBitmap in Chromium) the pixels must actually
 *  decode — a truncated PNG passes the sniff and fails here.
 *  Returns the sniffed mime; throws when the bytes are not a
 *  decodable image. SVG skips the bitmap decode (support varies;
 *  the sniff already proved an <svg root). */
export async function validateImageBlob(blob, knownBytes = null, decodeFn = null) {
  return (await validateImageBlobDetailed(blob, knownBytes, decodeFn)).mime;
}

/** Display-equivalent decode: an <img> element, exactly how the
 *  journal shows a chart. Chromium's <img> decoder tolerates
 *  damage createImageBitmap rejects — PNG missing IEND / bad
 *  IDAT CRC / truncated tail, JPEG missing EOI, truncated WebP
 *  (measured 2026-12-25) — so charts that display fine were
 *  exported as "unreadable" warnings. Resolves {width,height}
 *  or null (no DOM, load error, timeout). */
export function decodeImageViaImg(blob, timeoutMs = 3000) {
  if (typeof document === 'undefined' || typeof Image === 'undefined'
    || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function'
    // jsdom's Image never fires load/error for blob: URLs — the
    // fallback would just burn the whole timeout per chart.
    || (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent ?? ''))) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let url = null;
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (url) URL.revokeObjectURL(url);
      resolve(v);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    const img = new Image();
    img.onload = () => done(img.naturalWidth > 0
      ? { width: img.naturalWidth, height: img.naturalHeight } : null);
    img.onerror = () => done(null);
    try {
      url = URL.createObjectURL(blob);
      img.src = url;
    } catch { done(null); }
  });
}

/** Detailed form: { mime, viaDisplay }. viaDisplay=true means
 *  the strict bitmap decode failed but the display decoder
 *  (<img>) proved the chart readable — export records those in
 *  manifest.displayable so import (worker: no <img>) restores
 *  them byte-for-byte without a warning, instead of rejecting
 *  or re-warning about charts that display fine. */
export async function validateImageBlobDetailed(blob, knownBytes = null, decodeFn = null) {
  if (!blob || blob.size === 0) throw new Error('empty image');
  // Round 15 M6: sniff from a 1KB slice, not a full arrayBuffer copy
  // of every chart. Callers that already hold the bytes (hashing)
  // pass them in and pay nothing.
  // 64KB head: the SVG sniff scans a long prolog (above); every
  // other magic sits in the first bytes, so this costs nothing.
  const head = knownBytes
    ? knownBytes.subarray(0, 65536)
    : new Uint8Array(await blob.slice(0, 65536).arrayBuffer());
  // Sniff is truth when it fires; a declared image/* type is
  // only a fallback candidate for formats the sniff does not
  // know — the decode below (bitmap, then <img>) still has to
  // prove the bytes display before anything is accepted.
  const sniffedMime = sniffImageMime(head);
  const mime = sniffedMime
    ?? (typeof blob.type === 'string' && blob.type.startsWith('image/') ? blob.type.split(';')[0] : null);
  if (!mime) throw new Error('not image data');
  // Round 18 A-H1: dimension/pixel cap, same limits as upload.
  // Header dims first so an oversize image is refused BEFORE the
  // bitmap decode below expands it. The full bytes (when the
  // caller holds them) let the JPEG segment walk / AVIF ispe scan
  // see past the 1KB sniff slice.
  // Header dims only from a SNIFFED format: reading IHDR offsets
  // out of garbage bytes under a declared png type invented a
  // 1.8-billion-pixel image and mislabelled it oversize.
  const headerDims = sniffedMime ? sniffImageDimensions(knownBytes ?? head, mime) : null;
  if (headerDims && !isImageSizeAllowed(headerDims.width, headerDims.height)) {
    const err = new Error(`image is ${headerDims.width}x${headerDims.height}, over the ${MAX_IMAGE_DIMENSION}px / ${MAX_IMAGE_PIXELS / 1_000_000}MP limit`);
    err.code = 'IMAGE_TOO_LARGE';
    err.dimensions = headerDims;
    throw err;
  }
  // Round 15 M9 policy, explicit: HEIC/HEIF cannot be displayed by
  // the app's Chromium — reject by name instead of restoring a
  // broken chart (the bitmap decode below rejected it anyway, with
  // a vaguer message). SVG is accepted only inert: an SVG carrying
  // script / event handlers / javascript: links is active content,
  // not a chart picture, and must not ride a backup into the journal.
  if (mime === 'image/heic') throw new Error('HEIC image cannot be displayed');
  if (mime === 'image/svg+xml') {
    const text = knownBytes
      ? new TextDecoder().decode(knownBytes)
      : await blob.text();
    // Tag-scoped: the old whole-text regex also fired on the
    // words onload=/javascript: inside comments, metadata or
    // <text>, calling an inert displayable SVG unreadable.
    if (sniffedMime !== 'image/svg+xml'
      && !/^<svg[\s>]/i.test(text.replace(/^\uFEFF/, '').trimStart()
        .replace(/^(?:<\?xml[\s\S]*?\?>|<!DOCTYPE[^>]*>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|\s+)+/i, ''))) {
      throw new Error('not image data');
    }
    const tags = text.replace(/<!--[\s\S]*?-->/g, '').match(/<[^>]+>/g) ?? [];
    if (tags.some((t) => /^<script[\s>]/i.test(t)
      || /\son\w+\s*=/i.test(t)
      || /\b(?:href|xlink:href)\s*=\s*["']\s*javascript\s*:/i.test(t))) {
      throw new Error('SVG image contains active content');
    }
    return { mime, viaDisplay: false };
  }
  // Round 20 (A-M3): export passes a worker decodeFn so validation
  // bitmaps never expand on the main thread. decodeFn resolves
  // { ok, width, height }, or null when no worker is available —
  // then the main-thread decode below runs as before.
  const tooLarge = (width, height) => {
    const err = new Error(`image is ${width}x${height}, over the ${MAX_IMAGE_DIMENSION}px / ${MAX_IMAGE_PIXELS / 1_000_000}MP limit`);
    err.code = 'IMAGE_TOO_LARGE';
    err.dimensions = { width, height };
    return err;
  };
  let strictOk = false;
  let strictTried = false;
  if (decodeFn) {
    const decoded = await decodeFn(blob);
    if (decoded) {
      strictTried = true;
      if (decoded.ok) {
        if (decoded.width && !isImageSizeAllowed(decoded.width, decoded.height)) {
          throw tooLarge(decoded.width, decoded.height);
        }
        strictOk = true;
      }
      // !ok falls through to the display decode below: a worker
      // failure (strict bitmap, missing OffscreenCanvas, AVIF
      // worker gap) must not label a displayable chart unreadable.
    }
  }
  if (!strictOk && !strictTried && typeof createImageBitmap === 'function') {
    strictTried = true;
    let bitmap = null;
    try {
      bitmap = await createImageBitmap(blob);
    } catch { /* display decode below decides */ }
    if (bitmap) {
      // Header carried no readable size: the decoded bitmap is
      // the last chance to enforce the cap before storing.
      if (!isImageSizeAllowed(bitmap.width, bitmap.height)) {
        const dims = { width: bitmap.width, height: bitmap.height };
        bitmap.close?.();
        throw tooLarge(dims.width, dims.height);
      }
      bitmap.close?.();
      strictOk = true;
    }
  }
  if (strictOk) return { mime, viaDisplay: false };
  if (!strictTried) {
    // No decoder here (jsdom): sniff stands, as before — but a
    // merely DECLARED type with no sniff and no decode proof
    // is still not image data.
    if (!sniffedMime) throw new Error('not image data');
    return { mime, viaDisplay: false };
  }
  // Round 24 A-M7: size BEFORE the display decode. The 64KB head
  // can miss the size (JPEG SOF behind a large EXIF block, AVIF
  // ispe deep in the file); scan up to 1MB of header first so an
  // oversize damaged chart is refused from its header instead of
  // being fully expanded by <img> and only then measured. The
  // stall bound is the 3s img timeout above (was 10s per chart).
  if (!headerDims) {
    const ext = knownBytes ?? new Uint8Array(await blob.slice(0, 1048576).arrayBuffer().catch(() => new ArrayBuffer(0)));
    const extDims = sniffedMime ? sniffImageDimensions(ext, mime) : null;
    if (extDims && !isImageSizeAllowed(extDims.width, extDims.height)) {
      throw tooLarge(extDims.width, extDims.height);
    }
  }
  const shown = await decodeImageViaImg(blob);
  if (shown) {
    if (!isImageSizeAllowed(shown.width, shown.height)) throw tooLarge(shown.width, shown.height);
    return { mime, viaDisplay: true };
  }
  throw new Error('image cannot be decoded');
}

/** Short human label for a stored key in warning summaries:
 *  sb_ds_nifty-50_2026__img_week-custom-1788068596561_Monday
 *  -> img_week-custom-1788068596561_Monday. */
export const shortKeyLabel = (k) => {
  const s = String(k);
  const img = s.indexOf('__img_');
  if (img >= 0) return s.slice(img + 2);
  const parts = s.split('__');
  return parts.length > 1 ? parts.slice(1).join('__') : s;
};

/** Collapse per-chart warning paragraphs into one summary line
 *  per kind: "7 charts could not be read as images; their exact
 *  bytes were preserved (img_..._Monday, ... and 2 more)."
 *  The old dialog stacked a full paragraph per chart — a wall
 *  of text for what is one fact with a count (2026-12-25).
 *  Grouping key: the warning text with quoted keys and pixel
 *  dimensions blanked, so same-kind warnings merge. Warnings
 *  without a quoted key pass through unchanged. */
export function summariseWarnings(warnings) {
  const groups = new Map();
  const out = [];
  for (const w of warnings ?? []) {
    const keys = [...String(w).matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    if (keys.length !== 1) { out.push(w); continue; }
    const template = String(w)
      .replace(/"[^"]+"/, '"KEY"')
      .replace(/\b\d+x\d+\b/g, 'WxH');
    if (!groups.has(template)) {
      const entry = { template, keys: [], dims: [] };
      groups.set(template, entry);
      out.push(entry);
    }
    const g = groups.get(template);
    g.keys.push(keys[0]);
    const dim = /\b(\d+x\d+)\b/.exec(String(w))?.[1];
    if (dim) g.dims.push(dim);
  }
  return out.map((entry) => {
    if (typeof entry === 'string') return entry;
    const { template, keys, dims } = entry;
    if (keys.length === 1) {
      return template.replace('"KEY"', `"${keys[0]}"`).replace('WxH', dims[0] ?? 'WxH');
    }
    const labels = keys.map(shortKeyLabel);
    const shown = labels.slice(0, 5).join(', ');
    const more = labels.length > 5 ? `, and ${labels.length - 5} more` : '';
    // Rephrase the singular template into a counted summary:
    // drop the quoted-key clause, keep the consequence.
    const body = template
      .replace(/^The (chart|original of|image) stored under "KEY" /, '')
      .replace(/^The original of "KEY" /, '')
      .replace(/^Data stored under "KEY" /, '')
      .replace(/^Image data stored under "KEY" /, '')
      .replace('"KEY"', 'them')
      .replace('WxH', dims.length ? [...new Set(dims)].join(', ') : 'WxH')
      .replace(/\bthat one chart\b/g, 'those charts')
      .replace(/\bthat chart\b/g, 'those charts')
      .replace(/\bits exact bytes\b/g, 'their exact bytes')
      .replace(/\bits stored data\b/g, 'their stored data')
      .replace(/\bit may not\b/g, 'they may not')
      .replace(/\bwas preserved\b/g, 'were preserved')
      .replace(/\bwas backed up\b/g, 'were backed up');
    const noun = /chart|image/i.test(template) ? 'charts' : 'entries';
    return `${keys.length} ${noun} (${shown}${more}): ${body.charAt(0).toLowerCase()}${body.slice(1)}`;
  });
}

/** Shared key-shape predicates (round 9): ONE definition for export
 *  and import. They used to differ by a weekday suffix, so an orphan
 *  derived key with a non-weekday suffix was exported, manifested,
 *  then dropped on import — the backup could never restore, and
 *  export kept producing it. The id segment cannot contain '__'
 *  (validated on import), so an ann_/notes_ key whose week id
 *  contains '__thumb_' is never mistaken for a derived tier. */
export const isDerivedKey = (k) => typeof k === 'string'
  && (/^sb_ds_[^_]+(?:_[^_]+)*?__(thumb|med)_.+$/.test(k)
    // Round 11/23: event pictures have thumbnail + medium tiers
    // (sb_ev_<id>__thumb|med_<row>_<col>); derived, excluded/promoted
    // exactly like dataset tiers.
    || /^sb_ev_[^_]+(?:_[^_]+)*?__(thumb|med)_.+$/.test(k));
export const isImageKey = (k) => typeof k === 'string'
  && (/^sb_ds_[^_]+(?:_[^_]+)*?__img_.+$/.test(k)
    || /^sb_ev_[^_]+(?:_[^_]+)*?__img_.+$/.test(k));
/** Dataset/event ids must fit the key grammar above. */
export const isValidId = (id) => typeof id === 'string' && /^[^_\s]+(?:_[^_\s]+)*$/.test(id);

/** Round 13 HIGH3: the picture keys an event grid actually
 *  references, DERIVED from row/col ids — the same derivation
 *  getEventCellImage uses (sb_ev_<id>__img_<rowId>_<colId>). The
 *  old dangling check looked for a cell.key field current cells do
 *  not carry, so it was dead code: a missing picture exported and
 *  imported clean and restored broken, and orphan pictures (cell
 *  removed, Blob left) were carried forever. Shared by export and
 *  import so both mean the same thing by "referenced". */
export const eventPictureRefs = (entries) => {
  const refs = new Set();
  const malformed = [];
  for (const [k, v] of entries) {
    if (typeof k !== 'string' || !k.startsWith('sb_ev_') || k.includes('__img_') || k.includes('__thumb_') || k.includes('__med_')) continue;
    const eventId = k.slice('sb_ev_'.length);
    const rows = v && typeof v === 'object' && Array.isArray(v.rows) ? v.rows : [];
    for (const row of rows) {
      const cells = row && typeof row === 'object' && row.cells && typeof row.cells === 'object' ? row.cells : {};
      for (const [colId, cell] of Object.entries(cells)) {
        if (!cell || typeof cell !== 'object' || cell.t !== 'image' || cell.empty) continue;
        if (!row || row.id == null || colId === '') {
          malformed.push(typeof cell.key === 'string' ? cell.key : `${k} (image cell with no row/column id)`);
          continue;
        }
        refs.add(`sb_ev_${eventId}__img_${row.id}_${colId}`);
      }
    }
  }
  return { refs, malformed };
};

export const sha256HexOf = async (data) => {
  const buf = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
};


/** Round 15 M9: shape-validate the non-image entries a backup
 *  carries. Event grids / extra_weeks / week documents with
 *  wrong-type fields used to import clean, render as empty (the
 *  loaders' shape guards dropped the bad fields), and then LOSE the
 *  data permanently on the next edit, which rewrote the document
 *  from the guarded view. Reject before the wipe, naming the entry.
 *  Unknown extra fields are preserved (forward compatibility) —
 *  only known fields with the wrong type reject. */
/* Round 22 A-L2/A-L3: a stored event grid can carry damaged
   detail/empty shapes (detail:"…", empty:"yes", non-string
   notes/tags) that load-sanitize warns about and normalises —
   but a save-free export copied them verbatim into a backup
   this build's import then rejected: export of own data was
   not re-importable. Export normalises ONLY those known-shape
   fields on known cell types (behaviour-preserving: truthy
   empty stays empty, scalar notes/tags become their text),
   names every change through onWarn, and leaves unknown cell
   types and unknown fields byte-faithful. Stored data itself
   is untouched; export still never rejects a stored value. */
export function normalizeEventGridForExport(grid, onWarn = null) {
  if (!grid || typeof grid !== 'object' || !Array.isArray(grid.rows)) return grid;
  let changed = false;
  // Round 26 A4: a damaged column role (role: 123) used to ride
  // export/import forever, read positionally until the first
  // structural edit stamped that guess permanently. Normalise an
  // invalid role to the positional reading the app already uses
  // (first/last notes, middle chart — eventColumns.colRoleOf),
  // named through onWarn. Absent role (pre-role grids) and valid
  // roles pass through untouched.
  let cols = grid.cols;
  if (Array.isArray(grid.cols)) {
    cols = grid.cols.map((c, i) => {
      if (!c || typeof c !== 'object' || c.role == null || c.role === 'notes' || c.role === 'chart') return c;
      changed = true;
      const role = i === 0 || i === grid.cols.length - 1 ? 'notes' : 'chart';
      onWarn?.(`An event column had a damaged type (${JSON.stringify(c.role)}); it was kept as a ${role} column, matching how the app already treated it.`);
      return { ...c, role };
    });
  }
  const rows = grid.rows.map((row) => {
    if (!row || typeof row !== 'object' || !row.cells || typeof row.cells !== 'object') return row;
    let rowChanged = false;
    const cells = {};
    for (const [colId, cell] of Object.entries(row.cells)) {
      if (!cell || typeof cell !== 'object' || (cell.t !== 'text' && cell.t !== 'image')) {
        cells[colId] = cell; // unknown/future type: byte-faithful
        continue;
      }
      let next = cell;
      const patch = (fields) => { next = { ...next, ...fields }; rowChanged = true; changed = true; };
      if (cell.empty != null && typeof cell.empty !== 'boolean') {
        patch(cell.empty ? { empty: true } : {});
        if (!cell.empty) { const { empty: _e, ...rest } = next; next = rest; }
        onWarn?.(`An event cell had a damaged empty flag (${JSON.stringify(cell.empty)}); it was backed up as ${cell.empty ? 'empty' : 'not empty'}, matching how the app already treated it.`);
      }
      if (cell.detail != null) {
        if (typeof cell.detail !== 'object' || Array.isArray(cell.detail)) {
          const { detail: _d, ...rest } = next; next = rest; rowChanged = true; changed = true;
          onWarn?.('An event cell had damaged detail data that could not be read; it was left out of the backup (the cell and its picture were backed up normally).');
        } else {
          const detail = { ...cell.detail };
          let detailChanged = false;
          if (detail.notes != null && typeof detail.notes !== 'string') {
            if (typeof detail.notes === 'number' || typeof detail.notes === 'boolean') {
              detail.notes = String(detail.notes);
              onWarn?.('An event cell detail note was stored as a non-text value; it was backed up as its text.');
            } else {
              delete detail.notes;
              onWarn?.('An event cell detail note was damaged and could not be read; it was left out of the backup.');
            }
            detailChanged = true;
          }
          if (detail.tags != null) {
            if (!Array.isArray(detail.tags)) {
              delete detail.tags; detailChanged = true;
              onWarn?.('An event cell detail tag list was damaged and could not be read; it was left out of the backup.');
            } else if (detail.tags.some((t) => typeof t !== 'string')) {
              const kept = [];
              for (const t of detail.tags) {
                if (typeof t === 'string') kept.push(t);
                else if (typeof t === 'number' || typeof t === 'boolean') kept.push(String(t));
              }
              detail.tags = kept; detailChanged = true;
              onWarn?.('An event cell had damaged detail tags; readable tags were backed up as text and unreadable ones were left out.');
            }
          }
          if (detailChanged) patch({ detail });
        }
      }
      cells[colId] = next;
    }
    return rowChanged ? { ...row, cells } : row;
  });
  return changed ? { ...grid, ...(Array.isArray(grid.cols) ? { cols } : {}), rows } : grid;
}

/* Round 22 C-M5 (import half): cap mark count / comment text in
   a backup's annotation lists, warning per entry. Runs after
   checksum verification, so the file still verifies as written;
   the cut is named in the import warnings, never silent. */
export function capAnnotationList(list, key, warnings) {
  if (!Array.isArray(list)) return list;
  let out = list;
  if (list.length > MAX_ANNOTATIONS) {
    warnings.push(`The marks stored under "${key}" numbered ${list.length.toLocaleString()}, over the ${MAX_ANNOTATIONS.toLocaleString()}-mark limit, so only the first ${MAX_ANNOTATIONS.toLocaleString()} were restored. The rest could not be kept.`);
    out = list.slice(0, MAX_ANNOTATIONS);
  }
  let textCut = 0;
  out = out.map((mark) => {
    if (mark && typeof mark === 'object' && mark.type === 'comment'
      && typeof mark.text === 'string' && mark.text.length > MAX_COMMENT_TEXT) {
      textCut++;
      return { ...mark, text: mark.text.slice(0, MAX_COMMENT_TEXT) };
    }
    return mark;
  });
  if (textCut) {
    warnings.push(`${textCut} comment mark(s) stored under "${key}" were over the ${MAX_COMMENT_TEXT.toLocaleString()}-character limit and were shortened to fit. The rest of that text could not be kept.`);
  }
  return out;
}

export function validateBackupShapes(otherEntries) {
  const bad = (k, what) => {
    throw new Error(`Invalid backup: the entry stored under "${k}" is malformed (${what}). Nothing was changed.`);
  };
  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  for (const [k, v] of otherEntries) {
    // Event grid document: sb_ev_<id> (pictures are image entries).
    if (k.startsWith('sb_ev_') && !k.includes('__img_') && !k.includes('__thumb_') && !k.includes('__med_')) {
      if (!isObj(v)) bad(k, 'event grid is not an object');
      if (!Array.isArray(v.cols) || v.cols.length === 0) bad(k, 'event grid cols is not a non-empty list');
      if (!Array.isArray(v.rows) || v.rows.length === 0) bad(k, 'event grid rows is not a non-empty list');
      const colIds = new Set();
      for (const c of v.cols) {
        if (!isObj(c) || c.id == null || c.id === '') bad(k, 'event grid column has no id');
        if (colIds.has(String(c.id))) bad(k, 'event grid has duplicate column ids');
        colIds.add(String(c.id));
        if (c.w != null && !Number.isFinite(c.w)) bad(k, 'event grid column width is not a number');
        if (c.heading != null && typeof c.heading !== 'string') bad(k, 'event grid column heading is not text');
      }
      const rowIds = new Set();
      for (const r of v.rows) {
        if (!isObj(r) || r.id == null || r.id === '') bad(k, 'event grid row has no id');
        if (rowIds.has(String(r.id))) bad(k, 'event grid has duplicate row ids');
        rowIds.add(String(r.id));
        if (r.h != null && !Number.isFinite(r.h)) bad(k, 'event grid row height is not a number');
        if (r.cells != null && !isObj(r.cells)) bad(k, 'event grid row cells is not an object');
        for (const cell of Object.values(r.cells ?? {})) {
          if (!isObj(cell) || typeof cell.t !== 'string' || cell.t === '') bad(k, 'event grid cell has no type');
          // Round 22 A-M5: unknown/future cell types are accepted
          // and preserved byte-faithful (render-empty, like
          // sanitizeEventGrid) — rejecting them made the A-M17
          // preservation unreachable via backup and walled off
          // backups written by a newer build. Known types keep
          // strict known-field validation below.
          if (cell.t !== 'text' && cell.t !== 'image') continue;
          if (cell.t === 'text' && cell.v != null && typeof cell.v !== 'string') bad(k, 'event grid text cell is not text');
          if (cell.t === 'image' && cell.ann != null && !Array.isArray(cell.ann)) bad(k, 'event grid image marks are not a list');
          if (cell.empty != null && typeof cell.empty !== 'boolean') bad(k, 'event grid cell empty flag is not a boolean');
          if (cell.detail != null) {
            if (!isObj(cell.detail)) bad(k, 'event grid cell detail is not an object');
            if (cell.detail.notes != null && typeof cell.detail.notes !== 'string') bad(k, 'event grid cell detail notes are not text');
            if (cell.detail.tags != null && (!Array.isArray(cell.detail.tags) || cell.detail.tags.some((t) => typeof t !== 'string'))) bad(k, 'event grid cell detail tags are not a list of text');
          }
        }
      }
      continue;
    }
    const ds = /^sb_ds_[^_]+(?:_[^_]+)*?__(.+)$/.exec(k);
    if (!ds) continue;
    const rest = ds[1];
    if (rest === 'extra_weeks') {
      if (!Array.isArray(v)) bad(k, 'extra weeks is not a list');
      const ids = new Set();
      for (const w of v) {
        if (!isObj(w) || typeof w.id !== 'string' || w.id === '') bad(k, 'extra week has no id');
        if (ids.has(w.id)) bad(k, 'extra weeks has duplicate ids');
        ids.add(w.id);
        for (const f of ['weekStart', 'weekEnd', 'remarks']) {
          if (w[f] != null && typeof w[f] !== 'string') bad(k, `extra week ${f} is not text`);
        }
        if (w.days != null && !Array.isArray(w.days)) bad(k, 'extra week days is not a list');
      }
    } else if (rest === 'eval_params') {
      if (!Array.isArray(v)) bad(k, 'evaluation parameters is not a list');
      for (const param of v) {
        if (!isObj(param) || typeof param.id !== 'string' || param.id === '') bad(k, 'evaluation parameter has no id');
        if (param.points != null && !Number.isFinite(param.points)) bad(k, 'evaluation parameter points is not a number');
        for (const f of ['short', 'label']) {
          if (param[f] != null && typeof param[f] !== 'string') bad(k, `evaluation parameter ${f} is not text`);
        }
      }
    } else if (rest.startsWith('wk_')) {
      if (!isObj(v)) bad(k, 'week document is not an object');
      if (v.label != null && typeof v.label !== 'string' && !isObj(v.label)) bad(k, 'week label has the wrong type');
      if (isObj(v.label)) {
        for (const f of ['weekStart', 'weekEnd']) {
          if (v.label[f] != null && typeof v.label[f] !== 'string') bad(k, `week label ${f} is not text`);
        }
      }
      if (v.remarks != null && typeof v.remarks !== 'string') bad(k, 'week remarks is not text');
      if (v.days != null && !isObj(v.days)) bad(k, 'week days is not an object');
      for (const [day, d] of Object.entries(v.days ?? {})) {
        if (!isObj(d)) bad(k, `week day ${day} is not an object`);
        if (d.notes != null && typeof d.notes !== 'string') bad(k, `week day ${day} notes is not text`);
        if (d.tags != null && (!Array.isArray(d.tags) || d.tags.some((t) => typeof t !== 'string'))) bad(k, `week day ${day} tags is not a list of text`);
        if (d.date != null && typeof d.date !== 'string') bad(k, `week day ${day} date is not text`);
        if (d.meta != null && !isObj(d.meta)) bad(k, `week day ${day} image meta is not an object`);
        if (d.rules != null && !isObj(d.rules)) bad(k, `week day ${day} scores is not an object`);
      }
    } else if (rest.startsWith('ann_')) {
      if (!Array.isArray(v)) bad(k, 'annotations is not a list');
    } else if (/^(notes|rem|date)_/.test(rest)) {
      if (typeof v !== 'string') bad(k, 'text entry is not text');
    } else if (/^tags_/.test(rest)) {
      if (!Array.isArray(v) || v.some((t) => typeof t !== 'string')) bad(k, 'tags is not a list of text');
    } else if (/^(wlbl|meta|rules)_/.test(rest)) {
      if (!isObj(v) && typeof v !== 'string') bad(k, 'entry has the wrong type');
      if (rest.startsWith('meta_') || rest.startsWith('rules_')) {
        if (!isObj(v)) bad(k, 'entry is not an object');
      }
    }
  }
}

const dsPrefixFor = (id) => `sb_ds_${id}__`;

/* Round 21 A-M20: the legacy flat-key shapes a pre-datasets backup
   can carry. Anything else sb_* is unknown (future format / global)
   and must not be prefix-mangled into a ghost dataset key. */
const isKnownLegacyKey = (k) => /^sb_(wk|notes|rem|date|tags|meta|ann|rules|wlbl|img|thumb|med)_/.test(k)
  || k === 'sb_extra_weeks' || k === 'sb_eval_params';

/**
 * Parse a backup JSON string and validate + normalise it, decoding every
 * image to a Blob. Throws the same errors importDatabase used to throw,
 * before any wipe has happened. Returns the pieces the caller needs to
 * perform the import:
 *   otherEntries   — non-image [key, value] pairs, already normalised
 *   imageBlobs     — Map<key, Blob> for the image entries (thumbs excluded;
 *                    initStorage regenerates them from the full images)
 *   skippedEmptyImages — keys of 0-byte images skipped, not stored (L6)
 *   importTargetId — the dataset the backup targets (single-dataset /
 *                    legacy only; null for a whole-database backup)
 *   wipeAll        — true for a whole-database backup (wipe everything)
 *   wipePrefix     — the dataset prefix to wipe for a single-dataset /
 *                    legacy backup (null for a whole-database backup)
 */
export const parseBackup = async (
  jsonString,
  { currentDataset, datasets, defaultDatasetId, currentGroups = [], currentEvents = [], currentGroupsRaw = null, currentEventsRaw = null },
) => {
  let data;
  try {
    data = JSON.parse(jsonString);
  } catch {
    throw new Error('Invalid backup: could not parse JSON. File may be corrupted.');
  }
  if (!Array.isArray(data)) throw new Error('Invalid backup: expected a JSON array');

  // Validate pair shape before touching anything: a non-iterable element
  // (e.g. a bare number or null) would otherwise throw a raw TypeError
  // out of the filter/find/destructure calls below.
  for (const entry of data) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') {
      throw new Error('Invalid backup: expected a JSON array of [key, value] pairs.');
    }
  }

  // Validate before clearing — protect against importing a wrong/empty file.
  // An empty array must throw too: it used to pass this guard and take the
  // legacy path, wiping the current dataset and writing nothing.
  const sbKeys = data.filter(([k]) => typeof k === 'string' && String(k).startsWith('sb_'));
  if (sbKeys.length === 0) {
    throw new Error('Invalid backup: file contains no Snowball data (sb_ keys).');
  }

  // Duplicate keys: validation below reads the first occurrence but the
  // import writes entries in order, so a second (possibly malformed)
  // copy would win in IndexedDB. Dedupe by key, last wins, so what is
  // validated is what gets written.
  data = [...new Map(data.map(([k, v]) => [k, v])).entries()];

  // Three backup shapes, all restored losslessly (images are stored as
  // data-URLs and converted back to Blobs byte-for-byte — never re-encoded):
  //  1. Whole-database backup (current format): carries sb_datasets +
  //     sb_current_dataset plus every dataset's keys. Restores everything.
  //  2. Single-dataset backup (v4 marker ['sb_dataset', {id,index,year}]):
  //     restores into that dataset only, other datasets are untouched.
  //  3. Legacy flat backup (pre-datasets): keys without a dataset prefix
  //     are migrated into Nifty 50 / 2026, replacing the whole database
  //     exactly as the old whole-database backups did.
  const manifestEntry = data.find(([k]) => k === 'sb_backup_manifest');
  // A present-but-malformed manifest must fail, not silently disable
  // verification (round 5). v1 manifested images only; v2 (round 9)
  // manifests EVERY entry, so tampered/truncated metadata and notes
  // pictures are caught too. A manifest-less backup still imports
  // (old files must restore) but the caller warns — silently
  // accepting it hid exactly the corruption the manifest exists for.
  const manifestOk = (m) => m && typeof m === 'object'
    && ((m.v === 1 && m.images && typeof m.images === 'object' && !Array.isArray(m.images))
      || (m.v === 2 && m.images && typeof m.images === 'object' && !Array.isArray(m.images)
        && m.entries && typeof m.entries === 'object' && !Array.isArray(m.entries)));
  if (manifestEntry !== undefined && !manifestOk(manifestEntry[1])) {
    throw new Error('Invalid backup: the checksum manifest is malformed. Nothing was changed.');
  }
  const manifest = manifestEntry ? manifestEntry[1].images : null;
  const manifestEntries = manifestEntry?.[1]?.v === 2 ? manifestEntry[1].entries : null;
  // Preserved-unreadable (export fix 2026-12-25): export NEVER
  // rejects a stored chart for failing decode/sniff — its exact
  // bytes ride the backup, checksummed, and the manifest names it
  // here so import restores those bytes byte-for-byte instead of
  // rejecting the file. Only manifest-named entries get this
  // treatment; an unlisted corrupt image still rejects pre-wipe.
  const manifestList = (field) => {
    const v = manifestEntry?.[1]?.[field];
    if (v === undefined) return new Set();
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
      throw new Error('Invalid backup: the checksum manifest is malformed. Nothing was changed.');
    }
    return new Set(v);
  };
  const unreadableImages = manifestList('unreadable');
  const rawValueImages = manifestList('rawValues');
  const preservedNonImages = manifestList('preservedNonImages');
  const orphanImages = manifestList('orphanImages');
  const danglingEventPictures = manifestList('danglingEventPictures');
  const malformedEventPictures = manifestList('malformedEventPictures');
  // Round 18 A-H1: a stored chart over the dimension cap is
  // preserved exact in the backup (export never rejects a stored
  // value) and named here; import restores it byte-for-byte with a
  // warning, without decode-expanding it. An UNLISTED oversize
  // image rejects pre-wipe in the decode loop.
  const oversizeImages = manifestList('oversize');
  // Display-validated (2026-12-25): export proved these charts
  // display via <img> although the strict bitmap decode fails
  // (truncated tail / bad CRC / missing EOI-IEND). Import runs
  // in a worker with no <img>, so without this list it would
  // reject or re-warn about charts that display fine. Restore
  // byte-for-byte, no warning — same trust bound as unreadable
  // (image keys only, checksummed).
  const displayableImages = manifestList('displayable');
  // Round 18 A-H2: export names every chart whose original was
  // already missing and whose surviving thumb/medium tier was
  // promoted to the image entry: { imgKey: 'medium' | 'thumbnail' }.
  const promotedManifest = (() => {
    const v = manifestEntry?.[1]?.promoted;
    if (v === undefined) return {};
    if (!v || typeof v !== 'object' || Array.isArray(v)
      || Object.entries(v).some(([k, t]) => typeof k !== 'string' || (t !== 'medium' && t !== 'thumbnail'))) {
      throw new Error('Invalid backup: the checksum manifest is malformed. Nothing was changed.');
    }
    return v;
  })();
  // Round 21 A-M10: preserved-entry fidelity + manifest trust.
  // preservedTypes names each preserved non-image's exact shape
  // (Blob mime / typed-array / ArrayBuffer) so import restores it
  // instead of a bare Blob. Cross-checks: preserve-lists may only
  // name keys of the right kind — a crafted backup marking a
  // week-doc key preservedNonImages (shape-exempt) or a non-image
  // key unreadable (decode-exempt) is rejected pre-wipe.
  const preservedTypes = (() => {
    const v = manifestEntry?.[1]?.preservedTypes;
    if (v === undefined) return {};
    if (!v || typeof v !== 'object' || Array.isArray(v)
      || Object.entries(v).some(([k, t]) => typeof k !== 'string' || !t || typeof t !== 'object'
        || (t.blobType !== undefined && typeof t.blobType !== 'string')
        || (t.shape !== undefined && typeof t.shape !== 'string'))) {
      throw new Error('Invalid backup: the checksum manifest is malformed. Nothing was changed.');
    }
    return v;
  })();
  const nonJsonValues = manifestList('nonJsonValues');
  for (const k of [...unreadableImages, ...rawValueImages, ...oversizeImages, ...displayableImages, ...Object.keys(promotedManifest)]) {
    if (!isImageKey(k)) {
      throw new Error(`Invalid backup: the checksum manifest names "${k}" as a preserved image, but it is not an image entry. Nothing was changed.`);
    }
  }
  for (const k of preservedNonImages) {
    if (isImageKey(k)) {
      throw new Error(`Invalid backup: the checksum manifest names "${k}" as a preserved non-image, but it is an image entry. Nothing was changed.`);
    }
  }
  const warnings = [];
  if (!manifestEntry) {
    warnings.push('This backup has no checksum manifest, so its contents could not be verified. It was imported as-is.');
  }
  const marker = data.find(([k]) => k === 'sb_dataset');
  const hasRegistry = data.some(([k]) => k === 'sb_datasets');

  let normalised = [];
  const unknownKeys = []; // A-M20: dropped, warned, manifest-exempt
  const keptGlobalKeys = new Set(); // A-M19: globals kept from current DB, not from the file
  let wipeAll = false;
  let wipePrefix = null;
  // The target dataset of a single-dataset / legacy backup: only becomes
  // current once the backup has validated (see below) — a failed import
  // must not leave the module pointing at another dataset.
  let importTargetId = null;

  if (hasRegistry) {
    wipeAll = true;
    // Scan fix #2: the registry used to pass through unvalidated — a
    // non-array or empty sb_datasets, or a sb_current_dataset naming no
    // dataset, made initStorage throw on every launch after the import
    // (a permanent lockout: the old DB was already wiped). Validate
    // BEFORE anything is wiped.
    const registryEntry = data.find(([k]) => k === 'sb_datasets');
    const currentEntry = data.find(([k]) => k === 'sb_current_dataset');
    const registry = registryEntry?.[1];
    const isDatasetEntry = (d) => d && typeof d === 'object' && isValidId(d.id) && typeof d.index === 'string' && d.index.trim() !== '' && Number.isFinite(d.year);
    if (!Array.isArray(registry) || registry.length === 0 || !registry.every(isDatasetEntry)
      || new Set(registry.map((d) => d.id)).size !== registry.length) {
      throw new Error('Invalid backup: the dataset list (sb_datasets) is missing, empty, malformed, or has duplicate/invalid ids.');
    }
    // Registry cross-check (round 9): data keys naming a dataset the
    // registry does not list are ghost data — restored but invisible,
    // and legacy flat keys land in the default dataset, which must
    // therefore be registered. Both used to import silently.
    const registeredIds = new Set(registry.map((d) => d.id));
    let usesLegacyDefault = false;
    for (const [k] of data) {
      if (typeof k !== 'string' || !k.startsWith('sb_')) continue;
      if (k.startsWith('sb_ds_')) {
        const id = k.slice(6).split('__')[0];
        if (!registeredIds.has(id)) {
          throw new Error(`Invalid backup: it contains data for dataset "${id}", which is not in the dataset list. Nothing was changed.`);
        }
      } else if (!['sb_datasets', 'sb_current_dataset', 'sb_groups', 'sb_events', 'sb_dataset', 'sb_backup_manifest'].includes(k)
        && !k.startsWith('sb_ev_')) {
        usesLegacyDefault = true;
      }
    }
    if (usesLegacyDefault && !registeredIds.has(defaultDatasetId)) {
      throw new Error('Invalid backup: it contains legacy data for the default dataset, which is not in the dataset list. Nothing was changed.');
    }
    if (currentEntry !== undefined) {
      const cur = currentEntry[1];
      if (typeof cur !== 'string' || !registry.some((d) => d.id === cur)) {
        throw new Error('Invalid backup: the current dataset (sb_current_dataset) does not name a dataset in the list.');
      }
    }
    for (const [k, v] of data) {
      if (k === 'sb_dataset' || k === 'sb_backup_manifest' || typeof k !== 'string' || !k.startsWith('sb_')) continue;
      if (k === 'sb_datasets' || k === 'sb_current_dataset' || k === 'sb_groups' || k === 'sb_events' || k.startsWith('sb_ds_') || k.startsWith('sb_ev_')) {
        normalised.push([k, v]);
      } else if (isKnownLegacyKey(k)) {
        normalised.push([`${dsPrefixFor(defaultDatasetId)}${k.slice(3)}`, v]);
      } else {
        // Round 21 A-M20: an unknown sb_* key (future format) was
        // rewritten under the default dataset as a ghost key
        // nothing reads, carried in every later backup. Drop it
        // with a warning instead; manifest coverage exempts it.
        unknownKeys.push(k);
      }
    }
    // Round 18 A-M19: a whole-database backup MISSING a global
    // (sb_groups / sb_events / sb_current_dataset — old or
    // hand-made files; a v2 manifest listing them is caught by
    // the coverage check below) used to import "successfully"
    // while the wipe silently cleared the current groups/events
    // and reset the selection. Missing now means KEEP the current
    // value, named in a warning — never silently cleared. The
    // kept entries ride otherEntries so the wipe rewrites them.
    if (!data.some(([k]) => k === 'sb_groups')) {
      normalised.push(['sb_groups', Array.isArray(currentGroupsRaw) ? currentGroupsRaw : currentGroups]);
      keptGlobalKeys.add('sb_groups');
      warnings.push('This backup contained no groups list (sb_groups), so your current groups were kept instead of being cleared.');
    }
    if (!data.some(([k]) => k === 'sb_events')) {
      normalised.push(['sb_events', Array.isArray(currentEventsRaw) ? currentEventsRaw : currentEvents]);
      keptGlobalKeys.add('sb_events');
      warnings.push('This backup contained no events list (sb_events), so your current events were kept instead of being cleared.');
    }
    if (currentEntry === undefined) {
      const keep = registry.some((d) => d.id === currentDataset?.id) ? currentDataset.id : registry[0].id;
      normalised.push(['sb_current_dataset', keep]);
      keptGlobalKeys.add('sb_current_dataset');
      warnings.push('This backup did not name a current dataset (sb_current_dataset), so the journal opens on '
        + (keep === currentDataset?.id ? 'your current dataset.' : 'the first dataset in the backup.'));
    }
  } else {
    // Scan fix #2: a malformed dataset marker would register a broken
    // dataset; validate it the same way as the whole-DB registry above.
    if (marker !== undefined) {
      const m = marker[1];
      if (!m || typeof m !== 'object' || !isValidId(m.id) || typeof m.index !== 'string' || m.index.trim() === '' || !Number.isFinite(m.year)) {
        throw new Error('Invalid backup: the dataset marker (sb_dataset) is malformed.');
      }
    }
    const target = marker?.[1]?.id
      ? { id: marker[1].id, index: marker[1].index, year: marker[1].year }
      : currentDataset;
    const targetPrefix = dsPrefixFor(target.id);
    wipePrefix = targetPrefix;
    for (const [k, v] of data) {
      if (k === 'sb_dataset' || k === 'sb_backup_manifest' || typeof k !== 'string' || !k.startsWith('sb_')) continue;
      if (k.startsWith('sb_ds_')) {
        const entryDs = k.slice(6).split('__')[0];
        if (entryDs !== target.id) {
          throw new Error('Invalid backup: it mixes data from multiple index/year datasets.');
        }
        normalised.push([k, v]);
      } else if (k === 'sb_groups' || k === 'sb_events' || k.startsWith('sb_ev_')) {
        // Round 9: groups/events are global. A single-dataset backup
        // carrying them used to have them mangled under the dataset
        // prefix (sb_ds_<id>__groups), where nothing ever read them.
        normalised.push([k, v]);
      } else if (isKnownLegacyKey(k)) {
        normalised.push([`${targetPrefix}${k.slice(3)}`, v]); // legacy flat key
      } else {
        // Round 21 A-M20: sb_current_dataset / unknown sb_* in a
        // single-dataset backup were prefix-mangled into ghost
        // keys. The target dataset is selected below regardless;
        // unknown keys drop with a warning.
        unknownKeys.push(k);
      }
    }
    // Register the target dataset if it is new, and select it — after import
    // the app reloads into the restored dataset.
    if (!datasets.some((d) => d.id === target.id)) {
      normalised.push(['sb_datasets', [...datasets, target]]);
    }
    normalised.push(['sb_current_dataset', target.id]);
    importTargetId = target.id;
  }

  // Round 13 M4: dedupe AFTER normalisation, last wins, in file
  // order. Legacy flat keys and prefixed keys can normalise to the
  // same key (sb_extra_weeks + sb_ds_<id>__extra_weeks); duplicates
  // used to resolve by async completion order in the decode loop.
  normalised = [...new Map(normalised.map(([k, v]) => [k, v])).entries()];

  // Round 13 M3: a single-dataset backup carrying global groups /
  // events must MERGE with the current globals, never overwrite
  // them — restoring one year used to silently replace every group
  // and event created since the backup, and the orphan sweep then
  // deleted their grids/pictures. Union by id; the CURRENT entry
  // wins a conflict (it is newer than the backup), backup-only
  // entries are added, and a conflicting event's backup grid /
  // pictures are dropped so the current event is untouched.
  const preMergeValues = new Map(); // key -> backup value, for manifest hash checks
  const droppedKeys = new Set(unknownKeys); // intentionally dropped: manifest-exempt
  if (unknownKeys.length) {
    warnings.push(`${unknownKeys.length} entr${unknownKeys.length === 1 ? 'y' : 'ies'} in the backup ${unknownKeys.length === 1 ? 'was' : 'were'} not recognised and ${unknownKeys.length === 1 ? 'was' : 'were'} not imported: ${unknownKeys.join(', ')}`);
  }
  if (!wipeAll) {
    const mergeRegistry = (key, current) => {
      const entry = normalised.find(([k]) => k === key);
      if (!entry || !Array.isArray(entry[1])) return;
      const currentIds = new Set(current.map((x) => x.id));
      const added = entry[1].filter((x) => x && typeof x === 'object' && !currentIds.has(x.id));
      const conflicts = entry[1].filter((x) => x && typeof x === 'object' && currentIds.has(x.id));
      preMergeValues.set(key, entry[1]);
      entry[1] = [...current, ...added];
      if (added.length || conflicts.length) {
        warnings.push(`This single-dataset backup also contained ${key === 'sb_groups' ? 'groups' : 'events'}: ${added.length} added, ${conflicts.length} already present and kept as-is (your current ${key === 'sb_groups' ? 'groups' : 'events'} were not overwritten).`);
      }
    };
    mergeRegistry('sb_groups', currentGroups);
    mergeRegistry('sb_events', currentEvents);
    // Conflicting events: drop the backup's grid/pictures for ids
    // that already exist currently (current event wins whole).
    const currentEventIds = new Set(currentEvents.map((x) => x.id));
    if (currentEventIds.size) {
      normalised = normalised.filter(([k]) => {
        if (!k.startsWith('sb_ev_')) return true;
        const rest = k.slice('sb_ev_'.length);
        const imgAt = rest.search(/__(img|thumb|med)_/);
        const id = imgAt === -1 ? rest : rest.slice(0, imgAt);
        if (!currentEventIds.has(id)) return true;
        droppedKeys.add(k);
        return false;
      });
    }
  }

  // Groups/events validation (round 9): these global registries used
  // to pass through unvalidated — a malformed entry was filtered out
  // at load, then the orphan sweep deleted its grid and pictures.
  // Reject before the wipe instead. Event data keys must name a
  // registered event when a registry is present.
  const groupsEntry = normalised.find(([k]) => k === 'sb_groups');
  if (groupsEntry !== undefined && !keptGlobalKeys.has('sb_groups')) {
    const g = groupsEntry[1];
    const ok = Array.isArray(g) && g.every((x) => x && typeof x === 'object'
      && isValidId(x.id) && typeof x.name === 'string' && x.name !== ''
      && typeof x.query === 'string' && x.query !== '')
      && new Set(g.map((x) => x.id)).size === g.length;
    if (!ok) throw new Error('Invalid backup: the groups list (sb_groups) is malformed. Nothing was changed.');
  }
  const eventsEntry = normalised.find(([k]) => k === 'sb_events');
  let eventIds = keptGlobalKeys.has('sb_events') ? new Set(currentEvents.map((x) => x.id)) : null;
  if (eventsEntry !== undefined && !keptGlobalKeys.has('sb_events')) {
    const ev = eventsEntry[1];
    const ok = Array.isArray(ev) && ev.every((x) => x && typeof x === 'object'
      && isValidId(x.id) && typeof x.name === 'string' && x.name.trim() !== ''
      && typeof x.index === 'string' && x.index.trim() !== '')
      && new Set(ev.map((x) => x.id)).size === ev.length;
    if (!ok) throw new Error('Invalid backup: the events list (sb_events) is malformed. Nothing was changed.');
    eventIds = new Set(ev.map((x) => x.id));
    // Whole-database backups must be exact: unregistered event data
    // rejects (round 9). Single-dataset backups merge (M3 above), so
    // unregistered event data there is dropped with a warning below
    // instead of rejecting the whole restore.
    if (wipeAll) {
      for (const [k] of normalised) {
        if (!k.startsWith('sb_ev_')) continue;
        const rest = k.slice('sb_ev_'.length);
        const imgAt = rest.search(/__(img|thumb|med)_/);
        const id = imgAt === -1 ? rest : rest.slice(0, imgAt);
        if (!eventIds.has(id)) {
          throw new Error(`Invalid backup: it contains data for event "${id}", which is not in the events list. Nothing was changed.`);
        }
      }
    }
  }
  // Round 13 M3: orphan event data (no registered event — e.g. a
  // single-dataset backup with grids but no events list) is dropped
  // with a warning, never imported for the init sweep to delete
  // silently.
  {
    const registered = eventIds ?? new Set((wipeAll ? [] : currentEvents).map((x) => x.id));
    const orphans = normalised.filter(([k]) => {
      if (!k.startsWith('sb_ev_')) return false;
      const rest = k.slice('sb_ev_'.length);
      const imgAt = rest.search(/__(img|thumb|med)_/);
      const id = imgAt === -1 ? rest : rest.slice(0, imgAt);
      return !registered.has(id);
    });
    if (orphans.length) {
      for (const [k] of orphans) droppedKeys.add(k);
      normalised = normalised.filter(([k]) => !droppedKeys.has(k));
      warnings.push(`${orphans.length} event entr${orphans.length === 1 ? 'y' : 'ies'} in the backup belonged to no registered event and ${orphans.length === 1 ? 'was' : 'were'} not imported.`);
    }
  }

  // Split the backup into image entries and everything else, BEFORE
  // wiping. Derived tiers are dropped and regenerated — EXCEPT when
  // the original is missing: a thumb/med-only chart is the only copy
  // left, and dropping it silently lost the picture (round 9). The
  // best surviving tier (medium over thumb) is promoted to the image
  // entry and the caller warns. Key-shape classification is round 8
  // MED8, now via the shared predicates export also uses.
  const derivedByImgKey = new Map(); // imgKey -> { med?: [k,v], thumb?: [k,v] }
  for (const [k, v] of normalised) {
    if (!isDerivedKey(k)) continue;
    const tier = k.includes('__med_') ? 'med' : 'thumb';
    const imgKey = k.replace(/__(thumb|med)_/, '__img_');
    const slot = derivedByImgKey.get(imgKey) ?? {};
    slot[tier] = [k, v];
    derivedByImgKey.set(imgKey, slot);
  }
  const promotedKeys = new Set();
  const imageEntries = [];
  const otherEntries = [];
  for (const [k, v] of normalised) {
    if (isDerivedKey(k)) continue;
    if (isImageKey(k)) { imageEntries.push([k, v]); continue; }
    if (typeof v === 'string' && v.startsWith('data:image') && !preservedNonImages.has(k)) {
      throw new Error(`Invalid backup: image data is stored under "${k}", which is not an image entry — the file is corrupted. Nothing was changed.`);
    }
    otherEntries.push([k, v]);
  }
  validateBackupShapes(otherEntries.filter(([k]) => !preservedNonImages.has(k))); // M9; preserved raw entries exempt
  const presentImgKeys = new Set(imageEntries.map(([k]) => k));
  // Round 13 HIGH3: referenced pictures derived from row/col ids.
  const { refs: referencedPics, malformed: malformedPics } = eventPictureRefs(otherEntries);
  for (const [imgKey, slot] of derivedByImgKey) {
    if (imgKey.startsWith('sb_ev_') && !referencedPics.has(imgKey)) continue; // orphan tier
    if (presentImgKeys.has(imgKey)) continue; // original present: tiers regenerate
    const best = slot.med ?? slot.thumb;
    if (!best) continue;
    const [, v] = best;
    imageEntries.push([imgKey, v]); // canonicalised + validated in the decode loop
    promotedKeys.add(imgKey);
    warnings.push(`The original of ${imgKey} was missing, so its surviving ${slot.med ? 'medium' : 'thumbnail'} copy was restored instead.`);
  }
  // Image values are canonicalised (any legacy shape) and
  // decode-validated in the decode loop below, before any wipe.

  // Round 13 HIGH3: orphan event pictures (no grid cell references
  // them) are dropped with a warning instead of carried forever;
  // dangling references (derived from row/col ids — the old
  // cell.key check was dead code) reject before the wipe.
  {
    const orphanPics = imageEntries.filter(
      ([k]) => k.startsWith('sb_ev_') && !referencedPics.has(k) && !orphanImages.has(k));
    const keptOrphans = imageEntries.filter(([k]) => orphanImages.has(k));
    if (keptOrphans.length) {
      warnings.push(`${keptOrphans.length} event picture(s) referenced by no grid cell were preserved exactly as stored (${keptOrphans.map(([k]) => k).join(', ')}).`);
    }
    if (orphanPics.length) {
      for (const [k] of orphanPics) droppedKeys.add(k);
      for (let i = imageEntries.length - 1; i >= 0; i--) {
        if (droppedKeys.has(imageEntries[i][0])) imageEntries.splice(i, 1);
      }
      warnings.push(`${orphanPics.length} event picture(s) in the backup were referenced by no grid cell and were not imported.`);
    }
  }
  const presentAllImg = new Set(imageEntries.map(([k]) => k));
  const dangling = [...referencedPics].filter((k) => !presentAllImg.has(k));
  const unlistedDangling = dangling.filter((k) => !danglingEventPictures.has(k));
  const unlistedMalformed = malformedPics.filter((k) => !malformedEventPictures.has(k));
  if (unlistedMalformed.length || unlistedDangling.length) {
    const name = unlistedDangling[0] ?? unlistedMalformed[0];
    throw new Error(`Invalid backup: an event picture ("${name}") is referenced by its grid but missing from the file. Nothing was changed.`);
  }
  if (dangling.length || malformedPics.length) {
    warnings.push(`Event picture(s) referenced by a grid were already missing when this backup was made and could not be restored: ${[...dangling, ...malformedPics].join(', ')}. Everything else was restored.`);
  }

  normalised = null; // M6: entry strings now live only in imageEntries/otherEntries
  data = null;
  // Decode + decode-validate every image BEFORE wiping, and verify
  // checksums. The Blobs are held in memory and written after the
  // wipe, so each image is decoded exactly once.
  const imageBlobs = new Map();
  const skippedEmptyImages = [];
  let cryptoUnavailable = false;
  const verifyHash = async (k, expected, data) => {
    if (!expected) return;
    try {
      const hex = await sha256HexOf(data);
      if (hex !== expected) {
        throw new Error(`Invalid backup: the entry stored under "${k}" does not match its checksum — the backup file is corrupted. Nothing was changed.`);
      }
    } catch (err) {
      if (err.message?.includes('checksum')) throw err;
      cryptoUnavailable = true; // warned below, never silent
    }
  };
  // Round 15 M6: the parsed entry list still references every
  // data-URL string; release each one as its Blob lands so peak
  // memory is not (file string + parsed strings + decoded Blobs)
  // all at once. Batch 6 (was 8): each decode-validate holds a
  // full-size bitmap, so batch width is peak bitmap memory.
  for (let i = 0; i < imageEntries.length; i += 6) {
    await Promise.all(imageEntries.slice(i, i + 6).map(async (entry) => {
      const [k, v] = entry;
      entry[1] = null; // decoded below; the string copy can go
      // Round 10: accept every legacy stored shape (bare base64,
      // byte arrays, wrapped objects…), canonicalised byte-for-byte
      // and still decode-validated below. Round 15: bytes come back
      // with the Blob (one buffer, hashed directly).
      const canon = await canonicaliseStoredImageBytes(v).catch(() => null);
      if (rawValueImages.has(k)) {
        // Stored value had no extractable image bytes at export;
        // its exact JSON rode the backup — restore it as-is.
        if (!canon) throw new Error(`Invalid backup: the preserved entry stored under "${k}" is corrupted. Nothing was changed.`);
        await verifyHash(k, manifest?.[k], canon.bytes);
        if (manifestEntries) await verifyHash(k, manifestEntries[k], canon.bytes);
        let raw;
        try { raw = JSON.parse(new TextDecoder().decode(canon.bytes)); } catch {
          throw new Error(`Invalid backup: the preserved entry stored under "${k}" is corrupted. Nothing was changed.`);
        }
        if (raw && typeof raw === 'object' && '__sb_empty_blob_type' in raw) {
          imageBlobs.set(k, new Blob([], { type: raw.__sb_empty_blob_type || '' }));
        } else {
          otherEntries.push([k, raw]);
        }
        warnings.push(`The chart stored under "${k}" could not be read as an image; its stored data was preserved and restored exactly as it was.`);
        return;
      }
      if (!canon) {
        // 0-byte payloads keep the L6 skip-and-report behaviour.
        const empty = v === '' || (typeof v === 'string' && /^data:[^,]*,$/.test(v.trim()));
        if (empty) { skippedEmptyImages.push(k); return; }
        const badB64 = typeof v === 'string' && v.startsWith('data:');
        throw new Error(`Invalid backup: the image stored under "${k}" is corrupted (${badB64 ? 'bad base64 data' : 'not image data'}). Nothing was changed.`);
      }
      if (!canon.blob.type.startsWith('image/') && !unreadableImages.has(k) && !displayableImages.has(k)) {
        throw new Error(`Invalid backup: the image stored under "${k}" is corrupted (not image data). Nothing was changed.`);
      }
      const parsed = { mime: canon.blob.type, bytes: canon.bytes };
      if (parsed.bytes.length === 0) {
        skippedEmptyImages.push(k); // L6: skip, report, import the rest
        return;
      }
      let blob = canon.blob;
      let sniffed;
      if (oversizeImages.has(k)) {
        // Round 18 A-H1: manifest-named oversize chart — exact
        // bytes restored, never decode-expanded here. Display and
        // PNG download enforce the cap at render time instead.
        await verifyHash(k, manifest?.[k], parsed.bytes);
        if (manifestEntries) await verifyHash(k, manifestEntries[k], parsed.bytes);
        imageBlobs.set(k, blob);
        const dims = sniffImageDimensions(parsed.bytes);
        warnings.push(`The chart stored under "${k}" is ${dims ? `${dims.width}x${dims.height}` : 'larger than the display limit'}, over the ${MAX_IMAGE_DIMENSION}px / ${MAX_IMAGE_PIXELS / 1_000_000}MP limit; its exact bytes were preserved and restored (it may not display or download as PNG).`);
        return;
      }
      if (displayableImages.has(k)) {
        // Display-validated at export: exact bytes, no decode
        // gate, no warning (it displays; only the strict bitmap
        // decoder objected).
        await verifyHash(k, manifest?.[k], parsed.bytes);
        if (manifestEntries) await verifyHash(k, manifestEntries[k], parsed.bytes);
        if (promotedManifest[k]) {
          warnings.push(`The original of ${k} was already missing when this backup was made, so its surviving ${promotedManifest[k]} copy was restored instead — that chart is not at full original quality.`);
        }
        imageBlobs.set(k, blob);
        return;
      }
      if (unreadableImages.has(k)) {
        // Preserved unreadable chart: exact bytes, no decode gate.
        await verifyHash(k, manifest?.[k], parsed.bytes);
        if (manifestEntries) await verifyHash(k, manifestEntries[k], parsed.bytes);
        imageBlobs.set(k, blob);
        warnings.push(`The chart stored under "${k}" could not be read as an image; its exact bytes were preserved and restored (that one chart may not display).`);
        return;
      }
      try {
        sniffed = await validateImageBlob(blob, parsed.bytes);
      } catch (err) {
        // Round 18 A-H1: unlisted oversize rejects pre-wipe by
        // name/dimensions (header check — nothing was decoded).
        if (err?.code === 'IMAGE_TOO_LARGE') {
          throw new Error(`Invalid backup: the image stored under "${k}" is ${err.dimensions.width}x${err.dimensions.height}, over the ${MAX_IMAGE_DIMENSION}px / ${MAX_IMAGE_PIXELS / 1_000_000}MP limit applied to uploads. Nothing was changed.`);
        }
        const declaredImage = typeof v === 'string' && v.startsWith('data:image/');
        const reason = (sniffImageMime(parsed.bytes) || declaredImage) ? 'not a decodable image' : 'not image data';
        throw new Error(`Invalid backup: the image stored under "${k}" is corrupted (${reason}). Nothing was changed.`);
      }
      if (promotedManifest[k]) {
        warnings.push(`The original of ${k} was already missing when this backup was made, so its surviving ${promotedManifest[k]} copy was restored instead — that chart is not at full original quality.`);
      }
      // Bytes are truth: a mislabelled mime is corrected, not stored.
      if (sniffed !== parsed.mime) blob = new Blob([parsed.bytes], { type: sniffed });
      await verifyHash(k, manifest?.[k], parsed.bytes);
      if (manifestEntries) await verifyHash(k, manifestEntries[k], parsed.bytes);
      imageBlobs.set(k, blob);
    }));
    await new Promise((r) => setTimeout(r, 0));
  }

  // Manifest completeness: a listed image absent from the file means
  // truncation. Promoted tiers were never manifested by old exports,
  // so they warn (above) instead of failing coverage.
  if (manifest) {
    const absent = Object.keys(manifest).filter((k) => !presentAllImg.has(k) && !isDerivedKey(k) && !droppedKeys.has(k));
    const uncovered = [...presentAllImg].filter((k) => !manifest[k] && !promotedKeys.has(k));
    if (uncovered.length > 0) {
      throw new Error(`Invalid backup: ${uncovered.length} image(s) have no checksum in the manifest — the file is corrupted or tampered. Nothing was changed.`);
    }
    if (absent.length > 0) {
      throw new Error(`Invalid backup: ${absent.length} image(s) listed in the checksum manifest are missing from the file — it is truncated or corrupted. Nothing was changed.`);
    }
  }

  // Manifest v2: every non-image entry is checksummed too. Absent
  // listed entries = truncation; uncovered entries in a whole-DB
  // backup = tampering (single-dataset normalisation adds registry
  // entries the manifest never saw, so coverage is whole-DB only).
  if (manifestEntries) {
    const presentKeys = new Set([...otherEntries.map(([k]) => k).filter((k) => !keptGlobalKeys.has(k)), ...presentAllImg]);
    const absent = Object.keys(manifestEntries).filter((k) => !presentKeys.has(k) && !isDerivedKey(k) && !droppedKeys.has(k));
    if (absent.length > 0) {
      throw new Error(`Invalid backup: ${absent.length} entr${absent.length === 1 ? 'y' : 'ies'} listed in the checksum manifest are missing from the file — it is truncated or corrupted. Nothing was changed.`);
    }
    if (wipeAll) {
      const uncovered = [...presentKeys].filter((k) => !manifestEntries[k] && !promotedKeys.has(k));
      if (uncovered.length > 0) {
        throw new Error(`Invalid backup: ${uncovered.length} entr${uncovered.length === 1 ? 'y has' : 'ies have'} no checksum in the manifest — the file is corrupted or tampered. Nothing was changed.`);
      }
    }
    for (let i = 0; i < otherEntries.length; i += 16) {
      await Promise.all(otherEntries.slice(i, i + 16).map(async (entry) => {
        const [k, v] = entry;
        if (preservedNonImages.has(k) && typeof v === 'string' && v.startsWith('data:application/octet-stream;base64,')) {
          const bytes = base64ToBytesChunked(v.slice('data:application/octet-stream;base64,'.length));
          await verifyHash(k, manifestEntries[k], bytes);
          // A-M10: restore the exact shape export recorded.
          const shape = preservedTypes[k];
          const TYPED = { Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array, Float32Array, Float64Array, Uint8ClampedArray };
          if (shape?.shape === 'ArrayBuffer') entry[1] = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
          else if (shape?.shape && TYPED[shape.shape]) entry[1] = new TYPED[shape.shape](bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
          else entry[1] = new Blob([bytes], { type: shape?.blobType || '' });
          warnings.push(`Data stored under "${k}" was preserved and restored exactly as stored.`);
          return;
        }
        if (preservedNonImages.has(k) && !(typeof v === 'string' && v.startsWith('data:'))) {
          // A-M10: shape exemption is only for the preserved data
          // forms export writes; anything else claiming it is a
          // crafted bypass of shape validation.
          throw new Error(`Invalid backup: the preserved entry stored under "${k}" is not in preserved form. Nothing was changed.`);
        }
        if (nonJsonValues.has(k)) {
          warnings.push(`Data stored under "${k}" was backed up in text form and may not have restored exactly.`);
        }
        // Merged registries verify against the BACKUP's value.
        const original = preMergeValues.has(k) ? preMergeValues.get(k) : v;
        await verifyHash(k, manifestEntries[k], JSON.stringify(original ?? null));
      }));
    }
  }
  if (cryptoUnavailable) {
    warnings.push('Checksums could not be verified in this browser, so the backup was imported unverified.');
  }

  // Round 22 C-M5: cap crafted/damaged annotation lists at import
  // (ann_ entries + event image-cell marks), warning per entry.
  // After checksum verification above, so a backup still verifies
  // exactly as written; sanitizeAnnotations enforces the same caps
  // for anything already stored.
  for (const entry of otherEntries) {
    const [k, v] = entry;
    if (/^sb_ds_[^_]+(?:_[^_]+)*?__ann_/.test(k) && Array.isArray(v)) {
      entry[1] = capAnnotationList(v, k, warnings);
    } else if (k.startsWith('sb_ev_') && !k.includes('__img_') && !k.includes('__thumb_') && !k.includes('__med_')
      && v && typeof v === 'object' && Array.isArray(v.rows)) {
      let gridChanged = false;
      const rows = v.rows.map((row) => {
        if (!row || typeof row !== 'object' || !row.cells || typeof row.cells !== 'object') return row;
        let rowChanged = false;
        const cells = {};
        for (const [colId, cell] of Object.entries(row.cells)) {
          if (cell && typeof cell === 'object' && cell.t === 'image' && Array.isArray(cell.ann)) {
            const capped = capAnnotationList(cell.ann, k, warnings);
            if (capped !== cell.ann) { cells[colId] = { ...cell, ann: capped }; rowChanged = true; continue; }
          }
          cells[colId] = cell;
        }
        if (rowChanged) gridChanged = true;
        return rowChanged ? { ...row, cells } : row;
      });
      if (gridChanged) entry[1] = { ...v, rows };
    }
  }

  // Round 26 A2/A4/A7 (after checksum verification, like the caps
  // above, so the file verifies exactly as written): readable
  // legacy/crafted shapes are warn-and-keep or warn-and-normalise,
  // never a rejected restore — rejecting would lose the whole
  // backup over a label. Padded index/event names trim (a padded
  // index could never be renamed afterwards); duplicate
  // index+year pairs, fractional years, slug-variant index names
  // and duplicate event names keep every entry (ids/data intact)
  // and are named in the warnings. Kept-current globals and
  // preserved-exact entries are untouched.
  for (const entry of otherEntries) {
    const [k, v] = entry;
    if (preservedNonImages.has(k) || keptGlobalKeys.has(k)) continue;
    if (k.startsWith('sb_ev_') && !k.includes('__img_') && !k.includes('__thumb_') && !k.includes('__med_')
      && v && typeof v === 'object' && Array.isArray(v.rows)) {
      entry[1] = normalizeEventGridForExport(v, (m) => warnings.push(m)); // A4 role
    } else if (k === 'sb_datasets' && Array.isArray(v)) {
      const slug = (name) => String(name).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'index';
      let trimmed = false;
      const registry = v.map((d) => {
        if (!d || typeof d !== 'object' || typeof d.index !== 'string' || d.index === d.index.trim()) return d;
        trimmed = true;
        return { ...d, index: d.index.trim() };
      });
      if (trimmed) {
        entry[1] = registry;
        warnings.push('An index name in the backup had leading/trailing spaces; it was trimmed so the index can be renamed and its events follow it.');
      }
      const pairs = new Map();
      for (const d of registry) {
        if (!d || typeof d !== 'object') continue;
        const pair = `${d.index} ${d.year}`;
        if (pairs.has(pair)) {
          warnings.push(`The backup contains two journals for "${d.index} · ${d.year}" under different ids; both were restored and no data was dropped, but the year menu reaches only the first — All-years shows both.`);
        } else pairs.set(pair, d.id);
        if (Number.isFinite(d.year) && !Number.isInteger(d.year)) {
          warnings.push(`The journal "${d.index} · ${d.year}" in the backup has a fractional year; it was restored exactly as stored.`);
        }
      }
      const indexNames = [...new Set(registry.filter((d) => d && typeof d.index === 'string').map((d) => d.index))];
      for (let i = 0; i < indexNames.length; i++) {
        for (let j = i + 1; j < indexNames.length; j++) {
          if (indexNames[i].toLowerCase() === indexNames[j].toLowerCase()
            || slug(indexNames[i]) === slug(indexNames[j])) {
            warnings.push(`The backup contains two index names that read as the same index ("${indexNames[i]}" and "${indexNames[j]}"); both were restored exactly as stored, so their years stay under separate index rows.`);
          }
        }
      }
    } else if (k === 'sb_events' && Array.isArray(v)) {
      let trimmed = false;
      const events = v.map((e) => {
        if (!e || typeof e !== 'object') return e;
        const name = typeof e.name === 'string' ? e.name.trim() : e.name;
        const index = typeof e.index === 'string' ? e.index.trim() : e.index;
        if (name === e.name && index === e.index) return e;
        trimmed = true;
        return { ...e, name, index };
      });
      if (trimmed) {
        entry[1] = events;
        warnings.push('An event name or index in the backup had leading/trailing spaces; it was trimmed.');
      }
      const names = new Map();
      for (const e of events) {
        if (!e || typeof e.name !== 'string') continue;
        const key = e.name.toLowerCase();
        if (names.has(key)) {
          warnings.push(`The backup contains more than one event named "${names.get(key)}"; all were restored and no data was dropped, but the dropdown rows read the same — rename one to tell them apart.`);
        } else names.set(key, e.name);
      }
    }
  }

  return {
    otherEntries, imageBlobs, importTargetId, wipeAll, wipePrefix,
    skippedEmptyImages, warnings: summariseWarnings(warnings),
    keptGlobals: [...keptGlobalKeys],
    // Backup trust UX: what the preview/verify summary reports.
    // manifestVersion null = no manifest (old file, warned above);
    // checksumsVerified false only when a manifest exists but this
    // browser could not run SHA-256 (also warned above). A checksum
    // MISMATCH throws, so reaching here with a manifest means every
    // listed entry verified.
    manifestVersion: manifestEntry ? manifestEntry[1].v : null,
    checksumsVerified: Boolean(manifestEntry) && !cryptoUnavailable,
  };
};

/** Human summary of a parsed backup for the verify result and the
 *  import preview (counts shown BEFORE anything is wiped). Pure:
 *  reads only the parse result. For a whole-database backup the
 *  counts are exactly the file's contents. For a single-dataset
 *  backup, groups/events were merged with the current ones during
 *  parsing (round 13 M3), so those two counts are the post-import
 *  totals; the preview says so. Weeks = distinct weeks carrying
 *  data in the file (week documents, extra-week rows, or charts) —
 *  the static base weeks live in the app, not the backup. */
export function summariseParsedBackup(parsed, { knownDatasets = [] } = {}) {
  const other = parsed?.otherEntries ?? [];
  const images = parsed?.imageBlobs instanceof Map
    ? [...parsed.imageBlobs.keys()]
    : Object.keys(parsed?.imageBlobs ?? {});
  const entry = (key) => other.find(([k]) => k === key)?.[1];

  const registry = entry('sb_datasets');
  let datasets;
  if (Array.isArray(registry) && registry.length) {
    datasets = registry.map((d) => ({ id: d.id, label: `${d.index} · ${d.year}` }));
  } else if (parsed?.importTargetId) {
    const known = knownDatasets.find((d) => d.id === parsed.importTargetId);
    datasets = [{
      id: parsed.importTargetId,
      label: known ? `${known.index} · ${known.year}` : parsed.importTargetId,
    }];
  } else {
    datasets = [];
  }

  const weekKeys = new Set();
  for (const [k, v] of other) {
    const wk = /^sb_ds_(.+?)__wk_(.+)$/.exec(k);
    if (wk) { weekKeys.add(`${wk[1]}|${wk[2]}`); continue; }
    const extra = /^sb_ds_(.+?)__extra_weeks$/.exec(k);
    if (extra && Array.isArray(v)) {
      for (const w of v) if (w && typeof w.id === 'string') weekKeys.add(`${extra[1]}|${w.id}`);
    }
  }
  let charts = 0;
  let eventPictures = 0;
  for (const k of images) {
    if (k.startsWith('sb_ev_')) { eventPictures++; continue; }
    charts++;
    const img = /^sb_ds_(.+?)__img_(.+)_(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)$/.exec(k);
    if (img) weekKeys.add(`${img[1]}|${img[2]}`);
  }

  const groupsEntry = entry('sb_groups');
  const eventsEntry = entry('sb_events');
  const eventGridIds = new Set(
    other.filter(([k]) => k.startsWith('sb_ev_') && !isImageKey(k) && !isDerivedKey(k))
      .map(([k]) => k.slice('sb_ev_'.length)),
  );

  return {
    scope: parsed?.wipeAll ? 'whole' : 'single',
    datasets,
    datasetCount: datasets.length,
    weeks: weekKeys.size,
    charts,
    eventPictures,
    events: Array.isArray(eventsEntry) ? eventsEntry.length : eventGridIds.size,
    groups: Array.isArray(groupsEntry) ? groupsEntry.length : 0,
    warnings: parsed?.warnings ?? [],
    skippedEmptyImages: parsed?.skippedEmptyImages ?? [],
    manifestVersion: parsed?.manifestVersion ?? null,
    checksumsVerified: Boolean(parsed?.checksumsVerified),
    checksumStatus: parsed?.manifestVersion == null
      ? 'none'
      : (parsed.checksumsVerified ? 'verified' : 'unverified'),
  };
}
