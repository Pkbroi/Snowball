import { describe, it, expect, vi, beforeEach } from 'vitest';
import { sanitizeRichTextHtml, richTextClipboardMatchers } from './sanitizeHtml.js';
import { trackDownload, onDownloadDone, pendingDownloadCount } from './downloadFeedback.js';
import { isImageSizeAllowed, MAX_IMAGE_DIMENSION } from './exportChart.js';
import helpers from '../../main-helpers.cjs';
import pkg from '../../package.json';

const {
  isAppUrl, externalHttpsUrl, menuTemplate, isBlockedShortcut,
  resolveWindowState, crashDecision, MIN_WIDTH, MIN_HEIGHT,
} = helpers;

describe('round 16 sanitiser into editors', () => {
  it('strips remote img, handlers, http/file/javascript links; keeps Quill HTML', () => {
    const out = sanitizeRichTextHtml(
      '<p class="ql-align-center evil" onclick="x()">hi <strong>bold</strong></p>'
      + '<img src="https://evil.example/x.png" onerror="x()">'
      + '<img src="data:image/png;base64,AAAA" alt="ok" width="800">'
      + '<a href="http://example.com">http</a><a href="https://example.com">https</a>'
      + '<a href="javascript:x()">js</a><a href="file:///etc/passwd">f</a>'
      + '<script>alert(1)</script><video autoplay src="https://evil.example/v.mp4"></video>',
    );
    expect(out).not.toContain('evil.example');
    expect(out).not.toContain('onerror');
    expect(out).not.toContain('onclick');
    expect(out).not.toContain('http://');
    expect(out).not.toContain('javascript:');
    expect(out).not.toContain('file:');
    expect(out).not.toContain('<script');
    expect(out).not.toContain('autoplay');
    expect(out).toContain('data:image/png');
    expect(out).toContain('width="800"');
    expect(out).toContain('<strong>bold</strong>');
    expect(out).toContain('ql-align-center');
    expect(out).toContain('https://example.com');
  });

  it('clipboard matchers drop remote images and non-https links, keep data images', () => {
    class FakeDelta { constructor(ops = []) { this.ops = ops; } }
    const matchers = Object.fromEntries(richTextClipboardMatchers(FakeDelta));
    const imgNode = (src) => ({ getAttribute: () => src });
    const delta = new FakeDelta([{ insert: { image: 'x' } }]);
    expect(matchers.img(imgNode('https://evil.example/x.png'), delta).ops).toEqual([]);
    expect(matchers.img(imgNode('data:image/png;base64,AAAA'), delta)).toBe(delta);
    const linkDelta = new FakeDelta([{ insert: 't', attributes: { link: 'http://x', bold: true } }]);
    const cleaned = matchers.a(imgNode('http://example.com'), linkDelta);
    expect(cleaned.ops[0].attributes).toEqual({ bold: true });
    expect(matchers.a(imgNode('https://example.com'), linkDelta)).toBe(linkDelta);
  });
});

