import { get, set, del, keys, entries, clear } from 'idb-keyval';
import {
  dataURLtoBlob, parseBackup, isDerivedKey, isImageKey,
  parseDataURL, validateImageBlob, sha256HexOf, canonicaliseStoredImage,
} from './backupParse.js';
import { validateDecodableImage } from './exportChart.js';
import { DEFAULT_PARAMS } from './rules.js';
import { dayMatchesQuery, dayOutlineMatchesQuery, parseSearchQuery, remarksMatchQuery } from './searchQuery.js';

/**
 * Snowball persistence helpers using idb-keyval (IndexedDB)
 * with an in-memory cache for synchronous, zero-latency retrieval.
 *
 * IMAGE QUALITY RULE (regression fix, see BUG-REPORT.md):
 * Full-resolution chart images are stored LOSSLESSLY, exactly as uploaded.
 * No resize, no re-encode, no `browser-image-compression` on the upload path.
 * The old code did `FileReader.readAsDataURL(file)` with no compression;
 * the 8794d9b change added `maxSizeMB: 1, maxWidthOrHeight: 1920`, which
 * downscaled wide trading screenshots and re-encoded them lossily — and
 * because the compressed data-URL was what got stored, the original was
 * lost permanently. Only derived copies below are ever compressed, and
 * only for display at their own size:
 *   thumb  — 480px, grid only
 *   medium — 1600px, detail page inline only
 *   full   — the original Blob, lightbox / zoom only, never re-encoded.
 * Derivatives are generated in a Web Worker (src/workers/imageWorker.js)
 * so encoding never blocks scrolling; the main thread is the fallback.
 */

const memCache = new Map();

/* ─── Lazy thumbnail object URLs (perf step 7) ───
 * memCache holds thumbnail BLOBS; object URLs are created lazily by
 * getStoredThumb (one per visible row) and kept in thumbUrlCache.
 * When a row scrolls out of view Virtuoso unmounts it and the DayCell
 * cleanup revokes that row's URL (revokeThumbUrl) — off-screen thumbs
 * stop occupying blob-URL slots. The blob stays cached, so the URL is
 * re-created cheaply on the next mount. Dataset switches and week
 * deletes revoke every cached URL (revokeAllThumbUrls / deleteWeekData).
 * The URL cache is separate from memCache on purpose: memCache is the
 * canonical data (blobs), thumbUrlCache is purely a view-layer cache. */
const thumbUrlCache = new Map();
/** Revoke the cached object URL for one cell's thumbnail, if any. */
export const revokeThumbUrl = (weekId, dayName) => {
  revokeThumbUrlByKey(thumbKey(weekId, dayName));
};
const revokeThumbUrlByKey = (key) => {
  const url = thumbUrlCache.get(key);
  if (url) {
    revokeBlobUrl(url);
    thumbUrlCache.delete(key);
  }
};
/** Revoke every cached thumbnail URL (dataset switch / cache clear). */
const revokeAllThumbUrls = () => {
  for (const url of thumbUrlCache.values()) revokeBlobUrl(url);
  thumbUrlCache.clear();
};

/** Cross-year thumbnail URLs (group / All-years view) — one object URL
 *  per thumb key, created by getStoredThumbFor. Unlike the main
 *  thumbnail cache above, this one had no invalidation at all (M1):
 *  deleting or replacing a chart left the old chart showing in every
 *  group / All-years view opened later in the same session, and the
 *  URLs leaked until reload. Revoked per cell on delete/replace and
 *  cleared wholesale on initStorage, next to the event image cache. */
const groupThumbUrlCache = new Map();
// Round 11 mounted-URL safety: cells retain their thumb URL while
// mounted; LRU eviction skips retained entries (it used to revoke
// the URL of a cell still on screen, blanking it). If every entry
// is retained the cache may exceed the cap until releases land —
// bounded by the mounted cell count.
const groupThumbRetains = new Map(); // tKey -> mounted count
export const retainGroupThumb = (datasetId, weekId, dayName) => {
  const tKey = `sb_ds_${datasetId}__thumb_${weekId}_${dayName}`;
  groupThumbRetains.set(tKey, (groupThumbRetains.get(tKey) ?? 0) + 1);
};
export const releaseGroupThumb = (datasetId, weekId, dayName) => {
  const tKey = `sb_ds_${datasetId}__thumb_${weekId}_${dayName}`;
  const n = (groupThumbRetains.get(tKey) ?? 0) - 1;
  if (n <= 0) groupThumbRetains.delete(tKey); else groupThumbRetains.set(tKey, n);
  evictGroupThumbs();
};
const GROUP_THUMB_CACHE_MAX = 200;
const evictGroupThumbs = () => {
  while (groupThumbUrlCache.size > GROUP_THUMB_CACHE_MAX) {
    let evicted = false;
    for (const [oldKey, oldUrl] of groupThumbUrlCache) {
      if ((groupThumbRetains.get(oldKey) ?? 0) > 0) continue; // mounted
      groupThumbUrlCache.delete(oldKey);
      revokeBlobUrl(oldUrl);
      evicted = true;
      break;
    }
    if (!evicted) break; // everything mounted: exceed cap, never blank a cell
  }
};
const groupThumbEpochs = new Map(); // tKey -> invalidation count (delete during load) // `${dsPrefix}thumb_${weekId}_${dayName}` -> blob: URL
const revokeGroupThumbFor = (weekId, dayName) => {
  const epochKey = `${dsPrefix()}thumb_${weekId}_${dayName}`;
  groupThumbEpochs.set(epochKey, (groupThumbEpochs.get(epochKey) ?? 0) + 1);
  const tKey = `${dsPrefix()}thumb_${weekId}_${dayName}`;
  const url = groupThumbUrlCache.get(tKey);
  if (url) {
    revokeBlobUrl(url);
    groupThumbUrlCache.delete(tKey);
  }
};
const clearGroupThumbCache = () => {
  for (const url of groupThumbUrlCache.values()) revokeBlobUrl(url);
  groupThumbUrlCache.clear();
};

/* ─── Off-screen thumbnail eviction (round-2 improvement 4) ───
 * memCache holds every thumb Blob forever, so a long journal's thumbs
 * accumulate (~25 KB each) and never come back. When a DayCell unmounts
 * (its row scrolled out of view) its thumb Blob is dropped from
 * memCache after a 30 s grace period — the IndexedDB copy stays, and a
 * remount reloads it. The grace period matters: Virtuoso remounts the
 * whole list on a zoom change and a quick scroll-back remounts within a
 * second, so evicting instantly would make every zoom / scroll-back
 * re-read all its thumbs from IndexedDB and flicker. A remount cancels
 * the pending eviction. `thumbKnown` records which cells have a thumb
 * in IndexedDB, so a remounted cell knows whether a missing Blob means
 * "evicted, reload it" or "never had one". */
const thumbKnown = new Set(); // thumbKey strings with a thumb Blob in IndexedDB
const thumbEvictTimers = new Map(); // thumbKey -> timeout id
const THUMB_EVICT_DELAY_MS = 30000;
/** Does IndexedDB hold a thumb Blob for this cell? */
export const hasStoredThumb = (weekId, dayName) => thumbKnown.has(thumbKey(weekId, dayName));
/** Is this cell's thumb Blob currently in memCache? */
export const hasThumbBlob = (weekId, dayName) => memCache.get(thumbKey(weekId, dayName)) instanceof Blob;
/** Drop a cell's thumb Blob from memCache after the grace period. */
export const scheduleThumbEviction = (weekId, dayName, delayMs = THUMB_EVICT_DELAY_MS) => {
  const key = thumbKey(weekId, dayName);
  cancelThumbEviction(weekId, dayName);
  thumbEvictTimers.set(key, setTimeout(() => {
    thumbEvictTimers.delete(key);
    // Revoke the URL too (it was already revoked on unmount, but a
    // stray getStoredThumb could have re-created one) so the state is
    // consistent: no Blob, no URL — the remount reloads from IndexedDB.
    revokeThumbUrlByKey(key);
    if (memCache.get(key) instanceof Blob) memCache.delete(key);
  }, delayMs));
};
/** A remount cancels the pending eviction — the Blob is still cached. */
export const cancelThumbEviction = (weekId, dayName) => {
  const key = thumbKey(weekId, dayName);
  const t = thumbEvictTimers.get(key);
  if (t != null) { clearTimeout(t); thumbEvictTimers.delete(key); }
};
const cancelAllThumbEvictions = () => {
  for (const t of thumbEvictTimers.values()) clearTimeout(t);
  thumbEvictTimers.clear();
};
/** Reload one cell's thumb Blob from IndexedDB into memCache (after an
 *  eviction) and notify subscribers for its week so the remounted cell
 *  re-reads it. No-op if the Blob is already cached or a load is already
 *  in flight; if IndexedDB has no thumb the known flag is cleared so
 *  the cell stops asking. */
const thumbLoadInflight = new Set();
export const loadThumb = async (weekId, dayName) => {
  const key = thumbKey(weekId, dayName);
  const iKey = imgKey(weekId, dayName);
  if (memCache.get(key) instanceof Blob || thumbLoadInflight.has(key)) return;
  thumbLoadInflight.add(key);
  // LOW34 (round 8): capture the cell epoch + dataset + thumb
  // generation — a replace/delete/switch during the read must not let
  // the OLD thumb land in the cache (the sentinel check alone missed
  // a replace, which writes a placeholder, not 'DELETED').
  const epoch = imgEpochs.get(iKey) ?? 0;
  const datasetAtStart = currentDatasetId;
  const generation = thumbGeneration;
  try {
    const val = await get(key);
    if ((imgEpochs.get(iKey) ?? 0) !== epoch
      || currentDatasetId !== datasetAtStart
      || generation !== thumbGeneration) return;
    if (val instanceof Blob) {
      // Deleted while the load was in flight: the sentinel must win,
      // or the grid keeps showing the deleted chart until reload.
      if (memCache.get(key) === 'DELETED' || memCache.get(iKey) === 'DELETED') return;
      memCache.set(key, val);
      notifyThumbs([weekId]);
    } else {
      thumbKnown.delete(key);
    }
  } finally {
    thumbLoadInflight.delete(key);
  }
};

/* ─── Thumbnail streaming (perf step 6) ───
 * initStorage resolves after the metadata phase; thumbnails load
 * afterwards in the background and subscribers are notified per batch
 * so the grid can paint them in as they arrive. `thumbGeneration` is
 * bumped on every initStorage — a thumbnail load (or backfill) from an
 * older generation aborts without writing, so a dataset switch can
 * never resurrect the previous dataset's thumbnails in the cache. */
const thumbListeners = new Set();
export const subscribeThumbs = (cb) => {
  thumbListeners.add(cb);
  return () => { thumbListeners.delete(cb); };
};
const notifyThumbs = (weekIds) => {
  for (const cb of thumbListeners) {
    try { cb(weekIds); } catch { /* a listener must never break the load */ }
  }
};

// Inverse of imgKey/thumbKey/medKey: the day name (Monday..Friday) is
// the last `_`-segment of the key, and week ids never contain `_`.
const weekIdFromImageKey = (key, tier) => {
  const rest = key.slice(`${dsPrefix()}${tier}_`.length);
  return rest.slice(0, rest.lastIndexOf('_'));
};
let thumbGeneration = 0;

const revokeBlobUrl = (url) => {
  if (typeof url === 'string' && url.startsWith('blob:')) {
    try { URL.revokeObjectURL(url); } catch { /* already revoked */ }
  }
};

/**
 * Run async tasks with limited concurrency to avoid overwhelming the IndexedDB
 * queue on startup, which keeps the main thread responsive and load times short.
 * @param {any[]} items - items to process
 * @param {(item: any) => Promise<void>} task - async task for each item
 * @param {number} batchSize - max concurrent operations
 */
const runBatched = async (items, task, batchSize = 8) => {
  for (let i = 0; i < items.length; i += batchSize) {
    await Promise.all(items.slice(i, i + batchSize).map((item, j) => task(item, j, i + j)));
  }
};

/* ─── Datasets: one journal per (index, year) ───
 * Every journal entry (images, notes, remarks, extra weeks, …) lives
 * under a per-dataset prefix, so Nifty 50 / 2026 and Bank Nifty / 2026
 * never see each other's data and can be backed up separately.
 *   sb_ds_<dataset-id>__img_<weekId>_<day>   (dataset data)
 *   sb_datasets                               (registry, global)
 *   sb_current_dataset                        (selected id, global)
 * The current database is indexed to Nifty 50 / 2026: on first run
 * with datasets, any legacy flat keys (sb_img_*, sb_extra_weeks, …)
 * are moved under that dataset (see initStorage migration below).
 */
export const DEFAULT_DATASET = { id: 'nifty-50_2026', index: 'Nifty 50', year: 2026 };
const slugifyIndex = (name) =>
  String(name).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'index';
export const datasetIdFor = (index, year) => `${slugifyIndex(index)}_${year}`;
export const datasetLabel = (ds) => `${ds.index} · ${ds.year}`;

let currentDatasetId = DEFAULT_DATASET.id;
// Round 10 HIGH7: datasets being wiped (format/delete/import) refuse
// new saves for the duration — a save scheduled during the delete
// window used to land after the wipe and resurrect its document.
// globalWipe covers a whole-database import (events included).
const wipingDatasets = new Set();
let globalWipe = false;
const datasetWiping = (id = currentDatasetId) => globalWipe || wipingDatasets.has(id);
export const getCurrentDatasetId = () => currentDatasetId;
export const getDatasets = () => memCache.get('sb_datasets') ?? [];
export const getCurrentDataset = () =>
  getDatasets().find((d) => d.id === currentDatasetId) ?? DEFAULT_DATASET;
/** Prefix every per-dataset key with the selected dataset. */
const dsPrefix = (id = currentDatasetId) => `sb_ds_${id}__`;

/**
 * Create a dataset for an (index, year) combination. Returns the existing
 * one when that combination already exists — a dataset is never duplicated.
 * The new dataset starts empty; weeks are added with the + button as usual.
 */
export const createDataset = async (index, year) => {
  const cleanIndex = String(index).trim();
  const cleanYear = Number(year);
  if (!cleanIndex) throw new Error('Index name is required.');
  if (!Number.isInteger(cleanYear) || cleanYear < 2000 || cleanYear > 2100) {
    throw new Error('Year must be between 2000 and 2100.');
  }
  const id = datasetIdFor(cleanIndex, cleanYear);
  const datasets = getDatasets();
  const existing = datasets.find((d) => d.id === id);
  if (existing) return existing;
  const ds = { id, index: cleanIndex, year: cleanYear };
  const next = [...datasets, ds];
  memCache.set('sb_datasets', next);
  await set('sb_datasets', next);
  return ds;
};

/**
 * Switch the journal to another dataset: persists the choice, then reloads
 * the memory cache from IndexedDB for that dataset only. The caller must
 * re-read getExtraWeeks() / getDatasets() afterwards (React state).
 */
let switchChain = Promise.resolve();
export const switchDataset = (id) => {
  // Round 10 HIGH3: serialise switches — two overlapping switches
  // interleaved flush/current/init and the older could finish last,
  // leaving the journal on the wrong dataset.
  const run = switchChain.then(() => switchDatasetInner(id));
  switchChain = run.catch(() => {});
  return run;
};
const switchDatasetInner = async (id) => {
  if (!getDatasets().some((d) => d.id === id)) {
    throw new Error(`Unknown dataset: ${id}`);
  }
  // Flush pending week-document saves BEFORE switching: they read the
  // current dataset's memCache, and after the switch that cache holds
  // the new dataset — an unflushed save would write an empty document
  // over the old dataset's data (or delete its document outright).
  await flushAllWeekDocs();
  // A failed flush means the edit exists only in this dataset's
  // memCache: switching would clear the cache (edit lost) and leave a
  // stale failed entry that the unload stash would later write under
  // the NEW dataset's prefix. Abort the switch instead; the caller
  // alerts and the user can retry once storage recovers.
  if (getFailedWeekSaves().length > 0) {
    throw new Error('Some recent edits could not be saved (storage error), so the switch was cancelled to avoid losing them. Try again in a moment.');
  }
  currentDatasetId = id;
  await set('sb_current_dataset', id);
  await initStorage();
  return getCurrentDataset();
};

/* ─── Chart groups: saved property queries across every dataset ───
 * A group is a name plus a query in the same search language the
 * search bar speaks (tag=(gapup+loss) + loss, rem=…, bare notes
 * words). Groups live in ONE global key, sb_groups — never under a
 * dataset prefix — because a group spans indexes and years by design.
 * Membership is never stored: it is computed live by scanning every
 * dataset's week documents (scanGroupMatches below), so a group stays
 * correct as tags and notes are edited, and deleting a dataset simply
 * stops its days matching. The backup export includes sb_groups (see
 * exportDatabase) and the import keeps it global (see backupParse),
 * so groups survive backup/restore.
 */
const isGroupEntry = (g) => g && typeof g === 'object' && typeof g.id === 'string' && g.id !== '' && typeof g.name === 'string' && g.name !== '' && typeof g.query === 'string' && g.query !== '';
export const getGroups = () => {
  const raw = memCache.get('sb_groups');
  return Array.isArray(raw) ? raw.filter(isGroupEntry) : [];
};
export const createGroup = async (name, query) => {
  const cleanName = String(name ?? '').trim();
  const cleanQuery = String(query ?? '').trim();
  if (!cleanName) throw new Error('Group name is required.');
  if (!cleanQuery) throw new Error('Group query is required.');
  const group = { id: `grp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name: cleanName, query: cleanQuery };
  const next = [...getGroups(), group];
  memCache.set('sb_groups', next);
  await set('sb_groups', next);
  return group;
};
export const renameGroup = async (id, name) => {
  const cleanName = String(name ?? '').trim();
  if (!cleanName) throw new Error('Group name is required.');
  const next = getGroups().map((g) => (g.id === id ? { ...g, name: cleanName } : g));
  memCache.set('sb_groups', next);
  await set('sb_groups', next);
  return next.find((g) => g.id === id) ?? null;
};
export const deleteGroup = async (id) => {
  const next = getGroups().filter((g) => g.id !== id);
  memCache.set('sb_groups', next);
  await set('sb_groups', next);
};

/* ─── Events: freeform grids for very specific events ───
 * An event is NOT an Index × Year dataset — it is a freeform grid of
 * plain boxes (text, numbers, pictures) for one specific event, e.g.
 * a budget day or an expiry. So it lives in a DIFFERENT format:
 *   sb_events            = [{ id, name, index, createdAt }] (global registry)
 *   sb_ev_<eventId>      = { v: 1, cols: [{ id, w }], rows: [{ id, h, cells: { [colId]: cell } }] }
 *   sb_ev_<id>__img_<rowId>_<colId> = original image Blob for an image cell
 * A cell is { t: 'text', v: '...' } or { t: 'image', key: '<imgKey>' }.
 * The grid starts 7 columns wide and 2 rows tall; rows always span
 * every column, and columns are added by right-clicking a cell.
 * Like groups, events are global (never under a sb_ds_ prefix), so
 * Format (wipe dataset / delete index) never touches them, and the
 * backup export includes sb_events + sb_ev_* (see exportDatabase and
 * backupParse). */
const eventGridKey = (eventId) => `sb_ev_${eventId}`;
const eventImgKey = (eventId, rowId, colId) => `sb_ev_${eventId}__img_${rowId}_${colId}`;
// Round 11 event thumbnail tier: grid cells show the 480px thumb,
// never the full original (fullscreen loads the original on open).
// Derived key — backup excludes it, regenerates on demand.
const eventThumbKey = (eventId, rowId, colId) => `sb_ev_${eventId}__thumb_${rowId}_${colId}`;
const isEventEntry = (e) => e && typeof e === 'object' && typeof e.id === 'string' && e.id !== '' && typeof e.name === 'string' && e.name !== '' && typeof e.index === 'string' && e.index !== '';
export const getEvents = () => {
  const raw = memCache.get('sb_events');
  return Array.isArray(raw) ? raw.filter(isEventEntry) : [];
};
export const createEvent = async (name, index) => {
  const cleanName = String(name ?? '').trim();
  const cleanIndex = String(index ?? '').trim();
  if (!cleanName) throw new Error('Event name is required.');
  if (!cleanIndex) throw new Error('Index name is required.');
  const ev = { id: `ev-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name: cleanName, index: cleanIndex, createdAt: Date.now() };
  const next = [...getEvents(), ev];
  memCache.set('sb_events', next);
  await set('sb_events', next);
  await set(eventGridKey(ev.id), defaultEventGrid());
  return ev;
};
export const renameEvent = async (id, name) => {
  const cleanName = String(name ?? '').trim();
  if (!cleanName) throw new Error('Event name is required.');
  const next = getEvents().map((e) => (e.id === id ? { ...e, name: cleanName } : e));
  memCache.set('sb_events', next);
  await set('sb_events', next);
  return next.find((e) => e.id === id) ?? null;
};
export const deleteEvent = async (id) => {
  deletedEventIds.add(id); // an in-flight save must not rewrite the grid after deletion
  // Drop any pending save first: a debounced write firing after the
  // delete would resurrect the grid, and a leftover unload-stash entry
  // would replay it back at the next launch.
  const t = eventSaveTimers.get(id);
  if (t != null) { clearTimeout(t); eventSaveTimers.delete(id); }
  // MED12 (round 8): snapshot what a failed delete must restore. The
  // dead marker used to be added before any await and never removed,
  // so one failed delete made every later saveEventGrid for this
  // event a silent no-op for the rest of the session.
  const prevRegistry = getEvents();
  const prevPending = pendingEventGrids.get(id);
  const prevSaveState = eventSaveState.get(id);
  pendingEventGrids.delete(id);
  eventSaveState.delete(id);
  clearStashEntry(PENDING_EVENT_SAVES_KEY, id);
  // Round 10: snapshot grid + pictures so a delete that fails midway
  // (registry gone, some pictures deleted) rolls back WHOLE, not
  // just the registry entry.
  let snapshot = [];
  try {
    const all0 = await keys();
    const mine = all0.filter((k) => typeof k === 'string'
      && (k === eventGridKey(id) || k.startsWith(`sb_ev_${id}__`)));
    snapshot = await Promise.all(mine.map(async (k) => [k, await get(k)]));
  } catch { snapshot = []; }
  try {
    const next = prevRegistry.filter((e) => e.id !== id);
    memCache.set('sb_events', next);
    await set('sb_events', next);
    // Let any in-flight grid write land first, then delete — otherwise
    // its set() can resolve after the del and resurrect the grid.
    await (eventSaveChains.get(id) ?? Promise.resolve()).catch(() => {});
    // Round 10 event chain holes: a structural delete or picture
    // write still in flight must land (or be dropped by the dead
    // marker) BEFORE the picture sweep, or it resurrects data after.
    await (eventStructChains.get(id) ?? Promise.resolve()).catch(() => {});
    await Promise.allSettled([...eventImgChains.entries()]
      .filter(([k]) => k.startsWith(`${id}|`)).map(([, v]) => v));
    await del(eventGridKey(id));
    const all = await keys();
    await Promise.all(all.filter((k) => typeof k === 'string' && k.startsWith(`sb_ev_${id}__`)).map((k) => del(k)));
  } catch (e) {
    // Roll back: the event is alive again, its registry entry and any
    // pending grid are restored, and later saves work. Best-effort
    // registry write-back (the registry set above may have landed
    // before a later del failed).
    deletedEventIds.delete(id);
    // Merge, don't clobber: an event created during the delete stays.
    const restoredEntry = prevRegistry.find((e) => e.id === id);
    const mergedRegistry = getEvents().some((e) => e.id === id) || !restoredEntry
      ? getEvents() : [...getEvents(), restoredEntry];
    memCache.set('sb_events', mergedRegistry);
    if (prevPending !== undefined && !pendingEventGrids.has(id)) pendingEventGrids.set(id, prevPending);
    if (prevSaveState !== undefined && !eventSaveState.has(id)) eventSaveState.set(id, prevSaveState);
    await set('sb_events', mergedRegistry).catch(() => {});
    // Restore any grid/picture rows the partial delete removed.
    await Promise.allSettled(snapshot.map(([k, v]) => (v === undefined ? del(k) : set(k, v))));
    throw e;
  }
  // The event is gone: drop its picture-chain records too, so a
  // previously failed picture write cannot fail every later export
  // (MED5 chains now retain their rejection).
  for (const cacheKey of [...eventImgChains.keys()]) {
    if (cacheKey.startsWith(`${id}|`)) eventImgChains.delete(cacheKey);
  }
  revokeEventCellImages(id);
};
export const defaultEventGrid = () => ({
  v: 1,
  cols: Array.from({ length: 7 }, (_, i) => ({ id: `c${i + 1}`, w: 180 })),
  rows: [0, 1].map((i) => ({ id: `r${i + 1}`, h: 120, cells: {} })),
});
export const getEventGrid = async (eventId) => {
  const g = await get(eventGridKey(eventId));
  if (!g || !Array.isArray(g.cols) || !Array.isArray(g.rows)) return defaultEventGrid();
  // Normalise shapes a damaged/imported grid doc can carry, so opening
  // the event never crash-loops the journal: every col/row needs an id
  // and numeric size, every row a cells object, text cells a string,
  // image ann an array. An empty cols/rows list would brick the grid
  // (no cell to right-click), so it falls back to the default shape.
  const cols = g.cols.filter((c) => c && typeof c === 'object' && c.id != null)
    .map((c) => ({ id: c.id, w: Number.isFinite(c.w) ? c.w : 180 }));
  const rows = g.rows.filter((r) => r && typeof r === 'object' && r.id != null)
    .map((r) => {
      const cells = {};
      if (r.cells && typeof r.cells === 'object') {
        for (const [colId, cell] of Object.entries(r.cells)) {
          if (!cell || typeof cell !== 'object') continue;
          if (cell.t === 'text') cells[colId] = { t: 'text', v: typeof cell.v === 'string' ? cell.v : '' };
          else if (cell.t === 'image') cells[colId] = Array.isArray(cell.ann) ? { t: 'image', ann: cell.ann } : { t: 'image' };
        }
      }
      return { id: r.id, h: Number.isFinite(r.h) ? r.h : 120, cells };
    });
  if (!cols.length || !rows.length) return defaultEventGrid();
  const { locked, ...rest } = g;
  return { ...rest, cols, rows, ...(locked ? { locked: true } : {}) };
};
/** Drop one entry from a localStorage unload stash. The stash is only
 *  a safety net for edits IndexedDB does not have yet: it is written on
 *  visibilitychange->hidden (window minimised) as well as beforeunload,
 *  and replayed over IndexedDB at the next startup. If a newer save of
 *  the same week/event lands after the stash was written and the entry
 *  is left in place, the next launch replays the STALE copy over the
 *  newer document and the later edit vanishes (reported as "when I add
 *  the tag in the chart, it is not saving — when I get back to the
 *  chart after sometime, the tag is not there": edit -> minimise writes
 *  the stash -> restore -> add tag, save lands -> close -> reopen
 *  replays the pre-tag stash). So every successful save clears its
 *  stash entry, and deleting a week/event clears it too (a leftover
 *  entry would resurrect the deleted document at the next launch). */
