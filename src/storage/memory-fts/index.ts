/**
 * memory-fts — the keyword index over the memories (#229): an FTS5 table kept in step by triggers,
 * the compilation of free text into a safe MATCH expression, and the keyword search over it.
 * Derived data, outside the schema version: created and rebuilt at start when incomplete.
 */

export {
    MEMORY_FTS_TABLE,
    MEMORY_FTS_TRIGGERS,
    MEMORY_FTS_OBJECTS,
    MEMORY_FTS_SPEC,
    FTS_TOKENIZER,
    inspectFtsIndex,
    ensureFtsIndex,
    checkFtsIntegrity,
    inspectMemoryFts,
    ensureMemoryFts,
    checkMemoryFtsIntegrity,
    type FtsIndexSpec,
    type MemoryFtsInspection
} from './fts-index.js';
export { compileMatchQuery, MAX_QUERY_TERMS } from './query.js';
export {
    searchMemoryKeywords,
    boundExcerpt,
    EXCERPT_MAX_CHARS,
    type MemoryKeywordHit,
    type KeywordSearchOptions
} from './search.js';
