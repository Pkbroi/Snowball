// Self-hosted Inter font — works offline in packaged Electron (no Google Fonts CDN needed).
// Latin + latin-ext subsets only: the full weight CSS pulls in cyrillic,
// greek and vietnamese files too, which the app never renders. Non-Latin
// text falls back to the system font. Package 2: the inter-unicode-range
// Vite plugin restores each subset's unicode-range (the per-subset
// fontsource CSS omits it), so latin-ext downloads only when a
// latin-ext glyph actually renders — plain English fetches latin only.
import '@fontsource/inter/latin-400.css';
import '@fontsource/inter/latin-ext-400.css';
import '@fontsource/inter/latin-500.css';
import '@fontsource/inter/latin-ext-500.css';
import '@fontsource/inter/latin-600.css';
import '@fontsource/inter/latin-ext-600.css';
import '@fontsource/inter/latin-700.css';
import '@fontsource/inter/latin-ext-700.css';
// Round 24 C-L6: matte/glass buttons specify font-weight 900 —
// import the real weight instead of faux-bold synthesis.
import '@fontsource/inter/latin-900.css';
import '@fontsource/inter/latin-ext-900.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { HashRouter } from 'react-router-dom';
import App from './App.jsx';
import './index.css';

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <HashRouter>
      <App />
    </HashRouter>
  </StrictMode>
);
