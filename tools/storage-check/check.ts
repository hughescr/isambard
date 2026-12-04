/**
 * The read-only storage check (#155; one item of the trial period's ready-to-delete checklist in
 * docs/storage-operations.md): the file's integrity, its foreign keys,
 * its schema version and a row count per table, with a verdict that is clean only when nothing is
 * wrong. It runs only reads, through a connection the caller opened read-only.
 *
 * The keyword index (`memory_fts`, FTS5, and its triggers) is inspected in `sqlite_schema` and, when
 * complete, verified against the memories with FTS5's `integrity-check`. That command writes, so it
 * runs on a private in-memory copy of the file made with `VACUUM INTO`; the file itself is only read.
 *
 * The vector tables (`memory_vec`, a sqlite-vec virtual table, and the shadow tables it keeps) are
 * never queried: that needs the sqlite-vec extension, and the check must work, and say so, without
 * it. `memory_embeddings` is an ordinary table and supplies the informational vector checks.
 */
import path from 'node:path';
import type { Database } from 'bun:sqlite';
import { checkVectors, formatVectorCheck, type VectorCheckOptions, type VectorCheckResult } from './vectors';
import { checkMemoryFtsIntegrity, inspectMemoryFts, MEMORY_DATABASE_PATH, MEMORY_FTS_TABLE, readUserVersion, SCHEMA_VERSION } from '@/storage';

export class UsageError extends Error {
    override readonly name = 'UsageError';
}

export interface ForeignKeyViolation {
    readonly table:  string
    readonly rowid:  number | null
    readonly parent: string
}

export interface TableCount {
    readonly table: string
    readonly rows:  number
}

/** The keyword index (`memory_fts` and its three triggers), derived data Izzy builds at start. */
export interface KeywordIndexCheck {
    /** The index objects the file holds. All absent is normal for a file Izzy has not started on since the feature. */
    readonly present:        readonly string[]
    readonly missing:        readonly string[]
    /** What FTS5's integrity-check reported against the content; `undefined` when it passed or the index is absent or incomplete. */
    readonly integrityError: string | undefined
}

export interface StorageCheckResult {
    /** The rows `PRAGMA integrity_check` returned; exactly `['ok']` when the file is sound. */
    readonly integrityCheck:         readonly string[]
    readonly foreignKeyViolations:   readonly ForeignKeyViolation[]
    readonly userVersion:            number
    /** Every ordinary table, by name, with its row count. */
    readonly tables:                 readonly TableCount[]
    /** Virtual tables, left unqueried because they need an extension; their shadow tables are left out too. */
    readonly unqueriedVirtualTables: readonly string[]
    readonly keywordIndex:           KeywordIndexCheck
    readonly vectors:                VectorCheckResult | undefined
}

export interface StorageCheckDeps {
    /**
     * Selects the process's SQLite library (production: `selectSqliteLibrary` from `@/storage`),
     * called once before the database is opened, so the check reads the file with the same library
     * as the application; throws when no library can be selected.
     */
    readonly selectSqliteLibrary: () => void
    /** Opens an existing database read-only; throws when it cannot. */
    readonly openReadOnly:        (file: string) => Database
    readonly log:                 (line: string) => void
    /** Epoch milliseconds; defaults to the system clock. */
    readonly now?:                () => number
}

const USAGE = 'Usage: bun tools/storage-check.ts <database-file> [--model <name>]';
const EXIT_CLEAN = 0;
const EXIT_NOT_CLEAN = 1;
const EXIT_USAGE = 2;

interface TableEntry {
    name: string
    sql:  string
}

function quoteIdentifier(name: string): string {
    return `"${name.replaceAll('"', '""')}"`;
}

/** A virtual table's shadow tables are named `<virtual table>_<suffix>`. */
function isLeftOut(name: string, virtualTables: readonly string[]): boolean {
    return name.startsWith('sqlite_') || virtualTables.some(virtual => name === virtual || name.startsWith(`${virtual}_`));
}

