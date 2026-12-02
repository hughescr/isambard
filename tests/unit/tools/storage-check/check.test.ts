import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test';
import {
    checkStorage,
    formatReport,
    problems,
    run,
    UsageError,
    type StorageCheckDeps,
    type StorageCheckResult
} from '../../../../tools/storage-check/check';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { SCHEMA_VERSION } from '@/storage';

const SCHEMA_TABLES = [
    'allowlist',
    'allowlist_sagas',
    'approved_action_admin_pings',
    'approved_actions',
    'bsky_rejections',
    'calendar_entries',
    'calendar_registrations',
    'calendar_servers',
    'contact_identifiers',
    'contacts',
    'discord_channels',
    'memories',
    'memory_tags',
    'operational_state',
    'outbox',
    'session_journal',
    'session_resume',
];

const CLEAN_RESULT: StorageCheckResult = {
    integrityCheck:         ['ok'],
    foreignKeyViolations:   [],
    userVersion:            SCHEMA_VERSION,
    tables:                 [{ table: 'memories', rows: 3 }, { table: 'outbox', rows: 0 }],
    unqueriedVirtualTables: [],
};

let db: Database;

beforeEach(() => {
    db = createTestDatabase();
});

afterEach(() => {
    jest.restoreAllMocks();
    db.close();
});

/** Records every statement the code under test prepares, passing each through to the database. */
function recordStatements(): string[] {
    const statements: string[] = [];
    const query = db.query.bind(db);
    spyOn(db, 'query').mockImplementation((sql: string) => {
        statements.push(sql);
        return query(sql);
    });
    return statements;
}

function insertMemory(path: string): void {
    db.run(
        "INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at) VALUES (?, 'c', 'text/plain', 'h', 't', 't')",
        [path]
    );
}

