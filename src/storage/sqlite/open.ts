/**
 * Opening the SQLite database (#155, design §4.1–§4.3, §7).
 *
 * `openDatabase` creates the parent directory (mode 0700) and the file (mode 0600) when absent;
 * SQLite gives the `-wal` and `-shm` files the database file's mode. Every connection then sets,
 * in this order: `busy_timeout = 5000`, `journal_mode = WAL`, `synchronous = FULL`,
 * `fullfsync = ON` (a real disk flush per commit on macOS), `foreign_keys = ON`. The open fails
 * closed, naming the restore procedure, when WAL cannot be set, when `quick_check` or
 * `foreign_key_check` reports a problem, or when the file's schema is newer than the code knows;
 * otherwise the schema is brought up to date.
 *
 * `:memory:` (tests) is the one explicit exception, keyed on the path: no file is prepared, and its
 * journal mode is `memory`, which cannot be WAL. A real file that does not report `wal` is refused.
 *
 * Connections use bun:sqlite's strict mode: named parameters bind without their prefix, and a
 * missing parameter is an error instead of NULL.
 */
import { Database } from 'bun:sqlite';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';
import { migrate, type SchemaStep } from './schema';
import { DatabaseOpenRefusedError } from '@/errors';

/** How long a connection waits for another connection's lock before SQLITE_BUSY. */
export const BUSY_TIMEOUT_MS = 5000;

/** The in-memory database path, the one path exempt from the file and WAL rules. */
export const MEMORY_DATABASE_PATH = ':memory:';

export interface OpenDatabaseOptions {
    /** The schema steps to apply; the shipped schema when absent. Tests inject their own. */
    readonly steps?: readonly SchemaStep[]
}

interface ForeignKeyViolationRow {
    table:  string
    rowid:  number | null
    parent: string
}

/** Creates the parent directory (0700) and the file (0600) when absent; leaves existing ones as they are. */
function prepareFile(file: string): void {
    // eslint-disable-next-line n/no-sync -- bun:sqlite opens synchronously; the directory must exist first
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // eslint-disable-next-line n/no-sync -- as above: the file must exist, with its mode, before SQLite opens it
    closeSync(openSync(file, 'a', 0o600));
}

/**
 * Sets the connection pragmas in order, refusing a connection that does not end up in the expected
 * journal mode. `file` is the path the connection was opened with.
 */
export function configureConnection(db: Database, file: string): void {
    db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const expected = file === MEMORY_DATABASE_PATH ? 'memory' : 'wal';
    let mode: string;
    try {
        // The pragma always returns exactly one row.
        mode = (db.query<{ journal_mode: string }, []>('PRAGMA journal_mode = WAL').get() as { journal_mode: string }).journal_mode;
    } catch (error) {
        throw new DatabaseOpenRefusedError(file, 'wal-unavailable', `setting journal_mode = WAL failed: ${String(error)}`);
    }
    if(mode !== expected) {
        throw new DatabaseOpenRefusedError(file, 'wal-unavailable', `journal_mode is ${mode}, expected ${expected}`);
    }
    db.run('PRAGMA synchronous = FULL');
    db.run('PRAGMA fullfsync = ON');
    db.run('PRAGMA foreign_keys = ON');
}

/** The startup checks: `quick_check` must report exactly `ok`, and `foreign_key_check` nothing. */
export function verifyDatabase(db: Database, file: string): void {
    const quickCheck = db.query<{ quick_check: string }, []>('PRAGMA quick_check').all().map(row => row.quick_check).join('; ');
    if(quickCheck !== 'ok') {
        throw new DatabaseOpenRefusedError(file, 'quick-check-failed', quickCheck);
    }
    const violations = db.query<ForeignKeyViolationRow, []>('PRAGMA foreign_key_check').all();
    if(violations.length > 0) {
        const detail = violations.map(row => `${row.table} row ${row.rowid} references a missing ${row.parent} row`).join('; ');
        throw new DatabaseOpenRefusedError(file, 'foreign-key-check-failed', detail);
    }
}

/**
 * Opens (creating when absent) the read-write database at `file`, configured, checked and at the
 * newest schema version. A refused open closes its connection before throwing. The caller closes
 * the returned database.
 */
export function openDatabase(file: string, options: OpenDatabaseOptions = {}): Database {
    if(file !== MEMORY_DATABASE_PATH) {
        prepareFile(file);
    }
    const db = new Database(file, { strict: true });
    try {
        configureConnection(db, file);
        verifyDatabase(db, file);
        migrate(db, file, options.steps);
    } catch (error) {
        db.close();
        throw error;
    }
    return db;
}

/**
 * Opens an existing database read-only, for check tools: never creates, migrates or writes the
 * file (a missing file is an error). Only `busy_timeout` is set.
 */
export function openDatabaseReadOnly(file: string): Database {
    const db = new Database(file, { readonly: true, strict: true });
    db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    return db;
}
