import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createMemoryMCPServer } from '../../../src/agent/memory-mcp-server';
import { MemoryToolBackend } from '../../../src/storage/memory-tool/backend';
import type { DirectoryListing, SubdirectorySummary } from '../../../src/storage/memory-tool/types';
import { noKeywordSearch } from '../../helpers/no-keyword-search';
import { createTestDatabase } from '../../helpers/sqlite-test-db';
import { textContent } from '../../setup';

type Handler = (...args: unknown[]) => Promise<CallToolResult>;
interface Field { description?: string, unwrap: () => { safeParse: (value: unknown) => { success: boolean } } }
interface RegisteredTools { _registeredTools: Record<string, { handler: Handler, description: string, inputSchema: { shape: Record<string, Field> } }> }

const LATEST = '2026-12-04T19:02:11.000Z';
const OLDER = '2026-12-03T08:00:00.000Z';
const NEWER_MEMORY = { path: '/events/foo', updatedAt: LATEST };
const OLDER_MEMORY = { path: '/events/bar', updatedAt: OLDER };

describe('memory list tool', () => {
    let listSubdirectories: ReturnType<typeof mock<(dir: string, options?: unknown) => Promise<SubdirectorySummary[]>>>;
    let listMemoriesIn: ReturnType<typeof mock<(dir: string, options?: unknown) => Promise<DirectoryListing>>>;
    let handler: Handler;
    let registered: RegisteredTools['_registeredTools']['list'];

    function build(backend: unknown): void {
        const server = createMemoryMCPServer(backend as MemoryToolBackend, { keywordSearch: noKeywordSearch });
        registered = (server.instance as unknown as RegisteredTools)._registeredTools.list;
        handler = registered.handler;
    }

    async function text(args: Record<string, unknown>): Promise<string> {
        const result = await handler(args);
        expect(result.isError).toBeUndefined();
        return textContent(result.content[0]);
    }

    beforeEach(() => {
        listSubdirectories = mock(async () => []);
        listMemoriesIn = mock(async () => ({ items: [], total: 0 }));
        build({ listSubdirectories, listMemoriesIn });
    });

    describe('browsing a directory', () => {
        test('shows the subdirectories with their counts and latest updates, then the direct memories with their total', async () => {
            listSubdirectories.mockResolvedValue([
                { path: '/events/activity', count: 2602, latestUpdatedAt: LATEST },
                { path: '/events/learning', count: 757, latestUpdatedAt: OLDER },
            ]);
            listMemoriesIn.mockResolvedValue({ items: [NEWER_MEMORY, OLDER_MEMORY], total: 3 });

            expect(await text({ path: '/events' })).toBe([
                'Subdirectories of /events (memories below, latest update):',
                `/events/activity/  2602  ${LATEST}`,
                `/events/learning/  757  ${OLDER}`,
                '',
                'Memories in /events (3 total, newest first):',
                '/events/foo',
                '/events/bar',
            ].join('\n'));
        });

        test('shows only the subdirectory section when no memory is directly in the directory', async () => {
            listSubdirectories.mockResolvedValue([{ path: '/events', count: 5, latestUpdatedAt: LATEST }]);

            expect(await text({})).toBe(`Subdirectories of / (memories below, latest update):\n/events/  5  ${LATEST}`);
        });

        test('shows only the memory section when there are no subdirectories', async () => {
            listMemoriesIn.mockResolvedValue({ items: [{ path: '/state/goals', updatedAt: LATEST }], total: 811 });

            expect(await text({ path: '/state' })).toBe('Memories in /state (811 total, newest first):\n/state/goals');
        });

        test('says the directory is empty when there is nothing to show', async () => {
            expect(await text({ path: '/nowhere' })).toBe('Directory is empty');
        });

        test('treats an empty-string cursor as a later page, not as the first page', async () => {
            expect(await text({ path: '/events', cursor: '' })).toBe('No more memories');
            expect(await text({ path: '/events', cursor: '', recursive: true })).toBe('No more memories');
        });

        test.each([
            ['startDate', ''],
            ['startDate', 'not-a-date'],
            ['endDate', ''],
            ['endDate', 'not-a-date'],
        ])('reports an unparseable %s %j as an error without querying the store', async (field, bound) => {
            const result = await handler({ path: '/events', [field]: bound });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toStartWith('Error listing directory: ');
            expect(listMemoriesIn).not.toHaveBeenCalled();
            expect(listSubdirectories).not.toHaveBeenCalled();
        });

        test('says there are no more memories, not that the directory is empty, when a page after the first has no rows', async () => {
            expect(await text({ path: '/events', cursor: 'next-page' })).toBe('No more memories');
            expect(await text({ path: '/events', cursor: 'next-page', recursive: true })).toBe('No more memories');
            expect(await text({ path: '/events', recursive: true })).toBe('Directory is empty');
        });

        test.each([
            ['no leading slash', 'events'],
            ['an empty segment inside', '/events//2026'],
            ['an empty segment at the start', '//events'],
            ['an empty segment in a relative path', 'a//b/'],
            ['a relative path with slashes inside', 'events/2026'],
        ])('rejects a path with %s as an error that echoes the path', async (_name, given) => {
            const result = await handler({ path: given });

            expect(textContent(result.content[0])).toBe(`Invalid path "${given}": it must be an absolute path starting with / and containing no empty segments (//)`);
            expect(result.isError).toBe(true);
            expect(listMemoriesIn).not.toHaveBeenCalled();
            expect(listSubdirectories).not.toHaveBeenCalled();
        });

        test('browses the root by default and by an empty path', async () => {
            await text({});
            await text({ path: '' });

            expect(listMemoriesIn.mock.calls.map(call => call[0])).toEqual(['/', '/']);
            expect(listSubdirectories.mock.calls.map(call => call[0])).toEqual(['/', '/']);
        });

        test.each([
            ['/events/', '/events'],
            ['/events//', '/events'],
            ['/', '/'],
            ['//', '/'],
            ['/EVENTS', '/EVENTS'],
        ])('strips trailing slashes: %s browses %s', async (given, browsed) => {
            await text({ path: given });

            expect(listMemoriesIn).toHaveBeenCalledWith(browsed, expect.anything());
            expect(listSubdirectories).toHaveBeenCalledWith(browsed, expect.anything());
        });

        test('browses a layer root like any other directory', async () => {
            const listByLayer = mock(async () => ({ items: [] }));
            const list = mock(async () => ({ items: [] }));
            build({ listSubdirectories, listMemoriesIn, listByLayer, list });

            await text({ path: '/identity' });

            expect(listMemoriesIn).toHaveBeenCalledWith('/identity', expect.anything());
            expect(listByLayer).not.toHaveBeenCalled();
            expect(list).not.toHaveBeenCalled();
        });

        test('passes the page and the date window to the memories and only the date window to the subdirectories', async () => {
            await text({ path: '/events', limit: 5, startDate: '2026-12-01T00:00:00.000Z', endDate: '2026-12-02T00:00:00.000Z' });

            expect(listMemoriesIn).toHaveBeenCalledWith('/events', {
                limit: 5, cursor: undefined, startDate: '2026-12-01T00:00:00.000Z', endDate: '2026-12-02T00:00:00.000Z', recursive: undefined,
            });
            expect(listSubdirectories).toHaveBeenCalledWith('/events', { startDate: '2026-12-01T00:00:00.000Z', endDate: '2026-12-02T00:00:00.000Z' });
        });

        test('passes date bounds to the backend in the stored form, whatever precision they were given in', async () => {
            await text({ path: '/events', startDate: '2026-12-01T10:00:00Z', endDate: '2026-12-02T10:00:00.5Z' });
            await text({ path: '/events', recursive: true, startDate: '2026-12-01T10:00:00Z' });

            const window = { startDate: '2026-12-01T10:00:00.000Z', endDate: '2026-12-02T10:00:00.500Z' };
            expect(listMemoriesIn).toHaveBeenNthCalledWith(1, '/events', expect.objectContaining(window));
            expect(listSubdirectories).toHaveBeenCalledWith('/events', window);
            expect(listMemoriesIn).toHaveBeenNthCalledWith(2, '/events', expect.objectContaining({ startDate: window.startDate, endDate: undefined }));
        });

        test('appends the cursor to the memories, and lists the subdirectories on the first page only', async () => {
            listSubdirectories.mockResolvedValue([{ path: '/events/a', count: 1, latestUpdatedAt: LATEST }]);
            listMemoriesIn.mockResolvedValue({ items: [NEWER_MEMORY], total: 2, nextCursor: 'next-page' });

            expect(await text({ path: '/events', limit: 1 })).toBe([
                'Subdirectories of /events (memories below, latest update):',
                `/events/a/  1  ${LATEST}`,
                '',
                'Memories in /events (2 total, newest first):',
                '/events/foo',
                '',
                '---',
                'More results available. Use cursor: next-page',
            ].join('\n'));

            listMemoriesIn.mockResolvedValue({ items: [OLDER_MEMORY], total: 2 });
            listSubdirectories.mockClear();

            expect(await text({ path: '/events', limit: 1, cursor: 'next-page' })).toBe('Memories in /events (2 total, newest first):\n/events/bar');
            expect(listSubdirectories).not.toHaveBeenCalled();
            expect(listMemoriesIn).toHaveBeenLastCalledWith('/events', expect.objectContaining({ cursor: 'next-page', limit: 1 }));
        });
    });

    describe('recursive', () => {
        test('lists every memory below the directory as one path per line, without subdirectories or a total', async () => {
            listMemoriesIn.mockResolvedValue({ items: [NEWER_MEMORY, { path: '/events/a/b/c', updatedAt: OLDER }] });

            expect(await text({ path: '/events/', recursive: true })).toBe('/events/foo\n/events/a/b/c');
            expect(listMemoriesIn).toHaveBeenCalledWith('/events', {
                limit: undefined, cursor: undefined, startDate: undefined, endDate: undefined, recursive: true,
            });
            expect(listSubdirectories).not.toHaveBeenCalled();
        });

        test('appends the cursor, passes the page and dates through, and says when it is empty', async () => {
            listMemoriesIn.mockResolvedValue({ items: [NEWER_MEMORY], nextCursor: 'more' });
            expect(await text({ recursive: true, limit: 1, cursor: 'c', startDate: LATEST })).toBe('/events/foo\n\n---\nMore results available. Use cursor: more');
            expect(listMemoriesIn).toHaveBeenCalledWith('/', { limit: 1, cursor: 'c', startDate: LATEST, endDate: undefined, recursive: true });

            listMemoriesIn.mockResolvedValue({ items: [] });
            expect(await text({ recursive: true })).toBe('Directory is empty');
        });

        test('browses the directory itself when recursive is false', async () => {
            await text({ path: '/events', recursive: false });

            expect(listSubdirectories).toHaveBeenCalledTimes(1);
            expect(listMemoriesIn).toHaveBeenCalledWith('/events', expect.objectContaining({ recursive: false }));
        });
    });

    describe('errors', () => {
        test.each([
            ['an Error from the memories', new Error('Database connection failed'), 'Error listing directory: Database connection failed'],
            ['a string from the memories', 'Network error', 'Error listing directory: Network error'],
            ['a symbol from the memories', Symbol('list failure'), 'Error listing directory: Symbol(list failure)'],
        ])('reports %s as an error result', async (_name, thrown, message) => {
            listMemoriesIn.mockImplementation(async () => {
                throw thrown;
            });

            const result = await handler({ path: '/events' });

            expect(textContent(result.content[0])).toBe(message);
            expect(result.isError).toBe(true);
        });

        test('reports a failure of the subdirectory read as an error result', async () => {
            listSubdirectories.mockRejectedValue(new Error('no index'));

            const result = await handler({ path: '/events' });

            expect(textContent(result.content[0])).toBe('Error listing directory: no index');
            expect(result.isError).toBe(true);
        });
    });

    describe('schema', () => {
        test('describes the tool and its fields', () => {
            expect(registered.description).toBe([
                'Browse the memory tree one directory at a time.',
                'Shows the subdirectories of `path` (default /), each with the number of live memories anywhere below it and the time of the latest update among them, sorted by name (first page only),',
                'then the memories directly in `path`, newest update first, with their total (paged with `limit` and `cursor`).',
                'Set `recursive` to true for one flat list of every memory at any depth below `path`, newest update first, with no subdirectory section.',
                '`startDate` and `endDate` apply in every mode, to the memories and to the subdirectory counts.',
                'A layer root such as /events is browsed like any other directory; use `recursive` to list the whole layer.',
                'Use `view` to read a memory.',
            ].join(' '));
            expect(registered.inputSchema.shape.path.description).toBe('Directory to browse, as an absolute path starting with / (e.g., /, /identity, /events, /users/{userId}). Defaults to root /. A trailing slash is ignored');
            expect(registered.inputSchema.shape.recursive.description).toBe('true: list every memory at any depth below path as one flat list, newest update first, with no subdirectory section. Default false: list the subdirectories and the memories directly in path');
        });

        test('accepts recursive as an optional boolean only', () => {
            const recursive = registered.inputSchema.shape.recursive.unwrap();
            expect(recursive.safeParse(true).success).toBe(true);
            expect(recursive.safeParse(false).success).toBe(true);
            expect(recursive.safeParse('true').success).toBe(false);
        });

        test('keeps the page size a positive integer', () => {
            const limit = registered.inputSchema.shape.limit.unwrap();
            expect(limit.safeParse(10).success).toBe(true);
            expect(limit.safeParse(0).success).toBe(false);
            expect(limit.safeParse(1.5).success).toBe(false);
        });

        test('accepts the date window as ISO8601 datetimes only', () => {
            expect(registered.inputSchema.shape.startDate.unwrap().safeParse('2026-12-01T00:00:00.000Z').success).toBe(true);
            expect(registered.inputSchema.shape.startDate.unwrap().safeParse('not-a-date').success).toBe(false);
            expect(registered.inputSchema.shape.endDate.unwrap().safeParse('not-a-date').success).toBe(false);
        });
    });

    describe('against a real database', () => {
        let db: Database;

        beforeEach(() => {
            db = createTestDatabase();
            build(new MemoryToolBackend(db, { now: () => new Date('2026-12-05T00:00:00.000Z') }));
            db.query(`
                INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at)
                SELECT json_extract(value, '$[0]'), 'body', 'text/plain', 'h', json_extract(value, '$[1]'), json_extract(value, '$[1]')
                FROM json_each($rows)
            `).run({
                rows: JSON.stringify([
                    ['/identity/core', OLDER],
                    ['/events/activity/1', LATEST],
                    ['/events/activity/2', OLDER],
                    ['/events/foo', OLDER],
                    ['/events/bar', LATEST],
                ]),
            });
        });

        afterEach(() => {
            db.close();
        });

        test('browses the root, a directory with both sections, a recursive listing and a second page', async () => {
            expect(await text({})).toBe([
                'Subdirectories of / (memories below, latest update):',
                `/events/  4  ${LATEST}`,
                `/identity/  1  ${OLDER}`,
            ].join('\n'));
            const first = await text({ path: '/events', limit: 1 });
            expect(first).toStartWith([
                'Subdirectories of /events (memories below, latest update):',
                `/events/activity/  2  ${LATEST}`,
                '',
                'Memories in /events (2 total, newest first):',
                '/events/bar',
                '',
                '---',
                'More results available. Use cursor: ',
            ].join('\n'));
            const cursor = first.slice(first.lastIndexOf(' ') + 1);
            expect(await text({ path: '/events', limit: 1, cursor })).toBe('Memories in /events (2 total, newest first):\n/events/foo');
            expect(await text({ path: '/events', recursive: true, startDate: OLDER, endDate: OLDER })).toBe('/events/foo\n/events/activity/2');
        });

        test('compares bounds given without milliseconds as the instants they name', async () => {
            const instant = '2026-12-03T08:00:00Z';
            db.query(`
                INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at)
                VALUES ('/events/half', 'body', 'text/plain', 'h', $at, $at)
            `).run({ at: '2026-12-03T08:00:00.500Z' });

            // The row stored at exactly the start instant is in; the one half a second later is past the end instant.
            expect(await text({ path: '/events', recursive: true, startDate: instant, endDate: '2026-12-03T08:00:01Z' }))
                .toBe('/events/half\n/events/foo\n/events/activity/2');
            expect(await text({ path: '/events', recursive: true, startDate: instant, endDate: instant })).toBe('/events/foo\n/events/activity/2');
            expect(await text({ path: '/events', startDate: instant, endDate: instant })).toBe([
                'Subdirectories of /events (memories below, latest update):',
                `/events/activity/  1  ${OLDER}`,
                '',
                'Memories in /events (1 total, newest first):',
                '/events/foo',
            ].join('\n'));
        });
    });
});
