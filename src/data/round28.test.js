import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkerChannel } from './workerChannel.js';
import { createGenerationMap } from './generationMap.js';
import helpers from '../../main-helpers.cjs';
import verifyDist from '../../scripts/verify-dist.cjs';
import viteConfig, { CSP } from '../../vite.config.js';

// Round 28 SHELL (scan C1/C3/C7/C8/C9/C10/C11 mechanisms).

class FakeWorker {
  constructor(handler) { this.handler = handler; this.received = []; }
  postMessage(msg) { this.received.push(msg); this.handler(this, msg); }
  reply(msg) { this.onmessage?.({ data: msg }); }
  terminate() {}
}

describe('C7 WorkerChannel queue bound', () => {
  it('rejects overflow with WORKER_QUEUE_FULL, never a dispatchable call', async () => {
    const channel = new WorkerChannel({
      name: 'fake', maxConcurrent: 1, maxQueue: 2, timeoutMs: 5000,
      createWorker: () => new FakeWorker(() => {}), // stuck worker
    });
    const p1 = channel.call({ n: 1 }); // dispatched
    const p2 = channel.call({ n: 2 }); // queued
    const p3 = channel.call({ n: 3 }); // queued (full)
    await expect(channel.call({ n: 4 })).rejects.toMatchObject({ code: 'WORKER_QUEUE_FULL' });
    expect(channel.getStats()).toMatchObject({ maxQueue: 2, queued: 2, queueFull: 1 });
    // The admitted calls are untouched by the rejection.
    expect(channel.getStats().active).toBe(1);
    void p1; void p2; void p3;
  });

  it('maxQueue 0 still admits calls that can dispatch immediately', async () => {
    const channel = new WorkerChannel({
      name: 'fake', maxConcurrent: 1, maxQueue: 0, timeoutMs: 5000,
      createWorker: () => new FakeWorker((w, msg) => w.reply({ id: msg.id, ok: msg.n })),
    });
    await expect(channel.call({ n: 1 })).resolves.toMatchObject({ ok: 1 });
  });
});

describe('C8 bounded generation map', () => {
  it('pruning never resurrects a captured generation', () => {
    const g = createGenerationMap({ max: 3 });
    const capturedFresh = g.get('a'); // absent id reads the floor
    g.bump('a'); // deleted
    // Prune 'a' out with other bumps, then recreate it: the
    // pre-delete capture must still mismatch (the plain-Map
    // counter reset to 0 and matched — the resurrection bug).
    g.bump('b'); g.bump('c'); g.bump('d'); g.bump('e');
    expect(g.size).toBeLessThanOrEqual(3);
    expect(g.get('a')).not.toBe(capturedFresh);
    const capturedB = g.get('b');
    g.bump('f'); g.bump('g'); g.bump('h'); // prune b/c/d…
    expect(g.get('b')).not.toBe(capturedB);
  });

  it('clear() invalidates every prior capture and bounds size', () => {
    const g = createGenerationMap({ max: 2 });
    g.bump('x');
    const cx = g.get('x');
    const cAbsent = g.get('never-seen');
    g.clear();
    expect(g.size).toBe(0);
    expect(g.get('x')).not.toBe(cx);
    expect(g.get('never-seen')).not.toBe(cAbsent);
    // Untouched captures still match (old semantics preserved).
    const c2 = g.get('y');
    g.bump('z');
    expect(g.get('y')).toBe(c2);
  });
});

describe('C10 sleep blocker scope', () => {
  const { sleepBlockerDecision } = helpers;
  it('holds only focused + visible + not long-idle', () => {
    expect(sleepBlockerDecision({ focused: true, visible: true, minimized: false, idleSeconds: 0 })).toBe(true);
    expect(sleepBlockerDecision({ focused: false, visible: true, minimized: false, idleSeconds: 0 })).toBe(false);
    expect(sleepBlockerDecision({ focused: true, visible: false, minimized: false, idleSeconds: 0 })).toBe(false);
    expect(sleepBlockerDecision({ focused: true, visible: true, minimized: true, idleSeconds: 0 })).toBe(false);
    expect(sleepBlockerDecision({ focused: true, visible: true, minimized: false, idleSeconds: 1800 })).toBe(false);
    expect(sleepBlockerDecision({ focused: true, visible: true, minimized: false, idleSeconds: 1799 })).toBe(true);
    // Unknown idle time keeps the focused+visible scope.
    expect(sleepBlockerDecision({ focused: true, visible: true, minimized: false, idleSeconds: null })).toBe(true);
  });
});

describe('C3/C9 vite identity + CSP export', () => {
  it('dev/preview servers are loopback strict-port pinned', () => {
    expect(viteConfig.server).toMatchObject({ host: '127.0.0.1', port: 5173, strictPort: true });
    expect(viteConfig.preview).toMatchObject({ host: '127.0.0.1', port: 4173, strictPort: true });
  });
  it('exported CSP equals the verify-dist pin verbatim', () => {
    expect(CSP).toBe(verifyDist.EXPECTED_CSP);
  });
});

