/**
 * The testable core of scripts/restore-memory.ts: argument parsing, the copy of one memory from a
 * backup copy of the database into the live one, and the exit code, with every machine binding
 * injected. The entry file only wires the real ones.
 *
 * The backup is opened read-only and the live database with `openExistingDatabase` (never created).
 * The memory row and its tags go in ONE `BEGIN IMMEDIATE` transaction on a second connection, so the
 * script is safe while Izzy runs: the write lock is held for two statements. The live database
 * assigns the new id; every other column keeps the backup's value (created and updated times,
 * expiry, access counters, content hash). No vector statement runs: the embedding worker finds a
 * memory without a bookkeeping row and embeds it at its next wake.
 *
 * @module scripts/restore-memory-core
 */
import type { Database } from 'bun:sqlite';
import path from 'node:path';
import { immediateTransaction, isMemoryPath, MEMORY_DATABASE_PATH, memoryPathControlError, readUserVersion } from '../src/storage';
import { DatabaseOpenRefusedError, readerString, readerText } from '@/errors';

/** The machine bindings the script needs. */
export interface RestoreMemoryDeps {
    readonly loadStorageDbPath:    () => string
    /** Chooses the SQLite library; must run before the first database is opened. */
    readonly selectSqliteLibrary:  () => void
    /** Opens the backup copy read-only; throws when it cannot. */
    readonly openReadOnly:         (file: string) => Database
    /** Opens the existing live database read-write; throws {@link DatabaseOpenRefusedError} for a missing or unsound file. */
    readonly openExistingDatabase: (file: string) => Database
    /** Epoch milliseconds. */
    readonly now:                  () => number
    readonly log:                  (line: string) => void
}

const USAGE = 'Usage: bun scripts/restore-memory.ts <backup-db-file> <memory-path>';

/**
 * The schema versions a backup may have: the source query reads only `memories` and `memory_tags`
 * columns that versions 2 to 4 left as they were, so a Time Machine copy from before any of these
 * migrations restores as well as a version 4 backup. Any other version is refused: whether a new
 * schema version can be read here is decided when that version is added.
 */
const READABLE_BACKUP_VERSIONS: readonly number[] = [1, 2, 3, 4];

const EXIT_RESTORED = 0;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;

/** The memory row as the backup holds it, in the column names of `memories`. */
interface SourceRow {
    readonly id:               number
    readonly content:          string
    readonly content_type:     string
    readonly content_hash:     string
    readonly metadata:         string
    readonly access_count:     number
    readonly last_accessed_at: string | null
    readonly created_at:       string
    readonly updated_at:       string
    readonly expires_at:       number | null
}

interface Request {
    readonly backupFile: string
    readonly memoryPath: string
}

/** The parsed request, or the message that tells the operator what is wrong with the arguments. */
function parseRequest(argv: readonly string[]): Request | string {
    if(argv.length !== 2) {
        return USAGE;
    }
    const [backupFile, memoryPath] = argv as readonly [string, string];
    if(backupFile === '' || backupFile.startsWith('-')) {
        return USAGE;
    }
    // SQLite opens ':memory:' in memory and reads a 'file:' name as a URI, so neither names the backup copy the operator means.
    if(backupFile === MEMORY_DATABASE_PATH || backupFile.toLowerCase().startsWith('file:')) {
        return `The backup must be a plain filesystem path, not ':memory:' or a file: URI: ${backupFile}`;
    }
    const pathError = memoryPathControlError(memoryPath);
    if(pathError !== undefined) {
        return `Invalid memory path ${JSON.stringify(memoryPath)}: ${pathError}`;
    }
    if(!isMemoryPath(memoryPath)) {
        return `Invalid memory path ${JSON.stringify(memoryPath)}: it must start with /, must not be / alone, must not end with / and must not contain //`;
    }
    // Absolute once, so the same-file guard, the open and the report name the same file.
    return { backupFile: path.resolve(backupFile), memoryPath };
}

/** `1 tag`, `3 tags`. */
function tagCount(count: number): string {
    return `${count} ${count === 1 ? 'tag' : 'tags'}`;
}

/** The expiry as an ISO time, `never`, or undefined when the epoch seconds are past what a date can hold. */
function describeExpiry(expiresAt: number | null): string | undefined {
    if(expiresAt === null) {
        return 'never';
    }
    const expiry = new Date(expiresAt * 1000);
    return Number.isNaN(expiry.getTime()) ? undefined : expiry.toISOString();
}

/**
 * What reading the backup found: the row and its tags with every line to print after the commit
 * (formatted here, before the transaction, so nothing can fail once the memory is written), or the
 * refusal to print.
 */
type SourceResult = { readonly row: SourceRow, readonly tags: readonly string[], readonly report: readonly string[] } | { readonly refusal: string };

/** The lines printed once the copy has committed. */
function restoredReport({ backupFile, memoryPath }: Request, dbPath: string, row: SourceRow, tags: readonly string[], expires: string, nowMs: number): string[] {
    return [
        `Restored ${memoryPath} from ${backupFile} into ${dbPath}: ${tagCount(tags.length)}, created ${row.created_at}, updated ${row.updated_at}, expires ${expires}.`,
        ...row.expires_at !== null && row.expires_at * 1000 <= nowMs
            ? ['Warning: this memory has already expired, so the hourly expiry pass deletes it again. Create it afresh instead if you want to keep it.']
            : [],
        'No vector was written. Izzy\'s embedding worker embeds the memory at its next wake (the next memory write or the hourly expiry pass).',
    ];
}

