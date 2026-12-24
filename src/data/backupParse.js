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

/** Parse a data-URL into { mime, bytes }. Handles the legacy forms
 *  the old slice-based parser mangled: no ';base64' (percent-encoded
 *  SVG/text payloads), parameters before ';base64', and a missing
 *  mime. Throws on anything that is not a well-formed data URL. */
export function parseDataURL(dataURL) {
  const m = /^data:([^;,]*((?:;[^;,=]+(?:=[^;,]*)?)*)),([\s\S]*)$/.exec(String(dataURL));
  if (!m) throw new Error('not a data URL');
  const mime = (m[1] || 'text/plain').toLowerCase();
  const params = m[2] || '';
  const payload = m[3];
  let bytes;
  if (/(^|;)base64($|;)/i.test(params)) {
    const binary = atob(payload.replace(/\s/g, ''));
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  } else {
    bytes = new TextEncoder().encode(decodeURIComponent(payload));
  }
  return { mime, bytes };
}

/** Convert a data-URL string directly to a Blob, byte-for-byte. */
export function dataURLtoBlob(dataURL) {
  const { mime, bytes } = parseDataURL(dataURL);
  return new Blob([bytes], { type: mime });
}

/** Sniff the real image type from magic bytes (null = not an image
 *  this app can display). A declared MIME type proves nothing: a
 *  text/html payload or random bytes under an image key used to
 *  export/import cleanly and restore as a broken chart. */
export function sniffImageMime(bytes) {
  if (!bytes || bytes.length < 4) return null;
  const starts = (...sig) => sig.every((b, i) => bytes[i] === b);
  if (starts(0x89, 0x50, 0x4e, 0x47)) return 'image/png';
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(0x47, 0x49, 0x46, 0x38)) return 'image/gif';
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes.length >= 12
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  if (starts(0x42, 0x4d)) return 'image/bmp';
  if (starts(0x00, 0x00, 0x01, 0x00)) return 'image/x-icon';
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (brand.startsWith('avif') || brand.startsWith('avis')) return 'image/avif';
    if (brand.startsWith('heic') || brand.startsWith('heix') || brand.startsWith('mif1')) return 'image/heic';
  }
  // SVG is text: an XML/HTML prolog then an <svg root in the head.
  const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.slice(0, 1024)).trimStart();
  if (head.startsWith('<') && /<svg[\s>]/i.test(head)) return 'image/svg+xml';
  return null;
}

/** Canonicalise ANY legacy stored image shape to a Blob, byte-for-
 *  byte (round 10 urgent: a real journal export failed at 18/317 on
 *  a chart stored in a shape round 9 didn't recognise — neither
 *  Blob nor data: string). Plausible shapes from older builds /
 *  migrations / structured-clone quirks:
 *    Blob/File · ArrayBuffer/SharedArrayBuffer · any TypedArray or
 *    DataView · number[] · array-like {0..n,length} · data: URL ·
 *    bare base64 (standard or URL-safe, whitespace tolerated) ·
 *    raw SVG/XML text · blob: URL (fetched) · plain objects wrapping
 *    any of these under data/base64/bytes/buffer/content/value/src/
 *    url/image/blob/file, with optional type/mime/contentType hint
 *    (incl. Node Buffer JSON {type:'Buffer',data:[...]}).
 *  Returns a Blob, or null when no bytes can be extracted. Callers
 *  still decode-validate (validateImageBlob) — canonicalising is
 *  never a licence to skip validation or drop the image. */
