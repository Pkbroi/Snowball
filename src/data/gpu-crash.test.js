// GPU process crash (2027-01-02 photo, head 73b47d75): first-crash
// dialog shown. Fixes pinned here: crash record survives its
// counting window (repeat crashes >60s apart still arm GPU-off),
// forced GPU rasterization removed, first crash offers GPU-off,
// duplicate GPU-death reports never stack dialogs, and the CSS
// blur budget (no blur36 anywhere; header/eval fake glass).
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import helpers from '../../main-helpers.cjs';

const { crashDecision, crashRecordClearDelay, CRASH_WINDOW_MS } = helpers;
const read = (f) => fs.readFileSync(path.join(process.cwd(), f), 'utf8');

describe('crash record clear delay', () => {
  const now = 2_000_000_000_000;
  it('no record / stale record: 60s clean run clears', () => {
    expect(crashRecordClearDelay(null, now)).toBe(60000);
    expect(crashRecordClearDelay({ at: now - CRASH_WINDOW_MS - 1 }, now)).toBe(60000);
  });
  it('recent crash record survives past 60s until window expiry', () => {
    // Crash 61s ago, app restarted and ran clean 60s: old code
    // wiped the record here, so the next crash counted as first.
    expect(crashRecordClearDelay({ at: now - 61000 }, now))
      .toBe(CRASH_WINDOW_MS - 61000);
    const g1 = crashDecision(null, now - 61000, 'gpu');
    const g2 = crashDecision({ ...g1, kind: 'gpu' }, now, 'gpu');
    expect(g2).toMatchObject({ count: 2, suggestDisableGpu: true });
  });
});

describe('main.cjs GPU crash handling', () => {
  const main = read('main.cjs');
  it('does not force GPU rasterization', () => {
    expect(main).not.toContain("appendSwitch('enable-gpu-rasterization')");
  });
  it('first crash offers GPU-off; duplicates never stack', () => {
    expect(main).toContain('gpuDialogOpen');
    expect(main).toContain("'Restart Snowball', 'Restart without GPU acceleration', 'Continue'");
    expect(main).toContain('crashRecordClearDelay');
  });
});

describe('CSS blur budget', () => {
  const css = read('src/index.css').replace(/\/\*[\s\S]*?\*\//g, '');
  it('no blur36 / saturate2.05 anywhere', () => {
    expect(css).not.toContain('blur(36px)');
    expect(css).not.toContain('saturate(2.05)');
  });
  it('dialogue glass bounded to blur18; header + eval fake glass', () => {
    expect(css).toContain('blur(18px) saturate(1.7)');
    expect(css).toMatch(/\.glass-header \.sb-glass-header-btn \{[^}]*backdrop-filter: none/);
    expect(css).toMatch(/\[data-testid="eval-panel"\]\.sb-glass-dialog \{[^}]*backdrop-filter: none/);
    expect(css).toMatch(/html\.sb-scrolling \.sb-glass-dialog \{[^}]*backdrop-filter: none/);
  });
});
