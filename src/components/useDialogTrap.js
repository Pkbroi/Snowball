import { useEffect, useRef } from 'react';

// Round 12 a11y: modal focus trap + return. On mount, remember the
// element that opened the dialog and move focus inside (first
// focusable, unless something inside already took focus via
// autoFocus); Tab/Shift+Tab cycle within the dialog; on unmount,
// focus returns to the opener. Attach the returned ref to the
// dialog panel element.
const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';
// Visible = not display:none/visibility:hidden (the hidden file
// input in Settings must not become a trap stop). Computed style,
// not layout rects, so it also holds under jsdom.
const isVisible = (el) => {
  if (typeof el.checkVisibility === 'function') {
    return el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true });
  }
  const cs = getComputedStyle(el);
  return cs.display !== 'none' && cs.visibility !== 'hidden';
};

// Round 25 C-L14: nested traps — only the topmost (most recently
// mounted) trap handles Tab; the ones beneath stay quiet.
const trapStack = [];

export function useDialogTrap() {
  const ref = useRef(null);
  useEffect(() => {
    const panel = ref.current;
    if (!panel) return undefined;
    const opener = document.activeElement;
    trapStack.push(panel);
    if (!panel.contains(document.activeElement)) {
      // Round 27: a dialog may name its safe initial focus
      // (data-initial-focus) — the lightbox's first focusable is
      // Download, so Enter right after opening downloaded instead
      // of closing; it now lands on Close.
      (panel.querySelector('[data-initial-focus]') ?? panel.querySelector(FOCUSABLE))?.focus();
    }
    const onKey = (e) => {
      if (e.key !== 'Tab') return;
      if (trapStack[trapStack.length - 1] !== panel) return;
      const items = [...panel.querySelectorAll(FOCUSABLE)]
        .filter((el) => isVisible(el) || el === document.activeElement);
      if (items.length === 0) { e.preventDefault(); return; }
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault(); last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault(); first.focus();
      } else if (!panel.contains(document.activeElement)) {
        e.preventDefault(); first.focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      const i = trapStack.indexOf(panel);
      if (i >= 0) trapStack.splice(i, 1);
      document.removeEventListener('keydown', onKey, true);
      if (opener && typeof opener.focus === 'function' && document.contains(opener)) {
        opener.focus();
      }
    };
  }, []);
  return ref;
}

// Round 12: keyboard alternative for right-click menus — Shift+F10
// (and the dedicated ContextMenu key) opens the same menu at the
// focused element's corner. Returns true when it handled the key.
export function openMenuFromKeyboard(e, open) {
  if (e.key !== 'ContextMenu' && !(e.key === 'F10' && e.shiftKey)) return false;
  e.preventDefault();
  e.stopPropagation();
  const r = e.currentTarget.getBoundingClientRect();
  open({
    preventDefault() {}, stopPropagation() {},
    target: e.currentTarget,
    clientX: r.left + 8, clientY: r.bottom - 4,
  });
  return true;
}

/* Round 17 portal-menu / popover pattern (APG menu + dialog-popover).
   The header menus portal to <body>, so DOM order no longer matches
   visual order: Tab used to escape into the page behind, Escape did
   nothing, and focus never returned to the trigger. This hook owns
   the whole pattern for one open menu:
   - on open, focus moves to the current/first item;
   - ArrowUp/ArrowDown/Home/End move between items (never while
     typing in an input inside the popover, e.g. group rename);
   - Escape closes and returns focus to the trigger/opener;
   - Tab closes and lets the browser tab onward FROM the trigger
     (menu pattern), or cycles inside when `trap` is set (popover
     with a form, e.g. the groups menu's save-as-group fields);
   - closeAndReturn() is for item picks: focus returns to the
     trigger before any dialog the pick opens mounts, so that
     dialog's trap records the trigger as its opener.
   - a pointer press outside the menu AND its trigger closes it
     (2026-12-28: the Index/Groups backdrops sit BELOW the z-30
     header, so clicking anywhere in the header — another dropdown,
     Year, Settings, zoom — left the list open until a pick; the
     right-click menus each had their own copy of this or none).
     The press is never prevented or stopped: the clicked control
     still receives it (another dropdown opens, a drag/resize
     starts, a cell selects), and focus is not yanked back —
     mouse users clicked somewhere deliberate. Presses inside the
     menu (items, rename/save fields, its scrollbar) and on the
     trigger (whose click toggles) are ignored. Where a caller
     keeps a backdrop (Index/Groups/event), a press on the grid
     still lands on the backdrop and only closes, as before. */