describe('round 16 main-helpers', () => {
  it('isAppUrl: exact packaged path, dev origin only', () => {
    const opts = { isDev: false, appIndexPath: 'C:\\Snowball\\dist\\index.html', platform: 'win32' };
    expect(isAppUrl('file:///C:/Snowball/dist/index.html#/week/1', opts)).toBe(true);
    expect(isAppUrl('file:///C:/other/dist/index.html', opts)).toBe(false);
    expect(isAppUrl('https://example.com', opts)).toBe(false);
    expect(isAppUrl('file:///etc/passwd', opts)).toBe(false);
    expect(isAppUrl('http://localhost:5173/#/x', { isDev: true, appIndexPath: '' })).toBe(true);
    expect(isAppUrl('http://localhost:9999/', { isDev: true, appIndexPath: '' })).toBe(false);
  });

  it('externalHttpsUrl: https only, no credentials', () => {
    expect(externalHttpsUrl('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
    expect(externalHttpsUrl('http://example.com')).toBeNull();
    expect(externalHttpsUrl('https://trusted@evil.example/')).toBeNull();
    expect(externalHttpsUrl('mailto:a@b.c')).toBeNull();
    expect(externalHttpsUrl('javascript:alert(1)')).toBeNull();
    expect(externalHttpsUrl('not a url')).toBeNull();
  });

  it('menu is edit roles only packaged; dev keeps View', () => {
    const roles = menuTemplate(false).flatMap((m) => m.submenu.map((i) => i.role).filter(Boolean));
    expect(roles).toEqual(['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll']);
    expect(menuTemplate(true).map((m) => m.label)).toEqual(['Edit', 'View']);
  });

  it('blocked shortcuts: reload/devtools packaged, app zoom chords pass', () => {
    const key = (k, extra = {}) => ({ type: 'keyDown', key: k, ...extra });
    expect(isBlockedShortcut(key('r', { control: true }), false)).toBe(true);
    expect(isBlockedShortcut(key('F5'), false)).toBe(true);
    expect(isBlockedShortcut(key('I', { control: true, shift: true }), false)).toBe(true);
    expect(isBlockedShortcut(key('=', { control: true }), false)).toBe(false);
    expect(isBlockedShortcut(key('-', { control: true }), false)).toBe(false);
    expect(isBlockedShortcut(key('n', { control: true }), false)).toBe(false);
    expect(isBlockedShortcut(key('r', { control: true }), true)).toBe(false);
    expect(isBlockedShortcut({ type: 'keyUp', key: 'F5' }, false)).toBe(false);
  });

  it('window state: defaults, clamps, off-screen monitor falls back', () => {
    const displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1040 } }];
    const dflt = resolveWindowState(null, displays);
    expect(dflt).toMatchObject({ width: 1280, height: 800, maximized: false });
    expect(resolveWindowState({ x: 100, y: 50, width: 400, height: 300 }, displays))
      .toMatchObject({ x: 100, y: 50, width: MIN_WIDTH, height: MIN_HEIGHT });
    const off = resolveWindowState({ x: 5000, y: 3000, width: 1200, height: 700, maximized: true }, displays);
    expect(off.x).toBeLessThan(1920);
    expect(off.y).toBeLessThan(1040);
    expect(off.maximized).toBe(true);
    expect(resolveWindowState('garbage', []).width).toBe(1280);
  });

  it('crash loop guard counts inside the window only', () => {
    const now = 1_000_000_000;
    expect(crashDecision(null, now)).toMatchObject({ count: 1, suggestDisableGpu: false });
    expect(crashDecision({ count: 1, at: now - 1000 }, now))
      .toMatchObject({ count: 2, suggestDisableGpu: true });
    expect(crashDecision({ count: 5, at: now - 11 * 60 * 1000 }, now).count).toBe(1);
  });
});

describe('round 16 download feedback', () => {
  beforeEach(() => { delete window.snowballDownloads; });

  it('revokes on shell done (filename match), not before', () => {
    let listener = null;
    window.snowballDownloads = { onDone: (cb) => { listener = cb; return () => {}; } };
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const before = pendingDownloadCount();
    trackDownload('blob:round16-a', 'snowball-backup-2026-12-25.json');
    expect(pendingDownloadCount()).toBe(before + 1);
    expect(revoke).not.toHaveBeenCalledWith('blob:round16-a');
    listener({ filename: 'snowball-backup-2026-12-25.json', path: '/tmp/x.json', state: 'completed' });
    expect(revoke).toHaveBeenCalledWith('blob:round16-a');
    expect(pendingDownloadCount()).toBe(before);
    revoke.mockRestore();
  });

  it('onDownloadDone is a no-op without the bridge', () => {
    expect(typeof onDownloadDone(() => {})).toBe('function');
  });
});

describe('round 16 image dimension cap + packaging pins', () => {
  it('caps side and total pixels', () => {
    expect(isImageSizeAllowed(3840, 2160)).toBe(true);
    expect(isImageSizeAllowed(MAX_IMAGE_DIMENSION + 1, 10)).toBe(false);
    expect(isImageSizeAllowed(12000, 12000)).toBe(false); // 144MP
    expect(isImageSizeAllowed(0, 100)).toBe(false);
  });

  it('version real, fuses hardened, shell files packaged', () => {
    expect(pkg.version).not.toBe('0.0.0');
    expect(pkg.build.electronFuses).toMatchObject({
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      enableEmbeddedAsarIntegrityValidation: true,
      onlyLoadAppFromAsar: true,
    });
    expect(pkg.build.files).toEqual(expect.arrayContaining(['main.cjs', 'main-helpers.cjs', 'preload.cjs']));
    expect(pkg.build.nsis.artifactName).toContain('${version}');
    expect(pkg.build.portable.artifactName).toContain('${version}');
  });
});