describe('checkStorage', () => {
    it('reports a fresh database as sound, at the current schema version, with every table empty', () => {
        expect(checkStorage(db)).toEqual({
            integrityCheck:         ['ok'],
            foreignKeyViolations:   [],
            userVersion:            SCHEMA_VERSION,
            tables:                 SCHEMA_TABLES.map(table => ({ table, rows: 0 })),
            unqueriedVirtualTables: [],
        });
    });

    it('counts the rows of each table', () => {
        insertMemory('/a/one');
        insertMemory('/a/two');
        db.run("INSERT INTO memory_tags (tag, memory_id) VALUES ('t', 1)");
        db.run("INSERT INTO session_resume (role, session_id, updated_at) VALUES ('r', 's', 't')");
        const counts = Object.fromEntries(checkStorage(db).tables.map(({ table, rows }) => [table, rows]));
        expect(counts.memories).toBe(2);
        expect(counts.memory_tags).toBe(1);
        expect(counts.session_resume).toBe(1);
        expect(counts.outbox).toBe(0);
    });

    it('leaves out sqlite_sequence, which only exists because of AUTOINCREMENT', () => {
        insertMemory('/a/one');
        expect(checkStorage(db).tables.map(({ table }) => table)).not.toContain('sqlite_sequence');
    });

    it('counts a table whose name needs quoting', () => {
        db.run('CREATE TABLE "odd""name" (x)');
        db.run('INSERT INTO "odd""name" VALUES (1)');
        expect(checkStorage(db).tables).toContainEqual({ table: 'odd"name', rows: 1 });
    });

    it('reports every foreign key violation with its table, row and parent, and nothing else', () => {
        db.run('PRAGMA foreign_keys = OFF');
        db.run('CREATE TABLE child (id INTEGER PRIMARY KEY, memory_id INTEGER REFERENCES memories(id))');
        db.run('INSERT INTO child VALUES (7, 99)');
        db.run('INSERT INTO child VALUES (8, 98)');
        expect(checkStorage(db).foreignKeyViolations).toEqual([
            { table: 'child', rowid: 7, parent: 'memories' },
            { table: 'child', rowid: 8, parent: 'memories' },
        ]);
    });

    it('reports the user_version it finds', () => {
        db.run('PRAGMA user_version = 41');
        expect(checkStorage(db).userVersion).toBe(41);
    });

    it('returns every row integrity_check reports', () => {
        const query = db.query.bind(db);
        spyOn(db, 'query').mockImplementation((sql: string) => (sql === 'PRAGMA integrity_check'
            ? query("SELECT 'row 1 missing from index a' AS integrity_check UNION ALL SELECT 'row 2 missing from index a'")
            : query(sql)));
        expect(checkStorage(db).integrityCheck).toEqual(['row 1 missing from index a', 'row 2 missing from index a']);
    });

    it('runs only reads, in a fixed order, with one count per table', () => {
        const statements = recordStatements();
        checkStorage(db);
        expect(statements).toEqual([
            'PRAGMA integrity_check',
            'PRAGMA foreign_key_check',
            'PRAGMA user_version',
            "SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name",
            ...SCHEMA_TABLES.map(table => `SELECT count(*) AS rows FROM "${table}"`),
        ]);
    });

    it('never touches memory_vec even if a stand-in is an ordinary table, and leaves total_changes unchanged', () => {
        db.run('CREATE TABLE memory_vec(x)');
        db.run('INSERT INTO memory_vec VALUES (123)');
        const before = db.query('SELECT total_changes()').values();
        const statements = recordStatements();
        const result = checkStorage(db);
        expect(statements).not.toContain('SELECT count(*) AS rows FROM "memory_vec"');
        expect(result.unqueriedVirtualTables).toEqual(['memory_vec']);
        expect(db.query('SELECT total_changes()').values()).toEqual(before);
    });

    describe('with the vector tables present and no extension', () => {
        beforeEach(() => {
            // fts5 stands in for sqlite-vec's vec0: a virtual table whose shadow tables are ordinary tables named <virtual>_<suffix>.
            db.run('CREATE VIRTUAL TABLE memory_vec USING fts5(embedding)');
            db.run('CREATE TABLE memory_embeddings (memory_id INTEGER PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE, content_hash TEXT NOT NULL, model TEXT NOT NULL) STRICT');
            db.run('CREATE TABLE memory_vector_notes (x)');
            insertMemory('/a/one');
            db.run("INSERT INTO memory_embeddings VALUES (1, 'h', 'm')");
        });

        it('never prepares a statement that mentions memory_vec, shadow tables included', () => {
            const query = db.query.bind(db);
            spyOn(db, 'query').mockImplementation((sql: string) => {
                if(sql.includes('memory_vec_') || /memory_vec\b/.test(sql)) {
                    throw new TypeError(`poison: queried the vector table: ${sql}`);
                }
                return query(sql);
            });
            const result = checkStorage(db);
            expect(result.integrityCheck).toEqual(['ok']);
            expect(result.foreignKeyViolations).toEqual([]);
        });

        it('lists the virtual table as not queried and leaves it and its shadow tables out of the counts', () => {
            const result = checkStorage(db);
            expect(result.unqueriedVirtualTables).toEqual(['memory_vec']);
            expect(result.tables.map(({ table }) => table)).not.toContain('memory_vec');
            expect(result.tables.filter(({ table }) => table.startsWith('memory_vec_'))).toEqual([]);
        });

        it('still counts the plain bookkeeping table and a table that only shares the name prefix', () => {
            const { tables } = checkStorage(db);
            expect(tables).toContainEqual({ table: 'memory_embeddings', rows: 1 });
            expect(tables).toContainEqual({ table: 'memory_vector_notes', rows: 0 });
        });

        it('is clean', () => {
            expect(problems(checkStorage(db))).toEqual([]);
        });
    });

    it('recognises a virtual table by the start of its SQL and leaves out only names that start with sqlite_ or <virtual>_', () => {
        db.run('CREATE VIRTUAL TABLE notes_fts USING fts5(body)');
        db.run('CREATE TABLE my_sqlite_notes (x)');
        db.run('CREATE TABLE extra_notes_fts_copy (x)');
        db.run("CREATE TABLE quoted (x TEXT DEFAULT 'CREATE VIRTUAL TABLE')");
        const result = checkStorage(db);
        expect(result.unqueriedVirtualTables).toEqual(['notes_fts']);
        expect(result.tables).toContainEqual({ table: 'my_sqlite_notes', rows: 0 });
        expect(result.tables).toContainEqual({ table: 'extra_notes_fts_copy', rows: 0 });
        expect(result.tables).toContainEqual({ table: 'quoted', rows: 0 });
        expect(result.tables.map(({ table }) => table).filter(table => table.startsWith('notes_fts'))).toEqual([]);
    });
});

