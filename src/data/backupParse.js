/**
 * backupParse — pure backup parsing/validation, shared by the main thread
 * and the image worker.
 *
 * importDatabase used to do all of this on the main thread: a synchronous
 * JSON.parse of the whole backup (100 MB of base64 freezes for seconds),
 * then the validation, normalisation and base64→Blob decode. That work
 * now runs in the image worker (see imageWorker.js `parseBackup` branch),
 * so importing a large backup no longer freezes the UI. The main thread
 * falls back to calling parseBackup directly when there is no worker
 * (jsdom, old browsers) or the worker call fails — one function, one
 * source of truth for the validation, so the bug-1 guarantees hold on
 * both paths: a corrupt backup throws BEFORE anything is wiped, with the
 * same error messages, and the caller never wipes on a failed import.
 *
 * Pure by design: no IndexedDB, no DOM, no module state. The caller
 * passes the current dataset, the registry and the default dataset id,
 * because the normalisation needs them and the worker cannot read the
 * main thread's module state.
 */

/** Convert a data-URL string directly to a Blob using atob + Uint8Array. */
export function dataURLtoBlob(dataURL) {
  const comma = dataURL.indexOf(',');
  const mime = dataURL.slice(5, dataURL.indexOf(';'));
  const b64 = dataURL.slice(comma + 1);
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

const dsPrefixFor = (id) => `sb_ds_${id}__`;

/**
 * Parse a backup JSON string and validate + normalise it, decoding every
 * image to a Blob. Throws the same errors importDatabase used to throw,
 * before any wipe has happened. Returns the pieces the caller needs to
 * perform the import:
 *   otherEntries   — non-image [key, value] pairs, already normalised
 *   imageBlobs     — Map<key, Blob> for the image entries (thumbs excluded;
 *                    initStorage regenerates them from the full images)
 *   skippedEmptyImages — keys of 0-byte images skipped, not stored (L6)
 *   importTargetId — the dataset the backup targets (single-dataset /
 *                    legacy only; null for a whole-database backup)
 *   wipeAll        — true for a whole-database backup (wipe everything)
 *   wipePrefix     — the dataset prefix to wipe for a single-dataset /
 *                    legacy backup (null for a whole-database backup)
 */
export const parseBackup = async (
  jsonString,
  { currentDataset, datasets, defaultDatasetId },
) => {
  let data;
  try {
    data = JSON.parse(jsonString);
  } catch {
    throw new Error('Invalid backup: could not parse JSON. File may be corrupted.');
  }
  if (!Array.isArray(data)) throw new Error('Invalid backup: expected a JSON array');

  // Validate pair shape before touching anything: a non-iterable element
  // (e.g. a bare number or null) would otherwise throw a raw TypeError
  // out of the filter/find/destructure calls below.
  for (const entry of data) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') {
      throw new Error('Invalid backup: expected a JSON array of [key, value] pairs.');
    }
  }

  // Validate before clearing — protect against importing a wrong/empty file.
  // An empty array must throw too: it used to pass this guard and take the
  // legacy path, wiping the current dataset and writing nothing.
  const sbKeys = data.filter(([k]) => typeof k === 'string' && String(k).startsWith('sb_'));
  if (sbKeys.length === 0) {
    throw new Error('Invalid backup: file contains no Snowball data (sb_ keys).');
  }

  // Duplicate keys: validation below reads the first occurrence but the
  // import writes entries in order, so a second (possibly malformed)
  // copy would win in IndexedDB. Dedupe by key, last wins, so what is
  // validated is what gets written.
  data = [...new Map(data.map(([k, v]) => [k, v])).entries()];

  // Three backup shapes, all restored losslessly (images are stored as
  // data-URLs and converted back to Blobs byte-for-byte — never re-encoded):
  //  1. Whole-database backup (current format): carries sb_datasets +
  //     sb_current_dataset plus every dataset's keys. Restores everything.
  //  2. Single-dataset backup (v4 marker ['sb_dataset', {id,index,year}]):
  //     restores into that dataset only, other datasets are untouched.
  //  3. Legacy flat backup (pre-datasets): keys without a dataset prefix
  //     are migrated into Nifty 50 / 2026, replacing the whole database
  //     exactly as the old whole-database backups did.
  const manifestEntry = data.find(([k]) => k === 'sb_backup_manifest');
  // A present-but-malformed manifest must fail, not silently disable
  // verification (round 5).
  if (manifestEntry !== undefined && !(manifestEntry[1]?.v === 1 && manifestEntry[1].images && typeof manifestEntry[1].images === 'object')) {
    throw new Error('Invalid backup: the checksum manifest is malformed. Nothing was changed.');
  }
  const manifest = manifestEntry ? manifestEntry[1].images : null;
  const marker = data.find(([k]) => k === 'sb_dataset');
  const hasRegistry = data.some(([k]) => k === 'sb_datasets');

  let normalised = [];
  let wipeAll = false;
  let wipePrefix = null;
  // The target dataset of a single-dataset / legacy backup: only becomes
  // current once the backup has validated (see below) — a failed import
  // must not leave the module pointing at another dataset.
  let importTargetId = null;

  if (hasRegistry) {
    wipeAll = true;
    // Scan fix #2: the registry used to pass through unvalidated — a
    // non-array or empty sb_datasets, or a sb_current_dataset naming no
    // dataset, made initStorage throw on every launch after the import
    // (a permanent lockout: the old DB was already wiped). Validate
    // BEFORE anything is wiped.
    const registryEntry = data.find(([k]) => k === 'sb_datasets');
    const currentEntry = data.find(([k]) => k === 'sb_current_dataset');
    const registry = registryEntry?.[1];
    const isDatasetEntry = (d) => d && typeof d === 'object' && typeof d.id === 'string' && d.id !== '' && typeof d.index === 'string' && d.index !== '' && Number.isFinite(d.year);
    if (!Array.isArray(registry) || registry.length === 0 || !registry.every(isDatasetEntry)) {
      throw new Error('Invalid backup: the dataset list (sb_datasets) is missing, empty, or malformed.');
    }
    if (currentEntry !== undefined) {
      const cur = currentEntry[1];
      if (typeof cur !== 'string' || !registry.some((d) => d.id === cur)) {
        throw new Error('Invalid backup: the current dataset (sb_current_dataset) does not name a dataset in the list.');
      }
    }
    for (const [k, v] of data) {
      if (k === 'sb_dataset' || k === 'sb_backup_manifest' || typeof k !== 'string' || !k.startsWith('sb_')) continue;
      if (k === 'sb_datasets' || k === 'sb_current_dataset' || k === 'sb_groups' || k === 'sb_events' || k.startsWith('sb_ds_') || k.startsWith('sb_ev_')) {
        normalised.push([k, v]);
      } else {
        normalised.push([`${dsPrefixFor(defaultDatasetId)}${k.slice(3)}`, v]);
      }
    }
  } else {
    // Scan fix #2: a malformed dataset marker would register a broken
    // dataset; validate it the same way as the whole-DB registry above.
    if (marker !== undefined) {
      const m = marker[1];
      if (!m || typeof m !== 'object' || typeof m.id !== 'string' || m.id === '' || typeof m.index !== 'string' || m.index === '' || !Number.isFinite(m.year)) {
        throw new Error('Invalid backup: the dataset marker (sb_dataset) is malformed.');
      }
    }
    const target = marker?.[1]?.id
      ? { id: marker[1].id, index: marker[1].index, year: marker[1].year }
      : currentDataset;
    const targetPrefix = dsPrefixFor(target.id);
    wipePrefix = targetPrefix;
    for (const [k, v] of data) {
      if (k === 'sb_dataset' || k === 'sb_backup_manifest' || typeof k !== 'string' || !k.startsWith('sb_')) continue;
      if (k.startsWith('sb_ds_')) {
        const entryDs = k.slice(6).split('__')[0];
        if (entryDs !== target.id) {
          throw new Error('Invalid backup: it mixes data from multiple index/year datasets.');
        }
        normalised.push([k, v]);
      } else {
        normalised.push([`${targetPrefix}${k.slice(3)}`, v]); // legacy flat key
      }
    }
    // Register the target dataset if it is new, and select it — after import
    // the app reloads into the restored dataset.
    if (!datasets.some((d) => d.id === target.id)) {
      normalised.push(['sb_datasets', [...datasets, target]]);
    }
    normalised.push(['sb_current_dataset', target.id]);
    importTargetId = target.id;
  }

  // Split the backup into image entries and everything else, BEFORE
  // wiping — the split is needed for the validation below. Thumbnails
  // and mediums are skipped: initStorage regenerates them from the
  // full images after import. (Week ids may contain '_', so the
  // derived pattern must allow underscores before the day name —
  // round 8 MED9: 'thumb_my_week_Monday' used to be exported and
  // manifested, then dropped here, making the backup unrestorable.)
  //
  // Round 8 MED8: classify by KEY SHAPE, not by value alone. The old
  // value-first test let garbage under an __img_ key (a plain string,
  // an object) slip past the manifest checks into otherEntries and be
  // stored as-is, and turned a data-URL stored under an ann_ key into
  // a Blob where an annotation array belongs. Now: a true image key
  // must hold a data-URL string, and image data under a non-image,
  // non-derived key is corruption — both throw before anything is
  // wiped, manifest or no manifest.
  // The dataset/event id segment cannot contain '__' (single
  // underscores only), so an ann_/notes_ key whose week id happens to
  // contain '__img_'/'__thumb_' is never mistaken for an image tier.
  const isDerivedKey = (k) => /^sb_ds_[^_]+(?:_[^_]+)*?__(thumb|med)_.+$/.test(k);
  const isImageKey = (k) => /^sb_ds_[^_]+(?:_[^_]+)*?__img_.+$/.test(k)
    || /^sb_ev_[^_]+(?:_[^_]+)*?__img_.+$/.test(k);
  for (const [k, v] of normalised) {
    if (isDerivedKey(k)) continue; // dropped below, whatever it holds
    if (isImageKey(k)) {
      if (typeof v !== 'string' || !v.startsWith('data:')) {
        throw new Error(`Invalid backup: the image stored under "${k}" is corrupted (not image data). Nothing was changed.`);
      }
    } else if (typeof v === 'string' && v.startsWith('data:image')) {
      throw new Error(`Invalid backup: image data is stored under "${k}", which is not an image entry — the file is corrupted. Nothing was changed.`);
    }
  }
  const imageEntries = normalised.filter(([k]) => isImageKey(k));
  const otherEntries = normalised.filter(([k]) => !isImageKey(k) && !isDerivedKey(k));

  // Decode every image BEFORE wiping: a corrupt/truncated base64 image
  // (atob throws InvalidCharacterError) must fail here, while the old
  // database is still intact — never after the wipe, which used to leave
  // a half-restored database. The Blobs are held in memory and written
  // after the wipe, so each image is decoded exactly once.
  // Manifest completeness: an image listed in the manifest but absent
  // from the file means the backup was truncated — fail before wiping.
  if (manifest) {
    const present = new Set(imageEntries.map(([k]) => k));
    // Manifest entries for derived tiers are ignored: older exports
    // manifested an underscore-week thumb that import drops and
    // regenerates (MED9) — that backup must still restore.
    const absent = Object.keys(manifest).filter((k) => !present.has(k) && !isDerivedKey(k));
    const uncovered = [...present].filter((k) => !manifest[k]);
    if (uncovered.length > 0) {
      throw new Error(`Invalid backup: ${uncovered.length} image(s) have no checksum in the manifest — the file is corrupted or tampered. Nothing was changed.`);
    }
    if (absent.length > 0) {
      throw new Error(`Invalid backup: ${absent.length} image(s) listed in the checksum manifest are missing from the file — it is truncated or corrupted. Nothing was changed.`);
    }
  }
  const imageBlobs = new Map();
  const skippedEmptyImages = [];
  // Batched 8-wide: checksum hashing is native/async, so overlapping
  // it with the next decodes keeps verification near-free.
  for (let i = 0; i < imageEntries.length; i += 8) {
    await Promise.all(imageEntries.slice(i, i + 8).map(async ([k, v]) => {
      let blob;
      try {
        blob = dataURLtoBlob(v);
      } catch {
        throw new Error(`Invalid backup: the image stored under "${k}" is corrupted (bad base64 data). Nothing was changed.`);
      }
      if (blob.size === 0) {
        // L6: skip 0-byte images, report them, import the rest.
        skippedEmptyImages.push(k);
        return;
      }
      // Integrity: when the backup carries a manifest, every image
      // must match its SHA-256 — silent file corruption fails here,
      // before anything is wiped, instead of restoring damaged charts.
      if (manifest && manifest[k]) {
        try {
          const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
          const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
          if (hex !== manifest[k]) {
            throw new Error(`Invalid backup: the image stored under "${k}" does not match its checksum — the backup file is corrupted. Nothing was changed.`);
          }
        } catch (err) {
          if (err.message?.includes('checksum')) throw err;
          // No WebCrypto (old environment): skip verification.
        }
      }
      imageBlobs.set(k, blob);
    }));
    // Yield between batches so the main-thread fallback stays alive.
    await new Promise((r) => setTimeout(r, 0));
  }

  return { otherEntries, imageBlobs, importTargetId, wipeAll, wipePrefix, skippedEmptyImages };
};
