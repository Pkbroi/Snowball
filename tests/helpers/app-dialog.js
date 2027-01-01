// Themed app dialogs (2027-01-01): record each message and accept
// it (confirm -> Delete, alert -> OK), mirroring the old native
// page.on('dialog', accept) collectors.
export function collectAppDialogs(page) {
  const dialogs = [];
  page.on('console', (msg) => {
    const t = msg.text();
    if (t.startsWith('APP_DIALOG:')) dialogs.push(t.slice('APP_DIALOG:'.length));
  });
  const install = () => {
    const seen = new WeakSet();
    const scan = () => {
      const btn = document.querySelector('[data-testid="app-dialog-confirm"], [data-testid="app-dialog-ok"]');
      const msg = document.querySelector('[data-testid="app-dialog-message"]');
      if (btn && msg && !seen.has(btn)) {
        seen.add(btn);
        console.log(`APP_DIALOG:${msg.textContent}`);
        setTimeout(() => btn.click(), 0);
      }
    };
    new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true });
    scan();
  };
  page.addInitScript(install);
  page.evaluate(install).catch(() => {});
  return dialogs;
}