// Round 10 HIGH8: stash format v2 — { v: 2, entries: { key:
// { value, seq, ts } } }. The flat v1 shape is still read (seq 0).
// seq is a per-key save sequence: a save only clears a stash entry
// at or below its own seq, so an older write landing late can no
// longer clear a NEWER edit's safety net; stash writes MERGE into
// the existing entries instead of replacing them, so an unreplayed
// entry for another week/event/dataset is never dropped.
const readStashEntries = (stashKey) => {
  try {
    if (typeof localStorage === 'undefined') return {};
    const raw = localStorage.getItem(stashKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    if (parsed.v === 2 && parsed.entries && typeof parsed.entries === 'object') {
      const out = {};
      for (const [k, e] of Object.entries(parsed.entries)) {
        if (e && typeof e === 'object' && 'value' in e) {
          out[k] = { value: e.value, seq: Number.isFinite(e.seq) ? e.seq : 0, ts: e.ts ?? 0 };
        }
      }
      return out;
    }
    // Legacy flat shape: key -> value directly.
    const out = {};
    for (const [k, v] of Object.entries(parsed)) out[k] = { value: v, seq: 0, ts: 0 };
    return out;
  } catch { return {}; }
};
const writeStashEntries = (stashKey, entries) => {
  try {
    if (typeof localStorage === 'undefined') return;
    if (Object.keys(entries).length === 0) localStorage.removeItem(stashKey);
    else localStorage.setItem(stashKey, JSON.stringify({ v: 2, entries }));
  } catch (e) {
    console.warn('unload stash write failed (localStorage quota?):', e);
  }
};
const mergeStashEntries = (stashKey, updates) => {
  const entries = readStashEntries(stashKey);
  for (const [k, e] of Object.entries(updates)) {
    if (!entries[k] || e.seq >= entries[k].seq) entries[k] = e;
  }
  writeStashEntries(stashKey, entries);
};
const clearStashEntry = (stashKey, entryKey, seq = Infinity) => {
  try {
    const entries = readStashEntries(stashKey);
    if (!(entryKey in entries)) return;
    if (entries[entryKey].seq > seq) return; // newer edit's net: keep
    delete entries[entryKey];
    writeStashEntries(stashKey, entries);
  } catch { /* best effort — the IndexedDB write already landed */ }
};
const deletedEventIds = new Set(); // in-flight saves must not resurrect a deleted event's grid
const eventSaveChains = new Map(); // eventId -> promise chain serialising grid writes
const eventSaveSeqs = new Map(); // eventId -> latest save sequence (stash versioning)
const nextEventSeq = (eventId) => {
  const seq = (eventSaveSeqs.get(eventId) ?? 0) + 1;
  eventSaveSeqs.set(eventId, seq);
  return seq;
};
export const saveEventGrid = (eventId, grid, seq = nextEventSeq(eventId)) => {
  if (deletedEventIds.has(eventId) || globalWipe) return Promise.resolve();
  // Serialise writes per event (the week-doc discipline): overlapping
  // saves used to rely on IndexedDB transaction creation order to land
  // newest-last, which idb-keyval's async store acquisition does not
  // guarantee — a reorder reverted the grid with nothing left to retry.
  const prev = eventSaveChains.get(eventId) ?? Promise.resolve();
  const run = prev.then(() => writeEventGrid(eventId, grid, seq));
  eventSaveChains.set(eventId, run.catch(() => {}));
  return run;
};
const writeEventGrid = async (eventId, grid, seq = 0) => {
  // Stability round 4: re-check at write time — a save queued on the
  // chain before the event was deleted must not resurrect its grid
  // (saveEventGrid only checked at call time).
  if (deletedEventIds.has(eventId) || globalWipe) return;
  // Record the latest grid first: if this write is still in flight (or
  // fails) when the page unloads, the unload stash below still has it.
  // Only a newer-or-equal seq may replace the pending record.
  const curPending = pendingEventGrids.get(eventId);
  if (!curPending || seq >= curPending.seq) pendingEventGrids.set(eventId, { grid, seq });
  const t = eventSaveTimers.get(eventId);
  if (t != null) { clearTimeout(t); eventSaveTimers.delete(eventId); }
  // L5: a failed grid save used to vanish silently (fire-and-forget,
  // no catch) — the cell showed the new content but it never persisted.
  // Record failures and notify listeners, the way week-doc saves do
  // (scan fix #3); a later successful save clears the failure.
  try {
    await set(eventGridKey(eventId), grid);
    // IndexedDB now holds a grid at least as new as any stashed copy —
    // the stash entry is stale and must not replay over this save.
    clearStashEntry(PENDING_EVENT_SAVES_KEY, eventId, seq);
    // A newer grid may have been recorded while this write was in flight;
    // only clear the entry this write actually persisted.
    if (pendingEventGrids.get(eventId)?.seq === seq) pendingEventGrids.delete(eventId);
    const st = eventSaveState.get(eventId);
    if (st?.failed) { st.failed = false; notifyEventSaveStatus(); }
  } catch (e) {
    console.warn('event grid save failed:', e);
    let st = eventSaveState.get(eventId);
    if (!st) { st = { failed: false }; eventSaveState.set(eventId, st); }
    if (!st.failed) { st.failed = true; notifyEventSaveStatus(); }
  }
};
const eventSaveState = new Map(); // eventId -> { failed: bool }
const eventSaveStatusListeners = new Set();
const notifyEventSaveStatus = () => {
  const failed = [...eventSaveState.entries()].filter(([, st]) => st.failed).map(([id]) => id);
  for (const fn of eventSaveStatusListeners) {
    try { fn(failed); } catch { /* a listener must not break the save path */ }
  }
};
/** Subscribe to event-grid save failures; fn receives the failed event ids (empty = recovered). Returns an unsubscribe. */
export const onEventSaveStatus = (fn) => {
  eventSaveStatusListeners.add(fn);
  return () => { eventSaveStatusListeners.delete(fn); };
};
export const getFailedEventSaves = () => [...eventSaveState.entries()].filter(([, st]) => st.failed).map(([id]) => id);
/* ─── Event grid saves (M2) ───
 * Text edits in an event cell used to live only in EventGrid's local
 * state until blur/Enter/Escape, and saveEventGrid was fire-and-forget
 * with no unload protection — closing the window mid-edit lost the
 * text silently. This mirrors the week-doc save discipline (perf 3):
 * text edits debounce-save while typing, and the latest grid of every
 * event with a pending write is stashed to localStorage (synchronous)
 * on beforeunload / visibilitychange and replayed into IndexedDB on
 * the next initStorage. */
const EVENT_SAVE_DEBOUNCE_MS = 500;
const eventSaveTimers = new Map(); // eventId -> timeout id
const pendingEventGrids = new Map(); // eventId -> latest grid awaiting write
/** Debounced event-grid save for text typing: writes once, 500ms after the last keystroke. */
export const scheduleEventGridSave = (eventId, grid) => {
  // Round 10: scheduling after delete/wipe used to resurrect the grid
  // 500ms later (only saveEventGrid checked the dead marker).
  if (deletedEventIds.has(eventId) || globalWipe) return;
  const seq = nextEventSeq(eventId);
  pendingEventGrids.set(eventId, { grid, seq });
  const prev = eventSaveTimers.get(eventId);
  if (prev != null) clearTimeout(prev);
  eventSaveTimers.set(eventId, setTimeout(() => {
    eventSaveTimers.delete(eventId);
    // Write the LATEST pending grid, not the one captured when the
    // timer was armed — a newer edit may have superseded it.
    const pending = pendingEventGrids.get(eventId);
    saveEventGrid(eventId, pending?.grid ?? grid, pending?.seq ?? seq).catch(() => {});
  }, EVENT_SAVE_DEBOUNCE_MS));
};
/** Await every pending event-grid save (export must include the latest edit). */
export const flushPendingEventGrids = async () => {
  const pending = [...pendingEventGrids.entries()];
  await Promise.all(pending.map(([id, p]) => saveEventGrid(id, p.grid, p.seq)));
};
const PENDING_EVENT_SAVES_KEY = 'sb_pending_event_saves';
const stashPendingEventGridsSync = () => {
  if (pendingEventGrids.size === 0) return; // merge: never drop unreplayed entries
  const updates = {};
  for (const [id, p] of pendingEventGrids) {
    if (deletedEventIds.has(id)) continue;
    updates[id] = { value: p.grid, seq: p.seq, ts: Date.now() };
  }
  if (Object.keys(updates).length) mergeStashEntries(PENDING_EVENT_SAVES_KEY, updates);
};
const flushPendingEventGridsSync = () => {
  stashPendingEventGridsSync();
  // Round 10: route through the per-event chain — the old direct
  // set() bypassed it and could land AFTER a newer chained write,
  // reverting the grid. The chain step starts synchronously enough
  // for unload, and the stash above is the real safety net.
  for (const [id, p] of pendingEventGrids) {
    saveEventGrid(id, p.grid, p.seq).catch(() => {});
  }
};
/** Replay the unload stash into IndexedDB (runs in initStorage, before
 *  any grid is read). Entries are validated (round 10 HIGH8): a
 *  corrupt stash must not write arbitrary keys or resurrect a deleted
 *  event — only registered events with a well-shaped grid replay. */
const replayPendingEventGrids = async (registeredIds = null) => {
  try {
    const entries = readStashEntries(PENDING_EVENT_SAVES_KEY);
    if (Object.keys(entries).length === 0) return;
    for (const [id, e] of Object.entries(entries)) {
      const grid = e.value;
      if (registeredIds && !registeredIds.has(id)) continue;
      if (grid && Array.isArray(grid.cols) && Array.isArray(grid.rows)) {
        await set(eventGridKey(id), grid);
      }
    }
    writeStashEntries(PENDING_EVENT_SAVES_KEY, {});
  } catch (e) {
    console.warn('pending event-save replay failed:', e);
  }
};
let eventSaveFlushRegistered = false;
const setupEventSaveFlush = () => {
  if (eventSaveFlushRegistered || typeof window === 'undefined' || typeof document === 'undefined') return;
  eventSaveFlushRegistered = true;
  window.addEventListener('beforeunload', flushPendingEventGridsSync);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPendingEventGridsSync();
  });
};
const eventImgUrlCache = new Map(); // `${eventId}|${rowId}|${colId}` -> blob: URL
/** Revoke every cached picture URL of one event and drop the entries.
 *  EventGrid calls this on unmount so reopening the event re-reads the
 *  Blobs instead of reusing a revoked URL (L4); deleteEvent uses it too. */
export const revokeEventCellImages = (eventId) => {
  for (const [cacheKey, url] of eventImgUrlCache) {
    if (cacheKey.startsWith(`${eventId}|`)) {
      try { URL.revokeObjectURL(url); } catch { /* already revoked */ }
      eventImgUrlCache.delete(cacheKey);
    }
  }
};
let saveGeneration = 0; // bumped on wipe/import: queued writes from before must not land after
const eventImgChains = new Map(); // cacheKey -> chain serialising picture set/delete
const chainEventImg = (cacheKey, fn) => {
  const gen = saveGeneration;
  const prev = eventImgChains.get(cacheKey) ?? Promise.resolve();
  // MED5 (round 8): the stored chain must RETAIN its rejection —
  // exportDatabase allSettled()s these chains to detect a failed
  // picture write, but storing run.catch(()=>{}) made that check
  // dead code (always fulfilled). The next write still chains off a
  // caught view so one failure does not block later writes, and a
  // detached catch keeps an ignored return value from surfacing as
  // an unhandled rejection while allSettled still sees the failure.
  const run = prev.catch(() => {}).then(() => (gen === saveGeneration ? fn() : undefined));
  run.catch(() => {});
  eventImgChains.set(cacheKey, run);
  return run;
};
const normalizeImageBlob = (blob) =>
  (blob && (!blob.type || !blob.type.startsWith('image/')) ? new Blob([blob], { type: 'image/png' }) : blob);
// Round 9 HIGH1: decode-validate INSIDE the storage entry points, so
// no caller can forget (the grid drop/paste path did, and a corrupt
// file overwrote the existing chart + cleared its marks). Throws
// before anything is mutated; callers' failure alerts fire.
// jsdom cannot decode blob URLs, so unit tests skip the pixel check
// (the browser specs cover it with real files).
const assertDecodableImage = async (blob) => {
  if (typeof window !== 'undefined' && window.navigator?.userAgent?.includes('jsdom')) return;
  if (!(await validateDecodableImage(blob).catch(() => false))) {
    throw new Error('That file is not a readable image, so nothing was changed.');
  }
};
export const setEventCellImage = (eventId, rowId, colId, rawFile) => chainEventImg(`${eventId}|${rowId}|${colId}`, async () => {
  if (deletedEventIds.has(eventId) || globalWipe) return null;
  const file = normalizeImageBlob(await canonicaliseStoredImage(rawFile) ?? rawFile);
  // L6: same as setStoredImg — a 0-byte file is not a picture.
  if (file instanceof Blob && file.size === 0) throw new Error('Empty image file: the file has no data.');
  await assertDecodableImage(file);
  const key = eventImgKey(eventId, rowId, colId);
  await set(key, file);
  const cacheKey = `${eventId}|${rowId}|${colId}`;
  eventImgLoadInflight.delete(cacheKey); // supersede any in-flight load of the old picture
  // Round 11 thumb tier: derive + persist the grid thumbnail; the
  // cached URL is the THUMB. Original stays untouched in IDB.
  const thumb = await createThumbnail(file).catch(() => null);
  const thumbOk = thumb instanceof Blob && thumb !== file;
  if (thumbOk) await set(eventThumbKey(eventId, rowId, colId), thumb).catch(() => {});
  else await del(eventThumbKey(eventId, rowId, colId)).catch(() => {});
  const prev = eventImgUrlCache.get(cacheKey);
  if (prev) revokeBlobUrl(prev);
  const url = URL.createObjectURL(thumbOk ? thumb : file);
  eventImgUrlCache.set(cacheKey, url);
  return url;
});
const eventImgLoadInflight = new Map(); // cacheKey -> promise (dedupe concurrent loads)
export const getEventCellImage = (eventId, rowId, colId) => {
  const cacheKey = `${eventId}|${rowId}|${colId}`;
  if (eventImgUrlCache.has(cacheKey)) return Promise.resolve(eventImgUrlCache.get(cacheKey));
  // The grid identity changes per keystroke, so the load effect can
  // ask twice while a read is in flight; without dedupe two object
  // URLs were created and one leaked, never revoked.
  if (eventImgLoadInflight.has(cacheKey)) return eventImgLoadInflight.get(cacheKey);
  const load = (async () => {
    try {
      // Round 11: grid = thumbnail tier. Backfill from the original
      // once and persist; never hand the grid the full-res URL.
      let blob = await canonicaliseStoredImage(await get(eventThumbKey(eventId, rowId, colId)).catch(() => null));
      if (!blob) {
        const original = await canonicaliseStoredImage(await get(eventImgKey(eventId, rowId, colId)));
        if (!original || deletedEventIds.has(eventId)) return null;
        const thumb = await createThumbnail(original).catch(() => null);
        if (thumb instanceof Blob && thumb !== original) {
          blob = thumb;
          set(eventThumbKey(eventId, rowId, colId), thumb).catch(() => {});
        } else {
          blob = original; // derivation unavailable (tiny/legacy): only copy there is
        }
      }
      if (deletedEventIds.has(eventId)) return null;
      const url = URL.createObjectURL(blob);
      // Deleted/replaced while loading: the newer cache state wins.
      if (eventImgLoadInflight.get(cacheKey) !== load) {
        revokeBlobUrl(url);
        return eventImgUrlCache.get(cacheKey) ?? null;
      }
      eventImgUrlCache.set(cacheKey, url);
      return url;
    } finally {
      eventImgLoadInflight.delete(cacheKey);
    }
  })();
  eventImgLoadInflight.set(cacheKey, load);
  return load;
};
export const getEventCellBlob = async (eventId, rowId, colId) => get(eventImgKey(eventId, rowId, colId));
/** Full-original object URL for the fullscreen lightbox/download.
 *  Caller owns the URL and must revoke it on close. */
export const getEventCellOriginalUrl = async (eventId, rowId, colId) => {
  const blob = await canonicaliseStoredImage(await get(eventImgKey(eventId, rowId, colId)).catch(() => null));
  return blob instanceof Blob ? URL.createObjectURL(blob) : null;
};

/** Delete one picture from a cell: drop its Blob and revoke its cached
 *  URL. The grid document itself is untouched — the caller removes the
 *  cell entry ({ t: 'image' }) via saveEventGrid. */
export const deleteEventCellImage = (eventId, rowId, colId) => chainEventImg(`${eventId}|${rowId}|${colId}`, async () => {
  const cacheKey = `${eventId}|${rowId}|${colId}`;
  eventImgLoadInflight.delete(cacheKey); // an in-flight load must not re-cache the deleted picture
  const prev = eventImgUrlCache.get(cacheKey);
  if (prev) {
    try { URL.revokeObjectURL(prev); } catch { /* already revoked */ }
    eventImgUrlCache.delete(cacheKey);
  }
  await del(eventImgKey(eventId, rowId, colId));
  await del(eventThumbKey(eventId, rowId, colId)).catch(() => {});
});

/** Delete a whole column from an event grid: the column and every cell
 *  in it go, including their picture Blobs. Takes the current grid
 *  (like addColumn does) so a just-typed, not-yet-flushed edit is not
 *  lost to a stale re-read; saves the usual way, which also cancels
 *  any pending debounced save. Never deletes the last column. */