const base64ToBytes = (str) => {
  const clean = String(str).replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!clean || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return null;
  const padded = clean + '='.repeat((4 - (clean.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch { return null; }
};
const bytesFromValue = async (value, depth) => {
  if (value == null || depth > 4) return null;
  // Realm-agnostic Blob/ArrayBuffer detection: structured clone
  // (IndexedDB, worker) can hand back another realm's constructors,
  // where instanceof fails — plausibly the original stored shape.
  const tag = Object.prototype.toString.call(value);
  if (tag === '[object Blob]' || tag === '[object File]'
    || (typeof value.arrayBuffer === 'function' && typeof value.size === 'number'
      && typeof value.type === 'string' && typeof value.slice === 'function')) {
    return { bytes: new Uint8Array(await value.arrayBuffer()), mime: value.type || null };
  }
  if (tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]'
    || (typeof value.byteLength === 'number' && typeof value.slice === 'function'
      && !ArrayBuffer.isView(value))) {
    return { bytes: new Uint8Array(value), mime: null };
  }
  if (ArrayBuffer.isView(value)) {
    return { bytes: new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice(), mime: null };
  }
  if (typeof value === 'string') {
    const str = value.trim();
    if (str.startsWith('data:')) {
      try { const { mime, bytes } = parseDataURL(str); return { bytes, mime }; } catch { return null; }
    }
    if (str.startsWith('blob:') && typeof fetch === 'function') {
      try {
        const blob = await (await fetch(str)).blob();
        return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: blob.type || null };
      } catch { return null; }
    }
    if (str.startsWith('<')) {
      return { bytes: new TextEncoder().encode(str), mime: 'image/svg+xml' };
    }
    const bytes = base64ToBytes(str);
    return bytes ? { bytes, mime: null } : null;
  }
  if (Array.isArray(value)) {
    if (value.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      return { bytes: Uint8Array.from(value), mime: null };
    }
    return null;
  }
  if (typeof value === 'object') {
    const mimeHint = [value.type, value.mime, value.mimeType, value.contentType]
      .find((t) => typeof t === 'string' && t.startsWith('image/')) ?? null;
    for (const field of ['data', 'base64', 'bytes', 'buffer', 'content', 'value', 'src', 'url', 'image', 'blob', 'file']) {
      if (value[field] != null && value[field] !== value) {
        const inner = await bytesFromValue(value[field], depth + 1);
        if (inner) return { bytes: inner.bytes, mime: inner.mime ?? mimeHint };
      }
    }
    // Array-like {0:.., 1:.., length:n} (serialised typed array).
    if (Number.isInteger(value.length) && value.length > 0 && value.length <= 268435456) {
      const bytes = new Uint8Array(value.length);
      for (let i = 0; i < value.length; i++) {
        const n = value[i];
        if (!Number.isInteger(n) || n < 0 || n > 255) return null;
        bytes[i] = n;
      }
      return { bytes, mime: mimeHint };
    }
  }
  return null;
};
export async function canonicaliseStoredImage(value) {
  if (value instanceof Blob) return value;
  // Cross-realm Blob: rebuild in this realm from its bytes below.
  const found = await bytesFromValue(value, 0);
  if (!found || found.bytes.length === 0) return null;
  const mime = sniffImageMime(found.bytes) ?? found.mime ?? 'image/png';
  return new Blob([found.bytes], { type: mime });
}

/** Decode-validate an image Blob: magic bytes must say image, and
 *  where the platform can decode off-DOM (main thread + worker both
 *  have createImageBitmap in Chromium) the pixels must actually
 *  decode — a truncated PNG passes the sniff and fails here.
 *  Returns the sniffed mime; throws when the bytes are not a
 *  decodable image. SVG skips the bitmap decode (support varies;
 *  the sniff already proved an <svg root). */
export async function validateImageBlob(blob) {
  if (!blob || blob.size === 0) throw new Error('empty image');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const mime = sniffImageMime(bytes);
  if (!mime) throw new Error('not image data');
  if (mime !== 'image/svg+xml' && typeof createImageBitmap === 'function') {
    let bitmap = null;
    try {
      bitmap = await createImageBitmap(blob);
    } catch {
      throw new Error('image cannot be decoded');
    } finally {
      bitmap?.close?.();
    }
  }
  return mime;
}

/** Shared key-shape predicates (round 9): ONE definition for export
 *  and import. They used to differ by a weekday suffix, so an orphan
 *  derived key with a non-weekday suffix was exported, manifested,
 *  then dropped on import — the backup could never restore, and
 *  export kept producing it. The id segment cannot contain '__'
 *  (validated on import), so an ann_/notes_ key whose week id
 *  contains '__thumb_' is never mistaken for a derived tier. */
export const isDerivedKey = (k) => typeof k === 'string'
  && (/^sb_ds_[^_]+(?:_[^_]+)*?__(thumb|med)_.+$/.test(k)
    // Round 11: event pictures gained a thumbnail tier
    // (sb_ev_<id>__thumb_<row>_<col>); derived, excluded/promoted
    // exactly like dataset tiers.
    || /^sb_ev_[^_]+(?:_[^_]+)*?__thumb_.+$/.test(k));
export const isImageKey = (k) => typeof k === 'string'
  && (/^sb_ds_[^_]+(?:_[^_]+)*?__img_.+$/.test(k)
    || /^sb_ev_[^_]+(?:_[^_]+)*?__img_.+$/.test(k));
/** Dataset/event ids must fit the key grammar above. */
export const isValidId = (id) => typeof id === 'string' && /^[^_\s]+(?:_[^_\s]+)*$/.test(id);

export const sha256HexOf = async (data) => {
  const buf = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
};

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
  // verification (round 5). v1 manifested images only; v2 (round 9)
  // manifests EVERY entry, so tampered/truncated metadata and notes
  // pictures are caught too. A manifest-less backup still imports
  // (old files must restore) but the caller warns — silently
  // accepting it hid exactly the corruption the manifest exists for.
  const manifestOk = (m) => m && typeof m === 'object'
    && ((m.v === 1 && m.images && typeof m.images === 'object' && !Array.isArray(m.images))
      || (m.v === 2 && m.images && typeof m.images === 'object' && !Array.isArray(m.images)
        && m.entries && typeof m.entries === 'object' && !Array.isArray(m.entries)));
  if (manifestEntry !== undefined && !manifestOk(manifestEntry[1])) {
    throw new Error('Invalid backup: the checksum manifest is malformed. Nothing was changed.');
  }
  const manifest = manifestEntry ? manifestEntry[1].images : null;
  const manifestEntries = manifestEntry?.[1]?.v === 2 ? manifestEntry[1].entries : null;
  const warnings = [];
  if (!manifestEntry) {
    warnings.push('This backup has no checksum manifest, so its contents could not be verified. It was imported as-is.');
  }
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
    const isDatasetEntry = (d) => d && typeof d === 'object' && isValidId(d.id) && typeof d.index === 'string' && d.index !== '' && Number.isFinite(d.year);
    if (!Array.isArray(registry) || registry.length === 0 || !registry.every(isDatasetEntry)
      || new Set(registry.map((d) => d.id)).size !== registry.length) {
      throw new Error('Invalid backup: the dataset list (sb_datasets) is missing, empty, malformed, or has duplicate/invalid ids.');
    }
    // Registry cross-check (round 9): data keys naming a dataset the
    // registry does not list are ghost data — restored but invisible,
    // and legacy flat keys land in the default dataset, which must
    // therefore be registered. Both used to import silently.
    const registeredIds = new Set(registry.map((d) => d.id));
    let usesLegacyDefault = false;
    for (const [k] of data) {
      if (typeof k !== 'string' || !k.startsWith('sb_')) continue;
      if (k.startsWith('sb_ds_')) {
        const id = k.slice(6).split('__')[0];
        if (!registeredIds.has(id)) {
          throw new Error(`Invalid backup: it contains data for dataset "${id}", which is not in the dataset list. Nothing was changed.`);
        }
      } else if (!['sb_datasets', 'sb_current_dataset', 'sb_groups', 'sb_events', 'sb_dataset', 'sb_backup_manifest'].includes(k)
        && !k.startsWith('sb_ev_')) {
        usesLegacyDefault = true;
      }
    }
    if (usesLegacyDefault && !registeredIds.has(defaultDatasetId)) {
      throw new Error('Invalid backup: it contains legacy data for the default dataset, which is not in the dataset list. Nothing was changed.');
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
      if (!m || typeof m !== 'object' || !isValidId(m.id) || typeof m.index !== 'string' || m.index === '' || !Number.isFinite(m.year)) {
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
      } else if (k === 'sb_groups' || k === 'sb_events' || k.startsWith('sb_ev_')) {
        // Round 9: groups/events are global. A single-dataset backup
        // carrying them used to have them mangled under the dataset
        // prefix (sb_ds_<id>__groups), where nothing ever read them.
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

  // Groups/events validation (round 9): these global registries used
  // to pass through unvalidated — a malformed entry was filtered out
  // at load, then the orphan sweep deleted its grid and pictures.
  // Reject before the wipe instead. Event data keys must name a
  // registered event when a registry is present.
  const groupsEntry = normalised.find(([k]) => k === 'sb_groups');
  if (groupsEntry !== undefined) {
    const g = groupsEntry[1];
    const ok = Array.isArray(g) && g.every((x) => x && typeof x === 'object'
      && isValidId(x.id) && typeof x.name === 'string' && x.name !== ''
      && typeof x.query === 'string' && x.query !== '')
      && new Set(g.map((x) => x.id)).size === g.length;
    if (!ok) throw new Error('Invalid backup: the groups list (sb_groups) is malformed. Nothing was changed.');
  }
  const eventsEntry = normalised.find(([k]) => k === 'sb_events');
  let eventIds = null;
  if (eventsEntry !== undefined) {
    const ev = eventsEntry[1];
    const ok = Array.isArray(ev) && ev.every((x) => x && typeof x === 'object'
      && isValidId(x.id) && typeof x.name === 'string' && x.name !== ''
      && typeof x.index === 'string' && x.index !== '')
      && new Set(ev.map((x) => x.id)).size === ev.length;
    if (!ok) throw new Error('Invalid backup: the events list (sb_events) is malformed. Nothing was changed.');
    eventIds = new Set(ev.map((x) => x.id));
    for (const [k] of normalised) {
      if (!k.startsWith('sb_ev_')) continue;
      const rest = k.slice('sb_ev_'.length);
      const imgAt = rest.search(/__(img|thumb)_/);
      const id = imgAt === -1 ? rest : rest.slice(0, imgAt);
      if (!eventIds.has(id)) {
        throw new Error(`Invalid backup: it contains data for event "${id}", which is not in the events list. Nothing was changed.`);
      }
    }
  }

  // Split the backup into image entries and everything else, BEFORE
  // wiping. Derived tiers are dropped and regenerated — EXCEPT when
  // the original is missing: a thumb/med-only chart is the only copy
  // left, and dropping it silently lost the picture (round 9). The
  // best surviving tier (medium over thumb) is promoted to the image
  // entry and the caller warns. Key-shape classification is round 8
  // MED8, now via the shared predicates export also uses.
  const derivedByImgKey = new Map(); // imgKey -> { med?: [k,v], thumb?: [k,v] }
  for (const [k, v] of normalised) {
    if (!isDerivedKey(k)) continue;
    const tier = k.includes('__med_') ? 'med' : 'thumb';
    const imgKey = k.replace(/__(thumb|med)_/, '__img_');
    const slot = derivedByImgKey.get(imgKey) ?? {};
    slot[tier] = [k, v];
    derivedByImgKey.set(imgKey, slot);
  }
  const promotedKeys = new Set();
  const imageEntries = [];
  const otherEntries = [];
  for (const [k, v] of normalised) {
    if (isDerivedKey(k)) continue;
    if (isImageKey(k)) { imageEntries.push([k, v]); continue; }
    if (typeof v === 'string' && v.startsWith('data:image')) {
      throw new Error(`Invalid backup: image data is stored under "${k}", which is not an image entry — the file is corrupted. Nothing was changed.`);
    }
    otherEntries.push([k, v]);
  }
  const presentImgKeys = new Set(imageEntries.map(([k]) => k));
  for (const [imgKey, slot] of derivedByImgKey) {
    if (presentImgKeys.has(imgKey)) continue; // original present: tiers regenerate
    const best = slot.med ?? slot.thumb;
    if (!best) continue;
    const [fromKey, v] = best;
    imageEntries.push([imgKey, v]); // canonicalised + validated in the decode loop
    promotedKeys.add(imgKey);
    warnings.push(`The original of ${imgKey} was missing, so its surviving ${slot.med ? 'medium' : 'thumbnail'} copy was restored instead.`);
  }
  // Image values are canonicalised (any legacy shape) and
  // decode-validated in the decode loop below, before any wipe.

  // Dangling event pictures (round 9): a grid cell pointing at a
  // picture the backup does not contain would restore as a broken
  // cell. Reject before the wipe.
  const presentAllImg = new Set(imageEntries.map(([k]) => k));
  for (const [k, v] of otherEntries) {
    if (!k.startsWith('sb_ev_') || k.includes('__img_') || k.includes('__thumb_')) continue;
    const rows = v && typeof v === 'object' && Array.isArray(v.rows) ? v.rows : [];
    for (const row of rows) {
      const cells = row && typeof row === 'object' && row.cells && typeof row.cells === 'object' ? row.cells : {};
      for (const cell of Object.values(cells)) {
        if (cell && typeof cell === 'object' && cell.t === 'image'
          && typeof cell.key === 'string' && !presentAllImg.has(cell.key)) {
          throw new Error(`Invalid backup: an event picture ("${cell.key}") is referenced by its grid but missing from the file. Nothing was changed.`);
        }
      }
    }
  }

  // Decode + decode-validate every image BEFORE wiping, and verify
  // checksums. The Blobs are held in memory and written after the
  // wipe, so each image is decoded exactly once.
  const imageBlobs = new Map();
  const skippedEmptyImages = [];
  let cryptoUnavailable = false;
  const verifyHash = async (k, expected, data) => {
    if (!expected) return;
    try {
      const hex = await sha256HexOf(data);
      if (hex !== expected) {
        throw new Error(`Invalid backup: the entry stored under "${k}" does not match its checksum — the backup file is corrupted. Nothing was changed.`);
      }
    } catch (err) {
      if (err.message?.includes('checksum')) throw err;
      cryptoUnavailable = true; // warned below, never silent
    }
  };
  for (let i = 0; i < imageEntries.length; i += 8) {
    await Promise.all(imageEntries.slice(i, i + 8).map(async ([k, v]) => {
      // Round 10: accept every legacy stored shape (bare base64,
      // byte arrays, wrapped objects…), canonicalised byte-for-byte
      // and still decode-validated below.
      const canon = await canonicaliseStoredImage(v).catch(() => null);
      if (!canon) {
        // 0-byte payloads keep the L6 skip-and-report behaviour.
        const empty = v === '' || (typeof v === 'string' && /^data:[^,]*,$/.test(v.trim()));
        if (empty) { skippedEmptyImages.push(k); return; }
        const badB64 = typeof v === 'string' && v.startsWith('data:');
        throw new Error(`Invalid backup: the image stored under "${k}" is corrupted (${badB64 ? 'bad base64 data' : 'not image data'}). Nothing was changed.`);
      }
      if (!canon.type.startsWith('image/')) {
        throw new Error(`Invalid backup: the image stored under "${k}" is corrupted (not image data). Nothing was changed.`);
      }
      const parsed = { mime: canon.type, bytes: new Uint8Array(await canon.arrayBuffer()) };
      if (parsed.bytes.length === 0) {
        skippedEmptyImages.push(k); // L6: skip, report, import the rest
        return;
      }
      let blob = canon;
      let sniffed;
      try {
        sniffed = await validateImageBlob(blob);
      } catch {
        const declaredImage = typeof v === 'string' && v.startsWith('data:image/');
        const reason = (sniffImageMime(parsed.bytes) || declaredImage) ? 'not a decodable image' : 'not image data';
        throw new Error(`Invalid backup: the image stored under "${k}" is corrupted (${reason}). Nothing was changed.`);
      }
      // Bytes are truth: a mislabelled mime is corrected, not stored.
      if (sniffed !== parsed.mime) blob = new Blob([parsed.bytes], { type: sniffed });
      await verifyHash(k, manifest?.[k], parsed.bytes);
      if (manifestEntries) await verifyHash(k, manifestEntries[k], parsed.bytes);
      imageBlobs.set(k, blob);
    }));
    await new Promise((r) => setTimeout(r, 0));
  }

  // Manifest completeness: a listed image absent from the file means
  // truncation. Promoted tiers were never manifested by old exports,
  // so they warn (above) instead of failing coverage.
  if (manifest) {
    const absent = Object.keys(manifest).filter((k) => !presentAllImg.has(k) && !isDerivedKey(k));
    const uncovered = [...presentAllImg].filter((k) => !manifest[k] && !promotedKeys.has(k));
    if (uncovered.length > 0) {
      throw new Error(`Invalid backup: ${uncovered.length} image(s) have no checksum in the manifest — the file is corrupted or tampered. Nothing was changed.`);
    }
    if (absent.length > 0) {
      throw new Error(`Invalid backup: ${absent.length} image(s) listed in the checksum manifest are missing from the file — it is truncated or corrupted. Nothing was changed.`);
    }
  }

  // Manifest v2: every non-image entry is checksummed too. Absent
  // listed entries = truncation; uncovered entries in a whole-DB
  // backup = tampering (single-dataset normalisation adds registry
  // entries the manifest never saw, so coverage is whole-DB only).
  if (manifestEntries) {
    const presentKeys = new Set([...otherEntries.map(([k]) => k), ...presentAllImg]);
    const absent = Object.keys(manifestEntries).filter((k) => !presentKeys.has(k) && !isDerivedKey(k));
    if (absent.length > 0) {
      throw new Error(`Invalid backup: ${absent.length} entr${absent.length === 1 ? 'y' : 'ies'} listed in the checksum manifest are missing from the file — it is truncated or corrupted. Nothing was changed.`);
    }
    if (wipeAll) {
      const uncovered = [...presentKeys].filter((k) => !manifestEntries[k] && !promotedKeys.has(k));
      if (uncovered.length > 0) {
        throw new Error(`Invalid backup: ${uncovered.length} entr${uncovered.length === 1 ? 'y has' : 'ies have'} no checksum in the manifest — the file is corrupted or tampered. Nothing was changed.`);
      }
    }
    for (let i = 0; i < otherEntries.length; i += 16) {
      await Promise.all(otherEntries.slice(i, i + 16).map(async ([k, v]) => {
        await verifyHash(k, manifestEntries[k], JSON.stringify(v ?? null));
      }));
    }
  }
  if (cryptoUnavailable) {
    warnings.push('Checksums could not be verified in this browser, so the backup was imported unverified.');
  }

  return { otherEntries, imageBlobs, importTargetId, wipeAll, wipePrefix, skippedEmptyImages, warnings };
};
