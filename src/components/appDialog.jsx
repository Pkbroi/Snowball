import { useEffect, useRef, useState } from 'react';
import { useDialogTrap } from './useDialogTrap.js';
import { currentDialog, settleDialog, subscribeDialogs } from './appDialogQueue.js';

/* Themed replacement for native alert/confirm (2027-01-01).
 * One queue, one dialog at a time: callers await showAlert/showConfirm
 * exactly where they used to block on the native dialog, so async
 * flows keep their order. Destructive confirms focus Cancel (safe
 * default — Enter by reflex never deletes); Escape and backdrop
 * press mean Cancel/false for confirm, dismiss for alert.
 * Look is the existing dialog pattern verbatim (backup preview /
 * settings): black panel, #262626 hairline, rounded-xl, bold white,
 * #dc2626 destructive button. No new UI language. */
function DialogPanel({ entry, settle }) {
  const dialogRef = useDialogTrap();
  const safeRef = useRef(null);
  useEffect(() => { safeRef.current?.focus(); }, []);
  const isConfirm = entry.kind === 'confirm';
  return (
    <div className="fixed inset-0 z-[90] bg-black/70 flex items-center justify-center p-4"
      data-testid="app-dialog-backdrop"
      onClick={(e) => { if (e.target === e.currentTarget) settle(isConfirm ? false : undefined); }}>
      <div ref={dialogRef} role={isConfirm ? 'alertdialog' : 'dialog'} aria-modal="true"
        aria-label={isConfirm ? 'Confirm' : 'Message'}
        data-testid="app-dialog"
        className="bg-black border border-[#262626] rounded-xl shadow-2xl w-[480px] max-w-[calc(100vw-2rem)] max-h-[calc(100vh-3rem)] overflow-y-auto custom-scrollbar p-5 flex flex-col">
        <p data-testid="app-dialog-message"
          className="text-white font-bold text-[14px] leading-snug whitespace-pre-wrap break-words">
          {entry.message}
        </p>
        <div className="flex gap-3 mt-4">
          {isConfirm ? (
            <>
              <button ref={safeRef} data-testid="app-dialog-cancel" onClick={() => settle(false)}
                className="flex-1 py-2 bg-black hover:bg-[#1a1a1a] border border-[#262626] rounded-lg text-white font-bold transition-colors">
                Cancel
              </button>
              <button data-testid="app-dialog-confirm" onClick={() => settle(true)}
                className={entry.danger
                  ? 'flex-1 py-2 bg-[#dc2626] hover:bg-[#b91c1c] rounded-lg text-white font-bold transition-colors'
                  : 'flex-1 py-2 bg-white hover:bg-white/90 rounded-lg text-black font-bold transition-colors'}>
                {entry.confirmLabel}
              </button>
            </>
          ) : (
            <button ref={safeRef} data-testid="app-dialog-ok" onClick={() => settle(undefined)}
              className="flex-1 py-2 bg-white hover:bg-white/90 rounded-lg text-black font-bold transition-colors">
              OK
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function AppDialogHost() {
  const [, bump] = useState(0);
  useEffect(() => subscribeDialogs(() => bump((n) => n + 1)), []);
  const entry = currentDialog();
  useEffect(() => {
    if (!entry) return undefined;
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      settle(entry.kind === 'confirm' ? false : undefined);
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry?.id]);
  if (!entry) return null;
  function settle(value) { settleDialog(entry, value); }
  return <DialogPanel key={entry.id} entry={entry} settle={settle} />;
}