// Structural deletes (column/row) are serialised per event: two rapid
// deletes used to both read the same grid, delete their picture Blobs,
// and only then discover the last-column/row guard — leaving a live
// column whose pictures were already gone.
const eventStructChains = new Map(); // eventId -> chain
const eventStructLast = new Map(); // eventId -> { input, output } of the last structural delete
// The caller's grid ref only updates when a delete returns, so a
// second delete started in between hands back the SAME pre-delete
// grid object. Recognise it and continue from the first delete's
// result instead of deleting against a stale grid (which could take
// the last remaining column/row and its pictures).
const structBaseGrid = (eventId, raw) => {
  const last = eventStructLast.get(eventId);
  return last && raw === last.input ? last.output : raw;
};
const chainEventStruct = (eventId, fn) => {
  const prev = eventStructChains.get(eventId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  eventStructChains.set(eventId, run.catch(() => {}));
  return run;
};

/** Delete a whole column from an event grid: the column and every cell
 *  in it go, including their picture Blobs. Takes the current grid
 *  (like addColumn does) so a just-typed, not-yet-flushed edit is not
 *  lost to a stale re-read. The grid WITHOUT the column is saved
 *  FIRST and the picture Blobs deleted only after that save lands:
 *  if the save fails, the column and its pictures both survive (the
 *  old order deleted the Blobs first, so a failed grid save left a
 *  column referencing pictures that no longer existed). A Blob
 *  delete that fails after the grid saved leaves only an orphan
 *  Blob, never a dangling reference. Never deletes the last column. */
export const deleteEventColumn = (eventId, getGrid, colId) => chainEventStruct(eventId, async () => {
  const rawGrid = getGrid();
  const grid = structBaseGrid(eventId, rawGrid);
  if (!grid || grid.cols.length <= 1 || !grid.cols.some((c) => c.id === colId)) return grid;
  const removed = [];
  for (const row of grid.rows) {
    if (row.cells[colId]?.t === 'image') removed.push([row.id, colId]);
  }
  const strip = (g) => ({
    ...g,
    cols: g.cols.filter((c) => c.id !== colId),
    rows: g.rows.map((row) => {
      if (!(colId in row.cells)) return row;
      const cells = { ...row.cells };
      delete cells[colId];
      return { ...row, cells };
    }),
  });
  const next = strip(grid);
  await saveEventGrid(eventId, next);
  if (getFailedEventSaves().includes(eventId)) { eventStructLast.set(eventId, { input: rawGrid, output: grid }); return grid; } // grid not persisted: column/row and pictures stay, delete can be retried
  await Promise.allSettled(removed.map(([r, c]) => deleteEventCellImage(eventId, r, c)));
  // Edits made while the Blobs deleted live in the latest grid; apply
  // the removal to that and save it, so a debounced save of the
  // pre-delete grid cannot resurrect the column afterwards.
  const freshRaw = getGrid();
  const fresh = freshRaw === rawGrid ? grid : freshRaw;
  const final = fresh && fresh !== grid ? strip(fresh) : next;
  if (final !== next) await saveEventGrid(eventId, final);
  eventStructLast.set(eventId, { input: rawGrid, output: final });
  return final;
});

/** Delete a whole row from an event grid: the row and its picture
 *  Blobs go. Same grid-first shape as deleteEventColumn; never
 *  deletes the last row. */
export const deleteEventRow = (eventId, getGrid, rowId) => chainEventStruct(eventId, async () => {
  const rawGrid = getGrid();
  const grid = structBaseGrid(eventId, rawGrid);
  if (!grid || grid.rows.length <= 1 || !grid.rows.some((r) => r.id === rowId)) return grid;
  const row = grid.rows.find((r) => r.id === rowId);
  const removed = [];
  if (row) {
    for (const [colId, cell] of Object.entries(row.cells)) {
      if (cell?.t === 'image') removed.push([rowId, colId]);
    }
  }
  const strip = (g) => ({ ...g, rows: g.rows.filter((r) => r.id !== rowId) });
  const next = strip(grid);
  await saveEventGrid(eventId, next);
  if (getFailedEventSaves().includes(eventId)) { eventStructLast.set(eventId, { input: rawGrid, output: grid }); return grid; } // grid not persisted: column/row and pictures stay, delete can be retried
  await Promise.allSettled(removed.map(([r, c]) => deleteEventCellImage(eventId, r, c)));
  const freshRaw = getGrid();
  const fresh = freshRaw === rawGrid ? grid : freshRaw;
  const final = fresh && fresh !== grid ? strip(fresh) : next;
  if (final !== next) await saveEventGrid(eventId, final);
  eventStructLast.set(eventId, { input: rawGrid, output: final });
  return final;
});

/* ─── Cell chart images (Two-Tier Engine: Full-Res + Ultra-Fast Thumbnail) ─── */
const imgKey = (weekId, dayName) => `${dsPrefix()}img_${weekId}_${dayName}`;
const thumbKey = (weekId, dayName) => `${dsPrefix()}thumb_${weekId}_${dayName}`;
const medKey = (weekId, dayName) => `${dsPrefix()}med_${weekId}_${dayName}`;
const metaKey = (weekId, dayName) => `${dsPrefix()}meta_${weekId}_${dayName}`;
const remKey = (weekId) => `${dsPrefix()}rem_${weekId}`;
const wlblKey = (weekId) => `${dsPrefix()}wlbl_${weekId}`;
const notesKey = (weekId, dayName) => `${dsPrefix()}notes_${weekId}_${dayName}`;
const tagsKey = (weekId, dayName) => `${dsPrefix()}tags_${weekId}_${dayName}`;
const dateKey = (weekId, dayName) => `${dsPrefix()}date_${weekId}_${dayName}`;
const extraWeeksKey = () => `${dsPrefix()}extra_weeks`;
export const MEDIUM_MAX_DIM = 1600;
export const THUMB_MAX_DIM = 480;

/* ─── Per-week metadata documents (perf step 4) ───
 * Startup used to read every small metadata entry one by one (a
 * separate IndexedDB request for each week label, each week's remarks,
 * each day's notes, tags, image meta and trade date — hundreds of
 * requests, batched 8 at a time). Now one dataset-week's small metadata
 * lives in ONE document under a single key:
 *   sb_ds_<id>__wk_<weekId> = { v: 1, label?, remarks?,
 *     days: { Monday: { notes?, tags?, meta?, date?, rules? }, … } }
 * Images (img_/thumb_/med_) stay per-key Blobs, annotations (ann_) stay
 * per-key arrays, and extra_weeks stays its own key — this only covers
 * the small text metadata that used to be hundreds of keys.
 *
 * The UI never sees the documents: on load each document is fanned out
 * into the SAME memCache entries the old keys used (wlbl_/rem_/notes_/
 * tags_/meta_/date_), so every getter below is unchanged and no screen
 * changes. Writers update memCache synchronously (as before) and enqueue
 * a document save; the save re-reads memCache when it runs, so a later
 * edit can never be lost behind an earlier queued write.
 */
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
const wkKey = (weekId) => `${dsPrefix()}wk_${weekId}`;
// Round 9: unknown week-doc fields are preserved verbatim across a
// save. buildWeekDoc used to rebuild the document from known fields
// only, so the NEXT new per-day field (or a Saturday day, or a newer
// app version's data restored into this build) was silently dropped
// on the first edit. Extras are keyed dataset|week so a same-named
// week in another dataset can never inherit them.
const weekDocExtras = new Map(); // `${datasetId}|${weekId}` -> { top, days }
const KNOWN_DOC_FIELDS = new Set(['v', 'label', 'remarks', 'days']);
const KNOWN_DAY_FIELDS = new Set(['notes', 'tags', 'meta', 'date', 'rules']);
const captureWeekDocExtras = (weekId, doc) => {
  const top = {};
  for (const [k, v] of Object.entries(doc)) if (!KNOWN_DOC_FIELDS.has(k)) top[k] = v;
  if (doc.v != null && doc.v !== 1) top.v = doc.v;
  const days = {};
  const rawDays = doc.days && typeof doc.days === 'object' ? doc.days : {};
  for (const [day, d] of Object.entries(rawDays)) {
    if (!d || typeof d !== 'object') { days[day] = d; continue; }
    if (!DAYS.includes(day)) { days[day] = d; continue; } // Saturday etc: whole day verbatim
    const extra = {};
    for (const [k, v] of Object.entries(d)) if (!KNOWN_DAY_FIELDS.has(k)) extra[k] = v;
    if (Object.keys(extra).length > 0) days[day] = extra;
  }
  const key = `${currentDatasetId}|${weekId}`;
  if (Object.keys(top).length > 0 || Object.keys(days).length > 0) weekDocExtras.set(key, { top, days });
  else weekDocExtras.delete(key);
};

/** Fan a loaded week document out into the per-key memCache entries. */
const fanOutWeekDoc = (weekId, doc) => {
  if (!doc || typeof doc !== 'object') return;
  captureWeekDocExtras(weekId, doc);
  if (doc.label != null && (typeof doc.label === 'object' || typeof doc.label === 'string')) memCache.set(wlblKey(weekId), doc.label);
  if (typeof doc.remarks === 'string') memCache.set(remKey(weekId), doc.remarks);
  const days = doc.days && typeof doc.days === 'object' ? doc.days : {};
  for (const [day, d] of Object.entries(days)) {
    if (!d || typeof d !== 'object') continue;
    // Shape guards: a damaged/imported doc must not fan out values the
    // getters/renderers then crash on (tags as a string broke search).
    if (typeof d.notes === 'string') memCache.set(notesKey(weekId, day), d.notes);
    if (Array.isArray(d.tags)) memCache.set(tagsKey(weekId, day), d.tags.filter((x) => typeof x === 'string'));
    if (d.meta && typeof d.meta === 'object') memCache.set(metaKey(weekId, day), d.meta);
    if (typeof d.date === 'string') memCache.set(dateKey(weekId, day), d.date);
    if (d.rules && typeof d.rules === 'object' && !Array.isArray(d.rules)) memCache.set(rulesKey(weekId, day), d.rules);
  }
};

/** Build a week's document from the current memCache entries.
 *  Returns null when the week holds no metadata (no document stored). */
const buildWeekDoc = (weekId, datasetId = currentDatasetId) => {
  const extras = weekDocExtras.get(`${datasetId}|${weekId}`);
  const doc = { ...(extras?.top ?? {}), v: extras?.top?.v ?? 1 };
  const label = memCache.get(wlblKey(weekId));
  if (label != null) doc.label = label;
  const remarks = memCache.get(remKey(weekId));
  if (remarks != null) doc.remarks = remarks;
  const days = {};
  for (const day of DAYS) {
    const d = {};
    const notes = memCache.get(notesKey(weekId, day));
    if (notes != null) d.notes = notes;
    const tags = memCache.get(tagsKey(weekId, day));
    if (tags != null) d.tags = tags;
    const meta = memCache.get(metaKey(weekId, day));
    if (meta != null) d.meta = meta;
    const date = memCache.get(dateKey(weekId, day));
    if (date != null) d.date = date;
    const rules = memCache.get(rulesKey(weekId, day));
    if (rules != null) d.rules = rules;
    const merged = { ...(extras?.days?.[day] ?? {}), ...d };
    if (Object.keys(merged).length > 0) days[day] = merged;
  }
  // Unknown days (Saturday, future day kinds) ride along verbatim.
  for (const [day, d] of Object.entries(extras?.days ?? {})) {
    if (!DAYS.includes(day) && days[day] == null) days[day] = d;
  }
  if (Object.keys(days).length > 0) doc.days = days;
  const hasExtras = extras && (Object.keys(extras.top).length > 0 || Object.keys(extras.days).length > 0);
  if (doc.label == null && doc.remarks == null && !doc.days && !hasExtras) return null;
  return doc;
};

// Per-week save chains, trailing-debounced (perf 3): notes and
// remarks used to write the whole week document once per keystroke
// (20 keystrokes → 20 IndexedDB puts of the same document). Now every
// edit only (re)starts a 500ms timer; the write runs once, 500ms
// after the last edit, and re-reads memCache when it runs, so
// overlapping edits can never overwrite each other (the classic
// read-modify-write lost update). A failed write must not break the
// chain for later saves.
// The debounce is safe because every exit is flushed: the detail
// page and the remarks modal flush on close, switch / export /
// import / wipe flush before they act, and a page unload flushes
// synchronously (below) — so a fast reload or navigation cannot lose
// the last keystrokes.
const WEEK_SAVE_DEBOUNCE_MS = 500;
// Round 10 HIGH4: save state is keyed dataset|week and the document
// SNAPSHOT is captured at schedule time. The old weekId-only state
// re-read memCache when the timer fired — after a dataset switch
// that cache holds the NEW dataset, so the timer wrote (or deleted!)
// the new dataset's same-named week document.
const weekSaveKey = (weekId, datasetId = currentDatasetId) => `${datasetId}|${weekId}`;
const weekSaveState = new Map(); // dataset|week -> { queued, chain, inflight, failed, snapshot, seq, datasetId, weekId }
const weekSaveTimers = new Map(); // dataset|week -> timeout id
const weekSaveDead = new Set(); // dataset|week deleted while a save was queued
const weekSaveStatusListeners = new Set();
const notifyWeekSaveStatus = () => {
  const failed = getFailedWeekSaves();
  for (const fn of weekSaveStatusListeners) {
    try { fn(failed); } catch { /* a listener must not break the save path */ }
  }
};
/** Subscribe to week-doc save failures; fn receives the failed week ids (empty = recovered). Returns an unsubscribe. */
export const onWeekSaveStatus = (fn) => {
  weekSaveStatusListeners.add(fn);
  return () => { weekSaveStatusListeners.delete(fn); };
};
export const getFailedWeekSaves = () => [...weekSaveState.values()].filter((st) => st.failed).map((st) => st.weekId);
const writeWeekDocSnapshot = async (st) => {
  if (weekSaveDead.has(weekSaveKey(st.weekId, st.datasetId))) return;
  const key = `${dsPrefix(st.datasetId)}wk_${st.weekId}`;
  if (st.snapshot) await set(key, st.snapshot);
  else await del(key);
};
/** Queue the write for one week now (timer fired, or an explicit flush). */
const firePendingSave = (key) => {
  const t = weekSaveTimers.get(key);
  if (t != null) { clearTimeout(t); weekSaveTimers.delete(key); }
  if (weekSaveDead.has(key)) return;
  const st = weekSaveState.get(key);
  if (!st || st.queued) return; // one already queued — it writes the latest snapshot
  st.queued = true;
  st.chain = st.chain.then(async () => {
    st.queued = false;
    st.inflight = true;
    const seq = st.seq;
    try {
      await writeWeekDocSnapshot(st);
      // Only clear a stash entry at or below the seq just persisted:
      // a newer edit's safety net must survive an older write.
      clearStashEntry(PENDING_WEEK_SAVES_KEY, `${dsPrefix(st.datasetId)}wk_${st.weekId}`, seq);
      if (st.failed && st.seq === seq) { st.failed = false; notifyWeekSaveStatus(); }
    } catch (e) {
      console.warn('week-doc save failed:', e);
      if (!st.failed) { st.failed = true; notifyWeekSaveStatus(); }
    } finally {
      st.inflight = false;
    }
  });
};
const scheduleWeekSave = (weekId) => {
  const datasetId = currentDatasetId;
  const key = weekSaveKey(weekId, datasetId);
  if (weekSaveDead.has(key) || datasetWiping(datasetId)) return;
  bumpSearchDataVersion(); // searchable text may have changed (round-2 improvement 2)
  let st = weekSaveState.get(key);
  if (!st) {
    st = { queued: false, chain: Promise.resolve(), inflight: false, failed: false, snapshot: null, seq: 0, datasetId, weekId };
    weekSaveState.set(key, st);
  }
  // Capture the document NOW, under this dataset — the timer may
  // fire after a switch, when memCache belongs to another dataset.
  st.snapshot = buildWeekDoc(weekId, datasetId);
  st.seq++;
  const prev = weekSaveTimers.get(key);
  if (prev != null) clearTimeout(prev);
  weekSaveTimers.set(key, setTimeout(() => firePendingSave(key), WEEK_SAVE_DEBOUNCE_MS));
};
/** Await any pending document save for one week (fires a pending debounce first). */
export const flushWeekDoc = async (weekId) => {
  const key = weekSaveKey(weekId);
  const st0 = weekSaveState.get(key);
  if (weekSaveTimers.has(key) || st0?.failed) firePendingSave(key);
  const st = weekSaveState.get(key);
  if (st) await st.chain;
};
/** Await every pending document save (export, wipe, switch, import, scans). */
export const flushAllWeekDocs = async () => {
  for (const key of new Set([...weekSaveState.keys(), ...weekSaveTimers.keys()])) {
    const st = weekSaveState.get(key);
    if (weekSaveTimers.has(key) || st?.failed) firePendingSave(key);
  }
  await Promise.all([...weekSaveState.values()].map((st) => st.chain));
};
const PENDING_WEEK_SAVES_KEY = 'sb_pending_week_saves';
const stashPendingWeekSavesSync = () => {
  const updates = {};
  for (const [key, st] of weekSaveState) {
    if (!weekSaveTimers.has(key) && !st.queued && !st.inflight && !st.failed) continue;
    if (weekSaveDead.has(key)) continue;
    updates[`${dsPrefix(st.datasetId)}wk_${st.weekId}`] = { value: st.snapshot, seq: st.seq, ts: Date.now() };
  }
  // Merge, never replace (round 10 HIGH8): unreplayed entries for
  // other weeks/datasets survive; saved entries were already cleared
  // per-seq by their writes.
  if (Object.keys(updates).length) mergeStashEntries(PENDING_WEEK_SAVES_KEY, updates);
};
/** Replay the unload stash into IndexedDB. Validated (round 10
 *  HIGH8): only well-formed wk_ keys of REGISTERED datasets with a
 *  document-shaped value (or null = delete) replay — a corrupt stash
 *  can no longer delete sb_datasets or resurrect a deleted dataset. */
const replayPendingWeekSaves = async (registeredIds = null) => {
  try {
    const entries = readStashEntries(PENDING_WEEK_SAVES_KEY);
    if (Object.keys(entries).length === 0) return;
    for (const [key, e] of Object.entries(entries)) {
      const m = typeof key === 'string' && key.match(/^sb_ds_(.+)__wk_(.+)$/);
      if (!m) continue;
      if (registeredIds && !registeredIds.has(m[1])) continue;
      const doc = e.value;
      if (doc === null) await del(key);
      else if (doc && typeof doc === 'object' && !Array.isArray(doc)
        && (doc.days == null || (typeof doc.days === 'object' && !Array.isArray(doc.days)))) {
        await set(key, doc);
      }
    }
    writeStashEntries(PENDING_WEEK_SAVES_KEY, {});
  } catch (e) {
    console.warn('pending week-save replay failed:', e);
  }
};
const flushPendingWeekSavesSync = () => {
  stashPendingWeekSavesSync();
  for (const key of [...weekSaveTimers.keys()]) {
    const t = weekSaveTimers.get(key);
    if (t != null) { clearTimeout(t); weekSaveTimers.delete(key); }
    if (weekSaveDead.has(key)) continue;
    const st = weekSaveState.get(key);
    if (!st) continue;
    st.inflight = true;
    const seq = st.seq;
    const run = writeWeekDocSnapshot(st).then(() => {
      clearStashEntry(PENDING_WEEK_SAVES_KEY, `${dsPrefix(st.datasetId)}wk_${st.weekId}`, seq);
      if (st.failed && st.seq === seq) { st.failed = false; notifyWeekSaveStatus(); }
    }).catch((e) => {
      if (!st.failed) { st.failed = true; notifyWeekSaveStatus(); }
      console.warn('week-doc save failed:', e);
    }).finally(() => { st.inflight = false; });
    st.chain = st.chain.then(() => run);
  }
};
let weekSaveFlushRegistered = false;
const setupWeekSaveFlush = () => {
  if (weekSaveFlushRegistered || typeof window === 'undefined' || typeof document === 'undefined') return;
  weekSaveFlushRegistered = true;
  window.addEventListener('beforeunload', flushPendingWeekSavesSync);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPendingWeekSavesSync();
  });
};

/** Parse an old-format per-key metadata key into { weekId, field, day }. */
const parseOldMetaKey = (key) => {
  const p = dsPrefix();
  if (!key.startsWith(p)) return null;
  const rest = key.slice(p.length);
  let m = rest.match(/^(rem|wlbl)_(.+)$/);
  if (m) return { weekId: m[2], field: m[1], day: null };
  m = rest.match(/^(notes|tags|meta|date|rules)_(.+)_(Monday|Tuesday|Wednesday|Thursday|Friday)$/);
  if (m) return { weekId: m[2], field: m[1], day: m[3] };
  return null;
};

/**
 * Migrate the current dataset's old per-key metadata into per-week
 * documents. Write-then-verify-then-delete, per week, so an interrupted
 * run (crash, closed tab) is safe to re-run: a week whose document did
 * not verify keeps its old keys, and the load phase fans those out
 * directly; a week with both a document and old keys merges with the
 * document winning. Runs lazily, for the current dataset only — other
 * datasets migrate when they are opened, and old-format backups migrate
 * on import (importDatabase re-runs initStorage).
 */
/**
 * Migrate old per-key metadata into per-week documents. Takes the key
 * list initStorage already fetched and returns the ADJUSTED list — old
 * keys that were successfully migrated (written + verified + deleted)
 * removed, the week documents written for them added — so initStorage's
 * metadata phase reads exactly the post-migration state without a
 * second full key scan (round-2 improvement 3: the migration used to
 * run its own `keys()` scan on every startup, even though migration
 * finished long ago and there is usually nothing to migrate). A week
 * whose verify fails keeps its old keys, and they stay in the returned
 * list, so the plain-keys pass still loads them.
 */
const migrateWeekDocs = async (allKeys) => {
  const p = dsPrefix();
  const oldKeys = allKeys.filter((k) => {
    if (typeof k !== 'string' || !k.startsWith(p)) return false;
    if (k.startsWith(`${p}wk_`)) return false;
    return parseOldMetaKey(k) !== null;
  });
  if (oldKeys.length === 0) return allKeys;
  const deleted = new Set();
  const added = new Set();
  const byWeek = new Map();
  for (const k of oldKeys) {
    const parsed = parseOldMetaKey(k);
    if (!parsed) continue;
    const list = byWeek.get(parsed.weekId) ?? [];
    list.push([k, parsed]);
    byWeek.set(parsed.weekId, list);
  }
  for (const [weekId, fields] of byWeek) {
    try {
      const existing = await get(wkKey(weekId));
      const hadDoc = !!(existing && typeof existing === 'object');
      const doc = hadDoc ? { ...existing } : { v: 1 };
      if (doc.days == null) doc.days = {};
      for (const [k, parsed] of fields) {
        const val = await get(k);
        if (val == null) continue;
        if (parsed.field === 'rem') { if (doc.remarks == null) doc.remarks = val; }
        else if (parsed.field === 'wlbl') { if (doc.label == null) doc.label = val; }
        else {
          const d = doc.days[parsed.day] ?? {};
          // Round 9: legacy rules_ keys were never migrated, so scores
          // cleared in the document resurrected from the stale key.
          // When a document already exists it is authoritative for
          // rules (absence = cleared): delete the legacy key without
          // merging. With no document, merge as before.
          if (!(parsed.field === 'rules' && hadDoc) && d[parsed.field] == null) d[parsed.field] = val;
          doc.days[parsed.day] = d;
        }
      }
      if (Object.keys(doc.days).length === 0) delete doc.days;
      if (doc.label == null && doc.remarks == null && !doc.days) {
        // Nothing to store, but stale legacy keys (cleared rules)
        // must still go, or they resurrect on the next load.
        if (hadDoc) {
          await runBatched(fields.map(([k]) => k), (k) => del(k), 16);
          for (const [k] of fields) deleted.add(k);
        }
        continue;
      }
      await set(wkKey(weekId), doc);
      const back = await get(wkKey(weekId));
      if (!back || JSON.stringify(back) !== JSON.stringify(doc)) {
        console.warn(`week-doc migration: verify failed for ${weekId}, keeping old keys`);
        continue;
      }
      await runBatched(fields.map(([k]) => k), (k) => del(k), 16);
      for (const [k] of fields) deleted.add(k);
      added.add(wkKey(weekId));
    } catch (e) {
      console.warn(`week-doc migration: ${weekId} failed, keeping old keys:`, e);
    }
  }
  return [...new Set([...allKeys.filter((k) => !deleted.has(k)), ...added])];
};

/**
 * Fast native thumbnail generator using 2D Canvas.
 * Resizes images to max 480px width/height and compresses to WebP/JPEG ~25KB.
 * GRID ONLY. Never feed its output to the detail page or the lightbox —
 * that is exactly how the zoom regression happened (480px thumb shown
 * full-screen). The full-res image is always kept separately under sb_img_*.
 */

/* ─── Derivative generation in a Web Worker (with main-thread fallback) ─── */
let imageWorker = null;
let workerSeq = 0;
const workerPending = new Map();

const getImageWorker = () => {
  if (imageWorker) return imageWorker;
  if (typeof Worker === 'undefined' || typeof window === 'undefined') return null;
  try {
    imageWorker = new Worker(new URL('../workers/imageWorker.js', import.meta.url), { type: 'module' });
    imageWorker.onmessage = (e) => {
      const data = e.data || {};
      const entry = workerPending.get(data.id);
      if (!entry) return;
      workerPending.delete(data.id);
      clearTimeout(entry.timer);
      if (data.error) entry.reject(new Error(data.error));
      else entry.resolve(data);
    };
    imageWorker.onerror = () => {
      // Fail every pending call so callers fall back to the main thread.
      for (const [, entry] of workerPending) { clearTimeout(entry.timer); entry.reject(new Error('worker error')); }
      workerPending.clear();
      imageWorker = null;
    };
    return imageWorker;
  } catch {
    return null;
  }
};

/** One worker round trip, returning the worker's raw reply object.
 *  Shared by the single-derivative and derive-all calls below, and by
 *  the backup-parse call (which passes a longer timeout — parsing and
 *  decoding a large backup off-thread can take well over the 10s the
 *  image calls use). `transfer` is an optional list of transferable
 *  objects (e.g. an ArrayBuffer) handed to postMessage so the bytes
 *  move to the worker zero-copy instead of being cloned. */
const callWorker = (payload, timeoutMs = 10000, transfer) => new Promise((resolve, reject) => {
  const worker = getImageWorker();
  if (!worker) { reject(new Error('no worker')); return; }
  const id = ++workerSeq;
  const timer = setTimeout(() => {
    workerPending.delete(id);
    // Scan fix #28: a hung/dead worker used to stay alive — every later
    // call was posted to the same dead worker and paid the full timeout
    // again. Discard it (the next call spawns a fresh one) and fail
    // every pending call now, so callers fall back to the main thread
    // instead of each waiting out their own timeout.
    for (const [, entry] of workerPending) { clearTimeout(entry.timer); entry.reject(new Error('worker timeout')); }
    workerPending.clear();
    try { imageWorker?.terminate(); } catch { /* already gone */ }
    imageWorker = null;
    reject(new Error('worker timeout'));
  }, timeoutMs);
  workerPending.set(id, { resolve, reject, timer });
  try {
    if (transfer) worker.postMessage({ id, ...payload }, transfer);
    else worker.postMessage({ id, ...payload });
  } catch (err) {
    workerPending.delete(id);
    clearTimeout(timer);
    reject(err);
  }
});

/* Round 11: backup parsing has its OWN worker. It used to share the
 * image worker, so a parse timeout terminated the worker and failed
 * every pending thumbnail/medium derivation (and a hung derivation
 * could kill a parse). Separate channels, separate timeouts. */
let backupWorker = null;
let backupWorkerSeq = 0;
const backupWorkerPending = new Map();
const getBackupWorker = () => {
  if (backupWorker) return backupWorker;
  if (typeof Worker === 'undefined' || typeof window === 'undefined') return null;
  try {
    backupWorker = new Worker(new URL('../workers/backupWorker.js', import.meta.url), { type: 'module' });
    backupWorker.onmessage = (e) => {
      const data = e.data || {};
      const entry = backupWorkerPending.get(data.id);
      if (!entry) return;
      backupWorkerPending.delete(data.id);
      clearTimeout(entry.timer);
      entry.resolve(data);
    };
    backupWorker.onerror = () => {
      for (const [, entry] of backupWorkerPending) { clearTimeout(entry.timer); entry.reject(new Error('backup worker error')); }
      backupWorkerPending.clear();
      backupWorker = null;
    };
    return backupWorker;
  } catch { return null; }
};
const callBackupWorker = (payload, timeoutMs = 60000, transfer) => new Promise((resolve, reject) => {
  const worker = getBackupWorker();
  if (!worker) { reject(new Error('no backup worker')); return; }
  const id = ++backupWorkerSeq;
  const timer = setTimeout(() => {
    backupWorkerPending.delete(id);
    for (const [, entry] of backupWorkerPending) { clearTimeout(entry.timer); entry.reject(new Error('backup worker timeout')); }
    backupWorkerPending.clear();
    try { backupWorker?.terminate(); } catch { /* gone */ }
    backupWorker = null;
    reject(new Error('backup worker timeout'));
  }, timeoutMs);
  backupWorkerPending.set(id, { resolve, reject, timer });
  try {
    if (transfer) worker.postMessage({ id, ...payload }, transfer);
    else worker.postMessage({ id, ...payload });
  } catch (err) {
    backupWorkerPending.delete(id);
    clearTimeout(timer);
    reject(err);
  }
});

const generateDerivativeInWorker = async (blob, maxDim, quality) => {
  const data = await callWorker({ blob, maxDim, quality });
  if (!data.blob) throw new Error('worker failed');
  return data.blob;
};

/** One worker pass, one decode: thumbnail + medium + dimensions.
 *  Returns null when the worker is unavailable or fails — the caller
 *  falls back to the old three-decode path. `blob` must be a Blob. */
const generateAllInWorker = async (blob) => {
  const data = await callWorker({ blob, deriveAll: true });
  if (!data.thumb) throw new Error('worker failed');
  // Round 11 medium reuse: medium is null when the original is
  // already ≤1600px — the original IS the medium, no re-encode.
  return { thumb: data.thumb, medium: data.medium ?? null, width: data.width, height: data.height };
};

/**
 * One decode, three outputs: 480px thumbnail, 1600px medium, and the
 * original dimensions, all from a single worker pass. Returns null when
 * the worker is unavailable or fails (jsdom tests, worker error) — the
 * caller falls back to the old path (getImageDimensions + createThumbnail
 * + createMedium, three separate decodes). Same outputs as the old path:
 * 480px WebP q0.8 thumb, 1600px WebP q0.85 medium, original dims.
 */
export const createAllDerivatives = async (blob) => {
  if (!(blob instanceof Blob)) return null;
  try {
    const { thumb, medium, width, height } = await generateAllInWorker(blob);
    if (!(thumb instanceof Blob) || (medium !== null && !(medium instanceof Blob))) return null;
    return { thumb, medium, width, height };
  } catch {
    return null;
  }
};

