/**
 * The read-only storage check (#155; "Checking a database" in docs/storage-operations.md explains
 * what it prints): the file's integrity, its foreign keys, its schema version and a row count per
 * table, with a verdict that is clean only when nothing is wrong. It runs only reads, through a
 * connection the caller opened read-only.
 *
 * The keyword indexes (`memory_fts` over the memories and `memory_revisions_fts` over the revision
 * history, both FTS5, with their triggers) are inspected in `sqlite_schema` and, when complete,
 * verified against their source tables with FTS5's `integrity-check`. That command writes, so both
 * checks run on one private in-memory copy of the file made from `serialize()`; the file itself is
 * only read. The revision history table and the two permanent triggers that record revisions are
 * inspected too: a missing trigger means changes and deletes of identity, state and users memories
 * are silently not being kept, and a missing table (the triggers live on `memories` and survive it)
 * means the history is gone. All three exist from schema version 2 on; on an older file (such as a
 * Time Machine copy from before version 2) they are reported as not applicable, and the schema version
 * is the problem.
 *
 * The vector tables (`memory_vec`, a sqlite-vec virtual table, and the shadow tables it keeps) are
 * never queried: that needs the sqlite-vec extension, and the check must work, and say so, without
 * it. `memory_embeddings` is an ordinary table and supplies the informational vector checks.
 */
import type { Database } from 'bun:sqlite';
import path from 'node:path';
import { checkVectors, formatVectorCheck, type VectorCheckOptions, type VectorCheckResult } from './vectors';
import {
    checkFtsIntegrity,
    EMPTY_DATABASE_DETAIL,
    inspectMemoryFts,
    inspectMemoryRevisionsFts,
    inspectRevisionCapture,
    MEMORY_DATABASE_PATH,
    MEMORY_FTS_SPEC,
    MEMORY_FTS_TABLE,
    MEMORY_REVISIONS_FTS_SPEC,
    MEMORY_REVISIONS_FTS_TABLE,
    readUserVersion,
    SCHEMA_VERSION
} from '@/storage';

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

/** A keyword index (`memory_fts` and its three triggers, or `memory_revisions_fts` and its trigger), derived data Izzy builds at start. */
export interface KeywordIndexCheck {
    /** The index objects the file holds. All absent is normal for a file Izzy has not started on since the feature. */
    readonly present:        readonly string[]
    readonly missing:        readonly string[]
    /** What FTS5's integrity-check reported against the content; `undefined` when it passed or the index is absent or incomplete. */
    readonly integrityError: string | undefined
}

