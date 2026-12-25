/* eslint-disable n/no-sync -- one real file for the read-only check: node:fs/promises is mocked by tests/setup.ts, and bun:sqlite is synchronous */
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import nodePath from 'node:path';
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
import {
    ensureMemoryFts, ensureMemoryRevisionsFts, ensureVecTables, loadVecExtension, MEMORY_FTS_TABLE,
    MEMORY_REVISIONS_FTS_TABLE, openDatabase, openDatabaseReadOnly, SCHEMA_VERSION
} from '@/storage';
import { MEMORY_FTS_TRIGGERS } from '@/storage/memory-fts/fts-index';
import { MEMORY_REVISIONS_FTS_TRIGGERS } from '@/storage/memory-revisions/revisions-fts';
import { REVISION_CAPTURE_TRIGGERS, SCHEMA_V1_SQL } from '@/storage/sqlite/schema';

const SCHEMA_TABLES = [
    'allowlist',
    'allowlist_sagas',
    'approved_action_admin_pings',
    'approved_actions',
    'bsky_approval_requests',
    'bsky_rejections',
    'calendar_entries',
    'calendar_registrations',
    'calendar_servers',
    'contact_identifiers',
    'contacts',
    'discord_channels',
    'memories',
    'memory_revisions',
    'memory_tags',
    'operational_state',
    'outbox',
    'pending_notices',
    'session_journal',
    'session_resume',
];

const VECTORS_ABSENT = 'vector tables not created yet (Izzy creates them at start when vector indexing is enabled and sqlite-vec loads)';

const KEYWORD_INDEX_ABSENT = 'Keyword index: not built yet (created at next start)';
const REVISION_INDEX_ABSENT = 'Revision keyword index: not built yet (created at next start)';
const CAPTURE_PRESENT_LINE = 'Revision capture triggers: present';
const REVISION_TABLE_PRESENT_LINE = 'Revision history table: present';
const REVISION_TABLE_MISSING_PROBLEM = 'revision history table memory_revisions is missing: the history of identity, state and users memories is gone, and changing or deleting those memories will fail';

/** What a file Izzy has not started on since the keyword index was added reports. */
const NO_KEYWORD_INDEX = { present: [], missing: [MEMORY_FTS_TABLE, ...MEMORY_FTS_TRIGGERS], integrityError: undefined };
const NO_REVISION_INDEX = { present: [], missing: [MEMORY_REVISIONS_FTS_TABLE, ...MEMORY_REVISIONS_FTS_TRIGGERS], integrityError: undefined };
const CAPTURE_PRESENT = { present: [...REVISION_CAPTURE_TRIGGERS], missing: [] };

const CLEAN_RESULT: StorageCheckResult = {
    integrityCheck:         ['ok'],
    foreignKeyViolations:   [],
    userVersion:            SCHEMA_VERSION,
    tables:                 [{ table: 'memories', rows: 3 }, { table: 'outbox', rows: 0 }],
    unqueriedVirtualTables: [],
    keywordIndex:           NO_KEYWORD_INDEX,
    revisionTablePresent:   true,
    revisionIndex:          NO_REVISION_INDEX,
    captureTriggers:        CAPTURE_PRESENT,
    vectors:                undefined,
};

let db: Database;

beforeEach(() => {
    db = createTestDatabase();
});