/** Dimensions of a Blob without decoding the whole image into the DOM. */
export const getImageDimensions = async (blob) => {
  if (!blob) return null;
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob);
      const dims = { width: bitmap.width, height: bitmap.height };
      if (typeof bitmap.close === 'function') bitmap.close();
      return dims;
    } catch { /* fall through to <img> */ }
  }
  if (typeof document === 'undefined' || typeof Image === 'undefined') return null;
  return new Promise((resolve) => {
    let objectUrl = null;
    // Bug 13: the object URL used to leak (one per call). Revoke it on
    // every exit — load, error, and the timeout (revoking twice is a
    // no-op, so a late onload/onerror after the timeout is harmless).
    const revoke = () => { if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = null; } };
    const timer = setTimeout(() => { revoke(); resolve(null); }, 1000);
    const img = new Image();
    img.onload = () => { clearTimeout(timer); revoke(); resolve({ width: img.naturalWidth, height: img.naturalHeight }); };
    img.onerror = () => { clearTimeout(timer); revoke(); resolve(null); };
    objectUrl = URL.createObjectURL(blob);
    img.src = objectUrl;
  });
};

/** Stored metadata for an uploaded chart: original dims / size / type. */
export const getImageMeta = (weekId, dayName) => memCache.get(metaKey(weekId, dayName)) ?? null;

export const formatBytes = (bytes) => {
  if (bytes == null || Number.isNaN(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

/**
 * Derivative generator (thumbnail / medium). Tries the Web Worker first so
 * decoding + downscaling never blocks the main thread / scrolling; falls
 * back to the main-thread canvas path when Workers are unavailable or fail.
 * `source` may be a Blob or a data-URL string. Returns the derived Blob,
 * or null when generation fails — a failure must never hand the original
 * back as if it were a derivative (bug 6: the thumb callers stored the
 * full-res image as the thumb because they could not tell the two
 * apart). The jsdom early return below still hands `source` back, so
 * the upload/eviction tests can exercise the thumb path.
 */
export const createDerivative = async (source, { maxDim = THUMB_MAX_DIM, quality = 0.8 } = {}) => {
  if (!source || typeof document === 'undefined') return source;
  if (typeof window !== 'undefined' && window.navigator?.userAgent?.includes('jsdom')) {
    return source;
  }
  // Worker path (Blobs only) — decoding + canvas happen off-thread.
  if (source instanceof Blob) {
    try {
      const out = await generateDerivativeInWorker(source, maxDim, quality);
      if (out && out instanceof Blob) return out;
    } catch {
      // fall through to the main-thread path below
    }
  }
  return new Promise((resolve) => {
    let settled = false;
    // Bug 13: the <img> source URL for a Blob used to leak (one per
    // derivation on this path). Revoke it when the derivation settles
    // — by then the pixels are already in the canvas/blob, so the
    // image no longer needs its URL; a late onload/onerror after the
    // 10s timer is a no-op (finish is settled-guarded).
    let objectUrl = null;
    const finish = (res) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = null; }
        resolve(res);
      }
    };
    const timer = setTimeout(() => finish(null), 10000);

    try {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        try {
          let width = img.naturalWidth || img.width;
          let height = img.naturalHeight || img.height;
          if (width > maxDim || height > maxDim) {
            if (width > height) {
              height = Math.round((height * maxDim) / width);
              width = maxDim;
            } else {
              width = Math.round((width * maxDim) / height);
              height = maxDim;
            }
          }
          if (typeof OffscreenCanvas !== 'undefined') {
            try {
              const offscreen = new OffscreenCanvas(width, height);
              const ctx = offscreen.getContext('2d');
              if (!ctx) { finish(null); return; }
              ctx.imageSmoothingEnabled = true;
              ctx.imageSmoothingQuality = 'high';
              ctx.drawImage(img, 0, 0, width, height);
              offscreen.convertToBlob({ type: 'image/webp', quality })
                .then(blob => { if (blob) finish(blob); else finish(null); })
                .catch(() => finish(null));
            } catch {
              finish(null);
            }
          } else {
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            if (!ctx) { finish(null); return; }
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(img, 0, 0, width, height);
            canvas.toBlob((blob) => {
              if (blob) finish(blob);
              else finish(null);
            }, 'image/webp', quality);
          }
        } catch {
          finish(null);
        }
      };
      img.onerror = () => finish(null);
      if (source instanceof Blob) {
        objectUrl = URL.createObjectURL(source);
        img.src = objectUrl;
      } else if (typeof source === 'string') {
        img.src = source;
      } else {
        finish(null);
      }
    } catch {
      finish(null);
    }
  });
};

/** 480px grid thumbnail — GRID ONLY, never detail / lightbox. */
export const createThumbnail = (source) => createDerivative(source, { maxDim: THUMB_MAX_DIM, quality: 0.8 });

/** 1600px detail-page image — inline detail only, never the lightbox. */
export const createMedium = (source) => createDerivative(source, { maxDim: MEDIUM_MAX_DIM, quality: 0.85 });

let initChain = Promise.resolve();
let initGeneration = 0;
export const initStorage = (onProgress) => {
  // Round 10 HIGH3: serialise inits — overlapping init/switch calls
  // interleaved registry/cache writes and the older could finish
  // last. Each run also gets a generation; thumb backfill from a
  // superseded run stops (thumbGeneration bumped at run start).
  const gen = ++initGeneration;
  const run = initChain.then(() => initStorageInner(onProgress, gen));
  initChain = run.catch(() => {});
  return run;
};
const initStorageInner = async (onProgress, gen) => {
  thumbGeneration++; // previous dataset's backfill must not write into this cache
  // Event image URLs are object URLs for Blobs read earlier. A fresh
  // load — including after a backup import, which reloads the app —
  // may hold different pictures under the same cell, so drop the cache.
  for (const url of eventImgUrlCache.values()) URL.revokeObjectURL(url);
  eventImgUrlCache.clear();
  // M1: same treatment for the cross-year thumbnail cache.
  clearGroupThumbCache();
  setupWeekSaveFlush(); // perf 3: a pending debounced save must survive a reload
  setupEventSaveFlush(); // M2: same unload protection for event grids
  setupAnnSaveFlush(); // round 10: annotation unload stash
  // Stash replay happens below, once the registries are known, so
  // entries for deleted datasets/events can be refused (HIGH8).
  // 0. Dataset registry (global keys, never namespaced). First run with
  //    datasets: index the existing database to Nifty 50 / 2026 by moving
  //    every legacy flat key (sb_img_*, sb_extra_weeks, …) under that
  //    dataset's prefix. A fresh install just creates the default dataset.
  const savedDatasets = await get('sb_datasets');
  const savedCurrent = await get('sb_current_dataset');
  if (!savedDatasets) {
    const preKeys = await keys();
    // Global keys are never namespaced under a dataset: the groups and
    // events registries and the event grids live outside every dataset.
    // (They postdate this migration; without the exclusion a reload
    // with a missing registry would move an event grid under the
    // default dataset's prefix, where getEventGrid would never find
    // it — including a grid just replayed from the unload stash.)
    const legacyKeys = preKeys.filter(k =>
      typeof k === 'string' && k.startsWith('sb_') && !k.startsWith('sb_ds_') &&
      k !== 'sb_datasets' && k !== 'sb_current_dataset' &&
      k !== 'sb_groups' && k !== 'sb_events' && !k.startsWith('sb_ev_'));
    const datasets = [DEFAULT_DATASET];
    if (legacyKeys.length > 0) {
      const target = dsPrefix(DEFAULT_DATASET.id);
      for (const k of legacyKeys) {
        const v = await get(k);
        await set(`${target}${k.slice(3)}`, v);
        await del(k);
      }
    }
    await set('sb_datasets', datasets);
    await set('sb_current_dataset', DEFAULT_DATASET.id);
  }
  // Scan fix #2 (belt and braces for the parseBackup validation above):
  // a stored registry damaged by any route used to make initStorage
  // throw on every launch — datasets.some on a non-array, datasets[0].id
  // on an empty array — a permanent lockout. Keep the well-shaped
  // entries and fall back to the default dataset when none survive, so
  // the app opens instead. (Re-adding a dropped index/year recreates
  // the same id, so its data keys — still in IndexedDB — reappear.)
  const storedDatasets = await get('sb_datasets');
  const isDatasetEntry = (d) => d && typeof d === 'object' && typeof d.id === 'string' && d.id !== '' && typeof d.index === 'string' && d.index !== '' && Number.isFinite(d.year);
  let datasets = Array.isArray(storedDatasets) ? storedDatasets.filter(isDatasetEntry) : [];
  if (datasets.length === 0) {
    datasets = [DEFAULT_DATASET];
    await set('sb_datasets', datasets);
    await set('sb_current_dataset', DEFAULT_DATASET.id);
  }
  currentDatasetId = savedCurrent && datasets.some(d => d.id === savedCurrent)
    ? savedCurrent
    : datasets[0].id;
  await set('sb_current_dataset', currentDatasetId);
  await replayPendingWeekSaves(new Set(datasets.map((d) => d.id)));
  await replayPendingAnnSaves(new Set(datasets.map((d) => d.id)));

  // 0b. Migrate this dataset's old per-key metadata into per-week
  //     documents (write-then-verify-then-delete, re-runnable). Takes
  //     the key list fetched below and returns it adjusted for the
  //     migration, so the metadata phase reads the post-migration state
  //     without a second full key scan (round-2 improvement 3).
  //     Other datasets migrate lazily when they are opened.
  let allKeys = await keys();
  allKeys = await migrateWeekDocs(allKeys);
  if (gen !== initGeneration) return; // superseded while loading

  // Revoke the previous dataset's blob URLs before dropping the cache,
  // otherwise every index/year switch leaks thumbnail URLs.
  for (const url of memCache.values()) revokeBlobUrl(url);
  revokeAllThumbUrls();
  memCache.clear();
  weekDocExtras.clear(); // re-captured by the fan-out below, this dataset only
  mediumLru.clear(); // perf 2: the medium-URL bookkeeping restarts too
  thumbKnown.clear(); // repopulated by the thumbnail load below (round-2 improvement 4)
  cancelAllThumbEvictions();
  memCache.set('sb_datasets', datasets);

  // Groups registry (global key): a damaged value falls back to an
  // empty list, same guard as the dataset registry above.
  const storedGroups = await get('sb_groups');
  memCache.set('sb_groups', Array.isArray(storedGroups) ? storedGroups.filter(isGroupEntry) : []);
  const storedEvents = await get('sb_events');
  const eventEntries = Array.isArray(storedEvents) ? storedEvents.filter(isEventEntry) : [];
  memCache.set('sb_events', eventEntries);
  // Damaged/missing registry: replay anyway (shape-validated) rather
  // than lose the edit; intact registry: only registered events.
  await replayPendingEventGrids(
    Array.isArray(storedEvents) ? new Set(eventEntries.map((e) => e.id)) : null);
  // Sweep orphan event data: a delete that failed midway (or an
  // in-flight save landing after deletion) leaves sb_ev_* keys whose
  // event is no longer registered; export would carry them forever.
  // Only when the registry itself read as an array — a damaged
  // registry must never make every event look orphaned.
  if (Array.isArray(storedEvents)) {
    const registered = new Set(eventEntries.map((e) => e.id));
    const orphans = allKeys.filter((k) => {
      if (typeof k !== 'string' || !k.startsWith('sb_ev_')) return false;
      const rest = k.slice('sb_ev_'.length);
      const imgAt = rest.search(/__(img|thumb)_/);
      const id = imgAt === -1 ? rest : rest.slice(0, imgAt);
      return !registered.has(id);
    });
    if (orphans.length) runBatched(orphans, (k) => del(k), 16).catch(() => {});
  }

  // 1. Load metadata, notes, tags, remarks, and extra weeks — current
  //    dataset only. Other datasets' keys stay in IndexedDB untouched.
  //    Two passes: plain per-key entries first (annotations, extra
  //    weeks, and any old-format keys a failed migration left behind),
  //    then week documents fanned out — so a document always wins over
  //    stale old keys for the same week, regardless of key order.
  const p = dsPrefix();
  const metaKeys = allKeys.filter(k => typeof k === 'string' && k.startsWith(p) && !k.startsWith(`${p}img_`) && !k.startsWith(`${p}thumb_`) && !k.startsWith(`${p}med_`));
  const docKeys = metaKeys.filter((k) => k.startsWith(`${p}wk_`));
  const plainKeys = metaKeys.filter((k) => !k.startsWith(`${p}wk_`));
  // Batched reads: prevent IDB queue saturation with unlimited Promise.all
  await runBatched(plainKeys, async (key) => {
    const val = await get(key);
    memCache.set(key, val);
  });
  await runBatched(docKeys, async (key) => {
    const doc = await get(key);
    fanOutWeekDoc(key.slice(`${p}wk_`.length), doc);
  });

  // 2. Thumbnails stream in AFTER first paint (perf step 6): this
  //    function resolves now, with the metadata in place, and the
  //    thumbnail load runs in the background — the journal renders
  //    immediately and cells fill in as their thumbnails arrive
  //    (subscribers are notified per batch). Full-res images are
  //    deliberately NOT loaded here: loading/decoding every chart up
  //    front is what blocked first paint and made scrolling janky. They
  //    are loaded lazily, on demand, by getStoredImgAsync() (only when
  //    a detail page / lightbox actually needs one).
  const generation = ++thumbGeneration;
  bumpSearchDataVersion(); // metadata reloaded: import / switch / format
  bumpTagDataVersion(); // tags reloaded with it
  loadThumbnails(onProgress, generation).catch(() => {});
};

/**
 * Load every thumbnail for the current dataset into memCache, batched,
 * notifying subscribers after each batch so the grid paints them as
 * they arrive; then backfill missing thumbs/mediums as before. Aborts
 * without writing if another initStorage superseded this load (a newer
 * generation), so a dataset switch can never resurrect the previous
 * dataset's thumbnails. `generation` is captured by initStorage; direct
 * callers (tests) omit it and use the current generation.
 */
export const loadThumbnails = async (onProgress, generation = thumbGeneration) => {
  const p = dsPrefix();
  const allKeys = await keys();
  const thumbKeys = allKeys.filter(k => typeof k === 'string' && k.startsWith(`${p}thumb_`));
  // Batched reads, notifying after EACH batch so the grid paints the
  // thumbnails that have arrived instead of waiting for all of them.
  // (runBatched has no per-batch hook, so the loop is written out.)
  for (let i = 0; i < thumbKeys.length; i += 8) {
    if (generation !== thumbGeneration) return;
    await Promise.all(thumbKeys.slice(i, i + 8).map(async (key) => {
      const val = await get(key);
      // Scan fix #30: the generation was only checked between batches —
      // a dataset switch mid-batch used to still write the batch's
      // thumbs into the cache. Re-check before writing.
      if (generation !== thumbGeneration) return;
      // Stability round 4: a delete/replace during the read wrote a
      // sentinel/newer entry — don't overwrite it with the stale blob.
      if (memCache.get(key) === 'DELETED') return;
      // Cache the BLOB, not an object URL (perf step 7): the URL is
      // created lazily by getStoredThumb for visible rows only.
      if (val) {
        memCache.set(key, val);
        if (val instanceof Blob) thumbKnown.add(key); // round-2 improvement 4
      }
    }));
    if (generation !== thumbGeneration) return;
    if (onProgress) onProgress(Math.min(i + 8, thumbKeys.length), thumbKeys.length);
    // Notify per week, not globally (round-2 improvement 1): only the
    // rows whose thumbs just arrived re-render.
    notifyThumbs([...new Set(thumbKeys.slice(i, i + 8).map((k) => weekIdFromImageKey(k, 'thumb')))]);
  }

  // Backfill missing thumbnails IN THE BACKGROUND, after first paint.
  // Until a thumb exists the grid falls back to the cached full image
  // (getStoredThumb does that), so nothing is visually missing; the
  // thumb just swaps in when ready. requestIdleCallback keeps this off
  // the critical path; setTimeout is the fallback (Electron / older
  // Chromium).
  const imgKeys = allKeys.filter(k => typeof k === 'string' && k.startsWith(`${p}img_`));
  const imgKeysWithoutThumb = imgKeys.filter(key => !memCache.has(key.replace(`${p}img_`, `${p}thumb_`)));
  if (imgKeysWithoutThumb.length > 0) {
    const backfill = () => {
      if (generation !== thumbGeneration) return;
      runBatched(imgKeysWithoutThumb, async (key) => {
        if (generation !== thumbGeneration) return;
        const tKey = key.replace(`${p}img_`, `${p}thumb_`);
        // Scan fix #1: capture the cell's image epoch before the reads —
        // a delete/replace for this cell during generation must drop the
        // backfilled tiers instead of resurrecting them.
        const epoch = imgEpochs.get(key) ?? 0;
        const val = await get(key);
        if (!val) return;
        // Scan fix #30: same re-check as the batch loop above — a
        // dataset switch during this read must not write the old
        // dataset's tiers back into the cache.
        if (generation !== thumbGeneration) return;
        const url = val instanceof Blob ? URL.createObjectURL(val) : val;
        // Only use the full image as a thumb if no thumb arrived meanwhile.
        if (!memCache.has(tKey)) memCache.set(key, url);
        if (!memCache.has(tKey)) memCache.set(tKey, url);
        try {
          const tBlob = await createThumbnail(val);
          // Stability round 4: re-check generation after the await —
          // Format/delete/import during generation must not let this
          // write resurrect the wiped chart's thumb.
          if (generation !== thumbGeneration) return;
          if (tBlob && tBlob instanceof Blob && !imgEpochStaleByKey(key, epoch)) {
            // Cache the blob (perf step 7); the old URL for this cell, if
            // any, is revoked so it doesn't linger after replacement.
            revokeThumbUrlByKey(tKey);
            memCache.set(tKey, tBlob);
            thumbKnown.add(tKey); // round-2 improvement 4
            set(tKey, tBlob).catch(() => {});
            // The full-res fallback URL pinned the original Blob in
            // RAM for every legacy chart; now the thumb exists, drop
            // it (the detail page re-reads the original on demand).
            if (memCache.get(key) === url) {
              memCache.delete(key);
              revokeBlobUrl(url);
            }
          }
        } catch {
          // thumbnail generation failed, full image stays as fallback
        }
        // Medium tier (1600px, detail page) for legacy images that lack one.
        try {
          const mKey = key.replace(`${p}img_`, `${p}med_`);
          if (!memCache.has(mKey)) {
            const existingMed = await get(mKey);
            if (!existingMed && generation === thumbGeneration) {
              const mBlob = await createMedium(val);
              if (mBlob && mBlob instanceof Blob && mBlob !== val && !imgEpochStaleByKey(key, epoch)
                && generation === thumbGeneration) {
                // Through the LRU, like every other medium URL — a raw
                // memCache.set bypassed the 20-URL cap forever.
                const rest = key.slice(`${p}img_`.length);
                cacheMediumUrl(rest.slice(0, rest.lastIndexOf('_')), rest.slice(rest.lastIndexOf('_') + 1), URL.createObjectURL(mBlob));
                set(mKey, mBlob).catch(() => {});
              }
            }
          }
        } catch {
          // medium is optional; detail falls back to the full image
        }
        // This image's thumbnail (or its full-image fallback) is now in
        // the cache — tell the grid so the cell paints it. Without this
        // the backfilled thumbs would sit in memCache unseen until some
        // unrelated re-render. Notified per week (round-2 improvement 1).
        notifyThumbs([weekIdFromImageKey(key, 'img')]);
      }, 4).catch(() => {});
    };
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(backfill, { timeout: 2000 });
    } else {
      setTimeout(backfill, 0);
    }
  }
};

/** Synchronous, instantaneous thumbnail retrieval for the journal grid.
 *  The thumbnail blob is cached; its object URL is created lazily on
 *  first read (perf step 7) and revoked when the row unmounts, so only
 *  visible rows hold blob URLs. Legacy string values (data URLs) are
 *  returned as-is. */
export const getStoredThumb = (weekId, dayName) => {
  const t = memCache.get(thumbKey(weekId, dayName));
  if (t === 'DELETED') return null;
  if (t instanceof Blob) {
    const k = thumbKey(weekId, dayName);
    let url = thumbUrlCache.get(k);
    if (!url) {
      url = URL.createObjectURL(t);
      thumbUrlCache.set(k, url);
    }
    return url;
  }
  if (t) return t;
  // Restore the guard (it was removed for the negative control).
  // Perf 5: if a thumb is known to exist in IndexedDB but its Blob was
  // evicted from memCache (round-2 improvement 4 — the row scrolled
  // off-screen and the 30 s grace expired), do NOT fall back to the
  // full-res image. The grid would decode a huge chart (the scroll
  // jank this whole thumbnail tier exists to avoid) and flash it
  // briefly until the thumb reloads. Return null so the cell holds
  // its placeholder; the DayCell effect already calls loadThumb in
  // exactly this case, and notifyThumbs re-renders the cell when the
  // thumb is back (an IndexedDB read, ~10–50 ms). The full-res
  // fallback stays for cells whose thumb was never created (legacy
  // images, backfill pending) — there thumbKnown has no key, so the
  // fallback still applies and nothing is visually missing at startup.
  if (thumbKnown.has(thumbKey(weekId, dayName))) return null;
  const img = memCache.get(imgKey(weekId, dayName));
  if (img === 'DELETED') return null;
  return img ?? null;
};

export const getStoredImg = (weekId, dayName) => {
  const img = memCache.get(imgKey(weekId, dayName));
  if (img === 'DELETED') return null;
  return img ?? null;
};

/** Thumbnail for a day in ANY dataset (group view). The grid's
 *  getStoredThumb only knows the current dataset; group cells come
 *  from every year, so this reads the thumb Blob straight from
 *  IndexedDB by full key and caches the object URL per key. Falls
 *  back to the full-res image when no thumb exists yet.
 */
export const getStoredThumbFor = async (datasetId, weekId, dayName) => {
  const tKey = `sb_ds_${datasetId}__thumb_${weekId}_${dayName}`;
  if (groupThumbUrlCache.has(tKey)) {
    // LOW36 (round 8): a hit is a use — move it to the newest end so
    // eviction below is LRU, not FIFO (a thumb viewed all session was
    // evicted before one seen once, just because it loaded first).
    const hit = groupThumbUrlCache.get(tKey);
    groupThumbUrlCache.delete(tKey);
    groupThumbUrlCache.set(tKey, hit);
    return hit;
  }
  const epoch = groupThumbEpochs.get(tKey) ?? 0;
  let url = null;
  const rawThumb = await get(tKey).catch(() => null);
  if (typeof rawThumb === 'string' && rawThumb) url = rawThumb; // legacy data-URL thumb, as-is
  else {
    const thumb = await canonicaliseStoredImage(rawThumb);
    if (thumb instanceof Blob) url = URL.createObjectURL(thumb);
  }
  if (!url) {
    // Round 11: NEVER fall back to the full original in a grid cell
    // (decoding 317 full charts is the jank the thumb tier exists to
    // avoid). Generate + persist the thumb from the original once;
    // if generation fails the cell holds its placeholder.
    const rawImg = await get(`sb_ds_${datasetId}__img_${weekId}_${dayName}`).catch(() => null);
    const img = await canonicaliseStoredImage(rawImg);
    if (img instanceof Blob) {
      const thumbBlob = await createThumbnail(img).catch(() => null);
      if (thumbBlob instanceof Blob && thumbBlob !== img) {
        if ((groupThumbEpochs.get(tKey) ?? 0) === epoch) {
          set(tKey, thumbBlob).catch(() => {});
          url = URL.createObjectURL(thumbBlob);
        }
      }
    }
  }
  // Deleted while loading: revokeGroupThumbFor already ran, so caching
  // now would resurrect the deleted chart in group/All-years views.
  if ((groupThumbEpochs.get(tKey) ?? 0) !== epoch) {
    if (url && url.startsWith('blob:')) revokeBlobUrl(url);
    return null;
  }
  if (url) {
    groupThumbUrlCache.set(tKey, url);
    evictGroupThumbs();
  }
  return url;
};

export const getStoredImgAsync = async (weekId, dayName) => {
  const cached = memCache.get(imgKey(weekId, dayName));
  if (cached) return cached === 'DELETED' ? null : cached;
  const datasetAtStart = currentDatasetId;
  const epoch = imgEpochs.get(imgKey(weekId, dayName)) ?? 0;
  const val = await get(imgKey(weekId, dayName));
  if (!val) return null;
  // LOW34: replaced/deleted/switched during the read — the stale
  // original must not be cached under the (possibly new) dataset.
  if (currentDatasetId !== datasetAtStart
    || (imgEpochs.get(imgKey(weekId, dayName)) ?? 0) !== epoch) {
    const racedNow = memCache.get(imgKey(weekId, dayName));
    return racedNow && racedNow !== 'DELETED' ? racedNow : null;
  }

  // Stored value may be a Blob (new, lossless) or a data-URL string
  // (legacy uploads, stored before the Blob migration). Convert the
  // string losslessly to a Blob — do NOT re-compress it.
  const blob = await canonicaliseStoredImage(val);
  if (!blob) return null;
  const url = URL.createObjectURL(blob);
  // Deleted (or replaced) while the read was in flight: the sentinel /
  // newer cached URL must win, not this stale read.
  const raced = memCache.get(imgKey(weekId, dayName));
  if (raced === 'DELETED') {
    if (typeof url === 'string' && url.startsWith('blob:')) revokeBlobUrl(url);
    return null;
  }
  if (raced) {
    if (typeof url === 'string' && url.startsWith('blob:') && url !== raced) revokeBlobUrl(url);
    return raced;
  }
  memCache.set(imgKey(weekId, dayName), url);
  return url;
};

