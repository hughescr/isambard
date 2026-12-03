import type { Database } from 'bun:sqlite';

export interface VectorCheckOptions {
    readonly model?:      string
    readonly nowSeconds?: number
}

interface PendingCount {
    readonly model:   string
    readonly pending: number
}

export interface VectorCheckResult {
    readonly activeModelGiven: boolean
    readonly pending:          readonly PendingCount[]
    readonly orphans:          number
}

/** Only reads the ordinary bookkeeping table and memories, even on a connection without sqlite-vec. */
export function checkVectors(db: Database, { model, nowSeconds = Math.floor(Date.now() / 1000) }: VectorCheckOptions): VectorCheckResult {
    // The worker's countPendingEmbeddings requires a VecDatabase (issued only after loading
    // sqlite-vec). Count the complement of that query for all requested models in one statement:
    // live memories minus the ones with a bookkeeping row for that model and the current hash.
    const pending = db.query<PendingCount, { model: string | null, nowSeconds: number }>(`
        WITH models AS (
            SELECT $model AS model WHERE $model IS NOT NULL
            UNION ALL
            SELECT DISTINCT model FROM memory_embeddings WHERE $model IS NULL
        ), live AS (
            SELECT id, content_hash FROM memories WHERE expires_at IS NULL OR expires_at > $nowSeconds
        ), fresh AS (
            SELECT b.model, count(*) AS n FROM memory_embeddings b
            JOIN live m ON m.id = b.memory_id AND m.content_hash = b.content_hash
            GROUP BY b.model
        )
        SELECT models.model, (SELECT count(*) FROM live) - coalesce(fresh.n, 0) AS pending
        FROM models LEFT JOIN fresh ON fresh.model = models.model
        ORDER BY models.model
    `).all({ model: model ?? null, nowSeconds });
    // countOrphanVectors reads the virtual table. Its actual rows are not inspected here.
    const { n: orphans } = db.query<{ n: number }, []>(`
        SELECT count(*) AS n FROM memory_embeddings b WHERE NOT EXISTS (SELECT 1 FROM memories m WHERE m.id = b.memory_id)
    `).get()!;
    return { activeModelGiven: model !== undefined, pending, orphans };
}

export function formatVectorCheck(result: VectorCheckResult | undefined): string[] {
    if(result === undefined) {
        return ['vector tables not created yet (Izzy creates them at start when vector indexing is enabled and sqlite-vec loads)'];
    }
    const { activeModelGiven, pending, orphans } = result;
    return [
        ...activeModelGiven ? [] : ['Active model not given; reporting pending embeddings per model found in memory_embeddings.'],
        ...pending.length === 0 ? ['No models found in memory_embeddings.'] : pending.map(entry => `Pending embeddings for model ${JSON.stringify(entry.model)}: ${entry.pending}`),
        `Orphan vector bookkeeping rows: ${orphans} (orphans in memory_vec cannot be counted without sqlite-vec).`,
    ];
}
