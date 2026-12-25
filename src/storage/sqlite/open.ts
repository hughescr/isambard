/**
 * Opening the SQLite database (#155).
 *
 * The file holds private data, so a directory, file or `-wal`/`-shm` file that is open to other users
 * is refused, with the `chmod` that fixes it; the mode of anything that already existed is never
 * changed. SQLite gives the `-wal` and `-shm` files the database file's mode.
 *
 * The open also fails when WAL cannot be set, when a check reports a problem or cannot run, when
 * the file's schema is newer than the code knows, or when an existing file holds no Izzy (it would
 * become a new, empty one without a word). `fullfsync` is on because only that gives a real
 * disk flush per commit on macOS. `:memory:` (tests) is the one exception: it has no file to check, and
 * its journal mode cannot be WAL.
 *
 * Connections use bun:sqlite's strict mode: named parameters bind without their prefix, and a
 * missing parameter is an error instead of NULL.
 */
import { Database } from 'bun:sqlite';
import { closeSync, mkdirSync, openSync, statSync } from 'node:fs';
import path from 'node:path';
import { MEMORY_DATABASE_PATH, migrate, readUserVersion, type SchemaStep } from './schema';
import { DatabaseOpenRefusedError, type DatabaseOpenRefusalReason } from '@/errors';

/** How long a connection waits for another connection's lock before SQLITE_BUSY. */
export const BUSY_TIMEOUT_MS = 5000;

/** What the start and the storage check say about a file at version 0 without a memories table. */
export const EMPTY_DATABASE_DETAIL = "user_version: 0, and no memories table: the file is empty or is not Izzy's database";

export interface OpenDatabaseOptions {
    /** The schema steps to apply; the shipped schema when absent. Tests inject their own. */
    readonly steps?:          readonly SchemaStep[]
    /** Refuse to open an existing file, even if it appears just before the reservation. */
    readonly exclusive?:      true
    /** Called after this open exclusively creates the file, before SQLite setup can fail. */
    readonly onFileReserved?: () => void
}

interface ForeignKeyViolationRow {
    table:  string
    rowid:  number | null
    parent: string
}

/** `value` single-quoted for a POSIX shell, so a path with spaces (`Application Support`) or quotes pastes as one argument. */
function shellQuote(value: string): string {
    return `'${value.replaceAll("'", String.raw`'\''`)}'`;
}

/**
 * Refuses `target` (the directory, the file or a side file of the database `file`) when it exists
 * with any group or other permission bit set; `privateMode` is the mode the named fix sets.
 */
function refuseUnlessPrivate(file: string, target: string, privateMode: string): void {
    // eslint-disable-next-line n/no-sync -- bun:sqlite opens synchronously; the check must come before the open
    const stats = statSync(target, { throwIfNoEntry: false });
    // eslint-disable-next-line no-bitwise -- permission bits are a bit mask: 0o077 is every group and other bit
    if(stats !== undefined && (stats.mode & 0o077) !== 0) {
        // eslint-disable-next-line no-bitwise -- as above: 0o777 keeps only the permission bits of the mode
        const mode = (stats.mode & 0o777).toString(8).padStart(4, '0');
        throw new DatabaseOpenRefusedError(file, 'unsafe-permissions', `${target} has mode ${mode}, open to other users; run: chmod ${privateMode} ${shellQuote(target)}`);
    }
}

/**
 * Creates the parent directory (0700) and reserves the file (0600, exclusively), leaving
 * existing ones as they are.
 */
function prepareFile(file: string, { exclusive, onFileReserved }: OpenDatabaseOptions): void {
    const directory = path.dirname(file);
    // eslint-disable-next-line n/no-sync -- bun:sqlite opens synchronously; the directory must exist first
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if(exclusive) {
        refuseUnlessPrivate(file, directory, '700');
    }
    try {
        // eslint-disable-next-line n/no-sync -- as above: the file must exist, with its mode, before SQLite opens it
        const fd = openSync(file, 'wx', 0o600);
        try {
            onFileReserved?.();
        } finally {
            // eslint-disable-next-line n/no-sync -- close the reservation before SQLite takes over
            closeSync(fd);
        }
    } catch (error) {
        if(exclusive || (error as NodeJS.ErrnoException).code !== 'EEXIST') {
            throw error;
        }
    }
}