describe('problems', () => {
    it('is empty for a clean result', () => {
        expect(problems(CLEAN_RESULT)).toEqual([]);
    });

    it('names every integrity_check row, joined, when it is not exactly ok', () => {
        expect(problems({ ...CLEAN_RESULT, integrityCheck: ['ok', 'row 3 missing'] })).toEqual(['integrity_check: ok; row 3 missing']);
        expect(problems({ ...CLEAN_RESULT, integrityCheck: [] })).toEqual(['integrity_check: ']);
    });

    it('names each foreign key violation', () => {
        expect(problems({
            ...CLEAN_RESULT,
            foreignKeyViolations: [{ table: 'memory_tags', rowid: 4, parent: 'memories' }, { table: 'x', rowid: null, parent: 'y' }],
        })).toEqual([
            'foreign_key_check: memory_tags row 4 references a missing memories row',
            'foreign_key_check: x row null references a missing y row',
        ]);
    });

    it('names a schema version other than the one this code expects, older or newer', () => {
        expect(problems({ ...CLEAN_RESULT, userVersion: 0 })).toEqual([`user_version: 0, but this code expects ${SCHEMA_VERSION}`]);
        expect(problems({ ...CLEAN_RESULT, userVersion: SCHEMA_VERSION + 1 })).toEqual([`user_version: ${SCHEMA_VERSION + 1}, but this code expects ${SCHEMA_VERSION}`]);
    });

    it('lists problems of every kind in the order integrity_check, foreign keys, version', () => {
        expect(problems({
            integrityCheck:         ['bad'],
            foreignKeyViolations:   [{ table: 't', rowid: 1, parent: 'p' }],
            userVersion:            0,
            tables:                 [],
            unqueriedVirtualTables: [],
        })).toEqual([
            'integrity_check: bad',
            'foreign_key_check: t row 1 references a missing p row',
            `user_version: 0, but this code expects ${SCHEMA_VERSION}`,
        ]);
    });
});

describe('formatReport', () => {
    it('reports a clean result line by line', () => {
        expect(formatReport('/data/i.sqlite', CLEAN_RESULT)).toEqual([
            'Storage check of /data/i.sqlite',
            `user_version: ${SCHEMA_VERSION}`,
            'integrity_check: ok',
            'foreign_key_check: 0 violations',
            'Row counts:',
            '  memories: 3',
            '  outbox: 0',
            'CLEAN',
        ]);
    });

    it('lists a single virtual table not queried', () => {
        expect(formatReport('f', { ...CLEAN_RESULT, tables: [], unqueriedVirtualTables: ['memory_vec'] }).at(-2))
            .toBe('Not queried (virtual tables, need the sqlite-vec extension): memory_vec');
    });

    it('lists the virtual tables not queried, before the verdict', () => {
        expect(formatReport('f', { ...CLEAN_RESULT, tables: [], unqueriedVirtualTables: ['memory_vec', 'other_vec'] })).toEqual([
            'Storage check of f',
            `user_version: ${SCHEMA_VERSION}`,
            'integrity_check: ok',
            'foreign_key_check: 0 violations',
            'Row counts:',
            'Not queried (virtual tables, need the sqlite-vec extension): memory_vec, other_vec',
            'CLEAN',
        ]);
    });

    it('ends a failing report with each problem under NOT CLEAN', () => {
        expect(formatReport('f', {
            ...CLEAN_RESULT,
            integrityCheck:       ['bad a', 'bad b'],
            foreignKeyViolations: [{ table: 't', rowid: 1, parent: 'p' }],
        })).toEqual([
            'Storage check of f',
            `user_version: ${SCHEMA_VERSION}`,
            'integrity_check: bad a; bad b',
            'foreign_key_check: 1 violations',
            'Row counts:',
            '  memories: 3',
            '  outbox: 0',
            'NOT CLEAN:',
            '  integrity_check: bad a; bad b',
            '  foreign_key_check: t row 1 references a missing p row',
        ]);
    });
});

