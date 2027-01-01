import { get, getMany, set, setMany, del, delMany, keys } from 'idb-keyval';
import {
  parseBackup, summariseParsedBackup, isDerivedKey, isImageKey,
  validateImageBlobDetailed, summariseWarnings,
  sha256HexOf, canonicaliseStoredImage,
  canonicaliseStoredImageBytes, bytesToBase64,
  eventPictureRefs, sniffImageMime, sniffImageDimensions,
  isImageSizeAllowed, MAX_IMAGE_DIMENSION, MAX_IMAGE_PIXELS,
  normalizeEventGridForExport,
} from './backupParse.js';
import { WorkerChannel } from './workerChannel.js';
import { createGenerationMap } from './generationMap.js';
import { validateDecodableImage } from './exportChart.js';
import { stripBlobImageEmbeds } from './sanitizeHtml.js';
import { DEFAULT_PARAMS } from './rules.js';
import { dayMatchesQuery, dayOutlineMatchesQuery, parseSearchQuery } from './searchQuery.js';
import { currentMemoryBudget } from './memoryBudget.js';
import { stampColumnRoles } from './eventColumns.js';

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

/* Package 2 (adaptive memory ceiling): every cache cap below is
 * read from the machine's memory budget — exactly the shipped
 * caps on a typical/unknown laptop, reduced only on a genuinely
 * small machine (see memoryBudget.js). Read once at load. */
const MEM = currentMemoryBudget();
export const getMemoryBudget = () => MEM;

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
/* Scroll round C: retained (mounted-cell) thumb URLs are capped
 * SEPARATELY from resident blobs. Round 19 stopped revoking URLs on
 * unmount so zoom/scroll-back reuse the decoded bitmap, but nothing
 * bounded how many URLs accumulated between 30s evictions. Cells
 * retain on mount / release on unmount; eviction past the cap
 * revokes only unretained URLs (a mounted cell never blanks). */
const THUMB_URL_CACHE_MAX = MEM.thumbUrlMax;
const thumbUrlRetains = new Map(); // thumbKey -> mounted count
export const retainThumbUrl = (weekId, dayName) => {
  const k = thumbKey(weekId, dayName);
  thumbUrlRetains.set(k, (thumbUrlRetains.get(k) ?? 0) + 1);
};
export const releaseThumbUrl = (weekId, dayName) => {
  const k = thumbKey(weekId, dayName);
  const n = (thumbUrlRetains.get(k) ?? 0) - 1;
  if (n <= 0) thumbUrlRetains.delete(k); else thumbUrlRetains.set(k, n);
  evictThumbUrls();
};
const evictThumbUrls = () => {
  while (thumbUrlCache.size > THUMB_URL_CACHE_MAX) {
    let evicted = false;
    for (const [oldKey, oldUrl] of thumbUrlCache) {
      if ((thumbUrlRetains.get(oldKey) ?? 0) > 0) continue; // mounted
      thumbUrlCache.delete(oldKey);
      revokeBlobUrl(oldUrl);
      evicted = true;
      break;
    }
    if (!evicted) break; // all mounted: exceed cap, never blank a cell
  }
};
/** Revoke the cached object URL for one cell's thumbnail, if any. */
export const revokeThumbUrl = (weekId, dayName, datasetId = currentDatasetId) => {
  revokeThumbUrlByKey(thumbKey(weekId, dayName, datasetId));
};
const revokeThumbUrlByKey = (key) => {
  dropPredecodeThumb(key); // P1: decoded entry pins this URL
  const url = thumbUrlCache.get(key);
  if (url) {
    revokeBlobUrl(url);
    thumbUrlCache.delete(key);
  }
};
/** Revoke every cached thumbnail URL (dataset switch / cache clear). */
const revokeAllThumbUrls = () => {
  clearPredecodeThumbs(); // P1
  for (const url of thumbUrlCache.values()) revokeBlobUrl(url);
  thumbUrlCache.clear();
  thumbUrlRetains.clear();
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
const GROUP_THUMB_CACHE_MAX = MEM.groupThumbUrlMax;
const evictGroupThumbs = () => {
  while (groupThumbUrlCache.size > GROUP_THUMB_CACHE_MAX) {
    let evicted = false;
    for (const [oldKey, oldUrl] of groupThumbUrlCache) {
      if ((groupThumbRetains.get(oldKey) ?? 0) > 0) continue; // mounted
      groupThumbUrlCache.delete(oldKey);
      dropPredecodeThumb(oldKey); // Package 2: decoded entry pins this URL
      revokeBlobUrl(oldUrl);
      evicted = true;
      break;
    }
    if (!evicted) break; // everything mounted: exceed cap, never blank a cell
  }
};
// Round 28 C8: bounded generation map (see generationMap.js) —
// was a plain Map that grew one entry per cell ever invalidated.
const groupThumbEpochs = createGenerationMap({ max: 2048 }); // tKey -> epoch (delete during load)
const groupThumbInflight = new Map(); // round 15: tKey -> promise (dedupe concurrent loads/derivations)
const groupThumbNegative = new Set(); // round 15: tKeys known to have no chart (no repeat IDB reads) // `${dsPrefix}thumb_${weekId}_${dayName}` -> blob: URL
const revokeGroupThumbFor = (weekId, dayName, datasetId = currentDatasetId) => {
  const epochKey = `${dsPrefix(datasetId)}thumb_${weekId}_${dayName}`;
  groupThumbEpochs.bump(epochKey);
  groupThumbNegative.delete(epochKey); // chart may exist now
  groupThumbInflight.delete(epochKey);
  dropPredecodeThumb(epochKey); // Package 2: replace/delete invalidates decode
  const tKey = epochKey;
  const url = groupThumbUrlCache.get(tKey);
  if (url) {
    revokeBlobUrl(url);
    groupThumbUrlCache.delete(tKey);
  }
};
let groupThumbGeneration = 0; // round 13 HIGH5: in-flight group-thumb loads must not cache/persist after a clear/wipe
const clearGroupThumbCache = () => {
  groupThumbGeneration++;
  clearPredecodeThumbs('cross'); // Package 2: switch/init drops cross-year decodes
  for (const url of groupThumbUrlCache.values()) revokeBlobUrl(url);
  groupThumbUrlCache.clear();
  groupThumbNegative.clear();
  groupThumbInflight.clear();
  groupThumbEpochs.clear(); // C8: floor rises, in-flight captures stay stale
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
/* Scroll round A: chartKnown records which cells HAVE a chart
 * (img_ key in IndexedDB), seeded from the init key scan before
 * first paint. DayCell uses it to show a loading skeleton for a
 * chart whose thumb is not resident yet, instead of lying with
 * "No Trade" (the single most visible scroll glitch). Maintained
 * on upload/delete/week-delete; cleared + reseeded on init. */
const chartKnown = new Set(); // imgKey strings with a chart in IndexedDB
export const hasStoredChart = (weekId, dayName) => chartKnown.has(imgKey(weekId, dayName));
/* Round 15 thumb memory: resident thumb Blobs are LRU-capped.
 * loadThumbnails used to cache EVERY thumb in the dataset (~25KB x
 * years of charts, tens of MB) and eviction only happened per
 * unmounted row. Now at most THUMB_BLOB_CACHE_MAX blobs stay
 * resident; thumbKnown still records every stored thumb, so a
 * remounted cell reloads its blob from IndexedDB (loadThumb) and
 * never falls back to decoding the full chart. Entries with a live
 * object URL (mounted cell) are never evicted. */
/* Scroll round C: 400 -> 800. 800 x ~25KB thumbs ~= 20MB resident,
 * still modest, and with visible-first priority loading the extra
 * headroom removes the periodic cold zones rapid traversal hit. */
const THUMB_BLOB_CACHE_MAX = MEM.thumbBlobMax;
const thumbBlobLru = new Map(); // thumbKey -> true, oldest first
const cacheThumbBlob = (key, blob) => {
  // P1: a replaced thumb invalidates its pre-decoded entry.
  if (memCache.get(key) instanceof Blob && memCache.get(key) !== blob) dropPredecodeThumb(key);
  memCache.set(key, blob);
  thumbBlobLru.delete(key);
  thumbBlobLru.set(key, true);
  while (thumbBlobLru.size > THUMB_BLOB_CACHE_MAX) {
    let evicted = false;
    for (const oldKey of thumbBlobLru.keys()) {
      if ((thumbUrlRetains.get(oldKey) ?? 0) > 0) continue; // mounted cell shows it
      thumbBlobLru.delete(oldKey);
      if (memCache.get(oldKey) instanceof Blob) memCache.delete(oldKey);
      revokeThumbUrlByKey(oldKey); // unretained URL goes with its blob
      evicted = true;
      break;
    }
    if (!evicted) break; // all mounted: exceed cap, never blank a cell
  }
};
const dropThumbBlob = (key) => { thumbBlobLru.delete(key); };
/* Scroll round C: a hit is a use — touch both LRUs so eviction is
 * least-recently-USED, not insertion order (a thumb viewed all
 * session used to evict before one seen once). */
const touchThumbLru = (key) => {
  if (thumbBlobLru.has(key)) { thumbBlobLru.delete(key); thumbBlobLru.set(key, true); }
  const url = thumbUrlCache.get(key);
  if (url) { thumbUrlCache.delete(key); thumbUrlCache.set(key, url); }
};
const thumbEvictTimers = new Map(); // thumbKey -> timeout id
const THUMB_EVICT_DELAY_MS = 30000;
/** Does IndexedDB hold a thumb Blob for this cell? */
export const hasStoredThumb = (weekId, dayName) => thumbKnown.has(thumbKey(weekId, dayName));
/** Is this cell's thumb Blob currently in memCache? */
export const hasThumbBlob = (weekId, dayName) => memCache.get(thumbKey(weekId, dayName)) instanceof Blob;
/** Drop a cell's thumb Blob from memCache after the grace period. */
let thumbEvictSeq = 0;
export const scheduleThumbEviction = (weekId, dayName, delayMs = THUMB_EVICT_DELAY_MS) => {
  const key = thumbKey(weekId, dayName);
  cancelThumbEviction(weekId, dayName);
  // Scroll round C: stagger — a whole screenful unmounting together
  // used to evict in one timer burst 30s later (and scroll-back
  // reloaded them in one burst). Spread over ~10s; an explicit
  // delayMs (tests) is honoured exactly.
  const delay = delayMs === THUMB_EVICT_DELAY_MS
    ? delayMs + (thumbEvictSeq++ % 40) * 250
    : delayMs;
  thumbEvictTimers.set(key, setTimeout(() => {
    thumbEvictTimers.delete(key);
    // Revoke the URL too (it was already revoked on unmount, but a
    // stray getStoredThumb could have re-created one) so the state is
    // consistent: no Blob, no URL — the remount reloads from IndexedDB.
    revokeThumbUrlByKey(key);
    dropThumbBlob(key);
    if (memCache.get(key) instanceof Blob) memCache.delete(key);
  }, delay));
};
/** A remount cancels the pending eviction — the Blob is still cached. */
export const cancelThumbEviction = (weekId, dayName, datasetId = currentDatasetId) => {
  const key = thumbKey(weekId, dayName, datasetId);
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
const thumbLoadInflight = new Map(); // thumbKey -> queue entry
/* Scroll round A: per-cell thumb loads go through a bounded,
 * prioritised queue instead of every mounted cell firing its own
 * unbounded IndexedDB read. Visible/restored weeks (the priority
 * hint the journal publishes) load first. */
/* Loading round P3: concurrency 8 -> 16 (measured 28% faster for
 * 100 thumb reads) and batchable loads share ONE IndexedDB
 * transaction via getMany instead of a transaction per thumb.
 * The queue re-sorts only when priorities actually change
 * (enqueue / hint update / cancel-demotion), not per completion. */
const THUMB_LOAD_CONCURRENCY = 16;
let thumbLoadActive = 0;
let thumbLoadSeq = 0;
const thumbLoadQueue = [];
let thumbQueueDirty = false;
let thumbPriorityWeeks = [];
const thumbHintWaiters = new Set();
export const setThumbPriorityWeeks = (weekIds) => {
  thumbPriorityWeeks = Array.isArray(weekIds) ? [...weekIds] : [];
  // Queued (not yet running) loads follow the new hint instead of
  // the priority captured when their cell mounted.
  for (const entry of thumbLoadQueue) {
    if (!entry.cancelled) entry.priority = thumbPriorityOf(entry.weekId);
  }
  thumbQueueDirty = true;
  for (const resolve of thumbHintWaiters) resolve();
  thumbHintWaiters.clear();
  scheduleHintPredecode(); // P1: warm decode for hint weeks resident
  pumpThumbQueue();
};
/* Loading round P2: startup preload waits (briefly, bounded) for
 * the journal's visible/restored hint instead of racing ahead
 * with lexicographic keys the user may never open. Per-cell
 * loadThumb is not gated by this — visible cells load on mount
 * regardless; only the bulk preload defers. */
const waitForThumbHint = (timeoutMs) => {
  if (thumbPriorityWeeks.length || timeoutMs <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); thumbHintWaiters.delete(done); resolve(); };
    const timer = setTimeout(done, timeoutMs);
    thumbHintWaiters.add(done);
  });
};
/* Loading round P5: the journal publishes the EXACT visible weeks
 * (rangeChanged), separate from the wider priority hint
 * (visible + overscan). Cells read this at render to split
 * fetchPriority: visible rows decode high, overscan low, so the
 * first screen wins decode scheduling. Cross-year cells key by
 * `${datasetId}|${weekId}`. */
let visibleThumbWeeks = new Set();
export const setVisibleThumbWeeks = (ids) => {
  visibleThumbWeeks = new Set(Array.isArray(ids) ? ids : []);
};
export const isVisibleThumbWeek = (id) => visibleThumbWeeks.has(id);
const thumbPriorityOf = (weekId) => {
  const i = thumbPriorityWeeks.indexOf(weekId);
  return i >= 0 ? i : 10000;
};
const finishThumbEntry = (entry) => {
  if (thumbLoadInflight.get(entry.key) === entry) thumbLoadInflight.delete(entry.key);
  entry.resolve();
};
const pumpThumbQueue = () => {
  if (thumbQueueDirty) {
    thumbLoadQueue.sort((a, b) => (a.priority - b.priority) || (a.seq - b.seq));
    thumbQueueDirty = false;
  }
  while (thumbLoadActive < THUMB_LOAD_CONCURRENCY && thumbLoadQueue.length) {
    const entry = thumbLoadQueue.shift();
    if (entry.batchKey) {
      // P3: coalesce batchable loads (journal + cross-year thumb
      // reads) into one getMany transaction, priority order kept.
      const batch = [entry];
      const room = THUMB_LOAD_CONCURRENCY - thumbLoadActive;
      for (let i = 0; i < thumbLoadQueue.length && batch.length < room;) {
        if (thumbLoadQueue[i].batchKey) batch.push(thumbLoadQueue.splice(i, 1)[0]);
        else i++;
      }
      thumbLoadActive += batch.length;
      (async () => {
        // Round 22 A-H1: capture each load's staleness guards BEFORE
        // the batched read starts. Capturing them in apply (after
        // getMany) made a switch/delete/replace during the read
        // invisible: the old dataset's thumb cached under the new
        // dataset's key, a deleted chart resurrected cross-year.
        const guards = batch.map((e) => e.capture?.());
        let vals;
        try {
          vals = await getMany(batch.map((e) => e.batchKey));
        } catch {
          // Batch read failed: fall back to per-key reads rather
          // than treating every thumb as missing.
          vals = await Promise.all(batch.map((e) => get(e.batchKey).catch(() => undefined)));
        }
        await Promise.all(batch.map((e, i) => e.apply(vals[i], guards[i]).catch(() => {})));
      })().catch(() => {}).finally(() => {
        thumbLoadActive -= batch.length;
        for (const e of batch) finishThumbEntry(e);
        pumpThumbQueue();
      });
      continue;
    }
    thumbLoadActive++;
    entry.run()
      .catch(() => {})
      .finally(() => {
        thumbLoadActive--;
        finishThumbEntry(entry);
        pumpThumbQueue();
      });
  }
};
const enqueueThumbLoad = (key, weekId, run, batch = null) => {
  const existing = thumbLoadInflight.get(key);
  if (existing) {
    // Remount of a cell whose load was cancelled/boosted: revive it
    // at the new (visible) priority instead of queueing a duplicate.
    existing.cancelled = false;
    existing.priority = Math.min(existing.priority, thumbPriorityOf(weekId));
    thumbQueueDirty = true;
    pumpThumbQueue();
    return existing.promise;
  }
  const entry = {
    key, weekId, cancelled: false, priority: thumbPriorityOf(weekId),
    seq: thumbLoadSeq++, run,
    batchKey: batch?.batchKey ?? null, apply: batch?.apply ?? null, capture: batch?.capture ?? null,
    resolve: null, promise: null,
  };
  entry.promise = new Promise((res) => { entry.resolve = res; });
  thumbLoadInflight.set(key, entry);
  thumbLoadQueue.push(entry);
  thumbQueueDirty = true;
  pumpThumbQueue();
  return entry.promise;
};
/** Loading round P4: the cell unmounted — DEMOTE its load behind
 *  every mounted cell instead of dropping it. The completion is
 *  kept in the bounded blob LRU (scroll-back then hits resident
 *  blob + pre-decode instead of paying IDB + decode twice); only
 *  the notify is skipped (loadThumbInner checks `cancelled`). */
export const cancelThumbLoad = (weekId, dayName) => {
  const entry = thumbLoadInflight.get(thumbKey(weekId, dayName));
  if (entry && !entry.cancelled) {
    entry.cancelled = true;
    entry.priority = 20000 + (entry.seq % 1000);
    thumbQueueDirty = true;
  }
};
/* Scroll round C/D: the journal reports scroll activity so backfill
 * and hover preloads can yield to scrolling instead of competing. */
let gridScrollAt = 0;
export const noteGridScroll = () => { gridScrollAt = Date.now(); };
export const isGridScrolling = () => Date.now() - gridScrollAt < 250;
/* Round 18 A-M1: corrupt derivative tiers never self-healed and
 * blocked fallback to the original — a truncated/garbage thumb,
 * medium or event thumb yielded a broken-image URL forever and
 * regeneration was never reached. Every async tier read now
 * sniff-validates the stored value (magic bytes; cheap, no
 * decode): a corrupt tier is deleted and regenerated from the
 * original by the path that already does that for a missing
 * tier. A tier that sniffs clean but fails to decode in the
 * <img> (truncated) heals via heal*Tier on the img error. */
const derivativeBlobOk = async (value, { trustMime = false } = {}) => {
  if (value == null || value === 'DELETED') return null;
  // Loading round P2: journal thumbs are tiers WE derived (WebP
  // q0.8) — sniff-validating every one at preload cost an extra
  // arrayBuffer() read per thumb. A Blob already typed image/*
  // is trusted on this path; a genuinely corrupt one surfaces as
  // an <img> error and healThumbTier regenerates it (A-M1).
  // Medium/event/group paths keep the sniff (their corrupt-tier
  // tests seed garbage typed image/webp).
  if (trustMime && value instanceof Blob && value.size > 0
    && /^image\/(?!heic)/.test(value.type)) return value;
  const blob = await canonicaliseStoredImage(value).catch(() => null);
  if (!(blob instanceof Blob) || blob.size === 0) return null;
  const head = new Uint8Array(await blob.slice(0, 1024).arrayBuffer().catch(() => new ArrayBuffer(0)));
  const mime = sniffImageMime(head);
  return mime && mime !== 'image/heic' ? blob : null;
};
const regenerateThumb = async (weekId, dayName, datasetId, stale, { notify = true } = {}) => {
  const key = thumbKey(weekId, dayName, datasetId);
  const original = await canonicaliseStoredImage(
    await get(imgKey(weekId, dayName, datasetId)).catch(() => null));
  if (!(original instanceof Blob) || stale()) return null;
  const checked = await createDerivativeChecked(original, { maxDim: THUMB_MAX_DIM, quality: 0.8 }).catch(() => null);
  if (stale()) return null;
  if (memCache.get(key) === 'DELETED' || memCache.get(imgKey(weekId, dayName, datasetId)) === 'DELETED') return null;
  if (checked?.fits) {
    // A-M2: original fits the thumb tier — serve it exact from the
    // cache; storing a re-encoded tier would only step quality down.
    cacheThumbBlob(key, original);
    thumbKnown.add(key);
    if (notify) notifyThumbs([weekId]);
    schedulePredecodeThumb(key, weekId, dayName);
    return getStoredThumb(weekId, dayName);
  }
  const thumb = checked?.blob;
  if (!(thumb instanceof Blob) || thumb === original) return null;
  cacheThumbBlob(key, thumb);
  thumbKnown.add(key);
  trackDerivedWrite(set(key, thumb));
  if (notify) notifyThumbs([weekId]);
  schedulePredecodeThumb(key, weekId, dayName);
  return getStoredThumb(weekId, dayName);
};
/** Img-error heal (truncated tier that sniffed clean): drop the
 *  thumb tier and regenerate it from the original. */
