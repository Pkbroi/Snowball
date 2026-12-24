import { test, expect, _electron as electron } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureNotesEditor } from './helpers/notes-editor.js';

// Round 16 — Electron shell + security (night scan round 16):
// packaged CSP, sanitise into editors (remote img must never load),
// edit-only menu / app zoom chords, nav guard, permission deny-all,
// download saved-path feedback + revoke-on-done, window state.
// The Electron launch runs the DEV shell (no exe is built in this
// round): menu shows the dev View menu, reload chords are allowed
// in dev — the packaged variants are unit-pinned in
// storage-round16.test.js. Needs a display: run under xvfb-run on
// headless Linux (the launch test skips without one).

const distIndex = path.join(process.cwd(), 'dist', 'index.html');

test.describe('Round 16 security', () => {
  test('packaged CSP meta is in the built HTML (rendering verified in Electron below)', async () => {
    test.skip(!fs.existsSync(distIndex), 'dist/index.html not built — run npm run build first');
    const html = fs.readFileSync(distIndex, 'utf8');
    const csp = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1] || '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain('img-src');
    expect(csp).not.toMatch(/https?:/);
    expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);
  });

  test('stored remote-img notes/remarks never reach the Quill editors', async ({ page }) => {
    test.setTimeout(120000);
    const remoteRequests = [];
    page.on('request', (r) => {
      if (/evil\.example/.test(r.url())) remoteRequests.push(r.url());
    });
    await page.goto('/');
    await page.getByTestId('add-week-btn').click();
    const firstDayCell = page.locator('[data-testid^="day-cell-"]').first();
    await expect(firstDayCell).toBeVisible();
    const testid = await firstDayCell.getAttribute('data-testid');
    const weekId = testid.replace('day-cell-', '').replace('-Monday', '');
    await page.evaluate(async (wid) => {
      const s = await import('/src/data/storage.js');
      s.setNotes(wid, 'Monday', '<p>safe note text</p><img src="https://evil.example/notes.png" onerror="window.__pwned=1">');
      s.setRemarks(wid, '<p>safe remarks text</p><img src="https://evil.example/remarks.png">');
      await s.flushAllWeekDocs();
    }, weekId);
    await page.reload();
    await expect(page.locator('[data-testid^="week-row-"]').first()).toBeVisible();
    // Remarks editor first.
    await page.locator(`[data-testid="remarks-cell-${weekId}"]`).click();
    const remarksEditor = page.locator('.remarks-modal-container .ql-editor');
    await expect(remarksEditor).toBeVisible({ timeout: 30000 });
    await expect(remarksEditor).toContainText('safe remarks text');
    await expect(remarksEditor.locator('img')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.locator('.remarks-modal-container')).toHaveCount(0);
    // Notes editor.
    await page.locator(`[data-testid="day-cell-${weekId}-Monday"]`).dblclick();
    const editor = await ensureNotesEditor(page);
    await expect(editor).toContainText('safe note text');
    await expect(editor.locator('img')).toHaveCount(0);
    expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
    await page.waitForTimeout(500);
    expect(remoteRequests).toEqual([]);
  });

  test('Electron launch: menu, nav guard, permissions, download feedback, window state', async () => {
    test.setTimeout(180000);
    test.skip(process.platform === 'linux' && !process.env.DISPLAY,
      'Electron launch needs a display — run under xvfb-run');
    const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'snowball-r16-'));
    const downloadPath = path.join(userData, 'saved-backup.json');
    const executablePath = path.join(
      process.cwd(), 'node_modules', 'electron', 'dist',
      process.platform === 'win32' ? 'electron.exe' : 'electron',
    );
    const launch = (extraEnv = {}) => electron.launch({
      executablePath,
      // --no-sandbox is the headless-CI launch flag only; the app
      // itself sets sandbox:true (asserted in main.cjs / unit pins).
      args: ['--no-sandbox', '--disable-gpu', process.cwd()],
      env: { ...process.env, SNOWBALL_USER_DATA: userData, ...extraEnv },
    });
    let app = await launch();
    try {
      const page = await app.firstWindow();
      await expect(page.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });

      // Preload bridge present, Node not exposed.
      const surface = await page.evaluate(() => ({
        bridge: typeof window.snowballDownloads?.onDone,
        proc: typeof window.process,
        req: typeof window.require,
      }));
      expect(surface).toEqual({ bridge: 'function', proc: 'undefined', req: 'undefined' });

      // Menu: Edit roles only (+ dev View). No zoom/reload roles in Edit.
      const menu = await app.evaluate(({ Menu }) => {
        const m = Menu.getApplicationMenu();
        return m.items.map((i) => ({
          label: i.label,
          roles: (i.submenu?.items || []).map((s) => s.role).filter(Boolean),
        }));
      });
      expect(menu[0]).toEqual({
        label: 'Edit',
        roles: ['undo', 'redo', 'cut', 'copy', 'paste', 'selectall'],
      });

      // Minimum window size is the smaller round-16 minimum.
      const minSize = await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].getMinimumSize());
      expect(minSize).toEqual([800, 600]);

      // Permission deny-all.
      const perm = await page.evaluate(async () => {
        const r = await navigator.permissions.query({ name: 'geolocation' });
        return r.state;
      });
      expect(perm).toBe('denied');

      // App zoom chord still reaches the renderer (Ctrl+=).
      await page.getByTestId('add-week-btn').focus(); // not a typing target, so app chords apply
      const zoomBefore = await page.evaluate(() => sessionStorage.getItem('sb_zoom'));
      await page.keyboard.press('Control+=');
      await expect.poll(
        () => page.evaluate(() => sessionStorage.getItem('sb_zoom')),
        { timeout: 5000 },
      ).not.toBe(zoomBefore);

      // Nav guard: http navigation and file window.open go nowhere.
      await page.evaluate(() => { window.location.href = 'http://example.com/'; });
      await page.waitForTimeout(700);
      expect(page.url()).toContain('localhost:5173');
      await page.evaluate(() => window.open('file:///etc/passwd'));
      await page.waitForTimeout(500);
      expect(app.windows().length).toBe(1);
      expect(page.url()).toContain('localhost:5173');

      // Download: saved-path feedback + revoke-on-done. The test
      // handler (registered after the app's) pins the save path so
      // no Save As dialog blocks headless.
      await app.evaluate(({ session }, savePath) => {
        session.defaultSession.on('will-download', (_e, item) => item.setSavePath(savePath));
      }, downloadPath);
      const done = await page.evaluate(async () => {
        const mod = await import('/src/data/downloadFeedback.js');
        const blob = new Blob(['{"round":16}'], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        mod.trackDownload(url, 'snowball-backup-test.json');
        const finished = new Promise((resolve) => {
          const off = window.snowballDownloads.onDone((p) => { off(); resolve(p); });
        });
        const a = document.createElement('a');
        a.href = url;
        a.download = 'snowball-backup-test.json';
        document.body.appendChild(a);
        a.click();
        a.remove();
        const payload = await finished;
        let fetchAfter = 'ok';
        try { await fetch(url); } catch { fetchAfter = 'revoked'; }
        return { ...payload, fetchAfter, pending: mod.pendingDownloadCount() };
      });
      expect(done.state).toBe('completed');
      expect(done.path).toBe(downloadPath);
      expect(done.fetchAfter).toBe('revoked');
      expect(done.pending).toBe(0);
      expect(fs.readFileSync(downloadPath, 'utf8')).toBe('{"round":16}');

      // Window state: resize, close, relaunch — bounds restored.
      await app.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0].setBounds({ x: 30, y: 40, width: 950, height: 680 });
      });
      await page.waitForTimeout(800); // debounced save
      await app.close();
      // Relaunch packaged-like: built dist over file:// (CSP active),
      // edit-only menu, reload chords blocked, window state restored.
      test.skip(!fs.existsSync(distIndex), 'dist not built');
      app = await launch({ SNOWBALL_LOAD_DIST: '1' });
      const page2 = await app.firstWindow();
      const remoteRequests = [];
      page2.on('request', (r) => { if (/evil\.example/.test(r.url())) remoteRequests.push(r.url()); });
      const cspViolations = [];
      page2.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) cspViolations.push(m.text()); });
      await expect(page2.getByTestId('add-week-btn')).toBeVisible({ timeout: 30000 });
      expect(page2.url()).toContain('dist/index.html');
      expect(cspViolations).toEqual([]); // app resources pass its own CSP
      const bounds = await app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].getBounds());
      expect(Math.abs(bounds.width - 950)).toBeLessThanOrEqual(2);
      expect(Math.abs(bounds.height - 680)).toBeLessThanOrEqual(2);
      expect(fs.existsSync(path.join(userData, 'window-state.json'))).toBe(true);
      const packagedMenu = await app.evaluate(({ Menu }) =>
        Menu.getApplicationMenu().items.map((i) => i.label));
      expect(packagedMenu).toEqual(['Edit']);
      // Ctrl+R / F5 must not reload the journal.
      await page2.evaluate(() => { window.__r16Marker = 42; });
      await page2.keyboard.press('Control+r');
      await page2.keyboard.press('F5');
      await page2.waitForTimeout(700);
      expect(await page2.evaluate(() => window.__r16Marker)).toBe(42);
      // CSP blocks a remote image/script even injected directly.
      await page2.evaluate(() => {
        const img = document.createElement('img');
        img.src = 'https://evil.example/x.png';
        document.body.appendChild(img);
      });
      await page2.waitForTimeout(800);
      // CDP reports the request attempt even when CSP blocks it
      // before the network; the violation + unloaded image are the
      // proof it never fetched.
      expect(cspViolations.length).toBeGreaterThan(0);
      expect(cspViolations.join(' ')).toMatch(/img-src/);
      const imgLoaded = await page2.evaluate(() => {
        const img = document.querySelector('img[src^="https://evil.example"]');
        return img ? img.naturalWidth : -1;
      });
      expect(imgLoaded).toBe(0);
      void remoteRequests;
      // Backup export end-to-end in packaged-like mode: Settings
      // shows the saved path the shell reports (round 16 feedback),
      // and the export path runs clean under the CSP.
      const exportPath = path.join(userData, 'exported-backup.json');
      await app.evaluate(({ session }, savePath) => {
        session.defaultSession.on('will-download', (_e, item) => item.setSavePath(savePath));
      }, exportPath);
      await page2.getByTestId('settings-btn').click();
      await page2.getByRole('button', { name: /Export as JSON/ }).click();
      await expect(page2.getByTestId('backup-saved-path')).toContainText(exportPath, { timeout: 30000 });
      expect(fs.existsSync(exportPath)).toBe(true);
      expect(fs.statSync(exportPath).size).toBeGreaterThan(0);
    } finally {
      await app.close().catch(() => {});
      fs.rmSync(userData, { recursive: true, force: true });
    }
  });
});
