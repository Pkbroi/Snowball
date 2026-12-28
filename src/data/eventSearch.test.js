import { describe, it, expect } from 'vitest';
import { parseSearchQuery } from './searchQuery.js';
import {
  stripHtmlText,
  eventCellMatchesQuery,
  eventHeadingMatchesQuery,
  findEventMatches,
} from './eventSearch.js';

// Event search: the journal language over event cells/headings.
// Bare word = substring of text cell / heading / detail notes;
// tag= exact on detail tags; rem= reads the same fields as a bare
// word; headings are separate whole-query entries and never leak
// into a cell's evaluation.

const grid = {
  cols: [
    { id: 'c1', heading: 'Week' },
    { id: 'c2', heading: 'Opening' },
    { id: 'c3', heading: 'Follow-through' },
    { id: 'c4', heading: 'Remarks' },
  ],
  rows: [
    {
      id: 'r1',
      cells: {
        c1: { t: 'text', v: 'Budget' },
        c2: { t: 'image', detail: { tags: ['gapup', 'loss'], notes: '<p>Strong <b>open</b>, held &amp; rising</p>' } },
        c3: { t: 'image', detail: { tags: ['gapup'], notes: '<p>followed through</p>' } },
        c4: { t: 'text', v: 'Watch RBI' },
      },
    },
    {
      id: 'r2',
      cells: {
        c1: { t: 'text', v: 'CPI' },
        c2: { t: 'image', detail: { tags: ['breakout'], notes: '<p>gapup held</p><p><img src="data:image/png;base64,AAAAgapup"></p>' } },
        c4: { t: 'text', v: 'gapup held' },
      },
    },
  ],
};
const keys = (matches) => matches.map((m) => (m.kind === 'heading' ? `h:${m.colId}` : `${m.rowId}|${m.colId}`));

describe('stripHtmlText', () => {
  it('keeps words, drops tags, attributes and embedded pictures', () => {
    expect(stripHtmlText('<p>Strong <b>open</b></p><p>held</p>')).toBe('Strong open held');
    expect(stripHtmlText('<p><img src="data:image/png;base64,AAAA"></p>after')).toBe('after');
    expect(stripHtmlText('a &amp; b&nbsp;c &#65;')).toBe('a & b c A');
    expect(stripHtmlText('')).toBe('');
    expect(stripHtmlText(null)).toBe('');
  });
});