/** Re-read a stored chart's tiers from IndexedDB, ignoring the in-memory
 *  'DELETED' sentinels. The delete path writes those sentinels (and
 *  revokes the URLs) before the IndexedDB dels, so a delete that fails
 *  halfway leaves the sentinels in place while the blobs are still
 *  stored — getStoredImgAsync would then return null even though the
 *  chart is still there. Used by the detail page to show the chart
 *  again after a failed delete (scan fix #5). Returns the full-res
 *  object URL, or null if the image row is really gone. */
export const reloadStoredImg = async (weekId, dayName) => {
  // Round 10 HIGH5: epoch + dataset guard. The old version wrote
  // cache/meta after several awaits with no check — a chart replaced
  // or deleted (or a dataset switch) during the read was overwritten
  // by the stale reload, resurrecting the old chart.
  const datasetAtStart = currentDatasetId;
  const kImg = imgKey(weekId, dayName);
  const epoch = imgEpochs.get(kImg) ?? 0;
  const stale = () => currentDatasetId !== datasetAtStart
    || (imgEpochs.get(kImg) ?? 0) !== epoch;
  const val = await get(kImg);
  if (!val || stale()) return null;
  const blob = await canonicaliseStoredImage(val);
  if (!(blob instanceof Blob)) return null;
  const url = URL.createObjectURL(blob);
  if (stale()) { revokeBlobUrl(url); return null; }
  memCache.set(kImg, url);
  const thumb = await canonicaliseStoredImage(await get(thumbKey(weekId, dayName)).catch(() => null));
  if (stale()) return url;
  if (thumb instanceof Blob) {
    memCache.set(thumbKey(weekId, dayName), thumb);
    thumbKnown.add(thumbKey(weekId, dayName));
  }
  const med = await canonicaliseStoredImage(await get(medKey(weekId, dayName)).catch(() => null));
  if (stale()) return url;
  if (med instanceof Blob) cacheMediumUrl(weekId, dayName, URL.createObjectURL(med));
  const dims = await getImageDimensions(blob).catch(() => null);
  if (dims && !stale()) {
    memCache.set(metaKey(weekId, dayName), {
      width: dims.width ?? null,
      height: dims.height ?? null,
      size: blob.size,
      type: blob.type,
      name: null,
    });
    scheduleWeekSave(weekId);
  }
  return url;
};

/* ─── Medium-URL LRU cap + detail unmount eviction (perf 2) ───
 * Medium (1600px) and full-res object URLs used to accumulate in
 * memCache with no eviction at all: ~15–30 MB over 30 detail visits.
 * Two bounds now:
 * 1. Detail unmount: TradeDetail calls evictDetailImageUrls when its
 *    image effect cleans up (unmount, or the day changes), which
 *    revokes that day's full + medium URLs and drops them from
 *    memCache. The IndexedDB Blobs stay, so the next visit re-creates
 *    the URLs on demand; the grid keeps showing the thumb, which this
 *    does not touch.
 * 2. LRU cap: at most 20 medium URLs are cached. Every site that
 *    creates a medium URL goes through cacheMediumUrl, which evicts
 *    the least-recently-used ones past the cap. This bounds the
 *    mediums preloaded for neighbouring days (preloadNeighbourImages)
 *    and any URL a late async continuation re-creates after its day
 *    was evicted. The cap is deliberately far above the live set (the
 *    current day + 2 preloaded neighbours), so it cannot evict the
 *    medium the user is looking at. */
const MEDIUM_URL_CACHE_MAX = 20;
const mediumLru = new Map(); // medKey -> true; insertion order = least → most recent
const touchMediumKey = (key) => {
  mediumLru.delete(key);
  mediumLru.set(key, true);
};
const evictOldMediumUrls = () => {
  while (mediumLru.size > MEDIUM_URL_CACHE_MAX) {
    const oldest = mediumLru.keys().next().value;
    mediumLru.delete(oldest);
    const val = memCache.get(oldest);
    // Only touch memCache when it still holds the blob: URL we tracked;
    // anything else ('DELETED', a Blob, already gone) means another
    // path owns the entry now, so just drop the bookkeeping.
    if (typeof val === 'string' && val.startsWith('blob:')) {
      revokeBlobUrl(val);
      memCache.delete(oldest);
    }
  }
};
/** Cache a medium object URL, evicting the least-recently-used past 20. */
const cacheMediumUrl = (weekId, dayName, url) => {
  const key = medKey(weekId, dayName);
  memCache.set(key, url);
  touchMediumKey(key);
  evictOldMediumUrls();
};
/** Perf 2: drop a detail page's full + medium object URLs. The
 *  IndexedDB Blobs stay, so the next visit re-creates them on demand. */
export const evictDetailImageUrls = (weekId, dayName) => {
  for (const key of [imgKey(weekId, dayName), medKey(weekId, dayName)]) {
    const val = memCache.get(key);
    if (val !== 'DELETED') {
      revokeBlobUrl(val);
      memCache.delete(key);
    }
  }
  mediumLru.delete(medKey(weekId, dayName));
};

/** Synchronous medium retrieval (detail page inline image) */
export const getStoredMedium = (weekId, dayName) => {
  const m = memCache.get(medKey(weekId, dayName));
  if (m === 'DELETED') return null;
  return m ?? null;
};

export const getStoredMediumAsync = async (weekId, dayName) => {
  const cached = memCache.get(medKey(weekId, dayName));
  if (cached) {
    if (cached === 'DELETED') return null;
    touchMediumKey(medKey(weekId, dayName)); // a hit is a use (perf 2)
    return cached;
  }
  // LOW34 (round 8): epoch + dataset guard — cacheMediumUrl keys by
  // the CURRENT dataset, so a medium read that lands after a replace
  // or a dataset switch used to be cached as the wrong chart.
  const datasetAtStart = currentDatasetId;
  const epoch = imgEpochs.get(imgKey(weekId, dayName)) ?? 0;
  const val = await get(medKey(weekId, dayName));
  if (!val) return null;
  if (currentDatasetId !== datasetAtStart
    || (imgEpochs.get(imgKey(weekId, dayName)) ?? 0) !== epoch) {
    const racedNow = getStoredMedium(weekId, dayName);
    return racedNow ?? null;
  }
  // Scan fix #27: re-check after the await — a concurrent load may have
  // populated the cache while this read was in flight. Reusing its URL
  // avoids creating (and leaking) a second object URL for the same blob;
  // a 'DELETED' sentinel means a delete landed meanwhile, so return null.
  const raced = memCache.get(medKey(weekId, dayName));
  if (raced === 'DELETED') return null;
  if (raced) {
    touchMediumKey(medKey(weekId, dayName));
    return raced;
  }
  const blob = await canonicaliseStoredImage(val);
  if (!(blob instanceof Blob)) return null;
  const url = URL.createObjectURL(blob);
  cacheMediumUrl(weekId, dayName, url);
  return url;
};

/** Generate + persist the medium tier from the full image, on demand. */
export const ensureMedium = async (weekId, dayName) => {
  const datasetAtStart = currentDatasetId;
  const epochAtStart = imgEpochs.get(imgKey(weekId, dayName)) ?? 0;
  const stale = () => currentDatasetId !== datasetAtStart
    || (imgEpochs.get(imgKey(weekId, dayName)) ?? 0) !== epochAtStart;
  const existing = await getStoredMediumAsync(weekId, dayName);
  if (existing) return existing;
  if (stale()) return getStoredMedium(weekId, dayName);
  const fullUrl = await getStoredImgAsync(weekId, dayName);
  if (!fullUrl) return null;
  if (stale()) return getStoredMedium(weekId, dayName);
  const fullVal = await get(imgKey(weekId, dayName));
  if (!fullVal) return null;
  if (stale()) return getStoredMedium(weekId, dayName);
  const blob = await canonicaliseStoredImage(fullVal);
  // Round 11 medium reuse ≤1600px: the original already fits the
  // medium tier — reuse it losslessly instead of storing a second,
  // re-encoded copy of the same pixels.
  const meta = getImageMeta(weekId, dayName);
  const dims = (meta?.width && meta?.height) ? meta : await getImageDimensions(blob).catch(() => null);
  if (dims?.width && dims?.height && Math.max(dims.width, dims.height) <= MEDIUM_MAX_DIM) {
    return fullUrl;
  }
  try {
    // Capture the epoch just before generating: a delete/replace for
    // this cell during the generation must drop the result (scan fix #1).
    const epoch = imgEpochs.get(imgKey(weekId, dayName)) ?? 0;
    const mBlob = await createMedium(blob);
    if (mBlob && mBlob instanceof Blob && mBlob !== blob && !imgEpochStale(weekId, dayName, epoch)
      && currentDatasetId === datasetAtStart) {
      // Scan fix #27: a concurrent generation may have landed first —
      // reuse its URL instead of creating (and leaking) a second one.
      const raced = getStoredMedium(weekId, dayName);
      if (raced) return raced;
      const url = URL.createObjectURL(mBlob);
      cacheMediumUrl(weekId, dayName, url);
      set(medKey(weekId, dayName), mBlob).catch(() => {});
      return url;
    }
  } catch { /* fall back to full */ }
  return null;
};

// Scan fix #27: concurrent medium loads (hover preload + detail open,
// or two neighbours) used to duplicate the generation and leak one
// object URL per race. One in-flight promise per cell — later callers
// share it. (Mirrors thumbLoadInflight for thumbnails.)
const mediumLoadInflight = new Map(); // medKey -> Promise<url|null>
export const resolveMediumAsync = async (weekId, dayName) => {
  const key = medKey(weekId, dayName);
  const inflight = mediumLoadInflight.get(key);
  if (inflight) return inflight;
  const p = (async () => {
    const med = await getStoredMediumAsync(weekId, dayName);
    if (med) return med;
    return ensureMedium(weekId, dayName);
  })();
  mediumLoadInflight.set(key, p);
  try {
    return await p;
  } finally {
    if (mediumLoadInflight.get(key) === p) mediumLoadInflight.delete(key);
  }
};

/** Idle-preload the neighbouring days' medium images so opening the next
 *  trade is instant. Full-res originals are NOT preloaded — the detail
 *  page loads those on demand, and decoding two full charts in the
 *  background would jank the scroll this is meant to protect. */
export const preloadNeighbourImages = (weekId, dayName) => {
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
  const idx = days.indexOf(dayName);
  if (idx < 0) return;
  const neighbours = [days[idx - 1], days[idx + 1]].filter(Boolean);
  const run = () => {
    for (const d of neighbours) {
      resolveMediumAsync(weekId, d).catch(() => {});
    }
  };
  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(run, { timeout: 3000 });
  } else {
    setTimeout(run, 500);
  }
};

// Image-tier epoch (scan fix #1): a chart deleted or replaced while its
// derivatives were still generating used to come back — the upload's
// post-await writes (meta, thumb, medium, week-doc save) landed after
// the delete's dels and resurrected the chart at thumb/medium quality.
// The UI epoch (imgGenRef, bug 7) guards React state only, not these
// storage writes. A per-cell epoch, bumped by the delete path and by
// every new upload for the same cell, is captured at the top of each
// async image path and re-checked after every await before any write.
// A bail is harmless: the original is already saved (its put precedes
// the derivatives), and a missing thumb/medium is regenerated on demand
// or by the next startup's backfill.
const imgEpochs = new Map(); // imgKey(weekId, dayName) -> number
const bumpImgEpoch = (weekId, dayName) => {
  const k = imgKey(weekId, dayName);
  const next = (imgEpochs.get(k) ?? 0) + 1;
  imgEpochs.set(k, next);
  return next;
};
const imgEpochStale = (weekId, dayName, epoch) => (imgEpochs.get(imgKey(weekId, dayName)) ?? 0) !== epoch;
// Same check keyed by the full img key (the startup backfill only has
// the key, not the week/day). A cell that was never uploaded in this
// session has no entry — that is epoch 0, not "stale".
const imgEpochStaleByKey = (key, epoch) => (imgEpochs.get(key) ?? 0) !== epoch;

const imgWriteChains = new Map(); // imgKey -> chain serialising upload/delete per cell
const chainImgWrite = (weekId, dayName, fn) => {
  const key = imgKey(weekId, dayName);
  const prev = imgWriteChains.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  run.catch(() => {});
  imgWriteChains.set(key, run);
  // Settled chains are dropped: a failed upload already alerted its
  // caller and must not poison every later export (ann/event chains
  // retain rejections by design; image writes do not).
  const cleanup = () => { if (imgWriteChains.get(key) === run) imgWriteChains.delete(key); };
  run.then(cleanup, cleanup);
  return run;
};
export const setStoredImg = (weekId, dayName, val) =>
  chainImgWrite(weekId, dayName, () => setStoredImgInner(weekId, dayName, val));
const setStoredImgInner = async (weekId, dayName, val) => {
  if (datasetWiping()) return null;
  if (weekSaveDead.has(weekSaveKey(weekId))) return null;
  const datasetAtStart = currentDatasetId;
  const kImg = imgKey(weekId, dayName);
  const kThumb = thumbKey(weekId, dayName);
  const kMed = medKey(weekId, dayName);
  const kMeta = metaKey(weekId, dayName);

  // Delete path: null, undefined, or the 'DELETED' sentinel used by callers.
  // Bump the epoch FIRST: any upload for this cell still deriving must
  // not write its tiers back once it resolves (scan fix #1).
  if (val == null || val === 'DELETED') {
    bumpImgEpoch(weekId, dayName);
    revokeBlobUrl(memCache.get(kImg));
    revokeBlobUrl(memCache.get(kThumb));
    revokeBlobUrl(memCache.get(kMed));
    memCache.set(kImg, 'DELETED');
    memCache.set(kThumb, 'DELETED');
    memCache.set(kMed, 'DELETED');
    mediumLru.delete(kMed); // perf 2: the deleted medium is no longer cached
    memCache.delete(kMeta);
    thumbKnown.delete(kThumb); // round-2 improvement 4
    revokeThumbUrl(weekId, dayName); // the thumb URL cache entry must not leak
    revokeGroupThumbFor(weekId, dayName); // M1: the group / All-years view must not keep showing the deleted chart
    cancelThumbEviction(weekId, dayName);
    scheduleWeekSave(weekId); // image meta lives in the week document now
    // Awaited: the old fire-and-forget dels could still be in flight when
    // the user reloaded, resurrecting the deleted chart.
    await Promise.all([del(kImg), del(kThumb), del(kMed)]);
    return null;
  }

  // Normalise to a Blob WITHOUT touching the pixels: a File/Blob is stored
  // as-is; a data-URL string (lossless FileReader output, or a legacy
  // stored value) is converted byte-for-byte to a Blob. No resize, no
  // re-encode — the IndexedDB value is the original file.
  let blob = await canonicaliseStoredImage(val);
  if (!blob) {
    // 0-byte inputs keep the L6 rejection (canonicalise returns null
    // for empty bytes; the caller must hear about it, not silence).
    const empty = (val instanceof Blob && val.size === 0)
      || (typeof val === 'string' && /^data:[^,]*,$/.test(val.trim()));
    if (empty) throw new Error('Empty image file: the file has no data.');
    return null;
  }
  blob = normalizeImageBlob(blob);

  // L6: a 0-byte file is not a picture — storing it used to poison the
  // database (every later backup containing it failed to import). Reject
  // it before anything is mutated, so the callers' failure alerts fire.
  if (blob.size === 0) throw new Error('Empty image file: the file has no data.');
  await assertDecodableImage(blob);

  // A new upload for this cell invalidates any earlier upload still
  // deriving for it (scan fix #1): its post-await writes must not land.
  const epoch = bumpImgEpoch(weekId, dayName);

  revokeBlobUrl(memCache.get(kImg));
  // The old thumbnail URL for this cell, if one was created for a
  // visible row, is revoked here — a fresh URL is made lazily from the
  // new blob on the next getStoredThumb (perf step 7).
  revokeThumbUrl(weekId, dayName);
  revokeGroupThumbFor(weekId, dayName); // M1: same for the cross-year thumbnail cache
  revokeBlobUrl(memCache.get(kMed));
  memCache.delete(kMed);
  const displayUrl = URL.createObjectURL(blob);
  memCache.set(kImg, displayUrl);
  memCache.set(kThumb, displayUrl); // grid placeholder until the real thumb lands

  // Save original image (Blob, lossless). Awaited — the old fire-and-forget
  // write could still be in flight when the user navigated away / reloaded,
  // silently losing the upload.
  // Scan fix #5: if this put throws (IDB/quota), the image never landed
  // — drop the in-memory URL too, or the cell would show a phantom chart
  // (a valid blob URL with nothing behind it) until the next reload.
  try {
    await set(kImg, blob);
  } catch (e) {
    revokeBlobUrl(displayUrl);
    memCache.delete(kImg);
    memCache.delete(kThumb);
    throw e;
  }
  // The cell may have been deleted or replaced while the put was in
  // flight: the original is saved, but no derivatives may follow.
  if (imgEpochStaleByKey(kImg, epoch)) return null;

  // HIGH2 (round 8): delete the STORED thumb+medium now, before
  // regenerating. Only the in-memory medium used to be dropped, so
  // when regeneration produced nothing (derivative null/failure, or
  // medium === original for a small chart) the previous chart's
  // tiers survived in IndexedDB and the grid/detail showed the OLD
  // chart after reload. After this delete, a failed regeneration
  // leaves no tier at all — the full image is the fallback and the
  // startup backfill regenerates. A delete failure is thrown: the
  // original is saved, but silently keeping stale tiers is exactly
  // the bug, and the caller must not report a clean save.
  try {
    await Promise.all([del(kThumb), del(kMed)]);
  } catch {
    // Delete failed (IDB error): overwrite both tiers with the new
    // original instead — a put still works, regeneration overwrites
    // the thumb, and no stale tier can survive. Failing the upload
    // here would strand a saved original behind an error alert.
    await Promise.all([set(kThumb, blob), set(kMed, blob)]);
  }
  thumbKnown.delete(kThumb);
  mediumLru.delete(kMed);
  if (imgEpochStaleByKey(kImg, epoch)) return null;

  // One decode, three outputs: thumbnail + medium + dimensions from a
  // single worker pass (perf step 5). Previously this was three separate
  // decodes — getImageDimensions, then createThumbnail, then createMedium.
  // If the worker is unavailable or fails, fall back to that old path.
  let all = null;
  try {
    all = await createAllDerivatives(blob);
  } catch {
    all = null;
  }
  if (imgEpochStaleByKey(kImg, epoch)) return null;
  if (all) {
    // Original metadata (dimensions / size / type) so the UI can reserve
    // layout and show "Original · 2560×1440 · 4.2 MB" without decoding
    // the image first. Metadata about the original only — it never
    // changes the pixels.
    const meta = {
      width: all.width ?? null,
      height: all.height ?? null,
      size: blob.size,
      type: blob.type,
      name: val instanceof File ? val.name : null,
    };
    memCache.set(kMeta, meta);
    // A dataset switch during the decode: the meta key above is the
    // OLD dataset's (captured), but scheduleWeekSave would write the
    // NEW dataset's week document. Skip it — meta regenerates.
    if (currentDatasetId === datasetAtStart) scheduleWeekSave(weekId); // image meta lives in the week document now

    // Thumbnail for the grid ONLY (awaited, as before). The blob is
    // cached; its object URL is created lazily by getStoredThumb for
    // visible rows (perf step 7).
    try {
      // HIGH2: a null derivative stores nothing — the old tier was
      // already deleted above, so no stale thumb can survive.
      if (all.thumb instanceof Blob) {
        memCache.set(kThumb, all.thumb);
        await set(kThumb, all.thumb);
        thumbKnown.add(kThumb); // round-2 improvement 4
        cancelThumbEviction(weekId, dayName); // a fresh thumb just landed
      }
    } catch (e) {
      console.warn('Could not generate thumbnail:', e);
    }

    // Medium tier (1600px, detail page) — stored in the background, as
    // before; the detail page falls back to the full image until it
    // lands, and generates it on demand if it is still missing. A delete
    // may have landed during the thumbnail put above — check again.
    if (all.medium instanceof Blob && all.medium !== blob && !imgEpochStaleByKey(kImg, epoch)) {
      const url = URL.createObjectURL(all.medium);
      // cacheMediumUrl keys by the CURRENT dataset — after a switch
      // this medium would be cached as the new dataset's chart.
      if (currentDatasetId === datasetAtStart) cacheMediumUrl(weekId, dayName, url);
      else revokeBlobUrl(url);
      set(kMed, all.medium).catch(() => {});
    }
  } else {
    // Fallback path — the old three-decode sequence, unchanged.
    // Record original metadata (dimensions / size / type) at upload time
    // so the UI can reserve layout and show "Original · 2560×1440 ·
    // 4.2 MB" without decoding the image first. This is metadata about
    // the original only — it never changes the pixels.
    try {
      const dims = await getImageDimensions(blob);
      if (imgEpochStaleByKey(kImg, epoch)) return null;
      const meta = {
        width: dims?.width ?? null,
        height: dims?.height ?? null,
        size: blob.size,
        type: blob.type,
        name: val instanceof File ? val.name : null,
      };
      memCache.set(kMeta, meta);
      if (currentDatasetId === datasetAtStart) scheduleWeekSave(weekId); // image meta lives in the week document now
    } catch {
      // metadata is best-effort; the image itself is already saved
    }

    // Create and save optimised thumbnail for the grid ONLY. The blob
    // is cached; its object URL is created lazily by getStoredThumb for
    // visible rows (perf step 7).
    try {
      const thumb = await createThumbnail(blob);
      if (thumb && thumb instanceof Blob && !imgEpochStaleByKey(kImg, epoch)) {
        memCache.set(kThumb, thumb);
        await set(kThumb, thumb);
        thumbKnown.add(kThumb); // round-2 improvement 4
        cancelThumbEviction(weekId, dayName); // a fresh thumb just landed
      }
    } catch (e) {
      console.warn('Could not generate thumbnail:', e);
    }

    // Medium tier (1600px, detail page) — generated in the background via
    // the worker so the upload itself returns immediately. The detail page
    // falls back to the full image until it lands, and generates it on
    // demand if it is still missing.
    createMedium(blob).then((mBlob) => {
      if (mBlob && mBlob instanceof Blob && mBlob !== blob && !imgEpochStaleByKey(kImg, epoch)) {
        const url = URL.createObjectURL(mBlob);
        if (currentDatasetId === datasetAtStart) cacheMediumUrl(weekId, dayName, url);
        else revokeBlobUrl(url);
        set(kMed, mBlob).catch(() => {});
      }
    }).catch(() => {});
  }

  return displayUrl;
};

export const clearStoredImg = (weekId, dayName) =>
  chainImgWrite(weekId, dayName, () => clearStoredImgInner(weekId, dayName));
const clearStoredImgInner = async (weekId, dayName) => {
  bumpImgEpoch(weekId, dayName); // scan fix #1: same delete shape as setStoredImg
  revokeBlobUrl(memCache.get(imgKey(weekId, dayName)));
  revokeThumbUrl(weekId, dayName);
  revokeBlobUrl(memCache.get(medKey(weekId, dayName)));
  memCache.delete(imgKey(weekId, dayName));
  memCache.delete(thumbKey(weekId, dayName));
  memCache.delete(medKey(weekId, dayName));
  mediumLru.delete(medKey(weekId, dayName)); // perf 2
  memCache.delete(metaKey(weekId, dayName));
  thumbKnown.delete(thumbKey(weekId, dayName)); // round-2 improvement 4
  cancelThumbEviction(weekId, dayName);
  scheduleWeekSave(weekId); // image meta lives in the week document now
  // Awaited, same as setStoredImg's delete path: a reload must not be
  // able to resurrect the deleted chart. (No callers right now — the
  // chart delete goes through setStoredImg — but the export stays safe.)
  await Promise.all([
    del(imgKey(weekId, dayName)),
    del(thumbKey(weekId, dayName)),
    del(medKey(weekId, dayName)),
  ]);
};

export const resolveImg = (weekId, dayName, staticImg) => {
  const stored = memCache.get(imgKey(weekId, dayName));
  if (stored === 'DELETED') return null;
  return stored ?? staticImg ?? null;
};

export const resolveImgAsync = async (weekId, dayName, staticImg) => {
  // Sync first (already-cached full image), then fall back to an async
  // IndexedDB load of the FULL image — never silently return the 480px
  // thumbnail as if it were the full image. Previously this just called
  // resolveImg(), so callers that used it still got the thumbnail.
  const sync = resolveImg(weekId, dayName, null);
  if (sync) return sync;
  const asyncImg = await getStoredImgAsync(weekId, dayName);
  return asyncImg ?? staticImg ?? null;
};