// C1: build a minimal good fixture tree, then mutate one pin at a
// time and require verify-dist to name it.
function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'snowball-verify-'));
  const realPkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(realPkg));
  for (const f of ['main.cjs', 'main-helpers.cjs', 'preload.cjs']) {
    fs.writeFileSync(path.join(root, f), '// shell\n');
  }
  fs.mkdirSync(path.join(root, 'build'));
  fs.writeFileSync(path.join(root, 'build', 'icon.png'), 'png');
  fs.copyFileSync(path.join(process.cwd(), 'vite.config.js'), path.join(root, 'vite.config.js'));
  const assets = path.join(root, 'dist', 'assets');
  fs.mkdirSync(assets, { recursive: true });
  const names = [
    'index-aaaaaaaa.js', 'index-aaaaaaaa.css', 'WeeklyJournal-aaaaaaaa.js',
    'EventGrid-aaaaaaaa.js', 'TradeDetail-aaaaaaaa.js',
    'backupWorker-aaaaaaaa.js', 'imageWorker-aaaaaaaa.js',
    'jsx-runtime-aaaaaaaa.js', 'material-symbols-aaaaaaaa.woff2',
  ];
  for (const n of names) fs.writeFileSync(path.join(assets, n), 'x');
  // index chunk references the lazy/worker chunks by hashed name.
  fs.writeFileSync(path.join(assets, 'index-aaaaaaaa.js'),
    names.filter((n) => n.endsWith('.js')).join(' '));
  fs.writeFileSync(path.join(root, 'dist', 'icon.png'), 'png');
  fs.writeFileSync(path.join(root, 'dist', 'index.html'), [
    '<!DOCTYPE html><head>',
    `<meta http-equiv="Content-Security-Policy" content="${verifyDist.EXPECTED_CSP}" />`,
    '<script type="module" src="./assets/index-aaaaaaaa.js"></script>',
    '<link rel="modulepreload" href="./assets/jsx-runtime-aaaaaaaa.js">',
    '<link rel="modulepreload" href="./assets/WeeklyJournal-aaaaaaaa.js">',
    '<link rel="stylesheet" href="./assets/index-aaaaaaaa.css">',
    '</head><body></body>',
  ].join('\n'));
  return root;
}
const problemsOf = (root) => verifyDist.collectProblems(root).problems;
const mutatePkg = (root, fn) => {
  const file = path.join(root, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
  fn(pkg);
  fs.writeFileSync(file, JSON.stringify(pkg));
};

describe('C1 verify-dist exact pins', () => {
  it('accepts the good fixture', () => {
    expect(problemsOf(makeFixture())).toEqual([]);
  });
  it('rejects deleteAppDataOnUninstall flip (journal deletion)', () => {
    const root = makeFixture();
    mutatePkg(root, (pkg) => { pkg.build.nsis.deleteAppDataOnUninstall = true; });
    expect(problemsOf(root).join('\n')).toMatch(/deleteAppDataOnUninstall/);
  });
  it('rejects requestedExecutionLevel / languages / artifact drift', () => {
    const root = makeFixture();
    mutatePkg(root, (pkg) => {
      pkg.build.win.requestedExecutionLevel = 'requireAdministrator';
      pkg.build.electronLanguages = ['en-US', 'de'];
      pkg.build.portable.artifactName = 'Snowball.exe';
    });
    const out = problemsOf(root).join('\n');
    expect(out).toMatch(/requestedExecutionLevel/);
    expect(out).toMatch(/electronLanguages/);
    expect(out).toMatch(/portable\.artifactName/);
  });
  it('rejects a widened build.files allowlist', () => {
    const root = makeFixture();
    mutatePkg(root, (pkg) => { pkg.build.files.push('**/*'); });
    expect(problemsOf(root).join('\n')).toMatch(/build\.files must be the exact allowlist/);
  });
  it('rejects a missing referenced lazy chunk / worker', () => {
    const root = makeFixture();
    fs.rmSync(path.join(root, 'dist', 'assets', 'WeeklyJournal-aaaaaaaa.js'));
    expect(problemsOf(root).join('\n')).toMatch(/WeeklyJournal/);
    const root2 = makeFixture();
    fs.rmSync(path.join(root2, 'dist', 'assets', 'backupWorker-aaaaaaaa.js'));
    expect(problemsOf(root2).join('\n')).toMatch(/backupWorker/);
  });
  it('rejects CSP widening in the HTML and at the source', () => {
    const root = makeFixture();
    const htmlFile = path.join(root, 'dist', 'index.html');
    fs.writeFileSync(htmlFile, fs.readFileSync(htmlFile, 'utf8')
      .replace("script-src 'self' file:", "script-src 'self' file: 'unsafe-eval' *"));
    expect(problemsOf(root).join('\n')).toMatch(/not the pinned policy verbatim/);
    const root2 = makeFixture();
    const viteFile = path.join(root2, 'vite.config.js');
    fs.writeFileSync(viteFile, fs.readFileSync(viteFile, 'utf8')
      .replace('"connect-src \'self\' file: data: blob:"', '"connect-src \'self\' file: data: blob: https:"'));
    expect(problemsOf(root2).join('\n')).toMatch(/vite\.config\.js CSP/);
  });
  it('rejects a missing WeeklyJournal modulepreload and full-size icon font', () => {
    const root = makeFixture();
    const htmlFile = path.join(root, 'dist', 'index.html');
    fs.writeFileSync(htmlFile, fs.readFileSync(htmlFile, 'utf8')
      .replace('<link rel="modulepreload" href="./assets/WeeklyJournal-aaaaaaaa.js">\n', ''));
    expect(problemsOf(root).join('\n')).toMatch(/modulepreload/);
    const root2 = makeFixture();
    fs.writeFileSync(path.join(root2, 'dist', 'assets', 'material-symbols-aaaaaaaa.woff2'),
      Buffer.alloc(200 * 1024));
    expect(problemsOf(root2).join('\n')).toMatch(/full font shipped/);
  });
});
