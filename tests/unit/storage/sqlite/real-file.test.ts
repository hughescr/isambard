/* eslint-disable n/no-sync -- real files: node:fs/promises is mocked by tests/setup.ts, and bun:sqlite is synchronous */
/**
 * The few SQLite checks that need a real file: WAL, file and directory modes, a second
 * connection's lock, the open-time foreign-key check, a migration that leaves no other file beside
 * the database, the rewrite that removes deleted text from the file, and the read-only open.
 * They are the only tests of the sqlite module allowed above 1 ms (real file creation and an fsync
 * per commit), so each carries an explicit timeout; every other test uses an in-memory database.
 * Each test works in its own fresh directory under $TMPDIR, removed afterwards.
 */
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseOpenRefusedError, StorageError } from '@/errors';
import { checkFtsIntegrity, ensureMemoryFts, inspectMemoryFts, MEMORY_FTS_SPEC } from '@/storage/memory-fts/fts-index';
import { openDatabase, openDatabaseReadOnly, openExistingDatabase } from '@/storage/sqlite/open';
import { rewriteDatabaseFile } from '@/storage/sqlite/rewrite';
import { SCHEMA_V1_SQL, SCHEMA_VERSION, migrate, readUserVersion, type SchemaStep } from '@/storage/sqlite/schema';
import { immediateTransaction } from '@/storage/sqlite/transaction';

const REAL_FILE_TIMEOUT_MS = 10_000;
const ISO = '2026-12-02T00:00:00.000Z';

/** The permission bits of a file, as octal text (e.g. '600'). */
function modeOf(file: string): string {
    return statSync(file).mode.toString(8).slice(-3);
}