export const fileToDataUrl = async (file) => {
  // LOSSLESS by design. This used to be a plain FileReader pass-through
  // (initial commit + 753f9cc). 8794d9b routed it through
  // browser-image-compression { maxSizeMB: 1, maxWidthOrHeight: 1920 },
  // which downscaled any screenshot wider than 1920px and re-encoded it
  // lossily on EVERY upload — and the compressed result was then stored,
  // so the original quality was unrecoverable. Do not re-add compression
  // here: the grid thumbnail is generated separately by createThumbnail().
  // Kept async + data-URL shaped so Quill note embeds (which store HTML
  // strings) keep working; chart uploads should pass the File/Blob
  // directly to setStoredImg() instead, which stores the Blob as-is.
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => resolve(e.target.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
};

/* ─── Remarks (stored as HTML string) ─── */
export const getRemarks = (weekId) => memCache.get(remKey(weekId));
export const setRemarks = (weekId, html) => {
  if (html != null) {
    memCache.set(remKey(weekId), html);
  } else {
    memCache.delete(remKey(weekId));
  }
  scheduleWeekSave(weekId); // remarks live in the week document now
};

/** Extract plain text from stored innerHTML (for search) */
export const getRemarksText = (weekId, fallback = '') => {
  const html = getRemarks(weekId) ?? fallback;
  if (!html) return '';
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
};

/** First N non-empty lines of the remarks, for the front-page cell.
    Quill stores one <p> per line, so block ends and <br> are the line
    breaks; the rest of the markup is stripped. Blank lines don't count. */
/** First N non-empty lines of remarks HTML — pure form, so the
 *  All-years stack can preview other datasets' remarks straight from
 *  their week documents. */
const remarksPreviewFromHtml = (html, maxLines = 5) => {
  if (!html) return '';
  // Scan fix #29: the entity decoding here used to run in a different
  // order than the shared decodeHtmlEntities (&amp; before &lt;), so
  // '&amp;lt;' previewed as '<' while search saw '&lt;'. Strip tags
  // first (so a literal '&lt;div&gt;' in the text never becomes a tag),
  // then decode with the shared helper.
  const lines = decodeHtmlEntities(String(html)
    .replace(/<(p|div|li|h[1-6]|blockquote)[^>]*>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ''))
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, maxLines);
  return lines.join('\n');
};

export const getRemarksPreview = (weekId, fallback = '', maxLines = 5) =>
  remarksPreviewFromHtml(getRemarks(weekId) ?? fallback, maxLines);

/* ─── Week label overrides ─── */
export const getWeekLabel = (weekId) => {
  const obj = memCache.get(wlblKey(weekId));
  return obj != null && (typeof obj === 'object' || typeof obj === 'string') ? obj : null;
};
export const setWeekLabel = (weekId, obj) => {
  memCache.set(wlblKey(weekId), obj);
  scheduleWeekSave(weekId); // the label lives in the week document now
};

/* ─── User-added extra weeks ─── */
// Scan fix #2: a non-array stored value (damaged storage/import) used
// to throw in getTradeById's .find and the journal's spread — treat it
// as "no extra weeks" instead of crashing the render.
export const getExtraWeeks = () => {
  const v = memCache.get(extraWeeksKey());
  return Array.isArray(v) ? v : [];
};
export const setExtraWeeks = async (weeks) => {
  // A week id recreated after deletion must save again (round 10:
  // the dead marker is scoped dataset|week and cleared on recreate).
  for (const w of weeks ?? []) if (w?.id != null) weekSaveDead.delete(weekSaveKey(w.id));
  memCache.set(extraWeeksKey(), weeks);
  // Awaited: adding a week then reloading in the same instant used to
  // lose the new week — the set was still in flight.
  await set(extraWeeksKey(), weeks);
};

export const deleteWeekData = async (weekId) => {
  // MED12 (round 8): snapshot the week's metadata first. The dead
  // marker used to be added before any await and never removed, so
  // one failed delete made every later save for this week a silent
  // no-op (scheduleWeekSave returns early) for the rest of the
  // session, with the memCache already cleared.
  const metaKeys = [wlblKey(weekId), remKey(weekId),
    ...DAYS.flatMap((d) => [notesKey(weekId, d), tagsKey(weekId, d), metaKey(weekId, d),
      dateKey(weekId, d), rulesKey(weekId, d), annKey(weekId, d)])];
  const snapshot = new Map(metaKeys.filter((k) => memCache.has(k)).map((k) => [k, memCache.get(k)]));
  const thumbKnownBefore = DAYS.filter((d) => thumbKnown.has(thumbKey(weekId, d)));
  const datasetId = currentDatasetId;
  const saveKey = weekSaveKey(weekId, datasetId);
  const extrasBefore = weekDocExtras.get(saveKey);
  // Round 10 HIGH6: full IndexedDB snapshot (doc, legacy keys,
  // annotations, chart tiers) so a failed delete rolls back WHOLE —
  // the old rollback restored metadata only, annotation rows and
  // images deleted before the failure stayed deleted.
  const idbKeys = [wkKey(weekId), wlblKey(weekId), remKey(weekId),
    ...DAYS.flatMap((d) => [notesKey(weekId, d), tagsKey(weekId, d), metaKey(weekId, d),
      dateKey(weekId, d), rulesKey(weekId, d), annKey(weekId, d),
      imgKey(weekId, d), thumbKey(weekId, d), medKey(weekId, d)])];
  let idbSnapshot = [];
  try {
    idbSnapshot = await Promise.all(idbKeys.map(async (k) => [k, await get(k)]));
  } catch { idbSnapshot = []; }
  try {
  // Mark the week dead FIRST: a save queued by an earlier edit must not
  // resurrect the document after this delete (and any in-flight write
  // loses to this del by IndexedDB transaction order).
  weekSaveDead.add(saveKey);
  // Stability round 4: drop the week's save state too — a failed save
  // left `failed` set forever, blocking every dataset switch for the
  // rest of the session even though the week no longer exists.
  const saveTimer = weekSaveTimers.get(saveKey);
  if (saveTimer != null) { clearTimeout(saveTimer); weekSaveTimers.delete(saveKey); }
  const pendingSave = weekSaveState.get(saveKey);
  if (weekSaveState.delete(saveKey)) notifyWeekSaveStatus();
  // Await in-flight chains before deleting (round 10): a queued week
  // save, annotation write or chart upload landing after the dels
  // resurrects the week. Dead marker + epoch bumps make queued
  // steps drop; awaiting settles the ones already writing.
  for (const d of DAYS) bumpImgEpoch(weekId, d);
  await Promise.allSettled([
    pendingSave?.chain ?? Promise.resolve(),
    ...DAYS.map((d) => annSaveChains.get(annKey(weekId, d)) ?? Promise.resolve()),
    ...DAYS.map((d) => imgWriteChains.get(imgKey(weekId, d)) ?? Promise.resolve()),
  ]);
  // Cancel coalesced annotation writes for this week.
  for (const d of DAYS) {
    const k = annKey(weekId, d);
    const entry = annPending.get(k);
    if (entry) { clearTimeout(entry.timer); annPending.delete(k); entry.resolve(); }
    clearStashEntry(PENDING_ANN_SAVES_KEY, k);
  }
  // A leftover unload-stash entry would replay the document back at
  // the next launch — drop it with the week.
  clearStashEntry(PENDING_WEEK_SAVES_KEY, wkKey(weekId));
  bumpSearchDataVersion(); // the week's searchable text is gone (round-2 improvement 2)
  bumpTagDataVersion(); // its tags are gone from the autocomplete list too
  // Every delete is collected and awaited: the old fire-and-forget dels
  // could still be in flight when the user reloaded, resurrecting the
  // deleted week. The memCache deletes above stay synchronous, so the UI
  // updates instantly; only the IndexedDB confirmation is awaited.
  const dels = [];
  dels.push(del(wkKey(weekId)));
  // Clear week label and remarks (the per-key dels also cover a week
  // whose migration failed and still has old-format keys).
  memCache.delete(wlblKey(weekId));
  dels.push(del(wlblKey(weekId)));
  memCache.delete(remKey(weekId));
  dels.push(del(remKey(weekId)));

  // Clear day notes, images, and tags
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
  days.forEach(dayName => {
    memCache.delete(notesKey(weekId, dayName));
    dels.push(del(notesKey(weekId, dayName)));
    bumpImgEpoch(weekId, dayName); // scan fix #1: an in-flight upload for this day must not resurrect its tiers
    // Scan fix #26: revoke the full-res and medium object URLs before
    // dropping the cache entries (mirror setStoredImg's delete path) —
    // the thumb was already revoked, but these two leaked one URL per
    // deleted chart.
    revokeBlobUrl(memCache.get(imgKey(weekId, dayName)));
    memCache.delete(imgKey(weekId, dayName));
    dels.push(del(imgKey(weekId, dayName)));
    revokeThumbUrl(weekId, dayName);
    memCache.delete(thumbKey(weekId, dayName));
    dels.push(del(thumbKey(weekId, dayName)));
    thumbKnown.delete(thumbKey(weekId, dayName)); // round-2 improvement 4
    revokeGroupThumbFor(weekId, dayName); // M1: the group / All-years view must not keep showing the deleted chart
    cancelThumbEviction(weekId, dayName);
    revokeBlobUrl(memCache.get(medKey(weekId, dayName)));
    memCache.delete(medKey(weekId, dayName));
    mediumLru.delete(medKey(weekId, dayName)); // perf 2
    dels.push(del(medKey(weekId, dayName)));
    memCache.delete(metaKey(weekId, dayName));
    dels.push(del(metaKey(weekId, dayName)));
    memCache.delete(tagsKey(weekId, dayName));
    dels.push(del(tagsKey(weekId, dayName)));
    memCache.delete(annKey(weekId, dayName));
    dels.push(del(annKey(weekId, dayName)));
    memCache.delete(dateKey(weekId, dayName));
    dels.push(del(dateKey(weekId, dayName)));
    memCache.delete(rulesKey(weekId, dayName)); // scores live in the week doc; cache must not outlive it
  });
  await Promise.all(dels);
  } catch (e) {
    // Roll back (MED12): un-mark the week so later saves work again,
    // restore any metadata the delete cleared (a value edited during
    // the delete wins), and queue a save so a partially-deleted
    // document is rewritten whole. Image URLs were revoked and are
    // not restored — they reload from IndexedDB on demand if their
    // rows survived.
    weekSaveDead.delete(saveKey);
    for (const [k, v] of snapshot) if (!memCache.has(k)) memCache.set(k, v);
    if (extrasBefore) weekDocExtras.set(saveKey, extrasBefore);
    // Restore every IndexedDB row the partial delete removed.
    await Promise.allSettled(idbSnapshot.map(([k, v]) => (v === undefined ? del(k) : set(k, v))));
    for (const d of thumbKnownBefore) thumbKnown.add(thumbKey(weekId, d));
    bumpSearchDataVersion();
    bumpTagDataVersion();
    scheduleWeekSave(weekId);
    throw e;
  }
  // The week is gone: drop its annotation-chain records so a
  // previously failed mark write cannot fail every later export
  // (MED5 chains now retain their rejection).
  for (const d of DAYS) annSaveChains.delete(annKey(weekId, d));
  weekDocExtras.delete(saveKey);
};

/* ─── Cell day notes (stored as HTML string) ─── */
export const getNotes = (weekId, dayName) => memCache.get(notesKey(weekId, dayName));
export const setNotes = (weekId, dayName, html) => {
  if (html) {
    memCache.set(notesKey(weekId, dayName), html);
  } else {
    memCache.delete(notesKey(weekId, dayName));
  }
  scheduleWeekSave(weekId); // notes live in the week document now
};

/** Decode the HTML entities Quill emits in stored notes/remarks HTML
 *  (plain spaces re-serialised as &nbsp;, literal & < > " ' as entities).
 *  Plain regex decode — no DOM — so it stays pure and works in vitest.
 *  &amp; is decoded LAST so a literal "&nbsp;" typed by the user
 *  (stored as &amp;nbsp;) decodes exactly once, to the literal text
 *  "&nbsp;", not to a space. */
export const decodeHtmlEntities = (html) => html
  .replace(/&nbsp;/g, ' ')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&#39;|&apos;/g, "'")
  .replace(/&amp;/g, '&');

/** Normalised form of stored rich-text HTML for equality checks: entities
 *  decoded, whitespace collapsed, and Quill's empty document (<p><br></p>)
 *  treated as ''. Two values that differ only by Quill's mount
 *  re-serialisation (plain spaces → &nbsp;) normalise identically, so a
 *  read-only editor visit can be told apart from a real edit. The empty
 *  check looks at TEXT plus media: an image-only document has no text
 *  either, but it must NOT normalise to '' — pasting a picture into empty
 *  notes is a real edit and must save (an earlier version of this helper
 *  collapsed it to '' and silently dropped the paste). */
export const normalizeRichTextHtml = (html) => {
  const decoded = decodeHtmlEntities(html ?? '');
  const text = decoded.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  const hasMedia = /<(img|video|iframe)\b/i.test(decoded);
  if (!text && !hasMedia) return '';
  return decoded.replace(/\s+/g, ' ').trim();
};

/** Plain text extracted from stored notes HTML (for search). Tags are
 *  stripped BEFORE entities are decoded, so a literal "<" typed by the
 *  user (stored as &lt;) survives as "<" in the text instead of being
 *  eaten as a tag. */
export const getNotesText = (weekId, dayName, fallback = '') => {
  const html = getNotes(weekId, dayName) ?? fallback;
  if (!html || typeof html !== 'string') return '';
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
};

/* ─── Rule-adherence scores (per day) ───
   One map per day: { [ruleId]: 1 | -1 } — followed (+1) or broke (−1);
   a missing key means N/A. Stored like tags (memCache + week document),
   so backup/export picks the key up automatically (sb_ds_ prefix).
   The rule list itself lives in src/data/rules.js. */
const rulesKey = (weekId, dayName) => `${dsPrefix()}rules_${weekId}_${dayName}`;
export const getRuleScores = (weekId, dayName) => memCache.get(rulesKey(weekId, dayName)) ?? {};
export const setRuleScores = (weekId, dayName, scores) => {
  const answered = scores ? Object.values(scores).filter((v) => v === 1 || v === -1).length : 0;
  if (answered > 0) {
    memCache.set(rulesKey(weekId, dayName), scores);
  } else {
    memCache.delete(rulesKey(weekId, dayName));
  }
  scheduleWeekSave(weekId); // scores live in the week document now
};

/* ─── Evaluation parameters (the user's own list, one set per dataset) ───
   The parameter set is global, not per-day: [{ id, short, label, points }].
   Stored directly (annotations pattern), not in the week document.
   Absent → the six draft defaults; an explicitly empty list stays empty,
   so deleting every parameter is a real (persisted) choice, not a reset. */
const paramsKey = () => `${dsPrefix()}eval_params`;
// Stability round 4: entry shapes too — a damaged/imported [null] or
// non-numeric points crashed/NaN'd every Evaluation face.
const validParams = (stored) => (Array.isArray(stored)
  ? stored.filter((p) => p && typeof p === 'object' && typeof p.id === 'string')
    .map((p) => ({ ...p, points: Number.isFinite(p.points) ? p.points : 1 }))
  : null);
export const getParameters = () => validParams(memCache.get(paramsKey())) ?? DEFAULT_PARAMS;
/** The parameter set of any dataset (not just the current one) — the
    cross-year views need the set each shown week belongs to. */
export const getParametersFor = async (datasetId) => {
  if (datasetId === getCurrentDataset()?.id) return getParameters();
  const stored = await get(`sb_ds_${datasetId}__eval_params`).catch(() => null);
  return validParams(stored) ?? DEFAULT_PARAMS;
};
export const setParameters = async (params) => {
  bumpSearchDataVersion(); // round 11: scans carry params; invalidate cache
  memCache.set(paramsKey(), params);
  await set(paramsKey(), params);
};

/* ─── Trade Tags (Array of strings) ─── */
export const getTags = (weekId, dayName) => {
  const stored = memCache.get(tagsKey(weekId, dayName));
  return Array.isArray(stored) ? stored.filter((x) => typeof x === 'string') : [];
};
export const setTags = (weekId, dayName, tags) => {
  bumpTagDataVersion(); // the autocomplete tag list may have changed
  if (tags && tags.length > 0) {
    memCache.set(tagsKey(weekId, dayName), tags);
  } else {
    memCache.delete(tagsKey(weekId, dayName));
  }
  scheduleWeekSave(weekId); // tags live in the week document now
};

/* ─── Chart Annotations (lightbox, per day) ───
   One JSON array per day: [{ id, type, x, y, text? }] with x/y in % of
   the displayed picture. Types: 'line' | 'arrow-green-up' |
   'arrow-green-down' | 'arrow-red-up' | 'arrow-red-down' |
   'arrow-yellow' | 'comment'. Stored like tags (memCache + IndexedDB),
   so backup/export picks the key up automatically (sb_ds_ prefix). */
const annKey = (weekId, dayName) => `${dsPrefix()}ann_${weekId}_${dayName}`;
export const getAnnotations = (weekId, dayName) => {
  const stored = memCache.get(annKey(weekId, dayName));
  if (!Array.isArray(stored)) return [];
  // Stability round 4: drop malformed marks (e.g. pencil points not
  // an array of pairs) — they crashed chart download.
  return stored.filter((a) => a && typeof a === 'object' && typeof a.type === 'string'
    && (a.type !== 'pencil' || (Array.isArray(a.points) && a.points.every((pt) => Array.isArray(pt) && pt.length >= 2))));
};
const annSaveChains = new Map(); // annKey -> chain serialising mark writes
// Round 10 (closes deferred round-8 item): annotation writes are
// COALESCED — comment typing fired one IndexedDB write per keystroke
// on the chain. Now the latest marks per day debounce 300ms and only
// that write lands; the returned promise resolves after it. Pending
// marks are stashed to localStorage on unload and replayed at init,
// so closing mid-typing no longer loses the last marks silently.
const ANN_SAVE_DEBOUNCE_MS = 300;
const PENDING_ANN_SAVES_KEY = 'sb_pending_ann_saves';
const annPending = new Map(); // annKey -> { anns, seq, timer, resolve, reject }
const annSeqs = new Map();
const writeAnnNow = (key, entry) => {
  const gen = saveGeneration;
  const prev = annSaveChains.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(async () => {
    if (gen !== saveGeneration) return;
    if (entry.anns && entry.anns.length > 0) await set(key, entry.anns);
    else await del(key);
    clearStashEntry(PENDING_ANN_SAVES_KEY, key, entry.seq);
  });
  run.catch(() => {});
  annSaveChains.set(key, run);
  return run;
};
const fireAnnPending = (key) => {
  const entry = annPending.get(key);
  if (!entry) return Promise.resolve();
  annPending.delete(key);
  if (entry.timer) clearTimeout(entry.timer);
  const run = writeAnnNow(key, entry);
  run.then(entry.resolve, entry.reject);
  return run;
};
/** Force every coalesced annotation write now (export/wipe/delete). */
const flushPendingAnnotations = async () => {
  await Promise.all([...annPending.keys()].map((k) => fireAnnPending(k)));
  await Promise.allSettled([...annSaveChains.values()]);
};
export const setAnnotations = (weekId, dayName, anns) => {
  const key = annKey(weekId, dayName);
  if (anns && anns.length > 0) memCache.set(key, anns);
  else memCache.delete(key);
  if (datasetWiping()) return Promise.resolve();
  const seq = (annSeqs.get(key) ?? 0) + 1;
  annSeqs.set(key, seq);
  const prevEntry = annPending.get(key);
  if (prevEntry?.timer) clearTimeout(prevEntry.timer);
  return new Promise((resolve, reject) => {
    // A superseded caller resolves with the write that replaced it.
    const entry = {
      anns, seq, timer: null,
      resolve: () => { prevEntry?.resolve(); resolve(); },
      reject: (e) => { prevEntry?.reject(e); reject(e); },
    };
    entry.timer = setTimeout(() => fireAnnPending(key), ANN_SAVE_DEBOUNCE_MS);
    annPending.set(key, entry);
  });
};
const stashPendingAnnSync = () => {
  if (annPending.size === 0) return;
  const updates = {};
  for (const [key, entry] of annPending) {
    updates[key] = { value: entry.anns?.length ? entry.anns : null, seq: entry.seq, ts: Date.now() };
  }
  mergeStashEntries(PENDING_ANN_SAVES_KEY, updates);
};
const replayPendingAnnSaves = async (registeredIds = null) => {
  try {
    const entries = readStashEntries(PENDING_ANN_SAVES_KEY);
    if (Object.keys(entries).length === 0) return;
    for (const [key, e] of Object.entries(entries)) {
      const m = typeof key === 'string'
        && key.match(/^sb_ds_(.+)__ann_(.+)_(Monday|Tuesday|Wednesday|Thursday|Friday)$/);
      if (!m) continue;
      if (registeredIds && !registeredIds.has(m[1])) continue;
      if (e.value === null) await del(key);
      else if (Array.isArray(e.value)) await set(key, e.value);
    }
    writeStashEntries(PENDING_ANN_SAVES_KEY, {});
  } catch (e) {
    console.warn('pending annotation replay failed:', e);
  }
};
let annSaveFlushRegistered = false;
const setupAnnSaveFlush = () => {
  if (annSaveFlushRegistered || typeof window === 'undefined' || typeof document === 'undefined') return;
  annSaveFlushRegistered = true;
  const flush = () => {
    stashPendingAnnSync();
    for (const key of [...annPending.keys()]) fireAnnPending(key);
  };
  window.addEventListener('beforeunload', flush);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush();
  });
};

/* ─── Trade Dates (String: yyyy-mm-dd) ─── */
export const getTradeDate = (weekId, dayName) => memCache.get(dateKey(weekId, dayName)) ?? '';
export const isValidTradeDate = (dateStr) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr ?? ''));
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return mo >= 1 && mo <= 12 && d >= 1 && d <= new Date(y, mo, 0).getDate();
};
export const setTradeDate = (weekId, dayName, dateStr) => {
  // Round 12: never store an impossible date (2026-02-30).
  if (dateStr && !isValidTradeDate(dateStr)) return;
  if (dateStr) {
    memCache.set(dateKey(weekId, dayName), dateStr);
  } else {
    memCache.delete(dateKey(weekId, dayName));
  }
  scheduleWeekSave(weekId); // the date lives in the week document now
};

/* ─── Search index (round-2 improvement 2) ─── */

// Bumped by every writer that can change searchable text, so the cached
// index below is rebuilt at most once per data change instead of once
// per search. All week-doc writers funnel through scheduleWeekSave;
// initStorage covers import / dataset switch / format, and
// deleteWeekData covers week removal.
let searchDataVersion = 0;
const bumpSearchDataVersion = () => { searchDataVersion++; };
// The autocomplete tag list has its OWN version, bumped only when tags
// can actually change (setTags, week delete, reload). It used to ride
// searchDataVersion, which bumps on every week-doc save — so editing
// notes, then focusing search, rescanned every week doc in every year
// just to rebuild an unchanged tag list.
let tagDataVersion = 0;
const bumpTagDataVersion = () => { tagDataVersion++; };

let searchIndexCache = null; // { version, trades, index }

// Search autocomplete (2026-12-20): every distinct tag across all
// years of the current index, with day counts, most-used first.
// Cached by data version; week docs read in batches.
let tagListCache = null; // { version, index, promise }

/* ─── Cross-dataset scans over unmigrated datasets (round 8 MED6) ───
 * Week-doc migration runs for the CURRENT dataset only (initStorage),
 * so another year/index that has not been opened since the week-doc
 * format landed still holds old per-key metadata (notes_/tags_/rem_/
 * wlbl_/date_/meta_). Scans that read wk_ documents only silently
 * missed every such day — groups, All-years and tag autocomplete
 * under-reported until that dataset happened to be opened. The scans
 * now merge the legacy keys in (read-only; no migrate-on-scan write
 * race), with the week document winning per field, exactly as
 * initStorage's plain-keys-then-documents load does. */
const parseLegacyScanKey = (key) => {
  let m = /^sb_ds_([^_]+(?:_[^_]+)*?)__(rem|wlbl)_(.+)$/.exec(key);
  if (m) return { datasetId: m[1], field: m[2], weekId: m[3], day: null };
  m = /^sb_ds_([^_]+(?:_[^_]+)*?)__(notes|tags|meta|date|rules)_(.+)_(Monday|Tuesday|Wednesday|Thursday|Friday)$/.exec(key);
  if (m) return { datasetId: m[1], field: m[2], weekId: m[3], day: m[4] };
  return null;
};
/** Merged week documents for the given datasets (null = all):
 *  Map<`${datasetId}|${weekId}`, { datasetId, weekId, doc }>. */
