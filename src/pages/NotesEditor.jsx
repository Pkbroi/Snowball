import { useEffect, useRef } from 'react';
import ReactQuill, { Quill } from 'react-quill-new';
import 'react-quill-new/dist/quill.snow.css';
import { sanitizeRichTextHtml, richTextClipboardMatchers } from '../data/sanitizeHtml.js';

/* ─── Notes editor (lazy) ────────────────────────────────────────────────
   The Quill bundle (~200KB) is loaded only when the notes section is
   needed (perf step 8): TradeDetail lazy-imports this file when the
   section scrolls into view or the user clicks the placeholder. The
   editor below is the same ReactQuill instance as before — same value,
   same onChange, same toolbar-less config — plus the image resize
   handler, which needs Quill and therefore lives here too. ─────────── */

/* ─── Image Resize Handler ─────────────────────────────────────────────────
   Attaches MS-Word–style resize handles to images inside the Quill editor.
   Right-click (or click) an image → it is selected: a dotted outline with
   8 handles appears, plus a × button at the top-right corner that deletes
   the picture. Drag a handle to change the picture's width / height.
   No external deps.

   The overlay lives on the editor's CONTAINER (.ql-container), not inside
   the editor root (.ql-editor): Quill's own DOM reconciliation removes
   foreign nodes from the root, so an overlay appended there vanishes a
   moment after it appears. The container is outside Quill's blot tree
   and is position:relative, so the overlay stays put. ─────────────────── */
