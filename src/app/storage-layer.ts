import type { Database } from 'bun:sqlite';
import { logger } from '@hughescr/logger';
import {
    createSessionJournal, createResumeStore, type RoleResumeStore, type SessionJournal,
    type Clock, type SessionRole
} from '@/agent';
import type { StorageConfig, VectorIndexConfig } from '@/config';
import { TransactionRollbackFailedError } from '@/errors';
import { ApprovedOutboundActionBackend, OutboxBackend } from '@/services';
import {
    openExistingDatabase, selectSqliteLibrary, createExpiryJob, type ExpiryJob, ensureMemoryFts, ensureMemoryRevisionsFts,
    loadVecExtension, ensureVecTables, deleteMemoryVector, deleteMemoryVectors, createEmbeddingWorker, ggufFilename,
    MemoryToolBackend, SessionResumeBackend, ContactBackend, SessionJournalBackend, OperationalStateBackend,
    type OperationalStateStore, type EmbedderLike, type EmbeddingWorker, type Embedder, type VecDatabase
} from '@/storage';

/** Memories the embedding worker sends to the model in one call. */
export const EMBEDDING_BATCH_SIZE = 16;

/** The embedder the storage layer needs: the model calls plus the model's name, which picks the active vectors. */
export type StorageEmbedder = EmbedderLike & Pick<Embedder, 'slug' | 'quant'>;

/** The vector side of the store, present only when the feature is on, an embedder loaded and the extension loaded. */
export interface StorageVectors {
    /** The connection with sqlite-vec loaded; semantic search runs on it. */
    readonly db:          VecDatabase
    /** The model whose vectors count: `ggufFilename(embedder.slug, embedder.quant)`. */
    readonly activeModel: string
    /** Embeds pending memories. Its `close()` finishes the batch in hand and closes the embedder. */
    readonly worker:      EmbeddingWorker
}

/**
 * Storage layer components
 */
export interface StorageLayer {
    /** The one SQLite connection every store uses. Closed by {@link close}, after the worker stops. */
    db:                    Database
    memoryBackend:         MemoryToolBackend
    contactBackend:        ContactBackend
    /** The outbox store; the expiry job deletes expired outbox items through it. */
    outboxBackend:         OutboxBackend
    /** The session journal store. Prefer {@link createJournal} over constructing a {@link SessionJournal} against this directly. */
    sessionJournalBackend: SessionJournalBackend
    /** Builds a {@link SessionJournal} bound to `role`, backed by {@link sessionJournalBackend}. {@link flushJournals} waits on every journal built here. */
    createJournal:         (role: SessionRole, clock: Clock) => SessionJournal
    /** Waits for every journal write started so far, on every journal {@link createJournal} built. Never rejects. */
    flushJournals:         () => Promise<void>
    /** Operational-state store for integration replay checkpoints. */
    operationalStateStore: OperationalStateStore
    /** Builds a role-bound resume store over the shared session-resume store. */
    createResumeStore:     (role: SessionRole) => RoleResumeStore
    /** Undefined when the vector feature is off, no embedder loaded, or sqlite-vec failed to load. */
    vectors?:              StorageVectors
    /**
     * Deletes expired rows now and hourly once started; each pass ends by waking the embedding
     * worker. Created (not started) here; the app starts it and stops it before {@link close}.
     */
    expiryJob:             ExpiryJob
    /**
     * Stops the expiry job, stops the embedding worker (which closes the embedder) and then closes
     * the database. Call it only after every producer has stopped and {@link flushJournals} settled.
     */
    close:                 () => Promise<void>
}

/** Options for {@link createStorageLayer}. */
export interface CreateStorageLayerOptions {
    storageConfig:                 StorageConfig
    vectorIndexConfig?:            VectorIndexConfig
    /** Required for embedding and search, but not for maintaining vector deletes. */
    embedder?:                     StorageEmbedder
    onIdentityWrite?:              () => void
    /** Called just before the embedding worker closes its embedder, so the caller does not close it twice. */
    onWorkerEmbedderCloseAttempt?: () => void
}

function createStorageVectors(db: VecDatabase, embedder: StorageEmbedder, onWorkerEmbedderCloseAttempt: (() => void) | undefined): StorageVectors {
    const activeModel = ggufFilename(embedder.slug, embedder.quant);
    const workerEmbedder: EmbedderLike = onWorkerEmbedderCloseAttempt === undefined
        ? embedder
        : {
            encode: texts => embedder.encode(texts),
            close:  () => {
                onWorkerEmbedderCloseAttempt();
                return embedder.close();
            },
        };
    const worker = createEmbeddingWorker({
        db,
        embedder:   workerEmbedder,
        activeModel,
        logger,
        batchSize:  EMBEDDING_BATCH_SIZE,
        nowSeconds: () => Math.floor(Date.now() / 1000),
    });
    return { db, activeModel, worker };
}