describe('findEventMatches', () => {
  it('empty / content-free query matches nothing', () => {
    expect(findEventMatches('', grid)).toEqual([]);
    expect(findEventMatches('   ', grid)).toEqual([]);
    expect(findEventMatches('tag=', grid)).toEqual([]);
    expect(findEventMatches('gapup', null)).toEqual([]);
  });

  it('bare word: text cells, detail notes and headings, reading order', () => {
    // 'gapup' is in r1c2/r1c3 tags only (bare words do not read
    // tags), in r2c2 detail notes and r2c4 text.
    expect(keys(findEventMatches('gapup', grid))).toEqual(['r2|c2', 'r2|c4']);
    // Heading + cells: 'open' hits the Opening heading, r1c2 notes.
    expect(keys(findEventMatches('open', grid))).toEqual(['h:c2', 'r1|c2']);
    // Case-insensitive substring, not whole word.
    expect(keys(findEventMatches('OPEN', grid))).toEqual(['h:c2', 'r1|c2']);
    expect(keys(findEventMatches('budg', grid))).toEqual(['r1|c1']);
  });

  it('a heading match counts once and does not light its column', () => {
    expect(keys(findEventMatches('opening', grid))).toEqual(['h:c2']);
    expect(keys(findEventMatches('remarks', grid))).toEqual(['h:c4']);
  });

  it('tag= is exact against detail tags; AND/OR inside tag=()', () => {
    expect(keys(findEventMatches('tag=gapup', grid))).toEqual(['r1|c2', 'r1|c3']);
    expect(keys(findEventMatches('tag=gap', grid))).toEqual([]);
    expect(keys(findEventMatches('tag=(gapup+loss)', grid))).toEqual(['r1|c2']);
    expect(keys(findEventMatches('tag=(gapup,breakout)', grid))).toEqual(['r1|c2', 'r1|c3', 'r2|c2']);
    expect(keys(findEventMatches('TAG=GAPUP', grid))).toEqual(['r1|c2', 'r1|c3']);
  });

  it('AND requires the whole query in the same cell; heading never leaks in', () => {
    expect(keys(findEventMatches('tag=gapup + strong', grid))).toEqual(['r1|c2']);
    expect(keys(findEventMatches('tag=gapup + followed', grid))).toEqual(['r1|c3']);
    // 'opening' is the c2 heading, 'held' is in r2c2's notes: no
    // cell has both, and the heading alone lacks 'held'.
    expect(keys(findEventMatches('opening + held', grid))).toEqual([]);
    // Both words in one cell's notes.
    expect(keys(findEventMatches('gapup + held', grid))).toEqual(['r2|c2', 'r2|c4']);
  });

  it('OR unions; AND binds tighter than OR', () => {
    expect(keys(findEventMatches('budget , tag=breakout', grid))).toEqual(['r1|c1', 'r2|c2']);
    // (tag=gapup AND strong) OR budget
    expect(keys(findEventMatches('tag=gapup + strong , budget', grid))).toEqual(['r1|c1', 'r1|c2']);
  });

  it('rem= reads text, detail notes and headings like a bare word', () => {
    expect(keys(findEventMatches('rem=gapup', grid))).toEqual(['r2|c2', 'r2|c4']);
    expect(keys(findEventMatches('rem=opening', grid))).toEqual(['h:c2']);
    expect(keys(findEventMatches('rem=watch', grid))).toEqual(['r1|c4']);
  });

  it('detail-note HTML is stripped: markup and picture data do not match', () => {
    expect(keys(findEventMatches('strong', grid))).toEqual(['r1|c2']);
    expect(keys(findEventMatches('<b>', grid))).toEqual([]);
    expect(keys(findEventMatches('base64', grid))).toEqual([]);
    // Entity-decoded text is searchable as written.
    expect(keys(findEventMatches('held & rising', grid))).toEqual(['r1|c2']);
  });

  it('accepts a pre-parsed query and tolerates damaged cells', () => {
    expect(keys(findEventMatches(parseSearchQuery('tag=gapup'), grid))).toEqual(['r1|c2', 'r1|c3']);
    const damaged = {
      cols: [{ id: 'c1', heading: 42 }, null],
      rows: [{ id: 'r1', cells: { c1: null } }, { id: 'r2', cells: { c1: { t: 'text', v: 7 } } }, null],
    };
    expect(findEventMatches('gapup', damaged)).toEqual([]);
  });
});

describe('eventCellMatchesQuery / eventHeadingMatchesQuery', () => {
  it('cell: text, notes and tags are separate fields', () => {
    const cell = grid.rows[0].cells.c2;
    expect(eventCellMatchesQuery(parseSearchQuery('tag=(gapup+loss) + strong'), cell)).toBe(true);
    expect(eventCellMatchesQuery(parseSearchQuery('tag=gapup + budget'), cell)).toBe(false);
    expect(eventCellMatchesQuery(null, cell)).toBe(false);
    expect(eventCellMatchesQuery(parseSearchQuery('gapup'), null)).toBe(false);
  });

  it('heading: substring only, never tags', () => {
    expect(eventHeadingMatchesQuery(parseSearchQuery('open'), 'Opening')).toBe(true);
    expect(eventHeadingMatchesQuery(parseSearchQuery('tag=opening'), 'Opening')).toBe(false);
    expect(eventHeadingMatchesQuery(parseSearchQuery('open , tag=gapup'), 'Opening')).toBe(true);
    expect(eventHeadingMatchesQuery(parseSearchQuery('open'), '')).toBe(false);
  });
});
