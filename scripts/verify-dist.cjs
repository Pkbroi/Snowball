/**
 * verify-dist — packaging guard for `npm run electron:build`.
 *
 * electron-builder does NOT run the Vite build itself, so running it with
 * a deleted/stale dist/ silently packaged an exe with no app files in it
 * (v2: the window opened to a black screen because dist/index.html did
 * not exist inside the asar). This script runs after `vite build` and
 * fails the build loudly if the renderer output is missing.
 *
 * Round 16: also pins the shell hardening so a future edit cannot
 * silently drop it — CSP present in the built HTML, a real version,
 * Electron fuses configured, and main/preload/helpers packaged.
 *
 * Round 28 (scan C1): the pins that protect user data and the shipped
 * identity are now exact, not presence-only —
 *  - nsis.deleteAppDataOnUninstall === false (a flip to true would
 *    delete the journal in userData on uninstall),
 *    win.requestedExecutionLevel === 'asInvoker', electronLanguages,
 *    product/artifact names, win targets and build.files as an exact
 *    allowlist (an extra entry would package the repo);
 *  - every asset referenced by dist/index.html (script/CSS/
 *    modulepreload) and every hashed chunk/worker/font named inside
 *    the built JS/CSS must exist non-empty on disk — a partial/stale
 *    dist missing WeeklyJournal or a worker chunk fails here;
 *  - the CSP in the built HTML must equal the pinned string below
 *    verbatim, and vite.config.js's exported CSP must equal it too,
 *    so neither side can widen silently (unsafe-eval, a `*`, a wider
 *    connect-src all fail);
 *  - the WeeklyJournal modulepreload (round 28 C9) is present, the
 *    window icon dist/icon.png exists, and the Material Symbols font
 *    is the subset (a silent fallback to the full 1.1 MB font fails).
 *
 * Exported for unit tests (round28.test.js builds fixture trees and
 * mutates one pin at a time); running it directly is the build gate.
 */
const fs = require('fs');
const path = require('path');

const EXPECTED_CSP = [
  "default-src 'none'",
  "script-src 'self' file:",
  "style-src 'self' file: 'unsafe-inline'",
  "img-src 'self' file: data: blob:",
  "font-src 'self' file: data:",
  "connect-src 'self' file: data: blob:",
  "worker-src 'self' file: blob:",
  "child-src 'self' file: blob:",
  "media-src 'self' file: data: blob:",
  "object-src 'none'",
  "frame-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "manifest-src 'none'",
].join('; ');

const EXPECTED_FILES = [
  'dist/**/*',
  'main.cjs',
  'main-helpers.cjs',
  'preload.cjs',
  '!**/node_modules/**',
];

// Lazy chunks / workers the app cannot run without. Hashed names
// change per build, so these pin by prefix; the referenced-asset
// scan below pins the exact hashed names the build emitted.
const REQUIRED_ASSET_PREFIXES = [
  'index-', 'WeeklyJournal-', 'EventGrid-', 'TradeDetail-',
  'backupWorker-', 'imageWorker-', 'jsx-runtime-',
];
const MATERIAL_FONT_MAX_BYTES = 64 * 1024; // subset ~6.5 KB; full font 1.1 MB

