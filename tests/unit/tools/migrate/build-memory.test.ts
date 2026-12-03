import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test';
import { buildDatabase } from '../../../../tools/migrate/builder/build';
import { BuildError } from '../../../../tools/migrate/builder/insert';
import type { LiveRows } from '../../../../tools/migrate/cutoff';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { live, LATER, memory, NOW, rows, TTL } from './build-fixtures';
import type { MemoryPath } from '@/storage';

const EARLY = '2026-11-01T00:00:00.000Z';

function sha256(text: string): string {
    return new Bun.CryptoHasher('sha256').update(text).digest('hex');
}

describe('memory build', () => {
    let db: Database;

    beforeEach(() => {
        db = createTestDatabase();
    });

    afterEach(() => {
        jest.restoreAllMocks();
        db.close();
    });

    it('writes every column of a full memory, its access stats as columns, and its tags lower-cased and de-duplicated', () => {
        const result = buildDatabase(db, live([memory('/state/plans/today', {
            content:     'pack the car',
            contentType: 'text/markdown',
            metadata:    { source: 'chat', accessCount: 3, lastAccessed: NOW, nested: { list: [1, 'two', true, null] } },
            tags:        new Set(['Work', 'work', 'Trip']),
            TTL,
        })]));
        expect(rows(db, 'memories')).toEqual([{
            id:               1,
            path:             '/state/plans/today',
            dir:              '/state/plans',
            namespace:        'state',
            content:          'pack the car',
            content_type:     'text/markdown',
            content_hash:     sha256('/state/plans/today\npack the car'),
            metadata:         '{"source":"chat","nested":{"list":[1,"two",true,null]}}',
            access_count:     3,
            last_accessed_at: NOW,
            created_at:       NOW,
            updated_at:       LATER,
            expires_at:       TTL,
        }]);
        expect(rows(db, 'memory_tags')).toEqual([{ tag: 'trip', memory_id: 1 }, { tag: 'work', memory_id: 1 }]);
        expect(result.rows.memories).toBe(1);
        expect(result.rows.memory_tags).toBe(2);
        // The memory expires, so its tags are not among the permanent memories' distinct tags.
        expect(result.distinctTags).toBe(0);
        expect(result.normalizations).toEqual({ tagCaseChanges: [{ PK: 'DIR#/state/plans', SK: 'FILE#today' }], accessStats: [], previewChanges: [{ PK: 'DIR#/state/plans', SK: 'FILE#today' }], staleIndexKeys: [] });
    });

    it('writes absent tags, expiry, metadata and access stats as no tag rows, NULL, {} and the never-accessed columns', () => {
        const result = buildDatabase(db, live([memory('/identity')]));
        expect(rows(db, 'memories')).toEqual([{
            id:               1,
            path:             '/identity',
            dir:              '/',
            namespace:        'identity',
            content:          'content of /identity',
            content_type:     'text/plain',
            content_hash:     sha256('/identity\ncontent of /identity'),
            metadata:         '{}',
            access_count:     0,
            last_accessed_at: null,
            created_at:       NOW,
            updated_at:       LATER,
            expires_at:       null,
        }]);
        expect(rows(db, 'memory_tags')).toEqual([]);
        expect(result.rows.memory_tags).toBe(0);
        expect(result.distinctTags).toBe(0);
        expect(result.normalizations).toEqual({ tagCaseChanges: [], accessStats: [], previewChanges: [{ PK: 'DIR#/', SK: 'FILE#identity' }], staleIndexKeys: [] });
    });

    it('migrates memories whose legacy time-index keys are old-format or stale like any other, and lists them in insert order by legacy keys only', () => {
        const result = buildDatabase(db, live([
            memory('/state/current', { createdAt: LATER }),
            memory('/state/old-format', { createdAt: EARLY, GSI1PK: 'PATH#/state/old-format', GSI1SK: `CREATED#${EARLY}` }),
            memory('/events/2026/stale-time', { GSI1SK: `UPDATED#${EARLY}` }),
            memory('/state/stale-layer', { createdAt: LATER, GSI1PK: 'LAYER#events' }),
        ]));
        expect(result.normalizations.staleIndexKeys).toEqual([
            { PK: 'DIR#/state', SK: 'FILE#old-format' },
            { PK: 'DIR#/events/2026', SK: 'FILE#stale-time' },
            { PK: 'DIR#/state', SK: 'FILE#stale-layer' },
        ]);
        expect(JSON.stringify(result.normalizations.staleIndexKeys)).not.toContain('CREATED');
        // The new columns derive from the path, never from the stale index keys.
        expect(db.query('SELECT id, path, dir, namespace, updated_at FROM memories ORDER BY id').all()).toEqual([
            { id: 1, path: '/state/old-format', dir: '/state', namespace: 'state', updated_at: LATER },
            { id: 2, path: '/events/2026/stale-time', dir: '/events/2026', namespace: 'events', updated_at: LATER },
            { id: 3, path: '/state/current', dir: '/state', namespace: 'state', updated_at: LATER },
            { id: 4, path: '/state/stale-layer', dir: '/state', namespace: 'state', updated_at: LATER },
        ]);
    });

    it('stores invalid access values as the reader reads them and lists only the memories that read back differently, with their reasons', () => {
        const result = buildDatabase(db, live([
            memory('/state/bad', { metadata: { accessCount: 'many', lastAccessed: 'yesterday', kept: 1 } }),
            memory('/state/count-only', { metadata: { accessCount: 2 } }),
            memory('/state/both', { metadata: { accessCount: 4, lastAccessed: LATER } }),
            memory('/state/stamp-only', { metadata: { lastAccessed: LATER } }),
            memory('/state/zero-only', { metadata: { accessCount: 0 } }),
            memory('/state/stamp-bad-count', { metadata: { accessCount: -1, lastAccessed: LATER } }),
        ]));
        expect(db.query('SELECT path, metadata, access_count, last_accessed_at FROM memories ORDER BY id').all()).toEqual([
            { path: '/state/bad', metadata: '{"kept":1}', access_count: 0, last_accessed_at: null },
            { path: '/state/both', metadata: '{}', access_count: 4, last_accessed_at: LATER },
            { path: '/state/count-only', metadata: '{}', access_count: 2, last_accessed_at: null },
            { path: '/state/stamp-bad-count', metadata: '{}', access_count: 0, last_accessed_at: LATER },
            { path: '/state/stamp-only', metadata: '{}', access_count: 0, last_accessed_at: LATER },
            { path: '/state/zero-only', metadata: '{}', access_count: 0, last_accessed_at: null },
        ]);
        expect(result.normalizations.accessStats).toEqual([
            { keys: { PK: 'DIR#/state', SK: 'FILE#bad' }, reason: 'invalid-stored-value' },
            { keys: { PK: 'DIR#/state', SK: 'FILE#stamp-bad-count' }, reason: 'invalid-stored-value' },
            { keys: { PK: 'DIR#/state', SK: 'FILE#stamp-only' }, reason: 'only-last-accessed' },
            { keys: { PK: 'DIR#/state', SK: 'FILE#zero-only' }, reason: 'zero-count-without-last-accessed' },
        ]);
    });

    it('does not list a valid positive count with no timestamp, which reads back as stored', () => {
        const result = buildDatabase(db, live([memory('/state/count-only', { metadata: { accessCount: 7 } })]));
        expect(db.query('SELECT access_count, last_accessed_at FROM memories').all()).toEqual([{ access_count: 7, last_accessed_at: null }]);
        expect(result.normalizations.accessStats).toEqual([]);
    });

    describe('stored content previews', () => {
        const long = 'x'.repeat(150);

        it('lists, by legacy keys only, the memories whose legacy preview was absent or differs from the generated preview, in insert order', () => {
            const result = buildDatabase(db, live([
                memory('/state/stale', { createdAt: LATER, content: 'new text', contentPreview: 'old text' }),
                memory('/state/same', { content: 'some text', contentPreview: 'some text' }),
                memory('/state/absent', { content: 'no preview stored' }),
                memory('/state/empty', { createdAt: EARLY, content: 'text', contentPreview: '' }),
            ]));
            expect(result.normalizations.previewChanges).toEqual([
                { PK: 'DIR#/state', SK: 'FILE#empty' }, { PK: 'DIR#/state', SK: 'FILE#absent' }, { PK: 'DIR#/state', SK: 'FILE#stale' },
            ]);
            expect(JSON.stringify(result.normalizations.previewChanges)).not.toContain('old text');
            expect(db.query('SELECT content FROM memories WHERE path = $path').get({ path: '/state/stale' })).toEqual({ content: 'new text' });
        });

        it('compares with the first 100 characters of the content, to the character', () => {
            const result = buildDatabase(db, live([
                memory('/state/exact', { content: long, contentPreview: long.slice(0, 100) }),
                memory('/state/short', { content: long, contentPreview: long.slice(0, 99) }),
                memory('/state/whole', { content: long.slice(0, 40), contentPreview: long.slice(0, 40) }),
            ]));
            expect(result.normalizations.previewChanges).toEqual([{ PK: 'DIR#/state', SK: 'FILE#short' }]);
        });
    });

    describe('generated columns', () => {
        it('reads back, for root, nested and non-ASCII paths, the dir and namespace the memory tool derives from the path', () => {
            buildDatabase(db, live([
                memory('/identity'),
                memory('/events/2026/11/05/note.md'),
                memory('/état/ü/ñ'),
                memory('/📁/a b/c'),
                memory('/users/u-1/profile'),
            ]));
            expect(db.query('SELECT path, dir, namespace FROM memories ORDER BY path').all()).toEqual([
                { path: '/events/2026/11/05/note.md', dir: '/events/2026/11/05', namespace: 'events' },
                { path: '/identity', dir: '/', namespace: 'identity' },
                { path: '/users/u-1/profile', dir: '/users/u-1', namespace: 'users' },
                { path: '/état/ü/ñ', dir: '/état/ü', namespace: 'état' },
                { path: '/📁/a b/c', dir: '/📁/a b', namespace: '📁' },
            ]);
        });

        function uncheckedMemory(path: string, keys: { PK: string, SK: string }): LiveRows['memory'][number] {
            const [row] = live([memory('/state/placeholder')]).memory;
            // Exercise the builder's independent check with an invalid path the classifier now rejects.
            const unchecked = path as unknown as MemoryPath;
            return { ...row, keys, value: { ...row.value, path: unchecked } };
        }

        it('stops, naming every memory whose generated columns differ from the computed ones, and rolls everything back', () => {
            const input = live([memory('/state/fine', { tags: new Set(['x']) })]);
            input.memory.push(
                uncheckedMemory('/state/a\u0000b/c', { PK: 'DIR#/state/a\u0000b', SK: 'FILE#c' }),
                uncheckedMemory('/st\u0000ate/x/y', { PK: 'DIR#/st\u0000ate/x', SK: 'FILE#y' })
            );
            expect(() => buildDatabase(db, input)).toThrow(new BuildError('memory', [{ PK: 'DIR#/st\u0000ate/x', SK: 'FILE#y' }, { PK: 'DIR#/state/a\u0000b', SK: 'FILE#c' }], 'SQLite generated a dir or namespace that differs from the one the memory tool derives from the path'));
            expect(db.inTransaction).toBe(false);
            expect(rows(db, 'memories')).toEqual([]);
            expect(rows(db, 'memory_tags')).toEqual([]);
        });

        it('stops on a single memory whose generated namespace alone differs (its dir agrees)', () => {
            // SQLite's namespace stops at the NUL ('ab'); the key generator's is 'ab\0c'; both dirs are '/'.
            const input = live([memory('/state/fine')]);
            input.memory.push(uncheckedMemory('/ab\u0000c', { PK: 'DIR#/', SK: 'FILE#ab\u0000c' }));
            expect(() => buildDatabase(db, input)).toThrow(new BuildError('memory', [{ PK: 'DIR#/', SK: 'FILE#ab\u0000c' }], 'SQLite generated a dir or namespace that differs from the one the memory tool derives from the path'));
            expect(rows(db, 'memories')).toEqual([]);
        });

        it('checks the generated columns of all memories with one query over the memories table', () => {
            const query = spyOn(db, 'query');
            buildDatabase(db, live([memory('/state/a'), memory('/state/b'), memory('/identity')]));
            expect(query.mock.calls.map(([sql]) => sql).filter(sql => sql.includes('namespace'))).toHaveLength(1);
        });
    });

    it('counts the distinct tags of permanent memories only, as the production tag counts do', () => {
        const result = buildDatabase(db, live([
            memory('/state/permanent', { tags: new Set(['shared', 'only-permanent']) }),
            memory('/state/expiring', { tags: new Set(['shared', 'only-expiring']), TTL }),
        ]));
        expect(rows(db, 'memory_tags')).toHaveLength(4);
        expect(result.rows.memory_tags).toBe(4);
        expect(result.distinctTags).toBe(2);
    });

    it('assigns ids by creation time, then by path, whatever the input order', () => {
        const items = [
            memory('/events/late', { createdAt: LATER }),
            memory('/events/b', { createdAt: NOW }),
            memory('/events/a', { createdAt: NOW }),
            memory('/events/z', { createdAt: EARLY }),
        ];
        buildDatabase(db, live(items));
        expect(db.query('SELECT id, path FROM memories ORDER BY id').all()).toEqual([
            { id: 1, path: '/events/z' }, { id: 2, path: '/events/a' }, { id: 3, path: '/events/b' }, { id: 4, path: '/events/late' },
        ]);
    });

    it('lists the tag case changes in insert order, only for memories with a tag that is not lower-case', () => {
        const result = buildDatabase(db, live([
            memory('/state/upper', { createdAt: LATER, tags: new Set(['ABC']) }),
            memory('/state/lower', { tags: new Set(['abc']) }),
            memory('/state/mixed', { createdAt: EARLY, tags: new Set(['abc', 'Def']) }),
        ]));
        expect(result.normalizations.tagCaseChanges).toEqual([{ PK: 'DIR#/state', SK: 'FILE#mixed' }, { PK: 'DIR#/state', SK: 'FILE#upper' }]);
        expect(db.query('SELECT tag, path FROM memory_tags JOIN memories ON memories.id = memory_id ORDER BY path, tag').all()).toEqual([
            { tag: 'abc', path: '/state/lower' }, { tag: 'abc', path: '/state/mixed' }, { tag: 'def', path: '/state/mixed' }, { tag: 'abc', path: '/state/upper' },
        ]);
        expect(result.distinctTags).toBe(2);
    });

    it('stops on a duplicate path, naming the store and the legacy keys, and writes nothing', () => {
        const once = live([memory('/state/a', { tags: new Set(['x']) })]);
        const twice: LiveRows = { ...once, memory: [...once.memory, ...once.memory] };
        expect(() => buildDatabase(db, twice)).toThrow(new BuildError('memory', [{ PK: 'DIR#/state', SK: 'FILE#a' }], 'insert into memories failed: SQLiteError: UNIQUE constraint failed: memories.path'));
        expect(rows(db, 'memories')).toEqual([]);
        expect(rows(db, 'memory_tags')).toEqual([]);
    });

    it('stops on an access count the column cannot hold', () => {
        const [row] = live([memory('/state/a')]).memory;
        const negative = { ...row, value: { ...row.value, access: { ...row.value.access, count: -1 } } };
        expect(() => buildDatabase(db, { ...live([]), memory: [negative] })).toThrow('Cannot build memory {"PK":"DIR#/state","SK":"FILE#a"}: insert into memories failed: SQLiteError: CHECK constraint failed: access_count >= 0');
    });
});
