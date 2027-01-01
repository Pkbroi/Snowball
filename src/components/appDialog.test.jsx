import { describe, it, expect, afterEach } from 'vitest';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { AppDialogHost } from './appDialog.jsx';
import { showAlert, showConfirm, pendingDialogCount } from './appDialogQueue.js';
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let root; let host;
afterEach(async () => { await act(async () => root?.unmount()); host?.remove(); });
async function render() {
  host = document.createElement('div'); document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(<AppDialogHost />));
  return (id) => host.querySelector(`[data-testid="${id}"]`);
}
describe('themed app dialogs', () => {
  it('confirm focuses Cancel, Escape resolves false', async () => {
    const q = await render(); let result;
    await act(async () => { showConfirm('Delete this?').then((v) => { result = v; }); });
    expect(q('app-dialog-message').textContent).toBe('Delete this?');
    expect(document.activeElement).toBe(q('app-dialog-cancel'));
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    expect(result).toBe(false); expect(q('app-dialog')).toBeNull();
  });
  it('queue shows one at a time in order; backdrop dismisses alert', async () => {
    const q = await render(); const seen = [];
    await act(async () => {
      showAlert('first').then(() => seen.push('first'));
      showConfirm('second?').then((v) => seen.push(v));
    });
    expect(pendingDialogCount()).toBe(2);
    expect(q('app-dialog-message').textContent).toBe('first');
    await act(async () => q('app-dialog-backdrop').dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(seen).toEqual(['first']);
    expect(q('app-dialog-message').textContent).toBe('second?');
    await act(async () => q('app-dialog-confirm').click());
    expect(seen).toEqual(['first', true]); expect(pendingDialogCount()).toBe(0);
  });
});
