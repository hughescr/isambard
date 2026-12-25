import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test';
import path from 'node:path';
import { run, type RebuildVectorsDeps } from '../../../scripts/rebuild-vectors-core';
import { createTestDatabase } from '../../helpers/sqlite-test-db';
import { DatabaseOpenRefusedError, InvariantViolationError, readerText } from '@/errors';
import { ensureVecTables, loadVecExtension, type VecDatabase } from '@/storage';

const DB_FILE = '/data/isambard.sqlite';
const USAGE = 'Usage: bun --no-env-file scripts/rebuild-vectors.ts <database-file>';
const AFTER = [
    'Created memory_vec and memory_embeddings, both empty.',
    'Every live memory is now pending. Start Izzy with vector indexing enabled: the embedding worker re-embeds every memory in the background, and semantic search finds a memory only once it has been re-embedded.',
];

describe('rebuild-vectors run', () => {
    let db: Database;
    let calls: string[];
    let lines: string[];
    let deps: RebuildVectorsDeps;

    function vectorTables(): string[] {
        return db.query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE name IN ('memory_vec', 'memory_embeddings') ORDER BY name").all().map(row => row.name);
    }
    function count(table: 'memory_vec' | 'memory_embeddings'): number {
        return db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}`).get()!.n;
    }
    function ready(): VecDatabase {
        const loaded = loadVecExtension(db);
        if(!loaded.ok) {
            throw loaded.error;
        }
        return loaded;
    }
    /** Two memories with a vector and a bookkeeping row each. */
    function seedVectors(): void {
        ensureVecTables(ready());
        for(const id of [1, 2]) {
            db.run(`INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at)
                    VALUES (?, 'text', 'text/plain', 'hash', 'created', 'updated')`, [`/state/${id}`]);
            db.run('INSERT INTO memory_vec VALUES (?, ?, vec_bit(?))', [id, 'state', new Uint8Array(128)]);
            db.run("INSERT INTO memory_embeddings VALUES (?, 'hash', 'model')", [id]);
        }
    }

    beforeEach(() => {
        db = createTestDatabase();
        calls = [];
        lines = [];
        // The tests inspect the tables after run() returns, so the database stays open until afterEach.
        spyOn(db, 'close').mockImplementation(() => {
            calls.push('close');
        });
        deps = {
            selectSqliteLibrary:  () => { calls.push('select'); },
            openExistingDatabase: (file) => {
                calls.push(`open ${file}`);
                return db;
            },
            loadVecExtension: (connection) => {
                calls.push('load sqlite-vec');
                return loadVecExtension(connection);
            },
            log: (line) => { lines.push(line); },
        };
    });

    afterEach(() => {
        jest.restoreAllMocks();
        db.close();
    });

    describe('arguments', () => {
        it.each([[[]], [[DB_FILE, 'extra']], [['']], [['--help']], [['-']]])('prints the usage and exits 2 for %j, without opening anything', (argv) => {
            expect(run(argv, deps)).toBe(2);

            expect(lines).toStrictEqual([USAGE]);
            expect(calls).toStrictEqual([]);
        });

        // SQLite opens ':memory:' in memory and reads a 'file:' name as a URI, so neither names the operator's database.
        it.each([':memory:', 'file:isambard.sqlite', 'FILE:/data/isambard.sqlite'])('refuses %j as not a plain path, exit 2, without opening anything', (file) => {
            expect(run([file], deps)).toBe(2);

            expect(lines).toStrictEqual([`The database file must be a plain filesystem path, not ':memory:' or a file: URI: ${file}`]);
            expect(calls).toStrictEqual([]);
        });

        it('makes the path absolute once, so the open and the report name the same file', () => {
            const absolute = path.resolve('data/isambard.sqlite');

            expect(run(['data/isambard.sqlite'], deps)).toBe(0);

            expect(calls[1]).toBe(`open ${absolute}`);
            expect(lines[0]).toBe(`Opening the SQLite database ${absolute}`);
        });
    });

    describe('rebuilding', () => {
        it('selects the library, opens, loads sqlite-vec, drops and re-creates both tables empty, reports what it removed, and closes', () => {
            seedVectors();

            expect(run([DB_FILE], deps)).toBe(0);

            expect(calls).toStrictEqual(['select', `open ${DB_FILE}`, 'load sqlite-vec', 'close']);
            expect(vectorTables()).toStrictEqual(['memory_embeddings', 'memory_vec']);
            expect(count('memory_vec')).toBe(0);
            expect(count('memory_embeddings')).toBe(0);
            expect(lines).toStrictEqual([
                `Opening the SQLite database ${DB_FILE}`,
                'Removed memory_vec: 2 rows.',
                'Removed memory_embeddings: 2 rows.',
                ...AFTER,
            ]);
        });

        it('keeps every memory: only the derived vector data goes', () => {
            seedVectors();

            expect(run([DB_FILE], deps)).toBe(0);

            expect(db.query<{ n: number }, []>('SELECT count(*) AS n FROM memories').get()!.n).toBe(2);
        });

        it('creates the tables when they were never created, saying there was nothing to remove', () => {
            expect(run([DB_FILE], deps)).toBe(0);

            expect(vectorTables()).toStrictEqual(['memory_embeddings', 'memory_vec']);
            expect(lines).toStrictEqual([
                `Opening the SQLite database ${DB_FILE}`,
                'memory_vec was not present.',
                'memory_embeddings was not present.',
                ...AFTER,
            ]);
        });

        it('still drops a vector table whose rows cannot be counted, the case a rebuild exists for, and says the count is unknown', () => {
            seedVectors();
            const query = db.query.bind(db);
            spyOn(db, 'query').mockImplementation((sql: string) => {
                if(sql === 'SELECT count(*) AS n FROM memory_vec') {
                    throw new InvariantViolationError('count', 'vtable malformed');
                }
                return query(sql);
            });

            expect(run([DB_FILE], deps)).toBe(0);

            expect(lines[1]).toBe(`Removed memory_vec: row count unknown (${String(new InvariantViolationError('count', 'vtable malformed'))}).`);
            expect(lines[2]).toBe('Removed memory_embeddings: 2 rows.');
            expect(vectorTables()).toStrictEqual(['memory_embeddings', 'memory_vec']);
        });
    });

    describe('refusals and failures', () => {
        it('refuses clearly when sqlite-vec cannot load, exits 1, changes nothing and closes the database', () => {
            seedVectors();
            deps = { ...deps, loadVecExtension: () => ({ ok: false, error: new InvariantViolationError('load', 'not authorized') }) };

            expect(run([DB_FILE], deps)).toBe(1);

            expect(lines).toStrictEqual([
                `Opening the SQLite database ${DB_FILE}`,
                `Cannot load the sqlite-vec extension, so the vector tables cannot be rebuilt: ${String(new InvariantViolationError('load', 'not authorized'))}. Install Homebrew's SQLite (brew install sqlite) and run this again. Nothing was changed.`,
            ]);
            expect(count('memory_vec')).toBe(2);
            expect(count('memory_embeddings')).toBe(2);
            expect(calls.at(-1)).toBe('close');
        });

        it('prints the refusal when the database cannot be opened, exits 1 and has nothing to close', () => {
            const refusal = new DatabaseOpenRefusedError(DB_FILE, 'quick-check-failed', 'PRAGMA quick_check failed', new Error('disk image is malformed'));
            deps = {
                ...deps,
                openExistingDatabase: () => {
                    throw refusal;
                },
            };

            expect(run([DB_FILE], deps)).toBe(1);

            expect(lines).toStrictEqual([`Opening the SQLite database ${DB_FILE}`, readerText(refusal)]);
            expect(calls).toStrictEqual(['select']);
        });

        it('reports a failed drop, which rolls back and leaves the tables as they were, and closes the database', () => {
            seedVectors();
            const runSql = db.run.bind(db);
            spyOn(db, 'run').mockImplementation((sql: string, ...rest: unknown[]) => {
                if(sql === 'DROP TABLE IF EXISTS memory_embeddings') {
                    throw new InvariantViolationError('drop', 'disk I/O error');
                }
                return runSql(sql, ...rest as []);
            });

            expect(run([DB_FILE], deps)).toBe(1);

            expect(lines.at(-1)).toBe(`Unexpected error: ${String(new InvariantViolationError('drop', 'disk I/O error'))}. Nothing was changed.`);
            expect(count('memory_vec')).toBe(2);
            expect(count('memory_embeddings')).toBe(2);
            expect(calls.at(-1)).toBe('close');
        });

        it('does not claim nothing changed when the drop fails and rolling it back fails too', () => {
            seedVectors();
            const runSql = db.run.bind(db);
            spyOn(db, 'run').mockImplementation((sql: string, ...rest: unknown[]) => {
                if(sql === 'DROP TABLE IF EXISTS memory_embeddings' || sql === 'ROLLBACK') {
                    throw new InvariantViolationError('drop', sql);
                }
                return runSql(sql, ...rest as []);
            });

            expect(run([DB_FILE], deps)).toBe(1);

            expect(lines.at(-1)).toStartWith('Unexpected error: TransactionRollbackFailedError: A write transaction failed (InvariantViolationError: ');
            expect(lines.at(-1)).toEndWith('. Rolling the drop back failed too, so the state of the vector tables is unknown: run bun --no-env-file tools/storage-check.ts on this file before starting Izzy.');
            expect(calls.at(-1)).toBe('close');
            jest.restoreAllMocks();
            db.run('ROLLBACK');
        });

        it('says the tables are gone when re-creating them fails after the drop, and that the next enabled start creates them', () => {
            seedVectors();
            const runSql = db.run.bind(db);
            spyOn(db, 'run').mockImplementation((sql: string, ...rest: unknown[]) => {
                if(sql.startsWith('CREATE VIRTUAL TABLE')) {
                    throw new InvariantViolationError('create', 'disk full');
                }
                return runSql(sql, ...rest as []);
            });

            expect(run([DB_FILE], deps)).toBe(1);

            expect(lines.at(-1)).toBe(`Unexpected error: ${String(new InvariantViolationError('create', 'disk full'))}. The vector tables were dropped and not created again; the next start with vector indexing enabled creates them.`);
            expect(vectorTables()).toStrictEqual([]);
            expect(calls.at(-1)).toBe('close');
        });
    });
});
