import type { IndexLayer, MemoryPath } from '../memory-tool/types';
import type { VecDatabase } from './vec-tables';

export interface VectorSearchOptions {
    readonly query:       Uint8Array
    readonly limit:       number
    readonly namespace?:  string
    readonly activeModel: string
    readonly nowSeconds:  number
}

export interface MemoryVectorHit {
    path:      MemoryPath
    namespace: IndexLayer
    content:   string
    distance:  number
}

/** Query authoritative expiry and model before ranking. A stale hash remains searchable until replaced. */
export function searchMemoryVectors({ db }: VecDatabase, options: VectorSearchOptions): MemoryVectorHit[] {
    const { query, limit, namespace, activeModel, nowSeconds } = options;
    const eligible = `AND v.memory_id IN (SELECT m2.id FROM memories m2 JOIN memory_embeddings b ON b.memory_id = m2.id
            WHERE b.model = $activeModel AND (m2.expires_at IS NULL OR m2.expires_at > $nowSeconds))`;
    // SQLite ignores bindings a statement does not use, so every statement takes the same ones.
    const bindings = { query, activeModel, nowSeconds, namespace: namespace ?? null };
    if(limit > 4096) {
        // The plain scan has no inherent order, so equal distances rely on the `m.id` tie-break below.
        // It also has no partition key to constrain, so an absent namespace is an always-true test.
        return db.query<MemoryVectorHit, [typeof bindings & { limit: number }]>(`
            SELECT m.path, m.namespace, m.content, vec_distance_hamming(v.embedding, vec_bit($query)) AS distance
            FROM memory_vec v JOIN memories m ON m.id = v.memory_id WHERE ($namespace IS NULL OR v.namespace = $namespace) ${eligible}
            ORDER BY distance, m.id LIMIT $limit`).all({ ...bindings, limit });
    }
    // vec0 needs the partition-key constraint written out to prune by namespace before choosing K, and only when given.
    const partition = namespace === undefined ? '' : 'AND v.namespace = $namespace';
    // The KNN path orders the rows it returns by the joined m.id, not v.memory_id: SQLite sorts the ties, not vec0.
    return db.query<MemoryVectorHit, [typeof bindings & { k: number }]>(`
        SELECT m.path, m.namespace, m.content, v.distance
        FROM memory_vec v JOIN memories m ON m.id = v.memory_id
        WHERE v.embedding MATCH vec_bit($query) AND k = $k ${partition} ${eligible}
        ORDER BY v.distance, m.id`).all({ ...bindings, k: limit });
}