function ImageResizeHandler({ quillRef }) {
  useEffect(() => {
    let cleanup = () => {};
    let cancelled = false;
    let retryTimer = null;

    // Quill editor may not be mounted on first tick — retry a few times.
    // The retry chain is cancelled on unmount: it used to keep running
    // and attach document listeners to a later editor instance through
    // the shared quillRef, which that instance's unmount never removed.
    let attempts = 0;
    const tryAttach = () => {
      if (cancelled) return;
      attempts++;
      const quill = quillRef.current?.getEditor?.();
      const editorRoot = quill?.root;
      if (!editorRoot) {
        if (attempts < 20) retryTimer = setTimeout(tryAttach, 100);
        return;
      }
    // The overlay's parent: the editor container, outside Quill's blot tree.
    const container = editorRoot.parentNode;
    let overlay = null;
    let activeImg = null;
    let startX = 0, startY = 0, startW = 0, startH = 0;
    let currentHandle = null;
    let dragged = false;
    // Set on mouseup after a drag: the click that follows a drag lands on
    // the nearest common ancestor of the handle and the release point
    // (the container), which the document click handler would read as
    // "clicked outside" and use to dismiss the overlay. Skip that once.
    let justDragged = false;

    const HANDLE_SIZE = 10; // visual size; the hit box is 24px (invisible batch)
    const HANDLE_HIT = 24;

    const removeOverlay = () => {
      if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
      overlay = null;
      activeImg = null;
    };

    const makeHandle = (cursor, key) => {
      const h = document.createElement('div');
      h.dataset.handle = key;
      h.title = 'Drag to resize picture';
      // 24px transparent hit box centred on the same point; the
      // visible 10px handle rides centred inside it, unmoved.
      h.style.cssText = `
        position:absolute; width:${HANDLE_HIT}px; height:${HANDLE_HIT}px;
        cursor:${cursor}; z-index:9999; transform:translate(-50%,-50%);
      `;
      const visual = document.createElement('div');
      visual.setAttribute('aria-hidden', 'true');
      visual.style.cssText = `
        position:absolute; left:50%; top:50%;
        width:${HANDLE_SIZE}px; height:${HANDLE_SIZE}px;
        background:#ececec; border:1.5px solid #fff; border-radius:2px;
        box-shadow:0 1px 3px rgba(0,0,0,.5);
        transform:translate(-50%,-50%); pointer-events:none;
      `;
      h.appendChild(visual);
      return h;
    };

    const positionOverlay = (img) => {
      if (!overlay || !img) return;
      const rect = img.getBoundingClientRect();
      const contRect = container.getBoundingClientRect();
      // Both rects are viewport-relative, so no scroll offsets are needed —
      // but the picture moves when the page scrolls, so re-position on scroll.
      overlay.style.left   = `${rect.left - contRect.left}px`;
      overlay.style.top    = `${rect.top  - contRect.top}px`;
      overlay.style.width  = `${rect.width}px`;
      overlay.style.height = `${rect.height}px`;
    };

    const reposition = () => { if (overlay && activeImg) positionOverlay(activeImg); };

    // Delete the selected picture through Quill, so the change is saved
    // like any other edit (autosave picks it up).
    const deleteActiveImg = () => {
      if (!activeImg) return;
      const blot = Quill.find(activeImg);
      if (quill && blot) {
        quill.deleteText(quill.getIndex(blot), 1);
      } else {
        activeImg.remove();
      }
      removeOverlay();
    };

    const attachOverlay = (img) => {
      removeOverlay();
      activeImg = img;

      overlay = document.createElement('div');
      overlay.dataset.testid = 'notes-img-overlay';
      overlay.style.cssText = `
        position:absolute; box-sizing:border-box;
        border:2px dotted #ececec; pointer-events:none;
        z-index:9998;
      `;

      // 8 handles: corners + edge midpoints
      const handles = [
        { key:'nw', cursor:'nw-resize',  tx:0,    ty:0    },
        { key:'n',  cursor:'n-resize',   tx:0.5,  ty:0    },
        { key:'ne', cursor:'ne-resize',  tx:1,    ty:0    },
        { key:'e',  cursor:'e-resize',   tx:1,    ty:0.5  },
        { key:'se', cursor:'se-resize',  tx:1,    ty:1    },
        { key:'s',  cursor:'s-resize',   tx:0.5,  ty:1    },
        { key:'sw', cursor:'sw-resize',  tx:0,    ty:1    },
        { key:'w',  cursor:'w-resize',   tx:0,    ty:0.5  },
      ];

      handles.forEach(({ key, cursor, tx, ty }) => {
        const h = makeHandle(cursor, key);
        h.style.pointerEvents = 'all';
        h.style.left = `${tx * 100}%`;
        h.style.top  = `${ty * 100}%`;
        h.dataset.tx = tx;
        h.dataset.ty = ty;

        h.addEventListener('mousedown', (e) => {
          e.preventDefault();
          e.stopPropagation();
          currentHandle = { tx: parseFloat(h.dataset.tx), ty: parseFloat(h.dataset.ty) };
          dragged = false;
          startX = e.clientX;
          startY = e.clientY;
          startW = activeImg.offsetWidth  || activeImg.naturalWidth  || 200;
          startH = activeImg.offsetHeight || activeImg.naturalHeight || 150;
        });

        // Round 27: keyboard resize — the bottom-right handle is
        // the one Tab stop; Left/Right (or Up/Down) resize by
        // 10px (Shift = 1px), keeping proportions, persisted
        // through the same Quill path as a drag.
        if (key === 'se') {
          h.tabIndex = 0;
          h.setAttribute('role', 'button');
          h.setAttribute('aria-label', 'Resize picture — arrow keys resize, Shift for fine steps');
          h.title = 'Drag or use arrow keys to resize picture';
          h.dataset.testid = 'notes-img-resize-handle';
          h.addEventListener('keydown', (e) => {
            if (!activeImg || !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
            e.preventDefault();
            e.stopPropagation();
            const step = (e.shiftKey ? 1 : 10)
              * ((e.key === 'ArrowRight' || e.key === 'ArrowDown') ? 1 : -1);
            const curW = activeImg.offsetWidth || activeImg.naturalWidth || 200;
            const curH = activeImg.offsetHeight || activeImg.naturalHeight || 150;
            const ratio = curW / curH;
            const newW = Math.max(20, curW + step);
            const newH = Math.max(20, newW / ratio);
            activeImg.style.width = `${newW}px`;
            activeImg.style.height = `${newH}px`;
            positionOverlay(activeImg);
            if (overlay?._label) overlay._label.textContent = `${Math.round(newW)} × ${Math.round(newH)}`;
            persistSize();
          });
        }

        overlay.appendChild(h);
      });

      // × button at the top-right corner — deletes the picture.
      const delBtn = document.createElement('button');
      delBtn.className = 'sb-hit-24';
      delBtn.dataset.testid = 'notes-img-delete';
      delBtn.title = 'Delete this picture';
      delBtn.setAttribute('aria-label', 'Delete this picture');
      delBtn.style.cssText = `
        position:absolute; top:0; right:0; transform:translate(50%,-50%);
        width:20px; height:20px; border-radius:9999px;
        background:#000; color:#fff; border:1px solid #fff;
        display:flex; align-items:center; justify-content:center;
        cursor:pointer; pointer-events:all; z-index:10000;
        box-shadow:0 1px 4px rgba(0,0,0,.6); padding:0;
      `;
      delBtn.innerHTML = '<span aria-hidden="true" class="material-symbols-outlined" style="font-size:14px;line-height:1">close</span>';
      delBtn.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
      delBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); deleteActiveImg(); });
      overlay.appendChild(delBtn);

      // Size label
      const label = document.createElement('div');
      label.className = '_qir_label';
      label.style.cssText = `
        position:absolute; bottom:-22px; left:0; background:#000; color:#fff;
        font-size:10px; padding:1px 5px; border-radius:3px; white-space:nowrap;
        pointer-events:none; z-index:9999;
      `;
      overlay.appendChild(label);
      overlay._label = label;

      container.appendChild(overlay);

      positionOverlay(img);
      overlay._label.textContent = `${Math.round(img.offsetWidth)} × ${Math.round(img.offsetHeight)}`;
    };

    const onMouseMove = (e) => {
      if (!currentHandle || !activeImg) return;
      const dx = e.clientX - startX;
      const dy = e.clientY - startY;
      if (Math.abs(dx) + Math.abs(dy) > 2) dragged = true;

      const { tx, ty } = currentHandle;

      // Keep the picture's proportions while resizing: the size is saved
      // through Quill as width/height attributes, and the app's stylesheet
      // renders pictures at their natural aspect ratio for a given width
      // (height:auto), so a stretched picture would snap back to its
      // proportions on reload. Locking the ratio makes the drag and the
      // saved size agree exactly.
      const ratio = startW / startH;
      let newW = startW;
      let newH = startH;
      if (tx === 1) newW = startW + dx;
      if (tx === 0) newW = startW - dx;
      if (ty === 1) newH = startH + dy;
      if (ty === 0) newH = startH - dy;
      if (tx === 0.5) {
        // Top / bottom edge: height leads, width follows.
        newH = Math.max(20, newH);
        newW = newH * ratio;
        if (newW < 20) { newW = 20; newH = newW / ratio; }
      } else {
        // Corners and left / right edges: width leads, height follows.
        newW = Math.max(20, newW);
        newH = newW / ratio;
        if (newH < 20) { newH = 20; newW = newH * ratio; }
      }

      activeImg.style.width  = `${newW}px`;
      activeImg.style.height = `${newH}px`;

      positionOverlay(activeImg);
      if (overlay._label) {
        overlay._label.textContent = `${Math.round(newW)} × ${Math.round(newH)}`;
      }
    };

    // Persist the live size through Quill: a width/height set
    // directly on the img's style is not part of Quill's Delta, so
    // it is lost on reload — but the image blot stores width/height
    // as attributes, which Quill saves with the notes. Apply both,
    // then re-point at the live node in case the editor rebuilt it.
    const persistSize = () => {
      try {
        const blot = Quill.find(activeImg);
        if (quill && blot) {
          const index = quill.getIndex(blot);
          const w = `${Math.round(activeImg.offsetWidth)}`;
          const h = `${Math.round(activeImg.offsetHeight)}`;
          quill.formatText(index, 1, 'width', w);
          quill.formatText(index, 1, 'height', h);
          const leaf = quill.getLeaf(index);
          if (leaf && leaf[0] && leaf[0].domNode) {
            activeImg = leaf[0].domNode;
            positionOverlay(activeImg);
          }
        }
      } catch { /* keep the live size; saving stays best-effort */ }
    };

    const onMouseUp = () => {
      if (currentHandle && dragged && activeImg) {
        justDragged = true;
        persistSize();
      }
      currentHandle = null;
      dragged = false;
    };

    const onImgClick = (e) => {
      const img = e.target;
      if (img.tagName !== 'IMG') return;
      e.stopPropagation();
      attachOverlay(img);
    };

    // Right-click a picture: select it (same overlay) without the
    // browser's own context menu.
    const onImgContextMenu = (e) => {
      const img = e.target;
      if (!img || img.tagName !== 'IMG') return;
      e.preventDefault();
      e.stopPropagation();
      attachOverlay(img);
    };

    const onDocClick = (e) => {
      if (justDragged) { justDragged = false; return; }
      if (overlay && !overlay.contains(e.target) && e.target !== activeImg) {
        removeOverlay();
      }
    };

    editorRoot.addEventListener('click', onImgClick);
    editorRoot.addEventListener('contextmenu', onImgContextMenu);
    editorRoot.addEventListener('scroll', reposition);
    window.addEventListener('scroll', reposition, true);
    window.addEventListener('resize', reposition);
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
    document.addEventListener('click', onDocClick);

    cleanup = () => {
      editorRoot.removeEventListener('click', onImgClick);
      editorRoot.removeEventListener('contextmenu', onImgContextMenu);
      editorRoot.removeEventListener('scroll', reposition);
      window.removeEventListener('scroll', reposition, true);
      window.removeEventListener('resize', reposition);
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('click', onDocClick);
      removeOverlay();
    };
    }; // end tryAttach

    tryAttach();
    return () => { cancelled = true; if (retryTimer) clearTimeout(retryTimer); cleanup(); };
  }, [quillRef]);

  return null;
}
/* The notes editor itself (round 11: UNCONTROLLED — defaultValue,
   so typing no longer setStates the whole detail page per
   keystroke). Round 21 B-M9: ONE editor instance is reused across
   day steps (was: key-remount per day — full Quill teardown, Delta
   parse, image decode and resize-handler re-attach on every arrow
   step). TradeDetail passes `dayKey` + that day's notes derived
   synchronously (B-H1); on a day change the contents swap in place
   with the change echo suppressed, undo history cleared (undo must
   never resurrect the previous day's notes into this day), any
   image-resize overlay dropped, and the cursor parked at the end
   only if the editor had focus. `quillRef` is owned by TradeDetail
   (its drop handler and the section's paste fallback read it);
   `autoFocus` focuses the editor on mount when the user clicked
   the placeholder to open it, so the click that mounts the editor
   also puts the cursor inside. */
