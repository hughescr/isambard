import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { DatabaseOpenRefusedError, readerText } from '@/errors';
import { BUSY_TIMEOUT_MS, configureConnection, openDatabase, verifyDatabase } from '@/storage/sqlite/open';
import { MEMORY_DATABASE_PATH, readUserVersion } from '@/storage/sqlite/schema';

function refusal(fn: () => unknown): DatabaseOpenRefusedError {
    try {
        fn();
    } catch (error) {
        expect(error).toBeInstanceOf(DatabaseOpenRefusedError);
        return error as DatabaseOpenRefusedError;
    }
    throw new RangeError('expected a DatabaseOpenRefusedError, but nothing was thrown');
}

function pragma(db: Database, name: string): unknown {
    return db.query(`PRAGMA ${name}`).get();
}

describe('openDatabase', () => {
    let db: Database | undefined;

    afterEach(() => {
        jest.restoreAllMocks();
        db?.close();
        db = undefined;
    });

    test('sets every connection pragma', () => {
        db = openDatabase(MEMORY_DATABASE_PATH);
        expect(BUSY_TIMEOUT_MS).toBe(5000);
        expect(pragma(db, 'busy_timeout')).toEqual({ timeout: 5000 });
        // `:memory:` is the one path whose journal mode is `memory`; a real file must report `wal`.
        expect(pragma(db, 'journal_mode')).toEqual({ journal_mode: 'memory' });
        expect(pragma(db, 'synchronous')).toEqual({ synchronous: 2 });
        expect(pragma(db, 'fullfsync')).toEqual({ fullfsync: 1 });
        expect(pragma(db, 'foreign_keys')).toEqual({ foreign_keys: 1 });
    });

    test('applies the full schema by default', () => {
        db = openDatabase(MEMORY_DATABASE_PATH);
        expect(readUserVersion(db)).toBe(3);
        expect(db.query("SELECT count(*) AS n FROM sqlite_schema WHERE name IN ('bsky_rejections', 'memory_revisions')").get()).toEqual({ n: 2 });
    });

    test('applies injected schema steps', () => {
        db = openDatabase(MEMORY_DATABASE_PATH, {
            steps: [{
                version: 4,
                apply:   (target) => {
                    target.run('CREATE TABLE only_this (x INTEGER) STRICT');
                },
            }],
        });
        expect(readUserVersion(db)).toBe(4);
        expect(db.query("SELECT name FROM sqlite_schema WHERE type = 'table'").all()).toEqual([{ name: 'only_this' }]);
    });

    test('binds named parameters without their prefix (strict mode)', () => {
        const opened = openDatabase(MEMORY_DATABASE_PATH);
        db = opened;
        expect(opened.query('SELECT $x AS x').get({ x: 7 })).toEqual({ x: 7 });
        // A missing named parameter is an error, not NULL.
        expect(() => opened.query('SELECT $x AS x').get({})).toThrow('Missing parameter "x"');
    });

    test('creates no file for the in-memory path', () => {
        expect(MEMORY_DATABASE_PATH).toBe(':memory:');
        db = openDatabase(MEMORY_DATABASE_PATH);
        // eslint-disable-next-line n/no-sync -- a synchronous probe of the working directory, no I/O beyond a stat
        expect(existsSync(MEMORY_DATABASE_PATH)).toBe(false);
    });

    test('a refused open closes its connection and rethrows', () => {
        const close = spyOn(Database.prototype, 'close');
        const failure = new RangeError('step failed');
        expect(() => openDatabase(MEMORY_DATABASE_PATH, {
            steps: [{
                version: 1,
                apply:   () => {
                    throw failure;
                },
            }],
        })).toThrow(failure);
        expect(close).toHaveBeenCalledTimes(1);
    });
});