function checkFilePermissions(file: string): void {
    refuseUnlessPrivate(file, path.dirname(file), '700');
    for(const target of [file, `${file}-wal`, `${file}-shm`]) {
        refuseUnlessPrivate(file, target, '600');
    }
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
        throw new DatabaseOpenRefusedError(file, 'wal-unavailable', 'setting journal_mode = WAL failed', error);
    }
    if(mode !== expected) {
        throw new DatabaseOpenRefusedError(file, 'wal-unavailable', `journal_mode is ${mode}, expected ${expected}`);
    }
    db.run('PRAGMA synchronous = FULL');
    db.run('PRAGMA fullfsync = ON');
    db.run('PRAGMA foreign_keys = ON');
}

/** Runs a check pragma; one that throws is a refusal for `reason`, with the SQLite error as its cause. */
function runCheck<Row>(db: Database, file: string, pragma: string, reason: DatabaseOpenRefusalReason): Row[] {
    try {
        return db.query<Row, []>(`PRAGMA ${pragma}`).all();
    } catch (error) {
        throw new DatabaseOpenRefusedError(file, reason, `PRAGMA ${pragma} failed`, error);
    }
}

/** The startup checks: `quick_check` must report exactly `ok`, and `foreign_key_check` nothing; both must run. */
export function verifyDatabase(db: Database, file: string): void {
    const quickCheck = runCheck<{ quick_check: string }>(db, file, 'quick_check', 'quick-check-failed').map(row => row.quick_check).join('; ');
    if(quickCheck !== 'ok') {
        throw new DatabaseOpenRefusedError(file, 'quick-check-failed', 'PRAGMA quick_check reported damage', undefined, quickCheck);
    }
    const violations = runCheck<ForeignKeyViolationRow>(db, file, 'foreign_key_check', 'foreign-key-check-failed');
    if(violations.length > 0) {
        const detail = violations.map(row => `${row.table} row ${row.rowid} references a missing ${row.parent} row`).join('; ');
        throw new DatabaseOpenRefusedError(file, 'foreign-key-check-failed', detail);
    }
}

/** Runs `setup` on the new connection, closing it before rethrowing when setup fails. */
function closeOnFailure(db: Database, setup: () => void): Database {
    try {
        setup();
    } catch (error) {
        db.close();
        throw error;
    }
    return db;
}

/**
 * Opens (creating when absent) the read-write database at `file`, configured, checked and at the
 * newest schema version. Exclusive creation checks the parent before reserving the file and
 * notifies the caller as soon as it owns the reservation. A refused open closes its connection
 * before throwing. The caller closes the returned database.
 */
export function openDatabase(file: string, options: OpenDatabaseOptions = {}): Database {
    if(file !== MEMORY_DATABASE_PATH) {
        prepareFile(file, options);
        checkFilePermissions(file);
    }
    return finishOpen(new Database(file, { strict: true }), file, options.steps);
}

/** Only `openDatabase` starts a new instance, so an existing file must already hold one. */
function refuseEmpty(db: Database, file: string): void {
    if(readUserVersion(db) === 0 && db.query("SELECT 1 FROM sqlite_schema WHERE name = 'memories'").get() === null) {
        throw new DatabaseOpenRefusedError(file, 'empty-database', EMPTY_DATABASE_DETAIL);
    }
}

/** Opens a database read-write without creating its parent, reserving a file or starting a new instance in an empty one. */
export function openExistingDatabase(file: string): Database {
    // eslint-disable-next-line n/no-sync -- bun:sqlite opens synchronously; diagnose an absent file before opening it
    if(statSync(file, { throwIfNoEntry: false }) === undefined) {
        throw new DatabaseOpenRefusedError(file, 'missing-file', 'the file does not exist; for a new or reset instance run: bun tools/storage-init.ts');
    }
    checkFilePermissions(file);
    return finishOpen(new Database(file, { readwrite: true, create: false, strict: true }), file, undefined, refuseEmpty);
}

function finishOpen(db: Database, file: string, steps?: readonly SchemaStep[], refuse?: typeof refuseEmpty): Database {
    return closeOnFailure(db, () => {
        configureConnection(db, file);
        verifyDatabase(db, file);
        refuse?.(db, file);
        migrate(db, file, steps);
    });
}

/**
 * Opens an existing database read-only, for check tools: never creates, migrates or writes the
 * file (a missing file is an error). Only `busy_timeout` is set; a failure closes the connection.
 */
export function openDatabaseReadOnly(file: string): Database {
    const db = new Database(file, { readonly: true, strict: true });
    return closeOnFailure(db, () => {
        db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    });
}
