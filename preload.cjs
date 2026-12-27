'use strict';
/* Round 16: the ONLY preload surface. The renderer gets one
   read-only subscription — "a download finished, here is where it
   was saved" — so Settings can show the backup's saved path and
   blob URLs can be revoked when the download is actually done
   instead of on a timer. No invoke/send: the page cannot ask the
   main process to do anything. Runs sandboxed. */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('snowballDownloads', {
  onDone(callback) {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, payload) => {
      if (!payload || typeof payload !== 'object') return;
      const filename = String(payload.filename ?? '');
      callback({
        filename,
        // Round 24 C-M8: defence in depth — even if main sent it,
        // only the backup's path reaches page script.
        path: /^snowball-backup-.*\.json$/i.test(filename) ? String(payload.path ?? '') : '',
        state: String(payload.state ?? ''),
      });
    };
    ipcRenderer.on('snowball:download-done', listener);
    return () => ipcRenderer.removeListener('snowball:download-done', listener);
  },
});
