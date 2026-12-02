/* eslint-disable n/no-sync -- real files: node:fs/promises is mocked by tests/setup.ts, and bun:sqlite is synchronous */
/**
 * The few SQLite checks that need a real file: WAL, file and directory modes, a second
 * connection's lock, the open-time foreign-key check, the pre-change copy, and the read-only open.
 * They are the only tests of the sqlite module allowed above 1 ms (real file creation and an fsync
 * per commit), so each carries an explicit timeout; every other test uses an in-memory database.
 * Each test works in its own fresh directory under $TMPDIR, removed afterwards.
 */
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseOpenRefusedError, SchemaCopyExistsError } from '@/errors';
import { openDatabase, openDatabaseReadOnly } from '@/storage/sqlite/open';
import { SCHEMA_V1_SQL, migrate, readUserVersion, type SchemaStep } from '@/storage/sqlite/schema';
import { immediateTransaction } from '@/storage/sqlite/transaction';

const REAL_FILE_TIMEOUT_MS = 10_000;
const ISO = '2026-12-02T00:00:00.000Z';

/** The permission bits of a file, as octal text (e.g. '600'). */
function modeOf(file: string): string {
    return statSync(file).mode.toString(8).slice(-3);
}

describe('SQLite on a real file', () => {
    let dir: string;
    const open: Database[] = [];

    function track(db: Database): Database {
        open.push(db);
        return db;
    }

    beforeEach(() => {
        dir = mkdtempSync(path.join(tmpdir(), 'isambard-sqlite-'));
    });

    afterEach(() => {
        for(const db of open.splice(0)) {
            db.close();
        }
        rmSync(dir, { recursive: true, force: true });
    });

    test('a new file is in WAL mode, in a new directory of mode 0700, with mode 0600 (its WAL file too)', () => {
        const file = path.join(dir, 'Isambard', 'isambard.sqlite');
        const db = track(openDatabase(file));
        expect(db.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
        db.run("INSERT INTO session_resume (role, session_id, updated_at) VALUES ('conversation', 's', ?)", [ISO]);
        expect(modeOf(path.join(dir, 'Isambard'))).toBe('700');
        expect(modeOf(file)).toBe('600');
        expect(modeOf(`${file}-wal`)).toBe('600');
    }, REAL_FILE_TIMEOUT_MS);

    test('BEGIN IMMEDIATE holds the write lock: a second connection gets SQLITE_BUSY until the commit', () => {
        const file = path.join(dir, 'isambard.sqlite');
        const first = track(openDatabase(file));
        const second = track(new Database(file));
        second.run('PRAGMA busy_timeout = 0');
        const write = (): void => {
            second.run("INSERT OR REPLACE INTO session_resume (role, session_id, updated_at) VALUES ('perch', 's', ?)", [ISO]);
        };
        let busy: unknown;
        immediateTransaction(first, () => {
            try {
                write();
            } catch (error) {
                busy = error;
            }
        });
        expect(String(busy)).toContain('database is locked');
        expect(write).not.toThrow();
    }, REAL_FILE_TIMEOUT_MS);

    test('opening a file that fails foreign_key_check is refused', () => {
        const file = path.join(dir, 'isambard.sqlite');
        const raw = new Database(file);
        raw.run(SCHEMA_V1_SQL);
        raw.run('PRAGMA user_version = 1');
        raw.run('INSERT INTO allowlist (person_id, added_at, added_by) VALUES (?, ?, ?)', ['ghost', ISO, 'admin']);
        raw.close();
        expect(() => track(openDatabase(file))).toThrow(DatabaseOpenRefusedError);
    }, REAL_FILE_TIMEOUT_MS);

    test('migrating an existing file writes the pre-change copy first, and refuses an existing copy path', () => {
        const file = path.join(dir, 'isambard.sqlite');
        const db = track(openDatabase(file));
        db.run("INSERT INTO session_resume (role, session_id, updated_at) VALUES ('conversation', 's', ?)", [ISO]);
        const v1 = mock(() => undefined);
        const steps: SchemaStep[] = [
            { version: 1, apply: v1 },
            { version: 2, apply: target => target.run('CREATE TABLE added_in_v2 (x INTEGER) STRICT') },
        ];
        migrate(db, file, steps);
        expect(v1).not.toHaveBeenCalled();
        expect(readUserVersion(db)).toBe(2);

        const copy = track(openDatabaseReadOnly(path.join(dir, 'isambard.pre-v2.sqlite')));
        expect(readUserVersion(copy)).toBe(1);
        expect(copy.query('SELECT role FROM session_resume').all()).toEqual([{ role: 'conversation' }]);
        expect(copy.query("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'added_in_v2'").get()).toEqual({ n: 0 });

        const existingCopy = path.join(dir, 'isambard.pre-v3.sqlite');
        writeFileSync(existingCopy, 'keep me');
        const v3 = mock(() => undefined);
        expect(() => migrate(db, file, [...steps, { version: 3, apply: v3 }])).toThrow(SchemaCopyExistsError);
        expect(v3).not.toHaveBeenCalled();
        expect(readUserVersion(db)).toBe(2);
        expect(readFileSync(existingCopy, 'utf8')).toBe('keep me');
    }, REAL_FILE_TIMEOUT_MS);

    test('a read-only open never creates a missing file, and cannot write an existing one', () => {
        const missing = path.join(dir, 'missing.sqlite');
        expect(() => track(openDatabaseReadOnly(missing))).toThrow('unable to open database file');
        expect(existsSync(missing)).toBe(false);

        const file = path.join(dir, 'isambard.sqlite');
        track(openDatabase(file)).run("INSERT INTO session_resume (role, session_id, updated_at) VALUES ('conversation', 's', ?)", [ISO]);
        const reader = track(openDatabaseReadOnly(file));
        expect(reader.query('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
        expect(reader.query('SELECT session_id FROM session_resume WHERE role = $role').get({ role: 'conversation' })).toEqual({ session_id: 's' });
        // Strict mode: a missing named parameter is an error, not NULL.
        expect(() => reader.query('SELECT $x AS x').get({})).toThrow('Missing parameter "x"');
        expect(() => reader.run('DELETE FROM session_resume')).toThrow('attempt to write a readonly database');
    }, REAL_FILE_TIMEOUT_MS);
});