describe('configureConnection', () => {
    let db: Database;

    beforeEach(() => {
        db = new Database(MEMORY_DATABASE_PATH);
    });

    afterEach(() => {
        jest.restoreAllMocks();
        db.close();
    });

    test('sets busy_timeout, journal_mode, synchronous, fullfsync and foreign_keys, in that order', () => {
        const statements: string[] = [];
        const run = db.run.bind(db);
        const query = db.query.bind(db);
        spyOn(db, 'run').mockImplementation((sql: string) => {
            statements.push(sql);
            return run(sql);
        });
        spyOn(db, 'query').mockImplementation((sql: string) => {
            statements.push(sql);
            return query(sql);
        });
        configureConnection(db, MEMORY_DATABASE_PATH);
        expect(statements).toEqual([
            'PRAGMA busy_timeout = 5000',
            'PRAGMA journal_mode = WAL',
            'PRAGMA synchronous = FULL',
            'PRAGMA fullfsync = ON',
            'PRAGMA foreign_keys = ON',
        ]);
    });

    test('refuses a real file whose journal mode is not wal, before setting anything else', () => {
        // An in-memory connection reports `memory`; for any path but `:memory:` that is a refusal.
        const error = refusal(() => configureConnection(db, '/data/isambard.sqlite'));
        expect(error.context).toEqual({ path: '/data/isambard.sqlite', reason: 'wal-unavailable', detail: 'journal_mode is memory, expected wal' });
        expect(pragma(db, 'foreign_keys')).toEqual({ foreign_keys: 0 });
        expect(pragma(db, 'synchronous')).toEqual({ synchronous: 2 });
        expect(pragma(db, 'fullfsync')).toEqual({ fullfsync: 0 });
    });

    test('refuses when setting the journal mode fails', () => {
        const failure = new RangeError('database is locked');
        spyOn(db, 'query').mockImplementation(() => {
            throw failure;
        });
        const error = refusal(() => configureConnection(db, '/data/isambard.sqlite'));
        expect(error.context).toEqual({ path: '/data/isambard.sqlite', reason: 'wal-unavailable', detail: 'setting journal_mode = WAL failed' });
        expect(error.cause).toBe(failure);
        expect(readerText(error)).toContain('(wal-unavailable): setting journal_mode = WAL failed: RangeError: database is locked.');
    });
});

describe('verifyDatabase', () => {
    let db: Database;

    beforeEach(() => {
        db = new Database(MEMORY_DATABASE_PATH);
    });

    afterEach(() => {
        jest.restoreAllMocks();
        db.close();
    });

    test('accepts a sound database', () => {
        const sound = createTestDatabase();
        try {
            expect(() => verifyDatabase(sound, MEMORY_DATABASE_PATH)).not.toThrow();
        } finally {
            sound.close();
        }
    });

    test('refuses a database whose quick_check reports problems', () => {
        const query = db.query.bind(db);
        spyOn(db, 'query').mockImplementation(((sql: string) => (sql === 'PRAGMA quick_check'
            ? { all: () => [{ quick_check: 'row 1 missing from index i' }, { quick_check: 'ok' }] }
            : query(sql))) as unknown as typeof db.query); // double cast: a minimal statement stand-in for the one pragma
        const error = refusal(() => verifyDatabase(db, '/data/isambard.sqlite'));
        expect(error.context).toEqual({ path: '/data/isambard.sqlite', reason: 'quick-check-failed', detail: 'PRAGMA quick_check reported damage' });
        expect(Object.hasOwn(error, 'cause')).toBe(false);
        expect(readerText(error)).toContain('(quick-check-failed): PRAGMA quick_check reported damage: row 1 missing from index i; ok.');
    });

    test('refuses a database whose quick_check throws, keeping the SQLite error as the cause', () => {
        const failure = new RangeError('database disk image is malformed');
        const query = db.query.bind(db);
        spyOn(db, 'query').mockImplementation((sql: string) => {
            if(sql === 'PRAGMA quick_check') {
                throw failure;
            }
            return query(sql);
        });
        const error = refusal(() => verifyDatabase(db, '/data/isambard.sqlite'));
        expect(error.context).toEqual({
            path:   '/data/isambard.sqlite',
            reason: 'quick-check-failed',
            detail: 'PRAGMA quick_check failed',
        });
        expect(error.cause).toBe(failure);
    });

    test('refuses a database whose foreign_key_check throws on a malformed foreign key', () => {
        db.run('CREATE TABLE p (id INTEGER)');
        db.run('CREATE TABLE c (pid INTEGER REFERENCES p(missing))');
        const error = refusal(() => verifyDatabase(db, '/data/isambard.sqlite'));
        expect(error.context).toEqual({
            path:   '/data/isambard.sqlite',
            reason: 'foreign-key-check-failed',
            detail: 'PRAGMA foreign_key_check failed',
        });
        expect(error.cause).toEqual(expect.objectContaining({ message: 'foreign key mismatch - "c" referencing "p"' }));
    });

    test('refuses a database with foreign-key violations, listing each', () => {
        db.run('CREATE TABLE p (id INTEGER PRIMARY KEY)');
        db.run('CREATE TABLE c (pid INTEGER REFERENCES p(id))');
        db.run('INSERT INTO c (pid) VALUES (5), (6)');
        const error = refusal(() => verifyDatabase(db, '/data/isambard.sqlite'));
        expect(error.context).toEqual({
            path:   '/data/isambard.sqlite',
            reason: 'foreign-key-check-failed',
            detail: 'c row 1 references a missing p row; c row 2 references a missing p row',
        });
    });
});