/* Module-level constant (round 16): react-quill deep-compares the
   modules prop and recreates the editor when it changes — a fresh
   object carrying matcher FUNCTIONS every render is never deep-equal,
   so the editor remounted per parent render and paste/typing broke. */
const NOTES_MODULES = {
  toolbar: false,
  clipboard: { matchers: richTextClipboardMatchers(Quill.import('delta')) },
};

export default function NotesEditor({ quillRef, value, onChange, autoFocus, dayKey }) {
  // B-M9 day swap. loadedDayRef starts at the mount day: mount
  // defaultValue already carries that day's notes (derived
  // synchronously in TradeDetail, B-H1), so only later dayKeys swap.
  const loadedDayRef = useRef(dayKey);
  const suppressEchoRef = useRef(false);
  const valueRef = useRef(value);
  valueRef.current = value;
  useEffect(() => {
    if (dayKey === loadedDayRef.current) return undefined;
    let cancelled = false;
    let timer = null;
    let attempts = 0;
    const swap = () => {
      if (cancelled) return;
      const quill = quillRef.current?.getEditor?.();
      if (!quill) {
        // Editor chunk still mounting: retry briefly; the mount
        // defaultValue may be the old day if the step raced it.
        if (++attempts < 20) timer = setTimeout(swap, 50);
        return;
      }
      const hadFocus = quill.root.contains(document.activeElement);
      suppressEchoRef.current = true;
      try {
        quill.clipboard.dangerouslyPasteHTML(sanitizeRichTextHtml(valueRef.current ?? ''));
      } finally {
        // text-change fires synchronously from the paste; clear on
        // the next tick so a deferred echo is suppressed too.
        setTimeout(() => { suppressEchoRef.current = false; }, 0);
      }
      quill.history?.clear?.();
      // A resize overlay anchored to the old day's picture is stale.
      quill.root.parentNode?.querySelector('[data-testid="notes-img-overlay"]')?.remove();
      loadedDayRef.current = dayKey;
      if (hadFocus) {
        quill.focus();
        quill.setSelection(quill.getLength(), 0);
      }
    };
    swap();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [dayKey, quillRef]);
  const handleChange = (content, delta, source, editor) => {
    // Round 27: suppress only the swap's own echo (Quill source
    // 'api' from dangerouslyPasteHTML). A user keystroke landing
    // inside the 0ms suppression window used to miss the save
    // path until the next keystroke; user-source changes always
    // save.
    if (suppressEchoRef.current && source !== 'user') return;
    onChange(content, delta, source, editor);
  };
  useEffect(() => {
    const attach = () => {
      const quill = quillRef.current?.getEditor?.();
      const root = quill?.root;
      if (root) root.setAttribute('data-testid', 'notes-editor');
      if (autoFocus && quill) {
        // Don't yank focus out of a field the user already moved to
        // (the 100ms retry used to steal the cursor mid-typing).
        const ae = document.activeElement;
        if (ae && ae !== document.body && !root.contains(ae) && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable)) return;
        quill.focus();
        quill.setSelection(quill.getLength(), 0);
      }
    };
    attach();
    const timer = setTimeout(attach, 100);
    return () => clearTimeout(timer);
    // Mount-only: the editor instance is created once, on first mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <>
      <ReactQuill
        ref={quillRef}
        theme="snow"
        defaultValue={sanitizeRichTextHtml(value)}
        onChange={handleChange}
        placeholder="Type notes here… Drag & drop or paste images anytime."
        className="flex-1 text-on-surface"
        modules={NOTES_MODULES}
      />
      <ImageResizeHandler quillRef={quillRef} />
    </>
  );
}