afterEach(() => {
    jest.useRealTimers();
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

describe('vector bookkeeping', () => {
    beforeEach(() => {
        db.run(`CREATE TABLE memory_embeddings (
            memory_id INTEGER PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
            content_hash TEXT NOT NULL, model TEXT NOT NULL) STRICT`);
    });

    it('counts only pending live memories and auto-detects all stored models without touching vector tables', () => {
        for(const name of ['fresh', 'stale', 'other', 'older', 'boundary', 'future', 'unembedded']) {
            insertMemory(`/state/${name}`);
        }
        db.run('UPDATE memories SET expires_at = 9 WHERE id = 4');
        db.run('UPDATE memories SET expires_at = 10 WHERE id = 5');
        db.run('UPDATE memories SET expires_at = 11 WHERE id = 6');
        db.run("INSERT INTO memory_embeddings VALUES (1, 'h', 'a'), (2, 'stale', 'a'), (3, 'h', 'b'), (4, 'h', 'expired-only')");
        db.run('CREATE TABLE memory_vec (x)');
        db.run('CREATE TABLE memory_vec_shadow (x)');
        const statements = recordStatements();

        expect(formatReport('test', checkStorage(db, { model: 'a', nowSeconds: 10 }))).toContain('Pending embeddings for model "a": 4');
        expect(formatReport('test', checkStorage(db, { model: 'new', nowSeconds: 10 }))).toContain('Pending embeddings for model "new": 5');
        const inferred = formatReport('test', checkStorage(db, { nowSeconds: 10 }));
        expect(inferred).toContain('Active model not given; reporting pending embeddings per model found in memory_embeddings.');
        expect(inferred.filter(line => line.startsWith('Pending embeddings'))).toEqual([
            'Pending embeddings for model "a": 4',
            'Pending embeddings for model "b": 4',
            'Pending embeddings for model "expired-only": 5',
        ]);
        expect(statements.filter(sql => /\bmemory_vec(?:_|\b)/.test(sql))).toEqual([]);
    });

    it('fails the check for orphan bookkeeping, like any foreign-key violation, and still counts the orphans', () => {
        db.run('PRAGMA foreign_keys = OFF');
        db.run("INSERT INTO memory_embeddings VALUES (99, 'h', 'a')");
        const result = checkStorage(db, { nowSeconds: 10 });
        expect(formatReport('test', result).slice(-3)).toEqual([
            'Orphan vector bookkeeping rows: 1 (orphans in memory_vec cannot be counted without sqlite-vec).',
            'NOT CLEAN:',
            '  foreign_key_check: memory_embeddings row 99 references a missing memories row',
        ]);
        expect(problems(result)).toEqual(['foreign_key_check: memory_embeddings row 99 references a missing memories row']);
    });

    it('exits 1 for orphan bookkeeping', () => {
        db.run('PRAGMA foreign_keys = OFF');
        db.run("INSERT INTO memory_embeddings VALUES (99, 'h', 'a')");
        const lines: string[] = [];
        expect(run(['f'], { selectSqliteLibrary: () => undefined, openReadOnly: () => db, log: line => lines.push(line) })).toBe(1);
        expect(lines.at(-2)).toBe('NOT CLEAN:');
    });

    it('does not infer an active model from empty bookkeeping', () => {
        const lines = formatReport('test', checkStorage(db, { nowSeconds: 10 }));
        expect(lines).toContain('No models found in memory_embeddings.');
        expect(lines).toContain('Orphan vector bookkeeping rows: 0 (orphans in memory_vec cannot be counted without sqlite-vec).');
    });

    it('accepts an explicit model and uses the supplied clock in the command', () => {
        insertMemory('/state/expired-at-the-boundary');
        insertMemory('/state/live');
        db.run('UPDATE memories SET expires_at = 1000 WHERE id = 1');
        db.run('UPDATE memories SET expires_at = 1001 WHERE id = 2');
        const lines: string[] = [];
        const deps = { selectSqliteLibrary: () => undefined, openReadOnly: () => db, log: (line: string) => lines.push(line), now: () => 1_000_000 };
        expect(run(['--model', 'a', 'test'], deps)).toBe(0);
        expect(lines).toContain('Pending embeddings for model "a": 1');
        expect(lines).not.toContain('Active model not given; reporting pending embeddings per model found in memory_embeddings.');
    });

    it('truncates the supplied clock to whole seconds rather than rounding it up', () => {
        insertMemory('/state/expired-at-the-boundary');
        insertMemory('/state/live');
        db.run('UPDATE memories SET expires_at = 1000 WHERE id = 1');
        db.run('UPDATE memories SET expires_at = 1001 WHERE id = 2');
        const lines: string[] = [];
        const deps = { selectSqliteLibrary: () => undefined, openReadOnly: () => db, log: (line: string) => lines.push(line), now: () => 1_000_999 };
        expect(run(['--model', 'a', 'test'], deps)).toBe(0);
        expect(lines).toContain('Pending embeddings for model "a": 1');
    });

    it('reports pending embeddings as information: exit 0 and CLEAN', () => {
        insertMemory('/state/only');
        const lines: string[] = [];
        expect(run(['f', '--model', 'a'], { selectSqliteLibrary: () => undefined, openReadOnly: () => db, log: line => lines.push(line) })).toBe(0);
        expect(lines.slice(-8)).toEqual([
            '  session_resume: 0', KEYWORD_INDEX_ABSENT, REVISION_TABLE_PRESENT_LINE, REVISION_INDEX_ABSENT, CAPTURE_PRESENT_LINE,
            'Pending embeddings for model "a": 1', 'Orphan vector bookkeeping rows: 0 (orphans in memory_vec cannot be counted without sqlite-vec).', 'CLEAN',
        ]);
    });

    it('reads the system clock when none is given', () => {
        jest.useFakeTimers();
        jest.setSystemTime(1_010_000);
        for(const expiresAt of [1009, 1010, 1011]) {
            insertMemory(`/state/expires-${expiresAt}`);
            db.run('UPDATE memories SET expires_at = ? WHERE path = ?', [expiresAt, `/state/expires-${expiresAt}`]);
        }
        expect(checkStorage(db, { model: 'a' }).vectors?.pending).toEqual([{ model: 'a', pending: 1 }]);
    });
});

describe('checkStorage', () => {
    it('reports a fresh database as sound, at the current schema version, with every table empty', () => {
        expect(checkStorage(db)).toEqual({
            integrityCheck:         ['ok'],
            foreignKeyViolations:   [],
            userVersion:            SCHEMA_VERSION,
            tables:                 SCHEMA_TABLES.map(table => ({ table, rows: 0 })),
            unqueriedVirtualTables: [],
            keywordIndex:           NO_KEYWORD_INDEX,
            revisionTablePresent:   true,
            revisionIndex:          NO_REVISION_INDEX,
            captureTriggers:        CAPTURE_PRESENT,
            vectors:                undefined,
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
            expect.stringContaining("name = 'memory_fts'"),
            expect.stringContaining("name = 'memory_revisions_fts'"),
            expect.stringContaining("name IN ('memories_revision_update', 'memories_revision_delete')"),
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

describe('the keyword index', () => {
    const ghost = () => db.run("INSERT INTO memory_fts(rowid, path, content) VALUES (99, '/ghost', 'phantom')");
    const noVacuum = () => spyOn(db, 'run');

    it('is information, not a problem, when it has not been built yet, and nothing is copied', () => {
        const writes = noVacuum();
        const result = checkStorage(db);
        expect(result.keywordIndex).toEqual(NO_KEYWORD_INDEX);
        expect(problems(result)).toEqual([]);
        expect(formatReport('f', result)).toContain(KEYWORD_INDEX_ABSENT);
        expect(writes).not.toHaveBeenCalled();
    });

    it('is verified against the memories when complete, leaving it out of the row counts and the unqueried tables', () => {
        ensureMemoryFts(db);
        insertMemory('/a/one');
        const result = checkStorage(db);
        expect(result.keywordIndex).toEqual({ present: [MEMORY_FTS_TABLE, ...MEMORY_FTS_TRIGGERS], missing: [], integrityError: undefined });
        expect(result.unqueriedVirtualTables).toEqual([]);
        expect(result.tables.map(({ table }) => table).filter(table => table.startsWith('memory_fts'))).toEqual([]);
        expect(result.tables).toContainEqual({ table: 'memories', rows: 1 });
        expect(problems(result)).toEqual([]);
        const lines = formatReport('f', result);
        expect(lines).toContain('Keyword index: integrity-check ok');
        expect(lines.at(-1)).toBe('CLEAN');
    });

    it('does not write to the checked database', () => {
        ensureMemoryFts(db);
        insertMemory('/a/one');
        const before = db.query('SELECT total_changes()').values();
        checkStorage(db);
        expect(db.query('SELECT total_changes()').values()).toEqual(before);
        expect(db.inTransaction).toBe(false);
    });

    it.each([...MEMORY_FTS_TRIGGERS])('is a problem when the trigger %s is missing, and nothing is copied', (trigger) => {
        ensureMemoryFts(db);
        db.run(`DROP TRIGGER ${trigger}`);
        const writes = noVacuum();
        const result = checkStorage(db);
        expect(result.keywordIndex).toEqual({
            present: [MEMORY_FTS_TABLE, ...MEMORY_FTS_TRIGGERS].filter(name => name !== trigger), missing: [trigger], integrityError: undefined,
        });
        expect(problems(result)).toEqual([`keyword index is incomplete (missing ${trigger}); Izzy rebuilds it at next start`]);
        expect(formatReport('f', result)).toContain(`Keyword index: incomplete, missing ${trigger}`);
        expect(writes).not.toHaveBeenCalled();
    });

    it('is a problem when an ordinary table of a trigger name stands in for the missing trigger', () => {
        ensureMemoryFts(db);
        db.run('DROP TRIGGER memory_fts_ad');
        db.run('CREATE TABLE memory_fts_ad (note TEXT)');
        const writes = noVacuum();
        const result = checkStorage(db);
        expect(result.keywordIndex).toEqual({
            present: [MEMORY_FTS_TABLE, ...MEMORY_FTS_TRIGGERS].filter(name => name !== 'memory_fts_ad'), missing: ['memory_fts_ad'], integrityError: undefined,
        });
        expect(problems(result)).toEqual(['keyword index is incomplete (missing memory_fts_ad); Izzy rebuilds it at next start']);
        expect(writes).not.toHaveBeenCalled();
    });

    it('is a problem when only some of the objects exist, naming every missing one', () => {
        db.run('CREATE TRIGGER memory_fts_ai AFTER INSERT ON memories BEGIN SELECT 1; END');
        const result = checkStorage(db);
        expect(problems(result)).toEqual(['keyword index is incomplete (missing memory_fts, memory_fts_ad, memory_fts_au); Izzy rebuilds it at next start']);
        expect(formatReport('f', result)).toContain('Keyword index: incomplete, missing memory_fts, memory_fts_ad, memory_fts_au');
    });

    it('is a problem, with the failure named, when the postings do not match the memories', () => {
        ensureMemoryFts(db);
        insertMemory('/a/one');
        ghost();
        const result = checkStorage(db);
        expect(result.keywordIndex.integrityError).toMatch(/malformed/);
        expect(problems(result)).toEqual([`keyword index integrity-check: ${result.keywordIndex.integrityError}`]);
        expect(formatReport('f', result)).toContain(`Keyword index: integrity-check FAILED: ${result.keywordIndex.integrityError}`);
    });

    it('exits 0 for an unbuilt index', () => {
        const lines: string[] = [];
        expect(run(['f'], { selectSqliteLibrary: () => undefined, openReadOnly: () => db, log: line => lines.push(line) })).toBe(0);
        expect(lines.at(-1)).toBe('CLEAN');
    });

    it('exits 1 for a stale index', () => {
        ensureMemoryFts(db);
        ghost();
        const lines: string[] = [];
        expect(run(['f'], { selectSqliteLibrary: () => undefined, openReadOnly: () => db, log: line => lines.push(line) })).toBe(1);
        expect(lines.at(-2)).toBe('NOT CLEAN:');
    });

    it('checks a real file opened read-only, vector tables in the schema and no extension loaded, and leaves the file as it was', () => {
        const dir = mkdtempSync(nodePath.join(tmpdir(), 'isambard-fts-check-'));
        const file = nodePath.join(dir, 'isambard.sqlite');
        try {
            const writer = openDatabase(file);
            ensureMemoryFts(writer);
            ensureMemoryRevisionsFts(writer);
            const vec = loadVecExtension(writer);
            if(!vec.ok) {
                throw vec.error;
            }
            ensureVecTables(vec);
            writer.run("INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at) VALUES ('/a/one', 'glacier', 'text/plain', 'h', 't', 't')");
            writer.close();
            const before = readFileSync(file);
            const readOnly = openDatabaseReadOnly(file);
            try {
                const result = checkStorage(readOnly);
                expect(result.keywordIndex).toEqual({ present: [MEMORY_FTS_TABLE, ...MEMORY_FTS_TRIGGERS], missing: [], integrityError: undefined });
                expect(result.revisionIndex).toEqual({ present: [MEMORY_REVISIONS_FTS_TABLE, ...MEMORY_REVISIONS_FTS_TRIGGERS], missing: [], integrityError: undefined });
                expect(result.captureTriggers).toEqual(CAPTURE_PRESENT);
                expect(result.unqueriedVirtualTables).toEqual(['memory_vec']);
                expect(problems(result)).toEqual([]);
            } finally {
                readOnly.close();
            }
            expect(readFileSync(file).equals(before)).toBe(true);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }, 5000);
});

describe('the revision keyword index', () => {
    const ghost = () => db.run("INSERT INTO memory_revisions_fts(rowid, path, content) VALUES (99, '/ghost', 'phantom')");
    // The integrity check works on one private copy of the source, made by serializing it.
    const spyCopy = () => spyOn(db, 'serialize');
    const copies = (serialize: ReturnType<typeof spyCopy>) => serialize.mock.calls.length;

    /** One revision, recorded by the capture trigger. */
    function revise(): void {
        insertMemory('/state/a');
        db.run("UPDATE memories SET content = 'glacier' WHERE path = '/state/a'");
    }

    it('is information, not a problem, when it has not been built yet, and nothing is copied', () => {
        const serialize = spyCopy();
        const result = checkStorage(db);
        expect(result.revisionIndex).toEqual(NO_REVISION_INDEX);
        expect(problems(result)).toEqual([]);
        expect(formatReport('f', result)).toContain(REVISION_INDEX_ABSENT);
        expect(copies(serialize)).toBe(0);
    });

    it('is verified when complete, leaving its table out of the row counts and the unqueried tables', () => {
        ensureMemoryRevisionsFts(db);
        revise();
        const result = checkStorage(db);
        expect(result.revisionIndex).toEqual({ present: [MEMORY_REVISIONS_FTS_TABLE, ...MEMORY_REVISIONS_FTS_TRIGGERS], missing: [], integrityError: undefined });
        expect(result.unqueriedVirtualTables).toEqual([]);
        expect(result.tables.map(({ table }) => table).filter(table => table.startsWith('memory_revisions_fts'))).toEqual([]);
        expect(result.tables).toContainEqual({ table: 'memory_revisions', rows: 1 });
        expect(problems(result)).toEqual([]);
        expect(formatReport('f', result)).toContain('Revision keyword index: integrity-check ok');
    });

    it('is not reported as a virtual table that needs the sqlite-vec extension', () => {
        ensureMemoryFts(db);
        ensureMemoryRevisionsFts(db);
        const lines = formatReport('f', checkStorage(db));
        expect(lines.some(line => line.startsWith('Not queried'))).toBe(false);
    });

    it('is checked, with the live index, on one private copy', () => {
        ensureMemoryFts(db);
        ensureMemoryRevisionsFts(db);
        revise();
        const serialize = spyCopy();
        const close = spyOn(Database.prototype, 'close');
        const result = checkStorage(db);
        expect(copies(serialize)).toBe(1);
        expect(close).toHaveBeenCalledTimes(1);
        expect(result.keywordIndex.integrityError).toBeUndefined();
        expect(result.revisionIndex.integrityError).toBeUndefined();
    });

    it('is checked on a copy of its own, once, when the live index is not complete', () => {
        ensureMemoryRevisionsFts(db);
        revise();
        const serialize = spyCopy();
        checkStorage(db);
        expect(copies(serialize)).toBe(1);
    });

    it('is checked, once, when only the live index is complete', () => {
        ensureMemoryFts(db);
        const serialize = spyCopy();
        checkStorage(db);
        expect(copies(serialize)).toBe(1);
    });

    it.each([...MEMORY_REVISIONS_FTS_TRIGGERS])('is a problem when the trigger %s is missing, and nothing is copied for it', (trigger) => {
        ensureMemoryRevisionsFts(db);
        db.run(`DROP TRIGGER ${trigger}`);
        const serialize = spyCopy();
        const result = checkStorage(db);
        expect(result.revisionIndex).toEqual({
            present: [MEMORY_REVISIONS_FTS_TABLE, ...MEMORY_REVISIONS_FTS_TRIGGERS].filter(name => name !== trigger), missing: [trigger], integrityError: undefined,
        });
        expect(problems(result)).toEqual([`revision keyword index is incomplete (missing ${trigger}); Izzy rebuilds it at next start`]);
        expect(formatReport('f', result)).toContain(`Revision keyword index: incomplete, missing ${trigger}`);
        expect(copies(serialize)).toBe(0);
    });

    it('is a problem when only the trigger exists, naming the missing table', () => {
        ensureMemoryRevisionsFts(db);
        db.run('DROP TABLE memory_revisions_fts');
        const result = checkStorage(db);
        expect(problems(result)).toEqual(['revision keyword index is incomplete (missing memory_revisions_fts); Izzy rebuilds it at next start']);
    });

    it('is a problem, with the failure named and the live index unaffected, when the postings do not match the revisions', () => {
        ensureMemoryFts(db);
        ensureMemoryRevisionsFts(db);
        revise();
        ghost();
        const result = checkStorage(db);
        expect(result.keywordIndex.integrityError).toBeUndefined();
        expect(result.revisionIndex.integrityError).toMatch(/malformed/);
        expect(problems(result)).toEqual([`revision keyword index integrity-check: ${result.revisionIndex.integrityError}`]);
        expect(formatReport('f', result)).toContain(`Revision keyword index: integrity-check FAILED: ${result.revisionIndex.integrityError}`);
    });

    it('does not blame the revision index for a stale live index, or the reverse', () => {
        ensureMemoryFts(db);
        ensureMemoryRevisionsFts(db);
        insertMemory('/a/one');
        db.run("INSERT INTO memory_fts(rowid, path, content) VALUES (99, '/ghost', 'phantom')");
        const result = checkStorage(db);
        expect(result.keywordIndex.integrityError).toMatch(/malformed/);
        expect(result.revisionIndex.integrityError).toBeUndefined();
    });

    it('does not write to the checked database', () => {
        ensureMemoryRevisionsFts(db);
        revise();
        const before = db.query('SELECT total_changes()').values();
        checkStorage(db);
        expect(db.query('SELECT total_changes()').values()).toEqual(before);
    });
});

describe('the revision capture triggers', () => {
    it('are present on a current database, reported in one line, and are not a problem', () => {
        const result = checkStorage(db);
        expect(result.captureTriggers).toEqual(CAPTURE_PRESENT);
        expect(problems(result)).toEqual([]);
        expect(formatReport('f', result)).toContain(CAPTURE_PRESENT_LINE);
    });

    it.each([...REVISION_CAPTURE_TRIGGERS])('are a problem when %s is missing: history is silently not being recorded', (trigger) => {
        db.run(`DROP TRIGGER ${trigger}`);
        const result = checkStorage(db);
        expect(result.captureTriggers).toEqual({
            present: REVISION_CAPTURE_TRIGGERS.filter(name => name !== trigger), missing: [trigger],
        });
        expect(problems(result)).toEqual([
            `revision capture is incomplete (missing ${trigger}): changes and deletes of identity, state and users memories are not being recorded`,
        ]);
        expect(formatReport('f', result)).toContain(`Revision capture triggers: MISSING ${trigger}`);
        expect(formatReport('f', result).at(-1)).toBe(`  revision capture is incomplete (missing ${trigger}): changes and deletes of identity, state and users memories are not being recorded`);
    });

    it('name every missing trigger, and do not count a trigger of the right name on another table', () => {
        db.run('DROP TRIGGER memories_revision_update');
        db.run('DROP TRIGGER memories_revision_delete');
        db.run('CREATE TRIGGER memories_revision_delete AFTER INSERT ON memory_tags BEGIN SELECT 1; END');
        const result = checkStorage(db);
        expect(result.captureTriggers.missing).toEqual([...REVISION_CAPTURE_TRIGGERS]);
        expect(formatReport('f', result)).toContain('Revision capture triggers: MISSING memories_revision_update, memories_revision_delete');
    });

    it('are named together, in their order, in the one problem', () => {
        expect(problems({ ...CLEAN_RESULT, captureTriggers: { present: [], missing: [...REVISION_CAPTURE_TRIGGERS] } })).toEqual([
            'revision capture is incomplete (missing memories_revision_update, memories_revision_delete): changes and deletes of identity, state and users memories are not being recorded',
        ]);
    });

    it('exits 1 when one is missing', () => {
        db.run('DROP TRIGGER memories_revision_delete');
        const lines: string[] = [];
        expect(run(['f'], { selectSqliteLibrary: () => undefined, openReadOnly: () => db, log: line => lines.push(line) })).toBe(1);
        expect(lines.at(-2)).toBe('NOT CLEAN:');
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

    it('says that a version 0 file without a memories table is not from an older build', () => {
        const notIzzys = ["user_version: 0, and no memories table: the file is empty or is not Izzy's database"];
        expect(problems({ ...CLEAN_RESULT, userVersion: 0, tables: [] })).toEqual(notIzzys);
        expect(problems({ ...CLEAN_RESULT, userVersion: 0, tables: [{ table: 'notes', rows: 1 }] })).toEqual(notIzzys);
        expect(problems({ ...CLEAN_RESULT, userVersion: 1, tables: [] })).toEqual([`user_version: 1, but this code expects ${SCHEMA_VERSION}`]);
    });

    it('lists problems of every kind in the order integrity_check, keyword indexes, revision table, capture, foreign keys, version', () => {
        expect(problems({
            integrityCheck:         ['bad'],
            foreignKeyViolations:   [{ table: 't', rowid: 1, parent: 'p' }],
            userVersion:            SCHEMA_VERSION + 1,
            tables:                 [],
            unqueriedVirtualTables: [],
            keywordIndex:           { present: [], missing: ['memory_fts'], integrityError: 'live failed' },
            revisionTablePresent:   false,
            revisionIndex:          { present: ['memory_revisions_fts'], missing: ['memory_revisions_fts_ai'], integrityError: 'revisions failed' },
            captureTriggers:        { present: [], missing: ['memories_revision_update'] },
            vectors:                undefined,
        })).toEqual([
            'integrity_check: bad',
            'keyword index integrity-check: live failed',
            REVISION_TABLE_MISSING_PROBLEM,
            'revision keyword index is incomplete (missing memory_revisions_fts_ai); Izzy rebuilds it at next start',
            'revision keyword index integrity-check: revisions failed',
            'revision capture is incomplete (missing memories_revision_update): changes and deletes of identity, state and users memories are not being recorded',
            'foreign_key_check: t row 1 references a missing p row',
            `user_version: ${SCHEMA_VERSION + 1}, but this code expects ${SCHEMA_VERSION}`,
        ]);
    });
});

describe('the revision history table', () => {
    it('is present on a current database, reported in one line, and is not a problem', () => {
        const result = checkStorage(db);
        expect(result.revisionTablePresent).toBe(true);
        expect(formatReport('f', result)).toContain(REVISION_TABLE_PRESENT_LINE);
    });

    it('is its own problem when missing from a current database, though the capture triggers survive on memories', () => {
        db.run('DROP TABLE memory_revisions');
        const result = checkStorage(db);
        expect(result.revisionTablePresent).toBe(false);
        expect(result.captureTriggers).toEqual(CAPTURE_PRESENT);
        expect(problems(result)).toEqual([REVISION_TABLE_MISSING_PROBLEM]);
        const report = formatReport('f', result);
        expect(report).toContain('Revision history table: MISSING');
        expect(report.slice(-2)).toEqual(['NOT CLEAN:', `  ${REVISION_TABLE_MISSING_PROBLEM}`]);
    });

    it('does not count a view of that name as the table', () => {
        db.run('DROP TABLE memory_revisions');
        db.run('CREATE VIEW memory_revisions AS SELECT 1 AS id');
        expect(checkStorage(db).revisionTablePresent).toBe(false);
    });

    it('is a problem for any version from 2 on, and not applicable below it', () => {
        for(const [userVersion, applies] of [[0, false], [1, false], [2, true], [3, true]] as const) {
            expect(problems({ ...CLEAN_RESULT, userVersion, revisionTablePresent: false }).includes(REVISION_TABLE_MISSING_PROBLEM)).toBe(applies);
        }
    });

    it('exits 1 when missing', () => {
        db.run('DROP TABLE memory_revisions');
        const lines: string[] = [];
        expect(run(['f'], { selectSqliteLibrary: () => undefined, openReadOnly: () => db, log: line => lines.push(line) })).toBe(1);
        expect(lines.at(-2)).toBe('NOT CLEAN:');
    });
});

describe('a schema version 1 database (such as a Time Machine copy from before version 2)', () => {
    const NOT_APPLICABLE = '(schema version 1)';

    /** A database as the version 1 schema step left it: no revision table, triggers or index. */
    function versionOne(): void {
        db.close();
        db = new Database(':memory:');
        db.run(SCHEMA_V1_SQL);
        db.run('PRAGMA user_version = 1');
    }

    it('has no revision table, capture triggers or revision index, and none of them is a problem', () => {
        versionOne();
        const result = checkStorage(db);
        expect(result.revisionTablePresent).toBe(false);
        expect(result.captureTriggers.missing).toEqual([...REVISION_CAPTURE_TRIGGERS]);
        expect(problems(result)).toEqual([`user_version: 1, but this code expects ${SCHEMA_VERSION}`]);
    });

    it('reports the three revision lines as not applicable and still gives the schema version verdict', () => {
        versionOne();
        const report = formatReport('f', checkStorage(db));
        expect(report).toContain(`Revision history table: not applicable ${NOT_APPLICABLE}`);
        expect(report).toContain(`Revision keyword index: not applicable ${NOT_APPLICABLE}`);
        expect(report).toContain(`Revision capture triggers: not applicable ${NOT_APPLICABLE}`);
        expect(report).not.toContain('Revision history table: MISSING');
        expect(report.slice(-2)).toEqual(['NOT CLEAN:', `  user_version: 1, but this code expects ${SCHEMA_VERSION}`]);
    });

    it('names the version it found in the not-applicable lines', () => {
        const report = formatReport('f', { ...CLEAN_RESULT, userVersion: 0, revisionTablePresent: false, revisionIndex: NO_REVISION_INDEX, captureTriggers: { present: [], missing: [...REVISION_CAPTURE_TRIGGERS] } });
        expect(report).toContain('Revision history table: not applicable (schema version 0)');
        expect(report).toContain('Revision capture triggers: not applicable (schema version 0)');
    });

    it('is not blamed for an incomplete revision index or capture it cannot have', () => {
        const broken = { ...CLEAN_RESULT, userVersion: 1, revisionTablePresent: false, revisionIndex: { present: ['memory_revisions_fts'], missing: ['memory_revisions_fts_ai'], integrityError: 'x' }, captureTriggers: { present: [], missing: [...REVISION_CAPTURE_TRIGGERS] } };
        expect(problems(broken)).toEqual([`user_version: 1, but this code expects ${SCHEMA_VERSION}`]);
        expect(formatReport('f', broken)).toContain(`Revision keyword index: not applicable ${NOT_APPLICABLE}`);
    });

    it('exits 1 with the version verdict only', () => {
        versionOne();
        const lines: string[] = [];
        expect(run(['f'], { selectSqliteLibrary: () => undefined, openReadOnly: () => db, log: line => lines.push(line) })).toBe(1);
        expect(lines.slice(-2)).toEqual(['NOT CLEAN:', `  user_version: 1, but this code expects ${SCHEMA_VERSION}`]);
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
            KEYWORD_INDEX_ABSENT,
            REVISION_TABLE_PRESENT_LINE,
            REVISION_INDEX_ABSENT,
            CAPTURE_PRESENT_LINE,
            VECTORS_ABSENT,
            'CLEAN',
        ]);
    });

    it('lists a single virtual table not queried', () => {
        expect(formatReport('f', { ...CLEAN_RESULT, tables: [], unqueriedVirtualTables: ['memory_vec'] }).at(-7))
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
            KEYWORD_INDEX_ABSENT,
            REVISION_TABLE_PRESENT_LINE,
            REVISION_INDEX_ABSENT,
            CAPTURE_PRESENT_LINE,
            VECTORS_ABSENT,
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
            KEYWORD_INDEX_ABSENT,
            REVISION_TABLE_PRESENT_LINE,
            REVISION_INDEX_ABSENT,
            CAPTURE_PRESENT_LINE,
            VECTORS_ABSENT,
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
        ['a missing model', ['f', '--model']],
        ['an empty model', ['f', '--model', '']],
        ['an option instead of a model', ['--model', '--bad', 'f']],
        ['a repeated model flag', ['f', '--model', 'a', '--model', 'b']],
    ])('exits 2 with the usage line for %s, without opening anything', (_title, argv) => {
        const { lines, events, deps } = harness();
        expect(run(argv, deps)).toBe(2);
        expect(lines).toEqual(['UsageError: Usage: bun tools/storage-check.ts <database-file> [--model <name>]']);
        expect(events).toEqual([]);
    });

    it('accepts a path that merely contains a dash', () => {
        expect(run(['my-data.sqlite'], harness().deps)).toBe(0);
    });

    // Only a leading 'file:' reads as a URI; a directory or file name containing it later is an ordinary path.
    it('accepts a path that merely contains file: after its start', () => {
        const { events, deps } = harness();
        expect(run(['/data/my-file:x.sqlite'], deps)).toBe(0);
        expect(events).toEqual(['select library', 'open /data/my-file:x.sqlite']);
    });

    it.each([
        ['the model after the file', ['f', '--model', 'a']],
        ['the model before the file', ['--model', 'a', 'f']],
        ['a model name containing a dash', ['f', '--model', 'q4-k']],
    ])('accepts %s', (_title, argv) => {
        const { events, deps } = harness();
        expect(run(argv, deps)).toBe(0);
        expect(events).toEqual(['select library', `open ${nodePath.resolve('f')}`]);
    });

    it('normalises the path once, so the open and the report name the same absolute file', () => {
        const { lines, events, deps } = harness();
        expect(run(['/data/sub/../i.sqlite'], deps)).toBe(0);
        expect(events).toEqual(['select library', 'open /data/i.sqlite']);
        expect(lines[0]).toBe('Storage check of /data/i.sqlite');
    });

    // SQLite opens ':memory:' in memory and reads a 'file:' name as a URI, so neither checks the file the report would name.
    it.each([':memory:', 'file:isambard.sqlite', 'FILE:/data/i.sqlite', 'File:/data/i.sqlite?mode=ro'])('exits 2 for %j, not a plain path, without opening anything', (file) => {
        const { lines, events, deps } = harness();
        expect(run([file], deps)).toBe(2);
        expect(lines).toEqual([`UsageError: The database file must be a plain filesystem path, not ':memory:' or a file: URI: ${file}`]);
        expect(events).toEqual([]);
    });

    it.each([
        ['an unknown flag in the model position', ['f', '--other', 'a']],
        ['a blank model', ['f', '--model', ' ']],
    ])('exits 2 for %s', (_title, argv) => {
        const { lines, events, deps } = harness();
        expect(run(argv, deps)).toBe(2);
        expect(lines).toEqual(['UsageError: Usage: bun tools/storage-check.ts <database-file> [--model <name>]']);
        expect(events).toEqual([]);
    });
});

describe('UsageError', () => {
    it('is named for its class', () => {
        expect(new UsageError('x').name).toBe('UsageError');
    });
});
