/**
 * The read-only storage check (#155, design §8.5 item 5): the file's integrity, its foreign keys,
 * its schema version and a row count per table, with a verdict that is clean only when nothing is
 * wrong. It runs only reads, through a connection the caller opened read-only.
 *
 * The vector tables (`memory_vec`, a sqlite-vec virtual table, and the shadow tables it keeps) are
 * never queried: that needs the sqlite-vec extension, and the check must work, and say so, without
 * it. They are listed as not queried. `memory_embeddings` is an ordinary table and is counted.
 *
 * FUTURE VECTOR-CHECK EXTENSION POINT: the design's remaining items (pending embeddings, orphan
 * vector rows) need the extension loaded and belong in a separate module that contributes to
 * `problems` and `formatReport`; nothing here anticipates them.
 */
import type { Database } from 'bun:sqlite';
import { readUserVersion, SCHEMA_VERSION } from '@/storage';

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

export interface StorageCheckResult {
    /** The rows `PRAGMA integrity_check` returned; exactly `['ok']` when the file is sound. */
    readonly integrityCheck:         readonly string[]
    readonly foreignKeyViolations:   readonly ForeignKeyViolation[]
    readonly userVersion:            number
    /** Every ordinary table, by name, with its row count. */
    readonly tables:                 readonly TableCount[]
    /** Virtual tables, left unqueried because they need an extension; their shadow tables are left out too. */
    readonly unqueriedVirtualTables: readonly string[]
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
}

const USAGE = 'Usage: bun tools/storage-check.ts <database-file>';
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
export function checkStorage(db: Database): StorageCheckResult {
    const integrityCheck = db.query<{ integrity_check: string }, []>('PRAGMA integrity_check').all().map(row => row.integrity_check);
    const foreignKeyViolations = db.query<ForeignKeyViolation, []>('PRAGMA foreign_key_check').all()
        .map(({ table, rowid, parent }) => ({ table, rowid, parent }));
    const userVersion = readUserVersion(db);
    const entries = db.query<TableEntry, []>("SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
    const virtualTables = entries.filter(entry => entry.name === 'memory_vec' || entry.sql.startsWith('CREATE VIRTUAL TABLE')).map(entry => entry.name);
    const tables = entries
        .filter(entry => !isLeftOut(entry.name, virtualTables))
        .map(({ name }) => ({
            table: name,
            // count(*) always returns exactly one row.
            rows:  (db.query<{ rows: number }, []>(`SELECT count(*) AS rows FROM ${quoteIdentifier(name)}`).get() as { rows: number }).rows,
        }));
    return { integrityCheck, foreignKeyViolations, userVersion, tables, unqueriedVirtualTables: virtualTables };
}

/** What is wrong, one sentence each; empty when the file is clean. */
export function problems(result: StorageCheckResult): string[] {
    const integrityCheck = result.integrityCheck.join('; ');
    return [
        ...integrityCheck === 'ok' ? [] : [`integrity_check: ${integrityCheck}`],
        ...result.foreignKeyViolations.map(({ table, rowid, parent }) => `foreign_key_check: ${table} row ${rowid} references a missing ${parent} row`),
        ...result.userVersion === SCHEMA_VERSION ? [] : [`user_version: ${result.userVersion}, but this code expects ${SCHEMA_VERSION}`],
    ];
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
        ...(found.length === 0 ? ['CLEAN'] : ['NOT CLEAN:', ...found.map(problem => `  ${problem}`)]),
    ];
}

function parseFile(argv: readonly string[]): string {
    const [file] = argv;
    if(argv.length !== 1 || file === '' || file.startsWith('-')) {
        throw new UsageError(USAGE);
    }
    return file;
}

/** Checks the database named by `argv` and logs the report. Exits 0 only when it is clean, 2 on bad usage. */
export function run(argv: readonly string[], { selectSqliteLibrary, openReadOnly, log }: StorageCheckDeps): number {
    let file: string;
    try {
        file = parseFile(argv);
    } catch (error) {
        log(String(error));
        return EXIT_USAGE;
    }
    let db: Database | undefined;
    try {
        selectSqliteLibrary();
        db = openReadOnly(file);
        const result = checkStorage(db);
        for(const line of formatReport(file, result)) {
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
