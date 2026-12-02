import { immediateTransaction } from '../sqlite';
import { PACKED_EMBEDDING_BYTES, type EmbedderLike } from './types';
import type { VecDatabase } from './vec-tables';
import { VectorIndexError } from '@/errors';

const pending = `FROM memories m LEFT JOIN memory_embeddings b ON b.memory_id = m.id
    WHERE (m.expires_at IS NULL OR m.expires_at > $nowSeconds)
      AND (b.memory_id IS NULL OR b.content_hash <> m.content_hash OR b.model <> $activeModel)`;
const orphans = 'FROM memory_vec WHERE memory_id NOT IN (SELECT id FROM memories)';

export function countPendingEmbeddings({ db }: VecDatabase, activeModel: string, nowSeconds: number): number {
    return db.query<{ n: number }, [{ activeModel: string, nowSeconds: number }]>(`SELECT count(*) AS n ${pending}`).get({ activeModel, nowSeconds })!.n;
}

export function countOrphanVectors({ db }: VecDatabase): number {
    return db.query<{ n: number }, []>(`SELECT count(*) AS n ${orphans}`).get()!.n;
}

interface PendingMemory {
    id:           number
    path:         string
    content:      string
    content_hash: string
}

export interface EmbeddingWorkerOptions {
    db:          VecDatabase
    embedder:    EmbedderLike
    /** Use ggufFilename(embedder.slug, embedder.quant) for both worker and search. */
    activeModel: string
    logger:      { error: (entry: Record<string, unknown>) => void }
    batchSize:   number
    nowSeconds:  () => number
}

export interface EmbeddingWorker {
    wake:    () => void
    /** Start or join the current run, including coalesced passes. */
    runPass: () => Promise<void>
    /** Finish the batch in hand and close the embedder. The caller still owns the database. */
    close:   () => Promise<void>
}

function storeVector({ db }: VecDatabase, row: PendingMemory, vector: Uint8Array, model: string): void {
    immediateTransaction(db, () => {
        const live = db.query<{ namespace: string }, [number, string]>(
            'SELECT namespace FROM memories WHERE id = ? AND content_hash = ?'
        ).get(row.id, row.content_hash);
        if(!live) {
            return;
        }
        db.query('DELETE FROM memory_vec WHERE memory_id = ?').run(row.id);
        db.query('INSERT INTO memory_vec(memory_id, namespace, embedding) VALUES (?, ?, vec_bit(?))').run(row.id, live.namespace, vector);
        db.query(`INSERT INTO memory_embeddings(memory_id, content_hash, model) VALUES (?, ?, ?)
                  ON CONFLICT(memory_id) DO UPDATE SET content_hash = excluded.content_hash, model = excluded.model`).run(row.id, row.content_hash, model);
    });
}

interface PageOutcome {
    /** Whether the model embedded any row (a row deleted or changed meanwhile still counts: the model did its job). */
    embedded: boolean
    /** Rows that failed even when encoded alone, in page order. */
    failures: { id: number, path: string, error: unknown }[]
}

/** Encode outside the write lock. A rejected batch has no item results: isolate failures by splitting only on error. */
async function embedBatch(options: EmbeddingWorkerOptions, rows: PendingMemory[], outcome: PageOutcome): Promise<void> {
    let bytes: Uint8Array;
    try {
        ({ data: bytes } = await options.embedder.encode(rows.map(row => `${row.path}\n${row.content}`)));
        if(bytes.length !== rows.length * PACKED_EMBEDDING_BYTES) {
            throw new VectorIndexError(`Expected ${rows.length * PACKED_EMBEDDING_BYTES} embedding bytes; got ${bytes.length}`);
        }
    } catch (error) {
        if(rows.length === 1) {
            const { id, path } = rows[0]!;
            outcome.failures.push({ id, path, error });
        } else {
            const middle = Math.floor(rows.length / 2);
            await embedBatch(options, rows.slice(0, middle), outcome);
            await embedBatch(options, rows.slice(middle), outcome);
        }
        return;
    }
    for(const [index, row] of rows.entries()) {
        const offset = index * PACKED_EMBEDDING_BYTES;
        storeVector(options.db, row, bytes.subarray(offset, offset + PACKED_EMBEDDING_BYTES), options.activeModel);
    }
    outcome.embedded = true;
}

