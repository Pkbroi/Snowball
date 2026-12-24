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
   survive only as embedded data:/blob: URLs (how notes images are
   stored) — never a remote or file: source. Links survive only as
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
          keep = /^\s*(data:image\/|blob:)/i.test(value);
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
 *  would fetch it. Embedded data:/blob: images (the app's own
 *  paste-a-picture flow) pass untouched. `Delta` is Quill's delta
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