function readSource(backup: Database, request: Request, dbPath: string, nowMs: number): SourceResult {
    const { backupFile, memoryPath } = request;
    const version = readUserVersion(backup);
    if(!READABLE_BACKUP_VERSIONS.includes(version)) {
        return { refusal: `The backup ${backupFile} has schema version ${version}, but this code reads versions ${new Intl.ListFormat('en-GB').format(READABLE_BACKUP_VERSIONS.map(String))}; nothing was changed. Restore the whole file instead, or use the code version that wrote the backup.` };
    }
    const row = backup.query<SourceRow, { path: string }>(
        `SELECT id, content, content_type, content_hash, metadata, access_count, last_accessed_at, created_at, updated_at, expires_at
         FROM memories WHERE path = $path`
    ).get({ path: memoryPath });
    if(row === null) {
        return { refusal: `Memory ${memoryPath} is not in the backup ${backupFile}; nothing was changed.` };
    }
    const expires = describeExpiry(row.expires_at);
    if(expires === undefined) {
        return { refusal: `Memory ${memoryPath} in the backup ${backupFile} has an expiry (${row.expires_at} epoch seconds) that is not a valid time; nothing was changed.` };
    }
    const tags = backup.query<{ tag: string }, { id: number }>('SELECT tag FROM memory_tags WHERE memory_id = $id ORDER BY tag')
        .all({ id: row.id }).map(({ tag }) => tag);
    return { row, tags, report: restoredReport(request, dbPath, row, tags, expires, nowMs) };
}

/** Inserts the row and its tags in one transaction; false, with nothing written, when the path already exists. */
function copyMemory(live: Database, memoryPath: string, row: SourceRow, tags: readonly string[]): boolean {
    return immediateTransaction(live, () => {
        if(live.query('SELECT 1 FROM memories WHERE path = $path').get({ path: memoryPath }) !== null) {
            return false;
        }
        const { lastInsertRowid } = live.query(`
            INSERT INTO memories (path, content, content_type, content_hash, metadata, access_count, last_accessed_at, created_at, updated_at, expires_at)
            VALUES ($path, $content, $contentType, $contentHash, $metadata, $accessCount, $lastAccessedAt, $createdAt, $updatedAt, $expiresAt)
        `).run({
            path:           memoryPath,
            content:        row.content,
            contentType:    row.content_type,
            contentHash:    row.content_hash,
            metadata:       row.metadata,
            accessCount:    row.access_count,
            lastAccessedAt: row.last_accessed_at,
            createdAt:      row.created_at,
            updatedAt:      row.updated_at,
            expiresAt:      row.expires_at,
        });
        live.query('INSERT INTO memory_tags (tag, memory_id) SELECT value, $id FROM json_each($tags)')
            .run({ id: lastInsertRowid, tags: JSON.stringify(tags) });
        return true;
    });
}

function describeError(error: unknown): string {
    return error instanceof DatabaseOpenRefusedError ? readerText(error) : `Unexpected error: ${readerString(error)}`;
}

/**
 * Copies one memory and its tags from the backup into the live database. Exit 0 once they are
 * committed; 2 for bad arguments (or a backup that is the live file); 1 when the backup cannot be
 * read, the path is not in the backup or is already in the live database, the live database cannot
 * be opened (the refusal message is printed), or the write fails (nothing is written then). Both
 * databases are closed on every path that opened them.
 */
export function run(argv: readonly string[], deps: RestoreMemoryDeps): number {
    const request = parseRequest(argv);
    if(typeof request === 'string') {
        deps.log(request);
        return EXIT_USAGE;
    }

    let backup: Database | undefined;
    let live: Database | undefined;
    try {
        const dbPath = deps.loadStorageDbPath();
        if(path.resolve(request.backupFile) === path.resolve(dbPath)) {
            deps.log(`The backup and the live database are the same file: ${dbPath}. Name a copy of the backup.`);
            return EXIT_USAGE;
        }
        // The library must be chosen before the first Database is constructed.
        deps.selectSqliteLibrary();
        try {
            backup = deps.openReadOnly(request.backupFile);
        } catch (error) {
            deps.log(`Cannot open the backup ${request.backupFile}: ${String(error)}`);
            return EXIT_FAILED;
        }
        const source = readSource(backup, request, dbPath, deps.now());
        if('refusal' in source) {
            deps.log(source.refusal);
            return EXIT_FAILED;
        }
        live = deps.openExistingDatabase(dbPath);
        if(!copyMemory(live, request.memoryPath, source.row, source.tags)) {
            deps.log(`Memory ${request.memoryPath} already exists in the live database ${dbPath}; nothing was changed. Delete it there first if you want the backup's version.`);
            return EXIT_FAILED;
        }
        for(const line of source.report) {
            deps.log(line);
        }
        return EXIT_RESTORED;
    } catch (error) {
        deps.log(describeError(error));
        return EXIT_FAILED;
    } finally {
        // Nested, so a failing close of one database still leaves the other its close attempt.
        try {
            live?.close();
        } finally {
            backup?.close();
        }
    }
}
