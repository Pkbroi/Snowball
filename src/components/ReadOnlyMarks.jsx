import { memo } from 'react';
import { AnnArrow, PencilStroke } from './annIcons.jsx';
import { ANN_ARROW_STYLE } from './annMarks.js';

/* Read-only annotation marks over a displayed picture — the same
   arrows, line, trendline, comments and pencil strokes from the
   fullscreen chart, shown where the picture sits small (detail-page
   inline chart, event-grid cell). The parent sizes/positions the
   wrapping box to the displayed picture rect; marks are in % coords.
   Not interactive: open the fullscreen chart to move, edit or delete
   a mark. Extracted from TradeDetail.jsx 2026-12-11. */
// Round 14: per-mark memo — a preview frame that moves one mark no
// longer re-renders every read-only mark behind the lightbox.
const ReadOnlyMark = memo(function ReadOnlyMark({ a, testId }) {
    if (a.type === 'line') {
      return (
        <div key={a.id} data-testid={testId} data-ann-type="line"
          className="absolute left-0 right-0"
          style={{ top: `${a.y}%`, height: 12, transform: 'translateY(-50%)' }}
        >
          <div className="absolute left-0 right-0 top-1/2 -translate-y-1/2 h-[6px] bg-white" style={{ boxShadow: '0 1px 4px rgba(0,0,0,0.65)' }}>
            <div className="absolute left-0 right-0 top-1/2 -translate-y-1/2 h-[2px] bg-black" />
          </div>
        </div>
      );
    }
    if (a.type === 'comment') {
      if (typeof a.text !== 'string' || !a.text.trim()) return null;
      return (
        <div key={a.id} data-testid={testId} data-ann-type="comment"
          className="absolute rounded-full bg-black/85 border border-white/40 p-2 text-[13px] font-bold text-white whitespace-pre-wrap break-words"
          style={{ left: `${a.x}%`, top: `${a.y}%`, width: a.w ?? 180, height: a.h ?? undefined, overflow: a.h ? 'hidden' : undefined }}
        >
          {a.text}
        </div>
      );
    }
    if (a.type === 'trendline') {
      return (
        <div key={a.id} data-testid={testId} data-ann-type="trendline"
          className="absolute inset-0 pointer-events-none"
        >
          <svg className="absolute inset-0 h-full w-full" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
            <line x1={a.x1} y1={a.y1} x2={a.x2} y2={a.y2} fill="none" stroke="#2962ff" strokeWidth="2.5" strokeLinecap="round" vectorEffect="non-scaling-stroke" style={{ filter: 'drop-shadow(0 1px 3px rgba(0,0,0,0.65))' }} />
          </svg>
        </div>
      );
    }
    if (a.type === 'pencil') {
      return (
        <div key={a.id} data-testid={testId} data-ann-type="pencil"
          className="absolute inset-0 pointer-events-none"
        >
          <PencilStroke points={a.points} selected={false} />
        </div>
      );
    }
    const style = ANN_ARROW_STYLE[a.type];
    if (!style) return null;
    const isUp = style.dir === 'up';
    return (
      <div key={a.id} data-testid={testId} data-ann-type={a.type}
        className="absolute"
        style={{ left: `${a.x}%`, top: `${a.y}%`, transform: isUp ? 'translate(-50%, 0)' : 'translate(-50%, -100%)', filter: 'drop-shadow(0 1px 3px rgba(0,0,0,0.7))' }}
      >
        <AnnArrow color={style.color} dir={style.dir} size={26} />
      </div>
    );
});

export default function ReadOnlyMarks({ annotations, testId = 'inline-ann-mark' }) {
  return (Array.isArray(annotations) ? annotations : []).map((a) => (
    <ReadOnlyMark key={a.id} a={a} testId={testId} />
  ));
}
