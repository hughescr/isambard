import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { mockLogger } from '../../../setup';
import { ValidationError } from '@/errors';
import { createEpochSeconds } from '@/storage/expiry';
import { epochSecondsOf, MEMORY_ROW_COLUMNS, MemoryToolBackend, memoriesFromRows, NOT_EXPIRED_SQL } from '@/storage/memory-tool/backend';
import { getStateItemsScored, type MemoryQuerySource } from '@/storage/memory-tool/queries';
import { createIndexLayer, createLayerName, createMemoryPath, type ListResult } from '@/storage/memory-tool/types';

const BEFORE = '2026-12-01T09:00:00.000Z';
const EARLY = '2026-12-01T10:00:00.000Z';
const LATE = '2026-12-01T11:00:00.000Z';
const AFTER = '2026-12-01T12:00:00.000Z';
const NOW = '2026-12-02T10:00:00.000Z';
const NOW_SECONDS = Date.parse(NOW) / 1000;
const STATE = createLayerName('state');
const MATCH = new Set(['match']);

interface Fixture {
    path:      string
    created?:  string
    updated?:  string
    expires?:  number
    tags?:     string[]
    count?:    number
    accessed?: string
}

const HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000;

/** The sigmoid frequency times the seven-day exponential recency decay, spelled out independently of the implementation. */
function scoreAt(count: number, touched: string, now: string): number {
    const frequency = 1 / (1 + Math.exp(-0.5 * (count - 5)));
    return frequency * Math.exp(-(Math.LN2 / HALF_LIFE_MS) * (Date.parse(now) - Date.parse(touched)));
}

const memoryQuerySource: MemoryQuerySource = {
    columns:      MEMORY_ROW_COLUMNS,
    notExpired:   NOT_EXPIRED_SQL,
    epochSeconds: epochSecondsOf,
    hydrate:      memoriesFromRows,
};

