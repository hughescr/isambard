/**
 * memory-vec-store — the vector index in the main database (#155, design §6): the two vector
 * tables (`memory_vec`, `memory_embeddings`), the semantic search over them and the embedding
 * worker that keeps them in step with the memories.
 */

export { loadVecExtension, ensureVecTables, dropVecTables, deleteMemoryVector, deleteMemoryVectors, type VecDatabase } from './vec-tables.js';
export { searchMemoryVectors, type MemoryVectorHit, type VectorSearchOptions } from './search.js';
export {
    createEmbeddingWorker,
    countPendingEmbeddings,
    countOrphanVectors,
    type EmbeddingWorker,
    type EmbeddingWorkerOptions
} from './worker.js';

// Types
export { PACKED_EMBEDDING_BYTES, encodeOne } from './types.js';
export type { PackedBinaryEmbedding1024, EmbedderLike } from './types.js';

// Errors
export { VectorIndexError } from '@/errors';
