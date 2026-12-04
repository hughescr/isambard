/**
 * memory-revisions — the history of the `identity`, `state` and `users` memories: the permanent
 * `memory_revisions` table (schema version 2) that two database triggers fill, its derived keyword
 * index, and the reads over it. Restoring a revision is `MemoryToolBackend.restoreRevision`.
 * No query over `memories` reaches this table.
 */

export {
    MEMORY_REVISIONS_FTS_TABLE,
    MEMORY_REVISIONS_FTS_TRIGGERS,
    MEMORY_REVISIONS_FTS_OBJECTS,
    MEMORY_REVISIONS_FTS_SPEC,
    inspectMemoryRevisionsFts,
    ensureMemoryRevisionsFts,
    inspectRevisionCapture
} from './revisions-fts.js';
export { listRevisions, PREVIEW_MAX_CHARS, type ListRevisionsOptions } from './list-revisions.js';
export { getRevision } from './get-revision.js';
export type { MemoryRevision, RevisionCause, RevisionSummary } from './types.js';
