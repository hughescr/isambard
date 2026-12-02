/**
 * The one write primitive of the migration build (#155, design §8.2 step 4): insert one row into
 * one table, counting it, and turning any SQLite failure (a constraint, a duplicate key, an orphan
 * child) into a {@link BuildError} that names the legacy store and the legacy keys the row came
 * from. Nothing is ever skipped: the error aborts the build's single transaction.
 *
 * @module tools/migrate/builder/insert
 */
import type { Database } from 'bun:sqlite';
import type { MigratedKind } from '../classify';
import type { LegacyKeys } from '../legacy/shared';

/** Every table the build writes, in the order the report lists them. The vector tables are not here (design §6). */
export const TABLES = [
    'memories', 'memory_tags', 'contacts', 'contact_identifiers', 'allowlist',
    'calendar_registrations', 'calendar_servers', 'calendar_entries', 'discord_channels',
    'session_journal', 'session_resume', 'operational_state', 'outbox', 'allowlist_sagas',
    'approved_actions', 'approved_action_admin_pings', 'bsky_rejections',
] as const;
export type TableName = typeof TABLES[number];
/** Rows inserted per table. */
export type TableCounts = Record<TableName, number>;

/** A column value as it is bound: SQL NULL for an absent optional field. */
export type ColumnValue = string | number | bigint | null;

/** The open database of one build and the running row counts. */
export interface BuildContext {
    readonly db:     Database
    readonly counts: TableCounts
}

/** The legacy row a new row comes from: its store and its DynamoDB keys. */
export interface SourceRow {
    readonly kind: MigratedKind
    readonly keys: LegacyKeys
}

/** A build that cannot represent a legacy row: names the store and the legacy keys. */
export class BuildError extends Error {
    override readonly name = 'BuildError';

    constructor(store: MigratedKind, keys: readonly LegacyKeys[], detail: string, cause?: unknown) {
        super(`Cannot build ${store} ${keys.map(key => JSON.stringify(key)).join(', ')}: ${detail}`, { cause });
    }
}

/** The database handed to the build is not a fresh one at the current schema with foreign keys enforced. */
export class BuildRefusedError extends Error {
    override readonly name = 'BuildRefusedError';
}

export function createContext(db: Database): BuildContext {
    // Object.fromEntries uses every table name exactly once.
    return { db, counts: Object.fromEntries(TABLES.map(table => [table, 0])) as TableCounts };
}

/**
 * Inserts `row` (column name to value; every column of the new row) into `table` and returns the
 * new rowid. The parameters are named after the columns. A failure names `source`.
 */
export function insert(context: BuildContext, table: TableName, source: SourceRow, row: Readonly<Record<string, ColumnValue>>): number | bigint {
    const columns = Object.keys(row);
    const sql = `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(column => `$${column}`).join(', ')})`;
    let rowid: number | bigint;
    try {
        rowid = context.db.query<unknown, Record<string, ColumnValue>>(sql).run(row).lastInsertRowid;
    } catch (error) {
        throw new BuildError(source.kind, [source.keys], `insert into ${table} failed: ${String(error)}`, error);
    }
    context.counts[table]++;
    return rowid;
}
