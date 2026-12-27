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
 * silently drop it — CSP present in the built HTML (and no http(s)
 * image/connect source), a real version, Electron fuses configured,
 * and main/preload/helpers all in the packaged file list.
 */
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const dist = path.join(root, 'dist');
const indexHtml = path.join(dist, 'index.html');
const assets = path.join(dist, 'assets');

const problems = [];
if (!fs.existsSync(indexHtml)) problems.push('dist/index.html missing');
if (!fs.existsSync(assets) || fs.readdirSync(assets).filter((f) => f.endsWith('.js')).length === 0) {
  problems.push('dist/assets/*.js missing');
}

if (fs.existsSync(indexHtml)) {
  const html = fs.readFileSync(indexHtml, 'utf8');
  const csp = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1] || '';
  if (!csp) problems.push('CSP meta missing from dist/index.html (packaged build must carry it)');
  if (csp && !/img-src[^;]*data:/.test(csp)) problems.push('CSP img-src must allow data: (notes images)');
  if (/https?:/.test(csp)) problems.push('CSP must not allow any http(s) source (offline app)');
  if (/script-src[^;]*'unsafe-inline'/.test(csp)) problems.push("CSP script-src must not allow 'unsafe-inline'");
}

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
if (!pkg.version || pkg.version === '0.0.0') problems.push(`package version is not real (${pkg.version})`);
// Round 25 C-L10: pin packaging identity + CSP directives, not
// just CSP presence — a silent appId/target/icon/CSP widening
// must fail the build here.
if (pkg.build?.appId !== 'com.snowball.tradingjournal') problems.push(`build.appId changed (${pkg.build?.appId})`);
if (pkg.build?.asar === false) problems.push('build.asar must not be disabled');
const winTargets = pkg.build?.win?.target || [];
for (const t of ['nsis', 'portable']) {
  if (!winTargets.includes(t)) problems.push(`build.win.target must include ${t}`);
}
if (!pkg.build?.icon || !fs.existsSync(path.join(root, pkg.build.icon))) {
  problems.push(`build.icon missing on disk (${pkg.build?.icon})`);
}
if (fs.existsSync(indexHtml)) {
  const html2 = fs.readFileSync(indexHtml, 'utf8');
  const csp2 = html2.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1] || '';
  for (const dir of ['default-src', 'script-src', 'img-src', 'connect-src', 'worker-src', 'object-src', 'base-uri']) {
    if (!new RegExp(`(^|;)\\s*${dir}\\s`).test(csp2)) problems.push(`CSP missing ${dir} directive`);
  }
  if (/worker-src[^;]*\*/.test(csp2) || /connect-src[^;]*\*/.test(csp2)) {
    problems.push('CSP worker-src/connect-src must not allow *');
  }
}
const fuses = pkg.build?.electronFuses || {};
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
const files = pkg.build?.files || [];
for (const f of ['main.cjs', 'main-helpers.cjs', 'preload.cjs']) {
  if (!files.includes(f)) problems.push(`build.files must include ${f}`);
  if (!fs.existsSync(path.join(root, f))) problems.push(`${f} missing on disk`);
}

if (problems.length > 0) {
  console.error(`verify-dist FAILED:\n - ${problems.join('\n - ')}`);
  process.exit(1);
}
console.log(`verify-dist OK: ${indexHtml} + ${fs.readdirSync(assets).length} asset(s), CSP + fuses + version ${pkg.version} pinned`);
