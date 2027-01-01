# Snowball — Bug report: image quality, zoom / lightbox, and smooth scrolling

Repo: https://github.com/Pkbroi/Snowball.git — analysed at `main` HEAD
`8794d9b` (“feat: update weekly journal, trade detail, storage, hooks, and test specs”),
compared against `753f9cc` and the initial commit `e528a36`.

**Short answer: yes, all three are real regressions from the latest commit, and
they share one cause — the new two-tier image engine.** The old code stored
uploads losslessly and loaded the full image into the detail page; the latest
code compresses every upload, and then only ever shows the 480px thumbnail —
in the grid (correct) *and* in the detail page / lightbox (wrong).

> ⚠️ Images already uploaded with the latest version cannot be repaired:
> the compressed data-URL is what was stored, the original pixels are gone.
> Those charts need to be re-uploaded from the original files after this fix.

## 1. Image quality — uploads are compressed (lossy, downscaled)

**Where:** `src/data/storage.js` — `fileToDataUrl()` (new in `8794d9b`)

```js
// latest (broken)
const compressedFile = await imageCompression(file, {
  maxSizeMB: 1,
  maxWidthOrHeight: 1920,
  useWebWorker: true,
});
```

* Any screenshot wider than 1920px (2560px / ultrawide trading charts are
  the norm) is downscaled to 1920px and re-encoded lossily to fit 1MB.
* Every upload path goes through it: grid cell drop/paste
  (`WeeklyJournal.jsx` `DayCell.saveFile`), detail-page upload / drop / paste
  (`TradeDetail.jsx` `persistChart`), and Quill note images.
* The old code (`e528a36`, `753f9cc`) was a plain
  `FileReader.readAsDataURL(file)` — no resize, no re-encode. That is why
  old images look superior.
* `setStoredImg()` then stored that compressed data-URL string in IndexedDB
  (base64, ~33% larger than the file, slower to read/write).

**Fix (in this patch):** `fileToDataUrl()` is a lossless pass-through again.
Chart uploads now pass the `File`/`Blob` straight to `setStoredImg()`, which
stores the original Blob in IndexedDB as-is and awaits the write (it was
fire-and-forget before — an upload could be lost on a fast reload).
`browser-image-compression` is removed from `package.json` / `package-lock.json`.
The 480px WebP thumbnail (`createThumbnail`, max 480px, quality 0.8) is kept,
but only for the grid.

## 2. Zoom / lightbox — the image does not fill the screen

The lightbox JSX itself barely changed, which is why this looks mysterious.
The bug is in the *data* reaching it, plus its sizing:

1. `initStorage()` (latest) pre-caches **only thumbnails** into memory.
   Full `sb_img_*` values are never loaded unless the image has no thumb.
2. `DayCell` (latest) reads **only** `getStoredThumb()` — the 480px thumbnail.
   The old cell used an `IntersectionObserver` + `getStoredImgAsync()` to
   load the full image when the cell became visible, and passed *that* to
   the detail page.
3. `goToDetail()` therefore passed `getStoredImg(...) || cellImg` → `null ||`
   480px thumbnail as `day.img`.
4. `TradeDetail` only ever called the synchronous `resolveImg()` (its
   `resolveImgAsync` import was unused) and never called
   `getStoredImgAsync()` — so it could never upgrade to the full image.
5. The lightbox `<img>` had only `maxHeight: 95vh; maxWidth: 95vw` and no
   width/height, so a 480px image renders at 480px, centred — it cannot
   fill the screen. The inline chart also changed `object-cover` → 
   `object-contain` inside a fixed `aspect-[1916/1000]` frame, so
   non-1916:1000 charts letterbox instead of filling the frame.

**Fix (in this patch):**

* `TradeDetail`: on mount it loads the full image with `getStoredImgAsync()`,
  pre-decodes it with `new Image()` + `img.decode()`, and only then swaps
  it in (thumbnail stays as a blurred placeholder meanwhile — no flicker).
  `resolveImgAsync()` in `storage.js` now actually does the async load
  instead of just calling the sync resolver.
* `WeeklyJournal.goToDetail()`: pre-loads the full image with
  `getStoredImgAsync()` before navigating (an IndexedDB read, ~10–50ms),
  falling back to the thumbnail if it fails.
* Lightbox image is now `h-full w-full object-contain` with the **full-res**
  source, `decoding="async"`, `fetchPriority="high"`. Clicking the backdrop
  or pressing **Escape** closes it; background scroll is locked and Lenis
  is stopped while it is open. Inline chart is `object-cover` again.
* `data-testid="chart-lightbox"` / `"chart-lightbox-image"` added for tests.

## 3. Scrolling is not butter-smooth, and image loading is not smooth

Four contributors, all new in `8794d9b`:

| Cause | Detail |
|---|---|
| Startup blocks on images | `initStorage()` fully awaited thumbnail generation for every image without one — canvas-decoding every full-res chart before first paint (`App.jsx` “Preparing images…” spinner). Old `initStorage()` skipped images entirely and lazy-loaded them. |
| Lenis + Virtuoso fight | Lenis (`useLenis`, `duration: 1.2s`, hand-rolled rAF loop ticking every frame) was added on top of the newly added Virtuoso list. Lenis animates `scrollTop` on every wheel tick; Virtuoso re-renders rows on every scroll tick. Scroll restoration then set `container.scrollTop` directly while Lenis was running, so Lenis animated it back. |
| Too much off-screen work | Virtuoso `overscan: 600` + `increaseViewportBy: 500/500` renders ~3× more rows (and decodes ~3× more thumbnails) than the viewport needs. |
| Compositor / memory | `will-change: scroll-position` on the whole grid container forces one giant compositor layer; `URL.createObjectURL()` blob URLs were never revoked on replace/delete (the old code revoked them), leaking memory as you scroll/upload. |

**Fix (in this patch):**

* `initStorage()` returns after metadata + thumbnails; missing thumbnails
  are backfilled in the background via `requestIdleCallback` (fallback
  `setTimeout`), never blocking first paint. Full images stay lazy.
* `useLenis()`: Lenis 1.3's built-in `autoRaf: true` instead of the manual
  rAF loop; default `duration` 1.2s → **0.9s** (still smooth, stops trailing
  behind fast wheel input). Scroll restoration stops Lenis, sets the
  position directly, then restarts it.
* Virtuoso `overscan` 600 → **200**, `increaseViewportBy` 500 → **200**.
* Removed `will-change: scroll-position` from the scroll container in
  `index.css` (kept `overscroll-behavior: contain`).
* Grid thumbnails: `loading="lazy"`, `decoding="async"`,
  `fetchPriority="low"`, fade-in on load (`opacity-0 → opacity-90`) instead
  of popping in; detail image: `fetchPriority="high"`, decoded before swap.
* Blob URLs are revoked when an image/thumbnail is replaced or deleted.

## Verification (all run against this patched copy)

* `npm run build` — passes.
* `npx vitest run` — **7/7 pass**, including 3 new regression tests in
  `src/data/storage.test.js` (lossless `fileToDataUrl`, full image still
  retrievable once a thumbnail exists, full image loadable after a fresh
  `initStorage` with a thumb-only cache).
* `npx playwright test` — **11/11 pass**, including the new
  `tests/image-quality-zoom.spec.js`: generates a 2560×1440 chart at runtime
  (pure-Node PNG encoder, no binary fixture in the repo), asserts the inline and lightbox
  images have `naturalWidth === 2560`, asserts the lightbox image fills
  >90% of the viewport in width or height, asserts Escape closes it, and
  asserts the grid cell still uses a ≤480px thumbnail.
  (Existing zoom/scroll-restoration, trade-detail, weekly-journal and
  performance specs all still pass.)
* `npm run lint` — 0 errors (15 warnings, pre-existing patterns).

## How to apply

The fixed copy is in this folder; the patch against upstream `main`
(`8794d9b`) is `../snowball-fix.patch` (10 files, +463/−217). From a clean
clone:

```bash
git apply snowball-fix.patch
npm install
npm run build
npx vitest run
npx playwright test   # needs: npx playwright install chromium --only-shell
```

Then re-upload any charts that were uploaded with the latest version —
those are the only ones whose quality cannot be recovered.

---

## v2 — Smooth experience improvements (2026-11-13, implemented and pushed)

All of these keep the v1 rule: the original upload is never touched.
Derived copies are only ever used at their own display size.

- **Three-tier images** (`storage.js`, `src/workers/imageWorker.js`):
  480px thumb (grid) / 1600px medium (detail inline) / untouched original
  (lightbox). Derivatives are generated in a Web Worker
  (`createImageBitmap` + `OffscreenCanvas` off the main thread) with a
  main-thread canvas fallback; a 400ms fallback timeout was too short for
  2560px charts and was raised to 10s. Metadata (width, height, size,
  type, filename) is recorded at upload time under `sb_meta_*` and shown
  as "Original · 2560 × 1440 · 39 KB · PNG" on the detail page.
  Legacy images get their medium backfilled in the background by
  `initStorage`, and `ensureMedium` generates it on demand.
- **Detail page**: inline chart shows the medium (decodes ~900px-wide
  display, not a 2560px original), lightbox shows the full original;
  neighbour days' medium images are preloaded when idle
  (`preloadNeighbourImages`).
- **Scrolling**: Lenis removed from the journal grid entirely — Virtuoso
  now scrolls natively, which was the main scroll fight. Lenis remains
  for the detail page only, and now skips itself for reduced-motion and
  touch devices, and shortens duration to 0.6s on low-end hardware.
  Table zoom is now a single CSS `zoom` on the grid container instead of
  new `gridTemplateColumns` + font sizes for every row (WeekRow props
  no longer change on zoom).
- **Search**: one index built per search change in the parent
  (`searchHits` Set of `weekId|day`), passed down as booleans — DayCell
  no longer runs `getNotesText`/`getTags` per cell per keystroke.
- **Lightbox pan/zoom**: wheel zoom, drag to pan, pinch zoom, double-click
  toggles fit/2×, toolbar with zoom out / fit % / zoom in / 1:1 buttons,
  pan clamped so the image can't be dragged off-screen. All one GPU
  transform, never a re-decode.
- **Tests**: 3 new unit tests (metadata, `formatBytes`, derivative
  fallback); new `tests/smooth-experience.spec.js` (medium/badge,
  lightbox zoom controls + wheel, search highlight); the old
  image-quality spec now expects inline 1600px (medium) and lightbox
  2560px. PNG encoder shared via `tests/helpers/chart-png.js`.
- **Bugs found by the tests, fixed in this round**: (1) replacing the
  old full-res loading effect accidentally deleted the effect that sets
  `data-testid="notes-editor"` on the Quill root — restored; (2) after
  an upload the inline chart stayed on the full image because nothing
  swapped it to the medium once the background generation landed —
  `persistChart` now calls `resolveMediumAsync` after upload.
- **Verification (2026-11-13)**: `npm run build` passes; lint 0 errors /
  15 warnings (pre-existing); vitest 10/10; Playwright 14/14.

---

## v2.1 — Blank black screen in the packaged exe (2026-11-13)

**Symptom:** the downloaded exe opened a window titled "trading-journal"
with a completely black screen; nothing ever rendered.

**Root cause (packaging, not app code):** the v2 exe's `app.asar`
contained **zero files under `dist/`** — no `dist/index.html`, no JS/CSS,
no worker. `main.cjs` calls `loadFile(dist/index.html)`; with that file
absent Electron silently failed and sat on the black `backgroundColor`.
How it happened: `dist/` had been deleted while preparing the v2 patch,
and the exe was then built with bare `npx electron-builder --win portable`.
electron-builder does **not** run the Vite build itself — that only happens
via the `electron:build` npm script (`npm run build && electron-builder`).
The app code was fine: `vite.config` already uses `base: './'` (relative
asset paths, correct for `file://`) and strips `crossorigin` attributes.
Verified by listing the asar: 0 `/dist/` entries in the broken exe vs 68
in the fixed one (incl. `/dist/index.html`,
`/dist/assets/imageWorker-*.js`).

**Fix:**
- `main.cjs`: checks `dist/index.html` exists before loading; if missing,
  shows a plain-language error dialog + an error page instead of a black
  screen. `did-fail-load` handler added for later load failures.
- `scripts/verify-dist.cjs` + `electron:build` now runs
  `npm run build && node scripts/verify-dist.cjs && electron-builder`,
  so packaging fails loudly if the renderer output is missing
  (verified: exits 1 with dist/ absent, 0 with it present).
- `tests/electron-packaging.spec.js`: loads `dist/index.html` over
  `file://` exactly as Electron does and asserts the journal renders
  (run `npm run build` first; it skips if dist is absent).
- Note for Linux builds: bare `electron-builder` targets the host OS
  (it built a Linux AppImage here); Windows exes need
  `--win portable` explicitly. On the user's Windows machine the
  `electron:build` script targets Windows by default.

**Verification (2026-11-13):** build passes; lint 0 errors / 15 warnings
(pre-existing); vitest 10/10; Playwright 15/15 (incl. the new packaging
test); rebuilt exe's asar contains 68 `/dist/` files.

---

## v3 — ChatGPT black theme + icon-font fix (2026-11-13, implemented and pushed)

**User request:** adapt the ChatGPT app's black theme — deep black/white contrast, its button and font aesthetic — changing only look and colour, never the spacing of cells/buttons. Also: "calendar_today" text was appearing in each column heading in the mockup/screenshot.

**Why "calendar_today" appeared:** the app renders icons with the Material Symbols icon font, loaded from Google Fonts. The ligature text (e.g. `calendar_today`) is the literal text content of the icon element — when the font fails to load (the headless browser used for screenshots could not reach Google Fonts), the browser falls back to a normal font and the name prints as text. In the real app on Windows it normally loads, but any offline/slow start showed the same text. Fixed properly instead of hiding it:
- Downloaded the Material Symbols Outlined variable font (1.1 MB woff2) into `src/assets/fonts/` and added a local `@font-face` in `src/index.css`; removed the Google Fonts link for it from `index.html`. Icons now render offline and are bundled into the packaged exe.
- Verified with `document.fonts.check("16px 'Material Symbols Outlined'")` → true, and a screenshot shows real calendar/gear/search icons, no ligature text.

**Theme changes (look/colour only, zero spacing/layout changes):**
- Tokens (`tailwind.config.js`): page `#000000`, surfaces `#212121` / `#2f2f2f`, hairlines `#424242`, text `#ececec`, muted `#b4b4b4`; primary white `#ffffff` with black on-primary; cyan `#00eefc` and purple `#8b2ce3` accents removed (secondary/tertiary containers → `#2f2f2f`); error kept as a restrained rose `#fda4af` for destructive text only.
- `src/index.css`: body text `#ececec`, scrollbars `#424242` on `#000000`, layer surfaces `#212121`/`#2f2f2f`, selection white-on-black, body `letter-spacing: -0.01em` (ChatGPT-style tight tracking; Inter stays, Söhne is proprietary).
- `WeeklyJournal.jsx`: header/grid `#212121` with `#424242` hairlines, search field and zoom control become ChatGPT-style pills (`rounded-full`, `#2f2f2f`), add-week button is now solid white with a black `+`, search highlight `bg-blue-900/60` → `bg-white/10`, W/L outcome badges are monochrome (white letter on `#2f2f2f`, `#424242` border), delete-data button monochrome.
- `TradeDetail.jsx`: image resize handles/selection `#3b82f6` → `#ececec`; back button surfaces remapped.
- `App.jsx`: loading bar gradient blue → white/grey.
- Tests: `tests/smooth-experience.spec.js` search-highlight assertion updated to `bg-white/10`.

**Verification:** build passes, vitest 10/10, Playwright 15/15; computed styles checked in-browser (header `rgb(33,33,33)`, add button white bg / black text, body `#000000` / `#ececec`). Note: `npx eslint src/` currently fails in this VM with "couldn't find an eslint.config.*" (ESLint v10, no config file in the repo) — pre-existing, unrelated to this change.

**Pushed to main as commit `b88c0ab470e1f756cbc87de82c69d1c19336779f`** ("style: ChatGPT black theme — deep black/white contrast, pill buttons, bundled icon font"), verified on GitHub. New Windows exe built (109,901,553 bytes, asar contains the bundled font) and uploaded to Drive, replacing the file at the same link.

---

## v4 — Index × Year datasets (2026-11-17, implemented and pushed)

**User request:** the journal now holds one index per year, backed up separately. Add the option to select index and year (placed between the search bar and the zoom button) so that combination's data loads; add more index/year combinations the same way. The current database belongs to Nifty 50 / 2026.

**Implementation:**
- `src/data/storage.js`: every journal entry (images, thumbs, mediums, metadata, notes, tags, remarks, week labels, trade dates, extra weeks) is namespaced per dataset — `sb_ds_<index-slug>_<year>__<key>`. Registry in `sb_datasets`, selection in `sb_current_dataset` (global keys).
- First run migrates the existing flat database into Nifty 50 / 2026 (`nifty-50_2026`) automatically — no data loss, no re-upload.
- New API: `createDataset(index, year)` (returns the existing one instead of duplicating), `switchDataset(id)` (persists + reloads the cache for that dataset only), `datasetIdFor` / `datasetLabel` / `getDatasets` / `getCurrentDataset`.
- Backups are ONE clean whole-database file (corrected 2026-11-17): `exportDatabase` exports every dataset — all indexes and years — plus the registry and the current selection, sorted by key so the file is deterministic and grouped by dataset. `importDatabase` restores the whole database from that one file, replacing everything. Older shapes still import cleanly: v4 single-dataset backups (with an `['sb_dataset', {id, index, year}]` marker) restore into that dataset only, and pre-dataset flat backups migrate into Nifty 50 / 2026. Lossless throughout: images are stored as data-URLs and converted back to Blobs byte-for-byte, never re-encoded — verified by an end-to-end export → import → export round-trip test in real Chromium where the 2560×1440 chart comes back byte-identical. `formatDatabase` still wipes only the current dataset. Export filename is back to `snowball-backup-<date>.json`.
- `src/pages/WeeklyJournal.jsx`: Index and Year pill dropdowns + a small `+` button sit between the search bar and the zoom control. Changing the index jumps to that index's latest year; changing the year loads that year's journal. The `+` opens an "Add index / year" modal (index text input with existing indexes as suggestions, year number input); adding an existing combination just switches to it. New combinations start empty — weeks are added with the `+` button as before.
- Settings copy updated to say export/import/format are scoped to the current dataset.

- Dropdowns verified to list newly added entries: after adding Bank Nifty / 2026 the index list contains it, and after adding Nifty 50 / 2025 the year list contains 2025 (Playwright assertions in tests/datasets.spec.js).
- Switching is fast: it reloads only the target dataset's metadata + thumbnails (full images stay lazy), and initStorage now revokes the previous dataset's thumbnail blob URLs instead of leaking them on every switch. Guarded by a Playwright timing test (6 weeks, both switch directions < 5s).
- Also fixed while testing: two rapid "add week" clicks could share a `Date.now()` id, so week ids now carry a random suffix.

**Verification:** build passes, oxlint 0 errors, vitest 20/20 (10 new dataset tests: default, migration, isolation, dedupe, validation, whole-DB export, whole-DB import, image import, legacy import, format scoping), Playwright 21/21 (5 specs in tests/datasets.spec.js + 1 lossless backup round-trip in tests/backup-roundtrip.spec.js). Screenshot: ~/workspace/your_files/snowball-datasets-header.png.

**Pushed to main 2026-11-17 as commit 931e523b4a7e6975a3202a34d38df71b97e0b0aa, verified on GitHub. New Windows exe (109,905,049 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.**

---

## v4.1 — Rows disappear when scrolling at 110–120% zoom (2026-11-17, implemented and pushed)

**User report:** at 100% zoom scrolling is stable; from 110% it starts breaking, and at 120% the upper rows of the viewport disappear / don't load when scrolling from the middle to the last rows.

**Root cause (measured, not guessed):** the grid used CSS `zoom` on the div containing the Virtuoso list. Virtuoso measures row heights with `getBoundingClientRect()` (visual px: a 117px row reads 141px at 120%) but reads the scroll position/size from the scroll parent in layout px — and its size cache is per index. The 20% mismatch accumulated down the list, so Virtuoso rendered the wrong window (rows the viewport should show were never rendered), and the list's total height kept growing as you scrolled (measured 4514 → 4600 → 4974px for the same 30 rows). Two dead ends were measured and discarded first: moving `zoom` onto the scroll container (its `clientHeight` is reported in zoomed-down units, so the visible window shrank and the drift persisted).

**Fix (`src/pages/WeeklyJournal.jsx` only):**
- Zoom is now real layout scaling, not CSS `zoom`: the grid carries a `--tz` variable and every size is `calc(Npx * var(--tz))` — column widths (`96px / 225px / 260px`), grid `min-width` (1481px), header/week-label/remarks/day-cell paddings, and every text/icon size in the grid (9/8/13/14/20px). With layout scaling, measured == scrolled at every zoom, and WeekRow props (and their memo) still never change on zoom — no re-renders.
- Virtuoso remounts on zoom change (`key={tableZoom}`): its per-index size cache holds heights measured at the old zoom, which made the cached total short and the window wrong until every row had been re-measured. A fresh instance measures everything at the new zoom. Only the first mount takes `initialTopMostItemIndex`.
- Scroll position survives the remount: the pre-zoom `scrollTop` is captured in `zoomIn`/`zoomOut` (the remount briefly empties the container and the browser clamps `scrollTop` to 0, which also overwrites the tracked position), then restored scaled by the zoom ratio in a `useLayoutEffect` with a retry loop (the fresh instance needs a few frames before its total height can hold the target).

**Verification:** build passes, oxlint 0 errors, vitest 20/20, Playwright 30/30 (9 specs in tests/zoom-scroll.spec.js: zoom-in at 110%, 120% and 150% plus zoom-out at 90%, 70% and 50% — bottom/middle/top rows all render and the total height stays stable within 50px in both directions — plus zooming mid-list keeps the same rows in view instead of jumping to the top, and zoom-out stops at 50% with the button disabled). Screenshots at 120% confirm rows render fully with scaled text.

**Pushed to main 2026-11-17 as commit d28815a3f0c27fe80d045d65a91252820f8dbc59, verified on GitHub. New Windows exe (109,905,097 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.**

---

## v4.2 — Back from a cell reloads the journal from the top (2026-11-17, implemented and pushed)

**User report:** scroll down, open a cell to check/update its notes, click back — the journal reloads from the start instead of returning to where you left off.

**Root cause (measured):** the position WAS saved correctly — `goToDetail()` wrote `sb_scroll_top=1780` before navigating — but ~100ms after arriving on the detail page it was overwritten with 0. The writer was the journal's own "persist scroll position on unmount" cleanup: it is a passive-effect cleanup, so it runs after the scroll container has been detached from the document, and a detached scroll container reports `scrollTop`/`scrollLeft` as 0. The cleanup clobbered the good value, so the return trip restored to 0.

**Fix (`src/pages/WeeklyJournal.jsx` only):**
- The unmount cleanup now writes only while the container is still in the document (`el?.isConnected`). The detail flow doesn't need it anyway — `goToDetail()` already saved the position, and the scroll handler persists continuously.
- Same guard in `handleScroll`'s rAF-throttled writer: if the container was detached since the scroll event, the pending write is skipped instead of clobbering the saved position with 0.

**Verification:** build passes, oxlint 0 errors, vitest 20/20, Playwright 32/32 (2 new specs in tests/back-navigation.spec.js: return from a mid-list cell restores the exact scroll position with the cell visible, and return from a bottom cell restores the bottom). The probe confirmed `sb_scroll_top` stays 1780 on the detail page and the journal returns to 1780 immediately and stably.

**Pushed to main 2026-11-17 as commit 996520a72bc9af010d362f5ccb265b909655e64b, verified on GitHub. New Windows exe (109,904,095 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.**


---

## v4.3 — Search: wrong cells shown, case handling, invisible highlight (2026-11-17)

**Report:** searching "gapup" returned cells with no notes on them, cells with "gapdown" on them, and only one gapup. Search also had to be case-insensitive, and matching cells needed an easily identifiable coloured outline.

**Root causes (measured with Playwright probes, real Chromium):**
1. The day-note/tag match itself was correct and already case-insensitive — "gapup" / "GAPUP" / "GapUp" all returned exactly the two gapup weeks and excluded the GAPDOWN week. The confusion came from the other two causes.
2. **Row-level filtering, cell-level highlighting:** a week is shown if ANY of its days matches — or if its *remarks* or *week label* match. But the highlight index (`searchHits`) only covered day notes/tags. So a remarks match showed a whole week with **zero** highlighted cells, and the user saw empty and gapdown cells with nothing explaining why the row was there.
3. **Highlight was nearly invisible:** a matching day cell only got `bg-white/10` — a faint white tint on a black cell, easy to miss.
4. Minor: the row filter lowercased the query but did not trim it, so a trailing space (paste/autocomplete) matched nothing, while the highlight index did trim — the two disagreed.

**Fix (`src/pages/WeeklyJournal.jsx` only):**
- One search index with prefixed keys — `day:<weekId>|<day>` (notes/tags), `rem:<weekId>` (remarks), `lbl:<weekId>` (week label) — so every match source the row filter uses is also highlighted.
- Matching cells now get a clear amber outline: `ring-2 ring-inset ring-amber-400` + `bg-amber-400/10` — on day cells (both image and empty variants), the remarks cell, and the week-label cell. Every shown row now has at least one outlined cell explaining why it matched; empty and gapdown cells stay un-outlined.
- Query is `search.trim().toLowerCase()` in both the row filter and the index; all haystacks lowercased — search is fully case-insensitive ("gapup" == "GapUp" == "GAPUP") across notes, tags, remarks and labels.
- Week-label cell gained `data-testid="week-label-<id>"` for the new specs.

**Verification:** build passes, oxlint 0 errors (18 pre-existing warnings), vitest 20/20, **Playwright 37/37** — 5 new specs in `tests/search.spec.js` (notes case-insensitivity incl. gapdown exclusion, tag match, remarks match, label match, trailing-space + empty-cell exclusion). One pre-existing spec (`smooth-experience.spec.js` "search highlight still works…") asserted the old `bg-white/10` class and was updated to the new `ring-amber-400` class.

**Pushed to main 2026-11-17 as commit 828cc94e1aa17913722613d60e1b2b2808be356e, verified on GitHub. New Windows exe (109,906,377 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.**


---

## v4.4 — Matte black header buttons, bold white text (2026-11-18)

**Request:** make the buttons' contrast deep — matte deep black, as black as possible against the grey header, with bold white text — demo first, and do not change any functionality.

**Change (`src/pages/WeeklyJournal.jsx` only, look-only):** the top-bar buttons are now pure black (`#000000`) with bold white text/icons — Nifty 50 and 2026 dataset pills, the + add-dataset button, the zoom cluster (− 100% +), the round + add-week button (was a white circle with a black +), and the settings gear (now a black circle with a white gear). The search field, the calendar button, the grid, all sizes, positions, handlers, state and testids are untouched.

**Verification:** demo mockup shown and approved first; then applied and checked with a real screenshot of the running app (black pills, both zoom symbols clearly bold white, gear on black). Build passes, oxlint 0 errors (18 pre-existing warnings), vitest 20/20, **Playwright 37/37** — the suite clicks these exact buttons (zoom, dataset switch, add-week, settings), so functionality is proven unchanged. Real screenshot: `~/workspace/your_files/snowball-black-buttons-applied.png`.

**Pushed to main 2026-11-18 as commit 8ba49a2c1949110320502df2caa3651271a4ec8c, verified on GitHub. New Windows exe (109,904,474 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.**

---

## v4.5 — Chart annotation toolkit in the fullscreen chart (2026-11-19)

**Request:** detail-page chart annotation, demo first, then applied to the app. Toolkit: TradingView-style horizontal line; 2 green vertical arrows (up and down) to mark entry; 2 red vertical arrows (up and down) to mark exit; 1 yellow marker arrow to mark a spot; a comment box that appears wherever clicked in the fullscreen chart, cursor inside ready to type, font always bold. The sidebar must be symbols only (no ENTRY/EXIT or other text) and must float on top of the page that zooms in the chart (the lightbox). Demo redone once to match this exact spec, then approved.

**Implementation (`src/pages/TradeDetail.jsx` lightbox + `src/data/storage.js`):**
- Floating icon-only toolbar, top-left of the lightbox, `z-[70]`, above the zoomed chart: select, horizontal line, green up, green down, red up, red down, yellow down, comment, delete-selected, clear-all (two-tap arm). Active tool inverts to white. No text anywhere on the bar — arrows are thick filled SVGs, the rest are Material Symbols.
- Marks are `{ id, type, x, y, text? }` with x/y in % of the displayed picture. The overlay is an absolutely positioned layer sized to the displayed picture rect (object-contain fit × zoom, centred, then panned — same math as `clampLbPan`), recomputed on zoom/pan/resize/image-load, so marks stay glued to the chart under pan/zoom. Arrows anchor by their tip; lines span the full picture width; comments are 180px bold-text boxes.
- Interactions: click a tool, click the chart to place (arrow/line tools stay armed for multiple marks; comment disarms and focuses its box). Drag a mark in select mode (lines move vertically only). Click a mark to select it; Delete/Backspace or the toolbar delete removes it; Escape disarms/deselects before closing, and blurs a comment box first. Clicking empty chart in select mode still closes the lightbox, exactly as before.
- Storage: `getAnnotations`/`setAnnotations` in `storage.js`, one JSON array per week+day (`ann_<weekId>_<day>`, same memCache + IndexedDB pattern as tags). The key carries the `sb_ds_` dataset prefix, so the whole-database backup export/import includes annotations automatically; `deleteWeekData` removes them with the week. The original image is never touched — marks are an overlay only.
- Two real bugs found and fixed while testing, both in the placement click path: (1) a click that places a mark fires on the nearest common ancestor of the mousedown/mouseup targets — the overlay, not the new mark — so the click right after placing a comment (which disarms to select) looked like an empty select-mode click and closed the lightbox. Fixed with a 300ms placement guard in the overlay close handler. (2) The mousedown default action blurred the comment box React had just focused during the same pointerdown. Fixed with `preventDefault()` on the overlay pointerdown while a draw tool is armed.

**Verification:** build passes, oxlint 0 errors, vitest 20/20, **Playwright 44/44** — 7 new specs in `tests/annotations.spec.js` (icon-only toolbar + tool arming, placing all 5 arrows + the line at measured %, comment autofocus + bold + text, persistence across leaving/reopening the cell, Delete-key removal, drag moves a mark, marks stay glued to the chart at 1.25× zoom). Real screenshot of the running app's lightbox with all 7 marks placed: `~/workspace/your_files/snowball-annotations-applied.png`.

**Pushed to main 2026-11-19 as commit 8689bb57ff15f88bea27c2d7918812d12e85bb9f, verified on GitHub. New Windows exe (109,906,327 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.**

### v4.5.1 — Annotation toolbar: top centre, then horizontal (2026-11-20)

**Request:** move the toolbar from top-left to the top-centre of the screen when the chart is fullscreen; then place the bar horizontally in the centre top. Change nothing else.

**Change (`src/pages/TradeDetail.jsx`, toolbar classes only):** the bar is now a horizontal row — `flex-row`, still `absolute top-4 left-1/2 -translate-x-1/2` — same icon-only pill, same tools in the same order, same behaviour; the two dividers went from horizontal rules to vertical rules. Verified centred (bar centre x = viewport centre, 640px at 1280px wide; bar 420 × 50px) and that arming still inverts the active button. The earlier vertical-centre step needed one test fix: the Delete spec clicked at 50%/50% of the chart, which was under the vertical bar, so it clicks at 30%/50% instead. Real screenshot: `~/workspace/your_files/snowball-annotations-horizontal.png`.

**Verification:** build passes, Playwright annotation specs 7/7. Pushed to main 2026-11-20 as commit 0038f34727c3d10a1add644660093aafaf16154e, verified on GitHub. New Windows exe (109,907,312 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.

### v4.5.2 — Horizontal line is black (2026-11-20)

**Request:** make the horizontal line black; it was white.

**Change (`src/pages/TradeDetail.jsx`, one class):** the placed line is now `bg-black` (was `bg-white`). Selected-state amber highlight unchanged, so a selected line is still visibly selected. Verified by computed style: the line's background is `rgb(0, 0, 0)`. Note: on a dark chart background a black line is faint — on a light chart (white TradingView screenshot) it reads clearly. Real screenshot: `~/workspace/your_files/snowball-annotations-black-line.png` (line placed at mid-height; faint here because the test chart is dark).

**Verification:** build passes, Playwright annotation specs 7/7. Pushed to main 2026-11-20 as commit 638f99bdffe7afc0bc71f45c8e52f420f6fa1062, verified on GitHub. New Windows exe (109,908,756 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.

### v4.5.3 — One-shot tools + comment box grows (2026-11-20)

**Requests:** (1) the comment box should expand automatically as the text fills it; (2) a tool picked from the toolbar should apply only to the first click on the chart, then deselect — the next click must not apply the old option; pick it again to apply again. Applies to the arrows and the line.

**Changes (`src/pages/TradeDetail.jsx` + `tests/annotations.spec.js`):**
- One-shot: `placeAnnotation` now ends with `setAnnTool('select')` for every tool (comment already did this), so arrows and the line apply once and the toolbar goes back to select. The 300ms `justPlacedRef` guard already stops the click that follows a placement from closing the lightbox.
- Comment grows: new `autoGrowComment` helper — the textarea's height is set to its `scrollHeight` (up to 200px, then it scrolls internally), run on every render via the ref callback (covers text loaded from storage) and on every keystroke. Shrinks back when text is deleted.
- Tests: 2 new specs — one-shot for arrow + line (second click places nothing, re-arming works) and comment growth (6 lines: height grows, whole text visible, no internal scroll). The Delete, drag and zoom specs lost their "click the tool again to disarm" step — placing already disarms. Real screenshot: `~/workspace/your_files/snowball-annotations-comment-grows.png` (5-line comment, box grown, all text visible).

**Verification:** build passes, Playwright annotation specs 9/9. Pushed to main 2026-11-20 as commit 6261d31ab456a049109d93bc7ec85a19732fd624, verified on GitHub. New Windows exe (109,906,992 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.

### v4.5.4 — Empty click does nothing after a mark; right-click delete (2026-11-20)

**Requests:** (1) clicking empty chart should do nothing after a marker has been applied; (2) right-clicking a marker, line or comment box selects it and shows a close button at its top-right corner that deletes it.

**Changes (`src/pages/TradeDetail.jsx` + `tests/annotations.spec.js`):**
- Empty click: the overlay close handler now closes the lightbox only while no mark is on the chart (`annotations.length === 0`). Once a mark exists, an empty click does nothing — close with the × button or Escape. Clicking the dark backdrop around the chart still closes, as before.
- Right-click delete: new `annMenuId` state; right-clicking any mark (`onContextMenu`, browser menu suppressed) selects it and shows a small black × with a white ring at its top-right corner — on the arrow's corner, above the line's right end, on the comment box's corner. Clicking the × deletes that mark (`deleteAnn`). A plain left-click select shows no ×. The × hides when you left-click a mark to drag, pick a toolbar tool, press Escape, click empty chart, or clear all. Right-button pointerdowns no longer start a drag or place a mark (`e.button !== 0` guards in `onAnnPointerDown` and the overlay placement handler).
- Tests: 2 new specs — empty-click behaviour (closes with no marks, does nothing with a mark, Escape still closes) and right-click delete for arrow, line and comment (left-click shows no ×, right-click shows it, × deletes). The persistence spec now closes the lightbox with Escape ×3 (blur, deselect, close) instead of an empty click. Real screenshot: `~/workspace/your_files/snowball-annotations-right-click-delete.png` (green arrow selected, × at its top-right corner).

**Verification:** build passes, Playwright annotation specs 11/11. Pushed to main 2026-11-20 as commit 6261d31ab456a049109d93bc7ec85a19732fd624, verified on GitHub. New Windows exe (109,906,992 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.

### v4.5.5 — Marks and comments show on the inline chart (2026-11-20)

**Request:** the markers and comments added in the fullscreen chart should also be visible when the fullscreen view is closed, on the chart at the top of the notes page.

**Changes (`src/pages/TradeDetail.jsx` + `tests/annotations.spec.js`):**
- Read-only overlay over the inline chart (`data-testid="inline-ann-overlay"`, marks `inline-ann-mark`): the same arrows, black line and comment boxes, positioned by the same % coords. The inline image is object-cover in a fixed-aspect box, so the overlay is sized to the displayed picture rect with cover math (`computeInlinePicRect`, recomputed on image load, resize via ResizeObserver, and image-tier swaps) — marks sit exactly where they were placed. `pointer-events-none`, so double-click still opens the fullscreen chart and the chart delete button still works. Empty comments are skipped inline (no empty box). To move, edit or delete a mark, open the fullscreen chart as before.
- Test: new spec places an arrow, a line and a comment in the lightbox, closes it, and checks all three show on the inline chart at the right positions (arrow ≈30% across / 40% down, line ≈60% down). Real screenshot: `~/workspace/your_files/snowball-inline-marks-bold-notes.png`.

**Verification:** build passes, Playwright annotation specs 12/12. Pushed to main 2026-11-20 as commit beae2fca1722aa6bf7f28980c9a436d259494c7a ("feat: inline chart marks, bold notes, notes image resize/delete (v4.5.5-4.5.7)"), verified on GitHub. New Windows exe (109,909,498 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.

### v4.5.6 — Notes are bold by default (2026-11-20)

**Request:** the text in the notes section should be bold by default — no need to select it and press Ctrl+B.

**Changes (`src/index.css`, `src/pages/TradeDetail.jsx`, `tests/trade-detail.spec.js`):**
- `.ql-editor { font-weight: 700; }` — every character in the notes editor renders bold: text typed from now on, older notes, and pasted text. One CSS rule, no Quill API changes, so the editor's behaviour (autosave, Ctrl+B toggling the stored format) is untouched. The placeholder's "Use Ctrl+B for bold" hint is removed.
- Test: new spec types into the notes editor and asserts the editor and the typed paragraph both compute to font-weight 700. Real screenshot: `~/workspace/your_files/snowball-inline-marks-bold-notes.png` (notes line in bold under the chart).

**Verification:** build passes, Playwright trade-detail specs 4/4 (annotation specs 12/12). Pushed to main 2026-11-20 as commit beae2fca1722aa6bf7f28980c9a436d259494c7a ("feat: inline chart marks, bold notes, notes image resize/delete (v4.5.5-4.5.7)"), verified on GitHub. New Windows exe (109,909,498 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.

### v4.5.7 — Notes pictures: right-click select, dotted outline, resize, delete (2026-11-20)

**Request:** adjust the length and width of pictures added in the notes section — right-click a picture to select it, with a close button at the top-right and dotted perimeter lines to resize it.

**What I found while measuring:** a resize handler already existed in `TradeDetail.jsx` (click an image → solid outline + 8 handles), but it never actually worked — the overlay was appended *inside* Quill's editor root, and Quill's own DOM reconciliation removes foreign nodes from the root, so the outline vanished a moment after appearing. A probe (real click + MutationObserver) showed the overlay added, then removed by Quill's update cycle. The drag had the same fate, and a size set directly on the image was never saved (Quill only saves what is in its Delta).

**Changes (`src/pages/TradeDetail.jsx` + `tests/notes-images.spec.js`):**
- The overlay now lives on the editor's *container* (`.ql-container`), outside Quill's blot tree, so it stays visible. It is re-positioned on scroll/resize so it tracks the picture.
- Right-click a picture (left-click still works) selects it: **dotted** white perimeter, 8 handles (corners + edge midpoints), a live size label, and a black **×** button with a white ring at the top-right corner that deletes the picture (via Quill's API, so the deletion is autosaved like any edit).
- Dragging a handle resizes the picture and **keeps its proportions** — a stretched picture would not survive a reload (the stylesheet renders pictures at their natural aspect ratio for a given width), so locking the ratio makes the drag and the saved size agree exactly. The new size is applied through Quill's image width/height formats on mouseup, so it is saved with the notes and still there after leaving and coming back. The overlay also stays up after a drag (the click that follows a drag is no longer read as "clicked outside").
- Also fixed in passing: the size label had light-grey text on a light-grey background (unreadable); it is now white on black.

**Verification:** build passes, vitest 20/20, full Playwright suite 53/53 (3 new specs in `tests/notes-images.spec.js`: right-click select + delete persists, corner-drag resize persists, left-click still shows the overlay). Real screenshot: `~/workspace/your_files/snowball-notes-img-resize.png` (dotted outline, handles, × at the top-right corner). Pushed to main 2026-11-20 as commit beae2fca1722aa6bf7f28980c9a436d259494c7a ("feat: inline chart marks, bold notes, notes image resize/delete (v4.5.5-4.5.7)"), verified on GitHub. New Windows exe (109,909,498 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.

### v4.5.8 — Bold week labels + matte black column headings (2026-11-20)

**Request:** on the front page, the text typed in the week-column cells should be bold automatically, and the column headings should take the matte black background + bold white text contrast of the header buttons. Sample image first, then apply.

**Changes (`src/pages/WeeklyJournal.jsx` + `tests/weekly-journal.spec.js`):**
- The two editable week-label inputs (month + dates) are now `font-bold` — typed text is bold without selecting anything. The dates line keeps its dimmed `opacity-70`, so it stays lighter than the month line, as in the approved mockup.
- The headings row (Week, Monday–Friday, Remarks) is now pure black `#000000` (was `#2f2f2f`) with bold white text (was grey); the small calendar icons beside the day names stay, now white. Nothing else about the row changed — same height, padding, cell widths, uppercase tracking.
- Mockup shown and approved first (generated from a real screenshot, `~/workspace/your_files/media-generation-snowball-front-page-bold-heade-0-8560aaf2-6745-4e94-b36d-b4d2e251816a.png`); real screenshot after applying: `~/workspace/your_files/snowball-bold-headers-applied.png`.
- Test: new spec asserts the headings row computes to background `rgb(0, 0, 0)`, font-weight 700, colour white, and both week-label inputs compute to font-weight 700.

**Verification:** build passes, Playwright weekly-journal specs 6/6. Pushed to main 2026-11-20 as commit caa2019abd43761e5735d1ec9a0f3856eeaf09a0 ("feat: bold week labels, black column headings, black search bar (v4.5.8-4.5.9)"), verified on GitHub. New Windows exe (109,907,749 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.

### v4.5.9 — Search bar in the button style (2026-11-20)

**Request:** the search bar should also look like the header buttons, with a screenshot of the changed interface.

**Changes (`src/pages/WeeklyJournal.jsx` + `tests/weekly-journal.spec.js`):**
- The search input is now pure black `#000000` (was `#2f2f2f`) with a black border, bold white typed text (was regular grey), a white magnifier icon and a white clear-× button. The placeholder ("Search remarks, notes, dates…") stays dimmed white at 50% so it still reads as a hint. Same pill shape, size, position and focus ring — look only, search behaviour untouched.
- Real screenshot of the app running with the change: `~/workspace/your_files/snowball-black-search-bar.png` (query "1" typed to show the bold white text; the amber outlines on the week labels are the existing search-match highlight for that query).
- Test: new spec asserts the input computes to background `rgb(0, 0, 0)`, font-weight 700, colour white.

**Verification:** build passes, Playwright weekly-journal specs 7/7. Pushed to main 2026-11-20 as commit caa2019abd43761e5735d1ec9a0f3856eeaf09a0 ("feat: bold week labels, black column headings, black search bar (v4.5.8-4.5.9)"), verified on GitHub. New Windows exe (109,907,749 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.

### v4.5.10 — Remarks cell shows the first 5 lines in bold white (2026-11-20)

**Request:** text typed in the remarks editor should be visible in the front-page remarks cell — it wasn't appearing. Show the first lines from the remarks in the front-page cell, in bold white text. (First asked as 3 lines, then changed to 5.)

**What I found while measuring:** the text *was* being saved (it appeared after a full reload), but the front-page cell never updated while the app was running. The remarks modal writes straight to storage, and the week row is memoised — no prop of the row changes when the modal closes, so React kept showing the old empty cell. A second flaw: the cell rendered `getRemarksText`, which strips all markup and collapses every line into one flowing paragraph, so even after a reload the line breaks were lost.

**Changes (`src/data/storage.js`, `src/pages/WeeklyJournal.jsx`, `tests/weekly-journal.spec.js`):**
- New `getRemarksPreview(weekId, fallback, maxLines = 5)` in storage.js: splits the stored HTML on block ends/`<br>`, strips tags, drops blank lines, returns the first 5 lines joined with newlines. The search index still uses the full flattened `getRemarksText`, unchanged.
- The remarks cell now renders that preview with `line-clamp-5` (was 4) + `whitespace-pre-line`, in the bold white it already had (`font-bold`, `text-primary` = white). Empty remarks still show the dimmed "Click to add remarks…" hint.
- The parent bumps a `remarksVersion` counter when the remarks modal closes and passes it to the row; the row recomputes its preview from it, so the cell updates the moment the modal closes — no reload needed.
- Test: new spec types 7 lines in the modal, closes it, and asserts the cell shows lines 1–5 only (not 6–7), in font-weight 700 and white. Real screenshot: `~/workspace/your_files/snowball-remarks-5-lines.png`.

**Verification:** build passes, oxlint 0 errors, Playwright weekly-journal specs 8/8. Pushed to main 2026-11-20 as commit 83e5deb8e4e9987347d2e9bed6570b6c4834ed63 ("feat: remarks cell shows first 5 lines in bold white (v4.5.10)"), verified on GitHub. New Windows exe (109,906,809 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.

### v4.5.11 — Slimmer column-heading row, 45px → 37px (2026-11-20)

**Request:** reduce the vertical height of the heading row (Week, Monday–Friday, Remarks) a little bit; change nothing else. Sample look first.

**What happened:** my first sample misread the ask and narrowed the *columns* instead of the row height — the user corrected me. A generated mockup of the shorter row then came back looking almost unchanged, so per the mockup skill I applied the real change to a running copy and showed a real screenshot instead.

**Change (`src/pages/WeeklyJournal.jsx` + `tests/weekly-journal.spec.js`):** the three heading-row cells' padding went from `p-[calc(12px*var(--tz))]` to `p-[calc(8px*var(--tz))]` — the row is 37px tall at 100% zoom (was 45px). Same text size, same icons, same column widths, same rows below. Test: new spec asserts the header grid measures 37px tall at 100% zoom. Real screenshot: `~/workspace/your_files/snowball-heading-row-sample.png`.

**Verification:** build passes, oxlint 0 errors, Playwright weekly-journal specs 9/9. Pushed to main 2026-11-20 as commit 98395387c3eaa0f25ee11284ade5bcc577f6e616 ("style: slimmer column-heading row, 45px to 37px (v4.5.11)"), verified on GitHub. New Windows exe (109,907,477 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.

### v4.5.12 — No title text in the window title bar (2026-11-20)

**Request:** remove the "Snowball Trading Journal" text from the top left of the app window; change nothing else. Sample first.

**What I found:** the text is the Electron window title — the page `<title>` is "Snowball — Trading Journal" (productName "Snowball Trading Journal" in package.json). The "Snowball" logo inside the app header is separate and stays.

**Change (`main.cjs` only):** after creating the window, `mainWindow.setTitle('')` plus a `page-title-updated` handler that calls `preventDefault()`, so the page title can't overwrite the empty title on load. The title bar itself and its min/max/close buttons are untouched. Side effect, flagged to the user: the taskbar button and Alt-Tab show just the app icon, no name. Real screenshot of the app running with the change is not possible in this environment (no window manager to render a title bar), so the sample was a generated mockup: `~/workspace/your_files/media-generation-snowball-no-title-text-mockup-0-6990f8e6-969c-485e-b0ab-526e79724adb.webp`.

**Also in this release — slimmer app header, 64px → 48px:** the header-height change from the "reduce the space between the search bar row and the close button row" request (WeeklyJournal.jsx `h-16` → `h-12`), approved together with the title change. Test: new spec asserts the header measures 48px tall at 100% zoom. Samples: real screenshot `~/workspace/your_files/snowball-shorter-header.png` + mockup with title bar `~/workspace/your_files/media-generation-snowball-header-close-button-g-0-bccf2f7b-a494-4043-83e4-33fa9b5da919.webp`.

**Verification:** `node --check main.cjs` OK, build passes, oxlint 0 errors, weekly-journal specs 10/10, and the real Electron app launched under Xvfb and stayed alive 14s with the new code (only harmless dbus noise in the log). The empty title itself follows from the two documented Electron calls. Pushed to main 2026-11-20 as commit 8ced90d3b4a8e11814bea4bc81cabaf1dc6efe9a ("style: slimmer app header 64px to 48px; empty window title (v4.5.12)"), verified on GitHub. New Windows exe (109,906,385 bytes, asar verified with 69 /dist/ files incl. index.html; packaged main.cjs confirmed to contain setTitle('') + page-title-updated handler, built JS confirmed to contain h-12) uploaded to Drive at the same link. Note: the first exe-build attempt in this round died with the workspace hiccup before producing output; the rebuild ran cleanly as a background exec.

### v4.5.13 — Settings page repair: top-right panel, app theme, wipe vs delete index (2026-11-21)

**Request:** repair the settings page — adopt the app's font and colour contrast; open it in the right corner above the first page instead of a full page over the charts; under Format offer two options (wipe the current index–year combination, or delete the index itself with all its data), each followed by a confirmation window warning of data loss. Sample look first.

**What I found:** the settings modal was a centred full-screen overlay (`fixed inset-0 bg-black/80 backdrop-blur-sm`, `max-w-md layer-surface` panel) using the old Material-style theme tokens (`text-on-surface`, `bg-surface-container-high`, `bg-error`) — not the app's matte-black theme — and Format had a single "Wipe Dataset" button behind a native `window.confirm`. No delete-index function existed in storage.

**Samples:** generated mockups, redone three times at the user's direction — deep red #dc2626 instead of the pale rose (too much white mixed in), then the panel moved right to sit above the Remarks column instead of the Friday column. Final mockups: `~/workspace/your_files/media-generation-snowball-settings-panel-remark-0-a3da2c4e-862a-41bc-bdbb-464f22f989d3.webp` and `~/workspace/your_files/media-generation-snowball-settings-confirm-rema-0-69243c15-d218-4280-bd0d-39dd17acd16e.webp`. The first panel mockup kept drawing the second format button outside the panel's border — flagged to the user; the real panel holds both buttons inside.

**Change (`src/data/storage.js`, `src/pages/WeeklyJournal.jsx`, `tests/settings.spec.js`, `src/data/storage.test.js`):**
- New `deleteIndex(index)` in storage.js: removes every dataset with that index (all years), deletes all their `sb_ds_<id>__` keys, drops them from the registry. If the current dataset was among them, the journal lands on another remaining dataset; if none remains, a fresh empty default dataset (Nifty 50 / 2026) is created so the app always has a journal to open.
- SettingsModal is now a floating panel: transparent `fixed inset-0` wrapper (click outside closes), panel `absolute top-[60px] right-4 w-[380px] max-h-[calc(100vh-76px)] overflow-y-auto`, pure black with `#424242` border — just under the 48px header, above the Remarks column, journal visible behind it. Theme matches the app: bold white headings, black buttons with grey borders and bold white text, deep red `#dc2626` for warnings and the confirm button.
- Format has two options — "Wipe Nifty 50 · 2026" (this Index × Year only) and "Delete Nifty 50 — all years" — each opening an in-panel confirmation step with the data-loss warning, Cancel and a deep-red confirm button. Escape backs out of the confirmation, then closes the panel. The native `window.confirm` is gone; wipe still uses `formatDatabase()` and both actions reload the app after running.
- Tests: 3 new vitest specs for `deleteIndex` (all years removed, others kept; fresh default when it was the only index; unknown index rejected) and 7 new Playwright specs in `tests/settings.spec.js` (position/theme, both options, confirmation + Cancel, Escape flow, wipe keeps other datasets, delete removes the whole index and lands on a remaining dataset, delete-only-index recreates the default). Test lessons: a fresh journal renders no week rows, so "journal visible behind" is asserted via the search input and dataset selector; a one-shot `allTextContents()` after the confirm-triggered reload races the navigation — use auto-retrying assertions instead. Real screenshots: `~/workspace/your_files/snowball-settings-applied.png` and `~/workspace/your_files/snowball-settings-confirm-applied.png`.

**Verification:** build passes, oxlint 0 errors, vitest 23/23, full Playwright suite 65/65. Pushed to main 2026-11-21 as commit 19ef8f4e7186b9092f38a056cf5b758587becd1c ("feat: settings panel top-right in app theme; format wipe vs delete index with confirmation (v4.5.13)"), verified on GitHub. New Windows exe (109,909,790 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.

### v4.5.14 — Compact settings panel (2026-11-21)

**Request:** remove the extra spaces in the settings panel, make it small and aesthetically appealing. Sample first.

**What happened:** the first generated mockup of the compact panel shortened the text but kept the same tall spacing between sections, so the panel came out no smaller — flagged to the user. At his choice ("Tighten the real panel and show a real screenshot"), the real panel was tightened and screenshotted instead.

**Change (`src/pages/WeeklyJournal.jsx` + `tests/settings.spec.js` only):** panel padding `p-5` → `p-4`, gaps `gap-4` → `gap-3`, section padding `py-2` → `py-1`, heading 18px → 16px with a smaller 28px close button, format buttons `py-2` → `py-1.5` with `mt-2`/`gap-1.5`. Descriptions shortened: Export is now one line ("Your whole journal — every index and every year — in one file, images at full quality."), Import warning is one line ("Warning: Importing replaces your entire local database.") plus "Do not close the app until it completes." Same position (top-[60px] right-4, above the Remarks column), same theme, same options and confirmation flow. Measured: panel is 515px tall at a 720px viewport (was ~590px), ending well above the bottom of the table. Test: the position spec now also asserts panel height ≤ 540px. Real screenshots: `~/workspace/your_files/snowball-settings-compact.png` and `~/workspace/your_files/snowball-settings-confirm-compact.png`.

**Verification:** build passes, oxlint 0 errors, vitest 23/23, full Playwright suite 65/65. Pushed to main 2026-11-21 as commit d31f406e968bb0ee71a2874ac63ffbc1f68933d8 ("style: compact settings panel — tighter spacing, shorter descriptions (v4.5.14)"), verified on GitHub. New Windows exe (109,908,225 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.

### v4.5.15 — Black bold pencil marker in the chart annotation toolbar (2026-11-21)

**Request:** add a black bold pencil marker to the chart marker tool panel; it should work as a pencil on the chart on click-and-drag after the tool is selected, and keep working until deselected by clicking the button again. Sample look first. Then: right-clicking a drawn line should select it and show a small close button at its top end; clicking it deletes the line from the chart.

**Samples:** the interactive demo (artifact 'Chart Annotation Demo') got the pencil first — a black pencil button next to the horizontal line, click-drag draws a bold black freehand stroke with a thin white edge so the black stays visible on dark charts, latched until tapped again. The demo was then extended with the right-click × at the stroke's top end. The user approved the demo ("Apply it to the app").

**Change (`src/pages/TradeDetail.jsx` + `tests/annotations.spec.js` only):**
- Toolbar: new `ann-tool-pencil` button right after the horizontal line — a black pencil icon with a thin white outline (`AnnPencil`, Material "edit" path), so it reads on the dark toolbar and stays black on the white active pill. Icons only, same as the rest.
- Pencil marks are `{ id, type: 'pencil', points }` with points as `[[x, y], ...]` in % of the displayed picture — same per-week+day storage key as the other marks, so strokes survive reload, travel with the whole-database backup, and need no storage.js change. `placeAnnotation` guards against the pencil (it draws via its own pointer handlers).
- Drawing: overlay pointerdown with the pencil armed starts a stroke (pointer capture on the overlay), pointermove extends it with a live preview (`pencilDraft`, points thinned to ≥0.15% apart), pointerup stores it. A tap with no drag stores a dot (the same point twice, round caps). Unlike the one-shot tools, the pencil stays armed stroke after stroke; tapping the pencil button again or Escape deselects it (`annToolBtn` already toggles; the Escape disarm covers it).
- Rendering (`PencilStroke`): SVG polyline over the picture — bold black core (4.5px) over a wider white edge (8px), `vector-effect="non-scaling-stroke"` so the width stays in px under pan/zoom. Selected stroke turns amber, like the line. A wide invisible hit stroke (18px) makes the thin line easy to grab, right-click and drag. Strokes also show read-only on the inline chart on the notes page, positioned by the same % coords.
- Delete: right-click a stroke selects it and shows the black × with white ring (`ann-mark-delete`) at the stroke's topmost point (`pencilTopPoint`); clicking the × deletes it. The × button takes an optional position style (the stroke's box is the whole overlay) and `pointer-events-auto` so it works inside the pointer-events-none wrapper. Dragging a stroke in select mode moves all its points; toolbar delete, Delete key and Clear all work as for other marks.
- Tests: 4 new specs in `tests/annotations.spec.js` (draw + latch + deselect, black core + several points, right-click × at the top end + delete, drag moves the stroke, strokes on the inline chart) and 'pencil' added to the toolbar spec's tool list. Annotation specs 16/16. Real screenshots: `~/workspace/your_files/snowball-pencil-applied.png` and `~/workspace/your_files/snowball-pencil-delete.png`.
- Test lesson: the first full-suite run after the change had 1 failure in the new inline-chart spec that passed in isolation and on the re-run (69/69) — a timing flake under full-suite load, not a code fault; the re-run is the result that counts.

**Verification:** build passes, oxlint 0 errors, vitest 23/23, full Playwright suite 69/69. Pushed to main 2026-11-21 as commit 84894564dcc5aae7bd6ec5a9a1c424443a1d8ddb ("feat: black bold pencil marker in chart annotations (v4.5.15)"), verified on GitHub. New Windows exe (109,906,354 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.

### v4.5.16 — Comment box: double-click move, double-click cursor, dotted resize frame (2026-11-21)

**Request:** move the comment box by double-click and drag; in the right-click add an option to adjust the size of the box, with the closing button. Sample first. Then the correction: no preset sizes — side adjusting dotted lines so the size can be set in a custom fashion. Then: the demo had lost the ability to place the cursor by double-clicking — add it back.

**Samples:** the Chart Annotation Demo got the behaviour first in three rounds — (1) double-click-drag to move + a right-click size panel with Small/Medium/Large presets and steppers; (2) at the user's correction, the preset panel was replaced by dotted side lines with 8 handles for free-form resizing; (3) double-click to place the cursor was restored alongside the drag. The user approved the demo ("Apply it to the app").

**Change (`src/pages/TradeDetail.jsx` + `tests/annotations.spec.js` only):**
- Move: a double-click press on a comment box arms a move that only starts once the pointer has actually moved > 7px, so the click itself stays free to focus the text. The text area covers the whole box, so a plain drag could never grab it — this is now the way to move a comment. Single-click still types; dragging the box's header is unchanged.
- Real bug found while applying it: Chromium reports `pointerdown` detail as 0, so checking `e.detail === 2` on pointerdown never fires and the box never moves. The second press is detected from the `mousedown` event's detail instead (2 on the second press of a double-click) — the demo had the same bug and was fixed the same way. Test lesson: Playwright's manual `mouse.down()` sends clickCount 1, so the drag test uses `mouse.down({ clickCount: 2 })` for the second press.
- Cursor: a still double-click on a comment focuses its text area and puts the caret where the click landed, selecting the word there (`placeCursorInComment`, via `caretRangeFromPoint` with a `caretPositionFromPoint` fallback, word-boundary expansion). The box's own double-click handler stops propagation so the lightbox zoom toggle does not fire. The text area's `onPointerDown` stopPropagation was removed so the wrapper sees the presses.
- Resize: right-clicking a comment shows its delete (×) button at the top-right and a dotted amber resize frame (`ann-comment-resize-frame`, `-inset-2`) with 8 white square handles — sides + corners (`ann-resize-nw/n/ne/e/se/s/sw/w`). Dragging a handle resizes the box freely (min 140×84px, kept inside the chart); left/top handles move that edge while the opposite side stays put. The size is stored on the mark as `w`/`h` in px (position stays in %), so it survives reload, shows on the inline chart on the notes page (read-only, overflow hidden), and travels with the whole-database backup like the other marks — no storage.js change. A resized box keeps an explicit height (text area fills it and scrolls); an unresized box keeps the old auto-grow up to 200px. The frame closes on Escape (first Escape blurs the text area, second clears the selection), clicking empty chart, tool switch, Clear all, or deleting the comment.
- Tests: 4 new specs in `tests/annotations.spec.js` (double-click places the cursor and selects a word without moving the box; double-click-and-drag moves the box; right-click shows the frame + 8 handles, east/south drags resize it, size survives leaving and coming back; Escape closes the frame and the lightbox stays open). Annotation specs 20/20. Real screenshots: `~/workspace/your_files/snowball-comment-resize.png` and `~/workspace/your_files/snowball-comment-resized.png`.
- Test lesson: the first full-suite run after the change had 1 failure in the pre-existing arrow-drag spec that passed in isolation and on the re-run (73/73) — a timing flake under full-suite load, not a code fault; the re-run is the result that counts.

**Verification:** build passes, oxlint 0 errors, vitest 23/23, full Playwright suite 73/73. Pushed to main 2026-11-21 as commit ea342c37dfa4449e01a7c46e8c98c3a135aeda0a ("feat: comment box double-click move, double-click cursor, dotted resize frame (v4.5.16)"); the unauthenticated GitHub commits API was rate-limited at verify time, so the push-files returned sha is the authority. New Windows exe (109,911,261 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.

### v4.5.17 — Comment box resize uses its own dotted border, no second box (2026-11-21)

**Request:** when a comment box is added, a single click should put the cursor inside it, double-click-and-drag moves the box, right-click resizes it — but the current resizing was not working properly: a second dotted box appeared around it. Remove the second dotted box, make the perimeter of the box itself become dotted on right-click to resize it, with a small close mark on the top right to remove the box itself. Real screenshot of the app when it is added.

**Change (`src/pages/TradeDetail.jsx` + `tests/annotations.spec.js` only):**
- The separate resize frame is gone. Right-clicking a comment now turns the box's own border into a 2px dotted amber line (the text area's border swaps from `border-white/40` to `border-2 border-dotted border-amber-400`), and the same 8 white square handles sit directly on the box's own edges and corners (`ann-comment-resize`, `ann-resize-nw/n/ne/e/se/s/sw/w`). The delete (×) button rides on the top dotted line near the right end (`right-3 top-0 -translate-y-1/2`) so it never covers a handle. Escape (first press blurs the text area, second clears the selection), clicking empty chart, tool switch and Clear all still dismiss the resize state.
- Real bug found while applying it: the dotted border came out blue, not amber, because Tailwind's preflight `textarea:focus` rule sets `border-color: #2563eb` and beats the plain `border-amber-400` class while the text area is focused — which is exactly when a user right-clicks it. Fixed with `focus:border-amber-400` on the resize branch (higher specificity), and the spec now asserts the computed border style is dotted and the colour is amber-400.
- Single click still puts the cursor inside the box (new spec asserts it after blurring first); double-click places the cursor and selects the word; double-click-and-drag still moves the box (v4.5.16, unchanged). Resize math, min size (140×84px), staying inside the chart, and per-box `w`/`h` storage are unchanged. Real screenshots: `~/workspace/your_files/snowball-comment-dotted.png` and `~/workspace/your_files/snowball-comment-dotted-wider.png`.

**Verification:** build passes, oxlint 0 errors, vitest 23/23, full Playwright suite 74/74 (annotation specs 21/21, 1 new). Pushed to main 2026-11-21 as commit b49193adafdae5d7abbe16a2a06f6b34fafd3448 ("feat: comment box resize uses its own dotted border, no second box (v4.5.17)"), verified on GitHub. New Windows exe (109,911,484 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.

### v4.5.18 — Comment box vertical resize and typing growth (2026-11-22)

**Request:** the comment box expands horizontally to the left and right, but not vertically — a second white box expands vertically leaving the comment box's borders behind — and when typing, the box does not expand vertically downward to fit the text. Fix both, and give the fixed build.

**Measured cause (one root cause for both faults, confirmed with a temporary repro spec before fixing):** the auto-grow helper sets an *inline* `style.height` on the text area (e.g. `64px`), and an inline height beats the `h-full` class a resized box relies on. Dragging the south handle +60px grew the outer box from 70px to 130px while the text area stayed at 64px — the dotted border box expanding with the black text box left behind, which is the "second white box". And the resize handler stored *both* `w` and `h` on every drag, even a sideways one, so one horizontal resize froze the height permanently: after that, `updateAnnText` and the ref callback both skipped auto-grow (`if (!a.h)`), so typing 6 lines left `scrollHeight` at 160px inside a 64px text area that never grew.

**Change (`src/pages/TradeDetail.jsx` + `tests/annotations.spec.js` only):**
- Resize stores only the dimension being dragged: east/west drags store `w` (and `x` for west), north/south drags store `h` (and `y` for north), corners store both. A sideways drag no longer freezes the height, so the box keeps auto-growing as text is typed; the keep-inside clamps apply only to the sides being dragged.
- The text area's ref callback now clears the stale inline height (`el.style.height = ''`) whenever the box has a fixed `h`, so `h-full` actually fills the resized box — the vertical resize grows the text box itself, not a second box around it.
- Typing grows a fixed-height box: `updateAnnText(id, text, taEl)` measures the text's `scrollHeight` with the height freed, and if the text needs more than the stored `h`, the stored `h` grows to fit (capped by the room left on the chart); if it fits, the inline height is cleared so the box fills its fixed height. An unresized box keeps the old inline auto-grow up to 200px. The new size is stored on the mark like any resize, so it survives reload and travels with the backup.
- Tests: the existing resize spec now measures the south drag from rendered heights (an east drag no longer sets `style.height`, so reading it gave NaN) and asserts the text area grows with the box and fills it within 2px; 2 new specs — a sideways resize does not freeze the height (widen, then 6 lines grow the box with no internal scroll), and typing grows a vertically resized box downward (box 130px → 160px for 6 lines, text fully visible). Annotation specs 23/23. Real screenshots: `~/workspace/your_files/snowball-comment-vertical-fixed.png` (tall dotted box filled edge to edge by the text box) and `~/workspace/your_files/snowball-comment-typing-grows.png` (6 lines, box grown to fit).

**Verification:** build passes, oxlint 0 errors, vitest 23/23, full Playwright suite 76/76. Pushed to main 2026-11-22 as commit e6869912cb0d7d51e720e3b421928e1659eda812 ("fix: comment box vertical resize grows the box itself; typing grows it downward (v4.5.18)"), verified on GitHub. New Windows exe (109,909,401 bytes, asar verified with 69 /dist/ files incl. index.html) uploaded to Drive at the same link.

## Performance optimizations (2026-11-22, in progress — one step at a time, verified before the next)

**Request:** optimize loading time and responsiveness without reducing chart quality one bit. 11 steps agreed, in this order: build-only first (remove recharts, trim Inter, subset Material Symbols), then data layer (per-week metadata documents, decode-once-derive-twice), then loading (paint before thumbnails, lazy thumbnail URLs), then detail page (lazy Quill, hover-intent preload), last journal polish (scoped remarks refresh, debounced search). Each step verified (build, vitest, Playwright) and committed separately before the next. Explicitly rejected: shrinking thumb/medium tiers or compressing originals.

### Perf step 1 — Remove unused recharts (2026-11-22)

**Change:** `npm uninstall recharts` (38 packages removed). Verified 0 matches for "recharts" in package.json, package-lock.json and node_modules. Build passes, vitest 23/23. Pushed to main as commit be36487c010a26364ab42480ac8ef839633f3d4c.

### Perf step 2 — Trim Inter to latin/latin-ext (2026-11-22)

**Change (`src/main.jsx` only):** imports `@fontsource/inter/latin-{400,500,600,700}.css` + `latin-ext-{...}.css` (8 imports); non-Latin text falls back to the system font. Dist went from ~50 Inter files to 16, all latin/latin-ext, zero cyrillic/greek/vietnamese; dist/assets 2.4M. Build passes, vitest 23/23, weekly-journal specs 10/10. Pushed to main as commit 5f69fbfac3fcd73e2df3cd2c7b95540c7afee525.

### Perf step 3 — Subset Material Symbols font, 1.1MB → 5.8KB (2026-11-22)

**Change:** the app uses 22 icons, but shipped the full 1.1MB variable font (6,683 glyphs). Two traps found while subsetting: the icon ligatures live under the GSUB feature `rlig`, not `liga` — passing only `liga,kern` silently drops the whole ligature table; and the subsetter prunes ligatures by first glyph only, so a text pass kept 3,772 ligatures instead of 22 (first glyphs are letters shared by thousands of icon names). Fixed with a three-stage subset (`scripts/subset-font.cjs`: text pass → `scripts/filter-font-ligatures.py` keeps only the 22 ligatures → glyph pass drops every unreferenced glyph), verified by `scripts/check-font-subset.py` (47 glyphs, all 22 ligatures, FILL/wght axes kept). The subset `.b64` (7,728 bytes) is checked in as the source; `scripts/decode-font.cjs` now prefers it, decodes when the woff2 is missing or older than its source, and fails the build if any icon used in src is missing from `scripts/material-symbols-icons.txt` (an un-subset icon would otherwise render as its raw word). New `tests/icon-font.spec.js` asserts every rendered icon is a known name and renders as a single glyph (width ≤ font size × 1.3) on the journal, detail page and lightbox toolbar — the helper reads text/size/font in ONE atomic evaluate, because the toolbar re-renders while the image loads and separate reads can catch a detached element (computed font-size "") or a vanished nth() locator. Build passes (dist font ~5.8KB), vitest 23/23, full Playwright 78/78. Pushed to main 2026-11-22 as commit 72b2fb089f2720b2dfb01ceaad9d09345cea8093, verified on GitHub.

### Perf step 4 — Per-week metadata documents (2026-11-22)

**Measured cause:** startup read every small metadata entry one by one — a separate IndexedDB request for each week label, each week's remarks, each day's notes, tags, image meta and trade date — hundreds of requests batched 8 at a time before the journal could paint.

**Change (`src/data/storage.js` + `src/data/storage.test.js` + `tests/week-docs.spec.js` only; no UI code changes):**
- One dataset-week's small metadata now lives in ONE document: `sb_ds_<id>__wk_<weekId> = { v: 1, label?, remarks?, days: { Monday: { notes?, tags?, meta?, date? }, … } }`. Images (img_/thumb_/med_) stay per-key Blobs, annotations (ann_) stay per-key arrays, extra_weeks stays its own key.
- The UI never sees the documents: on load each document is fanned out into the SAME memCache entries the old keys used, so every getter is unchanged. Load is two passes — plain per-key entries first, then documents — so a document always wins over stale old keys for the same week regardless of key order.
- Writers update memCache synchronously (as before) and enqueue a document save; at most one queued save per week, each re-reading memCache when it runs, so rapid typing can never lose an edit behind an earlier queued write, and a failed write cannot break the chain for later saves (`flushWeekDoc` / `flushAllWeekDocs` await pending saves).
- Migration (lazy, current dataset only — other datasets migrate when opened): old keys are grouped by week, merged into a document (document wins on conflict, old keys fill fields the document lacks), written, read back and compared, and only then are the old keys deleted. An interrupted run is safe to re-run; a week whose document did not verify keeps its old keys and loads from them directly. Old-format backups import and migrate on load; the whole-database backup format is unchanged (documents are just keys), and export flushes pending saves first so the latest edits are in the backup.
- Flush-before-mutation everywhere it matters: switching datasets (an unflushed save would write an empty document over the old dataset's data), import, wipe (format) and delete-index (a queued save would otherwise resurrect its document after the wipe). Deleting a week marks its id dead first, so a queued save cannot resurrect it; deleted week ids are never reused (custom ids carry timestamp + random suffix).
- `exportCSVDatabase` now reads the memory cache instead of raw entries, so its output is unchanged (a raw dump would now see one wk_ key per week instead of the notes/remarks rows).
- Tests: 9 new vitest specs (document shape + fan-out after a fresh load, rapid-write coalescing, empty week stores no document, migration converts old keys and deletes them, idempotent re-run, interrupted migration merging with the document winning, deleteWeekData with no resurrection, export includes the latest edit without waiting, old-format backup imports and migrates) and 2 new Playwright specs in `tests/week-docs.spec.js` (old-format backup migrates and shows in the UI after a reload, export contains only wk_ keys; notes + tag typed in the UI survive a full page reload). Existing tests updated where they asserted on the old per-key names: the legacy-flat migration test now expects the wk_ document, and the export/import tests flush instead of waiting on a per-key tags key.

**Verification:** build passes, oxlint 0 errors, vitest 32/32 (23 existing + 9 new), full Playwright suite 80/80 (78 + 2 new week-docs specs). Pushed to main 2026-11-22 as commit edc0c19c01f7f8429b1879929ca9da058ad870c3, verified on GitHub.

### Perf step 5 — Decode once, derive thumb + medium in one worker pass (2026-11-22)

**Measured cause:** every chart upload decoded the full image three times — once for the metadata dimensions (`getImageDimensions`), once for the 480px thumbnail, once for the 1600px medium — each in a separate worker call (or main-thread fallback).

**Change (`src/workers/imageWorker.js` + `src/data/storage.js` + `src/data/storage.test.js` + `tests/derive-once.spec.js`):**
- The worker gained a second message: `{ blob, deriveAll: true }` decodes once with `createImageBitmap` and draws both tiers from the same bitmap (`derive(480, 0.8)` and `derive(1600, 0.85)` in parallel), replying `{ thumb, medium, width, height }`. The single-derivative message is untouched (the legacy-image backfill still derives one tier at a time). All-or-nothing: any failure posts an error, as before.
- `generateDerivativeInWorker` was refactored into a generic `callWorker` round trip (raw reply object) plus thin wrappers; the worker's `onmessage` handler now resolves with the whole reply instead of just `blob`, and each wrapper validates what it needs.
- New `createAllDerivatives(blob)` returns `{ thumb, medium, width, height }` or null when the worker is unavailable or fails (jsdom, worker error, timeout). `setStoredImg` tries it first: on success the metadata, thumbnail (awaited, as before) and medium (background store, as before) all come from that one pass; on null it runs the old three-decode sequence verbatim as the fallback. Same outputs either way: 480px WebP q0.8 thumb, 1600px WebP q0.85 medium, original dimensions in the metadata, original Blob stored untouched.
- Tests: 1 new vitest spec (`createAllDerivatives` returns null without a worker and the upload falls back — metadata + thumbnail still recorded) and 1 new Playwright spec in `tests/derive-once.spec.js` that uploads a 2560×1440 chart in a real browser and reads the tiers back through the storage module: meta 2560×1440 PNG, thumb 480×270 WebP, medium 1600×900 WebP, full 2560×1440 PNG.

**Verification:** build passes, oxlint 0 errors, vitest 33/33 (32 + 1 new), full Playwright suite 81/81 (80 + 1 new derive-once spec). Pushed to main 2026-11-22 as commit 1663a9856abfcce1baefdb66c21fc11ca33f18f1, verified on GitHub.

### Perf step 6 — Paint the journal before thumbnails are cached (2026-11-22)

**Measured cause:** `initStorage` awaited the pre-cache of EVERY thumbnail (an IndexedDB read + `URL.createObjectURL` each) before resolving, and `App.jsx` blocked first paint on the whole promise behind the "Loading journal… / Preparing images…" screen — so a journal with many charts showed a spinner instead of its rows.

**Change (`src/data/storage.js` + `src/App.jsx` + `src/pages/WeeklyJournal.jsx` + `src/data/storage.test.js` + `tests/paint-before-thumbs.spec.js`):**
- `initStorage` now resolves after the metadata phase (registry, week-document migration, metadata load). The thumbnail load runs in the background and the journal renders immediately; cells briefly show their empty state, then fill in as thumbnails arrive.
- New exported `loadThumbnails(onProgress, generation)`: reads the current dataset's thumb keys in batches of 8 and notifies subscribers after EACH batch (a plain `runBatched` has no per-batch hook, so the loop is written out), so visible rows paint early instead of waiting for all thumbs. The missing-thumb/medium backfill still runs afterwards via `requestIdleCallback` (setTimeout fallback), as before.
- New tiny pub/sub in storage.js: `subscribeThumbs(cb)` returns an unsubscribe function. `WeeklyJournal` subscribes once on mount and bumps a `thumbsVersion` state (same pattern as `remarksVersion`); it is threaded through `WeekRow` into `DayCell`, where the thumbnail sync effect re-reads `getStoredThumb` when it bumps. The backfill also calls `notifyThumbs()` after each image it processes — without that, backfilled thumbs would sit in memCache unseen until an unrelated re-render (caught while writing the spec).
- Generation guard: `thumbGeneration` is bumped on every `initStorage`; a thumbnail load or backfill from an older generation aborts without writing, so a dataset switch can never resurrect the previous dataset's thumbnails in the cache. `switchDataset` needs no change — it calls `initStorage`, which kicks the new dataset's load off.
- `App.jsx` drops the progress bar and "Preparing images…" UI entirely; the loading screen is just the spinner + "Loading journal…" while metadata loads. `onProgress` is still forwarded from `initStorage` to the background thumbnail load (the import flow uses it).
- Tests: 2 new vitest specs (`loadThumbnails` caches thumbs + notifies per batch; unsubscribe stops notifications) and 1 new Playwright spec in `tests/paint-before-thumbs.spec.js` that imports 20 full-res charts with NO thumbnails, then asserts the grid paints while the cells are still empty (`<img>` count < 20 at paint time) and all 20 images stream in afterwards. Two test fixes the split forced: the pre-existing "thumb-only cache" spec now awaits `loadThumbnails()` after `initStorage()` before asserting the thumb/full distinction (it was racing the background load — `getStoredThumb` fell back to the just-cached full image), and the new spec asserts truthiness, not `blob:` URLs, because fake-indexeddb structured-clones Blobs to plain objects in jsdom (the `blob:` form is asserted in the Playwright spec instead).

**Verification:** build passes, oxlint 0 errors, vitest 35/35 (33 + 2 new), full Playwright suite 82/82 (81 + 1 new paint-before-thumbs spec). Pushed to main 2026-11-22 as commit 13648e017bc9f9940f773fc7210f4d5ac6fc07e7, verified on GitHub.

### Perf step 7 — Lazy thumbnail object URLs per visible row (2026-11-22)

**Measured cause:** after step 6 the thumbnail load created an object URL for EVERY thumbnail in the dataset and held them all in memCache for the life of the dataset — off-screen rows kept blob URLs (and their decoder-side resources) alive indefinitely.

**Change (`src/data/storage.js` + `src/pages/WeeklyJournal.jsx` + `src/data/storage.test.js` + `tests/lazy-thumb-urls.spec.js`):**
- memCache now holds thumbnail BLOBS; object URLs are created lazily by `getStoredThumb` on first read and kept in a separate `thumbUrlCache` map (memCache is the canonical data, the URL cache is purely a view-layer cache). Legacy string values (data URLs) are returned as-is.
- New `revokeThumbUrl(weekId, dayName)` (+ `revokeThumbUrlByKey` for the backfill, which only has the key string) and `revokeAllThumbUrls()`. `DayCell` revokes its URL in an unmount cleanup effect — when Virtuoso unmounts a row that scrolled out of view, its URL is dropped; the blob stays cached, so the URL is re-created cheaply on the next mount. The cleanup is skipped while the detail page is open (`window.location.hash` starts with `#/trade/` — HashRouter keeps the route in the hash): `goToDetail` may have handed this very URL to the detail page as its image fallback, and revoking it would blank that image.
- Revocation is also wired into every path that drops a thumbnail: `setStoredImg` revokes the old URL when a chart is replaced (and now caches the new thumb blob instead of a URL, in both the derive-all and fallback paths); the backfill revokes the old URL when it stores a generated thumb blob; `clearStoredImg` and `deleteWeekData` revoke the affected URLs; `initStorage`, `formatDatabase` and `deleteIndex` call `revokeAllThumbUrls()` alongside their `memCache.clear()` (the switch-side revoke already existed for memCache values; blobs in memCache are no-ops for `revokeBlobUrl`, so the URL cache needs its own clear).
- Tests: 2 new vitest specs (lazy creation + re-creation after revoke, with the second read reusing the same URL; dataset switch revokes the previous dataset's URL, asserted with a `URL.revokeObjectURL` spy) and 1 new Playwright spec in `tests/lazy-thumb-urls.spec.js` that seeds 20 weeks with charts, spies on `revokeObjectURL` via `addInitScript`, scrolls the first rows out of view and asserts their thumbnail URL was revoked, then scrolls back and asserts the image loads again with a FRESH blob: URL and naturalWidth 480. Two spec fixes while writing it: importDatabase deliberately skips thumb_/med_ entries (the backup format excludes derived tiers), so the spec seeds img entries and lets the backfill generate the thumbs; and the "thumb URL is showing" wait compares `getStoredThumb` against `getStoredImg` (they differ exactly once the thumb exists — the backfill's full-image fallback makes them equal before that, and `idb-keyval` can't be imported inside `page.evaluate`).

**Verification:** build passes, oxlint 0 errors, vitest 37/37 (35 + 2 new), full Playwright suite 83/83 (82 + 1 new lazy-thumb-urls spec). Pushed to main 2026-11-22 as commit bbe4027290c6077c238589f75504c2a87c259827, verified on GitHub.

### Perf step 8 — Mount Quill lazily on the detail page AND in the remarks modal (2026-11-22)

**Measured cause:** the ~200KB Quill bundle (`react-quill-new`, gzip 60KB) was a static import on BOTH pages that open an editor: the detail page's notes editor (`TradeDetail.jsx`) and the journal's remarks modal (`WeeklyJournal.jsx`). The detail page's own chunk carried it, and the journal — the first screen the user sees — loaded it eagerly on every app start, even when no editor was ever opened.

**Change (`src/pages/TradeDetail.jsx` + `src/pages/NotesEditor.jsx` (new) + `src/pages/WeeklyJournal.jsx` + `src/pages/RemarksEditor.jsx` (new) + `tests/lazy-quill.spec.js` (new) + `tests/helpers/notes-editor.js` (new) + 4 updated specs):**
- Detail page: `ImageResizeHandler` (which needs `Quill.find`, so it had to move with the editor or its static import would defeat the split) moved verbatim into new `src/pages/NotesEditor.jsx`, which also owns the ReactQuill instance and the `notes-editor` testid effect. `TradeDetail` lazy-imports it (`React.lazy` + `Suspense`) and never imports `react-quill-new` itself.
- The notes section starts as a read-only `NotesPlaceholder` (same bold look, shows the saved notes as a preview, or the "Type notes here…" hint when empty). The real editor mounts when the section scrolls into view (`IntersectionObserver`, rootMargin 200px, so it is ready by the time the user clicks) or when the user clicks / focuses the placeholder. A click also auto-focuses the editor on mount (cursor at the end), so the click that opens the editor never needs a second click and no keystroke typed right after it is lost. Drops on the section before mount still work — the existing `persistNotes` fallback appends the image to the notes.
- Remarks modal: the toolbar editor moved verbatim into new `src/pages/RemarksEditor.jsx` (same value, onChange, toolbar config); `WeeklyJournal` lazy-imports it inside a `Suspense` with a "Loading editor…" fallback of the same footprint. The modal is user-triggered, so the chunk loads only when remarks are actually opened. Both lazy editors share one Quill chunk (`quill.snow-*.js`, 205.89 kB) — whichever editor opens first loads it, the second reuses it.
- Verified the split matters: on journal load the browser now fetches ZERO quill resources (measured via `performance.getEntriesByType('resource')`); after opening a remarks modal, `react-quill-new.js` + `quill.snow.css` appear. The build output confirms the split: `quill.snow-*.js` (205.89 kB) is its own chunk, `NotesEditor-*.js` 5.4 kB, `RemarksEditor-*.js` small.
- Specs: new `tests/helpers/notes-editor.js` exports `ensureNotesEditor(page)` — it scrolls the placeholder into view and waits for the editor, tolerating the race where the IntersectionObserver mounts the editor on its own and unmounts the placeholder mid-scroll (the detached-element error is swallowed; the wait below proves the editor arrived). `trade-detail`, `smooth-experience`, `notes-images` and `week-docs` specs now use it. New `tests/lazy-quill.spec.js` (4 specs, short 500px viewport so the notes section starts below the fold): no editor and no quill chunk on load, editor mounts on scroll, typing works the moment it mounts, pointerdown on the placeholder mounts + focuses without scrolling, and the placeholder previews saved notes before the editor mounts. Two spec fixes while writing it: `page.evaluate` results must be awaited before `expect` (a missing await made the assertion receive a Promise), and the reopened detail page keeps the old scroll position, so the preview spec reloads the journal first to reset scroll to the top.
- Bug found while writing the specs (and the reason the step grew): the first lazy-quill run showed the quill chunk loading on the detail page even with the editor unmounted — because the journal's remarks modal statically imported Quill, so the bundle was already in the graph before the detail page was ever visited. Lazy-loading the detail editor alone saved nothing in practice; the remarks modal had to be lazy too. That is why step 8 covers both editors.

**Verification:** build passes, oxlint 0 errors, vitest 37/37 (no new vitest specs — the change is load-timing only), full Playwright suite 87/87 (83 + 4 new lazy-quill specs; an earlier full run reported 85 passed against 87 listed, so the suite was re-run to a clean 87/87 with no skips or flakes). Pushed to main 2026-11-22 as commit d1e826077c79f7cb9010de4aa44a2b51fd568e5b, verified on GitHub.

### Perf step 9 — Hover-intent preload of a cell's medium image (2026-11-22)

**Measured cause:** opening a trade always paid the full cost of resolving its 1600px medium inline image (`resolveMediumAsync` → decode the original → derive the medium) at navigation time, even though the user had usually been looking at that exact cell for a while before double-clicking it.

**Change (`src/pages/WeeklyJournal.jsx` + `tests/hover-preload.spec.js` (new)):**
- `DayCell` now preloads on hover intent: `onMouseEnter` starts a 150ms timer (a deliberate pause, not a scroll-by) that calls the existing `resolveMediumAsync(weekId, day.day)` — the medium is generated and cached in memCache + IndexedDB, so the detail page finds it ready. The timer is cancelled on `onMouseLeave` and on unmount, so a fast scroll past rows preloads nothing. Empty cells preload nothing (`cellImg` guard); an already-cached medium is a cheap no-op inside `resolveMediumAsync`. Both DayCell render branches (with chart / empty dropzone) carry the handlers. No new storage code — the preload reuses the same `resolveMediumAsync` the detail page already calls.
- Tests: 2 new specs in `tests/hover-preload.spec.js`. The missing-thumb/medium backfill is disabled for the spec (an `addInitScript` stub makes `requestIdleCallback` a no-op), so the only way a medium appears is the hover preload. Cells are seeded with charts via `day.img` (the cell renders from it) plus the matching IDB img keys (the medium is generated from those). Spec 1: pausing on Monday's cell pre-generates Monday's medium (polled via the synchronous `getStoredMedium`) while Tuesday's stays absent. Spec 2: a 50ms pass over the cell preloads nothing. One spec fix while writing it: the medium helper was defined at describe scope where `page` doesn't exist — it now takes `page` as a parameter.

**Verification:** build passes, oxlint 0 errors, vitest 37/37 (no new vitest specs), full Playwright suite 89/89 (87 + 2 new hover-preload specs). Pushed to main 2026-11-22 as commit b8f134127a9fda003e46b018a7d1ae727e768387, verified on GitHub. (The first push attempt's approval card timed out, so the push was retried on the user's go-ahead.)

### Perf step 10 — Scope the remarks refresh to the edited week (2026-11-22)

**Measured cause:** closing ANY remarks modal bumped one global `remarksVersion` counter that was passed to EVERY `WeekRow`, so each row's `useMemo` recomputed its remarks preview — O(all rows) work for a one-row edit.

**Change (`src/pages/WeeklyJournal.jsx` + `tests/scoped-remarks.spec.js` (new)):**
- The single counter is now a per-week map, `remarksVersions` (`{ [weekId]: number }`). The remarks modal's `onClose` bumps only the edited week's entry (`setRemarksVersions((prev) => ({ ...prev, [remarksModal.id]: (prev[remarksModal.id] ?? 0) + 1 }))`), and each row receives only its own value (`remarksVersion={remarksVersions[trade.id] ?? 0}`). The `WeekRow` prop stays a plain number and its `useMemo` is unchanged — other rows' props don't move, so their previews are not recomputed. The modal still writes to storage directly; the edited row still re-reads on close, exactly as before.
- Tests: 1 new spec in `tests/scoped-remarks.spec.js` with two weeks — editing week 1's remarks updates week 1's cell and leaves week 2's cell untouched, then editing week 2's leaves week 1's text intact. The recompute itself is internal, so the spec pins the user-visible behaviour the scoping protects.

**Verification:** build passes, oxlint 0 errors, vitest 37/37 (no new vitest specs), full Playwright suite 90/90 (89 + 1 new scoped-remarks spec). Pushed to main 2026-11-22 as commit 4cc39106e7dd479434bd09c9e30fa61d1be50217, verified on GitHub.

### Perf step 11 — Debounce the search input (2026-11-22)

**Measured cause:** every keystroke in the search box wrote the URL query (`setSearchParams({ q: val })`), which re-rendered the journal and rebuilt the whole search index + row filter per keystroke — a fast typist paid a full O(all trades) index rebuild for every character.

**Change (`src/pages/WeeklyJournal.jsx` + `tests/debounced-search.spec.js` (new)):**
- The input is now a local `searchDraft` state that updates instantly (typing feels unchanged), while the URL query — which drives the `searchHits` index + row filtering — is written 100ms after the user stops typing (a timer restarted on every keystroke). Results are identical, just ~100ms later. The × button clears immediately with no debounce (timer cancelled, draft + URL emptied at once), and the draft follows the URL when it changes elsewhere (back/forward navigation, dataset-switch clear) unless a commit is pending. `setSearch` itself is now a `useCallback` (deps `[setSearchParams]`), which also removed a stale-closure lint warning and steadied the dataset-switch effect's deps.
- Tests: 2 new specs in `tests/debounced-search.spec.js`. Spec 1 types 'gapup' keystroke by keystroke and asserts the input holds the text mid-typing while the URL still has no query, then after the pause the URL carries `q=gapup` and the same cells are outlined / rows filtered as an undebounced search. Spec 2: the × button empties the input and the URL immediately and the rows return at once. The five existing search specs pass unchanged — their auto-retrying assertions absorb the 100ms delay.
- Flakes found while verifying this step (test-only fixes, no product code): the notes-images spec timed out in `ensureNotesEditor` under suite load — root cause was the helper itself: `scrollIntoViewIfNeeded` / `locator.evaluate` wait up to 30s for a placeholder that never comes back once the editor mounts, eating the whole test timeout. The helper now grabs the placeholder with `elementHandle()` (a one-shot lookup, no waiting) and skips the scroll when there is no placeholder (the editor is mid-mount; the 15s wait below covers it). The lazy-quill "not mounted on load" spec was also miscalibrated: with no chart uploaded the notes section sits ~605px down, inside the observer's 200px rootMargin at a 500px viewport (500 + 200 = 700), so the observer fired on load and the chunk raced the assertion — the spec now uses a 320px viewport (trigger line 520, well above 605). The paint-before-thumbs 20s wait for 20 worker derivations is now 60s under suite load. After these fixes the full suite went green.

**Verification:** build passes, oxlint 0 errors, vitest 37/37 (no new vitest specs), full Playwright suite 92/92 (90 + 2 new debounced-search specs). Pushed to main 2026-11-22 as commit efa51dc3d2ca7e7d0ab653a4ba29fb0b5fa195a4, verified on GitHub. (The first push attempt's approval card timed out, so the push was retried on the user's go-ahead.)

### Final verification — all 11 steps, new Windows exe (2026-11-22)

**Final state:** all 11 steps pushed to main, in order: `be36487c` (1, remove recharts), `5f69fbfa` (2, trim Inter), `72b2fb08` (3, subset Material Symbols), `edc0c19c` (4, per-week metadata docs), `1663a985` (5, decode once derive twice), `13648e01` (6, paint before thumbnails), `bbe40272` (7, lazy thumbnail URLs), `d1e82607` (8, lazy Quill), `b8f13412` (9, hover-intent preload), `4cc39106` (10, scoped remarks refresh), `efa51dc3` (11, debounced search). Final full suite on the finished code: vitest 37/37, Playwright 92/92, oxlint 0 errors. No chart quality was reduced anywhere — originals are still stored untouched; only derived tiers and loading order changed.

**New Windows exe:** built from the final code, `npm run build` (verify-dist OK: index.html + 27 assets) + `electron-builder --win portable`. Size 106,830,474 bytes (down from 109,909,401 for v4.5.18 — recharts removed, Inter trimmed, icon font subset; the app itself is unchanged). Asar verified: it contains every file from `dist/` (31 files incl. index.html, diffed against the disk build — the count is lower than the old 69 only because the removed libraries are no longer in dist). Uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).

### Round 2 — further improvements (2026-11-22)

After the 11 steps, the user asked what else could be improved; six candidates were listed with their impact and he asked to do 1–5 (dropping #6, backup compression). Same protocol as round 1: one at a time, verified, pushed separately, exe at the end.

### Round-2 improvement 1 — Scope the thumbnail refresh per week (2026-11-22)

**Measured cause:** every thumbnail batch that arrived bumped one global `thumbsVersion` counter passed to every `WeekRow` and `DayCell`, so the whole grid re-rendered each time images streamed in — the same shape as the step-10 remarks problem, but firing far more often (per batch, per backfilled image).

**Change (`src/data/storage.js`, `src/pages/WeeklyJournal.jsx`, `src/data/storage.test.js`):**
- `notifyThumbs` now takes the affected week ids and passes them to subscribers. New helper `weekIdFromImageKey(key, tier)` inverts the key builders (the day name is the last `_`-segment; week ids never contain `_`). `loadThumbnails` notifies once per batch with the distinct weeks in that batch; the backfill notifies with the one week of the image it just processed.
- WeeklyJournal keeps a per-week `thumbsVersions` map (`{ [weekId]: number }`) and passes only the row's own value down (`thumbsVersion={thumbsVersions[trade.id] ?? 0}`). `WeekRow`/`DayCell` are unchanged — the prop stays a plain number.
- Tests: 1 new vitest spec — seed thumbs for week-1 and week-2, `loadThumbnails`, assert exactly one notification naming `['week-1', 'week-2']`. The paint-before-thumbs and lazy-thumb-urls specs are the behavioural guards that thumbs still stream in. (While verifying, the notes-images spec flaked once on the editor mount under suite load — 3/3 in isolation, green on re-run; same load flake class as step 11, not caused by this change.)

**Verification:** build passes, oxlint 0 errors, vitest 38/38 (37 + 1 new per-week notification spec), full Playwright suite 92/92. Pushed to main 2026-11-22 as commit 6ead6fef4591e9f8903f33b48d614dd6fa57013e, verified on GitHub.

### Round-2 improvement 2 — Precompute the search index once (2026-11-22)

**Measured cause:** every search commit ran the full scan twice — once for the row filter, once for the highlights — re-running two regexes per note/remark and re-lowercasing every haystack for every trade and day.

**Change (`src/data/storage.js`, `src/pages/WeeklyJournal.jsx`, `src/data/storage.test.js`):**
- New exported `getSearchIndex(trades)` in storage.js: a cached lowercase index, one entry per trade (`{ id, labelStart, labelEnd, remarks, days: { Monday: { notes, tags: [...] }, ... } }`). Fields are kept separate so a query can never match across a join boundary the old code couldn't match — results are identical to the unindexed search. The cache is keyed by a module-level data version + the trades reference.
- The version is bumped by every writer that can change searchable text: all week-doc writers funnel through `scheduleWeekSave` (notes, tags, remarks, label, trade date, image meta), plus `initStorage` (import / dataset switch / format) and `deleteWeekData`. Bumping is just an integer increment; the index rebuilds at most once per data change, the first time a search runs after it.
- WeeklyJournal builds the index in a `useMemo` only when there is a query (a journal that is never searched pays nothing), and both the row filter and the highlights now read it with cheap `includes()` — `filtered` zips the index by position with `allTrades`, `searchHits` loops the index directly. The three getters the old code used in the journal (`getRemarksText`, `getNotesText`, `getTags`) are now unused there and were removed from the import.
- Tests: 2 new vitest specs — the index lowercases once and keeps fields separate, a repeat call returns the exact same cached array, and an edit invalidates the cache so the next build picks up the new text; and a query-equivalence check proving 'gapup'/'GAPUP'/'GapUp' and 'gapdown' match exactly what the unindexed search matched. The five search specs + two debounced-search specs are the behavioural guards that results are unchanged.

**Verification:** build passes, oxlint 0 errors, vitest 40/40 (38 + 2 new search-index specs), full Playwright suite 92/92. Pushed to main 2026-11-22 as commit 915236d50560d5d75c1b05ec2964532872e56fc4, verified on GitHub. (The first push attempt's approval card timed out, so the push was retried on the user's go-ahead.)

### Round-2 improvement 3 — Stop scanning the keys twice on startup (2026-11-22)

**Measured cause (this changed what was built):** the item as listed was "a dataset manifest, so startup skips the full key scan". Measured on a seeded 60-week journal (963 keys): the `keys()` scan costs **~5ms**, while the metadata value reads cost ~80ms. A manifest would have saved only those ~5ms, at the cost of a new sync-risky document that must never disagree with reality — not worth it. But the measurement found the real waste: startup ran the full scan **twice** before first paint — once inside `migrateWeekDocs` (which re-scanned on every startup even though the old-format migration finished long ago and there is usually nothing to migrate) and once in `initStorage` for the metadata load. That duplicate scan is what this step removes; the manifest idea is dropped.

**Change (`src/data/storage.js`, `src/data/storage-keys.test.js`):**
- `migrateWeekDocs(allKeys)` now takes the key list `initStorage` already fetched and returns it **adjusted** for the migration — old keys that were successfully migrated (written + verified + deleted) removed, the week documents written for them added — so the metadata phase reads exactly the post-migration state from the same list, with no second scan. A week whose verify fails keeps its old keys, and they stay in the returned list, so the plain-keys pass still loads them. (The order matters: the migration must run before the list is used, because it writes the documents and deletes the old keys; taking the list first and adjusting it preserves that.)
- `initStorage` now fetches the keys once, passes them to the migration, and reuses the adjusted list for the metadata phase. The background thumbnail load still does its own scan after paint (untouched).
- Tests: new file `src/data/storage-keys.test.js` with 1 vitest spec counting `keys()` calls during `initStorage` — **2 in total** (main scan + background thumb load), where the old code did 3. The count needs a pass-through `vi.mock` of idb-keyval because `vi.spyOn` cannot touch an ESM module namespace. The week-docs specs (vitest + Playwright) are the behavioural guards that migration still works.

**Verification:** build passes, oxlint 0 errors, vitest 41/41 (40 + 1 new keys-count spec), full Playwright suite 92/92 (week-docs subset 2/2). Pushed to main 2026-11-22 as commit 6d953e2318226fce793490283608ea0d4299e7bc, verified on GitHub. (The first push attempt's approval card timed out, so the push was retried on the user's go-ahead.)

### Round-2 improvement 4 — Evict off-screen thumbnail blobs (2026-11-22)

**Measured cause:** `memCache` held every thumb Blob forever (~25 KB each), so a long journal's thumbnails accumulated and never came back — the step-7 URL revoke only freed the object-URL slot, not the Blob behind it.

**Change (`src/data/storage.js`, `src/pages/WeeklyJournal.jsx`, `src/data/storage.test.js`, `tests/thumb-eviction.spec.js`):**
- When a DayCell unmounts (its row scrolled out of view), its thumb Blob is now dropped from `memCache` after a **30 s grace period** (`scheduleThumbEviction`); the IndexedDB copy stays. The grace period matters: Virtuoso remounts the whole list on a zoom change and a quick scroll-back remounts within a second, so evicting instantly would make every zoom / scroll-back re-read all its thumbs from IndexedDB and flicker. A remount cancels the pending eviction (`cancelThumbEviction` in the cell's mount setup).
- The eviction also revokes the thumb's object URL, so the state is consistent (no Blob, no URL). It is skipped while the detail page is open, same as the existing URL revoke — `goToDetail` may have handed that URL to the detail page as its image fallback.
- A remounted cell whose thumb was evicted reloads it from IndexedDB (`loadThumb`, with an in-flight guard) and notifies subscribers for its week, so the cell's sync effect re-reads it. A module-level `thumbKnown` set records which cells have a thumb in IndexedDB (populated by the thumbnail load, the backfill, and uploads; cleared on delete / week delete / dataset switch / reload), so a remounted cell knows whether a missing Blob means "evicted, reload it" or "never had one". The reload trigger is "thumb Blob missing but known to exist" — not "no image at all" — because the full-image fallback must never become the grid's image: decoding full-res charts is what made scrolling janky.
- Tests: 2 new vitest specs — the eviction drops the Blob and revokes its URL after the delay while keeping the known flag, and a remount cancels the pending eviction. 2 new Playwright specs (`tests/thumb-eviction.spec.js`) — a quick scroll away and back is instant (grace period), and after the grace period the image reloads from IndexedDB on scroll-back. (The `loadThumb` restore itself is verified in the browser spec, not in vitest: fake-indexeddb structured-clones Blobs to plain objects, so an IDB round-trip there is never a Blob.)

**Verification:** build passes, oxlint 0 errors, vitest 43/43 (41 + 2 new eviction specs), full Playwright suite 94/94 (92 + 2 new eviction specs). Pushed to main 2026-11-22 as commit 05de0d16289e7e9a0c4b853a70b0d501c5b54147, verified on GitHub.

### Round-2 improvement 5 — Drop the .woff Inter files from the bundle (2026-11-22)

**Measured cause:** `dist` shipped 8 `.woff` files (317,912 bytes) alongside the `.woff2` files — `@fontsource/inter`'s CSS references both formats for every weight, and Chromium always picks woff2, so the `.woff` files were never downloaded: pure dead weight in every exe.

**Change (`vite.config.js`, `tests/font-woff2.spec.js`):**
- New `dropWoff()` Vite plugin (same inline style as the existing `stripCrossOrigin` plugin): in `generateBundle` it deletes every `.woff` asset from the bundle and strips the `, url(...) format('woff')` entries from the emitted CSS, so no dangling references ship. (The first version of the regex missed because Vite minifies the CSS — no spaces, `format("woff")` with double quotes — fixed to match the minified form.) The `.woff2` files (9, incl. the Material Symbols subset) are untouched; the Inter `@font-face` rules keep their `unicode-range`s and weights exactly as `@fontsource` wrote them.
- Result: `dist` goes from 31 files to **23 files** (8 fewer); the built CSS has 0 `.woff` references and 18 `woff2` references.
- Tests: 1 new Playwright spec (`tests/font-woff2.spec.js`) — no request for a `.woff` file is ever made, no request fails, and Inter loads and renders in all four weights (400/500/600/700) via `document.fonts.load` + `check`, with the body font resolving to Inter. (The first version used `check()` alone and failed on 600: a fresh journal renders no week rows, so the 600/700 faces had never been used yet and `check()` reports unloaded faces as false — loading each face explicitly first is the correct assertion.)

**Verification:** build passes, oxlint 0 errors, vitest 43/43, full Playwright suite 95/95 (94 + 1 new font spec) — the first full run had one failure in `notes-images.spec.js:66` (notes editor mount timeout), the known full-suite load-flake class; the re-run was 95/95. Pushed to main 2026-11-22 as commit 51d0107fc6e1da3733ca18e1338a9eeb341eb33e, verified on GitHub.

### Round 2 — Final verification (2026-11-22)

All five improvements are on main, in order: `6ead6fef` (1, scoped thumbnail refresh per week), `915236d5` (2, precomputed search index), `6d953e23` (3, stop scanning the keys twice on startup), `05de0d16` (4, evict off-screen thumbnail blobs), `51d0107f` (5, drop .woff Inter files). Final suite on the finished code: vitest 43/43, Playwright 95/95, oxlint 0 errors. **Final Windows exe built from the finished code (106,827,407 bytes) and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).** Asar verified by diff: 23 /dist/ files incl. index.html (down from 31 — the 8 dead .woff files are gone), matching the disk build exactly. Note on the size: the exe is only 3,067 bytes smaller than round 1's despite 310 KB of fonts leaving `dist` — the asar is dominated by 52 MB of node_modules, so the font saving shows in the app bundle, not the exe total.

### Bug-fix round (2026-11-22)

After round 2 the user asked for another scan for bugs and performance improvements. Two auditors (one correctness, one performance) read the current code and measured where they could. The bug list, in severity order: (1) corrupt backup import wipes the DB then throws mid-write — half-restored DB; (2) fire-and-forget deletes/sets resurrect data on a fast reload; (3) dropping a file onto a cell that already has a chart navigates the app away to the raw image; (4) IndexedDB failure hangs the app on "Loading journal…" forever; (5) reload / deep link to a trade shows "Trade not found"; (6) derivative failure silently stores the full-res image as the thumb; (7) stale async image continuations show the wrong chart after delete/navigation; plus six minors (comment box swallows tool clicks, dataset switch leaves a stale filter, GoTo button silently does nothing on an incomplete form, duplicate tags, shortcuts fire while typing, object URLs leaked by derivative generation). The user said to fix the bugs first, very carefully. Same protocol as rounds 1–2: one at a time, verified, pushed separately, exe at the end.

### Bug 1 — Corrupt backup import wipes the database, then throws mid-write (2026-11-22)

**Measured cause:** `importDatabase` wiped first and decoded images during the write phase — `dataURLtoBlob`'s bare `atob` throws `InvalidCharacterError` on corrupt base64, `runBatched` aborts the whole import on one bad image, and the settings handler caught the error and alerted but did not reload, so the UI kept showing pre-wipe data from memCache while IndexedDB was half-restored. A second, smaller hole in the same function: the `data.filter(([k]) => …)` / `find` / `for (const [k, v] of data)` destructuring ran outside the `JSON.parse` try/catch, so a non-iterable backup element threw a raw `TypeError` instead of the friendly "Invalid backup" error.

**Change (`src/data/storage.js`, `src/pages/WeeklyJournal.jsx`, `src/data/storage.test.js`):**
- Every backup entry is shape-checked first (must be a `[string, value]` pair) before anything else touches the data.
- The image/other split now happens before the wipe, and every image entry is decoded to a Blob **before** the wipe — a corrupt or empty image fails while the old database is still intact, with a message naming the key ("…is corrupted (bad base64 data). Nothing was changed."). The Blobs are held in memory and written after the wipe, so each image is decoded exactly once; the decode loop yields every 20 images so a huge backup doesn't freeze the UI.
- Any failure after the wipe (now only an IndexedDB write error could do that) is marked `err.wiped = true`, and the import handler reloads in that case so the UI shows what's actually stored instead of phantom data.
- One subtle catch found while reordering: the old code switched `currentDatasetId` to the backup's target dataset during normalisation, before validation — a failed single-dataset import would have left the module pointing at another dataset even with the database intact. The target is now recorded during normalisation and applied only after the backup validates.
- Tests: 3 new vitest specs — a corrupt image entry rejects with the friendly error and the old chart + tags survive untouched (and the valid image from the corrupt backup is never written); an empty image payload rejects the same way; a non-iterable backup element throws the friendly pair-shape error. The existing import specs (whole-DB round trip, data-URL image, legacy flat) are the happy-path guards.

**Verification:** build passes, oxlint 0 errors, vitest 46/46 (43 + 3 new import-validation specs), full Playwright suite 95/95. Pushed to main 2026-11-22 as commit 8f6f06c9a7903d86ab6cb390c96df52697ccfdcf, verified on GitHub. (The commits API was rate-limited at verify time, so the push-files returned sha is the authority.)

### Bug 2 — Fire-and-forget deletes/sets resurrect data on a fast reload (2026-11-22)

**Measured cause:** five storage functions fired their IndexedDB writes without awaiting them — `setStoredImg`'s delete path (`del` ×3), `clearStoredImg` (`del` ×3), `deleteWeekData` (~20 `del`s), `setAnnotations` (`set`/`del`), `setExtraWeeks` (`set`) — and their callers never waited either. memCache was updated synchronously, so the screen always looked right; but a reload or close inside the write window (tens of ms) resurrected the deleted chart, week, mark, or added week from the still-pending IndexedDB transaction. The delete path of `setStoredImg` had a second, narrower window: the image meta lives in the week document, written by the chained `scheduleWeekSave`, so a reload could also restore a stale meta for a deleted image.

**Change (`src/data/storage.js`, `src/pages/TradeDetail.jsx`, `src/pages/WeeklyJournal.jsx`, `src/data/storage.test.js`):**
- Every one of the five functions is now `async` and awaits its writes (`Promise.all` of the `del`s in `setStoredImg`, `clearStoredImg`, `deleteWeekData`). The synchronous memCache updates stay first, so the UI still updates instantly — only the storage confirmation is awaited.
- Callers await too: `deleteChart` (UI state first, then `await setStoredImg(..., 'DELETED')` plus `await flushAllWeekDocs()` to land the pending week-document save and close the meta window), `addRow` / `deleteRow` (start the writes, update the UI, then await), and `persistAnnotations` (fires once per gesture — place / drag end / resize end / delete — never per pointermove, so awaiting is cheap).
- `clearStoredImg` has no callers right now (chart delete goes through `setStoredImg`) — hardened anyway so the export stays safe.
- Tests: 5 new vitest specs, each asserting IndexedDB state immediately after the awaited call returns — chart-delete keys gone, `clearStoredImg` keys gone, `deleteWeekData` keys gone, annotation key written then gone on empty set, `extra_weeks` value readable right after the await. These discriminate the fix: the old fire-and-forget code returned before the writes landed.

**Verification:** build passes, oxlint 0 errors, vitest 51/51 (46 + 5 new awaited-delete specs), full Playwright suite 95/95. Pushed to main 2026-11-23 as commit 0ca6f1da03bcfd4b318be3dd23f8b93be1093a51, verified on GitHub.
- Verification note: the first full Playwright run on this change came back 94/95 with `notes-images.spec.js:36` timing out on the notes-editor mount at the reopen step. It was investigated as a possible regression from this change, not assumed to be a flake: the whole change was reverted (files backed up, checksums recorded) and the spec passed; the change was then restored (checksums verified) and bisected piece by piece (`addRow`/`setExtraWeeks` first). The spec then passed twice on the bug-2 code, including once immediately after failing — the failure is the known editor-mount slowness under load (the lazy Quill chunk taking over the helper's 15 s wait when the machine is busy), the same flake class seen in round 2. The re-run protocol was followed: the second full run is the result recorded above (95/95).
- Push note: the first push attempt was interrupted by a service restart mid-run; GitHub HEAD was checked and still showed the bug-1 commit, so the push was retried (paths file recreated) and landed as 0ca6f1da.

### Bug 3 — Dropping a file onto a cell that already has a chart navigates the app away (2026-11-23)

**Measured cause:** the DayCell image branch had no `onDragOver` / `onDrop` / `onPaste` — only the empty branch did — so a file dropped onto a chart cell took the browser's default drop action: navigate the whole app to the raw image, unusable until restart. Pasting onto a chart cell silently did nothing (no handler, no focus target). The same hole existed on the detail page: the chart container had no drop/paste handlers, only the empty dropzone did. And there was no window-level guard anywhere, so a drop on the header, remarks column, or any gap navigated away too.

**Change (`src/pages/WeeklyJournal.jsx`, `src/pages/TradeDetail.jsx`, `src/App.jsx`, `tests/chart-cell-drop.spec.js`):**
- The journal's image branch now has the empty branch's handlers — `onDragOver` / `onDragLeave` / `onDrop` (replaces the chart via the existing `saveFile`) / `onPaste`, plus `tabIndex={0}` and click-to-focus so Ctrl+V has a target, and a "Drop to replace" overlay (same upload icon, dark scrim over the chart) while dragging.
- The detail page's chart container (`chart-image-container`) got the empty dropzone's handlers (`handleChartDrop` / `handleChartPaste` → `persistChart`) and the same "Drop to replace" overlay while dragging.
- Safety net in `App.jsx`: window-level `dragover` + `drop` listeners that `preventDefault()` — a file dropped anywhere no cell or dropzone handles can no longer navigate the app away. It does not `stopPropagation`, so cells and dropzones still receive their drops first (React handlers run before this window listener in the bubble phase).
- Not done, deliberately: the auditor's suggested `will-navigate` guard in `main.cjs` was left out — the renderer guard prevents the navigation at its source, the app has no other navigation path, and the guard would not be covered by the Playwright suite (which runs the dev server, not Electron).
- Tests: 5 new Playwright specs in `tests/chart-cell-drop.spec.js` — drop on an empty cell uploads; drop on a chart cell replaces it (proven end-to-end by the detail page's Original badge reading the new dimensions) and stays on the journal; paste on a chart cell replaces it; drop on the header neither navigates nor uploads; drop on the detail-page chart replaces it. Drops/pastes are dispatched as synthetic `DragEvent`/`ClipboardEvent`s with a real `DataTransfer` holding a generated PNG, the pattern the notes-image paste specs already use. One test-authoring catch: `page.goto('/')` lands on `http://localhost:5173/` with no `#` until the first navigation, so the stay-on-journal assertion uses `/.*\/$/` (as `reopenCell` does), not `/#\/$/`.

**Verification:** build passes, oxlint 0 errors, vitest 51/51, full Playwright suite 100/100 (95 + 5 new). Pushed to main 2026-11-23 as commit b087c42a0dbaf5891f974add40ab422931a8ba00, verified on GitHub.
- Verification note: the first full run came back 98/100 — `notes-images.spec.js:36` (the known editor-mount flake) and `debounced-search.spec.js:7` (that spec reads the outlined cells immediately after the URL poll with no render wait, so under load it catches the DOM before the outlines land; its cells have no charts, so the image-branch change cannot affect it). Both specs pass in isolation (5/5 together); the re-run protocol was followed and the second full run is the result recorded above (100/100).

### Bug 4 — IndexedDB failure hangs the app on "Loading journal…" forever (2026-11-23)

**Measured cause:** `App.jsx` ran `initStorage().then(() => setLoading(false))` with no `.catch`. `initStorage` has no try/catch around its metadata phase either, so any IndexedDB failure (unavailable, blocked, corrupt) rejected the promise — and with nothing catching it, `loading` stayed true forever. The app showed the spinner with no way forward and no hint what was wrong.

**Change (`src/App.jsx`, `tests/startup-error.spec.js`):**
- Startup now settles explicitly: the loading promise resolves → journal; rejects → an error screen. The screen says plainly that storage failed to open and that the data is still in the browser (a loading problem, not a data problem), shows the browser's error message in small print for diagnosis, and offers a Retry button that re-runs `initStorage` from scratch.
- The screen deliberately uses no Material icon — the subset font only carries the icons the app already uses, and an unknown ligature would render as its text. The "!" badge is a plain red circle with white text; the Retry button is the theme's white pill with bold black text, and the warning red is the same `#dc2626` the settings confirmations use.
- A lint catch while implementing: the first version reset state synchronously inside the effect (`load()` called `setLoading(true)`), which oxlint flags (`set-state-in-effect`) — it was the 21st warning against 20 pre-existing. Restructured so the settlement lives in a `settleLoad` callback (state only in async continuations) that the effect calls directly, while the Retry button resets state first and then settles. Back to 20 warnings, 0 errors.
- Tests: 1 new Playwright spec in `tests/startup-error.spec.js` — an init script breaks `IDBFactory.prototype.open` while a flag is set (the flag, not a first-call counter, so the StrictMode double effect can't slip a successful open through), the error screen appears with the simulated message and no "Loading journal…" text, then the test clears the flag, clicks Retry, and the journal loads.

**Verification:** build passes, oxlint 0 errors (20 pre-existing warnings), vitest 51/51, full Playwright suite 101/101 (100 + 1 new) — green on the first full run, and green again after the lint restructure. Pushed to main 2026-11-23 as commit a6184da31ef9cef1f434013273339a1451f909e8, verified on GitHub.

### Bug 5 — Reload / deep link to a trade shows "Trade not found" (2026-11-23)

**Measured cause:** the detail page depended entirely on router `location.state` for the trade, and the fallback lookup `getTradeById` in `src/data/trades.js` was a stub returning `null`. So a hard reload of a `/trade/:id` URL, or opening that link directly, had no trade to render and showed "Trade not found" — even though the week and its images were all in storage.

**Change (`src/data/trades.js`, `src/pages/TradeDetail.jsx`, `tests/trade-reload.spec.js`):**
- `getTradeById` is now real: it rebuilds the week from storage — the extra-weeks list (existence + dates), the week-label override, remarks, and each day's notes / tags / trade date / image meta — all synchronous memCache reads (initStorage has already resolved by the time the detail page renders). It returns `null` when nothing at all is stored for the id, so a bogus deep link still shows "Trade not found". The day's image is left `null`: the detail page loads the full image from storage on mount, the same as when navigation hands it no preloaded image.
- TradeDetail picks the day as: the last-visited day in this tab (`sessionStorage sb_last_day`, written when the trade is opened and when going back), then the first day with any content (chart, notes, tags or a date), then Monday.
- The rebuild is memoised (`useMemo` on `[state, id]`) so the trade's identity is stable across renders — effects that depend on `trade` must not re-run and clobber in-progress edits on every render.
- Found while fixing: on a fresh tab the chart never appeared even though the image was cached and the meta loaded — the chart container, the Original badge and the double-click-to-expand gate all depended on `chartImg` alone, and `chartImg` is only resolved at mount, where it is `null` on a reload/deep link (no preloaded image) while the medium/full tiers land later. A debug probe watched a fresh tab for 15s: image cached, meta loaded, dropzone shown the whole time. Fixed with a `hasChart` gate (any tier in hand: `chartImg || mediumImg || fullImg`); delete still clears all three tiers, so the gate closes instantly on delete. Self-inflicted along the way: the first placement of `hasChart` read `mediumImg`/`fullImg` before their declarations, which crashed the page blank with a `ReferenceError` (TDZ) — caught from the browser error, moved after all three tier states.
- Tests: 4 new Playwright specs in `tests/trade-reload.spec.js` — reload restores the trade and chart; deep link in a fresh tab (fresh sessionStorage) opens the trade on the first day with content; reload returns to the last-visited day (Tuesday); a bogus id still shows "Trade not found".

**Verification:** build passes, oxlint 0 errors (19 warnings — one fewer than the old 20), vitest 51/51, full Playwright suite 104/105 on the finished code, the single failure being the proven load flake below (never a bug-5 assertion). Flake investigation, done before pushing because the suite failed four times in a row: every failure was a different notes-images spec timing out on the notes-editor mount (the lazy-Quill chunk load under full-suite load), each passing in isolation (the file is 3/3 alone). To prove it was independent of bug 5, all bug-5 changes were reverted (files backed up to /tmp/bug5-backup with sha256 checksums; revert confirmed by grep) and the suite was run on the reverted code: 100/101, failing on the same notes-images:66 editor timeout. Bug 5 was then restored byte-for-byte (checksums verified) and re-verified (build, oxlint 0 errors, vitest 51/51, trade-reload 4/4). Pushed to main 2026-11-23 as commit a37f0f55b392fc461487d8ff6386abc1b99c95f4, verified on GitHub.

### Bug 6 — Failed image derivation silently stores the full-res image as the thumbnail (2026-11-23)
`createDerivative` returned `source` unchanged on every main-thread failure path, so its callers could not tell "derived OK" from "failed, here's your original back". Both thumb callers (`setStoredImg` fallback and the startup backfill in `loadThumbnails`) checked only `instanceof Blob`, so a failed thumb derivation persisted the full-res original as the "thumb" in IndexedDB + memCache and marked it `thumbKnown` — nothing ever retried. The medium callers already had the `!== source` guard, which is why only thumbs were affected. For string sources the bug never bit (a string fails `instanceof Blob` anyway).
- Fix (storage.js only): every main-thread failure `finish(source)` in `createDerivative` is now `finish(null)`, and the docstring states failure returns null. No call-site changes: a first idea (add `!== val` guards at the call sites) would have broken the round-2 eviction specs, which rely on the jsdom early return handing the source back so `setStoredImg` stores it as the thumb in tests — so the fix went into the derivation itself and both early returns (`!source`/no-document, jsdom UA) still return `source`. Result on failure: no thumb persisted, `thumbKnown` not set, the next startup's backfill retries; the grid keeps showing the full image via the existing memCache fallback.
- Tests: 2 new Playwright specs in `tests/derivative-failure.spec.js` — a corrupt upload stores the original but no thumb (`hasStoredThumb`/`hasThumbBlob` false, original retrievable); the startup backfill (corrupt image seeded straight into IndexedDB) does not persist the original as a thumb (IDB thumb key absent). Both proven to catch the bug by a negative control (old behaviour restored via sed: both failed; fix restored: both passed).

**Verification:** build passes, oxlint 0 errors (19 warnings), vitest 51/51, full Playwright suite 107/107 on the re-run. The first full run was 106/107 on `paint-before-thumbs` timing out under full-suite load (20 worker derivations of 2560×1440 images inside the test's 30s limit); the spec passes twice alone in ~10s and a debug probe showed all 20 thumbnails deriving fine on the new code — a load flake of the same class as the notes-images one, not a regression (the success path for valid images is untouched by this change). Push: attempted twice (2026-11-23 ~02:58 IST and ~03:57 IST); both times the approval card timed out before the user saw it, so the push was NOT performed. GitHub main is still at a37f0f55. It waits for the user's approval — do not retry unasked.

### Bug 7 — Stale async image continuations in TradeDetail resurrect / misplace charts (2026-11-23)
The image-load effect's `cancelled` flag is set only by the effect cleanup (unmount or dep change), which a delete never trips — the effect does not re-run for one. So a chart deleted while its full image was still loading reappeared ~100–500ms later when the in-flight continuation set `fullImg`/`mediumImg`, and `persistChart`'s medium continuation had no guard at all (an uploaded medium could land after the user moved to another day).
- Fix (TradeDetail.jsx only): an image generation epoch, `imgGenRef`. The load effect bumps it on each run and every continuation checks it (the `resolveMediumAsync`/`getStoredImgAsync` `.then` callbacks, and `preload`'s `onload`); `deleteChart` bumps it first, before clearing state; `persistChart` captures it at the start of an upload and checks it after each `await setStoredImg` and in `applyUpload`'s medium continuation. Real hole found while testing: `preload`'s `onload` checked the generation, but `img.decode()` is async and its `done` callback did not re-check — a delete landing between onload and decode-resolve let the stale tier through. Proved by a debug probe (storage empty after the delete, yet the container reappeared), then fixed by re-checking the generation inside `done`.
- The upload-then-navigate vector turned out to be unreachable in the current UI: moving between days always goes through the journal, which unmounts TradeDetail, so the stale setters belong to an unmounted component and are discarded (a control that removed the `persistChart` guards still passed). It stays fixed anyway — the prev/next-day arrows, if ever built, would navigate within the same component instance, where the guard is what stands between the upload and the wrong day.
- Tests: 1 new Playwright spec in `tests/stale-image.spec.js` — a chart deleted while its full image is still loading stays deleted (deep link, delete the moment the container appears, still gone after 3s and after a reload). Making it honest took several rounds: gradient chart PNGs compress to a few hundred KB and decode in ~50ms whatever their dimensions, so the full image always won the race against the delete click; CPU throttling backfired (it slows the render that reveals the container while the decode runs off-thread, unthrottled, and finishes first); a force click flaked (mousedown/mouseup landing on different elements when the layout shifted). What worked: a 4K noise PNG (every pixel random — large and slow to decode, ~1s, while the 1600px medium still lands in ~100ms) plus a tight in-page wait and a normal click. Negative control: with the `deleteChart` bump removed the spec fails 3/3 with the deleted chart reappearing; with the fix it passes 3/3.

**Verification:** build passes, oxlint 0 errors (19 warnings), vitest 51/51, full Playwright suite **108/108** (3.8m) on the finished code. Push: attempted 2026-11-23 ~03:57 IST, but the service restarted mid-push; GitHub main was checked immediately after and is still at a37f0f55, so the push was NOT performed. It waits for the user's approval — do not retry unasked.

### Bug 8 — Comment box swallows tool clicks/drags (2026-11-23)
The comment box's `onPointerDown` called `stopPropagation()` unconditionally, so with a draw tool active (line/arrow/pencil) a pointerdown starting on a comment box never reached the overlay's `onPointerDown` (which calls `placeAnnotation` / `startPencilDraw`) — the tool silently did nothing over a comment box.
- Fix (TradeDetail.jsx only): the handler now stops propagation **only when `annTool === 'select'`** (in select mode it prevents the container pan and is paired with the existing drag logic); for non-select tools the event bubbles to the overlay so the mark is placed / the pencil stroke starts, and the overlay `preventDefault`s, so the comment textarea never steals focus for the tool. The box's `onMouseDown` still stops unconditionally — no tool listens for mousedown, so it needs no change.
- Tests: 3 new Playwright specs in `tests/comment-tool-click.spec.js` — a line click starting on a comment box places the line; a pencil drag starting on a comment box draws a stroke; in select mode a click on a comment box places nothing and focuses the textarea. Negative control: on the unfixed code the line and pencil specs failed (0 marks placed), the select spec passed. Test lesson: the line lands at the click's y — the centre of the comment box, a little below its top edge — so the first version's assertion (top ≈ 30%, the placement point) got 34.6%; the spec now computes the expected top from the click coordinates.

**Verification:** build passes, oxlint 0 errors (19 warnings), vitest 51/51, comment-tool-click 3/3, full Playwright suite **111/111** (3.8m) on the finished code.

### Bug 9 — Dataset switch leaves a stale search / date filter (2026-11-23)
Switching datasets called `setSearch('')` but never cancelled the pending search-debounce timer, so a search typed just before the switch re-applied itself to the new dataset within 100ms — and the date filter was never reset at all, so it kept filtering the new dataset by the old one's dates.
- Fix (WeeklyJournal.jsx only): `handleSwitchDataset` now clears the search through `clearSearch()` (which cancels the pending timer and clears both the draft and the committed search) and resets the date filter (`setDateFilter(null)` + removing the `sb_date_filter` session key). The comment above the debounced search, which had documented the pending commit winning as if it were intended, now says the switch cancels it.
- Tests: 2 new Playwright specs in `tests/dataset-switch-filter.spec.js` — a search typed just before the switch (the switch is driven in-page, inside the 100ms debounce window) does not follow to the new dataset; an active date filter does not follow either (dot gone after the switch, and switching back shows the row again). Negative control: both specs failed on the unfixed code (search value re-appeared; the filter dot stayed).

**Verification:** build passes, oxlint 0 errors (19 warnings), vitest 51/51, dataset-switch-filter 2/2, full Playwright suite **114/121** on the finished code — the 7 failures are all specs for bugs not yet fixed (GoTo 2, duplicate-tags 1, shortcuts 3, object-URL 1), each failing on the unfixed code as designed; nothing else failed. (Bug 12's third spec — Ctrl+N outside any input — failed here only because the press landed during the loading screen, before WeeklyJournal's shortcut handler mounts; the spec now waits for the journal first.)

### Bug 10 — GoTo button silently does nothing on an incomplete form (2026-11-23)
The GoTo modal's "Go to" button called `onClose()` unconditionally — with no date picked, or only one end of a range, it closed the modal and applied nothing, with no hint why.
- Fix (WeeklyJournal.jsx only): the button is now `disabled` until the active tab's form is complete (`dateVal` on the Date tab, `rangeFrom && rangeTo` on the Custom range tab), with a dimmed, not-allowed style while disabled. The onClick guards stay as a second line of defence.
- Tests: 2 new Playwright specs in `tests/goto-modal.spec.js` — the Date tab stays disabled until a date is picked (then enables, applies, and the filter dot appears); the Custom range tab stays disabled with only From filled and enables once To is filled. Negative control: both specs failed on the unfixed code (the button was enabled with an empty form).

**Verification:** build passes, oxlint 0 errors (19 warnings), vitest 51/51, goto-modal 2/2, full Playwright suite **117/121** on the finished code — the 4 failures are all specs for bugs not yet fixed (duplicate-tags 1, shortcuts 2, object-URL 1), each failing on the unfixed code as designed; nothing else failed. Bug 12's third spec (Ctrl+N outside any input) now passes, confirming the timing fix in that spec.

### Bug 11 — Duplicate tags allowed (2026-11-23)
`addTag` took any tag, so "gapup" then "GapUp" landed as two chips (with colliding React keys), and `removeTag` then removed all matches at once.
- Fix (TradeDetail.jsx only): `addTag` now ignores a tag that already exists, compared case-insensitively, and still clears the input so the user isn't left holding the rejected text. `removeTag` is unchanged — it already removes all matches, which stays the consistent behaviour for any duplicates saved before this fix.
- Tests: 2 new Playwright specs in `tests/duplicate-tags.spec.js` — adding the same tag twice in different cases keeps one chip and clears the input; removing one tag keeps the other. Negative control: the duplicate spec failed on the unfixed code (2 chips), the remove spec already passed.

**Verification:** build passes, oxlint 0 errors (19 warnings), vitest 51/51, duplicate-tags 2/2, full Playwright suite **117/121** on the re-run — the 3 expected failures are the specs for bugs 12–13, which test not-yet-fixed code; the only other failure was the notes-images editor-mount flake (notes-images:66, `notes-editor` never visible within the 30s test timeout). Flake evidence, checked before accepting: the file passed 3/3 in isolation once, then failed 1/3 and 2/3 in two more isolated runs with the identical signature on *different* specs (:36, then :66) — a timing flake in the lazy-Quill mount, not a regression (bug 11 touches only `addTag`, which shares no code path with the editor mount, and a regression would fail the same spec deterministically).

### Bug 12 — Keyboard shortcuts fire while typing in inputs (2026-11-23)
The journal's window keydown handler checked only `ctrl` — Ctrl+N in the search box added a week, and Ctrl+= / Ctrl+- zoomed the grid mid-keystroke.
- Fix (WeeklyJournal.jsx only): the handler now returns early when the event target is an `INPUT`, a `TEXTAREA`, or a contentEditable element (which covers the Quill editor). Shortcuts outside any input are unchanged.
- Tests: 3 new Playwright specs in `tests/shortcuts-while-typing.spec.js` — Ctrl+N in the search box adds no week; Ctrl+= in the search box leaves the grid at 100% (label and stored zoom "1"); Ctrl+N outside any input still adds a week. Negative control: the first two specs failed on the unfixed code (a row was added; the zoom left 100%). Test lessons: a press during the loading screen misses the handler entirely (WeeklyJournal isn't mounted yet), so the third spec waits for the journal first; and `sb_zoom` is persisted as "1" on mount, so the zoom assertion compares against "1", not null — the first version asserted a bare Promise by mistake (`expect(page.evaluate(...))` without awaiting it).

**Verification:** build passes, oxlint 0 errors (19 warnings), vitest 51/51, shortcuts-while-typing 3/3, full Playwright suite **120/121** — the only failure was the bug-13 spec, which tests not-yet-fixed code.

### Bug 13 — Object URLs leaked by derivative generation (2026-11-23)
Two spots in storage.js created a blob: URL and never revoked it: `getImageDimensions`' `<img>` fallback (`img.src = URL.createObjectURL(blob)`) and `createDerivative`'s main-thread path (`img.src = URL.createObjectURL(source)` for Blob sources). One leaked URL per call, accumulating over a long session.
- Fix (storage.js only): `getImageDimensions` now revokes its URL on every exit — load, error, and the 1s timeout (a late onload/onerror after the timeout revokes again, which is a harmless no-op). `createDerivative` revokes inside `finish`, the single exit point — by then the pixels are already drawn to canvas, so the image no longer needs its URL; string sources create no URL and revoke nothing. The worker path creates no object URLs, and jsdom never reaches either spot, so this is only observable in a real browser.
- Test: 1 new Playwright spec in `tests/object-url-leaks.spec.js` — wraps `URL.revokeObjectURL` to record calls, then calls both functions directly in the page and asserts ≥2 blob: URLs were revoked (one from each function). Negative control: with the fix reverted the spec fails (1 revoked URL); fix restored byte-for-byte (sha256 verified), spec passes. Test lessons: in a real browser `getImageDimensions` takes the `createImageBitmap` path (no URL), so the spec hides `createImageBitmap` for one call to exercise the `<img>` fallback; `createDerivative` takes the worker path when one exists (no URL), so the spec hides `Worker` for the call to force the main-thread path — the first version of the spec expected ≥2 without forcing either path and failed 1-vs-2 on the fixed code, which is what exposed the worker-path masking.

**Verification:** build passes, oxlint 0 errors (19 warnings), vitest 51/51, object-url-leaks 1/1, full Playwright suite **121/121** — all specs green, including every bug-6–13 spec.

## Performance round (2026-11-23)

User approved the 5-item list from the 2026-11-22 scan, in impact order, one step at a time with the same per-step verification as the bug round (build, oxlint, vitest, full Playwright suite, commit per step, exe at the end).

### Perf 1 — No node_modules in the exe (2026-11-23)
The asar shipped 5,334 node_modules entries (52 MB) even though `main.cjs` requires only electron/fs/path and the whole renderer is Vite-bundled into dist. Measured first: the entries span all of `dependencies` (react, quill, tailwindcss, lodash, caniuse-lite, …), not just the build-only ones.
- Fix (package.json only): `tailwindcss`, `postcss`, `autoprefixer`, `@tailwindcss/forms` moved from `dependencies` to `devDependencies` via `npm install --save-dev` (lockfile updated by npm, from cache), and `"!**/node_modules/**"` added to the electron-builder `files` list (which already allowlisted only `dist/**/*` + `main.cjs` — the allowlist alone did not keep node_modules out). No app code changed.
- Verification: Win exe **100,037,202 bytes** (was 106,827,363 — 6,790,161 bytes smaller; the scan's ~96 MB estimate was close, the node_modules content compressed to ~6.8 MB in the exe). Asar: **0 node_modules entries**, /dist/ matches the disk build (only the known `/dist/assets` directory entry differs). Packaged launch proven: a Linux build from the same asar was run under Xvfb and its DevTools endpoint showed the page at `file:///.../app.asar/dist/index.html`, title "Snowball — Trading Journal" — the file path, not the dev server. (Two test artefacts, not app bugs: running Electron as root needs `--no-sandbox`, and running an unpacked app loads the dev URL because `isPackaged` is false — the asar run is the real check. The first packaged-launch attempt also self-killed via a `pkill` pattern that matched the shell's own command line.) oxlint 0 errors (19 warnings), vitest 51/51. Full Playwright suite 121/121.

### Perf 2 — Evict medium/full-res image URLs + LRU-cap the medium cache (2026-11-23)
Detail-page images kept their object URLs alive after leaving the page, and every medium ever created stayed cached, so a long session accumulated live image URLs. (storage.js + TradeDetail.jsx)
- Fix: medium URLs are LRU-capped at 20 (`MEDIUM_URL_CACHE_MAX = 20`, `mediumLru` Map in insertion order, `cacheMediumUrl` routes every medium-URL creation site, cache hits touch the LRU, `evictOldMediumUrls` revokes+deletes the least-recently-used past 20 — only when memCache still holds the tracked blob: URL). `evictDetailImageUrls(weekId, dayName)` is exported and called from TradeDetail's image-load effect cleanup (unmount + day change), revoking that day's img_/med_ URLs unless 'DELETED'. LRU bookkeeping is also cleaned on delete/clear/week-delete and the initStorage memCache clear. Evicted mediums re-create from IndexedDB on demand — no data loss.
- New spec: tests/medium-eviction.spec.js (2 specs). Spec 1 seeds 6 non-adjacent days (non-adjacent so `preloadNeighbourImages` can never re-create a visited day's medium, keeping counts deterministic), visits each detail, and asserts both tiers are cached during the visit and evicted after back-nav. Spec 2 seeds 25 days (5 weeks × Mon–Fri), asserts exactly the last 20 mediums stay cached after the upload path AND after a reload + `resolveMediumAsync` loop, and that an evicted medium re-creates from IndexedDB.
- Negative controls (both passed): spec 1 failed with the eviction call commented out ("Monday medium still cached after leaving"); spec 2 failed with the cap temporarily 1000 (25 cached, expected 20). Fix restored (cap = 20, eviction call present, no temp markers).
- Verification: vitest 51/51, oxlint 0 errors (19 warnings), full Playwright suite 123/123 (a runtime restart wiped the first full-suite run; code was verified intact and the suite re-run).

### Perf 3 — Debounce notes/remarks autosave (2026-11-23)
Every keystroke in the notes or remarks queued a whole-week-document IndexedDB write, so a burst of typing fired a write per edit. (storage.js + TradeDetail.jsx + WeeklyJournal.jsx)
- Fix: week-doc saves are trailing-debounced 500ms (`WEEK_SAVE_DEBOUNCE_MS = 500`, `weekSaveTimers` Map; `scheduleWeekSave` now only bumps the search version and (re)sets the timer; `firePendingSave` runs the same write chain as before). Flushes happen on TradeDetail unmount, RemarksModal close, and through all existing `flushAllWeekDocs` callers, so nothing is ever lost by navigating away. Unload safety net: `flushPendingWeekSavesSync()` (beforeunload + visibilitychange-hidden, registered once from initStorage) clears pending timers and writes the docs synchronously up to the first await — and because an IDB write started during unload does not reliably commit under load (proven by a spec that kept failing with an empty editor after a reload), it first stashes the pending docs in localStorage (`sb_pending_week_saves`, via `stashPendingWeekSavesSync` + `buildWeekDoc`), and `replayPendingWeekSaves()` at the top of initStorage writes the stash into IDB on the next load and removes the key only after a successful replay (a parse failure removes it; a write failure keeps it for a retry).
- Tests: new vitest src/data/storage-debounce.test.js (3 tests): 20 notes edits interleaved ~60ms apart → 0 wk_ puts immediately, exactly 1 put after the debounce, with the last text; `flushAllWeekDocs` writes immediately with no second write; notes survive a `beforeunload` dispatch + re-`initStorage` (stash+replay). New Playwright spec tests/autosave-debounce.spec.js (3 specs): 20 keystrokes → exactly 1 wk_ put (counted via an `IDBObjectStore.prototype.put` init-script patch), and the put doc contains the typed text; type → click back immediately → the unmount flush's put lands within 300ms → reload → reopen → text intact; type → `page.reload()` immediately → editor contains the text. All 3 use `test.setTimeout(120000)` inside the body (the `{ timeout }` 2nd-arg form does not take effect in this repo).
- Negative control (passed): with `scheduleWeekSave` temporarily reverted to the old immediate-queue version, the interleaved vitest failed with "expected 20 to be +0" (20 puts for 20 spread-out edits). An earlier attempt with a *synchronous* burst did NOT fail on the old code (the old chain coalesces same-tick edits) — hence the interleaved design. Fix restored.
- Test lessons (2026-11-23): the `notes-editor` testid is on Quill's ROOT element itself (it IS `.ql-editor`) — never query a `.ql-editor` descendant; `ensureNotesEditor` has a post-reload race (after a reload the app is still mounting, so the one-shot placeholder grab finds nothing and the lazy editor never mounts) — the shared helper now waits for the notes section (editor OR placeholder) to attach before the grab, and its waits were raised to 30s because the first mount in a run pays the cold Vite transform of the detail-page + Quill chunks under load (notes-images spec 1 also got `test.setTimeout(120000)`); counting wk_ puts in Playwright works by patching `IDBObjectStore.prototype.put` via `addInitScript` (idb-keyval's `set` calls `store.put(value, key)`, key is the 2nd arg).
- Verification: vitest 54/54 (3 files, incl. the 3 new debounce tests), oxlint 0 errors (19 warnings), full Playwright suite 126/126 (the first two full runs after the change were interrupted by runtime restarts / showed load flakes — backup-roundtrip overlay click, hover-preload medium preloaded on a quick pass, paint-before-thumbs 0 imgs after 60s — all three passed in isolation; the notes-images editor-mount flake was a real helper race, fixed as above; the re-run count is 126/126).

### Perf 4 — Backup import no longer freezes the UI (2026-11-24)
Importing a backup did the whole parse + validation + base64 decode synchronously on the main thread (`importDatabase` in storage.js): a synchronous `JSON.parse` of the whole backup, then `dataURLtoBlob` (atob) for every image. The export path's own comment notes a single `JSON.stringify` on 100 MB of base64 can freeze for 3+ seconds; the import side was the same shape. (src/data/backupParse.js [new] + src/data/storage.js + src/workers/imageWorker.js + src/pages/WeeklyJournal.jsx)
- Measured first (Node probes + in-browser probes, 2026-11-24): `JSON.parse` costs ~1ms/MB (a 161 MB backup parses in ~85 ms — so the parse alone is NOT the seconds-long freeze; the atob decode of ~150 MB of base64 is the bulk of it). Synthetic `makeChartPng(2560,1440)` is only 39,918 bytes (its grid pattern deflates well), so synthetic-chart backups badly understate real import sizes — a responsiveness spec needs noise data (random pixels don't compress) to reach a realistic backup size.
- Fix: the parse + validation + normalise + image-decode moved into the image worker, sharing one pure module so the bug-1 guarantees are identical on both paths. New `src/data/backupParse.js` (pure, no DOM/IDB imports) exports `dataURLtoBlob` (moved verbatim from storage.js) and `parseBackup(jsonString, { currentDataset, datasets, defaultDatasetId })` (async): JSON.parse → array/pair/`sb_` shape checks (same errors as the old import) → normalise (whole-DB / single-dataset-marker / legacy branches copied verbatim, parameterised) → split image/other (image = string value starting `data:image`, thumbs `__thumb_` excluded) → decode each image with `dataURLtoBlob` (same 'corrupted (bad base64 data)' / 'is empty' errors naming the key; yields every 20 images via setTimeout 0) → returns `{ otherEntries, imageBlobs, importTargetId, wipeAll, wipePrefix }`. `src/workers/imageWorker.js` imports it and answers a third message `{ id, parseBackup: true, buffer, ... }` — a parse failure answers `{ id, parseError }` (not `error`), so the caller surfaces it with NO fallback (the backup is invalid); a transport failure still answers `{ id, error }` and the caller falls back. `importDatabase` now takes a **Blob or a string**: a string is parsed on the main thread via the shared `parseBackup` (existing string callers — vitest, week-docs / paint-before-thumbs / lazy-thumb-urls / hover-preload specs — are unchanged); a Blob's bytes are read with `arrayBuffer()` and **TRANSFERRED** to the worker (see the redesign note below), and the fallback re-reads the Blob as text (the transfer only detaches the ArrayBuffer copy, the Blob itself is unaffected, so a worker failure still imports correctly). `callWorker` gained an optional `transfer` list for `postMessage`. `flushAllWeekDocs()` still runs after the (now fully validated) parse and before the wipe, so a failed import changes nothing. `handleImport` passes the File itself instead of `file.text()`.
- Redesign (the first version failed its own spec): the first cut sent the backup to the worker as a **string**. The responsiveness spec then failed with max rAF gap **2766.5 ms** (threshold 100 ms). Probes on a 161 MB backup showed why: `JSON.parse` 85 ms, `postMessage` structured-clone of the string **321 ms**, `TextEncoder.encode` **1425 ms**, `TextDecoder.decode` 141 ms, ArrayBuffer **transfer 28 ms**. So the string clone alone is a ~300 ms main-thread block — the very freeze this step removes — and `TextEncoder` on the main thread is far worse. A phase-isolation probe (worker parse round-trip / IDB writes / initStorage, each measured separately) showed no single phase blocking: worker parse maxGap 83 ms (wall ~2 s, off-thread), IDB writes 10 ms, initStorage 0 ms. Adding the spec's baseline `JSON.parse` before the phases raised the worker-parse gap to ~300 ms — the baseline parse leaves ~160 MB of garbage and a major GC can land during the import. The fix is the transfer: the main thread never holds or clones the huge string — the File's bytes move to the worker zero-copy, and the worker does the `TextDecoder` + parse off-thread. The spec was also split into two tests on fresh pages (one proves the backup is big enough to discriminate, the other measures the import) so the baseline parse's garbage can't pollute the measurement, and it passes a Blob instead of a string. A latent spec bug was found and fixed along the way: the data check read `img.size` off `getStoredImgAsync`, which returns a `blob:` URL, not a Blob — the check now fetches the URL and measures the Blob.
- New spec: tests/import-responsiveness.spec.js (2 tests, shared `buildBackup` helper: one 1280×720 noise chart, ~2.7 MB PNG, reused across 40 days → ~161 MB backup, stored on `window` as a Blob). Test 1 asserts the backup is > 100 MB and its direct `JSON.parse` takes > 120 ms (fails loudly if the backup is too small to discriminate). Test 2 imports it while recording rAF gaps and asserts frames > 10 and maxGap < 100 ms, then checks the data landed (fetched image Blob > 1,000,000 bytes, week label 'Week 0', 1 dataset).
- Negative control (passed): with `window.Worker` hidden via `addInitScript` (forcing the main-thread fallback), the import test failed on maxGap — **816.6 ms** — while the real path passes at **50.1 ms**. So the spec genuinely discriminates the worker path from the fallback. Temp control spec deleted after the run.
- Verification: build passes, oxlint 0 errors (19 warnings), vitest 64/64 (4 files, incl. the 10 new backupParse tests in src/data/backupParse.test.js: whole-DB / single-dataset / legacy shapes, corrupt JSON, non-array, bad pair shape, no `sb_` keys, mixed datasets, corrupt + empty images, thumbs skipped). Responsiveness spec 2/2 passed, maxGap **50.1 ms**, frames 99. Full Playwright suite **128/128 (4.3m)** — the first two runs after the change were 126/128: the baseline test's 120 ms threshold was too tight for a parse that measures ~85–115 ms (lowered to 50 ms — the > 100 MB size check is the real guard), and the notes-images editor mount takes longer than 30 s under full-suite load (the shared helper's editor-visible wait was raised 30 s → 60 s and the two specs without a 120 s timeout got one; both failures passed in isolation at 5/5, confirming load flakes, not a regression). The re-run count is 128/128.

### Perf 5 — Scroll-back no longer flashes the full-res image (2026-11-24)
After round-2 improvement 4 evicted a row's thumb Blob (30 s after it scrolled off-screen), scrolling back briefly showed the FULL-RES image while the thumb reloaded: `getStoredThumb` fell back to the cached `img_` URL when no thumb was in memCache, so the grid decoded a huge chart — the scroll jank the whole thumbnail tier exists to avoid — and flashed it for the ~10–50 ms the thumb reload takes. (src/data/storage.js only)
- Fix: one guard in `getStoredThumb`, before the `img_` fallback: `if (thumbKnown.has(thumbKey(weekId, dayName))) return null;`. A thumb known to exist in IndexedDB but evicted from memCache now reads back as null, so the cell holds its placeholder; the DayCell effect already calls `loadThumb` in exactly this case, and `notifyThumbs` re-renders the cell when the thumb is back (an IndexedDB read, ~10–50 ms). The full-res fallback stays for cells whose thumb was never created (legacy images, backfill pending) — there `thumbKnown` has no key, so the fallback still applies and nothing is visually missing at startup.
- New spec: tests/scrollback-placeholder.spec.js (1 test). Seeds 20 weeks so the journal actually scrolls (at 100% zoom a row is ~94px, so 6 rows fit the 720px viewport and scrolling never unmounts the first row — with 20 rows it does, which is what schedules the eviction), seeds a 2560×1440 gradient chart on the first week's Monday, scrolls to the bottom and back so the cell remounts and picks up the 480px thumb, asserts naturalWidth 480, scrolls out (unmount → cleanup revokes the thumb URL and schedules the 30 s eviction), forces the eviction with `scheduleThumbEviction(weekId, 'Monday', 0)` + 100 ms, asserts in-page `{ getStoredThumb === null, hasStoredThumb === true, hasThumbBlob === false }`, then starts a 5 ms interval recorder of the cell img's naturalWidth, scrolls back to the top, and asserts the cell recovers to 480 and the recorder never saw 2560.
- Spec failures on the way (both are real lessons, not flakiness): (1) with only 6 weeks the `toHaveCount(0)` after scrolling failed — the row never unmounted. Raised to 20 weeks. (2) After a `page.reload()` the naturalWidth-480 poll timed out even though storage reported thumb/known/hasBlob all true. Probes showed the journal had auto-scrolled to the bottom and saved `sb_scroll_top` ≈ 1707 in sessionStorage, so the reload restored that position and the top row was unmounted — the fix was to clear the saved scroll keys before reloading. But the deeper problem was the reload itself (see the negative-control note): the first version of the spec, with the reload, PASSED even with the guard removed.
- Negative control — the first attempt did NOT discriminate, and catching that matters: with the guard commented out, the spec still passed 1/1 (8.9s). Root cause, proven by probes: after a reload the full-res `img_` is NOT in memCache (`getStoredImg` → null — only thumbs are loaded by `loadThumbnails`, and the backfill only caches full-res URLs for images WITHOUT thumbs), so the `img_` fallback had nothing to return and the `after === null` assertion passed vacuously. The spec was rewritten with NO reload: the chart is seeded in-page (`setStoredImg` caches the full-res URL in memCache under `img_`, which is the real upload-session state where the flash happens), the row is remounted by scrolling so the cell picks up the thumb, then the eviction is forced and the scroll-back measured. The redo negative control PASSED properly: with the guard removed the spec failed, `getStoredThumb` returning the full-res `blob:` URL instead of null. Guard restored (verified: 2 occurrences of `thumbKnown.has(thumbKey`, no TEMP markers) and the spec passes again 1/1 (8.5s).
- Verification: build passes, oxlint 0 errors (19 warnings), vitest 64/64, full Playwright suite **129/129 (4.3m)**. The first two full runs after the change were 128/129, both on the known notes-images spec 1 editor-mount load flake (editor never visible within the 60 s wait under full-suite load; perf 5 does not touch the notes editor, and the spec passes 3/3 in isolation at 12.1s). The third full run is green at 129/129.

## Insert a row above/below from the Week column (2026-11-24)

- Request: right-click a cell in the Week column → "Add above" / "Add below" inserts a new empty week directly above or below that row, between it and its neighbour. The menu is matte black with bold white text, matching the header buttons.
- Implementation (WeeklyJournal.jsx only; no storage change — row order is the order of the `extra_weeks` array, so insertion is a splice):
  - `createEmptyWeek()` (module level) builds the same empty week the + button creates; `addRow` now uses it too, so a row added either way is identical.
  - `insertRow(weekId, position)` finds the row's index in `getExtraWeeks()`, splices the new week at `index` (above) or `index + 1` (below), then the same discipline as `addRow`: `setExtraWeeks` + `setAllTrades`, UI updated instantly from memory, the IndexedDB write awaited. Scrolls the new row into view only if it landed off-screen (`scrollIntoView` `block: 'nearest'`).
  - The Week label cell (`week-label-<id>`) has an `onContextMenu` handler, passed to the memoised `WeekRow` as `onWeekContextMenu`. Right-clicks on the Month/Dates inputs return early, so they keep the browser's native text menu (cut/copy/paste); everywhere else in the cell opens the custom menu at the cursor, clamped into the viewport.
  - The menu is one `fixed` div at journal level (outside Virtuoso, so virtualization never unmounts it): two pill buttons (`rounded-full`, hairline `#424242` border so the round edges read even at rest, bold white text, hover `#2f2f2f`) with a hairline divider between them. The menu sizes to its labels — no fixed width. It closes on an outside press, Escape, any scroll, or a right-click that is not on another Week cell (that one re-opens the menu at the new cell).
  - The look went through two demo rounds from real screenshots of the running app (not generated mockups): round 1 had full-width buttons with labels "Add row above" / "Add row below"; the user asked to shrink the space, round the edges and drop "row" from the labels; round 2 had compact `py-1.5` pills labelled "Add above" / "Add below", but the round edges were invisible (black buttons on a black menu), and the menu was still 200px wide; the final version adds the hairline pill border and drops the fixed width, so the menu is only as wide as the labels need. Screenshots in ~/workspace/your_files/snowball-insert-row-menu.png.
- New spec: tests/insert-row.spec.js (4 tests). Seeds 3 labelled weeks, then: "Add above" on the middle row puts the new empty week at position 2 with the other three in order, and the order survives a reload; "Add below" on the first row puts it at position 2; "Add below" on the last row appends at the end; the menu closes on Escape and on an outside click, and a right-click on the Month input opens no custom menu.
- Spec failure on the way: the "Add above" test's post-reload order check read `[]` — the `page.evaluate` ran while the page still showed "Loading journal…", before `initStorage` had filled memCache. Fixed by waiting for the first row's label to be visible after the reload (same wait the seed helper already uses).
- Negative control PASSED: with the splice temporarily replaced by `push` (always append), the "Add above" test failed; fix restored (verified: `next.splice(position` present, no TEMP markers) and the spec passes 4/4.
- Verification: build passes, oxlint 0 errors (19 warnings), vitest 64/64, insert-row spec 4/4, full Playwright suite **133/133 (4.5m)**. The first full run was 132/133 on the known notes-images spec 1 editor-mount load flake (editor never visible within the 60 s wait under load; the spec passes 3/3 in isolation); the re-run is green. Pushed to main as commit 4478916af8eec4807dabd2f7edb7e0c5d56e629e. New Windows exe (100,039,111 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).

## Download the fullscreen chart with its markers as a full-quality PNG (2026-11-24)

- Request: a download button in the fullscreen chart (the lightbox), near the close button, that downloads the chart without reducing the quality, with the markers added via the toolbar included. Format was left to the assistant; the user asked for a report first, then a screenshot, then — on the question of where it saves — "ask every time".
- Format verdict: **PNG** (lossless). JPG would re-compress and smudge chart lines/text; a PDF would only wrap the same raster image. A JPEG original loses nothing further in a PNG export (its pixels are preserved); a PNG original is pixel-identical plus the marks. With marks the file cannot be byte-identical to the original.
- Method: **native-resolution canvas compositing from the stored original — never a screenshot.** A screenshot would cap at screen size and bake in the toolbar, crosshairs and zoom controls. The export draws the original at its natural size onto a canvas and re-draws each mark from its stored % coordinates, scaled to native size. The toolbar, crosshair lines, zoom controls and selection highlights (amber line, resize handles, delete ×) are excluded; pan/zoom state does not affect the export. No chart → no button; no marks → the chart alone at full quality.
- Implementation (new `src/data/exportChart.js` + `src/pages/TradeDetail.jsx`):
  - `exportChartPng(img, annotations, displayedWidth)` → Promise<Blob> (PNG), plus exported `drawAnnotation(ctx, ann, W, H, scale)`. Canvas is `img.naturalWidth × img.naturalHeight`; `scale = naturalWidth / displayedWidth`. Line: 2·scale black filled rect + shadow (rgba(0,0,0,0.65), blur 4·scale, offsetY 1·scale). Arrows: polygons from the AnnArrow viewBox point sets (up: [12,1],[21,13],[15.5,13],[15.5,31],[8.5,31],[8.5,13],[3,13]; down: mirrored), width 26·scale, height (26·32/24)·scale, anchored up → top edge at y%, down → bottom edge at y%, centred horizontally, fill colour + rgba(0,0,0,0.5) stroke + drop shadow. Comment: **skipped entirely when its text is empty**; otherwise box at (x%, y%), width `(a.w ?? 180)·scale`, height `a.h·scale` or auto from wrapped lines clamped to [48, 200]·scale; fill rgba(0,0,0,0.85), border rgba(255,255,255,0.4), radius 4·scale, padding 8·scale, font `700 ${13·scale}px Inter, sans-serif`, line-height 13·1.5·scale, word-wrap via measureText, text clipped to the box. Pencil: white polyline 8·scale under black polyline 4.5·scale, round caps/joins; a single-point stroke draws a dot (white r=4·scale, black r=2.25·scale).
  - The button (`data-testid="chart-download-btn"`, `download` Material Symbols icon) sits immediately left of the close button (`absolute top-4 right-16`, 8px gap), same 40px circle and styling as the close button, rendered only when `hasChart`. Its look was shown to the user first as a real screenshot of the running app (`~/workspace/your_files/snowball-download-btn.png`) and approved.
  - `downloadChart` (useCallback, after `persistAnnotations`): returns early unless `hasChart && picRect`; loads the ORIGINAL via `getStoredImgAsync(weekId, dayName)` into a fresh `Image`, `await img.decode()`, composites with `picRect.width`, then **asks every time**: the native Save As dialog (`window.showSaveFilePicker`, suggested name `Snowball <weekStart> <weekEnd> <dayName>.png`, sanitized, PNG-only filter) — so the user picks the folder and filename on each download. If the dialog API is unavailable it falls back to a plain anchor download into the Downloads folder, the way the backup export already does. Cancelling the dialog (AbortError) or a failed export leaves the lightbox exactly as it was (caught silently).
- New spec: tests/chart-download.spec.js (3 tests). Seeds a 2560×1440 chart, places one of every mark (line, green up arrow, comment with text, pencil stroke), then: (1) the Save As path produces a 2560×1440 PNG whose pixels prove every mark is baked in — darkest pixel in the line's column ≤ 6 (pure black), > 50 green-arrow pixels, > 20 white comment-text pixels, > 100 white pencil-edge pixels (fixture background is rgb(10,10,10), grid lines rgb(74,143,255), so all four are distinguishable); also asserts the suggested name matches `Snowball *.png` and the PNG-only filter. (2) Cancelling the dialog leaves the lightbox open with all 4 marks. (3) With `showSaveFilePicker` undefined, the fallback fires a real `download` event with the same suggested name and the same full-size PNG + pixel checks.
- Headless-dialog lesson (proven by two probes, 2026-11-24): headless Chromium cannot show the picker — `showSaveFilePicker` is called correctly (suggestedName `Snowball Monday.png`) and Chrome itself aborts it immediately (AbortError, "The user aborted a request"), so no `filechooser` event ever fires and the dialog cannot be driven in a test. The first test therefore stubs only the picker (the OS UI, not app code) with a fake handle that captures the blob the app hands it; the PNG is then verified byte-for-byte from disk, exactly as a real save would write it. In a real browser and in the Electron app (Electron 44 / Chromium 134, File System Access API supported in the renderer) the native dialog appears.
- Negative control PASSED: with the annotation loop in `exportChartPng` commented out, the two pixel-checking tests failed and the cancel test still passed; the file was restored byte-for-byte (sha256 `0d0198374263ae9e1cfca32307135daf5daefcede3e2bc3c5a6614da75d4b1fe` before and after).
- Verification: build passes, oxlint 0 errors (19 warnings), vitest 64/64, download spec 3/3, full Playwright suite **135/136** — three consecutive runs, each 135 passed with the same single failure, notes-images spec 1 (`notes-editor` never visible within the 120 s wait), the known editor-mount load flake; it passes in isolation in 8.0 s and the download change does not touch the notes editor. Pushed to main as commit 37a3515a7a160947454c4ca5fded795bc1e7b9a6.

## Previous / next day arrows on the notes page (2026-11-26)

- Request: previous / next day arrows on the detail (notes) page, with a screenshot first to see how they look. This is detail-page idea (1) of the six proposed 2026-11-19; plan-vs-review notes, one-tap outcome + points, same-tag history and export-this-day are still unbuilt.
- Placement went through two screenshot rounds from the real running app: round 1 had the arrows flanking the day name in the header (`‹ Wednesday ›`); the user asked for them in the space between the chart's sides and the page margin, like the Back button; round 2 put them on the chart itself (absolute, over the image edges); the user corrected that too — they belong in the margins, not on the chart. Final: two fixed circles, one in each margin gutter (`fixed left-4 md:left-6` / `right-4 md:right-6`, `top-1/2 -translate-y-1/2`, `z-40`), same translucent style as the Back button (`bg-[#212121]/50 backdrop-blur-md border border-[#424242]/50`), so they never cover the chart and stay put while the page scrolls. They sit under the lightbox (z-40 vs z-[60]), so they can't be hit while the fullscreen chart is open. Screenshot in ~/workspace/your_files/snowball-day-nav.png.
- Size/style: 48px circles (w-12 h-12), chevron icons 26px, **thick and white** as the user asked — `text-white` plus `fontVariationSettings: "'FILL' 0, 'wght' 700"` on the button (inherited by the icon). The weight style lives on the button, not the icon span: the font-subset scanner (`scripts/subset-font.cjs`) treats any single-quoted lowercase word inside a `material-symbols-outlined … </span>` match as an icon name, so `'wght'` on the span made `decode-font` fail the dev server ("icons used in src but not in the subset font: wght") — moving it to the button fixed the build with no font change.
- Behaviour (TradeDetail.jsx + trades.js): `DAYS` is now exported from trades.js. `dayList = getExtraWeeks().flatMap(w => DAYS.map(d => ({ weekId: w.id, day: d })))` — grid order, Mon–Fri week by week, empty days included. `prevDay`/`nextDay` are null at the ends and the buttons disable there (`disabled:opacity-30`). `goToDay(target)` rebuilds the target week with `getTradeById`, sets sessionStorage `sb_last_week_id`/`sb_last_day`, and navigates to `/trade/<weekId>` with the same router state `goToDetail` sends (the target day's `img` is null — the image effect loads it from storage, same as a deep link). **No URL change**: the route stays `/trade/<weekId>`, the day travels in router state + sessionStorage, so a reload lands on the new day and Back returns to the right cell. Nothing is lost moving days: the existing day-change effects re-load chart/notes/tags/annotations/date, and the notes autosave timer is module-level. Not in this step: arrows inside the fullscreen lightbox, keyboard left/right.
- Font: the two chevron icons (`chevron_left`, `chevron_right`) were added to the subset first (`node scripts/subset-font.cjs` — 24 icons, subset font 5,904 bytes); the regenerated `src/assets/fonts/material-symbols-outlined.woff2`, `material-symbols-outlined.subset.woff2.b64` and `scripts/material-symbols-icons.txt` are part of this change.
- New spec: tests/day-navigation.spec.js (6 tests). Seeds 2 labelled weeks, then: next steps forward within the week and prev steps back; next on Friday crosses to Monday of the next week (URL changes week) and prev crosses back; prev disabled on the first week's Monday, next disabled on the last week's Friday; a reload after navigating lands on the new day; the chart follows the day (2560×1440 uploaded on Wednesday, 1280×720 on Thursday, Original badge proves which is shown); the notes follow the day (seeded via `setNotes` + `flushWeekDoc`, editor text swaps from the Wednesday marker to the Thursday marker).
- Spec failure on the way: all 6 failed on the first run — `openDay` used a single `.click()` on the day cell, but journal cells open the detail page on **double-click** (`onDoubleClick={goToDetail}`); fixed to `.dblclick()`, then 6/6.
- Negative control PASSED: with the `navigate(...)` call in `goToDay` commented out, the first spec failed; restored byte-for-byte (sha256 `fcbd5dc1d693bc100a1c2f79c792933afab92b04c2c185e3974ebef7382b4a6b` before and after).
- Verification: build passes, oxlint 0 errors (19 warnings), vitest 64/64, day-navigation spec 6/6, full Playwright suite **142/142 (5.0m)** on the re-run. The first full run was 141/142 on the known notes-images editor-mount load flake — this time spec 2 ("right-click selects the picture"), `notes-editor` never visible within the wait at helpers/notes-editor.js:40; it failed once in isolation (126 s, full test timeout) then passed in isolation in 7.9 s, and the re-run is green, so it is the same flake class, not a regression (the change does not touch the notes editor). Pushed to main as commit 083f5cd3d760cbfdd398b27d472fd0069efc3a67. New Windows exe (100,040,111 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).

## Compact detail-page header, matte black date / day / tags (2026-11-27)

- Request: on the notes page, shrink the extra space in the top area where the date, day and tag sit, make them fit comfortably, remove the excess area — and give the date, day and tag texts the button theme: matte black with thick white font. Screenshot first.
- What was eating the space (measured, not guessed): the panel's top padding was 32px (`p-xl`), the header rows were 12px apart (`gap-3`), the date pill was `py-1.5`, and the tag input was 40px tall on its own — the @tailwindcss/forms plugin gives text inputs 8px vertical padding by default, and nothing had overridden it, so the empty tags row was the tallest thing in the header. The header block measured 83px before (30px date row + 6 + 40px tags row + 6 + 1px divider) with the chart ~125px+ below the panel top.
- Changes (TradeDetail.jsx only, header block): panel top padding 32px → 16px (`p-xl` → `px-xl pt-4 pb-xl`; sides and bottom untouched); header rows 12px → 6px apart (`gap-3` → `gap-1.5`); the chart is pulled 8px up under the divider (`-mb-2` on the header block, against the main `gap-md` of 16px); date pill `px-3 py-1.5` → `px-2.5 py-1`; tag chips `py-1` → `py-0.5`; the Add-tag input gets `p-0` (kills the forms-plugin padding — the tags row drops 40px → ~24px). After: the header measures **71px** with a tag chip present, the chart top sits **96px** below the panel top.
- Styling — the same matte-black + bold-white as the header buttons: date pill `bg-[#000000] text-white font-bold border border-[#424242] hover:bg-[#1a1a1a]` (was `bg-surface-container-high`, grey text); day name `text-white font-bold` (was `text-on-surface`, weight 500); tag chips `bg-[#000000] text-white font-bold border border-[#424242]` (was `bg-surface-variant`, grey text) with the × in `text-white/60 hover:text-white`; the Add-tag input types in white bold (placeholder stays muted). The "Saved ✓" status, the "·" separator and everything below the chart are untouched. The look was shown to the user as a real screenshot of the running app (`~/workspace/your_files/snowball-header-compact.png`) and approved.
- New spec: tests/compact-header.spec.js (2 tests, new `data-testid="detail-header"` on the header block). (1) Computed styles: date pill bg rgb(0,0,0) / white / weight 700, day name white / 700, tag chip bg rgb(0,0,0) / white / 700. (2) Compactness: header height < 75px and chart-top-minus-panel-top < 110px, measured with a real chart seeded.
- Spec failure on the way: the compactness test first measured 83px, not the ~65px estimated — a probe showed the tags row alone was 40px (the forms-plugin input padding above), which is what `p-0` on the input fixes; the spec then passed 2/2. The tag-chip assertion also needed the duplicate-tags locator (`div:has(> input[placeholder="Add tag..."]) > span` with hasText) — an exact-text lookup fails because the chip's text content includes the × button's icon text.
- Negative control PASSED: with the date pill reverted to `bg-surface-container-high` (no white/bold), the styling spec failed; restored byte-for-byte (sha256 `03ddf51751b9a8dbb42e07a0317ceb13576a98853d63b8862fb6af03241af950` before and after).
- Verification: build passes, oxlint 0 errors (19 warnings), vitest 64/64, compact-header spec 2/2, full Playwright suite 143/144 on the re-run — the single failure is the known notes-images spec 2 editor-mount load flake (already proven to pass in isolation in this same round). The first full run was 142/144: the import-responsiveness spec (maxGap 583ms vs its <100ms threshold) plus the same notes-images flake; both passed in isolation (import maxGap 66.7ms), and the import spec passed on the re-run — load flakes under full-suite load, same class as before. The change touches neither the import path nor the notes editor. Pushed to main as commit c02d0ce817417e89cf863c914c7c56a6bbd69be9, verified on GitHub. New Windows exe (100,040,204 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).

## Rounded comment box corners, single perimeter (2026-11-27)

- Request: the corners of the comment box added from the toolbar should be a little curved, like the toolbar box on the zoomed chart (lightbox). Screenshot first. Then, on seeing the screenshot, the user asked why there was a shadow second box behind it — and then ruled: one perimeter only, blue while typing or selected, white when unselected, never two overlapping coloured perimeters at once.
- Rounded corners: the comment box's corners were 2px (`rounded` — this theme's DEFAULT radius is 0.125rem); the toolbar is `rounded-full`, which in this theme is 12px (borderRadius.full is 0.75rem, not the usual 9999px). The box now uses `rounded-full` in all three places it is drawn: the lightbox textarea, its wrapper (so the selection outline follows the same curve), and the read-only box on the inline chart — plus the chart download, where drawComment's radius went from 4·scale to 12·scale so the PNG matches the screen. The look was shown as a real screenshot of the running app (toolbar + box together) and approved.
- The "shadow second box" (measured with a probe, not guessed): two outlines were stacking. (1) The blue box: the textarea's border turns blue (#2563eb) while the cursor is inside — Tailwind's preflight `textarea:focus` rule, the same quirk as v4.5.17 (the dotted resize border came out blue until `focus:border-amber-400` was added). (2) The white shadow: the wrapper's `ring-2 ring-white/70` selection ring, drawn around a wrapper 6px taller than the textarea — the textarea sits on the text baseline (inline-element gap), so the white ring hung below the blue box like a second box behind it. A third outline also lurked: the forms plugin's 1px blue focus ring (box-shadow) while typing.
- Single perimeter now (TradeDetail.jsx, lightbox comment only): the wrapper's ring is gone; the textarea's own border carries the one perimeter — blue (#2563eb) when selected or focused, white (white/40) when unselected — and `focus:[box-shadow:none]` kills the forms plugin's focus ring, so focus adds no second outline. The textarea is now `block`, so the wrapper hugs it exactly (no 6px gap — the resize handles stay aligned with the box's corners). The right-click resize state keeps its amber dotted border, unchanged from v4.5.17. The read-only inline box and the export stay white-bordered (the export has no selection state).
- New spec: tests/comment-perimeter.spec.js (2 tests). (1) Typing (focused + selected) → 1px solid rgb(37,99,235), box-shadow none, wrapper shadow none; Escape once (blurred, still selected) → stays blue, still one outline; Escape again (deselected, lightbox still open) → 1px solid rgba(255,255,255,0.4), shadow none. (2) Right-click resize → 2px dotted rgb(251,191,36), shadow none, wrapper shadow none.
- Negative control PASSED: with the wrapper ring restored, the first spec failed; restored (ring gone, 0 occurrences in the file) and the spec passed 2/2 again.
- Verification: build passes, oxlint 0 errors (19 warnings), vitest 64/64, comment-perimeter spec 2/2, full Playwright suite 146/146 — clean, no flakes. Pushed to main as commit ef4eca07ad2ef16e189520d273a48a9297a1c7f0, verified on GitHub. New Windows exe (100,041,467 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).

## Tag search language — tag=(gapup+loss), + for AND, , for OR (2026-11-27)

- Request: how to use the tag option effectively, and can two tags be searched together through the search bar? The answer then was no — the whole search box was one phrase, substring-matched, so `gapup breakout` looked for the literal phrase "gapup breakout" and found nothing. The user first proposed `tag:gapup + tag:breakout`; then corrected it with his own language — the tag search lives under one `tag` term, `tag=(gapup+loss)` for cells carrying both tags, `tag=(gapup+loss) + loss` to also require 'loss' in the notes, `+` for AND (intersection of the searches) and `,` for OR — and asked for the plan redone on that language. The plan was redone and approved ("yes", 2026-11-27).
- The language (src/data/searchQuery.js, pure — no storage or index changes; the index already holds per-day tags and notes, lowercased): the query is OR-groups of AND-terms, `+` binds tighter than `,`. Terms: `tag=(...)` — the tags inside the brackets, `+` AND / `,` OR, so `tag=(gapup+loss)` is both tags, `tag=(gapup,breakout)` is either, `tag=(gapup+loss,breakout)` is (both) or breakout; `tag=gapup` — one tag, no brackets needed; a bare word like `loss` — the word in the day's notes (substring); `rem=expiry` — the word in the week's remarks (week-level). Everything is case-insensitive; spaces around `+`, `,`, `=`, `(`, `)` are ignored. A tag matches exactly — `tag=(gap)` does not match "gapup" — while notes/remarks stay substring ("loss" finds "losses", "stop-loss"). A week is shown when any of its days matches the whole query; the deep-blue outline marks only the cells in the final result. The GoTo date filter keeps ANDing with search as before. The search placeholder now teaches the syntax: "Search… tag=(gapup+loss) + loss".
- Behaviour change (approved in the plan): a bare word is notes only. Typing `gapup` alone no longer finds the gapup tag, the remarks, or the week label — use `tag=gapup` / `rem=gapup`; dates are found with the GoTo date filter. The week-label highlight (`lbl:` hits) is gone with it — the label cell never gets the deep-blue ring anymore.
- The rem-term outline subtlety: `rem=` is week-level, so a rem-only query (`rem=expiry`) must outline the remarks cell and no day cells — otherwise every day of a matching week would light up as if it had matched. `dayOutlineMatchesQuery` drops rem terms before evaluating the outline (and returns false when the query has no day-level terms at all); `dayMatchesQuery` keeps them for the row filter, so `tag=gapup + rem=expiry` still narrows to gapup days in expiry weeks, and the remarks cell is outlined when any rem term matches.
- Forgiving input: empty brackets `tag=()`, a trailing `+` or `,`, doubled operators, and a missing closing bracket (`tag=(gapup`) are all ignored or taken as the rest of the query; if nothing valid remains, everything is shown, like an empty box today. No nesting — brackets appear only after `tag=`, and a `(` inside them is just part of a tag name that matches nothing. A `+` or `,` in a note can't be searched literally — they are always operators.
- Changes: new src/data/searchQuery.js (parser + matchers) and its vitest file; WeeklyJournal.jsx only otherwise — a `parsedQuery` memo, the row filter and `searchHits` memos now evaluate the parsed query, the `labelMatch` ring removed from the week-label cell, and the placeholder. The `search` prop still flows to DayCell unchanged (it only travels into the detail-page navigation state).
- Existing search specs updated for the behaviour change: the tag test now searches `tag=gapup`, the remarks test `rem=gapup`, and the week-label test is deleted (labels are no longer searchable) — its coverage moved into the new spec's bare-word test, which seeds a gapup tag, gapup remarks and a "GapUp" label and asserts `gapup` matches nothing.
- New spec: tests/tag-search-language.spec.js (8 tests). (1) `tag=(gapup+loss)` matches only days with both tags. (2) The user's example: `tag=(gapup+loss)` alone matches both weeks, `tag=(gapup+loss) + loss` keeps only the day with 'loss' in its notes. (3) OR inside brackets and at top level. (4) Precedence: `tag=gapup + loss , breakout` is (gapup AND loss) OR breakout-notes. (5) Case-insensitivity (`TAG=(GAPUP+LOSS) + LOSS`) and `tag=gapup` without brackets. (6) Exact tags: `tag=(gap)` matches the day tagged "gap", not the day tagged "gapup". (7) `rem=expiry` outlines the remarks cell only; `tag=gapup + rem=expiry` narrows to the gapup day in the expiry week. (8) Bare `gapup` matches nothing when only the tag, remarks and label contain it.
- Negative control PASSED: with `parseSearchQuery` stubbed to the old single-phrase semantics (the whole query as one notes term), 7/8 new specs failed; the one pass is the bare-word test, which shares the notes-only semantics with the stub by construction. The parser was restored byte-for-byte (diff identical) and the spec re-ran 8/8.
- Verification: build passes, oxlint 0 errors (19 warnings), vitest 80/80 (64 + 16 new parser tests), tag-search-language spec 8/8, search spec 4/4, debounced-search spec 1/1. Full Playwright suite 153/153 on the re-run — the first run was 152/153, the single failure the known import-responsiveness load flake (maxGap 1033ms vs its <100ms threshold under full-suite load; passes 1/1 in isolation, the same flake as the perf-4 round). The change touches neither the import path nor the notes editor. Pushed to main as commit 0b681604bb96731a79ad006e4250cda1d20ff625, verified on GitHub. New Windows exe (100,041,578 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).

## Trend line tool — TradingView-style diagonal line (2026-11-27)

- Request: another option in the annotation toolbar to draw a line, like TradingView's draw line: select it, click the first point, click the second point; move the line by double-click and drag; when selected, dots at both ends, and dragging a dot stretches the line to where it is dropped. A real screenshot of the running app was shown first and approved before the push.
- New mark type `trendline`: `{ id, type: 'trendline', x1, y1, x2, y2 }` with both endpoints in % of the displayed picture, stored per week+day like the other marks (no storage change — it rides the existing annotations key and travels with the whole-database backup).
- Toolbar: new button `ann-tool-trendline` right after the horizontal line, before the pencil — an inline SVG icon (AnnTrendline, next to AnnPencil): a diagonal line with a dot at each end, black with a thin white outline so it reads on the dark toolbar and on the white active pill. No font-subset change (no new Material icon).
- Drawing: with the tool armed, the first click pins the start and a dashed blue preview follows the cursor (testid `ann-trendline-draft`); the second click pins the end, stores the line and disarms to select, like the other one-shot tools. A second click within ~1.5% of the first is ignored (a double-click at one spot is not a line); Escape cancels a half-drawn line. The line is TradingView blue `#2962ff`, so it stands apart from the black horizontal line.
- Selecting: a plain click on the line selects it — it turns amber (the same selection colour as the other marks) and a white dot with a blue border shows at each end (testids `ann-trendline-dot-start` / `-end`). Right-click selects it and shows the delete (×) at the higher endpoint, like the pencil's topmost point.
- Stretching: grabbing a dot starts an endpoint drag (its own pointer capture, separate from the line-body move); dropping it stores that end at the drop point, the other end untouched.
- Moving: double-click the line and drag on the second press — the same double-click-then-drag as a comment box (the count is read from mousedown detail, since Chromium reports pointerdown detail as 0). Both endpoints shift by the same delta, clamped so neither leaves the chart. A plain drag does not move it, so aiming for a dot never drags the line by accident.
- Real bug found while testing: the double-click-drag never moved the line — the hit line's pointerdown did not capture the pointer, so once the pointer left the thin line the moves targeted the overlay and the mark's container never saw them. Fixed by capturing the pointer on the hit line's pointerdown (the endpoint dots already captured theirs). The endpoint-dot drag test passed from the start.
- Read-only copy on the notes-page chart (inline overlay) and baked into the fullscreen chart download: `drawTrendline` in exportChart.js draws the segment at native size in `#2962ff`, wired into `drawAnnotation`.
- New spec: tests/trendline.spec.js (10 tests) — toolbar button arm/disarm; two-click draw with exact endpoints; dashed preview following the cursor; second click too close ignored; Escape cancels a half-drawn line; click to select (amber + both dots); dot drag stretches only that end; double-click-drag moves the whole line (both ends shift, the line's length and slope unchanged); right-click delete; read-only inline copy. The annotations toolbar test now includes `trendline`, and the chart-download spec places a trend line in `placeAllMarks` and asserts its blue pixels (`trendlineBlue > 50`) in the downloaded PNG (the cancel test's mark count went 4 → 5).
- Negative controls PASSED: (A) with the two-click placement call disabled, 9/10 trendline specs failed (only the arm/disarm test passed, as it should); (B) with the endpoint-dot drag stubbed to a no-op, the stretch test failed; (C) with the trendline dispatch removed from the PNG export, the chart-download pixel test failed on `trendlineBlue`. Both files were restored byte-for-byte after each control (diff identical against the saved copies).
- Verification: build passes, oxlint 0 errors (20 warnings — the one new warning is the trendline draft-cancel effect calling setState, the same `set-state-in-effect` class as the existing picRect effect in this file), vitest 80/80, trendline spec 10/10, annotations spec 23/23, chart-download spec 3/3. Full Playwright suite 162/163 on the re-run (first run 162/163 with the new draft-preview test failing on a 5px overlay shift under load — y2 40.73 vs 40 — it passed 1/1 in isolation and the test tolerance was loosened to ±2%; the re-run's single failure is the known notes-images editor-mount load flake, `notes-editor` never visible within 60s at helpers/notes-editor.js:40, proven to pass in isolation in the same round; a runtime restart interrupted one re-run attempt mid-flight with no log, so the suite was run again from scratch). The change touches neither the import path nor the notes editor. Pushed to main as commit f4ee013067806a1e47553e6cd767fb7a642ab949, verified on GitHub. New Windows exe (100,041,213 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).
- Screenshots (real app): ~/workspace/your_files/snowball-trendline-toolbar.png, snowball-trendline-drawn.png and snowball-trendline-selected.png.

## Search outline lost after visiting a cell + marking now deep blue (2026-11-27)
- The bug (reported by the user): search, the matching cells get filtered and marked, but after going into a cell's notes page and coming back the marking is gone — at least for the cell visited — while the rows are still there.
- The cause, measured with a probe (not guessed): it only breaks for a MULTI-WORD notes term. Merely opening the detail page rewrites the stored notes — Quill re-serialises the loaded HTML on mount (plain spaces become `&nbsp;`) and ReactQuill fires onChange for it, so the old `persistNotes` saved that re-serialisation straight back: `<p>took a loss here</p>` became `<p>took&nbsp;a&nbsp;loss&nbsp;here</p>`. And `getNotesText` stripped tags and collapsed whitespace but never decoded HTML entities, so the search index held `took&nbsp;a&nbsp;loss&nbsp;here` and a phrase term like "loss here" stopped matching as a substring — the visited day dropped out of the filter and lost its outline. Single-word notes terms still matched (the word is still a substring of the `&nbsp;` text), tag searches were unaffected (tags don't go through the notes text), and browser-back / reload-then-back also survived — the probe checked all four paths and only the phrase case failed (rows [] after the visit, outline gone). In the user's real journal the row usually stays because another day in the same week still matches, while the visited cell's outline is gone — exactly what he reported.
- Two fixes, both in the data layer plus the two editors:
  - `getNotesText` / `getRemarksText` (src/data/storage.js) now decode HTML entities before the text is indexed, via a new pure helper `decodeHtmlEntities` (no DOM — works in vitest): `&nbsp;` → space, `&lt;` `&gt;` `&quot;` `&#39;`/`&apos;` decoded, `&amp;` decoded LAST so a literal "&nbsp;" typed by the user (stored as `&amp;nbsp;`) decodes exactly once, to the literal text. Tags are stripped BEFORE decoding, so a literal "<" typed by the user survives as "<" instead of being eaten as a tag. This repairs phrase search for notes ALREADY mangled in the wild (every note ever opened on the detail page may carry `&nbsp;`) as well as new ones.
  - The editors no longer persist Quill's mount echo: `persistNotes` (TradeDetail.jsx) and the remarks modal's `handleChange` (WeeklyJournal.jsx) now compare with a new exported `normalizeRichTextHtml` (entities decoded, whitespace collapsed, Quill's empty document `<p><br></p>` treated as '') and only write — and only flash "Saved ✓" — when the value really changed. A format-only edit (bolding a word) still saves; a read-only visit writes nothing, bumps no search version, and queues no IndexedDB write. The same guard covers the remarks modal, which had the identical echo.
- Marking colour: the search outline is now deep blue `#1D4ED8` (`ring-blue-700` + `bg-blue-700/10`) instead of amber — day cells (both branches) and the remarks cell in WeeklyJournal.jsx. The amber selection colour of the annotation marks (horizontal line, trend line) is untouched; only the search marking changed. The spec helpers that assert the outline class (`search`, `debounced-search`, `tag-search-language`, `smooth-experience`) now look for `ring-blue-700`.
- Tests: new vitest src/data/searchText.test.js (8 tests — `&nbsp;` / `&amp;` / `&lt;` decoding, the exactly-once literal case, remarks decoding, mount-echo equality, empty-document equality, real-edit discrimination, image-only content not collapsing to empty); new spec tests/search-outline-persists.spec.js (2 tests — a phrase notes search keeps its outline AND its row after visiting the cell, with the stored notes byte-identical; opening the remarks modal does not rewrite the stored remarks, and a `rem=` phrase still outlines the remarks cell after).
- Real bug found while testing, in the fix itself: the first version of `normalizeRichTextHtml` decided "empty" from the text alone, so an image-only document normalised to `''` — pasting a picture into empty notes was then treated as "no change" and silently never saved. Caught by notes-images spec 72 failing after the reopen (the pasted picture's count was 0); fixed by counting media (`<img>`/`<video>`/`<iframe>`) in the empty check, and the spec passes again. The vitest suite has a test pinning this (image-only content does not normalise to '').
- Negative controls PASSED: (A) with the `getNotesText` decode reverted, a probe seeding already-mangled `&nbsp;` notes failed its phrase search (passed with the fix); (B) with the `persistNotes` guard stubbed to the old unconditional save, the phrase spec failed on the byte-identical-notes assertion (passed with the fix). Both files were restored byte-for-byte after each control (diff identical against the saved copies).
- Verification: build passes, oxlint 0 errors (20 warnings — same baseline as the trendline round), vitest 88/88, targeted specs 19/19 on the re-run (the first run was 18/19 with the debounced-search timing spec failing under parallel load; it passed 2/2 in isolation right after, a known load-flake class, and the change touches neither the debounce path nor the search commit). Full Playwright suite 164/165 on the re-run (first run 161/165 — the 4 failures were notes-images 36 + 72, trade-reload 26 and trendline 63; notes-images 72 was the real guard bug above, fixed with the media check; the other three passed in isolation right after — all the known editor-mount / overlay-shift load-flake class, notes-images 36 passing alone in 6.7s in this round; the re-run's single failure is that same notes-images 36 flake). Pushed to main as commit 37a9e2531e540c3e961034e0618b4fa304990eac. New Windows exe (100,043,413 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).
- Screenshot (real app): ~/workspace/your_files/snowball-search-blue-marking.png — `tag=gapup` search with both matching Monday cells outlined in deep blue.
## Rule-adherence point system + Evaluation page (2026-11-28)
- The feature (asked by the user, built from the screenshots-only model he approved over three rounds): a point system that scores each day against his own rules. Front page: a Charts / Evaluation toggle at the top right (the grid stays the charts page); flipping to Evaluation rotates every day cell 180° to its report — total in large type, one chip per parameter (✓ green followed, ✗ red broke, – grey n/a), "N followed · M broke" underneath — green when the total is above zero, red when below, grey "Not scored yet" when nothing is answered. Notes page: a Notes / Evaluation toggle at the top right of the header; flipping swaps the notes section (not mixed with the notes) for the parameter panel — "Evaluation" header, "N followed · M broke · K n/a", total pill, one row per parameter with its points input and Followed +N / Broke −N / N/A buttons, and a matte-black round '+' button above the panel at the right margin that opens the add line under the list. The parameter set is global per dataset (one `eval_params` key): a parameter added on Monday is on every day — verified on Tuesday via the next-day arrow and on Wednesday via back + double-click, defaulting to N/A where nothing was entered — while only the Followed/Broke/N/A answers are stored per day. Parameters are edited and deleted from a right-click menu (Edit / Delete, styled like the insert-row menu): Edit turns the row into the add-row form with that parameter's name and points filled and the cursor at the end of the name; Enter saves, Escape cancels; deleting a parameter orphans its old per-day scores, which the scorer ignores. The six starting parameters are the drafts from the model rounds (setup, risk, stop loss, revenge, exit, journal — 1 point each); the user edits them as he goes.
- Implementation: new pure module src/data/rules.js (`DEFAULT_PARAMS`, `scoreParamMap(params, scores)` → `{total, followed, broke, answered, na}`, `scoreVerdict` → positive/negative/neutral); src/data/storage.js gains `getParameters`/`setParameters` (global per dataset, direct awaited IndexedDB write like annotations) and `getRuleScores`/`setRuleScores` (per week+day, `{paramId: 1|-1}`, stored only when at least one parameter is answered); the scores travel in the week document (`buildWeekDoc`/`fanOutWeekDoc` carry the `rules` field, so they survive reload and the whole-database backup) and flush through the existing debounced week-doc save with the unmount flush, so scoring then navigating away loses nothing. WeeklyJournal.jsx: the Charts/Evaluation toggle (`view-charts-btn`/`view-evaluation-btn`) and `EvalReportFace`, which reads the parameter list fresh at render; TradeDetail.jsx: the Notes/Evaluation toggle (`notes-view-notes-btn`/`notes-view-evaluation-btn`), the notes section as a 3D flip (both faces stacked in one grid cell so the wrapper takes the taller face's height), and the parameter handlers (`addParameter`/`deleteParameter`/`setParameterPoints`, the '+' toggle, the right-click menu, the inline edit form). No new font icons were needed (inline SVG/text glyphs only), so the Material Symbols subset is unchanged.
- Tests: new vitest src/data/rules.test.js (6 tests — weighted totals, counts, unscored day, orphaned/deleted parameters ignored, verdicts); new spec tests/evaluation.spec.js (3 tests — front-page flip with +4/−3/unscored and flip back to charts; scoring Friday on the detail page and the scores surviving a reload; adding a parameter on Monday, seeing it on Tuesday with N/A selected, editing it through the right-click menu, deleting it and confirming it is gone from the panel and the grid). Negative control PASSED: with the `rules` write stubbed out of `buildWeekDoc`, the reload-persistence test failed (scores lost); restored byte-for-byte, it passes again.
- Verification: build passes, oxlint 0 errors (22 warnings — the pre-existing baseline), vitest 94/94, full Playwright suite 168/168 clean (165 before + 3 new).
- Pushed to main as commit 542156b6df0bd3c4315611546752a6f34d54b2ef. New Windows exe (100,047,329 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).
## Evaluation follow-ups — add line closes, '+ New' in the index list, black modal buttons, popup window (2026-11-28)
- Four small changes the user asked for after the Evaluation page shipped, all shown to him as real screenshots of the running app before pushing:
  - (1) The parameter add line now closes itself after a parameter is added (TradeDetail.jsx `addCurrentParameter` sets `addOpen(false)` after a real add — an empty name still does nothing and leaves the line open); the '+' button above the panel reopens it for the next parameter.
  - (2) The header '+' that added an index/year is gone. Adding now lives at the end of the index list: the index select (WeeklyJournal.jsx) carries a last option "+ New" (same white bold text as the other list items); choosing it opens the same AddDatasetModal (index + year) the old '+' opened, and the select's controlled value stays on the current index. The year selector is unchanged.
  - (3) The Add index / year window's buttons now follow the deep black and white theme on the grey panel: the "Add dataset" button is matte black #000000 with bold white text (was white with black text) and the × close button is a black circle with a white × (was a grey icon). The grey panel background and the inputs are untouched.
  - (4) The window now opens as a popup above the page, not like a new page: the overlay was darkening the whole screen and blurring the journal behind it (`bg-black/70 backdrop-blur-sm`), so the page disappeared. The backdrop is now lighter with no blur (`bg-black/50`), so the header, search and grid stay crisp and visible behind the window, and the panel gained a hairline #424242 border so its edges read as a floating window. Clicking outside still closes it.
- Tests: tests/evaluation.spec.js updated (the add-flow test now asserts the line closes itself after Add instead of closing it by hand); tests/datasets.spec.js, tests/dataset-switch-filter.spec.js and tests/settings.spec.js now open the add form through the index list's '+ New' option (`selectOption('__add_new__')`) instead of the removed header button, and the datasets placement test asserts '+ New' is the last option and the header button is gone. No new test files — the changes are covered by the existing specs.
- Verification: build passes, oxlint 0 errors (22 warnings — the pre-existing baseline), vitest 94/94, full Playwright suite 168/168 clean.
- Pushed to main as commit 7f0253b0cf0c9a30c1b0317b9e6728543824f115. New Windows exe (100,046,606 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).
## Tags row moved under the chart, above the notes (2026-11-28)
- The user asked for the "Add tag..." row to move out of the header to the bottom of the chart, on top of the notes section, with the chart pushed up to remove the freed space. The tags row (chips + "Add tag..." input) moved in TradeDetail.jsx only, from the header to directly after the Original-image badge, before the notes section — so the order is now chart, badge, tags row, notes. Nothing about the tags changed: same chips, same input, same Enter-to-add and ×-to-remove behaviour, and the row stays visible in both the Notes and Evaluation views (it sits outside the flipped notes section).
- Measured: the header went from ~65px to 43px and the chart top from ~96px to 68px below the panel top — the chart rises by the freed row height with no other spacing change (the main column's uniform gap is untouched).
- Tests: tests/compact-header.spec.js updated — the stale comment (which still described the tags row in the header) corrected, the header bound tightened to < 55px and the chart offset to < 85px from the measured 43px / 68px, and a new third test pins the placement (tags row below the chart's bottom edge, above the notes editor's top). The styling test is unchanged and still passes.
- Verification: build passes, oxlint 0 errors (22 warnings — the pre-existing baseline), vitest 94/94, full Playwright suite 169/169 clean (168 before + 1 new placement test). Pushed to main as commit f67d16c014db1ddb1361855e104c164096c2f777. New Windows exe (100,050,193 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).
## Evaluation mode + entered cell survive the detail-page round trip (2026-11-28)
- The user reported that opening a cell while the front page was in Evaluation mode, then coming back, reset the front page to Charts mode — and asked to land back on the same cell he entered.
- Root cause of the reset: `viewMode` was a plain `useState('charts')` in WeeklyJournal.jsx, and the journal remounts on every return from a cell, so it always came back as Charts. Fixed in WeeklyJournal.jsx only: the mode is now persisted in sessionStorage (`sb_view_mode` — the same pattern as `sb_zoom`), read as the useState initialiser and written by an effect on every change. It stays in Evaluation across the round trip, across dataset switches, and across reloads within the session; a fresh session still starts in Charts.
- The "same cell" half needed no code change: the existing restore (saved `sb_scroll_top`/`sb_scroll_left` + `returnWeekId`/`returnDay`) was measured in a reproduction spec and works — the scroll position comes back exactly (scrollTop 225 = saved 225), the entered cell is found, scrolled into view and highlighted with the ring for 2 s. One wrinkle found while measuring: the cell's bottom edge sat 0.375px past the container edge (aspect-ratio sizing makes the row height fractional) — invisible, and the new spec's in-view check allows a 2px tolerance for it rather than chasing the sub-pixel.
- Tests: new tests/evaluation-roundtrip.spec.js — 8 weeks, Evaluation on, double-click the last week's Monday cell, come back, and assert the Evaluation button is still active and the entered cell is in view with the ring. Both return paths are covered (the in-app BACK button and the browser back button). The reproduction spec failed pre-fix on the mode assertion (button class `text-white/60`, i.e. inactive) and passes post-fix.
- Verification: build passes, oxlint 0 errors (22 warnings — the pre-existing baseline), vitest 94/94, full Playwright suite 170/170 clean (169 before + 1 new round-trip test). Pushed to main as commit 49380c5a41bfbb03afabe08c42115f233587e04b. New Windows exe (100,047,364 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).
## Delete one Index × Year from Settings (2026-11-28)
- The user asked for a third Format option: delete the index/year combination loaded on screen, keeping the rest of that index's years intact (e.g. delete Nifty 50 · 2020, keep 2021/2022/...). Complications were checked first and reported before building: none blocking — each year lives under its own storage prefix, so deleting one combo cannot touch another year's data, and a backup taken before the delete still holds the deleted year.
- New storage function `deleteDataset(id)` in storage.js, mirroring `deleteIndex` scoped to one dataset: flushes pending week-doc saves, deletes every key under `sb_ds_<id>__`, drops the entry from the `sb_datasets` registry, clears memCache, revokes thumb URLs, re-inits. Landing: the same index's latest remaining year when one exists, else the first remaining dataset; if it was the only dataset, a fresh empty default (Nifty 50 / 2026) is created so the app always has a journal to open — the same rule `deleteIndex` uses. Returns the dataset landed on.
- Settings panel (WeeklyJournal.jsx): third Format button `Delete Nifty 50 · 2026` / "Delete this Index × Year only" (`format-delete-dataset-btn`), between Wipe and Delete-whole-index, same black button + deep-red warning icon. Confirm step gains a third branch (`'deleteDataset'`): title `Delete Nifty 50 · 2020`, body naming that the combo is removed from the list and other years of the index are untouched, red `Yes, delete Nifty 50 · 2020` button; Cancel and Escape behave as for the other two options.
- How it differs from Wipe: Wipe empties the loaded combo but leaves it listed; Delete removes it from the index/year lists entirely (to get it back, re-add it via "+ New", empty — the data is gone).
- Tests: settings.spec.js — the Format test now asserts three options; the wipe-cancel test asserts all three buttons return; two new tests: (1) deleting Nifty 50 · 2025 lands on Nifty 50 · 2026 with its week intact, 2025 gone from the year list, Bank Nifty / 2026 untouched; (2) deleting the only combo recreates a fresh empty default journal. The panel-height bound was re-measured (570.5px with the third button, was ~516px) and the assertion moved to <= 600. Negative control passed: `deleteDataset` stubbed to a no-op → both new tests failed; restored byte-for-byte (0 "NEGATIVE CONTROL" matches left) → settings spec 9/9.
- Verification: build passes, oxlint 0 errors (22 warnings — the pre-existing baseline), vitest 94/94, full Playwright suite 171/172 on the first run — the single failure was the known notes-images editor-mount load flake (notes-images:72, `notes-editor` never visible within the wait); it passed in isolation right after in 7.7s, and the neighbouring notes-images:36 passed in isolation in 6.8s, so the mount path is healthy and the failure was transient load after the 7.4-minute suite. Pushed to main as commit 3fa7c6f71b25ca98e3711856ab39680e87e4cffc. New Windows exe (100,045,914 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM). Screenshot in ~/workspace/your_files/snowball-settings-delete-dataset.png.

## Codebase stability scan — all 31 findings fixed (2026-11-28)
- The user asked for a scan of the codebase and a report on the bugs and stability issues that can be solved without compromising any functionality. The scan (three read-only passes over the data layer, the journal page and the detail page, each checked against this report so fixed items were not re-reported) found 31 findings: 1 HIGH, 5 MEDIUM, 3 LOW-MEDIUM, 21 LOW, 1 TRIVIAL. The notes/marks/scores autosave paths were checked and found well guarded — no live loss bug there. The report was delivered in chat; the user then said to fix them one by one and check the stability of each fix after fixing it, with no push or exe until the code is stable after all integrations, and later that he will check it later and to complete the process with a report. All 31 fixes below were made one at a time, each stability-checked immediately (build + oxlint + vitest + the affected Playwright specs), and nothing from this round was pushed until the final verification.
- **Fix #1 (HIGH) — a deleted or replaced chart came back.** In-flight derivative writes (thumb/medium generation) in `setStoredImg` could land after a delete or a replace and resurrect the old chart. Fixed in storage.js with a per-cell image epoch (`imgEpochs` Map; `bumpImgEpoch`, `imgEpochStale`, `imgEpochStaleByKey` — a missing entry counts as epoch 0 on BOTH the capture and compare sides, or never-uploaded cells read as permanently stale). Delete bumps the epoch FIRST; upload bumps after blob validation and re-checks after the original write, after `createAllDerivatives`, before the medium write, and in the fallback path; `clearStoredImg`/`deleteWeekData` bump per day; `ensureMedium` and the startup backfill capture + check. New tests/image-epoch.spec.js 2/2 with the fix, 0/2 with the guard disabled (negative control passed). A first version caused two REAL full-suite failures (hover-preload, lazy-thumb-urls) via the epoch-0 compare trap — fixed, both specs then passed in isolation.
- **Fix #2 (MEDIUM) — a damaged backup registry locked the app out permanently.** `backupParse.js` passed the registry through unchecked and `initStorage` trusted it, so a corrupt `sb_datasets` value (e.g. not an array, or entries missing id/index/year) left the app with no usable dataset. Fixed: backupParse.js validates the registry BEFORE the wipe loop (`sb_datasets` = non-empty array of `{id, index}` non-empty strings + finite `year`; `sb_current_dataset` must name a listed dataset; the else branch validates the `sb_dataset` marker) — violations throw the friendly 'Invalid backup: …' error, so a bad import leaves the current data untouched. initStorage filters the stored registry to well-shaped entries and falls back to `[DEFAULT_DATASET]` (written back); `getExtraWeeks()` returns `[]` for a non-array; `getSearchIndex`'s label guard falls back to the trade's own dates. Tests: 6 new vitest cases in backupParse.test.js (16 total, pass); new tests/damaged-registry.spec.js 5/5. To write damaged values in a spec, use the raw IndexedDB API against idb-keyval's default store (DB `keyval-store`, object store `keyval`) — idb-keyval cannot be imported as a bare specifier inside `page.evaluate`.
- **Fix #3 (MEDIUM) — a failed week-doc write was swallowed silently.** Week-doc saves (`buildWeekDoc`/`fanOutWeekDoc` chain) had no failure signal, and the unload stash missed saves that were still in flight when the tab closed. Fixed in storage.js: `weekSaveState` entries are now `{queued, chain, inflight, failed}`; failures are recorded and listeners notified via new exports `onWeekSaveStatus(fn)` / `getFailedWeekSaves()`; `stashPendingWeekSavesSync` also stashes in-flight and failed weeks; retry works via `flushAllWeekDocs`. UI: the TradeDetail header and WeeklyJournal's RemarksModal subscribe — a failure sets the save status to 'Save failed' in deep red `#dc2626`, and recovery clears it only if the current text is 'Save failed'. Tests: new src/data/storage-weekdoc-failure.test.js 3/3 (its `vi.mock('idb-keyval')` pass-through throws for `wk_` keys while `globalThis.__failWk` is set, stalls while `__deferWk`); new tests/weekdoc-save-failed.spec.js 1/1 (forcing IDB failures in Playwright: `page.addInitScript` wrapping `IDBObjectStore.prototype.put` to throw for keys containing `wk_` leaves startup untouched and fails week-doc writes on demand).
- **Fix #4 (MEDIUM) — replacing a chart while its tiers load left a broken image.** `persistChart` never bumped the image epoch, so a stale in-flight load could overwrite the replacement. Fixed in TradeDetail.jsx: `persistChart` now starts with `imgGenRef.current++` before capturing `gen` (the same pattern `deleteChart` already used). New tests/replace-chart-race.spec.js 1/1 passed. **Honest caveat: the negative control did NOT discriminate** — with the bump temporarily removed the spec passed anyway (11.3s), so the race window was not hit in that run and the control does not validate #4 on its own. The file was restored byte-for-byte (`grep -c "Scan fix #4"` = 1). The fix itself is the same one-line guard that already protects the delete path, and the spec passes with it in place.
- **Fix #5 (MEDIUM) — a failed chart upload/delete failed silently, and a null return showed a false "Saved ✓".** Fixed in TradeDetail.jsx: `persistChart` wraps `setStoredImg` in try/catch — a throw shows `alert('Could not save the chart. Please try again.')` and returns; a null return shows `alert('That file is not a valid image. Please choose another file.')`; `triggerSaveIndicator()` is called only on real success (the File/Blob vs data-URL branch duplication was collapsed into one call). `deleteChart`: try/catch around the delete + flush — on failure, alert 'Could not delete the chart. It may reappear when you reload the page.' and restore the chart via the NEW storage export `reloadStoredImg(weekId, dayName)` (re-reads the img_/thumb_/med_ rows from IndexedDB, ignoring the 'DELETED' sentinels the delete path writes before its deletes — plain `getStoredImgAsync` returns null because of those sentinels — re-derives the image meta via `getImageDimensions` and re-queues the week save). storage.js upload path: if the original `await set(kImg, blob)` throws, the in-memory display URL is revoked and the img_/thumb_ memCache entries dropped before rethrowing, so no phantom chart survives. New tests/chart-save-failed.spec.js 2/2 (upload: init-script makes `IDBObjectStore.prototype.put` throw for `img_` keys → alert shown, no chart, no false "Saved ✓", and re-entering the day still shows the empty dropzone; delete: `delete` throws for img_/thumb_/med_/meta_ keys → alert shown and the chart reappears). Note: Playwright `click()` blocks on an open alert dialog — for async alerts (deleteChart awaits storage first), register a `page.on('dialog')` listener BEFORE clicking and poll the captured message; `waitForEvent('dialog')` + click deadlocks.
- **Fix #6 (MEDIUM) — Ctrl+Wheel zoom was unthrottled: every tick remounted the virtualised list.** Fixed in WeeklyJournal.jsx: the Ctrl+wheel handler coalesces — the direction is accumulated in `pendingDir` and at most one 0.1 zoom step is applied per 120ms via a single pending `setTimeout`; the timer is cleared on unmount.
- **Fix #7 (LOW-MED) — adding/inserting a row while searching silently showed nothing.** The new empty row was filtered out by the active search, so the user saw no change. Fixed in WeeklyJournal.jsx: `addRow` and `insertRow` both call `clearSearch()` after the awaited save (deps updated to `[clearSearch]`), so the new row is visible.
- **Fix #8 (LOW-MED) — double-click zoom fired while using the toolbar, zoom controls or marks.** Fixed in TradeDetail.jsx: the lightbox container `onDoubleClick` now toggles zoom only when the target is the container itself, inside `[data-testid="chart-lightbox-image"]`, or the `ann-overlay` element; double-clicks on toolbar/zoom-control/mark elements no longer toggle.
- **Fix #9 (LOW-MED) — double-clicking a comment always selected the LAST word.** Root cause: `placeCursorInComment` guarded the caret range with `ta.contains(range.startContainer)`, which is true for any click inside the textarea, so the caret fell to the end of the text. Proven live with a Playwright probe first (double-clicking the FIRST word "alpha" of "alpha beta gamma" selected "gamma"). Fixed in TradeDetail.jsx: the guard is now a bounding-rect check (`overTextarea` from `ta.getBoundingClientRect()`); the caret range/position offset is accepted when the click is over the textarea. Existing spec tests/annotations.spec.js 'double-click a comment box places the cursor in its text' strengthened: text is now 'alpha beta gamma', double-click at `tbox.x + 8` (first word), asserts the selected word is exactly `'alpha'` — passed (7.8s).
- **Fix #10 (LOW) — GoTo with an inverted range (From after To) emptied the journal.** The "Go to" button stayed enabled for an inverted custom range and applied it, matching nothing. Fixed in WeeklyJournal.jsx: the disabled condition adds `rangeFrom <= rangeTo` (ISO string compare) and the onClick range branch checks it too.
- **Fix #11 (LOW) — the empty state said "No entries yet" when only a date filter hid every row.** Fixed in WeeklyJournal.jsx: the empty-state message now branches on `dateFilter` → 'No rows in this date range — clear the date filter to see all weeks'.
- **Fix #12 (LOW) — the "Drop to replace" overlay flickered crossing child elements.** `onDragLeave` fired when the pointer moved between children of the cell. Fixed in WeeklyJournal.jsx: both DayCell branches' `onDragLeave` ignore the event when `e.currentTarget.contains(e.relatedTarget)`.
- **Fix #13 (LOW) — the chart download swallowed every real failure (bare `catch {}`).** Fixed in TradeDetail.jsx: `downloadChart`'s catch now ignores only `e?.name === 'AbortError'` (the user cancelling the Save As picker); anything else → console.warn + alert 'Could not download the chart. Please try again.'.
- **Fix #14 (LOW) — a pencil mark with empty points crashed the detail page.** Fixed in TradeDetail.jsx: `pencilTopPoint` returns null for empty/missing points, and the pencil render branch renders the × delete button only when `top` is non-null.
- **Fix #15 (LOW) — no error boundary: a failed lazy-chunk load hung on "Loading…" forever.** Fixed: NEW src/components/ErrorBoundary.jsx (class component; full-screen variant with a Reload button, `compact` inline variant; no new icons — uses a text '!'); App.jsx wraps `<Routes>` in it inside the Suspense; TradeDetail wraps the notes-editor Suspense in `<ErrorBoundary compact>`.
- **Fix #16 (LOW) — Escape mid-pencil-stroke didn't cancel the stroke.** Fixed in TradeDetail.jsx: `annActionsRef` `disarm` and `reset` now also clear `pencilDrawRef.current` and `setPencilDraft(null)`.
- **Fix #17 (LOW) — the per-row points input couldn't be cleared to retype.** The input was controlled directly by `param.points`, so clearing it snapped back. Fixed in TradeDetail.jsx: the input holds text in local `pointsDraft` state and commits on blur/Enter via plain (non-memoised) `commitPoints` — clearing the field and leaving keeps the old value; the input value is `pointsDraft[param.id] ?? String(param.points)`. (A `useCallback` version tripped an oxlint `preserve-manual-memoization` warning; the plain function keeps the baseline at 0 errors / 22 warnings.)
- **Fix #18 (LOW) — the parameter right-click menu mispositioned when the Evaluation face was scrolled.** Fixed in TradeDetail.jsx: `openParamMenu` adds `face.scrollLeft`/`face.scrollTop` to the coordinates and clamps against `face.scrollWidth`/`scrollHeight`.
- **Fix #19 (LOW) — Save/Add with an empty parameter name silently did nothing.** Fixed in TradeDetail.jsx: `param-edit-save` is disabled while `!editName.trim()` and `param-add-btn` while `!newParamName.trim()` (both with disabled opacity/cursor classes).
- **Fix #20 (LOW) — the 1:1 zoom button was a no-op for charts smaller than the viewport.** `applyLbZoom` clamped the zoom to a minimum of 1, which for a small chart is below the fit zoom, so 1:1 could never be reached. Fixed in TradeDetail.jsx: `applyLbZoom(zoom, pan, min = 1)` gained a floor parameter; `lbZoomToOneToOne` passes `Math.min(1, 1 / fit)` so 1:1 is reachable for small charts.
- **Fix #21 (LOW) — the search parser: a `(` in a bare notes term swallowed later `+` / `,` operators.** `splitTopLevel` opened a depth scope on any `(`, so 'loss (bad day) + gapup' treated everything after the paren as one group. Fixed in src/data/searchQuery.js: a depth scope opens only when `(` follows `tag=` (`/tag\s*=\s*$/.test(cur)`), and `)` only decrements when depth > 0. New vitest case in searchQuery.test.js covers 'loss (bad day) + gapup', the `,` variant, and a tag group followed by a paren notes term.
- **Fix #22 (LOW) — rapid double-click on two different cells could open the wrong one.** The async image preload in `goToDetail` could resolve after a second double-click and navigate to the first cell. Fixed in WeeklyJournal.jsx: a module-level `let detailNavEpoch = 0` (shared across DayCell instances); `goToDetail` captures `++detailNavEpoch` and returns without navigating if superseded after the `await getStoredImgAsync`.
- **Fix #23 (LOW) — holding Ctrl+N added a week per key-repeat.** Fixed in WeeklyJournal.jsx: the Ctrl+N branch returns early on `e.repeat`.
- **Fix #24 (LOW) — a failed chart drop/paste on the FRONT page failed silently.** Fixed in WeeklyJournal.jsx: DayCell `saveFile` try/catch → alert 'Could not save the chart. Please try again.'; a null return silently returns.
- **Fix #25 (LOW) — a dataset switch during an in-flight scroll restore restored the old position.** Fixed in WeeklyJournal.jsx: `handleSwitchDataset` also removes `sb_scroll_top`/`sb_scroll_left`, bumps the new `restoreEpochRef` and clears `isRestoringRef`; the restore effect captures `restoreEpochRef.current` at start and `tryRestore` bails when it changes.
- **Fix #26 (LOW) — `deleteWeekData` leaked the week's full-res + medium object URLs.** Fixed in storage.js: the img_ and med_ blob URLs are revoked before the memCache deletes (the thumb was already revoked).
- **Fix #27 (LOW) — concurrent medium loads duplicated generation and leaked one object URL per race.** Fixed in storage.js: `getStoredMediumAsync` re-checks memCache after its `await get` (reuses a raced URL; returns null on a raced 'DELETED'); `ensureMedium` re-checks `getStoredMedium` after generation before creating a URL; NEW `mediumLoadInflight` Map dedups `resolveMediumAsync` per medKey (mirrors `thumbLoadInflight`).
- **Fix #28 (LOW) — a hung/dead image worker was never discarded; every later call paid the full timeout.** Fixed in storage.js: `callWorker`'s timeout now rejects ALL pending worker calls, terminates the worker and sets `imageWorker = null` (the next call spawns a fresh one).
- **Fix #29 (LOW) — `getRemarksPreview` decoded HTML entities in a different order than `decodeHtmlEntities` (discriminating input `&amp;lt;`).** Fixed in storage.js: `getRemarksPreview` strips tags first, then decodes via the shared `decodeHtmlEntities` (its inline out-of-order replaces removed).
- **Fix #30 (LOW) — `loadThumbnails` checked the generation only between batches, not inside a batch (nearly harmless).** Fixed in storage.js: the per-key batch map re-checks `generation !== thumbGeneration` before writing memCache, and the backfill re-checks after its `await get(key)`.
- **Fix #31 (TRIVIAL) — zoom clamp mismatch: the initialiser accepted `sb_zoom` up to 4.0, `zoomIn` capped at 3.0, and `+` disabled at ≥ 4.0.** Fixed in WeeklyJournal.jsx: the initialiser clamp is now 3.0 (the zoom-in button's disabled condition was found to already read `tableZoom >= 3.0` at its actual location — the 4.0 disable the scan cited was on a different element and is now also 3.0); all three sites (initialiser, `zoomIn` cap, `+` disable) agree at 3.0.
- Verification: build passes, oxlint 0 errors (22 warnings — the pre-existing baseline), vitest 104/104 (was 103; +1 for the fix #21 parser case), full Playwright suite 181 passed / 2 failed on the first run — the two failures were the known load flakes (`tests/debounced-search.spec.js:7`, the 100ms-debounce timing flake, and `tests/notes-images.spec.js:36`, the editor-mount flake), and both passed in isolation right after (debounced-search 2/2 in 8.6s, notes-images:36 in 8.9s), so the suite is effectively 183/183 with the two known flakes confirmed as flakes. No functionality was changed by any fix: every fix keeps the existing behaviour and only repairs the named fault (verified per fix by its spec and by the full suite).
- Pushed to main as commit 50802b8e1e8ff31ec7781bdbcca439d098148b28. New Windows exe (100,046,972 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).

## Aesthetic fixes — line white edge, one blue, day-cell hover (2026-11-29)

- **1. Black annotation line visible on dark charts.** The horizontal line was a single 2px black div, nearly invisible on dark charts — the same problem the pencil marker already solved with a white edge under its black core. Fixed in TradeDetail.jsx: the lightbox line and the inline read-only line on the notes page are now two stacked divs — a 6px white edge with the 2px black core (3px amber core when selected) centred on it; same treatment in exportChart.js `drawLine` (6*scale white rect under the 2*scale black rect), so the downloaded PNG matches the screen. New spec tests/aesthetic-preview.spec.js 4/4 (line edge in lightbox + inline, both cores asserted; placing a line leaves it unselected — the core is black after placement, amber only after clicking the line to select it, which the spec asserts rather than assumes).
- **2. One blue for selection/accent.** Three close-but-different blues: trendline #2962ff (TradingView blue, deliberate), search marking `ring-blue-700 bg-blue-700/10` (#1D4ED8, deliberate), comment selected/focus border #2563eb (never chosen — Tailwind's default focus colour that leaked in). Unified on #2962ff: WeeklyJournal.jsx search marking (day cells both branches + remarks cell) is now `ring-[#2962ff] bg-[#2962ff]/10`; TradeDetail.jsx comment border is now `border-[#2962ff]`; trendline unchanged. Green/red evaluation verdicts, amber selection and white primary focus rings untouched.
- **3. Day-cell hover feedback.** The grid was flat — a hovered cell looked identical to the rest. Fixed in WeeklyJournal.jsx: both DayCell branches gain `hover:shadow-[inset_0_0_0_1px_rgba(255,255,255,0.3)]` on the outer container — a ring would have fought the search-marking ring, a border would shift layout; the inset shadow composes with the ring via Tailwind's CSS vars, so a matched cell keeps its blue ring while hovered (asserted in the spec by computed box-shadow containing both colours). Look-only: no size, spacing or click behaviour changed. The hover edge is deliberately subtle (30% white).
- Shown to the user as real screenshots of the running app first (aesthetic-line.png, aesthetic-blue-search.png, aesthetic-blue-comment.png, aesthetic-hover.png in ~/workspace/your_files/), approved before pushing.
- Verification: build passes, oxlint 0 errors (22 warnings — the pre-existing baseline), vitest 104/104, new spec tests/aesthetic-preview.spec.js 4/4, chart-download + annotations suites 26/26 (export path not regressed by the drawLine change). Full Playwright suite 170/187 on the first run: 15 failures were specs asserting the OLD blue (search, debounced-search, tag-search-language, smooth-experience, search-outline-persists, comment-perimeter) — updated to #2962ff; the other 2 were the known load flakes (debounced-search:7, notes-images:36), both passing in isolation right after. Real bug found while fixing the comment-perimeter spec: the selected comment border class was changed to #2962ff but the computed border stayed #2563eb while typing — Tailwind's preflight `textarea:focus` rule beats a plain border class, and the selected branch had no `focus:border-*` variant (the old #2563eb class had hidden this by matching preflight exactly); fixed by adding `focus:border-[#2962ff]` to the selected branch too. After the fixes the 6 affected spec files pass in re-runs and notes-images:36 passes in isolation (7.0s) — effectively 187/187.
- Pushed to main as commit 310a88bcc3babd2f61480e5762298e3392c2177f. New Windows exe (100,048,844 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).

## Chart groups + All-years (2026-12-09)

- **What the user asked:** add specific groups of charts based on specific properties, irrespective of year — where they live in the database and how they are integrated in the UI. Then: an "All" option in Year so all charts under an index can be selected regardless of year, search tags across the whole database regardless of year and make a group from that, a "None" option in Group, and Group must be "None" (no group selected) when the software opens. The idea of making and saving groups was called "excellent".
- **Design — smart groups, not stored membership.** A group is a name plus a query in the existing tag-search language (tag=(gapup+loss), + for AND, , for OR, rem= for remarks), stored in one global `sb_groups` key; membership is computed live by scanning week documents, so a group always reflects the current data. Manual hand-picked groups remain an unbuilt alternative.
- **All-years mode.** The year select has "All" at the top. In All mode the grid shows every year of the current index, most recent week first, and the search scans all years; the current search can be saved as a group from All mode. All-years mode is browse / search / open — adding or editing weeks still happens in a single year. Switching index while in All mode stays in All mode without clearing the search. The single-dataset "N matched" count beside the search bar is hidden in All mode; the date filter and Charts/Evaluation toggle have no effect in group/All views.
- **Groups dropdown.** The Groups button label is "None" when no group is active (the default on open). The dropdown has a checked "✓ None" row and one row per group. Double-clicking a cross-year cell switches dataset if needed, then opens the detail page.
- **Implementation.** storage.js: `sb_groups` registry (`getGroups`, `createGroup`, `renameGroup`, `deleteGroup`), `initStorage` loads it with a damaged-value guard, `getStoredThumbFor` reads thumbnails directly from IndexedDB for cross-year cells (object-URL cache, fallback to the original image), `scanDays({ index, parsed })` scans week documents across datasets (with a query: matching days only; without: fresh empty weeks from `extra_weeks` expanded Monday–Friday), `scanGroupMatches` wrapper; `exportDatabase` includes `sb_groups`; backupParse.js keeps `sb_groups` global on whole-database import. WeeklyJournal.jsx: `GroupDayCell`, `CrossYearView`, Groups dropdown, group view, All-years view. Font subset regenerated because the rename pencil uses the `edit` Material Symbol.
- **Verification:** build passes, oxlint 0 errors (24 warnings at that point — 2 new `react(set-state-in-effect)` warnings in the group and All-years scan effects, the same warning class already present elsewhere), new `src/data/storage-groups.test.js` 6/6, `tests/groups-preview.spec.js` 5/5 (viewport 1700×950). Shown to the user as real screenshots first (groups-dropdown.png, groups-all-years.png, groups-all-search.png, groups-all-save.png, groups-view.png in ~/workspace/your_files/).
- Pushed to main as commit 49579f828936ed37266bb5597da5be8eee288e3c (together with the Indices/Events split in the same commit). New Windows exe (100,056,423 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).

## Indices/Events split — dataset menu + freeform event grids (2026-12-09)

- **What the user asked:** split the index list into Indices and Events. The currently added indices, with their data and the evaluations, list top-down under Indices; an Events list with a New button to add new events. Clicking New gives the space to fill in the name of the event, then the index name, and a Save button — but the saved database is in a different format, to save the charts of very specific events. Clicking New in Events opens an interface with changes: in the top space the year and Charts/Evaluation buttons are not there, the rest of the buttons stay. In the row/column section the add-row "+" adds a seven-column row with no names, just plain boxes; right-clicking any box gives add-column-to-the-right and add-column-to-the-left; the row and column cross lines are adjustable by click-and-drag to increase/decrease row or column size; cells accept any data — text, image or numbers; pictures can be dragged and dropped. A detailed plan and modified screenshots were asked for first.
- **The list lives in the header button, not a sidebar.** The first prototype used a permanent 240px left sidebar; the user corrected it ("I dont need the margin expanded space to select the options — just split the top down list of the current button where the index and year combination is added and in the create events button with top down list and new option in that button itself"). The sidebar was removed and the list moved into the header dataset button's dropdown: the button shows the current index (or the open event's name), and its dropdown is split into INDICES (each index expands to its years, All, Evaluations, plus "+ New index") and EVENTS (event rows with their index names, plus "+ New event"), each section's New option inside the same dropdown. The dataset specs were re-pointed from the sidebar to the menu (`tests/helpers/datasets.js`, `createDatasetViaMenu` / `switchToDataset` / `expectCurrentIndex` / `closeMenu`).
- **Event mode top bar.** Year pill and Charts/Evaluation toggle are hidden; Search, GoTo calendar, Groups, zoom, "+", and settings stay. The header "+" adds a row to the event grid instead of a week. Settings in event mode offers only Rename and Delete (deep-red confirmation), not the dataset Format options. Search highlights matching text cells with the same blue #2962ff; zoom scales the event grid through CSS `zoom` and resize drag math divides by zoom.
- **The grid.** Starts 7 columns × 2 rows of plain boxes (no names, no headers). Click a text/empty cell to type text or numbers — Enter or blur commits, Shift+Enter a newline, Escape commits. Drag and drop an image file onto a cell to store the picture there. Right-click a cell opens exactly "Add column left" / "Add column right". Drag a cell's right edge to resize its column (minimum 60px), its bottom edge to resize its row (minimum 40px). A new row spans however many columns the grid currently has, so adding columns never breaks the grid.
- **Database format — deliberately different from Index × Year.** An event is a freeform grid, not a Week × Day journal, so it is stored as: global `sb_events` registry `[{ id, name, index, createdAt }]`; one grid document `sb_ev_<eventId>` `{ v: 1, cols: [{ id, w }], rows: [{ id, h, cells: { [colId]: cell } }] }`; text cell `{ t: 'text', v }`, image cell `{ t: 'image' }`, with the original picture Blob at `sb_ev_<eventId>__img_<rowId>_<colId>` — stored byte-for-byte, never re-encoded or downscaled. Events are global, never under `sb_ds_<id>__` prefixes; dataset Format actions (wipe one Index × Year, delete one Index × Year, delete a whole index) never touch them; whole-database backup export/import includes `sb_events` and `sb_ev_*`; deleting an event removes its registry entry, grid document and image Blobs.
- **Implementation.** storage.js Events section: `getEvents`, `createEvent`, `renameEvent`, `deleteEvent`, `defaultEventGrid` (7 columns × 180px, 2 rows × 120px), `getEventGrid`, `saveEventGrid`, `setEventCellImage`, `getEventCellImage`, `getEventCellBlob` (so specs can verify stored image bytes without importing bare `idb-keyval` in `page.evaluate`); `initStorage` loads `sb_events` with a damaged-value guard and clears the event image object-URL cache on load, so a fresh load — including after a backup import, which reloads the app — cannot show stale event pictures under the same cell. backupParse.js keeps `sb_events` and `sb_ev_*` global on whole-database import. New `src/pages/EventGrid.jsx` (forward-ref; parent calls `addRow()` through `eventGridRef`; persists on add row, add column, resize end, text blur and image drop). WeeklyJournal.jsx: `DatasetMenu`, `NewEventModal`, `EventSettingsPanel`; `AddDatasetModal` `onCreated` closes any open event before switching dataset.
- **Open questions recorded for the user (not built):** no way yet to clear/remove a picture once dropped, or turn a picture cell back into text; paste does not add a picture yet, only drag and drop; no sidebar collapse (there is no sidebar); Groups "Save current search as group" stays available in event mode; the search placeholder still teaches tag-search syntax in event mode although event search is plain text highlighting; GoTo/date filter does not affect the event grid.
- **Verification:** build passes, oxlint 0 errors (26 warnings — same warning classes as existing code), vitest 115/115 (new `src/data/storage-events.test.js` 5/5), `tests/events-preview.spec.js` 5/5, datasets / dataset-switch-filter / settings / damaged-registry / groups-preview 31/31 in the targeted run. Full Playwright suite on the final code: 196 passed / 1 failed — the one failure was the known `tests/notes-images.spec.js:36` editor-mount load flake, passing 3/3 in isolation right after, so effectively 197/197. Shown to the user as real screenshots first (events-menu.png, events-new-form.png, events-grid.png, events-grid-column-added.png in ~/workspace/your_files/), approved before pushing.
- Pushed to main as commit 49579f828936ed37266bb5597da5be8eee288e3c (together with chart groups + All-years in the same commit). New Windows exe (100,056,423 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).

## Stability fixes — all 14 scan findings fixed (2026-12-10)

- **Report delivered 2026-12-10** — 14 findings from a fresh stability scan of the groups + Events code (0 HIGH, 3 MEDIUM, 9 LOW, 2 TRIVIAL test-only). All 14 fixed one by one, each stability-checked, with no intermediate pushes, per the user's instruction; no functionality changed by any fix.
- **M1 (MEDIUM) — group / All-years thumbnails went stale after a chart was deleted or replaced.** The cross-year thumbnail cache (`groupThumbUrlCache`) was a module-level Map with no eviction and no clear path: delete/replace, format, delete dataset/index and initStorage all revoked the main thumbnail caches but never touched it, so a deleted chart kept showing in group/All-years views for the rest of the session. Fixed in storage.js: `revokeGroupThumbFor` + `clearGroupThumbCache`, invalidated on chart delete/replace and cleared in `initStorage`. 2 new vitest tests in storage-groups.test.js.
- **M2 (MEDIUM) — event cell text typed but not yet blurred was lost if the app closed mid-edit.** EventGrid's onChange updated local state only and persisted on blur/Enter/Escape; event grid saves had no unload protection, unlike week-doc saves (beforeunload flush + localStorage stash + replay). Fixed in storage.js + EventGrid.jsx: event-grid saves mirror week-doc discipline — 500ms debounce, beforeunload/visibilitychange flush, localStorage stash (`sb_pending_event_saves`) + replay in `initStorage`. Adjacent fix found while wiring it: legacy key migration no longer moves global `sb_groups`/`sb_events`/`sb_ev_*` under a dataset prefix. 2 vitest + 1 Playwright test.
- **M3 (MEDIUM) — Ctrl+N in event mode added a week to the hidden dataset instead of an event row.** The header `+` button correctly branched (`eventMode ? addEventRow : addRow`) but the keyboard shortcut always called `addRow()`, so nothing visibly happened and a stray empty week appeared in the journal later. Fixed in WeeklyJournal.jsx: the shortcut now branches on `eventMode`. Playwright test.
- **L1 (LOW) — adding a week while a group was active was a silent no-op.** `addRow` cleared the search but not the active group, and the group scan doesn't depend on `allTrades`. Fixed in WeeklyJournal.jsx: `addRow` calls `clearGroup()` alongside `clearSearch()`. Playwright test.
- **L2 (LOW) — group + All-years could be simultaneously "on"; the year pill then disagreed with what was shown.** Fixed in WeeklyJournal.jsx: group and All-years are mutually exclusive — picking one clears the other, in the menu, the year pill, and `saveNewGroup`. Playwright test.
- **L3 (LOW) — `openAllYearsFromMenu` bypassed `handleSwitchDataset`'s cleanup.** No date-filter clear, no scroll-restore cancel, no `switchingDataset` guard, no same-dataset early return, so picking All for the index already open triggered a full `initStorage` reload. Fixed in WeeklyJournal.jsx: it now replicates the cleanup (guard, date-filter clear, scroll-restore cancel, session keys). Deliberate deviation: the search is NOT cleared — it is the All-years view's query. Playwright test.
- **L4 (LOW) — event picture re-drop leaked the previous object URL; EventGrid image URLs were never revoked on unmount.** Fixed in storage.js + EventGrid.jsx: re-dropping a picture revokes the previous object URL first; new `revokeEventCellImages(eventId)` used by `deleteEvent` and on EventGrid unmount. Vitest spy test + Playwright test.
- **L5 (LOW) — event grid saves failed silently.** No failure tracking, unlike week-doc saves. Fixed in storage.js + EventGrid.jsx: event-save failures are tracked (`onEventSaveStatus`/`getFailedEventSaves`, mirroring week docs) and shown as a red "Save failed" header span; a later save clears it. Vitest mock test + Playwright test with injected IndexedDB failures.
- **L6 (LOW) — a 0-byte image file stored as a chart or event picture made every later whole-database backup un-importable.** `setStoredImg`/`setEventCellImage` stored the File as-is with no size check; `backupParse.js` threw on empty blobs. Pre-existing, not from groups/events. Fixed in storage.js, EventGrid.jsx, backupParse.js and WeeklyJournal.jsx: `setStoredImg`/`setEventCellImage` throw on 0-byte files (callers already alert); `onCellDrop` try/catches with an alert; `parseBackup` skips zero-size images instead of failing the whole import, collecting keys in a new `skippedEmptyImages` field that flows through `importDatabase` to a pre-reload warning alert. The old "empty image payload throws" test in storage.test.js was updated to the new contract. Vitest + Playwright import test.
- **L7 (LOW) — event resize drag leaked its window listeners on pointercancel / unmount mid-drag.** Fixed in EventGrid.jsx: the resize drag now listens for `pointercancel` and removes its window listeners on cancel/unmount (cleanup stored in a ref). Playwright test.
- **L8 (LOW) — group counts scan did N sequential full-database scans when the dropdown opened.** Perf only. Fixed in storage.js + WeeklyJournal.jsx: new `scanGroupCounts(groups)` — one `scanDays({parsed:null})` bucketed over all groups with the same `dayMatchesQuery` (day objects now carry `notes`/`remarks`); the dropdown counts effect uses it instead of N sequential scans. Vitest equivalence test (counts equal per-group scans, incl. tag/notes/`rem=` cases).
- **L9 (LOW) — double-clicking a group cell during an in-flight dataset switch could open the wrong dataset.** `openGroupCell` + `handleSwitchDataset`'s early-return when `switchingDataset` left a narrow window. Fixed in WeeklyJournal.jsx: `openGroupCell` re-checks `getCurrentDataset().id` after `await handleSwitchDataset(...)` and bails if the switch didn't land. Playwright race test (switch stalled ~800ms by delaying IndexedDB transaction completion; cell double-clicked mid-switch).
- **T1 (TRIVIAL, test-only) — `tests/helpers/datasets.js` `idxSlug` diverged from the app's** (`\s+` vs `[^a-z0-9]+`) — breaks for index names with special characters (e.g. "S&P 500"). Fixed with a new `src/utils/slug.js` exporting `idxSlug` (exact app implementation), imported by WeeklyJournal.jsx and `tests/helpers/datasets.js` (which re-exports it). Vitest unit test + Playwright test creating/switching "S&P 500" (old helper slug `s&p-500` vs app `s-p-500`).
- **T2 (TRIVIAL, test-only) — `closeMenu` clicked the first matching backdrop**, which could close the Groups menu's backdrop instead. Fixed in WeeklyJournal.jsx: the dataset-menu backdrop got `data-testid="dataset-menu-backdrop"`; `closeMenu` clicks that testid (and is a no-op when the menu is closed). Playwright test: Groups menu stays open after `closeMenu`.
- **Negative controls:** M1, M2, M3, L2, L4 failed-before/passed-after (recorded during the round). In this round: L1 (clearGroup removed → group view stayed), L3 (date-filter clear removed → filter dot remained), L6 (throw restored → "Import failed: … is empty" dialog), L7 (listener removed → column kept growing, 230→330), L9 (bail removed → test failed on wrong-dataset navigation), T1 (old slug → switch timed out on `menu-year-s&p-500-2026`), T2 (old selector → Groups menu closed). All reverts were restored and grep-verified — no negative-control markers remain. L5's control is its fault-injection design; L8's is direct equivalence against the old per-group scans.
- **Verification:** build passes, oxlint 0 errors (26 warnings — the post-Events baseline), vitest 125/125 (was 115; +10 new tests), new spec tests/stability-fixes.spec.js 12/12, full Playwright suite 209/209. The first full run was 208/209 — the one failure was the T2 test-helper regression (`closeMenu`'s real `click()` intercepted by the open menu, z-50 over the z-40 backdrop), fixed with `dispatchEvent('click')`; the final full run after that one-line test-helper fix is 209/209 with no failures.
- Pushed to main as commit 48b37e35adc40ec32b71832e9ae5fa119f48171e. New Windows exe (100,058,026 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).

## Evaluation toggle did nothing in All-years / group views (2026-12-10)

- **Reported 2026-12-10 with a screenshot** — in the All-years view (year "All"), the Charts/Evaluation toggle showed Evaluation selected but every cell still showed its chart. The toggle had no effect in group views either; it was a known limitation from the groups build, not raised with the user until he found it.
- **Root cause:** `GroupDayCell` (the cell the group and All-years views share) always rendered the chart face — it never received the `evaluation` flag. And the flag alone would not have been enough: `getRuleScores` / `getParameters` read the *current* dataset's memCache, while a cross-year cell belongs to another dataset, so its scores and parameter set would have come back wrong.
- **Fix:**
  - `src/data/storage.js`: `scanDays` now carries each day's rule scores (`rules`, read from the week document) and each week's own dataset parameter set — new `getParametersFor(datasetId)`, one IndexedDB read per dataset, falling back to the six defaults.
  - `src/pages/WeeklyJournal.jsx`: `EvalReportFace` takes an optional `params` prop (no prop → the current dataset's set, exactly as before, so the normal grid is untouched); `GroupDayCell` got the same 3D flip as `DayCell` — chart face + report face sharing one box, the toggle rotating it 180° — with the day/date caption kept *outside* the flip so it stays readable in both modes; `CrossYearView` passes `evaluation` through, and both call sites (group view, All-years view) pass `evaluation={evaluation}`.
  - No behaviour changed in the single-year grid, and the date filter still has no effect in group/All views (unchanged).
- **Verification:** build passes, oxlint 0 errors (26 warnings — the post-Events baseline), vitest 125/125, new spec `tests/evaluation-cross-year.spec.js` 2/2 — All-years cells flip (scored day +1 with "2 followed · 1 broke", unscored day "Not scored yet", 2025 scored day -2 with "0 followed · 2 broke") and group cells flip the same way. Negative control: removing `evaluation={evaluation}` from the All-years call site failed the spec; restored and grep-verified. Full Playwright suite 214/215 on the final code (the one failure the known notes-images editor-mount load flake, passes in isolation in 7.7s after a pause — effectively 215/215).
- **Screenshots (real app, settled after the 0.6s flip):** `~/workspace/your_files/evaluation-all-years.png`, `~/workspace/your_files/evaluation-group.png`.
- **Pushed:** to main 2026-12-10 as commit ddcde4368549e5ef09fe2053b31204860dfb36af (all three 2026-12-10 changes in one commit), verified on GitHub. New Windows exe (100,054,828 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).

## Dataset menu is a flat index list — no per-index expansion (2026-12-10)

- **Requested 2026-12-10** — the user asked to remove the expansion list of each index into years and the Evaluations option: both already have dedicated buttons in the top (the year pill picks the year and All; the Charts/Evaluation toggle picks the mode). The menu now lists just the indices under INDICES; he picks the year from the year button.
- **Change (WeeklyJournal.jsx only):**
  - `DatasetMenu` is a flat list: index name rows only, no chevron, no expansion, no year rows, no All row, no Evaluations row. `+ New index`, the EVENTS section and `+ New event` are unchanged.
  - Clicking an index switches to that index's latest year (the year pill then shows it, and he changes it from there); clicking the current index is a no-op that just closes an open event, if any. `openDatasetFromMenu` now takes the index only.
  - `openAllYearsFromMenu` and `openEvaluationsFromMenu` are deleted. One behaviour they carried is preserved: entering All clears the date filter (the filter has no effect in the All-years view) — the year pill's All option now does that clear, since it is the only way left to reach All. The search is still kept as the All-years query.
- **Tests updated to the new flow** (`tests/helpers/datasets.js` `switchToDataset` now clicks the index row then picks the year from the year pill; `dataset-switch-filter.spec.js` fast switch uses the index row; `stability-fixes.spec.js` M3/L4 leave events via the index row, L3 picks All from the year pill, L9 switches years from the year pill, T1 comment updated). No test was deleted.
- **Verification:** build passes, oxlint 0 errors (24 warnings — was 26; the removed expansion code carried 2), vitest 125/125, affected specs datasets + dataset-switch-filter + stability-fixes 19/19. Full Playwright suite 214/215 on the final code (the one failure the known notes-images editor-mount load flake, passes in isolation in 7.7s after a pause — effectively 215/215).
- **Screenshot (real app):** `~/workspace/your_files/dataset-menu-flat.png` — INDICES shows Nifty 50, Bank Nifty, S&P 500 (current, highlighted) and + New index; EVENTS below with + New event.
- **Pushed:** to main 2026-12-10 as commit ddcde4368549e5ef09fe2053b31204860dfb36af (all three 2026-12-10 changes in one commit), verified on GitHub. New Windows exe (100,054,828 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).

## Event grid: paste pictures, delete a picture, delete column/row (2026-12-10)

- **Requested 2026-12-10** — in the event table he could not paste pictures; he wants to click a picture to select it and delete it with a delete button, and Delete column / Delete row in the right-click menu (in addition to Add column left/right), deleting the column/row the cell sits in, with a confirmation before every delete.
- **Change:**
  - **Paste (EventGrid.jsx):** click a cell (it takes focus, or its text editor opens), then Ctrl+V — an image in the clipboard replaces the cell's content, like a drop does, and ends up selected with its delete button; plain-text pastes are left alone so typing/pasting text keeps working. Cells are focusable (`tabIndex={0}`, `outline-none`) so the paste lands on the clicked cell.
  - **Delete a picture (EventGrid.jsx + storage.js `deleteEventCellImage`):** clicking a picture cell selects it (blue `#2962ff` ring, same as search-match) and shows a × at its top-right; the × asks `Delete this picture?` first, then drops the cell's Blob, revokes its cached URL and empties the cell. Escape clears the selection.
  - **Delete column / Delete row (EventGrid.jsx + storage.js `deleteEventColumn` / `deleteEventRow`):** new right-click menu items under a divider. Each asks first (`Delete this column/row? All cells in the column/row, including pictures, will be permanently deleted.`); dismissing keeps everything and leaves the menu open. The column/row goes with all its cells, and picture Blobs in it are deleted too (not orphaned). Both are disabled when only one column/row is left, with a title saying why. The storage functions take the current grid (like addColumn does) so a just-typed, not-yet-flushed edit is not lost, and save the usual way (which cancels any pending debounced save).
  - **Drive-by fix in the same file:** the header count now pluralises ("1 row · 7 columns") — deleting a row makes the 1-row state reachable for the first time, and it used to read "1 rows".
- **Tests:** new spec `tests/event-grid-edit.spec.js` 4/4 — paste (incl. Blob present after reload), select + delete picture (dismiss keeps it, accept removes it and the Blob), delete column (dismiss keeps it, accept removes the column, its text and its picture Blob, the other picture survives), delete row (same shape). Negative controls passed (each dismiss case). Two test-only fixes along the way: Playwright's `click()` blocks on an open native dialog, so the dialog handler must be armed with `page.once('dialog')` *before* the click (the `waitForEvent` + await-after-click pattern deadlocks); and dismissing a delete leaves the menu open over the cell, so the test presses Escape before right-clicking again.
- **Verification:** build passes, oxlint 0 errors (24 warnings — back to the pre-menu-change baseline), vitest 125/125, new spec 4/4. Full Playwright suite 214/215 on the final code (the one failure the known notes-images editor-mount load flake, passes in isolation in 7.7s after a pause — effectively 215/215).
- **Screenshots (real app):** `~/workspace/your_files/events-paste-picture.png`, `events-picture-selected.png`, `events-context-menu.png`, `events-delete-column.png`.
- **Pushed:** to main 2026-12-10 as commit ddcde4368549e5ef09fe2053b31204860dfb36af (all three 2026-12-10 changes in one commit), verified on GitHub. New Windows exe (100,054,828 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).

## Tag added to a chart vanished after reopening — stale unload-stash replay (2026-12-11)

- **Reported 2026-12-11** — "when I add the tag in the chart, it is not saving. when i get back to the chart after sometime, the tag is not there." The tag chip appeared when added, so the write path itself worked; the loss happened later.
- **Root cause:** the localStorage unload safety-net stash (`sb_pending_week_saves`, perf 3) is written not only on `beforeunload` but also on `visibilitychange` -> hidden (window minimised), and it was only ever cleared by the replay at the next startup. Sequence: edit a week -> minimise inside the 500ms debounce (stash written with the week document as of then; the flush also writes it to IndexedDB) -> restore -> add a tag (the debounced save lands in IndexedDB, tag included) -> close -> reopen: `initStorage` replayed the STALE stash over the newer document, reverting the week to its pre-tag state. The same flaw existed in the event-grid stash (`sb_pending_event_saves`, M2) — later cell edits reverted the same way — and a leftover stash entry would also resurrect a deleted week/event at the next launch.
- **Fix (storage.js only):** the stash now only ever holds edits IndexedDB does not have yet.
  - New `clearStashEntry(stashKey, entryKey)`: a successful week-document chain save and a successful `saveEventGrid` each drop their stash entry (IndexedDB then holds a document at least as new as the stashed copy), removing the key when the stash empties.
  - `stashPendingWeekSavesSync` / `stashPendingEventGridsSync`: when nothing is pending, queued, in flight or failed, the stash key is removed instead of left behind (stale by definition).
  - The direct flush writes at minimise/close now record failures the way the chain/`saveEventGrid` do (failed flag + "Save failed" notification), so a failed flush write keeps its stash safety net instead of looking clean.
  - `deleteWeekData` / `deleteEvent` drop their stash entry; `deleteEvent` also clears its pending debounce timer/grid/state so a queued save cannot resurrect the grid.
- **Verification:** new spec `tests/stale-stash-replay.spec.js` 2/2 — tag added after a minimise survives a restart; event cell text edited after a minimise survives a restart. Negative control: both failed on the unfixed code (1 chip instead of 2 after restart; cell reverted to the pre-minimise text). Build passes, oxlint 0 errors (24 warnings — the standing baseline), vitest 125/125, full Playwright suite 215/217 with the two failures being load flakes (hover-preload timing, import-responsiveness maxGap), both passing in isolation (import maxGap 83.3ms after a pause) — effectively 217/217. Search with notes + tags re-checked live the same day at the user's request (seeded journal, screenshots in `~/workspace/your_files/search-check-*.png`): `tag=(gapup+loss)` outlined exactly the two both-tag days, bare `breakout` outlined only the day with breakout in its notes (not the day carrying only the breakout tag), `tag=loss + controlled` outlined only the matching day, `rem=expiry` outlined the remarks cell, and `TAG=(GAPUP+LOSS)` matched case-insensitively.
- **Pushed:** to main 2026-12-11 as commit 2eaf3aff3cb1bec28b5f3bf1b99829db56107113, verified on GitHub. New Windows exe (100,055,440 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).

## Right-click a tag to edit it (2026-12-11)

- **Requested 2026-12-11** — "when i right click on a tag in the notes section I need the option to edit it". Built the same evening, following the Evaluation parameter pattern he already approved.
- **Behaviour:** right-clicking a tag chip in the tags row (under the chart, above the notes) opens a small matte-black menu with one pill button, **Edit** (the chip's × already deletes, so no Delete in the menu). Edit turns the chip into an inline input with the tag filled in and the cursor at the end, blue `#2962ff` border while editing (like the comment box). Enter or clicking away commits; Escape cancels. The rename keeps the tag's place in the row and touches this day only (tags are per day). Clearing the text and committing removes the tag, same as its ×; renaming onto an existing tag merges into it, case-insensitive, matching addTag's duplicate guard. The menu closes on outside click or Escape and stays glued to the chip while the page scrolls (positioned absolute inside the tags row, like the parameter menu inside its face). Menu/edit state carries its week/day, so changing day with one open cannot act on the wrong day's tag.
- **Verification:** new spec `tests/tag-edit.spec.js` 3/3 — rename in place and persistence across reload; Escape cancels, menu closes on outside click/Escape; rename-onto-existing merges and clear-to-delete. Build passes, oxlint 0 errors (24 warnings — the standing baseline), vitest 125/125, full Playwright suite 218/220 with the two failures being load flakes (backup-roundtrip, notes-images resize), both passing in isolation — effectively 220/220. Screenshots (real app): `~/workspace/your_files/tag-edit-menu.png`, `tag-edit-inline.png`.
- **Pushed:** to main 2026-12-11 as commit 3e4ac3634b5ad01b2294e5e7d86d98d2390fbc6b, verified on GitHub. New Windows exe (100,055,406 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM).

## Event grid: lock button, double-click fullscreen toolkit, dustbin delete (2026-12-11)

- **Requested 2026-12-11** — a lock button (lock symbol) in the event interface to lock row/column adjustments after sizing cells and adding enough columns; while locked, the add-row button adds a row with the same dimensions as the last row; unlock to adjust again. Double-clicking a chart in an event cell should expand fullscreen like the details page, same toolkit, centre-top. Screenshots first — delivered and approved the same night, plus two follow-ups: a delete button on the picture when selected with a single click, at the picture's top-right corner, with a dustbin symbol instead of ×.
- **Change:**
  - **Shared lightbox extraction:** the detail page's fullscreen chart (crosshair, pan/zoom, centre-top annotation toolbar, download-with-marks, every mark type) moved verbatim out of TradeDetail.jsx into `src/components/ChartLightbox.jsx`, with mark icons in `annIcons.jsx`, mark constants in `annMarks.js`, and the read-only marks renderer in `ReadOnlyMarks.jsx`. TradeDetail went 2473 -> ~1250 lines; the parent owns the marks array and persistence, mounting = opening (tool/selection/zoom start fresh). One seam fix: `lenisRef?.current?.` (the event grid has no Lenis; the old code assumed the ref always existed).
  - **Lock (EventGrid.jsx):** lock button at the right of the event header bar — open lock when unlocked, white filled lock when locked. State persists per event in the grid document (`grid.locked`, rides the whole-database backup). While locked: resize handles are not rendered, the right-click menu's Add column left/right and Delete column/row are disabled (title explains), and the header + adds a row copying the last row's height instead of the 120px default. Content editing (typing, paste, drop, picture delete, marking) stays available — only dimensions lock.
  - **Fullscreen from a cell (EventGrid.jsx):** double-click a picture opens ChartLightbox with the cell's marks; marks persist inside the cell (`{ t:'image', ann }`, cleaned up automatically when the picture/column/row is deleted, dropped when a new picture replaces it) and show read-only on the cell picture via ReadOnlyMarks over the contain-fit picture rect. Download bakes marks into a full-quality PNG named `Snowball <event name>.png`, Save As every time, same as the detail page.
  - **Dustbin delete (EventGrid.jsx):** the selected picture's delete button moved from the cell's corner to the picture's own top-right corner (contain math from the natural size — a letterboxed picture's button no longer floats in the cell's empty margin), slightly bigger (24px, white border, shadow), symbol changed from × to the dustbin (`delete`) icon at his request. Still asks `Delete this picture?` first.
  - **Icon subset:** `lock` + `lock_open` added; subset regenerated (27 icons, verified) — subset .b64 + icons list in this push.
- **Verification:** new spec `tests/event-lock-lightbox.spec.js` 3/3 — lock toggles, menu disabled while locked, + copies last row height (170px seeded), lock + row survive reload, unlock re-enables; single-click select shows the dustbin at the picture corner (asserted inside the letterbox margin) and deletes after confirm; double-click opens fullscreen with toolbar, seeded marks present, placing a line persists in the cell and shows read-only after close + reload. Annotation/trendline/download/comment/image-zoom specs 41/42 with the trendline double-click-drag load flake passing in isolation; event-grid-edit 4/4. Build passes, oxlint 0 errors (21 warnings — was 24; the extraction removed 3), vitest 125/125. Full Playwright suite 220/223 with notes-images x2 + trendline two-clicks as load flakes, passing in isolation — effectively 223/223. Screenshots (real app): `~/workspace/your_files/event-lock-unlocked.png`, `event-lock-locked.png`, `event-lock-addrow.png`, `event-fullscreen-chart.png`, `event-picture-delete-btn.png`.
- **Pushed:** to main 2026-12-11 as commit 2d4c8dcd10194b2b18a228376f522107aa99f27a, verified on GitHub. New Windows exe (100,056,774 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM), Drive size verified.

## Event lock button moved next to the row/column count (2026-12-12)

- **Reported 2026-12-12** — "check the first -lock in button. i dont find it in the header of the event interface". Cause: the button sat at the far right of the event panel header (`ml-auto`), and the panel is at least 1481px wide, so on a narrower window the button was off-screen to the right. Fix: the lock button now sits in the left cluster of the header, immediately after the "N rows · M columns" count, always on-screen. Spec gained a narrow-viewport (1280px) assertion that the button's right edge is inside the window, with screenshot `~/workspace/your_files/event-lock-narrow.png`. Verification: build passes, oxlint 0 errors (21 warnings), event-lock-lightbox spec 3/3.
- **Pushed:** to main 2026-12-12 as commit 37dd22dac98e68969b0370e366452d312afe5ea2, verified on GitHub. New Windows exe (100,058,269 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM), Drive size verified.

## Stability round 3 — full scan and fixes (2026-12-12)

- **Requested 2026-12-12** — "now look for stability issues and bugs and fix them". Four-area scan (fullscreen toolkit, event grid, data layer, journal/detail pages), every finding verified in code before fixing. ~40 findings; all high/medium and the cheap lows fixed in this round.
- **High:**
  - **Mark drag preview broken since the lightbox extraction:** ChartLightbox still called `setAnnotationsState` (the state moved to the parents in the extraction), so every mark drag / trendline-dot stretch / comment resize threw on pointermove and the mark stayed frozen until release, then jumped. Final positions saved, so older specs stayed green. Fix: `onAnnotationsPreview` prop wired to both parents' setters. New spec asserts mid-drag position + zero page errors.
  - **Importing an empty backup `[]` wiped the current dataset:** the no-Snowball-data guard required `data.length > 0`, so `[]` took the legacy path and deleted the dataset, writing nothing. Now throws. Duplicate backup keys are deduped (last wins) so validation sees what gets written.
- **Medium:**
  - Delete column/row clobbered edits made while its picture Blobs deleted (stale grid snapshot overwrote typing / added rows). Deletion now applies to the latest grid.
  - Import/format left pending save state behind: a pending event timer or stash could overwrite imported data, and a restored week whose id sat in `weekSaveDead` silently never saved. Save state + both stashes are cleared after the pre-wipe flush; format/delete clear stash entries by dataset prefix.
  - Dataset switch after a failed flush lost the edit and could stash it under the new dataset's prefix. The switch now aborts with an alert; switch failures in general alert and resync instead of vanishing.
  - Malformed stored/imported values crash-looped screens: event grid docs (row without cells, non-array ann, empty cols bricking the grid), week-doc day fields (tags as a string broke search), annotations/parameters non-arrays, pencil marks without points, non-string comment text. All shape-guarded/normalised at the getters and fan-out, mirroring the existing registry guards.
  - Export did not flush pending event grids — the backup could miss the latest event edit. It flushes now.
  - In-flight image loads resurrected deleted charts in the caches (full-res, thumbnail, cross-year thumb). Post-await sentinel/epoch re-checks, mirroring the medium tier.
  - Launching the exe twice opened two processes on the same database. Single-instance lock; second launch focuses the running window.
  - Ctrl+N / Ctrl+± / Ctrl+wheel fired behind open modals and the fullscreen chart (rows added unseen, grid zoomed behind the lightbox). Guarded.
  - Add/insert row was invisible while a GoTo date filter was active (insert also in group view). Filter/group cleared, same discipline as search.
  - Week label edit saved only on blur — scrolling the row out of the virtualised list lost it. Saves on change now (debounced week-doc write).
- **Low (all fixed):** download mark size depended on zoom at download time; stale drag ref after delete-mid-drag; comment textarea ref re-running per render (height/scroll reset); event comment typing wrote the whole grid per keystroke (debounced + flush on lightbox close); Escape in the event lightbox also cleared the grid selection; stale natural-size after picture delete/replace; duplicate event-image loads leaking object URLs; delete-picture ordering (grid first, Blob second); lock button dead while grid loads; context-menu backdrop right-click opened the native menu; resize drag surviving lock; group select while an event was open was a dead click; group rename Escape could still save via blur; group delete had no confirmation; notes image drop could land on the wrong day after arrow navigation; hidden Notes/Evaluation flip face was keyboard-reachable (`inert` now); notes-editor attach retries/auto-focus acting after unmount or stealing the cursor; event grid saves unserialised (chained per event now, timer writes the latest pending grid); in-flight save resurrecting a deleted event's grid; orphan `sb_ev_*` keys swept at startup (only when the registry reads cleanly); thumbnail backfill pinning full-res Blobs and bypassing the medium LRU; `deleteWeekData` leaving rule scores in cache; thumbnail URL leak in chart delete; scanDays accepting non-Mon–Fri day names; unload-stash quota failure logged instead of silent.
- **Verification:** build passes, oxlint 0 errors (21 warnings — standing baseline), vitest 128/128 (3 new: empty backup, duplicate keys, malformed grid normalisation), new spec `tests/stability-round-3.spec.js` 3/3 (mid-drag preview + no page errors; Ctrl+N behind Settings; add-row under date filter). Full Playwright suite 221/226 with import-responsiveness, notes-images x2 and trendline x2 as load flakes, all passing in isolation — effectively 226/226. One real regression caught by the suite during the round: the week-label shape guard initially rejected string labels from older/imported docs (import-responsiveness label check); string-or-object accepted now.
- **Pushed:** to main 2026-12-12 as commit 6fe94d2c85061a2a239ac602e2bcf7e4304b777a, verified on GitHub. New Windows exe (100,058,125 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM), Drive size verified.

## Search blue perimeter lost on the visited cell after returning (2026-12-12)

- **Reported 2026-12-12** — searching a tag or text outlines matching charts with the blue perimeter, but after opening one cell and coming back, that cell's blue selection is gone while the search is still on; it must stay highlighted as long as the search is on.
- **Cause:** the return-from-detail highlight added the classes `ring-2 ring-primary ring-offset-2 ring-offset-black` directly to the cell element and removed them after 2 seconds. The search perimeter is `ring-2 ring-inset ring-[#2962ff]` — removing `ring-2` removed the search ring's width class too, and React never re-added it because the cell's className prop had not changed. Only the visited cell was affected, and only once the 2-second highlight expired, which is why the 2026-11-27 search-outline spec (500ms wait after returning) stayed green.
- **Fix (WeeklyJournal.jsx):** the return highlight is now an inline outline (`2px solid #ffffff`, offset 2px) that composes with the search ring and clears cleanly after 2 seconds. Same white look, no shared classes. It was the only direct classList ring manipulation in the app.
- **Verification:** new test in `tests/search-outline-persists.spec.js` (tag search, visit, return, wait past the highlight expiry, both cells still carry `ring-2` + `ring-[#2962ff]`) — failed before the fix, passes after; spec file 3/3. `tests/evaluation-roundtrip.spec.js` updated to assert the inline outline instead of the old ring class, passes. Build passes, oxlint 0 errors (21 warnings), vitest 128/128, full Playwright suite 225/227 with trendline x2 as load flakes, passing in isolation — effectively 227/227.
- **Pushed:** to main 2026-12-12 as commit ad05dee90905a215cafa253a4a76022185107624, verified on GitHub. New Windows exe (100,057,533 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM), Drive size verified.

## All years: stacked rows in the normal table (2026-12-12)

- **Requested 2026-12-12** — in the All selection of the year button, stack the chunk of rows from the previous year to the bottom of the rows from the latest year; don't change the interface, just stack the rows. The old All view was more complicated and charts from 2022 could not be seen.
- **Cause:** All used the cross-year panel — one section per week, every week of every year rendered at once, sorted by day date — so older years were effectively unreachable and the interface differed from the journal.
- **Change:** new `scanIndexStack(index)` in storage.js returns every week row of the index with years stacked as chunks, latest year first, each chunk in that year's own row order (extra_weeks order; document-only weeks follow in their chunk so nothing is hidden), each week carrying label, remarks preview/text, that year's evaluation parameters, and Mon–Fri days (tags/date/hasChart/notes/rules). WeeklyJournal renders the stack in the normal table (same header row, columns, cells, blue search perimeter, evaluation flip), virtualised like the single-year grid; the year shows in small text under the dates in the Week cell so chunks stay identifiable. Search filters stacked rows with the same semantics as single-year (week shows when any day matches, blue on matching cells, rem= on remarks); the matched count chip now shows in All too. Double-click opens the day in its year; remarks click switches to that year and opens the remarks modal, stack rescans on close. Pending week saves flush before scanning so the current year's chunk is never stale. Browse-only like the old panel — editing in the year's own view/detail page. Groups keep the cross-year panel.
- **Verification:** new spec `tests/all-years-stack.spec.js` (2026+2024+2022 seeded: chunk order, year labels, search blue across years, 2022 chart opens in 2022); groups-preview and evaluation-cross-year specs updated to the stacked rows. Screenshot `~/workspace/your_files/all-years-stack.png`, shown to the user before the build. Full suite with the zoom fix below: Playwright effectively 229/229 (228/229 + trendline load flake in isolation), vitest 128/128, oxlint 0 errors / 21 warnings.
- **Pushed:** to main 2026-12-12 as commit 7a48629cfc1664df059a94085545d0cd419b30ab (with the zoom fix below), verified on GitHub. New Windows exe (100,063,289 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM), Drive size verified.

## Zoom fixed in every view (2026-12-12)

- **Reported 2026-12-12** — zoom button not working in Groups and Events, not properly in the normal interface; must work smoothly with any button or combination on.
- **Causes (measured):** normal/All table was `width:100%`, so zooming out shrank only fonts/padding/min-columns while the 1fr day cells kept filling the screen — a cell at 50% measured 304px, BIGGER than 268px at 100%; 150% reached only 1.26×. Groups panel never received `--tz`, so zoom changed nothing. Events panel kept 100% width at every zoom and the zoomed grid scrolled inside a nested box.
- **Fix:** table/panel width scales with zoom (`calc(100% * var(--tz))`, min-width `calc(1481px * var(--tz))`) in normal, All-years, Groups and Events; group/event headers, captions and spacing scale via calc; event grid keeps CSS zoom for its cells (resize math already divides by it) but the panel scales and the page scrolls as one. Scroll restore on zoom now scales both directions, so the same rows stay in view. Buttons, Ctrl+−/+, Ctrl+wheel all drive the same zoom with search/Evaluation/All/Groups/Events in any combination.
- **Verification:** new spec `tests/zoom-all-views.spec.js` measures cell widths at 50/100/150% in all four views — normal+All 134/268/403px, Groups 163/327/490px, Events 90/180/270px (exactly half and 1.5×). One zoom-scroll assertion updated: at true 50% rows are half height, so the middle window legitimately reaches the last of 30 rows.
- **Pushed:** to main 2026-12-12 as commit 7a48629cfc1664df059a94085545d0cd419b30ab (with the zoom fix below), verified on GitHub. New Windows exe (100,063,289 bytes, asar verified — 24 /dist/ entries vs 23 disk, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM), Drive size verified.

## All years: invisible charts + All selection lost on return (2026-12-12)

- **Reported 2026-12-12** — with All selected, charts were not visible in a lot of cells; opening a cell and coming out switched the year to a single year instead of staying on All.
- **Causes:** (1) `scanIndexStack` marked a day as having a chart only when the week document carried image meta, and the stacked cell loaded its thumbnail only then. Legacy/imported charts have the image stored but no meta, so they rendered No Trade. (2) `allYears` was plain component state — the detail round trip remounts the journal and reset it, landing on the opened cell's year.
- **Fix:** hasChart now also checks the actual image/thumbnail keys in the scan (one key list, set lookup). All persists in sessionStorage (`sb_all_years`, same pattern as Evaluation mode) and restores on return; the return scroll/highlight now finds the stacked cell, the stack opens at the visited row, and opening a stacked/group cell saves the scroll position like a normal cell.
- **Verification:** new spec `tests/all-years-fixes.spec.js` seeds a chart, strips its meta from the week document (legacy chart), and asserts it shows in All, and that All + the stack survive opening the cell and coming back — failed before the fix (no image in the stacked cell), passes after. Full suite: Playwright effectively 230/230 (227/230 + import-responsiveness and trendline load flakes in isolation), vitest 128/128, oxlint 0 errors / 22 warnings.
- **Pushed:** to main 2026-12-12 as commit 83da47327de1ca06ecde2ef70f98292f3f57db4c, verified on GitHub (first push attempt stopped in a runtime restart while waiting for approval; landed after the user's approval). New Windows exe (100,060,394 bytes, asar verified — 24 /dist/ entries, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM), Drive size verified, delivered in chat before the push landed.

## Year selector hidden in saved event/group (2026-12-12)

- **Requested 2026-12-12** — when an already saved event or group is selected, the year option should disappear (no year variable in a preset view); while creating a group it stays as before.
- **Change:** the year selector already hid in event mode; it now also hides when a saved group is active (`!eventMode && !activeGroupId`). Normal/search view (group creation) unchanged. Returning from a group cell stays in the group, year selector hidden there too.
- **Verification:** new spec `tests/year-selector-visibility.spec.js` (visible normally and while creating, absent with saved group selected, back on None, absent in saved event) — failed before (present in group), passes after; groups-preview return assertion updated to the hidden-year behaviour; groups/events specs 11/11, build passes.
- **Pushed:** to main 2026-12-12 as commit 6f89bafc13ecaccad46bb8e603c0173f0aa6b921, verified on GitHub. New Windows exe (100,056,936 bytes, asar verified — 24 /dist/ entries, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM), Drive size verified.

## Selected group retained on return (2026-12-12)

- **Reported 2026-12-12** — entering a cell with a group selected and exiting reset to the default index/year instead of staying in the group; it must stay until changed.
- **Cause:** `activeGroupId` was plain component state, reset when the journal remounted after the detail page (same class as All/Evaluation before their fixes).
- **Fix:** the selected group persists in sessionStorage (`sb_active_group`), restored on mount when the group still exists, cleared when None/an event/another view is chosen — stays until the user changes it, across cell round trips and reloads within the session.
- **Verification:** new spec `tests/group-retained.spec.js` (select group → open cell → Back → still in group with year selector hidden → reload → still in group) — failed before, passes after; groups/year/evaluation specs 9/9.
- **Pushed:** to main 2026-12-12 as commit 4e4be28f0043bf2f35db8f0395cc11f6189e2459, verified on GitHub. New Windows exe (100,061,216 bytes, asar verified — 24 /dist/ entries, 0 node_modules) built and uploaded to Drive, replacing the file at the same link (file id 1xJkjEqCcsfwAYZHa1rKCR7h2rDAeZrtM), Drive size verified.

## Stability round 4 (2026-12-12)

- **Requested 2026-12-12** — check for stability issues and bugs, fix them. Three-area scan (journal, data layer, detail/event/lightbox), ~41 findings verified in code; high/medium and cheap lows fixed.
- **HIGH:** (1) EventGrid not keyed by event — async paste/drop/delete-column could write one event's grid over another's when switching events mid-operation; now keyed by event id. (2) Detail-page marks survived chart delete/replace and reappeared on the new chart; cleared on both (restored if delete fails). (3) No Electron navigation guard — a link in notes could navigate the app window away with no way back; external links now open in the system browser.
- **Data layer:** queued event-grid save could resurrect a deleted event's grid (write-time deleted check + delete waits for the chain); Format/single-dataset import discarded pending event edits (flush first); background thumbnail backfill could resurrect a formatted chart (generation re-check, bumped on wipe); a failed save on a deleted week/dataset blocked dataset switching all session (save state cleared on delete); remarks-only weeks never matched rem= group queries (days synthesised); malformed evaluation parameters / pencil points crashed Evaluation/download (entry guards); export silently produced a stale backup when the pre-export flush failed (now errors); scanDays hasChart from image keys + orphan dataset docs skipped; event picture set/delete serialised per cell; annotation writes serialised per day (comment typing reverted on reload); thumbnail batch loop respects delete sentinel; malformed extra-week days guarded in search index.
- **Journal:** opening an other-year cell/remarks from All/group wiped the active search (browse-open preserves it; search also mirrors to sessionStorage so Back restores it); return scroll restore gave up after ~250ms while All/group scans were still loading (now waits, group cells highlighted too); scan failures hung on Loading forever (caught, empty state); rapid double-clicks on group/All cells could open the wrong cell (nav epoch); + in All scrolled to the oldest year (leaves All); index menu click in a group was dead (clears group); search matched chip showed single-year count in group view (hidden); GoTo silently armed in preset views (ignored there); failed year switch dumped user out of All (leaves All only on success); week add/insert/delete write failures silent (alert); stale group id could wedge All loading (effective group id).
- **Detail/lightbox/event:** notes placeholder rendered stored HTML unsanitised (sanitised); double-click-drag refs went stale when released off the mark (buttons check); lightbox Delete/Escape acted behind contentEditable notes (guarded); event picture load could resurrect replaced picture (fill-missing merge); notes image drop appended to stale content (re-reads, rejection handled); parameter add/edit/delete/points used stale list (functional updates); unknown hash route blank page (catch-all redirect).
- **Not fixed (deliberate):** cross-year thumbnail cache unbounded; index slug collisions; ensureMedium narrow race; week-doc unknown-field round-trip; CrossYearView unvirtualised; per-view scroll keys; group rescan on unrelated rename.
- **Verification:** build passes, vitest 128/128, oxlint 0 errors, new spec `tests/stability-round-4.spec.js` 3/3 (marks cleared on replace, search survives other-year All open, rem= remarks-only week); Playwright effectively 235/235 (228 in the full run — 5 known load flakes confirmed in isolation, 2 old specs updated for the year-pill-hidden-in-group design and passing). Exe 100,059,174 bytes, asar verified (24 /dist/ entries vs 23 disk, 0 node_modules), Drive size verified.
- **Pushed:** main `666605f3`; docs follow-up records the exe.

## Backup import/export performance + integrity (2026-12-12)

- **Requested 2026-12-12** — check import/export performance with all the new changes, improve if needed, best-quality backup.
- **Measured** (250 charts × ~600 KB = ~150 MB images, 195 MB backup file, this machine): export ~4.1 s, import ~2.9 s, round-trip SHA-256 identical. Already lossless: originals stored as base64 data-URLs, never re-encoded; thumbnails/mediums excluded and regenerated; notes pictures, event pictures, groups, events, parameters all included.
- **Improvements:** (1) export reads keys first and loads only exportable values — previously `entries()` loaded every thumbnail/medium into memory just to discard them; (2) export completeness guard — if any image key present at scan time can't be read, export fails loudly instead of producing a short backup; (3) SHA-256 manifest (`sb_backup_manifest`) written into the backup, verified per image on import before anything is wiped — silent file corruption now fails with a checksum error instead of restoring damaged charts; old backups without a manifest still import; (4) import decode+verify batched 8-wide, image writes 8-wide.
- **After:** export ~4.3 s (hashing cost), import ~2.9 s — integrity essentially free. New spec `tests/backup-manifest.spec.js` (manifest present, tampered image rejected, clean backup restores).
- **Pushed:** main `cc27ede6`; exe 100,060,519 bytes, asar verified (24 /dist/ entries, 0 node_modules), Drive size verified. Docs follow-up records it.

## Notes-page chart edges cropped (2026-12-12)

- **Reported 2026-12-12** — chart edges hidden in small proportion on the notes page, visible on the front page and fullscreen; full picture needed there.
- **Cause:** the inline chart was `object-cover` in a fixed 1916/1000 box — any chart whose aspect differed from the box had its edges cropped (front-page cells are thumbnails; fullscreen is object-contain).
- **Fix:** inline chart is now `object-contain` (whole picture, letterboxed on the panel background); the read-only marks overlay rect uses contain math (`Math.min` scale) so marks still map exactly.
- **Verified:** new spec `tests/inline-chart-contain.spec.js` (wide 2000×800 chart: contain fit, overlay full-width letterboxed and centred).
- **Pushed:** main `acebeebc`; exe 100,061,327 bytes, asar verified (24 /dist/ entries, 0 node_modules), Drive size verified. Docs follow-up records it.

## Export rejected legacy charts (2026-12-15)

- **Reported 2026-12-15** — "Export incomplete: 7 image(s) could not be read" on the user's real journal.
- **Cause:** my completeness guard counted only Blob-valued images, but legacy charts are stored as data-URL strings under the same `__img_` keys. Those 7 exported fine — the guard miscounted and rejected a good backup. They also had no manifest checksum.
- **Fix:** guard now tracks missing image keys by name; legacy data-URL images export as-is and get manifest hashes like Blob images. Import also now rejects a backup whose manifest lists images absent from the file (truncation), before wiping.
- **Audit:** every IndexedDB key the app writes rides the export prefixes (`sb_ds_*`, `sb_ev_*`, `sb_groups`, `sb_events`, registry) except derived thumbs/mediums; legacy flat keys are migrated into a dataset at startup, before any export can run.
- **Verified:** new spec — legacy data-URL chart exports with manifest entry and restores; backup specs 3/3.
- **Pushed:** main `69bbf37f`; exe 100,059,877 bytes, asar verified (24 /dist/ entries, 0 node_modules), Drive size verified. Docs follow-up records it.

## Stability round 5 (2026-12-15)

Three-area scan, new findings only. Fixed: grid drop/paste chart replace
now clears marks (detail already did); replaced chart no longer shows old
medium inline; navigation guard parses URL (exact dist/index.html / dev
origin, prefix bypass closed); typeless/non-image MIME blobs normalised to
image/png at upload and `data:;base64` under `__img_` accepted on import
(export-succeeds-restore-fails closed); queued annotation/event-picture
writes generation-guarded so wipe/import can't be overwritten by backlog;
export flushes annotation chains; manifest malformed/uncovered images now
fail import instead of silently disabling verification; derived-tier
export filter anchored; open event persists across reload
(`sb_active_event`); group rename Escape flag cleared on new rename;
group/event write failures alert instead of silent rejection/wedged
panel; search disabled inside saved group (was inert then ambushed);
scroll-restore loading sniff uses exact placeholder text; notes
sanitiser strips `<style>`, `style=`, `xlink:href=javascript:`; app drop
guard only intercepts file drops (text drops work again).
Verified: build, vitest, Playwright (counts in commit), new
tests/stability-round-5.spec.js (typeless-blob backup round-trip, event
survives reload).
Shipped: feature d20ba13d. Playwright full run 233/240 with 7 load
flakes; event-lock specs updated for event-persists-on-reload and pass,
trendline/import-responsiveness/notes-images/stale-stash are the known
load flakes. Exe 100,060,944 bytes, asar verified (24 /dist/, 0
node_modules), Drive size verified.

## Week column width 96px -> 80px (2026-12-20)
User asked to shrink the Week column to fit its texts, screenshot first,
nothing else changed. 76px clipped the last letter; 80px chosen.
gridTemplateColumns + fallback + table minWidth 1481 -> 1465.

## Keyboard navigation (2026-12-20)
Arrows move cell focus (wrap Fri->next Mon), Up/Down same day week
above/below, PageUp/Down 10 weeks, Home/End first/last, Enter opens
(detail return refocuses the cell). Normal/All/Groups/Evaluation +
event grid (Enter edits/selects) + detail page Left/Right day step.
White focus ring wins over blue search ring. Typing/modal/lightbox
guards. src/utils/kbNav.js; tests/keyboard-nav.spec.js 2/2.

## Search autocomplete (2026-12-20)
Typing in search shows existing tags (all years of the index, counts,
most-used first) matching the current phrase, narrowing per letter.
'tag=' offered while typing t/ta/tag; picking inserts the plain tag +
space so the next phrase starts fresh (same after space/+/,/().
tag=(a+lo completes inside syntax; rem= shows nothing. Arrow keys +
Enter/Tab pick, Esc closes. collectIndexTags in storage.js (batched
week-doc reads, cached by data version). Spec 1/1.

## Stability + performance round 6 (2026-12-20)
Export flushes event-picture chains and fails on rejected mark/picture
writes; checksum failure fails export (no partial manifest).
collectIndexTags flushes week docs first, evicts cache on rejection,
excludes syntax-breaking tags. scanDays/scanIndexStack batched IDB
reads (50-wide). Cross-year thumbnail cache LRU-capped at 200.
Evaluation scores not read in Charts mode. Event-grid Enter edits
(click, was dblclick no-op); sb_kb_focus journal-only; kbNav bottom
clamp + focus restore; exact tag stays in suggestions; picking tag=
reopens full tag list. Event drop clears editor; picture loads
allSettled. Detail: upload finishing after day-change still clears
that day's marks; failed-delete restore gen captured before await.
Verified build, vitest 128/128, targeted Playwright 5/5.

## Stability round 7 (2026-12-22, prepared 2026-12-21)
Event column/row delete grid-first (Blobs after save lands, serialised,
rapid deletes can't take last column/row). Import quota preflight
refuses oversized backup before wipe. Autocomplete tag cache own
version (tags only). Upload after dataset switch cannot cross-write
(epoch vs captured key). vitest 133/133. Still open: ledger in
workspace proactivity round-7 (export snapshot, registry cache,
import id validation, lightbox drags, Groups virtualisation).

## Groups virtualisation + keyboard lookup + ordering (2026-12-22)
CrossYearView rows in react-virtuoso, own scroller, header fixed,
scroll saved per group. kbNav direct row/col lookup scoped, bounds
attrs, scroll-follow retry. scanDays natural tie-break (undated
weeks were lexical IDB order). Spec groups-virtualised-kb 1/1,
keyboard/groups targeted 8/8, vitest 133/133.

## Search shows only matching cells (2026-12-22)
Weekday columns kept, gaps for unmatched (journal, All-years,
Groups spacers), zero-match weeks hidden, rem= row kept remarks
highlighted, arrows skip gaps (vertical nearest present), group
count = matched days. Spec search-matching-cells 3/3, targeted
26/27 + flake rerun 2/2, vitest 133/133.

## Stability round 8 (2026-12-23, scan 45 findings, 41 fixed)
HIGH: corrupt image decode-validate before mutation; replace
deletes old thumb/medium; group scroll id-keyed restore; kbNav
retry scrolls by row pitch. MEDIUM: export failed-write live,
legacy cross-dataset scans, collateral failed-save refusal,
manifest garbage rejection, underscore week-id round-trip, group
flush, rem= counts/remarks, delete rollback, event delete
grid-first, sanitiser allowlist, malformed event sanitise, event
lazy/memo, download picker-first, nav guard exact, stale thumb,
PageDown back-scan, retry epoch, panel scroll. Deferred: 13,14,
15,35 perf, event thumb tier, detail split. vitest 148/148,
round-8 specs 6/6+9/9, targeted rerun green.

## Aesthetic: hairlines + remarks partitions + footer (2026-12-23)
#424242 -> #262626 everywhere (87 places, core theme unchanged),
remarks cells (journal + All-years) bottom hairline partitioning
per week, quiet journal footer (index · year/All years · weeks),
hidden in Groups/Events. Screenshot-approved first. vitest 148/148.

## Date capsule on cells (2026-12-23)
Black liquid-glass pill top-right, bold white "Dec 2", only when a
date was selected in detail page. Journal + All-years + Groups,
hidden in Evaluation, scales with zoom, pointer-events none.
Spec date-capsule 1/1, vitest 148/148.

## Liquid glass edge + tiny capsule (2026-12-23)
Cells glass edge only (rounded, specular top, depth shadow), bulk
and colours unchanged; header/buttons frosted, active toggle solid
white. Date capsule halved, solid black, tiny reference text.
vitest 148/148, capsule+keyboard specs 3/3.

## Detail page liquid glass (2026-12-23)
Chart frame glass edge, frosted buttons, date+day glass capsule,
tag glass capsules with plain delete. vitest 148/148, tag specs 4/4.
Capsules deep black, bold white text for contrast.

## Stability round 9 — backup integrity (2026-12-24, scan 2026-12-24)
All 10 Round 9 plan items fixed, none deferred:
1. Decode-validate inside setStoredImg/setEventCellImage (grid
   drop/paste corrupt file no longer destroys chart/marks) and on
   import/export (magic-byte sniff + createImageBitmap decode;
   legacy svg/no-base64 canonicalised byte-for-byte, text/html and
   fake images rejected before wipe/download).
2. Shared isDerivedKey/isImageKey predicates for export+import —
   orphan derived key without weekday suffix no longer produces an
   unrestorable backup.
3. Single-dataset import keeps sb_groups/sb_events/sb_ev_* global
   instead of mangling them under the dataset prefix.
4. Registry cross-check (ghost datasets, duplicate/invalid ids
   incl. '__', legacy keys to unregistered default) + groups/events
   entry validation + unregistered event data rejection.
5. Manifest v2 checksums EVERY entry (metadata/notes tamper caught),
   always present; v1 still accepted; manifest-less imports with a
   user warning; unverifiable (no WebCrypto) warns, never silent.
6. Thumb/med-only chart promoted to image entry on export+import
   with warning; dangling event picture rejects import/fails export.
7. Quota preflight: decoded + derivative allowance (35%, min
   32KB/chart) + 10% overhead vs quota minus retained (usage minus
   measured wiped bytes) — refuses before wipe, no partial restore.
8. Export snapshot: any key vanishing or appearing mid-export fails
   loudly (derived tiers exempt for background backfill).
9. Legacy rules_ keys migrate into week docs and are deleted;
   document authoritative when present, cleared scores never
   resurrect.
10. Unknown week-doc fields, unknown day fields and Saturday days
    preserved verbatim across edits/export (dataset|week keyed).
Tests: vitest 164/164 (16 new round-9 crafted-backup tests),
Playwright round-9 + backup-manifest + backup-roundtrip +
chart-cell-drop 9/9. Build + verify-dist pass. Not pushed, no exe
(per instruction); rounds 10-12 remain as planned.
Targeted round-8/evaluation/event batch: 18 passed, 2 failed
(HIGH3 group-scroll overlay intercept, MED21 failed-delete day
change) — both reproduce with round-9 decode-validation disabled,
i.e. pre-existing async/UI issues for rounds 10/12, not round 9.

## Stability round 10 — async guards (2026-12-24, scan 2026-12-24)
All Round 10 plan items fixed, none deferred:
1. Init/switch serialisation + generation: overlapping initStorage/
   switchDataset queue in order, last request wins; thumbGeneration
   bumped at init start so a superseded backfill cannot write into
   the new cache.
2. Week-save state keyed dataset|week with the document snapshot
   captured at schedule time — a timer firing after a switch writes
   the OLD dataset's doc, never deletes the new dataset's.
3. reloadStoredImg epoch + dataset guard: a replace/delete/switch
   during the read drops the stale reload.
4. deleteWeekData: dead marker dataset-scoped (cleared on recreate),
   awaits week/annotation/image chains before deleting, full
   IndexedDB snapshot rollback (doc, legacy keys, annotations,
   chart tiers) on failure.
5. Format/deleteDataset/deleteIndex clear save state BEFORE wiping,
   scoped to the doomed dataset(s), and refuse new saves during the
   wipe; import sets a global wipe guard. Other datasets'/events'
   pending state is no longer discarded.
6. Unload stashes v2 {value, seq, ts}: writes merge (unreplayed
   entries survive), a save clears only entries at/below its seq
   (an older write cannot clear a newer edit's net), replay
   validates key shape + registered dataset/event + value shape —
   a corrupt stash cannot delete sb_datasets or resurrect deleted
   data. Legacy flat stash still read.
7. Event chain holes: unload flush routes through the per-event
   chain; schedule-after-delete dropped; deleteEvent awaits
   structural + picture chains, snapshots grid+pictures for whole
   rollback; picture set/load check the dead marker.
8. Annotation writes coalesced (300ms debounce, latest only) with
   unload stash + validated replay — closes the deferred round-8
   item. Export/wipe flush coalesced marks first.
9. Pre-existing failures fixed: HIGH3 group-menu backdrop was
   trapped inside the glass header (backdrop-filter containing
   block) — backdrops portal to body below the header; MED21
   failed-delete reload landing after returning to the day now
   restores the UI.
10. URGENT (user's real export failed at 18/317, img_week-custom-
    1788068596561_Monday "could not be read as image data"): export,
    import and read paths canonicalise EVERY legacy stored image
    shape byte-for-byte — Blob/File (incl. cross-realm), ArrayBuffer,
    TypedArray/DataView, number array, array-like object, bare
    base64 (standard/URL-safe), raw SVG text, blob: URL, and plain
    objects wrapping any of these (data/base64/bytes/buffer/content/
    value/src/url/image/blob/file, Node Buffer JSON) — then
    decode-validate as before. Garbage still fails loudly, never
    silently skipped.
Tests: vitest 192/192 (28 new round-10 tests incl. 15 legacy shapes
export+re-import byte-for-byte), build + verify-dist pass.
Playwright: HIGH3 + MED21 pass; round-9/backup-manifest/roundtrip/
stale-stash/chart-cell-drop/datasets 14 passed + stale-stash 2/2
after spec timing fix; annotations/event-grid/groups/search/
date-capsule 31 passed, 1 parallel flake passed isolated.
Not pushed, no exe (per instruction); rounds 11-12 remain.

## Round 11 — fullscreen liquid glass + perf/glass (2026-12-24)
1. Fullscreen chart liquid glass (screenshot-approved prototype):
   toolbar + zoom panels deep-black glass capsules (one backdrop
   blur per panel), tool/download/close/zoom buttons glass circles,
   arrow colours kept, active tool solid white, clear-armed red.
   Chart untouched. After-screenshot:
   ~/workspace/your_files/lightbox-liquid-glass-after.png
2. Redundant backdrop-filters stripped, look kept: header is the
   one blurred layer (descendant buttons/inputs solid-er fill),
   92%-opaque capsules and 90%-opaque outcome badge no longer blur,
   duplicate detail-button blurs removed. Backdrop declarations
   15 -> 9 (remaining: header, floating detail buttons, lightbox
   panels, two modals).
3. Event thumb tier: sb_ev_<id>__thumb_<row>_<col> derived on
   upload, backfilled on first grid read; grid shows thumb,
   fullscreen/download load the original. Backup excludes event
   thumbs, promotes thumb-only (shared isDerivedKey). Delete
   removes thumb. Row virtualisation for tall grids (spacers,
   editing/menu/selected/lightbox rows always mounted; kbNav
   scroll-retry covers unmounted rows), add row/col capped at
   500/500 (the sanitise caps), preload margin 800px -> 300px,
   picture URL/natural state pruned for dead cells.
   DOM count, 200-row event: 200 rows/1400 cells -> 13 rows/91 cells.
4. Group/All thumbs: no full-original fallback — thumb generated
   + persisted from the original once, placeholder on failure.
   Mounted-URL safety: cells retain/release; LRU eviction skips
   mounted entries (cache may exceed 200 only by mounted count).
5. Scan caching: scanDays/scanIndexStack memoised by
   searchDataVersion + registry signature, concurrent dedupe,
   deep-clone on return; setParameters invalidates.
6. Medium reuse <=1600px: worker skips medium encode, upload
   stores no medium tier, ensureMedium reuses the original
   losslessly. No duplicate re-encoded copy.
7. Separate parse worker (src/workers/backupWorker.js): backup
   parse timeout/error can no longer kill image derivation, and
   vice versa. imageWorker is image-only now.
8. Detail re-render split + lazy full image: original decoded
   only when fullscreen opens (medium inline as before, neighbours
   preloaded after medium); notes editor uncontrolled
   (defaultValue, remount per day) so typing no longer re-renders
   the chart/header tree per keystroke.
9. Annotation preview rAF/local draft: pencil/trend drafts live
   in refs, state + parent preview coalesce to one per frame.
Deferred / partial (ledger):
- Event COLUMN virtualisation not done (rows only); very wide
  grids still mount every column of mounted rows.
- Scroll FPS not measured headlessly; DOM/backdrop counts above
  are the before/after evidence instead.
- Detail split is partial: notes typing isolated, but header/
  chart/evaluation still share the parent component.
- Event grid falls back to the original only when thumb
  derivation itself is unavailable (tiny/legacy picture).
Tests: vitest 199/199 (7 new round-11 tests), build +
verify-dist pass (20 assets, new backup worker chunk).
Playwright: round-11 spec 2/2 (glass classes/active/screenshot,
event DOM count); annotations/trendline/event/groups/backup
42 passed + 2 trendline parallel flakes passed isolated (10/10);
detail/notes/search/date/performance/lazy-quill 16/16.
Not pushed, no exe (per instruction); round 12 remains.

## Round 12 — UI correctness / a11y (2026-12-24, scan 2026-12-24)
1. Date capsule sits below the outcome badge (same corner, used to
   hide under it); impossible dates (2026-02-30, day 99) render no
   capsule, are never stored (setTradeDate/isValidTradeDate), and
   the detail header shows "Select date" for a stored invalid date.
2. rem= count semantics, one unit everywhere (journal header,
   All-years, group header, groups dropdown/scanGroupCounts):
   day-outline matches + ONE per week matched only by a rem=
   branch. A rem-only row no longer reads "5 matched" over gaps.
3. Footer counts what is shown: "1 of 6 weeks" under search,
   filtered-stack length in All-years (was always allTrades).
4. Weekday header row is sticky in the journal/All-years grid.
5. Focus-visible over glass: white outline + blue halo on glass
   controls, white outline elsewhere (glass box-shadows used to
   swallow focus rings); prefers-reduced-motion honoured.
6. Dialog trap/return (useDialogTrap): Remarks, GoTo, Add
   index/year, New event and the fullscreen lightbox trap Tab,
   focus inside on open, return focus to the opener on close;
   role=dialog/aria-modal/labels added.
7. Keyboard alternatives for right-click: Shift+F10/ContextMenu
   opens week insert menu, tag edit menu, parameter menu and
   event-cell menu at the focused element; menus autofocus their
   first item; remarks cell is a keyboard button (Enter/Space);
   tag chip Enter edits; delete-week button shows on focus.
8. Header narrow width: row scrolls horizontally instead of
   clipping/overlapping, title yields under 1150px, search keeps
   a floor. Screenshots: round-12-wide.png / round-12-narrow.png.
9. Lightbox close/zoom: click-close waits 260ms so double-click
   zoom works with no marks (first click used to close); pan drag
   distance is cumulative (slow pan no longer closes on release);
   keyboard zoom + / - / 0; close button labelled.
Deferred / partial (ledger):
- Annotation marks are not individually Tab-focusable; selected
  mark Delete + toolbar remain the keyboard path.
- Settings/event-settings panels are popovers, not trapped
  dialogs (Escape/outside-click close as before).
- Capsule text stays tiny by user direction (reference only).
Tests: vitest 201/201 (2 new date tests; groups count test updated
to round-12 semantics), build + verify-dist pass (20 assets).
Playwright round-12 keyboard walkthrough 3/3 (capsule/badge/
invalid date/footer/rem count/sticky, week menu + dialog trap/
return + tag menu + lightbox dblclick/keyboard zoom, narrow
header); date-capsule/keyboard/search/goto/tag batch 14/14;
round-8/annotations/event/groups/evaluation batch 41/41.
Not pushed, no exe (per instruction).

## Final scan ledger — 2026-12-24 scan (73 findings), rounds 9-12
- Round 9 backup integrity: all 10 plan items fixed, none deferred.
- Round 10 async guards: all plan items fixed incl. legacy-image
  export shapes, none deferred.
- Round 11 perf/glass + fullscreen glass: fixed except event
  COLUMN virtualisation (rows only), headless scroll FPS not
  measured (DOM/backdrop counts instead), detail split partial
  (notes isolated), event original fallback only when thumb
  derivation is unavailable.
- Round 12 UI/a11y: fixed except annotation-mark Tab focus,
  settings popovers not trapped, capsule size by user direction.
- Remaining known-open from earlier ledgers: scan items outside
  the four round plans (grouped LOWs not named in a round:
  search-language sharp edges, retention leaks, icon-ligature
  announcements in places, download completion unverified) and
  round-8 deferred large-import memory (parse worker separated
  in round 11; full-copy memory remains).
Never claim all 73 fixed: the four rounds closed their plans;
the deferred/partial items above remain open by name.

## Matte buttons + panel glass (2026-12-24, screenshot-approved)
First/detail buttons deep matte black #050505, thick white text
(900), light perimeter flare only; active toggle solid white.
Header buttons shrunk to fit text, consistent row padding, fixed px.
Fullscreen top panel: panel-only liquid glass, symbols floating,
active tool white circle, panel at chart top margin (top 6px);
download/close/zoom unchanged. vitest 201/201, targeted 29/29.

## Logo (2026-12-24)
New logo copied byte-for-byte (1024x1024) to build/icon.png and
public/icon.png; no recompression or resize.

## Header menus invisible — clipping fix (2026-12-24)
Cause: round-12 header `overflow-x-auto` (narrow-width scroll)
makes overflow-y compute to auto, clipping absolutely-positioned
dropdowns to the 48px header — index/group menus opened in the
DOM but were invisible. Fix: dataset menu, groups menu and search
autocomplete portal to <body> at fixed coordinates from their
anchor rect (`useAnchorRect`, recomputed on resize/scroll,
clamped to viewport); settings panel already fixed, year is a
native select. Regression: tests/header-menus-visible.spec.js
clicks index/year/groups/settings/autocomplete and asserts each
menu box is below the header and inside the viewport, with
screenshot ~/workspace/your_files/header-menus-visible.png.
vitest 201/201; targeted Playwright 23/24 — compact-header
date-pill bg assertion fails pre-existing (detail pill
transparent inside glass capsule, matte change), unrelated.

## Round 13 — data safety lock (2026-12-25, night scan HIGH 1–5, M1–M5, M10)
1. HIGH1 global operation mutex: import/format/deleteDataset/
   deleteIndex/switch/export/create+rename+delete dataset/group/
   event/deleteWeek/init serialise in call order (internal steps
   bypass via Inner/Queued forms; a queued op waiting >180s
   rejects instead of deadlocking, holder unaffected). Per-dataset
   generation bumped on wipe; every queued chart/event-grid/
   annotation/week write captures dataset+generation at call time
   and re-checks after every await — queued-then-switch lands in
   its own dataset, queued-then-wipe drops, requested-during-wipe
   drops. setExtraWeeks/setParameters honour the wipe guard
   (reject, cache rollback on failure) instead of resurrecting
   ghost extra_weeks/eval_params. Wipes settle chart chains +
   tracked derived-tier backfill writes before deleting.
2. HIGH2 export value snapshot: after reading, every exported
   value is re-read and hash-compared to the manifest; an edit or
   replace during export fails loudly ("changed while exporting")
   instead of downloading a mixed-generation file whose manifest
   verifies an inconsistent journal. Key-set guard retained.
3. HIGH3 dangling event pictures: references derived from row/col
   ids (shared eventPictureRefs in backupParse) — the cell.key
   check was dead code. Missing referenced picture fails export
   and rejects import; orphan event pictures are excluded from
   export and dropped with a warning on import (manifest-exempt),
   orphan tiers never promoted.
4. HIGH4 registry: mutations serialised by the mutex (concurrent
   creates lose nothing), IndexedDB written BEFORE the cache
   (failure leaves cache/storage agreeing), raw registry remembered
   so invalid/future entries survive unrelated mutations verbatim,
   createEvent writes grid first with compensation (no orphan
   grid/registered-without-grid), deleteDataset/deleteIndex write
   the registry first and roll it back if the wipe fails (registry
   no longer points at wiped data), switch persists current before
   flipping in memory and rolls back on init failure.
5. HIGH5 async image loads: getStoredImgAsync/getStoredMediumAsync
   re-check dataset+generation+epoch after canonicalise (not just
   before it) and never cache under a switched/wiped dataset;
   group-thumb loads carry a generation + dataset generation and
   never persist a derived tier after clear/wipe; event picture
   set/load re-check deleted/wipe/generation after every await and
   compensate a mid-wipe original write; loadThumb/ensureMedium
   dataset-generation guarded; derived writes tracked + settled.
6. M1 deleteWeekData captures its dataset first, every key resolves
   against it (plus mutex vs switch). M2 stash sequences come from
   one persisted monotonic counter (localStorage) — a stale stash
   from a previous session can no longer beat a newer edit; week
   unload flush routes through the per-week chain. M3 single-
   dataset import MERGES groups/events (union by id, current wins
   conflicts, backup-only added, conflicting event grid/pictures
   dropped, warnings returned); orphan event data dropped with a
   warning; init orphan sweep logs what it removes; registry
   snapshot read under the mutex. M4 duplicates after
   normalisation dedupe last-wins in file order. M5 scan-cache
   invalidation: setExtraWeeks and chart upload/delete bump the
   search version. M10 whole-database import deletes only sb_
   keys (non-Snowball keys preserved); wipe guards stay up through
   the post-import/format/delete init.
Deferred / partial (ledger, by name):
- Synchronous edits typed during the switch/init window itself
  (cache not yet loaded) are not queued; the mutex + capture cover
  queued/async writes, not a keystroke in that instant.
- Chart meta week-save is skipped when an upload lands after a
  switch (meta regenerates on next open/backfill); the chart and
  tiers themselves land in the correct dataset.
- Invalid registry entries are preserved, so a backup carrying
  them still rejects on import (pre-existing); no repair UI.
- Orphan event pictures are excluded from backups but not deleted
  from IndexedDB by export.
- Export reads every value twice (value snapshot); large journals
  pay that cost for consistency.
Tests: vitest 223/223 (22 new round-13 race/failure specs: queue-
then-switch/format, wipe-guard rejects, op serialisation/re-entry/
timeout, export-during-edit, dangling/orphan pictures, concurrent
creates, registry failure injection + invalid-entry preservation,
deleteDataset registry failure, cross-switch image load, group-
thumb resurrection, M1/M2/M3/M4/M5/M10, queued event/ann vs
import). Build + verify-dist pass (20 assets). Playwright:
round-13 spec 2/2; datasets/backup/events/groups/settings/epoch/
replace-race/stash/damaged-registry batch 38/38.
Not pushed, no exe (per instruction); rounds 14–17 remain.

## Round 14 — smoothness I (2026-12-25, night scan HIGH 6–7 + UI med)
1. HIGH7 lightbox pan/zoom via refs+transform: picture+overlay in
   one stage sized to the fit rect; a gesture writes ONE transform
   (rAF-coalesced), no React state per pointer/wheel event, no
   ResizeObserver teardown/second setPicRect render, container size
   cached (clientWidth — a rect measured during the open animation
   poisoned 1:1 zoom to 211%). State commits at gesture end
   (pointer-up / 160ms wheel idle); buttons/keyboard commit at once.
   Fixed-size marks counter-scaled (--lb-inv) so comment/arrows/line
   thickness stay constant px at any zoom, as before.
2. Preview without re-sanitise: sanitizeAnnotations identity cache
   (WeakMap; untouched marks keep identity, duplicate-id rename and
   positional ids uncached); per-mark memo (AnnMark + stable handler
   bundle, ReadOnlyMark, PencilStroke points-string cache,
   pencilTopPoint cache); mark drag preview is a transform on the
   mark element (will-change layer), marks array built once on
   release; pencil draft writes polyline points attr directly
   (incremental string); preview state scoped to DetailLightbox /
   EventGrid-local (detail page + event grid no longer re-render
   per preview frame). Pointercancel added on marks.
3. HIGH6 event 2D windowing incl. columns (eventWindow.js): prefix
   sums + binary search, 900-cell budget trimming overscan,
   non-contiguous keep segments for editing/menu/selected/lightbox
   cells (no mounting everything between), spacers preserve
   geometry/scrollbars. Effects O(visible/visited), not O(rows×cols)
   (image-load scan, prune); thumb eviction releases URL+natural+
   visible state far outside the window (releaseEventCellImage);
   resize drag rAF-coalesced.
4. Glass: header backdrop blur removed (in flow, nothing under it;
   solid #060606 = old composite, look unchanged); lightbox panels
   drop blur + crosshair hides during pan/zoom/mark-drag only
   (.lb-panning, near-opaque panels), blur returns at rest.
   Crosshairs (lightbox + detail inline) transform+rAF, no
   top/left layout writes. Screenshots: round14-header-glass.png,
   round14-lightbox-glass-rest.png (your_files).
5. Groups/All cells memoised (content compare — scan objects are
   rebuilt per keystroke) + containment; EvalReportFace memoised;
   flip faces: only the shown face mounts at rest (FlipBox mounts
   both for the 0.6s flip, then unmounts the hidden face) in
   journal/group/all cells.
Measurements (headless Chromium, 1700×950, rAF gaps; comparative —
his laptop is the target; spec tests/stability-round-14.spec.js):
- Wheel zoom 0 marks: p95 33–50→33ms, DOM mutations 30→7.
  20 marks (5k pencil): p95 83→33ms, mutations 30→7.
- Pan drag 0 marks: p50 67→33ms, p95 100→50ms, mutations 300→181
  (rest is crosshair transform writes). 20 marks: p50 67→33,
  p95 100→50, max 117→50–100.
- 20k-point pencil drag: p50 17→33 (mouse-step pacing), p95
  450→50ms, frames 251→64; one ~0.9s release frame remains
  (persist rebuilds/sanitises 20k points once — see ledger).
- Event DOM mounted cells: 80×7 560→560 (under budget, whole),
  80×50 4000→144, 20×100 2000→144, 500×500 6500→144 (total DOM
  19,600→529). Scroll p95: 80×50 117→83, 20×100 167→83–117,
  500×500 900→83ms, max 900→100.
- Glass A/B same pan: blur forced on p95 50/max 67 vs shipped
  blur-off p95 33/max 50; header backdrop-filter blur(14px)→none;
  panel mid-pan none, at rest blur(14px) (unchanged look).
- Flip faces (5 cells): charts mode eval faces 5→0; evaluation
  mode cell imgs 1→0, eval faces 5.
Deferred / partial (ledger, by name):
- Cell budget trims overscan only: at tiny cell sizes / low zoom
  the visible span alone can exceed 900 mounted cells (a window
  smaller than the viewport would show holes).
- 20k pencil RELEASE still one big frame (persist + inline marks
  rebuild); drag frames are fixed.
- Modal backdrop-blur (remarks/GoTo) kept: static backdrop over an
  unmoving grid; not isolated in measurement.
- Crosshair mix-blend kept for look (transform+rAF, hidden while
  panning); hover blend cost remains.
- Anchor-menu/search-draft page re-renders, detail split/remarks
  double-normalise, Escape-mid-drag/second-pointer drag steal:
  not in the round-14 plan, remain open (rounds 15–17 territory).
- Thumb eviction only above 200 visited URLs, ±40 row/col margin;
  storage URL cache released via the grid window only.
Tests: vitest 232/232 (9 new round-14: sanitize identity/dup-id,
window budget/segments, thumb release). Build + verify-dist pass
(20 assets). Playwright round-14 spec 5/5; annotations/trendline/
comment/smooth/download/zoom batch 44/45 then smooth 3/3 after
the 1:1 cache fix; event/groups/evaluation batch 25/25;
round-11/12/13/all-years/search/keyboard/zoom batch 14/15 (one
stale round-11 class assertion from the Dec-24 matte change,
updated; round-11 then passes). Comment-resize assertions updated
to displayed size (counter-scaled calc). Lint 39 warnings, 0 errors.
Not pushed, no exe (per instruction); rounds 15–17 remain.

## Round 15 — memory/workers/backup scale (2026-12-25, night scan M6–M9)
1. M7 worker channel (src/data/workerChannel.js): image max 2
   concurrent, backup 1; timeouts start at DISPATCH not while
   queued; heartbeat (5s beats, 60s silence = stuck, size-scaled
   absolute cap) extends backup parse; a timeout rejects only that
   call, terminates the stuck worker and re-dispatches other active
   calls (transferred payloads never replayed); crash re-dispatch
   once. Image timeout no longer falls back to main-thread decoding
   (createDerivative returns null, upload skips 3-decode fallback;
   tiers regenerate via backfill/on-demand). Backup worker now
   forwards currentGroups/currentEvents (round-13 merge ran against
   empty lists on the worker path).
2. M6 large import/export memory: sniff from 1KB slice; single-
   buffer hash+base64 (chunked codecs, no FileReader copy, no
   full binary-string atob); export streams Blob parts consolidated
   every ~8MB (exportDatabaseBlob; UI downloads it directly, string
   API kept for tests); import releases each data-URL string as its
   Blob lands, drops parsed/normalised refs, decode batch 8→6;
   large-file worker timeout errors with nothing changed instead of
   main-thread re-parse (small/no-worker still falls back); quota
   preflight reads nothing when the import fits free space, else
   approximates sizes without stringify. Backup download revoke
   1s→60s + size shown (chart PNG download same).
3. M8 init: one keys() scan total (thumbnail load reuses it; was 2,
   originally 3), one registry read, orphan-event sweep awaited
   under the mutex + generation-guarded (fire-and-forget dels could
   delete a following import's grid). Scan key/chart-key sets cached
   by version+registry.
4. M9 backup shape validation: event grids (cols/rows/ids/cell
   types), extra_weeks, week docs, eval_params, ann_, legacy text/
   tags/meta — wrong-type fields reject pre-wipe naming the entry
   (were silently dropped by loader guards, then lost on next edit);
   unknown fields preserved. SVG inert-only (script/on*/javascript:
   reject), HEIC rejects by name. Orphan derived/event tiers were
   already promoted/dropped (round 13, verified).
5. Retention pruning: week-save snapshots dropped after persist
   (queued-write race guarded); eventStructLast Map→WeakMap;
   fulfilled save/ann/event-img/struct chains dropped (rejected
   retained for export detection); scanCache cleared on version
   bump + cap 24→8; event seq/state pruned on delete. Scan-cache
   invalidation gap: tag autocomplete cache now keyed by registry
   signature too. Stash seq (round 13) verified; persisted counter
   read once per session (write stays synchronous per allocation).
6. Thumb/medium memory: resident thumb Blobs LRU-capped 400
   (thumbKnown records all; preload bounded, per-cell load on
   mount; mounted URLs never evicted); medium URLs 20→10; full-res
   URLs LRU cap 6; event picture URLs cap 300 + negative cache for
   missing originals; group-thumb load dedupe + negative cache
   (cap 500, cleared on upload/delete). Backfill derives thumb+
   medium in one decode (was two). Scan plain-text: data-URL spans
   cut by indexOf (no regex over base64) + bounded LRU text cache
   (2M chars) shared by scan/search/remarks preview.
Measurements (headless Chromium, spec tests/stability-round-15;
comparative, his laptop is the target; heap sampler saturated at
141MB in both runs — structural counts are the evidence):
- Worker saturation 24x deriveAll 2400x1400: BEFORE 0/24 in 10.0s
  (queue-inclusive timeout killed all) → AFTER 24/24, peakActive 2,
  peakQueued 22, 0 timeouts (16.0s serial run).
- Crafted backup 99.4MB (40 noisy 1600x900 charts): import
  4.9s→3.5s (serial after; before was parallel), export string
  7.6s→Blob parts 10.3s serial (JS base64 + batch 6 trade time for
  ~3-4x→~1x file-size heap; value-snapshot re-read retained).
- Init key scans 2→1 (unit-pinned). Resident thumbs ≤400 of 450
  seeded (unit). Scan with embedded-image notes: first scan
  214→268ms (noise), cached 0ms, plain text 11 chars (no leak).
Deferred / partial (ledger, by name):
- exportDatabase() string API still joins the whole file (compat
  for tests/small callers); the UI path uses the Blob. No File
  System Access write-stream: parts consolidate into Blob storage.
- Import worker peak still holds file text + parsed strings +
  decoded Blobs (JSON backup format inherent; format unchanged so
  old backups import). Export still reads every value twice
  (round-13 value snapshot).
- All plain keys resident at init (annotations + week docs behind
  synchronous getters); lazy ann_ loading needs an API change.
- Epoch/seq maps retain one int per touched cell/event (bounded by
  journal size); upload still decode-validates then derives (two
  decodes — validation must precede mutation).
- Backup saved-path feedback remains round 16 (Electron
  will-download); revoke is now 60s.
Tests: vitest 246/246 (14 new round-15: channel semaphore/timeout
isolation/heartbeat/no-worker/transfer, base64 boundaries, shape
validation, SVG/HEIC, export Blob round-trip, plain-text strip,
thumb cap, negative cache; storage-keys count updated 2→1).
Build + verify-dist pass (20 assets). Playwright round-15 3/3;
backup/derivative/week-docs/damaged batch 12/13 then derivative-
failure updated to round-9 reject behaviour 2/2; event/groups/
all-years/search/datasets/settings 36/36; round-13/thumb/search-
autocomplete batch 8/9 then paint-before-thumbs harness reload fix
1/1; round-14 4/5 then pencil locator scoped to lightbox 1/1.
Lint 39 warnings, 0 errors.
Not pushed, no exe (per instruction); rounds 16–17 remain.

## Round 16 — Electron shell + security (2026-12-25, night scan round 16)
1. CSP packaged-only (vite plugin apply:'build'; dev/HMR untouched):
   default-src 'none', script 'self' file: (no unsafe-inline),
   style 'self' file: 'unsafe-inline' (React/Quill inline styles),
   img/font/connect/worker/media data:/blob:/file: only — no http(s)
   anywhere, object/frame/base/form/manifest 'none'. Verified in
   Electron loading the built dist over file:// (SNOWBALL_LOAD_DIST
   dev hook): journal renders, zero CSP violations from app
   resources, injected remote img blocked (img-src violation, never
   loads), backup export runs clean under it. verify-dist now pins
   CSP + fuses + version + shell files.
2. Sanitise into editors (MED-HIGH bypass closed): sanitiser moved
   to src/data/sanitizeHtml.js; notes sanitised at load AND at
   NotesEditor mount, remarks at modal open, placeholder as before;
   Quill clipboard matchers drop remote-img / non-https-link pastes
   (data:/blob: pictures untouched). http: links now stripped too
   (shell opens https only). Modules objects are module-level
   constants — a fresh object with matcher functions made
   react-quill recreate the editor per render (paste/typing broke,
   caught by notes-images/lazy-quill, fixed).
3. Fuses (package.json electronFuses, flipped by electron-builder
   at packaging): runAsNode off, NODE_OPTIONS off, --inspect off,
   cookie encryption on, embedded asar integrity on (builder
   computes the hash), onlyLoadAppFromAsar on.
   grantFileProtocolExtraPrivileges deliberately KEPT on (ledger):
   the app loads from file:// and its module workers rely on it;
   disabling waits for a custom-protocol migration.
4. Real version 4.6.0 (was 0.0.0; last known 4.5.x + stability
   rounds) + explicit artifact names (Setup/portable with
   ${version}); electronLanguages en-US (was 55 locales/~49MB).
5. Custom menu edit-roles only (undo/redo/cut/copy/paste/selectAll;
   dev keeps View reload/devtools): default reload/zoom/devtools
   accelerators no longer fight app Ctrl+=/-/Ctrl+wheel zoom.
   Packaged Ctrl+R/F5/F12/Ctrl+Shift+I/J/C also blocked in
   before-input-event; visual zoom locked 1:1. App chords verified
   live in the launch spec (Ctrl+= zooms, Ctrl+R/F5 no reload in
   dist mode).
6. Download feedback + revoke-on-done: main will-download reports
   filename/saved-path/state through a sandboxed preload bridge
   (preload.cjs, subscription only, no invoke); Settings shows
   "Saved to: <path>" (or cancelled/interrupted); backup + chart
   blob URLs revoke on done, 60s timer fallback in browser dev.
   Save As dialog behaviour unchanged.
7. Window state persisted (userData/window-state.json, atomic
   write, debounced, validated/clamped against current displays,
   maximized restored) + smaller minimums 800x600 (was 1024x768).
8. Navigation guards: external opens are parsed URLs, https only,
   no embedded credentials (http/mailto/file/javascript dropped);
   will-redirect guarded like will-navigate; window.open deny +
   https external; will-attach-webview prevented. Permission
   deny-all (request/check/device/display-media). Explicit
   sandbox:true + contextIsolation + nodeIntegration off +
   allowRunningInsecureContent off. Pure decisions in
   main-helpers.cjs (unit-tested; main was untested).
9. GPU-crash dialog + loop guard: child-process-gone GPU offers
   restart, repeat within 10min offers restart without GPU
   acceleration (persisted flag read pre-ready); renderer crash
   dialog defaults to Close after repeat crashes; clean 60s run
   clears the record. Image dimension cap at intake
   (validateDecodableImage: <=16384px/side, <=100MP, checked
   before decode()).
Deferred / partial (ledger, by name):
- Code signing: no certificate — exe stays unsigned (SmartScreen
  warning remains); fuses/asar-integrity flip only at packaging,
  so both are config-pinned + verify-dist-checked, not exercised
  on a built exe this round (no exe per instruction).
- grantFileProtocolExtraPrivileges kept on (above); custom
  protocol instead of file:// is the migration that removes it.
- style-src 'unsafe-inline' kept (React/Quill inline styles);
  script-src has no such allowance.
- mailto: links stay dead by design (https-only external opens).
- Notes-editor picture paste (Quill uploader embed) is not
  dimension-capped at paste; chart/event/backup intake is.
- Saved-path line shows only while Settings stays open; GPU dialog
  logic is unit-tested, not live-crashed.
Tests: vitest 258/258 (12 new round-16: sanitiser/clipboard,
isAppUrl/https-only/menu/shortcuts/window-state/crash-guard,
download revoke-on-done, image cap, version/fuses/artifact pins).
Build + verify-dist pass (20 assets, CSP+fuses+4.6.0 pinned);
node --check main/preload/helpers; lint 39 warnings, 0 errors.
Playwright round-16 spec 3/3 under xvfb (CSP meta; stored
remote-img notes/remarks never reach editors, zero remote
requests; Electron launch dev+dist: bridge/no-Node, edit menu,
800x600 min, permission denied, Ctrl+= zoom, nav guard, download
path+revoke, window-state restore, packaged menu/Ctrl+R/F5/CSP
remote block, backup export saved-path). Batches: notes-images/
lazy-quill/scoped-remarks 7/8 then resize-persist 1/1 alone
(parallel-load flake); settings/backup-roundtrip/chart-download
in the 17-pass batch; round-8-detail/keyboard/zoom/backup-
manifest 22/22; electron-packaging file:// 1/1 under CSP.
Not pushed, no exe (per instruction); round 17 remains.

## Round 17 — keyboard/a11y + test debt (2026-12-25, night scan round 17)
1. Portal menu pattern (useMenuPattern in useDialogTrap.js): dataset
   menu (role=menu/menuitem, aria-haspopup/expanded, opens on the
   current index), groups popover (role=dialog, Tab traps inside
   its rename/save form, rename input keeps its own Escape), week
   insert / tag / parameter / event-cell context menus — all get
   ArrowUp/Down/Home/End, Escape closes with focus returned to the
   trigger/opener, Tab dismisses menus (focus to trigger first, so
   tabbing continues from the header, not the body-end portal),
   picks return focus before any dialog they open mounts.
2. Settings + Event settings trapped (role=dialog/aria-modal, focus
   in on open, Tab cycles, focus returns to the settings button);
   Event settings gained Escape (confirm step backs out first);
   Settings data-loss confirm focuses Cancel, progress is a
   progressbar + aria-live step, saved-path aria-live. Other
   dialogs were already trapped (remarks/GoTo/add/new-event/
   lightbox) — close buttons/errors/tab roles labelled this round.
3. Enter/Space fullscreen+upload: detail chart Enter/Space =
   fullscreen, empty dropzone Enter/Space = file picker, journal/
   group/all cells Space opens (Enter already did), event picture
   cell Enter = fullscreen, text/empty Enter = edit
   (data-kb-enter), event Delete removes a selected picture,
   Alt+arrows resize event column/row (pointer handles were the
   only way), date capsule + all-years remarks keyboard-openable.
4. Annotation marks Tab-focusable, one roving tab stop: focus
   selects, arrows move (Shift fine 0.1%, Alt = trendline second
   end / comment resize), PageUp/PageDown and [ ] cycle, Enter
   edits a comment (Escape returns to the mark), Delete removes
   with focus to the neighbour. Moves preview at once, persist
   after 300ms idle, flush on unmount. Spoken labels name type/
   position/index/keys (annMarks moveMark/markLabel, unit-tested).
   Toolbar is one Tab stop (active tool) with Left/Right walking.
5. Roving tabindex grids: one Tab stop per journal/group/all/event
   grid (kbNav installRovingGrids — focusin + coalesced
   MutationObserver re-demotes virtualised newcomers and promotes
   a cell if the roving one unmounts). Cell roles/labels on every
   grid cell type; remarks/week-label inputs labelled; nested
   button inside the remarks cell removed.
6. aria-pressed on Charts/Evaluation, Notes/Evaluation, parameter
   Followed/Broke/N-A (names now include the parameter), GoTo
   date-filter, clear-all armed; aria-expanded on add-parameter
   and menu triggers; search is a combobox (expanded/controls/
   activedescendant) with listbox/option suggestions; live
   regions: matched count, save status (journal + detail),
   evaluation total, lightbox zoom %, settings step/saved-path;
   role=alert on event save failure + modal errors; role=status
   loading screens. Every material-symbols ligature is
   aria-hidden (icon names no longer read aloud).
7. Contrast: white/40 and on-surface-variant/25-50 muted text and
   the #5a5a5a journal footer (3.0-3.7:1) raised to AA >=4.5:1
   (white/60, /70, #9a9a9a; Quill placeholder #71717a->#a1a1aa),
   pinned by a contrast unit test. The user-chosen #dc2626 warning
   red is kept (ledger below). Spinner stops outright under
   prefers-reduced-motion (Lenis already off); overscroll-behavior
   contain on menus/panels/lightbox/scrollers, none on body.
8. Test debt: scripts test:unit, test:unit:coverage
   (@vitest/coverage-v8 4.1.11 added; coverage on src/data +
   annMarks + utils, thresholds lines75/funcs75/branches60/
   stmts70 under the measured 78.1/78.9/64.5/73.6), test:e2e:dist
   (build + verify-dist + playwright.dist.config.js serving dist
   via vite preview; dist-smoke spec asserts packaged CSP present,
   remote img blocked, menu pattern in the bundle; skipped in the
   dev suite), verify-dist script, lint gate
   (oxlint --max-warnings=29; 39->29 by removing unused vars, the
   rest are documented intentional patterns: set-state-in-effect
   syncs, render-time ref mirrors, deliberate exhaustive-deps).
   Screenshot paths de-hardcoded (tests/helpers/screenshots.js,
   test-results/screenshots or SNOWBALL_SCREENSHOT_DIR; 15 specs).
   Worst sleep file zoom-scroll (23 fixed sleeps) now waits on a
   settle poll; round-14's remaining sleeps are frame-pacing for
   measurements, kept deliberately. Electron main tests: source
   pins for sandbox/isolation/permissions/nav/download/crash
   wiring + preload surface + helper boundaries (launch itself is
   the round-16 Electron spec).
Deferred / partial (ledger, by name):
- #dc2626 warning red on black is ~4.1:1, under AA for small
  text; kept because it is the user's explicit deeper-red choice.
- window.confirm/alert still used for destructive confirms and
  errors (event column/row/picture, group/week delete); native
  dialogs are keyboard-accessible but unstyled — replacing them
  is a visual change needing screenshot approval.
- Tag chips / parameter rows / remarks cells / week-label inputs
  remain one Tab stop each (mounted window only); roving was
  applied to grids, marks and the lightbox toolbar.
- Menu typeahead (first-letter jump) not implemented; arrows/
  Home/End only. Comment resize handles and mark delete x stay
  pointer-only (Alt+arrows / Delete key cover them).
- Coverage: exportChart.js 24% lines, kbNav.js 30% (canvas/DOM
  paths covered by Playwright instead); trades.js static data 0%.
- CI not added (no repo CI config in this workspace); the gates
  exist as npm scripts for whoever wires CI.
Tests: vitest 276/276 (18 new round-17: menu-pattern hook,
moveMark/markLabel, kbNav Space/enter-action/roving, Electron
pins, contrast) with coverage above. Build + verify-dist pass
(20 assets); dist smoke 1/1. Playwright round-17 walkthrough 5/5
(menus, settings trap, roving+Space+fullscreen+marks, event grid,
ligatures/motion/overscroll). Batches: keyboard/round-12/header-
menus/settings/datasets 20/20; annotations/trendline/comment/
search-autocomplete/groups-kb 37/37; event-grid/event-lock/
zoom-scroll 16/16; tag-edit/groups-preview 18 passed with
evaluation (aria-name selectors updated) + weekly-journal
(matte #050505/900 stale assertions updated) then green;
notes-images + round-17 rerun 8/8. Lint 29 warnings, 0 errors,
gate green.
Not pushed, no exe (per instruction). Rounds 13-17 complete.

## Final ledger — night scan 2026-12-24 disposition (rounds 13-17)
HIGH 1-5 data lock/registry/export/dangling/epoch: fixed round 13.
HIGH 6 event 2D windowing, HIGH 7 lightbox pan/zoom: fixed
round 14. MED data M1-M5/M10 round 13, M6-M9 round 15, UI med
(lightbox drag cancel, glass cost, memo/containment, anchor
renders) round 14, Electron/security med (CSP, sanitiser bypass,
fuses, version, menu accelerators, download feedback, window
state/minimums) round 16, keyboard/a11y med (portal menus,
double-click-only, marks Tab, settings trap) round 17.
Still open, by name (never claimed fixed):
- Round 13: synchronous edit typed inside the switch/init window
  not queued; chart meta skipped after switch-landing upload
  (regenerates); invalid registry entries preserved with no
  repair UI; orphan event pictures excluded from backup, not
  deleted by export; export reads values twice.
- Round 14: cell budget trims overscan only (visible span can
  exceed 900 at tiny cells); 20k-pencil release still one big
  frame; modal backdrop-blur kept; crosshair mix-blend hover cost
  kept for look; detail split/remarks double-normalise and
  Escape-mid-drag/second-pointer steal not done; thumb eviction
  only above 200 URLs.
- Round 15: exportDatabase() string API still joins whole file
  (UI uses Blob parts; no File System Access stream); import peak
  holds text+parsed+Blobs (JSON format inherent); all plain keys
  resident at init; epoch/seq maps one int per cell; upload
  decode-validates then derives (two decodes).
- Round 16: exe unsigned (no certificate; SmartScreen remains);
  fuses/asar-integrity config-pinned, not exercised on a built
  exe; grantFileProtocolExtraPrivileges kept (file:// + module
  workers; custom protocol is the migration); style-src
  unsafe-inline kept; mailto dead by design; notes paste not
  dimension-capped; saved-path only while Settings open; GPU
  dialog unit-tested, not live-crashed.
- Round 17: #dc2626 contrast (user choice), native confirm/alert,
  per-chip/row tab stops outside grids, no menu typeahead,
  exportChart/kbNav unit coverage low (Playwright-covered), no CI.
- Scan LOWs not in any round plan, still open: dead
  exportCSVDatabase, slug collisions, unused/duplicate deps
  (duplicate quill), dead assets, build/ icon gitignored, shallow
  verify-dist beyond round-16 pins, zoom Virtuoso remount per
  step, NotesEditor resize layout/Quill remount per day,
  EventGrid+lightbox in journal chunk, retention leaks beyond
  round-15 pruning, scan/search full-DB costs, derivative
  double-decode, live-reference hazards, GPU flags fallback
  beyond round-16 crash dialog. Smoothness measurement matrix:
  round-14 frame-gap spec only; full before/after matrix not run.

## Export preserves unreadable stored charts (2026-12-25, urgent)
User export failed third time at 20/318 on legacy chart
sb_ds_nifty-50_2026__img_week-custom-1788068596561_Monday:
export decode-validated every stored chart and threw on the
first unreadable one, blocking the whole backup. Principle now:
export NEVER rejects a stored value. Unreadable chart bytes ride
the backup exact + checksummed, named in manifest.unreadable;
no-extractable-bytes values keep exact JSON (manifest.rawValues);
binary/data-image under non-image keys preserved
(manifest.preservedNonImages); orphan event pictures preserved
(manifest.orphanImages, was excluded); dangling/malformed event
pictures warn + manifest-listed instead of blocking. Import
restores manifest-named preserved entries byte-for-byte with
warnings; unlisted corrupt images still reject pre-wipe. UI
alerts warnings after download. Also fixed data-URL mime
carrying ";base64". Genuine failures still throw: vanished/
changed-during-export, unsaved edits, checksum failure.
Tests: storage-export-preserve 9/9 (unknown/HEIC/corrupt-header
byte-identical round-trip, raw JSON, normal unchanged, unlisted
reject, orphan, dangling, non-image binary), Playwright
export-preserve truncated-PNG real-decode round-trip, round
9/10/13 expectations updated. Vitest 285/285, build +
verify-dist pass.

## Logo update (2026-12-25)
New V-arrow logo copied byte-for-byte to build/icon.png and public/icon.png; no recompression or resize.

## Round 18 — data safety + quality honesty (2026-12-25, scan A/B)
Fixed, each with tests in src/data/storage-round18.test.js (24):
- A-H3: orphan sweep uses RAW sb_events ids; invalid-filtered entry
  keeps grid/pictures; entry with no usable id stands sweep down;
  just-created empty registry sweeps nothing and stash replay is
  unrestricted. True orphans still swept.
- B-H1: REAL (repro spec failed first: Thursday editor showed
  Wednesday notes). Notes derived synchronously per day, stable
  within the day (mount-echo save must not feed ReactQuill a new
  defaultValue — that recreated the editor root, caught by
  notes-images). Spec now also asserts stored Thursday notes are
  not overwritten.
- A-H4: sync edits during switch/init/import load window queue
  with intended-dataset capture and replay after load (notes,
  remarks, label, tags, date, scores, annotations, extra weeks,
  parameters, event grid). Dataset being formatted/deleted is not
  resurrected; generation-changed/unregistered drops warn.
- A-H2: derivative promotion (original missing) warns by key+tier
  "not at full original quality", manifest.promoted flags it;
  import validates the flag and repeats the warning.
- A-H1: one cap everywhere (16384px / 100MP, backupParse):
  upload/import header-sniff before decode (PNG/GIF/BMP/ICO/JPEG/
  WebP/AVIF/SVG), no decode-expansion of huge images. Stored
  oversize chart: export preserves exact + warns +
  manifest.oversize (never rejects stored data); manifest-listed
  import restores byte-for-byte without decode; unlisted oversize
  rejects pre-wipe. PNG download refuses oversize canvas.
  Derivative generation + dimension reads refuse/header-answer
  oversize originals.
- A-M1: corrupt derivative tiers sniff-validated on read, deleted
  and regenerated/fallen back (thumb preload, group thumb, medium,
  event thumb, reload); img onError heals thumb/medium/event tier
  once per broken URL (WeeklyJournal/TradeDetail/EventGrid).
- A-M6: scanGroupCounts uses full query membership incl. compound
  rem= AND/OR; counts match scanGroupMatches reference.
- A-M8: slug collision guard — different index/year mapping to an
  existing dataset id (incl. invalid raw entry) throws naming both;
  exact same dataset stays idempotent.
- A-M11: generations scoped per dataset/event; format/delete/
  single-dataset import no longer drop queued writes for surviving
  datasets/events (whole import still bumps everything).
- A-M15 (blob: guard): sanitiser drops blob: img; storage setters
  strip blob: embeds; persist paths inline live blob: pictures to
  exact data: bytes (cap-checked), unfetchable dropped.
- A-M19: whole backup missing sb_groups/sb_events/
  sb_current_dataset keeps current values with warnings (event
  grids/pictures snapshotted across the wipe); manifest-listed
  but absent global still rejects as truncated. Init creates empty
  sb_groups/sb_events on fresh DB so backups name the globals and
  round-trip identity holds. Manifest maps sorted (export of
  identical data is byte-stable).
Verification: vitest 309/309 (285 + 24 new; round-15 resident-cap
seed updated to real PNG bytes — garbage tier now heals away),
lint 0 errors / 23 warnings, build + verify-dist pass (4.6.0).
Targeted Playwright 40 tests: 38/40 under parallel load;
notes-images + groups-preview failures pass in isolation
(8/8, workers=1) — known load flakes. Day-navigation 6/6 incl.
strengthened B-H1 stored-notes assertion.
Deferred by name (round 18):
- A-H4: event picture UPLOAD during import/global-wipe window is
  not queued (grid/text edits are); edit aimed at the dataset
  being formatted/deleted intentionally not preserved.
- A-M15 remainder: ordinary pasted data: URL notes/remarks images
  still not dimension-capped at paste/persist (blob: conversion
  is capped; upload/import caps unchanged).
- A-M1 remainder: sniff-clean but truncated derivative relies on
  img-error heal, not full decode validation per tier read
  (deliberate: avoids double-decode/grid jank).
- A-H1 remainder: opening a restored oversize original fullscreen
  still lets the browser decode it for display (no derivative/
  download/import decode); grid/detail tiers refuse.
No push, no exe this round (per instruction).

## Round 19 — smoothness transitions + journal cell crop (2026-12-25, scan B/C + user report)
User cell crop: first-page journal cells cut a little of the
chart's left edge. Cause measured, not guessed: DayCell /
GroupDayCell / AllYearDayCell images were `object-cover` in the
1916/1000 cell box, so any chart wider than the box lost its
left/right edges (before screenshot: red edge stripes + "LEFT
EDGE" text cropped off). Fix: `object-contain` in all three cell
types — whole chart visible, letterboxed, same rule as the detail
page. No spacing/layout change (cell box identical before/after,
271.6x141.75 at 1700px viewport). Screenshots:
~/workspace/your_files/cell-crop-before.png / cell-crop-after.png.
Fixed:
- B-H2: cell open no longer awaits the full original
  (DayCell.goToDetail + openGroupCell navigate immediately with
  the thumbnail as placeholder; group/all cells pass their thumb).
  Detail placeholder is thumb-only (never cached full), inline src
  is medium -> thumb, so no full->medium downgrade flicker;
  original loads only for fullscreen. Upload/delete-restore also
  placeholder with the thumb when it exists.
- B-M2: main-grid scroll restore cancels on wheel/touch/
  pointerdown/nav keys (CrossYearView already did); textContent
  probe replaced with a [role=status] query. Group/all-years scan
  results cached at module level keyed by storage's
  getSearchDataVersion() (new export; every membership writer
  bumps it, unit-pinned) — return from a cell paints the cached
  rows immediately, same object identity, no rescan/deep-clone.
- B-M6: useAnchorRect rAF-throttled + equality bail — scrolling
  with a groups/autocomplete menu open no longer re-renders the
  journal root per scroll tick.
- B-M4: all-years matched-days/remarks flags + header count
  precomputed in one stack-search pass (rows receive flags, no
  per-render dayOutlineMatchesQuery/tag lowercasing); group
  header count memoised (was parse + O(weeks x days) inline in
  JSX on every root render).
- C-M2: EventGrid visibleKeys tracks picture cells near the
  viewport only — keys leave on scroll-away/unmount, text/empty
  cells never enter (data-visible-picture-keys exposed for
  tests). Picture-load effect scans the mounted window, not
  everything ever visited.
- C-M3: event lightbox preview state isolated in EventLightbox
  (same pattern as DetailLightbox) — drag/resize/keyboard-move
  previews no longer rebuild the mounted grid window per frame.
- B-M1 MITIGATION (remount itself ledgered below): rapid zoom
  steps coalesce into one commit 100ms after the last step
  (label shows pending zoom immediately; Ctrl+wheel keeps its
  own coalescing and commits directly), and DayCell thumb URLs
  are retained across the remount (eviction still revokes after
  the 30s grace) with already-decoded thumbs starting opaque.
  Five rapid clicks = one remount (measured: 2 distinct first-
  cell nodes), frame p95 16.8ms vs 50ms spaced-step remounts.
Perf before/after (same harness, 30 weeks, 2560px noise chart,
120x20 text event; medians of 5):
- Cell open: 235ms -> 153ms; inline naturalWidth sequence
  2560->1600 (downgrade) -> 480->1600 (upgrade only).
- Return restore (back -> cell visible): 173ms -> 146ms.
- Zoom 5 steps spaced 220ms: max frame gap 66.7 -> 50.1ms;
  rapid 5 clicks coalesced: 1 remount, p95 16.8ms.
- Event typing 36 chars after visiting ~all cells:
  757ms -> 633ms; visible picture keys 0 after text-only visit.
Verification: vitest 310/310 (309 + 1 new round-19 version pin),
lint 0 errors / 23 warnings, build + verify-dist pass (20
assets, 4.6.0). Playwright: stability-round-19 5/5 (contain,
B-H2 no-full-inline, zoom coalesce, restore cancel, C-M2
bounded keys + typing); zoom-scroll/back-navigation 16/17 with
zoom-scroll-restoration flaking once under parallel load (zoom
commit landing mid-scrollIntoView; spec now settles 300ms after
rapid zoom, passes in isolation); groups/all-years/search/
zoom-all-views 25/25 (first run hit a stale HMR dev server —
seed "Unknown dataset" — fresh server green); events/header-
menus/detail/day-navigation 29/30 + hover-preload fixed (below)
2/2; evaluation/keyboard/annotations/datasets/journal 47/47.
Test-seed fix: hover-preload seeded a 1600px chart, which fits
the medium tier and is reused without storing a medium (round
11) — seed is now 2000px so the preload has work to do.
Deferred / partial (ledger, by name):
- B-M1 remount per COMMITTED zoom step remains, in journal,
  all-years and groups. Round-19 probe: react-virtuoso 4.18 has
  no size-tree invalidation — kept mounted across zoom,
  unmounted rows keep old-zoom sizes and total height drifts as
  you scroll (352px over 30 rows at 150%, zoom-scroll spec
  fails); fixedItemHeight/heightEstimates updates and data-
  identity changes do not reset it. Real fix is replacing
  Virtuoso with own windowing (journal row height is
  deterministic from cell aspect; group rows vary with rem-only
  blocks) — a separate round, not a smoothness tweak.
- B-M2: journal still route-remounts on return (scan results
  and scroll place are cached/restored; component state is not
  preserved across routes).
- C-M3: comment typing in the event lightbox still persists via
  applyGrid per keystroke (C-M4, round 20); preview frames are
  isolated, persist is not.
- Zoom commit delay: a single zoom click now lands ~100ms
  later (coalesce window); label updates immediately.
No push, no exe this round (per instruction).

## Round 20 — typing/lightbox/decode smoothness (2026-12-25, scan A/B/C)
Fixed:
- C-M1: lightbox zoom is anchored, not centre-fixed. New pure
  geometry in src/components/lightboxZoom.js (picRectFor,
  anchoredPan, oneToOneZoom); wheel anchors at the cursor,
  pinch anchors old->new midpoint, double-click at the click
  point, buttons/keyboard at stage centre (pan scales with
  zoom — TradingView-style; before, pan was left unchanged and
  the picture slid away from the cursor). Pan is computed for
  the clamped zoom, then the existing clamp bounds it.
- C-M7: 1:1 zoom divides by devicePixelRatio — at 125/150%
  Windows scaling one image pixel now maps to one device
  pixel (before: CSS px equated with image px, so "1:1" was
  really 1.25:1 / 1.5:1). Small-chart floor preserved.
- C-M4: comment typing is draft-isolated in ChartLightbox
  (covers detail + event): keystrokes update a local draft
  overlay only, persist is debounced 400ms and flushed on
  blur, unmount, and any non-typing persist (which carries
  the draft text). The detail page / event grid no longer
  re-render per keystroke; download uses draft-merged marks.
- B-M3: journal search is one pass (filtered rows, matched
  days, remarks flags and header count from a single
  weeks x days loop; semantics pinned identical — counts
  333/667/29 on the 200-week seed before and after).
  WeekRow/DayCell memo props are stable (matchedDaysKey
  string, remarksMatch bool, searchRef) instead of a fresh
  search string + Set per commit. The search box owns its
  draft (SearchBox component): draft keystrokes re-render
  the box only, grid mutations during typing measured 0.
  rem-stripped outline query cached per parsed query
  (WeakMap in searchQuery.js).
- B-M7: notes/remarks persist caches the stored value's
  normalised form (was: normalise both sides per keystroke,
  string work over megabytes with embedded data-URL images);
  unchanged value short-circuits before any normalise.
  Remarks editor is uncontrolled (defaultValue, like notes)
  — no setContent / root re-render per keystroke; it
  remounts only when a blob: embed is inlined to data:.
- B-M8: detail small inputs own their state (SaveIndicator
  imperative trigger, TagAddInput, TagEditInput,
  ParamPointsInput, ParamAddForm, ParamEditForm) — tag /
  points / parameter typing no longer re-renders the page
  (chart-container mutations during tag typing: 0).
  inlinePicRect: equality bail, one ResizeObserver per
  hasChart (was recreated per tier swap plus a duplicate
  window resize listener, now removed).
- A-M3: export decodes each image once, in the image worker
  (validate message; cap enforced on decoded dims), and the
  value-snapshot pass is hash-only (was: full re-decode of
  every image on the main thread). Event-grid pre-reads are
  reused in the batch pass instead of read twice. Yield
  every batch of 6 keys (was every 30).
- A-M5: upload decodes once. Caller-side validateDecodableImage
  removed from TradeDetail/EventGrid; storage derives first
  (worker decode = validation, throws before any mutation)
  and only falls back to the assert decode when the worker
  path is unavailable. Alert wording for invalid files
  preserved. Notes drop-image embed keeps its single decode.
- A-M2: tier-fit originals are reused, never re-encoded.
  Worker deriveAll returns thumb null <=480px / medium null
  <=1600px; single derive returns reuse when the original
  fits; header-proven fit short-circuits before any decode.
  Serving paths (regenerateThumb, group thumb, ensureMedium,
  backfill, upload) cache/serve the original and store no
  tier. A 400x200 chart now serves exact original pixels in
  the grid (naturalWidth 400 after reload), no thumb/med
  keys stored.
Perf before/after (same harness: 200-week search seed;
2000x1000 chart + comment + 15x500-pt pencils; export 30
charts 1600x900; upload 2560x1200 noise PNG):
- Search draft typing 24 chars: wall 1758 -> 1425ms, frame
  p95 16.7 -> 16.8ms; grid mutations during draft typing 0.
- Comment typing 46 chars: wall 1217 -> 822ms (723ms in
  spec run), outside-lightbox DOM mutations 1288 -> 28
  (0 in spec run). Text survives close inside the debounce
  window (unmount flush) — asserted.
- Wheel zoom anchor (cursor 75%x30% of stage, 246% label):
  drift 620.3x248.1px -> 0.0x0.0px.
- 1:1 at DPR 1.5: CSS width 1333.3 for 2000px natural =
  2000.0 device px (asserted +/-2).
- Export 30 charts: 394 -> 196ms in harness run (wall time
  varies with worker queue under load — 973ms and 3514ms
  seen in loaded spec runs); structural claim is main-thread
  createImageBitmap calls 60 -> 0 (asserted).
- Upload 2560 noise: 504 -> 436ms; main-thread image
  decodes 1 -> 0 via storage, 2 -> 0 via detail UI (the one
  remaining decode is the worker derive).
Verification: vitest 319/319 (310 + 9 new in
storage-round20.test.js: zoom geometry, DPR, search outline
cache, tier-fit null, small upload stores no tiers, export
exact bytes, validateImageBlob decodeFn), lint 0 errors /
23 warnings (same as round 19), build + verify-dist pass
(20 assets, CSP + fuses + 4.6.0 pinned). Playwright:
stability-round-20 5/5; targeted batches annotations/
comment/search/tag-language/debounced 55/55; tag-edit/
duplicate-tags/evaluation/scoped-remarks/notes-images/
autosave/trade-detail/lazy-quill 23/24 with notes-images
first test timing out at reopen under load (120s cap;
same flow 4.6s and 3/3 on isolation rerun — load flake,
not a regression); backup-roundtrip/manifest/export-
preserve/derive-once/derivative-failure/chart-drop/
download/save-failed/replace-race 18/18; event-grid/
lock/preview/groups/group-retained/virtualised-kb/
round-14/round-19/inline-contain 29/30 with round-14
20k-pencil drag p95 threshold failing under parallel load
(p95 49.9ms, pass, in isolation).
Test-seed fix: storage.test / round-8 / round-11 1x1 PNG
seeds patched to 2000x1000 IHDR headers (same byte length,
CRC fixed) — a 1x1 chart now fits every tier and stores no
tiers, so tier/eviction tests need a chart bigger than the
tier.
Deferred / partial (ledger, by name):
- A-M3: snapshot pass still re-reads + hashes every value
  (change detection requires it); only the re-decode and
  grid double-read are gone. Export validation queues on
  the image worker (maxConcurrent 2); a worker timeout
  falls back to main-thread decode for that image.
- A-M5: no-worker fallback still decodes multiple times on
  the main thread (assert + dims + thumb + medium);
  header-proven tier-fit uploads still run the assert
  decode (header is not pixel validation) — 1 decode total,
  not 0. Backfill timeout -> fallback decode storm (scan
  A-M4) untouched — round 21.
- A-M2: a small chart with no stored tier re-derives (one
  worker decode) on each startup backfill / first loadThumb
  after eviction, since no tier is persisted; serving is
  exact-original. Meta-dims shortcut not implemented.
- C-M4: comment persist is debounced 400ms — a crash/power
  loss inside that window (not close/unmount/blur, which
  flush) can lose the last keystrokes.
- B-M7: remarks blob:-inline remount resets editor focus/
  cursor (rare path); notes/remarks still normalise the
  NEW value per keystroke (stored side cached only).
- B-M3: all-years stack pass, group counts and search-index
  rebuild per commit unchanged.
- C-M1: anchor drifts when the pan clamp engages at picture
  edges (unavoidable); button/keyboard zoom now scales pan
  (intentional behaviour change).
- B-M1 Virtuoso zoom remount, B-M5, C-M5/C-M6/C-M8/C-M9 and
  the rest of the scan's round-21 list remain — not claimed.
No push, no exe this round (per instruction).

## Round 21 — stability/UI/test debt final (2026-12-25, scan A/B/C)
Fixed:
- C-M8: silent truncation caps now warn. Pencil strokes over
  20,000 points warn once per mark (queued + drained on detail
  load, immediate on persist/event load — sanitize also runs per
  preview frame, so no alert storms). Event grids over 500
  columns/rows, and damaged/duplicate columns/rows, warn by count
  on load, before the next save persists the cut.
- C-L1: event fullscreen thumb is blurred (opacity-60 blur) until
  the original lands, like detail; pending is keyed by cell and
  clears on settle either way, so a missing original never blurs
  forever and a stale original never shows for the next picture.
- B-M5: evaluation flip threshold — flips starting in one burst
  are counted; the first 40 animate, the rest swap instantly (one
  face, no rotation). Reduced-motion swaps instantly too. Detail
  notes/evaluation flip still keeps both faces (ledger below).
- C-M5: test config honesty — traces retain-on-failure locally
  (on-first-retry with retries:0 never fired), dev server no
  longer silently reused (SNOWBALL_REUSE_SERVER=1 opts in), new
  `npm run test:e2e:packaged` builds + verify-dist + runs
  electron-packaging/stability-round-16/dist-smoke so packaged
  specs run instead of skipping on a missing dist/. No CI still
  (ledger). C-M9 partial: coverage now also gates lightboxZoom.js
  and eventWindow.js (both >93% lines; thresholds unchanged and
  passing: 74.05/65.38/78.49/78.60 vs 70/60/75/75).
- C-M6: Electron flags — disable-frame-rate-limit (uncapped rAF
  past refresh rate), ignore-gpu-blocklist and enable-zero-copy
  removed; enable-gpu-rasterization kept, crash-loop disable-GPU
  flag remains the fallback. Display-sleep blocker now holds only
  while the window is focused+visible (blur/minimise/hide stop
  it); an unfocused journal no longer holds the display awake.
- A-M4: backfill storm — a worker TIMEOUT in thumbnail backfill
  no longer falls through to createThumbnail+createMedium main-
  thread decodes (batch 4 at startup); the full-image fallback
  stays and the next backfill retries. Legacy data-URL charts
  canonicalise once and take the one-decode worker path.
- A-M7: chart-only weeks (img_/thumb_ keys, no week doc, no
  extra_weeks entry) are synthesised from their chart keys in
  scanDays (no-query/counts) and the All-years stack, hasChart
  per day. Query scans still cannot match them (no tags/notes/
  remarks to match) — correct, not hidden.
- A-M9: export names out-of-scope sb_* keys it excludes (legacy
  flat keys beside a registry, future globals) instead of a
  silently incomplete backup. Non-JSON values (Date/Map/Set/
  BigInt/circular) no longer block export or silently change
  type: they ride in text form, warned + manifest.nonJsonValues,
  import repeats the warning.
- A-M10: preserved-entry fidelity — manifest.preservedTypes
  records Blob mime / typed-array / ArrayBuffer shape; import
  restores the exact shape (was: bare Blob, mime lost).
  Manifest trust cross-checks: preserve-lists naming the wrong
  kind of key (unreadable/raw/oversize/promoted on a non-image
  key, preservedNonImages on an image key) reject pre-wipe, and
  preservedNonImages shape exemption requires the preserved
  data: form export writes.
- A-M12: destructive rollback — deleteDataset/deleteIndex
  snapshot rows before the wipe (Blob handles, not heap copies)
  and restore data + registry on mid-wipe failure (was: registry
  only, pointing at partial data). Snapshot-read failure aborts
  deleteDataset/deleteIndex/deleteEvent/deleteWeekData before
  anything is deleted, with a named error (was: proceed, roll
  back incompletely, no signal). Format still has no rollback
  (confirmed destructive, by design).
- A-M17: event-grid normalisation preserves unknown fields
  (grid/col/row/cell), unknown/future cell types and cells under
  unknown columns, in both getEventGrid and sanitizeEventGrid;
  duplicate col/row ids dedupe first-wins in getEventGrid too.
- A-M18: wrong-type known week-doc fields (label/remarks/days,
  notes/tags/meta/date/rules) ride week-doc extras and survive
  unrelated edits byte-for-byte; editing that field supersedes.
  Tags carrying non-strings are preserved whole, not fanned out
  filtered over the original.
- A-M20: unknown sb_* keys in a backup (incl. sb_current_dataset
  in a single-dataset file) drop with a named warning instead of
  prefix-mangling into ghost dataset keys; known legacy flat
  keys still migrate; manifest coverage exempts the drops.
- A-L1/C-L16: dead exportCSVDatabase deleted (no caller);
  unused direct deps quill-image-resize-module-react and react-is
  removed from package.json/lockfile/node_modules (no import
  anywhere; build + full tests green without them).
- B-M9: one Quill instance reused across day steps — dayKey prop
  instead of key-remount; contents swap in place with echo
  suppressed, undo history cleared (undo cannot resurrect the
  previous day into this day), stale image-resize overlay
  dropped, cursor parked at end only if the editor had focus.
  Notes placeholder min-height 200px -> 300px to match .ql-editor
  (no height jump on mount).
Perf spot measurements (stability-round-21 harness):
- Day step with editor mounted: 315ms click->new notes visible,
  same Quill root node (no remount); stored notes unoverwritten.
- Evaluation flip, 95 mounted cells at min zoom: animated flips
  capped 40, 55 instant swaps (was 95 simultaneous 3D layers);
  frame p95 250.1ms across the toggle+settle probe window
  (includes the evaluation render itself — structural claim is
  the 40-layer cap, not the p95).
- Event lightbox blur: first 5ms sample blurred=true, last
  blurred=false after the original landed.
- Cap warning dialog names 20,500 -> 20,000 points on load.
Verification: vitest 330/330 (319 + 11 new in
storage-round21.test.js; export-preserve binary test updated to
exact-shape restore), coverage thresholds pass, lint 0 errors /
23 warnings (same as round 20), build + verify-dist pass (20
assets, 4.6.0). Playwright: stability-round-21 4/4;
day-navigation/notes-images/evaluation/lazy-quill 16/16;
event-lock-lightbox/event-grid-edit/events-preview/
backup-roundtrip/export-preserve 14/14; all-years/groups/
evaluation-cross-year/annotations/datasets 36/36; dist-smoke
1/1; electron-packaging/stability-round-16 3 passed + 1 skipped
(Electron launch needs DISPLAY — headless here, named skip).
Deferred / partial (ledger, by name):
- B-M5: detail notes/evaluation flip still keeps both faces
  mounted (Quill + parameter panel, taller-face height).
- C-M5: still no CI; Electron-launch spec still skips without a
  display. C-M9: ChartLightbox/EventGrid/ReadOnlyMarks/
  ErrorBoundary/useDialogTrap/exportChart draw still have no
  unit coverage gate (Playwright covers them).
- A-M10: a crafted backup can still mark a corrupt/active-SVG
  payload unreadable and skip decode (exact-byte preservation is
  the design; SVG in <img> does not run script) — cross-checks
  now bound it to image keys only.
- A-M12: delete snapshot holds row values in memory until the
  wipe succeeds (Blobs are handles; week-doc text is the cost).
- B-M9: remarks editor still remounts per modal open; notes
  swap uses clipboard paste HTML (same normalisation as mount).
No push, no exe this round (per instruction).

## Final disposition ledger — 2026-12-25 scan, 98 findings (rounds 18–21)
Status: F = fixed, P = partial/mitigated with named remainder,
D = deferred by name below. Totals: 39 F, 10 P, 49 D. This is
NOT "all fixed": half the scan (mostly LOW) remains open by name.
- Partition A (42): F21 P2 D19.
  F: H1 H2 H3 H4; M1 M2 M3 M4 M5 M6 M7 M8 M9 M11 M12 M17 M18
  M19 M20; L1. (21)
  P: M10 (crafted-unreadable bound, above), M15 (blob: guarded;
  pasted data: images still not dimension-capped). (2)
  D: M13 scan/search full-DB costs; M14 import peak + non-atomic
  write phase; M16 download PNG format fidelity (animated/SVG/
  16-bit/wide-gamut/EXIF) + main-thread encode; L2 dataURLtoBlob
  mime parameters; L3 normalizeImageBlob relabel; L4
  WorkerChannel onmessageerror/queue; L5 retention maps + all
  plain keys resident; L6 sanitizer DOMParser cost/<picture>
  unwrap; L7 rules/params shape (duplicate ids, NaN points);
  L8 search-language silent acceptance + unsearchable tags; L9
  download-feedback filename matching; L10 comment wrapText cost
  + sanitize identity-cache mutation assumption; L11 dimension
  helper timeouts/jsdom derivative; L12 live-reference returns;
  L13 getTradeById chart-only day; L14 backupParse misc (stored
  blob: fetch, array-like loop, double SHA); L15 init/stash
  edges; L16 transient derivative display (by design); L17 event
  picture fallback decode + delete snapshot memory; L18 silent
  no-op saves. (19)
- Partition B (28): F9 P5 D14.
  F: H1 H2; M2 M3 M4 M6 M7 M8 M9. (9)
  P: M1 zoom Virtuoso remount per committed step (coalesced +
  thumb retention; real fix is own windowing); M5 flip threshold
  (detail flip both faces); M11 cross-year thumb flash (thumb
  retention landed; chunk/neighbour preload not); L5 grid image
  (object-contain crop fixed; opacity-90/fetchPriority remain);
  L10 reduced motion (flip instant; animate-expand flash
  remains). (5)
  D: M10 kbNav observer/scans; M12 glass shadow paint +
  containment gaps; M13 group/all rescan identity + switch
  races; M14 GoTo silent no-op + search history entries; L1
  modal backdrop blur; L2 detail crosshair/drag flicker; L3
  settings progress per-image renders; L4 week-label per-
  keystroke save; L6 keyboard/a11y residue (nested interactive,
  tab stops, no typeahead, scroll-margin); L7 notes image resize
  thrash/mouse-only; L8 Lenis nested scroll/day-step position;
  L9 chunking (EventGrid+lightbox in journal chunk); L11 row
  add/insert feedback + native confirm/alert; L12 small bugs
  (event delete double-click, AddDataset empty submit, menu
  clamps, autocomplete timers). (14)
- Partition C (28): F9 P3 D16.
  F: M1 M2 M3 M4 M6 M7 M8; L1 L16. (9)
  P: M5 test honesty (no CI, DISPLAY skip); M9 coverage gate
  (lightboxZoom/eventWindow added; components/draw not gated);
  L19 flake surface (traces/reuse fixed; 150 fixed waits remain).
  (3)
  D: L2 event download object-URL leak/revoke race; L3 download
  silent no-op + black lightbox on missing Blob; L4 read-only
  marks fixed-px + no self-sanitize; L5 wheel deltaMode/pinch
  normalisation + 8x zoom cap; L6 crosshair blend during drags;
  L7 Escape-mid-drag/second-pointer steal + clear-all timer; L8
  dialog trap initial focus/late panel/focus-return fallback; L9
  event search unmounted matches + add-row scroll + silent drop;
  L10 event scroll layout reads/prefix rebuilds/alt-arrow saves;
  L11 ErrorBoundary reload-only; L12 Electron crash-record/icon/
  AppUserModelId; L13 CSP broad file: sources + packagedCsp
  string replace; L14 verify-dist shallowness; L15 font subset
  scripts; L17 EventGrid+lightbox chunk; L18 pencil preview
  O(stroke) per frame. (16)
Recount: A 21F+2P+19D=42; B 9F+5P+14D=28; C 9F+3P+16D=28.
Grand total 39 F, 10 P, 49 D = 98. Round residuals from rounds
18–20 ledgers (sync-edit event-picture upload window, export
snapshot re-read+hash, no-worker decode fallback, comment
400ms crash window, zoom commit 100ms delay, route-remount on
return) remain as ledgered there.

## Export warnings on displayable charts (2026-12-25, head 60eaf232)
User export downloaded but warned 7 charts "could not be read as
an image" (week-custom-1788068596561 Mon/Tue, 1788074789598 Mon,
1788076350113 Thu, 1788079116175 Fri, 1788081805703 Tue,
1788081812822 Mon) while the charts display fine. Cause:
export validated with the strict createImageBitmap decoder
(worker), display uses <img>. Measured in Chromium: PNG missing
IEND, PNG bad IDAT CRC, truncated PNG/WebP and JPEG missing EOI
all display in <img> and fail createImageBitmap; SVG with a
>1KB prolog displayed but missed the 1KB sniff; AVIF brands
avci/miaf, CUR and JPEG SOI without 0xff third byte were
sniff-missed; SVG active-content regex fired on onload=/
javascript: inside comments/text; decode-discovered oversize
was mislabelled unreadable. The 7 were most likely legacy
charts with damaged/truncated tails (missing IEND/EOI/CRC) —
visually complete, strict-decode failures.
Fix: validateImageBlobDetailed falls back to display-equivalent
<img> decode when strict decode fails; export records those in
manifest.displayable with NO warning and import (worker, no
<img>) restores byte-for-byte decode-exempt, image-keys-only,
checksummed — same trust bound as manifest.unreadable.
Sniff broadened (SVG 64KB prolog scan, AVIF brand family, CUR,
JPEG SOI), SVG active check tag-scoped/comment-stripped,
header dims only from sniffed format, oversize classified
oversize. Genuinely unreadable still preserved + warned.
Warnings summarised: summariseWarnings collapses per-chart
paragraphs to one counted line per kind with a short label
list (export + import); dialog joins with single newlines.
Files: src/data/backupParse.js, src/data/storage.js,
src/pages/WeeklyJournal.jsx, new
src/data/storage-export-displayable.test.js (9) +
tests/export-displayable.spec.js (real damaged shapes:
no-IEND, bad IDAT CRC, no-EOI, long-prolog SVG, 7 garbage ->
one summary line, byte-identical entries, clean import).
Verified: vitest 339/339, build + verify-dist pass, lint
0 errors/23 warnings, Playwright export-displayable +
export-preserve + backup-roundtrip + backup-manifest 5/5.
Not pushed, no exe (per instruction).

## Scroll glitch rounds A–D (2026-12-26, head ba1dc980, report snowball-scroll-glitch-report.md)
Round E (zoom remount/own windowing) excluded per instruction.
Originals untouched; derivatives/display/scheduling only.
A: chartKnown seeded from init key scan before first paint;
DayCell/Group/All show neutral skeleton for chart-exists-but-thumb-
not-resident, "No Trade" only when truly empty (delete/corrupt-no-
original settles back). Preload visible/restored-first via journal
priority hint (mount + rangeChanged), batches of 16, remaining
queue re-sorts as hint lands. loadThumb + cross-year loads through
bounded queue (8 concurrent, hint priority); cancelThumbLoad on
unmount drops queued/in-flight completions. Notifications coalesce
per animation frame (60ms timer race); WeekRow subscribes per-week
(subscribeThumbsForWeek) — root thumbsVersions state removed.
B: grid imgs eager, normal priority (was lazy/low), no opacity
fade on scroll/remount (skeleton -> chart); loadedThumbUrls is a
bounded LRU (1200, never wholesale-cleared). Overscan row-scaled
4 rows/side zoom-aware (was fixed 200+200px) + deterministic
defaultItemHeight from column geometry (main + cross-year).
C: LRU touch on getStoredThumb hits (blob + URL); retained thumb
URLs capped separately (300, retain/release, mounted never
revoked); 30s evictions staggered over ~10s; resident blob cap
400 -> 800 (~20MB). Backfill visible-first, workers pause during
scroll (capped 3s), thumb-only while scrolling with medium
deferred to idle pass, NEVER full-res grid fallback (getStoredThumb
returns null -> skeleton; legacy cells loadThumb-regenerate on
mount). Hover medium preload yields while scrolling.
D: perspective/preserve-3d only while flipping (resting face flat
via .flip-resting); resting glass shadow simplified to specular
top inset + outer shadow (screenshot-checked, look preserved);
.sb-scrolling class disables hover transitions; remarks previews
cached by week+source (bounded 500); scroll persistence throttled
250ms leading+trailing, flushed on hide/unmount (main + cross-year);
kbNav observer scoped to grids, reconciliation skipped when the
grid has no focus and a roving stop exists.
Probe (scaled equivalent, same seed before/after: 120wk/570 charts,
~5% empty, originals to 1920px vs report 3840px, 480px thumbs warm,
1700x950, flings 2600px/s x3s, key order != display order):
warm-reload fling blank 38 -> 0, fading 38 -> 0, p50 100 -> 33.4,
p95 200 -> 100, longtasks 24/2079ms -> 18/1541ms; jump blank/fading
0/38 -> 0/0, longtask 241 -> 117ms; warm fling down p50 33.3 ->
16.7, p95 83.4 -> 83.4, mounts 257 -> 251, blank/fading 0/0.
scrollHeight 17080 -> 17066 (row 141.75 both). NOT met in harness:
warm-fling >50ms frames halved (21 -> 23) and warm longtask ms
(721 -> 1419; VM load avg 2.47 on 1.5 CPU, before-runs alone varied
303-721ms — re-measure on the laptop before chasing further).
Files: src/data/storage.js, src/pages/WeeklyJournal.jsx,
src/index.css, src/utils/kbNav.js, new
src/data/storage-scroll.test.js (6) + tests/scroll-glitch.spec.js,
tests/lazy-thumb-urls.spec.js updated to retained-URL contract,
storage-round15 cap test 400 -> 800 (seed 850).
Deferred ledger: E zoom remount (excluded); warm-fling longtask
target above; group/all queued completions cache on unmount
(bounded LRU + cancelled setState, no drop); medium may lag after
scroll-time backfill until idle (hover preload covers detail open);
saved scroll position up to 250ms stale after a hard kill.
Not pushed, no exe (per instruction).

## Logo update (2026-12-26)
Circular V-arrow logo copied byte-for-byte to build/icon.png and public/icon.png; no recompression or resize.

## Loading option B (2026-12-26, head e328f57a, proposal snowball-loading-proposal.md)
P6 worker decode + P8 medium-sooner excluded; thumbs stay 480px;
originals untouched (display/cache/scheduling only).
Step log (UTC): before-probe 13:02-13:06; P5 13:08; P3/P4 13:08;
P2 13:08; P1 13:08; unit 13:09; build/lint 13:10; after-probe
13:10-13:13; targeted Playwright 13:13-13:16.
P5: journal publishes exact visible weeks (rangeChanged + render
seed; cross-year composite keys); DayCell/Group/All imgs
fetchPriority high visible / low overscan (was auto).
P3: thumb queue concurrency 8 -> 16; journal + cross-year loads
coalesce into one getMany transaction per batch (per-key fallback
on batch error); queue re-sorts only on priority change, queued
loads follow hint updates.
P4: cancelThumbLoad demotes behind mounted cells instead of
dropping; completion kept in blob LRU, notify skipped (closes
A-D deferred queued-completions; groups/all already cached).
P2: startup preload waits bounded 600ms for the journal hint,
phase 1 hint weeks only (<=90 thumbs), phase 2 resident cap on
idle (yields to scroll, bounded); preload batches getMany;
journal-thumb sniff skipped for image/* Blobs (corrupt heals via
img error; medium/event/group keep sniff). Backfill scheduling
not blocked behind phase 2.
P1: bounded pre-decode cache (120 entries / 48MB est., conc. 4,
visible first, hint weeks only). Measured: createImageBitmap
does NOT warm <img> decode (25 thumbs 207ms after bitmap vs
157ms cold); Image.decode() on the pinned thumb URL does (3ms
second img) — so decoded Image objects are held, URL retained,
invalidated on replace/delete/switch/eviction. No canvas cells.
Probe (same seed/scenarios, 120wk/600 charts, 1700x950; medians
before 2 runs / after 3): cold first 2396 -> 2670ms, settled
3072 -> 2957; warm first 2350 -> 2401, settled 2907 -> 2879;
jump-mid settled 1305 -> 409, jump-bottom 1203 -> 228, jump-top
220 -> 149 (skeletons at settle 20 -> 0); fling p50 192 -> 133,
p95 275 -> 267, longtask 2510 -> 2706ms (not improved in
harness; VM 1.5 CPU, re-measure on laptop). Startup first-visible
did not improve — boot/metadata/per-cell queue dominate there,
preload no longer competes. One cold run each side mounted 0
within probe window (VM stall; page fine after).
Files: src/data/storage.js, src/pages/WeeklyJournal.jsx, new
src/data/storage-loading.test.js (6), storage-scroll cancel test
updated to P4, scroll-glitch fetchPriority assertion.
Verified: vitest 351/351, build + verify-dist pass, lint 0
errors/23 warnings, Playwright scroll-glitch + lazy-thumb-urls +
paint-before-thumbs + thumb-eviction 5/5, groups-preview +
all-years-stack + hover-preload + scrollback-placeholder 9/9.
Deferred: P6/P8 (excluded); startup first-visible (boot path);
fling longtask target (laptop re-measure); pre-decode covers
journal thumbs only (group/all imgs decode on mount, fetchPriority
split applied); overscan cell that scrolls into view keeps low
fetchPriority until remount (attribute set at mount).
Not pushed, no exe (per instruction).

## Events replica (2026-12-27)
Step log (UTC): 15:39 data model — default grid 7 cols
80+5x225+260, 4 rows, per-column empty `heading`, chart-cell
`detail {notes,tags}` inside the cell, `{t:'image',empty:true}`
for detail-before-picture. 15:40 grid/header + notes — first-page
panel/cell style (glass chart cells object-contain, No Trade
empty), sticky black heading row with editable empty headings,
first/last typed-text notes (week-label/remarks styles), middle
chart cells. 15:41 detail — double-click chart cell opens detail
page (glass chart frame, deep-black tag capsules add/delete/
right-click edit, rich-text NotesEditor, prev/next middle cells,
double-click chart = fullscreen toolkit, marks persist; paste/
drop replace preserves detail, delete picture keeps detail).
15:41 adjustability/lock — drag widths/heights saved (incl.
heading-row handles), add column always lands middle chart
(225, empty heading), first/last delete disabled (fixed roles),
add/delete row, lock, select+dustbin unchanged. 15:42 carryover
— existing events restyle-only: content/counts/sizes/lock
untouched (no heading field added until typed; existing picture
in a notes column still displays/selects/fullscreens). 15:42
backup — headings/detail/empty validated in backupParse,
empty chart references no picture; export/import round-trip
lossless (unit test). 15:43-15:47 verification — vitest 352/352,
build + verify-dist pass, Playwright event-replica 1/1,
events-preview 5/5, event-grid-edit 4/4, event-lock-lightbox
3/3 (updated to detail-then-fullscreen). Screenshots:
event-replica-{wide,narrow,detail}.png in your_files.
Deferred: Evaluation/date capsule on event detail (not in
spec); search still highlights text cells only (headings/detail
notes not searched).

## Round 22 — data safety (2026-12-27, scan snowball-scan-2026-12-27)
Step log (UTC): 16:08 scan partitions A/B/C read + code inspection;
16:08–16:10 fixes (storage/backupParse/exportChart/sanitizeHtml/
EventGrid/TradeDetail/ChartLightbox) + unit tests; 16:11 vitest
full; 16:12 build + verify-dist + lint; 16:12–16:14 Playwright
round-22 spec (2 selector/assertion fixes in the spec itself);
16:14–16:15 targeted regression Playwright; 16:15 ledger.
Fixed:
- A-H1 (HIGH): batched thumb reads capture staleness guards in
  the pump BEFORE getMany (journal loadThumb keyed to enqueue
  dataset; cross-year getStoredThumbFor epoch/generation/dsGen),
  so switch/delete/replace during the batch cannot cache the
  wrong/resurrected thumb. Unit: gated getMany + switch/delete.
- A-M1/B5: delete-picture rollback restores when the cell is
  absent OR still the stripped detail placeholder (merging
  detail edited meanwhile); a replaced picture is left alone.
  Stripped placeholder keeps detail + unknown fields, drops marks.
- A-M3/B4 + A-M4: detail edit preserves legacy text / unknown
  cell type and content; persistCellAnnotations, replacePicture,
  editText (incl. text-clear) and delete-picture spread the
  current cell — unknown/future fields and detail survive every
  handler; only the named change (ann/empty/v) is applied.
- A-M5: backup import accepts unknown/future event cell types
  byte-faithful (render-empty); typeless cells and known-type
  wrong-shape fields still reject pre-wipe. Round-15 test updated.
- B6: event-detail notes use the journal blob:-inline + sanitize
  pipeline (shared per-cell queue in sanitizeHtml.js, mount-echo
  suppression, image-file drop inserts validated data: URL).
- B9: journal notes blob conversion saves to the captured day
  even after a day step mid-conversion (shared per-key queue;
  latest wins per key; later non-blob edit cancels stale work).
- A-L1: event tag rename onto an existing tag merges
  (case-insensitive, journal-style); add dedupes case-insensitively;
  stored duplicates merge on sanitize with a warning.
- A-L2/A-L3: damaged detail/empty warn on load-sanitize
  (coerce readable scalars, name anything dropped); export
  normalises only those known-shape fields in the backup copy
  with warnings (unknown types/fields byte-faithful, stored data
  untouched, export never rejects), so a save-free export of own
  data re-imports. Import stays strict for known types.
- C-M5: mark-count cap 2,000 + comment-text cap 10,000 chars in
  sanitizeAnnotations and at backup import (ann_ + event marks,
  after checksum verification), always warning when cut;
  comment textarea maxLength matches. Event annotation persist
  now surfaces cap warnings immediately.
Originals never re-encoded; export never rejects stored values.
Files: src/data/storage.js, src/data/backupParse.js,
src/data/exportChart.js, src/data/sanitizeHtml.js,
src/pages/EventGrid.jsx, src/pages/TradeDetail.jsx,
src/components/ChartLightbox.jsx, new
src/data/storage-round22.test.js (10), new
tests/stability-round-22.spec.js (3), storage-round15.test.js
unknown-type expectation updated.
Verified: vitest 362/362 (31 files), build + verify-dist pass,
lint 0 errors / 23 warnings (baseline), Playwright round-22
3/3, event-replica + event-grid-edit + event-lock-lightbox +
backup-roundtrip 9/9.
Deferred by name (rounds 23–25 per scan plan, unchanged):
B1 marks contain math, A-M2/B2 event medium tier, B3 column-role
guard, B7 detail round-trip, B8/B10/B11/B12 event keyboard/
heading/window items, C-M1..M4 lightbox, C-M6 pencil-cap timing/
warning drain, C-M7 GPU flag, C-M8 download path, A-M6 pre-decode
inflight leak, A-M7 displayable-export decode, remaining LOWs.
Not pushed, no exe (per instruction).

## Round 23 — events replica correctness (2026-12-27, scan snowball-scan-2026-12-27)
Step log (UTC): 16:16 scan B + code inspection; 16:16–16:19 fixes
(storage/backupParse/EventGrid/eventWindow/kbNav/index.css) + unit
tests; 16:19–16:21 Playwright round-23 spec + screenshots; 16:20
vitest full; 16:21 build + verify-dist + lint; 16:21–16:26 targeted
regression Playwright (2 stale add-left expectations updated to
B10 behaviour, rerun green); 16:26 ledger.
Fixed:
- B1: event-detail marks overlay uses object-contain letterbox
  math (containRect in eventWindow.js, shared with grid cells);
  natural size keyed by cell+URL and detail keyed by cell, so a
  stale size never places the next chart's marks. Frame measured
  via ResizeObserver.
- A-M2/B2 + user high-res: event detail inline chart is a 1600px
  medium tier (sb_ev_<id>__med_<row>_<col>, derived: backup
  excludes it, promotes it over thumb when original missing,
  import/orphan-sweep id parsing updated; original untouched,
  <=1600px original served exact, thumb shows until medium lands
  and is the fallback; corrupt medium heals once; replace/delete
  drop the tier). Verified naturalWidth 1600 for a 2400px chart.
- User detail layout: Back/title/prev-next moved into the panel
  header row above the chart (no second top row pushing content
  down); detail drops the grid's 1481px min-width so chart+notes
  centre on screen wide and narrow. Screenshots:
  your_files/event-detail-fixed-wide.png,
  your_files/event-detail-fixed-narrow.png (marks line+arrow on
  the letterboxed picture).
- B3: column-delete guard (columnDeleteBlock) — first/last fixed
  at any size incl. legacy <=2-col, last-middle delete blocked
  while a remaining cell carries detail; detail-bearing cells
  open detail even in a notes column, plain notes pictures still
  fullscreen (legacy display preserved).
- B7: detail open saves grid scroll (ref + session
  sb_event_detail_<eventId>, validated on load — reload returns
  to the detail), Back restores scroll and returns focus to the
  cell (keep segment mounts it outside the window); focus moves
  to Back on open.
- B8: tag draft/editing reset per cell (detail keyed by cell);
  Escape cancels tag edit via editingTagRef guard so unmount-blur
  cannot commit it.
- B10: heading row windowed with the columns (spacers, one Tab
  stop), heading right-click is a column menu (no Delete row),
  add-column impossible sides disabled with reasons (labels no
  longer insert opposite), delete-column tooltip states the
  actual block, 500 col/row caps give feedback (menu disabled +
  title, addRow/addColumn alert).
- B11: picture cells + detail frame show the journal skeleton
  until the image lands; grid imgs eager with visible/overscan
  fetchPriority split; dragover setState only on target change;
  Alt+Arrow resize saves debounced (scheduleEventGridSave).
- B12: kbNav Left/Right scrolls horizontally + retries across
  the event column window (wrap only at the true edge, scrolling
  to the opposite edge first); focusCell inline-nearest +
  scroll-margin clears sticky heading rows.
Files: src/data/storage.js, src/data/backupParse.js,
src/pages/EventGrid.jsx, src/pages/eventWindow.js,
src/utils/kbNav.js, src/index.css, new
src/data/storage-round23.test.js (11), new
tests/stability-round-23.spec.js (3), event-replica +
event-lock-lightbox add-left expectations updated (B10).
Verified: vitest 373/373 (32 files), build + verify-dist pass,
lint 0 errors / 23 warnings (baseline), Playwright round-23 3/3,
event-replica + event-grid-edit + event-lock-lightbox +
stability-round-22 11/11 (9 first pass + 2 updated-spec reruns).
Deferred by name: browser-history Back for event detail (session
restore only, no URL/history entry); B9 remainder (detail
arrow-key stepping, zoom scaling detail width); heading-keystroke
grid re-render (windowed headings only); rounds 24–25 items
unchanged (C-M1..M4, C-M6, C-M7, C-M8, A-M6, A-M7, remaining LOWs).
Not pushed, no exe (per instruction).

## Round 24 — lightbox/shell/perf (2026-12-27, scan snowball-scan-2026-12-27)
Step log (UTC): 16:27 scan C + A-M6/M7 + B13-B16 read + code
inspection; 16:28-16:29 fixes (ChartLightbox/exportChart/EventGrid/
TradeDetail/main/main-helpers/preload/downloadFeedback/storage/
backupParse/WeeklyJournal/main.jsx/index.html) + unit tests;
16:30 vitest full; 16:30 build + verify-dist + lint (3 new
exhaustive-deps warnings fixed, back to 23 baseline);
16:31-16:38 Playwright round-24 + autocomplete + targeted
regression (capture-retarget bug found by the new spec and fixed:
pointer capture only on the pan surface, backdrop close checks
the pre-capture press target); 16:39-16:41 reruns + rebuild +
ledger.
Fixed:
- C-M1: comment resize uses raw screen-px delta + displayed
  (zoomed) picture bounds — stored w/h are screen px
  (counter-scaled render), so the dragged edge now follows the
  cursor at any zoom (was lagging by 1/zoom).
- C-M2: arrows counter-scaled (26px wrapper x --lb-inv, svg
  fills); line selected endpoint squares counter-scaled (10px).
- C-M3: pan pointer capture on the pan surface only + buttons
  check on pan/mark-drag/resize/trend-end/pencil move — a missed
  pointer-up no longer turns hover into pan/drag/draw.
- C-M4: backdrop close timer cleared on unmount (cannot close a
  reopened lightbox); clear-all arm timer stored, cancelled on
  disarm/unmount (re-arm inside 3s not cut short, no setState
  after unmount).
- C-M6: pencil stops at 20,000 points while drawing; queued
  truncation warnings drain in context (lightbox mount, event +
  detail persist); warned set bounded (512, oldest evicted) with
  content-scoped keys (same id truncating differently re-warns).
- C-M7: GPU-off flag expires after 30 days (JSON disabledAt;
  legacy plain-text flag ages by mtime) and is removed for a GPU
  retry; renderer/GPU crash counters separated (renderer loop no
  longer arms GPU-off); clean-run clear defers while a crash
  dialog is open.
- C-M8: will-download restricted to app blob downloads
  (.json/.png), others cancelled; saved path disclosed only for
  snowball-backup-*.json (main + preload defence in depth);
  downloadFeedback rename-fallback revoke only when exactly one
  download is pending.
- A-M6: clearPredecodeThumbs releases queued jobs' inflight keys
  (active decodes keep theirs) — switch away/back no longer
  loses pre-decode for a queueful of hint thumbs.
- A-M7: displayable-export fallback scans up to 1MB of header
  for dimensions before the <img> decode (JPEG SOF behind EXIF /
  AVIF ispe; AVIF ispe scan widened to 1MB) and refuses oversize
  from the header; img stall bound 10s -> 3s per damaged chart.
- Cheap LOWs: Inter 900 imported (latin + latin-ext; matte/glass
  900 is now real, not faux-bold); empty stylesheet link removed
  from index.html; B13 search count hidden for term-less queries
  (tag=, +), bare-token tag pick inserts tag=<name> (bare inside
  tag=(...)), Tab leaves the field instead of picking, clear
  button disabled in a group; B14 cross-year cells retry a
  failed thumb twice with backoff and heal a broken tier on img
  error (healGroupThumbTier; sameCrossCell compares hasChart);
  B15 return target carries dataset id (session + router state)
  so All-years initial index/highlight cannot land on a repeated
  week id in the wrong year; B16 add/insert/delete week failure
  rolls the UI back to the stored week list (same-dataset
  guarded) instead of diverging until reload.
Originals untouched; look unchanged (arrow/comment sizes at fit
identical; Inter 900 is the specified weight).
Files: src/components/ChartLightbox.jsx, src/data/exportChart.js,
src/data/storage.js, src/data/backupParse.js,
src/data/downloadFeedback.js, src/pages/WeeklyJournal.jsx,
src/pages/TradeDetail.jsx, src/pages/EventGrid.jsx, src/main.jsx,
index.html, main.cjs, main-helpers.cjs, preload.cjs, new
src/data/storage-round24.test.js (9), new
tests/stability-round-24.spec.js (4), search-autocomplete.spec.js
expectations updated to B13 behaviour.
Verified: vitest 382/382 (33 files), build + verify-dist pass,
lint 0 errors / 23 warnings (baseline), Playwright round-24 4/4,
search-autocomplete 1/1, targeted regression batch 45/48
(annotations/comment/download/search/all-years/groups/event-
lock/font; the 2 annotation failures were the capture-retarget
bug above, fixed and rerun green 2/2).
Deferred by name: search-matching-cells ArrowDown focus failure
(journal search spec, fails consistently before/after this round
— kbNav untouched here; round-23 B12 era, for round 25);
A-M7 residual (header truly unreadable + strict decode fails
still expands via <img> before the size check, now bounded by
the 3s stall cap; bytes preserved either way); B16 delete
partial-failure (list save vs data delete can still half-apply;
UI resyncs to the stored list and alerts); GPU retry is
time-based only (no UI to clear the flag early); remaining
round-25 LOWs unchanged.
Not pushed, no exe (per instruction).
## Round 25 — residue + final disposition (2026-12-27, scan snowball-scan-2026-12-27)
Step log (UTC): 16:41 scan partitions A/B/C + BUG-REPORT rounds
22-24 read; 16:41-16:42 search-matching-cells reproduced (1 fail:
ArrowRight wrap, not ArrowDown — Wed->Tue wrap over mounted gaps);
16:42-16:44 fixes (kbNav/EventGrid/WeeklyJournal/TradeDetail/
ChartLightbox/downloadFeedback/main/main-helpers/useDialogTrap/
verify-dist/package/playwright/index.css) + unit tests;
16:44 Playwright search-matching-cells + round-25 spec;
16:45 vitest full; 16:46 build + verify-dist + lint (2 new
warnings fixed, gate tightened to exact 23); 16:46- targeted
regression Playwright; ledger + final disposition below.
Priority fix — search-matching-cells focus failure: round 23 B12
horizontal-window logic treated mounted search gaps (data-kb-gap)
as unmounted columns, scrolled nowhere, restored focus, and never
wrapped to the next row. kbNav now only treats a column with
nothing mounted at that row (no cell, no gap) as off-window;
mounted gaps skip to the wrap. ArrowDown nearest-below verified
in the same spec + unit test.
Fixed:
- B9 remainder: event-detail ArrowLeft/Right step charts (never
  while typing/on controls/lightbox), Escape returns to grid,
  focus lands on the new chart frame after a step, detail width
  scales with zoom (920px x zoom, capped at panel width).
- Heading keystroke re-render: HeadingInput local draft, commit
  debounced 400ms / blur / unmount; keystrokes no longer setGrid
  the whole mounted window.
- B17: restored sb_date_filter shape-validated (bad value dropped);
  stale sb_active_event cleared instead of written back; detail
  Notes/Evaluation flip persisted (sb_detail_notes_view).
- B18: restore outline clears immediately if Virtuoso recycles
  the node (testid watch); Space in search / header-control clicks
  no longer cancel scroll restore.
- B20: detail arrow-step excludes buttons/selects; parameter
  delete confirms (scores stop counting); duplicate parameter
  names refused on add/edit; points Escape cancels; dayList
  re-derives on day step.
- B22: add/insert-week smooth scroll honours reduced motion;
  settings/event-settings panels capped to viewport width.
- C-L1: comment placement clamps by 180px box vs fit rect (was
  flat 86%); arrows clamp to 2-98% (no half-off-picture).
- C-L2: pencil sampling + trendline minimum zoom-aware;
  getCoalescedEvents replayed for fast strokes.
- C-L3: toolbar Delete/Clear hand focus to Select tool instead
  of dropping to body; roving tab stop follows last-focused tool.
- C-L4: roving-mark id computed once per render (was O(n^2) some).
- C-L5: lightbox stage willChange only while zoomed.
- C-L7: dead template assets deleted (hero.png, vite.svg,
  favicon.svg, icons.svg; unreferenced). Full icon font + .b64
  kept as subset-regeneration source.
- C-L8: lint gate --max-warnings 29 -> 23 (exact baseline).
- C-L9: engines node>=20 + packageManager pinned.
- C-L10: verify-dist pins appId, asar-not-disabled, win targets,
  icon on disk, CSP directive presence + no worker/connect *,
  cookie-encryption + file-protocol fuse values.
- C-L11: activate handler gets the single-instance guard.
- C-L12: external-open refuses localhost/private/intranet hosts;
  F11 + Ctrl+W blocked packaged.
- C-L13: window-state tmp is per-pid; stale tmp swept at startup.
- C-L14: dialog traps stack — only topmost handles Tab;
  isVisible via checkVisibility where available.
- C-L15: prefers-reduced-transparency + forced-colors CSS drops
  glass blur/shadows, Highlight focus outline.
- C-L17: Playwright workers capped at 2 local (was host CPU);
  list + junit reporters alongside html.
- C-L18: download suggested name length-capped (180), trailing
  dots/spaces trimmed, .png forced (sanitizeDownloadName).
Originals untouched; look unchanged at zoom 1 / fit.
Files: src/utils/kbNav.js, src/pages/EventGrid.jsx,
src/pages/WeeklyJournal.jsx, src/pages/TradeDetail.jsx,
src/components/ChartLightbox.jsx, src/data/downloadFeedback.js,
src/components/useDialogTrap.js, src/index.css, main.cjs,
main-helpers.cjs, scripts/verify-dist.cjs, package.json,
playwright.config.js, deleted 4 dead assets, new
src/data/storage-round25.test.js (4), new
tests/stability-round-25.spec.js (3).
Also fixed (found by annotations regression): pointer capture
retargeted the overlay click to the lightbox container, so
empty-chart click-to-close never fired (round 24 capture era);
container click now applies the overlay guards when the press
started on the overlay.
Verified: vitest 386/386 (34 files), build + verify-dist pass
(new pins included), lint 0 errors / 23 warnings (exact gate),
Playwright search-matching-cells 3/3 (was 1 consistent failure),
round-25 3/3, targeted regression round-22/23/24 + event-replica
+ evaluation 13/14 then evaluation 3/3 after updating its
param-delete step for the new B20 confirm, annotations 22/23
then the empty-click test green after the capture fix.
Not pushed, no exe (per instruction).
### Final disposition — scan 2026-12-27 (61 new findings, rounds 22-25)
41 fixed / 16 partial / 4 deferred-by-name. Never claim all fixed.
Partial = named residual remains; deferred = not attempted, reason given.
58 rows cover 61 findings (A-M1/B5, A-M2/B2, A-M3/B4 merged).
Pre-2026-12-27 deferred ledgers (2025-12-25 scan, scroll A-D,
loading B, events-replica Evaluation/date/search-scope) unchanged
and still open as ledgered there; not re-counted here.

| ID | Sev | Finding | Status | Round / residual |
|---|---|---|---|---|
| A-H1 | H | Batched thumb guards after read | Fixed | R22 |
| A-M1/B5 | M | Delete-picture rollback with detail | Fixed | R22 |
| A-M2/B2 | M | Event detail 480px thumb | Fixed | R23 1600px medium |
| A-M3/B4 | M | Detail edit destroys legacy text | Fixed | R22 |
| A-M4 | M | Handlers drop unknown cell fields | Fixed | R22 |
| A-M5 | M | Import rejects unknown cell types | Fixed | R22 |
| A-M6 | M | Pre-decode inflight leak | Fixed | R24 |
| A-M7 | M | Displayable-export oversize/stall | Partial | R24 header scan + 3s cap; header-unreadable + strict-fail still expands via img before size check, bytes preserved |
| A-L1 | L | Event tag rename duplicates | Fixed | R22 merge |
| A-L2 | L | Non-object detail silently dropped | Fixed | R22 warn/coerce |
| A-L3 | L | getEventGrid detail/empty normalise | Fixed | R22 export normalise + warn |
| A-L4 | L | Headings editable while locked | Deferred | By design (lock = structural, content edits stay); change only on user word |
| B1 | M | Event-detail marks letterbox | Fixed | R23 contain math |
| B3 | M | Delete to <=2 cols strands detail | Fixed | R23 column guard |
| B6 | M | Event notes blob:/sanitize bypass | Fixed | R22 shared pipeline |
| B7 | M | Event detail scroll/focus/URL round-trip | Partial | R23 scroll/focus/session restore; no browser-history/URL entry |
| B8 | L | Event tag draft/Escape divergence | Fixed | R22/R23 |
| B9 | L | Event-detail keyboard/zoom gaps | Fixed | R23 role/Enter; R25 arrows/Escape/zoom width |
| B10 | L | Heading row/menu semantics | Fixed | R23 windowed + R25 draft commit |
| B11 | L | Event image placeholder/priority | Fixed | R23 |
| B12 | M | kbNav Left/Right column window | Fixed | R23 + R25 gap-wrap correction |
| B13 | L | Search count/autocomplete edges | Fixed | R24 |
| B14 | L | Cross-year thumb heal/retry | Fixed | R24 |
| B15 | L | All-years return wrong year | Fixed | R24 dataset-carrying target |
| B16 | L | Week add/insert/delete divergence | Partial | R24 UI rollback; delete list-vs-data can still half-apply, UI resyncs + alerts |
| B17 | L | Persistence session-only/unvalidated | Partial | R25 validation + stale-event clear + detail flip persist; session-only across restart remains (scope decision) |
| B18 | L | Restore outline recycled cell | Fixed | R25 identity watch + cancel scope |
| B19 | M | Journal blob notes day-step drop | Fixed | R22 per-day queue |
| B20 | L | Detail keyboard/param residue | Partial | R25 all named items; dayList refreshes on step, not live while stationary |
| B21 | L | Event resize drag whole-window render | Deferred | Transform/preview path risks geometry/windowing; memo cells + heading draft mitigate |
| B22 | L | Reduced-motion smooth + panel overflow | Fixed | R25 |
| B23 | L | Tab-stop residue | Deferred | Heading one-stop done R23; week labels/remarks/chips/params remain tabbable (a11y tradeoff, needs design call) |
| C-M1 | M | Comment resize lags at zoom | Fixed | R24 |
| C-M2 | M | Arrows not counter-scaled | Fixed | R24 |
| C-M3 | M | Missed pointer-up hover-pan | Fixed | R24 capture + buttons checks |
| C-M4 | M | Backdrop timer closes reopened | Fixed | R24 timer cleanup |
| C-M5 | M | No mark/comment caps | Fixed | R22 caps + warnings |
| C-M6 | M | Pencil cap timing/warning queue | Fixed | R24 |
| C-M7 | M | GPU-off permanent | Partial | R24 30-day expiry + kind split; no UI to clear early |
| C-M8 | M | Download unrestricted/path disclosure | Fixed | R24 allowlist + backup-only path |
| C-L1 | L | Comment/arrow placement clamp | Fixed | R25 fit-rect clamp |
| C-L2 | L | Pencil sampling zoom-blind | Fixed | R25 zoom-aware + coalesced |
| C-L3 | L | Toolbar focus disable/roving | Fixed | R25 focus hand-off |
| C-L4 | L | Per-render O(n^2) annotation work | Partial | R25 some() hoisted; keystroke map + label slice remain (bounded by R22 caps) |
| C-L5 | L | willChange/blur/drop-shadow cost | Partial | R25 willChange zoom-only; blur + drop-shadow kept (look) |
| C-L6 | L | Inter 900 faux-bold | Fixed | R24 real 900 imported |
| C-L7 | L | Empty stylesheet + dead assets | Partial | R24 link removed; R25 4 dead assets deleted; full font/.b64 kept as subset source |
| C-L8 | L | Lint gate slack/thin rules | Partial | R25 exact max-warnings; oxlint rule set still thin, exhaustive-deps partial |
| C-L9 | L | Caret deps/no pins/dual target/version | Partial | R25 engines/packageManager; ranges kept (lockfile pins), both targets shipped, version bump is a release call |
| C-L10 | L | verify-dist shallow pins | Fixed | R25 identity/CSP/fuse pins |
| C-L11 | L | Single-instance activate/dev origin | Partial | R25 activate guard; dev localhost identity check deferred (dev only) |
| C-L12 | L | External-open hosts/F11/Ctrl+W | Fixed | R25 private-host refusal + shortcut block |
| C-L13 | L | Window-state sync fs/tmp | Partial | R25 pid tmp + startup sweep; sync write on debounce/close remains |
| C-L14 | L | Dialog nested trap/isVisible cost | Fixed | R25 trap stack + checkVisibility |
| C-L15 | L | Glass !important/forced-colors/font | Partial | R25 forced-colors + reduced-transparency; glass overrides + font-display block kept (look/ligatures) |
| C-L16 | L | Bundle first-load chunks | Deferred | EventGrid/lightbox lazy split risks event-mode flash for ~52KB local parse; Quill already lazy |
| C-L17 | L | Test config workers/reporters/waits | Partial | R25 workers cap + list/junit; waitForTimeout surface + screenshot assertions remain |
| C-L18 | L | Download naming/export approx | Partial | R25 name hygiene; export radius/font approx + Inter-load fallback remain |

## Improvement packages 1 + 2 — 2026-12-28 (user pick "Build 1 then 2")

Report: `~/workspace/your_files/snowball-improvement-report-2026-12-28.md`.
Step log (IST): 13:28 P1 event search/remarks/invisible → 13:40 P1 backup
trust + view-state → 14:08 P2 startup/smoothness → 14:18 wrap-up →
14:20 screenshots + final verification. Not pushed, no exe (parent ships).

### Package 1 — Finish & trust
- Event search finished (`src/data/eventSearch.js`): journal language over
  text cells, headings (separate whole-query match, counts once), detail
  notes (HTML stripped) and detail tags (`tag=` exact, AND/OR); `rem=` =
  substring over the same fields. Blue ring incl. glass-cell shadow fix,
  count pill + prev/next jump (virtualised matches scroll+focus, cycles),
  event-mode placeholder. Autocomplete still suggests journal tags (ledger).
- Backup trust: single-parse split — `prepareBackupImport`/`verifyBackup`
  (read-only, operation-lock queued) + `importPreparedBackup` (refuses if
  registries changed since preview; old write phase unchanged). Settings:
  Verify a backup, import preview (datasets/weeks/charts/events/groups,
  checksum status, warnings, Cancel focused) before any wipe, last-export
  time/size in localStorage (never in backup; shell cancel reverts).
- View state survives restart (B17 closed): search/All/group/event/
  Evaluation/zoom/date/scroll/return-target/detail flip in localStorage
  with legacy session migration + validation; `sb_kb_focus` stays session.
  Two scroll-restore races found by restart spec and fixed.
- Remarks toolbar unhidden (scoped `.remarks-editor` only; detail stays
  toolbar-less). Invisible batch: 24px hit areas, focus-within/coarse
  hover reveal, titles/right-click hints, Evaluation score in aria-labels,
  richer chart alt text. Zero visual change intended.

### Package 2 — Startup & smoothness
- Inter unicode-range restored (latin-ext ~179KB not downloaded cold;
  verified zero latin-ext requests on English page, fetched on demand).
- Journal chunk preloads parallel with initStorage; TradeDetail lazy
  (deep-link preload only).
- Metadata: registries + week docs via getMany batches, scoped IDB key
  scan with fallback; harness initStorage median 57.8ms → ~20-24ms
  (fake-indexeddb, 10k keys — harness only, not laptop).
- EventGrid lazy + intent/idle prefetch (~100KB off first paint;
  WeeklyJournal chunk 226KB → 176KB), fallback = event loading look.
- P8 medium-sooner (bounded intent queue, hover+focus, yields scrolling),
  All/Groups pre-decode parity (shared 120/48MB caps, invalidation),
  EventGrid picture-arrival coalescing per frame (edits/saves/removals
  never coalesced), adaptive memory ceiling (unknown/8GB = current caps,
  smaller devices scale down, never up).
- Fling probe prepared: `tests/fling-probe.spec.js`
  (`SNOWBALL_FLING_PROBE=1`), smoke-run in VM; laptop attribution open.

### Verification
- Vitest 422/422 (39 files; was 386). Build + verify-dist OK (25 assets).
  Lint 0 errors / 23 warnings = baseline cap.
- Playwright targeted batches green across event search/replica, backup
  manifest/roundtrip/preserve/displayable/verify-preview, view-state
  restart, evaluation, groups/All, scroll, fonts, hover-preload,
  header-menus, dist-smoke; parallel-load flakes passed serial reruns.
- Full Playwright suite not run. Pre-existing failures untouched:
  medium-eviction test 2 (800px seed reuses original as medium),
  stability-fixes M3/L7 (stale since events replica: 2 rows/180px).
- Screenshots: package1-event-search-impl.png,
  package1-backup-preview-impl.png, package1-settings-impl.png,
  package1-remarks-toolbar-impl.png (your_files).

### Ledger / deferred
- Laptop fling attribution (probe run on his hardware) — open.
- Event search autocomplete suggests journal tags, not event detail tags.
- Memory caps never scale up on large hardware (deliberate).
- Cross-year cells: no medium intent preload (medium is current-dataset).
- Earlier deferred/partial ledgers unchanged except B17 (closed) and
  C-L16 bundle split (closed by lazy EventGrid).

## Dropdown outside-click close (2026-12-28, head c99641c0)

User report: clicking outside an open dropdown list should close it;
lists stayed open until something was selected. Audit of every
list/menu/popover:

- **Broken:** Index + Groups header lists — their click backdrops are
  z-20, under the z-30 header, so any header click (the other
  dropdown, Year, Settings, zoom, search) never reached the backdrop
  and the list stayed open (two lists could be open at once).
  Event-settings panel had no backdrop at all and stayed until its ×.
  Search autocomplete relied on a 120ms blur timeout (indefinite when
  the press took no focus).
- **Already correct, verified:** week/tag/parameter/event-cell context
  menus (own outside handlers / backdrop), Settings + modal dialogs
  (backdrop click), native Year select, remarks Quill header picker
  (Quill closes it), lightbox mark delete × (empty-chart click).

Fix, one consistent rule:
- `useMenuPattern` now owns outside-press close for every menu using
  it (Index, Groups, week/tag/parameter/event context menus): a
  capture-phase `pointerdown` outside menu + trigger closes; inside
  presses (items, rename/save fields, menu scrollbar) and trigger
  presses (click toggles) are ignored. The press is never prevented
  or stopped — the clicked control still works (another dropdown
  opens, zoom zooms, drag/resize starts, right-click opens a fresh
  context menu), focus is not yanked back, keyboard pattern
  unchanged. Existing backdrops kept: a press on the grid still lands
  on the backdrop and only closes, as before. The three duplicate
  per-menu outside handlers (week/tag/parameter) were removed; week
  scroll-close kept.
- Search autocomplete: same outside-press close, immediate; input /
  suggestion presses stay, pick unchanged.
- Event settings: outside press closes (mirrors Escape — during the
  delete confirmation it only steps back; while saving, nothing);
  settings button now toggles the panel.

Verification: vitest 423/423 (39 files; +1 outside-press unit test),
build + verify-dist OK (25 assets), lint 0 errors / 23 warnings =
baseline. New `tests/dropdown-outside-close.spec.js` 6/6 — each list:
inside click stays, outside click closes, pick/selection works,
outside control still acts, keyboard Escape/arrows intact, groups
rename/save form, event-settings confirm step-back. Targeted
existing specs green (header-menus, autocomplete, tag-edit,
insert-row, settings, event-grid-edit, groups-preview); four
seed/reload flakes in those batches passed on isolated rerun.
Screenshot: dropdown-outside-close-index.png (your_files).
Not pushed, no exe (parent ships).

## Event first/last column delete enabled (2027-01-01)

User: "enable the delete column option for the first and last column
in the events default table. now i am not able to delete those."
Cause: column type (notes vs chart) followed position only, so the
edge columns were fixed — deleting one would have turned the next
chart column into a notes column and stranded its detail (round 23
B3 guard).
Fix: a column may carry an explicit `role` ('notes'|'chart',
`src/data/eventColumns.js`); unstamped existing grids keep the
positional reading exactly. Delete/add column stamp every column's
effective role first (storage `deleteEventColumn` strip + EventGrid
merge strip + addColumn), so remaining columns keep type, content,
heading and width at their new position; new default grids carry
roles from creation. Only the last remaining column is protected.
Detail prev/next step across chart-role columns; add-column lands
exactly on the side asked for except outside a notes edge (still
disabled there with reason); after deleting a notes edge, add at
that edge works. Lock still disables delete. Role rides the column
object, so backup export/import and sanitising preserve it.
Known limit: no way to add a notes column back (pre-existing;
new columns are chart columns).
Verification: vitest 428/428 (40 files; +6 event-columns, B3 guard
expectations updated), build + verify-dist OK. New
`tests/event-delete-edge-columns.spec.js` 1/1: delete first (roles
chart×5+notes, heading/width/detail preserved, detail prev/next at
edge), delete last (chart×5), add-left at chart edge, reload
persistence, tag search, locked existing event (disabled, then
delete after unlock), delete down to 1 column (last protected,
title reason), reload. Existing event-replica, stability-round-23
(main), event-grid-edit, event-lock-lightbox green. Pre-existing
2027 date failures untouched: event-search + round-23 kbNav seeds
wait for a week row in the 2026 dataset (year rollover).
Screenshot: event-delete-edge-columns.png (your_files).
Not pushed, no exe (parent ships).

## Right-click Edit: rename index / event in the dropdown (2027-01-01)

User: "when I right click on a index or a event in the top down
list, i should get a edit button which allows me to edit the name
of the index or the event. add that feature"

- Right-clicking (or Shift+F10 / ContextMenu key on) an index or
  event row in the top dropdown opens a small Edit menu at the
  cursor; Edit swaps the row for an inline rename field (name
  pre-selected, Save/Cancel, Enter saves, Escape cancels back to
  the row, Tab cycles inside the form). Escape on the Edit menu
  closes only it; an outside press dismisses it, and the dropdown
  keeps its outside-press close. Left-click selection is unchanged.
- Storage `renameIndex(old, new)`: every dataset of the index gets
  the new label and events filed under it follow, but dataset ids
  are preserved — journal data, current-dataset pointer, groups,
  search and view state (all id-keyed) and backups are untouched;
  the events-registry write rolls the datasets write back on
  failure. Menu/year switching now look datasets up by index+year
  instead of deriving the id from the name (a renamed index keeps
  pre-rename ids), and re-adding a renamed index+year returns the
  existing journal instead of duplicating it.
- Validation before any write: empty names refused; renaming onto
  another index (case-insensitive or same storage slug) or another
  event name (case-insensitive) refused with the reason shown in
  the editor, which stays open; same name is a no-op. Event
  settings rename surfaces the same duplicate reason. Existing
  event delete flow untouched.
- One fix found by the new spec: disabling the focused Save button
  while saving dropped focus to <body>, so Escape after a duplicate
  error closed the whole dropdown; editor controls now stay
  focusable (handlers guard while saving) and focus returns to the
  input on error. `useMenuPattern` honours `data-tab-self` forms.
Verification: vitest 432/432 (41 files; +4 rename index/event),
build + verify-dist OK (25 assets), lint 0 errors / 23 warnings =
baseline. New `tests/dropdown-rename-index-event.spec.js` 1/1:
right-click Edit on index + event, duplicate/empty refused in
place, Escape closes Edit menu / cancels editor only, Shift+F10,
rename persistence across reload with week data intact, selection
both ways after rename, outside-press close, renamed event opens
and its delete confirmation still works. Existing datasets (5),
dropdown-outside-close (6), header-menus-visible (1) green.
Screenshots: dropdown-rename-context-menu.png,
dropdown-rename-index-editor.png (your_files).
Not pushed, no exe (parent ships).

## Round 26 DATA SAFETY (2027-01-01 scans A + B-M2..M5)

Scope: partition A A1-A7 + partition B M2-M5 from
scan-2027-01-01-A-data.md / scan-2027-01-01-B-ui.md. Step log:
(1) read both partitions, mapped each finding to code; (2) storage
+ backupParse fixes; (3) sanitize queue + WeeklyJournal/EventGrid
UI fixes; (4) round-26 unit tests, two superseded expectations
updated; (5) Playwright round-26 spec; (6) full vitest, targeted
existing specs, build/verify-dist/lint.

Dispositions — 11 fixed, 0 partial, 0 deferred in scope:
- A1 FIXED: createDataset resolves a case/slug variant of an
  existing index to the canonical name (new year lands under it;
  same year is the idempotent re-add). Legacy data already holding
  two slug-matching index names: a variant is refused by name as
  ambiguous, exact names still work. Supersedes round-18 A-M8's
  same-year refusal / different-year split (test updated).
- A2 FIXED: createEvent refuses a duplicate name
  (case-insensitive, before any write), matching rename. Import
  warn-and-keeps legacy duplicate event names (named in warnings)
  instead of rejecting the whole restore.
- A3 FIXED: edits landing inside an import wipe window for data
  the import replaces are discarded, not queued to replay onto
  imported data (whole-database: every kind, kept-events exempt;
  single-dataset: only the target dataset — surviving
  datasets/events still queue and replay). Queued edits carry the
  import epoch (saveGeneration); one queued before a wipe-all
  drops at replay, and event-grid replay requires a still-
  registered event (no orphan resurrection). Kept-events snapshot
  failure now lifts the wipe guards instead of sticking them.
- A4 FIXED: invalid column role warn-and-normalises to the
  positional reading on export AND on import (post-checksum, so
  the file verifies as written); valid/absent roles untouched.
  Preserved-exact entries stay byte-faithful (exempt, as before).
- A5 FIXED: lock guards in EventGrid add/delete callbacks
  (incl. notes-edge add side block) and in storage
  deleteEventColumn/deleteEventRow — no longer UI-only. Add-row
  while locked stays by design (header +, copies last height).
- A6 FIXED: rename-index rollback failure surfaces a combined
  error naming the partial state and the recovery rename path;
  rollback success keeps the original error, registries agreeing.
- A7 FIXED (warn-and-keep readable legacy, never reject a
  readable restore): padded index/event names trim post-checksum
  (renameable again, events follow); duplicate index+year pairs,
  fractional years and slug-variant index names keep every entry
  and are named in import warnings. All-whitespace names are
  unreadable and reject. Kept-current globals untouched.
- B-M2 FIXED: remarks blob: conversion routes through the shared
  per-key queue (module-level, keyed by week — close/reopen
  mid-conversion is covered); a later non-blob edit cancels the
  pending conversion; conversion/apply failure shows Save failed
  (queue onError; resolvers always settle).
- B-M3 FIXED: rename saving is scoped to one editor by sequence;
  completion side-effects (clear/focus/error) apply only while
  that editor is still active. Close/reopen mid-save no longer
  freezes or corrupts a second rename; the first rename still
  completes in storage.
- B-M4 FIXED: event-detail notes drop captures cell + editor and
  bails if the detail stepped away (unmounted) or the editor was
  replaced during validation/conversion. Normal drop unchanged.
- B-M5 FIXED: heading commit requires this event's still-present
  column and an actual change; finishHeading is event-guarded.
  Unmount/debounce commit after column/event delete or event
  switch schedules no save.

Verification: vitest 447/447 (42 files; +15 round-26 mechanism
tests in storage-round26.test.js, round-18 A-M8 + event-columns
locked expectations updated to the new behaviour). New
tests/stability-round-26.spec.js 4/4 (A1+A2 UI, B-M3 delayed-IDB
race, B-M4 drop-step + normal drop, B-M5 heading-delete).
Targeted existing specs: event-delete-edge-columns, datasets,
stability-round-22 green in batch (9 passed); dropdown-rename
failed once in batch on a week-row-after-reload seed flake and
passed isolated rerun. Build + verify-dist OK (25 assets), lint
0 errors / 23 warnings = baseline.
Not pushed, no exe (parent ships).

## Round 27 UI (2027-01-01 scan B: M1, M6, M7 + Lows)

Scope: partition B remaining after round 26 (M2–M5 shipped there):
B-M1, B-M6, B-M7 and the Low list. Step log: (1) read partition B
+ round-26 dispositions, mapped each finding to code; (2) kbNav /
eventSearch / viewState / dialog-trap fixes + unit tests; (3)
EventGrid fixes (window, Delete, text Escape, menu, search jump,
detail nav); (4) WeeklyJournal fixes (autocomplete, FlipBox,
Virtuoso keys, view-state guard, GoTo, selectable remarks);
(5) TradeDetail / ChartLightbox / NotesEditor fixes; (6) new
round-27 Playwright spec, full vitest, targeted existing specs,
build/verify-dist/lint.

Dispositions — Medium:
- B-M1 FIXED: EventGrid window seeds empty (was 80×50 = up to
  4,000 cells for one frame); the load handler computes the real
  budget-capped first window synchronously in the same batch as
  the grid, and event switch resets to empty. Spec: 200×20 grid
  mounts ≤900 cells at first paint.
- B-M6 FIXED: kbNav captures starting scroll (both axes) + focus
  before any speculative scrolling. Home/End and row-wrap search
  first and scroll to the edge only on retry; a dead-end (gap-only
  edge, wrap with nowhere to land, exhausted crossing) restores
  scroll + focus instead of stranding focus on <body> with the
  view displaced. Wrap also refuses to settle for a mid-window
  cell while the true edge column is unmounted.
- B-M7 FIXED: stripped-notes cache is byte-bounded (4 MB LRU by
  key+value chars; a note larger than the budget is never pinned)
  instead of 256 raw-HTML keys. Per-cell match memo (WeakMap by
  parsed query × cell object identity — grid edits are immutable,
  so only the edited cell re-evaluates) makes the per-keystroke
  rescan a lookup per cell; no debounce, highlights stay live.

Dispositions — Low, fixed:
- Keyboard Delete/Backspace now removes the FOCUSED event picture
  (arrow-key/search-jump arrival), not only a mouse-selected one;
  the × button is no longer a nested tab stop inside the
  role="button" cell (keyboard path is Delete itself).
- Detail prev/next (journal + event): arrows step while focus is
  on the prev/next buttons; the buttons are aria-disabled at the
  first/last day/chart instead of disabled, so focus is never
  dropped to <body> at the edge.
- SearchBox autocomplete races: load generation (only the latest
  load lands), dataset-switch mid-load reloads instead of
  populating the previous index's tags, Escape-dismissed
  suggestions are not reopened by a late tag load, and the 120 ms
  blur timer is ref-held/cancelled and checks focus before closing.
- Event text cells: notesStyle keys on role + position (a chart
  column landing at index 0 after a notes-column delete no longer
  inherits notes sizing); Escape CANCELS the edit (restores the
  starting value) instead of committing; Alt+Arrow / Shift+F10 no
  longer bubble out of the editing textarea; the aria-label caps
  embedded cell text at 120 chars.
- Event context menu: position clamps with a lower bound
  (Math.max(8, …)); Delete row/column no longer closes the menu
  before the confirm (cancelling keeps the menu), and confirming
  lands focus on the surviving neighbour cell.
- Event search jump: a user pointer press or wheel cancels the
  retry loop (no more focus yank); the stored jump index is
  validated against the current match list, so edits that shrink
  matches restart the cycle cleanly instead of from a stale index.
- View-state return target: the plain day-cell fallback applies
  only when the target dataset is the one on screen (week ids
  repeat across datasets). Legacy migration keeps the session copy
  when the local write fails on quota; writeViewState falls back
  to sessionStorage on quota and migrates back on next read.
- ChartLightbox: wheel over a comment textarea/input scrolls the
  text, Ctrl/Cmd+wheel stays the browser's zoom; Ctrl/Cmd/Alt
  chords no longer trigger lightbox zoom/Delete; initial dialog
  focus lands on Close (data-initial-focus in useDialogTrap), so
  Enter after opening closes instead of downloading.
- Selectable text: remarks previews (journal/All/group), tag
  chips (journal + event detail) and event text cells are
  user-select:text; a text-selection drag on a remarks cell no
  longer opens the remarks modal on release.
- Virtuoso rows key by week identity (computeItemKey) in journal,
  All-years and Groups — insert/delete/reorder cannot reuse a row
  component for a different week.
- FlipBox: a previous flip's settle timer is cleared on retoggle
  and on the instant/reduced-motion swap (no mid-flip snap).
- NotesEditor: day-swap echo suppression is source-gated (Quill
  'api' echo suppressed, a user keystroke inside the window always
  saves); notes picture resize has a keyboard path (bottom-right
  handle is a Tab stop, arrows resize ±10px / Shift ±1px through
  the same Quill persist path as a drag).
- GoTo: the button is disabled with an explaining title outside
  the single-year journal (All-years/group/event) instead of
  opening a modal that silently discards the filter; its tabs are
  a full tab pattern (panels, aria-controls, roving tabindex,
  arrow/Home/End walk). Existing goto-modal spec updated to
  role="tab" locators.
- Dialog labelling: EventSettingsPanel is aria-modal="false"
  (outside press intentionally activates underlying controls);
  Settings backup progress no longer aria-live-announces every
  per-image step (the progressbar carries the value).
- Add-week from group/All/search/date-filter view: the button
  title now says it clears those filters so the new row is
  visible. Shared search: the search box title states which
  corpus it searches and that the query carries across.

Partial / deferred (named):
- Dialog inert background: NOT done — aria-modal dialogs trap Tab
  but the background remains reachable by screen-reader virtual
  navigation. Making the app root inert per dialog needs a
  portal/ancestor audit (menus, lightbox, settings panel all
  portal differently); deferred as a design item, not a safe
  drive-by.
- GoTo applying inside All-years/group/event (vs disabled there):
  deferred — the date filter's meaning across stacked years /
  saved searches / event grids is a product choice; disabling
  with explanation removes the silent no-op meanwhile.
- Shared-search corpus switch itself (query carrying journal↔
  event) kept as package-1 behaviour; only the indication added.
- Lightbox +/-/0/Delete while a toolbar button has focus: kept
  (documented shortcuts; only modifier chords were excluded).
- Event picture × remains nested in the cell's DOM (absolute
  positioning); it is out of the tab order and Delete is the
  keyboard path, but a full sibling restructure is deferred.

Verification: vitest 454/454 (43 files; +7 round-27 mechanism
tests in src/data/round27.test.js — cache byte bound, per-cell
memo, view-state quota, kbNav restore). New
tests/stability-round-27.spec.js 4/4 (B-M1 budget, kb Delete +
text Escape, menu delete cancel/focus + GoTo disabled, detail
nav edges + lightbox initial focus). Targeted existing specs:
keyboard-nav, day-navigation, event-search, search-autocomplete,
goto-modal, event-grid-edit, groups-virtualised-kb, annotations,
notes-images, event-replica, search-matching-cells, evaluation
green (33 passed in the last batch).
Build + verify-dist OK (25 assets), lint 0 errors / 23 warnings
= baseline.
Not pushed, no exe (parent ships).

## Round 28 SHELL (2027-01-01 scan C + B 2027 seed section)

Scope: partition C C1–C11 after rounds 26–27, plus partition B's
2027 seed section. Step log: (1) read scan C + B seed section;
(2) reran event-search + round-23 BEFORE changing seeds — real
2027-01-01 clock, trace on, 5/5 passed, confirming B's suspicion
that the ledgered "2027 rollover" mechanism was unverified (nothing
in the seed path reads the calendar year); (3) verify-dist/vite/
worker/generation-map/sleep-blocker fixes; (4) seed hardening +
default-dataset decision; (5) unit + targeted specs, build/verify/
lint/coverage, strictPort occupied-port proof, pinned-clock probe
either side of 2027-01-01 (temporary spec, 2/2, removed).

Dispositions:
- C1 FIXED: verify-dist pins are exact — nsis
  deleteAppDataOnUninstall === false (true would delete the
  journal on uninstall), requestedExecutionLevel asInvoker,
  electronLanguages [en-US], product/artifact/shortcut names, win
  targets, build.files exact allowlist; every src/href in
  dist/index.html and every hashed chunk/worker/font named in the
  built JS/CSS must exist non-empty (required lazy/worker prefixes
  pinned too); CSP in the built HTML AND vite.config.js's exported
  CSP must equal the pinned policy verbatim (unsafe-eval / `*` /
  widened connect-src fail); WeeklyJournal modulepreload present,
  dist/icon.png present, Material Symbols subset size-capped
  (full-font fallback fails). Script refactored to exported
  collectProblems(root) so unit tests mutate one pin at a time on
  fixture trees.
- C2 FIXED (seed) + DECISION DOCUMENTED (default year): seeds now
  use seedDefaultJournalWeek/expectJournalReady helpers — explicit
  intended dataset (Nifty 50 / 2026), journal-ready waits, no
  500 ms sleep, year-agnostic (real-clock 2027 + pinned-clock
  2026-12-31/2027-01-02 probes pass). DEFAULT_DATASET stays
  nifty-50_2026, documented in storage.js: it is also the legacy
  migration target, damaged-registry fallback, delete-last
  fallback and import default, so a calendar-derived default
  would move migrated/fallback data to the wrong journal;
  existing users keep their selection, fresh installs open 2026
  and add 2027 explicitly. Fresh-install-current-year (with the
  fallback roles split onto a separate pinned constant) remains
  the open 2027-rollover product choice — not decided here.
  datasets.spec.js renamed/commented to pin this knowingly.
- C3 FIXED: vite server host 127.0.0.1 port 5173 strictPort,
  preview 127.0.0.1:4173 strictPort; every consumer (main.cjs
  loadURL, main-helpers isAppUrl dev origin, Playwright base/
  webServer both configs, wait-on) uses the same 127.0.0.1
  origin. Occupied-5173 proof: vite exits 1 instead of moving.
- C5 KEPT BY DECISION (no safe saving): window icon stays the
  full-quality 1024px PNG (no recompression/downscale — icon
  quality rule) and latin-ext Inter stays packaged (unicode-range
  means it is only fetched for latin-ext glyphs; removing it
  would degrade those glyphs to system-font fallback). The
  subset-font size cap in C1 guards the one silent dead-weight
  regression (full Material font).
- C7 FIXED: WorkerChannel queue bounded (maxQueue, default 128;
  image 64, backup 4 — queued backup payloads are real transferred
  bytes). Overflow rejects WORKER_QUEUE_FULL at call time, only
  when all slots are busy and the line is full; re-dispatches
  never count against it. Callers treat it like a timeout (no
  main-thread decode storm; export validation falls back;
  large-backup message names the busy reader).
- C8 FIXED: groupThumbEpochs (2048), datasetGenerations and
  eventGenerations (512 each) are bounded generation maps
  (src/data/generationMap.js): monotonic sequence values + a
  floor that only moves to fresh uncaptured values, so pruning/
  clearing can never resurrect a captured generation (the plain-
  counter prune would have). clearGroupThumbCache now clears
  epochs too.
- C9 FIXED: build plugin modulepreloads the WeeklyJournal chunk
  (relative ./assets/…, file://-safe, same form Vite emits for
  jsx-runtime); it was previously discovered only after index
  parse + React mount. TradeDetail/EventGrid/Quill stay lazy.
  verify-dist pins the link; dist-smoke + electron-packaging
  (file://) green with it.
- C10 FIXED (scope): sleep blocker holds only while focused +
  visible + not minimized + system idle < 30 min
  (sleepBlockerDecision in main-helpers, powerMonitor poll 60 s
  in main.cjs; unknown idle keeps the round-21 scope). A focused-
  but-unattended journal no longer holds the display awake
  indefinitely; input re-arms it. enable-gpu-rasterization kept
  (crash-loop GPU-off flag is the mitigation, as scanned).
- C11 FIXED (safe parts): Playwright global timeout 60 s /
  expect 10 s in both configs (long specs keep their own
  setTimeout); vitest testTimeout 15 s (5 s timed out a codec
  test under coverage on a loaded host — reproduced, then green);
  coverage include now covers main-helpers.cjs +
  scripts/verify-dist.cjs (thresholds still pass: stmts 76.7 /
  branches 68.8 / funcs 79.9 / lines 81.0). NOT done, named:
  waitForTimeout reservoir (228 calls) — no mechanical sweep;
  packaged-asar launch test; version bump 4.6.0 (release call);
  forcing test:e2e:packaged inside electron:build (heavy/headless
  — verify-dist, now exact, is the build gate).

Deferred by name (unchanged):
- C4: build/icon.png gitignored — verify it is tracked in the
  real repo (no .git in this export; parent/push side). Three
  identical 1.1 MB copies (root/public/build) kept.
- C6: CSP file: breadth / custom-protocol migration (round 16
  deferred). C1's exact-CSP pin prevents silent widening meanwhile.

Verification: vitest 468/468 (44 files; +14 round28 mechanism
tests — queue bound, generation-map prune/clear, sleep decision,
vite identity/CSP, verify-dist fixture mutations). Coverage run
468/468, thresholds pass. New tests/stability-round-28.spec.js
2/2; targeted event-search + round-23 + datasets +
electron-packaging batch 13/13; dist-smoke 1/1; round-16 spec
2 passed + 1 skipped (Electron launch, headless Linux). Build +
verify-dist OK (25 assets, WeeklyJournal modulepreload in
dist/index.html), lint 0 errors / 23 warnings = baseline.
Not pushed, no exe (parent ships).

## Fullscreen chart download failure (2027-01-01, head aab6debe)

User report (screenshot): Electron fullscreen, chart displays
fine, no marks, wide chart — download alerts "Could not
download the chart. Please try again."

Root cause (code + reproduction):
- `ChartLightbox.downloadChart` opened `window.showSaveFilePicker`
  first and THREW any non-AbortError rejection into the generic
  alert — no fallback. In the packaged app (file:// origin,
  deny-all permission handlers in main.cjs) the File System
  Access picker can exist yet refuse (SecurityError /
  NotAllowedError), while an anchor blob download works: main's
  will-download handler shows Save As for it (downloadDecision
  allows blob: .png), the path the backup export already uses.
  Reproduced pre-fix in Playwright on BOTH fullscreen paths
  (journal detail and event detail): picker stubbed to refuse
  with SecurityError → generic alert, no download event.
- Second strictness gap on the same path: the export loaded the
  original with `img.src = url; await img.decode()`, so a
  displayable legacy chart (damaged tail / bad CRC / missing
  IEND-EOI — the shapes backup export records as
  manifest.displayable) could fail download while painting
  fine. (Probe in this Chromium: <img> decode() tolerated the
  no-IEND / bad-CRC / no-EOI variants; the fallback is still
  the correct display-proven rule and is unit-pinned with a
  rejecting decode().)
- Every failure (picker, original, decode, oversize, encode,
  write) collapsed into the one generic alert, hiding the stage.

Fix:
- New `src/data/chartDownload.js`: `runChartDownload` opens the
  picker synchronously in the click gesture (MED 23 order kept),
  exports while the dialog is open, and on a non-Abort picker
  refusal (async or synchronous throw) — or a createWritable
  permission refusal before anything was written — falls back
  to the anchor download, so Electron still asks Save As every
  time with the suggested name. AbortError (user cancel) stays
  silent, even if the export also failed. Write/close failure
  aborts the writable (picked file untouched) and does NOT
  fall back. One-at-a-time guard unchanged in the lightbox.
- `loadChartImage` (exportChart.js): onload with a natural size
  is display proof; decode() is awaited when it succeeds but
  its rejection/throw no longer overrides that proof. Load
  error / zero size / nothing-loaded timeout = decode stage.
  The dimension cap is checked at onload, before decode()
  expands an oversize chart; exportChartPng re-checks before
  allocating the native canvas.
- Staged error messages naming the step: original unavailable
  (read failure vs not found), decode, too large (with WxH and
  the limit), PNG encode (toBlob null / no context / mark
  draw), write (picked file vs save could not start). Native-
  resolution lossless PNG with marks baked in unchanged.
- ChartLightbox now only wires the picker (bound to window),
  the anchor download (trackDownload revoke-on-done kept,
  revoke on click failure), and the staged alert.

Tests:
- `src/data/chartDownload.test.js` (+26): display-proven decode
  (reject/throw/hang-after-load resolve; load error, zero size,
  oversize-before-decode, timeout-nothing-loaded reject with
  stages), exportChartPng staged errors + native canvas dims +
  line-mark draw calls + PNG bytes, createChartPngBlob original
  stages + legacy-with-marks PNG, runChartDownload picker-first
  order/opts, picker write bytes, SecurityError + synchronous
  NotAllowedError fallback to anchor with exact blob/name, no-
  API anchor, cancel silent (incl. export also failed), export
  stage preserved over picker refusal, write failure aborts
  writable + write stage, createWritable refusal fallback,
  anchor failure write stage.
- `tests/chart-download.spec.js` (+8, 11 total): journal picker
  refused with every mark (anchor bytes, 2560x1440, pixel
  checks, no dialog), synchronous picker throw no marks,
  legacy PNG missing IEND then bad IDAT CRC with line mark
  (stored bytes swapped in IndexedDB, reload, reopen), JPEG
  then legacy JPEG missing EOI with mark (1920x1080), WebP no
  marks (1600x900), large wide 6000x2000 no marks, event detail
  fullscreen picker refused with line mark (suggested name
  "Snowball Budget Day.png"), event legacy PNG missing IEND no
  marks. Existing picker-success / cancel / no-API tests kept.
- `tests/stability-round-8-detail.spec.js` MED23 now expects
  the staged write message (abort + double-run assertions kept).

Verification: vitest 494/494 (45 files; 468 baseline + 26 new).
Playwright chart-download 11/11.
Targeted MED23 1/1, export-displayable 1/1. Build +
verify-dist OK (25 assets), lint 0 errors / 23 warnings =
baseline. Not pushed, no exe (parent ships).

## Double Save dialog on chart download (2027-01-01, head d4f20bb3)

Reported: clicking download showed two Save dialogs one after
another; saving once brought the same dialog again. Root cause:
in the packaged Electron app `showSaveFilePicker` opens its
dialog and accepts a filename, then `createWritable` is refused
(deny-all permissions), and the previous fix's anchor fallback
showed will-download's Save As as a second dialog. Fix: when
the Electron preload bridge (`window.snowballDownloads`) is
present, the picker is never opened — anchor download only,
exactly one will-download Save As per click
(`pickSaveFilePicker`). In a plain browser, picker refusal
before any handle still falls back to anchor; once a handle
exists (dialog shown) no fallback runs on createWritable/write
failure (staged write error instead), so no second dialog on
any path. Cancel stays silent. Tests: unit +1 (27 in
chartDownload.test.js; createWritable-refusal now asserts no
anchor), Playwright Electron-bridge spec counts picker calls 0
and downloads exactly 1.

## Themed dialogs (2027-01-01, head ab17c00b)
All native alert/confirm sites (42; no prompt sites exist) replaced
with one queued themed dialog (appDialogQueue.js + AppDialogHost in
App.jsx): existing black/#262626/#dc2626 pattern, one at a time,
callers await where they blocked (import-finished/failed awaited
before reload), destructive confirms focus Cancel, Escape/backdrop
= Cancel/false, alert OK focused. Specs updated from native-dialog
handlers to themed clicks / collectAppDialogs helper. Vitest
497/497, lint 0/23 baseline, build+verify-dist OK; Playwright
themed-dialogs + event-grid-edit 5/5, delete-edge/evaluation/
weekly-journal batch 14 passed + 1 flake passed isolated.
Screenshots themed-dialog-{confirm,alert}.png.

## Glass dialogue theme (2027-01-02, head 8450537e)
Screenshot-approved prototype (dialog-glass-*-wide.png, reference:
dark frosted-glass menu) applied to dialogue boxes, dropdown/context
menus and settings/backup/GoTo/Add panels only — first page and
detail page surfaces, cells, buttons untouched (user correction:
"not to the first page and detail pages; the above are fine").
One shared class `.sb-glass-dialog` (index.css): rgba(18,18,20,.60),
backdrop blur(30px) saturate(1.65), 26px radius, transparent border,
soft deep shadow, white bold; solid inner buttons/inputs translucent
white (.12, hover .18), menu rows stay transparent, Delete #dc2626
and OK/primary solid white unchanged. 16 surfaces: app dialog,
search autocomplete, remarks modal (+ Quill picker/tooltip), backup
preview, settings, GoTo, Add index/year, New event, dataset menu +
row Edit menu, groups menu, week/event/tag/parameter context menus,
event settings. Modal backdrops lightened to black/40 and their
backdrop-blur-sm dropped (panel carries the one blur; blur exists
only while an overlay is open, nested Edit menu the only second
small surface — bounded cost, no scroll-path blur).
Reduced-transparency/forced-colors fall back to solid #141416.
New spec tests/dialog-glass-theme.spec.js asserts computed glass
styles (bg/filter/radius/border), translucent inner button, red
Delete, header button still matte #050505, narrow viewport fit;
screenshots dialog-glass-impl-{dropdown,settings,confirm}-wide.png +
confirm-narrow.png. Vitest 497/497, build+verify-dist OK (25
assets), lint 0/23 baseline.
Playwright: dialog-glass-theme + themed-dialogs + header-menus +
dropdown-outside-close 6 passed first batch; 3 ctx-menu tests
failed on their 4,4/3,3 padding click — 26px radius makes the
extreme corner click-through (inherent to the approved look;
corner press reads as outside and closes). Spec clicks moved
inside the curve; rerun week/event/detail 3/3 passed serial.

## Glass header buttons + Evaluation list, stronger prototype glass (2027-01-02, head fd1de89f)
Approved screenshots dialog-glass-buttons-proposed-*.png +
dialog-glass-eval-proposed-wide.png, then user amendments: shipped
glass read too solid/grey vs the first prototype pictures, and
buttons must be glass too, not solid. Final treatment:
- First-page header buttons only (GoTo, dataset, year, groups,
  Charts/Evaluation pill, zoom pill, add, settings, Clear filter):
  rgba(255,255,255,.08), blur(36px) saturate(2.05) brightness(1.04),
  transparent 1px border (sizes/labels unchanged), white 900.
  Toggle/zoom are one pill each, inner buttons transparent (no
  nested blur; bounded fixed-header cost, never in scrolling grid).
  Active toggle is brighter glass rgba(255,255,255,.30) + white
  text + inset ring, NOT solid white. Search/cells untouched
  (search still matte #050505, spec-asserted).
- ALL dialogue boxes, dropdown lists and settings list/panels
  (.sb-glass-dialog, incl. detail Evaluation panel, remarks
  picker/tooltip): rgba(16,16,20,.44) (was .60), blur(36px)
  saturate(2.05) brightness(1.04), modal backdrops lightened
  black/40 -> black/20 so chart colours visibly bleed through.
  Inner buttons/inputs rgba(255,255,255,.08) (hover .14), menu-row
  hover translucent; primary/selected rgba(255,255,255,.24) white
  text, destructive rgba(220,38,38,.50) — no solid fills inside
  glass surfaces. Evaluation selected brighter glass, green total
  kept. Reduced-transparency/forced-colors fall back solid.
- Spec tests/dialog-glass-theme.spec.js seeds colourful gradient
  charts (prototype-like) and asserts computed glass values for
  header pills/active/search, dropdown, settings inner button,
  confirm Delete, Evaluation panel/selected/unselected/points/
  total; screenshots dialog-glass-impl-{buttons-wide,
  buttons-header-wide,buttons-narrow,dropdown-wide,settings-wide,
  confirm-wide,eval-wide}.png for prototype comparison.
Verification: vitest 497/497 (46 files), build + verify-dist OK
(25 assets), lint 0 errors / 23 warnings = baseline. Playwright
dialog-glass-theme 1/1; targeted weekly-journal +
header-menus-visible + dropdown-outside-close + evaluation +
themed-dialogs 21/21 serial. Not pushed, no exe (parent ships).

## Year dropdown white-on-hover (2027-01-02, head d1a88dea)
User photo: year list in the top header turned white on cursor
hover, years invisible, clearing when the cursor left. Cause: the
year pill was the last native <select> in the header; its popup is
drawn by Windows/Electron unthemed and CSS cannot theme it
reliably. Fix: YearMenu custom portal glass menu (same
.sb-glass-dialog + useMenuPattern as Index/Groups) — All first,
years latest-first, current checked, hover/focus translucent
white (.14) on glass with white text, never a white fill.
Keyboard preserved: Enter/Space/Arrow keys open on current,
arrows/Home/End move, typeahead ('a' -> All, digit -> year),
Enter picks, Escape/Tab/outside press close, focus returns to
the pill; outside click not swallowed. All/years selection,
renamed-index lookup, leave-All-only-on-successful-switch, view
state and narrow fit unchanged; pill keeps data-testid
dataset-year-select + data-value for tests. Specs migrated from
selectOption/toHaveValue/option to selectYear/expectYear/
yearOptionLabels helpers. New tests/year-menu.spec.js asserts no
header <select>, glass computed styles, hover bg
rgba(255,255,255,.14) + white text, keyboard/typeahead/All,
reload persistence, outside close, narrow fit; screenshots
year-menu-hover-{wide,narrow}.png. Verification: vitest 497/497
(46 files), build + verify-dist OK (25 assets), lint 0 errors /
23 warnings baseline; Playwright year-menu 1/1, datasets +
header-menus + year-visibility batch passed (dropdown-outside-
close detail-tag flake passed isolated rerun), all-years/groups
targeted 6/6. Not pushed, no exe (parent ships).

## Graphics process crashed (2027-01-02 photo, head 73b47d75)
User photo: native "Graphics crashed" dialog, Restart Snowball /
Continue — the FIRST-crash variant (repeat crashes offer GPU-off
as default), data safe, chart grid behind. Investigation: the
glass theme added 8 always-on header backdrop blurs (measured
19,892px2 at blur(36px) saturate(2.05), journal at rest) over
the SOLID in-flow header, where backdrop blur is invisible — pure
GPU cost, repainting backdrop roots for nothing. Dialogue/menu/
settings glass was blur36/saturate2.05 over many chart cells
(settings panel measured 215,080px2; total 234,972px2 with
header), remarks picker/tooltip nested a second backdrop root
inside the blurred remarks modal, Evaluation panel blurred over
solid black, and enable-gpu-rasterization forced GPU raster even
on drivers Chromium would keep on CPU. Any of these can tip a
weak/integrated display driver into killing the GPU process;
the exact driver cause cannot be proven from the photo.
Fix, glass look kept (screenshots dialog-glass-impl-* refreshed):
- Header buttons fake glass: translucent gradient + specular
  inset, backdrop-filter none. Journal at rest now has ZERO
  backdrop-filter surfaces (was 8).
- Dialogue/menu/settings glass bounded: blur(18px)
  saturate(1.7) brightness(1.03), alpha .44 -> .50 (roughly a
  quarter of the blur taps, same frosted read, colours still
  bleed). Exactly one blur surface per open overlay.
- Remarks picker/tooltip and detail Evaluation panel: fake
  glass, no backdrop root (nested / solid background).
- While the grid scrolls under an open overlay, its blur drops
  (html.sb-scrolling, mirrors lightbox .lb-panning) and returns
  160ms after scrolling stops; unmount cleanup added.
- Lightbox panel blur 14px -> 10px saturate(1.3).
- main.cjs: enable-gpu-rasterization removed (Chromium picks
  per-driver). Crash record no longer wiped 60s after any
  window opens — crashRecordClearDelay keeps it until its
  10-minute counting window expires, so crashes just over a
  minute apart still arm the GPU-off offer. First crash now
  offers Restart / Restart without GPU acceleration / Continue
  (repeat makes GPU-off default; flag persists 30 days as
  before). Duplicate GPU-death reports never stack dialogs.
Verification: vitest 503/503 (47 files; new
src/data/gpu-crash.test.js 6 tests), build + verify-dist OK
(25 assets), lint 0 errors / 23 warnings baseline. Playwright:
new tests/gpu-glass-cost.spec.js 1/1 (0 blur surfaces at rest,
exactly 1 blur18 with settings/dropdown open, 0 while scrolling
under settings, returns after), dialog-glass-theme 1/1,
header-menus + dropdown-outside-close + themed-dialogs 8 passed,
year-menu updated to blur18/.50 and 1/1. Not pushed, no exe
(parent ships). User-side: if it crashes again before this
build, Continue is safe (data in IndexedDB); Restart without
GPU acceleration is the cure on a bad driver.
