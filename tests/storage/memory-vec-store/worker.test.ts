import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';
import { createTestDatabase } from '../../helpers/sqlite-test-db';
import { VectorIndexError } from '@/errors';
import { ggufFilename } from '@/storage/memory-vec/paths';
import { ensureVecTables, loadVecExtension, type VecDatabase } from '@/storage/memory-vec-store/vec-tables';
import { createEmbeddingWorker } from '@/storage/memory-vec-store/worker';

const model = ggufFilename('0.6b', 'Q8_0');
const alternate = ggufFilename('0.6b', 'Q4_K_M');
const FAILURE_SUMMARY = 'Some memories failed to embed; they stay pending until the next wake';
function vectors(texts: readonly string[]): { data: Uint8Array } {
    // Each slot is distinct, so an off-by-one slice or a reused backing buffer is detectable.
    const data = new Uint8Array(texts.length * 128);
    for(const [index, text] of texts.entries()) {
        data.fill(text.length, index * 128, (index + 1) * 128);
    }
    return { data };
}
function fixture() {
    return {
        encode: mock((texts: readonly string[]) => Promise.resolve(vectors(texts))),
        close:  mock(() => Promise.resolve()),
    };
}

describe('database-backed embedding worker', () => {
    let db: Database;
    let ready: VecDatabase;
    let embedder: ReturnType<typeof fixture>;
    let logger: { error: ReturnType<typeof mock<(entry: Record<string, unknown>) => void>> };
    let worker: ReturnType<typeof createEmbeddingWorker>;
    function create(activeModel = model, batchSize = 2) {
        return createEmbeddingWorker({ db: ready, embedder, activeModel, logger, batchSize, nowSeconds: () => 100 });
    }
    function add(path: string, content: string, expiry: number | null = null): void {
        db.run(`INSERT INTO memories(path,content,content_hash,content_type,created_at,updated_at,expires_at)
                VALUES(?,?,?,'text','created','updated',?)`, [path, content, `hash-${content}`, expiry]);
    }
    function indexed() {
        return db.query(`SELECT v.memory_id, v.namespace, hex(v.embedding), b.content_hash, b.model
                         FROM memory_vec v JOIN memory_embeddings b USING(memory_id) ORDER BY v.memory_id`).values();
    }
    function countRows(from: string): number {
        return db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${from}`).get()!.n;
    }
    /** How many memories that are live at second 100 have no vector of their present text by `activeModel`. */
    function pendingCount(activeModel: string): number {
        return countRows(`memories m WHERE (expires_at IS NULL OR expires_at > 100) AND NOT EXISTS (
            SELECT 1 FROM memory_embeddings b WHERE b.memory_id = m.id AND b.content_hash = m.content_hash AND b.model = '${activeModel}')`);
    }
    /** How many vectors belong to no memory. */
    function orphanCount(): number {
        return countRows('memory_vec WHERE memory_id NOT IN (SELECT id FROM memories)');
    }
    function expected(id: number, path: string, content: string, activeModel = model) {
        const bytes = vectors([`${path}\n${content}`]).data;
        return [id, path.split('/')[1], Buffer.from(bytes).toString('hex').toUpperCase(), `hash-${content}`, activeModel];
    }
    beforeEach(() => {
        db = createTestDatabase();
        const result = loadVecExtension(db);
        if(!result.ok) {
            throw result.error;
        }
        ready = result;
        ensureVecTables(ready);
        embedder = fixture();
        logger = { error: mock() };
        worker = create();
    });
    afterEach(async () => {
        await worker.close();
        jest.restoreAllMocks();
        db.close();
    });

    it('pages by id, embeds only live pending text in batches, then skips unchanged hashes', async () => {
        add('/state/a', 'a');
        add('/events/b', 'bee', 101);
        add('/state/c', 'expired', 100);
        add('/users/d', 'four');
        expect(pendingCount(model)).toBe(3);
        await worker.runPass();
        await worker.runPass();
        expect(embedder.encode.mock.calls).toEqual([[['/state/a\na', '/events/b\nbee']], [['/users/d\nfour']]]);
        expect(indexed()).toEqual([expected(1, '/state/a', 'a'), expected(2, '/events/b', 'bee'), expected(4, '/users/d', 'four')]);
        expect(pendingCount(model)).toBe(0);
    });

    it('replaces vectors for a changed hash or model, with exact bookkeeping', async () => {
        add('/state/a', 'a');
        await worker.runPass();
        db.run("UPDATE memories SET content='new', content_hash='hash-new'");
        expect(pendingCount(model)).toBe(1);
        await worker.runPass();
        expect(indexed()).toEqual([expected(1, '/state/a', 'new')]);
        await worker.close();
        embedder = fixture();
        const replacement = create(alternate);
        expect(pendingCount(alternate)).toBe(1);
        await replacement.runPass();
        await replacement.close();
        expect(indexed()).toEqual([expected(1, '/state/a', 'new', alternate)]);
        expect(pendingCount(alternate)).toBe(0);
    });

    it('drops deleted/recreated and changed-hash results; later ids wait for the next pass', async () => {
        add('/state/a', 'a');
        add('/state/b', 'b');
        embedder.encode.mockImplementationOnce((texts) => {
            expect(db.inTransaction).toBe(false);
            db.run('DELETE FROM memories WHERE id=1');
            add('/state/a', 'a');
            db.run("UPDATE memories SET content='changed', content_hash='hash-changed' WHERE id=2");
            return Promise.resolve(vectors(texts));
        });
        await worker.runPass();
        expect(indexed()).toEqual([]);
        expect(orphanCount()).toBe(0);
        expect(pendingCount(model)).toBe(2);
        await worker.runPass();
        expect(indexed()).toEqual([expected(2, '/state/b', 'changed'), expected(3, '/state/a', 'a')]);
    });

    it('does not fill a later page with new ids past the starting ceiling', async () => {
        for(const name of ['a', 'b', 'c']) {
            add(`/state/${name}`, name);
        }
        embedder.encode.mockImplementationOnce((texts) => {
            add('/state/d', 'd');
            return Promise.resolve(vectors(texts));
        });
        await worker.runPass();
        expect(embedder.encode.mock.calls).toEqual([[['/state/a\na', '/state/b\nb']], [['/state/c\nc']]]);
        expect(pendingCount(model)).toBe(1);
    });

    it('isolates a bad text from its batch and retries only the pending row on the next wake', async () => {
        const error = new Error('bad text');
        add('/state/good', 'ok');
        add('/state/bad', 'bad');
        add('/state/end', 'ok');
        embedder.encode.mockImplementation(texts => (texts.includes('/state/bad\nbad') ? Promise.reject(error) : Promise.resolve(vectors(texts))));
        await worker.runPass();
        expect(indexed()).toEqual([expected(1, '/state/good', 'ok'), expected(3, '/state/end', 'ok')]);
        expect(logger.error.mock.calls).toEqual([[{ failed: 1, firstIds: [2], error: new Error('bad text'), msg: FAILURE_SUMMARY }]]);
        expect(pendingCount(model)).toBe(1);
        embedder.encode.mockImplementation(texts => Promise.resolve(vectors(texts)));
        expect(() => worker.wake()).not.toThrow();
        await worker.runPass();
        expect(embedder.encode).toHaveBeenLastCalledWith(['/state/bad\nbad']);
        expect(pendingCount(model)).toBe(0);
    });

    it('logs a non-Error model rejection as text', async () => {
        add('/state/a', 'a');
        embedder.encode.mockRejectedValueOnce('embedding backend unavailable');

        await worker.runPass();

        expect(logger.error.mock.calls).toEqual([[{ failed: 1, firstIds: [1], error: 'embedding backend unavailable', msg: FAILURE_SUMMARY }]]);
        expect(pendingCount(model)).toBe(1);
    });

    it.each([127, 129])('logs and skips malformed output of %i bytes', async (length) => {
        add('/state/a', 'a');
        embedder.encode.mockResolvedValueOnce({ data: new Uint8Array(length) });
        await worker.runPass();
        expect(indexed()).toEqual([]);
        expect(logger.error.mock.calls).toEqual([[{ failed: 1, firstIds: [1], error: new VectorIndexError(`Expected 128 embedding bytes; got ${length}`), msg: FAILURE_SUMMARY }]]);
    });

    it.each([
        ['last', ['a', 'b', 'bad'], 3, [['/state/a\na', '/state/b\nb', '/state/bad\nbad'], ['/state/a\na'], ['/state/b\nb', '/state/bad\nbad'], ['/state/b\nb'], ['/state/bad\nbad']]],
        ['first', ['bad', 'a', 'b'], 1, [['/state/bad\nbad', '/state/a\na', '/state/b\nb'], ['/state/bad\nbad'], ['/state/a\na', '/state/b\nb']]],
    ])('isolates the bad text of an odd batch of three, bad text %s, by halving', async (_name, names, badId, calls) => {
        const bad = new Error('bad text');
        for(const name of names) {
            add(`/state/${name}`, name);
        }
        embedder.encode.mockImplementation(batch => (batch.includes('/state/bad\nbad') ? Promise.reject(bad) : Promise.resolve(vectors(batch))));
        const three = create(model, 3);
        await three.runPass();
        await three.close();
        expect(embedder.encode.mock.calls.map(([batch]) => batch)).toEqual(calls);
        expect(logger.error.mock.calls).toEqual([[{ failed: 1, firstIds: [badId], error: new Error('bad text'), msg: FAILURE_SUMMARY }]]);
        expect(indexed()).toHaveLength(2);
    });

    it('isolates a failed batch one half at a time: the second half waits for the first', async () => {
        add('/state/a', 'a');
        add('/state/bad', 'bad');
        const firstHalf = Promise.withResolvers<{ data: Uint8Array }>();
        embedder.encode.mockImplementation((texts) => {
            if(texts.length === 2) {
                return Promise.reject(new Error('whole batch'));
            }
            return texts[0] === '/state/a\na' ? firstHalf.promise : Promise.reject(new Error('bad text'));
        });
        const pass = worker.runPass();
        for(let turn = 0; turn < 20; turn++) {
            // eslint-disable-next-line no-await-in-loop -- let every microtask that could start the second half run
            await Promise.resolve();
        }
        expect(embedder.encode.mock.calls).toEqual([[['/state/a\na', '/state/bad\nbad']], [['/state/a\na']]]);
        firstHalf.resolve(vectors(['/state/a\na']));
        await pass;
        expect(embedder.encode).toHaveBeenCalledTimes(3);
        expect(indexed()).toEqual([expected(1, '/state/a', 'a')]);
    });

    it('walks all three pages with a broken embedder, logs once, and leaves every item pending', async () => {
        const error = new RangeError('first failed item');
        const otherError = new RangeError('model is down');
        for(const name of ['a', 'b', 'c', 'd', 'e']) {
            add(`/state/${name}`, name);
        }
        embedder.encode.mockImplementation(texts => Promise.reject(texts.length === 1 && texts[0] === '/state/a\na' ? error : otherError));
        await worker.runPass();
        const calls: [readonly string[]][] = [[['/state/a\na', '/state/b\nb']], [['/state/a\na']], [['/state/b\nb']],
            [['/state/c\nc', '/state/d\nd']], [['/state/c\nc']], [['/state/d\nd']], [['/state/e\ne']]];
        expect(embedder.encode.mock.calls).toEqual(calls);
        const summary = { failed: 5, firstIds: [1, 2, 3, 4, 5], error, msg: FAILURE_SUMMARY };
        expect(logger.error.mock.calls).toEqual([[summary]]);
        expect(indexed()).toEqual([]);
        expect(pendingCount(model)).toBe(5);
        await worker.runPass();
        expect(embedder.encode.mock.calls).toEqual([...calls, ...calls]);
        expect(logger.error.mock.calls).toEqual([[summary], [summary]]);
    });

    it('embeds a good item after sixteen permanently bad items in the same pass, with capped log IDs', async () => {
        const error = new RangeError('bad text');
        for(let index = 1; index <= 16; index++) {
            add(`/state/bad-${index}`, 'bad');
        }
        add('/state/good', 'good');
        embedder.encode.mockImplementation(texts => (texts[0] === '/state/good\ngood' ? Promise.resolve(vectors(texts)) : Promise.reject(error)));
        worker = create(model, 16);
        await worker.runPass();
        expect(embedder.encode).toHaveBeenCalledTimes(32);
        expect(embedder.encode).toHaveBeenLastCalledWith(['/state/good\ngood']);
        expect(indexed()).toEqual([expected(17, '/state/good', 'good')]);
        expect(pendingCount(model)).toBe(16);
        expect(logger.error.mock.calls).toEqual([[{ failed: 16, firstIds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], error, msg: FAILURE_SUMMARY }]]);
    });

    it('continues past a page where only some items failed', async () => {
        for(const name of ['a', 'bad', 'c', 'd', 'e']) {
            add(`/state/${name}`, name);
        }
        const error = new Error('bad text');
        embedder.encode.mockImplementation(texts => (texts.includes('/state/bad\nbad') ? Promise.reject(error) : Promise.resolve(vectors(texts))));
        await worker.runPass();
        expect(logger.error.mock.calls).toEqual([[{ failed: 1, firstIds: [2], error: new Error('bad text'), msg: FAILURE_SUMMARY }]]);
        expect(indexed().map(row => row[0])).toEqual([1, 3, 4, 5]);
        expect(pendingCount(model)).toBe(1);
    });

    it('a page that embeds but is not stored (deleted meanwhile) still counts as embedded', async () => {
        add('/state/a', 'a');
        add('/state/b', 'b');
        add('/state/c', 'c');
        embedder.encode.mockImplementationOnce((texts) => {
            db.run('DELETE FROM memories WHERE id IN (1, 2)');
            return Promise.resolve(vectors(texts));
        });
        await worker.runPass();
        expect(logger.error).not.toHaveBeenCalled();
        expect(embedder.encode).toHaveBeenCalledTimes(2);
        expect(indexed()).toEqual([expected(3, '/state/c', 'c')]);
    });

    it('pages in id order, whatever order SQLite would scan', async () => {
        db.run('PRAGMA reverse_unordered_selects = ON');
        for(const [id, name] of [[3, 'c'], [1, 'a'], [2, 'b']] as const) {
            db.run("INSERT INTO memories(id,path,content,content_hash,content_type,created_at,updated_at) VALUES(?,?,?,?,'text','created','updated')", [id, `/state/${name}`, name, `hash-${name}`]);
        }
        await worker.runPass();
        expect(embedder.encode.mock.calls).toEqual([[['/state/a\na', '/state/b\nb']], [['/state/c\nc']]]);
    });

    it('accepts a batch size of one and pages one memory at a time', async () => {
        add('/state/a', 'a');
        add('/state/b', 'b');
        const single = create(model, 1);
        await single.runPass();
        await single.close();
        expect(embedder.encode.mock.calls).toEqual([[['/state/a\na']], [['/state/b\nb']]]);
        expect(pendingCount(model)).toBe(0);
    });

    it('closing before a scheduled wake does not touch the database or model', async () => {
        const query = spyOn(db, 'query');
        worker.wake();
        await worker.close();
        worker.wake();
        await worker.runPass();
        expect(query).not.toHaveBeenCalled();
        expect(embedder.encode).not.toHaveBeenCalled();
        expect(embedder.close).toHaveBeenCalledTimes(1);
    });

    it('coalesces wakes during a pass into exactly one more pass', async () => {
        const query = spyOn(db, 'query');
        add('/events/a', 'a');
        embedder.encode.mockImplementationOnce((texts) => {
            add('/events/b', 'b');
            worker.wake();
            worker.wake();
            return Promise.resolve(vectors(texts));
        });
        worker.wake();
        expect(embedder.encode).not.toHaveBeenCalled();
        await worker.runPass();
        expect(embedder.encode.mock.calls).toEqual([[['/events/a\na']], [['/events/b\nb']]]);
        expect(query.mock.calls.filter(([sql]) => sql.includes('MAX(id)'))).toHaveLength(2);
        expect(pendingCount(model)).toBe(0);
    });

    it('sweeps orphans at startup only', async () => {
        add('/identity/a', 'a');
        db.run("INSERT INTO memory_vec VALUES (8, 'identity', vec_bit(?))", [new Uint8Array(128)]);
        expect(orphanCount()).toBe(1);
        await worker.runPass();
        expect(orphanCount()).toBe(0);
        db.run("INSERT INTO memory_vec VALUES (9, 'identity', vec_bit(?))", [new Uint8Array(128)]);
        await worker.runPass();
        expect(orphanCount()).toBe(1);
        expect(indexed()).toEqual([expected(1, '/identity/a', 'a')]);
    });

    it('finishes the current batch on close, refuses wakes, and closes only the embedder once', async () => {
        add('/state/a', 'a');
        add('/state/b', 'b');
        add('/state/c', 'c');
        const started = Promise.withResolvers<void>();
        const batch = Promise.withResolvers<{ data: Uint8Array }>();
        embedder.encode.mockImplementationOnce(() => {
            started.resolve();
            return batch.promise;
        });
        let storedWhenClosed: unknown[][] = [];
        embedder.close.mockImplementationOnce(() => {
            storedWhenClosed = indexed();
            return Promise.resolve();
        });
        const pass = worker.runPass();
        await started.promise;
        worker.wake();
        const closing = worker.close();
        const again = worker.close();
        expect(again).toBe(closing);
        expect(embedder.close).not.toHaveBeenCalled();
        batch.resolve(vectors(['/state/a\na', '/state/b\nb']));
        await Promise.all([pass, closing, again]);
        expect(storedWhenClosed).toEqual([expected(1, '/state/a', 'a'), expected(2, '/state/b', 'b')]);
        worker.wake();
        await worker.runPass();
        expect(embedder.close).toHaveBeenCalledTimes(1);
        expect(embedder.encode).toHaveBeenCalledTimes(1);
        expect(indexed()).toEqual([expected(1, '/state/a', 'a'), expected(2, '/state/b', 'b')]);
        expect(pendingCount(model)).toBe(1);
    });

    it('closing during a failing pass resolves, logs the failure once and closes the embedder once', async () => {
        add('/state/a', 'a');
        db.run("CREATE TRIGGER refuse BEFORE INSERT ON memory_embeddings BEGIN SELECT RAISE(ABORT,'refused'); END");
        const started = Promise.withResolvers<void>();
        const batch = Promise.withResolvers<{ data: Uint8Array }>();
        embedder.encode.mockImplementationOnce(() => {
            started.resolve();
            return batch.promise;
        });
        const pass = worker.runPass();
        await started.promise;
        const closing = worker.close();
        expect(worker.close()).toBe(closing);
        batch.resolve(vectors(['/state/a\na']));
        await expect(pass).rejects.toThrow('refused');
        await expect(closing).resolves.toBeUndefined();
        expect(logger.error).toHaveBeenCalledTimes(1);
        expect(logger.error).toHaveBeenCalledWith({ error: expect.objectContaining({ message: 'refused' }), msg: 'Memory embedding pass failed' });
        expect(embedder.close).toHaveBeenCalledTimes(1);
        expect(worker.close()).toBe(closing);
    });

    it('rejects close only when the embedder fails to close', async () => {
        const failure = new Error('close failed');
        embedder.close.mockRejectedValueOnce(failure);
        const other = create();
        await expect(other.close()).rejects.toBe(failure);
        expect(embedder.close).toHaveBeenCalledTimes(1);
    });

    it('runPass after close is the closing promise and runs no pass', async () => {
        add('/state/a', 'a');
        const query = spyOn(db, 'query');
        const closing = worker.close();
        expect(worker.runPass()).toBe(closing);
        await closing;
        expect(worker.runPass()).toBe(closing);
        expect(query).not.toHaveBeenCalled();
        expect(embedder.encode).not.toHaveBeenCalled();
    });

    it('a runPass issued during a pass resolves only after a further full pass that sees the new content', async () => {
        add('/state/a', 'a');
        let joined: Promise<void> | undefined;
        embedder.encode.mockImplementationOnce((texts) => {
            add('/state/b', 'b');
            joined = worker.runPass();
            return Promise.resolve(vectors(texts));
        });
        const first = worker.runPass();
        await Promise.resolve();
        await first;
        expect(joined).toBeDefined();
        await joined;
        expect(embedder.encode.mock.calls).toEqual([[['/state/a\na']], [['/state/b\nb']]]);
        expect(pendingCount(model)).toBe(0);
    });

    it('rolls back a failed replacement and logs a failed wake without throwing', async () => {
        add('/state/a', 'a');
        await worker.runPass();
        db.run("UPDATE memories SET content='new', content_hash='hash-new'");
        db.run("CREATE TRIGGER refuse BEFORE UPDATE ON memory_embeddings BEGIN SELECT RAISE(ABORT,'refused'); END");
        expect(() => worker.wake()).not.toThrow();
        await expect(worker.runPass()).rejects.toThrow('refused');
        expect(logger.error).toHaveBeenCalledWith({ error: expect.any(Error), msg: 'Memory embedding pass failed' });
        expect(indexed()).toEqual([expected(1, '/state/a', 'a')]);
        expect(pendingCount(model)).toBe(1);
    });

    it('honors a queued wake even when the preceding write failed', async () => {
        add('/state/a', 'a');
        db.run("CREATE TRIGGER refuse BEFORE INSERT ON memory_embeddings BEGIN SELECT RAISE(ABORT,'refused'); END");
        embedder.encode.mockImplementationOnce((texts) => {
            worker.wake();
            return Promise.resolve(vectors(texts));
        }).mockImplementationOnce((texts) => {
            db.run('DROP TRIGGER refuse');
            return Promise.resolve(vectors(texts));
        });
        await expect(worker.runPass()).rejects.toThrow('refused');
        expect(indexed()).toEqual([expected(1, '/state/a', 'a')]);
        expect(logger.error).toHaveBeenCalledTimes(1);
    });

    it.each([0, -1, 1.5])('refuses invalid batch size %i', (size) => {
        expect(() => create(model, size)).toThrow('batchSize must be a positive integer');
    });
});
