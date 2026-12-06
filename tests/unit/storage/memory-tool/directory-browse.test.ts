import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { MemoryToolBackend } from '@/storage/memory-tool/backend';
import { createLayerName } from '@/storage/memory-tool/types';

const BEFORE = '2026-12-01T09:00:00.000Z';
const EARLY = '2026-12-01T10:00:00.000Z';
const LATE = '2026-12-01T11:00:00.000Z';
const AFTER = '2026-12-01T12:00:00.000Z';
const NOW = '2026-12-02T10:00:00.000Z';
const NOW_SECONDS = Date.parse(NOW) / 1000;

interface Fixture {
    path:     string
    updated?: string
    expires?: number
}

type Params = Record<string, string | number | boolean | null>;
interface Captured { sql: string, params: Params }

/** The database seen through a proxy that records every statement run with `all`, with its bound parameters. */
function capture(real: Database): { db: Database, statements: Captured[] } {
    const statements: Captured[] = [];
    const db = new Proxy(real, {
        get(target, property) {
            if(property === 'query') {
                return (sql: string) => {
                    const statement = target.query<unknown, Params>(sql);
                    return new Proxy(statement, {
                        get(inner, name) {
                            if(name === 'all' || name === 'get') {
                                return (params: Params) => {
                                    statements.push({ sql, params });
                                    return inner[name](params);
                                };
                            }
                            const value: unknown = Reflect.get(inner, name);
                            return typeof value === 'function' ? value.bind(inner) : value;
                        },
                    });
                };
            }
            const value: unknown = Reflect.get(target, property);
            return typeof value === 'function' ? value.bind(target) : value;
        },
    });
    return { db, statements };
}

function paths(result: { items: readonly { path: string }[] }): string[] {
    return result.items.map(item => item.path);
}

