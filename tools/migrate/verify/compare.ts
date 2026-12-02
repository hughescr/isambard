import { isDeepStrictEqual } from 'node:util';
import { Database } from 'bun:sqlite';
import { alignJournal, type LocatedRow } from './journal-order';
import { differ, type VerifyResult } from './report';
import { jsonColumns, tables, type Table } from './tables';
import { MEMORY_DATABASE_PATH, migrate, readUserVersion, SCHEMA_VERSION } from '@/storage';

type Row = Record<string, unknown>;

function naturalKey(table: Table, values: Row): string {
    return JSON.stringify(tables[table].keys.map(column => values[column]));
}

const tableQueries: Partial<Record<Table, string>> = {
    // The LEFT JOIN keeps orphan tag rows visible, even if this connection does not enforce FKs.
    memory_tags:     'SELECT tag, path AS memory_id FROM memory_tags LEFT JOIN memories ON memories.id = memory_tags.memory_id',
    session_journal: 'SELECT * FROM session_journal ORDER BY id',
    // Any row is extra: only read identity columns, never the discarded payload.
    outbox:          'SELECT service, priority, dedupe_key FROM outbox',
};

function readTable(db: Database, table: Table): Row[] {
    const rows = db.query<Row, []>(tableQueries[table] ?? `SELECT * FROM ${table}`).all();
    for(const row of rows) {
        for(const column of Object.keys(row)) {
            const value = row[column];
            if(jsonColumns.has(column) && typeof value === 'string') {
                try {
                    // SQL NULL (absent) is different from a present JSON text 'null'. All domain bodies are objects.
                    row[column] = (JSON.parse(value) as unknown) ?? value;
                } catch{
                    // Text that is not JSON stays as read, so it is reported as a mismatch.
                }
            }
        }
    }
    return rows;
}

function compareFields(report: VerifyResult, table: Table, row: LocatedRow, actual: Row, inOrder = true): void {
    const { store } = tables[table];
    let matched = inOrder;
    if(!inOrder) {
        differ(report, { store, table, keys: row.keys, column: 'id', expected: 'in legacy SK order', found: actual.id });
    }
    // The two assigned surrogate IDs (memories, session_journal) have no source values. Any other `id` is
    // the natural key the row was already found by, so skipping it everywhere hides nothing.
    const columns = new Set([...Object.keys(actual), ...Object.keys(row.values)]);
    columns.delete('id');
    for(const column of columns) {
        if(!isDeepStrictEqual(row.values[column], actual[column])) {
            matched = false;
            differ(report, { store, table, keys: row.keys, column, expected: row.values[column], found: actual[column] });
        }
    }
    if(matched) {
        report.counts[store].matched++;
    }
}

function compareTable(db: Database, report: VerifyResult, table: Table, expected: LocatedRow[]): void {
    const actual = readTable(db, table);
    const { store, keys } = tables[table];
    const column = keys.join(',');
    report.counts[store].found += actual.length;
    const missing = (row: LocatedRow): void => differ(report, { store, table, keys: row.keys, column, expected: naturalKey(table, row.values), found: undefined });
    const extra = (row: Row): void => differ(report, { store, table, keys: null, column, expected: undefined, found: naturalKey(table, row) });
    if(table === 'session_journal') {
        const aligned = alignJournal(expected, actual);
        for(const { row, actual: got, inOrder } of aligned.pairs) {
            compareFields(report, table, row, got, inOrder);
        }
        for(const row of aligned.missing) {
            missing(row);
        }
        for(const row of aligned.extra) {
            extra(row);
        }
        return;
    }
    const index = Map.groupBy(actual, row => naturalKey(table, row));
    for(const row of expected) {
        const found = index.get(naturalKey(table, row.values))?.pop();
        if(found) {
            compareFields(report, table, row, found);
        } else {
            missing(row);
        }
    }
    for(const remainder of index.values()) {
        for(const row of remainder) {
            extra(row);
        }
    }
}

interface SchemaObject {
    type:     string
    name:     string
    tbl_name: string
    sql:      string | null
}

function readSchema(db: Database): Map<string, SchemaObject> {
    // GLOB makes the underscore literal: LIKE 'sqlite_%' also hides names such as sqliteXstray.
    const rows = db.query<SchemaObject, []>("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type, name").all();
    return new Map(rows.map(row => [JSON.stringify([row.type, row.name]), row]));
}

function compareSchema(db: Database, report: VerifyResult): void {
    const version = readUserVersion(db);
    if(version !== SCHEMA_VERSION) {
        differ(report, { store: 'database', table: 'database', keys: null, column: 'user_version', expected: SCHEMA_VERSION, found: version });
    }
    using reference = new Database(MEMORY_DATABASE_PATH);
    migrate(reference, MEMORY_DATABASE_PATH);
    const expected = readSchema(reference);
    const found = readSchema(db);
    for(const [identity, object] of expected) {
        const actual = found.get(identity);
        if(!isDeepStrictEqual(object, actual)) {
            differ(report, {
                store:        'database',
                table:        'sqlite_schema',
                keys:         null,
                schemaObject: { type: object.type, name: object.name },
                column:       actual === undefined ? 'missing' : 'definition',
                expected:     object,
                found:        actual,
            });
        }
        found.delete(identity);
    }
    for(const object of found.values()) {
        differ(report, {
            store:        'database',
            table:        'sqlite_schema',
            keys:         null,
            schemaObject: { type: object.type, name: object.name },
            column:       'extra',
            expected:     undefined,
            found:        object,
        });
    }
}

/** One synchronous snapshot after the stream has been consumed; no transaction is held over an await. */
export function compareDatabase(db: Database, expected: Map<string, LocatedRow[]>, report: VerifyResult): void {
    db.transaction(() => {
        compareSchema(db, report);
        for(const table of Object.keys(tables) as Table[]) {
            try {
                compareTable(db, report, table, expected.get(table) ?? []);
            } catch{
                differ(report, { store: tables[table].store, table, column: 'table', keys: null, expected: 'readable', found: undefined });
            }
        }
        // Advisory only: source pointers and counters may be stale; they never prescribe target data.
        const derived = db.query<{ tagIndex: number, tagCounter: number, contactLookup: number }, []>(`
            SELECT (SELECT count(*) FROM memory_tags) AS tagIndex,
                   (SELECT count(DISTINCT tag) FROM memory_tags JOIN memories ON memories.id = memory_tags.memory_id
                    WHERE memories.expires_at IS NULL) AS tagCounter,
                   (SELECT count(*) FROM (SELECT DISTINCT person_id, platform, normalized_value FROM contact_identifiers)) AS contactLookup
        `).all()[0];
        for(const store of ['tagIndex', 'tagCounter', 'contactLookup'] as const) {
            const rebuilt = derived[store];
            const exported = report.counts[store].exported;
            report.derivedRowCounts[store] = { exported, rebuilt, delta: rebuilt - exported };
        }
        const integrity = db.query<{ integrity_check: string }, []>('PRAGMA integrity_check').all();
        if(!isDeepStrictEqual(integrity, [{ integrity_check: 'ok' }])) {
            differ(report, { store: 'database', table: 'database', keys: null, column: 'integrity_check', expected: 'ok', found: integrity });
        }
        for(const violation of db.query('PRAGMA foreign_key_check').all()) {
            differ(report, { store: 'database', table: 'database', keys: null, column: 'foreign_key_check', expected: undefined, found: violation });
        }
    }).deferred();
}
