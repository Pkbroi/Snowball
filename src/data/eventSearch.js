import { parseSearchQuery } from './searchQuery.js';

/* ── Event-grid search ─────────────────────────────────────────────
   The event grid speaks the journal's search language
   (parseSearchQuery): '+' is AND, ',' is OR, '+' binds tighter.

   Semantics, per match entry:
   - A CELL matches when the whole query matches that cell's own
     fields: a bare word is a substring of the cell's text or of its
     detail notes (HTML stripped); tag= is an exact match against
     the cell's detail tags (tag=(a+b) both, tag=(a,b) either);
     rem= is treated exactly like a bare word here — a substring
     over the cell's text / detail notes (an event has no week
     remarks for rem= to read, so it reads the same fields a bare
     word does rather than matching nothing).
   - A column HEADING is its own match entry, evaluated as a
     whole-query match against the heading text alone (bare/rem=
     substring; a tag= term can never match a heading). A heading
     match highlights the heading and counts once — it does NOT
     make every cell in the column match, and a cell's evaluation
     never borrows its column heading: 'opening + held' needs both
     words in the cell itself (or both in the heading), not one in
     each. A heading-only query therefore counts the heading once.
   - Matches are returned in reading order: headings first (the
     heading row sits above the grid), then cells row by row.
   - An empty / content-free query (parseSearchQuery -> null)
     matches nothing here: no highlights, no count pill. (The
     journal treats it as "no filter"; the event grid has nothing
     to filter, only to highlight.)
   No data-model change: this reads cell text, cell.detail
   notes/tags and column headings as stored. */

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
};

/** Detail notes are rich-text HTML; search reads the words only.
 *  Tags become spaces (so words across elements don't fuse), an
 *  embedded picture's data: URL is inside a tag and drops out with
 *  it, and the common entities decode. */
export const stripHtmlText = (html) => {
  if (typeof html !== 'string' || !html) return '';
  return html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, body) => {
      if (body[0] === '#') {
        const code = body[1] === 'x' || body[1] === 'X'
          ? parseInt(body.slice(2), 16)
          : parseInt(body.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : ' ';
      }
      return NAMED_ENTITIES[body.toLowerCase()] ?? ' ';
    })
    .replace(/\s+/g, ' ')
    .trim();
};

/* Stripped-notes cache: a bare-word search rescans on every grid
   change, and detail notes can carry embedded picture data URLs
   that are expensive to re-strip per keystroke. Round 27 B-M7:
   bounded by BYTES (key + value chars), not just entry count —
   256 keys of raw notes HTML with embedded data URLs could retain
   tens of MB. LRU eviction; a single note larger than the whole
   budget is stripped fresh each time rather than pinned. */
const STRIPPED_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const strippedNotesCache = new Map(); // notes -> stripped lower
let strippedCacheBytes = 0;
const strippedNotesLower = (notes) => {
  let hit = strippedNotesCache.get(notes);
  if (hit !== undefined) {
    // Refresh LRU position.
    strippedNotesCache.delete(notes);
    strippedNotesCache.set(notes, hit);
    return hit;
  }
  hit = stripHtmlText(notes).toLowerCase();
  const cost = notes.length + hit.length;
  if (cost <= STRIPPED_CACHE_MAX_BYTES) {
    while (strippedCacheBytes + cost > STRIPPED_CACHE_MAX_BYTES
      && strippedNotesCache.size) {
      const [oldKey, oldVal] = strippedNotesCache.entries().next().value;
      strippedNotesCache.delete(oldKey);
      strippedCacheBytes -= oldKey.length + oldVal.length;
    }
    strippedNotesCache.set(notes, hit);
    strippedCacheBytes += cost;
  }
  return hit;
};
// Test/diagnostic surface for the byte bound.
export const strippedNotesCacheStats = () => ({
  entries: strippedNotesCache.size,
  bytes: strippedCacheBytes,
  maxBytes: STRIPPED_CACHE_MAX_BYTES,
});

const needsText = (parsed) => parsed.orGroups.some((group) =>
  group.some((term) => term.type !== 'tags'));

/* Lowercased searchable fields for one entry. `textParts` are the
 * substring haystacks (checked separately, so a term cannot match
 * across the seam between cell text and detail notes); `tags` are
 * exact-match names. Text is only built when the query has a
 * bare/rem term — a tag-only search never strips note HTML. */
