/* Themed dialog queue (2027-01-01): one at a time, callers await
 * exactly where they blocked on native alert/confirm. */
let queue = [];
let listener = null;
let nextId = 1;
function enqueue(entry) {
  return new Promise((resolve) => {
    queue.push({ ...entry, id: nextId++, resolve });
    listener?.();
  });
}
export function showAlert(message) { return enqueue({ kind: 'alert', message: String(message ?? '') }); }
export function showConfirm(message, { confirmLabel = 'Delete', danger = true } = {}) {
  return enqueue({ kind: 'confirm', message: String(message ?? ''), confirmLabel, danger });
}
export function pendingDialogCount() { return queue.length; }
export function currentDialog() { return queue[0] ?? null; }
export function settleDialog(entry, value) {
  if (queue[0] !== entry) return false;
  queue = queue.slice(1); entry.resolve(value); listener?.(); return true;
}
export function subscribeDialogs(fn) { listener = fn; return () => { if (listener === fn) listener = null; }; }
