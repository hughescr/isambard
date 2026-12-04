import { Database } from 'bun:sqlite';
import { immediateTransaction } from '../sqlite';

/** The FTS5 table over `memories(path, content)`; external content, so the text is stored once. */
export const MEMORY_FTS_TABLE = 'memory_fts';

/** The triggers that keep the table in step: after insert, after delete, after a real change of path or content. */
export const MEMORY_FTS_TRIGGERS = ['memory_fts_ai', 'memory_fts_ad', 'memory_fts_au'] as const;

/** Every object of the keyword index; the index is complete only when all of them exist. */
export const MEMORY_FTS_OBJECTS = [MEMORY_FTS_TABLE, ...MEMORY_FTS_TRIGGERS] as const;

const CREATE_TABLE = `CREATE VIRTUAL TABLE memory_fts USING fts5(
    path, content, content='memories', content_rowid='id', tokenize='unicode61 remove_diacritics 2')`;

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

/** Which index objects the database holds and which it lacks. */
export interface MemoryFtsInspection {
    readonly present: readonly string[]
    readonly missing: readonly string[]
}

/**
 * Reads `sqlite_schema` only, so it works on a read-only connection. An object counts only for what
 * it is: the table must be an FTS5 virtual table and each trigger must sit on `memories`, so a
 * same-named ordinary table, or a trigger on another table, does not hide a missing piece.
 */
export function inspectMemoryFts(db: Database): MemoryFtsInspection {
    const triggers = MEMORY_FTS_TRIGGERS.map(name => `'${name}'`).join(', ');
    const names = new Set(db.query<{ name: string }, []>(
        `SELECT name FROM sqlite_schema WHERE
            (type = 'table' AND name = '${MEMORY_FTS_TABLE}' AND sql LIKE 'CREATE VIRTUAL TABLE % USING fts5%')
            OR (type = 'trigger' AND tbl_name = 'memories' AND name IN (${triggers}))`
    ).all().map(row => row.name));
    return {
        present: MEMORY_FTS_OBJECTS.filter(name => names.has(name)),
        missing: MEMORY_FTS_OBJECTS.filter(name => !names.has(name)),
    };
}

/**
 * Makes the keyword index exist and be complete, in one write transaction. The index is derived
 * data and lives outside the schema version. When the table and all three triggers exist nothing
 * else happens; when any is missing, whatever remains is dropped, all four are created and the
 * index is rebuilt from `memories`, so a half-removed index never serves stale postings. A
 * failure rolls everything back and propagates.
 *
 * @returns whether the index was (re)built
 */
export function ensureMemoryFts(db: Database): boolean {
    return immediateTransaction(db, () => {
        if(inspectMemoryFts(db).missing.length === 0) {
            return false;
        }
        for(const trigger of MEMORY_FTS_TRIGGERS) {
            db.run(`DROP TRIGGER IF EXISTS ${trigger}`);
        }
        db.run(`DROP TABLE IF EXISTS ${MEMORY_FTS_TABLE}`);
        db.run(CREATE_TABLE);
        db.run(CREATE_AFTER_INSERT);
        db.run(CREATE_AFTER_DELETE);
        db.run(CREATE_AFTER_UPDATE);
        db.run("INSERT INTO memory_fts(memory_fts) VALUES ('rebuild')");
        return true;
    });
}

/**
 * Verifies a complete index against the content of `memories` with FTS5's `integrity-check`,
 * which writes, so it runs on a private in-memory copy made with `VACUUM INTO`: the source is only
 * read, and works from a read-only connection. Call it only when {@link inspectMemoryFts} found
 * nothing missing.
 *
 * @returns the failure FTS5 reported, or `undefined` when the index matches the content
 */
export function checkMemoryFtsIntegrity(db: Database): string | undefined {
    // A `memdb` database vanishes with its last connection, so one is held open until the check is done;
    // the leading slash makes the name shared between connections, so VACUUM INTO and this handle see one database.
    const uri = `file:/memory-fts-check-${crypto.randomUUID()}?vfs=memdb`;
    const copy = new Database(uri);
    try {
        db.run('VACUUM INTO ?', [uri]);
        try {
            copy.run("INSERT INTO memory_fts(memory_fts, rank) VALUES ('integrity-check', 1)");
            return undefined;
        } catch (error) {
            return String(error);
        }
    } finally {
        copy.close();
    }
}
