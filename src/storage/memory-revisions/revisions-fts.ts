import type { Database } from 'bun:sqlite';
import {
    ensureFtsIndex,
    FTS_TOKENIZER,
    inspectFtsIndex,
    type FtsIndexSpec,
    type MemoryFtsInspection
} from '../memory-fts/fts-index';
import { REVISION_CAPTURE_TRIGGERS } from '../sqlite';

/** The FTS5 table over `memory_revisions(path, content)`; external content, so the text is stored once. */
export const MEMORY_REVISIONS_FTS_TABLE = 'memory_revisions_fts';

/** The one trigger: revisions are append-only, so only an insert needs indexing. */
export const MEMORY_REVISIONS_FTS_TRIGGERS = ['memory_revisions_fts_ai'] as const;

/** Every object of the revision keyword index; the index is complete only when all of them exist. */
export const MEMORY_REVISIONS_FTS_OBJECTS = [MEMORY_REVISIONS_FTS_TABLE, ...MEMORY_REVISIONS_FTS_TRIGGERS] as const;

const CREATE_TABLE = `CREATE VIRTUAL TABLE memory_revisions_fts USING fts5(
    path, content, content='memory_revisions', content_rowid='id', tokenize='${FTS_TOKENIZER}')`;

const CREATE_AFTER_INSERT = `CREATE TRIGGER memory_revisions_fts_ai AFTER INSERT ON memory_revisions BEGIN
    INSERT INTO memory_revisions_fts(rowid, path, content) VALUES (new.id, new.path, new.content);
END`;

/**
 * The keyword index over the revision history: derived data like the live index, built and rebuilt at
 * start when any object is missing, outside the schema version. Unlike it, the data it derives from
 * (`memory_revisions`) is permanent.
 */
export const MEMORY_REVISIONS_FTS_SPEC: FtsIndexSpec = {
    table:       MEMORY_REVISIONS_FTS_TABLE,
    triggers:    MEMORY_REVISIONS_FTS_TRIGGERS,
    sourceTable: 'memory_revisions',
    create:      [CREATE_TABLE, CREATE_AFTER_INSERT],
    rebuild:     "INSERT INTO memory_revisions_fts(memory_revisions_fts) VALUES ('rebuild')",
};

/** Which revision index objects the database holds and which it lacks; reads `sqlite_schema` only. */
export function inspectMemoryRevisionsFts(db: Database): MemoryFtsInspection {
    return inspectFtsIndex(db, MEMORY_REVISIONS_FTS_SPEC);
}

/**
 * Makes the revision keyword index exist and be complete (see `ensureFtsIndex`).
 *
 * @returns whether the index was (re)built
 */
export function ensureMemoryRevisionsFts(db: Database): boolean {
    return ensureFtsIndex(db, MEMORY_REVISIONS_FTS_SPEC);
}

/**
 * The permanent triggers that record revisions, by whether the database holds them (each must sit on
 * `memories`). A missing one means history is silently not being recorded. Reads `sqlite_schema` only.
 */
export function inspectRevisionCapture(db: Database): MemoryFtsInspection {
    const names = new Set(db.query<{ name: string }, []>(
        `SELECT name FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'memories'
            AND name IN (${REVISION_CAPTURE_TRIGGERS.map(name => `'${name}'`).join(', ')})`
    ).all().map(row => row.name));
    return {
        present: REVISION_CAPTURE_TRIGGERS.filter(name => names.has(name)),
        missing: REVISION_CAPTURE_TRIGGERS.filter(name => !names.has(name)),
    };
}
