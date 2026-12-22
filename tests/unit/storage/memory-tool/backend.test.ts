import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { mockLogger } from '../../../setup';
import { ItemNotFoundError, ValidationError } from '@/errors';
import { createEpochSeconds, type EpochSeconds } from '@/storage/expiry';
import {
    MEMORY_ROW_COLUMNS,
    NOT_EXPIRED_SQL,
    MemoryToolBackend,
    epochSecondsOf,
    memoriesFromRows,
    type DeleteMemoryVector,
    type MemoryRow,
    type MemoryToolBackendDeps
} from '@/storage/memory-tool/backend';
import { createMemoryPath, type ContentType, type MemoryPath } from '@/storage/memory-tool/types';
import { contentHash } from '@/storage/sqlite/content-hash';

const T0 = '2026-12-02T10:00:00.000Z';
const T1 = '2026-12-02T11:00:00.000Z';
const T2 = '2026-12-02T12:00:00.000Z';
const T0_SECONDS = Date.parse(T0) / 1000;
const TEXT: ContentType = 'text/plain';
const MARKDOWN: ContentType = 'text/markdown';

const STATE = createMemoryPath('/state/focus');
const IDENTITY = createMemoryPath('/identity/values');
const EVENTS = createMemoryPath('/events/2026/day');

interface RawRow {
    id:               number
    path:             string
    dir:              string
    namespace:        string
    content:          string
    content_type:     string
    content_hash:     string
    metadata:         string
    access_count:     number
    last_accessed_at: string | null
    created_at:       string
    updated_at:       string
    expires_at:       number | null
}

function seconds(value: number): EpochSeconds {
    return createEpochSeconds(value);
}