/**
 * Embed one page and log what failed. When nothing in the page embedded, the embedder itself is
 * broken: log once, and report that the pass should stop rather than fail every pending memory.
 * Otherwise each failed row gets its own line. Failed rows stay pending for the next wake.
 */
async function embedPage(options: EmbeddingWorkerOptions, rows: PendingMemory[]): Promise<'continue' | 'stop'> {
    const outcome: PageOutcome = { embedded: false, failures: [] };
    await embedBatch(options, rows, outcome);
    if(!outcome.embedded) {
        // The page is never empty and nothing embedded, so every row failed and the first failure exists.
        const { id, path, error } = outcome.failures[0]!;
        options.logger.error({ id, path, error, failed: outcome.failures.length, msg: 'Memory embedding is failing for every item of a batch; stopped the pass, the items stay pending until the next wake' });
        return 'stop';
    }
    for(const { id, path, error } of outcome.failures) {
        options.logger.error({ id, path, error, msg: 'Memory embedding failed' });
    }
    return 'continue';
}

export function createEmbeddingWorker(options: EmbeddingWorkerOptions): EmbeddingWorker {
    const { db: { db }, batchSize, activeModel } = options;
    if(!Number.isInteger(batchSize) || batchSize < 1) {
        throw new VectorIndexError('batchSize must be a positive integer');
    }
    let startup = true;
    let requested: boolean | undefined;
    let running: Promise<void> | undefined;
    let closing: Promise<void> | undefined;

    async function pass(): Promise<void> {
        const { ceiling } = db.query<{ ceiling: number }, []>('SELECT coalesce(MAX(id), 0) AS ceiling FROM memories').get()!;
        if(startup) {
            immediateTransaction(db, () => db.query(`DELETE ${orphans}`).run());
            startup = false;
        }
        // The SQL ceiling ends the walk: the first page past it, or past the last pending row, is empty.
        let cursor = Number.MIN_SAFE_INTEGER;
        for(;;) {
            if(closing) {
                return;
            }
            const bindings = { cursor, ceiling, activeModel, nowSeconds: options.nowSeconds(), batchSize };
            const rows = db.query<PendingMemory, [typeof bindings]>(`
                SELECT m.id, m.path, m.content, m.content_hash ${pending}
                AND m.id > $cursor AND m.id <= $ceiling ORDER BY m.id LIMIT $batchSize`).all(bindings);
            if(rows.length === 0) {
                return;
            }
            cursor = rows.at(-1)!.id;
            // eslint-disable-next-line no-await-in-loop -- one model batch at a time, so close can stop at this page boundary
            if(await embedPage(options, rows) === 'stop') {
                return;
            }
        }
    }

    function passRequested(): boolean {
        return requested === true && !closing;
    }

    async function drain(): Promise<void> {
        let failure: { error: unknown } | undefined;
        try {
            while(passRequested()) {
                requested = false;
                try {
                    // eslint-disable-next-line no-await-in-loop -- wakes during a pass request one subsequent pass, never a parallel one
                    await pass();
                } catch (error) {
                    // Do not lose a wake that arrived after this pass started, even on a SQL error.
                    failure = { error };
                }
            }
            if(failure) {
                throw failure.error;
            }
        } finally {
            running = undefined;
        }
    }

    function start(): Promise<void> {
        // Publish the promise before the first database or embedder call (wake is non-blocking).
        const run = Promise.resolve().then(drain);
        // Wakes are fire-and-forget, but a caller awaiting runPass still sees the error.
        void run.catch((error: unknown) => options.logger.error({ error, msg: 'Memory embedding pass failed' }));
        return run;
    }

    /** Resolves after a pass that started after this call: a run in flight is followed by one more pass. */
    function runPass(): Promise<void> {
        if(closing) {
            return closing;
        }
        requested = true;
        running ??= start();
        return running;
    }

    async function shutdown(): Promise<void> {
        // A pass that failed was already logged by its own handler; closing concerns the embedder only.
        await Promise.allSettled([running]);
        await options.embedder.close();
    }

    return {
        runPass,
        wake() {
            void runPass();
        },
        close() {
            closing ??= shutdown();
            return closing;
        },
    };
}
