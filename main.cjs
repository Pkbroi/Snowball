const { app, BrowserWindow, dialog, powerSaveBlocker, shell } = require('electron');
const fs = require('fs');
const path = require('path');

const isDev = !app.isPackaged;

if (isDev) {
  app.setPath('userData', path.join(app.getPath('appData'), 'trading-journal-dev-v2'));
}

// ── Windows GPU & rendering flags (safe subset) ────────────────────────────
app.commandLine.appendSwitch('disable-frame-rate-limit');
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');
app.commandLine.appendSwitch('ignore-gpu-blocklist');

function createWindow() {
  const mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1024,
    minHeight: 768,
    icon: path.join(__dirname, 'dist', 'icon.png'),
    backgroundColor: '#000000',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
    },
    autoHideMenuBar: true,
  });

  // No title text in the title bar: the window keeps its min/max/close
  // buttons, but the left side of the title bar stays empty. The page
  // title ("Snowball — Trading Journal") would otherwise overwrite the
  // empty title on load, so block that update.
  mainWindow.setTitle('');
  mainWindow.webContents.on('page-title-updated', (event) => {
    event.preventDefault();
  });

  // Navigation guard (stability round 4): notes are rich text and can
  // hold links — clicking one must never navigate the app window away
  // (no back button, journal gone until restart). External links open
  // in the system browser; in-app navigation stays on the app itself.
  // Round 8 (MED 24): exact path match. The old suffix check accepted
  // ANY */dist/index.html on disk — a notes link to some other local
  // file ending in dist/index.html would navigate the app window to
  // it. Only this install's own dist/index.html is the app.
  const appIndexPath = path.join(__dirname, 'dist', 'index.html');
  const isAppUrl = (url) => {
    try {
      const u = new URL(url);
      if (isDev) return u.origin === 'http://localhost:5173';
      if (u.protocol !== 'file:') return false;
      let p = decodeURIComponent(u.pathname);
      // Windows file URLs carry a leading slash before the drive
      // letter (/C:/...) and forward slashes throughout.
      if (/^\/[a-zA-Z]:\//.test(p)) p = p.slice(1);
      const norm = (s) => {
        const t = s.replace(/\\/g, '/').replace(/\/+$/, '');
        return process.platform === 'win32' || process.platform === 'darwin' ? t.toLowerCase() : t;
      };
      return norm(p) === norm(appIndexPath);
    } catch { return false; }
  };
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return;
    event.preventDefault();
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  // Prevent display sleep while journal is open — but not while it
  // is minimised/hidden (LOW 45): a minimised journal must not keep
  // the display awake all night.
  let blocker = null;
  const startBlocker = () => {
    if (blocker == null || !powerSaveBlocker.isStarted(blocker)) {
      blocker = powerSaveBlocker.start('prevent-display-sleep');
    }
  };
  const stopBlocker = () => {
    if (blocker != null && powerSaveBlocker.isStarted(blocker)) powerSaveBlocker.stop(blocker);
    blocker = null;
  };
  startBlocker();
  mainWindow.on('minimize', stopBlocker);
  mainWindow.on('hide', stopBlocker);
  mainWindow.on('restore', startBlocker);
  mainWindow.on('show', startBlocker);
  mainWindow.on('closed', stopBlocker);

  // LOW 41: a crashed renderer used to leave a dead black window with
  // no way back but killing the app. Offer a reload (the journal data
  // is in IndexedDB, so a reload loses nothing already saved).
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    if (details?.reason === 'clean-exit') return;
    console.error(`Renderer process gone (${details?.reason ?? 'unknown'})`);
    if (mainWindow.isDestroyed()) return;
    dialog.showMessageBox(mainWindow, {
      type: 'error',
      title: 'Snowball crashed',
      message: 'The Snowball window crashed. Your saved journal data is safe.',
      buttons: ['Reload', 'Close'],
      defaultId: 0,
      cancelId: 1,
    }).then(({ response }) => {
      if (mainWindow.isDestroyed()) return;
      if (response === 0) mainWindow.webContents.reload();
      else mainWindow.close();
    }).catch(() => {});
  });

  if (isDev) {
    mainWindow.loadURL('http://localhost:5173');
    mainWindow.webContents.openDevTools();
  } else {
    // NEVER show a bare black window again: the v2 exe shipped without
    // dist/ (the build output had been deleted before electron-builder
    // ran, and electron-builder does not run the Vite build itself), so
    // loadFile silently failed and the app sat on a black screen with no
    // error anywhere. If the renderer is missing, say so plainly.
    const indexPath = path.join(__dirname, 'dist', 'index.html');
    if (!fs.existsSync(indexPath)) {
      const msg = `Snowball could not start: the app files are missing from this install (dist/index.html not found at ${indexPath}). Please reinstall the app.`;
      console.error(msg);
      dialog.showErrorBox('Snowball failed to start', msg);
      mainWindow.loadURL(`data:text/html,<body style="background:#000;color:#fff;font-family:sans-serif;padding:40px"><h1>Snowball failed to start</h1><p>The app files are missing from this install (dist/index.html not found). Please reinstall the app.</p></body>`);
      return;
    }
    mainWindow.loadFile(indexPath);
    // Same safety net for any later load failure (corrupt install, etc.)
    // LOW 41: only a MAIN-frame failure is fatal. A subframe failure or
    // an aborted load (ERR_ABORTED, -3 — e.g. a navigation the guard
    // above stopped) used to pop the "failed to start" dialog over a
    // perfectly working journal.
    mainWindow.webContents.on('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      console.error(`Failed to load app (${code}): ${desc}`);
      dialog.showErrorBox('Snowball failed to start', `The app could not load its files (${desc}). Please reinstall the app.`);
    });
  }
}

// Single instance: launching the exe again must focus the running
// window, not open a second process on the same database — two
// renderers hold separate in-memory caches and debounced saves, so
// edits in one could be overwritten by a stale save from the other.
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
  if (BrowserWindow.getAllWindows().length === 0 && app.hasSingleInstanceLock()) createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
