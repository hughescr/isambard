import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test';
import { strictEqual } from 'node:assert';
import { createTestDatabase } from '../../helpers/sqlite-test-db';
import { mockLogger } from '../../setup';
import * as agent from '@/agent';
import { createStorageLayer, EMBEDDING_BATCH_SIZE, type CreateStorageLayerOptions, type StorageEmbedder, type StorageLayer } from '@/app/storage-layer';
import { DatabaseOpenRefusedError, TransactionRollbackFailedError } from '@/errors';
import { OutboxBackend } from '@/services';
import * as storage from '@/storage';

const dbPath = ':memory:';
const vectorIndexConfig = { enabled: true, modelSlug: '4b', modelQuant: 'Q4_K_M' } as const;
const memoryPath = storage.createMemoryPath('/identity/test');
const memory = {
    path: memoryPath, content: 'text', contentType: storage.createContentType('text/plain'), metadata: {},
};
const vector = new Uint8Array(storage.PACKED_EMBEDDING_BYTES).fill(7);

function fakeEmbedder() {
    return {
        slug:   '0.6b',
        quant:  'Q8_0',
        encode: mock((_texts: readonly string[]) => Promise.resolve({ data: vector })),
        close:  mock(() => Promise.resolve()),
    } satisfies StorageEmbedder;
}

function vectorIds(db: Database): number[] {
    return db.query<{ memory_id: number }, []>('SELECT memory_id FROM memory_vec ORDER BY memory_id').all().map(row => row.memory_id);
}

function fakeJournal(flush: agent.SessionJournal['flush']): agent.SessionJournal {
    return { flush, append: mock(), readSince: mock(async () => []) };
}