const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function collectProblems(root) {
  const problems = [];
  const dist = path.join(root, 'dist');
  const indexHtml = path.join(dist, 'index.html');
  const assetsDir = path.join(dist, 'assets');
  const assetNames = fs.existsSync(assetsDir) ? fs.readdirSync(assetsDir) : [];

  if (!fs.existsSync(indexHtml)) problems.push('dist/index.html missing');
  if (!assetNames.some((f) => f.endsWith('.js'))) {
    problems.push('dist/assets/*.js missing');
  }
  for (const prefix of REQUIRED_ASSET_PREFIXES) {
    if (!assetNames.some((f) => f.startsWith(prefix) && f.endsWith('.js'))) {
      problems.push(`dist/assets/${prefix}*.js missing (required chunk/worker)`);
    }
  }
  if (!assetNames.some((f) => f.startsWith('index-') && f.endsWith('.css'))) {
    problems.push('dist/assets/index-*.css missing');
  }
  const material = assetNames.find((f) => f.startsWith('material-symbols-') && f.endsWith('.woff2'));
  if (!material) {
    problems.push('dist/assets/material-symbols-*.woff2 missing');
  } else if (fs.statSync(path.join(assetsDir, material)).size > MATERIAL_FONT_MAX_BYTES) {
    problems.push('material-symbols font is oversize — the full font shipped instead of the subset');
  }
  const windowIcon = path.join(dist, 'icon.png');
  if (!fs.existsSync(windowIcon) || fs.statSync(windowIcon).size === 0) {
    problems.push('dist/icon.png missing/empty (window icon, main.cjs)');
  }

  let html = '';
  if (fs.existsSync(indexHtml)) {
    html = fs.readFileSync(indexHtml, 'utf8');
    const csp = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1] || '';
    if (!csp) {
      problems.push('CSP meta missing from dist/index.html (packaged build must carry it)');
    } else if (csp !== EXPECTED_CSP) {
      problems.push(`CSP in dist/index.html is not the pinned policy verbatim (got: ${csp})`);
    }
    for (const m of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
      const ref = m[1];
      if (/^(https?:)?\/\//.test(ref)) {
        problems.push(`dist/index.html references a remote asset (${ref})`);
        continue;
      }
      if (/^(data:|blob:|#)/.test(ref)) continue;
      const file = path.join(dist, ref.replace(/^\.\//, ''));
      if (!fs.existsSync(file) || fs.statSync(file).size === 0) {
        problems.push(`dist/index.html references missing/empty asset ${ref}`);
      }
    }
    // Round 28 C9: journal chunk modulepreloaded so its fetch/parse
    // overlaps the index chunk instead of starting after React mounts.
    if (!/<link rel="modulepreload" href="\.\/assets\/WeeklyJournal-[^"]+\.js">/.test(html)) {
      problems.push('dist/index.html has no WeeklyJournal modulepreload');
    }
  }

  // Every hashed asset named inside the built HTML/JS/CSS (lazy
  // chunks, workers, fonts) must exist — a stale/partial dist that
  // kept an old index but lost a chunk fails here, not on the
  // user's machine as a blank screen.
  const hashedRef = /[A-Za-z0-9][A-Za-z0-9_.-]*-[A-Za-z0-9_-]{8}\.(?:js|css|woff2)/g;
  const referenced = new Set();
  const scanText = (text) => { for (const m of text.matchAll(hashedRef)) referenced.add(m[0]); };
  scanText(html);
  for (const name of assetNames) {
    if (/\.(js|css)$/.test(name)) scanText(fs.readFileSync(path.join(assetsDir, name), 'utf8'));
  }
  for (const ref of referenced) {
    const file = path.join(assetsDir, ref);
    if (!fs.existsSync(file) || fs.statSync(file).size === 0) {
      problems.push(`built bundle references missing/empty asset ${ref}`);
    }
  }

  // vite.config.js's exported CSP must equal the pin too, so the
  // policy cannot be widened at the source and rebuilt past here.
  const viteConfig = path.join(root, 'vite.config.js');
  if (!fs.existsSync(viteConfig)) {
    problems.push('vite.config.js missing');
  } else {
    const src = fs.readFileSync(viteConfig, 'utf8');
    const block = src.match(/export const CSP = \[([\s\S]*?)\]\.join/)?.[1] || '';
    const directives = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    if (directives.join('; ') !== EXPECTED_CSP) {
      problems.push('vite.config.js CSP does not equal the pinned policy verbatim');
    }
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (!pkg.version || pkg.version === '0.0.0') problems.push(`package version is not real (${pkg.version})`);
  const build = pkg.build || {};
  if (build.appId !== 'com.snowball.tradingjournal') problems.push(`build.appId changed (${build.appId})`);
  if (build.productName !== 'Snowball Trading Journal') problems.push(`build.productName changed (${build.productName})`);
  if (build.asar === false) problems.push('build.asar must not be disabled');
  if (build.icon !== 'build/icon.png' || !fs.existsSync(path.join(root, build.icon || ''))) {
    problems.push(`build.icon must be build/icon.png on disk (${build.icon})`);
  }
  if (!eq(build.win?.target, ['nsis', 'portable'])) {
    problems.push(`build.win.target must be exactly [nsis, portable] (got ${JSON.stringify(build.win?.target)})`);
  }
  if (build.win?.requestedExecutionLevel !== 'asInvoker') {
    problems.push(`build.win.requestedExecutionLevel must be asInvoker (got ${build.win?.requestedExecutionLevel})`);
  }
  if (!eq(build.electronLanguages, ['en-US'])) {
    problems.push(`build.electronLanguages must be exactly [en-US] (got ${JSON.stringify(build.electronLanguages)})`);
  }
  const nsis = build.nsis || {};
  if (nsis.deleteAppDataOnUninstall !== false) {
    problems.push(`build.nsis.deleteAppDataOnUninstall must be false — true deletes the journal on uninstall (got ${nsis.deleteAppDataOnUninstall})`);
  }
  for (const [key, want] of Object.entries({
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: 'Snowball Journal',
    runAfterFinish: true,
    artifactName: 'Snowball Trading Journal Setup ${version}.${ext}',
  })) {
    if (nsis[key] !== want) problems.push(`build.nsis.${key} must be ${JSON.stringify(want)} (got ${JSON.stringify(nsis[key])})`);
  }
  if (build.portable?.artifactName !== 'Snowball Trading Journal ${version}.${ext}') {
    problems.push(`build.portable.artifactName changed (${build.portable?.artifactName})`);
  }
  if (!eq(build.files, EXPECTED_FILES)) {
    problems.push(`build.files must be the exact allowlist ${JSON.stringify(EXPECTED_FILES)} (got ${JSON.stringify(build.files)})`);
  }
  const fuses = build.electronFuses || {};
  for (const [key, want] of Object.entries({
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    enableCookieEncryption: true,
    grantFileProtocolExtraPrivileges: true,
  })) {
    if (fuses[key] !== want) problems.push(`electronFuses.${key} must be ${want} (got ${fuses[key]})`);
  }
  for (const f of ['main.cjs', 'main-helpers.cjs', 'preload.cjs']) {
    if (!fs.existsSync(path.join(root, f))) problems.push(`${f} missing on disk`);
  }
  return { problems, pkg, assetCount: assetNames.length, indexHtml };
}

if (require.main === module) {
  const root = path.join(__dirname, '..');
  const { problems, pkg, assetCount, indexHtml } = collectProblems(root);
  if (problems.length > 0) {
    console.error(`verify-dist FAILED:\n - ${problems.join('\n - ')}`);
    process.exit(1);
  }
  console.log(`verify-dist OK: ${indexHtml} + ${assetCount} asset(s), CSP + fuses + packaging pins + version ${pkg.version} pinned`);
}

module.exports = { collectProblems, EXPECTED_CSP, EXPECTED_FILES };