describe('run', () => {
    /** Injected dependencies that hand out the test database and record the files opened and the lines logged. */
    function harness(): { lines: string[], opened: string[], events: string[], deps: StorageCheckDeps } {
        const lines: string[] = [];
        const opened: string[] = [];
        const events: string[] = [];
        return {
            lines,
            opened,
            events,
            deps: {
                selectSqliteLibrary: () => {
                    events.push('select library');
                },
                openReadOnly: (file) => {
                    opened.push(file);
                    events.push(`open ${file}`);
                    return db;
                },
                log: (line) => {
                    lines.push(line);
                },
            },
        };
    }

    it('exits 0 with the report for a clean database, selecting the SQLite library once before opening exactly the named file, and closing it', () => {
        const { lines, opened, events, deps } = harness();
        const expected = formatReport('/data/i.sqlite', checkStorage(db));
        const closed = spyOn(db, 'close');
        expect(run(['/data/i.sqlite'], deps)).toBe(0);
        expect(events).toEqual(['select library', 'open /data/i.sqlite']);
        expect(opened).toEqual(['/data/i.sqlite']);
        expect(closed).toHaveBeenCalledTimes(1);
        expect(lines).toEqual(expected);
        expect(lines.at(-1)).toBe('CLEAN');
    });

    it('exits 1 with the report when the database is not clean', () => {
        db.run('PRAGMA user_version = 0');
        const { lines, deps } = harness();
        expect(run(['f'], deps)).toBe(1);
        expect(lines.at(-2)).toBe('NOT CLEAN:');
        expect(lines.at(-1)).toBe(`  user_version: 0, but this code expects ${SCHEMA_VERSION}`);
    });

    it('exits 1 naming the failure when the file cannot be opened, with nothing to close', () => {
        const { lines, deps } = harness();
        const failing: StorageCheckDeps = {
            ...deps,
            openReadOnly: () => {
                throw new TypeError('unable to open database file');
            },
        };
        expect(run(['missing.sqlite'], failing)).toBe(1);
        expect(lines).toEqual(['Storage check failed: TypeError: unable to open database file']);
    });

    it('exits 1 naming the failure, without opening anything, when no SQLite library can be selected', () => {
        const { lines, events, deps } = harness();
        const failing: StorageCheckDeps = {
            ...deps,
            selectSqliteLibrary: () => {
                throw new TypeError('dlopen failed');
            },
        };
        expect(run(['f'], failing)).toBe(1);
        expect(lines).toEqual(['Storage check failed: TypeError: dlopen failed']);
        expect(events).toEqual([]);
    });

    it('exits 1 and still closes the database when a check cannot run', () => {
        spyOn(db, 'query').mockImplementation(() => {
            throw new TypeError('database disk image is malformed');
        });
        const closed = spyOn(db, 'close');
        const { lines, deps } = harness();
        expect(run(['f'], deps)).toBe(1);
        expect(lines).toEqual(['Storage check failed: TypeError: database disk image is malformed']);
        expect(closed).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['no argument', []],
        ['two arguments', ['a.sqlite', 'b.sqlite']],
        ['an option', ['--help']],
        ['a single dash', ['-']],
        ['an empty path', ['']],
    ])('exits 2 with the usage line for %s, without opening anything', (_title, argv) => {
        const { lines, events, deps } = harness();
        expect(run(argv, deps)).toBe(2);
        expect(lines).toEqual(['UsageError: Usage: bun tools/storage-check.ts <database-file>']);
        expect(events).toEqual([]);
    });

    it('accepts a path that merely contains a dash', () => {
        expect(run(['my-data.sqlite'], harness().deps)).toBe(0);
    });
});

describe('UsageError', () => {
    it('is named for its class', () => {
        expect(new UsageError('x').name).toBe('UsageError');
    });
});