describe('memory directory browsing queries', () => {
    let db: Database;
    let backend: MemoryToolBackend;

    function seed(...rows: Fixture[]): void {
        db.query(`
            INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at, expires_at)
            SELECT json_extract(value, '$.path'), 'body', 'text/plain', 'h', $early,
                   coalesce(json_extract(value, '$.updated'), $early), json_extract(value, '$.expires')
            FROM json_each($rows)
        `).run({ rows: JSON.stringify(rows), early: EARLY });
    }

    beforeEach(() => {
        db = createTestDatabase();
        backend = new MemoryToolBackend(db, { now: () => new Date(NOW) });
    });

    afterEach(() => {
        db.close();
    });

    describe('listSubdirectories', () => {
        beforeEach(() => {
            seed(
                { path: '/root' },
                { path: '/identity/a' },
                { path: '/identity/b', updated: LATE },
                { path: '/events/direct' },
                { path: '/events/activity/1', updated: LATE },
                { path: '/events/activity/2', updated: AFTER },
                { path: '/events/activity/deep/x', expires: NOW_SECONDS + 1 },
                { path: '/events/learning/1', updated: BEFORE, expires: NOW_SECONDS + 1 },
                { path: '/events/expired', updated: AFTER, expires: NOW_SECONDS },
                { path: '/events/gone/1', updated: AFTER, expires: NOW_SECONDS },
                { path: '/events-x/other', updated: AFTER },
                { path: '/events0/other', updated: AFTER },
                { path: '/users/u1/name' },
                { path: '/users/u2/name' }
            );
        });

        test('lists each immediate child by name, counting live memories at any depth below it', async () => {
            expect(await backend.listSubdirectories('/')).toEqual([
                { path: '/events', count: 5, latestUpdatedAt: AFTER },
                { path: '/events-x', count: 1, latestUpdatedAt: AFTER },
                { path: '/events0', count: 1, latestUpdatedAt: AFTER },
                { path: '/identity', count: 2, latestUpdatedAt: LATE },
                { path: '/users', count: 2, latestUpdatedAt: EARLY },
            ]);
            expect(await backend.listSubdirectories('/events')).toEqual([
                { path: '/events/activity', count: 3, latestUpdatedAt: AFTER },
                { path: '/events/learning', count: 1, latestUpdatedAt: BEFORE },
            ]);
            expect(await backend.listSubdirectories('/events/activity')).toEqual([
                { path: '/events/activity/deep', count: 1, latestUpdatedAt: EARLY },
            ]);
        });

        test('takes only the root as ending in a slash: any other trailing slash names no directory', async () => {
            expect(await backend.listSubdirectories('/events/')).toEqual([]);
            expect(await backend.listSubdirectories('/events/activity/')).toEqual([]);
        });

        test('has no subdirectories under a leaf directory, a memory path or a path that does not exist', async () => {
            expect(await backend.listSubdirectories('/identity')).toEqual([]);
            expect(await backend.listSubdirectories('/events/direct')).toEqual([]);
            expect(await backend.listSubdirectories('/nowhere')).toEqual([]);
            expect(await backend.listSubdirectories('/event')).toEqual([]);
        });

        test('counts only memories inside the inclusive date window and drops directories left with none', async () => {
            expect(await backend.listSubdirectories('/events', { startDate: EARLY, endDate: LATE })).toEqual([
                { path: '/events/activity', count: 2, latestUpdatedAt: LATE },
            ]);
            expect(await backend.listSubdirectories('/events', { startDate: AFTER })).toEqual([
                { path: '/events/activity', count: 1, latestUpdatedAt: AFTER },
            ]);
            expect(await backend.listSubdirectories('/events', { endDate: BEFORE })).toEqual([
                { path: '/events/learning', count: 1, latestUpdatedAt: BEFORE },
            ]);
        });

        test('takes names with SQL pattern characters, spaces and astral characters literally', async () => {
            seed(
                { path: '/p/a_b/x' },
                { path: '/p/axb/y' },
                { path: '/p/a%b/z' },
                { path: '/p/a b/q' },
                { path: '/p/\u{1F600}/one' },
                { path: '/p/\u{1F600}/sub/two' }
            );
            expect(await backend.listSubdirectories('/p')).toEqual([
                { path: '/p/a b', count: 1, latestUpdatedAt: EARLY },
                { path: '/p/a%b', count: 1, latestUpdatedAt: EARLY },
                { path: '/p/a_b', count: 1, latestUpdatedAt: EARLY },
                { path: '/p/axb', count: 1, latestUpdatedAt: EARLY },
                { path: '/p/\u{1F600}', count: 2, latestUpdatedAt: EARLY },
            ]);
            expect(await backend.listSubdirectories('/p/\u{1F600}')).toEqual([
                { path: '/p/\u{1F600}/sub', count: 1, latestUpdatedAt: EARLY },
            ]);
            expect(await backend.listSubdirectories('/p/a_b')).toEqual([]);
            expect(await backend.listSubdirectories('/p/a%')).toEqual([]);
        });
    });

    describe('listMemoriesIn', () => {
        beforeEach(() => {
            seed(
                { path: '/events/old', updated: BEFORE, expires: NOW_SECONDS + 1 },
                { path: '/events/tie-a', updated: LATE },
                { path: '/events/tie-b', updated: LATE },
                { path: '/events/newest', updated: AFTER },
                { path: '/events/expired', updated: AFTER, expires: NOW_SECONDS },
                { path: '/events/activity/1', updated: AFTER },
                { path: '/events/activity/deep/x', updated: LATE, expires: NOW_SECONDS + 1 },
                { path: '/events-x/other', updated: AFTER },
                { path: '/events0', updated: AFTER },
                { path: '/events0/other', updated: AFTER },
                { path: '/top-a', updated: EARLY },
                { path: '/top-b', updated: LATE }
            );
        });

        test('lists the memories directly in a directory newest updated first, newest id first among ties, with their total', async () => {
            const result = await backend.listMemoriesIn('/events');
            expect(result.items).toEqual([
                { path: '/events/newest', updatedAt: AFTER },
                { path: '/events/tie-b', updatedAt: LATE },
                { path: '/events/tie-a', updatedAt: LATE },
                { path: '/events/old', updatedAt: BEFORE },
            ]);
            expect(result.total).toBe(4);
            expect(result.nextCursor).toBeUndefined();
            expect(paths(await backend.listMemoriesIn('/'))).toEqual(['/events0', '/top-b', '/top-a']);
            expect(await backend.listMemoriesIn('/events/activity/deep')).toEqual({ items: [{ path: '/events/activity/deep/x', updatedAt: LATE }], total: 1 });
        });

        test('is empty, with a zero total, for a path that is no directory or only a memory', async () => {
            expect(await backend.listMemoriesIn('/nowhere')).toEqual({ items: [], total: 0 });
            expect(await backend.listMemoriesIn('/events/old')).toEqual({ items: [], total: 0 });
        });

        test('applies the inclusive date window to the page and to the total', async () => {
            const window = await backend.listMemoriesIn('/events', { startDate: LATE, endDate: LATE });
            expect(paths(window)).toEqual(['/events/tie-b', '/events/tie-a']);
            expect(window.total).toBe(2);
            const fromAfter = await backend.listMemoriesIn('/events', { startDate: AFTER });
            const untilBefore = await backend.listMemoriesIn('/events', { endDate: BEFORE });
            expect(fromAfter.total).toBe(1);
            expect(untilBefore.total).toBe(1);
        });

        test('pages with a cursor and reports the same total on every page', async () => {
            const first = await backend.listMemoriesIn('/events', { limit: 3 });
            expect(paths(first)).toEqual(['/events/newest', '/events/tie-b', '/events/tie-a']);
            expect(first.total).toBe(4);
            expect(typeof first.nextCursor).toBe('string');
            const second = await backend.listMemoriesIn('/events', { limit: 3, cursor: first.nextCursor });
            expect(second).toEqual({ items: [{ path: '/events/old', updatedAt: BEFORE }], total: 4 });
            const exact = await backend.listMemoriesIn('/events', { limit: 4 });
            expect(exact.items).toHaveLength(4);
            expect(exact.nextCursor).toBeUndefined();
        });

        test('lists every memory at or below a directory, at any depth, newest updated first', async () => {
            const result = await backend.listMemoriesIn('/events', { recursive: true });
            expect(result.items).toEqual([
                { path: '/events/activity/1', updatedAt: AFTER },
                { path: '/events/newest', updatedAt: AFTER },
                { path: '/events/activity/deep/x', updatedAt: LATE },
                { path: '/events/tie-b', updatedAt: LATE },
                { path: '/events/tie-a', updatedAt: LATE },
                { path: '/events/old', updatedAt: BEFORE },
            ]);
            expect(result.total).toBeUndefined();
            // The path '/events0' sorts right where the range ends: its upper bound is exclusive.
            expect(paths(result)).not.toContain('/events0');
            expect(paths(result)).not.toContain('/events0/other');
            expect(paths(await backend.listMemoriesIn('/events/activity', { recursive: true }))).toEqual(['/events/activity/1', '/events/activity/deep/x']);
            expect(paths(await backend.listMemoriesIn('/events/old', { recursive: true }))).toEqual([]);
            expect(paths(await backend.listMemoriesIn('/events/act', { recursive: true }))).toEqual([]);
        });

        test('lists the whole store, root memories included, for the root directory', async () => {
            const result = await backend.listMemoriesIn('/', { recursive: true });
            expect(result.items).toHaveLength(11);
            expect(paths(result)).toContain('/top-a');
            expect(paths(result)).toContain('/events0');
            expect(paths(result)).toContain('/events-x/other');
            expect(paths(result)).toContain('/events0/other');
        });

        test('a recursive listing takes only the root as ending in a slash: any other trailing slash names no directory', async () => {
            expect(paths(await backend.listMemoriesIn('/events/', { recursive: true }))).toEqual([]);
        });

        test('pages and date-filters a recursive listing', async () => {
            const bounds = { recursive: true, startDate: LATE, endDate: AFTER };
            const first = await backend.listMemoriesIn('/events', { ...bounds, limit: 2 });
            expect(paths(first)).toEqual(['/events/activity/1', '/events/newest']);
            const second = await backend.listMemoriesIn('/events', { ...bounds, limit: 2, cursor: first.nextCursor });
            expect(paths(second)).toEqual(['/events/activity/deep/x', '/events/tie-b']);
            const third = await backend.listMemoriesIn('/events', { ...bounds, limit: 2, cursor: second.nextCursor });
            expect(paths(third)).toEqual(['/events/tie-a']);
            expect(third.nextCursor).toBeUndefined();
        });

        test('takes pattern characters in the path literally', async () => {
            seed({ path: '/p/a_b/x' }, { path: '/p/axb/y' }, { path: '/p/a%b/z' }, { path: '/p/a_b/deep/w' });
            expect(paths(await backend.listMemoriesIn('/p/a_b'))).toEqual(['/p/a_b/x']);
            expect(paths(await backend.listMemoriesIn('/p/a%b'))).toEqual(['/p/a%b/z']);
            expect(paths(await backend.listMemoriesIn('/p/a_b', { recursive: true }))).toEqual(['/p/a_b/deep/w', '/p/a_b/x']);
            expect(paths(await backend.listMemoriesIn('/p/a%', { recursive: true }))).toEqual([]);
        });

        test('a cursor carries its directory, mode and date window, then the sort key of its last row', async () => {
            const decode = (cursor: string | undefined): unknown => JSON.parse(Buffer.from(cursor ?? '', 'base64url').toString());
            const direct = await backend.listMemoriesIn('/events', { limit: 1, startDate: BEFORE, endDate: AFTER });
            const below = await backend.listMemoriesIn('/events', { limit: 1, recursive: true });
            const newestId = (db.query<{ id: number }, { path: string }>('SELECT id FROM memories WHERE path = $path').get({ path: '/events/newest' })!).id;
            const activityId = (db.query<{ id: number }, { path: string }>('SELECT id FROM memories WHERE path = $path').get({ path: '/events/activity/1' })!).id;

            expect(decode(direct.nextCursor)).toEqual(['in', '/events', 'direct', BEFORE, AFTER, AFTER, newestId]);
            expect(decode(below.nextCursor)).toEqual(['in', '/events', 'below', null, null, AFTER, activityId]);
        });

        describe('a cursor from another listing starts over', () => {
            // Each foreign page ends after a row that sorts before /events/newest, so a cursor wrongly accepted would skip it.
            test.each([
                ['another directory', '/', {}, 1],
                ['a recursive listing', '/events', { recursive: true }, 3],
                ['another start date', '/events', { startDate: BEFORE }, 1],
                ['another end date', '/events', { endDate: AFTER }, 1],
            ])('rejects a cursor from %s', async (_name, path, other, limit) => {
                const foreign = await backend.listMemoriesIn(path, { ...other, limit });
                expect(foreign.nextCursor).toBeString();
                const restarted = await backend.listMemoriesIn('/events', { limit: 1, cursor: foreign.nextCursor });
                expect(paths(restarted)).toEqual(['/events/newest']);
            });

            test('rejects a cursor from the direct listing in a recursive one, and a layer listing cursor in either', async () => {
                const direct = await backend.listMemoriesIn('/events', { limit: 1 });
                const recursive = await backend.listMemoriesIn('/events', { recursive: true, limit: 1, cursor: direct.nextCursor });
                expect(paths(recursive)).toEqual(['/events/activity/1']);
                const layer = await backend.listByLayer(createLayerName('events'), { limit: 3 });
                expect(paths(await backend.listMemoriesIn('/events', { limit: 1, cursor: layer.nextCursor }))).toEqual(['/events/newest']);
            });

            test('accepts its own cursor after the anchor row is gone', async () => {
                const first = await backend.listMemoriesIn('/events', { limit: 1 });
                db.query('DELETE FROM memories WHERE path = $path').run({ path: '/events/newest' });
                expect(paths(await backend.listMemoriesIn('/events', { limit: 1, cursor: first.nextCursor }))).toEqual(['/events/tie-b']);
            });
        });
    });

    describe('query plans', () => {
        function plans(statements: readonly Captured[]): string[] {
            return statements.flatMap(({ sql, params }) =>
                db.query<{ detail: string }, Params>(`EXPLAIN QUERY PLAN ${sql}`).all(params).map(row => row.detail));
        }

        beforeEach(() => {
            seed(
                { path: '/state/a' },
                { path: '/events/activity/1' },
                { path: '/events/learning/1' },
                { path: '/users/u1/name' }
            );
        });

        test('the subdirectory and direct listings search by the directory index and never scan the table', async () => {
            const { db: observed, statements } = capture(db);
            const observedBackend = new MemoryToolBackend(observed, { now: () => new Date(NOW) });
            await observedBackend.listSubdirectories('/events', { startDate: BEFORE });
            await observedBackend.listMemoriesIn('/events/activity', { limit: 5 });
            expect(statements).toHaveLength(3);
            const details = plans(statements);
            expect(details.filter(detail => detail.startsWith('SEARCH memories USING INDEX memories_dir'))).toHaveLength(3);
            expect(details.filter(detail => detail.startsWith('SCAN memories'))).toEqual([]);
        });

        test('a recursive listing searches a range of the path index and never scans the table', async () => {
            const { db: observed, statements } = capture(db);
            const observedBackend = new MemoryToolBackend(observed, { now: () => new Date(NOW) });
            await observedBackend.listMemoriesIn('/events', { recursive: true, limit: 5 });
            expect(statements).toHaveLength(1);
            const details = plans(statements);
            expect(details.filter(detail => detail.startsWith('SEARCH memories USING INDEX sqlite_autoindex_memories_1 (path>? AND path<?)'))).toHaveLength(1);
            expect(details.filter(detail => detail.startsWith('SCAN memories'))).toEqual([]);
        });
    });
});
