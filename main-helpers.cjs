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
    if (isDev) return u.origin === 'http://127.0.0.1:5173';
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
function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h.startsWith('fe80:') || h.startsWith('fc') && h.includes(':') || h.startsWith('fd') && h.includes(':')) return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || a === 127 || a === 0
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 169 && b === 254)
    || (a === 100 && b >= 64 && b <= 127);
}
function externalHttpsUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    if (!u.hostname) return null;
    // Round 25 C-L12: a stored note link must not open an
    // intranet/localhost URL in the browser.
    if (isPrivateHost(u.hostname)) return null;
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
  if (key === 'f5' || key === 'f12' || key === 'f11') return true; // round 25 C-L12
  if (mod && (key === 'r' || key === 'w')) return true;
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
function crashDecision(record, now, kind = null) {
  // Round 24 C-M7: renderer and GPU crashes no longer share one
  // counter — a renderer loop must not arm the GPU-off offer.
  const sameKind = !kind || !record?.kind || record.kind === kind;
  const recent = record && sameKind && Number.isFinite(record.at) && (now - record.at) < CRASH_WINDOW_MS;
  const count = recent ? (Number(record.count) || 0) + 1 : 1;
  return { count, at: now, kind: kind ?? record?.kind ?? null, suggestDisableGpu: count >= 2 && kind !== 'renderer' };
}

/* GPU-crash fix (2027-01-02 photo): the clean-run clear used to
   wipe the crash record 60s after ANY window opened, so crashes
   spaced just over a minute apart (crash -> restart -> 61s ->
   crash) never counted as a repeat and the GPU-off offer never
   armed. The record now survives until its 10-minute counting
   window has actually expired (minimum 60s clean run). */
function crashRecordClearDelay(record, now = Date.now()) {
  const MIN_CLEAN_MS = 60 * 1000;
  if (!record || !Number.isFinite(record.at)) return MIN_CLEAN_MS;
  return Math.max(MIN_CLEAN_MS, record.at + CRASH_WINDOW_MS - now);
}

/* Round 24 C-M7: the GPU-off flag expires. It used to disable
   hardware acceleration forever, with no way back after a driver
   update short of deleting a file in userData by hand. After the
   TTL the app retries GPU once; if it crashes repeatedly again
   the dialog re-offers GPU-off and a fresh flag is written.
   Legacy flags (plain text, no timestamp) age by file mtime. */
const GPU_OFF_TTL_MS = 30 * 24 * 60 * 60 * 1000;
function gpuFlagDecision({ content = null, mtimeMs = null, now = Date.now() } = {}) {
  let disabledAt = null;
  try {
    const parsed = JSON.parse(String(content ?? ''));
    if (Number.isFinite(parsed?.disabledAt)) disabledAt = parsed.disabledAt;
  } catch { /* legacy plain-text flag */ }
  if (disabledAt == null && Number.isFinite(mtimeMs)) disabledAt = mtimeMs;
  if (disabledAt == null) return { disabled: true, expired: false, disabledAt: null };
  const expired = now - disabledAt >= GPU_OFF_TTL_MS;
  return { disabled: !expired, expired, disabledAt };
}

/* Round 24 C-M8: downloads are restricted to what the app itself
   produces — blob: URLs (backup JSON, chart PNG) with a matching
   extension. Anything else (stored-content link, future XSS) is
   cancelled instead of opening a Save As prompt. The saved path
   is disclosed to the renderer only for the backup, whose
   Settings panel shows where it landed; chart PNG paths are not
   handed to page script. */
function downloadDecision({ url = '', filename = '' } = {}) {
  const name = String(filename ?? '');
  const isBlob = String(url ?? '').startsWith('blob:');
  const allowed = isBlob && /\.(json|png)$/i.test(name);
  return { allowed, disclosePath: allowed && /^snowball-backup-.*\.json$/i.test(name) };
}

/* Round 28 C10: display-sleep blocker scope. Round 21 narrowed it
   to focused+visible; a focused-but-unattended journal still held
   the display awake indefinitely. The blocker now also releases
   once the SYSTEM has been idle (no input anywhere) past the
   limit — reading a chart untouched for half an hour lets the OS
   sleep policy take over, and any input re-arms it on the next
   poll while the window stays focused+visible. Unknown idle time
   (null) keeps the round-21 behaviour rather than guessing. */
const SLEEP_BLOCK_IDLE_LIMIT_SECONDS = 30 * 60;
function sleepBlockerDecision({ focused, visible, minimized, idleSeconds = null, idleLimitSeconds = SLEEP_BLOCK_IDLE_LIMIT_SECONDS } = {}) {
  if (!focused || !visible || minimized) return false;
  if (Number.isFinite(idleSeconds) && idleSeconds >= idleLimitSeconds) return false;
  return true;
}

module.exports = {
  MIN_WIDTH, MIN_HEIGHT, DEFAULT_WIDTH, DEFAULT_HEIGHT,
  isAppUrl, externalHttpsUrl, isPrivateHost, menuTemplate, isBlockedShortcut,
  resolveWindowState, crashDecision, CRASH_WINDOW_MS, crashRecordClearDelay,
  gpuFlagDecision, GPU_OFF_TTL_MS, downloadDecision,
  sleepBlockerDecision, SLEEP_BLOCK_IDLE_LIMIT_SECONDS,
};
