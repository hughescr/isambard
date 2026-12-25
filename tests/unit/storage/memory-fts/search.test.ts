import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { ensureMemoryFts } from '@/storage/memory-fts/fts-index';
import { boundExcerpt, EXCERPT_MAX_CHARS, MATCH_CLOSE, MATCH_OPEN, searchMemoryKeywords } from '@/storage/memory-fts/search';
import { pathNamespaceSchema, createMemoryPath } from '@/storage/memory-tool/types';

const OPEN = MATCH_OPEN;
const CLOSE = MATCH_CLOSE;
const NOW = 100;
/** The window for the text, before any ellipsis mark: the bound less the two marks a window cut at both ends needs. */
const ROOM = EXCERPT_MAX_CHARS - 2;
/** A private-use code point from the basic plane, of the kind the match markers used to be; stored text can hold one. */
const STRAY = '\u{E000}';

/** The number of Unicode code points in the text. */
function codePoints(text: string): number {
    return [...text].length;
}

interface SearchExtra { limit?: number, namespace?: string, nowSeconds?: number }

let db: Database;

beforeEach(() => {
    db = createTestDatabase();
    ensureMemoryFts(db);
});

afterEach(() => {
    jest.restoreAllMocks();
    db.close();
});

function insert(path: string, content: string, expiresAt: number | null = null): number {
    return db.run(
        "INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at, expires_at) VALUES (?, ?, 'text/plain', 'h', 't', 't', ?)",
        [path, content, expiresAt]
    ).lastInsertRowid as number;
}

function search(query: string, extra: SearchExtra = {}) {
    return searchMemoryKeywords(db, { query, limit: 10, nowSeconds: NOW, ...extra });
}

function paths(query: string, extra: SearchExtra = {}): string[] {
    return search(query, extra).map(hit => hit.path);
}

/** The first hit's excerpt; the test fails on a missing hit when it reads one. */
function firstExcerpt(query: string): string {
    return search(query)[0].excerpt;
}

