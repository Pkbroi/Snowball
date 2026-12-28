import { describe, it, expect, beforeEach } from 'vitest';
import { readViewState, writeViewState, removeViewState } from './viewState.js';

// B17: view state survives restart = localStorage, same keys, with a
// one-time migration of the legacy sessionStorage copy.
describe('viewState persistence', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it('writes to localStorage (survives a cleared session) and reads back', () => {
    writeViewState('sb_search', 'tag=gapup');
    expect(window.localStorage.getItem('sb_search')).toBe('tag=gapup');
    expect(window.sessionStorage.getItem('sb_search')).toBeNull();
    window.sessionStorage.clear(); // app restart
    expect(readViewState('sb_search')).toBe('tag=gapup');
  });

  it('migrates a legacy session value once: session wins, then lives in local', () => {
    window.localStorage.setItem('sb_zoom', '1');
    window.sessionStorage.setItem('sb_zoom', '1.5'); // pre-upgrade build, this session
    expect(readViewState('sb_zoom')).toBe('1.5');
    expect(window.localStorage.getItem('sb_zoom')).toBe('1.5');
    expect(window.sessionStorage.getItem('sb_zoom')).toBeNull();
    window.sessionStorage.clear();
    expect(readViewState('sb_zoom')).toBe('1.5');
  });

  it('a write clears any legacy session copy so it cannot resurrect', () => {
    window.sessionStorage.setItem('sb_active_group', 'grp-old');
    writeViewState('sb_active_group', 'grp-new');
    expect(window.sessionStorage.getItem('sb_active_group')).toBeNull();
    expect(readViewState('sb_active_group')).toBe('grp-new');
  });

  it('removal clears both stores', () => {
    window.localStorage.setItem('sb_date_filter', '{"type":"date","date":"2026-01-01"}');
    window.sessionStorage.setItem('sb_date_filter', '{"type":"date","date":"2026-01-02"}');
    removeViewState('sb_date_filter');
    expect(window.localStorage.getItem('sb_date_filter')).toBeNull();
    expect(window.sessionStorage.getItem('sb_date_filter')).toBeNull();
    expect(readViewState('sb_date_filter')).toBeNull();
  });

  it('missing keys read as null; prefixed keys (cross-scroll / event detail) work', () => {
    expect(readViewState('sb_nope')).toBeNull();
    writeViewState('sb_cross_scroll_group-view_grp-1', '{"top":420,"zoom":1}');
    writeViewState('sb_event_detail_ev-1', '{"rowId":"r1","colId":"c2"}');
    window.sessionStorage.clear();
    expect(readViewState('sb_cross_scroll_group-view_grp-1')).toContain('420');
    expect(readViewState('sb_event_detail_ev-1')).toContain('r1');
  });
});
