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

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), stripCrossOrigin(), dropWoff(), packagedCsp()],
  base: './',
  build: {
    assetsInlineLimit: 4096,
  },
  server: {
    watch: {
      ignored: ['**/.electron-userdata/**']
    }
  }
});