/** Runs the checks against an open database and returns what they found. Only reads. */
export function checkStorage(db: Database, options: VectorCheckOptions = {}): StorageCheckResult {
    const integrityCheck = db.query<{ integrity_check: string }, []>('PRAGMA integrity_check').all().map(row => row.integrity_check);
    const foreignKeyViolations = db.query<ForeignKeyViolation, []>('PRAGMA foreign_key_check').all()
        .map(({ table, rowid, parent }) => ({ table, rowid, parent }));
    const userVersion = readUserVersion(db);
    const entries = db.query<TableEntry, []>("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
    const virtualTables = entries.filter(entry => entry.name === 'memory_vec' || entry.sql.startsWith('CREATE VIRTUAL TABLE')).map(entry => entry.name);
    const { present, missing } = inspectMemoryFts(db);
    // The index is verified on a private in-memory copy (the check may not write the file), and only when complete.
    const keywordIndex = { present, missing, integrityError: missing.length === 0 ? checkMemoryFtsIntegrity(db) : undefined };
    const tables = entries
        .filter(entry => !isLeftOut(entry.name, virtualTables))
        .map(({ name }) => ({
            table: name,
            // count(*) always returns exactly one row.
            rows:  (db.query<{ rows: number }, []>(`SELECT count(*) AS rows FROM ${quoteIdentifier(name)}`).get() as { rows: number }).rows,
        }));
    const vectors = tables.some(({ table }) => table === 'memory_embeddings') ? checkVectors(db, options) : undefined;
    // The keyword index is an FTS5 table, queryable without an extension: it is checked above, not left unqueried.
    const unqueriedVirtualTables = virtualTables.filter(name => name !== MEMORY_FTS_TABLE);
    return { integrityCheck, foreignKeyViolations, userVersion, tables, unqueriedVirtualTables, keywordIndex, vectors };
}

/** Every problem that fails the check, one sentence each. The application refuses to open a file with any foreign-key violation. */
export function problems(result: StorageCheckResult): string[] {
    const integrityCheck = result.integrityCheck.join('; ');
    const { present, missing, integrityError } = result.keywordIndex;
    return [
        ...integrityCheck === 'ok' ? [] : [`integrity_check: ${integrityCheck}`],
        // None present is not a problem: Izzy builds the index at start. Some present is a half-removed index.
        ...present.length > 0 && missing.length > 0 ? [`keyword index is incomplete (missing ${missing.join(', ')}); Izzy rebuilds it at next start`] : [],
        ...integrityError === undefined ? [] : [`keyword index integrity-check: ${integrityError}`],
        ...result.foreignKeyViolations
            .map(({ table, rowid, parent }) => `foreign_key_check: ${table} row ${rowid} references a missing ${parent} row`),
        ...result.userVersion === SCHEMA_VERSION ? [] : [`user_version: ${result.userVersion}, but this code expects ${SCHEMA_VERSION}`],
    ];
}

function formatKeywordIndex({ present, missing, integrityError }: KeywordIndexCheck): string {
    if(present.length === 0) {
        return 'Keyword index: not built yet (created at next start)';
    }
    if(missing.length > 0) {
        return `Keyword index: incomplete, missing ${missing.join(', ')}`;
    }
    return integrityError === undefined ? 'Keyword index: integrity-check ok' : `Keyword index: integrity-check FAILED: ${integrityError}`;
}

/** The report, one line per element, ending in the verdict. */
export function formatReport(file: string, result: StorageCheckResult): string[] {
    const found = problems(result);
    return [
        `Storage check of ${file}`,
        `user_version: ${result.userVersion}`,
        `integrity_check: ${result.integrityCheck.join('; ')}`,
        `foreign_key_check: ${result.foreignKeyViolations.length} violations`,
        'Row counts:',
        ...result.tables.map(({ table, rows }) => `  ${table}: ${rows}`),
        ...(result.unqueriedVirtualTables.length > 0
            ? [`Not queried (virtual tables, need the sqlite-vec extension): ${result.unqueriedVirtualTables.join(', ')}`]
            : []),
        formatKeywordIndex(result.keywordIndex),
        ...formatVectorCheck(result.vectors),
        ...(found.length === 0 ? ['CLEAN'] : ['NOT CLEAN:', ...found.map(problem => `  ${problem}`)]),
    ];
}

function parseArgs(argv: readonly string[]): { file: string, model: string | undefined } {
    const first = argv.at(0);
    const second = argv.at(1);
    const third = argv.at(2);
    const atStart = first === '--model';
    const file = atStart ? third : first;
    const model = atStart ? second : third;
    const validFile = file !== undefined && file !== '' && !file.startsWith('-');
    const validModelFlag = argv.length === 3 && (atStart || second === '--model') && model !== undefined && model.trim() !== '' && !model.startsWith('-');
    if(!validFile || (argv.length !== 1 && !validModelFlag)) {
        throw new UsageError(USAGE);
    }
    // SQLite opens ':memory:' in memory and reads a 'file:' name as a URI, so neither would check the file the report names.
    if(file === MEMORY_DATABASE_PATH || file.toLowerCase().startsWith('file:')) {
        throw new UsageError(`The database file must be a plain filesystem path, not ':memory:' or a file: URI: ${file}`);
    }
    // Absolute once, so the open and the report name the same file.
    return { file: path.resolve(file), model };
}

/** Checks the database named by `argv` and logs the report. Exits 0 only when it is clean, 2 on bad usage. */
export function run(argv: readonly string[], { selectSqliteLibrary, openReadOnly, log, now = Date.now }: StorageCheckDeps): number {
    let args: ReturnType<typeof parseArgs>;
    try {
        args = parseArgs(argv);
    } catch (error) {
        log(String(error));
        return EXIT_USAGE;
    }
    let db: Database | undefined;
    try {
        selectSqliteLibrary();
        db = openReadOnly(args.file);
        const result = checkStorage(db, { model: args.model, nowSeconds: Math.floor(now() / 1000) });
        for(const line of formatReport(args.file, result)) {
            log(line);
        }
        return problems(result).length === 0 ? EXIT_CLEAN : EXIT_NOT_CLEAN;
    } catch (error) {
        log(`Storage check failed: ${String(error)}`);
        return EXIT_NOT_CLEAN;
    } finally {
        db?.close();
    }
}
