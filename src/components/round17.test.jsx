// Round 17 keyboard/a11y unit tests: portal-menu pattern hook,
// annotation mark keyboard movement/labels.
import { describe, it, expect, afterEach } from 'vitest';
import React, { useRef, useState, act } from 'react';
import { createRoot } from 'react-dom/client';
import { useMenuPattern } from './useDialogTrap.js';
import { moveMark, markLabel } from './annMarks.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root;
let host;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  document.body.innerHTML = '';
});

function MenuHarness({ trap = false }) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef(null);
  const menuRef = useRef(null);
  const { closeAndReturn } = useMenuPattern({
    open, onClose: () => setOpen(false), anchorRef: btnRef, menuRef, trap,
  });
  return (
    <div>
      <button ref={btnRef} data-testid="trigger" aria-haspopup="menu" aria-expanded={open}
        onClick={() => setOpen((o) => !o)}>Menu</button>
      <button data-testid="after">After</button>
      {open && (
        <div ref={menuRef} role="menu" data-testid="menu">
          <button role="menuitem" data-testid="item-a" onClick={closeAndReturn}>A</button>
          <button role="menuitem" data-testid="item-b" aria-current="true">B</button>
          <input data-testid="rename" data-escape-self aria-label="Rename" />
          <button role="menuitem" data-testid="item-c">C</button>
        </div>
      )}
    </div>
  );
}

async function render(trap = false) {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(<MenuHarness trap={trap} />); });
  return (id) => host.querySelector(`[data-testid="${id}"]`);
}
const key = async (k, opts = {}) => {
  await act(async () => {
    document.activeElement.dispatchEvent(
      new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...opts }),
    );
  });
};
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

describe('round 17 useMenuPattern', () => {
  it('open focuses first item; arrows/Home/End cycle; Escape closes + returns focus', async () => {
    const q = await render();
    await act(async () => { q('trigger').click(); });
    await nextFrame();
    expect(document.activeElement).toBe(q('item-a'));
    await key('ArrowDown');
    expect(document.activeElement).toBe(q('item-b'));
    await key('ArrowDown');
    expect(document.activeElement).toBe(q('item-c')); // input skipped
    await key('ArrowDown');
    expect(document.activeElement).toBe(q('item-a')); // wraps
    await key('End');
    expect(document.activeElement).toBe(q('item-c'));
    await key('Escape');
    expect(q('menu')).toBeNull();
    expect(document.activeElement).toBe(q('trigger'));
  });

  it('Tab dismisses a menu (focus back on trigger so tabbing continues from there)', async () => {
    const q = await render();
    await act(async () => { q('trigger').click(); });
    await nextFrame();
    await key('Tab');
    expect(q('menu')).toBeNull();
    expect(document.activeElement).toBe(q('trigger'));
  });

  it('trap popover: Tab cycles inside, input Escape is its own', async () => {
    const q = await render(true);
    await act(async () => { q('trigger').click(); });
    await nextFrame();
    q('item-c').focus();
    await key('Tab');
    expect(document.activeElement).toBe(q('item-a'));
    expect(q('menu')).not.toBeNull();
    q('rename').focus();
    await key('Escape'); // data-escape-self: rename cancels, menu stays
    expect(q('menu')).not.toBeNull();
    q('item-a').focus();
    await key('Escape');
    expect(q('menu')).toBeNull();
    expect(document.activeElement).toBe(q('trigger'));
  });

  it('outside press closes without swallowing the click; inside/trigger presses stay', async () => {
    const q = await render();
    const press = async (el, button = 0) => {
      await act(async () => {
        el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button }));
      });
    };
    await act(async () => { q('trigger').click(); });
    await nextFrame();
    await press(q('item-b')); // inside the menu: stays
    expect(q('menu')).not.toBeNull();
    await press(q('rename')); // form field inside (groups rename): stays
    expect(q('menu')).not.toBeNull();
    await press(q('trigger')); // trigger press: its click toggles, so stay
    expect(q('menu')).not.toBeNull();
    await press(q('after')); // outside: closes…
    expect(q('menu')).toBeNull();
    // …and the outside control still gets its click (not hindered).
    let afterClicks = 0;
    q('after').addEventListener('click', () => { afterClicks += 1; });
    await act(async () => { q('trigger').click(); });
    await nextFrame();
    await press(q('after'));
    await act(async () => { q('after').click(); });
    expect(q('menu')).toBeNull();
    expect(afterClicks).toBe(1);
    // Right-button press outside closes too (fresh context menu follows).
    await act(async () => { q('trigger').click(); });
    await nextFrame();
    await press(q('after'), 2);
    expect(q('menu')).toBeNull();
    // Trigger click still toggles shut.
    await act(async () => { q('trigger').click(); });
    await nextFrame();
    await press(q('trigger'));
    await act(async () => { q('trigger').click(); });
    expect(q('menu')).toBeNull();
  });

  it('pick via closeAndReturn returns focus to the trigger', async () => {
    const q = await render();
    await act(async () => { q('trigger').click(); });
    await nextFrame();
    await act(async () => { q('item-a').click(); });
    expect(q('menu')).toBeNull();
    expect(document.activeElement).toBe(q('trigger'));
  });
});