/** The permanent revision capture triggers (schema version 2), by whether the file holds them. */
export interface RevisionCaptureCheck {
    readonly present: readonly string[]
    readonly missing: readonly string[]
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
    /** Whether `memory_revisions`, the permanent revision history (schema version 2), exists as an ordinary table. */
    readonly revisionTablePresent:   boolean
    /** The keyword index over the revision history, inspected apart from the live one. */
    readonly revisionIndex:          KeywordIndexCheck
    /** The two permanent triggers that record revisions; a missing one means history is not being recorded. */
    readonly captureTriggers:        RevisionCaptureCheck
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

const KEYWORD_INDEX_TITLE = 'Keyword index';
const REVISION_INDEX_TITLE = 'Revision keyword index';
const REVISION_TABLE_TITLE = 'Revision history table';
const REVISION_CAPTURE_TITLE = 'Revision capture triggers';

/** The schema version that added the revision history (its table, capture triggers and keyword index). */
const REVISIONS_SINCE_VERSION = 2;

/** Whether the file's schema version has the revision history at all; before it, its parts are not applicable, not missing. */
function hasRevisionHistory({ userVersion }: StorageCheckResult): boolean {
    return userVersion >= REVISIONS_SINCE_VERSION;
}

function notApplicable(title: string, { userVersion }: StorageCheckResult): string {
    return `${title}: not applicable (schema version ${userVersion})`;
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
    const live = inspectMemoryFts(db);
    const revisions = inspectMemoryRevisionsFts(db);
    const captureTriggers = inspectRevisionCapture(db);
    // Each index is verified only when complete, and both on the one private in-memory copy (the check may not write the file).
    const complete = [{ spec: MEMORY_FTS_SPEC, inspection: live }, { spec: MEMORY_REVISIONS_FTS_SPEC, inspection: revisions }]
        .filter(({ inspection }) => inspection.missing.length === 0)
        .map(({ spec }) => spec);
    const failures = new Map(checkFtsIntegrity(db, complete).map((failure, index) => [complete[index], failure]));
    const keywordIndex = { ...live, integrityError: failures.get(MEMORY_FTS_SPEC) };
    const revisionIndex = { ...revisions, integrityError: failures.get(MEMORY_REVISIONS_FTS_SPEC) };
    const tables = entries
        .filter(entry => !isLeftOut(entry.name, virtualTables))
        .map(({ name }) => ({
            table: name,
            // count(*) always returns exactly one row.
            rows:  (db.query<{ rows: number }, []>(`SELECT count(*) AS rows FROM ${quoteIdentifier(name)}`).get() as { rows: number }).rows,
        }));
    const vectors = tables.some(({ table }) => table === 'memory_embeddings') ? checkVectors(db, options) : undefined;
    // The keyword indexes are FTS5 tables, queryable without an extension: they are checked above, not left unqueried.
    const unqueriedVirtualTables = virtualTables.filter(name => name !== MEMORY_FTS_TABLE && name !== MEMORY_REVISIONS_FTS_TABLE);
    const revisionTablePresent = tables.some(({ table }) => table === 'memory_revisions');
    return { integrityCheck, foreignKeyViolations, userVersion, tables, unqueriedVirtualTables, keywordIndex, revisionTablePresent, revisionIndex, captureTriggers, vectors };
}

/** The problems of one keyword index, named by `title` (`Keyword index`, `Revision keyword index`). */
function keywordIndexProblems(title: string, { present, missing, integrityError }: KeywordIndexCheck): string[] {
    const name = title.toLowerCase();
    return [
        // None present is not a problem: Izzy builds the index at start. Some present is a half-removed index.
        ...present.length > 0 && missing.length > 0 ? [`${name} is incomplete (missing ${missing.join(', ')}); Izzy rebuilds it at next start`] : [],
        ...integrityError === undefined ? [] : [`${name} integrity-check: ${integrityError}`],
    ];
}

/** Every problem that fails the check, one sentence each. The application refuses to open a file with any foreign-key violation. */
export function problems(result: StorageCheckResult): string[] {
    const integrityCheck = result.integrityCheck.join('; ');
    const { missing: missingTriggers } = result.captureTriggers;
    const captureProblem = `revision capture is incomplete (missing ${missingTriggers.join(', ')}): changes and deletes of identity, state and users memories are not being recorded`;
    const tableProblem = 'revision history table memory_revisions is missing: the history of identity, state and users memories is gone, and changing or deleting those memories will fail';
    // A file from before the revision history has none of it, and that is not a problem of its own: the schema version is.
    const revisions = hasRevisionHistory(result);
    const versionProblem = result.userVersion === 0 && !result.tables.some(({ table }) => table === 'memories')
        ? EMPTY_DATABASE_DETAIL
        : `user_version: ${result.userVersion}, but this code expects ${SCHEMA_VERSION}`;
    return [
        ...integrityCheck === 'ok' ? [] : [`integrity_check: ${integrityCheck}`],
        ...keywordIndexProblems(KEYWORD_INDEX_TITLE, result.keywordIndex),
        ...revisions && !result.revisionTablePresent ? [tableProblem] : [],
        ...revisions ? keywordIndexProblems(REVISION_INDEX_TITLE, result.revisionIndex) : [],
        ...revisions && missingTriggers.length > 0 ? [captureProblem] : [],
        ...result.foreignKeyViolations
            .map(({ table, rowid, parent }) => `foreign_key_check: ${table} row ${rowid} references a missing ${parent} row`),
        ...result.userVersion === SCHEMA_VERSION ? [] : [versionProblem],
    ];
}

function formatKeywordIndex(title: string, { present, missing, integrityError }: KeywordIndexCheck): string {
    if(present.length === 0) {
        return `${title}: not built yet (created at next start)`;
    }
    if(missing.length > 0) {
        return `${title}: incomplete, missing ${missing.join(', ')}`;
    }
    return integrityError === undefined ? `${title}: integrity-check ok` : `${title}: integrity-check FAILED: ${integrityError}`;
}

function formatCaptureTriggers({ missing }: RevisionCaptureCheck): string {
    return missing.length === 0 ? `${REVISION_CAPTURE_TITLE}: present` : `${REVISION_CAPTURE_TITLE}: MISSING ${missing.join(', ')}`;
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
        formatKeywordIndex(KEYWORD_INDEX_TITLE, result.keywordIndex),
        ...hasRevisionHistory(result)
            ? [
                `${REVISION_TABLE_TITLE}: ${result.revisionTablePresent ? 'present' : 'MISSING'}`,
                formatKeywordIndex(REVISION_INDEX_TITLE, result.revisionIndex),
                formatCaptureTriggers(result.captureTriggers),
            ]
            : [REVISION_TABLE_TITLE, REVISION_INDEX_TITLE, REVISION_CAPTURE_TITLE].map(title => notApplicable(title, result)),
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