describe('createStorageLayer', () => {
    let db: Database;
    let layer: StorageLayer | undefined;

    async function create(options: Partial<CreateStorageLayerOptions> = {}): Promise<StorageLayer> {
        layer = await createStorageLayer({ storageConfig: { dbPath }, ...options });
        return layer;
    }

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(100_987);
        db = createTestDatabase();
        layer = undefined;
        spyOn(storage, 'openExistingDatabase').mockImplementation((path) => {
            strictEqual(path, dbPath);
            return db;
        });
        mockLogger.info.mockClear();
        mockLogger.error.mockClear();
        mockLogger.warn.mockClear();
    });

    afterEach(async () => {
        await Promise.allSettled([layer?.close()]);
        jest.restoreAllMocks();
        jest.useRealTimers();
        db.close();
        mockLogger.info.mockClear();
        mockLogger.error.mockClear();
        mockLogger.warn.mockClear();
    });

    test('selects the library before opening the configured database and exposes its stores', async () => {
        const order: string[] = [];
        const library = { outcome: 'default' } as const;
        const select = spyOn(storage, 'selectSqliteLibrary').mockImplementation(() => {
            order.push('select');
            return library;
        });
        const open = spyOn(storage, 'openExistingDatabase').mockImplementation((path) => {
            expect(path).toBe(dbPath);
            order.push('open');
            return db;
        });

        const load = spyOn(storage, 'loadVecExtension').mockReturnValue({ ok: false, error: new RangeError('test extension disabled') });
        const result = await create({ vectorIndexConfig });

        expect(load).toHaveBeenCalledWith(db);
        expect(order).toEqual(['select', 'open']);
        expect(select).toHaveBeenCalledWith();
        expect(open).toHaveBeenCalledWith(dbPath);
        expect(mockLogger.info.mock.calls).toEqual([
            [{ library, msg: 'SQLite library selected' }],
            [{ msg: 'Keyword index built' }],
            [{ msg: 'Revision keyword index built' }],
            ['Memory system initialized with SQLite: :memory:'],
        ]);
        expect(result.db).toBe(db);
        expect(result.memoryBackend).toBeInstanceOf(storage.MemoryToolBackend);
        expect(result.contactBackend).toBeInstanceOf(storage.ContactBackend);
        expect(result.outboxBackend).toBeInstanceOf(OutboxBackend);
        expect(result.sessionJournalBackend).toBeInstanceOf(storage.SessionJournalBackend);
        expect(result.operationalStateStore).toBeInstanceOf(storage.OperationalStateBackend);
        await result.operationalStateStore.put({ owner: 'discord', name: 'checkpoint' }, 42);
        expect(db.query('SELECT owner, name, content FROM operational_state').values()).toEqual([['discord', 'checkpoint', '42']]);
    });

    test('propagates the original DatabaseOpenRefusedError without building any stores', async () => {
        const refusal = new DatabaseOpenRefusedError(dbPath, 'schema-too-new', 'unsupported version');
        spyOn(storage, 'openExistingDatabase').mockImplementation(() => {
            throw refusal;
        });
        const expiry = spyOn(storage, 'createExpiryJob');
        const close = spyOn(db, 'close');

        await expect(create()).rejects.toBe(refusal);
        expect(expiry).not.toHaveBeenCalled();
        expect(close).not.toHaveBeenCalled();
    });

    test('builds the keyword index on the open connection even with vectors off, and logs it once', async () => {
        db.run("INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at) VALUES ('/state/old', 'glacier', 'text/plain', 'h', 't', 't')");
        const ensure = spyOn(storage, 'ensureMemoryFts');
        const result = await create();

        expect(ensure).toHaveBeenCalledWith(db);
        expect(storage.inspectMemoryFts(db).missing).toEqual([]);
        expect(storage.searchMemoryKeywords(result.db, { query: 'glacier', limit: 5, nowSeconds: 0 }).map(hit => hit.path)).toEqual([storage.createMemoryPath('/state/old')]);
        expect(mockLogger.info.mock.calls.filter(([entry]) => (entry as { msg?: string }).msg === 'Keyword index built')).toHaveLength(1);
        await result.memoryBackend.create(memory);
        expect(storage.searchMemoryKeywords(result.db, { query: 'text', limit: 5, nowSeconds: 0 }).map(hit => hit.path)).toEqual([memoryPath]);
    });

    test('does not log a build when both indexes are already complete', async () => {
        storage.ensureMemoryFts(db);
        storage.ensureMemoryRevisionsFts(db);
        await create();

        expect(mockLogger.info.mock.calls).toEqual([['Memory system initialized with SQLite: :memory:']]);
    });

    test('builds the revision keyword index on the open connection, indexing the revisions already kept, and logs it once', async () => {
        db.run("INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at) VALUES ('/state/old', 'glacier', 'text/plain', 'h', 't', 't')");
        db.run("UPDATE memories SET content = 'volcano' WHERE path = '/state/old'");
        storage.ensureMemoryFts(db);
        const ensure = spyOn(storage, 'ensureMemoryRevisionsFts');
        const result = await create();

        expect(ensure).toHaveBeenCalledWith(db);
        expect(storage.inspectMemoryRevisionsFts(db).missing).toEqual([]);
        expect(storage.listRevisions(result.db, { query: 'glacier', limit: 5, nowSeconds: 0 }).map(entry => entry.path)).toEqual([storage.createMemoryPath('/state/old')]);
        expect(mockLogger.info.mock.calls.filter(([entry]) => (entry as { msg?: string }).msg === 'Revision keyword index built')).toHaveLength(1);
        await result.memoryBackend.create({ ...memory, path: storage.createMemoryPath('/state/old'), content: 'tundra' });
        expect(storage.listRevisions(result.db, { query: 'volcano', limit: 5, nowSeconds: 0 })).toHaveLength(1);
    });

    test('ensures the revision index after the live one and before the vector extension loads', async () => {
        const order: string[] = [];
        const realLive = storage.ensureMemoryFts;
        const realRevisions = storage.ensureMemoryRevisionsFts;
        spyOn(storage, 'ensureMemoryFts').mockImplementation((connection) => {
            order.push('fts');
            return realLive(connection);
        });
        spyOn(storage, 'ensureMemoryRevisionsFts').mockImplementation((connection) => {
            order.push('revisions');
            return realRevisions(connection);
        });
        spyOn(storage, 'loadVecExtension').mockImplementation(() => {
            order.push('vec');
            return { ok: false, error: new RangeError('test extension disabled') };
        });
        await create({ vectorIndexConfig });

        expect(order).toEqual(['fts', 'revisions', 'vec']);
    });

    test('fails startup and closes the database when the revision keyword index cannot be ensured', async () => {
        const failure = new RangeError('fts5 unavailable');
        spyOn(storage, 'ensureMemoryRevisionsFts').mockImplementation(() => {
            throw failure;
        });
        const expiry = spyOn(storage, 'createExpiryJob');
        const load = spyOn(storage, 'loadVecExtension');

        await expect(create({ vectorIndexConfig })).rejects.toBe(failure);
        expect(expiry).not.toHaveBeenCalled();
        expect(load).not.toHaveBeenCalled();
        expect(() => db.query('SELECT 1').get()).toThrow('closed');
    });

    test('ensures the keyword index before the vector extension loads', async () => {
        const order: string[] = [];
        const realEnsure = storage.ensureMemoryFts;
        spyOn(storage, 'ensureMemoryFts').mockImplementation((connection) => {
            order.push('fts');
            return realEnsure(connection);
        });
        spyOn(storage, 'loadVecExtension').mockImplementation(() => {
            order.push('vec');
            return { ok: false, error: new RangeError('test extension disabled') };
        });
        await create({ vectorIndexConfig });

        expect(order).toEqual(['fts', 'vec']);
    });

    test('fails startup and closes the database when the keyword index cannot be ensured', async () => {
        const failure = new RangeError('fts5 unavailable');
        spyOn(storage, 'ensureMemoryFts').mockImplementation(() => {
            throw failure;
        });
        const expiry = spyOn(storage, 'createExpiryJob');
        const load = spyOn(storage, 'loadVecExtension');

        await expect(create({ vectorIndexConfig })).rejects.toBe(failure);
        expect(expiry).not.toHaveBeenCalled();
        expect(load).not.toHaveBeenCalled();
        expect(() => db.query('SELECT 1').get()).toThrow('closed');
    });

    test('binds each journal to the shared backend, its role, clock and logger and awaits all flushes', async () => {
        const makeJournal = spyOn(agent, 'createSessionJournal');
        const conversation = Promise.withResolvers<void>();
        const perch = Promise.withResolvers<void>();
        const conversationJournal = fakeJournal(mock(() => conversation.promise));
        const perchJournal = fakeJournal(mock(() => perch.promise));
        makeJournal.mockReturnValueOnce(conversationJournal).mockReturnValueOnce(perchJournal);
        const result = await create();

        expect(result.createJournal('conversation', agent.systemClock)).toBe(conversationJournal);
        expect(result.createJournal('perch', agent.systemClock)).toBe(perchJournal);
        expect(makeJournal).toHaveBeenCalledTimes(2);
        expect(makeJournal).toHaveBeenNthCalledWith(1, { backend: result.sessionJournalBackend, role: 'conversation', clock: agent.systemClock, logger: mockLogger });
        expect(makeJournal).toHaveBeenNthCalledWith(2, { backend: result.sessionJournalBackend, role: 'perch', clock: agent.systemClock, logger: mockLogger });

        const settled = mock();
        const flushing = result.flushJournals().then(settled);
        expect(conversationJournal.flush).toHaveBeenCalledWith();
        expect(perchJournal.flush).toHaveBeenCalledWith();
        conversation.reject(new Error('first journal flush failed'));
        await Promise.resolve();
        expect(settled).not.toHaveBeenCalled();
        perch.resolve();
        await flushing;
        expect(settled).toHaveBeenCalledWith(undefined);
    });

    test('journal and role-bound resume stores persist against the shared connection', async () => {
        const result = await create();
        const entry = { type: 'session_ended', at: new Date(100_000), sessionId: 'sdk-session' } as const;
        const conversationJournal = result.createJournal('conversation', agent.systemClock);
        const perchJournal = result.createJournal('perch', agent.systemClock);
        const conversationResume = result.createResumeStore('conversation');
        const perchResume = result.createResumeStore('perch');

        conversationJournal.append(entry);
        await result.flushJournals();
        await expect(conversationJournal.readSince(0)).resolves.toEqual([entry]);
        await expect(perchJournal.readSince(0)).resolves.toEqual([]);
        const conversationId = '12345678-1234-1234-8234-123456789012';
        const perchId = '87654321-1234-1234-8234-123456789012';
        await conversationResume.save(conversationId);
        await perchResume.save(perchId);
        expect(db.query('SELECT role, session_id FROM session_resume ORDER BY role').values()).toEqual([
            ['conversation', conversationId], ['perch', perchId],
        ]);
    });

    test.each(['no config', 'disabled'] as const)('leaves vectors off with %s, using the default library', async (condition) => {
        const select = spyOn(storage, 'selectSqliteLibrary');
        const load = spyOn(storage, 'loadVecExtension');
        const makeWorker = spyOn(storage, 'createEmbeddingWorker');
        const makeExpiry = spyOn(storage, 'createExpiryJob');
        const result = await create({
            vectorIndexConfig: condition === 'no config' ? undefined : { ...vectorIndexConfig, enabled: false },
            embedder:          fakeEmbedder(),
        });

        expect(result.vectors).toBeUndefined();
        expect(select).not.toHaveBeenCalled();
        expect(load).not.toHaveBeenCalled();
        expect(makeWorker).not.toHaveBeenCalled();
        expect(makeExpiry.mock.calls[0]?.[0].hooks).toEqual({ deleteExpiredApprovedActions: expect.any(Function), deleteExpiredOutbox: expect.any(Function) });
        expect(mockLogger.info.mock.calls).toEqual([[{ msg: 'Keyword index built' }], [{ msg: 'Revision keyword index built' }], ['Memory system initialized with SQLite: :memory:']]);
    });

    test.each(['explicit delete', 'expiry'])('without an embedder, ensures vector tables and cleans up by %s', async (mode) => {
        const makeWorker = spyOn(storage, 'createEmbeddingWorker');
        const makeExpiry = spyOn(storage, 'createExpiryJob');
        const result = await create({ vectorIndexConfig });

        expect(result.vectors).toBeUndefined();
        expect(makeWorker).not.toHaveBeenCalled();
        expect(makeExpiry.mock.calls[0]?.[0].hooks).toEqual({ deleteExpiredApprovedActions: expect.any(Function), deleteExpiredOutbox: expect.any(Function), deleteMemoryVectors: expect.any(Function) });
        expect(vectorIds(db)).toEqual([]);
        await result.memoryBackend.create(mode === 'expiry' ? { ...memory, ttl: storage.createEpochSeconds(100) } : memory);
        db.run("INSERT INTO memory_vec(memory_id, namespace, embedding) VALUES (1, 'identity', vec_bit(?))", [vector]);
        db.run("INSERT INTO memory_embeddings(memory_id, content_hash, model) VALUES (1, 'hash', 'model')");
        expect(vectorIds(db)).toEqual([1]);
        if(mode === 'expiry') {
            expect(result.expiryJob.runOnce()).toMatchObject({ deleted: { memories: 1 }, failed: [] });
        } else {
            await expect(result.memoryBackend.delete(memoryPath)).resolves.toMatchObject(memory);
        }
        expect(vectorIds(db)).toEqual([]);
        expect(db.query('SELECT memory_id FROM memory_embeddings').values()).toEqual([]);
        expect(mockLogger.error).not.toHaveBeenCalled();
    });

    /** Stops construction at the memory backend, which receives the hooks under test, and returns the deps it was given. */
    async function memoryBackendDeps(options: Partial<CreateStorageLayerOptions>): Promise<storage.MemoryToolBackendDeps | undefined> {
        const stop = new RangeError('stopped at the memory backend');
        let received: storage.MemoryToolBackendDeps | undefined;
        // @ts-expect-error - Replace the constructor with a recording test double.
        spyOn(storage, 'MemoryToolBackend').mockImplementation((_db: Database, deps?: storage.MemoryToolBackendDeps) => {
            received = deps;
            throw stop;
        });
        await expect(create(options)).rejects.toBe(stop);
        return received;
    }

    test('without an embedder, the memory backend gets the vector delete hook and no embedding wake hook at all', async () => {
        const deps = await memoryBackendDeps({ vectorIndexConfig });

        expect(deps).toBeDefined();
        expect(deps?.deleteMemoryVector).toBeFunction();
        expect(Object.hasOwn(deps ?? {}, 'wakeEmbeddingWorker')).toBe(false);
    });

    test('with an embedder, the memory backend gets a wake hook that wakes the embedding worker', async () => {
        const wake = mock();
        spyOn(storage, 'createEmbeddingWorker').mockReturnValue({ close: mock(async () => undefined), wake, runPass: mock(async () => undefined) });
        const deps = await memoryBackendDeps({ vectorIndexConfig, embedder: fakeEmbedder() });

        expect(deps?.wakeEmbeddingWorker).toBeFunction();
        deps?.wakeEmbeddingWorker?.();
        expect(wake).toHaveBeenCalledTimes(1);
    });

    test('logs the failed extension load once and retains working storage without vector hooks', async () => {
        const error = new Error('extension unavailable');
        const load = spyOn(storage, 'loadVecExtension').mockReturnValue({ ok: false, error });
        const ensure = spyOn(storage, 'ensureVecTables');
        const makeWorker = spyOn(storage, 'createEmbeddingWorker');
        const deleteVector = spyOn(storage, 'deleteMemoryVector');
        const deleteVectors = spyOn(storage, 'deleteMemoryVectors');
        const identityWrite = mock();
        const result = await create({ vectorIndexConfig, embedder: fakeEmbedder(), onIdentityWrite: identityWrite });

        expect(load).toHaveBeenCalledWith(db);
        expect(ensure).not.toHaveBeenCalled();
        expect(makeWorker).not.toHaveBeenCalled();
        expect(deleteVector).not.toHaveBeenCalled();
        expect(deleteVectors).not.toHaveBeenCalled();
        expect(result.vectors).toBeUndefined();
        expect(mockLogger.error.mock.calls).toEqual([
            [{ error, msg: 'sqlite-vec failed to load — semantic search and embedding disabled for this session' }],
        ]);
        await result.memoryBackend.create(memory);
        expect(identityWrite).toHaveBeenCalledWith();
        await expect(result.memoryBackend.get(memoryPath)).resolves.toMatchObject(memory);
        await expect(result.memoryBackend.delete(memoryPath)).resolves.toMatchObject(memory);
        await result.memoryBackend.create({ ...memory, ttl: storage.createEpochSeconds(100) });
        expect(result.expiryJob.runOnce()).toMatchObject({ deleted: { memories: 1 }, failed: [] });
        expect(db.query("SELECT name FROM sqlite_master WHERE name IN ('memory_embeddings', 'memory_vec')").values()).toEqual([]);
        expect(mockLogger.error).toHaveBeenCalledTimes(1);
    });

    test('sets up vector tables, worker and memory callbacks with the loaded model and batch size', async () => {
        const embedder = fakeEmbedder();
        const ensure = spyOn(storage, 'ensureVecTables');
        const makeWorker = spyOn(storage, 'createEmbeddingWorker');
        const deleteVector = spyOn(storage, 'deleteMemoryVector');
        const result = await create({ vectorIndexConfig, embedder });
        const activeModel = storage.ggufFilename(embedder.slug, embedder.quant);
        const ready = result.vectors!.db;
        const worker = result.vectors!.worker;
        const wake = spyOn(worker, 'wake');
        expect(ready.db).toBe(db);
        expect(makeWorker).toHaveReturnedWith(worker);
        expect(result.vectors).toEqual({ db: ready, activeModel, worker });
        expect(ensure).toHaveBeenCalledWith(ready, expect.any(Function));
        expect(deleteVector).toHaveBeenCalledWith(ready);
        expect(EMBEDDING_BATCH_SIZE).toBe(16);
        expect(makeWorker).toHaveBeenCalledWith({ db: ready, embedder, activeModel, logger: mockLogger, batchSize: 16, nowSeconds: expect.any(Function) });
        expect(makeWorker.mock.calls[0]?.[0].nowSeconds()).toBe(100);
        jest.setSystemTime(2_000_000);
        expect(makeWorker.mock.calls[0]?.[0].nowSeconds()).toBe(2000);
        jest.setSystemTime(100_987);
        expect(mockLogger.info).toHaveBeenCalledWith({ activeModel, msg: 'Vector store ready' });
        expect(vectorIds(db)).toEqual([]);

        await result.memoryBackend.create(memory);
        expect(wake).toHaveBeenCalledWith();
        await worker.runPass();
        expect(vectorIds(db)).toEqual([1]);
        await result.memoryBackend.delete(memoryPath);
        expect(vectorIds(db)).toEqual([]);
        await result.close();
        expect(embedder.close).toHaveBeenCalledWith();
    });

    test('constructs but does not start expiry; a pass deletes outbox and memory vectors then wakes the worker', async () => {
        const makeExpiry = spyOn(storage, 'createExpiryJob');
        const deleteVectors = spyOn(storage, 'deleteMemoryVectors');
        const expireOutbox = spyOn(OutboxBackend.prototype, 'deleteExpired');
        db.run("INSERT INTO outbox(service, priority, dedupe_key, item, expires_at) VALUES ('discord', 0, 'old', '{}', 100)");
        const result = await create({ vectorIndexConfig, embedder: fakeEmbedder() });
        const worker = result.vectors!.worker;
        const wake = spyOn(worker, 'wake').mockImplementation(() => undefined);
        await result.memoryBackend.create(memory);
        await worker.runPass();
        db.run('UPDATE memories SET expires_at = 100');
        wake.mockClear();

        expect(makeExpiry).toHaveBeenCalledWith({
            db,
            now:   expect.any(Function),
            hooks: {
                deleteExpiredApprovedActions: expect.any(Function),
                deleteExpiredOutbox:          expect.any(Function),
                deleteMemoryVectors:          expect.any(Function),
                afterPass:                    expect.any(Function),
            },
            logger: mockLogger,
        });
        expect(makeExpiry.mock.calls[0]?.[0].now()).toBe(100_987);
        expect(expireOutbox).not.toHaveBeenCalled();
        expect(deleteVectors).toHaveBeenCalledWith(result.vectors!.db);
        expect(vectorIds(db)).toEqual([1]);
        expect(jest.getTimerCount()).toBe(0);

        wake.mockImplementation(() => {
            expect(vectorIds(db)).toEqual([]);
            expect(db.query('SELECT id FROM memories').values()).toEqual([]);
            expect(db.query('SELECT seq FROM outbox').values()).toEqual([]);
        });
        expect(result.expiryJob.runOnce()).toMatchObject({ deleted: { memories: 1, outbox: 1 }, failed: [] });
        expect(expireOutbox).toHaveBeenCalledWith(100);
        expect(wake).toHaveBeenCalledWith();
    });

    test('an expiry pass keeps an approved action that is not finished and deletes one that is', async () => {
        const insert = db.query(`INSERT INTO approved_actions (id, state, type, params, approval_channel_id, approval_message_id, first_claimed_at, created_at, updated_at, expires_at)
            VALUES ($id, $state, 'bsky_reply', '{}', '1283746501928374650', '1419283746501928374', $at, $at, $at, 100)`);
        const at = '1970-01-01T00:00:00.000Z';
        insert.run({ id: 'aaaaaaaa-1111-4222-8333-444444444444', state: 'approved', at });
        insert.run({ id: 'bbbbbbbb-1111-4222-8333-444444444444', state: 'executed', at });
        const result = await create();

        expect(result.expiryJob.runOnce()).toMatchObject({ deleted: { approved_actions: 1 }, failed: [] });
        expect(db.query('SELECT state FROM approved_actions').values()).toEqual([['approved']]);
    });

    test('an aborted expiry delete rolls back the vector and keeps its memory and bookkeeping', async () => {
        const result = await create({ vectorIndexConfig, embedder: fakeEmbedder() });
        await result.memoryBackend.create(memory);
        await result.vectors!.worker.runPass();
        db.run('UPDATE memories SET expires_at = 100');
        db.run(`CREATE TRIGGER block_expiry AFTER DELETE ON memories BEGIN
                SELECT CASE WHEN EXISTS (SELECT 1 FROM memory_vec WHERE memory_id = OLD.id)
                    THEN RAISE(ABORT, 'vector delete was skipped')
                    ELSE RAISE(ABORT, 'expiry test refusal')
                END; END`);
        expect(vectorIds(db)).toEqual([1]);

        expect(result.expiryJob.runOnce()).toMatchObject({ failed: ['memories'] });
        expect(mockLogger.error).toHaveBeenCalledWith({
            error: expect.objectContaining({ message: 'expiry test refusal' }),
            table: 'memories',
            msg:   'Expiry job could not delete expired rows; continuing with the other tables',
        });
        expect(db.query('SELECT id FROM memories').values()).toEqual([[1]]);
        expect(db.query('SELECT memory_id FROM memory_embeddings').values()).toEqual([[1]]);
        expect(vectorIds(db)).toEqual([1]);
    });

    test.each([false, true])('stops expiry, closes the worker and embedder once, then closes the DB (worker rejects: %s)', async (reject) => {
        const order: string[] = [];
        const embedder = fakeEmbedder();
        const embeddingClosed = Promise.withResolvers<void>();
        const closeAttempted = Promise.withResolvers<void>();
        const failure = new Error('embedder close failed');
        const reportClose = mock(() => {
            order.push('report');
        });
        embedder.close.mockImplementation(() => {
            order.push('embedder');
            closeAttempted.resolve();
            return embeddingClosed.promise;
        });
        const openWorker = spyOn(storage, 'createEmbeddingWorker');
        const result = await create({ vectorIndexConfig, embedder, onWorkerEmbedderCloseAttempt: reportClose });
        const worker = result.vectors!.worker;
        const closeWorker = worker.close;
        spyOn(worker, 'close').mockImplementation(() => {
            order.push('worker');
            return closeWorker();
        });
        spyOn(result.expiryJob, 'stop').mockImplementation(() => {
            order.push('expiry');
        });
        const closeDb = db.close.bind(db);
        spyOn(db, 'close').mockImplementation(() => {
            order.push('database');
            closeDb();
        });
        try {
            const encoded = await openWorker.mock.calls[0]?.[0].embedder.encode(['test']);
            expect(encoded).toEqual({ data: vector });
            expect(embedder.encode).toHaveBeenCalledWith(['test']);

            const closing = result.close();
            const outcome = closing.then(() => ({ closed: true })).catch((error: unknown) => ({ error }));
            expect(result.close()).toBe(closing);
            await Promise.race([closeAttempted.promise, outcome]);
            expect(order).toEqual(['expiry', 'worker', 'report', 'embedder']);
            if(reject) {
                embeddingClosed.reject(failure);
                await expect(outcome).resolves.toEqual({ error: failure });
            } else {
                embeddingClosed.resolve();
                await expect(outcome).resolves.toEqual({ closed: true });
            }
            expect(result.close()).toBe(closing);
            expect(order).toEqual(['expiry', 'worker', 'report', 'embedder', 'database']);
            expect(() => db.query('SELECT 1').get()).toThrow('closed');
        } finally {
            embeddingClosed.resolve();
        }
    });

    test('reports the attempted close and still closes SQLite if the supplied embedder has no close method', async () => {
        const incomplete = fakeEmbedder();
        // Model a malformed dependency supplied by untyped code.
        Reflect.deleteProperty(incomplete, 'close');
        const reportClose = mock();
        const result = await create({ vectorIndexConfig, embedder: incomplete, onWorkerEmbedderCloseAttempt: reportClose });

        await expect(result.close()).rejects.toBeInstanceOf(TypeError);
        expect(reportClose).toHaveBeenCalledTimes(1);
        expect(() => db.query('SELECT 1').get()).toThrow('closed');
    });

    test.each(['vector tables', 'worker'] as const)('failed %s setup rolls back table creation and leaves usable storage without vector hooks', async (stage) => {
        const error = new RangeError(`${stage} setup failed`);
        const makeWorker = spyOn(storage, 'createEmbeddingWorker');
        if(stage === 'vector tables') {
            const run = db.run.bind(db);
            spyOn(db, 'run').mockImplementation((sql, ...bindings) => {
                if(sql.startsWith('CREATE TABLE IF NOT EXISTS memory_embeddings')) {
                    expect(vectorIds(db)).toEqual([]);
                    throw error;
                }
                return run(sql, ...bindings);
            });
        } else {
            makeWorker.mockImplementation(() => {
                expect(vectorIds(db)).toEqual([]);
                throw error;
            });
        }
        const deleteVector = spyOn(storage, 'deleteMemoryVector');
        const deleteVectors = spyOn(storage, 'deleteMemoryVectors');
        const embedder = fakeEmbedder();
        const result = await create({ vectorIndexConfig, embedder });

        expect(result.vectors).toBeUndefined();
        expect(makeWorker).toHaveBeenCalledTimes(stage === 'worker' ? 1 : 0);
        expect(deleteVector).not.toHaveBeenCalled();
        expect(deleteVectors).not.toHaveBeenCalled();
        expect(embedder.close).not.toHaveBeenCalled();
        expect(mockLogger.error.mock.calls).toEqual([
            [{ error, msg: 'sqlite-vec setup failed — semantic search and embedding disabled for this session' }],
        ]);
        expect(db.inTransaction).toBe(false);
        expect(db.query("SELECT name FROM sqlite_schema WHERE name GLOB 'memory_vec*' OR name = 'memory_embeddings'").values()).toEqual([]);
        await result.memoryBackend.create(memory);
        await expect(result.memoryBackend.delete(memoryPath)).resolves.toMatchObject(memory);
    });

    test('refuses to keep using the connection when vector setup cannot roll back', async () => {
        const error = new RangeError('vector setup failed');
        const rollbackError = new RangeError('rollback failed');
        const run = db.run.bind(db);
        spyOn(db, 'run').mockImplementation((sql, ...bindings) => {
            if(sql === 'ROLLBACK') {
                throw rollbackError;
            }
            return run(sql, ...bindings);
        });
        spyOn(storage, 'createEmbeddingWorker').mockImplementation(() => {
            throw error;
        });
        const expiry = spyOn(storage, 'createExpiryJob');
        const starting = create({ vectorIndexConfig, embedder: fakeEmbedder() });

        await expect(starting).rejects.toBeInstanceOf(TransactionRollbackFailedError);
        // toMatchObject does not compare nested Error values, so each is checked with toHaveProperty.
        await expect(starting).rejects.toHaveProperty('cause', error);
        await expect(starting).rejects.toHaveProperty('context', { rollbackError });
        expect(expiry).not.toHaveBeenCalled();
        expect(() => db.query('SELECT 1').get()).toThrow('closed');
    });

    test('failed worker setup keeps preexisting vectors and bookkeeping intact', async () => {
        const ready = storage.loadVecExtension(db);
        if(!ready.ok) {
            throw ready.error;
        }
        storage.ensureVecTables(ready);
        await new storage.MemoryToolBackend(db).create(memory);
        db.run("INSERT INTO memory_vec(memory_id, namespace, embedding) VALUES (1, 'identity', vec_bit(?))", [vector]);
        db.run("INSERT INTO memory_embeddings(memory_id, content_hash, model) VALUES (1, 'hash', 'model')");
        const error = new RangeError('worker setup failed');
        spyOn(storage, 'createEmbeddingWorker').mockImplementation(() => {
            throw error;
        });
        const result = await create({ vectorIndexConfig, embedder: fakeEmbedder() });

        expect(result.vectors).toBeUndefined();
        expect(vectorIds(db)).toEqual([1]);
        expect(db.query('SELECT memory_id, content_hash, model FROM memory_embeddings').values()).toEqual([[1, 'hash', 'model']]);
        expect(mockLogger.error.mock.calls).toEqual([
            [{ error, msg: 'sqlite-vec setup failed — semantic search and embedding disabled for this session' }],
        ]);
    });

    test('failed memory backend construction before a worker exists still releases the database', async () => {
        const failure = new RangeError('memory backend setup failed');
        // @ts-expect-error - Replace the constructor with a failing test double.
        spyOn(storage, 'MemoryToolBackend').mockImplementation(() => {
            throw failure;
        });
        await expect(create()).rejects.toBe(failure);
        expect(() => db.query('SELECT 1').get()).toThrow('closed');
    });

    test.each([false, true])('awaits the worker before releasing the DB and preserves the construction error (cleanup rejects: %s)', async (reject) => {
        const failure = new Error('expiry construction failed');
        const cleanupError = new Error('cleanup failed');
        const release = Promise.withResolvers<void>();
        const embedder = fakeEmbedder();
        const closeWorker = mock(() => release.promise);
        spyOn(storage, 'createEmbeddingWorker').mockReturnValue({ close: closeWorker, wake: mock(), runPass: mock(async () => undefined) });
        spyOn(storage, 'createExpiryJob').mockImplementation(() => {
            throw failure;
        });
        const closeDb = spyOn(db, 'close');
        if(reject) {
            closeDb.mockImplementationOnce(() => {
                throw cleanupError;
            });
        }

        // Called directly, not through `create()`: a wrapper's extra await would let a rejection
        // that skipped the cleanup wait arrive after the release below and still see one close.
        const pending = createStorageLayer({ storageConfig: { dbPath }, vectorIndexConfig, embedder });
        // How many times the database had been closed when the construction failure reached the caller.
        const closesAtRejection = pending.catch(() => closeDb.mock.calls.length);
        expect(closeWorker).toHaveBeenCalledWith();
        expect(closeDb).not.toHaveBeenCalled();
        if(reject) {
            release.reject(cleanupError);
        } else {
            release.resolve();
        }
        await expect(pending).rejects.toBe(failure);
        expect(await closesAtRejection).toBe(1);
        expect(closeDb).toHaveBeenCalledWith();
    });
});
