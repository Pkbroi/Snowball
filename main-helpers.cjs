'use strict';
/* Round 16: pure Electron-shell decisions, split out of main.cjs so
   they are unit-testable without launching Electron (main was
   untested). main.cjs wires these to the real app/session/window. */

const MIN_WIDTH = 800;
const MIN_HEIGHT = 600;
const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 800;

/** Normalise a filesystem path for comparison (Windows drive paths in
 *  file URLs use forward slashes; NTFS/APFS are case-insensitive). */
function normPath(s, platform) {
  const t = String(s).replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'win32' || platform === 'darwin' ? t.toLowerCase() : t;
}

/** Is this URL the app itself? Dev: the Vite origin only. Packaged:
 *  exactly this install's dist/index.html (round 8 exact-path rule —
 *  any other local file, even one ending in dist/index.html, is not
 *  the app). Hash routes ride along: pathname is what is compared. */
function isAppUrl(url, { isDev, appIndexPath, platform = process.platform }) {
  try {
    const u = new URL(url);
    if (isDev) return u.origin === 'http://localhost:5173';
    if (u.protocol !== 'file:') return false;
    let p = decodeURIComponent(u.pathname);
    if (/^\/[a-zA-Z]:\//.test(p)) p = p.slice(1);
    return normPath(p, platform) === normPath(appIndexPath, platform);
  } catch { return false; }
}

/** External links: parsed URL, https only (round 16 — the old regex
 *  also let plain http through), and no embedded credentials (a
 *  https://trusted@evil/ link must not open looking trusted).
 *  Returns the normalised URL to open, or null to drop it. mailto:,
 *  file:, javascript:, data: etc. all return null. */
function externalHttpsUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    if (!u.hostname) return null;
    return u.href;
  } catch { return null; }
}

/** Application menu (round 16): edit roles only, so the default
 *  menu's accelerators (Ctrl+R reload, Ctrl+=/-/0 page zoom,
 *  Ctrl+Shift+I devtools, F11 fullscreen…) no longer fight the
 *  app's own Ctrl+=/-/Ctrl+wheel grid zoom or reload the journal
 *  out from under an edit. Edit roles keep cut/copy/paste/undo/
 *  select-all working in inputs and the Quill editors. Dev builds
 *  keep a View menu for reload/devtools; packaged builds do not. */
function menuTemplate(isDev) {
  const template = [{
    label: 'Edit',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { role: 'selectAll' },
    ],
  }];
  if (isDev) {
    template.push({
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
      ],
    });
  }
  return template;
}

/** Packaged-build shortcut guard (defence in depth behind the edit-
 *  only menu): reload/devtools chords do nothing. The app's own
 *  Ctrl+= / Ctrl+- / Ctrl+N are deliberately NOT blocked — they are
 *  handled by the renderer. `input` is Electron's before-input-event
 *  payload shape. */
function isBlockedShortcut(input, isDev) {
  if (isDev || !input || input.type !== 'keyDown') return false;
  const key = String(input.key || '').toLowerCase();
  const mod = !!(input.control || input.meta);
  if (key === 'f5' || key === 'f12') return true;
  if (mod && key === 'r') return true;
  if (mod && input.shift && (key === 'i' || key === 'j' || key === 'c')) return true;
  return false;
}

/** Validate/clamp a persisted window state against the current
 *  displays. A state saved on a since-unplugged monitor, a corrupt
 *  file, or absurd numbers all fall back to a sane default centred
 *  on the first display. Returns {x,y,width,height,maximized}. */
function resolveWindowState(saved, displays) {
  const areas = (Array.isArray(displays) ? displays : [])
    .map((d) => d?.workArea)
    .filter((a) => a && a.width > 0 && a.height > 0);
  const fallbackArea = areas[0] || { x: 0, y: 0, width: 1920, height: 1080 };
  const clampSize = (w, h, area) => ({
    width: Math.min(Math.max(Math.round(w) || DEFAULT_WIDTH, MIN_WIDTH), Math.max(area.width, MIN_WIDTH)),
    height: Math.min(Math.max(Math.round(h) || DEFAULT_HEIGHT, MIN_HEIGHT), Math.max(area.height, MIN_HEIGHT)),
  });
  if (!saved || typeof saved !== 'object') {
    const { width, height } = clampSize(DEFAULT_WIDTH, DEFAULT_HEIGHT, fallbackArea);
    return {
      x: Math.round(fallbackArea.x + (fallbackArea.width - width) / 2),
      y: Math.round(fallbackArea.y + (fallbackArea.height - height) / 2),
      width, height, maximized: false,
    };
  }
  // Pick the display the saved window mostly sat on (largest overlap);
  // no overlap anywhere means that monitor is gone — use the first.
  const sx = Number(saved.x); const sy = Number(saved.y);
  const sw = Number(saved.width) || DEFAULT_WIDTH;
  const sh = Number(saved.height) || DEFAULT_HEIGHT;
  let best = null; let bestOverlap = 0;
  for (const area of areas) {
    const ox = Math.max(0, Math.min(sx + sw, area.x + area.width) - Math.max(sx, area.x));
    const oy = Math.max(0, Math.min(sy + sh, area.y + area.height) - Math.max(sy, area.y));
    if (ox * oy > bestOverlap) { bestOverlap = ox * oy; best = area; }
  }
  const area = best || fallbackArea;
  const { width, height } = clampSize(sw, sh, area);
  const x = Number.isFinite(sx) && best
    ? Math.min(Math.max(Math.round(sx), area.x), area.x + Math.max(0, area.width - width))
    : Math.round(area.x + (area.width - width) / 2);
  const y = Number.isFinite(sy) && best
    ? Math.min(Math.max(Math.round(sy), area.y), area.y + Math.max(0, area.height - height))
    : Math.round(area.y + (area.height - height) / 2);
  return { x, y, width, height, maximized: saved.maximized === true };
}

/** GPU/renderer crash loop guard: crashes inside the window count
 *  up; the first offers a plain restart/continue, a repeat inside
 *  10 minutes offers restarting with hardware acceleration off
 *  (the usual cure for a driver that keeps killing the GPU
 *  process). A clean run clears the record (main does that after
 *  the window has stayed up). */
const CRASH_WINDOW_MS = 10 * 60 * 1000;
function crashDecision(record, now) {
  const recent = record && Number.isFinite(record.at) && (now - record.at) < CRASH_WINDOW_MS;
  const count = recent ? (Number(record.count) || 0) + 1 : 1;
  return { count, at: now, suggestDisableGpu: count >= 2 };
}

module.exports = {
  MIN_WIDTH, MIN_HEIGHT, DEFAULT_WIDTH, DEFAULT_HEIGHT,
  isAppUrl, externalHttpsUrl, menuTemplate, isBlockedShortcut,
  resolveWindowState, crashDecision, CRASH_WINDOW_MS,
};
