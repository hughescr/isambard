import { Database } from 'bun:sqlite';
import { immediateTransaction } from '../sqlite';

/** The FTS5 table over `memories(path, content)`; external content, so the text is stored once. */
export const MEMORY_FTS_TABLE = 'memory_fts';

/** The triggers that keep the table in step: after insert, after delete, after a real change of path or content. */
export const MEMORY_FTS_TRIGGERS = ['memory_fts_ai', 'memory_fts_ad', 'memory_fts_au'] as const;

/** Every object of the keyword index; the index is complete only when all of them exist. */
export const MEMORY_FTS_OBJECTS = [MEMORY_FTS_TABLE, ...MEMORY_FTS_TRIGGERS] as const;

/** The tokenizer of every keyword index, so a word matches the same way in the live memories and in the revisions. */
export const FTS_TOKENIZER = 'unicode61 remove_diacritics 2';

/** Byte offsets of the file-format write and read versions in a SQLite database header. */
const FILE_FORMAT_WRITE_VERSION_OFFSET = 18;
const FILE_FORMAT_READ_VERSION_OFFSET = 19;
/** The header value for a rollback-journal database; 2 means write-ahead log. */
const ROLLBACK_JOURNAL_FORMAT = 1;

const CREATE_TABLE = `CREATE VIRTUAL TABLE memory_fts USING fts5(
    path, content, content='memories', content_rowid='id', tokenize='${FTS_TOKENIZER}')`;

const CREATE_AFTER_INSERT = `CREATE TRIGGER memory_fts_ai AFTER INSERT ON memories BEGIN
    INSERT INTO memory_fts(rowid, path, content) VALUES (new.id, new.path, new.content);
END`;

const CREATE_AFTER_DELETE = `CREATE TRIGGER memory_fts_ad AFTER DELETE ON memories BEGIN
    INSERT INTO memory_fts(memory_fts, rowid, path, content) VALUES ('delete', old.id, old.path, old.content);
END`;

/** `WHEN` keeps metadata-only edits and access counting away from the index: `update()` names `content` even when it is unchanged. */
const CREATE_AFTER_UPDATE = `CREATE TRIGGER memory_fts_au AFTER UPDATE OF path, content ON memories
WHEN old.path IS NOT new.path OR old.content IS NOT new.content BEGIN
    INSERT INTO memory_fts(memory_fts, rowid, path, content) VALUES ('delete', old.id, old.path, old.content);
    INSERT INTO memory_fts(rowid, path, content) VALUES (new.id, new.path, new.content);
END`;

/**
 * One derived keyword index: an FTS5 table over `sourceTable` and the triggers that keep it in step.
 * Derived data, outside the schema version, rebuilt from the source table whenever any object is missing.
 */
export interface FtsIndexSpec {
    /** The FTS5 table. */
    readonly table:       string
    /** The triggers, each of which must sit on `sourceTable`. */
    readonly triggers:    readonly string[]
    readonly sourceTable: string
    /** The statements that create the table and then every trigger. */
    readonly create:      readonly string[]
    /** The statement that fills the table from the source table. */
    readonly rebuild:     string
}

/** The keyword index over the live memories. */
export const MEMORY_FTS_SPEC: FtsIndexSpec = {
    table:       MEMORY_FTS_TABLE,
    triggers:    MEMORY_FTS_TRIGGERS,
    sourceTable: 'memories',
    create:      [CREATE_TABLE, CREATE_AFTER_INSERT, CREATE_AFTER_DELETE, CREATE_AFTER_UPDATE],
    rebuild:     "INSERT INTO memory_fts(memory_fts) VALUES ('rebuild')",
};

/** Which index objects the database holds and which it lacks. */
export interface MemoryFtsInspection {
    readonly present: readonly string[]
    readonly missing: readonly string[]
}

/**
 * Reads `sqlite_schema` only, so it works on a read-only connection. An object counts only for what
 * it is: the table must be an FTS5 virtual table and each trigger must sit on the source table, so a
 * same-named ordinary table, or a trigger on another table, does not hide a missing piece.
 */