/** The database seen through a proxy that records each prepared statement's SQL and calls `before` with it first. */
function observe(real: Database, before?: (sql: string) => void): { db: Database, queries: string[] } {
    const queries: string[] = [];
    const db = new Proxy(real, {
        get(target, property) {
            if(property === 'query') {
                return (sql: string) => {
                    queries.push(sql);
                    before?.(sql);
                    return target.query(sql);
                };
            }
            const value: unknown = Reflect.get(target, property);
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
    return { db, queries };
}

function paths<T extends { path: string }>(items: readonly T[]): string[] {
    return items.map(item => item.path);
}

function tagPaths<T extends { memoryPath: string }>(items: readonly T[]): string[] {
    return items.map(item => item.memoryPath);
}

async function pathsOf<T extends { path: string }>(result: Promise<ListResult<T>>): Promise<string[]> {
    const { items } = await result;
    return paths(items);
}

async function tagPathsOf<T extends { memoryPath: string }>(result: Promise<ListResult<T>>): Promise<string[]> {
    const { items } = await result;
    return tagPaths(items);
}

async function cursorOf(result: Promise<ListResult<unknown>>): Promise<string | undefined> {
    const { nextCursor } = await result;
    return nextCursor;
}

/** Explicit page sizes bound the walk even if a faulty implementation repeats a cursor. */
async function walk<T>(fetch: (cursor?: string) => Promise<ListResult<T>>, pageSizes: number[]): Promise<T[]> {
    const items: T[] = [];
    let cursor: string | undefined;
    for(const [index, size] of pageSizes.entries()) {
        // eslint-disable-next-line no-await-in-loop -- Each page must use the preceding page's cursor.
        const page = await fetch(cursor);
        expect(page.items).toHaveLength(size);
        items.push(...page.items);
        if(index === pageSizes.length - 1) {
            expect(page.nextCursor).toBeUndefined();
        } else {
            expect(typeof page.nextCursor).toBe('string');
            expect(page.nextCursor).not.toBe(cursor);
        }
        cursor = page.nextCursor;
    }
    return items;
}

function token(value: unknown): string {
    return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/** The decoded content of a page token; asserts that there is one. */
function readCursor(cursor: string | undefined): unknown {
    expect(cursor).toBeString();
    return JSON.parse(Buffer.from(cursor ?? '', 'base64url').toString());
}

/** Fetch every page: each full page has a cursor, the last page has none, so the walk ends. */
async function collect<T>(fetch: (cursor?: string) => Promise<ListResult<T>>, size: number): Promise<T[]> {
    const items: T[] = [];
    let cursor: string | undefined;
    for(let pages = 0; pages < 10; pages++) {
        // eslint-disable-next-line no-await-in-loop -- Each page must use the preceding page's cursor.
        const page = await fetch(cursor);
        items.push(...page.items);
        cursor = page.nextCursor;
        if(cursor === undefined) {
            expect(page.items.length).toBeGreaterThan(0);
            expect(page.items.length).toBeLessThanOrEqual(size);
            return items;
        }
        expect(page.items).toHaveLength(size);
    }
    expect(cursor).toBeUndefined();
    return items;
}

const SCHEMA_WARNING = 'MemoryToolBackend: stored row failed schema validation, skipping';

/**
 * The backend's row-validation warnings logged so far. The mock logger is shared by every test file, so a warn from
 * some other test's work can land mid-test; count only the warnings this backend is responsible for.
 */
function schemaWarnings(): unknown[][] {
    return mockLogger.warn.mock.calls.filter((call: unknown[]) => call[1] === SCHEMA_WARNING);
}

describe('SQLite memory list and search', () => {
    let db: Database;
    let backend: MemoryToolBackend;
    let clock: Date;

    /** Seed data in insertion (id) order; fixtures can disagree in path and time order. */
    function seed(...rows: Fixture[]): void {
        db.query(`
            INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at, expires_at, access_count, last_accessed_at)
            SELECT json_extract(value, '$.path'), 'body', 'text/plain', 'h',
                   coalesce(json_extract(value, '$.created'), $early), coalesce(json_extract(value, '$.updated'), $early),
                   json_extract(value, '$.expires'), coalesce(json_extract(value, '$.count'), 0), json_extract(value, '$.accessed')
            FROM json_each($rows)
        `).run({ rows: JSON.stringify(rows), early: EARLY });
        db.query(`
            INSERT INTO memory_tags (memory_id, tag)
            SELECT memories.id, tags.value
            FROM json_each($rows) AS fixtures
            JOIN memories ON memories.path = json_extract(fixtures.value, '$.path')
            JOIN json_each(fixtures.value, '$.tags') AS tags
        `).run({ rows: JSON.stringify(rows) });
    }

    beforeEach(() => {
        db = createTestDatabase();
        clock = new Date(NOW);
        backend = new MemoryToolBackend(db, { now: () => clock });
    });

    afterEach(() => {
        mockLogger.warn.mockClear();
        db.close();
    });

    test('returns empty results for every query when there are no matching rows', async () => {
        expect(await backend.list('/')).toEqual({ items: [] });
        expect(await backend.listByLayer(STATE)).toEqual({ items: [] });
        expect(await backend.searchByTimeRange(EARLY, LATE)).toEqual([]);
        expect(await backend.searchSince(EARLY)).toEqual([]);
        expect(await backend.getStateItemsScored()).toEqual([]);
        expect(await backend.searchByTags(MATCH)).toEqual({ items: [] });
        expect(await backend.listTagCounts()).toEqual([]);
    });

    test('lists only direct children, ordered by created time then id across pages', async () => {
        seed(
            { path: '/state/a/new', created: LATE },
            { path: '/state/a/z', updated: AFTER, tags: ['live'] },
            { path: '/state/a/a', expires: NOW_SECONDS + 1 },
            { path: '/state/a/long/child' },
            { path: '/state/ab/sibling' },
            { path: '/root' },
            { path: '/state/a/expired', created: BEFORE, expires: NOW_SECONDS }
        );
        const expected = ['/state/a/z', '/state/a/a', '/state/a/new'];
        const root = await backend.list('/');
        const sibling = await backend.list('/state/ab');
        expect(paths(root.items)).toEqual(['/root']);
        expect(paths(sibling.items)).toEqual(['/state/ab/sibling']);
        const everything = await backend.list('/state/a');
        expect(paths(everything.items)).toEqual(expected);
        expect(everything.items[0]).toEqual({
            path:           createMemoryPath('/state/a/z'),
            content:        'body',
            contentType:    'text/plain',
            metadata:       {},
            createdAt:      EARLY,
            updatedAt:      AFTER,
            tags:           new Set(['live']),
            contentPreview: 'body',
        });
        expect(everything.nextCursor).toBeUndefined();
        expect(await backend.list('/state/a', { limit: 3 })).toEqual(everything);
        const firstPage = await backend.list('/state/a', { limit: 2 });
        expect(paths(firstPage.items)).toEqual(expected.slice(0, 2));
        expect(typeof firstPage.nextCursor).toBe('string');
        expect(paths(await walk(cursor => backend.list('/state/a', { limit: 1, cursor }), [1, 1, 1]))).toEqual(expected);
    });

    test('lists a whole layer newest first, with inclusive bounds, expiry and id tie breaks', async () => {
        seed(
            { path: '/state/upper', updated: LATE },
            { path: '/state/lower', created: AFTER },
            { path: '/state/nested/z', updated: LATE },
            { path: '/state/before', updated: BEFORE },
            { path: '/state/after', updated: AFTER, expires: NOW_SECONDS + 1 },
            { path: '/state/expired', updated: LATE, expires: NOW_SECONDS },
            { path: '/identity/not-state', updated: LATE },
            { path: '/stateful/other' }
        );
        const expected = ['/state/nested/z', '/state/upper', '/state/lower'];
        const bounds = { startDate: EARLY, endDate: LATE };
        const everything = await backend.listByLayer(STATE, bounds);
        expect(paths(everything.items)).toEqual(expected);
        expect(everything.nextCursor).toBeUndefined();
        expect(await backend.listByLayer(STATE, { ...bounds, limit: 3 })).toEqual(everything);
        const firstPage = await backend.listByLayer(STATE, { ...bounds, limit: 2 });
        expect(paths(firstPage.items)).toEqual(expected.slice(0, 2));
        expect(typeof firstPage.nextCursor).toBe('string');
        expect(paths(await walk(cursor => backend.listByLayer(STATE, { ...bounds, limit: 1, cursor }), [1, 1, 1]))).toEqual(expected);
        const allDates = await backend.listByLayer(STATE);
        const fromEarly = await backend.listByLayer(STATE, { startDate: EARLY });
        const untilLate = await backend.listByLayer(STATE, { endDate: LATE });
        expect(paths(allDates.items)).toEqual(['/state/after', ...expected, '/state/before']);
        expect(paths(fromEarly.items)).toEqual(['/state/after', ...expected]);
        expect(paths(untilLate.items)).toEqual([...expected, '/state/before']);
    });

    test('time range selects the true newest N across cognitive layers and returns them oldest first', async () => {
        seed(
            { path: '/events/1', updated: LATE },
            { path: '/events/2', updated: LATE },
            { path: '/events/3', updated: LATE, expires: NOW_SECONDS + 1 },
            { path: '/identity/older' },
            { path: '/state/older' },
            { path: '/events/before', updated: BEFORE },
            { path: '/events/after', updated: AFTER },
            { path: '/events/expired', updated: LATE, expires: NOW_SECONDS },
            { path: '/users/other', updated: LATE }
        );
        const expected = ['/identity/older', '/state/older', '/events/1', '/events/2', '/events/3'];
        expect(paths(await backend.searchByTimeRange(EARLY, LATE))).toEqual(expected);
        expect(paths(await backend.searchByTimeRange(EARLY, LATE, undefined, { limit: 5 }))).toEqual(expected);
        expect(paths(await backend.searchByTimeRange(EARLY, LATE, undefined, { limit: 4 }))).toEqual(expected.slice(1));
        expect(paths(await backend.searchByTimeRange(EARLY, LATE, undefined, { limit: 2 }))).toEqual(['/events/2', '/events/3']);
        expect(paths(await backend.searchByTimeRange(EARLY, LATE, STATE))).toEqual(['/state/older']);
    });

    test('searchSince has an inclusive lower bound, no upper bound, and the same global newest-N rule', async () => {
        seed(
            { path: '/events/tie-first' },
            { path: '/events/tie-second', expires: NOW_SECONDS + 1 },
            { path: '/events/latest', updated: AFTER },
            { path: '/state/tie-third' },
            { path: '/identity/before', updated: BEFORE },
            { path: '/identity/expired', updated: LATE, expires: NOW_SECONDS },
            { path: '/users/not-cognitive', updated: AFTER }
        );
        const expected = ['/events/tie-first', '/events/tie-second', '/state/tie-third', '/events/latest'];
        expect(paths(await backend.searchSince(EARLY))).toEqual(expected);
        expect(paths(await backend.searchSince(EARLY, undefined, { limit: 4 }))).toEqual(expected);
        expect(paths(await backend.searchSince(EARLY, undefined, { limit: 3 }))).toEqual(expected.slice(1));
        expect(paths(await backend.searchSince(EARLY, createLayerName('events'), { limit: 2 }))).toEqual(['/events/tie-second', '/events/latest']);
    });

    test('scores every live state row from the later of its last access and updatedAt, with stable ties', async () => {
        seed(
            { path: '/state/older-super-hot', updated: BEFORE, count: 100, accessed: NOW },
            { path: '/state/body-update', updated: AFTER, accessed: BEFORE, count: 1 },
            { path: '/state/a-late', updated: LATE },
            { path: '/state/z-late', updated: LATE },
            { path: '/state/hot', updated: LATE, count: 5, accessed: EARLY },
            { path: '/state/expired', updated: AFTER, count: 100, accessed: NOW, expires: NOW_SECONDS },
            { path: '/identity/hot', updated: AFTER, count: 100, accessed: NOW }
        );
        const explicit = '2026-12-02T11:00:00.000Z';
        const limited = await backend.getStateItemsScored({ maxItems: 2, now: new Date(explicit) });
        const all = await backend.getStateItemsScored();
        expect(limited.map(({ item, score }): [string, number] => [item.path, score])).toEqual([
            ['/state/older-super-hot', scoreAt(100, NOW, explicit)],
            ['/state/hot', scoreAt(5, LATE, explicit)],
        ]);
        expect(all.map(({ item, score }): [string, number] => [item.path, score])).toEqual([
            ['/state/older-super-hot', scoreAt(100, NOW, NOW)],
            ['/state/hot', scoreAt(5, LATE, NOW)],
            ['/state/body-update', scoreAt(1, AFTER, NOW)],
            ['/state/z-late', scoreAt(0, LATE, NOW)],
            ['/state/a-late', scoreAt(0, LATE, NOW)],
        ]);
        expect(await backend.getStateItemsScored({ maxItems: 0 })).toEqual([]);
    });

    test('judges expiry at the backend clock, not at the scoring clock given in the options', async () => {
        seed({ path: '/state/expires-soon', updated: LATE, expires: NOW_SECONDS + 600 });
        const later = new Date(Date.parse(NOW) + 3_600_000);

        const scored = await backend.getStateItemsScored({ now: later });

        expect(scored.map(({ item }) => item.path)).toEqual([createMemoryPath('/state/expires-soon')]);
    });

    test('measures recency from the edit when the memory was edited after its last read', async () => {
        seed({ path: '/state/edited-after-read', updated: AFTER, count: 3, accessed: BEFORE });

        const scored = await backend.getStateItemsScored();

        expect(scored.map(({ score }) => score)).toEqual([scoreAt(3, AFTER, NOW)]);
    });

    test('measures recency from the read when the memory was read after its last edit', async () => {
        seed({ path: '/state/read-after-edit', updated: BEFORE, count: 3, accessed: AFTER });

        const scored = await backend.getStateItemsScored();

        expect(scored.map(({ score }) => score)).toEqual([scoreAt(3, AFTER, NOW)]);
    });

    test('a read does not move a memory within the layer listing, so tied scores keep listing order, not write, id or read order', async () => {
        // Inserted newest write first: listing order (updatedAt descending) is the opposite of id order, and of write-time order reversed.
        seed(
            { path: '/state/newer-write', updated: LATE },
            { path: '/state/older-write', updated: EARLY }
        );
        // Both are read twice at the same later instant, so their scores tie exactly; the older write is read first.
        await backend.recordMemoryAccess([createMemoryPath('/state/older-write')], new Date(AFTER));
        await backend.recordMemoryAccess([createMemoryPath('/state/newer-write')], new Date(AFTER));
        await backend.recordMemoryAccess([createMemoryPath('/state/older-write')], new Date(AFTER));
        await backend.recordMemoryAccess([createMemoryPath('/state/newer-write')], new Date(AFTER));

        const { items: listed } = await backend.listByLayer(STATE);
        expect(paths(listed)).toEqual(['/state/newer-write', '/state/older-write']);
        expect(listed.map(item => item.updatedAt)).toEqual([LATE, EARLY]);
        const scored = await backend.getStateItemsScored();
        expect(paths(scored.map(({ item }) => item))).toEqual(['/state/newer-write', '/state/older-write']);
        expect(scored.map(({ score }) => score)).toEqual([scoreAt(2, AFTER, NOW), scoreAt(2, AFTER, NOW)]);
        expect(scored.map(({ item }) => item.updatedAt)).toEqual([LATE, EARLY]);
    });

    test('returns the winners in rank order, each exactly as the layer listing reads it', async () => {
        seed(
            { path: '/state/low', updated: BEFORE },
            { path: '/state/mid', updated: EARLY, count: 3, tags: ['one'] },
            { path: '/state/top', updated: LATE, count: 50, accessed: AFTER, tags: ['one', 'two'] },
            { path: '/state/unread-newest', updated: AFTER }
        );
        const { items: listed } = await backend.listByLayer(STATE);
        const rankedPaths = ['/state/top', '/state/mid', '/state/unread-newest'];

        const scored = await backend.getStateItemsScored({ maxItems: 3 });

        expect(scored.map(({ item }) => item)).toEqual(rankedPaths.flatMap(path => listed.filter(item => item.path === path)));
        expect(scored.map(({ score }) => score)).toEqual([scoreAt(50, AFTER, NOW), scoreAt(3, EARLY, NOW), scoreAt(0, AFTER, NOW)]);
        expect(scored[0]?.item.metadata).toEqual({ accessCount: 50, lastAccessed: AFTER });
        expect(scored[0]?.item.tags).toEqual(new Set(['one', 'two']));
        expect(scored[1]?.item.metadata).toEqual({ accessCount: 3 });
        expect(scored[1]?.item.contentPreview).toBe('body');
    });

    test('loads full rows only for the winners, in a constant number of statements', async () => {
        seed(...Array.from({ length: 8 }, (_unused, index) => ({ path: `/state/${index}`, count: index })));
        const { db: observed, queries } = observe(db);

        const scored = getStateItemsScored(observed, new Date(NOW), memoryQuerySource, { maxItems: 3 });

        expect(paths(scored.map(({ item }) => item))).toEqual(['/state/7', '/state/6', '/state/5']);
        expect(queries).toHaveLength(3);
        expect(queries[0]).not.toContain('content');
    });

    test('runs no statement for maxItems 0', () => {
        seed({ path: '/state/a' });
        const { db: observed, queries } = observe(db);

        expect(getStateItemsScored(observed, new Date(NOW), memoryQuerySource, { maxItems: 0 })).toEqual([]);
        expect(queries).toEqual([]);
    });

    test.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('rejects maxItems %p as a validation error', async (maxItems) => {
        seed({ path: '/state/a' });
        await expect(backend.getStateItemsScored({ maxItems })).rejects.toBeInstanceOf(ValidationError);
        await expect(backend.getStateItemsScored({ maxItems })).rejects.toMatchObject({
            context: { issues: [{ path: ['maxItems'], message: `maxItems must be a non-negative integer, got ${maxItems}` }] },
        });
    });

    test('a row that fails hydration does not cost a winner slot: the next ranked candidates fill it', async () => {
        seed(
            { path: '/state/a', updated: LATE, count: 40, accessed: NOW },
            { path: '/state/broken-1', updated: LATE, count: 30, accessed: NOW },
            { path: '/state/broken-2', updated: LATE, count: 20, accessed: NOW },
            { path: '/state/d', updated: LATE, count: 10, accessed: NOW },
            { path: '/state/e', updated: LATE, count: 5, accessed: NOW }
        );
        db.query("UPDATE memories SET content_type = 'bogus' WHERE path LIKE '/state/broken-%'").run();

        const scored = await backend.getStateItemsScored({ maxItems: 3 });

        expect(scored.map(({ item, score }): [string, number] => [item.path, score])).toEqual([
            ['/state/a', scoreAt(40, NOW, NOW)],
            ['/state/d', scoreAt(10, NOW, NOW)],
            ['/state/e', scoreAt(5, NOW, NOW)],
        ]);
        expect(schemaWarnings().map(([context]) => context)).toEqual([
            expect.objectContaining({ path: '/state/broken-1' }),
            expect.objectContaining({ path: '/state/broken-2' }),
        ]);
    });

    test('returns fewer than maxItems when the candidates run out, without a further load', () => {
        seed(
            { path: '/state/a', count: 2 },
            { path: '/state/broken', count: 1 }
        );
        db.query("UPDATE memories SET content_type = 'bogus' WHERE path = '/state/broken'").run();
        const { db: observed, queries } = observe(db);

        const scored = getStateItemsScored(observed, new Date(NOW), memoryQuerySource, { maxItems: 2 });

        expect(paths(scored.map(({ item }) => item))).toEqual(['/state/a']);
        expect(queries).toHaveLength(3);
    });

    test('a row that vanishes between the scoring and loading statements is replaced by the next candidate', () => {
        seed(
            { path: '/state/a', updated: LATE, count: 40, accessed: NOW },
            { path: '/state/gone', updated: LATE, count: 30, accessed: NOW },
            { path: '/state/c', updated: LATE, count: 20, accessed: NOW },
            { path: '/state/d', updated: LATE, count: 10, accessed: NOW }
        );
        let deleted = false;
        const { db: observed } = observe(db, (sql) => {
            if(!deleted && sql.includes('content_type')) {
                deleted = true;
                db.query("DELETE FROM memories WHERE path = '/state/gone'").run();
            }
        });

        const scored = getStateItemsScored(observed, new Date(NOW), memoryQuerySource, { maxItems: 2 });

        expect(deleted).toBe(true);
        expect(paths(scored.map(({ item }) => item))).toEqual(['/state/a', '/state/c']);
    });

    test('a row whose updatedAt is not a valid timestamp is never ranked, so it takes no slot', async () => {
        seed(
            { path: '/state/malformed', updated: 'garbage', count: 100, accessed: NOW },
            { path: '/state/valid', updated: EARLY }
        );

        const limited = await backend.getStateItemsScored({ maxItems: 1 });
        const all = await backend.getStateItemsScored();

        expect(paths(limited.map(({ item }) => item))).toEqual(['/state/valid']);
        expect(paths(all.map(({ item }) => item))).toEqual(['/state/valid']);
        // Dropped before ranking, it is never loaded, so nothing is logged as failing validation.
        expect(schemaWarnings()).toEqual([]);
    });

    test('an expired row is neither ranked nor loaded, and a row that expires later still is', async () => {
        seed(
            { path: '/state/expired', updated: AFTER, count: 100, accessed: NOW, expires: NOW_SECONDS },
            { path: '/state/expiring', updated: EARLY, count: 1, expires: NOW_SECONDS + 1 },
            { path: '/state/plain', updated: BEFORE }
        );

        const scored = await backend.getStateItemsScored({ maxItems: 2 });

        expect(paths(scored.map(({ item }) => item))).toEqual(['/state/expiring', '/state/plain']);
    });

    test('scores an invalid stored last-access timestamp like an absent one, using updatedAt', async () => {
        seed(
            { path: '/state/absent', updated: LATE, count: 2 },
            { path: '/state/invalid', updated: LATE, count: 2, accessed: 'not a timestamp' }
        );

        const result = await backend.getStateItemsScored();

        expect(paths(result.map(({ item }) => item))).toEqual(['/state/invalid', '/state/absent']);
        expect(result[0]?.score).toBe(result[1]?.score);
        expect(Number.isFinite(result[0]?.score)).toBe(true);
    });

    test('selects a heavily read state row from outside the newest twice maxItems by updatedAt', async () => {
        seed(
            { path: '/state/older-hot', updated: BEFORE, count: 200, accessed: NOW },
            { path: '/state/second', updated: EARLY, count: 100, accessed: EARLY },
            { path: '/state/newest', updated: LATE }
        );
        const result = await backend.getStateItemsScored({ maxItems: 1 });
        expect(paths(result.map(({ item }) => item))).toEqual(['/state/older-hot']);
    });

    test('bounds the default scored state result at 50', async () => {
        seed(...Array.from({ length: 51 }, (_unused, index) => ({ path: `/state/${index}` })));
        const result = await backend.getStateItemsScored();
        expect(paths(result.map(({ item }) => item))).toEqual(Array.from({ length: 50 }, (_unused, index) => `/state/${50 - index}`));
    });

    test('tag search ANDs normalized requests, filters before paging, and orders by path', async () => {
        seed(
            { path: '/state/f', updated: LATE, tags: ['match', 'two'] },
            { path: '/state/e', updated: LATE, tags: ['match', 'two'], expires: NOW_SECONDS + 1 },
            { path: '/state/d', tags: ['match', 'third', 'two'] },
            { path: '/state/c-expired', tags: ['match', 'two'], expires: NOW_SECONDS },
            { path: '/state/b-before', updated: BEFORE, tags: ['match', 'two'] },
            { path: '/state/a-single', tags: ['match'] },
            { path: '/identity/first', tags: ['match', 'two'] },
            { path: '/state/g-after', updated: AFTER, tags: ['match', 'two'] }
        );
        const tags = new Set(['MaTCh', 'TWO', 'match']);
        const bounds = { startDate: EARLY, endDate: LATE };
        const expected = ['/state/d', '/state/e', '/state/f'];
        const everything = await backend.searchByTags(tags, STATE, bounds);
        expect(tagPaths(everything.items)).toEqual(expected);
        expect(everything.nextCursor).toBeUndefined();
        expect(everything.items[0]).toEqual({
            memoryPath: '/state/d', layer: 'state', updatedAt: EARLY, tags: new Set(['match', 'third', 'two']), contentPreview: 'body',
        });
        expect(everything.items[1]).toEqual({
            memoryPath: '/state/e', layer: 'state', updatedAt: LATE, tags: new Set(['match', 'two']), contentPreview: 'body', TTL: createEpochSeconds(NOW_SECONDS + 1),
        });
        expect(await backend.searchByTags(tags, STATE, { ...bounds, limit: 3 })).toEqual(everything);
        const firstPage = await backend.searchByTags(tags, STATE, { ...bounds, limit: 2 });
        expect(tagPaths(firstPage.items)).toEqual(expected.slice(0, 2));
        expect(typeof firstPage.nextCursor).toBe('string');
        expect(tagPaths(await walk(cursor => backend.searchByTags(tags, STATE, { ...bounds, limit: 1, cursor }), [1, 1, 1]))).toEqual(expected);
        const single = await backend.searchByTags(MATCH);
        const fromEarly = await backend.searchByTags(tags, STATE, { startDate: EARLY });
        const untilLate = await backend.searchByTags(tags, STATE, { endDate: LATE });
        expect(tagPaths(single.items)).toEqual([
            '/identity/first', '/state/a-single', '/state/b-before', ...expected, '/state/g-after',
        ]);
        expect(tagPaths(fromEarly.items)).toEqual([...expected, '/state/g-after']);
        expect(tagPaths(untilLate.items)).toEqual(['/state/b-before', ...expected]);
        expect(await backend.searchByTags(new Set())).toEqual({ items: [] });
    });

    test('reads the actual tag hit after a tag-preserving update; tag text is bound verbatim after normalization', async () => {
        const path = createMemoryPath('/users/élise/bookmark');
        const tag = "quote', ? --";
        seed({ path, tags: [tag, ''] });
        clock = new Date(LATE);
        const content = `${'x'.repeat(99)}😀rest`;
        await backend.update(path, { content, ttl: createEpochSeconds(NOW_SECONDS) });
        const result = await backend.searchByTags(new Set([tag.toUpperCase(), '']), createIndexLayer('users'), { startDate: LATE, endDate: LATE });
        expect(result).toEqual({ items: [{
            memoryPath: path, layer: 'users', updatedAt: LATE, tags: new Set([tag, '']), contentPreview: content.slice(0, 100), TTL: createEpochSeconds(NOW_SECONDS),
        }] });
        clock = new Date(NOW);
        expect(await backend.searchByTags(new Set([tag]))).toEqual({ items: [] });
    });

    test('counts only permanent memories and preserves the legacy locale sort and its ties', async () => {
        seed(
            { path: '/state/a', tags: ['z', 'ä', 'á', 'á'] },
            { path: '/events/b', tags: ['z', 'a'] },
            { path: '/events/expiring', tags: ['z', 'only-expiring'], expires: NOW_SECONDS + 1 },
            { path: '/events/expired', tags: ['z', 'only-expired'], expires: NOW_SECONDS }
        );
        expect(await backend.listTagCounts()).toEqual([
            { tag: 'a', count: 1 },
            { tag: 'á', count: 1 },
            { tag: 'á', count: 1 },
            { tag: 'ä', count: 1 },
            { tag: 'z', count: 2 },
        ]);
        await backend.delete(createMemoryPath('/events/b'));
        expect(await backend.listTagCounts()).toEqual([
            { tag: 'á', count: 1 }, { tag: 'á', count: 1 }, { tag: 'ä', count: 1 }, { tag: 'z', count: 1 },
        ]);
    });

    test('a shared tag counts only permanent memories across expiry, retagging and deletion', async () => {
        const path = createMemoryPath('/state/transition');
        const permanent = createMemoryPath('/state/permanent');
        const expires = createEpochSeconds(NOW_SECONDS + 1);
        const shared = { tag: 'shared', count: 1 };
        seed({ path: permanent, tags: ['shared'] });
        await backend.create({ path, content: 'original', contentType: 'text/plain', tags: new Set(['SHARED', 'old']) });
        expect(await backend.listTagCounts()).toEqual([{ tag: 'old', count: 1 }, { tag: 'shared', count: 2 }]);

        const updated = await backend.update(path, { ttl: expires, tags: new Set(['shared', 'new']), preserveUpdatedAt: true });
        expect(updated).not.toHaveProperty('TTL');
        expect(updated.updatedAt).toBe(NOW);
        expect(await backend.listTagCounts()).toEqual([shared]);
        expect(await backend.searchByTags(new Set(['new', 'shared']))).toEqual({ items: [{
            memoryPath: path, layer: 'state', updatedAt: NOW, contentPreview: 'original', tags: new Set(['new', 'shared']), TTL: expires,
        }] });

        await backend.update(path, { tags: new Set(['shared', 'replacement']), metadata: { label: 'changed' } });
        expect(await backend.listTagCounts()).toEqual([shared]);
        expect(await backend.searchByTags(new Set(['new']))).toEqual({ items: [] });
        expect(await tagPathsOf(backend.searchByTags(new Set(['replacement'])))).toEqual([path]);
        clock = new Date(expires * 1000);
        expect(await tagPathsOf(backend.searchByTags(new Set(['shared'])))).toEqual([permanent]);
        expect(await backend.delete(path)).toBeUndefined();
        expect(await backend.listTagCounts()).toEqual([shared]);

        await backend.create({ path, content: 'temporary', contentType: 'text/plain', tags: new Set(['shared', 'temporary']), ttl: createEpochSeconds(expires + 1) });
        expect(await backend.listTagCounts()).toEqual([shared]);
        await backend.create({ path, content: 'permanent', contentType: 'text/plain', tags: new Set(['shared', 'kept']) });
        expect(await backend.listTagCounts()).toEqual([{ tag: 'kept', count: 1 }, { tag: 'shared', count: 2 }]);
        expect(await backend.searchByTags(new Set(['temporary']))).toEqual({ items: [] });
        await backend.delete(path);
        expect(await backend.listTagCounts()).toEqual([shared]);
        await backend.delete(permanent);
        expect(await backend.listTagCounts()).toEqual([]);
    });

    test('cursors are opaque tokens that carry their scope and sort key', async () => {
        seed({ path: '/state/a', tags: ['match', 'two'] }, { path: '/state/b', tags: ['match', 'two'] });
        const bounds = { startDate: BEFORE, endDate: AFTER };
        const directory = await backend.list('/state', { limit: 1 });
        const layer = await backend.listByLayer(STATE, { limit: 1 });
        const boundedLayer = await backend.listByLayer(STATE, { ...bounds, limit: 1 });
        const tags = await backend.searchByTags(new Set(['Two', 'MATCH']), undefined, { limit: 1 });
        const boundedTags = await backend.searchByTags(MATCH, STATE, { ...bounds, limit: 1 });
        expect(readCursor(directory.nextCursor)).toEqual(['dir', '/state', EARLY, 1]);
        expect(readCursor(layer.nextCursor)).toEqual(['layer', 'state', null, null, EARLY, 2]);
        expect(readCursor(boundedLayer.nextCursor)).toEqual(['layer', 'state', BEFORE, AFTER, EARLY, 2]);
        expect(readCursor(tags.nextCursor)).toEqual(['tag', '["match","two"]', null, null, null, '/state/a']);
        expect(readCursor(boundedTags.nextCursor)).toEqual(['tag', '["match"]', 'state', BEFORE, AFTER, '/state/a']);
        for(const cursor of [directory.nextCursor, layer.nextCursor, boundedLayer.nextCursor, tags.nextCursor, boundedTags.nextCursor]) {
            expect(cursor).toMatch(/^[\w-]+$/u);
        }
    });

    test('a directory cursor from another directory restarts instead of skipping rows', async () => {
        seed({ path: '/a/1' }, { path: '/a/2' }, { path: '/a/3' }, { path: '/b/1' }, { path: '/b/2' });
        const fetch = (dir: string, cursor?: string) => backend.list(dir, { limit: 1, cursor });
        const foreign = await cursorOf(fetch('/b'));
        const first = await fetch('/a');
        expect(paths(first.items)).toEqual(['/a/1']);
        expect(await fetch('/a', foreign)).toEqual(first);
        expect(await pathsOf(fetch('/a', first.nextCursor))).toEqual(['/a/2']);
        expect(await pathsOf(fetch('/b', foreign))).toEqual(['/b/2']);
    });

    describe('a layer cursor from another scope restarts', () => {
        const base = { startDate: BEFORE, endDate: AFTER };
        const early = '2026-12-01T08:00:00.000Z';
        const late = '2026-12-01T13:00:00.000Z';
        const events = createLayerName('events');
        test.each([
            ['layer', events, base],
            ['start date', STATE, { ...base, startDate: early }],
            ['end date', STATE, { ...base, endDate: late }],
            ['missing start date', STATE, { endDate: AFTER }],
            ['missing end date', STATE, { startDate: BEFORE }],
            ['both dates missing', STATE, {}],
        ] as const)('different %s', async (_name, layer, options) => {
            seed(
                { path: '/state/a', updated: BEFORE }, { path: '/state/b', updated: EARLY }, { path: '/state/c', updated: LATE },
                { path: '/events/a', updated: BEFORE }, { path: '/events/b', updated: EARLY }, { path: '/events/c', updated: LATE }
            );
            const fetch = (target: typeof layer, scope: typeof options, size: number, cursor?: string) => backend.listByLayer(target, { ...scope, limit: size, cursor });
            const foreign = await cursorOf(fetch(layer, options, 2));
            const first = await fetch(STATE, base, 1);
            expect(paths(first.items)).toEqual(['/state/c']);
            expect(await fetch(STATE, base, 1, foreign)).toEqual(first);
            expect(await pathsOf(fetch(STATE, base, 1, first.nextCursor))).toEqual(['/state/b']);
        });
    });

    describe('a tag cursor from another scope restarts', () => {
        const base = { startDate: BEFORE, endDate: AFTER };
        const early = '2026-12-01T08:00:00.000Z';
        const late = '2026-12-01T13:00:00.000Z';
        const users = createIndexLayer('users');
        test.each([
            ['tag set', new Set(['two']), STATE, base, 1],
            ['larger tag set', new Set(['match', 'two']), STATE, base, 1],
            ['layer', MATCH, users, base, 1],
            ['missing layer', MATCH, undefined, base, 3],
            ['start date', MATCH, STATE, { ...base, startDate: early }, 1],
            ['end date', MATCH, STATE, { ...base, endDate: late }, 1],
            ['missing start date', MATCH, STATE, { endDate: AFTER }, 1],
            ['missing end date', MATCH, STATE, { startDate: BEFORE }, 1],
        ] as const)('different %s', async (_name, foreignTags, layer, options, limit) => {
            seed(
                { path: '/state/a', tags: ['match', 'two'] }, { path: '/state/b', tags: ['match', 'two'] }, { path: '/state/c', tags: ['match', 'two'] },
                { path: '/users/a', tags: ['match', 'two'] }, { path: '/users/b', tags: ['match', 'two'] }
            );
            const fetch = (scope: ReadonlySet<string>, target: typeof layer, window: typeof options, size: number, cursor?: string) =>
                backend.searchByTags(new Set(scope), target, { ...window, limit: size, cursor });
            const foreign = await cursorOf(fetch(foreignTags, layer, options, limit));
            const first = await fetch(MATCH, STATE, base, 1);
            expect(tagPaths(first.items)).toEqual(['/state/a']);
            expect(await fetch(MATCH, STATE, base, 1, foreign)).toEqual(first);
            expect(await tagPathsOf(fetch(MATCH, STATE, base, 1, first.nextCursor))).toEqual(['/state/b']);
        });

        test('the same tag set continues whatever its order or case', async () => {
            seed(
                { path: '/state/a', tags: ['match', 'two'] }, { path: '/state/b', tags: ['match', 'two'] }, { path: '/state/c', tags: ['match', 'two'] }
            );
            const first = await backend.searchByTags(new Set(['Two', 'MATCH']), undefined, { limit: 1 });
            const next = await backend.searchByTags(new Set(['match', 'two']), undefined, { limit: 1, cursor: first.nextCursor });
            expect(tagPaths(next.items)).toEqual(['/state/b']);
        });
    });

    test('unreadable, old and wrong-shaped cursors restart from the first row', async () => {
        seed({ path: '/state/a', created: BEFORE, updated: BEFORE, tags: ['match'] }, { path: '/state/b', created: LATE, updated: LATE, tags: ['match'] });
        const directory = (cursor?: string) => backend.list('/state', { limit: 1, cursor });
        const layer = (cursor?: string) => backend.listByLayer(STATE, { limit: 1, cursor });
        const tags = (cursor?: string) => backend.searchByTags(MATCH, undefined, { limit: 1, cursor });
        const [directoryPage, layerPage, tagPage] = await Promise.all([directory(), layer(), tags()]);
        expect(paths(directoryPage.items)).toEqual(['/state/a']);
        expect(paths(layerPage.items)).toEqual(['/state/b']);
        expect(tagPaths(tagPage.items)).toEqual(['/state/a']);
        // Every kind of cursor given to another kind of listing.
        expect(await directory(layerPage.nextCursor)).toEqual(directoryPage);
        expect(await directory(tagPage.nextCursor)).toEqual(directoryPage);
        expect(await layer(tagPage.nextCursor)).toEqual(layerPage);
        expect(await layer(directoryPage.nextCursor)).toEqual(layerPage);
        expect(await tags(directoryPage.nextCursor)).toEqual(tagPage);
        expect(await tags(layerPage.nextCursor)).toEqual(tagPage);
        const unreadable = Buffer.concat([Buffer.from('["dir","'), Buffer.from([0xFF]), Buffer.from('",1]')]).toString('base64url');
        const oldFormat = { PK: 'DIR#/state', SK: 'FILE#zz' };
        const standard = Buffer.from(JSON.stringify(oldFormat)).toString('base64');
        expect(standard.endsWith('=')).toBe(true);
        const common = ['plain!', 'eA', '', unreadable, standard, token(null), token(oldFormat), token([]), token('dir'), token(7)];
        const wrongDirectory = [
            ['dir', '/state', LATE], ['dir', '/state', LATE, 1, 'extra'], ['tag', '/state', LATE, 1],
            ['dir', 2, LATE, 1], ['dir', '/state', LATE, '1'], ['dir', '/state', LATE, 0], ['dir', '/state', LATE, -1],
            ['dir', '/state', LATE, 1.5], ['dir', '/state', LATE, null],
        ].map(parts => token(parts));
        const wrongLayer = [
            ['layer', 'state', null, null, LATE], ['layer', 'state', null, null, LATE, 2, 'extra'], ['dir', 'state', null, null, LATE, 2],
            ['layer', 7, null, null, LATE, 2], ['layer', 'state', 7, null, LATE, 2], ['layer', 'state', null, 7, LATE, 2],
            ['layer', 'state', null, null, 7, 2], ['layer', 'state', null, null, LATE, '2'], ['layer', 'state', null, null, LATE, 0],
            ['layer', 'state', null, null, LATE, -1], ['layer', 'state', null, null, LATE, 1.5], ['layer', 'state', null, null, LATE, null],
        ].map(parts => token(parts));
        const wrongTag = [
            ['tag', '["match"]', null, null, null], ['tag', '["match"]', null, null, null, '/state/a', 'extra'], ['dir', '["match"]', null, null, null, '/state/a'],
            ['tag', ['match'], null, null, null, '/state/a'], ['tag', '["match"]', 7, null, null, '/state/a'], ['tag', '["match"]', null, 7, null, '/state/a'],
            ['tag', '["match"]', null, null, 7, '/state/a'],
        ].map(parts => token(parts));
        expect(await Promise.all([...common, ...wrongDirectory].map(cursor => directory(cursor)))).toEqual([...common, ...wrongDirectory].map(() => directoryPage));
        expect(await Promise.all([...common, ...wrongLayer].map(cursor => layer(cursor)))).toEqual([...common, ...wrongLayer].map(() => layerPage));
        expect(await Promise.all([...common, ...wrongTag].map(cursor => tags(cursor)))).toEqual([...common, ...wrongTag].map(() => tagPage));
        // Padded base64 of a valid cursor is not the canonical token either.
        const valid = directoryPage.nextCursor;
        expect(await directory(`${valid}=`)).toEqual(directoryPage);
        // And a well-formed cursor of the right scope does continue.
        expect(await pathsOf(directory(token(['dir', '/state', BEFORE, 1])))).toEqual(['/state/b']);
        expect(await pathsOf(layer(token(['layer', 'state', null, null, LATE, 2])))).toEqual(['/state/a']);
        expect(await tagPathsOf(tags(token(['tag', '["match"]', null, null, null, '/state/a'])))).toEqual(['/state/b']);
    });

    test('a layer cursor survives deletion of its anchor row', async () => {
        seed({ path: '/state/a', updated: BEFORE }, { path: '/state/b', updated: EARLY }, { path: '/state/c', updated: LATE });
        const first = await backend.listByLayer(STATE, { limit: 1 });
        expect(paths(first.items)).toEqual(['/state/c']);
        db.query('DELETE FROM memories WHERE path = $path').run({ path: '/state/c' });
        const next = await backend.listByLayer(STATE, { limit: 5, cursor: first.nextCursor });
        expect(paths(next.items)).toEqual(['/state/b', '/state/a']);
        expect(next.nextCursor).toBeUndefined();
    });

    test('rows inserted between pages appear exactly where the order puts them', async () => {
        seed({ path: '/state/a', tags: ['match'] }, { path: '/state/b', tags: ['match'] }, { path: '/state/c', tags: ['match'] });
        const firstList = await backend.list('/state', { limit: 1 });
        const firstLayer = await backend.listByLayer(STATE, { limit: 1 });
        const firstTags = await backend.searchByTags(MATCH, undefined, { limit: 1 });
        expect(paths(firstList.items)).toEqual(['/state/a']);
        expect(paths(firstLayer.items)).toEqual(['/state/c']);
        expect(tagPaths(firstTags.items)).toEqual(['/state/a']);
        seed(
            // Same timestamp, higher id: after the list anchor, before the layer anchor.
            { path: '/state/d', tags: ['match'] },
            // Newer than every row: last in the list, first in the layer.
            { path: '/state/e', created: LATE, updated: LATE, tags: ['match'] },
            // Older than every row: never in the list, last in the layer.
            { path: '/state/0', created: BEFORE, updated: BEFORE, tags: ['match'] }
        );
        const everything = { limit: 10 };
        expect(await pathsOf(backend.list('/state', { ...everything, cursor: firstList.nextCursor }))).toEqual(['/state/b', '/state/c', '/state/d', '/state/e']);
        expect(await pathsOf(backend.listByLayer(STATE, { ...everything, cursor: firstLayer.nextCursor }))).toEqual(['/state/b', '/state/a', '/state/0']);
        // Path order: '/state/0' sorts before the anchor and is skipped.
        expect(await tagPathsOf(backend.searchByTags(MATCH, undefined, { ...everything, cursor: firstTags.nextCursor }))).toEqual(['/state/b', '/state/c', '/state/d', '/state/e']);
    });

    describe('walks over ties on the sort timestamp visit every row once, in order', () => {
        const rows = [
            { path: '/state/f', created: EARLY, updated: LATE, tags: ['match'] },
            { path: '/state/c', created: EARLY, updated: EARLY, tags: ['match'] },
            { path: '/state/a', created: LATE, updated: LATE, tags: ['match'] },
            { path: '/state/e', created: EARLY, updated: LATE, tags: ['match'] },
            { path: '/state/b', created: BEFORE, updated: EARLY, tags: ['match'] },
            { path: '/state/d', created: EARLY, updated: EARLY, tags: ['match'] },
            { path: '/state/g', created: LATE, updated: BEFORE, tags: ['match'] },
        ];
        const byCreated = ['/state/b', '/state/f', '/state/c', '/state/e', '/state/d', '/state/a', '/state/g'];
        const byUpdated = ['/state/e', '/state/a', '/state/f', '/state/d', '/state/b', '/state/c', '/state/g'];
        const byPath = ['/state/a', '/state/b', '/state/c', '/state/d', '/state/e', '/state/f', '/state/g'];
        test.each([1, 2, 3, 7, 8])('at page size %i', async (size) => {
            seed(...rows);
            const lists = await collect(cursor => backend.list('/state', { limit: size, cursor }), size);
            const layers = await collect(cursor => backend.listByLayer(STATE, { limit: size, cursor }), size);
            const tags = await collect(cursor => backend.searchByTags(MATCH, undefined, { limit: size, cursor }), size);
            expect(paths(lists)).toEqual(byCreated);
            expect(paths(layers)).toEqual(byUpdated);
            expect(tagPaths(tags)).toEqual(byPath);
        });
    });

    test('timestamps outside the representable range are excluded only when a bound is given', async () => {
        seed(
            { path: '/state/old', updated: '1969-12-31T23:59:59.999Z', tags: ['match'] },
            { path: '/state/epoch', updated: '1970-01-01T00:00:00.000Z', tags: ['match'] },
            { path: '/state/last', updated: '9999-12-31T23:59:59.999Z', tags: ['match'] }
        );
        expect(await pathsOf(backend.listByLayer(STATE))).toEqual(['/state/last', '/state/epoch', '/state/old']);
        expect(await pathsOf(backend.listByLayer(STATE, { endDate: LATE }))).toEqual(['/state/epoch']);
        expect(await pathsOf(backend.listByLayer(STATE, { startDate: BEFORE }))).toEqual(['/state/last']);
        expect(await tagPathsOf(backend.searchByTags(MATCH))).toEqual(['/state/epoch', '/state/last', '/state/old']);
        expect(await tagPathsOf(backend.searchByTags(MATCH, STATE, { endDate: LATE }))).toEqual(['/state/epoch']);
        expect(await tagPathsOf(backend.searchByTags(MATCH, STATE, { startDate: BEFORE }))).toEqual(['/state/last']);
    });

    test('directory listings ignore the date bounds and an empty tag request has no page', async () => {
        seed({ path: '/state/a', updated: BEFORE, tags: ['match'] }, { path: '/state/b', updated: AFTER, tags: ['match'] });
        expect(await pathsOf(backend.list('/state', { startDate: EARLY, endDate: LATE }))).toEqual(['/state/a', '/state/b']);
        expect(await backend.searchByTags(new Set(), STATE, { limit: 1 })).toEqual({ items: [] });
        expect(await backend.searchByTags(new Set(), undefined, { limit: 1, cursor: token(['tag', '[]', null, null, null, '']) })).toEqual({ items: [] });
    });

    test('can continue a listing when the last raw row was unreadable', async () => {
        mockLogger.warn.mockClear();
        seed({ path: '/state/broken', created: '!' }, { path: '/state/next' });
        const first = await backend.list('/state', { limit: 1 });
        expect(first.items).toEqual([]);
        expect(typeof first.nextCursor).toBe('string');
        const next = await backend.list('/state', { limit: 1, cursor: first.nextCursor });
        expect(paths(next.items)).toEqual(['/state/next']);
        expect(next.nextCursor).toBeUndefined();
        const warnings = schemaWarnings();
        expect(warnings).toHaveLength(1);
        expect(warnings[0]?.[0]).toMatchObject({ path: '/state/broken' });
        expect(warnings[0]?.[1]).toBe(SCHEMA_WARNING);
    });

    test('layer and time listings skip and warn about a malformed stored memory', async () => {
        mockLogger.warn.mockClear();
        seed({ path: '/state/broken', created: 'not a timestamp' }, { path: '/state/valid' });

        const [layer, range, since] = await Promise.all([
            backend.listByLayer(STATE),
            backend.searchByTimeRange(EARLY, LATE),
            backend.searchSince(EARLY),
        ]);

        expect(layer).toEqual({ items: range });
        expect(since).toEqual(range);
        expect(paths(range)).toEqual(['/state/valid']);
        const warnings = schemaWarnings();
        expect(warnings).toHaveLength(3);
        for(const warning of warnings) {
            expect(warning).toEqual([
                { path: '/state/broken', issues: [expect.objectContaining({ path: ['createdAt'] })] },
                SCHEMA_WARNING,
            ]);
        }
    });

    test('zero limit retains the legacy unlimited query behavior', async () => {
        seed({ path: '/state/a', tags: ['match'] }, { path: '/state/b', tags: ['match'] });
        const directory = await backend.list('/state', { limit: 0 });
        const times = await backend.searchSince(EARLY, undefined, { limit: 0 });
        expect(paths(directory.items)).toEqual(['/state/a', '/state/b']);
        expect(directory.nextCursor).toBeUndefined();
        expect(paths(times)).toEqual(['/state/a', '/state/b']);
    });

    test('keyset cursors remain valid after the anchor rows are deleted, including a non-ASCII path', async () => {
        seed({ path: '/state/z', tags: ['match'] }, { path: '/state/é', tags: ['match'] }, { path: '/state/💮', tags: ['match'] });
        const opts = { limit: 1 };
        const firstList = await backend.list('/state', opts);
        const firstLayer = await backend.listByLayer(STATE, opts);
        const firstTags = await backend.searchByTags(MATCH, undefined, { limit: 2 });
        expect(tagPaths(firstTags.items)).toEqual(['/state/z', '/state/é']);
        db.query('DELETE FROM memories WHERE path IN ($first, $second)').run({ first: '/state/z', second: '/state/é' });
        const nextList = await backend.list('/state', { ...opts, cursor: firstList.nextCursor });
        const nextTags = await backend.searchByTags(MATCH, undefined, { ...opts, cursor: firstTags.nextCursor });
        expect(paths(nextList.items)).toEqual(['/state/💮']);
        expect(tagPaths(nextTags.items)).toEqual(['/state/💮']);
        seed({ path: '/state/older', updated: BEFORE });
        db.query('DELETE FROM memories WHERE path = $path').run({ path: '/state/💮' });
        const nextLayer = await backend.listByLayer(STATE, { ...opts, cursor: firstLayer.nextCursor });
        expect(paths(nextLayer.items)).toEqual(['/state/older']);
    });
});