const loadMergedWeekDocs = async (allKeys, datasetIds = null) => {
  const wanted = datasetIds ? new Set(datasetIds) : null;
  const wkEntries = [];
  const legacyEntries = [];
  for (const k of allKeys) {
    if (typeof k !== 'string') continue;
    const wm = /^sb_ds_([^_]+(?:_[^_]+)*?)__wk_(.+)$/.exec(k);
    if (wm) {
      if (!wanted || wanted.has(wm[1])) wkEntries.push([k, wm[1], wm[2]]);
      continue;
    }
    const legacy = parseLegacyScanKey(k);
    if (legacy && (!wanted || wanted.has(legacy.datasetId))) legacyEntries.push([k, legacy]);
  }
  const prefetched = await batchedGet([...wkEntries.map(([k]) => k), ...legacyEntries.map(([k]) => k)]);
  const byWeek = new Map();
  const entryFor = (datasetId, weekId) => {
    const id = `${datasetId}|${weekId}`;
    let e = byWeek.get(id);
    if (!e) { e = { datasetId, weekId, doc: { days: {} } }; byWeek.set(id, e); }
    return e;
  };
  // Legacy first, documents overwrite per field (document wins).
  for (const [k, legacy] of legacyEntries) {
    const val = prefetched.get(k);
    if (val == null) continue;
    const { doc } = entryFor(legacy.datasetId, legacy.weekId);
    if (legacy.field === 'rem') { if (typeof val === 'string') doc.remarks = val; }
    else if (legacy.field === 'wlbl') doc.label = val;
    else {
      const d = doc.days[legacy.day] ?? {};
      d[legacy.field] = val;
      doc.days[legacy.day] = d;
    }
  }
  for (const [k, datasetId, weekId] of wkEntries) {
    const stored = prefetched.get(k);
    if (!stored || typeof stored !== 'object') continue;
    const { doc } = entryFor(datasetId, weekId);
    if (stored.label != null) doc.label = stored.label;
    if (typeof stored.remarks === 'string') doc.remarks = stored.remarks;
    const days = stored.days && typeof stored.days === 'object' ? stored.days : {};
    for (const [day, d] of Object.entries(days)) {
      if (!d || typeof d !== 'object') continue;
      doc.days[day] = { ...(doc.days[day] ?? {}), ...d };
    }
  }
  // A legacy key whose value was null/empty-shape may have created an
  // entry with no content; keep it only if it carries something, so
  // empty shells do not become phantom weeks in the scans.
  for (const [id, e] of byWeek) {
    if (e.doc.label == null && e.doc.remarks == null && Object.keys(e.doc.days).length === 0) {
      byWeek.delete(id);
    }
  }
  return byWeek;
};
/** extra_weeks entries by `${datasetId}|${weekId}` (LOW38 label fallback). */
const loadExtraWeeksMap = async (datasets) => {
  const map = new Map();
  const byDataset = new Map();
  const prefetched = await batchedGet(datasets.map((ds) => `sb_ds_${ds.id}__extra_weeks`));
  for (const ds of datasets) {
    const extra = prefetched.get(`sb_ds_${ds.id}__extra_weeks`);
    const list = Array.isArray(extra) ? extra : [];
    byDataset.set(ds.id, list);
    for (const w of list) {
      if (w && typeof w === 'object' && typeof w.id === 'string') map.set(`${ds.id}|${w.id}`, w);
    }
  }
  return { map, byDataset };
};

export const collectIndexTags = () => {
  const index = getCurrentDataset().index;
  if (tagListCache && tagListCache.version === tagDataVersion && tagListCache.index === index) {
    return tagListCache.promise;
  }
  const promise = (async () => {
    await flushAllWeekDocs(); // tags added seconds ago must be included
    const counts = new Map();
    const ids = getDatasets().filter((d) => d.index === index).map((d) => d.id);
    const allKeys = await keys();
    // MED6: include unmigrated old-format datasets' tags too.
    const merged = await loadMergedWeekDocs(allKeys, ids);
    for (const { doc } of merged.values()) {
      for (const day of Object.values(doc.days ?? {})) {
        for (const tag of (Array.isArray(day?.tags) ? day.tags : [])) {
          const name = String(tag).trim();
          if (name && !/[\s+,()=]/.test(name)) counts.set(name.toLowerCase(), (counts.get(name.toLowerCase()) ?? 0) + 1);
        }
      }
    }
    return [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  })();
  tagListCache = { version: tagDataVersion, index, promise };
  promise.catch(() => { if (tagListCache?.promise === promise) tagListCache = null; });
  return promise;
};
/**
 * Lowercased search index over the given trades, cached by data version
 * + trades reference. The journal's row filter and highlight used to
 * re-run two regexes per note/remark (and re-lowercase every haystack)
 * on EVERY search commit — and twice per commit, once for the filter and
 * once for the highlights. Now the regexes + lowercasing run once per
 * data change; each search is just cheap `includes()` on the cached
 * strings. Fields are kept separate (label start/end, notes, tags) so a
 * query can never match across a join boundary the old code couldn't
 * match — results are identical to the unindexed search.
 */
export const getSearchIndex = (trades) => {
  if (searchIndexCache && searchIndexCache.version === searchDataVersion && searchIndexCache.trades === trades) {
    return searchIndexCache.index;
  }
  const index = trades.map((t) => {
    // Scan fix #2: a non-object stored label (damaged storage) used to
    // throw on lbl.weekStart.toLowerCase() during render — with no error
    // boundary, a blank page. Fall back to the trade's own dates.
    const rawLbl = getWeekLabel(t.id);
    const lbl = rawLbl && typeof rawLbl === 'object' ? rawLbl : {};
    const labelStart = (typeof lbl.weekStart === 'string' ? lbl.weekStart : t.weekStart ?? '').toLowerCase();
    const labelEnd = (typeof lbl.weekEnd === 'string' ? lbl.weekEnd : t.weekEnd ?? '').toLowerCase();
    const days = {};
    for (const d of (Array.isArray(t.days) ? t.days : [])) {
      days[d.day] = {
        notes: getNotesText(t.id, d.day, d.notes ?? '').toLowerCase(),
        tags: getTags(t.id, d.day).map((tag) => tag.toLowerCase()),
      };
    }
    return {
      id: t.id,
      labelStart,
      labelEnd,
      remarks: getRemarksText(t.id, t.remarks ?? '').toLowerCase(),
      days,
    };
  });
  searchIndexCache = { version: searchDataVersion, trades, index };
  return index;
};

/** Plain searchable text from a week document's stored notes HTML —
 *  same strip-tags-then-decode as getNotesText, but pure (the scan
 *  reads other datasets' documents straight from IndexedDB, never
 *  from the current dataset's memCache).
 */
const plainTextFromHtml = (html) =>
  decodeHtmlEntities(String(html ?? '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Every day in the database matching a parsed search query (or every
 * day at all when parsed is null), grouped by dataset + week, most
 * recent first. Reads each dataset's week documents straight from
 * IndexedDB (other datasets are never in memCache) and matches with
 * the same dayMatchesQuery the search bar uses, so a group, a search
 * and the All-years view mean exactly the same thing.
 *   scanDays({ index })           — every day of one index, all years
 *   scanDays({ parsed })          — every day matching a query, all indexes
 *   scanDays({ index, parsed })   — matching days of one index
 * With no query, each week expands to all five days (missing days are
 * empty), and weeks that hold no metadata yet (a fresh empty week)
 * are included from the dataset's extra_weeks list — otherwise the
 * All-years view would hide a week the moment it is added. Returns:
 *   [{ dataset, datasetId, weekId, label, days: [{ day, tags, date, hasChart, notes, remarks }] }]
 * The notes/remarks fields (lowercased plain text) are what scanGroupCounts
 * buckets on (L8); the All-years/group views ignore them.
 */
const batchedGet = async (ks) => {
  const out = new Map();
  for (let i = 0; i < ks.length; i += 50) {
    const vals = await Promise.all(ks.slice(i, i + 50).map((k) => get(k).catch(() => null)));
    ks.slice(i, i + 50).forEach((k, j) => out.set(k, vals[j]));
  }
  return out;
};

const scanDaysInner = async ({ index = null, parsed = null } = {}) => {
  // MED10 (round 8): flush pending week saves first — group scans and
  // counts read IndexedDB, so a tag typed seconds ago (still in the
  // 500ms debounce) used to be invisible to membership/counts. The
  // flush is cheap when nothing is pending (see flushAllWeekDocs).
  await flushAllWeekDocs();
  const allKeys = await keys();
  // hasChart from actual image/thumbnail keys, like scanIndexStack
  // (stability round 4 — meta-only hid legacy charts).
  const chartKeys = new Set(allKeys.filter((k) => typeof k === 'string' && /^sb_ds_.+__(img|thumb)_.+_(Monday|Tuesday|Wednesday|Thursday|Friday)$/.test(k)));
  const datasets = getDatasets();
  const datasetFor = (id) => datasets.find((d) => d.id === id) ?? null;
  const relevant = datasets.filter((ds) => index === null || ds.index === index);
  // MED6: merged wk_ + legacy old-format metadata, so unmigrated
  // datasets are scanned too. LOW38: extra_weeks for date labels.
  const [merged, extraWeeks] = await Promise.all([
    loadMergedWeekDocs(allKeys, relevant.map((ds) => ds.id)),
    loadExtraWeeksMap(relevant),
  ]);
  const byWeek = new Map();
  for (const { datasetId, weekId, doc } of merged.values()) {
    const ds = datasetFor(datasetId);
    if (!ds) continue; // orphan week doc of an unregistered dataset
    if (index !== null && ds.index !== index) continue;
    const lbl = doc.label && typeof doc.label === 'object' ? doc.label : {};
    const extra = extraWeeks.map.get(`${datasetId}|${weekId}`);
    // LOW38: dates that live only in extra_weeks (no label override
    // was ever saved) still label the group row.
    const weekStart = typeof lbl.weekStart === 'string' && lbl.weekStart ? lbl.weekStart
      : typeof doc.label === 'string' && doc.label ? doc.label
      : typeof extra?.weekStart === 'string' ? extra.weekStart : '';
    const weekEnd = typeof lbl.weekEnd === 'string' && lbl.weekEnd ? lbl.weekEnd
      : typeof extra?.weekEnd === 'string' ? extra.weekEnd : '';
    const label = `${weekStart}${weekEnd ? ` – ${weekEnd}` : ''}`;
    const remarks = plainTextFromHtml(doc.remarks ?? '');
    const days = doc.days && typeof doc.days === 'object' ? doc.days : {};
    const entry = {
      dataset: ds,
      datasetId,
      weekId,
      label,
      days: [],
    };
    for (const [dayName, d] of Object.entries(days)) {
      if (!DAYS.includes(dayName)) continue; // malformed doc: no Sat/Sun cells
      if (!d || typeof d !== 'object') continue;
      const dayEntry = {
        tags: Array.isArray(d.tags) ? d.tags.map((t) => String(t).toLowerCase()) : [],
        notes: plainTextFromHtml(d.notes ?? ''),
        remarks,
      };
      if (parsed && !dayMatchesQuery(parsed, dayEntry)) continue;
      entry.days.push({
        day: dayName,
        tags: Array.isArray(d.tags) ? d.tags : [],
        date: typeof d.date === 'string' ? d.date : '',
        hasChart: d.meta != null
          || chartKeys.has(`sb_ds_${datasetId}__img_${weekId}_${dayName}`)
          || chartKeys.has(`sb_ds_${datasetId}__thumb_${weekId}_${dayName}`),
        notes: dayEntry.notes,
        remarks: dayEntry.remarks,
        // Matching-cells search (2026-12-22): day-level match (rem
        // terms dropped) so Groups can slot the cell under its
        // weekday and gap the rest; rem-only weeks match no day.
        matched: parsed ? dayOutlineMatchesQuery(parsed, dayEntry) : true,
        rules: (d.rules && typeof d.rules === 'object') ? d.rules : {},
      });
    }
    // Stability round 4: a remarks-only week (no day documents) must
    // still match a rem= query — synthesise its days like the
    // no-query expansion does.
    if (parsed && entry.days.length === 0 && remarks
      && dayMatchesQuery(parsed, { tags: [], notes: '', remarks })) {
      for (const dayName of DAYS) {
        entry.days.push({
          day: dayName, tags: [], date: '', remarks, rules: {}, matched: false, notes: '',
          hasChart: chartKeys.has(`sb_ds_${datasetId}__img_${weekId}_${dayName}`)
            || chartKeys.has(`sb_ds_${datasetId}__thumb_${weekId}_${dayName}`),
        });
      }
    }
    // No-query scans keep remarks/label-only weeks too (the expansion
    // below fills their days); query scans keep only matches.
    if (entry.days.length > 0 || !parsed) byWeek.set(`${datasetId}|${weekId}`, entry);
  }
  if (!parsed) {
    // No query: include fresh empty weeks (no week document yet) from
    // each dataset's extra_weeks, and expand every week to all five
    // days, so the All-years view looks like the grid.
    for (const ds of relevant) {
      for (const w of extraWeeks.byDataset.get(ds.id) ?? []) {
        if (!w || typeof w !== 'object' || typeof w.id !== 'string') continue;
        if (byWeek.has(`${ds.id}|${w.id}`)) continue;
        const lbl = w.weekStart || w.weekEnd ? `${w.weekStart ?? ''}${w.weekEnd ? ` – ${w.weekEnd}` : ''}` : '';
        byWeek.set(`${ds.id}|${w.id}`, {
          dataset: ds,
          datasetId: ds.id,
          weekId: w.id,
          label: lbl,
          days: DAYS.map((day) => ({
            day, tags: [], date: '', notes: '', remarks: '', rules: {},
            hasChart: chartKeys.has(`sb_ds_${ds.id}__img_${w.id}_${day}`)
              || chartKeys.has(`sb_ds_${ds.id}__thumb_${w.id}_${day}`),
          })),
        });
      }
    }
    for (const entry of byWeek.values()) {
      const seen = new Map(entry.days.map((d) => [d.day, d]));
      entry.days = DAYS.map((day) => seen.get(day) ?? {
        day, tags: [], date: '', notes: '', remarks: '', rules: {},
        hasChart: chartKeys.has(`sb_ds_${entry.datasetId}__img_${entry.weekId}_${day}`)
          || chartKeys.has(`sb_ds_${entry.datasetId}__thumb_${entry.weekId}_${day}`),
      });
    }
  }
  const weeks = [...byWeek.values()];
  // Evaluation: each week carries its own dataset's parameter set, so
  // the cross-year cells can render the report face with the right
  // parameters (the set is per dataset, like the scores in the docs).
  const paramsByDataset = new Map();
  for (const w of weeks) {
    if (!paramsByDataset.has(w.datasetId)) paramsByDataset.set(w.datasetId, await getParametersFor(w.datasetId));
    w.params = paramsByDataset.get(w.datasetId);
  }
  const weekDate = (w) => {
    const dates = w.days.map((d) => d.date).filter(Boolean).sort();
    return dates.length ? dates[dates.length - 1] : '';
  };
  // Date order first (newest week first); undated weeks used to fall
  // back to IndexedDB key order — lexical, so Week 1, 2, 11, 101.
  // Natural (numeric-aware) label/id order breaks those ties.
  const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  return weeks.sort((a, b) => weekDate(b).localeCompare(weekDate(a))
    || natural.compare(a.label || a.weekId, b.label || b.weekId)
    || natural.compare(a.weekId, b.weekId));
};

/**
 * All-years stack (2026-12-12): every week row of one index, years
 * stacked as chunks — latest year first, then the previous year below
 * it, and so on — each chunk in the same row order as that year's own
 * view (extra_weeks order; weeks holding a document but missing from
 * extra_weeks follow in their chunk, oldest date first, so nothing is
 * hidden). The All-years view renders these as the normal journal
 * rows, virtualised, instead of the old cross-year panel that
 * rendered every week of every year at once (older years, e.g. 2022,
 * effectively unreachable). Each week carries everything a row needs
 * without touching the current dataset's memCache:
 *   [{ dataset, datasetId, weekId, weekStart, weekEnd, label,
 *      remarksPreview, remarks (lowercase text), params,
 *      days: [{ day, tags, date, hasChart, notes (lowercase), rules }] }]
 * Days always expand to Mon–Fri, like the grid.
 */
const scanIndexStackInner = async (index) => {
  await flushAllWeekDocs(); // MED10: pending edits must show in All-years
  const datasets = getDatasets()
    .filter((d) => d.index === index)
    .sort((a, b) => b.year - a.year);
  const allKeys = await keys();
  // A day has a chart when an image or thumbnail key exists — NOT only
  // when the week doc carries image meta. Legacy/imported charts have
  // the image but no meta; gating on meta hid them in the stack
  // (reported 2026-12-12, "charts not visible for a lot of cells").
  const chartKeys = new Set(allKeys.filter((k) => typeof k === 'string' && /^sb_ds_.+__(img|thumb)_.+_(Monday|Tuesday|Wednesday|Thursday|Friday)$/.test(k)));
  const stack = [];
  // MED6: merged documents (wk_ + legacy) for every year of the index,
  // so an unmigrated year is not blank in the All-years stack.
  const merged = await loadMergedWeekDocs(allKeys, datasets.map((ds) => ds.id));
  for (const ds of datasets) {
    const docs = new Map();
    for (const e of merged.values()) {
      if (e.datasetId === ds.id) docs.set(e.weekId, e.doc);
    }
    const extra = await get(`sb_ds_${ds.id}__extra_weeks`).catch(() => null);
    const ordered = [];
    const seen = new Set();
    if (Array.isArray(extra)) {
      for (const w of extra) {
        if (!w || typeof w !== 'object' || typeof w.id !== 'string' || seen.has(w.id)) continue;
        seen.add(w.id);
        ordered.push({ weekId: w.id, extraWeek: w });
      }
    }
    const docOnly = [...docs.keys()].filter((id) => !seen.has(id));
    const docDate = (id) => {
      const days = docs.get(id)?.days;
      const dates = days && typeof days === 'object'
        ? Object.values(days).map((d) => (d && typeof d.date === 'string' ? d.date : '')).filter(Boolean).sort()
        : [];
      return dates.length ? dates[dates.length - 1] : '';
    };
    docOnly.sort((a, b) => docDate(a).localeCompare(docDate(b)) || a.localeCompare(b));
    for (const id of docOnly) ordered.push({ weekId: id, extraWeek: null });

    const params = await getParametersFor(ds.id);
    for (const { weekId, extraWeek } of ordered) {
      const doc = docs.get(weekId) ?? {};
      const lbl = doc.label && typeof doc.label === 'object' ? doc.label : {};
      const weekStart = typeof lbl.weekStart === 'string' ? lbl.weekStart
        : typeof doc.label === 'string' ? doc.label
        : typeof extraWeek?.weekStart === 'string' ? extraWeek.weekStart : '';
      const weekEnd = typeof lbl.weekEnd === 'string' ? lbl.weekEnd
        : typeof extraWeek?.weekEnd === 'string' ? extraWeek.weekEnd : '';
      const remarksText = plainTextFromHtml(doc.remarks ?? '');
      const docDays = doc.days && typeof doc.days === 'object' ? doc.days : {};
      stack.push({
        dataset: ds,
        datasetId: ds.id,
        weekId,
        weekStart,
        weekEnd,
        label: `${weekStart}${weekEnd ? ` – ${weekEnd}` : ''}`,
        remarksPreview: remarksPreviewFromHtml(doc.remarks ?? ''),
        remarks: remarksText,
        params,
        days: DAYS.map((dayName) => {
          const d = docDays[dayName] && typeof docDays[dayName] === 'object' ? docDays[dayName] : {};
          return {
            day: dayName,
            tags: Array.isArray(d.tags) ? d.tags : [],
            date: typeof d.date === 'string' ? d.date : '',
            hasChart: d.meta != null
              || chartKeys.has(`sb_ds_${ds.id}__img_${weekId}_${dayName}`)
              || chartKeys.has(`sb_ds_${ds.id}__thumb_${weekId}_${dayName}`),
            notes: plainTextFromHtml(d.notes ?? ''),
            remarks: remarksText,
            rules: (d.rules && typeof d.rules === 'object') ? d.rules : {},
          };
        }),
      });
    }
  }
  return stack;
};

/* Round 11 scan caching: group open / All-years / counts used to
 * re-read every week doc from IndexedDB on every open. Results are
 * memoised by searchDataVersion (bumped by every week-doc writer,
 * init/switch/import, week delete) + dataset registry signature;
 * concurrent identical scans share one promise. Callers get a deep
 * clone so mutating a result cannot poison the cache. */
const scanCache = new Map(); // key -> { version, promise }
const cloneScan = (v) => (typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v)));
const cachedScan = (key, run) => {
  const version = searchDataVersion;
  const sig = getDatasets().map((d) => `${d.id}:${d.index}:${d.year}`).join(',');
  const fullKey = `${key}|${sig}`;
  const hit = scanCache.get(fullKey);
  if (hit && hit.version === version) return hit.promise.then(cloneScan);
  const promise = run();
  scanCache.set(fullKey, { version, promise });
  if (scanCache.size > 24) scanCache.delete(scanCache.keys().next().value);
  promise.catch(() => { if (scanCache.get(fullKey)?.promise === promise) scanCache.delete(fullKey); });
  return promise.then(cloneScan);
};
export const scanDays = ({ index = null, parsed = null } = {}) =>
  cachedScan(`days|${index ?? ''}|${parsed ? JSON.stringify(parsed) : ''}`, () => scanDaysInner({ index, parsed }));
export const scanIndexStack = (index) =>
  cachedScan(`stack|${index}`, () => scanIndexStackInner(index));

/** Group membership: every day in every dataset matching a saved query. */
export const scanGroupMatches = (parsed) => scanDays({ parsed });

/**
 * Match counts for every group, from a single database scan (L8).
 * The dropdown used to run one full scan per group; this scans once
 * and buckets each day against every group's query, with exactly the
 * same dayMatchesQuery the per-group scans use. A day with no tags,
 * notes or remarks never matches a non-empty query, and an empty query
 * (parsed null) matches every day — so the counts are identical to
 * running scanGroupMatches once per group.
 *   scanGroupCounts(groups) → { [groupId]: dayCount }
 */
export const scanGroupCounts = async (groups) => {
  const weeks = await scanDays({ parsed: null });
  const parsed = groups.map((g) => parseSearchQuery(g.query));
  const counts = {};
  for (const g of groups) counts[g.id] = 0;
  for (const w of weeks) {
    // Round 12 count semantics: outline days, +1 for a rem-only week.
    const remarks = w.days?.find((d) => d.remarks)?.remarks ?? '';
    for (let i = 0; i < groups.length; i++) {
      if (!parsed[i]) { counts[groups[i].id] += w.days.length; continue; }
      let days = 0;
      for (const d of w.days) {
        if (dayOutlineMatchesQuery(parsed[i], {
          tags: d.tags.map((t) => String(t).toLowerCase()),
          notes: d.notes ?? '', remarks: d.remarks ?? '',
        })) days++;
      }
      counts[groups[i].id] += days > 0 ? days : (remarksMatchQuery(parsed[i], remarks) ? 1 : 0);
    }
  }
  return counts;
};

/* ─── Export / Import helpers ─── */

/**
 * Read a Blob into a data-URL using FileReader.
 * LOSSLESS — does NOT re-compress. Replaces the old fileToDataUrl() call
 * in exports, which was running browser-image-compression on every image
 * and silently degrading quality with each export/import cycle.
 */
const blobToDataURL = (blob) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => resolve(e.target.result);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });

// dataURLtoBlob() is defined (hoisted) near the top of this file so
// getStoredImgAsync / setStoredImg can use it. It replaces the previous
// fetch(dataURL) anti-pattern, which routed every image through the full
// browser network stack (slow, failure-prone, and unable to handle large
// payloads without freezing).

/** Drop every pending-save record and both unload stashes. Called
 *  after import/format wipes: leftovers otherwise resurrect pre-wipe
 *  documents (a pending event timer overwriting the imported grid, a
 *  stash replaying over it at next launch, a deleted week's id in
 *  weekSaveDead making the restored week silently un-saveable). */
const clearAllSaveState = () => {
  saveGeneration++; // queued annotation/event-picture writes belong to wiped data
  thumbGeneration++; // in-flight derivative writes belong to wiped data
  for (const t of weekSaveTimers.values()) clearTimeout(t);
  weekSaveTimers.clear();
  weekSaveState.clear();
  weekSaveDead.clear();
  for (const t of eventSaveTimers.values()) clearTimeout(t);
  eventSaveTimers.clear();
  pendingEventGrids.clear();
  eventSaveState.clear();
  eventSaveChains.clear();
  deletedEventIds.clear();
  // MED5: retained chain rejections belong to the wiped data — a
  // failed mark/picture write from before the wipe must not fail
  // every export after it.
  annSaveChains.clear();
  for (const entry of annPending.values()) { clearTimeout(entry.timer); entry.resolve(); }
  annPending.clear();
  eventImgChains.clear();
  imgWriteChains.clear();
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(PENDING_WEEK_SAVES_KEY);
      localStorage.removeItem(PENDING_EVENT_SAVES_KEY);
      localStorage.removeItem(PENDING_ANN_SAVES_KEY);
    }
  } catch { /* best effort */ }
};
/**
 * MED7 (round 8): refuse a wipe that would discard a FAILED pending
 * save belonging to data the wipe does NOT replace. Format/delete/
 * import used to flush, then clearAllSaveState() unconditionally —
 * a failed event edit (events survive Format), or a failed week edit
 * in the current dataset (survives deleting/importing-over ANOTHER
 * dataset), existed only in memCache/pending state and was silently
 * discarded. Saves belonging to the data being wiped are the user's
 * confirmed destructive choice and are not checked. Everything is
 * flushed/awaited first (a retry may succeed), so only a save that
 * still cannot land blocks the operation, before anything is wiped.
 */