describe('round 17 moveMark', () => {
  it('line moves vertically only, clamped', () => {
    expect(moveMark({ type: 'line', y: 98 }, 5, 5)).toEqual({ type: 'line', y: 100 });
    expect(moveMark({ type: 'line', y: 2 }, -5, -5)).toEqual({ type: 'line', y: 0 });
  });
  it('trendline whole-move clamps by both ends; Alt moves second end', () => {
    const t = { type: 'trendline', x1: 90, y1: 10, x2: 95, y2: 20 };
    expect(moveMark(t, 20, -20)).toEqual({ type: 'trendline', x1: 95, y1: 0, x2: 100, y2: 10 });
    expect(moveMark(t, 20, 5, { alt: true })).toEqual({ ...t, x2: 100, y2: 25 });
  });
  it('pencil clamps by stroke bounds; empty stroke untouched', () => {
    const p = { type: 'pencil', points: [[98, 50], [99, 60]] };
    expect(moveMark(p, 10, 0).points).toEqual([[99, 50], [100, 60]]);
    expect(moveMark({ type: 'pencil', points: [] }, 1, 1).points).toEqual([]);
  });
  it('comment Alt resizes with minimums; plain move clamps position', () => {
    const c = { type: 'comment', x: 99, y: 1, w: 145, h: 90, text: 'hi' };
    expect(moveMark(c, 5, -5)).toMatchObject({ x: 100, y: 0 });
    expect(moveMark(c, -1, -1, { alt: true, altPx: 10 })).toMatchObject({ w: 140, h: 84 });
    expect(moveMark(c, 1, 1, { alt: true, altPx: 10 })).toMatchObject({ w: 155, h: 100 });
  });
  it('arrow clamps to picture', () => {
    expect(moveMark({ type: 'arrow-yellow', x: 0, y: 100 }, -1, 1)).toMatchObject({ x: 0, y: 100 });
  });
});

describe('round 17 markLabel', () => {
  it('names type, position, index and keys', () => {
    expect(markLabel({ type: 'line', y: 42.4 }, 0, 3)).toContain('Horizontal line at 42 percent');
    expect(markLabel({ type: 'comment', text: 'gap up entry' }, 1, 3)).toContain('Comment: gap up entry');
    expect(markLabel({ type: 'trendline', x1: 1, y1: 2, x2: 3, y2: 4 }, 2, 3)).toContain('mark 3 of 3');
    expect(markLabel({ type: 'arrow-red-down', x: 50, y: 50 }, 0, 1)).toContain('Red down arrow');
  });
});
