// Row expiry in epoch seconds
export { epochSecondsSchema, createEpochSeconds, isEpochSeconds, expiresAt, type EpochSeconds } from './expiry';

// Shared SQLite module (#155)
export * from './sqlite';

// Session Resume
export { SessionResumeBackend, createSessionId, type SessionId } from './session-resume';

// Session Journal
export { SessionJournalBackend, journalEntrySchema } from './session-journal';

// Operational State
export {
    OperationalStateBackend,
    type OperationalStateKey,
    type OperationalStateRead,
    type OperationalStateSchema,
    type OperationalStateStore
} from './operational-state';

// Memory Tool
export * from './memory-tool';

// Contacts
export * from './contacts';

// Person Allowlist
export { PersonAllowlist } from './person-allowlist';
export type { PersonAllowlistEntry } from './person-allowlist-types';

// Activity Logger
export { createActivityLogger, type ActivityLogger, type ActivityLogEntry } from './activity-log';

// Memory-Vec embedding library
export {
    Embedder,
    EmbedderClosedError,
    ggufFilename,
    ggufPath,
    IncompatibleLlamaCppError,
    loadEmbedder,
    MemoryVecError,
    ModelFileNotFoundError,
    type EmbedderOptions,
    type EmbedResult,
    type ModelQuant,
    type ModelSlug
} from './memory-vec';

// Memory-FTS: the keyword index over the memories, its query compiler and the keyword search
export {
    MEMORY_FTS_TABLE,
    MEMORY_FTS_TRIGGERS,
    MEMORY_FTS_OBJECTS,
    inspectMemoryFts,
    ensureMemoryFts,
    checkMemoryFtsIntegrity,
    compileMatchQuery,
    searchMemoryKeywords,
    EXCERPT_MAX_CHARS,
    type MemoryFtsInspection,
    type MemoryKeywordHit,
    type KeywordSearchOptions
} from './memory-fts';

// Memory-Vec-Store: the vector tables, search and embedding worker in the main database
export {
    loadVecExtension,
    ensureVecTables,
    deleteMemoryVector,
    deleteMemoryVectors,
    searchMemoryVectors,
    createEmbeddingWorker,
    countPendingEmbeddings,
    countOrphanVectors,
    PACKED_EMBEDDING_BYTES,
    encodeOne,
    VectorIndexError,
    type VecDatabase,
    type MemoryVectorHit,
    type VectorSearchOptions,
    type EmbeddingWorker,
    type EmbedderLike
} from './memory-vec-store';