/** Sets up the tables even without an embedder; only the worker and search need the model. */
function openVectors(db: Database, embedder: StorageEmbedder | undefined, onWorkerEmbedderCloseAttempt: (() => void) | undefined): {
    connection: VecDatabase
    vectors:    StorageVectors | undefined
} | undefined {
    const loaded = loadVecExtension(db);
    if(!loaded.ok) {
        logger.error({ error: loaded.error, msg: 'sqlite-vec failed to load — semantic search and embedding disabled for this session' });
        return undefined;
    }
    let vectors: StorageVectors | undefined;
    try {
        ensureVecTables(loaded, () => {
            if(embedder) {
                vectors = createStorageVectors(loaded, embedder, onWorkerEmbedderCloseAttempt);
            }
        });
    } catch (error) {
        // A failed rollback leaves the shared connection unsafe for ordinary stores.
        if(error instanceof TransactionRollbackFailedError) {
            throw error;
        }
        logger.error({ error, msg: 'sqlite-vec setup failed — semantic search and embedding disabled for this session' });
        return undefined;
    }
    return { connection: loaded, vectors };
}

/** Releases what a failed construction already holds, keeping the construction error. */
async function releaseFailedStorage(db: Database, vectors: StorageVectors | undefined): Promise<void> {
    try {
        await vectors?.worker.close();
    } catch{ /* Preserve the construction error and continue cleanup. */ }
    try {
        db.close();
    } catch{ /* Preserve the construction error. */ }
}

/**
 * Creates the storage layer: opens the existing database at `storage.dbPath` (failing closed),
 * ensures the keyword indexes over the memories and over their revisions (failing startup if it cannot), builds every store on the one
 * connection, sets up vectors when enabled and available, and creates the expiry job.
 *
 * @throws DatabaseOpenRefusedError if the database fails a startup check
 */
export async function createStorageLayer(options: CreateStorageLayerOptions): Promise<StorageLayer> {
    const { storageConfig, vectorIndexConfig, embedder, onIdentityWrite, onWorkerEmbedderCloseAttempt } = options;
    const vectorsEnabled = vectorIndexConfig?.enabled;
    if(vectorsEnabled) {
        // The library must be chosen before the first Database is constructed.
        const library = selectSqliteLibrary();
        logger.info({ library, msg: 'SQLite library selected' });
    }
    const db = openExistingDatabase(storageConfig.dbPath);

    let vectors: StorageVectors | undefined;
    try {
        // The keyword index is derived data every start verifies; a failure fails startup rather than serving keyword search from a bad index.
        if(ensureMemoryFts(db)) {
            logger.info({ msg: 'Keyword index built' });
        }
        // The same holds for the keyword index over the revision history; the history it indexes is permanent data, the index is not.
        if(ensureMemoryRevisionsFts(db)) {
            logger.info({ msg: 'Revision keyword index built' });
        }
        const vectorStorage = vectorsEnabled ? openVectors(db, embedder, onWorkerEmbedderCloseAttempt) : undefined;
        const connection = vectorStorage?.connection;
        const ready = vectorStorage?.vectors;
        const wakeWorker = ready && (() => {
            ready.worker.wake();
        });
        vectors = ready;
        if(ready) {
            logger.info({ activeModel: ready.activeModel, msg: 'Vector store ready' });
        }

        const memoryBackend = new MemoryToolBackend(db, {
            onIdentityWrite,
            ...(connection && { deleteMemoryVector: deleteMemoryVector(connection) }),
            ...(wakeWorker && { wakeEmbeddingWorker: wakeWorker }),
        });
        const contactBackend = new ContactBackend(db);
        const outboxBackend = new OutboxBackend(db);

        logger.info(`Memory system initialized with SQLite: ${storageConfig.dbPath}`);

        const sessionResumeBackend = new SessionResumeBackend(db);
        const sessionJournalBackend = new SessionJournalBackend(db);
        const journals = new Set<SessionJournal>();
        const createJournal = (role: SessionRole, clock: Clock): SessionJournal => {
            const journal = createSessionJournal({ backend: sessionJournalBackend, role, clock, logger });
            journals.add(journal);
            return journal;
        };
        const flushJournals = async (): Promise<void> => {
            await Promise.allSettled(Array.from(journals, journal => journal.flush()));
        };
        const createResumeStoreForRole = (role: SessionRole): RoleResumeStore => createResumeStore(sessionResumeBackend, role);
        // #57: integration checkpoints live in the operational-state store, not in memory.
        const operationalStateStore = new OperationalStateBackend(db);

        const approvedActionBackend = new ApprovedOutboundActionBackend(db);
        const expiryJob = createExpiryJob({
            db,
            now:   () => Date.now(),
            hooks: {
                deleteExpiredApprovedActions: nowSeconds => approvedActionBackend.deleteExpired(nowSeconds),
                deleteExpiredOutbox:          nowSeconds => outboxBackend.deleteExpired(nowSeconds),
                ...(connection && { deleteMemoryVectors: deleteMemoryVectors(connection) }),
                ...(wakeWorker && { afterPass: wakeWorker }),
            },
            logger,
        });

        let closing: Promise<void> | undefined;
        const close = (): Promise<void> => {
            closing ??= (async () => {
                expiryJob.stop();
                try {
                    await ready?.worker.close();
                } finally {
                    db.close();
                }
            })();
            return closing;
        };

        return {
            db,
            memoryBackend,
            contactBackend,
            outboxBackend,
            sessionJournalBackend,
            createJournal,
            flushJournals,
            operationalStateStore,
            createResumeStore: createResumeStoreForRole,
            vectors:           ready,
            expiryJob,
            close,
        };
    } catch (error) {
        // The caller has not received ownership yet. Unwind in dependency order,
        // attempting every release while retaining the construction failure.
        await releaseFailedStorage(db, vectors);
        throw error;
    }
}