export function inspectFtsIndex(db: Database, spec: FtsIndexSpec): MemoryFtsInspection {
    const triggers = spec.triggers.map(name => `'${name}'`).join(', ');
    const names = new Set(db.query<{ name: string }, []>(
        `SELECT name FROM sqlite_schema WHERE
            (type = 'table' AND name = '${spec.table}' AND sql LIKE 'CREATE VIRTUAL TABLE % USING fts5%')
            OR (type = 'trigger' AND tbl_name = '${spec.sourceTable}' AND name IN (${triggers}))`
    ).all().map(row => row.name));
    const objects = [spec.table, ...spec.triggers];
    return {
        present: objects.filter(name => names.has(name)),
        missing: objects.filter(name => !names.has(name)),
    };
}

/** {@link inspectFtsIndex} for the live memories' keyword index. */
export function inspectMemoryFts(db: Database): MemoryFtsInspection {
    return inspectFtsIndex(db, MEMORY_FTS_SPEC);
}

/**
 * Makes an index exist and be complete, in one write transaction. The index is derived data and
 * lives outside the schema version. When the table and every trigger exist nothing else happens;
 * when any is missing, whatever remains is dropped, all are created and the index is rebuilt from the
 * source table, so a half-removed index never serves stale postings. A failure rolls everything back
 * and propagates.
 *
 * @returns whether the index was (re)built
 */
export function ensureFtsIndex(db: Database, spec: FtsIndexSpec): boolean {
    return immediateTransaction(db, () => {
        if(inspectFtsIndex(db, spec).missing.length === 0) {
            return false;
        }
        for(const trigger of spec.triggers) {
            db.run(`DROP TRIGGER IF EXISTS ${trigger}`);
        }
        db.run(`DROP TABLE IF EXISTS ${spec.table}`);
        for(const statement of spec.create) {
            db.run(statement);
        }
        db.run(spec.rebuild);
        return true;
    });
}

/** {@link ensureFtsIndex} for the live memories' keyword index. */
export function ensureMemoryFts(db: Database): boolean {
    return ensureFtsIndex(db, MEMORY_FTS_SPEC);
}

/**
 * Marks a serialized database as rollback-journal rather than write-ahead-log, in place, so it opens
 * as an in-memory database (which has no log to share). Only the header is touched.
 *
 * @internal Exported for tests; used by {@link checkFtsIntegrity}.
 * @returns the same image
 */
export function asRollbackJournalImage(image: Uint8Array): Uint8Array {
    image[FILE_FORMAT_WRITE_VERSION_OFFSET] = ROLLBACK_JOURNAL_FORMAT;
    image[FILE_FORMAT_READ_VERSION_OFFSET] = ROLLBACK_JOURNAL_FORMAT;
    return image;
}

/**
 * Verifies complete indexes against their source tables with FTS5's `integrity-check`, which
 * writes, so it runs on one private in-memory copy made from a single `serialize()` of the source:
 * the source is only read, and works from a read-only connection. Call it only for indexes
 * {@link inspectFtsIndex} found nothing missing in.
 *
 * Nothing here depends on the SQLite build's URI-filename support, which differs between the system
 * library on macOS and the one bundled with Bun on Linux. A serialized file in write-ahead-log mode
 * cannot be opened in memory, so the two header version bytes are set to the rollback-journal value;
 * a copy has no log to share. Tables of virtual-table modules that are not registered on the source
 * connection (sqlite-vec's `vec0`) are carried as schema text only and are never touched.
 *
 * @returns for each spec, in order, the failure FTS5 reported, or `undefined` when the index matches its source
 */
export function checkFtsIntegrity(db: Database, specs: readonly FtsIndexSpec[]): (string | undefined)[] {
    if(specs.length === 0) {
        return [];
    }
    const copy = Database.deserialize(asRollbackJournalImage(db.serialize()));
    try {
        return specs.map((spec) => {
            try {
                copy.run(`INSERT INTO ${spec.table}(${spec.table}, rank) VALUES ('integrity-check', 1)`);
                return undefined;
            } catch (error) {
                return String(error);
            }
        });
    } finally {
        copy.close();
    }
}

/** {@link checkFtsIntegrity} for the live memories' keyword index alone. */
export function checkMemoryFtsIntegrity(db: Database): string | undefined {
    const [failure] = checkFtsIntegrity(db, [MEMORY_FTS_SPEC]);
    return failure;
}
