import { bytesToBase64, isImageSizeAllowed } from './backupParse.js';

/* Round 16: the rich-text sanitiser, extracted from TradeDetail so
   EVERY entry into a Quill editor goes through it — not just the
   read-only placeholder. Before this, the placeholder was sanitised
   (round 8) but the editor mounted the raw stored HTML: an imported
   backup carrying <img src="https://…"> phoned home the moment the
   day opened and the editor mounted, and onerror-style payloads
   reached Quill's DOM unfiltered.
   Allowlist, not denylist: only the tags/attributes Quill itself
   produces survive; everything else is unwrapped (its text kept)
   or, for active/media containers, removed outright. Images
   survive only as embedded data: URLs (how notes images are
   stored) — never a remote or file: source. Round 18 A-M15:
   blob: sources are dropped here too: a blob URL is session-
   scoped and dead after reload, so a stored blob: embed is a
   broken image whose original is already lost. The clipboard
   matcher still lets a live blob: paste into the editor, and
   the persist path inlines it to a data: URL before storage
   (inlineBlobImages below); the storage setters strip any
   blob: embed that reaches them as the last wall. Links survive only as
   https:/mailto:/# (round 16: plain http: dropped too — the shell
   navigation guard opens https only, so an http link was dead
   anyway). The packaged CSP (img-src data:/blob:) is the second
   wall behind this. */

const ALLOWED_TAGS = new Set([
  'p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'strike', 'sub', 'sup',
  'blockquote', 'pre', 'code', 'ol', 'ul', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'span', 'a', 'img',
]);
const REMOVE_TAGS = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'form', 'link', 'meta', 'base',
  'audio', 'video', 'source', 'track', 'picture', 'canvas', 'svg', 'math',
  'template', 'noscript', 'input', 'button', 'textarea', 'select', 'title',
]);

export const sanitizeRichTextHtml = (html) => {
  try {
    const doc = new DOMParser().parseFromString(String(html ?? ''), 'text/html');
    // Snapshot first: unwrapping/removing mutates the live tree.
    [...doc.body.querySelectorAll('*')].forEach((el) => {
      const tag = el.tagName.toLowerCase();
      if (REMOVE_TAGS.has(tag)) { el.remove(); return; }
      if (!ALLOWED_TAGS.has(tag)) {
        el.replaceWith(...el.childNodes); // unwrap: keep the text
        return;
      }
      [...el.attributes].forEach((attr) => {
        const name = attr.name.toLowerCase();
        const value = attr.value;
        let keep = false;
        if (name === 'class') {
          // Only Quill's own classes (alignment / indent / size).
          const tokens = value.split(/\s+/).filter((t) => /^ql-[a-z0-9-]+$/i.test(t));
          if (tokens.length) { el.setAttribute('class', tokens.join(' ')); keep = true; }
        } else if (tag === 'a' && name === 'href') {
          keep = /^\s*(https:|mailto:|#)/i.test(value);
        } else if (tag === 'a' && name === 'title') {
          keep = true;
        } else if (tag === 'img' && name === 'src') {
          keep = /^\s*data:image\//i.test(value); // A-M15: no blob: (dead after reload)
        } else if (tag === 'img' && (name === 'alt' || name === 'width' || name === 'height')) {
          keep = name === 'alt' || /^\d{1,5}$/.test(value.trim());
        } else if (tag === 'li' && name === 'data-list') {
          keep = /^(bullet|ordered|checked|unchecked)$/.test(value);
        } else if (tag === 'ol' && name === 'start') {
          keep = /^\d{1,6}$/.test(value.trim());
        }
        // srcset, style, on*, autoplay, file:/javascript:/http: URLs
        // and every other attribute never survive.
        if (!keep) el.removeAttribute(attr.name);
      });
      // An <img> whose source was stripped is a broken-image box (or
      // worse, a remote fetch in another renderer) — drop it.
      if (tag === 'img' && !el.getAttribute('src')) el.remove();
    });
    return doc.body.innerHTML;
  } catch {
    return '';
  }
};

/** Back-compat name (TradeDetail placeholder + round-8 spec). */
export const sanitizeNotesHtml = sanitizeRichTextHtml;

/** Quill clipboard matchers (round 16): pasting rich HTML from a web
 *  page must not embed a remote image or a non-https link into the
 *  notes — the stored HTML would carry it and every later open
 *  would fetch it. Embedded data: images pass untouched; a live
 *  blob: image (copied from inside the app) also passes INTO the
 *  editor, and the persist path inlines it to data: before
 *  storage (A-M15) — it must never be stored as blob:. `Delta`
 *  is Quill's delta
 *  constructor (Quill.import('delta')). */
export const richTextClipboardMatchers = (Delta) => [
  ['img', (node, delta) => {
    const src = node.getAttribute?.('src') || '';
    return /^\s*(data:image\/|blob:)/i.test(src) ? delta : new Delta();
  }],
  ['a', (node, delta) => {
    const href = node.getAttribute?.('href') || '';
    if (/^\s*(https:|mailto:|#)/i.test(href)) return delta;
    // Keep the text, drop the link format.
    const ops = (delta.ops || []).map((op) => {
      if (!op.attributes?.link) return op;
      const attributes = { ...op.attributes };
      delete attributes.link;
      return { ...op, attributes };
    });
    return new Delta(ops);
  }],
];

/** A-M15 last wall: remove <img> embeds whose src is a blob: URL.
 *  Cheap no-op unless the HTML mentions blob: (setters call this
 *  per keystroke). DOM parse when available, regex fallback. */
export const stripBlobImageEmbeds = (html) => {
  const str = String(html ?? '');
  if (!/blob:/i.test(str)) return str;
  try {
    const doc = new DOMParser().parseFromString(str, 'text/html');
    doc.body.querySelectorAll('img').forEach((img) => {
      if (/^\s*blob:/i.test(img.getAttribute('src') || '')) img.remove();
    });
    return doc.body.innerHTML;
  } catch {
    return str.replace(/<img\b[^>]*\bsrc\s*=\s*(?:"\s*blob:[^"]*"|'\s*blob:[^']*'|blob:[^\s>]+)[^>]*>/gi, '');
  }
};

/** A-M15: inline live blob: image embeds as data: URLs (exact
 *  original bytes, lossless) so a picture copied from inside the
 *  app survives reload instead of dying with its session blob
 *  URL. Unfetchable / non-image / over-cap embeds are dropped,
 *  never stored dead. No-op (same string) when no blob: present. */
export const inlineBlobImages = async (html) => {
  const str = String(html ?? '');
  if (!/blob:/i.test(str)) return str;
  let doc;
  try {
    doc = new DOMParser().parseFromString(str, 'text/html');
  } catch {
    return stripBlobImageEmbeds(str);
  }
  const imgs = [...doc.body.querySelectorAll('img')]
    .filter((img) => /^\s*blob:/i.test(img.getAttribute('src') || ''));
  for (const img of imgs) {
    const src = img.getAttribute('src').trim();
    try {
      const blob = await (await fetch(src)).blob();
      if (!blob.type.startsWith('image/') || blob.size === 0) throw new Error('not an image');
      if (typeof createImageBitmap === 'function') {
        const bitmap = await createImageBitmap(blob);
        const allowed = isImageSizeAllowed(bitmap.width, bitmap.height);
        bitmap.close?.();
        if (!allowed) throw new Error('image over size limit');
      }
      const bytes = new Uint8Array(await blob.arrayBuffer());
      img.setAttribute('src', `data:${blob.type};base64,${bytesToBase64(bytes)}`);
    } catch {
      img.remove();
    }
  }
  return doc.body.innerHTML;
};
