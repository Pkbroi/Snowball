import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * Vite plugin: strip `crossorigin` attributes from built HTML.
 * Electron loads pages via file:// where crossorigin triggers CORS
 * checks that always fail, preventing scripts and styles from loading.
 */
function stripCrossOrigin() {
  return {
    name: 'strip-crossorigin',
    enforce: 'post',
    transformIndexHtml(html) {
      return html.replace(/ crossorigin/g, '');
    },
  };
}

/**
 * Vite plugin: drop the legacy `.woff` Inter files from the bundle.
 * @fontsource's CSS references both woff2 and woff for every weight;
 * Chromium (and Electron) always picks woff2, so the 8 `.woff` files
 * (~310 KB) are dead weight. This removes them from the emitted bundle
 * and strips their `url(...) format('woff')` entries from the CSS, so
 * no dangling references ship. (Round-2 improvement 5.)
 */
function dropWoff() {
  return {
    name: 'drop-woff',
    enforce: 'post',
    generateBundle(_options, bundle) {
      for (const [fileName, chunk] of Object.entries(bundle)) {
        if (fileName.endsWith('.woff')) {
          delete bundle[fileName];
        } else if (fileName.endsWith('.css') && chunk.type === 'asset') {
          // Minified CSS has no spaces and double quotes:
          // url(./x.woff2)format("woff2"),url(./x.woff)format("woff")
          chunk.source = chunk.source
            .replace(/,\s*url\([^)]*\.woff\)\s*format\(["']woff["']\)/g, '');
        }
      }
    },
  };
}

/**
 * Package 2 (startup): give the Inter subset faces their
 * unicode-range. @fontsource's per-subset stylesheets
 * (latin-400.css, latin-ext-400.css, …) declare the same
 * family/weight with NO unicode-range, so the browser cannot
 * subset-select and downloads BOTH files for every weight —
 * ~180 KB of latin-ext on every cold start for glyphs plain
 * English never renders. The ranges below are copied verbatim
 * from @fontsource/inter's own full-weight stylesheet (400.css),
 * which carries them; the per-subset files omit them. With the
 * ranges restored, latin-ext fetches only when a latin-ext glyph
 * actually renders. Rendering is otherwise identical (same
 * files, same weights incl. 900, font-display: swap untouched;
 * Material Symbols' block display is a different face, untouched).
 */
const INTER_UNICODE_RANGES = {
  latin: 'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD',
  'latin-ext': 'U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF',
};
function interUnicodeRange() {
  return {
    name: 'inter-unicode-range',
    enforce: 'pre',
    transform(code, id) {
      const m = id.replace(/\\/g, '/').match(/@fontsource\/inter\/(latin-ext|latin)-\d+\.css/);
      if (!m || code.includes('unicode-range')) return null;
      const range = INTER_UNICODE_RANGES[m[1]];
      if (!range) return null;
      // Insert the descriptor into the (single) @font-face block.
      const next = code.replace(/(@font-face\s*\{[^}]*?)(\})/, `$1  unicode-range: ${range};\n$2`);
      return next === code ? null : { code: next, map: null };
    },
  };
}

/**
 * Round 16: Content-Security-Policy, packaged build ONLY (apply:
 * 'build' — the dev server needs inline/eval/ws for HMR and gets no
 * CSP). The packaged app is fully offline: scripts/styles/fonts only
 * from its own files, images only embedded data:/blob: (a remote
 * <img> in imported notes can no longer phone home even if it slips
 * past the sanitiser), workers from its own files, no frames/objects/
 * forms/base hijack. style-src keeps 'unsafe-inline' because React
 * style attributes + Quill set inline styles pervasively; scripts
 * get no such allowance. connect-src allows data:/blob: for the
 * backup parser's fetch(dataURL) and object-URL reads — no http(s).
 */
export const CSP = [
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

function packagedCsp() {
  return {
    name: 'packaged-csp',
    apply: 'build',
    transformIndexHtml(html) {
      return html.replace(
        '<meta charset="UTF-8" />',
        `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`,
      );
    },
  };
}

/**
 * Round 28 C9: modulepreload the WeeklyJournal chunk. It is the
 * first screen on every launch (App.jsx already preloads the same
 * import beside initStorage), but without this the chunk was only
 * discovered after the index chunk parsed and React mounted, so
 * its fetch/parse serialised behind both. The link is relative
 * (./assets/…) like the jsx-runtime preload Vite emits itself, so
 * file:// loading is unchanged; TradeDetail/EventGrid/Quill stay
 * lazy. verify-dist pins the link's presence.
 */
function preloadWeeklyJournal() {
  return {
    name: 'preload-weekly-journal',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        const chunk = Object.keys(ctx.bundle || {})
          .find((f) => /^assets\/WeeklyJournal-[^/]+\.js$/.test(f));
        if (!chunk || html.includes(chunk)) return html;
        return html.replace(
          '</head>',
          `    <link rel="modulepreload" href="./${chunk}">\n  </head>`,
        );
      },
    },
  };
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [interUnicodeRange(), react(), stripCrossOrigin(), dropWoff(), packagedCsp(), preloadWeeklyJournal()],
  base: './',
  build: {
    assetsInlineLimit: 4096,
  },
  // Round 28 C3: pin the dev-server identity. Without strictPort,
  // a busy 5173 silently moved Vite to 5174 while Electron and
  // Playwright still loaded/waited on 5173 — i.e. whatever stale
  // server owned it. Host is loopback-only (never LAN-exposed);
  // every consumer (main.cjs, main-helpers isAppUrl, Playwright,
  // wait-on) uses the same 127.0.0.1:5173 origin.
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    watch: {
      ignored: ['**/.electron-userdata/**']
    }
  },
  preview: {
    host: '127.0.0.1',
    port: 4173,
    strictPort: true,
  }
});