const cellFields = (cell, withText) => {
  const detail = cell?.detail && typeof cell.detail === 'object' ? cell.detail : null;
  const tags = Array.isArray(detail?.tags)
    ? detail.tags.filter((t) => typeof t === 'string').map((t) => t.toLowerCase())
    : [];
  if (!withText) return { textParts: [], tags };
  const textParts = [];
  if (cell?.t === 'text' && typeof cell.v === 'string' && cell.v) {
    textParts.push(cell.v.toLowerCase());
  }
  if (typeof detail?.notes === 'string' && detail.notes) {
    const notes = strippedNotesLower(detail.notes);
    if (notes) textParts.push(notes);
  }
  return { textParts, tags };
};

const termMatchesFields = (term, fields) => {
  if (term.type === 'tags') {
    return term.orGroups.some((group) => group.every((tag) => fields.tags.includes(tag)));
  }
  // 'notes' (bare word) and 'remarks' (rem=) read the same fields
  // in an event — see the header comment.
  return fields.textParts.some((part) => part.includes(term.value));
};

const fieldsMatchQuery = (parsed, fields) =>
  parsed.orGroups.some((group) => group.every((term) => termMatchesFields(term, fields)));

/* Round 27 B-M7: per-cell match memo. findEventMatches re-runs on
   every grid edit while search is active; grid updates are
   immutable (an edit replaces only the edited cell object), so a
   cell's match result for a given parsed query can be cached by
   object identity. WeakMaps both ways: a new query or a replaced
   cell simply misses, and dead entries collect themselves. The
   rescan becomes a WeakMap lookup per cell instead of re-stripping
   notes / re-checking terms over the whole grid per keystroke. */
const cellMatchMemo = new WeakMap(); // parsed -> WeakMap(cell -> bool)
const cellMatchesMemoised = (parsed, cell, withText) => {
  let byCell = cellMatchMemo.get(parsed);
  if (!byCell) { byCell = new WeakMap(); cellMatchMemo.set(parsed, byCell); }
  let hit = byCell.get(cell);
  if (hit === undefined) {
    hit = fieldsMatchQuery(parsed, cellFields(cell, withText));
    byCell.set(cell, hit);
  }
  return hit;
};

/** Does this one event cell match the whole parsed query? */
export const eventCellMatchesQuery = (parsed, cell) => {
  if (!parsed || !cell || typeof cell !== 'object') return false;
  return cellMatchesMemoised(parsed, cell, needsText(parsed));
};

/** Does this column heading match the whole parsed query, as its
 *  own entry? Headings carry no tags, so tag= never matches one. */
export const eventHeadingMatchesQuery = (parsed, heading) => {
  if (!parsed || typeof heading !== 'string' || !heading) return false;
  return fieldsMatchQuery(parsed, { textParts: [heading.toLowerCase()], tags: [] });
};

/**
 * Every match in the grid for a query string (or an already-parsed
 * query): [{ kind: 'heading', colId, colIndex },
 *          { kind: 'cell', rowId, colId, rowIndex, colIndex }, …]
 * in reading order. Empty/content-free query -> [].
 */
export const findEventMatches = (query, grid) => {
  const parsed = typeof query === 'string' || query == null ? parseSearchQuery(query) : query;
  if (!parsed || !grid || !Array.isArray(grid.cols) || !Array.isArray(grid.rows)) return [];
  const withText = needsText(parsed);
  const matches = [];
  grid.cols.forEach((col, colIndex) => {
    if (col && eventHeadingMatchesQuery(parsed, col.heading)) {
      matches.push({ kind: 'heading', colId: col.id, colIndex });
    }
  });
  grid.rows.forEach((row, rowIndex) => {
    if (!row || !row.cells || typeof row.cells !== 'object') return;
    grid.cols.forEach((col, colIndex) => {
      if (!col) return;
      const cell = row.cells[col.id];
      if (cell && typeof cell === 'object'
        && cellMatchesMemoised(parsed, cell, withText)) {
        matches.push({ kind: 'cell', rowId: row.id, colId: col.id, rowIndex, colIndex });
      }
    });
  });
  return matches;
};
