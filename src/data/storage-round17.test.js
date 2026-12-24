// Round 17: kbNav Space/Enter-action + roving tabindex, Electron
// main/preload wiring pins (main.cjs itself needs Electron, so its
// security wiring is pinned by source + the round-16 launch spec),
// and the contrast pairs this round changed.
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { handleKbNav, installRovingGrids } from '../utils/kbNav.js';
import helpers from '../../main-helpers.cjs';

const read = (f) => fs.readFileSync(path.join(process.cwd(), f), 'utf8');

describe('round 17 kbNav Enter/Space', () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = () => {}; // jsdom gap
    document.body.innerHTML = `
      <div data-kb-scope data-kb-rows="1" data-kb-cols="3">
        <div data-testid="c0" data-kb-cell data-kb-row="0" data-kb-col="0" tabIndex="0"></div>
        <div data-testid="c1" data-kb-cell data-kb-row="0" data-kb-col="1" data-kb-enter="dblclick" tabIndex="0"></div>
        <div data-testid="c2" data-kb-cell data-kb-row="0" data-kb-col="2" tabIndex="0"></div>
      </div>`;
  });
  const press = (key, opts = {}) => {
    const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...opts });
    Object.defineProperty(e, 'target', { value: document.activeElement });
    return handleKbNav(e, { enterAction: 'click' });
  };

  it('Space dispatches the cell enter action; data-kb-enter overrides', () => {
    const seen = [];
    for (const id of ['c0', 'c1']) {
      const el = document.querySelector(`[data-testid="${id}"]`);
      el.addEventListener('click', () => seen.push(`${id}:click`));
      el.addEventListener('dblclick', () => seen.push(`${id}:dblclick`));
    }
    document.querySelector('[data-testid="c0"]').focus();
    expect(press(' ')).toBe(true);
    document.querySelector('[data-testid="c1"]').focus();
    expect(press('Enter')).toBe(true);
    expect(seen).toEqual(['c0:click', 'c1:dblclick']);
  });

  it('arrows still move and set the roving tab stop', () => {
    document.querySelector('[data-testid="c0"]').focus();
    expect(press('ArrowRight')).toBe(true);
    const c1 = document.querySelector('[data-testid="c1"]');
    expect(document.activeElement).toBe(c1);
    expect(c1.tabIndex).toBe(0);
    expect(document.querySelector('[data-testid="c0"]').tabIndex).toBe(-1);
    expect(document.querySelector('[data-testid="c2"]').tabIndex).toBe(-1);
  });

  it('installRovingGrids demotes to one tab stop and promotes after unmount', async () => {
    installRovingGrids();
    await new Promise((r) => setTimeout(r, 50));
    const cells = [...document.querySelectorAll('[data-kb-cell]')];
    expect(cells.filter((c) => c.tabIndex === 0)).toHaveLength(1);
    cells.find((c) => c.tabIndex === 0).remove();
    await new Promise((r) => setTimeout(r, 50));
    const rest = [...document.querySelectorAll('[data-kb-cell]')];
    expect(rest.filter((c) => c.tabIndex === 0)).toHaveLength(1);
  });
});

describe('round 17 Electron main wiring pins', () => {
  const main = read('main.cjs');
  const preload = read('preload.cjs');

  it('window is sandboxed, isolated, no Node, web security on', () => {
    expect(main).toMatch(/sandbox:\s*true/);
    expect(main).toMatch(/contextIsolation:\s*true/);
    expect(main).toMatch(/nodeIntegration:\s*false/);
    expect(main).toMatch(/webSecurity:\s*true/);
    expect(main).toMatch(/allowRunningInsecureContent:\s*false/);
  });

  it('permissions deny-all, navigation/redirect/window-open/webview guarded', () => {
    expect(main).toContain('setPermissionRequestHandler');
    expect(main).toContain('setPermissionCheckHandler');
    expect(main).toContain("on('will-navigate'");
    expect(main).toContain("on('will-redirect'");
    expect(main).toContain('setWindowOpenHandler');
    expect(main).toContain("on('will-attach-webview'");
    expect(main).toContain('requestSingleInstanceLock');
    expect(main).toContain("on('will-download'");
    expect(main).toContain("on('before-input-event'");
    expect(main).toContain("on('child-process-gone'");
    expect(main).toContain("on('render-process-gone'");
  });

  it('preload exposes only the download subscription, no invoke/send', () => {
    expect(preload).toContain("exposeInMainWorld('snowballDownloads'");
    expect(preload).not.toMatch(/ipcRenderer\.(invoke|send)\b/);
    expect(preload).not.toContain('require(\'fs\')');
  });

  it('helpers: app chords are not blocked, crash window boundaries hold', () => {
    const { isBlockedShortcut, crashDecision, CRASH_WINDOW_MS, externalHttpsUrl } = helpers;
    expect(isBlockedShortcut({ type: 'keyDown', key: '=', control: true }, false)).toBe(false);
    expect(isBlockedShortcut({ type: 'keyDown', key: 'n', control: true }, false)).toBe(false);
    expect(isBlockedShortcut({ type: 'keyDown', key: 'r', control: true }, false)).toBe(true);
    expect(isBlockedShortcut({ type: 'keyDown', key: 'r', control: true }, true)).toBe(false);
    const first = crashDecision(null, 1000);
    expect(first).toMatchObject({ count: 1, suggestDisableGpu: false });
    expect(crashDecision(first, 1000 + CRASH_WINDOW_MS - 1))
      .toMatchObject({ count: 2, suggestDisableGpu: true });
    expect(crashDecision(first, 1000 + CRASH_WINDOW_MS))
      .toMatchObject({ count: 1, suggestDisableGpu: false });
    expect(externalHttpsUrl('https://user:pass@example.com/')).toBeNull();
    expect(externalHttpsUrl('https://example.com/x')).toBe('https://example.com/x');
  });
});

describe('round 17 contrast pairs', () => {
  const lum = (hex) => {
    const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const ratio = (a, b) => {
    const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  it('footer and muted text meet AA 4.5:1 on black', () => {
    expect(ratio('#9a9a9a', '#000000')).toBeGreaterThanOrEqual(4.5); // journal footer
    expect(ratio('#999999', '#000000')).toBeGreaterThanOrEqual(4.5); // white/60 on black
    expect(ratio('#a1a1aa', '#212121')).toBeGreaterThanOrEqual(4.5); // Quill placeholder
    // The pairs replaced this round did not:
    expect(ratio('#5a5a5a', '#000000')).toBeLessThan(4.5);
    expect(ratio('#666666', '#000000')).toBeLessThan(4.5); // white/40
  });
});