/** The files in `dir` that are not the database `isambard.sqlite` or its WAL and shared-memory side files. */
function strayFiles(dir: string): string[] {
    const own = new Set(['isambard.sqlite', 'isambard.sqlite-wal', 'isambard.sqlite-shm']);
    return readdirSync(dir).filter(name => !own.has(name));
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
        jest.restoreAllMocks();
        for(const db of open.splice(0)) {
            db.close();
        }
        rmSync(dir, { recursive: true, force: true });
    });

    test('a new file is in WAL mode, in a new directory of mode 0700, with mode 0600 (its WAL and shared-memory files too), and has no other file beside it', () => {
        const file = path.join(dir, 'Isambard', 'isambard.sqlite');
        const db = track(openDatabase(file));
        expect(db.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
        db.run("INSERT INTO session_resume (role, session_id, updated_at) VALUES ('conversation', 's', ?)", [ISO]);
        expect(modeOf(path.join(dir, 'Isambard'))).toBe('700');
        expect(modeOf(file)).toBe('600');
        expect(modeOf(`${file}-wal`)).toBe('600');
        expect(modeOf(`${file}-shm`)).toBe('600');
        expect(readdirSync(path.join(dir, 'Isambard')).toSorted((a, b) => a.localeCompare(b))).toEqual(['isambard.sqlite', 'isambard.sqlite-shm', 'isambard.sqlite-wal']);
    }, REAL_FILE_TIMEOUT_MS);

    test('a directory, file or side file open to other users is refused with the fix, and left as it was', () => {
        const refusal = (file: string): DatabaseOpenRefusedError['context'] => {
            try {
                track(openDatabase(file));
            } catch (error) {
                expect(error).toBeInstanceOf(DatabaseOpenRefusedError);
                return (error as DatabaseOpenRefusedError).context;
            }
            throw new RangeError(`expected ${file} to be refused`);
        };

        // A space and an apostrophe, as in the default "Application Support" path: the named fix must paste into a shell as one argument.
        const wideDir = path.join(dir, "Application Support's");
        const quotedWideDir = `'${dir}/Application Support'\\''s'`;
        mkdirSync(wideDir);
        chmodSync(wideDir, 0o755);
        const inWideDir = path.join(wideDir, 'isambard.sqlite');
        expect(refusal(inWideDir)).toEqual({
            path:   inWideDir,
            reason: 'unsafe-permissions',
            detail: `${wideDir} has mode 0755, open to other users; run: chmod 700 ${quotedWideDir}`,
        });
        expect(modeOf(wideDir)).toBe('755');
        expect(modeOf(inWideDir)).toBe('600'); // Ordinary open keeps its existing reservation behavior.

        const exclusiveFile = path.join(wideDir, 'exclusive.sqlite');
        const onFileReserved = mock(() => undefined);
        expect(() => track(openDatabase(exclusiveFile, { exclusive: true, onFileReserved }))).toThrow(new DatabaseOpenRefusedError(
            exclusiveFile, 'unsafe-permissions', `${wideDir} has mode 0755, open to other users; run: chmod 700 ${quotedWideDir}`
        ));
        expect(onFileReserved).not.toHaveBeenCalled();
        expect(existsSync(exclusiveFile)).toBe(false);

        const wideFile = path.join(dir, 'wide-file.sqlite');
        writeFileSync(wideFile, '');
        chmodSync(wideFile, 0o644);
        expect(refusal(wideFile)).toEqual({
            path:   wideFile,
            reason: 'unsafe-permissions',
            detail: `${wideFile} has mode 0644, open to other users; run: chmod 600 '${wideFile}'`,
        });
        expect(modeOf(wideFile)).toBe('644');

        // Any one group or other bit is enough: group read on one side file, only other-execute on the other.
        for(const [suffix, mode] of [['-wal', 0o640], ['-shm', 0o601]] as const) {
            const file = path.join(dir, `side${suffix}.sqlite`);
            const side = `${file}${suffix}`;
            writeFileSync(side, '');
            chmodSync(side, mode);
            expect(refusal(file)).toEqual({
                path:   file,
                reason: 'unsafe-permissions',
                detail: `${side} has mode 0${mode.toString(8)}, open to other users; run: chmod 600 '${side}'`,
            });
            expect(modeOf(file)).toBe('600');
            expect(modeOf(side)).toBe(mode.toString(8));
        }
    }, REAL_FILE_TIMEOUT_MS);

    test('a file that cannot be created fails with the file-system error', () => {
        const locked = path.join(dir, 'locked');
        mkdirSync(locked, { mode: 0o500 });
        chmodSync(locked, 0o500);
        let caught: unknown;
        try {
            track(openDatabase(path.join(locked, 'isambard.sqlite')));
        } catch (error) {
            caught = error;
        }
        chmodSync(locked, 0o700);
        expect(caught).toEqual(expect.objectContaining({ code: 'EACCES' }));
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
        chmodSync(file, 0o600);
        expect(() => track(openDatabase(file))).toThrow('(foreign-key-check-failed)');
    }, REAL_FILE_TIMEOUT_MS);

    test('a populated file at version 0 migrates in place and leaves no other file beside it', () => {
        const file = path.join(dir, 'isambard.sqlite');
        const raw = track(new Database(file));
        raw.run('CREATE TABLE legacy (x INTEGER) STRICT');
        raw.run('INSERT INTO legacy VALUES (42)');
        migrate(raw, file, [{
            version: 1,
            apply:   (target) => {
                target.run('UPDATE legacy SET x = 43');
            },
        }]);
        expect(readUserVersion(raw)).toBe(1);
        expect(raw.query('SELECT x FROM legacy').all()).toEqual([{ x: 43 }]);
        expect(readdirSync(dir)).toEqual(['isambard.sqlite']);
    }, REAL_FILE_TIMEOUT_MS);

    test('migrating an existing file writes no copy, and a failing step leaves the file at its old version with every earlier step undone', () => {
        const file = path.join(dir, 'isambard.sqlite');
        const db = track(openDatabase(file));
        db.run("INSERT INTO session_resume (role, session_id, updated_at) VALUES ('conversation', 's', ?)", [ISO]);
        db.run('DROP TABLE pending_notices');
        db.run('PRAGMA user_version = 2');
        const earlier = mock(() => undefined);
        const steps: SchemaStep[] = [
            { version: 1, apply: earlier },
            { version: 2, apply: earlier },
            {
                version: 3,
                apply:   (target) => {
                    target.run('CREATE TABLE added_in_v3 (x INTEGER) STRICT');
                },
            },
        ];
        migrate(db, file, steps);
        expect(earlier).not.toHaveBeenCalled();
        expect(readUserVersion(db)).toBe(3);
        expect(strayFiles(dir)).toEqual([]);

        const failure = new RangeError('step 5 failed');
        const failing: SchemaStep[] = [
            ...steps,
            {
                version: 4,
                apply:   (target) => {
                    target.run('CREATE TABLE added_in_v4 (x INTEGER) STRICT');
                },
            },
            {
                version: 5,
                apply:   () => {
                    throw failure;
                },
            },
        ];
        expect(() => migrate(db, file, failing)).toThrow(failure);
        expect(readUserVersion(db)).toBe(3);
        expect(db.query("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'added_in_v4'").get()).toEqual({ n: 0 });
        expect(db.query('SELECT role FROM session_resume').all()).toEqual([{ role: 'conversation' }]);
        expect(strayFiles(dir)).toEqual([]);
    }, REAL_FILE_TIMEOUT_MS);

    test('a populated version 1 file, keyword index and all, migrates to version 4 in place, leaving no copy of the old file', () => {
        const file = path.join(dir, 'isambard.sqlite');
        const raw = track(new Database(file));
        raw.run(SCHEMA_V1_SQL);
        raw.run('PRAGMA user_version = 1');
        raw.run("INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at) VALUES ('/state/old', 'glacier trip', 'text/plain', 'h', ?, ?)", [ISO, ISO]);
        raw.run("INSERT INTO memory_tags (tag, memory_id) VALUES ('keep', 1)");
        ensureMemoryFts(raw);
        raw.close();
        chmodSync(file, 0o600);

        const db = track(openExistingDatabase(file));
        expect(readUserVersion(db)).toBe(4);
        expect(db.query('SELECT path, content FROM memories').all()).toEqual([{ path: '/state/old', content: 'glacier trip' }]);
        expect(db.query('SELECT tag FROM memory_tags').all()).toEqual([{ tag: 'keep' }]);
        expect(inspectMemoryFts(db).missing).toEqual([]);
        expect(checkFtsIntegrity(db, [MEMORY_FTS_SPEC])).toEqual([undefined]);
        expect(db.query('SELECT count(*) AS n FROM memory_revisions').get()).toEqual({ n: 0 });
        db.run("UPDATE memories SET content = 'volcano' WHERE id = 1");
        db.run('DELETE FROM memories WHERE id = 1');
        expect(db.query('SELECT content, tags, cause FROM memory_revisions ORDER BY id').all()).toEqual([
            { content: 'glacier trip', tags: '["keep"]', cause: 'update' },
            { content: 'volcano', tags: '["keep"]', cause: 'delete' },
        ]);

        expect(strayFiles(dir)).toEqual([]);
    }, REAL_FILE_TIMEOUT_MS);

    test('an existing-only open refuses a missing file without creating its parent or any side files', () => {
        const missingParent = path.join(dir, 'missing');
        for(const file of [path.join(dir, 'missing.sqlite'), path.join(missingParent, 'missing.sqlite')]) {
            const detail = 'the file does not exist; for a new or reset instance run: bun tools/storage-init.ts';
            const expected = new DatabaseOpenRefusedError(file, 'missing-file', detail);
            expect(() => track(openExistingDatabase(file))).toThrow(expected);
        }
        expect(existsSync(missingParent)).toBe(false);
        expect(readdirSync(dir)).toEqual([]);
    }, REAL_FILE_TIMEOUT_MS);

    test('an existing-only open never creates the file, even when it vanishes after the existence check', () => {
        const file = path.join(dir, 'vanished.sqlite');
        // The existence check sees a file (the directory's stats stand in for it); SQLite then finds none.
        const standIn = statSync(dir);
        spyOn(fs, 'statSync').mockReturnValueOnce(standIn);
        expect(() => track(openExistingDatabase(file))).toThrow('unable to open database file');
        expect(readdirSync(dir)).toEqual([]);
    }, REAL_FILE_TIMEOUT_MS);

    test('an existing-only open configures, checks and migrates a private file, then permits writes', () => {
        const file = path.join(dir, 'existing.sqlite');
        writeFileSync(file, '', { mode: 0o600 });
        const raw = track(new Database(file));
        raw.run(SCHEMA_V1_SQL);
        raw.run('PRAGMA user_version = 1');
        raw.close();
        const db = track(openExistingDatabase(file));
        expect(readUserVersion(db)).toBe(4);
        expect(db.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
        expect(db.query('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 });
        expect(() => db.query('SELECT $x AS x').get({})).toThrow('Missing parameter "x"');
        db.run("INSERT INTO session_resume (role, session_id, updated_at) VALUES ('conversation', 's', ?)", [ISO]);
        expect(db.query('SELECT session_id FROM session_resume').values()).toEqual([['s']]);
    }, REAL_FILE_TIMEOUT_MS);

    test.each([
        ['an empty file', 'PRAGMA user_version'],
        ['a file of another program', 'CREATE TABLE notes (id INTEGER)'],
    ])('an existing-only open refuses %s at version 0, and makes no schema in it', (_what, sql) => {
        const file = path.join(dir, 'existing.sqlite');
        writeFileSync(file, '', { mode: 0o600 });
        const raw = track(new Database(file));
        raw.run(sql);
        const before = raw.query('SELECT name FROM sqlite_schema').all();
        expect(() => track(openExistingDatabase(file))).toThrow(new DatabaseOpenRefusedError(
            file, 'empty-database', "user_version: 0, and no memories table: the file is empty or is not Izzy's database"
        ));
        expect(readUserVersion(raw)).toBe(0);
        expect(raw.query('SELECT name FROM sqlite_schema').all()).toEqual(before);
    }, REAL_FILE_TIMEOUT_MS);

    test('an existing-only open does not call a version 0 file with a memories table empty', () => {
        const file = path.join(dir, 'existing.sqlite');
        writeFileSync(file, '', { mode: 0o600 });
        track(new Database(file)).run(SCHEMA_V1_SQL);
        expect(() => track(openExistingDatabase(file))).toThrow('table memories already exists');
    }, REAL_FILE_TIMEOUT_MS);

    test('an existing-only open refuses a file of a newer version without a memories table as too new, not as empty', () => {
        const file = path.join(dir, 'existing.sqlite');
        writeFileSync(file, '', { mode: 0o600 });
        track(new Database(file)).run('PRAGMA user_version = 99');
        expect(() => track(openExistingDatabase(file))).toThrow(new DatabaseOpenRefusedError(
            file, 'schema-too-new', `schema version 99 is newer than version ${SCHEMA_VERSION}, the newest this code knows`
        ));
    }, REAL_FILE_TIMEOUT_MS);

    test('an existing-only open applies the same privacy checks before SQLite can write', () => {
        const file = path.join(dir, 'existing.sqlite');
        writeFileSync(file, '', { mode: 0o644 });
        expect(() => track(openExistingDatabase(file))).toThrow(new DatabaseOpenRefusedError(
            file, 'unsafe-permissions', `${file} has mode 0644, open to other users; run: chmod 600 '${file}'`
        ));
        expect(readdirSync(dir)).toEqual(['existing.sqlite']);
        expect(statSync(file).size).toBe(0);
    }, REAL_FILE_TIMEOUT_MS);

    test('exclusive creation never opens an existing database', () => {
        const file = path.join(dir, 'existing.sqlite');
        writeFileSync(file, 'keep me', { mode: 0o600 });
        const onFileReserved = mock(() => undefined);
        expect(() => track(openDatabase(file, { exclusive: true, onFileReserved }))).toThrow('EEXIST');
        expect(onFileReserved).not.toHaveBeenCalled();
        expect(readFileSync(file, 'utf8')).toBe('keep me');
        expect(readdirSync(dir)).toEqual(['existing.sqlite']);
    }, REAL_FILE_TIMEOUT_MS);

    test('notifies the exclusive caller of reservation before failed schema setup', () => {
        const file = path.join(dir, 'pending.sqlite');
        const order: string[] = [];
        const closeSync = fs.closeSync;
        spyOn(fs, 'closeSync').mockImplementation((fd) => {
            order.push('close reservation');
            closeSync(fd);
        });
        const onFileReserved = mock(() => {
            expect(modeOf(file)).toBe('600');
            order.push('notify');
        });
        const apply = mock(() => {
            order.push('apply schema');
            throw new RangeError('migration failed');
        });

        expect(() => track(openDatabase(file, { exclusive: true, onFileReserved, steps: [{ version: 1, apply }] }))).toThrow('migration failed');
        expect(order).toEqual(['notify', 'close reservation', 'apply schema']);
    }, REAL_FILE_TIMEOUT_MS);

    test('a rewrite removes deleted text from the file and the WAL, and says so when a reader prevents it', () => {
        const file = path.join(dir, 'isambard.sqlite');
        const remains = () => [file, `${file}-wal`].filter(name => readFileSync(name).includes('old-plain-text'));
        const db = track(openDatabase(file));
        db.run('PRAGMA secure_delete = OFF');
        db.run('PRAGMA busy_timeout = 0');
        db.run("INSERT INTO session_resume (role, session_id, updated_at) VALUES ('conversation', 'old-plain-text', ?)", [ISO]);
        db.run('PRAGMA wal_checkpoint(TRUNCATE)');
        const reader = track(openDatabaseReadOnly(file));
        reader.run('BEGIN');
        reader.query('SELECT session_id FROM session_resume').all();
        db.run('DELETE FROM session_resume');

        expect(remains()).toEqual([file, `${file}-wal`]);
        expect(() => {
            rewriteDatabaseFile(db);
        }).toThrow(new StorageError('The WAL could not be emptied: another connection still uses the database'));

        reader.run('COMMIT');
        rewriteDatabaseFile(db);
        expect(remains()).toEqual([]);
        expect(statSync(`${file}-wal`).size).toBe(0);
        expect(readUserVersion(db)).toBe(4);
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

    test('a read-only open whose setup fails closes its connection and rethrows', () => {
        const file = path.join(dir, 'isambard.sqlite');
        track(openDatabase(file));
        const failure = new RangeError('busy_timeout failed');
        spyOn(Database.prototype, 'run').mockImplementation(() => {
            throw failure;
        });
        const close = spyOn(Database.prototype, 'close');
        expect(() => track(openDatabaseReadOnly(file))).toThrow(failure);
        expect(close).toHaveBeenCalledTimes(1);
    }, REAL_FILE_TIMEOUT_MS);
});