const assertNoCollateralFailedSaves = async ({ week = false, event = false, ann = false, eventImg = false } = {}) => {
  await flushAllWeekDocs();
  await flushPendingEventGrids();
  await flushPendingAnnotations();
  const [annResults, eventImgResults] = await Promise.all([
    Promise.allSettled([...annSaveChains.values()]),
    Promise.allSettled([...eventImgChains.values()]),
  ]);
  const blocked = (week && getFailedWeekSaves().length > 0)
    || (event && getFailedEventSaves().length > 0)
    || (ann && annResults.some((r) => r.status === 'rejected'))
    || (eventImg && eventImgResults.some((r) => r.status === 'rejected'));
  if (blocked) {
    throw new Error('Some recent edits could not be saved (storage error), and this would discard them, so it was cancelled and nothing was changed. Free up disk space and try again.');
  }
};

/** Round 10 HIGH7: clear save state for ONE dataset BEFORE wiping
 *  it, and refuse new saves for it during the wipe (wipingDatasets).
 *  The old order wiped first and cleared after — writes in the
 *  window resurrected keys, and clearAllSaveState discarded other
 *  datasets'/events' pending state. Caller removes the wipe marker. */
const beginDatasetWipe = (datasetId) => {
  wipingDatasets.add(datasetId);
  const prefix = dsPrefix(datasetId);
  for (const [key, st] of [...weekSaveState]) {
    if (st.datasetId !== datasetId) continue;
    const t = weekSaveTimers.get(key);
    if (t != null) { clearTimeout(t); weekSaveTimers.delete(key); }
    weekSaveState.delete(key);
  }
  for (const key of [...weekSaveDead]) {
    if (key.startsWith(`${datasetId}|`)) weekSaveDead.delete(key);
  }
  for (const [key, entry] of [...annPending]) {
    if (!key.startsWith(prefix)) continue;
    clearTimeout(entry.timer);
    annPending.delete(key);
    entry.resolve();
  }
  for (const key of [...annSaveChains.keys()]) if (key.startsWith(prefix)) annSaveChains.delete(key);
  for (const key of [...imgWriteChains.keys()]) if (key.startsWith(prefix)) imgWriteChains.delete(key);
  clearWeekStashByPrefix(prefix);
  // Annotation stash entries for this dataset go too.
  const annEntries = readStashEntries(PENDING_ANN_SAVES_KEY);
  let changed = false;
  for (const k of Object.keys(annEntries)) {
    if (k.startsWith(prefix)) { delete annEntries[k]; changed = true; }
  }
  if (changed) writeStashEntries(PENDING_ANN_SAVES_KEY, annEntries);
  notifyWeekSaveStatus();
};

/** Drop week-stash entries belonging to one dataset prefix (format /
 *  delete of a non-current dataset must not clear other datasets' nets). */
const clearWeekStashByPrefix = (prefix) => {
  const entries = readStashEntries(PENDING_WEEK_SAVES_KEY);
  let changed = false;
  for (const k of Object.keys(entries)) {
    if (k.startsWith(prefix)) { delete entries[k]; changed = true; }
  }
  if (changed) writeStashEntries(PENDING_WEEK_SAVES_KEY, entries);
};

export const exportDatabase = async (onProgress) => {
  // Flush pending week-document saves first, so the backup includes the
  // latest edits (a note typed seconds ago is otherwise still only in
  // the memory cache).
  await flushAllWeekDocs();
  await flushPendingEventGrids(); // the backup must hold the latest event edit too
  await flushPendingAnnotations(); // coalesced marks land before the snapshot
  const chainResults = await Promise.allSettled([...annSaveChains.values(), ...eventImgChains.values(), ...imgWriteChains.values()]);
  if (chainResults.some((r) => r.status === 'rejected')) {
    throw new Error('Some recent marks or event pictures could not be saved, so the backup would be incomplete. Free up disk space and try exporting again.');
  }
  // Stability round 4: never silently export a stale backup — if a
  // flush failed, the latest edits aren't in IndexedDB and the backup
  // would omit them without a word.
  if (getFailedWeekSaves().length > 0 || getFailedEventSaves().length > 0) {
    throw new Error('Some recent edits could not be saved, so the backup would be incomplete. Free up disk space and try exporting again.');
  }
  // ONE clean backup of the whole database: every dataset (all indexes and
  // years), plus the registry and the current selection, so a single file
  // restores everything. Entries are sorted by key, so the file is
  // deterministic and grouped by dataset.
  // Exclude thumbnails and mediums — they are derived from full images and
  // will be regenerated automatically by initStorage after import.
  // Keys first, values second: entries() would load every thumbnail
  // and medium into memory only to throw them away — on a big journal
  // that is hundreds of MB of derived images read for nothing.
  // MED9 (round 8): week ids may contain '_' — [^_]+ here let an
  // underscore week's thumb/med into the export and the manifest,
  // while import dropped the thumb, so the backup could never
  // restore. Anchored to the dataset prefix so an ann_/notes_ key
  // whose week id contains '__thumb_' is never excluded.
  // Round 9: ONE shared derived/image predicate with import. The
  // export copy required a weekday suffix, so an orphan derived key
  // without one was exported + manifested, then dropped on import —
  // an unrestorable backup, produced forever.
  const allKeysAtStart = await keys();
  const inScope = (k) => typeof k === 'string'
    && (k === 'sb_datasets' || k === 'sb_current_dataset' || k === 'sb_groups' || k === 'sb_events' || k.startsWith('sb_ds_') || k.startsWith('sb_ev_'));
  const exportKeys = allKeysAtStart.filter((k) => inScope(k) && !isDerivedKey(k)).sort();
  // Thumb/med-only charts: the derived tier is the only copy left.
  // Excluding it silently lost the picture; promote the best tier
  // (medium over thumb) to the image entry, as import does.
  const derivedByImgKey = new Map();
  for (const k of allKeysAtStart) {
    if (!isDerivedKey(k)) continue;
    const imgKey = k.replace(/__(thumb|med)_/, '__img_');
    const slot = derivedByImgKey.get(imgKey) ?? {};
    slot[k.includes('__med_') ? 'med' : 'thumb'] = k;
    derivedByImgKey.set(imgKey, slot);
  }
  const promotedFrom = new Map(); // imgKey -> derived key it came from
  for (const [imgKey, slot] of derivedByImgKey) {
    if (!exportKeys.includes(imgKey)) promotedFrom.set(imgKey, slot.med ?? slot.thumb);
  }
  const readKeys = [...exportKeys, ...promotedFrom.keys()].sort();

  const total = readKeys.filter((k) => isImageKey(k)).length;
  let done = 0;
  if (onProgress && total > 0) onProgress(0, total);

  const result = new Array(readKeys.length);
  const manifestImages = {};
  const manifestEntries = {};
  const missingKeys = [];
  const hashOrFail = async (data) => {
    const hash = await sha256HexOf(data).catch(() => null);
    if (!hash) throw new Error('Export failed: a checksum could not be computed, so the backup would not verify on restore. Nothing was downloaded — try again.');
    return hash;
  };
  await runBatched(readKeys, async (k, _i, idx) => {
    const sourceKey = promotedFrom.get(k) ?? k;
    const v = await get(sourceKey);
    // Snapshot guard (round 9): ANY key vanishing mid-export fails
    // the export — non-image keys used to leave a silent gap, so the
    // file mixed generations and looked complete.
    if (v === undefined) { missingKeys.push(k); return; }
    const image = isImageKey(k);
    if (!image && (v instanceof Blob || ArrayBuffer.isView(v) || v instanceof ArrayBuffer
      || (typeof v === 'string' && v.startsWith('data:image')))) {
      throw new Error(`Export incomplete: image data is stored under "${k}", which is not an image entry. Nothing was downloaded — try again.`);
    }
    if (image) {
      // Decode-validate + canonicalise (round 9): legacy svg /
      // no-base64 / mislabelled data-URLs used to export into
      // backups import rejected or restored broken. Bytes are
      // preserved exactly; only the data-URL wrapper is normalised.
      let blob;
      try {
        // Round 10 urgent: canonicalise every legacy stored shape
        // (ArrayBuffer/TypedArray/byte array/bare base64/wrapped
        // object…) byte-for-byte, then decode-validate as before.
        blob = await canonicaliseStoredImage(v);
        if (!blob || blob.size === 0) throw new Error('empty');
        const sniffed = await validateImageBlob(blob);
        if (blob.type !== sniffed) blob = new Blob([await blob.arrayBuffer()], { type: sniffed });
      } catch {
        throw new Error(`Export incomplete: the image stored under "${sourceKey}" is not a readable image, so the backup would not restore. Nothing was downloaded — try again.`);
      }
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const [dataUrl, hash] = await Promise.all([blobToDataURL(blob), hashOrFail(bytes)]);
      manifestImages[k] = hash;
      manifestEntries[k] = hash;
      result[idx] = [k, dataUrl];
      done++;
      if (onProgress && total > 0) onProgress(Math.min(done, total), total);
    } else {
      manifestEntries[k] = await hashOrFail(JSON.stringify(v ?? null));
      result[idx] = [k, v];
    }
  }, 8);

  if (missingKeys.length > 0) {
    throw new Error(`Export incomplete: ${missingKeys.length} entr${missingKeys.length === 1 ? 'y' : 'ies'} vanished while exporting (${missingKeys.slice(0, 3).join(', ')}). Nothing was downloaded — try again.`);
  }
  // Snapshot guard, other direction: a key appearing mid-export
  // means the file would mix generations. Derived tiers are exempt
  // (background backfill writes them legitimately).
  const finalKeys = (await keys()).filter((k) => inScope(k) && !isDerivedKey(k)).sort();
  if (JSON.stringify(finalKeys) !== JSON.stringify(exportKeys)) {
    throw new Error('Export incomplete: the journal changed while exporting. Nothing was downloaded — try again.');
  }
  // Dangling event pictures: a grid referencing a picture that is
  // not in the file would restore broken — fail here, loudly.
  const exportedImgKeys = new Set(readKeys.filter((k) => isImageKey(k)));
  for (const [k, v] of result) {
    if (!k.startsWith('sb_ev_') || k.includes('__img_') || k.includes('__thumb_')) continue;
    const rows = v && typeof v === 'object' && Array.isArray(v.rows) ? v.rows : [];
    for (const row of rows) {
      const cells = row && typeof row === 'object' && row.cells && typeof row.cells === 'object' ? row.cells : {};
      for (const cell of Object.values(cells)) {
        if (cell && typeof cell === 'object' && cell.t === 'image'
          && typeof cell.key === 'string' && !exportedImgKeys.has(cell.key)) {
          throw new Error(`Export incomplete: an event picture ("${cell.key}") is referenced by its grid but missing from storage. Nothing was downloaded — try again.`);
        }
      }
    }
  }

  // Serialize in yielding chunks so the main thread stays alive.
  // Manifest v2 (round 9): every entry checksummed, always present.
  const parts = ['['];
  const finalResult = [...result, ['sb_backup_manifest', { v: 2, images: manifestImages, entries: manifestEntries }]];
  for (let i = 0; i < finalResult.length; i++) {
    if (i > 0) parts.push(',');
    parts.push(JSON.stringify(finalResult[i]));
    if ((i + 1) % 20 === 0) await new Promise(r => setTimeout(r, 0));
  }
  parts.push(']');
  return parts.join('');
};

export const exportCSVDatabase = async () => {
  // Reads the memory cache, which holds the same per-key entries the old
  // raw-entries version read — week documents are fanned out into it on
  // load, so the CSV is unchanged (a raw dump would now see one wk_ key
  // per week instead of the notes/remarks rows).
  const p = dsPrefix();
  let csvContent = "data:text/csv;charset=utf-8,";
  csvContent += "Type,Key,Value\n";

  for (const [key, value] of memCache) {
    if (typeof key !== 'string' || !key.startsWith(p)) continue; // current dataset only
    if (key.startsWith(`${p}img_`)) continue; // Skip images for CSV
    const type = key.startsWith(`${p}notes_`) ? 'Note' :
                 key.startsWith(`${p}rem_`) ? 'Remark' :
                 key.startsWith(`${p}date_`) ? 'TradeDate' :
                 key === `${p}extra_weeks` ? 'ExtraWeeks' :
                 key.startsWith(`${p}wlbl_`) ? 'WeekLabel' : 'Other';

    let strValue = typeof value === 'object' ? JSON.stringify(value) : String(value);
    // Escape quotes
    strValue = strValue.replace(/"/g, '""');
    csvContent += `"${type}","${key}","${strValue}"\n`;
  }

  return encodeURI(csvContent);
};

/** Bytes an import will need: decoded data + regenerated thumb/
 *  medium allowance (~35% of image bytes, min 32 KB per chart) +
 *  10% IndexedDB overhead. Pure, for the quota preflight + tests. */
export const estimateImportNeed = ({ imageBytes = 0, otherBytes = 0, imageCount = 0 } = {}) =>
  Math.ceil((imageBytes + otherBytes + Math.max(imageBytes * 0.35, imageCount * 32768)) * 1.1);

export const importDatabase = async (input, onProgress) => {
  // Parse + validate + normalise + decode off the main thread when a
  // worker is available, so importing a large backup doesn't freeze the
  // UI on JSON.parse or on the base64 decode. The worker and the
  // fallback run the same shared parseBackup (src/data/backupParse.js),
  // so the bug-1 guarantees hold on both paths: a corrupt backup throws
  // BEFORE anything is wiped, with the same errors. A validation failure
  // from the worker (parseError) is surfaced directly — the backup is
  // invalid, so there is nothing to fall back to. Only a transport
  // failure (no worker, timeout, worker error) falls back to the
  // main-thread parse.
  //
  // Input shape decides the path, and the shape matters: a string has
  // to be parsed where it already is, because sending it to the worker
  // would structured-clone it on the main thread — measured ~300 ms
  // for a 160 MB backup, the very freeze this step removes. A Blob
  // instead hands its bytes over as an ArrayBuffer TRANSFERRED to the
  // worker (zero-copy, ~30 ms for 160 MB), where the worker decodes
  // the text and runs the shared parseBackup. So the UI path passes
  // the File itself; string callers (tests, small backups) take the
  // main-thread parse. The Blob fallback re-reads the file as text —
  // the transfer only detaches the ArrayBuffer copy, the Blob itself
  // is unaffected — so a worker failure still imports correctly.
  const parseOpts = {
    currentDataset: getCurrentDataset(),
    datasets: getDatasets(),
    defaultDatasetId: DEFAULT_DATASET.id,
  };
  let parsed;
  if (typeof input === 'string') {
    parsed = await parseBackup(input, parseOpts);
  } else if (input instanceof Blob) {
    // tryWorkerParse never throws: a transport failure resolves to null
    // (fall back), a validation failure resolves to { parseError } (throw
    // it, no fallback), a success resolves to { parsed }.
    const buffer = await input.arrayBuffer();
    const tryWorkerParse = async () => {
      try {
        const res = await callBackupWorker({ buffer, ...parseOpts }, 60000, [buffer]);
        if (res.parseError) return { parseError: res.parseError };
        return { parsed: res };
      } catch {
        return null;
      }
    };
    const workerOut = await tryWorkerParse();
    if (workerOut && workerOut.parseError) throw new Error(workerOut.parseError);
    parsed = workerOut ? workerOut.parsed : await parseBackup(await input.text(), parseOpts);
  } else {
    throw new Error('Invalid backup input: expected a backup file or JSON text');
  }
  const { otherEntries, imageBlobs, importTargetId, wipeAll, wipePrefix, skippedEmptyImages = [], warnings = [] } = parsed;
  // Quota preflight, BEFORE anything is wiped (round 9): the write
  // phase is not atomic, so a backup that cannot fit must refuse up
  // front. The old check compared decoded bytes to TOTAL quota,
  // ignoring retained data (single-dataset import keeps everything
  // else), derivative regeneration (thumb+medium per chart), and
  // IndexedDB overhead — a mid-write quota failure after the wipe
  // left a partial database. Now: needed = decoded + derivative
  // allowance + overhead; available = quota - retained, where
  // retained = current usage minus the bytes this import wipes
  // (measured from the keys it will delete).
  try {
    const est = await navigator?.storage?.estimate?.();
    if (est && typeof est.quota === 'number' && est.quota > 0) {
      let imageBytes = 0;
      for (const blob of imageBlobs.values()) imageBytes += blob?.size ?? 0;
      let otherBytes = 0;
      for (const [k, v] of otherEntries) otherBytes += k.length + JSON.stringify(v ?? null).length;
      const needed = estimateImportNeed({ imageBytes, otherBytes, imageCount: imageBlobs.size });
      const usage = typeof est.usage === 'number' ? est.usage : 0;
      let wipedBytes = 0;
      const doomedKeys = (await keys()).filter((k) => typeof k === 'string'
        && (wipeAll ? k.startsWith('sb_') : (wipePrefix && k.startsWith(wipePrefix))));
      await runBatched(doomedKeys, async (k) => {
        const v = await get(k);
        wipedBytes += k.length + (v instanceof Blob ? v.size
          : typeof v === 'string' ? v.length : JSON.stringify(v ?? null).length);
      }, 16);
      const retained = Math.max(0, usage - wipedBytes);
      const available = est.quota - retained;
      if (needed > available) {
        throw new Error(`This backup needs about ${Math.round(needed / 1048576)} MB but only about ${Math.round(Math.max(0, available) / 1048576)} MB is available to the app after keeping your other data, so restoring it could fail partway. Nothing was changed — free up disk space and try again.`);
      }
    }
  } catch (e) {
    if (e && /needs about/.test(e.message)) throw e;
    // estimate unavailable/failed: proceed as before
  }
  // The write phase below iterates imageEntries and looks each Blob up
  // in imageBlobs by key, as before (imageEntries used to carry the
  // data-URL strings; it now carries the decoded Blobs' keys).
  const imageEntries = [...imageBlobs.entries()];

  // Flush pending saves before wiping: a save queued by an edit
  // would otherwise run after the wipe and resurrect its document.
  // MED7: refuse if a FAILED save belongs to data this import does
  // not replace (events on a single-dataset import; the current
  // dataset's weeks/marks when importing over another dataset).
  const targetIsCurrent = importTargetId != null && importTargetId === currentDatasetId;
  await assertNoCollateralFailedSaves(wipeAll ? {} : {
    week: !targetIsCurrent, ann: !targetIsCurrent, event: true, eventImg: true,
  });
  // Then drop every save-state record and stash: a pending event timer
  // or a stashed grid would otherwise overwrite the imported data, and
  // a restored week whose id sits in weekSaveDead would never save.
  clearAllSaveState();
  globalWipe = true; // refuse new saves until the restore lands (HIGH7)

  // The backup has validated: the target dataset becomes current now.
  if (importTargetId) currentDatasetId = importTargetId;

  // From here on the old database is gone, so any failure is marked
  // (err.wiped) and the caller reloads instead of showing stale data.
  try {
    // Wipe what the backup replaces: everything for a whole-database backup,
    // only the target dataset for a single-dataset / legacy backup.
    if (wipeAll) {
      await clear();
    } else if (wipePrefix) {
      const existingKeys = await keys();
      await runBatched(
        existingKeys.filter(k => typeof k === 'string' && k.startsWith(wipePrefix)),
        (k) => del(k), 16,
      );
    }

    // Write metadata at high concurrency (strings/objects, very fast)
    await runBatched(otherEntries, ([k, v]) => set(k, v), 16);

    // Write the pre-decoded image Blobs (no second atob pass).
    const total = imageEntries.length;
    let done = 0;
    if (onProgress && total > 0) onProgress(0, total);

    await runBatched(imageEntries, async ([k]) => {
      await set(k, imageBlobs.get(k));
      done++;
      if (onProgress && total > 0) onProgress(done, total);
    }, 8); // 8 concurrent IDB writes for large blobs

    // Re-initialize: warms the memory cache and regenerates any missing thumbnails
    globalWipe = false;
    await initStorage(onProgress);
    // L6: report the skipped 0-byte images so the UI can warn the user
    // (the import itself succeeded).
    return { skippedEmptyImages, warnings };
  } catch (err) {
    globalWipe = false;
    err.wiped = true;
    throw err;
  }
};

export const formatDatabase = async () => {
  // Wipe ONLY the current (index, year) dataset — other datasets are kept.
  // Flush first: a queued week-document save would otherwise run after
  // the wipe and resurrect its document. Event grids are not touched
  // by Format, so their pending edits land too (stability round 4 —
  // clearAllSaveState used to discard them). MED7: a FAILED event
  // save blocks Format rather than being discarded by it.
  await assertNoCollateralFailedSaves({ event: true, eventImg: true });
  const p = dsPrefix();
  const datasetId = currentDatasetId;
  beginDatasetWipe(datasetId); // clear BEFORE wiping, scoped (HIGH7)
  saveGeneration++;
  thumbGeneration++;
  try {
    const allKeys = await keys();
    await runBatched(
      allKeys.filter(k => typeof k === 'string' && k.startsWith(p)),
      (k) => del(k), 16,
    );
  } finally {
    wipingDatasets.delete(datasetId);
  }
  revokeAllThumbUrls();
  memCache.clear();
  await initStorage();
};

/**
 * Delete one (index, year) combination with all its data, keeping the
 * other years of the same index intact. Removes the dataset's namespaced
 * keys and drops it from the registry. The journal lands on the same
 * index's latest remaining year when one exists, else the first remaining
 * dataset; if none remains, a fresh empty default dataset (Nifty 50 /
 * 2026) is created so the app always has a journal to open.
 * Returns the dataset the journal lands on.
 */
export const deleteDataset = async (id) => {
  const datasets = getDatasets();
  const doomed = datasets.find((d) => d.id === id);
  if (!doomed) throw new Error(`Unknown dataset: ${id}`);
  // Flush first: a queued week-document save would otherwise run after
  // the wipe and resurrect its document. MED7: deleting another
  // dataset must not discard the current dataset's failed saves, and
  // events always survive a dataset delete.
  await assertNoCollateralFailedSaves({
    week: id !== currentDatasetId, ann: id !== currentDatasetId, event: true, eventImg: true,
  });
  const p = `sb_ds_${id}__`;
  beginDatasetWipe(id); // clear BEFORE wiping, scoped (HIGH7)
  saveGeneration++;
  thumbGeneration++;
  try {
    const allKeys = await keys();
    await runBatched(
      allKeys.filter((k) => typeof k === 'string' && k.startsWith(p)),
      (k) => del(k), 16,
    );
  } finally {
    wipingDatasets.delete(id);
  }
  let remaining = datasets.filter((d) => d.id !== id);
  if (remaining.length === 0) remaining = [DEFAULT_DATASET];
  await set('sb_datasets', remaining);
  const sameIndex = remaining
    .filter((d) => d.index === doomed.index)
    .sort((a, b) => b.year - a.year);
  const nextCurrent = id === currentDatasetId
    ? (sameIndex[0] ?? remaining[0]).id
    : currentDatasetId;
  currentDatasetId = nextCurrent;
  await set('sb_current_dataset', nextCurrent);
  await flushPendingEventGrids();
  revokeAllThumbUrls();
  memCache.clear();
  await initStorage();
  return getCurrentDataset();
};

/**
 * Delete an entire index with all its data, every year.
 * Removes every dataset whose index matches (all years), deletes all
 * their namespaced keys, and drops them from the registry. If the
 * current dataset was among them, the journal lands on another
 * remaining dataset; if none remains, a fresh empty default dataset
 * (Nifty 50 / 2026) is created so the app always has a journal to open.
 * Returns the dataset the journal lands on.
 */
export const deleteIndex = async (index) => {
  const cleanIndex = String(index).trim();
  const datasets = getDatasets();
  const doomed = datasets.filter((d) => d.index === cleanIndex);
  if (doomed.length === 0) throw new Error(`Unknown index: ${cleanIndex}`);
  // Flush first: a queued week-document save would otherwise run after
  // the wipe and resurrect its document. MED7: as deleteDataset.
  const currentDoomed = doomed.some((d) => d.id === currentDatasetId);
  await assertNoCollateralFailedSaves({
    week: !currentDoomed, ann: !currentDoomed, event: true, eventImg: true,
  });
  const doomedIds = new Set(doomed.map((d) => d.id));
  for (const id of doomedIds) beginDatasetWipe(id);
  saveGeneration++;
  thumbGeneration++;
  try {
    const allKeys = await keys();
    const doomedKeys = allKeys.filter(
      (k) => typeof k === 'string' && [...doomedIds].some((id) => k.startsWith(`sb_ds_${id}__`)),
    );
    await runBatched(doomedKeys, (k) => del(k), 16);
  } finally {
    for (const id of doomedIds) wipingDatasets.delete(id);
  }
  let remaining = datasets.filter((d) => !doomedIds.has(d.id));
  if (remaining.length === 0) remaining = [DEFAULT_DATASET];
  await set('sb_datasets', remaining);
  const nextCurrent = doomedIds.has(currentDatasetId) ? remaining[0].id : currentDatasetId;
  currentDatasetId = nextCurrent;
  await set('sb_current_dataset', nextCurrent);
  await flushPendingEventGrids();
  revokeAllThumbUrls();
  memCache.clear();
  await initStorage();
  return getCurrentDataset();
};
