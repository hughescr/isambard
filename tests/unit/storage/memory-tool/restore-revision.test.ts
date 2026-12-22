import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { mockLogger } from '../../../setup';
import { ItemNotFoundError, ValidationError } from '@/errors';
import { createEpochSeconds } from '@/storage/expiry';
import { getRevision } from '@/storage/memory-revisions/get-revision';
import { MemoryToolBackend } from '@/storage/memory-tool/backend';
import { createMemoryPath, type ContentType } from '@/storage/memory-tool/types';
import { contentHash } from '@/storage/sqlite/content-hash';

const T0 = '2026-12-02T10:00:00.000Z';
const T1 = '2026-12-02T11:00:00.000Z';
const T2 = '2026-12-02T12:00:00.000Z';
const T0_SECONDS = Date.parse(T0) / 1000;
const TEXT: ContentType = 'text/plain';
const MARKDOWN: ContentType = 'text/markdown';

const STATE = createMemoryPath('/state/focus');
const IDENTITY = createMemoryPath('/identity/values');

interface RawRow {
    id:               number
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

describe('MemoryToolBackend.restoreRevision', () => {
    let db: Database;
    let clock: Date;
    let backend: MemoryToolBackend;
    let onIdentityWrite: ReturnType<typeof mock<() => void>>;
    let wakeEmbeddingWorker: ReturnType<typeof mock<() => void>>;

    function raw(path: string): RawRow | null {
        return db.query<RawRow, [string]>('SELECT id, content, content_type, content_hash, metadata, access_count, last_accessed_at, created_at, updated_at, expires_at FROM memories WHERE path = ?').get(path);
    }

    /** The row at `path`, which the test has just written. */
    function rawRow(path: string): RawRow {
        const row = raw(path);
        if(row === null) {
            throw new RangeError(`expected a row at ${path}`);
        }
        return row;
    }

    function tagRows(path: string): string[] {
        return db.query<{ tag: string }, [string]>('SELECT tag FROM memory_tags WHERE memory_id = (SELECT id FROM memories WHERE path = ?) ORDER BY tag')
            .all(path).map(row => row.tag);
    }

    function revisionRows(): { id: number, path: string, content: string, tags: string, cause: string }[] {
        return db.query<{ id: number, path: string, content: string, tags: string, cause: string }, []>('SELECT id, path, content, tags, cause FROM memory_revisions ORDER BY id').all();
    }

    /** The id of the newest revision of `path` with this content. */
    function revisionId(path: string, content: string): number {
        return (db.query<{ id: number }, [string, string]>('SELECT max(id) AS id FROM memory_revisions WHERE path = ? AND content = ?').get(path, content) as { id: number }).id;
    }

    function failTagInserts(): void {
        db.run("CREATE TRIGGER fail_tags BEFORE INSERT ON memory_tags BEGIN SELECT RAISE(ABORT, 'tag insert refused'); END");
    }

    /** Records what each callback saw: whether a transaction was open, and the content and tags then stored. */
    function observe(callback: ReturnType<typeof mock<() => void>>, path: string): { inTransaction: boolean, content: string | undefined, tags: string[] }[] {
        const observed: { inTransaction: boolean, content: string | undefined, tags: string[] }[] = [];
        callback.mockImplementation(() => {
            observed.push({ inTransaction: db.inTransaction, content: raw(path)?.content, tags: tagRows(path) });
        });
        return observed;
    }

    beforeEach(() => {
        db = createTestDatabase();
        clock = new Date(T0);
        onIdentityWrite = mock(() => undefined);
        wakeEmbeddingWorker = mock(() => undefined);
        backend = new MemoryToolBackend(db, { now: () => clock, onIdentityWrite, wakeEmbeddingWorker });
        mockLogger.warn.mockClear();
    });

    afterEach(() => {
        mockLogger.warn.mockClear();
        db.close();
    });

    /** Writes `old` then `current` over STATE, leaving one revision of `old`, and returns its id. */
    async function supersede(old: string, current: string, tags: string[] = ['old']): Promise<number> {
        await backend.create({ path: STATE, content: old, contentType: MARKDOWN, metadata: { from: 'revision' }, tags: new Set(tags) });
        clock = new Date(T1);
        await backend.create({ path: STATE, content: current, contentType: TEXT, metadata: { from: 'live' }, tags: new Set(['new']), ttl: createEpochSeconds(T0_SECONDS + 9999) });
        return revisionId(STATE, old);
    }

    describe('an unknown revision', () => {
        test('throws ItemNotFoundError and changes nothing', async () => {
            await backend.create({ path: STATE, content: 'x', contentType: TEXT });
            wakeEmbeddingWorker.mockClear();

            await expect(backend.restoreRevision(99)).rejects.toThrow(new ItemNotFoundError('revision 99'));

            expect(raw(STATE)?.content).toBe('x');
            expect(wakeEmbeddingWorker).not.toHaveBeenCalled();
            expect(onIdentityWrite).not.toHaveBeenCalled();
            expect(db.inTransaction).toBe(false);
        });
    });

    describe('over a live memory', () => {
        test('replaces content, content type and hash, stamps updatedAt, and sets the revision\'s tags', async () => {
            const id = await supersede('first text', 'second text');
            clock = new Date(T2);

            const { item, outcome } = await backend.restoreRevision(id);

            expect(outcome).toBe('replaced');
            expect(item).toStrictEqual({
                path:           STATE, content:        'first text', contentType:    MARKDOWN, metadata:       { from: 'live' }, createdAt:      T1, updatedAt:      T2,
                contentPreview: 'first text', tags:           new Set(['old']),
            });
            expect(raw(STATE)).toMatchObject({
                content: 'first text', content_type: MARKDOWN, content_hash: contentHash(STATE, 'first text'), updated_at: T2,
            });
            expect(tagRows(STATE)).toEqual(['old']);
            expect(await backend.get(STATE)).toStrictEqual(item);
        });

        test('keeps the live created time, access counters, metadata and expiry', async () => {
            const id = await supersede('first text', 'second text');
            await backend.recordMemoryAccess([STATE], new Date(T1));
            await backend.recordMemoryAccess([STATE], new Date(T2));
            const before = rawRow(STATE);
            clock = new Date(T2);

            const { item } = await backend.restoreRevision(id);

            expect(raw(STATE)).toMatchObject({
                id: before.id, created_at: T1, access_count: 2, last_accessed_at: T2, metadata: '{"from":"live"}', expires_at: T0_SECONDS + 9999,
            });
            expect(item.metadata).toStrictEqual({ from: 'live', accessCount: 2, lastAccessed: T2 });
            expect(item.createdAt).toBe(T1);
        });

        test('records the displaced text as a new revision, so a restore can itself be undone', async () => {
            const id = await supersede('first text', 'second text');
            clock = new Date(T2);

            await backend.restoreRevision(id);

            expect(revisionRows().map(row => [row.content, row.tags, row.cause])).toEqual([
                ['first text', '["old"]', 'update'],
                ['second text', '["new"]', 'update'],
            ]);
            await backend.restoreRevision(revisionId(STATE, 'second text'));
            expect(raw(STATE)?.content).toBe('second text');
            expect(tagRows(STATE)).toEqual(['new']);
        });

        test('replaces the tags with exactly the revision\'s, an empty set included', async () => {
            const id = await supersede('first text', 'second text', []);

            const { item } = await backend.restoreRevision(id);

            expect(tagRows(STATE)).toEqual([]);
            expect('tags' in item).toBe(false);
        });

        test('restores a revision recorded by a delete the same way', async () => {
            await backend.create({ path: STATE, content: 'gone text', contentType: MARKDOWN, tags: new Set(['t']) });
            await backend.delete(STATE);
            clock = new Date(T1);
            await backend.create({ path: STATE, content: 'newer text', contentType: TEXT, metadata: { live: true } });
            const id = revisionId(STATE, 'gone text');
            expect(getRevision(db, id)?.cause).toBe('delete');
            clock = new Date(T2);

            const { item, outcome } = await backend.restoreRevision(id);

            expect(outcome).toBe('replaced');
            expect(item).toMatchObject({ content: 'gone text', contentType: MARKDOWN, createdAt: T1, updatedAt: T2, metadata: { live: true } });
            expect(item.tags).toEqual(new Set(['t']));
        });

        test('with the same content but another content type replaces the type, records the displaced version and wakes no embedding', async () => {
            const id = await supersede('same text', 'other text');
            await backend.update(STATE, { content: 'same text' });
            const before = revisionRows().length;
            wakeEmbeddingWorker.mockClear();
            clock = new Date(T2);

            const { item, outcome } = await backend.restoreRevision(id);

            expect(outcome).toBe('replaced');
            expect(item).toMatchObject({ content: 'same text', contentType: MARKDOWN, updatedAt: T2 });
            expect(item.tags).toEqual(new Set(['old']));
            expect(revisionRows()).toHaveLength(before + 1);
            expect(wakeEmbeddingWorker).not.toHaveBeenCalled();
        });

        test('with the same content and content type reports unchanged-content: tags and updatedAt are written, no revision, no embedding wake', async () => {
            const id = await supersede('same text', 'other text');
            await backend.create({ path: STATE, content: 'same text', contentType: MARKDOWN, tags: new Set(['new']) });
            const before = revisionRows().length;
            wakeEmbeddingWorker.mockClear();
            clock = new Date(T2);

            const { item, outcome } = await backend.restoreRevision(id);

            expect(outcome).toBe('unchanged-content');
            expect(item).toMatchObject({ content: 'same text', contentType: MARKDOWN, updatedAt: T2 });
            expect(item.tags).toEqual(new Set(['old']));
            expect(tagRows(STATE)).toEqual(['old']);
            expect(revisionRows()).toHaveLength(before);
            expect(wakeEmbeddingWorker).not.toHaveBeenCalled();
        });

        test('a failing tag write rolls the whole restore back and runs no after-commit effect', async () => {
            const id = await supersede('first text', 'second text');
            wakeEmbeddingWorker.mockClear();
            onIdentityWrite.mockClear();
            failTagInserts();

            await expect(backend.restoreRevision(id)).rejects.toThrow('tag insert refused');

            expect(raw(STATE)).toMatchObject({ content: 'second text', content_type: TEXT, updated_at: T1 });
            expect(tagRows(STATE)).toEqual(['new']);
            expect(revisionRows()).toHaveLength(1);
            expect(wakeEmbeddingWorker).not.toHaveBeenCalled();
            expect(db.inTransaction).toBe(false);
        });
    });

    describe('with no live memory', () => {
        test('creates it afresh: new created time, no expiry, counters at zero, metadata and tags from the revision', async () => {
            await backend.create({ path: STATE, content: 'first text', contentType: MARKDOWN, metadata: { from: 'revision' }, tags: new Set(['Old']) });
            await backend.delete(STATE);
            const id = revisionId(STATE, 'first text');
            clock = new Date(T2);

            const { item, outcome } = await backend.restoreRevision(id);

            expect(outcome).toBe('recreated');
            expect(item).toStrictEqual({
                path:           STATE, content:        'first text', contentType:    MARKDOWN, metadata:       { from: 'revision' }, createdAt:      T2, updatedAt:      T2,
                contentPreview: 'first text', tags:           new Set(['old']),
            });
            expect(raw(STATE)).toMatchObject({
                content:          'first text', content_type:     MARKDOWN, content_hash:     contentHash(STATE, 'first text'), metadata:         '{"from":"revision"}',
                access_count:     0, last_accessed_at: null, created_at:       T2, updated_at:       T2, expires_at:       null,
            });
            expect(tagRows(STATE)).toEqual(['old']);
            expect(await backend.get(STATE)).toStrictEqual(item);
        });

        test('records no further revision, and a revision of an update restores the same way', async () => {
            const id = await supersede('first text', 'second text');
            await backend.delete(STATE);
            const before = revisionRows().length;

            await backend.restoreRevision(id);

            expect(raw(STATE)?.content).toBe('first text');
            expect(revisionRows()).toHaveLength(before);
        });

        test('an expired row that has not been pruned is replaced like an absent one, its displaced text recorded', async () => {
            const id = await supersede('first text', 'second text');
            await backend.recordMemoryAccess([STATE], new Date(T1));
            db.run('UPDATE memories SET expires_at = ? WHERE path = ?', [T0_SECONDS, STATE]);
            const before = rawRow(STATE);
            clock = new Date(T2);

            const { item, outcome } = await backend.restoreRevision(id);

            expect(outcome).toBe('recreated');
            expect(raw(STATE)).toMatchObject({
                id: before.id, content: 'first text', metadata: '{"from":"revision"}', access_count: 0, last_accessed_at: null, created_at: T2, updated_at: T2, expires_at: null,
            });
            expect(tagRows(STATE)).toEqual(['old']);
            expect(item.metadata).toStrictEqual({ from: 'revision' });
            expect(revisionRows().map(row => row.content)).toEqual(['first text', 'second text']);
        });

        test('judges expiry at the second the restore applies: a row expiring exactly now is expired', async () => {
            const id = await supersede('first text', 'second text');
            clock = new Date(T2);
            db.run('UPDATE memories SET expires_at = ? WHERE path = ?', [Date.parse(T2) / 1000, STATE]);

            await backend.restoreRevision(id);

            expect(raw(STATE)).toMatchObject({ created_at: T2, expires_at: null });
        });

        test('a failing tag write rolls the creation back', async () => {
            await backend.create({ path: STATE, content: 'first text', contentType: TEXT, tags: new Set(['t']) });
            await backend.delete(STATE);
            const id = revisionId(STATE, 'first text');
            wakeEmbeddingWorker.mockClear();
            failTagInserts();

            await expect(backend.restoreRevision(id)).rejects.toThrow('tag insert refused');

            expect(raw(STATE)).toBeNull();
            expect(wakeEmbeddingWorker).not.toHaveBeenCalled();
        });
    });

    describe('timing and effects', () => {
        test('reads the clock only once the write lock is held', async () => {
            const id = await supersede('first text', 'second text');
            const seen: boolean[] = [];
            backend = new MemoryToolBackend(db, {
                now: () => {
                    seen.push(db.inTransaction);
                    return new Date(T2);
                },
            });

            await backend.restoreRevision(id);

            expect(seen).toEqual([true]);
        });

        test('wakes the embedding worker once after commit when the content changes, and when the memory is created', async () => {
            const id = await supersede('first text', 'second text');
            wakeEmbeddingWorker.mockClear();
            const observed = observe(wakeEmbeddingWorker, STATE);

            await backend.restoreRevision(id);
            expect(observed).toEqual([{ inTransaction: false, content: 'first text', tags: ['old'] }]);

            await backend.delete(STATE);
            await backend.restoreRevision(id);
            expect(observed).toHaveLength(2);
        });

        test('a throwing wake is logged and does not fail the restore', async () => {
            const id = await supersede('first text', 'second text');
            const failure = new ItemNotFoundError('wake');
            wakeEmbeddingWorker.mockImplementation(() => {
                throw failure;
            });

            const { item } = await backend.restoreRevision(id);

            expect(item.content).toBe('first text');
            expect(mockLogger.warn).toHaveBeenCalledWith({ error: failure, path: STATE }, 'MemoryToolBackend: waking the embedding worker failed, ignoring');
        });

        test('calls onIdentityWrite once after commit for an identity path, over a live memory or none, and not for another path', async () => {
            await backend.create({ path: IDENTITY, content: 'first', contentType: TEXT, tags: new Set(['a']) });
            await backend.update(IDENTITY, { content: 'second' });
            const id = revisionId(IDENTITY, 'first');
            onIdentityWrite.mockClear();
            const observed = observe(onIdentityWrite, IDENTITY);

            await backend.restoreRevision(id);
            expect(observed).toEqual([{ inTransaction: false, content: 'first', tags: ['a'] }]);

            await backend.delete(IDENTITY);
            await backend.restoreRevision(id);
            expect(observed).toHaveLength(3);

            await supersede('x', 'y');
            await backend.restoreRevision(revisionId(STATE, 'x'));
            expect(observed).toHaveLength(3);
        });

        test('a failed identity restore calls nothing', async () => {
            await backend.create({ path: IDENTITY, content: 'first', contentType: TEXT, tags: new Set(['a']) });
            await backend.update(IDENTITY, { content: 'second' });
            const id = revisionId(IDENTITY, 'first');
            onIdentityWrite.mockClear();
            failTagInserts();

            await expect(backend.restoreRevision(id)).rejects.toThrow('tag insert refused');

            expect(onIdentityWrite).not.toHaveBeenCalled();
        });

        test('nothing is required when no callback is configured', async () => {
            const plain = new MemoryToolBackend(db, { now: () => clock });
            const id = await supersede('first text', 'second text');

            const restored = await plain.restoreRevision(id);

            expect(restored.item.content).toBe('first text');
        });
    });

    describe('validation', () => {
        test('refuses to recreate a memory at a legacy path containing a newline', async () => {
            const path = '/state/first\nsecond';
            db.run("INSERT INTO memory_revisions (path, content, content_type, metadata, tags, created_at, source_updated_at, superseded_at, cause) VALUES (?, 'x', 'text/plain', '{}', '[]', 'a', 'b', 'c', 'delete')", [path]);

            await expect(backend.restoreRevision(1))
                .rejects.toThrow('Path cannot contain control characters or Unicode line or paragraph separators');
            expect(raw(path)).toBeNull();
            expect(wakeEmbeddingWorker).not.toHaveBeenCalled();
        });

        test('can restore content in place without rewriting an existing legacy path', async () => {
            const path = createMemoryPath('/state/first\nsecond');
            db.run("INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at) VALUES (?, 'live', 'text/plain', 'hash', ?, ?)", [path, T0, T0]);
            db.run("INSERT INTO memory_revisions (path, content, content_type, metadata, tags, created_at, source_updated_at, superseded_at, cause) VALUES (?, 'older', 'text/plain', '{}', '[]', 'a', 'b', 'c', 'update')", [path]);

            const restored = await backend.restoreRevision(1);
            expect(restored.outcome).toBe('replaced');
            expect(restored.item.path).toBe(path);
            expect(raw(path)?.content).toBe('older');
        });

        test('never stores the two access keys a revision\'s metadata might carry', async () => {
            db.run("INSERT INTO memory_revisions (path, content, content_type, metadata, tags, created_at, source_updated_at, superseded_at, cause) VALUES ('/state/focus', 'x', 'text/plain', '{\"accessCount\":9,\"lastAccessed\":\"t\",\"keep\":1}', '[]', 'a', 'b', 'c', 'delete')");

            const { item } = await backend.restoreRevision(1);

            expect(item.metadata).toStrictEqual({ keep: 1 });
            expect(raw(STATE)).toMatchObject({ metadata: '{"keep":1}', access_count: 0, last_accessed_at: null });
        });

        test('refuses a revision the schema would not accept, and writes nothing', async () => {
            await backend.create({ path: STATE, content: 'live', contentType: TEXT });
            db.run("INSERT INTO memory_revisions (path, content, content_type, metadata, tags, created_at, source_updated_at, superseded_at, cause) VALUES ('/state/focus', 'x', 'image/png', '{}', '[]', 'a', 'b', 'c', 'update')");
            wakeEmbeddingWorker.mockClear();

            await expect(backend.restoreRevision(revisionId(STATE, 'x'))).rejects.toThrow(ValidationError);

            expect(raw(STATE)?.content).toBe('live');
            expect(wakeEmbeddingWorker).not.toHaveBeenCalled();
            expect(db.inTransaction).toBe(false);
        });

        test('refuses a revision that would create a memory the schema would not accept', async () => {
            db.run("INSERT INTO memory_revisions (path, content, content_type, metadata, tags, created_at, source_updated_at, superseded_at, cause) VALUES ('/state/focus', 'x', 'image/png', '{}', '[]', 'a', 'b', 'c', 'delete')");

            await expect(backend.restoreRevision(1)).rejects.toThrow(ValidationError);

            expect(raw(STATE)).toBeNull();
        });
    });
});
