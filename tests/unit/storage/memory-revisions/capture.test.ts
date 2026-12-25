import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { createEpochSeconds } from '@/storage/expiry';
import { MemoryToolBackend } from '@/storage/memory-tool/backend';
import { createMemoryPath, type ContentType } from '@/storage/memory-tool/types';
import { createExpiryJob } from '@/storage/sqlite/expiry-job';

const T0 = '2026-12-02T10:00:00.000Z';
const T1 = '2026-12-02T11:00:00.000Z';
const TEXT: ContentType = 'text/plain';

describe('revisions recorded through the memory backend', () => {
    let db: Database;
    let clock: Date;
    let backend: MemoryToolBackend;

    function revisions(): { path: string, content: string, tags: string, cause: string, createdAt: string, sourceUpdatedAt: string }[] {
        return db.query<{ path: string, content: string, tags: string, cause: string, createdAt: string, sourceUpdatedAt: string }, []>(
            'SELECT path, content, tags, cause, created_at AS createdAt, source_updated_at AS sourceUpdatedAt FROM memory_revisions ORDER BY id'
        ).all();
    }

    beforeEach(() => {
        db = createTestDatabase();
        clock = new Date(T0);
        backend = new MemoryToolBackend(db, { now: () => clock });
    });

    afterEach(() => {
        db.close();
    });

    test.each(['identity', 'state', 'users'])('overwriting a /%s/ memory with different content records the old one, with its tags and times', async (namespace) => {
        const path = createMemoryPath(`/${namespace}/a`);
        await backend.create({ path, content: 'one', contentType: TEXT, tags: new Set(['B', 'a']) });
        clock = new Date(T1);

        await backend.create({ path, content: 'two', contentType: TEXT, tags: new Set(['c']) });

        expect(revisions()).toEqual([{ path, content: 'one', tags: '["a","b"]', cause: 'update', createdAt: T0, sourceUpdatedAt: T0 }]);
    });

    test('an update of the content records the old content and the updatedAt it had', async () => {
        const path = createMemoryPath('/state/a');
        await backend.create({ path, content: 'one', contentType: TEXT, tags: new Set(['t']) });
        clock = new Date(T1);
        await backend.update(path, { content: 'two', tags: new Set(['u']) });
        await backend.update(path, { content: 'three' });

        expect(revisions().map(row => [row.content, row.tags, row.sourceUpdatedAt])).toEqual([['one', '["t"]', T0], ['two', '["u"]', T1]]);
    });

    test('rewriting the same content, and every other kind of write, records nothing', async () => {
        const path = createMemoryPath('/state/a');
        await backend.create({ path, content: 'one', contentType: TEXT, tags: new Set(['t']) });
        await backend.create({ path, content: 'one', contentType: TEXT, metadata: { m: 1 } });
        await backend.update(path, { content: 'one', metadata: { m: 2 }, tags: new Set(['u']), ttl: createEpochSeconds(Date.parse(T1) / 1000) });
        await backend.update(path, { metadata: { m: 3 } });
        await backend.updateTags(path, { addTags: ['x'], removeTags: ['u'] });
        await backend.recordMemoryAccess([path], new Date(T1));

        expect(revisions()).toEqual([]);
    });

    test('a delete records the memory with its tags as a delete', async () => {
        const path = createMemoryPath('/users/u1');
        await backend.create({ path, content: 'profile', contentType: TEXT, tags: new Set(['p']) });

        await backend.delete(path);

        expect(revisions()).toEqual([{ path, content: 'profile', tags: '["p"]', cause: 'delete', createdAt: T0, sourceUpdatedAt: T0 }]);
    });

    test('an events memory has no history', async () => {
        const path = createMemoryPath('/events/2026/day');
        await backend.create({ path, content: 'one', contentType: TEXT });
        await backend.create({ path, content: 'two', contentType: TEXT });
        await backend.update(path, { content: 'three' });
        await backend.delete(path);

        expect(revisions()).toEqual([]);
    });

    test('overwriting an expired row that is not yet pruned records its content as an update', async () => {
        const path = createMemoryPath('/state/a');
        await backend.create({ path, content: 'old', contentType: TEXT, ttl: createEpochSeconds(Date.parse(T0) / 1000) });

        await backend.create({ path, content: 'new', contentType: TEXT });

        expect(revisions().map(row => [row.content, row.cause])).toEqual([['old', 'update']]);
    });

    test('the expiry job removing an expired memory records it as a delete, and an unexpired or events one not', async () => {
        await backend.create({ path: createMemoryPath('/state/gone'), content: 'gone', contentType: TEXT, ttl: createEpochSeconds(50) });
        await backend.create({ path: createMemoryPath('/state/kept'), content: 'kept', contentType: TEXT, ttl: createEpochSeconds(5000) });
        await backend.create({ path: createMemoryPath('/events/gone'), content: 'event', contentType: TEXT, ttl: createEpochSeconds(50) });

        createExpiryJob({ db, now: () => 100_000, hooks: { deleteExpiredOutbox: () => 0 }, logger: { error: jest.fn(), info: jest.fn() } }).runOnce();

        expect(revisions().map(row => [row.path, row.content, row.cause])).toEqual([['/state/gone', 'gone', 'delete']]);
    });
});