const MENU_ITEMS = '[role="menuitem"]:not([disabled]), [data-menu-item]:not([disabled])';
const POPOVER_FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

export function useMenuPattern({ open, onClose, anchorRef, menuRef, trap = false, initial = 'first' }) {
  const openerRef = useRef(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const returnFocus = () => {
    const target = anchorRef?.current ?? openerRef.current;
    if (target && document.contains(target) && typeof target.focus === 'function') {
      target.focus();
    }
  };
  const closeAndReturn = () => {
    onCloseRef.current();
    returnFocus();
  };

  useEffect(() => {
    if (!open) return undefined;
    openerRef.current = anchorRef?.current ?? document.activeElement;
    // Focus after the portal paints (menu rect state may land a
    // frame after `open` flips).
    let raf = requestAnimationFrame(() => {
      const menu = menuRef.current;
      if (!menu || menu.contains(document.activeElement)) return;
      const items = [...menu.querySelectorAll(MENU_ITEMS)];
      const current = initial === 'current'
        ? items.find((el) => el.getAttribute('aria-current') === 'true')
        : null;
      (current ?? items[0] ?? menu.querySelector(POPOVER_FOCUSABLE))?.focus();
    });
    const onKey = (e) => {
      const menu = menuRef.current;
      if (!menu) return;
      if (e.key === 'Escape') {
        // A rename/save input inside the popover handles its own
        // Escape first (cancel rename); only close when it bubbles
        // unconsumed from elsewhere.
        if (e.defaultPrevented) return;
        if (e.target?.closest?.('[data-escape-self]')) return;
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        returnFocus();
        return;
      }
      if (e.key === 'Tab') {
        // An inline form inside the menu (index/event rename) cycles
        // Tab within itself and marks that with data-tab-self.
        if (e.target?.closest?.('[data-tab-self]')) return;
        if (trap) {
          const items = [...menu.querySelectorAll(POPOVER_FOCUSABLE)]
            .filter((el) => isVisible(el));
          if (!items.length) { e.preventDefault(); return; }
          const first = items[0];
          const last = items[items.length - 1];
          if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
          else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
          else if (!menu.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
        } else {
          // Menu pattern: Tab dismisses. Focus the trigger first
          // (synchronously) so the browser's default Tab continues
          // from the trigger's place in the header, not from the
          // portal at the end of <body>.
          onCloseRef.current();
          returnFocus();
        }
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      if (!menu.contains(document.activeElement)) return;
      const items = [...menu.querySelectorAll(MENU_ITEMS)]
        .filter((el) => isVisible(el));
      if (!items.length) return;
      e.preventDefault();
      const i = items.indexOf(document.activeElement);
      const next = e.key === 'Home' ? items[0]
        : e.key === 'End' ? items[items.length - 1]
        : items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length];
      next?.focus();
    };
    document.addEventListener('keydown', onKey, true);
    // Outside press closes (see header comment). Capture phase so
    // the close lands before the clicked control's own handlers —
    // opening another menu then leaves only that one open — while
    // leaving the event itself untouched for that control, for
    // drag/resize starts, and for a right-click that opens a fresh
    // context menu at the new spot (its contextmenu follows).
    const onPointerDown = (e) => {
      const t = e.target;
      if (menuRef.current?.contains(t)) return;
      if (anchorRef?.current?.contains(t)) return;
      onCloseRef.current();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, trap, initial]);

  return { closeAndReturn, returnFocus };
}