describe('searchMemoryKeywords', () => {
    it('returns the memory id, path, namespace, content and an excerpt', () => {
        const id = insert('/state/trip', 'we saw a glacier today');
        expect(search('glacier')).toEqual([{
            id,
            path:      createMemoryPath('/state/trip'),
            namespace: pathNamespaceSchema.parse('state'),
            content:   'we saw a glacier today',
            excerpt:   'we saw a glacier today',
        }]);
    });

    it('returns nothing, and runs no statement, when the text has no usable term', () => {
        insert('/state/a', 'glacier');
        const query = spyOn(db, 'query');
        expect(search('  ,;: - ( ) "')).toEqual([]);
        expect(search('')).toEqual([]);
        expect(query).not.toHaveBeenCalled();
    });

    it('returns nothing, and runs no statement, unless the limit is a positive safe integer', () => {
        insert('/state/a', 'glacier');
        const query = spyOn(db, 'query');
        for(const limit of [0, -1, Number.NaN, 1.5, 0.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
            expect(search('glacier', { limit })).toEqual([]);
        }
        expect(query).not.toHaveBeenCalled();
        expect(search('glacier', { limit: 1 })).toHaveLength(1);
        expect(search('glacier', { limit: Number.MAX_SAFE_INTEGER })).toHaveLength(1);
    });

    it('matches any term, ranking the memory with more of them first', () => {
        insert('/state/one', 'glacier');
        insert('/state/two', 'glacier volcano');
        insert('/state/none', 'tundra');
        expect(paths('volcano glacier')).toEqual(['/state/two', '/state/one']);
    });

    it('ranks a memory with the rarer term above one with only a common term', () => {
        for(let index = 0; index < 5; index++) {
            insert(`/state/common${index}`, 'trip');
        }
        insert('/state/rare', 'volcano');
        expect(paths('trip volcano', { limit: 1 })).toEqual(['/state/rare']);
    });

    it('weights a match in the path above the same match in the content', () => {
        insert('/state/other', 'zebra');
        insert('/state/zebra', 'something else');
        expect(paths('zebra')).toEqual(['/state/zebra', '/state/other']);
    });

    it('orders equal scores by memory id', () => {
        const ids = [insert('/state/p', 'glacier'), insert('/state/q', 'glacier'), insert('/state/r', 'glacier')];
        expect(search('glacier').map(hit => hit.id)).toEqual(ids);
    });

    it('asks SQLite to break score ties by memory id, since the scan order alone would not promise it', () => {
        insert('/state/p', 'glacier');
        const query = spyOn(db, 'query');
        search('glacier');
        expect(query.mock.calls[0]?.[0]).toMatch(/ORDER BY bm25\(memory_fts, 2\.0, 1\.0\), m\.id\s+LIMIT \$limit/);
    });

    it('matches a phrase only when its words are adjacent and in order', () => {
        insert('/state/hit', 'we had ice cream today');
        insert('/state/gap', 'ice and cream');
        insert('/state/swap', 'cream ice');
        expect(paths('"ice cream"')).toEqual(['/state/hit']);
    });

    it('matches a prefix when a star follows the term or the phrase', () => {
        insert('/state/a', 'glacier');
        insert('/state/b', 'ice cream');
        insert('/state/c', 'volcano');
        expect(paths('glac*')).toEqual(['/state/a']);
        expect(paths('glac')).toEqual([]);
        expect(paths('"ice cr"*')).toEqual(['/state/b']);
    });

    it('splits words at punctuation, and folds case and accents', () => {
        insert('/state/a', 'did glacier Café');
        expect(paths('did,glacier')).toEqual(['/state/a']);
        expect(paths('CAFE')).toEqual(['/state/a']);
        expect(paths('cafe\u{301}')).toEqual(['/state/a']);
    });

    it('treats operators and syntax characters as plain text and never throws', () => {
        insert('/state/a', 'glacier near and or not secret');
        insert('/state/b', 'volcano');
        for(const hostile of ['"', '""', '*', 'NEAR', 'NEAR(glacier volcano, 1)', 'a:b', '-glacier', '(', ')', '((glacier', 'glacier AND', 'OR OR', '^glacier', '{path}: glacier', 'glacier\u{0}volcano']) {
            expect(() => search(hostile)).not.toThrow();
        }
        // A column filter does not restrict to the column, `-` and NOT do not exclude, parentheses do not group.
        expect(paths('content:volcano')).toEqual(['/state/b']);
        expect(paths('path:secret')).toEqual(['/state/a']);
        expect(paths('-glacier')).toEqual(['/state/a']);
        expect(paths('NOT glacier')).toEqual(['/state/a']);
        expect(paths('(glacier) volcano').toSorted((a, b) => a.localeCompare(b))).toEqual(['/state/a', '/state/b']);
        expect(paths('glacier NEAR volcano').toSorted((a, b) => a.localeCompare(b))).toEqual(['/state/a', '/state/b']);
    });

    it('survives a very long query', () => {
        insert('/state/a', 'glacier');
        const wall = Array.from({ length: 200 }, (_, index) => `w${index}`).join(' ');
        expect(paths(`glacier ${wall}`)).toEqual(['/state/a']);
    });

    it('filters by namespace before the limit', () => {
        insert('/other/a', 'glacier glacier glacier');
        insert('/other/b', 'glacier glacier');
        const wanted = insert('/state/c', 'glacier plus plenty of other words around it');
        expect(paths('glacier', { limit: 1 })).toEqual(['/other/a']);
        expect(search('glacier', { limit: 1, namespace: 'state' }).map(hit => hit.id)).toEqual([wanted]);
        expect(paths('glacier', { namespace: 'missing' })).toEqual([]);
    });

    it('drops expired memories before the limit, and keeps ones that expire later or never', () => {
        insert('/state/expired', 'glacier glacier glacier', NOW);
        insert('/state/long-gone', 'glacier glacier glacier', 1);
        insert('/state/later', 'glacier glacier', NOW + 1);
        insert('/state/never', 'glacier plus plenty of other words around it');
        expect(paths('glacier', { limit: 1 })).toEqual(['/state/later']);
        expect(paths('glacier')).toEqual(['/state/later', '/state/never']);
        expect(paths('glacier', { nowSeconds: NOW + 1 })).toEqual(['/state/never']);
    });

    it('honours the limit', () => {
        insert('/state/a', 'glacier');
        insert('/state/b', 'glacier');
        insert('/state/c', 'glacier');
        expect(search('glacier', { limit: 2 })).toHaveLength(2);
    });

    it('shows the path in the excerpt when only the path matched', () => {
        insert('/state/zebra-notes', 'nothing relevant here');
        expect(firstExcerpt('zebra')).toBe('/state/zebra-notes');
    });

    it('keeps the excerpt within the bound next to a giant token', () => {
        insert('/state/giant', `${'x'.repeat(400)} glacier ${'y'.repeat(400)}`);
        const excerpt = firstExcerpt('glacier');
        expect(codePoints(excerpt)).toBeLessThanOrEqual(EXCERPT_MAX_CHARS);
        expect(excerpt).toContain('glacier');
        expect(excerpt.startsWith('…')).toBe(true);
        expect(excerpt.endsWith('…')).toBe(true);
        expect(search('glacier')[0].content).toHaveLength(809);
    });

    it('finds the match when the stored text holds a private-use character of its own before it', () => {
        insert('/state/stray', `${`wwwwwwwwww ${STRAY} `.repeat(30)}glacier${' w'.repeat(30)}`);
        const excerpt = firstExcerpt('glacier');
        expect(excerpt).toContain('glacier');
        expect(codePoints(excerpt)).toBeLessThanOrEqual(EXCERPT_MAX_CHARS);
        expect(excerpt).not.toContain(OPEN);
        expect(excerpt).not.toContain(CLOSE);
    });

    it('keeps a private-use character of the stored path when only the path matched', () => {
        const path = `/state/${STRAY}/glacier`;
        insert(path, 'nothing relevant here');
        expect(firstExcerpt('glacier')).toBe(path);
    });

    it('shows up to 64 tokens of context around the match', () => {
        insert('/state/words', `${'w '.repeat(500)}glacier${' w'.repeat(500)}`);
        expect(firstExcerpt('glacier').replaceAll('…', '').trim().split(' ')).toHaveLength(64);
    });

    it('keeps the excerpt around the match in long ordinary text, free of markers', () => {
        insert('/state/long', `${'word '.repeat(300)}glacier${' word'.repeat(300)}`);
        const excerpt = firstExcerpt('glacier');
        expect(excerpt).toContain('glacier');
        expect(excerpt).not.toContain(OPEN);
        expect(excerpt).not.toContain(CLOSE);
        expect(codePoints(excerpt)).toBeLessThanOrEqual(EXCERPT_MAX_CHARS);
    });
});

describe('boundExcerpt', () => {
    const middle = (before: number, match: string, after: number) => `${'a'.repeat(before)}${OPEN}${match}${CLOSE}${'b'.repeat(after)}`;

    it('strips the markers and returns short text whole', () => {
        expect(boundExcerpt(`ab${OPEN}cd${CLOSE}ef`)).toBe('abcdef');
        expect(boundExcerpt('')).toBe('');
        expect(boundExcerpt('plain')).toBe('plain');
    });

    it('uses markers of several supplementary private-use code points, so one in stored text is no collision', () => {
        for(const marker of [OPEN, CLOSE]) {
            const points = [...marker];
            expect(points.length).toBeGreaterThanOrEqual(3);
            expect(points.every(point => point.codePointAt(0)! >= 0x0F_00_00)).toBe(true);
        }
        expect(OPEN).not.toBe(CLOSE);
        expect([...OPEN].some(point => CLOSE.includes(point))).toBe(false);
    });

    it('returns text of exactly the bound whole, and cuts it to the bound, ellipsis included, one character more', () => {
        expect(boundExcerpt('a'.repeat(EXCERPT_MAX_CHARS))).toBe('a'.repeat(EXCERPT_MAX_CHARS));
        expect(boundExcerpt('a'.repeat(EXCERPT_MAX_CHARS + 1))).toBe(`${'a'.repeat(EXCERPT_MAX_CHARS - 1)}…`);
    });

    it('centres a short match in the window and marks both cuts, within the bound', () => {
        const excerpt = boundExcerpt(middle(1000, 'match', 1000));
        expect(excerpt).toBe(`…${'a'.repeat(96)}match${'b'.repeat(97)}…`);
        expect(codePoints(excerpt)).toBe(EXCERPT_MAX_CHARS);
    });

    it('starts at the beginning, marking only the end, when the match is near the start', () => {
        const excerpt = boundExcerpt(middle(10, 'match', 1000));
        expect(excerpt).toBe(`${'a'.repeat(10)}match${'b'.repeat(184)}…`);
        expect(codePoints(excerpt)).toBe(EXCERPT_MAX_CHARS);
    });

    it('ends at the end, marking only the start, when the match is near the end', () => {
        const excerpt = boundExcerpt(middle(1000, 'match', 10));
        expect(excerpt).toBe(`…${'a'.repeat(184)}match${'b'.repeat(10)}`);
        expect(codePoints(excerpt)).toBe(EXCERPT_MAX_CHARS);
    });

    it('starts the window at a match longer than the window', () => {
        const long = 'm'.repeat(500);
        expect(boundExcerpt(middle(1000, long, 1000))).toBe(`…${'m'.repeat(ROOM)}…`);
    });

    it('starts the window at the first character of a match longer than the window, not part way into it', () => {
        const long = `${'x'.repeat(10)}${'y'.repeat(490)}`;
        expect(boundExcerpt(middle(1000, long, 1000))).toBe(`…${'x'.repeat(10)}${'y'.repeat(ROOM - 10)}…`);
    });

    it('treats a match exactly as long as the window as filling it, and a shorter one as centred', () => {
        expect(boundExcerpt(middle(1000, 'm'.repeat(ROOM), 1000))).toBe(`…${'m'.repeat(ROOM)}…`);
        expect(boundExcerpt(middle(1000, 'm'.repeat(ROOM - 2), 1000))).toBe(`…a${'m'.repeat(ROOM - 2)}b…`);
        expect(boundExcerpt(middle(1000, 'm'.repeat(ROOM - 1), 1000))).toBe(`…${'m'.repeat(ROOM - 1)}b…`);
    });

    it('treats an unclosed match as running to the end of the text', () => {
        expect(boundExcerpt(`${'a'.repeat(1000)}${OPEN}${'b'.repeat(1000)}`)).toBe(`…${'b'.repeat(ROOM)}…`);
    });

    it('marks the start as cut when the window begins one character in', () => {
        expect(boundExcerpt(middle(97, 'match', 1000))).toBe(`…${'a'.repeat(96)}match${'b'.repeat(97)}…`);
        expect(boundExcerpt(middle(96, 'match', 1000))).toBe(`${'a'.repeat(96)}match${'b'.repeat(98)}…`);
    });

    it('marks the end as cut when the window stops one character short of the text', () => {
        expect(boundExcerpt(middle(1000, 'match', 98))).toBe(`…${'a'.repeat(96)}match${'b'.repeat(97)}…`);
        expect(boundExcerpt(middle(1000, 'match', 97))).toBe(`…${'a'.repeat(97)}match${'b'.repeat(97)}`);
    });

    it('uses the first match only, and ignores a stray close before it, however near', () => {
        const text = `${'a'.repeat(50)}${CLOSE}${'a'.repeat(950)}${OPEN}match${CLOSE}${'b'.repeat(2000)}${OPEN}other${CLOSE}${'b'.repeat(100)}`;
        expect(boundExcerpt(text)).toBe(`…${'a'.repeat(96)}match${'b'.repeat(97)}…`);
        expect(boundExcerpt(`${'a'.repeat(1000)}${CLOSE}${OPEN}match${CLOSE}${'b'.repeat(1000)}`)).toBe(`…${'a'.repeat(96)}match${'b'.repeat(97)}…`);
    });

    it('treats text without a marker as starting at its beginning', () => {
        expect(boundExcerpt('a'.repeat(300))).toBe(`${'a'.repeat(EXCERPT_MAX_CHARS - 1)}…`);
    });

    it('counts characters, never splitting a surrogate pair, and stays within the bound', () => {
        const pair = '😀';
        const text = middle(1000, pair, 1000).replaceAll('a', pair);
        const excerpt = boundExcerpt(text);
        expect(codePoints(excerpt)).toBe(EXCERPT_MAX_CHARS);
        expect(excerpt).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
    });

    it('keeps a lone private-use character, or half a marker, of the stored text as ordinary text', () => {
        const half = [...OPEN].slice(0, 2).join('');
        expect(boundExcerpt(`${'a'.repeat(300)}${STRAY}${'b'.repeat(300)}`)).toBe(`${'a'.repeat(EXCERPT_MAX_CHARS - 1)}…`);
        expect(boundExcerpt(`${'a'.repeat(1000)}${half}${'b'.repeat(1000)}`)).toBe(`${'a'.repeat(EXCERPT_MAX_CHARS - 1)}…`);
        expect(boundExcerpt(`ab${STRAY}${half}cd`)).toBe(`ab${STRAY}${half}cd`);
    });

    it('is not misled by a private-use character before the match, which it keeps', () => {
        const text = `${'a'.repeat(500)}${STRAY.repeat(50)}${OPEN}match${CLOSE}${'b'.repeat(500)}`;
        expect(boundExcerpt(text)).toBe(`…${'a'.repeat(46)}${STRAY.repeat(50)}match${'b'.repeat(97)}…`);
    });
});
