/**
 * The testable core of scripts/rebuild-vectors.ts: argument parsing, the rebuild of the vector
 * tables and the exit code, with every machine binding injected. The entry file only wires the
 * real ones.
 *
 * The vectors are derived data: the memories are the record. This drops `memory_vec` (the
 * sqlite-vec virtual table) and `memory_embeddings` (its bookkeeping table) and creates both again,
 * empty, exactly as the storage layer creates them at start, so every live memory becomes pending
 * and the embedding worker re-embeds it after the next start. It is the remedy for vector tables
 * that are themselves damaged, which clearing the bookkeeping cannot repair. Izzy must be stopped:
 * the script cannot check that, and a running Izzy would keep using the tables it dropped.
 *
 * @module scripts/rebuild-vectors-core
 */
import path from 'node:path';
import type { Database } from 'bun:sqlite';
import { ensureVecTables, MEMORY_DATABASE_PATH, type VecDatabase } from '../src/storage';
// The top-level storage barrel does not export dropVecTables; the vector-store module's own barrel does.
import { dropVecTables } from '../src/storage/memory-vec-store';
import { DatabaseOpenRefusedError, TransactionRollbackFailedError } from '@/errors';

/** The machine bindings the script needs. */
export interface RebuildVectorsDeps {
    /** Chooses the SQLite library; must run before the first database is opened. Only Homebrew's can load sqlite-vec. */
    readonly selectSqliteLibrary:  () => void
    /** Opens the existing database read-write; throws {@link DatabaseOpenRefusedError} for a missing or unsound file. */
    readonly openExistingDatabase: (file: string) => Database
    /** Loads sqlite-vec into the connection (production: `loadVecExtension` from `@/storage`). */
    readonly loadVecExtension:     (db: Database) => VecDatabase | { ok: false, error: unknown }
    readonly log:                  (line: string) => void
}

const USAGE = 'Usage: bun --no-env-file scripts/rebuild-vectors.ts <database-file>';

const EXIT_REBUILT = 0;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;

const VECTOR_TABLES = ['memory_vec', 'memory_embeddings'] as const;

/** The absolute database file, or the message that tells the operator what is wrong with the arguments. */
function parseFile(argv: readonly string[]): { file: string } | string {
    if(argv.length !== 1) {
        return USAGE;
    }
    const [file] = argv as readonly [string];
    if(file === '' || file.startsWith('-')) {
        return USAGE;
    }
    // SQLite opens ':memory:' in memory and reads a 'file:' name as a URI, so neither names the operator's database.
    if(file === MEMORY_DATABASE_PATH || file.toLowerCase().startsWith('file:')) {
        return `The database file must be a plain filesystem path, not ':memory:' or a file: URI: ${file}`;
    }
    return { file: path.resolve(file) };
}

/** What dropping `table` removes, in one line; the count is read before the drop and may be unreadable in a damaged table. */
function describeTable(db: Database, table: typeof VECTOR_TABLES[number]): string {
    if(db.query('SELECT 1 FROM sqlite_schema WHERE name = $table').get({ table }) === null) {
        return `${table} was not present.`;
    }
    try {
        // count(*) always returns exactly one row.
        const { n } = db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get() as { n: number };
        return `Removed ${table}: ${n} rows.`;
    } catch (error) {
        return `Removed ${table}: row count unknown (${String(error)}).`;
    }
}

/** What a failure means for the file, by how far the rebuild got. */
function failureConsequence(error: unknown, dropped: boolean): string {
    if(dropped) {
        return 'The vector tables were dropped and not created again; the next start with vector indexing enabled creates them.';
    }
    if(error instanceof TransactionRollbackFailedError) {
        return 'Rolling the drop back failed too, so the state of the vector tables is unknown: run bun --no-env-file tools/storage-check.ts on this file before starting Izzy.';
    }
    return 'Nothing was changed.';
}

/**
 * Drops and re-creates the vector tables of the database named by `argv`. Exit 0 once both exist
 * again, empty; 2 for bad arguments; 1 when the database cannot be opened (the refusal message is
 * printed), sqlite-vec cannot load, or the drop or the re-creation fails. The database is closed on
 * every path that opened it.
 */
export function run(argv: readonly string[], deps: RebuildVectorsDeps): number {
    const parsed = parseFile(argv);
    if(typeof parsed === 'string') {
        deps.log(parsed);
        return EXIT_USAGE;
    }
    const { file } = parsed;

    let db: Database | undefined;
    let dropped = false;
    try {
        deps.log(`Opening the SQLite database ${file}`);
        // The library must be chosen before the first Database is constructed.
        deps.selectSqliteLibrary();
        db = deps.openExistingDatabase(file);
        const loaded = deps.loadVecExtension(db);
        if(!loaded.ok) {
            deps.log(`Cannot load the sqlite-vec extension, so the vector tables cannot be rebuilt: ${String(loaded.error)}. Install Homebrew's SQLite (brew install sqlite) and run this again. Nothing was changed.`);
            return EXIT_FAILED;
        }
        const removed = VECTOR_TABLES.map(table => describeTable(loaded.db, table));
        dropVecTables(loaded);
        dropped = true;
        ensureVecTables(loaded);
        for(const line of removed) {
            deps.log(line);
        }
        deps.log('Created memory_vec and memory_embeddings, both empty.');
        deps.log('Every live memory is now pending. Start Izzy with vector indexing enabled: the embedding worker re-embeds every memory in the background, and semantic search finds a memory only once it has been re-embedded.');
        return EXIT_REBUILT;
    } catch (error) {
        deps.log(error instanceof DatabaseOpenRefusedError ? error.message : `Unexpected error: ${String(error)}. ${failureConsequence(error, dropped)}`);
        return EXIT_FAILED;
    } finally {
        db?.close();
    }
}
