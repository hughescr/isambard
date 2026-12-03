import { logger } from '@hughescr/logger';
import { inspectNativeStores, migrationInvariants, previewNativeStores, reportSchema } from './native-probes';
import type { DryRunDeps, DryRunSession } from './run';
import { createStorageLayer } from '@/app';
import type { VectorIndexConfig } from '@/config';
import {
    countOrphanVectors, countPendingEmbeddings, encodeOne, loadEmbedder,
    MACOS_SYSTEM_SQLITE_PATH, searchMemoryVectors, selectSqliteLibrary
} from '@/storage';

// Stryker disable all: native logger, SQLite and model bindings exercised by smoke runs; lifecycle and report logic take injected fakes.

type Log = DryRunDeps['log'];

function captureStorageLogs(reportError: Log): () => void {
    const original = { info: logger.info, error: logger.error, warn: logger.warn, debug: logger.debug };
    // Backend warnings and error fields can contain whole stored rows. Only emit the plain message.
    logger.info = logger.warn = logger.debug = () => logger;
    logger.error = (first: unknown, second?: unknown) => {
        if(typeof first === 'string') {
            reportError(first);
        } else if(typeof second === 'string') {
            reportError(second);
        } else if(first !== null && typeof first === 'object' && 'msg' in first && typeof first.msg === 'string') {
            reportError(first.msg);
        } else {
            reportError('details redacted');
        }
        return logger;
    };
    return () => {
        Object.assign(logger, original);
    };
}

function reportLibrary(log: Log): void {
    const selection = selectSqliteLibrary();
    switch(selection.outcome) {
        case 'default': {
            log('SQLite library: Bun bundled');
            break;
        }
        case 'homebrew': {
            log(`SQLite library: Homebrew (${selection.path})`);
            break;
        }
        case 'system-fallback': {
            log(`SQLite library: macOS system (${MACOS_SYSTEM_SQLITE_PATH}); Homebrew selection failed (${selection.attemptedPath})`);
            break;
        }
    }
}

function vectorReads(
    { db, vectors }: Awaited<ReturnType<typeof createStorageLayer>>,
    embedder: Awaited<ReturnType<typeof loadEmbedder>> | undefined
): DryRunSession['vectors'] {
    if(vectors === undefined || embedder === undefined) {
        return undefined;
    }
    function live(nowSeconds: number): number {
        return db.query<{ total: number }, [number]>(`
            SELECT count(*) AS total FROM memories WHERE expires_at IS NULL OR expires_at > ?
        `).get(nowSeconds)!.total;
    }
    return {
        model:  vectors.activeModel,
        counts: () => {
            const now = Math.floor(Date.now() / 1000);
            return { total: live(now), pending: countPendingEmbeddings(vectors.db, vectors.activeModel, now) };
        },
        orphanCount: () => countOrphanVectors(vectors.db),
        search:      async () => {
            const query = await encodeOne(embedder, 'Isambard offline storage rehearsal');
            const nowSeconds = Math.floor(Date.now() / 1000);
            const hits = searchMemoryVectors(vectors.db, { query, limit: 10, activeModel: vectors.activeModel, nowSeconds });
            return { live: live(nowSeconds), hits: hits.length };
        },
    };
}

export function bindStorage(config: VectorIndexConfig, log: Log): DryRunDeps['open'] {
    return async (file, enableVectors, onError) => {
        const restoreLogs = captureStorageLogs(onError);
        let embedder: Awaited<ReturnType<typeof loadEmbedder>> | undefined;
        const workerClose = { attempted: false };
        let storage: Awaited<ReturnType<typeof createStorageLayer>>;
        try {
            if(enableVectors) {
                reportLibrary(log);
                const started = performance.now();
                embedder = await loadEmbedder({ slug: config.modelSlug, quant: config.modelQuant });
                log(`Model open time: ${Math.round(performance.now() - started)} ms`);
            } else {
                log('SQLite library: Bun bundled (vectors off for this run)');
            }
            storage = await createStorageLayer({
                storageConfig:                { dbPath: file },
                vectorIndexConfig:            { ...config, enabled: enableVectors },
                embedder,
                onWorkerEmbedderCloseAttempt: () => { workerClose.attempted = true; },
            });
        } catch (error) {
            try {
                if(!workerClose.attempted) {
                    await embedder?.close();
                }
            } catch{
                onError('Could not close embedder after failed startup');
            } finally {
                restoreLogs();
            }
            throw error;
        }
        const { db } = storage;
        return {
            vectors:         vectorReads(storage, embedder),
            invariantCounts: () => migrationInvariants(db),
            setQueryOnly:    (enabled) => { db.run(enabled ? 'PRAGMA query_only = ON' : 'PRAGMA query_only = OFF'); },
            inspect:         async () => {
                reportSchema(db, log);
                await inspectNativeStores(storage, log);
            },
            runOnce: storage.expiryJob.runOnce,
            preview: () => previewNativeStores(storage, log),
            close:   async () => {
                try {
                    try {
                        await storage.flushJournals();
                    } finally {
                        await storage.close();
                    }
                } finally {
                    try {
                        if(!workerClose.attempted) {
                            await embedder?.close();
                        }
                    } finally {
                        restoreLogs();
                    }
                }
            },
        };
    };
}