describe('MemoryToolBackend', () => {
    let db: Database;
    let clock: Date;
    let backend: MemoryToolBackend;
    let onIdentityWrite: ReturnType<typeof mock<() => void>>;
    let wakeEmbeddingWorker: ReturnType<typeof mock<() => void>>;
    let deleteMemoryVector: ReturnType<typeof mock<DeleteMemoryVector>>;

    function build(deps: MemoryToolBackendDeps = {}): MemoryToolBackend {
        return new MemoryToolBackend(db, {
            now: () => clock,
            onIdentityWrite,
            wakeEmbeddingWorker,
            deleteMemoryVector,
            ...deps,
        });
    }

    function raw(path: string): RawRow | null {
        return db.query<RawRow, [string]>('SELECT * FROM memories WHERE path = ?').get(path);
    }

    function tagRows(path: string): string[] {
        return db.query<{ tag: string }, [string]>('SELECT tag FROM memory_tags WHERE memory_id = (SELECT id FROM memories WHERE path = ?) ORDER BY tag')
            .all(path).map(row => row.tag);
    }

    function count(table: string): number {
        return (db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    }

    function insertRaw(path: string, columns: { contentType?: string, metadata?: string, accessCount?: number, lastAccessedAt?: string | null, expiresAt?: number | null } = {}): number {
        return Number(db.run(
            'INSERT INTO memories (path, content, content_type, content_hash, metadata, access_count, last_accessed_at, created_at, updated_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [path, 'raw content', columns.contentType ?? TEXT, 'h', columns.metadata ?? '{}', columns.accessCount ?? 0, columns.lastAccessedAt ?? null, T0, T0, columns.expiresAt ?? null]
        ).lastInsertRowid);
    }

    function failTagInserts(): void {
        db.run("CREATE TRIGGER fail_tags BEFORE INSERT ON memory_tags BEGIN SELECT RAISE(ABORT, 'tag insert refused'); END");
    }

    function failMemoryUpdatesAt(path: string): void {
        db.run(`CREATE TRIGGER fail_update BEFORE UPDATE ON memories WHEN NEW.path = '${path}' BEGIN SELECT RAISE(ABORT, 'memory update refused'); END`);
    }

    function failMemoryDeletes(): void {
        db.run("CREATE TRIGGER fail_delete BEFORE DELETE ON memories BEGIN SELECT RAISE(ABORT, 'memory delete refused'); END");
    }

    interface AfterCommitObservation {
        inTransaction: boolean
        content:       string | undefined
        tags:          string[]
    }

    /**
     * Makes `callback` record what it sees. Production catches a throwing wake callback, so an assertion
     * inside one would be swallowed; the caller asserts on the returned observations after the awaited call.
     */
    function observeAfterCommit(callback: ReturnType<typeof mock<() => void>>, path: string): AfterCommitObservation[] {
        const observed: AfterCommitObservation[] = [];
        callback.mockImplementation(() => {
            observed.push({ inTransaction: db.inTransaction, content: raw(path)?.content, tags: tagRows(path) });
        });
        return observed;
    }

    /**
     * A clock that returns `at` and records whether a transaction was open on each read, so a test can
     * assert the writer samples time only after it holds the write lock.
     */
    function clockSeenInTransaction(at: string): { now: () => Date, seen: boolean[] } {
        const seen: boolean[] = [];
        return {
            now: () => {
                seen.push(db.inTransaction);
                return new Date(at);
            },
            seen,
        };
    }

    beforeEach(() => {
        db = createTestDatabase();
        clock = new Date(T0);
        onIdentityWrite = mock(() => undefined);
        wakeEmbeddingWorker = mock(() => undefined);
        deleteMemoryVector = mock((_db: Database, _id: number) => undefined);
        backend = build();
        mockLogger.warn.mockClear();
        mockLogger.debug.mockClear();
    });

    afterEach(() => {
        mockLogger.warn.mockClear();
        mockLogger.debug.mockClear();
        db.close();
    });

    test('can update content and tags on an existing path with a control character', async () => {
        const path = createMemoryPath('/state/first\tsecond');
        insertRaw(path);

        const updated = await backend.update(path, { content: 'new content' });
        expect(updated.path).toBe(path);
        const tags = await backend.updateTags(path, { addTags: ['legacy'] });
        expect(tags?.after).toEqual(new Set(['legacy']));
        const saved = await backend.get(path);
        expect(saved?.content).toBe('new content');
        expect(saved?.tags).toEqual(new Set(['legacy']));
    });

    describe('create', () => {
        test.each([0x01, 0x09, 0x0A, 0x1F, 0x7F, 0x80, 0x9F, 0x20_28, 0x20_29])('refuses a path containing code point %i without writing', async (codePoint) => {
            const path = createMemoryPath(`/state/a${String.fromCodePoint(codePoint)}b`);

            await expect(backend.create({ path, content: 'hello', contentType: TEXT }))
                .rejects.toHaveProperty('context', {
                    issues: [{ path: ['path'], message: 'Path cannot contain control characters or Unicode line or paragraph separators' }],
                });
            expect(raw(path)).toBeNull();
            expect(wakeEmbeddingWorker).not.toHaveBeenCalled();
        });

        test('allows printable neighbors of the forbidden code points', async () => {
            const path = createMemoryPath('/state/a \u007E\u00A0\u2027\u202Ab');

            const item = await backend.create({ path, content: 'hello', contentType: TEXT });
            expect(item.path).toBe(path);
        });

        test('can still read, list and delete an existing path with a newline', async () => {
            const path = createMemoryPath('/state/first\nsecond');
            insertRaw(path);

            const memory = await backend.get(path);
            expect(memory?.content).toBe('raw content');
            const listing = await backend.list('/state');
            expect(listing.items.map(item => item.path)).toEqual([path]);
            const deleted = await backend.delete(path);
            expect(deleted?.path).toBe(path);
            expect(raw(path)).toBeNull();
        });

        test('writes every column and returns the domain item without tags or access stats', async () => {
            const item = await backend.create({ path: STATE, content: 'hello', contentType: TEXT });

            expect(item).toStrictEqual({
                path: STATE, content: 'hello', contentType: TEXT, metadata: {}, createdAt: T0, updatedAt: T0, contentPreview: 'hello',
            });
            expect(raw(STATE)).toEqual({
                id:               1,
                path:             STATE,
                dir:              '/state',
                namespace:        'state',
                content:          'hello',
                content_type:     TEXT,
                content_hash:     contentHash(STATE, 'hello'),
                metadata:         '{}',
                access_count:     0,
                last_accessed_at: null,
                created_at:       T0,
                updated_at:       T0,
                expires_at:       null,
            });
            expect(count('memory_tags')).toBe(0);
        });

        test('stores tags lower-case and de-duplicated, the expiry, and metadata as a JSON object', async () => {
            const metadata = { a: 1, nested: { b: [1, 'two'] } };
            const item = await backend.create({
                path: EVENTS, content: 'x', contentType: MARKDOWN, metadata, tags: new Set(['Work', 'Urgent', 'urgent']), ttl: seconds(T0_SECONDS + 60),
            });

            expect(item.tags).toEqual(new Set(['work', 'urgent']));
            expect(item.metadata).toStrictEqual(metadata);
            expect(tagRows(EVENTS)).toEqual(['urgent', 'work']);
            expect(raw(EVENTS)).toMatchObject({ metadata: '{"a":1,"nested":{"b":[1,"two"]}}', expires_at: T0_SECONDS + 60, content_type: MARKDOWN });
            expect(await backend.get(EVENTS)).toStrictEqual(item);
        });

        test('stores an expiry of zero as zero, not as no expiry', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT, ttl: seconds(0) });

            expect(raw(STATE)?.expires_at).toBe(0);
        });

        test('reports every validation issue, not just the later ones, in the error context', async () => {
            const error: unknown = await backend.create({ path: STATE, content: '', contentType: 'image/png' as ContentType }).catch((error_: unknown) => error_);

            expect(error).toBeInstanceOf(ValidationError);
            expect((error as ValidationError).context.issues.map(issue => (issue as { path: unknown[] }).path)).toEqual([['content'], ['contentType']]);
        });

        test('ignores the two access keys in caller-supplied metadata', async () => {
            const item = await backend.create({
                path: STATE, content: 'x', contentType: TEXT, metadata: { accessCount: 7, lastAccessed: T1, keep: true },
            });

            expect(item.metadata).toStrictEqual({ keep: true });
            expect(raw(STATE)).toMatchObject({ metadata: '{"keep":true}', access_count: 0, last_accessed_at: null });
        });

        test('returns the metadata as stored, equal to what get returns, and leaves the caller object alone', async () => {
            const stamp = new Date(T1);
            const list = [1, undefined, 3];
            const metadata = { gone: undefined, list, nested: { when: stamp, unset: undefined }, accessCount: 5 };

            const item = await backend.create({ path: STATE, content: 'x', contentType: TEXT, metadata });

            expect(item.metadata).toStrictEqual({ list: [1, null, 3], nested: { when: T1 } });
            expect(await backend.get(STATE)).toStrictEqual(item);
            expect(Object.keys(metadata)).toEqual(['gone', 'list', 'nested', 'accessCount']);
            expect(metadata.list).toBe(list);
            expect(list).toEqual([1, undefined, 3]);
            expect(metadata.nested.when).toBe(stamp);
            expect(metadata.accessCount).toBe(5);
        });

        test('previews the first 100 characters of the content', async () => {
            const content = `${'a'.repeat(100)}b`;
            const item = await backend.create({ path: STATE, content, contentType: TEXT });

            expect(item.contentPreview).toBe('a'.repeat(100));
        });

        test('rejects false metadata instead of storing it as omitted', async () => {
            const metadata = false as unknown as Record<string, unknown>;
            await expect(backend.create({ path: STATE, content: 'x', contentType: TEXT, metadata })).rejects.toBeInstanceOf(ValidationError);
            expect(count('memories')).toBe(0);
        });

        test('an empty tag set stores no tags', async () => {
            const item = await backend.create({ path: STATE, content: 'x', contentType: TEXT, tags: new Set() });

            expect('tags' in item).toBe(false);
            expect(count('memory_tags')).toBe(0);
        });

        test.each([
            ['empty content', { path: STATE, content: '', contentType: TEXT }],
            ['an unknown content type', { path: STATE, content: 'x', contentType: 'image/png' as ContentType }],
            ['an invalid path', { path: '/state/' as MemoryPath, content: 'x', contentType: TEXT }],
        ])('rejects %s with ValidationError and writes nothing', async (_label, input) => {
            await expect(backend.create(input)).rejects.toThrow(ValidationError);

            expect(count('memories')).toBe(0);
            expect(wakeEmbeddingWorker).not.toHaveBeenCalled();
        });

        test('over an existing path replaces every writable column and the tags, resets the counters and keeps the id', async () => {
            await backend.create({ path: STATE, content: 'old', contentType: TEXT, metadata: { old: 1 }, tags: new Set(['old', 'shared']), ttl: seconds(T0_SECONDS + 999) });
            await backend.recordMemoryAccess([STATE], new Date(T0));
            clock = new Date(T1);

            const item = await backend.create({ path: STATE, content: 'new', contentType: MARKDOWN, metadata: { fresh: 2 }, tags: new Set(['Shared', 'new']) });

            expect(item).toStrictEqual({
                path: STATE, content: 'new', contentType: MARKDOWN, metadata: { fresh: 2 }, createdAt: T1, updatedAt: T1, contentPreview: 'new', tags: new Set(['shared', 'new']),
            });
            expect(raw(STATE)).toMatchObject({
                id:               1, content:          'new', content_type:     MARKDOWN, content_hash:     contentHash(STATE, 'new'), metadata:         '{"fresh":2}',
                access_count:     0, last_accessed_at: null, created_at:       T1, updated_at:       T1, expires_at:       null,
            });
            expect(tagRows(STATE)).toEqual(['new', 'shared']);
            expect(count('memories')).toBe(1);
        });

        test('overwrites an expired row that is not yet pruned', async () => {
            insertRaw(STATE, { expiresAt: T0_SECONDS });
            db.run("INSERT INTO memory_tags (tag, memory_id) VALUES ('stale', 1)");

            const item = await backend.create({ path: STATE, content: 'alive', contentType: TEXT });

            expect(await backend.get(STATE)).toStrictEqual(item);
            expect(tagRows(STATE)).toEqual([]);
            expect(raw(STATE)?.expires_at).toBeNull();
        });

        test('a failing tag write rolls the whole create back and runs no after-commit effect', async () => {
            failTagInserts();

            await expect(backend.create({ path: IDENTITY, content: 'x', contentType: TEXT, tags: new Set(['t']) })).rejects.toThrow('tag insert refused');

            expect(count('memories')).toBe(0);
            expect(wakeEmbeddingWorker).not.toHaveBeenCalled();
            expect(onIdentityWrite).not.toHaveBeenCalled();
        });

        test('uses the real clock when none is injected', async () => {
            const plain = new MemoryToolBackend(db);
            const before = Date.now();
            const item = await plain.create({ path: STATE, content: 'x', contentType: TEXT });

            expect(Date.parse(item.createdAt)).toBeGreaterThanOrEqual(before);
            expect(Date.parse(item.createdAt)).toBeLessThanOrEqual(Date.now());
        });
    });

    describe('get', () => {
        test('returns undefined for an absent path', async () => {
            expect(await backend.get(STATE)).toBeUndefined();
        });

        test('an expired row reads as absent exactly at its expiry second', async () => {
            insertRaw(STATE, { expiresAt: T0_SECONDS });
            insertRaw(EVENTS, { expiresAt: T0_SECONDS + 1 });

            expect(await backend.get(STATE)).toBeUndefined();
            const live = await backend.get(EVENTS);
            expect(live?.content).toBe('raw content');
        });

        test('compares expiry against the current time floored to whole seconds', async () => {
            insertRaw(STATE, { expiresAt: T0_SECONDS + 1 });
            clock = new Date(T0_SECONDS * 1000 + 999);

            expect(await backend.get(STATE)).toBeDefined();
        });

        test('a never-accessed memory reads back without accessCount or lastAccessed', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT, metadata: { a: 1 } });

            const item = await backend.get(STATE);
            expect(item?.metadata).toStrictEqual({ a: 1 });
        });

        test('adds accessCount alone when the count is set but no access time is', async () => {
            insertRaw(STATE, { accessCount: 3 });
            insertRaw(EVENTS, { accessCount: 1, metadata: '{"keep":true}' });

            const item = await backend.get(STATE);
            expect(item?.metadata).toStrictEqual({ accessCount: 3 });
            const counted = await backend.get(EVENTS);
            expect(counted?.metadata).toStrictEqual({ keep: true, accessCount: 1 });
        });

        test('adds both access keys when an access time is set, even with a zero count', async () => {
            insertRaw(STATE, { lastAccessedAt: T1 });

            const item = await backend.get(STATE);
            expect(item?.metadata).toStrictEqual({ accessCount: 0, lastAccessed: T1 });
        });

        test('reads tags from the tag rows in tag order', async () => {
            insertRaw(STATE);
            db.run("INSERT INTO memory_tags (tag, memory_id) VALUES ('zeta', 1), ('alpha', 1)");

            const item = await backend.get(STATE);
            expect([...item?.tags ?? []]).toEqual(['alpha', 'zeta']);
        });

        test('returns the stored tag text as it is, without changing its case', async () => {
            insertRaw(STATE);
            db.run("INSERT INTO memory_tags (tag, memory_id) VALUES ('Mixed', 1)");

            const item = await backend.get(STATE);
            expect([...item?.tags ?? []]).toEqual(['Mixed']);
        });

        test('a row that fails schema validation reads as absent and is logged', async () => {
            insertRaw(STATE, { contentType: 'image/png' });

            expect(await backend.get(STATE)).toBeUndefined();
            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
            expect(mockLogger.warn.mock.calls[0]?.[0]).toMatchObject({ path: STATE });
            expect(mockLogger.warn.mock.calls[0]?.[1]).toBe('MemoryToolBackend: stored row failed schema validation, skipping');
        });

        test('a row whose metadata is not JSON reads as absent and is logged', async () => {
            db.run('PRAGMA ignore_check_constraints = ON');
            insertRaw(STATE, { metadata: 'not json' });

            expect(await backend.get(STATE)).toBeUndefined();
            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        });
    });

    describe('update', () => {
        test('throws ItemNotFoundError for an absent path', async () => {
            await expect(backend.update(STATE, { content: 'x' })).rejects.toThrow(new ItemNotFoundError(STATE));
        });

        test('throws ItemNotFoundError for an expired row and leaves it unchanged', async () => {
            insertRaw(STATE, { expiresAt: T0_SECONDS });

            await expect(backend.update(STATE, { content: 'x' })).rejects.toThrow(ItemNotFoundError);
            expect(raw(STATE)?.content).toBe('raw content');
        });

        test('a content update rewrites content, hash and updatedAt and keeps everything else', async () => {
            await backend.create({ path: STATE, content: 'old', contentType: MARKDOWN, metadata: { m: 1 }, tags: new Set(['keep']), ttl: seconds(T0_SECONDS + 86_400) });
            await backend.recordMemoryAccess([STATE], new Date(T1));
            clock = new Date(T2);

            const item = await backend.update(STATE, { content: 'new' });

            expect(item).toStrictEqual({
                path:           STATE, content:        'new', contentType:    MARKDOWN, metadata:       { m: 1, accessCount: 1, lastAccessed: T1 },
                createdAt:      T0, updatedAt:      T2, contentPreview: 'new', tags:           new Set(['keep']),
            });
            expect(raw(STATE)).toMatchObject({
                content:          'new', content_type:     MARKDOWN, content_hash:     contentHash(STATE, 'new'), metadata:         '{"m":1}',
                access_count:     1, last_accessed_at: T1, created_at:       T0, updated_at:       T2, expires_at:       T0_SECONDS + 86_400,
            });
            expect(tagRows(STATE)).toEqual(['keep']);
            expect(await backend.get(STATE)).toStrictEqual(item);
        });

        test('preserveUpdatedAt keeps the stored updatedAt', async () => {
            await backend.create({ path: STATE, content: 'old', contentType: TEXT });
            clock = new Date(T1);

            const item = await backend.update(STATE, { content: 'new', preserveUpdatedAt: true });

            expect(item.updatedAt).toBe(T0);
            expect(raw(STATE)?.updated_at).toBe(T0);
        });

        test('a given expiry replaces the stored one, zero included', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT, ttl: seconds(T0_SECONDS + 500) });

            await backend.update(STATE, { ttl: seconds(T0_SECONDS + 900) });
            expect(raw(STATE)?.expires_at).toBe(T0_SECONDS + 900);

            await backend.update(STATE, { ttl: seconds(0) });
            expect(raw(STATE)?.expires_at).toBe(0);
        });

        test('a memory without an expiry keeps none', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT });

            await backend.update(STATE, { content: 'y' });

            expect(raw(STATE)?.expires_at).toBeNull();
        });

        test('given tags replace the tag rows, lower-cased', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT, tags: new Set(['a', 'b']) });

            const item = await backend.update(STATE, { tags: new Set(['B', 'C']) });

            expect(item.tags).toEqual(new Set(['b', 'c']));
            expect(tagRows(STATE)).toEqual(['b', 'c']);
        });

        test('an empty tag set clears the tags', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT, tags: new Set(['a']) });

            const item = await backend.update(STATE, { tags: new Set() });

            expect('tags' in item).toBe(false);
            expect(tagRows(STATE)).toEqual([]);
            expect('tags' in (await backend.get(STATE) ?? {})).toBe(false);
        });

        test('new metadata replaces the stored metadata, keeps the counters and ignores the access keys', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT, metadata: { old: true } });
            await backend.recordMemoryAccess([STATE, STATE], new Date(T1));

            const item = await backend.update(STATE, { metadata: { fresh: 1, accessCount: 99, lastAccessed: T0 } });

            expect(item.metadata).toStrictEqual({ fresh: 1, accessCount: 2, lastAccessed: T1 });
            expect(raw(STATE)).toMatchObject({ metadata: '{"fresh":1}', access_count: 2, last_accessed_at: T1 });
        });

        test('returns the metadata as stored, equal to what get returns, and leaves the caller object alone', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT });
            await backend.recordMemoryAccess([STATE], new Date(T1));
            const stamp = new Date(T2);
            const list = [undefined, 2];
            const metadata = { gone: undefined, list, nested: { when: stamp }, lastAccessed: 'ignored' };

            const item = await backend.update(STATE, { metadata });

            expect(item.metadata).toStrictEqual({ list: [null, 2], nested: { when: T2 }, accessCount: 1, lastAccessed: T1 });
            expect(await backend.get(STATE)).toStrictEqual(item);
            expect(Object.keys(metadata)).toEqual(['gone', 'list', 'nested', 'lastAccessed']);
            expect(list).toEqual([undefined, 2]);
            expect(metadata.nested.when).toBe(stamp);
            expect(metadata.lastAccessed).toBe('ignored');
        });

        test.each([
            ['empty content', { content: '' }],
            ['non-object metadata', { metadata: false as unknown as Record<string, unknown> }],
        ])('rejects %s with ValidationError and leaves the row unchanged', async (_label, input) => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT });
            clock = new Date(T1);

            await expect(backend.update(STATE, input)).rejects.toThrow(ValidationError);
            expect(raw(STATE)).toMatchObject({ content: 'x', metadata: '{}', updated_at: T0 });
        });

        test('an update without tags does not rewrite the tag rows', async () => {
            await backend.create({ path: STATE, content: 'old', contentType: TEXT, tags: new Set(['keep']) });
            failTagInserts();

            const item = await backend.update(STATE, { content: 'new' });

            expect(item.tags).toEqual(new Set(['keep']));
            expect(tagRows(STATE)).toEqual(['keep']);
        });

        test('reads the clock once, inside the transaction, and uses that time for liveness and updatedAt', async () => {
            await backend.create({ path: STATE, content: 'old', contentType: TEXT, ttl: seconds(T0_SECONDS + 86_400) });
            const { now, seen } = clockSeenInTransaction(T1);

            const item = await build({ now }).update(STATE, { content: 'new' });

            expect(seen).toEqual([true]);
            expect(item.updatedAt).toBe(T1);
            expect(raw(STATE)?.updated_at).toBe(T1);
        });

        test('judges liveness at the time read inside the transaction', async () => {
            await backend.create({ path: STATE, content: 'old', contentType: TEXT, ttl: seconds(T0_SECONDS + 1800) });
            const { now, seen } = clockSeenInTransaction(T1);

            await expect(build({ now }).update(STATE, { content: 'new' })).rejects.toThrow(new ItemNotFoundError(STATE));

            expect(seen).toEqual([true]);
            expect(raw(STATE)?.content).toBe('old');
        });

        test('a failing tag write rolls the content change back', async () => {
            await backend.create({ path: STATE, content: 'old', contentType: TEXT });
            failTagInserts();
            wakeEmbeddingWorker.mockClear();

            await expect(backend.update(STATE, { content: 'new', tags: new Set(['t']) })).rejects.toThrow('tag insert refused');
            expect(raw(STATE)?.content).toBe('old');
            expect(wakeEmbeddingWorker).not.toHaveBeenCalled();
        });
    });

    describe('delete', () => {
        test('reads the clock once, inside the transaction, and returns a live prior item', async () => {
            const created = await backend.create({ path: STATE, content: 'x', contentType: TEXT, ttl: seconds(T0_SECONDS + 86_400) });
            const { now, seen } = clockSeenInTransaction(T1);

            expect(await build({ now }).delete(STATE)).toStrictEqual(created);

            expect(seen).toEqual([true]);
            expect(raw(STATE)).toBeNull();
        });

        test('judges liveness at the time read inside the transaction: an expired row is removed but not returned', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT, ttl: seconds(T0_SECONDS + 1800) });
            const { now, seen } = clockSeenInTransaction(T1);

            expect(await build({ now }).delete(STATE)).toBeUndefined();

            expect(seen).toEqual([true]);
            expect(raw(STATE)).toBeNull();
        });

        test('returns the prior item and removes the row and its tags', async () => {
            const created = await backend.create({ path: STATE, content: 'x', contentType: TEXT, tags: new Set(['a', 'b']) });

            expect(await backend.delete(STATE)).toStrictEqual(created);
            expect(count('memories')).toBe(0);
            expect(count('memory_tags')).toBe(0);
        });

        test('calls deleteMemoryVector inside the transaction, before the row delete, with its id', async () => {
            await backend.create({ path: EVENTS, content: 'first', contentType: TEXT });
            await backend.create({ path: STATE, content: 'x', contentType: TEXT });
            const seen: { inTransaction: boolean, present: boolean }[] = [];
            deleteMemoryVector.mockImplementation((hookDb: Database, _id: number) => {
                seen.push({ inTransaction: hookDb.inTransaction, present: raw(STATE) !== null });
                return undefined;
            });

            await backend.delete(STATE);

            expect(deleteMemoryVector).toHaveBeenCalledTimes(1);
            expect(deleteMemoryVector.mock.calls[0]).toEqual([db, 2]);
            expect(seen).toEqual([{ inTransaction: true, present: true }]);
        });

        test('a throwing vector hook rolls the delete back', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT, tags: new Set(['a']) });
            deleteMemoryVector.mockImplementation(() => {
                throw new ItemNotFoundError('vector');
            });

            await expect(backend.delete(STATE)).rejects.toThrow('Item not found: vector');
            expect(raw(STATE)?.content).toBe('x');
            expect(tagRows(STATE)).toEqual(['a']);
        });

        test('returns undefined for an absent path without calling the vector hook', async () => {
            expect(await backend.delete(STATE)).toBeUndefined();
            expect(deleteMemoryVector).not.toHaveBeenCalled();
        });

        test('deletes an expired row with its tags and vector, returning undefined', async () => {
            const id = insertRaw(STATE, { expiresAt: T0_SECONDS - 5 });
            db.run('INSERT INTO memory_tags (tag, memory_id) VALUES (\'stale\', ?)', [id]);

            expect(await backend.delete(STATE)).toBeUndefined();
            expect(deleteMemoryVector).toHaveBeenCalledTimes(1);
            expect(deleteMemoryVector.mock.calls[0]).toEqual([db, id]);
            expect(raw(STATE)).toBeNull();
            expect(count('memory_tags')).toBe(0);
        });

        test('treats a row as expired exactly at its expiry second and as live one second before', async () => {
            const expiredId = insertRaw(STATE, { expiresAt: T0_SECONDS });
            insertRaw(EVENTS, { expiresAt: T0_SECONDS + 1 });

            expect(await backend.delete(STATE)).toBeUndefined();
            expect(deleteMemoryVector).toHaveBeenCalledTimes(1);
            expect(deleteMemoryVector.mock.calls[0]).toEqual([db, expiredId]);
            expect(raw(STATE)).toBeNull();

            const live = await backend.delete(EVENTS);
            expect(live?.content).toBe('raw content');
            expect(deleteMemoryVector).toHaveBeenCalledTimes(2);
            expect(raw(EVENTS)).toBeNull();
        });

        test('a throwing vector hook leaves an expired row and its tags in place', async () => {
            const id = insertRaw(STATE, { expiresAt: T0_SECONDS });
            db.run('INSERT INTO memory_tags (tag, memory_id) VALUES (\'stale\', ?)', [id]);
            deleteMemoryVector.mockImplementation(() => {
                throw new ItemNotFoundError('vector');
            });

            await expect(backend.delete(STATE)).rejects.toThrow('Item not found: vector');
            expect(raw(STATE)?.expires_at).toBe(T0_SECONDS);
            expect(tagRows(STATE)).toEqual(['stale']);
        });

        test('deletes a row that fails validation and returns undefined', async () => {
            insertRaw(STATE, { contentType: 'image/png' });

            expect(await backend.delete(STATE)).toBeUndefined();
            expect(count('memories')).toBe(0);
            expect(deleteMemoryVector).toHaveBeenCalledTimes(1);
        });

        test('runs no vector statement when no hook is supplied', async () => {
            const plain = new MemoryToolBackend(db, { now: () => clock });
            await plain.create({ path: STATE, content: 'x', contentType: TEXT });

            const deleted = await plain.delete(STATE);
            expect(deleted?.content).toBe('x');
            expect(count('memories')).toBe(0);
        });
    });

    describe('recordMemoryAccess', () => {
        test('increments the count and sets lastAccessed to now, leaving updatedAt alone', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT, metadata: { a: 1 } });

            await backend.recordMemoryAccess([STATE], new Date(T1));

            expect(raw(STATE)).toMatchObject({ access_count: 1, last_accessed_at: T1, updated_at: T0, created_at: T0, metadata: '{"a":1}' });
            const item = await backend.get(STATE);
            expect(item?.updatedAt).toBe(T0);
            expect(item?.metadata).toStrictEqual({ a: 1, accessCount: 1, lastAccessed: T1 });
        });

        test('a path listed twice counts twice', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT });

            await backend.recordMemoryAccess([STATE, STATE], new Date(T1));

            expect(raw(STATE)?.access_count).toBe(2);
        });

        test('skips an absent path with a debug log and still records the others', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT });

            await backend.recordMemoryAccess([IDENTITY, STATE], new Date(T1));

            expect(raw(STATE)?.access_count).toBe(1);
            expect(mockLogger.debug).toHaveBeenCalledTimes(1);
            expect(mockLogger.debug).toHaveBeenCalledWith({ path: IDENTITY, msg: 'Memory access skipped: item no longer exists' });
        });

        test('skips a row expired at the given time and leaves it unchanged', async () => {
            insertRaw(STATE, { expiresAt: T0_SECONDS + 10 });

            await backend.recordMemoryAccess([STATE], new Date((T0_SECONDS + 10) * 1000));
            expect(raw(STATE)).toMatchObject({ access_count: 0, last_accessed_at: null, updated_at: T0 });

            await backend.recordMemoryAccess([STATE], new Date((T0_SECONDS + 9) * 1000 + 999));
            expect(raw(STATE)?.access_count).toBe(1);
        });

        test('rolls back every increment when a middle path fails, and rejects', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT });
            await backend.create({ path: EVENTS, content: 'x', contentType: TEXT });
            await backend.create({ path: IDENTITY, content: 'x', contentType: TEXT });
            failMemoryUpdatesAt(EVENTS);

            await expect(backend.recordMemoryAccess([STATE, EVENTS, IDENTITY], new Date(T1))).rejects.toThrow('memory update refused');

            for(const path of [STATE, EVENTS, IDENTITY]) {
                expect(raw(path)).toMatchObject({ access_count: 0, last_accessed_at: null, updated_at: T0 });
            }
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });

        test('records nothing for an empty batch', async () => {
            await backend.recordMemoryAccess([], new Date(T1));

            expect(mockLogger.debug).not.toHaveBeenCalled();
        });
    });

    describe('updateTags', () => {
        test('adds and removes tags case-insensitively, keeping content and updatedAt', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT, tags: new Set(['Urgent', 'keep']) });
            clock = new Date(T1);

            const result = await backend.updateTags(STATE, { addTags: ['New', 'KEEP'], removeTags: ['urgent'] });

            expect(result).toEqual({ before: new Set(['keep', 'urgent']), after: new Set(['keep', 'new']) });
            expect(tagRows(STATE)).toEqual(['keep', 'new']);
            expect(raw(STATE)).toMatchObject({ content: 'x', updated_at: T0 });
        });

        test('removes an upper-case request for a tag', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT, tags: new Set(['urgent']) });

            const result = await backend.updateTags(STATE, { removeTags: ['URGENT'] });

            expect(result?.after).toEqual(new Set());
            expect('tags' in (await backend.get(STATE) ?? {})).toBe(false);
        });

        test('a tag both added and removed ends up removed', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT });

            const result = await backend.updateTags(STATE, { addTags: ['both'], removeTags: ['Both'] });

            expect(result).toEqual({ before: new Set(), after: new Set() });
        });

        test('reads the clock once, inside the transaction, and judges liveness at that time', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT, tags: new Set(['a']), ttl: seconds(T0_SECONDS + 86_400) });
            await backend.create({ path: IDENTITY, content: 'y', contentType: TEXT, tags: new Set(['b']), ttl: seconds(T0_SECONDS + 1800) });
            const live = clockSeenInTransaction(T1);

            const result = await build({ now: live.now }).updateTags(STATE, { addTags: ['c'] });
            const expired = await build({ now: live.now }).updateTags(IDENTITY, { addTags: ['c'] });

            expect(live.seen).toEqual([true, true]);
            expect(result).toEqual({ before: new Set(['a']), after: new Set(['a', 'c']) });
            expect(expired).toBeUndefined();
            expect(tagRows(IDENTITY)).toEqual(['b']);
        });

        test('returns undefined for an absent or expired memory and writes nothing', async () => {
            insertRaw(IDENTITY, { expiresAt: T0_SECONDS });

            expect(await backend.updateTags(IDENTITY, { addTags: ['a'] })).toBeUndefined();
            expect(await backend.updateTags(STATE, { addTags: ['a'] })).toBeUndefined();
            expect(count('memory_tags')).toBe(0);
            expect(onIdentityWrite).not.toHaveBeenCalled();
        });

        test('fires onIdentityWrite after commit for an identity memory, and never wakes the worker', async () => {
            await backend.create({ path: IDENTITY, content: 'x', contentType: TEXT });
            onIdentityWrite.mockClear();
            wakeEmbeddingWorker.mockClear();
            const observed = observeAfterCommit(onIdentityWrite, IDENTITY);

            await backend.updateTags(IDENTITY, { addTags: ['a'] });

            expect(observed).toEqual([{ inTransaction: false, content: 'x', tags: ['a'] }]);
            expect(wakeEmbeddingWorker).not.toHaveBeenCalled();
        });

        test('a failed tag change does not fire onIdentityWrite', async () => {
            await backend.create({ path: IDENTITY, content: 'x', contentType: TEXT });
            onIdentityWrite.mockClear();
            failTagInserts();

            await expect(backend.updateTags(IDENTITY, { addTags: ['a'] })).rejects.toThrow('tag insert refused');

            expect(onIdentityWrite).not.toHaveBeenCalled();
        });

        test('does not fire onIdentityWrite for another layer', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT });

            await backend.updateTags(STATE, { addTags: ['a'] });

            expect(onIdentityWrite).not.toHaveBeenCalled();
        });
    });

    describe('onIdentityWrite', () => {
        test('fires once after commit on an identity create, not for other layers', async () => {
            const observed = observeAfterCommit(onIdentityWrite, IDENTITY);

            await backend.create({ path: IDENTITY, content: 'x', contentType: TEXT, tags: new Set(['a']) });
            await backend.create({ path: STATE, content: 'x', contentType: TEXT });
            await backend.create({ path: EVENTS, content: 'x', contentType: TEXT });

            expect(observed).toEqual([{ inTransaction: false, content: 'x', tags: ['a'] }]);
        });

        test('fires after commit on an identity update of content or of tags, not of metadata only', async () => {
            await backend.create({ path: IDENTITY, content: 'x', contentType: TEXT });
            onIdentityWrite.mockClear();
            const observed = observeAfterCommit(onIdentityWrite, IDENTITY);

            await backend.update(IDENTITY, { content: 'y' });
            expect(observed).toEqual([{ inTransaction: false, content: 'y', tags: [] }]);
            await backend.update(IDENTITY, { tags: new Set(['t']) });
            expect(observed).toEqual([{ inTransaction: false, content: 'y', tags: [] }, { inTransaction: false, content: 'y', tags: ['t'] }]);
            await backend.update(IDENTITY, { metadata: { m: 1 } });
            expect(observed).toHaveLength(2);
        });

        test('a failed identity update fires nothing', async () => {
            await backend.create({ path: IDENTITY, content: 'x', contentType: TEXT });
            onIdentityWrite.mockClear();
            failTagInserts();

            await expect(backend.update(IDENTITY, { content: 'y', tags: new Set(['t']) })).rejects.toThrow('tag insert refused');
            expect(raw(IDENTITY)?.content).toBe('x');

            expect(onIdentityWrite).not.toHaveBeenCalled();
        });

        test('a failed identity create fires nothing', async () => {
            failTagInserts();

            await expect(backend.create({ path: IDENTITY, content: 'x', contentType: TEXT, tags: new Set(['t']) })).rejects.toThrow('tag insert refused');

            expect(onIdentityWrite).not.toHaveBeenCalled();
        });

        test('a failed identity delete fires nothing', async () => {
            await backend.create({ path: IDENTITY, content: 'x', contentType: TEXT });
            onIdentityWrite.mockClear();
            failMemoryDeletes();

            await expect(backend.delete(IDENTITY)).rejects.toThrow('memory delete refused');

            expect(onIdentityWrite).not.toHaveBeenCalled();
        });

        test('does not fire on an update of another layer', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT });

            await backend.update(STATE, { content: 'y', tags: new Set(['t']) });

            expect(onIdentityWrite).not.toHaveBeenCalled();
        });

        test('fires after commit on an identity delete, even when the path is absent', async () => {
            await backend.create({ path: IDENTITY, content: 'x', contentType: TEXT, tags: new Set(['a']) });
            onIdentityWrite.mockClear();
            const observed = observeAfterCommit(onIdentityWrite, IDENTITY);

            await backend.delete(IDENTITY);
            expect(observed).toEqual([{ inTransaction: false, content: undefined, tags: [] }]);
            await backend.delete(IDENTITY);
            expect(observed).toEqual([{ inTransaction: false, content: undefined, tags: [] }, { inTransaction: false, content: undefined, tags: [] }]);
        });

        test('does not fire on a delete of another layer', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT });

            await backend.delete(STATE);

            expect(onIdentityWrite).not.toHaveBeenCalled();
        });

        test('nothing is required when no callback is configured', async () => {
            const plain = new MemoryToolBackend(db, { now: () => clock });

            await plain.create({ path: IDENTITY, content: 'x', contentType: TEXT });
            await plain.update(IDENTITY, { content: 'y' });
            await plain.updateTags(IDENTITY, { addTags: ['a'] });

            expect(await plain.delete(IDENTITY)).toBeDefined();
            expect(mockLogger.warn).not.toHaveBeenCalled();
        });
    });

    describe('wakeEmbeddingWorker', () => {
        test('is called once after commit by a create', async () => {
            const observed = observeAfterCommit(wakeEmbeddingWorker, STATE);

            await backend.create({ path: STATE, content: 'x', contentType: TEXT, tags: new Set(['a']) });

            expect(observed).toEqual([{ inTransaction: false, content: 'x', tags: ['a'] }]);
        });

        test('is not called by a create that fails', async () => {
            failTagInserts();

            await expect(backend.create({ path: STATE, content: 'x', contentType: TEXT, tags: new Set(['a']) })).rejects.toThrow('tag insert refused');

            expect(wakeEmbeddingWorker).not.toHaveBeenCalled();
        });

        test('is called after commit by an update that changes the content, and only then', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT });
            wakeEmbeddingWorker.mockClear();
            const observed = observeAfterCommit(wakeEmbeddingWorker, STATE);

            await backend.update(STATE, { content: 'x', tags: new Set(['t']) });
            await backend.update(STATE, { metadata: { m: 1 }, ttl: seconds(T0_SECONDS + 5) });
            expect(observed).toEqual([]);

            await backend.update(STATE, { content: 'y' });
            expect(observed).toEqual([{ inTransaction: false, content: 'y', tags: ['t'] }]);
        });

        test('is not called by delete or recordMemoryAccess', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT });
            wakeEmbeddingWorker.mockClear();

            await backend.recordMemoryAccess([STATE], new Date(T1));
            await backend.delete(STATE);

            expect(wakeEmbeddingWorker).not.toHaveBeenCalled();
        });

        test('a throwing wake is logged and does not fail the write', async () => {
            const failure = new ItemNotFoundError('wake');
            wakeEmbeddingWorker.mockImplementation(() => {
                throw failure;
            });

            const item = await backend.create({ path: STATE, content: 'x', contentType: TEXT });

            expect(item.content).toBe('x');
            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
            expect(mockLogger.warn).toHaveBeenCalledWith({ error: failure, path: STATE }, 'MemoryToolBackend: waking the embedding worker failed, ignoring');
        });
    });

    describe('shared read helpers', () => {
        test('memoriesFromRows maps a batch with each row\'s own tags and drops undecodable rows', async () => {
            await backend.create({ path: STATE, content: 's', contentType: TEXT, tags: new Set(['s1', 's2']) });
            await backend.create({ path: EVENTS, content: 'e', contentType: TEXT, tags: new Set(['e1']) });
            insertRaw('/state/bad', { contentType: 'image/png' });
            await backend.create({ path: IDENTITY, content: 'i', contentType: TEXT });
            const rows = db.query<MemoryRow, []>(`SELECT ${MEMORY_ROW_COLUMNS} FROM memories ORDER BY id`).all();

            const items = memoriesFromRows(db, rows);

            expect(items.map(item => [item.path, item.tags])).toEqual([[STATE, new Set(['s1', 's2'])], [EVENTS, new Set(['e1'])], [IDENTITY, undefined]]);
        });

        test('NOT_EXPIRED_SQL keeps rows without an expiry or expiring after now', () => {
            insertRaw('/state/forever');
            insertRaw('/state/past', { expiresAt: T0_SECONDS });
            insertRaw('/state/future', { expiresAt: T0_SECONDS + 1 });

            const paths = db.query<{ path: string }, { nowSeconds: number }>(`SELECT path FROM memories WHERE ${NOT_EXPIRED_SQL} ORDER BY path`)
                .all({ nowSeconds: epochSecondsOf(new Date(T0)) }).map(row => row.path);

            expect(paths).toEqual(['/state/forever', '/state/future']);
        });

        test('epochSecondsOf floors to whole seconds', () => {
            expect(epochSecondsOf(new Date(T0_SECONDS * 1000 + 999))).toBe(T0_SECONDS);
        });
    });
});
