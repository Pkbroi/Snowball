import { Component } from 'react';

// Scan fix #15: there was no error boundary anywhere in src/ — a failed
// lazy-chunk load (or a render crash, e.g. a pencil mark with empty
// points) left the app on "Loading…" forever, or a blank page, with no
// way forward. This catches render errors below it and shows a plain
// error with a Reload button instead. `compact` renders an inline box
// (for the notes editor) instead of the full-screen one.
export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  componentDidCatch(error) {
    console.warn('Error boundary caught:', error);
  }
  render() {
    if (!this.state.error) return this.props.children;
    const message = this.props.message || 'This part of the journal could not be shown.';
    const detail = this.state.error?.message || String(this.state.error);
    if (this.props.compact) {
      return (
        <div className="w-full rounded-xl border border-[#dc2626] bg-[#212121] px-4 py-3 flex flex-col gap-2">
          <span className="text-[14px] font-bold text-white">Something went wrong</span>
          <span className="text-[12px] text-white/60">{message}</span>
          <span className="text-[11px] text-white/40 break-all">{detail}</span>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="self-start rounded-full bg-white px-4 py-1.5 text-[12px] font-bold text-black hover:bg-white/90"
          >
            Reload
          </button>
        </div>
      );
    }
    return (
      <div className="flex h-screen w-full items-center justify-center bg-black">
        <div className="flex flex-col items-center gap-4 text-center px-6" style={{ width: 340 }}>
          <span className="flex items-center justify-center w-12 h-12 rounded-full bg-[#dc2626] text-white text-[24px] font-bold">!</span>
          <span className="text-[16px] font-bold text-on-surface">Something went wrong</span>
          <span className="font-body-md text-on-surface-variant">{message}</span>
          <span className="font-label-sm text-on-surface-variant/70 break-all">{detail}</span>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="mt-1 rounded-full bg-white px-5 py-2 font-label-md font-bold text-black hover:bg-white/90"
          >
            Reload
          </button>
        </div>
      </div>
    );
  }
}
