const { app, BrowserWindow, dialog, Menu, powerMonitor, powerSaveBlocker, screen, session, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const {
  MIN_WIDTH, MIN_HEIGHT, isAppUrl, externalHttpsUrl, menuTemplate,
  isBlockedShortcut, resolveWindowState, crashDecision, crashRecordClearDelay,
  gpuFlagDecision, downloadDecision, sleepBlockerDecision,
} = require('./main-helpers.cjs');

const isDev = !app.isPackaged;
// Round 16 test hook (dev only): SNOWBALL_LOAD_DIST=1 loads the built
// dist/ over file:// with packaged menu/shortcut/nav behaviour, so
// the launch spec can verify the packaged CSP + shell without
// building an exe. Plain Chromium cannot load file:// module
// scripts (CORS); Electron can (file-protocol privileges).
const loadDist = isDev && process.env.SNOWBALL_LOAD_DIST === '1';
const packagedLike = !isDev || loadDist;

if (isDev) {
  // Test/dev override (round 16 launch spec): isolated userData per
  // run so window-state persistence can be exercised without touching
  // the real dev profile. Packaged builds ignore it.
  const override = process.env.SNOWBALL_USER_DATA;
  app.setPath('userData', override
    ? path.resolve(override)
    : path.join(app.getPath('appData'), 'trading-journal-dev-v2'));
}

// ── GPU crash loop guard (round 16) ─────────────────────────────────────
// After a repeat GPU crash inside 10 minutes the user is offered a
// restart with hardware acceleration off; that choice is a flag file
// read here, before ready (the only point disableHardwareAcceleration
// works).
const userDataFile = (name) => path.join(app.getPath('userData'), name);
const gpuOffFlag = () => userDataFile('disable-gpu.flag');
let gpuDisabled = false;
try {
  // Round 24 C-M7: an expired flag is removed and GPU retried —
  // a driver update since the crashes may have fixed the cause.
  const stat = fs.statSync(gpuOffFlag());
  const decision = gpuFlagDecision({
    content: fs.readFileSync(gpuOffFlag(), 'utf8'),
    mtimeMs: stat.mtimeMs,
    now: Date.now(),
  });
  gpuDisabled = decision.disabled;
  if (decision.expired) { try { fs.unlinkSync(gpuOffFlag()); } catch { /* retry anyway */ } }
} catch { /* fresh profile / no flag */ }
if (gpuDisabled) {
  app.disableHardwareAcceleration();
} else {
  // ── Windows GPU & rendering flags (safe subset) ──────────────────────
  // Round 21 C-M6: disable-frame-rate-limit (uncapped rAF — Lenis
  // and every animation ran past the refresh rate, fan/battery for
  // no visible gain), ignore-gpu-blocklist and enable-zero-copy
  // (force GPU paths on drivers Chromium blocklisted) removed.
  // Vsync-capped frames are the smooth path; the crash-loop
  // disable-GPU flag above remains the fallback.
  // GPU-crash fix (2027-01-02): enable-gpu-rasterization removed
  // too — forcing GPU raster on a driver Chromium would have
  // kept on the CPU path is exactly the kind of pressure that
  // kills the GPU process on weak/integrated graphics. Chromium
  // picks per-driver; the glass blur budget was cut renderer-side.
}

function readJsonFile(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
function writeJsonFile(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`; // round 25 C-L13
    fs.writeFileSync(tmp, JSON.stringify(value));
    fs.renameSync(tmp, file);
  } catch { /* state persistence is best-effort, never fatal */ }
}

let crashDialogOpen = 0;
function noteCrash(kind) {
  const file = userDataFile('crash-record.json');
  const decision = crashDecision(readJsonFile(file), Date.now(), kind);
  writeJsonFile(file, { kind, count: decision.count, at: decision.at });
  return decision;
}
function clearCrashRecord() {
  try { fs.unlinkSync(userDataFile('crash-record.json')); } catch { /* none */ }
}

/* Permission deny-all (round 16): the journal needs no camera, mic,
   geolocation, notifications, MIDI, USB/serial/HID or display
   capture — anything asking is stored content or a bug. */
function denyAllPermissions() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  if (typeof ses.setDevicePermissionHandler === 'function') {
    ses.setDevicePermissionHandler(() => false);
  }
  if (typeof ses.setDisplayMediaRequestHandler === 'function') {
    ses.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  }
}

/* Download feedback (round 16): keep Electron's Save As dialog, but
   report the outcome through the preload bridge so Settings can show
   the saved path and blob URLs revoke on done, not on a timer. */
function wireDownloadFeedback() {
  session.defaultSession.on('will-download', (_event, item, webContents) => {
    // Round 24 C-M8: only the app's own blob downloads (backup
    // JSON / chart PNG) proceed; anything else is cancelled.
    const decision = downloadDecision({ url: item.getURL(), filename: item.getFilename() });
    if (!decision.allowed) { item.cancel(); return; }
    item.once('done', (_e, state) => {
      if (webContents.isDestroyed()) return;
      webContents.send('snowball:download-done', {
        filename: item.getFilename(),
        // Path disclosed only for the backup (Settings shows it).
        path: state === 'completed' && decision.disclosePath ? item.getSavePath() : '',
        state,
      });
    });
  });
}

function createWindow() {
  // Window state (round 16): size/position/maximized survive restart,
  // validated against the displays that exist NOW.
  const stateFile = userDataFile('window-state.json');
  const state = resolveWindowState(readJsonFile(stateFile), screen.getAllDisplays());
  const mainWindow = new BrowserWindow({
    x: state.x,
    y: state.y,
    width: state.width,
    height: state.height,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    icon: path.join(__dirname, 'dist', 'icon.png'),
    backgroundColor: '#000000',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      // Explicit sandbox (round 16); preload exposes only the
      // download-done subscription (preload.cjs).
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      preload: path.join(__dirname, 'preload.cjs'),
    },
    autoHideMenuBar: true,
  });
  if (state.maximized) mainWindow.maximize();

  let saveTimer = null;
  const saveWindowState = () => {
    if (mainWindow.isDestroyed()) return;
    const bounds = mainWindow.isMaximized() ? mainWindow.getNormalBounds() : mainWindow.getBounds();
    writeJsonFile(stateFile, { ...bounds, maximized: mainWindow.isMaximized() });
  };
  const queueSaveWindowState = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveWindowState, 500);
  };
  mainWindow.on('resize', queueSaveWindowState);
  mainWindow.on('move', queueSaveWindowState);
  mainWindow.on('maximize', queueSaveWindowState);
  mainWindow.on('unmaximize', queueSaveWindowState);
  mainWindow.on('close', () => { clearTimeout(saveTimer); saveWindowState(); });

  // Round 24 C-M7: a crash dialog open at the 60s mark defers the
  // clean-run clear until it closes, instead of wiping the record
  // the dialog is acting on.
  let cleanRunTimer = setTimeout(function clearWhenSettled() {
    if (crashDialogOpen > 0) { cleanRunTimer = setTimeout(clearWhenSettled, 30000); return; }
    // GPU-crash fix: do not wipe a crash record still inside its
    // 10-minute counting window — repeat crashes just over a
    // minute apart must still arm the GPU-off offer.
    const delay = crashRecordClearDelay(readJsonFile(userDataFile('crash-record.json')), Date.now());
    if (delay > 60000) { cleanRunTimer = setTimeout(clearWhenSettled, delay - 60000); return; }
    clearCrashRecord();
  }, 60000);
  mainWindow.on('closed', () => clearTimeout(cleanRunTimer));

  // No title text in the title bar (buttons stay, left side empty);
  // block the page title overwriting the empty title on load.
  mainWindow.setTitle('');
  mainWindow.webContents.on('page-title-updated', (event) => {
    event.preventDefault();
  });

  // Page zoom locked (round 16): pinch/Ctrl+wheel reach the app's own
  // grid zoom, not Chromium page zoom.
  mainWindow.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {});

  // Reload/devtools chords do nothing packaged (edit-only menu removed
  // their accelerators; this is the second wall). Ctrl+=/-/N pass.
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (isBlockedShortcut(input, !packagedLike)) event.preventDefault();
  });

  // Navigation guard (round 4): notes links must never navigate the
  // app window away. Round 8: exact dist/index.html path match only.
  // Round 16: external opens are parsed URLs, https only, no embedded
  // credentials (http:/mailto:/file:/javascript: dropped).
  const appIndexPath = path.join(__dirname, 'dist', 'index.html');
  const guardNavigation = (event, url) => {
    if (isAppUrl(url, { isDev: !packagedLike, appIndexPath })) return;
    event.preventDefault();
    const external = externalHttpsUrl(url);
    if (external) shell.openExternal(external);
  };
  mainWindow.webContents.on('will-navigate', guardNavigation);
  mainWindow.webContents.on('will-redirect', guardNavigation);
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const external = externalHttpsUrl(url);
    if (external) shell.openExternal(external);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());

  // Prevent display sleep only while the window is FOCUSED and
  // visible (round 21 C-M6) AND the system is not long-idle
  // (round 28 C10: a focused-but-unattended journal held the
  // display awake indefinitely; after 30 min without input
  // anywhere the OS sleep policy takes over, and the next input
  // re-arms the blocker on the poll below).
  let blocker = null;
  const stopBlocker = () => {
    if (blocker != null && powerSaveBlocker.isStarted(blocker)) powerSaveBlocker.stop(blocker);
    blocker = null;
  };
  const updateBlocker = () => {
    if (mainWindow.isDestroyed()) { stopBlocker(); return; }
    let idleSeconds = null;
    try { idleSeconds = powerMonitor.getSystemIdleTime(); } catch { /* keep round-21 scope */ }
    const want = sleepBlockerDecision({
      focused: mainWindow.isFocused(),
      visible: mainWindow.isVisible(),
      minimized: mainWindow.isMinimized(),
      idleSeconds,
    });
    if (want && (blocker == null || !powerSaveBlocker.isStarted(blocker))) {
      blocker = powerSaveBlocker.start('prevent-display-sleep');
    } else if (!want) {
      stopBlocker();
    }
  };
  updateBlocker();
  mainWindow.on('focus', updateBlocker);
  mainWindow.on('blur', updateBlocker);
  mainWindow.on('minimize', updateBlocker);
  mainWindow.on('restore', updateBlocker);
  mainWindow.on('show', updateBlocker);
  mainWindow.on('hide', updateBlocker);
  const blockerPoll = setInterval(updateBlocker, 60000);
  if (typeof blockerPoll.unref === 'function') blockerPoll.unref();
  mainWindow.on('closed', () => { clearInterval(blockerPoll); stopBlocker(); });

  // LOW 41: crashed renderer offers Reload (data is in IndexedDB).
  // Round 16 loop guard: repeat crashes default to Close.
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    if (details?.reason === 'clean-exit') return;
    console.error(`Renderer process gone (${details?.reason ?? 'unknown'})`);
    if (mainWindow.isDestroyed()) return;
    const decision = noteCrash('renderer');
    const looping = decision.count >= 3;
    crashDialogOpen++;
    dialog.showMessageBox(mainWindow, {
      type: 'error',
      title: 'Snowball crashed',
      message: looping
        ? 'The Snowball window keeps crashing. Your saved journal data is safe. Please close and reopen the app.'
        : 'The Snowball window crashed. Your saved journal data is safe.',
      buttons: ['Reload', 'Close'],
      defaultId: looping ? 1 : 0,
      cancelId: 1,
    }).then(({ response }) => {
      crashDialogOpen = Math.max(0, crashDialogOpen - 1);
      if (mainWindow.isDestroyed()) return;
      if (response === 0) mainWindow.webContents.reload();
      else mainWindow.close();
    }).catch(() => { crashDialogOpen = Math.max(0, crashDialogOpen - 1); });
  });

  if (isDev && !loadDist) {
    mainWindow.loadURL('http://127.0.0.1:5173');
    if (!process.env.SNOWBALL_USER_DATA) mainWindow.webContents.openDevTools();
  } else {
    // NEVER show a bare black window again: the v2 exe shipped without
    // dist/ and loadFile silently failed. Say so plainly instead.
    const indexPath = path.join(__dirname, 'dist', 'index.html');
    if (!fs.existsSync(indexPath)) {
      const msg = `Snowball could not start: the app files are missing from this install (dist/index.html not found at ${indexPath}). Please reinstall the app.`;
      console.error(msg);
      dialog.showErrorBox('Snowball failed to start', msg);
      mainWindow.loadURL(`data:text/html,<body style="background:#000;color:#fff;font-family:sans-serif;padding:40px"><h1>Snowball failed to start</h1><p>The app files are missing from this install (dist/index.html not found). Please reinstall the app.</p></body>`);
      return;
    }
    mainWindow.loadFile(indexPath);
    // Only a MAIN-frame failure is fatal (not subframe / ERR_ABORTED).
    mainWindow.webContents.on('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      console.error(`Failed to load app (${code}): ${desc}`);
      dialog.showErrorBox('Snowball failed to start', `The app could not load its files (${desc}). Please reinstall the app.`);
    });
  }
}

/* GPU crash (round 16): first crash offers a restart; a repeat offers
   restarting with hardware acceleration disabled (persisted flag). */
let gpuDialogOpen = false;
app.on('child-process-gone', (_e, details) => {
  if (details?.type !== 'GPU' || details?.reason === 'clean-exit') return;
  console.error(`GPU process gone (${details?.reason ?? 'unknown'})`);
  const win = BrowserWindow.getAllWindows()[0];
  if (!win || win.isDestroyed()) return;
  const decision = noteCrash('gpu');
  // Chromium can report one GPU death more than once; never stack
  // a second crash dialog over the first.
  if (gpuDialogOpen) return;
  const suggestOff = decision.suggestDisableGpu && !gpuDisabled;
  // GPU-crash fix: even the FIRST crash offers restarting without
  // GPU acceleration — a user whose driver just died should not
  // have to crash twice to reach the cure. Repeat crashes make
  // it the default.
  const buttons = gpuDisabled
    ? ['Restart Snowball', 'Continue']
    : suggestOff
      ? ['Restart without GPU acceleration', 'Restart Snowball', 'Continue']
      : ['Restart Snowball', 'Restart without GPU acceleration', 'Continue'];
  gpuDialogOpen = true;
  crashDialogOpen++;
  dialog.showMessageBox(win, {
    type: 'error',
    title: 'Graphics crashed',
    message: suggestOff
      ? 'The graphics process keeps crashing, which is usually a display-driver problem. Restarting without GPU acceleration should stop it. Your saved journal data is safe.'
      : 'The graphics process crashed. Your saved journal data is safe. Restart Snowball if the window looks wrong.',
    buttons,
    defaultId: 0,
    cancelId: buttons.length - 1,
  }).then(({ response }) => {
    gpuDialogOpen = false;
    crashDialogOpen = Math.max(0, crashDialogOpen - 1);
    const choice = buttons[response];
    if (!choice || choice === 'Continue') return;
    if (choice === 'Restart without GPU acceleration') {
      try {
        fs.mkdirSync(app.getPath('userData'), { recursive: true });
        fs.writeFileSync(gpuOffFlag(), JSON.stringify({ disabledAt: Date.now(), reason: 'disabled after GPU crash' }));
      } catch { /* relaunch still helps */ }
    }
    app.relaunch();
    app.quit();
  }).catch(() => { gpuDialogOpen = false; crashDialogOpen = Math.max(0, crashDialogOpen - 1); });
});

// Single instance: focus the running window, never a second process
// on the same database (separate caches/debounced saves would clash).
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
}

app.whenReady().then(() => {
  // Round 25 C-L13: sweep stale state tmp files from a crash
  // mid-rename (they were left in userData forever).
  try {
    for (const f of fs.readdirSync(app.getPath('userData'))) {
      if (/\.json(\.\d+)?\.tmp$/.test(f)) {
        try { fs.unlinkSync(path.join(app.getPath('userData'), f)); } catch { /* ignore */ }
      }
    }
  } catch { /* fresh profile */ }
  // Edit-roles-only menu (round 16): no reload/zoom/devtools
  // accelerators fighting the app's own zoom.
  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate(!packagedLike)));
  denyAllPermissions();
  wireDownloadFeedback();
  if (BrowserWindow.getAllWindows().length === 0 && app.hasSingleInstanceLock()) createWindow();
  app.on('activate', () => {
    // Round 25 C-L11: same single-instance guard as the ready path.
    if (BrowserWindow.getAllWindows().length === 0 && app.hasSingleInstanceLock()) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