export const healThumbTier = async (weekId, dayName) => {
  const datasetId = currentDatasetId;
  const key = thumbKey(weekId, dayName, datasetId);
  revokeThumbUrlByKey(key);
  if (memCache.get(key) instanceof Blob || typeof memCache.get(key) === 'string') memCache.delete(key);
  thumbKnown.delete(key);
  await del(key).catch(() => {});
  return regenerateThumb(weekId, dayName, datasetId, () => currentDatasetId !== datasetId);
};
/** Img-error heal for the medium tier: drop + regenerate. */
export const healMediumTier = async (weekId, dayName) => {
  const key = medKey(weekId, dayName);
  revokeBlobUrl(memCache.get(key));
  if (memCache.get(key) !== 'DELETED') memCache.delete(key);
  mediumLru.delete(key);
  await del(key).catch(() => {});
  return ensureMedium(weekId, dayName);
};
/** Img-error heal for an event picture thumb: drop + regenerate. */
export const healEventThumbTier = async (eventId, rowId, colId) => {
  const cacheKey = `${eventId}|${rowId}|${colId}`;
  eventImgLoadInflight.delete(cacheKey);
  const prev = eventImgUrlCache.get(cacheKey);
  if (prev) revokeBlobUrl(prev);
  eventImgUrlCache.delete(cacheKey);
  await del(eventThumbKey(eventId, rowId, colId)).catch(() => {});
  return getEventCellImage(eventId, rowId, colId);
};
/** Img-error heal for an event picture medium (round 23 B2). */
export const healEventMediumTier = async (eventId, rowId, colId) => {
  const cacheKey = `${eventId}|${rowId}|${colId}`;
  eventMedLoadInflight.delete(cacheKey);
  const prev = eventMedUrlCache.get(cacheKey);
  if (prev) revokeBlobUrl(prev);
  eventMedUrlCache.delete(cacheKey);
  await del(eventMedKey(eventId, rowId, colId)).catch(() => {});
  return getEventCellMediumImage(eventId, rowId, colId);
};
export const loadThumb = (weekId, dayName) => {
  const datasetAtEnqueue = currentDatasetId;
  const key = thumbKey(weekId, dayName, datasetAtEnqueue);
  if (memCache.get(key) instanceof Blob) return Promise.resolve();
  return enqueueThumbLoad(key, weekId, null, {
    batchKey: key,
    // Round 22 A-H1: guards captured by the pump just before
    // getMany (see pumpThumbQueue), keyed to the dataset this load
    // was enqueued for — never re-resolved against a later switch.
    capture: () => {
      const iKey = imgKey(weekId, dayName, datasetAtEnqueue);
      return {
        key, iKey, datasetAtStart: datasetAtEnqueue,
        epoch: imgEpochs.get(iKey) ?? 0,
        generation: thumbGeneration,
        dsGen: datasetGeneration(datasetAtEnqueue),
      };
    },
    apply: (val, guard) => loadThumbInner(weekId, dayName, val, guard),
  });
};
const loadThumbInner = async (weekId, dayName, prefetchedVal, guard) => {
  // LOW34 (round 8) + round 22 A-H1: epoch + dataset + thumb
  // generation captured BEFORE the batched read — a
  // replace/delete/switch during getMany must not let the OLD
  // thumb land in the cache (the sentinel check alone missed a
  // replace, which writes a placeholder, not 'DELETED').
  const { key, iKey, epoch, datasetAtStart, generation, dsGen } = guard;
  const entry = thumbLoadInflight.get(key);
  const dropped = () => entry?.cancelled;
  try {
    const val = prefetchedVal;
    if ((imgEpochs.get(iKey) ?? 0) !== epoch
      || currentDatasetId !== datasetAtStart
      || datasetGeneration(datasetAtStart) !== dsGen
      || generation !== thumbGeneration) return;
    const stale = () => (imgEpochs.get(iKey) ?? 0) !== epoch
      || currentDatasetId !== datasetAtStart
      || datasetGeneration(datasetAtStart) !== dsGen
      || generation !== thumbGeneration;
    const okBlob = val != null ? await derivativeBlobOk(val, { trustMime: true }) : null;
    if (stale()) return;
    if (okBlob) {
      // Deleted while the load was in flight: the sentinel must win,
      // or the grid keeps showing the deleted chart until reload.
      if (memCache.get(key) === 'DELETED' || memCache.get(iKey) === 'DELETED') return;
      cacheThumbBlob(key, okBlob);
      // P4: completion kept even if the cell unmounted; only the
      // notify is skipped. P1: warm decode while it is resident.
      schedulePredecodeThumb(key, weekId, dayName);
      if (!dropped()) notifyThumbs([weekId]);
    } else {
      // A-M1: corrupt (or vanished) tier — delete it and
      // regenerate from the original instead of broken forever.
      if (val != null) await del(key).catch(() => {});
      thumbKnown.delete(key);
      if (!stale()) {
        const url = await regenerateThumb(weekId, dayName, datasetAtStart, stale, { notify: !dropped() });
        if (!url && !stale() && !dropped()) {
          // No original either: the chart is gone/corrupt beyond the
          // tiers — settle the cell on "No Trade", not a skeleton
          // forever (round A).
          chartKnown.delete(iKey);
          notifyThumbs([weekId]);
        }
      }
    }
  } finally {
    if (thumbLoadInflight.get(key) === entry) thumbLoadInflight.delete(key);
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
/* Scroll round A: per-week subscription — a WeekRow subscribes to
 * its own week only, so a thumb arrival re-renders that row, not
 * the journal root (the old thumbsVersions state object did). */
const thumbWeekListeners = new Map(); // weekId -> Set<cb>
export const subscribeThumbsForWeek = (weekId, cb) => {
  let set = thumbWeekListeners.get(weekId);
  if (!set) { set = new Set(); thumbWeekListeners.set(weekId, set); }
  set.add(cb);
  return () => {
    set.delete(cb);
    if (!set.size) thumbWeekListeners.delete(weekId);
  };
};
/* Scroll round A: notifications coalesce per animation frame — a
 * burst of completions in one frame becomes ONE delivery naming
 * every week that arrived, not one root render per thumbnail.
 * A 60ms timer races the frame so a throttled/background rAF can
 * never strand the paint. */
const pendingNotifyWeeks = new Set();
let notifyRaf = 0;
let notifyTimer = null;
export const flushThumbsNotify = () => {
  if (notifyRaf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(notifyRaf);
  notifyRaf = 0;
  if (notifyTimer) { clearTimeout(notifyTimer); notifyTimer = null; }
  if (!pendingNotifyWeeks.size) return;
  const weekIds = [...pendingNotifyWeeks];
  pendingNotifyWeeks.clear();
  for (const cb of thumbListeners) {
    try { cb(weekIds); } catch { /* a listener must never break the load */ }
  }
  for (const weekId of weekIds) {
    const set = thumbWeekListeners.get(weekId);
    if (!set) continue;
    for (const cb of [...set]) {
      try { cb(); } catch { /* same */ }
    }
  }
};
const notifyThumbs = (weekIds) => {
  for (const w of weekIds ?? []) pendingNotifyWeeks.add(w);
  if (notifyRaf || notifyTimer) return;
  if (typeof requestAnimationFrame === 'function') {
    notifyRaf = requestAnimationFrame(() => flushThumbsNotify());
  }
  notifyTimer = setTimeout(() => flushThumbsNotify(), 60);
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
// Round 28 C2 decision (documented, not changed): the default stays
// Nifty 50 / 2026 even though the calendar has rolled to 2027. This
// constant is not just the fresh-install journal — it is also the
// legacy flat-key migration target, the damaged-registry fallback,
// the delete-last-dataset fallback and the import default, so
// deriving it from the current year would move migrated/fallback
// data into a different journal than the one it belongs to.
// Existing users keep their selected dataset either way; a fresh
// install opens 2026 and the user adds 2027 explicitly. Whether a
// fresh install should instead open the current year (with the
// migration/fallback roles split onto a separate pinned constant)
// is the open 2027-rollover product choice — not decided here.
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
// Round 26 A3: what the in-flight import replaces, while
// globalWipe is up — { wipeAll, targetId } | null. Edits landing
// in the wipe window for data being replaced are discarded, not
// queued to replay onto the imported data (see queueLoadEdit).
let importWipe = null;
const datasetWiping = (id = currentDatasetId) => globalWipe || wipingDatasets.has(id);
/* Round 13 HIGH1/5: per-dataset generation, bumped whenever a dataset
 * is wiped (format/delete/import). Every queued write and async image
 * load captures {datasetId, generation} at call time and re-checks
 * after every await: a write queued before the wipe drops instead of
 * resurrecting data into the wiped (or wrong) dataset, while a write
 * queued before a mere SWITCH still lands in its own dataset. */
const datasetGenerations = createGenerationMap({ max: 512 }); // round 28 C8
const datasetGeneration = (id = currentDatasetId) => datasetGenerations.get(id);
const bumpDatasetGeneration = (id) => datasetGenerations.bump(id);
const captureDataset = () => ({
  datasetId: currentDatasetId,
  generation: datasetGeneration(),
  // A write first requested DURING a wipe must drop even if it only
  // executes after the wipe finished (generation alone would match).
  wipingAtCapture: datasetWiping(),
});
const captureStale = (cap) => cap.wipingAtCapture
  || datasetGeneration(cap.datasetId) !== cap.generation
  || datasetWiping(cap.datasetId);
/* Fire-and-forget derived-tier writes (thumb/medium backfill) are
 * tracked so a wipe/export can settle them first — an untracked
 * backfill put could land after the wipe's dels and resurrect a
 * derived tier export then promotes to a chart (HIGH5). */
const pendingDerivedWrites = new Set();
const trackDerivedWrite = (promise) => {
  const run = Promise.resolve(promise).catch(() => {});
  pendingDerivedWrites.add(run);
  run.then(() => pendingDerivedWrites.delete(run));
  return run;
};
const settleDerivedWrites = async () => {
  while (pendingDerivedWrites.size) await Promise.allSettled([...pendingDerivedWrites]);
};
export const getCurrentDatasetId = () => currentDatasetId;
export const getDatasets = () => memCache.get('sb_datasets') ?? [];
export const getCurrentDataset = () =>
  getDatasets().find((d) => d.id === currentDatasetId) ?? DEFAULT_DATASET;
/** Prefix every per-dataset key with the selected dataset. */
const dsPrefix = (id = currentDatasetId) => `sb_ds_${id}__`;

/* ─── Round 13 HIGH1: one global operation mutex ───
 * Import / format / delete / switch / export / registry mutations /
 * week delete / init used to interleave freely: an import could wipe
 * while a switch was loading, a create could land between an
 * import's parse and wipe and vanish, two registry creates could
 * read the same list and one lost the other. Every such operation
 * now runs under this mutex, in call order. Internal steps call the
 * *Inner/Queued forms directly, never the public wrapper, so an
 * operation never queues behind itself. A caller that (incorrectly)
 * awaits a second operation from inside the first (e.g. from an
 * export progress callback) gets a timeout rejection instead of a
 * silent deadlock; the holder is unaffected and completes. Ordinary
 * edits (notes/tags/chart uploads) do NOT take the lock — they are
 * dataset/generation captured instead, so typing during an export
 * still works (the export's value snapshot then fails loudly). */
let opHolder = null;
const opQueue = [];
const OPERATION_LOCK_TIMEOUT_MS = 180000;
const acquireOperation = (name) => new Promise((resolve, reject) => {
  const grant = () => {
    opHolder = name;
    let released = false;
    resolve(() => {
      if (released) return;
      released = true;
      opHolder = null;
      const next = opQueue.shift();
      if (next) { clearTimeout(next.timer); next.grant(); }
    });
  };
  if (!opHolder) { grant(); return; }
  const entry = { name, grant, timer: null };
  const timeoutMs = globalThis.__snowballOpLockTimeoutMs ?? OPERATION_LOCK_TIMEOUT_MS;
  entry.timer = setTimeout(() => {
    const i = opQueue.indexOf(entry);
    if (i !== -1) opQueue.splice(i, 1);
    reject(new Error(`Another journal operation (${opHolder ?? 'unknown'}) is still running, so "${name}" was cancelled instead of waiting forever. Nothing was changed — try again when it finishes.`));
  }, timeoutMs);
  opQueue.push(entry);
});
const withOperationLock = async (name, fn) => {
  const release = await acquireOperation(name);
  try { return await fn(); } finally { release(); }
};

/* Round 13 HIGH4: registry cache/IDB divergence. Mutations used to
 * set memCache BEFORE the IndexedDB write (a failed write left the
 * cache claiming data storage never got), and they wrote back the
 * FILTERED list, permanently deleting invalid entries (a newer app
 * version's entry, a damaged row) on the next unrelated mutation.
 * Now: the raw stored list is remembered, mutations transform only
 * the valid entry they target and preserve everything else verbatim,
 * IndexedDB is written FIRST, and the cache updates only after the
 * write lands — a failure leaves cache and storage agreeing. */
const rawRegistries = { sb_datasets: null, sb_groups: null, sb_events: null };
const isDatasetEntry = (d) => d && typeof d === 'object' && typeof d.id === 'string' && d.id !== '' && typeof d.index === 'string' && d.index !== '' && Number.isFinite(d.year);
const rawRegistry = (key, validList) => (Array.isArray(rawRegistries[key]) ? rawRegistries[key] : validList);
const writeRegistry = async (key, nextRaw, isValid) => {
  await set(key, nextRaw); // IDB first: failure leaves cache untouched
  rawRegistries[key] = nextRaw;
  memCache.set(key, nextRaw.filter(isValid));
};

/**
 * Create a dataset for an (index, year) combination. Returns the existing
 * one when that combination already exists — a dataset is never duplicated.
 * The new dataset starts empty; weeks are added with the + button as usual.
 */
const createDatasetInner = async (index, year) => {
  const typedIndex = String(index).trim();
  const cleanYear = Number(year);
  if (!typedIndex) throw new Error('Index name is required.');
  if (!Number.isInteger(cleanYear) || cleanYear < 2000 || cleanYear > 2100) {
    throw new Error('Year must be between 2000 and 2100.');
  }
  const datasets = getDatasets();
  // Round 26 A1 (2027 rollover trap): a case/slug variant of an
  // existing index ("nifty 50" / "Nifty-50" for "Nifty 50") used
  // to create a SECOND index holding only the new year — history
  // appeared missing, and rename could never merge them (it
  // refuses case/slug clashes). The variant is the same index:
  // create the year under the existing canonical name. If legacy
  // data already holds two slug-matching index names, the typed
  // variant is ambiguous — refuse by name; the exact name of
  // either still works.
  const exactIndex = datasets.some((d) => d.index === typedIndex);
  const variantMatches = exactIndex ? [] : [...new Set(datasets.map((d) => d.index))]
    .filter((i) => i.trim().toLowerCase() === typedIndex.toLowerCase()
      || slugifyIndex(i) === slugifyIndex(typedIndex));
  if (variantMatches.length > 1) {
    throw new Error(`"${typedIndex}" could mean more than one existing index (${variantMatches.map((i) => `"${i}"`).join(', ')}), so nothing was created. Type the exact index name to add ${cleanYear} under it.`);
  }
  const cleanIndex = variantMatches[0] ?? typedIndex;
  const id = datasetIdFor(cleanIndex, cleanYear);
  // A renamed index keeps its original dataset ids (renameIndex),
  // so the same index+year may already exist under a pre-rename id:
  // return it instead of creating a second journal for the pair.
  const samePair = datasets.find((d) => d.index === cleanIndex && d.year === cleanYear);
  if (samePair) return samePair;
  const existing = datasets.find((d) => d.id === id);
  if (existing) {
    // Round 18 A-M8: slug collisions silently merged indexes —
    // "Nifty-50" / "nifty 50!" slugify to the same id as
    // "Nifty 50", and the second index's journal WAS the first's,
    // with no message. Same name+year is the idempotent re-add;
    // a different name landing on the same id is refused by name.
    if (existing.index !== cleanIndex || existing.year !== cleanYear) {
      throw new Error(`"${cleanIndex} · ${cleanYear}" would use the same storage id as the existing "${existing.index} · ${existing.year}" journal, so it was not created — the two would share one journal. Rename the index slightly (for example add a suffix) and try again.`);
    }
    return existing;
  }
  // An invalid-filtered registry entry with this id still owns
  // its data keys; creating a fresh dataset over it would merge
  // into that data under a new name.
  const rawClash = rawRegistry('sb_datasets', datasets)
    .find((d) => d && typeof d === 'object' && d.id === id);
  if (rawClash) {
    throw new Error(`A stored journal entry already uses the storage id for "${cleanIndex} · ${cleanYear}" but could not be read, so nothing was created over its data. Rename the index slightly and try again.`);
  }
  const ds = { id, index: cleanIndex, year: cleanYear };
  await writeRegistry('sb_datasets', [...rawRegistry('sb_datasets', datasets), ds], isDatasetEntry);
  return ds;
};
export const createDataset = (index, year) =>
  withOperationLock('create dataset', () => createDatasetInner(index, year));

/**
 * Switch the journal to another dataset: persists the choice, then reloads
 * the memory cache from IndexedDB for that dataset only. The caller must
 * re-read getExtraWeeks() / getDatasets() afterwards (React state).
 */
export const switchDataset = (id) =>
  // Round 10 HIGH3 + round 13 HIGH1: serialised by the operation
  // mutex against every other switch/import/format/delete/export.
  withOperationLock('switch dataset', () => switchDatasetInner(id));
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
  const previousId = currentDatasetId;
  await set('sb_current_dataset', id); // IDB first: a failed write keeps the old dataset current
  currentDatasetId = id;
  // A-H4: edits typed while the new dataset loads belong to the
  // dataset still on screen (previousId) — queue + replay there.
  loadEditDatasetId = previousId;
  try {
    await initStorageQueued();
  } catch (e) {
    currentDatasetId = previousId;
    await set('sb_current_dataset', previousId).catch(() => {});
    throw e;
  } finally {
    loadEditDatasetId = null;
  }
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
const createGroupInner = async (name, query) => {
  const cleanName = String(name ?? '').trim();
  const cleanQuery = String(query ?? '').trim();
  if (!cleanName) throw new Error('Group name is required.');
  if (!cleanQuery) throw new Error('Group query is required.');
  const group = { id: `grp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name: cleanName, query: cleanQuery };
  await writeRegistry('sb_groups', [...rawRegistry('sb_groups', getGroups()), group], isGroupEntry);
  return group;
};
export const createGroup = (name, query) =>
  withOperationLock('create group', () => createGroupInner(name, query));
const renameGroupInner = async (id, name) => {
  const cleanName = String(name ?? '').trim();
  if (!cleanName) throw new Error('Group name is required.');
  const nextRaw = rawRegistry('sb_groups', getGroups())
    .map((g) => (isGroupEntry(g) && g.id === id ? { ...g, name: cleanName } : g));
  await writeRegistry('sb_groups', nextRaw, isGroupEntry);
  return getGroups().find((g) => g.id === id) ?? null;
};
export const renameGroup = (id, name) =>
  withOperationLock('rename group', () => renameGroupInner(id, name));
const deleteGroupInner = async (id) => {
  const nextRaw = rawRegistry('sb_groups', getGroups())
    .filter((g) => !(isGroupEntry(g) && g.id === id));
  await writeRegistry('sb_groups', nextRaw, isGroupEntry);
};
export const deleteGroup = (id) =>
  withOperationLock('delete group', () => deleteGroupInner(id));

/* ─── Events: freeform grids for very specific events ───
 * An event is NOT an Index × Year dataset — it is a freeform grid of
 * plain boxes (text, numbers, pictures) for one specific event, e.g.
 * a budget day or an expiry. So it lives in a DIFFERENT format:
 *   sb_events            = [{ id, name, index, createdAt }] (global registry)
 *   sb_ev_<eventId>      = { v: 1, cols: [{ id, w, heading }], rows: [{ id, h, cells: { [colId]: cell } }] }
 *   sb_ev_<id>__img_<rowId>_<colId> = original image Blob for an image cell
 * A cell is { t: 'text', v: '...' } or { t: 'image', ann?, detail? }.
 * Replica (2026-12-27): first/last columns are typed-text notes,
 * middle columns are chart cells with detail pages; detail =
 * { notes: rich-text HTML, tags: [..] } stored inside the cell, and
 * a chart cell with detail but no picture yet is
 * { t: 'image', empty: true, detail } (no picture Blob referenced).
 * Headings are per-column, empty by default, user-typed.
 * The grid starts 7 columns (80 + 5x225 chart + 260) and 4 rows; rows always span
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
// Round 23 B2/A-M2: event detail inline tier — 1600px medium, like
// journal detail (grid = 480px thumb, fullscreen = original).
// Derived key — backup excludes it, regenerates on demand; the
// original Blob is never re-encoded or replaced by it.
const eventMedKey = (eventId, rowId, colId) => `sb_ev_${eventId}__med_${rowId}_${colId}`;
const isEventEntry = (e) => e && typeof e === 'object' && typeof e.id === 'string' && e.id !== '' && typeof e.name === 'string' && e.name !== '' && typeof e.index === 'string' && e.index !== '';
export const getEvents = () => {
  const raw = memCache.get('sb_events');
  return Array.isArray(raw) ? raw.filter(isEventEntry) : [];
};
const createEventInner = async (name, index) => {
  const cleanName = String(name ?? '').trim();
  const cleanIndex = String(index ?? '').trim();
  if (!cleanName) throw new Error('Event name is required.');
  if (!cleanIndex) throw new Error('Index name is required.');
  // Round 26 A2: the dropdown identifies events by name — the
  // rename path already refuses a duplicate, but create did not,
  // so two indistinguishable rows could be made. Same check,
  // before any write. (Import keeps legacy duplicates with a
  // warning instead of rejecting the whole restore.)
  const clash = getEvents().find((e) => e.name.trim().toLowerCase() === cleanName.toLowerCase());
  if (clash) throw new Error(`An event named "${clash.name}" already exists. Choose a different name.`);
  const ev = { id: `ev-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name: cleanName, index: cleanIndex, createdAt: Date.now() };
  // Round 13 HIGH4: grid first, registry second, with compensation.
  // The old order (cache, registry, grid) left a registered event
  // with no grid — or a cache-only event — when a write failed. An
  // orphan grid from a crash between the writes is swept at init.
  await set(eventGridKey(ev.id), defaultEventGrid());
  try {
    await writeRegistry('sb_events', [...rawRegistry('sb_events', getEvents()), ev], isEventEntry);
  } catch (e) {
    await del(eventGridKey(ev.id)).catch(() => {}); // compensate: no orphan grid
    throw e;
  }
  return ev;
};
export const createEvent = (name, index) =>
  withOperationLock('create event', () => createEventInner(name, index));
const renameEventInner = async (id, name) => {
  const cleanName = String(name ?? '').trim();
  if (!cleanName) throw new Error('Event name is required.');
  const events = getEvents();
  if (!events.some((e) => e.id === id)) throw new Error('That event no longer exists.');
  // The dropdown identifies events by name: a rename onto another
  // event's name (case-insensitively) would make two rows read the
  // same, so refuse it and leave the registry untouched.
  const clash = events.find((e) => e.id !== id
    && e.name.trim().toLowerCase() === cleanName.toLowerCase());
  if (clash) throw new Error(`An event named "${clash.name}" already exists. Choose a different name.`);
  const nextRaw = rawRegistry('sb_events', events)
    .map((e) => (isEventEntry(e) && e.id === id ? { ...e, name: cleanName } : e));
  await writeRegistry('sb_events', nextRaw, isEventEntry);
  return getEvents().find((e) => e.id === id) ?? null;
};
export const renameEvent = (id, name) =>
  withOperationLock('rename event', () => renameEventInner(id, name));

/**
 * Rename an index everywhere its name is stored, preserving every
 * dataset id (so all journal data, the current-dataset pointer,
 * groups/search/view state keyed by id, and backups are untouched):
 * each dataset of the index gets the new `index` label, and events
 * filed under the old name follow it. Empty names and names another
 * index already uses (case-insensitively, or slugifying to the same
 * storage slug) are refused before anything is written. If the
 * events write fails after the datasets write landed, the datasets
 * registry is rolled back so the two never disagree.
 */
const renameIndexInner = async (oldName, newName) => {
  const cleanOld = String(oldName ?? '').trim();
  const cleanNew = String(newName ?? '').trim();
  if (!cleanNew) throw new Error('Index name is required.');
  const datasets = getDatasets();
  if (!datasets.some((d) => d.index === cleanOld)) {
    throw new Error(`That index ("${cleanOld}") no longer exists.`);
  }
  if (cleanNew === cleanOld) return datasets;
  const others = [...new Set(datasets.map((d) => d.index))].filter((i) => i !== cleanOld);
  const clash = others.find((i) => i.trim().toLowerCase() === cleanNew.toLowerCase()
    || slugifyIndex(i) === slugifyIndex(cleanNew));
  if (clash) throw new Error(`An index named "${clash}" already exists. Choose a different name.`);
  const prevDatasetsRaw = rawRegistry('sb_datasets', datasets);
  const nextDatasetsRaw = prevDatasetsRaw
    .map((d) => (isDatasetEntry(d) && d.index === cleanOld ? { ...d, index: cleanNew } : d));
  const events = getEvents();
  const nextEventsRaw = rawRegistry('sb_events', events)
    .map((e) => (isEventEntry(e) && e.index === cleanOld ? { ...e, index: cleanNew } : e));
  await writeRegistry('sb_datasets', nextDatasetsRaw, isDatasetEntry);
  try {
    await writeRegistry('sb_events', nextEventsRaw, isEventEntry);
  } catch (e) {
    // Round 26 A6: a failed rollback used to be swallowed, so the
    // registries silently disagreed (datasets renamed, events
    // still filed under the old name) behind an error that named
    // only the events failure. Surface the partial state.
    try {
      await writeRegistry('sb_datasets', prevDatasetsRaw, isDatasetEntry);
    } catch (rollbackError) {
      throw new Error(`The index was renamed to "${cleanNew}" in the journal list, but its events could not be moved from "${cleanOld}" (${e?.message ?? e}) and rolling the journal list back also failed (${rollbackError?.message ?? rollbackError}). The journals are safe under "${cleanNew}"; events still show "${cleanOld}" as their index. Once storage recovers, rename "${cleanNew}" back to "${cleanOld}" and then to "${cleanNew}" again to bring the events across.`);
    }
    throw e;
  }
  return getDatasets();
};
export const renameIndex = (oldName, newName) =>
  withOperationLock('rename index', () => renameIndexInner(oldName, newName));
const deleteEventInner = async (id) => {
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
  } catch (e) {
    // Round 21 A-M12: a failed snapshot used to proceed anyway, so
    // a later failure rolled back incompletely with no signal.
    // Nothing has been deleted yet — abort and restore the pending
    // state cleared above.
    deletedEventIds.delete(id);
    if (prevPending !== undefined && !pendingEventGrids.has(id)) pendingEventGrids.set(id, prevPending);
    if (prevSaveState !== undefined && !eventSaveState.has(id)) eventSaveState.set(id, prevSaveState);
    throw new Error(`The event could not be deleted safely (its data could not be read first), so nothing was deleted. ${e?.message ?? ''}`.trim());
  }
  try {
    const nextRaw = rawRegistry('sb_events', prevRegistry)
      .filter((e) => !(isEventEntry(e) && e.id === id));
    await writeRegistry('sb_events', nextRaw, isEventEntry);
    // Let any in-flight grid write land first, then delete — otherwise
    // its set() can resolve after the del and resurrect the grid.
    await (eventSaveChains.get(id) ?? Promise.resolve()).catch(() => {});
    // Round 10 event chain holes: a structural delete or picture
    // write still in flight must land (or be dropped by the dead
    // marker) BEFORE the picture sweep, or it resurrects data after.
    await (eventStructChains.get(id) ?? Promise.resolve()).catch(() => {});
    await Promise.allSettled([...eventImgChains.entries()]
      .filter(([k]) => k.startsWith(`${id}|`)).map(([, v]) => v));
    // A-M11: from here queued writes for THIS event drop (the
    // sweep below would delete them anyway); other events' queued
    // writes are untouched. Bumped late so a rolled-back delete
    // does not drop writes that were queued before it.
    bumpEventGeneration(id);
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
    if (prevPending !== undefined && !pendingEventGrids.has(id)) pendingEventGrids.set(id, prevPending);
    if (prevSaveState !== undefined && !eventSaveState.has(id)) eventSaveState.set(id, prevSaveState);
    // Write back preserving invalid entries; cache only on success.
    const mergedRaw = rawRegistry('sb_events', getEvents());
    const rawWithRestored = !restoredEntry || mergedRaw.some((e) => isEventEntry(e) && e.id === id)
      ? mergedRaw : [...mergedRaw, restoredEntry];
    await writeRegistry('sb_events', rawWithRestored, isEventEntry).catch(() => {
      memCache.set('sb_events', mergedRegistry); // storage failed: keep the event visible
    });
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
  eventSaveSeqs.delete(id); // round 15 retention
  eventSaveState.delete(id);
  eventSaveChains.delete(id);
  revokeEventCellImages(id);
};
export const deleteEvent = (id) =>
  withOperationLock('delete event', () => deleteEventInner(id));
export const defaultEventGrid = () => ({
  v: 1,
  cols: stampColumnRoles([80, 225, 225, 225, 225, 225, 260]
    .map((w, i) => ({ id: `c${i + 1}`, w, heading: '' }))),
  rows: [0, 1, 2, 3].map((i) => ({ id: `r${i + 1}`, h: 120, cells: {} })),
});
export const getEventGrid = async (eventId) => {
  const g = await get(eventGridKey(eventId));
  if (!g || !Array.isArray(g.cols) || !Array.isArray(g.rows)) return defaultEventGrid();
  // Normalise shapes a damaged/imported grid doc can carry, so opening
  // the event never crash-loops the journal: every col/row needs an id
  // and numeric size, every row a cells object, text cells a string,
  // image ann an array. An empty cols/rows list would brick the grid
  // (no cell to right-click), so it falls back to the default shape.
  // Round 21 A-M17: unknown fields (grid/col/row/cell, future cell
  // types) survive normalisation instead of being dropped on the
  // next save; duplicate col/row ids dedupe first-wins so picture
  // keys cannot collide (import already rejected duplicates;
  // stored damage did not).
  const seenColIds = new Set();
  const cols = g.cols.filter((c) => c && typeof c === 'object' && c.id != null && c.id !== '')
    .filter((c) => { const id = String(c.id); if (seenColIds.has(id)) return false; seenColIds.add(id); return true; })
    .map((c) => ({ ...c, id: String(c.id), w: Number.isFinite(c.w) ? c.w : 180, ...(c.heading != null ? { heading: typeof c.heading === 'string' ? c.heading : '' } : {}) }));
  const seenRowIds = new Set();
  const rows = g.rows.filter((r) => r && typeof r === 'object' && r.id != null && r.id !== '')
    .filter((r) => { const id = String(r.id); if (seenRowIds.has(id)) return false; seenRowIds.add(id); return true; })
    .map((r) => {
      const cells = {};
      if (r.cells && typeof r.cells === 'object') {
        for (const [colId, cell] of Object.entries(r.cells)) {
          if (!cell || typeof cell !== 'object') continue;
          if (cell.t === 'text') cells[colId] = { ...cell, t: 'text', v: typeof cell.v === 'string' ? cell.v : '' };
          else if (cell.t === 'image') {
            const { ann, ...rest } = cell;
            cells[colId] = Array.isArray(ann) ? { ...rest, t: 'image', ann } : { ...rest, t: 'image' };
          } else cells[colId] = cell;
        }
      }
      return { ...r, id: String(r.id), h: Number.isFinite(r.h) ? r.h : 120, cells };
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
/* Round 13 M2: stash sequences must be monotonic ACROSS sessions.
 * The per-key counters reset on reload, so a stale stash entry with
 * seq 5 from last session beat this session's seq-1 edit in the
 * merge, survived its save-clear, and replayed over the newer edit
 * at the next launch. One persisted counter (localStorage, written
 * synchronously at allocation) makes every seq ever issued larger
 * than every earlier one. Falls back to a time-based seq when
 * localStorage is unavailable. */
const STASH_SEQ_KEY = 'sb_stash_seq';
let lastStashSeq = 0;
let stashSeqLoaded = false;
const nextStashSeq = () => {
  // Round 15: read the persisted counter once per session (this
  // runs per keystroke via scheduleWeekSave); the write below stays
  // synchronous per allocation, which is what guarantees cross-
  // session monotonicity even if the clock moves backwards.
  if (!stashSeqLoaded) {
    stashSeqLoaded = true;
    try {
      if (typeof localStorage !== 'undefined') {
        lastStashSeq = Number(localStorage.getItem(STASH_SEQ_KEY)) || 0;
      }
    } catch { /* fall through to time-based */ }
  }
  const seq = Math.max(lastStashSeq, Date.now()) + 1;
  lastStashSeq = seq;
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(STASH_SEQ_KEY, String(seq));
  } catch { /* in-memory monotonicity still holds this session */ }
  return seq;
};
const deletedEventIds = new Set(); // in-flight saves must not resurrect a deleted event's grid
const eventSaveChains = new Map(); // eventId -> promise chain serialising grid writes
const eventSaveSeqs = new Map(); // eventId -> latest save sequence (stash versioning)
const nextEventSeq = (eventId) => {
  const seq = nextStashSeq(); // M2: monotonic across sessions
  eventSaveSeqs.set(eventId, seq);
  return seq;
};
/* Round 18 A-M11: per-event generation, bumped only when THAT
 * event is deleted (or a whole-database import wipes events).
 * Format/delete of a dataset used to bump one global
 * saveGeneration, silently dropping queued annotation/event
 * writes for data that SURVIVES the wipe — their promises
 * resolved as if saved. Queued writes now capture their owner's
 * generation: dataset writes use datasetGeneration, event
 * writes this map, and saveGeneration remains only as the
 * whole-database-import epoch. */
const eventGenerations = createGenerationMap({ max: 512 }); // round 28 C8
const eventGeneration = (id) => eventGenerations.get(id);
const bumpEventGeneration = (id) => eventGenerations.bump(id);
export const saveEventGrid = (eventId, grid, seq = nextEventSeq(eventId)) => {
  if (deletedEventIds.has(eventId)) return Promise.resolve();
  if (queueLoadEdit('eventGrid', eventId, null, grid)) return Promise.resolve(); // A-H4
  if (globalWipe) return Promise.resolve();
  const gen = eventGeneration(eventId);
  const wipeGen = saveGeneration;
  // Serialise writes per event (the week-doc discipline): overlapping
  // saves used to rely on IndexedDB transaction creation order to land
  // newest-last, which idb-keyval's async store acquisition does not
  // guarantee — a reorder reverted the grid with nothing left to retry.
  const prev = eventSaveChains.get(eventId) ?? Promise.resolve();
  const run = prev.then(() => (gen === eventGeneration(eventId) && wipeGen === saveGeneration ? writeEventGrid(eventId, grid, seq) : undefined));
  const stored = run.catch(() => {});
  eventSaveChains.set(eventId, stored);
  stored.then(() => { if (eventSaveChains.get(eventId) === stored) eventSaveChains.delete(eventId); });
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
  if (deletedEventIds.has(eventId)) return;
  if (queueLoadEdit('eventGrid', eventId, null, grid)) return; // A-H4
  if (globalWipe) return;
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
const eventImgUrlCache = new Map(); // `${eventId}|${rowId}|${colId}` -> blob: URL (null = known missing, round 15)
const EVENT_IMG_URL_CACHE_MAX = MEM.eventImgUrlMax; // round 15: window is ~144 cells; oldest are off-screen
const cacheEventImgUrl = (cacheKey, url) => {
  eventImgUrlCache.delete(cacheKey);
  eventImgUrlCache.set(cacheKey, url);
  while (eventImgUrlCache.size > EVENT_IMG_URL_CACHE_MAX) {
    const [oldKey, oldUrl] = eventImgUrlCache.entries().next().value;
    eventImgUrlCache.delete(oldKey);
    if (oldUrl) revokeBlobUrl(oldUrl);
  }
};
// Round 23: medium URLs are bigger; keep only a detail page's worth
// (current + neighbours stepped through), LRU like journal mediums.
const eventMedUrlCache = new Map();
const EVENT_MED_URL_CACHE_MAX = MEM.eventMedUrlMax;
const cacheEventMedUrl = (cacheKey, url) => {
  eventMedUrlCache.delete(cacheKey);
  eventMedUrlCache.set(cacheKey, url);
  while (eventMedUrlCache.size > EVENT_MED_URL_CACHE_MAX) {
    const [oldKey, oldUrl] = eventMedUrlCache.entries().next().value;
    eventMedUrlCache.delete(oldKey);
    if (oldUrl) revokeBlobUrl(oldUrl);
  }
};
const dropEventMedUrl = (cacheKey) => {
  const prev = eventMedUrlCache.get(cacheKey);
  if (prev) revokeBlobUrl(prev);
  eventMedUrlCache.delete(cacheKey);
};
/** Revoke every cached picture URL of one event and drop the entries.
 *  EventGrid calls this on unmount so reopening the event re-reads the
 *  Blobs instead of reusing a revoked URL (L4); deleteEvent uses it too. */
export const revokeEventCellImages = (eventId) => {
  for (const [cacheKey, url] of eventImgUrlCache) {
    if (cacheKey.startsWith(`${eventId}|`)) {
      if (url) { try { URL.revokeObjectURL(url); } catch { /* already revoked */ } }
      eventImgUrlCache.delete(cacheKey);
    }
  }
  for (const cacheKey of [...eventMedUrlCache.keys()]) {
    if (cacheKey.startsWith(`${eventId}|`)) dropEventMedUrl(cacheKey);
  }
};
/** Round 14 thumb eviction: release ONE cell's cached picture URL
 *  (revoke + drop) when its cell scrolls far out of the mounted
 *  window. Visited thumbs used to stay resident for the whole
 *  session. Reopening/scrolling back re-reads the Blob. The caller
 *  must not release a cell that is still displayed. */
export const releaseEventCellImage = (eventId, rowId, colId) => {
  const cacheKey = `${eventId}|${rowId}|${colId}`;
  const url = eventImgUrlCache.get(cacheKey);
  if (url) {
    try { URL.revokeObjectURL(url); } catch { /* already revoked */ }
    eventImgUrlCache.delete(cacheKey);
  }
  dropEventMedUrl(cacheKey);
};
let saveGeneration = 0; // whole-database import epoch only (A-M11: format/delete no longer bump it)
const eventImgChains = new Map(); // cacheKey -> chain serialising picture set/delete
const chainEventImg = (cacheKey, fn) => {
  const eventId = cacheKey.split('|')[0];
  const gen = eventGeneration(eventId);
  const wipeGen = saveGeneration;
  const prev = eventImgChains.get(cacheKey) ?? Promise.resolve();
  // MED5 (round 8): the stored chain must RETAIN its rejection —
  // exportDatabase allSettled()s these chains to detect a failed
  // picture write, but storing run.catch(()=>{}) made that check
  // dead code (always fulfilled). The next write still chains off a
  // caught view so one failure does not block later writes, and a
  // detached catch keeps an ignored return value from surfacing as
  // an unhandled rejection while allSettled still sees the failure.
  const run = prev.catch(() => {}).then(() => (gen === eventGeneration(eventId) && wipeGen === saveGeneration ? fn() : undefined));
  run.catch(() => {});
  eventImgChains.set(cacheKey, run);
  run.then(() => { if (eventImgChains.get(cacheKey) === run) eventImgChains.delete(cacheKey); }, () => {});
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
  const gen = eventGeneration(eventId);
  const wipeGen = saveGeneration;
  const stale = () => gen !== eventGeneration(eventId) || wipeGen !== saveGeneration || deletedEventIds.has(eventId) || globalWipe;
  const file = normalizeImageBlob(await canonicaliseStoredImage(rawFile) ?? rawFile);
  if (stale()) return null; // round 13: deleted/wiped during canonicalise
  // L6: same as setStoredImg — a 0-byte file is not a picture.
  if (file instanceof Blob && file.size === 0) throw new Error('Empty image file: the file has no data.');
  // A-M5: derive the thumbnail FIRST — that one decode is also the
  // validation (checked.decoded). The old path decoded three times
  // (caller, assert, derive). Only when derivation could not decode
  // (worker unavailable, header-proven tier-fit, invalid file) does
  // the assert run, still before anything is mutated.
  const checked = file instanceof Blob
    ? await createDerivativeChecked(file, { maxDim: THUMB_MAX_DIM, quality: 0.8 }).catch(() => null)
    : null;
  if (!checked?.decoded) await assertDecodableImage(file);
  if (stale()) return null;
  const key = eventImgKey(eventId, rowId, colId);
  await set(key, file);
  if (stale()) { await del(key).catch(() => {}); return null; } // wipe landed mid-write: do not resurrect
  const cacheKey = `${eventId}|${rowId}|${colId}`;
  eventImgLoadInflight.delete(cacheKey); // supersede any in-flight load of the old picture
  // Round 11 thumb tier: persist the derived grid thumbnail; the
  // cached URL is the THUMB (or the exact original when it fits the
  // tier, A-M2). Original stays untouched in IDB.
  const thumb = checked?.blob ?? null;
  if (stale()) return null; // derived tier must not resurrect after delete/wipe
  const thumbOk = thumb instanceof Blob && thumb !== file;
  if (thumbOk) await set(eventThumbKey(eventId, rowId, colId), thumb).catch(() => {});
  else await del(eventThumbKey(eventId, rowId, colId)).catch(() => {});
  // Round 23: a replaced picture's medium is stale — drop tier +
  // cached URL; detail regenerates it from the new original.
  eventMedLoadInflight.delete(cacheKey);
  dropEventMedUrl(cacheKey);
  await del(eventMedKey(eventId, rowId, colId)).catch(() => {});
  const prev = eventImgUrlCache.get(cacheKey);
  if (prev) revokeBlobUrl(prev);
  const url = URL.createObjectURL(thumbOk ? thumb : file);
  cacheEventImgUrl(cacheKey, url);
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
  const gen = eventGeneration(eventId);
  const wipeGen = saveGeneration;
  const load = (async () => {
    try {
      // Round 11: grid = thumbnail tier. Backfill from the original
      // once and persist; never hand the grid the full-res URL.
      const rawThumb = await get(eventThumbKey(eventId, rowId, colId)).catch(() => null);
      let blob = rawThumb != null ? await derivativeBlobOk(rawThumb) : null;
      if (!blob && rawThumb != null && !deletedEventIds.has(eventId) && !globalWipe) {
        await del(eventThumbKey(eventId, rowId, colId)).catch(() => {}); // A-M1 corrupt tier: regenerate below
      }
      if (!blob) {
        const original = await canonicaliseStoredImage(await get(eventImgKey(eventId, rowId, colId)));
        if (!original) {
          // Negative cache: no picture stored — don't re-read IDB on
          // every grid render. set/delete/revoke clears the entry.
          if (!deletedEventIds.has(eventId)
            && gen === eventGeneration(eventId) && wipeGen === saveGeneration
            && eventImgLoadInflight.get(cacheKey) === load) cacheEventImgUrl(cacheKey, null);
          return null;
        }
        if (deletedEventIds.has(eventId)) return null;
        const thumb = await createThumbnail(original).catch(() => null);
        if (thumb instanceof Blob && thumb !== original) {
          blob = thumb;
          // Round 13 HIGH5: never persist a derived tier for a
          // deleted/wiped event (export would promote it back).
          if (!deletedEventIds.has(eventId) && !globalWipe && gen === eventGeneration(eventId) && wipeGen === saveGeneration) {
            trackDerivedWrite(set(eventThumbKey(eventId, rowId, colId), thumb));
          }
        } else {
          blob = original; // derivation unavailable (tiny/legacy): only copy there is
        }
      }
      if (deletedEventIds.has(eventId) || globalWipe || gen !== eventGeneration(eventId) || wipeGen !== saveGeneration) return null;
      const url = URL.createObjectURL(blob);
      // Deleted/replaced while loading: the newer cache state wins.
      if (eventImgLoadInflight.get(cacheKey) !== load) {
        revokeBlobUrl(url);
        return eventImgUrlCache.get(cacheKey) ?? null;
      }
      cacheEventImgUrl(cacheKey, url);
      return url;
    } finally {
      eventImgLoadInflight.delete(cacheKey);
    }
  })();
  eventImgLoadInflight.set(cacheKey, load);
  return load;
};
const eventMedLoadInflight = new Map(); // cacheKey -> promise (dedupe)
/** Round 23 B2/A-M2: 1600px medium for the event detail page inline
 *  chart (the grid thumb is 480px — soft in the ~920px detail
 *  frame). Backfilled from the original once and persisted as a
 *  derived tier; an original already <=1600px is served exact
 *  (no re-encode, no second copy). Null when there is no picture
 *  or derivation is unavailable — caller falls back to the thumb.
 *  The original Blob is never touched. */
export const getEventCellMediumImage = (eventId, rowId, colId) => {
  const cacheKey = `${eventId}|${rowId}|${colId}`;
  if (eventMedUrlCache.has(cacheKey)) {
    const url = eventMedUrlCache.get(cacheKey);
    cacheEventMedUrl(cacheKey, url); // LRU touch
    return Promise.resolve(url);
  }
  if (eventMedLoadInflight.has(cacheKey)) return eventMedLoadInflight.get(cacheKey);
  const gen = eventGeneration(eventId);
  const wipeGen = saveGeneration;
  const stale = () => deletedEventIds.has(eventId) || globalWipe
    || gen !== eventGeneration(eventId) || wipeGen !== saveGeneration;
  const load = (async () => {
    try {
      const rawMed = await get(eventMedKey(eventId, rowId, colId)).catch(() => null);
      let blob = rawMed != null ? await derivativeBlobOk(rawMed) : null;
      if (!blob && rawMed != null && !stale()) {
        await del(eventMedKey(eventId, rowId, colId)).catch(() => {}); // corrupt tier: regenerate
      }
      if (!blob) {
        const original = await canonicaliseStoredImage(await get(eventImgKey(eventId, rowId, colId)));
        if (!original || stale()) return null;
        const medium = await createMedium(original).catch(() => null);
        if (stale()) return null;
        if (medium instanceof Blob && medium !== original) {
          blob = medium;
          trackDerivedWrite(set(eventMedKey(eventId, rowId, colId), medium));
        } else {
          // Original fits the medium tier (or derivation
          // unavailable): serve it exact, store no copy.
          blob = original;
          await del(eventMedKey(eventId, rowId, colId)).catch(() => {});
        }
      }
      if (stale()) return null;
      const url = URL.createObjectURL(blob);
      if (eventMedLoadInflight.get(cacheKey) !== load) {
        revokeBlobUrl(url);
        return eventMedUrlCache.get(cacheKey) ?? null;
      }
      cacheEventMedUrl(cacheKey, url);
      return url;
    } finally {
      eventMedLoadInflight.delete(cacheKey);
    }
  })();
  eventMedLoadInflight.set(cacheKey, load);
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
  eventMedLoadInflight.delete(cacheKey);
  dropEventMedUrl(cacheKey);
  await del(eventImgKey(eventId, rowId, colId));
  await del(eventThumbKey(eventId, rowId, colId)).catch(() => {});
  await del(eventMedKey(eventId, rowId, colId)).catch(() => {});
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
// Round 15 retention: was a Map holding the last grid of every event
// forever. WeakMap keyed by the input grid object — the entry dies
// with the caller's grid reference.
const eventStructLast = new WeakMap(); // input grid -> output grid
// The caller's grid ref only updates when a delete returns, so a
// second delete started in between hands back the SAME pre-delete
// grid object. Recognise it and continue from the first delete's
// result instead of deleting against a stale grid (which could take
// the last remaining column/row and its pictures).
const structBaseGrid = (eventId, raw) => {
  void eventId;
  return (raw && typeof raw === 'object' && eventStructLast.get(raw)) || raw;
};
const chainEventStruct = (eventId, fn) => {
  const prev = eventStructChains.get(eventId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const stored = run.catch(() => {});
  eventStructChains.set(eventId, stored);
  // Round 15 retention: drop the settled chain (its closure holds grids).
  stored.then(() => { if (eventStructChains.get(eventId) === stored) eventStructChains.delete(eventId); });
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
  // Round 26 A5: the lock was UI-only (disabled menu buttons) —
  // storage itself now refuses a structural delete on a locked
  // grid, so no caller can bypass it.
  if (!grid || grid.locked || grid.cols.length <= 1 || !grid.cols.some((c) => c.id === colId)) return grid;
  const removed = [];
  for (const row of grid.rows) {
    if (row.cells[colId]?.t === 'image') removed.push([row.id, colId]);
  }
  // Stamp roles before stripping: remaining columns keep their
  // type (notes/chart) at their new position, so deleting the
  // first/last notes column never turns a chart column into
  // notes or strands its detail (2027-01-01).
  const strip = (g) => ({
    ...g,
    cols: stampColumnRoles(g.cols).filter((c) => c.id !== colId),
    rows: g.rows.map((row) => {
      if (!(colId in row.cells)) return row;
      const cells = { ...row.cells };
      delete cells[colId];
      return { ...row, cells };
    }),
  });
  const next = strip(grid);
  await saveEventGrid(eventId, next);
  if (getFailedEventSaves().includes(eventId)) { if (rawGrid && typeof rawGrid === 'object') eventStructLast.set(rawGrid, grid); return grid; } // grid not persisted: column/row and pictures stay, delete can be retried
  await Promise.allSettled(removed.map(([r, c]) => deleteEventCellImage(eventId, r, c)));
  // Edits made while the Blobs deleted live in the latest grid; apply
  // the removal to that and save it, so a debounced save of the
  // pre-delete grid cannot resurrect the column afterwards.
  const freshRaw = getGrid();
  const fresh = freshRaw === rawGrid ? grid : freshRaw;
  const final = fresh && fresh !== grid ? strip(fresh) : next;
  if (final !== next) await saveEventGrid(eventId, final);
  if (rawGrid && typeof rawGrid === 'object') eventStructLast.set(rawGrid, final);
  return final;
});

/** Delete a whole row from an event grid: the row and its picture
 *  Blobs go. Same grid-first shape as deleteEventColumn; never
 *  deletes the last row. */
export const deleteEventRow = (eventId, getGrid, rowId) => chainEventStruct(eventId, async () => {
  const rawGrid = getGrid();
  const grid = structBaseGrid(eventId, rawGrid);
  if (!grid || grid.locked || grid.rows.length <= 1 || !grid.rows.some((r) => r.id === rowId)) return grid; // A5 lock guard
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
  if (getFailedEventSaves().includes(eventId)) { if (rawGrid && typeof rawGrid === 'object') eventStructLast.set(rawGrid, grid); return grid; } // grid not persisted: column/row and pictures stay, delete can be retried
  await Promise.allSettled(removed.map(([r, c]) => deleteEventCellImage(eventId, r, c)));
  const freshRaw = getGrid();
  const fresh = freshRaw === rawGrid ? grid : freshRaw;
  const final = fresh && fresh !== grid ? strip(fresh) : next;
  if (final !== next) await saveEventGrid(eventId, final);
  if (rawGrid && typeof rawGrid === 'object') eventStructLast.set(rawGrid, final);
  return final;
});

/* ─── Cell chart images (Two-Tier Engine: Full-Res + Ultra-Fast Thumbnail) ─── */
const imgKey = (weekId, dayName, datasetId = currentDatasetId) => `${dsPrefix(datasetId)}img_${weekId}_${dayName}`;
const thumbKey = (weekId, dayName, datasetId = currentDatasetId) => `${dsPrefix(datasetId)}thumb_${weekId}_${dayName}`;
const medKey = (weekId, dayName, datasetId = currentDatasetId) => `${dsPrefix(datasetId)}med_${weekId}_${dayName}`;
const metaKey = (weekId, dayName, datasetId = currentDatasetId) => `${dsPrefix(datasetId)}meta_${weekId}_${dayName}`;
const remKey = (weekId, datasetId = currentDatasetId) => `${dsPrefix(datasetId)}rem_${weekId}`;
const wlblKey = (weekId, datasetId = currentDatasetId) => `${dsPrefix(datasetId)}wlbl_${weekId}`;
const notesKey = (weekId, dayName, datasetId = currentDatasetId) => `${dsPrefix(datasetId)}notes_${weekId}_${dayName}`;
const tagsKey = (weekId, dayName, datasetId = currentDatasetId) => `${dsPrefix(datasetId)}tags_${weekId}_${dayName}`;
const dateKey = (weekId, dayName, datasetId = currentDatasetId) => `${dsPrefix(datasetId)}date_${weekId}_${dayName}`;
const extraWeeksKey = (datasetId = currentDatasetId) => `${dsPrefix(datasetId)}extra_weeks`;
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
const wkKey = (weekId, datasetId = currentDatasetId) => `${dsPrefix(datasetId)}wk_${weekId}`;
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
  // Round 21 A-M18: WRONG-TYPE known fields ride extras too. The
  // fan-out shape guards rightly refuse to fan them into memCache,
  // but buildWeekDoc then rewrote the doc without them — stored
  // damage / a future format's field silently deleted by the first
  // unrelated edit. Extras merge UNDER the live value, so editing
  // that field supersedes the preserved wrong-type value; not
  // editing it keeps it byte-for-byte.
  if (doc.label != null && typeof doc.label !== 'object' && typeof doc.label !== 'string') top.label = doc.label;
  if (doc.remarks != null && typeof doc.remarks !== 'string') top.remarks = doc.remarks;
  if (doc.days != null && (typeof doc.days !== 'object' || Array.isArray(doc.days))) top.days = doc.days;
  const days = {};
  const rawDays = doc.days && typeof doc.days === 'object' && !Array.isArray(doc.days) ? doc.days : {};
  for (const [day, d] of Object.entries(rawDays)) {
    if (!d || typeof d !== 'object') { days[day] = d; continue; }
    if (!DAYS.includes(day)) { days[day] = d; continue; } // Saturday etc: whole day verbatim
    const extra = {};
    for (const [k, v] of Object.entries(d)) if (!KNOWN_DAY_FIELDS.has(k)) extra[k] = v;
    if (d.notes != null && typeof d.notes !== 'string') extra.notes = d.notes;
    if (d.tags != null && (!Array.isArray(d.tags) || d.tags.some((t) => typeof t !== 'string'))) extra.tags = d.tags;
    if (d.meta != null && (typeof d.meta !== 'object' || Array.isArray(d.meta))) extra.meta = d.meta;
    if (d.date != null && typeof d.date !== 'string') extra.date = d.date;
    if (d.rules != null && (typeof d.rules !== 'object' || Array.isArray(d.rules))) extra.rules = d.rules;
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
    // A-M18: a tags list carrying non-strings is preserved whole in extras, not fanned out filtered (the filtered copy would overwrite it on save).
    if (Array.isArray(d.tags) && d.tags.every((x) => typeof x === 'string')) memCache.set(tagsKey(weekId, day), d.tags);
    if (d.meta && typeof d.meta === 'object' && !Array.isArray(d.meta)) memCache.set(metaKey(weekId, day), d.meta);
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
  // Round 13 HIGH1: queued before its dataset was wiped — drop, or
  // the document resurrects under the wiped/deleted dataset.
  if (st.generation != null && datasetGeneration(st.datasetId) !== st.generation) return;
  if (datasetWiping(st.datasetId)) return;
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
      // Round 15 retention: the snapshot (a whole week doc, embedded
      // note images included) was retained per week for the session.
      // Once persisted and no newer edit is queued, drop it; the
      // stash sync only reads snapshots of pending/failed saves.
      if (st.seq === seq && !st.queued && !weekSaveTimers.has(key)) st.snapshot = null;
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
    st = { queued: false, chain: Promise.resolve(), inflight: false, failed: false, snapshot: null, seq: 0, datasetId, weekId, generation: datasetGeneration(datasetId) };
    weekSaveState.set(key, st);
  }
  // Capture the document NOW, under this dataset — the timer may
  // fire after a switch, when memCache belongs to another dataset.
  st.snapshot = buildWeekDoc(weekId, datasetId);
  st.generation = datasetGeneration(datasetId);
  st.seq = nextStashSeq(); // M2: monotonic across sessions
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
  // Round 13 M2: route through the per-week chain (like event
  // grids). The old direct write bypassed the chain and could land
  // AFTER a newer chained write, reverting the document. The stash
  // above is the unload safety net if the chain step never runs.
  for (const key of [...weekSaveTimers.keys()]) firePendingSave(key);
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
      // Package 2: existing doc + all field values in one
      // batched read; merge order below is unchanged.
      const [existing, ...fieldVals] = await batchedGetValues(
        [wkKey(weekId), ...fields.map(([k]) => k)]);
      const hadDoc = !!(existing && typeof existing === 'object');
      const doc = hadDoc ? { ...existing } : { v: 1 };
      if (doc.days == null) doc.days = {};
      for (const [fi, [, parsed]] of fields.entries()) {
        const val = fieldVals[fi];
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

/* ─── Derivative generation in a Web Worker (with main-thread fallback) ───
 * Round 15 M7: both workers sit behind a WorkerChannel — bounded
 * concurrency (image 2, backup 1), timeouts that start at dispatch
 * (not while queued), heartbeat-extended deadlines for the backup
 * parse, and timeout isolation: one stuck call fails alone and the
 * other active calls re-dispatch to a fresh worker, instead of every
 * pending call dying and falling back to main-thread decoding at
 * once. Backup parsing keeps its OWN worker (round 11) so a parse
 * can never kill thumbnail/medium derivation, and vice versa. */
const imageChannel = new WorkerChannel({
  name: 'image worker',
  maxConcurrent: 2,
  // Round 28 C7: bounded queue. Real producers are far below this
  // (backfill 4 sequential, uploads user-paced, export validation
  // sequential); overflow rejects WORKER_QUEUE_FULL and callers
  // treat it like a timeout (no main-thread decode storm).
  maxQueue: 64,
  timeoutMs: 10000,
  createWorker: () => {
    if (typeof Worker === 'undefined' || typeof window === 'undefined') return null;
    return new Worker(new URL('../workers/imageWorker.js', import.meta.url), { type: 'module' });
  },
});
const backupChannel = new WorkerChannel({
  name: 'backup worker',
  maxConcurrent: 1,
  // Queued backup payloads are transferred ArrayBuffers (real
  // bytes, potentially hundreds of MB) — keep the line short.
  // Import parsing is serialised by the operation mutex, so this
  // is a backstop, not a path a normal import can hit.
  maxQueue: 4,
  timeoutMs: 60000,
  createWorker: () => {
    if (typeof Worker === 'undefined' || typeof window === 'undefined') return null;
    return new Worker(new URL('../workers/backupWorker.js', import.meta.url), { type: 'module' });
  },
});
/** Worker saturation stats (round-15 measurement + diagnostics). */
export const getWorkerStats = () => ({
  image: imageChannel.getStats(),
  backup: backupChannel.getStats(),
});
const callWorker = (payload, timeoutMs = 10000) =>
  imageChannel.call(payload, { timeoutMs });
const callBackupWorker = (payload, { transfer, sizeBytes = 0 } = {}) =>
  backupChannel.call(payload, {
    transfer,
    // Heartbeat-extended: the worker beats every 5s while parsing;
    // 60s of silence means it is stuck, however large the file. The
    // absolute cap scales with size so a pathological parse still
    // ends (and, for large files, errors instead of re-parsing on
    // the main thread — see importDatabaseInner).
    heartbeatTimeoutMs: 60000,
    absoluteTimeoutMs: Math.max(180000, Math.ceil(sizeBytes / 1048576) * 3000),
  });

const generateDerivativeInWorker = async (blob, maxDim, quality) => {
  const data = await callWorker({ blob, maxDim, quality });
  if (data.error) throw new Error(data.error);
  // A-M2: blob null + reuse = original fits the tier, decoded fine.
  return { blob: data.blob ?? null, reuse: !!data.reuse };
};
/** A-M3: decode-validate in the image worker (export). Resolves
 *  true/false when the worker answered; throws coded transport
 *  errors (NO_WORKER / WORKER_TIMEOUT) for main-thread fallback. */
const validateImageInWorker = async (blob) => {
  try {
    const data = await callWorker({ blob, validate: true });
    return { ok: !data.error && data.ok === true, width: data.width, height: data.height };
  } catch (e) {
    // No worker / stuck worker: caller falls back to main-thread
    // decode for this image (correctness over smoothness).
    if (e && (e.code === 'NO_WORKER' || e.code === 'WORKER_TIMEOUT' || e.code === 'WORKER_ERROR' || e.code === 'WORKER_QUEUE_FULL')) return null;
    throw e;
  }
};

/** One worker pass, one decode: thumbnail + medium + dimensions.
 *  Returns null when the worker is unavailable or fails — the caller
 *  falls back to the old three-decode path. `blob` must be a Blob. */
const generateAllInWorker = async (blob) => {
  const data = await callWorker({ blob, deriveAll: true });
  if (data.error) throw new Error(data.error);
  // Tier reuse: medium null when the original is already ≤1600px
  // (round 11), thumb null when ≤480px (round 20 A-M2) — the
  // original IS that tier, no re-encode is stored.
  return { thumb: data.thumb ?? null, medium: data.medium ?? null, width: data.width, height: data.height };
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
  // Round 18 A-H1: never decode-expand an oversize stored original
  // (restored from a flagged backup) just to make tiers.
  const headDims = sniffImageDimensions(new Uint8Array(await blob.slice(0, 65536).arrayBuffer()), blob.type);
  if (headDims && !isImageSizeAllowed(headDims.width, headDims.height)) return null;
  try {
    const { thumb, medium, width, height } = await generateAllInWorker(blob);
    if ((thumb !== null && !(thumb instanceof Blob)) || (medium !== null && !(medium instanceof Blob))) return null;
    return { thumb, medium, width, height };
  } catch (e) {
    // Round 15 M7: a worker TIMEOUT is not "no worker" — rethrow it
    // (coded) so the upload path does not fall back to three
    // main-thread decodes; under saturation that fallback was the
    // decode storm. The original is already saved; tiers regenerate
    // via backfill / on demand. No-worker and worker errors still
    // return null and take the old fallback path.
    if (e && (e.code === 'WORKER_TIMEOUT' || e.code === 'WORKER_QUEUE_FULL')) throw e;
    return null;
  }
};

/** Dimensions of a Blob without decoding the whole image into the DOM. */
export const getImageDimensions = async (blob) => {
  if (!blob) return null;
  // Header dims first for oversize: answering must not decode it.
  if (blob instanceof Blob) {
    const headDims = sniffImageDimensions(new Uint8Array(await blob.slice(0, 65536).arrayBuffer()), blob.type);
    if (headDims && !isImageSizeAllowed(headDims.width, headDims.height)) return headDims;
  }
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
export const createDerivative = async (source, opts = {}) =>
  (await createDerivativeChecked(source, opts)).blob;
/** Checked form: { blob, decoded, fits } — decoded=true when a real
 *  decode succeeded (tier made, or original fits and is reused);
 *  fits=true when the original already fits the tier (A-M2: blob
 *  null, serve the original, store no re-encoded tier). Upload
 *  paths use `decoded` as their validation (A-M5: one decode). */
const createDerivativeChecked = async (source, { maxDim = THUMB_MAX_DIM, quality = 0.8 } = {}) => {
  if (!source) return { blob: source, decoded: false, fits: false };
  // Round 18 A-H1: oversize stored original -> no derivative decode.
  const srcBlob = source instanceof Blob ? source : await canonicaliseStoredImage(source).catch(() => null);
  if (srcBlob) {
    const headDims = sniffImageDimensions(new Uint8Array(await srcBlob.slice(0, 65536).arrayBuffer()), srcBlob.type);
    if (headDims && !isImageSizeAllowed(headDims.width, headDims.height)) return { blob: null, decoded: false, fits: false };
    // A-M2: header proves the original fits the tier — no decode,
    // no re-encode. (decoded stays false: header alone is not a
    // pixel validation, upload callers still assert in that case.)
    if (headDims && Math.max(headDims.width, headDims.height) <= maxDim) {
      return { blob: null, decoded: false, fits: true };
    }
  }
  if (typeof document === 'undefined') return { blob: source, decoded: false, fits: false };
  if (typeof window !== 'undefined' && window.navigator?.userAgent?.includes('jsdom')) {
    return { blob: source, decoded: true, fits: false };
  }
  // Worker path (Blobs only) — decoding + canvas happen off-thread.
  if (source instanceof Blob) {
    try {
      const out = await generateDerivativeInWorker(source, maxDim, quality);
      if (out.blob instanceof Blob) return { blob: out.blob, decoded: true, fits: false };
      if (out.reuse) return { blob: null, decoded: true, fits: true };
    } catch (e) {
      // M7: timeout -> no main-thread decode storm; the tier is
      // optional and regenerates later. Other failures fall through.
      if (e && (e.code === 'WORKER_TIMEOUT' || e.code === 'WORKER_QUEUE_FULL')) return { blob: null, decoded: false, fits: false };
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
    const finish = (res) => { // res: { blob, decoded, fits }
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = null; }
        resolve(res);
      }
    };
    const timer = setTimeout(() => finish({ blob: null, decoded: false, fits: false }), 10000);

    try {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        try {
          let width = img.naturalWidth || img.width;
          let height = img.naturalHeight || img.height;
          // A-M2 main-thread path: fits the tier -> reuse original.
          if (Math.max(width, height) <= maxDim) { finish({ blob: null, decoded: true, fits: true }); return; }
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
              if (!ctx) { finish({ blob: null, decoded: true, fits: false }); return; }
              ctx.imageSmoothingEnabled = true;
              ctx.imageSmoothingQuality = 'high';
              ctx.drawImage(img, 0, 0, width, height);
              offscreen.convertToBlob({ type: 'image/webp', quality })
                .then(blob => finish({ blob: blob ?? null, decoded: true, fits: false }))
                .catch(() => finish({ blob: null, decoded: true, fits: false }));
            } catch {
              finish({ blob: null, decoded: true, fits: false });
            }
          } else {
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            if (!ctx) { finish({ blob: null, decoded: true, fits: false }); return; }
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(img, 0, 0, width, height);
            canvas.toBlob((blob) => finish({ blob: blob ?? null, decoded: true, fits: false }), 'image/webp', quality);
          }
        } catch {
          finish({ blob: null, decoded: false, fits: false });
        }
      };
      img.onerror = () => finish({ blob: null, decoded: false, fits: false });
      if (source instanceof Blob) {
        objectUrl = URL.createObjectURL(source);
        img.src = objectUrl;
      } else if (typeof source === 'string') {
        img.src = source;
      } else {
        finish({ blob: null, decoded: false, fits: false });
      }
    } catch {
      finish({ blob: null, decoded: false, fits: false });
    }
  });
};

/** 480px grid thumbnail — GRID ONLY, never detail / lightbox. */
export const createThumbnail = (source) => createDerivative(source, { maxDim: THUMB_MAX_DIM, quality: 0.8 });

/** 1600px detail-page image — inline detail only, never the lightbox. */
export const createMedium = (source) => createDerivative(source, { maxDim: MEDIUM_MAX_DIM, quality: 0.85 });


/* ─── Round 18 A-H4: synchronous edits inside the switch/init/
 * import window ───
 * Week-doc setters mutate memCache unconditionally; only the
 * save scheduler checked the wipe guard. An edit landing after
 * currentDatasetId flipped but before init finished loading
 * snapshotted a doc built from the half-loaded cache and wrote
 * it over the real document (other fields lost); an edit during
 * import's globalWipe was cache-only and discarded by the
 * post-import init. Now such edits QUEUE with their intended
 * dataset (the pre-switch/pre-import dataset the user was
 * looking at) and replay after init completes, onto the fully
 * loaded cache (current dataset) or by read-modify-write of the
 * stored week document (other dataset) — never a partial doc.
 * Guards: an edit for a dataset being formatted/deleted is not
 * queued (destructive choice; no resurrection), and a queued
 * edit whose dataset was wiped/replaced since queueing
 * (generation changed) or is no longer registered is dropped
 * with a warning, not applied to whatever replaced it.
 * Round 26 A3: import is the exception the queue got wrong — an
 * edit landing inside a whole-database import's wipe window
 * queued with the POST-wipe generation and replayed onto the
 * imported data (event grids exempt from even that check). Now
 * an edit for data the in-flight import replaces is discarded
 * outright (whole-database: every kind; single-dataset: that
 * dataset's edits — surviving datasets/events still queue and
 * replay), and every queued edit carries the import epoch
 * (saveGeneration) so one queued BEFORE a wipe-all — e.g. a
 * failed replay retry — drops instead of landing on the import. */
let storageLoadDepth = 0; // init queued or running
let loadEditDatasetId = null; // intended dataset during switch/import/delete
const queuedLoadEdits = [];
const queueLoadEdit = (kind, weekId, dayName, value) => {
  if (storageLoadDepth === 0 && !globalWipe) return false;
  const datasetId = loadEditDatasetId ?? currentDatasetId;
  if (wipingDatasets.has(datasetId)) return false;
  if (globalWipe && importWipe
    && ((importWipe.wipeAll && !(kind === 'eventGrid' && importWipe.keepEvents))
      || (!importWipe.wipeAll && kind !== 'eventGrid' && datasetId === importWipe.targetId))) {
    console.warn('An edit made while a backup was being restored was not applied: the restore replaced that data.');
    return true; // handled by discarding: no cache mutation, no queue
  }
  queuedLoadEdits.push({
    kind, weekId, dayName, value, datasetId,
    generation: datasetGeneration(datasetId),
    epoch: saveGeneration,
  });
  return true;
};
const applyWeekEditToCache = ({ kind, weekId, dayName, value }) => {
  if (kind === 'notes') {
    if (value) memCache.set(notesKey(weekId, dayName), value); else memCache.delete(notesKey(weekId, dayName));
  } else if (kind === 'remarks') {
    if (value != null) memCache.set(remKey(weekId), value); else memCache.delete(remKey(weekId));
  } else if (kind === 'label') {
    memCache.set(wlblKey(weekId), value);
  } else if (kind === 'tags') {
    if (value?.length) memCache.set(tagsKey(weekId, dayName), value); else memCache.delete(tagsKey(weekId, dayName));
  } else if (kind === 'date') {
    if (value) memCache.set(dateKey(weekId, dayName), value); else memCache.delete(dateKey(weekId, dayName));
  } else if (kind === 'rules') {
    const answered = value ? Object.values(value).filter((v) => v === 1 || v === -1).length : 0;
    if (answered > 0) memCache.set(rulesKey(weekId, dayName), value); else memCache.delete(rulesKey(weekId, dayName));
  }
};
const applyWeekEditToDoc = (doc, { kind, dayName, value }) => {
  const next = { ...doc };
  if (kind === 'remarks') {
    if (value != null) next.remarks = value; else delete next.remarks;
    return next;
  }
  if (kind === 'label') { next.label = value; return next; }
  const field = { notes: 'notes', tags: 'tags', date: 'date', rules: 'rules' }[kind];
  if (!field) return next;
  const days = { ...(next.days && typeof next.days === 'object' ? next.days : {}) };
  const day = { ...(days[dayName] && typeof days[dayName] === 'object' ? days[dayName] : {}) };
  const empty = kind === 'tags' ? !value?.length
    : kind === 'rules' ? !(value && Object.values(value).some((v) => v === 1 || v === -1))
    : !value;
  if (empty) delete day[field]; else day[field] = value;
  if (Object.keys(day).length) days[dayName] = day; else delete days[dayName];
  if (Object.keys(days).length) next.days = days; else delete next.days;
  return next;
};
const replayQueuedLoadEdits = async () => {
  if (!queuedLoadEdits.length) return;
  const edits = queuedLoadEdits.splice(0);
  const registered = new Set(getDatasets().map((d) => d.id));
  const weekGroups = new Map(); // dataset|week -> edits
  const registeredEvents = new Set(getEvents().map((e) => e.id));
  for (const edit of edits) {
    const { kind, datasetId } = edit;
    // A3: queued before a whole-database import (epoch moved) —
    // the data it belonged to was replaced; never replay it onto
    // the imported copy. Event grids also need a still-registered
    // event, or the replay resurrects an orphan grid.
    if (edit.epoch !== saveGeneration
      || (kind === 'eventGrid' && !registeredEvents.has(edit.weekId))) {
      console.warn('An edit made while the journal was loading was not applied: its data was replaced or removed meanwhile.');
      continue;
    }
    if (kind !== 'eventGrid'
      && (!registered.has(datasetId) || datasetGeneration(datasetId) !== edit.generation)) {
      console.warn(`An edit made while the journal was loading was not applied: its dataset (${datasetId}) was replaced or removed meanwhile.`);
      continue;
    }
    try {
      if (kind === 'annotations') {
        const key = annKey(edit.weekId, edit.dayName, datasetId);
        if (edit.value?.length) await set(key, edit.value); else await del(key);
        if (datasetId === currentDatasetId) {
          if (edit.value?.length) memCache.set(key, edit.value); else memCache.delete(key);
        }
      } else if (kind === 'extraWeeks' || kind === 'params') {
        const key = kind === 'extraWeeks' ? extraWeeksKey(datasetId) : paramsKey(datasetId);
        await set(key, edit.value);
        if (datasetId === currentDatasetId) memCache.set(key, edit.value);
      } else if (kind === 'eventGrid') {
        if (!deletedEventIds.has(edit.weekId)) await set(eventGridKey(edit.weekId), edit.value);
      } else {
        const gk = `${datasetId}|${edit.weekId}`;
        if (!weekGroups.has(gk)) weekGroups.set(gk, []);
        weekGroups.get(gk).push(edit);
      }
    } catch (e) {
      console.warn('queued load-window edit failed to replay:', e);
      queuedLoadEdits.push(edit); // retry at the next init
    }
  }
  for (const group of weekGroups.values()) {
    const { datasetId, weekId } = group[0];
    try {
      if (datasetId === currentDatasetId) {
        for (const edit of group) applyWeekEditToCache(edit);
        bumpSearchDataVersion();
        bumpTagDataVersion();
        const doc = buildWeekDoc(weekId, datasetId);
        // Direct write: scheduleWeekSave refuses during globalWipe
        // (import init), and the cache is fully loaded by now.
        if (doc) await set(wkKey(weekId, datasetId), doc);
        else await del(wkKey(weekId, datasetId));
      } else {
        let doc = await get(wkKey(weekId, datasetId));
        doc = doc && typeof doc === 'object' ? doc : { v: 1 };
        for (const edit of group) doc = applyWeekEditToDoc(doc, edit);
        const hasContent = doc.label != null || doc.remarks != null || doc.days
          || Object.keys(doc).some((k) => k !== 'v');
        if (hasContent) await set(wkKey(weekId, datasetId), doc);
        else await del(wkKey(weekId, datasetId));
        bumpSearchDataVersion();
        bumpTagDataVersion();
      }
    } catch (e) {
      console.warn('queued load-window week edit failed to replay:', e);
      queuedLoadEdits.push(...group);
    }
  }
};

let initChain = Promise.resolve();
let initGeneration = 0;
/* Round 13 HIGH1: public init takes the operation mutex (it must not
 * read a half-wiped database during import/format); operations
 * already holding the mutex call initStorageQueued directly. */
export const initStorage = async (onProgress) => {
  // A-H4: depth rises SYNCHRONOUSLY, before the mutex await — an
  // edit in the same tick as the initStorage() call must queue,
  // not mutate the cache init is about to clear.
  storageLoadDepth++;
  try {
    return await withOperationLock('load journal', () => initStorageQueued(onProgress));
  } finally {
    storageLoadDepth--;
  }
};
const initStorageQueued = (onProgress) => {
  // Round 10 HIGH3: serialise inits — overlapping init/switch calls
  // interleaved registry/cache writes and the older could finish
  // last. Each run also gets a generation; thumb backfill from a
  // superseded run stops (thumbGeneration bumped at run start).
  const gen = ++initGeneration;
  storageLoadDepth++; // A-H4: edits from this moment queue for replay
  const run = initChain.then(() => initStorageInner(onProgress, gen));
  initChain = run.catch(() => {});
  return run.finally(() => { storageLoadDepth--; });
};
/* Package 2 (metadata critical path): batched value reads.
 * getMany in batches of 32 (one transaction per batch, was one
 * per key), values returned in key order so callers apply them
 * with exactly the old ordering semantics. A failed batch falls
 * back to per-key reads (which throw as the old code did). */
const batchedGetValues = async (keyList, batchSize = 32) => {
  const out = new Array(keyList.length);
  for (let i = 0; i < keyList.length; i += batchSize) {
    const batch = keyList.slice(i, i + batchSize);
    let vals;
    try {
      vals = await getMany(batch);
    } catch {
      vals = await Promise.all(batch.map((k) => get(k)));
    }
    for (let j = 0; j < batch.length; j++) out[i + j] = vals[j];
  }
  return out;
};
/* Package 2: scoped key scan. Startup used to getAllKeys() the
 * WHOLE store (every dataset/year/event, img+thumb+med per
 * chart — grows with total history) although init only reads
 * the current dataset's prefix plus sb_ev_* for the orphan
 * sweep. idb-keyval's keys() has no range form, so this reads
 * each prefix with an IDBKeyRange bound in one readonly
 * transaction on the same store idb-keyval uses
 * ('keyval-store'/'keyval' — its documented defaults; the
 * registry reads above have already created it). Any failure
 * falls back to the old full scan + filter, so behaviour is
 * identical, just slower. The legacy flat-key migration (no
 * registry) still full-scans: it genuinely needs every key. */
export const scanKeysWithPrefixes = async (prefixes) => {
  try {
    if (typeof indexedDB === 'undefined' || typeof IDBKeyRange === 'undefined') {
      throw new Error('no IDBKeyRange');
    }
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('keyval-store');
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains('keyval')) {
          req.result.createObjectStore('keyval');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('keyval', 'readonly');
        const store = tx.objectStore('keyval');
        const out = [];
        let pending = prefixes.length;
        if (!pending) { resolve(out); return; }
        for (const prefix of prefixes) {
          // Exact prefix range: [prefix, prefix-with-last-char+1)
          const upper = prefix.slice(0, -1)
            + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
          const req = store.getAllKeys(IDBKeyRange.bound(prefix, upper, false, true));
          req.onsuccess = () => {
            out.push(...req.result);
            if (--pending === 0) resolve(out);
          };
          req.onerror = () => reject(req.error);
        }
        tx.onerror = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  } catch {
    const all = await keys();
    return all.filter((k) => typeof k === 'string'
      && prefixes.some((prefix) => k.startsWith(prefix)));
  }
};
const initStorageInner = async (onProgress, gen) => {
  thumbGeneration++; // previous dataset's backfill must not write into this cache
  // Event image URLs are object URLs for Blobs read earlier. A fresh
  // load — including after a backup import, which reloads the app —
  // may hold different pictures under the same cell, so drop the cache.
  for (const url of eventImgUrlCache.values()) if (url) URL.revokeObjectURL(url);
  eventImgUrlCache.clear();
  for (const url of eventMedUrlCache.values()) if (url) URL.revokeObjectURL(url);
  eventMedUrlCache.clear();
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
  // Package 2: all four global registries in ONE batched read
  // (was four serial transactions spread across init). Reading
  // groups/events here instead of after the stash replays is
  // equivalent: replays write week docs / annotations / event
  // grids, never these registries, and the legacy migration
  // below excludes them. Creation of missing registries and
  // every guard below keep their old order and conditions.
  let [savedDatasets, savedCurrent, storedGroups, storedEvents] =
    await batchedGetValues(['sb_datasets', 'sb_current_dataset', 'sb_groups', 'sb_events']);
  let currentWritten = false;
  let knownAllKeys = null; // legacy path: adjusted full scan, reused below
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
      // Package 2: batched move — read all, write all new keys,
      // then delete the flat ones (a crash between write and
      // delete re-runs the migration over the same values; the
      // registry is still absent, so nothing is half-registered).
      const values = await batchedGetValues(legacyKeys);
      const entries = legacyKeys.map((k, i) => [`${target}${k.slice(3)}`, values[i]]);
      for (let i = 0; i < entries.length; i += 500) {
        await setMany(entries.slice(i, i + 500));
      }
      for (let i = 0; i < legacyKeys.length; i += 500) {
        await delMany(legacyKeys.slice(i, i + 500));
      }
      knownAllKeys = [
        ...preKeys.filter((k) => !legacyKeys.includes(k)),
        ...entries.map(([k]) => k),
      ];
    } else {
      knownAllKeys = preKeys;
    }
    await set('sb_datasets', datasets);
    await set('sb_current_dataset', DEFAULT_DATASET.id);
    currentWritten = true;
    savedDatasets = datasets; // round 15 M8: no second registry read
  }
  // Scan fix #2 (belt and braces for the parseBackup validation above):
  // a stored registry damaged by any route used to make initStorage
  // throw on every launch — datasets.some on a non-array, datasets[0].id
  // on an empty array — a permanent lockout. Keep the well-shaped
  // entries and fall back to the default dataset when none survive, so
  // the app opens instead. (Re-adding a dropped index/year recreates
  // the same id, so its data keys — still in IndexedDB — reappear.)
  const storedDatasets = savedDatasets; // M8: the read above is the only one
  let datasets = Array.isArray(storedDatasets) ? storedDatasets.filter(isDatasetEntry) : [];
  // Round 13 HIGH4: remember the raw list so a later mutation
  // preserves invalid entries instead of permanently deleting them.
  rawRegistries.sb_datasets = Array.isArray(storedDatasets) ? storedDatasets : null;
  if (datasets.length === 0) {
    datasets = [DEFAULT_DATASET];
    const preserved = Array.isArray(storedDatasets)
      ? storedDatasets.filter((d) => !isDatasetEntry(d)) : [];
    rawRegistries.sb_datasets = [DEFAULT_DATASET, ...preserved];
    await set('sb_datasets', rawRegistries.sb_datasets);
    await set('sb_current_dataset', DEFAULT_DATASET.id);
    currentWritten = true;
  }
  currentDatasetId = savedCurrent && datasets.some(d => d.id === savedCurrent)
    ? savedCurrent
    : datasets[0].id;
  // Package 2: no write transaction on every launch when the
  // stored selection already names the resolved dataset.
  if (!currentWritten && savedCurrent !== currentDatasetId) {
    await set('sb_current_dataset', currentDatasetId);
  }
  await replayPendingWeekSaves(new Set(datasets.map((d) => d.id)));
  await replayPendingAnnSaves(new Set(datasets.map((d) => d.id)));

  // 0b. Migrate this dataset's old per-key metadata into per-week
  //     documents (write-then-verify-then-delete, re-runnable). Takes
  //     the key list fetched below and returns it adjusted for the
  //     migration, so the metadata phase reads the post-migration state
  //     without a second full key scan (round-2 improvement 3).
  //     Other datasets migrate lazily when they are opened.
  // Package 2: scoped scan — current dataset + event keys only
  // (the legacy path reuses its adjusted full scan, filtered).
  const scanPrefixes = [dsPrefix(), 'sb_ev_'];
  let allKeys = knownAllKeys
    ? knownAllKeys.filter((k) => typeof k === 'string'
      && scanPrefixes.some((prefix) => k.startsWith(prefix)))
    : await scanKeysWithPrefixes(scanPrefixes);
  allKeys = await migrateWeekDocs(allKeys);
  if (gen !== initGeneration) return; // superseded while loading

  // Revoke the previous dataset's blob URLs before dropping the cache,
  // otherwise every index/year switch leaks thumbnail URLs.
  for (const url of memCache.values()) revokeBlobUrl(url);
  revokeAllThumbUrls();
  memCache.clear();
  weekDocExtras.clear(); // re-captured by the fan-out below, this dataset only
  mediumLru.clear(); // perf 2: the medium-URL bookkeeping restarts too
  fullImgLru.clear();
  thumbKnown.clear(); // repopulated by the thumbnail load below (round-2 improvement 4)
  chartKnown.clear();
  // Scroll round A: seed chart/thumb existence from the one key
  // scan NOW, before initStorage resolves and the journal paints —
  // the first frame already knows skeleton vs "No Trade" per cell.
  {
    const dp = dsPrefix();
    for (const k of allKeys) {
      if (typeof k !== 'string') continue;
      if (k.startsWith(`${dp}img_`)) chartKnown.add(k);
      else if (k.startsWith(`${dp}thumb_`)) thumbKnown.add(k);
    }
  }
  thumbBlobLru.clear(); // round 15: resident-thumb bookkeeping restarts too
  cancelAllThumbEvictions();
  memCache.set('sb_datasets', datasets);

  // Groups registry (global key): a damaged value falls back to an
  // empty list, same guard as the dataset registry above.
  // (storedGroups read with the other registries above.)
  // Round 18 A-M19: a fresh database never had these keys, so its
  // whole-database backup omitted the globals entirely (and a
  // restore then materialised them, breaking round-trip identity).
  // Create the empty registries once; a present-but-damaged value
  // is never overwritten.
  if (storedGroups === undefined) {
    storedGroups = [];
    await set('sb_groups', storedGroups).catch(() => {});
  }
  rawRegistries.sb_groups = Array.isArray(storedGroups) ? storedGroups : null;
  memCache.set('sb_groups', Array.isArray(storedGroups) ? storedGroups.filter(isGroupEntry) : []);
  const storedEventsWasMissing = storedEvents === undefined;
  if (storedEventsWasMissing) {
    storedEvents = [];
    await set('sb_events', storedEvents).catch(() => {});
  }
  rawRegistries.sb_events = Array.isArray(storedEvents) ? storedEvents : null;
  const eventEntries = Array.isArray(storedEvents) ? storedEvents.filter(isEventEntry) : [];
  memCache.set('sb_events', eventEntries);
  // Damaged/missing registry: replay anyway (shape-validated) rather
  // than lose the edit; intact registry: only registered events.
  await replayPendingEventGrids(
    Array.isArray(storedEvents) && !storedEventsWasMissing
      ? new Set(storedEvents.map((e) => e?.id).filter((id) => typeof id === 'string' && id !== ''))
      : null); // raw ids: an invalid-filtered entry still owns its grid (A-H3)
  // Sweep orphan event data: a delete that failed midway (or an
  // in-flight save landing after deletion) leaves sb_ev_* keys whose
  // event is no longer registered; export would carry them forever.
  // Only when the registry itself read as an array — a damaged
  // registry must never make every event look orphaned.
  // Round 18 A-H3: the registered set must come from the RAW
  // registry, not the filtered entries. An entry failing
  // isEventEntry (empty name/index from damage or a newer format)
  // is preserved in the raw registry by design (round 13) — but
  // its grid/pictures were swept as "orphans" and permanently
  // deleted at startup. Any raw entry carrying a usable id
  // protects its data; an entry with NO usable id might own any
  // of the unregistered keys, so the sweep stands down entirely
  // while one exists (orphans accumulate, nothing is destroyed).
  const rawEventIds = Array.isArray(storedEvents)
    ? storedEvents.map((e) => (e && typeof e === 'object' && typeof e.id === 'string' && e.id !== '' ? e.id : null))
    : [];
  // A just-created empty registry proves nothing about existing
  // sb_ev_* keys (registry lost / first run over old data): no sweep.
  if (Array.isArray(storedEvents) && !storedEventsWasMissing && rawEventIds.every((id) => id !== null)) {
    const registered = new Set(rawEventIds);
    const orphans = allKeys.filter((k) => {
      if (typeof k !== 'string' || !k.startsWith('sb_ev_')) return false;
      const rest = k.slice('sb_ev_'.length);
      const imgAt = rest.search(/__(img|thumb|med)_/);
      const id = imgAt === -1 ? rest : rest.slice(0, imgAt);
      return !registered.has(id);
    });
    if (orphans.length && gen === initGeneration) {
      // Round 13 M3: never sweep silently — name what was removed.
      // Round 15 M8: AWAIT the sweep under the operation mutex. The
      // old fire-and-forget dels could land after a following import
      // wrote a grid under the same event id, deleting the import.
      console.warn(`Removing ${orphans.length} orphan event entr${orphans.length === 1 ? 'y' : 'ies'} with no registered event:`, orphans);
      await runBatched(orphans, (k) => del(k), 16).catch(() => {});
    }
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
  // Package 2: getMany batches (one transaction per 32 keys,
  // was one per key), applied in key order — plain pass fully
  // before documents, exactly as before.
  const plainVals = await batchedGetValues(plainKeys);
  plainKeys.forEach((key, i) => memCache.set(key, plainVals[i]));
  const docVals = await batchedGetValues(docKeys);
  docKeys.forEach((key, i) => fanOutWeekDoc(key.slice(`${p}wk_`.length), docVals[i]));

  // 2. Thumbnails stream in AFTER first paint (perf step 6): this
  //    function resolves now, with the metadata in place, and the
  //    thumbnail load runs in the background — the journal renders
  //    immediately and cells fill in as their thumbnails arrive
  //    (subscribers are notified per batch). Full-res images are
  //    deliberately NOT loaded here: loading/decoding every chart up
  //    front is what blocked first paint and made scrolling janky. They
  //    are loaded lazily, on demand, by getStoredImgAsync() (only when
  //    a detail page / lightbox actually needs one).
  // A-H4: cache fully loaded — replay edits typed during the window.
  await replayQueuedLoadEdits();
  const generation = ++thumbGeneration;
  bumpSearchDataVersion(); // metadata reloaded: import / switch / format
  bumpTagDataVersion(); // tags reloaded with it
  loadThumbnails(onProgress, generation, allKeys, { deferPreload: true }).catch(() => {}); // M8: reuse the one key scan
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
export const loadThumbnails = async (onProgress, generation = thumbGeneration, knownKeys = null, { deferPreload = false } = {}) => {
  const p = dsPrefix();
  const allKeys = knownKeys ?? await scanKeysWithPrefixes([p]); // M8: init passes its scan; direct calls scan scoped (Package 2)
  const thumbKeys = allKeys.filter(k => typeof k === 'string' && k.startsWith(`${p}thumb_`));
  // Round 15: every stored thumb is KNOWN, but only a bounded
  // preload stays resident (see THUMB_BLOB_CACHE_MAX). The rest
  // load per-cell on mount via loadThumb.
  for (const k of thumbKeys) thumbKnown.add(k);
  for (const k of allKeys) {
    if (typeof k === 'string' && k.startsWith(`${p}img_`)) chartKnown.add(k);
  }
  // Scroll round A: preload VISIBLE/RESTORED weeks first (the
  // journal's priority hint), then neighbours in hint order, then
  // the rest — not the first keys in IndexedDB lexicographic
  // order, which started a restored position / large journal with
  // the wrong resident set. The hint usually lands just after
  // first paint, so the remaining queue re-sorts before each batch.
  const byHint = (a, b) =>
    (thumbPriorityOf(weekIdFromImageKey(a, 'thumb')) - thumbPriorityOf(weekIdFromImageKey(b, 'thumb')))
    || (a < b ? -1 : a > b ? 1 : 0);
  const preloadQueue = [...thumbKeys].sort(byHint);
  let preloaded = 0;
  // Loading round P2+P3: preload in two phases with batched
  // getMany reads (one transaction per 16, was 16 transactions).
  // Phase 1 serves ONLY the visible/restored hint weeks (<=90
  // thumbs ~ 18 weeks) so first paint does not compete with
  // hundreds of thumbs for weeks never opened; phase 2 fills the
  // resident cap on idle. On the startup path phase 1 first waits
  // (bounded 600ms) for the journal hint to land. Per-cell
  // loadThumb covers any jump into a not-yet-preloaded region.
  const preloadUpTo = async (limit) => {
    while (preloadQueue.length && preloaded < limit) {
      if (generation !== thumbGeneration) return;
      preloadQueue.sort(byHint);
      const batch = preloadQueue.splice(0, Math.min(16, limit - preloaded));
      preloaded += batch.length;
      let vals;
      try {
        vals = await getMany(batch);
      } catch {
        vals = await Promise.all(batch.map((key) => get(key).catch(() => undefined)));
      }
      await Promise.all(batch.map(async (key, i) => {
        const val = vals[i];
        // Scan fix #30: generation re-checked before writing — a
        // dataset switch mid-batch must not cache stale thumbs.
        if (generation !== thumbGeneration) return;
        // Stability round 4: delete/replace sentinel wins.
        if (memCache.get(key) === 'DELETED') return;
        // Cache the BLOB, not an object URL (perf step 7).
        // P2: trustMime — our own derived tiers skip the sniff
        // read; corrupt ones heal via <img> error (A-M1). Legacy
        // string thumbs still canonicalise + sniff inside.
        const okBlob = val != null ? await derivativeBlobOk(val, { trustMime: true }) : null;
        if (generation !== thumbGeneration || memCache.get(key) === 'DELETED') return;
        if (okBlob && typeof val === 'string') {
          memCache.set(key, val); // legacy data-URL thumb, validated
          thumbKnown.add(key);
        } else if (okBlob) {
          cacheThumbBlob(key, okBlob);
          thumbKnown.add(key);
          const weekId = weekIdFromImageKey(key, 'thumb');
          schedulePredecodeThumb(key, weekId, key.slice(key.lastIndexOf('_') + 1));
        } else {
          if (val != null) await del(key).catch(() => {});
          thumbKnown.delete(key); // corrupt or gone: backfill regenerates
        }
      }));
      if (generation !== thumbGeneration) return;
      if (onProgress) onProgress(Math.min(preloaded, THUMB_BLOB_CACHE_MAX), Math.min(thumbKeys.length, THUMB_BLOB_CACHE_MAX));
      notifyThumbs([...new Set(batch.map((k) => weekIdFromImageKey(k, 'thumb')))]);
    }
  };
  if (deferPreload) await waitForThumbHint(600);
  if (generation !== thumbGeneration) return;
  const hintThumbCount = thumbKeys.filter(
    (k) => thumbPriorityOf(weekIdFromImageKey(k, 'thumb')) < 10000).length;
  const phase1Limit = Math.min(
    THUMB_BLOB_CACHE_MAX,
    hintThumbCount > 0 ? Math.max(hintThumbCount, 90) : 90,
  );
  await preloadUpTo(phase1Limit);
  flushThumbsNotify(); // first-screen arrivals paint even if rAF throttled
  // Phase 2 on idle, floating so backfill scheduling below is not
  // blocked behind it; awaited at the end of loadThumbnails so
  // direct callers (tests) still observe the full resident set.
  const phase2 = (async () => {
    if (preloaded >= Math.min(THUMB_BLOB_CACHE_MAX, thumbKeys.length)) return;
    await new Promise((resolve) => {
      if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        window.requestIdleCallback(resolve, { timeout: 2000 });
      } else {
        setTimeout(resolve, 50);
      }
    });
    // Yield to an active scroll once, bounded — phase 2 must not
    // compete with a fling, nor starve forever.
    let waited = 0;
    while (isGridScrolling() && waited < 3000 && generation === thumbGeneration) {
      await new Promise((r) => setTimeout(r, 150));
      waited += 150;
    }
    await preloadUpTo(THUMB_BLOB_CACHE_MAX);
    flushThumbsNotify();
  })().catch(() => {});

  // Backfill missing thumbnails IN THE BACKGROUND, after first paint.
  // Scroll round C discipline:
  //  - visible-first (priority hint order, re-sorted as it moves);
  //  - NEVER install the full-res original as the grid source —
  //    the cell holds its skeleton until the 480px thumb lands
  //    (the old fallback decoded 3840px charts in the grid, then
  //    downshifted: the quality flicker);
  //  - while the user is scrolling, workers pause briefly and
  //    derive the THUMB ONLY; the 1600px medium is deferred to an
  //    idle pass afterwards (hover preload covers a detail open).
  const imgKeys = allKeys.filter(k => typeof k === 'string' && k.startsWith(`${p}img_`));
  const imgKeysWithoutThumb = imgKeys.filter(key => !thumbKnown.has(key.replace(`${p}img_`, `${p}thumb_`)) && !memCache.has(key.replace(`${p}img_`, `${p}thumb_`)));
  if (imgKeysWithoutThumb.length > 0) {
    const deferredMediums = [];
    const backfillOne = async (key) => {
      if (generation !== thumbGeneration) return;
      const tKey = key.replace(`${p}img_`, `${p}thumb_`);
      const epoch = imgEpochs.get(key) ?? 0;
      const val = await get(key);
      if (!val) { chartKnown.delete(key); return; }
      if (generation !== thumbGeneration) return;
      const srcBlob = val instanceof Blob ? val
        : await canonicaliseStoredImage(val).catch(() => null);
      if (!srcBlob) return;
      const scrolling = isGridScrolling();
      let derived = null;
      try {
        if (scrolling) {
          // Thumb only while scrolling; medium goes to the idle pass.
          const checked = await createDerivativeChecked(srcBlob, { maxDim: THUMB_MAX_DIM, quality: 0.8 });
          derived = { thumb: checked?.fits ? null : (checked?.blob ?? undefined), medium: undefined };
          deferredMediums.push(key);
        } else {
          derived = await createAllDerivatives(srcBlob);
        }
      } catch (e) {
        if (e && e.code === 'WORKER_TIMEOUT') {
          // Round 21 A-M4: no main-thread fallback decodes; the
          // skeleton holds and the next backfill / cell mount retries.
          notifyThumbs([weekIdFromImageKey(key, 'img')]);
          return;
        }
        derived = null;
      }
      try {
        if (derived && derived.thumb === null) {
          // A-M2: original fits the thumb tier — serve it exact;
          // cache the original Blob as the thumb (no re-encode).
          if (!imgEpochStaleByKey(key, epoch) && generation === thumbGeneration) {
            cacheThumbBlob(tKey, srcBlob);
            thumbKnown.add(tKey);
          }
        } else {
          const tBlob = derived?.thumb ?? await createThumbnail(val);
          if (generation !== thumbGeneration) return;
          if (tBlob && tBlob instanceof Blob && !imgEpochStaleByKey(key, epoch)) {
            revokeThumbUrlByKey(tKey);
            cacheThumbBlob(tKey, tBlob);
            thumbKnown.add(tKey);
            trackDerivedWrite(set(tKey, tBlob));
          }
        }
      } catch {
        // thumbnail generation failed; skeleton holds, retry next time
      }
      // Medium tier, unless deferred to the idle pass above.
      if (!scrolling) {
        try {
          const mKey = key.replace(`${p}img_`, `${p}med_`);
          if (!memCache.has(mKey)) {
            const existingMed = await get(mKey);
            const medOk = existingMed != null ? await derivativeBlobOk(existingMed) : null;
            if (existingMed != null && !medOk) await del(mKey).catch(() => {});
            if (!medOk && generation === thumbGeneration) {
              const mBlob = derived ? derived.medium : await createMedium(val);
              if (mBlob && mBlob instanceof Blob && mBlob !== val && !imgEpochStaleByKey(key, epoch)
                && generation === thumbGeneration) {
                const rest = key.slice(`${p}img_`.length);
                cacheMediumUrl(rest.slice(0, rest.lastIndexOf('_')), rest.slice(rest.lastIndexOf('_') + 1), URL.createObjectURL(mBlob));
                trackDerivedWrite(set(mKey, mBlob));
              }
            }
          }
        } catch {
          // medium is optional; detail falls back to the full image
        }
      }
      notifyThumbs([weekIdFromImageKey(key, 'img')]);
    };
    const backfill = async () => {
      if (generation !== thumbGeneration) return;
      const remaining = [...imgKeysWithoutThumb];
      const byHintImg = (a, b) =>
        (thumbPriorityOf(weekIdFromImageKey(a, 'img')) - thumbPriorityOf(weekIdFromImageKey(b, 'img')))
        || (a < b ? -1 : a > b ? 1 : 0);
      const worker = async () => {
        while (remaining.length) {
          if (generation !== thumbGeneration) return;
          // Pause/reduce during active scroll: wait for a lull
          // (capped, so continuous scrolling cannot starve backfill
          // forever — after the cap it proceeds thumb-only).
          let waited = 0;
          while (isGridScrolling() && waited < 3000) {
            await new Promise((r) => setTimeout(r, 120));
            waited += 120;
          }
          remaining.sort(byHintImg);
          const key = remaining.shift();
          if (key) await backfillOne(key).catch(() => {});
        }
      };
      await Promise.all([worker(), worker(), worker(), worker()]);
      flushThumbsNotify();
      // Idle pass: mediums deferred while scrolling.
      if (deferredMediums.length && generation === thumbGeneration) {
        const runMediums = async () => {
          for (const key of deferredMediums) {
            if (generation !== thumbGeneration) return;
            const mKey = key.replace(`${p}img_`, `${p}med_`);
            if (memCache.has(mKey)) continue;
            const existingMed = await get(mKey).catch(() => null);
            if (existingMed != null && await derivativeBlobOk(existingMed)) continue;
            const val = await get(key).catch(() => null);
            if (!val) continue;
            const mBlob = await createMedium(val).catch(() => null);
            if (mBlob && mBlob instanceof Blob && mBlob !== val && generation === thumbGeneration) {
              const rest = key.slice(`${p}img_`.length);
              cacheMediumUrl(rest.slice(0, rest.lastIndexOf('_')), rest.slice(rest.lastIndexOf('_') + 1), URL.createObjectURL(mBlob));
              trackDerivedWrite(set(mKey, mBlob));
            }
          }
        };
        if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
          window.requestIdleCallback(() => runMediums().catch(() => {}), { timeout: 5000 });
        } else {
          setTimeout(() => runMediums().catch(() => {}), 500);
        }
      }
    };
    if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(() => backfill().catch(() => {}), { timeout: 2000 });
    } else {
      setTimeout(() => backfill().catch(() => {}), 0);
    }
  }
  await phase2;
};

/** Synchronous, instantaneous thumbnail retrieval for the journal grid.
 *  The thumbnail blob is cached; its object URL is created lazily on
 *  first read (perf step 7) and revoked when the row unmounts, so only
 *  visible rows hold blob URLs. Legacy string values (data URLs) are
 *  returned as-is. */
export const getStoredThumb = (weekId, dayName) => {
  const k = thumbKey(weekId, dayName);
  const t = memCache.get(k);
  if (t === 'DELETED') return null;
  if (t instanceof Blob) {
    touchThumbLru(k); // round C: hit = use, for blob + URL LRUs
    let url = thumbUrlCache.get(k);
    if (!url) {
      url = URL.createObjectURL(t);
      thumbUrlCache.set(k, url);
      evictThumbUrls();
    }
    return url;
  }
  if (t) return t; // legacy data-URL thumb / upload placeholder / fits-tier
  // Scroll round C: NEVER fall back to the full-res original in the
  // grid — not for an evicted thumb (perf 5), and no longer for a
  // legacy chart whose thumb was never created either. The cell
  // holds its skeleton (round A) while loadThumb/backfill derives
  // the 480px thumb; decoding a 3840px chart in a grid cell, then
  // downshifting, was the quality flicker + decode storm.
  return null;
};

/* ─── Loading round P1: bounded thumb pre-decode ───
 * New-row arrival was decode-on-mount: the cell <img> decoded
 * (~17ms/thumb) serialised behind mount, competing with scroll
 * raster. Measured 2026-12-26: createImageBitmap(blob) does NOT
 * warm an <img> decode of the same blob (207ms vs 157ms cold for
 * 25 thumbs), while Image.decode() on the thumb URL does (3ms
 * for the second img). So pre-decode holds decoded Image objects
 * keyed by thumb key, pinning the object URL (retainThumbUrl) so
 * the cell mounts with the exact URL already in the browser
 * decode cache. Bounded: 120 entries AND 48MB estimated decoded
 * bytes (480x270x4 ~= 0.5MB each), LRU eviction skipping visible
 * weeks, concurrency 4, visible weeks first. Only hint weeks
 * (visible + overscan) are scheduled — phase-2 preload of 800
 * must not queue 800 decodes. Originals untouched; 480px tier
 * unchanged. */
const PREDECODE_MAX_COUNT = MEM.predecodeMaxCount;
const PREDECODE_MAX_BYTES = MEM.predecodeMaxBytes;
const PREDECODE_CONCURRENCY = 4;
const PREDECODE_QUEUE_MAX = 300; // Package 2: queue bound (decode-on-mount past it)
/* Package 2 (All/Groups parity): one pre-decode cache for journal
 * AND cross-year thumbs, sharing the same entry/byte caps.
 * Journal entries key by thumbKey (blob resident in memCache, URL
 * pinned via retainThumbUrl); cross-year entries key by the full
 * group thumb key (URL resident in groupThumbUrlCache, pinned via
 * retainGroupThumb). visibleId is the id the UI publishes in the
 * visible set: weekId for the journal, `${datasetId}|${weekId}`
 * cross-year. Invalidation mirrors each cache: replace/delete/
 * week-delete revoke the group thumb (dropping its pre-decode),
 * a switch/init clears cross entries with the group cache, and
 * URL eviction can never revoke a pinned (retained) URL. */
const predecodeCache = new Map(); // key -> {img,url,bytes,weekId,dayName,datasetId,visibleId}
const predecodeQueue = [];
const predecodeInflight = new Set();
let predecodeActive = 0;
const predecodeActiveJobs = new Set(); // jobs currently decoding (abandonable on clear)
let predecodeBytes = 0;
export const thumbPredecodeStats = () => ({
  count: predecodeCache.size, bytes: predecodeBytes, queued: predecodeQueue.length,
  crossYear: [...predecodeCache.values()].filter((h) => h.datasetId).length,
});
const releasePredecodePin = (hit) => {
  if (hit.datasetId) releaseGroupThumb(hit.datasetId, hit.weekId, hit.dayName);
  else releaseThumbUrl(hit.weekId, hit.dayName);
};
const dropPredecodeThumb = (key) => {
  const hit = predecodeCache.get(key);
  if (!hit) return;
  predecodeCache.delete(key);
  predecodeBytes -= hit.bytes;
  releasePredecodePin(hit);
  hit.img.src = '';
};
/* kind: 'journal' | 'cross' | null (all). Queued jobs of the
 * cleared kind release their inflight keys (round 24 A-M6) so
 * those thumbs can pre-decode again after a switch back; active
 * decodes keep theirs and discard by identity on completion. */
const clearPredecodeThumbs = (kind = null) => {
  const match = (datasetId) => kind === null || (kind === 'cross') === !!datasetId;
  for (const [key, hit] of [...predecodeCache]) {
    if (!match(hit.datasetId)) continue;
    // Releasing a pin can evict (and drop) later entries nestedly.
    if (!predecodeCache.delete(key)) continue;
    predecodeBytes -= hit.bytes;
    releasePredecodePin(hit);
    hit.img.src = '';
  }
  for (let i = predecodeQueue.length - 1; i >= 0; i--) {
    if (match(predecodeQueue[i].datasetId)) {
      predecodeInflight.delete(predecodeQueue[i].key);
      predecodeQueue.splice(i, 1);
    }
  }
  /* Package 2: abandon matching ACTIVE decodes too — a switch
   * used to leave their concurrency slots occupied until the
   * decode settled (forever, if it never did), starving the new
   * dataset's pre-decode. Their completion becomes a no-op. */
  for (const job of [...predecodeActiveJobs]) {
    if (!match(job.datasetId)) continue;
    job.abandoned = true;
    predecodeActiveJobs.delete(job);
    predecodeActive--;
    predecodeInflight.delete(job.key);
    releasePredecodePin(job);
  }
};
const evictPredecode = () => {
  while (predecodeCache.size > PREDECODE_MAX_COUNT || predecodeBytes > PREDECODE_MAX_BYTES) {
    let evicted = false;
    for (const [oldKey, hit] of predecodeCache) {
      if (isVisibleThumbWeek(hit.visibleId) && predecodeCache.size > 1) continue;
      dropPredecodeThumb(oldKey);
      evicted = true;
      break;
    }
    if (!evicted) break; // all visible: exceed rather than churn
  }
};
const pumpPredecode = () => {
  predecodeQueue.sort((a, b) => a.priority - b.priority);
  while (predecodeActive < PREDECODE_CONCURRENCY && predecodeQueue.length) {
    const job = predecodeQueue.shift();
    if (predecodeCache.has(job.key)) { predecodeInflight.delete(job.key); continue; }
    // Resolve + pin the exact URL the cell will mount with, and
    // capture the identity a replace/delete/switch would break.
    let url = null;
    let stillCurrent = null;
    if (job.datasetId) {
      url = groupThumbUrlCache.get(job.key) ?? null;
      const epoch = groupThumbEpochs.get(job.key);
      const generation = groupThumbGeneration;
      if (!url || !url.startsWith('blob:')
        || epoch !== job.epoch || generation !== job.generation) {
        predecodeInflight.delete(job.key); continue;
      }
      retainGroupThumb(job.datasetId, job.weekId, job.dayName);
      stillCurrent = () => groupThumbUrlCache.get(job.key) === url
        && (groupThumbEpochs.get(job.key)) === epoch
        && groupThumbGeneration === generation;
    } else {
      const blob = memCache.get(job.key);
      if (!(blob instanceof Blob)) { predecodeInflight.delete(job.key); continue; }
      url = getStoredThumb(job.weekId, job.dayName);
      if (!url || !url.startsWith('blob:')) { predecodeInflight.delete(job.key); continue; }
      retainThumbUrl(job.weekId, job.dayName); // pin URL in decode cache
      stillCurrent = () => memCache.get(job.key) === blob
        && thumbUrlCache.get(job.key) === url;
    }
    predecodeActive++;
    predecodeActiveJobs.add(job);
    const img = new Image();
    img.decoding = 'async';
    try { img.fetchPriority = isVisibleThumbWeek(job.visibleId) ? 'high' : 'low'; } catch { /* older engines */ }
    img.src = url;
    let settled = false;
    const done = (ok) => {
      if (settled || job.abandoned) return; // clear() already accounted it
      settled = true;
      clearTimeout(decodeTimer);
      predecodeActive--;
      predecodeActiveJobs.delete(job);
      predecodeInflight.delete(job.key);
      // Replaced/deleted/switched while decoding: never cache a
      // stale decode under the key.
      if (!ok || !stillCurrent()) {
        releasePredecodePin(job);
        img.src = '';
      } else {
        const bytes = Math.max(1, (img.naturalWidth || 480) * (img.naturalHeight || 270) * 4);
        predecodeCache.set(job.key, {
          img, url, bytes, weekId: job.weekId, dayName: job.dayName,
          datasetId: job.datasetId ?? null, visibleId: job.visibleId,
        });
        predecodeBytes += bytes;
        evictPredecode();
      }
      pumpPredecode();
    };
    // Bounded: a decode that never settles must not hold a slot.
    const decodeTimer = setTimeout(() => done(false), 5000);
    if (typeof img.decode === 'function') {
      img.decode().then(() => done(true), () => done(false));
    } else {
      img.onload = () => done(true);
      img.onerror = () => done(false);
    }
  }
};
const enqueuePredecode = (job) => {
  if (predecodeCache.has(job.key) || predecodeInflight.has(job.key)) return;
  if (predecodeQueue.length >= PREDECODE_QUEUE_MAX) return; // bounded; mount decodes
  predecodeInflight.add(job.key);
  predecodeQueue.push(job);
  pumpPredecode();
};
const schedulePredecodeThumb = (key, weekId, dayName) => {
  if (typeof Image === 'undefined') return;
  // Hint weeks only (visible + overscan). A mounted cell outside
  // the hint decodes via its own <img> as before.
  if (!isVisibleThumbWeek(weekId) && thumbPriorityOf(weekId) >= 10000) return;
  if (!(memCache.get(key) instanceof Blob)) return;
  enqueuePredecode({
    key, weekId, dayName, datasetId: null, visibleId: weekId,
    priority: isVisibleThumbWeek(weekId) ? 0 : 1 + thumbPriorityOf(weekId),
  });
};
/* Package 2: cross-year arrival / hint. The URL must already be
 * resident (getStoredThumbFor cached it); scheduling never reads
 * IndexedDB itself — the bounded thumb queue owns fetching, this
 * only warms decode of what arrived, exactly like the journal. */
const schedulePredecodeGroupThumb = (datasetId, weekId, dayName, priorityHint = null) => {
  if (typeof Image === 'undefined') return;
  const key = `sb_ds_${datasetId}__thumb_${weekId}_${dayName}`;
  const url = groupThumbUrlCache.get(key);
  if (!url || !url.startsWith('blob:')) return;
  const visibleId = `${datasetId}|${weekId}`;
  enqueuePredecode({
    key, weekId, dayName, datasetId, visibleId,
    epoch: groupThumbEpochs.get(key),
    generation: groupThumbGeneration,
    priority: isVisibleThumbWeek(visibleId) ? 0 : (priorityHint ?? 50),
  });
};
/** UI hint (All-years / Groups rangeChanged): warm decode for the
 *  visible + overscan cross-year cells whose thumbs are already
 *  URL-resident. Bounded by the caller's slice; cells not yet
 *  fetched schedule themselves on arrival in getStoredThumbFor. */
export const hintCrossYearPredecode = (cells) => {
  if (!Array.isArray(cells)) return;
  cells.slice(0, 180).forEach((c, i) => {
    if (c?.datasetId && c?.weekId && c?.dayName) {
      schedulePredecodeGroupThumb(c.datasetId, c.weekId, c.dayName, 1 + Math.floor(i / 5));
    }
  });
};
/* Hint moved (mount / rangeChanged): warm decode for resident
 * thumbs of hint weeks that have not mounted yet — jump scroll
 * into a preloaded region then mounts pre-decoded cells. */
const scheduleHintPredecode = () => {
  for (const weekId of thumbPriorityWeeks.slice(0, 18)) {
    for (const dayName of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']) {
      const key = thumbKey(weekId, dayName);
      if (memCache.get(key) instanceof Blob) schedulePredecodeThumb(key, weekId, dayName);
    }
  }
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
export const getStoredThumbFor = (datasetId, weekId, dayName) => {
  const tKey = `sb_ds_${datasetId}__thumb_${weekId}_${dayName}`;
  if (groupThumbNegative.has(tKey)) return Promise.resolve(null);
  const inflight = groupThumbInflight.get(tKey);
  if (inflight) return inflight;
  // Scroll round A: cross-year loads share the bounded queue
  // (priority by week hint), so a group fling cannot fire an
  // unbounded burst of IndexedDB reads either.
  const load = enqueueThumbLoad(`group|${tKey}`, weekId, null, {
    batchKey: tKey,
    // Round 22 A-H1: guards captured before getMany, as loadThumb.
    capture: () => ({
      epoch: groupThumbEpochs.get(tKey),
      generation: groupThumbGeneration,
      dsGen: datasetGeneration(datasetId),
    }),
    apply: (rawThumb, guard) => getStoredThumbForInner(datasetId, weekId, dayName, rawThumb, guard),
  })
    .then(() => groupThumbUrlCache.get(tKey) ?? null);
  groupThumbInflight.set(tKey, load);
  const done = () => { if (groupThumbInflight.get(tKey) === load) groupThumbInflight.delete(tKey); };
  load.then(done, done);
  return load;
};
const getStoredThumbForInner = async (datasetId, weekId, dayName, prefetchedThumb, guard) => {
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
  // Round 13 HIGH5 + round 22 A-H1: captured before the batched
  // read, so a delete/replace/wipe during getMany is stale here.
  const { epoch, generation, dsGen } = guard;
  const stale = () => (groupThumbEpochs.get(tKey)) !== epoch
    || generation !== groupThumbGeneration
    || datasetGeneration(datasetId) !== dsGen
    || datasetWiping(datasetId);
  if (stale()) return null;
  let url = null;
  const rawThumb = prefetchedThumb ?? null;
  // A-M1: validate the tier (legacy string thumbs included); a
  // corrupt one is deleted and regenerated from the original
  // below instead of serving a broken image forever.
  const thumb = rawThumb != null ? await derivativeBlobOk(rawThumb) : null;
  // Legacy data-URL thumb: validated, then served as-is (no
  // object URL to manage/revoke for a string).
  if (thumb) url = typeof rawThumb === 'string' ? rawThumb : URL.createObjectURL(thumb);
  else if (rawThumb != null && !stale()) await del(tKey).catch(() => {});
  let hadOriginal = false;
  if (!url) {
    // Round 11: NEVER fall back to the full original in a grid cell
    // (decoding 317 full charts is the jank the thumb tier exists to
    // avoid). Generate + persist the thumb from the original once;
    // if generation fails the cell holds its placeholder.
    const rawImg = await get(`sb_ds_${datasetId}__img_${weekId}_${dayName}`).catch(() => null);
    hadOriginal = rawImg != null;
    const img = await canonicaliseStoredImage(rawImg);
    if (img instanceof Blob) {
      const checked = await createDerivativeChecked(img, { maxDim: THUMB_MAX_DIM, quality: 0.8 }).catch(() => null);
      if (checked?.fits && !stale()) {
        url = URL.createObjectURL(img); // A-M2: exact original, no tier stored
      } else if (checked?.blob instanceof Blob && checked.blob !== img) {
        if (!stale()) {
          trackDerivedWrite(set(tKey, checked.blob));
          url = URL.createObjectURL(checked.blob);
        }
      }
    }
  }
  // Deleted/wiped while loading: caching now would resurrect the
  // deleted chart in group/All-years views (round 13 HIGH5).
  if (stale()) {
    if (url && url.startsWith('blob:')) revokeBlobUrl(url);
    return null;
  }
  if (url) {
    groupThumbUrlCache.set(tKey, url);
    evictGroupThumbs();
    schedulePredecodeGroupThumb(datasetId, weekId, dayName); // Package 2 parity
  } else if (!hadOriginal) {
    // Negative cache (round 15): no thumb and no original — repeat
    // group renders must not re-read IndexedDB for this cell.
    // Upload/delete clears it via revokeGroupThumbFor; capped.
    if (groupThumbNegative.size >= 500) groupThumbNegative.delete(groupThumbNegative.values().next().value);
    groupThumbNegative.add(tKey);
  }
  return url;
};

/** Round 24 B14: img-error heal for a cross-year thumb (group /
 *  All-years) — drop the tier + cached URL + negative entry and
 *  regenerate from the original, mirroring healThumbTier for the
 *  journal grid. A truncated thumb that sniffed clean used to
 *  settle the cell on "No Trade" for the session. */
export const healGroupThumbTier = async (datasetId, weekId, dayName) => {
  const tKey = `sb_ds_${datasetId}__thumb_${weekId}_${dayName}`;
  revokeGroupThumbFor(weekId, dayName, datasetId);
  await del(tKey).catch(() => {});
  return getStoredThumbFor(datasetId, weekId, dayName);
};

export const getStoredImgAsync = async (weekId, dayName) => {
  const kImg = imgKey(weekId, dayName); // captured: keys must not re-resolve after a switch
  const cached = memCache.get(kImg);
  if (cached) return cached === 'DELETED' ? null : cached;
  const datasetAtStart = currentDatasetId;
  const dsGen = datasetGeneration(datasetAtStart);
  const epoch = imgEpochs.get(kImg) ?? 0;
  const stale = () => currentDatasetId !== datasetAtStart
    || datasetGeneration(datasetAtStart) !== dsGen
    || (imgEpochs.get(kImg) ?? 0) !== epoch;
  const val = await get(kImg);
  if (!val) return null;
  // LOW34 + round 13 HIGH5: replaced/deleted/switched/wiped during
  // the read — the stale original must not be cached under the
  // (possibly new) dataset. Re-checked after EVERY await, including
  // canonicalise (the old code checked, then awaited, then cached
  // unconditionally under whatever dataset was current by then).
  if (stale()) {
    const racedNow = currentDatasetId === datasetAtStart ? memCache.get(kImg) : null;
    return racedNow && racedNow !== 'DELETED' ? racedNow : null;
  }
  const blob = await canonicaliseStoredImage(val);
  if (!blob) return null;
  if (stale()) return null;
  const url = URL.createObjectURL(blob);
  const raced = memCache.get(kImg);
  if (raced === 'DELETED') {
    revokeBlobUrl(url);
    return null;
  }
  if (raced) {
    if (url !== raced) revokeBlobUrl(url);
    return raced;
  }
  cacheFullImgUrl(kImg, url);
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
  cacheFullImgUrl(kImg, url);
  const rawThumb = await get(thumbKey(weekId, dayName)).catch(() => null);
  const thumb = rawThumb != null ? await derivativeBlobOk(rawThumb) : null;
  if (stale()) return url;
  if (thumb) {
    cacheThumbBlob(thumbKey(weekId, dayName), thumb);
    thumbKnown.add(thumbKey(weekId, dayName));
  } else if (rawThumb != null) {
    await del(thumbKey(weekId, dayName)).catch(() => {}); // A-M1
    thumbKnown.delete(thumbKey(weekId, dayName));
  }
  const rawMed = await get(medKey(weekId, dayName)).catch(() => null);
  const med = rawMed != null ? await derivativeBlobOk(rawMed) : null;
  if (stale()) return url;
  if (med) cacheMediumUrl(weekId, dayName, URL.createObjectURL(med));
  else if (rawMed != null) await del(medKey(weekId, dayName)).catch(() => {}); // A-M1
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
 * 2. LRU cap: at most 10 medium URLs are cached (round 15; was 20). Every site that
 *    creates a medium URL goes through cacheMediumUrl, which evicts
 *    the least-recently-used ones past the cap. This bounds the
 *    mediums preloaded for neighbouring days (preloadNeighbourImages)
 *    and any URL a late async continuation re-creates after its day
 *    was evicted. The cap is deliberately far above the live set (the
 *    current day + 2 preloaded neighbours), so it cannot evict the
 *    medium the user is looking at. */
const MEDIUM_URL_CACHE_MAX = MEM.mediumUrlMax; // round 15: detail + 2 neighbours + preload headroom
/* Round 15 full-image URL bound: detail unmount evicts its day, but
 * lightbox-from-grid and missed cleanups accumulated full-res object
 * URLs (each pins the original Blob) for the session. Cap 6, LRU;
 * never evict a URL the thumb entry still shares (upload placeholder). */
const FULL_IMG_URL_CACHE_MAX = MEM.fullImgUrlMax;
const fullImgLru = new Map(); // imgKey -> true
const cacheFullImgUrl = (key, url) => {
  memCache.set(key, url);
  fullImgLru.delete(key);
  fullImgLru.set(key, true);
  while (fullImgLru.size > FULL_IMG_URL_CACHE_MAX) {
    let evicted = false;
    for (const oldKey of fullImgLru.keys()) {
      if (oldKey === key) continue;
      const val = memCache.get(oldKey);
      const thumbVal = memCache.get(oldKey.replace('__img_', '__thumb_'));
      if (typeof val === 'string' && val.startsWith('blob:') && thumbVal === val) continue;
      fullImgLru.delete(oldKey);
      if (typeof val === 'string' && val.startsWith('blob:')) {
        revokeBlobUrl(val);
        memCache.delete(oldKey);
      }
      evicted = true;
      break;
    }
    if (!evicted) break;
  }
};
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
const cacheMediumUrl = (weekId, dayName, url, datasetId = currentDatasetId) => {
  const key = medKey(weekId, dayName, datasetId);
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
  fullImgLru.delete(imgKey(weekId, dayName));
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
  // A-M1: a corrupt medium is deleted and reported missing so
  // ensureMedium/resolveMediumAsync regenerates it from the
  // original, instead of blocking fallback forever.
  const blob = await derivativeBlobOk(val);
  if (!blob) {
    if (currentDatasetId === datasetAtStart) await del(medKey(weekId, dayName)).catch(() => {});
    return null;
  }
  // Round 13 HIGH5: re-check after canonicalise — cacheMediumUrl
  // keys by the CURRENT dataset, so caching now after a switch/wipe
  // would file the old dataset's medium under the new one.
  if (currentDatasetId !== datasetAtStart
    || (imgEpochs.get(imgKey(weekId, dayName)) ?? 0) !== epoch) {
    return currentDatasetId === datasetAtStart ? getStoredMedium(weekId, dayName) : null;
  }
  const racedAfter = memCache.get(medKey(weekId, dayName));
  if (racedAfter === 'DELETED') return null;
  if (racedAfter) { touchMediumKey(medKey(weekId, dayName)); return racedAfter; }
  const url = URL.createObjectURL(blob);
  cacheMediumUrl(weekId, dayName, url);
  return url;
};

/** Generate + persist the medium tier from the full image, on demand. */
export const ensureMedium = async (weekId, dayName) => {
  const datasetAtStart = currentDatasetId;
  const epochAtStart = imgEpochs.get(imgKey(weekId, dayName)) ?? 0;
  const dsGen = datasetGeneration(datasetAtStart);
  const stale = () => currentDatasetId !== datasetAtStart
    || datasetGeneration(datasetAtStart) !== dsGen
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
    const checked = await createDerivativeChecked(blob, { maxDim: MEDIUM_MAX_DIM, quality: 0.85 });
    if (checked.fits) return fullUrl; // A-M2 reuse (dims were unknown above)
    const mBlob = checked.blob;
    if (mBlob && mBlob instanceof Blob && mBlob !== blob && !imgEpochStale(weekId, dayName, epoch)
      && currentDatasetId === datasetAtStart) {
      // Scan fix #27: a concurrent generation may have landed first —
      // reuse its URL instead of creating (and leaking) a second one.
      const raced = getStoredMedium(weekId, dayName);
      if (raced) return raced;
      const url = URL.createObjectURL(mBlob);
      cacheMediumUrl(weekId, dayName, url);
      trackDerivedWrite(set(medKey(weekId, dayName), mBlob));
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

/* Package 2 (P8 medium-sooner): bounded intent preload queue.
 * Hover/focus intent and the idle visible-row pass used to call
 * resolveMediumAsync directly — unbounded, and competing with
 * scroll. Now every speculative medium goes through one queue:
 * concurrency 2 (the image worker's own bound, shared with thumb
 * derivation), at most 8 queued (newest intent wins the slots;
 * excess drops — the detail open still resolves on demand),
 * deduped per cell, dropped on dataset switch, and YIELDING
 * while the grid scrolls (re-checked every 200 ms, dropped
 * after 3 s so a stale hover never fires late). The detail
 * page's own resolveMediumAsync is NOT queued — opening a trade
 * always jumps the line. */
const MEDIUM_INTENT_CONCURRENCY = 2;
const MEDIUM_INTENT_QUEUE_MAX = 8;
const mediumIntentQueue = [];
const mediumIntentKeys = new Set();
let mediumIntentActive = 0;
let mediumIntentTimer = null;
export const mediumIntentStats = () => ({
  queued: mediumIntentQueue.length, active: mediumIntentActive,
});
const pumpMediumIntent = () => {
  if (mediumIntentTimer) { clearTimeout(mediumIntentTimer); mediumIntentTimer = null; }
  while (mediumIntentActive < MEDIUM_INTENT_CONCURRENCY && mediumIntentQueue.length) {
    const job = mediumIntentQueue[0];
    if (job.datasetId !== currentDatasetId || Date.now() - job.at > 3000) {
      mediumIntentQueue.shift();
      mediumIntentKeys.delete(job.key);
      continue;
    }
    if (isGridScrolling()) {
      // Yield to the scroll; retry shortly (bounded by the 3 s
      // staleness drop above).
      mediumIntentTimer = setTimeout(pumpMediumIntent, 200);
      return;
    }
    mediumIntentQueue.shift();
    mediumIntentActive++;
    resolveMediumAsync(job.weekId, job.dayName)
      .catch(() => {})
      .finally(() => {
        mediumIntentActive--;
        mediumIntentKeys.delete(job.key);
        pumpMediumIntent();
      });
  }
};
export const preloadMediumIntent = (weekId, dayName) => {
  if (!weekId || !dayName) return;
  if (getStoredMedium(weekId, dayName)) return; // already resident
  if (!chartKnown.has(imgKey(weekId, dayName))) return; // no chart, no medium
  const key = medKey(weekId, dayName);
  if (mediumIntentKeys.has(key) || mediumLoadInflight.has(key)) return;
  if (mediumIntentQueue.length >= MEDIUM_INTENT_QUEUE_MAX) return;
  mediumIntentKeys.add(key);
  mediumIntentQueue.push({ key, weekId, dayName, datasetId: currentDatasetId, at: Date.now() });
  pumpMediumIntent();
};
/* Idle visible-row pass (P8): after a fling/backfill a visible
 * chart's medium may still be deferred, so opening it upgrades
 * thumb -> medium. On idle, queue intent preloads for the exact
 * visible weeks' chart cells (bounded by the queue cap, yielding
 * to scroll). Deduped by week-set signature + 2 s cooldown so
 * rangeChanged churn cannot re-queue the same screen. */
let visibleMediumSig = '';
let visibleMediumAt = 0;
export const scheduleVisibleMediumPreload = (weekIds) => {
  if (!Array.isArray(weekIds) || !weekIds.length) return;
  const sig = `${currentDatasetId}|${weekIds.join(',')}`;
  const now = Date.now();
  if (sig === visibleMediumSig && now - visibleMediumAt < 2000) return;
  visibleMediumSig = sig;
  visibleMediumAt = now;
  const run = () => {
    if (sig !== visibleMediumSig) return; // screen moved on
    for (const weekId of weekIds.slice(0, 8)) {
      for (const dayName of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']) {
        preloadMediumIntent(weekId, dayName);
      }
    }
  };
  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(run, { timeout: 2000 });
  } else {
    setTimeout(run, 300);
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
const bumpImgEpoch = (weekId, dayName, datasetId = currentDatasetId) => {
  const k = imgKey(weekId, dayName, datasetId);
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
  // Round 13 HIGH1: capture dataset+generation at CALL time. The old
  // chain keyed by the call-time dataset but the inner write
  // re-resolved every key against whatever dataset was current when
  // it finally ran — an upload queued behind a slow derivative,
  // then a switch/format/delete, wrote into the wrong dataset or
  // resurrected into the wiped one.
  const cap = captureDataset();
  const key = imgKey(weekId, dayName, cap.datasetId);
  const prev = imgWriteChains.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(() => fn(cap));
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
  chainImgWrite(weekId, dayName, (cap) => setStoredImgInner(weekId, dayName, val, cap));
const setStoredImgInner = async (weekId, dayName, val, cap) => {
  const datasetAtStart = cap.datasetId;
  const isCurrent = () => currentDatasetId === datasetAtStart;
  const staleWrite = () => captureStale(cap)
    || weekSaveDead.has(weekSaveKey(weekId, datasetAtStart));
  if (staleWrite()) return null;
  const kImg = imgKey(weekId, dayName, datasetAtStart);
  const kThumb = thumbKey(weekId, dayName, datasetAtStart);
  const kMed = medKey(weekId, dayName, datasetAtStart);
  const kMeta = metaKey(weekId, dayName, datasetAtStart);

  // Delete path: null, undefined, or the 'DELETED' sentinel used by callers.
  // Bump the epoch FIRST: any upload for this cell still deriving must
  // not write its tiers back once it resolves (scan fix #1).
  if (val == null || val === 'DELETED') {
    bumpImgEpoch(weekId, dayName, datasetAtStart);
    bumpSearchDataVersion(); // M5: hasChart changed
    revokeBlobUrl(memCache.get(kImg));
    revokeBlobUrl(memCache.get(kThumb));
    revokeBlobUrl(memCache.get(kMed));
    memCache.set(kImg, 'DELETED');
    memCache.set(kThumb, 'DELETED');
    memCache.set(kMed, 'DELETED');
    mediumLru.delete(kMed); // perf 2: the deleted medium is no longer cached
    memCache.delete(kMeta);
    thumbKnown.delete(kThumb); // round-2 improvement 4
    if (isCurrent()) chartKnown.delete(kImg); // round A: skeleton -> No Trade
    revokeThumbUrl(weekId, dayName, datasetAtStart);
    revokeGroupThumbFor(weekId, dayName, datasetAtStart); // M1: group / All-years must not keep showing it
    cancelThumbEviction(weekId, dayName, datasetAtStart);
    if (isCurrent()) scheduleWeekSave(weekId); // meta lives in the week doc; only schedule for the live cache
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
  // A new upload for this cell invalidates any earlier upload still
  // deriving for it (scan fix #1): its post-await writes must not land.
  const epoch = bumpImgEpoch(weekId, dayName, datasetAtStart);
  // A-M5: derive BEFORE storing — the worker's one decode is also
  // the validation, so an unreadable/oversize file throws (via the
  // assert fallback) before anything is mutated, and a readable
  // chart is decoded once total instead of three times (caller
  // validate + storage assert + worker derive).
  let all = null;
  let deriveTimedOut = false;
  try {
    all = await createAllDerivatives(blob);
  } catch (e) {
    all = null;
    deriveTimedOut = !!(e && e.code === 'WORKER_TIMEOUT');
  }
  if (!all) await assertDecodableImage(blob);
  if (staleWrite()) return null; // wiped/deleted during canonicalise+derive
  bumpSearchDataVersion(); // M5: hasChart changed

  revokeBlobUrl(memCache.get(kImg));
  revokeThumbUrl(weekId, dayName, datasetAtStart);
  revokeGroupThumbFor(weekId, dayName, datasetAtStart);
  revokeBlobUrl(memCache.get(kMed));
  memCache.delete(kMed);
  const displayUrl = URL.createObjectURL(blob);
  if (isCurrent()) {
    memCache.set(kImg, displayUrl);
    memCache.set(kThumb, displayUrl); // grid placeholder until the real thumb lands
  }

  // Save original image (Blob, lossless). Awaited — the old fire-and-forget
  // write could still be in flight when the user navigated away / reloaded,
  // silently losing the upload.
  // Scan fix #5: if this put throws (IDB/quota), the image never landed
  // — drop the in-memory URL too, or the cell would show a phantom chart
  // (a valid blob URL with nothing behind it) until the next reload.
  try {
    await set(kImg, blob);
    if (isCurrent()) chartKnown.add(kImg); // round A
  } catch (e) {
    revokeBlobUrl(displayUrl);
    memCache.delete(kImg);
    memCache.delete(kThumb);
    throw e;
  }
  // Wiped while the put was in flight: compensate so the original
  // does not resurrect into the wiped dataset.
  if (captureStale(cap)) {
    await Promise.allSettled([del(kImg), del(kThumb), del(kMed)]);
    return null;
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

  // Tiers + dimensions were derived above (A-M5, before the store);
  // all === null means the worker was unavailable and the fallback
  // path below derives on the main thread as before.
  if (imgEpochStaleByKey(kImg, epoch) || staleWrite()) return null;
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
      // A-M2: thumb null = original fits the tier; the grid serves
      // the exact original (displayUrl in kThumb), marked known.
      if (all.thumb === null) thumbKnown.add(kThumb);
      if (all.thumb instanceof Blob && !staleWrite()) {
        if (isCurrent()) cacheThumbBlob(kThumb, all.thumb);
        await set(kThumb, all.thumb);
        thumbKnown.add(kThumb); // round-2 improvement 4
        cancelThumbEviction(weekId, dayName, datasetAtStart);
      }
    } catch (e) {
      console.warn('Could not generate thumbnail:', e);
    }

    // Medium tier (1600px, detail page) — stored in the background, as
    // before; the detail page falls back to the full image until it
    // lands, and generates it on demand if it is still missing. A delete
    // may have landed during the thumbnail put above — check again.
    if (all.medium instanceof Blob && all.medium !== blob && !imgEpochStaleByKey(kImg, epoch) && !staleWrite()) {
      const url = URL.createObjectURL(all.medium);
      if (isCurrent()) cacheMediumUrl(weekId, dayName, url, datasetAtStart);
      else revokeBlobUrl(url);
      trackDerivedWrite(set(kMed, all.medium));
    }
  } else if (deriveTimedOut) {
    // M7: worker timed out under load — do NOT decode three times on
    // the main thread. Original saved; thumb/medium/meta regenerate
    // via startup backfill / on-demand ensureMedium.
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
      if (thumb && thumb instanceof Blob && !imgEpochStaleByKey(kImg, epoch) && !staleWrite()) {
        if (isCurrent()) cacheThumbBlob(kThumb, thumb);
        await set(kThumb, thumb);
        thumbKnown.add(kThumb); // round-2 improvement 4
        cancelThumbEviction(weekId, dayName, datasetAtStart);
      }
    } catch (e) {
      console.warn('Could not generate thumbnail:', e);
    }

    // Medium tier (1600px, detail page) — generated in the background via
    // the worker so the upload itself returns immediately. The detail page
    // falls back to the full image until it lands, and generates it on
    // demand if it is still missing.
    createMedium(blob).then((mBlob) => {
      if (mBlob && mBlob instanceof Blob && mBlob !== blob && !imgEpochStaleByKey(kImg, epoch) && !staleWrite()) {
        const url = URL.createObjectURL(mBlob);
        if (isCurrent()) cacheMediumUrl(weekId, dayName, url, datasetAtStart);
        else revokeBlobUrl(url);
        trackDerivedWrite(set(kMed, mBlob));
      }
    }).catch(() => {});
  }

  return displayUrl;
};

export const clearStoredImg = (weekId, dayName) =>
  chainImgWrite(weekId, dayName, (cap) => clearStoredImgInner(weekId, dayName, cap));
const clearStoredImgInner = async (weekId, dayName, cap) => {
  const ds = cap.datasetId;
  bumpImgEpoch(weekId, dayName, ds); // scan fix #1: same delete shape as setStoredImg
  bumpSearchDataVersion(); // M5: hasChart changed
  revokeBlobUrl(memCache.get(imgKey(weekId, dayName, ds)));
  revokeThumbUrl(weekId, dayName, ds);
  revokeGroupThumbFor(weekId, dayName, ds);
  revokeBlobUrl(memCache.get(medKey(weekId, dayName, ds)));
  memCache.delete(imgKey(weekId, dayName, ds));
  memCache.delete(thumbKey(weekId, dayName, ds));
  memCache.delete(medKey(weekId, dayName, ds));
  mediumLru.delete(medKey(weekId, dayName, ds)); // perf 2
  memCache.delete(metaKey(weekId, dayName, ds));
  thumbKnown.delete(thumbKey(weekId, dayName, ds)); // round-2 improvement 4
  if (currentDatasetId === ds) chartKnown.delete(imgKey(weekId, dayName, ds));
  cancelThumbEviction(weekId, dayName, ds);
  if (currentDatasetId === ds) scheduleWeekSave(weekId);
  await Promise.all([
    del(imgKey(weekId, dayName, ds)),
    del(thumbKey(weekId, dayName, ds)),
    del(medKey(weekId, dayName, ds)),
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
  html = html == null ? html : stripBlobImageEmbeds(html); // A-M15 last wall
  if (queueLoadEdit('remarks', weekId, null, html)) return; // A-H4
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
  return plainTextFromHtml(html, false);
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
  const lines = decodeHtmlEntities(stripDataUrlSpans(String(html))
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

/* Scroll round D: remarks previews cached by week + source HTML.
 * Every recycled row used to re-run the regex/data-URL strip parse;
 * the preview only changes when the remarks HTML does. Bounded. */
const remarksPreviewCache = new Map(); // weekId -> { src, preview }
export const getRemarksPreview = (weekId, fallback = '', maxLines = 5) => {
  const src = getRemarks(weekId) ?? fallback;
  const hit = remarksPreviewCache.get(weekId);
  if (hit && hit.src === src && hit.maxLines === maxLines) {
    remarksPreviewCache.delete(weekId);
    remarksPreviewCache.set(weekId, hit); // LRU touch
    return hit.preview;
  }
  const preview = remarksPreviewFromHtml(src, maxLines);
  remarksPreviewCache.set(weekId, { src, preview, maxLines });
  while (remarksPreviewCache.size > 500) {
    remarksPreviewCache.delete(remarksPreviewCache.keys().next().value);
  }
  return preview;
};

/* ─── Week label overrides ─── */
export const getWeekLabel = (weekId) => {
  const obj = memCache.get(wlblKey(weekId));
  return obj != null && (typeof obj === 'object' || typeof obj === 'string') ? obj : null;
};
export const setWeekLabel = (weekId, obj) => {
  if (queueLoadEdit('label', weekId, null, obj)) return; // A-H4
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
  if (queueLoadEdit('extraWeeks', null, null, weeks)) return; // A-H4
  // Round 13 HIGH1: capture dataset+generation and honour the wipe
  // guard — this used to ignore both, so a write during/after a
  // format/delete resurrected extra_weeks under the wiped dataset
  // (ghost data that then failed export's registry check), and a
  // switch during the await wrote the new dataset's list.
  const cap = captureDataset();
  if (captureStale(cap)) {
    throw new Error('The journal is being wiped or restored, so the week list was not saved. Try again in a moment.');
  }
  // A week id recreated after deletion must save again (round 10:
  // the dead marker is scoped dataset|week and cleared on recreate).
  for (const w of weeks ?? []) if (w?.id != null) weekSaveDead.delete(weekSaveKey(w.id, cap.datasetId));
  const key = extraWeeksKey(cap.datasetId);
  const previous = memCache.get(key);
  memCache.set(key, weeks);
  bumpSearchDataVersion(); // M5: scans include extra weeks (empty weeks, labels)
  try {
    // Awaited: adding a week then reloading in the same instant used
    // to lose the new week — the set was still in flight.
    await set(key, weeks);
  } catch (e) {
    if (currentDatasetId === cap.datasetId && memCache.get(key) === weeks) {
      if (previous === undefined) memCache.delete(key); else memCache.set(key, previous);
    }
    throw e;
  }
  if (captureStale(cap)) await del(key).catch(() => {}); // wiped mid-write: no resurrection
};

const deleteWeekDataInner = async (weekId) => {
  // Round 13 M1: capture the dataset FIRST and resolve every key
  // against it. Keys used to be evaluated after awaits, so a switch
  // mid-delete deleted the NEW dataset's same-named week. (The
  // operation mutex also serialises delete vs switch; capture is
  // the belt to that braces.)
  const datasetId = currentDatasetId;
  // MED12 (round 8): snapshot the week's metadata first. The dead
  // marker used to be added before any await and never removed, so
  // one failed delete made every later save for this week a silent
  // no-op (scheduleWeekSave returns early) for the rest of the
  // session, with the memCache already cleared.
  const metaKeys = [wlblKey(weekId, datasetId), remKey(weekId, datasetId),
    ...DAYS.flatMap((d) => [notesKey(weekId, d, datasetId), tagsKey(weekId, d, datasetId), metaKey(weekId, d, datasetId),
      dateKey(weekId, d, datasetId), rulesKey(weekId, d, datasetId), annKey(weekId, d, datasetId)])];
  const snapshot = new Map(metaKeys.filter((k) => memCache.has(k)).map((k) => [k, memCache.get(k)]));
  const thumbKnownBefore = DAYS.filter((d) => thumbKnown.has(thumbKey(weekId, d, datasetId)));
  const saveKey = weekSaveKey(weekId, datasetId);
  const extrasBefore = weekDocExtras.get(saveKey);
  // Round 10 HIGH6: full IndexedDB snapshot (doc, legacy keys,
  // annotations, chart tiers) so a failed delete rolls back WHOLE —
  // the old rollback restored metadata only, annotation rows and
  // images deleted before the failure stayed deleted.
  const idbKeys = [wkKey(weekId, datasetId), wlblKey(weekId, datasetId), remKey(weekId, datasetId),
    ...DAYS.flatMap((d) => [notesKey(weekId, d, datasetId), tagsKey(weekId, d, datasetId), metaKey(weekId, d, datasetId),
      dateKey(weekId, d, datasetId), rulesKey(weekId, d, datasetId), annKey(weekId, d, datasetId),
      imgKey(weekId, d, datasetId), thumbKey(weekId, d, datasetId), medKey(weekId, d, datasetId)])];
  let idbSnapshot = [];
  try {
    idbSnapshot = await Promise.all(idbKeys.map(async (k) => [k, await get(k)]));
  } catch (e) {
    // Round 21 A-M12: abort before deleting anything rather than
    // roll back incompletely later with no signal.
    throw new Error(`The week could not be deleted safely (its data could not be read first), so nothing was deleted. ${e?.message ?? ''}`.trim());
  }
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
  for (const d of DAYS) bumpImgEpoch(weekId, d, datasetId);
  await Promise.allSettled([
    pendingSave?.chain ?? Promise.resolve(),
    ...DAYS.map((d) => annSaveChains.get(annKey(weekId, d, datasetId)) ?? Promise.resolve()),
    ...DAYS.map((d) => imgWriteChains.get(imgKey(weekId, d, datasetId)) ?? Promise.resolve()),
  ]);
  // Cancel coalesced annotation writes for this week.
  for (const d of DAYS) {
    const k = annKey(weekId, d, datasetId);
    const entry = annPending.get(k);
    if (entry) { clearTimeout(entry.timer); annPending.delete(k); entry.resolve(); }
    clearStashEntry(PENDING_ANN_SAVES_KEY, k);
  }
  // A leftover unload-stash entry would replay the document back at
  // the next launch — drop it with the week.
  clearStashEntry(PENDING_WEEK_SAVES_KEY, wkKey(weekId, datasetId));
  bumpSearchDataVersion(); // the week's searchable text is gone (round-2 improvement 2)
  bumpTagDataVersion(); // its tags are gone from the autocomplete list too
  // Every delete is collected and awaited: the old fire-and-forget dels
  // could still be in flight when the user reloaded, resurrecting the
  // deleted week. The memCache deletes above stay synchronous, so the UI
  // updates instantly; only the IndexedDB confirmation is awaited.
  const dels = [];
  dels.push(del(wkKey(weekId, datasetId)));
  // Clear week label and remarks (the per-key dels also cover a week
  // whose migration failed and still has old-format keys).
  memCache.delete(wlblKey(weekId, datasetId));
  dels.push(del(wlblKey(weekId, datasetId)));
  memCache.delete(remKey(weekId, datasetId));
  dels.push(del(remKey(weekId, datasetId)));

  // Clear day notes, images, and tags
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'];
  days.forEach(dayName => {
    memCache.delete(notesKey(weekId, dayName, datasetId));
    dels.push(del(notesKey(weekId, dayName, datasetId)));
    bumpImgEpoch(weekId, dayName, datasetId); // scan fix #1: an in-flight upload for this day must not resurrect its tiers
    // Scan fix #26: revoke the full-res and medium object URLs before
    // dropping the cache entries (mirror setStoredImg's delete path) —
    // the thumb was already revoked, but these two leaked one URL per
    // deleted chart.
    revokeBlobUrl(memCache.get(imgKey(weekId, dayName, datasetId)));
    memCache.delete(imgKey(weekId, dayName, datasetId));
    dels.push(del(imgKey(weekId, dayName, datasetId)));
    revokeThumbUrl(weekId, dayName, datasetId);
    memCache.delete(thumbKey(weekId, dayName, datasetId));
    dels.push(del(thumbKey(weekId, dayName, datasetId)));
    thumbKnown.delete(thumbKey(weekId, dayName, datasetId)); // round-2 improvement 4
    if (currentDatasetId === datasetId) chartKnown.delete(imgKey(weekId, dayName, datasetId));
    revokeGroupThumbFor(weekId, dayName, datasetId); // M1: the group / All-years view must not keep showing the deleted chart
    cancelThumbEviction(weekId, dayName, datasetId);
    revokeBlobUrl(memCache.get(medKey(weekId, dayName, datasetId)));
    memCache.delete(medKey(weekId, dayName, datasetId));
    mediumLru.delete(medKey(weekId, dayName, datasetId)); // perf 2
    dels.push(del(medKey(weekId, dayName, datasetId)));
    memCache.delete(metaKey(weekId, dayName, datasetId));
    dels.push(del(metaKey(weekId, dayName, datasetId)));
    memCache.delete(tagsKey(weekId, dayName, datasetId));
    dels.push(del(tagsKey(weekId, dayName, datasetId)));
    memCache.delete(annKey(weekId, dayName, datasetId));
    dels.push(del(annKey(weekId, dayName, datasetId)));
    memCache.delete(dateKey(weekId, dayName, datasetId));
    dels.push(del(dateKey(weekId, dayName, datasetId)));
    memCache.delete(rulesKey(weekId, dayName, datasetId)); // scores live in the week doc; cache must not outlive it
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
    for (const d of thumbKnownBefore) thumbKnown.add(thumbKey(weekId, d, datasetId));
    if (currentDatasetId === datasetId) {
      for (const [k, v] of idbSnapshot) if (v !== undefined && k.includes('__img_')) chartKnown.add(k);
    }
    bumpSearchDataVersion();
    bumpTagDataVersion();
    if (currentDatasetId === datasetId) scheduleWeekSave(weekId);
    throw e;
  }
  // The week is gone: drop its annotation-chain records so a
  // previously failed mark write cannot fail every later export
  // (MED5 chains now retain their rejection).
  for (const d of DAYS) annSaveChains.delete(annKey(weekId, d, datasetId));
  weekDocExtras.delete(saveKey);
};
export const deleteWeekData = (weekId) =>
  withOperationLock('delete week', () => deleteWeekDataInner(weekId));

/* ─── Cell day notes (stored as HTML string) ─── */
export const getNotes = (weekId, dayName) => memCache.get(notesKey(weekId, dayName));
export const setNotes = (weekId, dayName, html) => {
  html = html == null ? html : stripBlobImageEmbeds(html); // A-M15 last wall
  if (queueLoadEdit('notes', weekId, dayName, html)) return; // A-H4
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
  return plainTextFromHtml(html, false);
};

/* ─── Rule-adherence scores (per day) ───
   One map per day: { [ruleId]: 1 | -1 } — followed (+1) or broke (−1);
   a missing key means N/A. Stored like tags (memCache + week document),
   so backup/export picks the key up automatically (sb_ds_ prefix).
   The rule list itself lives in src/data/rules.js. */
const rulesKey = (weekId, dayName, datasetId = currentDatasetId) => `${dsPrefix(datasetId)}rules_${weekId}_${dayName}`;
export const getRuleScores = (weekId, dayName) => memCache.get(rulesKey(weekId, dayName)) ?? {};
export const setRuleScores = (weekId, dayName, scores) => {
  if (queueLoadEdit('rules', weekId, dayName, scores)) return; // A-H4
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
const paramsKey = (datasetId = currentDatasetId) => `${dsPrefix(datasetId)}eval_params`;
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
  if (queueLoadEdit('params', null, null, params)) return; // A-H4
  // Round 13 HIGH1: same capture + wipe guard as setExtraWeeks —
  // eval_params used to resurrect under a wiped/deleted dataset.
  const cap = captureDataset();
  if (captureStale(cap)) {
    throw new Error('The journal is being wiped or restored, so the parameters were not saved. Try again in a moment.');
  }
  bumpSearchDataVersion(); // round 11: scans carry params; invalidate cache
  const key = paramsKey(cap.datasetId);
  const previous = memCache.get(key);
  memCache.set(key, params);
  try {
    await set(key, params);
  } catch (e) {
    if (currentDatasetId === cap.datasetId && memCache.get(key) === params) {
      if (previous === undefined) memCache.delete(key); else memCache.set(key, previous);
    }
    throw e;
  }
  if (captureStale(cap)) await del(key).catch(() => {});
};

/* ─── Trade Tags (Array of strings) ─── */
export const getTags = (weekId, dayName) => {
  const stored = memCache.get(tagsKey(weekId, dayName));
  return Array.isArray(stored) ? stored.filter((x) => typeof x === 'string') : [];
};
export const setTags = (weekId, dayName, tags) => {
  if (queueLoadEdit('tags', weekId, dayName, tags)) return; // A-H4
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
const annKey = (weekId, dayName, datasetId = currentDatasetId) => `${dsPrefix(datasetId)}ann_${weekId}_${dayName}`;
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
  // A-M11: scoped to the annotation's OWN dataset — formatting or
  // deleting a different dataset must not drop this write.
  const datasetId = key.startsWith('sb_ds_') ? key.slice(6).split('__')[0] : currentDatasetId;
  const gen = datasetGeneration(datasetId);
  const wipeGen = saveGeneration;
  const prev = annSaveChains.get(key) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(async () => {
    if (gen !== datasetGeneration(datasetId) || wipeGen !== saveGeneration) return;
    if (entry.anns && entry.anns.length > 0) await set(key, entry.anns);
    else await del(key);
    clearStashEntry(PENDING_ANN_SAVES_KEY, key, entry.seq);
  });
  run.catch(() => {});
  annSaveChains.set(key, run);
  // Round 15 retention: fulfilled chains drop (closure holds marks);
  // rejected ones stay — export allSettled()s them to detect failure.
  run.then(() => { if (annSaveChains.get(key) === run) annSaveChains.delete(key); }, () => {});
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
  if (queueLoadEdit('annotations', weekId, dayName, anns)) return Promise.resolve(); // A-H4
  if (datasetWiping()) return Promise.resolve(); // round 13: do not pollute the cache during a wipe
  const key = annKey(weekId, dayName);
  if (anns && anns.length > 0) memCache.set(key, anns);
  else memCache.delete(key);
  const seq = nextStashSeq(); // M2: monotonic across sessions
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
  if (queueLoadEdit('date', weekId, dayName, dateStr)) return; // A-H4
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
const scanCache = new Map(); // key -> { version, promise } (round 11; moved up round 15)
let scanKeyCache = null; // { version, sig, allKeys, chartKeys } round 15 M8
const bumpSearchDataVersion = () => {
  searchDataVersion++;
  // Round 15 retention/invalidation: every cached scan is stale the
  // moment the version bumps — drop the result sets (was: up to 24
  // retained until evicted by newer scans) instead of holding them.
  scanCache.clear();
  scanKeyCache = null;
};
// The autocomplete tag list has its OWN version, bumped only when tags
// can actually change (setTags, week delete, reload). It used to ride
// searchDataVersion, which bumps on every week-doc save — so editing
// notes, then focusing search, rescanned every week doc in every year
// just to rebuild an unchanged tag list.
let tagDataVersion = 0;
const bumpTagDataVersion = () => { tagDataVersion++; };
// Round 19 (B-M2): the journal caches group/all-years scan results
// across route remounts, keyed by this version — any writer that
// can change membership bumps it, so a cached scan is never stale.
export const getSearchDataVersion = () => searchDataVersion;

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
  // Round 15 invalidation gap: the cache key ignored the dataset
  // registry — deleting a year left its tags in autocomplete, and
  // a newly created year was missing, until a tag edit bumped the
  // version. Registry signature joins the key.
  const sig = getDatasets().map((d) => d.id).join(',');
  if (tagListCache && tagListCache.version === tagDataVersion && tagListCache.index === index
    && tagListCache.sig === sig) {
    return tagListCache.promise;
  }
  const promise = (async () => {
    await flushAllWeekDocs(); // tags added seconds ago must be included
    const counts = new Map();
    const ids = getDatasets().filter((d) => d.index === index).map((d) => d.id);
    const { allKeys } = await scanKeys();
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
  tagListCache = { version: tagDataVersion, index, sig, promise };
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
/* Round 15 scan plain-text cache + embedded-image strip.
 * Notes HTML can embed multi-MB data-URL images; the old strip ran
 * a tag regex across the whole base64 payload on every scan, and
 * getNotesText/getRemarksText re-ran it per search rebuild. Now:
 * data: spans are cut by indexOf scanning (no regex over base64),
 * and the stripped-HTML -> text result is cached in a bounded LRU
 * (2M chars of keys; large documents bypass). */
const stripDataUrlSpans = (html) => {
  if (!html.includes('data:')) return html;
  let out = '';
  let i = 0;
  for (;;) {
    const at = html.indexOf('data:', i);
    if (at === -1) { out += html.slice(i); break; }
    out += html.slice(i, at);
    // Span ends at the closing quote / paren / whitespace / tag end.
    let j = at + 5;
    while (j < html.length && !'"\')> \t\n\r'.includes(html[j])) j++;
    i = j;
  }
  return out;
};
const plainTextCache = new Map(); // stripped html -> plain text
let plainTextCacheChars = 0;
const PLAIN_TEXT_CACHE_MAX_CHARS = 2 * 1048576;
const plainTextFromHtml = (html, lower = true) => {
  const stripped = stripDataUrlSpans(String(html ?? ''));
  const cacheable = stripped.length <= 65536;
  const cacheKey = cacheable ? `${lower ? 'l' : 'c'}:${stripped}` : null;
  if (cacheKey) {
    const hit = plainTextCache.get(cacheKey);
    if (hit !== undefined) {
      plainTextCache.delete(cacheKey);
      plainTextCache.set(cacheKey, hit); // LRU touch
      return hit;
    }
  }
  let text = decodeHtmlEntities(stripped.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  if (lower) text = text.toLowerCase();
  if (cacheKey) {
    plainTextCache.set(cacheKey, text);
    plainTextCacheChars += cacheKey.length;
    while (plainTextCacheChars > PLAIN_TEXT_CACHE_MAX_CHARS && plainTextCache.size > 1) {
      const oldest = plainTextCache.keys().next().value;
      plainTextCacheChars -= oldest.length;
      plainTextCache.delete(oldest);
    }
  }
  return text;
};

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

/* Round 15 M8: scans re-ran keys() + a regex over every key in the
 * database on every uncached scan. The key list + chart-key set are
 * cached by search version + registry signature (every writer that
 * can add/remove a chart bumps the version; derived-tier backfill
 * only adds a thumb for an img that already counted as a chart). */
const scanKeys = async () => {
  const sig = getDatasets().map((d) => d.id).join(',');
  if (scanKeyCache && scanKeyCache.version === searchDataVersion && scanKeyCache.sig === sig) {
    return scanKeyCache;
  }
  const allKeys = await keys();
  const chartKeys = new Set(allKeys.filter((k) => typeof k === 'string' && /^sb_ds_.+__(img|thumb)_.+_(Monday|Tuesday|Wednesday|Thursday|Friday)$/.test(k)));
  scanKeyCache = { version: searchDataVersion, sig, allKeys, chartKeys };
  return scanKeyCache;
};

/* Round 21 A-M7: weeks holding charts (img_/thumb_ keys) but no
   week doc and no extra_weeks entry (import damage, partial
   restore) were invisible to scans/All-years/groups though their
   charts sat in the backup. Chart keys already enumerate them —
   synthesise the week from its keys. Returns Map datasetId ->
   Set<weekId> for the given datasets. */
const chartOnlyWeeks = (chartKeys, datasetIds) => {
  const wanted = new Set(datasetIds);
  const out = new Map();
  for (const k of chartKeys) {
    const m = /^sb_ds_(.+?)__(?:img|thumb)_(.+)_(Monday|Tuesday|Wednesday|Thursday|Friday)$/.exec(k);
    if (!m || !wanted.has(m[1])) continue;
    if (!out.has(m[1])) out.set(m[1], new Set());
    out.get(m[1]).add(m[2]);
  }
  return out;
};

const scanDaysInner = async ({ index = null, parsed = null } = {}) => {
  // MED10 (round 8): flush pending week saves first — group scans and
  // counts read IndexedDB, so a tag typed seconds ago (still in the
  // 500ms debounce) used to be invisible to membership/counts. The
  // flush is cheap when nothing is pending (see flushAllWeekDocs).
  await flushAllWeekDocs();
  // hasChart from actual image/thumbnail keys, like scanIndexStack
  // (stability round 4 — meta-only hid legacy charts).
  const { allKeys, chartKeys } = await scanKeys();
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
      remarks, // week-level (lowercase text): counts need it for remarks-only weeks (A-M6)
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
    // A-M7: chart-only weeks (no doc, no extra_weeks entry).
    for (const [datasetId, weekIds] of chartOnlyWeeks(chartKeys, relevant.map((ds) => ds.id))) {
      const ds = datasetFor(datasetId);
      for (const weekId of weekIds) {
        if (byWeek.has(`${datasetId}|${weekId}`)) continue;
        const extra = extraWeeks.map.get(`${datasetId}|${weekId}`);
        const lbl = extra?.weekStart || extra?.weekEnd
          ? `${extra.weekStart ?? ''}${extra.weekEnd ? ` – ${extra.weekEnd}` : ''}` : '';
        byWeek.set(`${datasetId}|${weekId}`, {
          dataset: ds, datasetId, weekId, label: lbl, remarks: '', days: [],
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
  // A day has a chart when an image or thumbnail key exists — NOT only
  // when the week doc carries image meta. Legacy/imported charts have
  // the image but no meta; gating on meta hid them in the stack
  // (reported 2026-12-12, "charts not visible for a lot of cells").
  const { allKeys, chartKeys } = await scanKeys();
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
    // A-M7: chart-only weeks join the stack too (no doc/extra entry).
    const chartWeeks = chartOnlyWeeks(chartKeys, [ds.id]).get(ds.id) ?? new Set();
    const docOnly = [...new Set([...docs.keys(), ...chartWeeks])].filter((id) => !seen.has(id));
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
const cloneScan = (v) => (typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v)));
const cachedScan = (key, run) => {
  const version = searchDataVersion;
  const sig = getDatasets().map((d) => `${d.id}:${d.index}:${d.year}`).join(',');
  const fullKey = `${key}|${sig}`;
  const hit = scanCache.get(fullKey);
  if (hit && hit.version === version) return hit.promise.then(cloneScan);
  const promise = run();
  scanCache.set(fullKey, { version, promise });
  if (scanCache.size > 8) scanCache.delete(scanCache.keys().next().value); // round 15: was 24 result sets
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
    // Round 18 A-M6: membership (the FULL query, rem= included)
    // gates the week first. The old fallback asked only whether
    // any rem= term matched the remarks, ignoring AND/OR: for
    // `tag=x + rem=y` a remarks-matching week with no x day
    // counted 1 while scanGroupMatches returned no such week, and
    // a tag-matching week whose remarks failed the AND counted
    // its outline days though membership excluded it. Now the
    // count is exactly the per-group scan reference: weeks in
    // membership contribute their outline days, or 1 when the
    // match is remarks-only (no outline day).
    for (let i = 0; i < groups.length; i++) {
      if (!parsed[i]) { counts[groups[i].id] += w.days.length; continue; }
      let member = false;
      let outline = 0;
      for (const d of w.days) {
        const day = {
          tags: d.tags.map((t) => String(t).toLowerCase()),
          notes: d.notes ?? '', remarks: d.remarks ?? '',
        };
        if (dayMatchesQuery(parsed[i], day)) member = true;
        if (dayOutlineMatchesQuery(parsed[i], day)) outline++;
      }
      // Remarks-only week: the no-query scan expands it to gap
      // days with empty remarks, but membership synthesises days
      // carrying the week's remarks — mirror that here.
      if (!member && w.remarks
        && dayMatchesQuery(parsed[i], { tags: [], notes: '', remarks: w.remarks })) member = true;
      if (member) counts[groups[i].id] += outline > 0 ? outline : 1;
    }
  }
  return counts;
};

/* ─── Export / Import helpers ─── */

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
const clearAllSaveState = ({ wipeAll = true, targetId = null } = {}) => {
  // Round 18 A-M11/A-H4: scope the clearing to what the import
  // actually replaces. A single-dataset import used to bump every
  // generation and drop every pending record, silently discarding
  // queued writes/edits for surviving datasets and events.
  if (wipeAll) {
    saveGeneration++; // whole-database epoch: queued writes belong to wiped data
    for (const ds of getDatasets()) bumpDatasetGeneration(ds.id);
    bumpDatasetGeneration(currentDatasetId);
    for (const ev of getEvents()) bumpEventGeneration(ev.id);
  } else if (targetId) {
    bumpDatasetGeneration(targetId);
  }
  thumbGeneration++; // in-flight derivative writes belong to wiped data
  groupThumbGeneration++; // round 13: in-flight group-thumb loads belong to wiped data
  const prefix = targetId ? dsPrefix(targetId) : null;
  for (const [key, t] of [...weekSaveTimers]) {
    if (!wipeAll && weekSaveState.get(key)?.datasetId !== targetId) continue;
    clearTimeout(t); weekSaveTimers.delete(key);
  }
  for (const [key, st] of [...weekSaveState]) {
    if (wipeAll || st.datasetId === targetId) weekSaveState.delete(key);
  }
  for (const key of [...weekSaveDead]) {
    if (wipeAll || key.startsWith(`${targetId}|`)) weekSaveDead.delete(key);
  }
  if (wipeAll) {
    for (const t of eventSaveTimers.values()) clearTimeout(t);
    eventSaveTimers.clear();
    pendingEventGrids.clear();
    eventSaveState.clear();
    eventSaveChains.clear();
    deletedEventIds.clear();
    eventImgChains.clear();
  }
  // MED5: retained chain rejections belong to the wiped data — a
  // failed mark/picture write from before the wipe must not fail
  // every export after it. Surviving datasets keep theirs.
  for (const key of [...annSaveChains.keys()]) {
    if (wipeAll || key.startsWith(prefix)) annSaveChains.delete(key);
  }
  for (const [key, entry] of [...annPending]) {
    if (!wipeAll && !key.startsWith(prefix)) continue;
    clearTimeout(entry.timer); entry.resolve(); annPending.delete(key);
  }
  for (const key of [...imgWriteChains.keys()]) {
    if (wipeAll || key.startsWith(prefix)) imgWriteChains.delete(key);
  }
  try {
    if (typeof localStorage !== 'undefined') {
      if (wipeAll) {
        localStorage.removeItem(PENDING_WEEK_SAVES_KEY);
        localStorage.removeItem(PENDING_EVENT_SAVES_KEY);
        localStorage.removeItem(PENDING_ANN_SAVES_KEY);
      } else if (prefix) {
        clearWeekStashByPrefix(prefix);
        const annEntries = readStashEntries(PENDING_ANN_SAVES_KEY);
        let changed = false;
        for (const k of Object.keys(annEntries)) {
          if (k.startsWith(prefix)) { delete annEntries[k]; changed = true; }
        }
        if (changed) writeStashEntries(PENDING_ANN_SAVES_KEY, annEntries);
      }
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
  // Round 13 HIGH1/5: chart writes and derived-tier backfills must
  // also settle before a wipe — an upload still deriving used to
  // land its tiers after the wipe's dels and resurrect the chart.
  await Promise.allSettled([...imgWriteChains.values()]);
  await settleDerivedWrites();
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
  bumpDatasetGeneration(datasetId); // round 13: queued writes/loads for this dataset drop
  groupThumbGeneration++; // in-flight group-thumb loads must not cache/persist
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

export const exportDatabaseBlob = (onProgress) =>
  withOperationLock('export backup', () => exportDatabaseInner(onProgress));
/** String form, kept for tests/small callers. The UI download path
 *  uses exportDatabaseBlob: joining a 100MB+ backup into one string
 *  and then copying it into a Blob was ~3x the file size in heap
 *  (round 15 M6). */
export const exportDatabase = async (onProgress) => {
  const blob = await exportDatabaseBlob(onProgress);
  return blob.text();
};
const exportDatabaseInner = async (onProgress) => {
  // Flush pending week-document saves first, so the backup includes the
  // latest edits (a note typed seconds ago is otherwise still only in
  // the memory cache).
  await flushAllWeekDocs();
  await flushPendingEventGrids(); // the backup must hold the latest event edit too
  await flushPendingAnnotations(); // coalesced marks land before the snapshot
  await settleDerivedWrites(); // round 13: backfill tiers settle before the snapshot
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
  let exportKeys = allKeysAtStart.filter((k) => inScope(k) && !isDerivedKey(k)).sort();
  // Round 13 HIGH3: referenced event pictures are derived from
  // row/col ids. Orphan event pictures (cell removed, Blob left,
  // or grid gone) are excluded instead of carried forever; a
  // referenced-but-missing picture fails below, loudly.
  const gridKeys = exportKeys.filter((k) => k.startsWith('sb_ev_') && !isImageKey(k));
  const gridEntries = await Promise.all(gridKeys.map(async (k) => [k, await get(k)]));
  // A-M3: the batch pass reuses these grid reads instead of reading
  // every event grid a second time (the snapshot pass below still
  // re-reads + hashes to catch a mid-export change).
  const gridValueByKey = new Map(gridEntries);
  const { refs: referencedPics, malformed: malformedPics } = eventPictureRefs(gridEntries);
  // Preserved, never excluded (2026-12-25): an orphan event
  // picture is still the user's data — excluding it silently
  // deleted it from every backup. It rides the file, named in
  // the manifest, and import restores it exactly.
  const orphanEventImgs = new Set(exportKeys.filter(
    (k) => k.startsWith('sb_ev_') && isImageKey(k) && !referencedPics.has(k)));
  const exportWarnings = [];
  // Round 21 A-M9: keys outside export scope (legacy flat keys
  // surviving beside a registry, a future global sb_* key) were
  // excluded silently — the backup looked complete and was not.
  // Name them; they stay in storage, just not in this file.
  const outOfScope = allKeysAtStart.filter((k) => typeof k === 'string' && k.startsWith('sb_') && !inScope(k));
  if (outOfScope.length) {
    exportWarnings.push(`${outOfScope.length} stored entr${outOfScope.length === 1 ? 'y' : 'ies'} outside the backup's scope ${outOfScope.length === 1 ? 'was' : 'were'} not included in this backup (still in the app): ${outOfScope.join(', ')}`);
  }
  if (orphanEventImgs.size) {
    exportWarnings.push(`${orphanEventImgs.size} event picture(s) referenced by no grid cell were preserved exactly as stored: ${[...orphanEventImgs].join(', ')}`);
  }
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
    if (imgKey.startsWith('sb_ev_') && !referencedPics.has(imgKey)) orphanEventImgs.add(imgKey); // orphan tier: promoted + preserved
    if (!exportKeys.includes(imgKey)) promotedFrom.set(imgKey, slot.med ?? slot.thumb);
  }
  // Round 18 A-H2: promotion was silent — the backup claimed
  // full quality while a thumb/medium stood in for a missing
  // original. Name every promoted chart in a warning AND in
  // manifest.promoted, so restore repeats the warning.
  const promotedManifest = {};
  for (const [imgKey, sourceKey] of promotedFrom) {
    const tier = sourceKey.includes('__med_') ? 'medium' : 'thumbnail';
    promotedManifest[imgKey] = tier;
    exportWarnings.push(`The original of ${imgKey} is missing from storage, so its surviving ${tier} copy was backed up instead — that chart in this backup is not at full original quality.`);
  }
  const readKeys = [...exportKeys, ...promotedFrom.keys()].sort();

  const total = readKeys.filter((k) => isImageKey(k)).length;
  let done = 0;
  if (onProgress && total > 0) onProgress(0, total);

  // Round 15 M6 streamed parts: entries serialise straight into
  // Blob parts, consolidated into a chunk Blob every ~8MB so the
  // JS heap never holds the whole file as strings (before: result
  // data-URLs + parts + joined string + Blob copy ≈ 3-4x file
  // size). A failed snapshot guard below simply discards the Blob.
  let fileBlob = new Blob(['['], { type: 'application/json' });
  let parts = [];
  let partsBytes = 0;
  let firstEntry = true;
  const pushPart = (text) => {
    parts.push(firstEntry ? text : `,${text}`);
    firstEntry = false;
    partsBytes += text.length;
    if (partsBytes >= 8 * 1048576) {
      fileBlob = new Blob([fileBlob, ...parts], { type: 'application/json' });
      parts = [];
      partsBytes = 0;
    }
  };
  const manifestImages = {};
  const manifestEntries = {};
  const missingKeys = [];
  const unreadableImages = [];
  const displayableImages = []; // strict decode failed, <img> display proved readable
  const oversizeImages = [];
  const rawValueImages = [];
  const preservedNonImages = [];
  const preservedTypes = {}; // A-M10: Blob mime / typed-array shape per preserved key
  const nonJsonValues = []; // A-M9: values JSON cannot represent exactly
  // Encode one stored image entry. NEVER throws for a stored
  // value: readable charts canonicalise as before; a chart whose
  // bytes fail sniff/decode (legacy/corrupt — the failure that
  // blocked this user's export three times) keeps its EXACT
  // bytes under its declared mime (or octet-stream), named in
  // manifest.unreadable so import restores byte-for-byte. A value
  // with no extractable bytes keeps its exact JSON
  // (manifest.rawValues). Returns { bytes, mime }.
  const encodeStoredImage = async (k, v, { validate = true } = {}) => {
    const canon = await canonicaliseStoredImageBytes(v).catch(() => null);
    if (canon && canon.bytes.length > 0) {
      // Round 18 A-H1: over-cap stored chart — preserve exact
      // bytes, flag in manifest.oversize, warn; never reject the
      // export and never decode-expand it here. Import restores
      // it byte-for-byte; display/download enforce the cap.
      const dims = sniffImageDimensions(canon.bytes);
      if (dims && !isImageSizeAllowed(dims.width, dims.height)) {
        if (!oversizeImages.includes(k)) {
          oversizeImages.push(k);
          exportWarnings.push(`The chart stored under "${k}" is ${dims.width}x${dims.height}, over the ${MAX_IMAGE_DIMENSION}px / ${MAX_IMAGE_PIXELS / 1_000_000}MP limit; its exact bytes were preserved in the backup (it may not display or download as PNG, but no data was lost).`);
        }
        const mime = sniffImageMime(canon.bytes.subarray(0, 1024))
          ?? (canon.mime && canon.mime.startsWith('image/') ? canon.mime : 'application/octet-stream');
        return { bytes: canon.bytes, mime };
      }
      if (!validate) return { bytes: canon.bytes, mime: canon.mime ?? 'application/octet-stream' };
      try {
        // A-M3: decode-validate in the image worker, not on the
        // main thread. Detailed form: when the strict bitmap
        // decode fails but the display decoder (<img>) proves
        // the chart readable (truncated tail / bad CRC / missing
        // EOI-IEND — charts that display fine), record it in
        // manifest.displayable with NO warning; import restores
        // byte-for-byte instead of re-warning.
        const { mime: sniffed, viaDisplay } = await validateImageBlobDetailed(canon.blob, canon.bytes, validateImageInWorker);
        if (viaDisplay && !displayableImages.includes(k)) displayableImages.push(k);
        return { bytes: canon.bytes, mime: sniffed };
      } catch (err) {
        // Oversize discovered only at decode (header carried no
        // readable size) is oversize, not unreadable — it used
        // to be mislabelled with the unreadable warning.
        if (err?.code === 'IMAGE_TOO_LARGE') {
          if (!oversizeImages.includes(k)) {
            oversizeImages.push(k);
            exportWarnings.push(`The chart stored under "${k}" is ${err.dimensions.width}x${err.dimensions.height}, over the ${MAX_IMAGE_DIMENSION}px / ${MAX_IMAGE_PIXELS / 1_000_000}MP limit; its exact bytes were preserved in the backup (it may not display or download as PNG, but no data was lost).`);
          }
          const mime = sniffImageMime(canon.bytes.subarray(0, 65536))
            ?? (canon.mime && canon.mime.startsWith('image/') ? canon.mime : 'application/octet-stream');
          return { bytes: canon.bytes, mime };
        }
        if (!unreadableImages.includes(k)) {
          unreadableImages.push(k);
          exportWarnings.push(`The chart stored under "${k}" could not be read as an image; its exact bytes were preserved in the backup (that one chart may not display, but no data was lost).`);
        }
        const mime = canon.mime && canon.mime.startsWith('image/') ? canon.mime : 'application/octet-stream';
        return { bytes: canon.bytes, mime };
      }
    }
    if (!rawValueImages.includes(k)) {
      rawValueImages.push(k);
      exportWarnings.push(`The chart stored under "${k}" could not be read as an image; its stored data was preserved in the backup exactly as it was.`);
    }
    const raw = (v instanceof Blob) ? { __sb_empty_blob_type: v.type || '' } : (v ?? null);
    let json;
    try { json = JSON.stringify(raw); } catch { json = JSON.stringify(String(raw)); }
    return { bytes: new TextEncoder().encode(json ?? 'null'), mime: 'application/octet-stream' };
  };
  const hashOrFail = async (data) => {
    const hash = await sha256HexOf(data).catch(() => null);
    if (!hash) throw new Error('Export failed: a checksum could not be computed, so the backup would not verify on restore. Nothing was downloaded — try again.');
    return hash;
  };
  // Round 21 A-M9: non-JSON values (Date/Map/Set/BigInt/circular)
  // used to restore as a different type silently, or throw and
  // block the whole export — violating never-reject-a-stored-value
  // for non-images. They now ride as their JSON/text form, named
  // in a warning + manifest.nonJsonValues, and export proceeds.
  // Plain JSON values encode exactly as before.
  const isPlainJson = (v, depth = 0) => {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
    if (typeof v === 'number') return Number.isFinite(v);
    if (depth > 64) return false;
    if (Array.isArray(v)) return v.every((x) => isPlainJson(x, depth + 1));
    if (typeof v === 'object') {
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) return false;
      return Object.values(v).every((x) => isPlainJson(x, depth + 1));
    }
    return false; // bigint/function/symbol/undefined leaf
  };
  const gridNormaliseWarned = new Set();
  const encodeNonImageValue = (k, v) => {
    // Round 22 A-L3: damaged detail/empty shapes in a stored event
    // grid are normalised (with a warning) in the backup copy, so
    // a save-free export stays re-importable. Unknown cell types /
    // fields ride byte-faithful; stored data is untouched. The
    // snapshot re-read below encodes through here too, so both
    // passes hash the same normalised form.
    if (k.startsWith('sb_ev_') && !isImageKey(k) && v && typeof v === 'object') {
      v = normalizeEventGridForExport(v, (m) => {
        const warnKey = `${k}|${m}`;
        if (gridNormaliseWarned.has(warnKey)) return;
        gridNormaliseWarned.add(warnKey);
        exportWarnings.push(m);
      });
    }
    if (isPlainJson(v ?? null)) return JSON.stringify(v ?? null);
    if (!nonJsonValues.includes(k)) {
      nonJsonValues.push(k);
      exportWarnings.push(`Data stored under "${k}" is not plain journal data and could only be backed up in text form; it may not restore exactly. Everything else was backed up normally.`);
    }
    try {
      const json = JSON.stringify(v, (_key, val) => (typeof val === 'bigint' ? `${val}n` : val));
      return json ?? JSON.stringify(String(v));
    } catch {
      return JSON.stringify(String(v)); // circular etc: text form, warned above
    }
  };
  // Batch 6 (was 8): each in-flight image holds its bytes + base64
  // string + decode bitmap, so batch width is peak memory.
  for (let i = 0; i < readKeys.length; i += 6) {
    const batch = readKeys.slice(i, i + 6);
    const batchParts = await Promise.all(batch.map(async (k) => {
      const sourceKey = promotedFrom.get(k) ?? k;
      const v = gridValueByKey.has(sourceKey) ? gridValueByKey.get(sourceKey) : await get(sourceKey);
      // Snapshot guard (round 9): ANY key vanishing mid-export fails
      // the export — non-image keys used to leave a silent gap, so the
      // file mixed generations and looked complete.
      if (v === undefined) { missingKeys.push(k); return null; }
      const image = isImageKey(k);
      if (!image && (v instanceof Blob || ArrayBuffer.isView(v) || v instanceof ArrayBuffer)) {
        // Binary data under a non-image key: preserve exact bytes
        // (was: whole export rejected). Manifest-named; import
        // restores the Blob.
        const bytes = v instanceof Blob
          ? new Uint8Array(await v.arrayBuffer())
          : new Uint8Array(v instanceof ArrayBuffer ? v : v.buffer, v.byteOffset ?? 0, v.byteLength).slice();
        if (!preservedNonImages.includes(k)) {
          preservedNonImages.push(k);
          // A-M10: record the exact shape so import restores a
          // typed Blob / typed array / ArrayBuffer, not a bare Blob.
          preservedTypes[k] = v instanceof Blob ? { blobType: v.type || '' }
            : v instanceof ArrayBuffer ? { shape: 'ArrayBuffer' }
            : { shape: v.constructor?.name ?? 'Uint8Array' };
          exportWarnings.push(`Data stored under "${k}" was preserved in the backup exactly as stored.`);
        }
        manifestEntries[k] = await hashOrFail(bytes);
        return `[${JSON.stringify(k)},"data:application/octet-stream;base64,${bytesToBase64(bytes)}"]`;
      }
      if (!image && typeof v === 'string' && v.startsWith('data:image')) {
        if (!preservedNonImages.includes(k)) {
          preservedNonImages.push(k);
          exportWarnings.push(`Image data stored under "${k}" was preserved in the backup exactly as stored.`);
        }
      }
      if (image) {
        const { bytes, mime } = await encodeStoredImage(k, v);
        const hash = await hashOrFail(bytes);
        manifestImages[k] = hash;
        manifestEntries[k] = hash;
        done++;
        if (onProgress && total > 0) onProgress(Math.min(done, total), total);
        return `[${JSON.stringify(k)},"data:${mime};base64,${bytesToBase64(bytes)}"]`;
      }
      const json = encodeNonImageValue(k, v);
      manifestEntries[k] = await hashOrFail(json);
      return `[${JSON.stringify(k)},${json}]`;
    }));
    for (const part of batchParts) if (part !== null) pushPart(part);
    await new Promise((r) => setTimeout(r, 0)); // A-M3: yield every batch, stay responsive
  }

  if (missingKeys.length > 0) {
    throw new Error(`Export incomplete: ${missingKeys.length} entr${missingKeys.length === 1 ? 'y' : 'ies'} vanished while exporting (${missingKeys.slice(0, 3).join(', ')}). Nothing was downloaded — try again.`);
  }
  // Dangling event pictures (round 13 HIGH3, derived refs): a grid
  // referencing a picture not in the file would restore broken.
  const exportedImgKeys = new Set(readKeys.filter((k) => isImageKey(k)));
  const dangling = [...referencedPics].filter((k) => !exportedImgKeys.has(k));
  if (malformedPics.length || dangling.length) {
    // Already missing in storage — blocking the whole backup
    // protects nothing. Export everything that exists, name the
    // gap in the manifest + warning; import restores the rest.
    exportWarnings.push(`Event picture(s) referenced by a grid are already missing from storage and could not be included: ${[...dangling, ...malformedPics].join(', ')}. Everything else was backed up.`);
  }
  // Round 13 HIGH2: VALUE snapshot. The key-set guard alone let an
  // edit/replace during export mix generations — the manifest then
  // hashed the mixture and restore "verified" an inconsistent
  // journal. Re-read every exported value and compare its hash to
  // the manifest hash computed from the first read; any change
  // fails the export loudly instead of downloading a mixture.
  let changedDuringExport = false;
  await runBatched(readKeys, async (k) => {
    if (changedDuringExport) return;
    const sourceKey = promotedFrom.get(k) ?? k;
    const v = await get(sourceKey);
    if (v === undefined) { changedDuringExport = true; return; }
    let hash;
    if (isImageKey(k)) {
      // A-M3: snapshot compares hashes only — the first pass already
      // decode-validated; re-decoding every chart here doubled the
      // export's decode cost for no extra safety.
      const { bytes } = await encodeStoredImage(k, v, { validate: false });
      hash = await hashOrFail(bytes);
    } else if (preservedNonImages.includes(k) && (v instanceof Blob || ArrayBuffer.isView(v) || v instanceof ArrayBuffer)) {
      const bytes = v instanceof Blob
        ? new Uint8Array(await v.arrayBuffer())
        : new Uint8Array(v instanceof ArrayBuffer ? v : v.buffer, v.byteOffset ?? 0, v.byteLength).slice();
      hash = await hashOrFail(bytes);
    } else {
      hash = await hashOrFail(encodeNonImageValue(k, v));
    }
    if (hash !== manifestEntries[k]) changedDuringExport = true;
  }, 6);
  if (changedDuringExport) {
    throw new Error('Export incomplete: the journal changed while exporting. Nothing was downloaded — try again.');
  }
  // Snapshot guard, other direction: a key appearing mid-export
  // means the file would mix generations. Derived tiers and the
  // orphan event pictures excluded above are exempt.
  const finalKeys = (await keys())
    .filter((k) => inScope(k) && !isDerivedKey(k)).sort();
  if (JSON.stringify(finalKeys) !== JSON.stringify(exportKeys)) {
    throw new Error('Export incomplete: the journal changed while exporting. Nothing was downloaded — try again.');
  }

  // Manifest v2 (round 9): every entry checksummed, always present,
  // streamed as the final part (round 15 M6).
  // Sorted manifest maps: batch completion order used to leak
  // into key order, so two exports of identical data differed.
  const sortedMap = (m) => Object.fromEntries(Object.entries(m).sort(([a], [b]) => (a < b ? -1 : 1)));
  const manifest = { v: 2, images: sortedMap(manifestImages), entries: sortedMap(manifestEntries) };
  if (unreadableImages.length) manifest.unreadable = [...unreadableImages].sort();
  if (displayableImages.length) manifest.displayable = [...displayableImages].sort();
  if (oversizeImages.length) manifest.oversize = [...oversizeImages].sort();
  if (Object.keys(promotedManifest).length) manifest.promoted = promotedManifest;
  if (rawValueImages.length) manifest.rawValues = [...rawValueImages].sort();
  if (preservedNonImages.length) manifest.preservedNonImages = [...preservedNonImages].sort();
  if (Object.keys(preservedTypes).length) manifest.preservedTypes = sortedMap(preservedTypes);
  if (nonJsonValues.length) manifest.nonJsonValues = [...nonJsonValues].sort();
  if (orphanEventImgs.size) manifest.orphanImages = [...orphanEventImgs].sort();
  if (dangling.length) manifest.danglingEventPictures = [...dangling].sort();
  if (malformedPics.length) manifest.malformedEventPictures = [...malformedPics].sort();
  pushPart(JSON.stringify(['sb_backup_manifest', manifest]));
  const out = new Blob([fileBlob, ...parts, ']'], { type: 'application/json' });
  out.warnings = summariseWarnings(exportWarnings); // UI surfaces after download, counted not walled
  return out;
};

/** Approximate stored size of a value without serialising it
 *  (round 15 M6): strings by length, Blobs by size, objects walked
 *  with a node cap. Quota preflight only — never exactness-critical. */
const approxValueBytes = (v, depth = 0) => {
  if (v == null) return 4;
  if (typeof v === 'string') return v.length + 2;
  if (typeof v === 'number' || typeof v === 'boolean') return 8;
  if (v instanceof Blob) return v.size;
  if (depth > 6) return 64;
  if (Array.isArray(v)) {
    let n = 2;
    for (const item of v.slice(0, 10000)) n += approxValueBytes(item, depth + 1) + 1;
    return n;
  }
  if (typeof v === 'object') {
    let n = 2;
    for (const [k, val] of Object.entries(v).slice(0, 10000)) {
      n += k.length + 3 + approxValueBytes(val, depth + 1);
    }
    return n;
  }
  return 16;
};

/** Bytes an import will need: decoded data + regenerated thumb/
 *  medium allowance (~35% of image bytes, min 32 KB per chart) +
 *  10% IndexedDB overhead. Pure, for the quota preflight + tests. */
export const estimateImportNeed = ({ imageBytes = 0, otherBytes = 0, imageCount = 0 } = {}) =>
  Math.ceil((imageBytes + otherBytes + Math.max(imageBytes * 0.35, imageCount * 32768)) * 1.1);

/* Backup trust UX (verify + import preview): parsing is split from
 * writing so a backup can be checked and summarised BEFORE anything
 * is wiped, and the confirmed import reuses that single parse (no
 * second read/decode of a possibly 100MB+ file).
 *   prepareBackupImport(input)  — parse+validate under the operation
 *     lock (so it cannot race an export/import/switch), return the
 *     prepared import + summary. Read-only: no DB writes.
 *   verifyBackup(input)         — prepare, return only the summary;
 *     the parsed data is discarded. Nothing is imported.
 *   importPreparedBackup(prep)  — the confirmed import: re-acquires
 *     the lock, refuses if the registries changed since the preview
 *     (the parse merged/kept current groups/events/datasets, so a
 *     changed registry would make the preview a lie), then runs the
 *     exact write phase importDatabase always ran (quota preflight,
 *     wipe, write, re-init).
 *   importDatabase(input)       — unchanged one-shot path (tests and
 *     any direct caller): parse + write under one lock hold. */
const registryFingerprint = () => {
  try {
    return JSON.stringify({
      current: currentDatasetId,
      datasets: getDatasets(),
      groups: rawRegistry('sb_groups', getGroups()),
      events: rawRegistry('sb_events', getEvents()),
    });
  } catch {
    return null;
  }
};

export const prepareBackupImport = (input, { purpose = 'import' } = {}) =>
  withOperationLock(purpose === 'verify' ? 'verify backup' : 'check backup before import', async () => {
    const parsed = await parseBackupInput(input, purpose === 'verify' ? 'Verifying' : 'Importing');
    return {
      parsed,
      summary: summariseParsedBackup(parsed, { knownDatasets: getDatasets() }),
      fingerprint: registryFingerprint(),
    };
  });

export const verifyBackup = async (input) => {
  const { summary } = await prepareBackupImport(input, { purpose: 'verify' });
  return summary;
};

export const importPreparedBackup = (prepared, onProgress) =>
  withOperationLock('import backup', async () => {
    if (!prepared?.parsed) {
      throw new Error('That backup preview is no longer available. Choose the backup file again — nothing was changed.');
    }
    if (prepared.fingerprint !== registryFingerprint()) {
      throw new Error('The journal changed while the backup preview was open, so the preview may no longer match. Choose the backup file again to re-check it — nothing was changed.');
    }
    // A-H4: edits typed during import belong to the dataset on screen.
    loadEditDatasetId = currentDatasetId;
    try { return await writeParsedBackup(prepared.parsed, onProgress); }
    finally { loadEditDatasetId = null; }
  });

export const importDatabase = (input, onProgress) =>
  withOperationLock('import backup', async () => {
    loadEditDatasetId = currentDatasetId;
    try {
      const parsed = await parseBackupInput(input);
      return await writeParsedBackup(parsed, onProgress);
    } finally { loadEditDatasetId = null; }
  });

const parseBackupInput = async (input, verb = 'Importing') => {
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
  // Read under the operation mutex (round 13 M3): the registry /
  // groups / events snapshot cannot go stale mid-parse, because no
  // create/switch/delete can interleave with the import.
  const parseOpts = {
    currentDataset: getCurrentDataset(),
    datasets: getDatasets(),
    defaultDatasetId: DEFAULT_DATASET.id,
    currentGroups: getGroups(),
    currentEvents: getEvents(),
    // A-M19: raw registries so a backup missing sb_groups/sb_events
    // keeps current globals verbatim (invalid entries included).
    currentGroupsRaw: rawRegistry('sb_groups', getGroups()),
    currentEventsRaw: rawRegistry('sb_events', getEvents()),
  };
  let parsed;
  if (typeof input === 'string') {
    parsed = await parseBackup(input, parseOpts);
  } else if (input instanceof Blob) {
    // tryWorkerParse never throws: a transport failure resolves to
    // { transportError } (fall back only when small — below), a
    // validation failure resolves to { parseError } (throw it, no
    // fallback), a success resolves to { parsed }.
    const buffer = await input.arrayBuffer();
    const tryWorkerParse = async () => {
      try {
        const res = await callBackupWorker(
          { buffer, ...parseOpts }, { transfer: [buffer], sizeBytes: input.size });
        if (res.parseError) return { parseError: res.parseError };
        return { parsed: res };
      } catch (e) {
        return { transportError: e };
      }
    };
    const workerOut = await tryWorkerParse();
    if (workerOut.parseError) throw new Error(workerOut.parseError);
    if (workerOut.parsed) {
      parsed = workerOut.parsed;
    } else if (workerOut.transportError?.code === 'NO_WORKER' || input.size <= 8 * 1048576) {
      // No worker exists at all, or the file is small enough that a
      // main-thread parse is a brief pause: fall back as before.
      parsed = await parseBackup(await input.text(), parseOpts);
    } else {
      // Round 15 M6: a large backup whose worker timed out / crashed
      // must NOT be re-parsed on the main thread — that was a second
      // full copy of the file plus a multi-second freeze, on top of
      // the worker's attempt. Nothing was wiped; retrying is safe
      // (the heartbeat deadline means this only fires when the
      // worker genuinely stopped beating).
      throw new Error(workerOut.transportError?.code === 'WORKER_QUEUE_FULL'
        ? `${verb} this backup could not start because another backup is still being read, so nothing was changed. Try again in a moment.`
        : `${verb} this backup timed out while reading it, so nothing was changed. Close other heavy tabs/apps and try again.`);
    }
  } else {
    throw new Error('Invalid backup input: expected a backup file or JSON text');
  }
  return parsed;
};

/* The write phase: quota preflight, then wipe + write + re-init.
 * Runs under the operation lock (held by the caller) with the
 * A-H4 load-edit guard set. Everything after the wipe marks
 * err.wiped so the UI reloads instead of showing stale data. */
const writeParsedBackup = async (parsed, onProgress) => {
  const { otherEntries, imageBlobs, importTargetId, wipeAll, wipePrefix, skippedEmptyImages = [], warnings = [], keptGlobals = [] } = parsed;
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
      for (const [k, v] of otherEntries) otherBytes += k.length + approxValueBytes(v);
      const needed = estimateImportNeed({ imageBytes, otherBytes, imageCount: imageBlobs.size });
      const usage = typeof est.usage === 'number' ? est.usage : 0;
      // Round 15 M6 quota without full reads: the old preflight read
      // EVERY doomed value (every chart Blob + every week doc) just
      // to size the wipe credit. When the import fits in the free
      // space alone, no credit is needed and nothing is read. Only
      // a tight quota pays the scan, and sizes are approximated
      // without JSON.stringify-ing embedded-image documents.
      let wipedBytes = 0;
      if (needed > est.quota - usage) {
        const doomedKeys = (await keys()).filter((k) => typeof k === 'string'
          && (wipeAll ? k.startsWith('sb_') : (wipePrefix && k.startsWith(wipePrefix))));
        await runBatched(doomedKeys, async (k) => {
          const v = await get(k);
          wipedBytes += k.length + (v instanceof Blob ? v.size : approxValueBytes(v));
        }, 16);
      }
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
  clearAllSaveState({ wipeAll, targetId: importTargetId });
  globalWipe = true; // refuse new saves until the restore lands (HIGH7)
  importWipe = { wipeAll, targetId: importTargetId, keepEvents: keptGlobals.includes('sb_events') }; // A3
  // A-M19: a backup missing sb_events keeps the current events —
  // registry AND their grids/pictures. Snapshot the event data
  // the wipe is about to delete (keys the backup itself carries
  // win over the snapshot) and rewrite it after the restore.
  let keptEventData = [];
  try {
    if (wipeAll && keptGlobals.includes('sb_events')) {
      const carried = new Set([...otherEntries.map(([k]) => k), ...imageBlobs.keys()]);
      const evKeys = (await keys()).filter((k) => typeof k === 'string'
        && k.startsWith('sb_ev_') && !carried.has(k));
      keptEventData = await Promise.all(evKeys.map(async (k) => [k, await get(k)]));
      keptEventData = keptEventData.filter(([, v]) => v !== undefined);
    }
  } catch (err) {
    // Snapshot failed before any wipe: lift the guards or every
    // later save would refuse for the rest of the session.
    globalWipe = false;
    importWipe = null;
    throw err;
  }

  // The backup has validated: the target dataset becomes current now.
  if (importTargetId) currentDatasetId = importTargetId;

  // From here on the old database is gone, so any failure is marked
  // (err.wiped) and the caller reloads instead of showing stale data.
  try {
    // Wipe what the backup replaces: everything for a whole-database backup,
    // only the target dataset for a single-dataset / legacy backup.
    if (wipeAll) {
      // Round 13 M10: delete only Snowball keys — clear() wiped
      // every key in the store, including non-sb_ keys that are not
      // ours to delete.
      const existingKeys = await keys();
      await runBatched(
        existingKeys.filter((k) => typeof k === 'string' && k.startsWith('sb_')),
        (k) => del(k), 16,
      );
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

    if (keptEventData.length) {
      await runBatched(keptEventData, ([k, v]) => set(k, v), 16);
    }

    // Re-initialize: warms the memory cache and regenerates any
    // missing thumbnails. Round 13 M10: the wipe guard stays UP
    // through init — lifting it first let a save land against the
    // half-loaded cache and be overwritten by the load.
    await initStorageQueued(onProgress);
    globalWipe = false;
    importWipe = null;
    // L6: report the skipped 0-byte images so the UI can warn the user
    // (the import itself succeeded).
    return { skippedEmptyImages, warnings };
  } catch (err) {
    globalWipe = false;
    importWipe = null;
    err.wiped = true;
    throw err;
  }
};

export const formatDatabase = () =>
  withOperationLock('format dataset', () => formatDatabaseInner());
const formatDatabaseInner = async () => {
  loadEditDatasetId = currentDatasetId; // wiping guard in queueLoadEdit refuses queueing
  try { return await formatDatabaseInnerBody(); }
  finally { loadEditDatasetId = null; }
};
const formatDatabaseInnerBody = async () => {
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
  thumbGeneration++;
  try {
    const allKeys = await keys();
    await runBatched(
      allKeys.filter(k => typeof k === 'string' && k.startsWith(p)),
      (k) => del(k), 16,
    );
    revokeAllThumbUrls();
    memCache.clear();
    await initStorageQueued(); // marker stays up through init (M10)
  } finally {
    wipingDatasets.delete(datasetId);
  }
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
const deleteDatasetInnerBody = async (id) => {
  const datasets = getDatasets();
  const doomed = datasets.find((d) => d.id === id);
  if (!doomed) throw new Error(`Unknown dataset: ${id}`);
  await assertNoCollateralFailedSaves({
    week: id !== currentDatasetId, ann: id !== currentDatasetId, event: true, eventImg: true,
  });
  const p = `sb_ds_${id}__`;
  // Round 13 HIGH4: registry FIRST, then wipe, with rollback. The
  // old order wiped the data and then wrote the registry — a failed
  // registry write left the registry pointing at wiped data (and
  // the cache claiming otherwise). Now a registry failure changes
  // nothing, and a wipe failure restores the registry entry.
  const rawBefore = rawRegistry('sb_datasets', datasets);
  let remainingRaw = rawBefore.filter((d) => !(isDatasetEntry(d) && d.id === id));
  let remaining = remainingRaw.filter(isDatasetEntry);
  if (remaining.length === 0) {
    remaining = [DEFAULT_DATASET];
    remainingRaw = [DEFAULT_DATASET, ...remainingRaw];
  }
  // Round 21 A-M12: snapshot the dataset's rows before the wipe
  // (Blob values are handles, not heap copies) so a mid-wipe
  // failure restores the DATA, not just the registry entry
  // pointing at partial data. Snapshot failure aborts untouched.
  let snapshot;
  try {
    const all0 = await keys();
    const mine = all0.filter((k) => typeof k === 'string' && k.startsWith(p));
    snapshot = [];
    await runBatched(mine, async (k) => { snapshot.push([k, await get(k)]); }, 8);
  } catch (e) {
    throw new Error(`The dataset could not be deleted safely (its data could not be read first), so nothing was deleted. ${e?.message ?? ''}`.trim());
  }
  await writeRegistry('sb_datasets', remainingRaw, isDatasetEntry);
  beginDatasetWipe(id);
  thumbGeneration++;
  try {
    const allKeys = await keys();
    await runBatched(
      allKeys.filter((k) => typeof k === 'string' && k.startsWith(p)),
      (k) => del(k), 16,
    );
  } catch (e) {
    wipingDatasets.delete(id);
    await writeRegistry('sb_datasets', rawBefore, isDatasetEntry).catch(() => {});
    await Promise.allSettled(snapshot.map(([k, v]) => (v === undefined ? del(k) : set(k, v))));
    throw e;
  }
  const sameIndex = remaining
    .filter((d) => d.index === doomed.index)
    .sort((a, b) => b.year - a.year);
  const nextCurrent = id === currentDatasetId
    ? (sameIndex[0] ?? remaining[0]).id
    : currentDatasetId;
  currentDatasetId = nextCurrent;
  try {
    await set('sb_current_dataset', nextCurrent);
    await flushPendingEventGrids();
    revokeAllThumbUrls();
    memCache.clear();
    await initStorageQueued(); // marker stays up through init (M10)
  } finally {
    wipingDatasets.delete(id);
  }
  return getCurrentDataset();
};
export const deleteDataset = (id) =>
  withOperationLock('delete dataset', async () => {
    loadEditDatasetId = currentDatasetId;
    try { return await deleteDatasetInnerBody(id); }
    finally { loadEditDatasetId = null; }
  });

/**
 * Delete an entire index with all its data, every year.
 * Removes every dataset whose index matches (all years), deletes all
 * their namespaced keys, and drops them from the registry. If the
 * current dataset was among them, the journal lands on another
 * remaining dataset; if none remains, a fresh empty default dataset
 * (Nifty 50 / 2026) is created so the app always has a journal to open.
 * Returns the dataset the journal lands on.
 */
const deleteIndexInnerBody = async (index) => {
  const cleanIndex = String(index).trim();
  const datasets = getDatasets();
  const doomed = datasets.filter((d) => d.index === cleanIndex);
  if (doomed.length === 0) throw new Error(`Unknown index: ${cleanIndex}`);
  const currentDoomed = doomed.some((d) => d.id === currentDatasetId);
  await assertNoCollateralFailedSaves({
    week: !currentDoomed, ann: !currentDoomed, event: true, eventImg: true,
  });
  const doomedIds = new Set(doomed.map((d) => d.id));
  // Round 13 HIGH4: registry first + rollback, as deleteDataset.
  const rawBefore = rawRegistry('sb_datasets', datasets);
  let remainingRaw = rawBefore.filter((d) => !(isDatasetEntry(d) && doomedIds.has(d.id)));
  let remaining = remainingRaw.filter(isDatasetEntry);
  if (remaining.length === 0) {
    remaining = [DEFAULT_DATASET];
    remainingRaw = [DEFAULT_DATASET, ...remainingRaw];
  }
  // Round 21 A-M12: snapshot before wipe, restore data on failure
  // (see deleteDataset).
  let snapshot;
  try {
    const all0 = await keys();
    const mine = all0.filter(
      (k) => typeof k === 'string' && [...doomedIds].some((id) => k.startsWith(`sb_ds_${id}__`)),
    );
    snapshot = [];
    await runBatched(mine, async (k) => { snapshot.push([k, await get(k)]); }, 8);
  } catch (e) {
    throw new Error(`The index could not be deleted safely (its data could not be read first), so nothing was deleted. ${e?.message ?? ''}`.trim());
  }
  await writeRegistry('sb_datasets', remainingRaw, isDatasetEntry);
  for (const id of doomedIds) beginDatasetWipe(id);
  thumbGeneration++;
  try {
    const allKeys = await keys();
    const doomedKeys = allKeys.filter(
      (k) => typeof k === 'string' && [...doomedIds].some((id) => k.startsWith(`sb_ds_${id}__`)),
    );
    await runBatched(doomedKeys, (k) => del(k), 16);
  } catch (e) {
    for (const id of doomedIds) wipingDatasets.delete(id);
    await writeRegistry('sb_datasets', rawBefore, isDatasetEntry).catch(() => {});
    await Promise.allSettled(snapshot.map(([k, v]) => (v === undefined ? del(k) : set(k, v))));
    throw e;
  }
  const nextCurrent = doomedIds.has(currentDatasetId) ? remaining[0].id : currentDatasetId;
  currentDatasetId = nextCurrent;
  try {
    await set('sb_current_dataset', nextCurrent);
    await flushPendingEventGrids();
    revokeAllThumbUrls();
    memCache.clear();
    await initStorageQueued(); // markers stay up through init (M10)
  } finally {
    for (const id of doomedIds) wipingDatasets.delete(id);
  }
  return getCurrentDataset();
};
export const deleteIndex = (index) =>
  withOperationLock('delete index', async () => {
    loadEditDatasetId = currentDatasetId;
    try { return await deleteIndexInnerBody(index); }
    finally { loadEditDatasetId = null; }
  });
