import { useEffect, useRef } from 'react';

// Round 12 a11y: modal focus trap + return. On mount, remember the
// element that opened the dialog and move focus inside (first
// focusable, unless something inside already took focus via
// autoFocus); Tab/Shift+Tab cycle within the dialog; on unmount,
// focus returns to the opener. Attach the returned ref to the
// dialog panel element.
const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

export function useDialogTrap() {
  const ref = useRef(null);
  useEffect(() => {
    const panel = ref.current;
    if (!panel) return undefined;
    const opener = document.activeElement;
    if (!panel.contains(document.activeElement)) {
      panel.querySelector(FOCUSABLE)?.focus();
    }
    const onKey = (e) => {
      if (e.key !== 'Tab') return;
      const items = [...panel.querySelectorAll(FOCUSABLE)]
        .filter((el) => el.offsetParent !== null || el === document.activeElement);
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
