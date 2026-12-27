// Round 25 — residue (scan 2026-12-27 remaining LOWs). Pure halves
// here; UI behaviour pinned by tests/stability-round-25.spec.js +
// search-matching-cells.
import { describe, it, expect, afterEach } from 'vitest';
import { handleKbNav } from '../utils/kbNav.js';
import { sanitizeDownloadName } from './downloadFeedback.js';
import helpers from '../../main-helpers.cjs';

const { externalHttpsUrl, isPrivateHost, isBlockedShortcut } = helpers;

describe('kbNav search gaps wrap (round 23 B12 regression)', () => {
  afterEach(() => { document.body.innerHTML = ''; });
  it('ArrowRight past mounted gaps wraps to next row; ArrowDown picks nearest', () => {
    document.body.innerHTML = `
      <div data-kb-scope data-kb-rows="2" data-kb-cols="5">
        <div data-kb-cell data-kb-row="0" data-kb-col="0" tabindex="0" id="a"></div>
        <div data-kb-gap data-kb-row="0" data-kb-col="1"></div>
        <div data-kb-cell data-kb-row="0" data-kb-col="2" tabindex="-1" id="b"></div>
        <div data-kb-gap data-kb-row="0" data-kb-col="3"></div>
        <div data-kb-gap data-kb-row="0" data-kb-col="4"></div>
        <div data-kb-gap data-kb-row="1" data-kb-col="0"></div>
        <div data-kb-cell data-kb-row="1" data-kb-col="1" tabindex="-1" id="c"></div>
        <div data-kb-gap data-kb-row="1" data-kb-col="2"></div>
        <div data-kb-gap data-kb-row="1" data-kb-col="3"></div>
        <div data-kb-cell data-kb-row="1" data-kb-col="4" tabindex="-1" id="d"></div>
      </div>`;
    for (const el of document.querySelectorAll('[data-kb-cell]')) {
      el.scrollIntoView = () => {};
    }
    const press = (key) => handleKbNav({
      key, target: document.activeElement, preventDefault() {},
    });
    document.getElementById('b').focus();
    expect(press('ArrowRight')).toBe(true);
    expect(document.activeElement.id).toBe('c'); // wrapped over gaps
    document.getElementById('b').focus();
    expect(press('ArrowDown')).toBe(true);
    expect(document.activeElement.id).toBe('c'); // nearest present below
    document.getElementById('c').focus();
    expect(press('ArrowLeft')).toBe(true);
    expect(document.activeElement.id).toBe('b'); // wrap back over gap
  });
});

describe('C-L12 external-open hosts + shortcuts', () => {
  it('blocks localhost/private/intranet https', () => {
    for (const u of [
      'https://localhost/admin', 'https://127.0.0.1/', 'https://10.0.0.5/',
      'https://192.168.1.1/', 'https://172.16.0.9/', 'https://[::1]/',
      'https://printer.local/', 'https://169.254.1.1/',
    ]) expect(externalHttpsUrl(u), u).toBeNull();
    expect(externalHttpsUrl('https://example.com/x')).toBe('https://example.com/x');
    expect(isPrivateHost('8.8.8.8')).toBe(false);
    expect(isPrivateHost('172.32.0.1')).toBe(false);
  });
  it('blocks F11 and Ctrl+W packaged, not dev', () => {
    const key = (k, extra = {}) => ({ type: 'keyDown', key: k, ...extra });
    expect(isBlockedShortcut(key('F11'), false)).toBe(true);
    expect(isBlockedShortcut(key('w', { control: true }), false)).toBe(true);
    expect(isBlockedShortcut(key('F11'), true)).toBe(false);
    expect(isBlockedShortcut(key('w'), false)).toBe(false);
  });
});

describe('C-L18 download name hygiene', () => {
  it('caps length, trims trailing dots/spaces, forces .png', () => {
    expect(sanitizeDownloadName('Snowball Event... .png')).toBe('Snowball Event.png');
    expect(sanitizeDownloadName('a/b:c.png')).toBe('a-b-c.png');
    expect(sanitizeDownloadName('x'.repeat(300))).toHaveLength(180);
    expect(sanitizeDownloadName('')).toBe('Snowball chart.png');
    expect(sanitizeDownloadName('chart.jpg')).toBe('chart.jpg.png');
  });
});
