// Row expiry in epoch seconds
export { createEpochSeconds, expiresAt, type EpochSeconds } from './expiry';

// Shared SQLite module (#155). Each store owns the SQL for its own tables and receives the open `Database`.
export { selectSqliteLibrary } from './sqlite/library';
export { EMPTY_DATABASE_DETAIL, openDatabase, openDatabaseReadOnly, openExistingDatabase } from './sqlite/open';
export { MEMORY_DATABASE_PATH, SCHEMA_VERSION, readUserVersion } from './sqlite/schema';
export { immediateTransaction } from './sqlite/transaction';
export { ColumnCipher, isEncryptedColumnValue, type ColumnCell } from './sqlite/column-cipher';
export { rewriteDatabaseFile } from './sqlite/rewrite';
export { createExpiryJob, type DeleteExpiredOutbox, type ExpiryJob } from './sqlite/expiry-job';

// Session Resume
export { SessionResumeBackend } from './session-resume/backend';

// Session Journal
export { SessionJournalBackend } from './session-journal/backend';

// Operational State
export {
    OperationalStateBackend,
    type OperationalStateKey,
    type OperationalStateRead,
    type OperationalStateStore
} from './operational-state';

// Memory Tool
export {
    createMemoryPath,
    isMemoryPath,
    memoryPathControlError,
    createLayerName,
    createContentType,
    createSearchableNamespace,
    SELF_LAYER_NAME_VALUES,
    SEARCHABLE_NAMESPACE_VALUES,
    CONTENT_PREVIEW_MAX_LENGTH,
    type IndexLayer,
    type MemoryPath,
    type MemoryToolItemData,
    type DirectoryListing,
    type SubdirectorySummary
} from './memory-tool/types';
export { MemoryToolBackend, type MemoryToolBackendDeps, type RestoreRevisionOutcome } from './memory-tool/backend';

// Contacts
export {
    platformTypeSchema,
    contactIdentifierSchema,
    contactSchema,
    personIdSchema,
    createPersonId,
    normalizeIdentifierValue,
    type ContactIdentifier,
    type PersonId,
    type ContactChangeRequest,
    type Contact
} from './contacts/types';
export { ContactBackend } from './contacts/backend';
export { contactFingerprint, generatePersonId } from './contacts/utils';

// Person Allowlist
export { PersonAllowlist, allowedIdentifiers } from './person-allowlist';

// Activity Logger
export { createActivityLogger, type ActivityLogger, type ActivityLogEntry } from './activity-log';

// Memory-Vec: 1024-bit packed binary embeddings of text, from pplx-embed-v1 models
export { Embedder, loadEmbedder } from './memory-vec/embedder';
export { ggufFilename } from './memory-vec/paths';
export type { EmbedResult } from './memory-vec/types';

// Memory-FTS (#229): the keyword index over the memories and the keyword search. Derived data, outside
// the schema version: created and rebuilt at start when incomplete.
export {
    MEMORY_FTS_TABLE,
    MEMORY_FTS_SPEC,
    inspectMemoryFts,
    ensureMemoryFts,
    checkFtsIntegrity
} from './memory-fts/fts-index';
export { searchMemoryKeywords, type MemoryKeywordHit, type KeywordSearchOptions } from './memory-fts/search';

// Memory-Revisions: the history of the identity, state and users memories, which two database triggers
// fill, its keyword index and the reads over it. No query over `memories` reaches its table.
export {
    MEMORY_REVISIONS_FTS_TABLE,
    MEMORY_REVISIONS_FTS_SPEC,
    inspectMemoryRevisionsFts,
    ensureMemoryRevisionsFts,
    inspectRevisionCapture
} from './memory-revisions/revisions-fts';
export { listRevisions, type ListRevisionsOptions } from './memory-revisions/list-revisions';
export { getRevision } from './memory-revisions/get-revision';
export type { MemoryRevision, RevisionCause, RevisionSummary } from './memory-revisions/types';

// Memory-Vec-Store (#155): the vector tables, the semantic search over them and the embedding worker
// that keeps them in step with the memories
export {
    loadVecExtension,
    ensureVecTables,
    dropVecTables,
    deleteMemoryVector,
    deleteMemoryVectors,
    type VecDatabase
} from './memory-vec-store/vec-tables';
export { searchMemoryVectors, type MemoryVectorHit } from './memory-vec-store/search';
export { createEmbeddingWorker, type EmbeddingWorker } from './memory-vec-store/worker';
export { PACKED_EMBEDDING_BYTES, encodeOne, type EmbedderLike } from './memory-vec-store/types';
