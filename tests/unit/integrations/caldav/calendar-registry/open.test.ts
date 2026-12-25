import { type Database, SQLiteError } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, mock, spyOn, test } from 'bun:test';
import { createTestDatabase } from '../../../../helpers/sqlite-test-db';
import { mockLogger } from '../../../../setup';
import { StorageError } from '@/errors';
import { openCalendarRegistry, type CalendarRegistryOutcome } from '@/integrations/caldav/calendar-registry/open';
import { ColumnCipher } from '@/storage';

const KEY = Buffer.alloc(32, 7).toString('base64');
const OTHER_KEY = Buffer.alloc(32, 8).toString('base64');
const NOW = '2026-01-02T00:00:00.000Z';
const SERVER_A = '550e8400-e29b-41d4-a716-446655440001';
const SERVER_B = '550e8400-e29b-41d4-a716-446655440002';
const REMAINS_LEFT = '{"plainTextRemains":true}';
const DONE = '{"plainTextRemains":false}';

describe('openCalendarRegistry', () => {
    let db: Database;
    /** Stands in for the VACUUM, which real-file.test.ts covers; it is slow even on a database in memory. */
    const vacuum = mock((): void => undefined);

    /** A server row as a build without encryption wrote it. */
    function insertPlain(scope: string, position: number, serverId: string, password: string): void {
        db.query('INSERT OR IGNORE INTO calendar_registrations VALUES ($scope, $now, $now)').run({ scope, now: NOW });
        db.query("INSERT INTO calendar_servers VALUES ($scope, $position, $serverId, 'Home', 'https://cal.example.com/', 'alice', $password)").run({ scope, position, serverId, password });
        db.query("INSERT INTO calendar_entries VALUES ($scope, $position, 0, '/cal', 'Cal')").run({ scope, position });
    }

    function storedRows(): { scope: string, serverId: string, password: string }[] {
        return db.query<{ scope: string, serverId: string, password: string }, []>(
            'SELECT scope, server_id AS serverId, password FROM calendar_servers ORDER BY scope, position'
        ).all();
    }

    const storedPasswords = (): string[] => storedRows().map(row => row.password);

    /** The stored passwords, each decrypted as the cell it is in. */
    function decrypted(): string[] {
        const cipher = ColumnCipher.fromBase64Key(KEY);
        return storedRows().map(({ scope, serverId, password }) =>
            cipher?.decrypt(password, { table: 'calendar_servers', column: 'password', row: [scope, serverId] }) ?? 'no cipher');
    }

    const progress = (): unknown => db.query('SELECT owner, name, content, updated_at FROM operational_state').all();
    const progressRow = (content: string) => [{ owner: 'caldav', name: 'password-encryption', content, updated_at: NOW }];
    const reason = (outcome: CalendarRegistryOutcome) => (outcome.registry === undefined ? outcome.unavailable : 'available');

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date(NOW));
        db = createTestDatabase();
        const run = db.run.bind(db);
        spyOn(db, 'run').mockImplementation(((sql: string) => (sql === 'VACUUM' ? vacuum() : run(sql))) as typeof db.run);
        vacuum.mockClear();
        mockLogger.info.mockClear();
        mockLogger.warn.mockClear();
    });

    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
        db.close();
    });

    test.each([
        ['missing', undefined, 'DATABASE_ENCRYPTION_KEY is not set'],
        ['empty', '', 'DATABASE_ENCRYPTION_KEY is not set'],
        ['malformed', 'not-a-key', 'DATABASE_ENCRYPTION_KEY is not 32 bytes in base64'],
    ])('with a %s key there is no registry and nothing changes', (_name, key, expected) => {
        insertPlain('alice', 0, SERVER_A, 'first-password');

        expect(openCalendarRegistry(db, key)).toStrictEqual({ unavailable: expected });
        expect(storedPasswords()).toEqual(['first-password']);
        expect(progress()).toEqual([]);
        expect(vacuum).not.toHaveBeenCalled();
    });

    test('encrypts every plain-text password, also one that begins with the encrypted prefix, and rewrites the file', async () => {
        insertPlain('alice', 0, SERVER_A, 'first-password');
        insertPlain('alice', 1, SERVER_B, 'enc:v1:second-password');
        insertPlain('bob', 0, SERVER_A, 'other-password');

        const { registry } = openCalendarRegistry(db, KEY);

        expect(decrypted()).toEqual(['first-password', 'enc:v1:second-password', 'other-password']);
        const servers = await registry?.getAllCalendars('alice');
        expect(servers?.map(server => server.password)).toEqual(['first-password', 'enc:v1:second-password']);
        expect(progress()).toEqual(progressRow(DONE));
        expect(vacuum).toHaveBeenCalledTimes(1);
        expect(mockLogger.info.mock.calls).toEqual([
            [{ encrypted: 3, msg: 'Plain-text calendar passwords encrypted' }],
            [{ msg: 'Database file rewritten: no plain-text calendar password remains in it' }],
        ]);
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test('a second start checks the passwords, and neither writes nor rewrites anything', () => {
        insertPlain('alice', 0, SERVER_A, 'first-password');
        openCalendarRegistry(db, KEY);
        const before = storedPasswords();
        jest.setSystemTime(new Date('2026-02-02T00:00:00.000Z'));
        mockLogger.info.mockClear();
        vacuum.mockClear();

        expect(reason(openCalendarRegistry(db, KEY))).toBe('available');
        expect(storedPasswords()).toEqual(before);
        expect(progress()).toEqual(progressRow(DONE));
        expect(vacuum).not.toHaveBeenCalled();
        expect(mockLogger.info).not.toHaveBeenCalled();
    });

    test('rewrites the file once even with no password stored, since removed ones can remain in it', () => {
        expect(reason(openCalendarRegistry(db, KEY))).toBe('available');
        expect(vacuum).toHaveBeenCalledTimes(1);
        expect(progress()).toEqual(progressRow(DONE));
        expect(mockLogger.info.mock.calls).toEqual([[{ msg: 'Database file rewritten: no plain-text calendar password remains in it' }]]);
    });

    test('with a wrong key there is no registry, and neither encrypted nor plain-text values change', () => {
        insertPlain('alice', 0, SERVER_A, 'first-password');
        openCalendarRegistry(db, KEY);
        // An older build added this one; the scan reaches it before the encrypted row.
        insertPlain('aaron', 0, SERVER_B, 'later-password');
        const before = storedPasswords();
        vacuum.mockClear();

        expect(openCalendarRegistry(db, OTHER_KEY)).toStrictEqual({
            unavailable: 'a stored calendar password cannot be decrypted with DATABASE_ENCRYPTION_KEY (nothing was changed)',
        });
        expect(before[0]).toBe('later-password');
        expect(storedPasswords()).toEqual(before);
        expect(progress()).toEqual(progressRow(DONE));
        expect(vacuum).not.toHaveBeenCalled();
    });

    test('a value of a later format is left alone as undecryptable', () => {
        openCalendarRegistry(db, KEY);
        insertPlain('alice', 0, SERVER_A, 'enc:v2:unknown');

        expect(reason(openCalendarRegistry(db, KEY))).toStartWith('a stored calendar password cannot be decrypted');
        expect(storedPasswords()).toEqual(['enc:v2:unknown']);
    });

    test('encrypts what an older build added in plain text later, and rewrites the file again', () => {
        insertPlain('alice', 0, SERVER_A, 'first-password');
        openCalendarRegistry(db, KEY);
        const before = storedPasswords();
        insertPlain('alice', 1, SERVER_B, 'later-password');
        vacuum.mockClear();
        mockLogger.info.mockClear();

        openCalendarRegistry(db, KEY);

        expect(storedPasswords().slice(0, 1)).toEqual(before);
        expect(decrypted()).toEqual(['first-password', 'later-password']);
        expect(mockLogger.info.mock.calls).toEqual([
            [{ encrypted: 1, msg: 'Plain-text calendar passwords encrypted' }],
            [{ msg: 'Database file rewritten: no plain-text calendar password remains in it' }],
        ]);
        expect(vacuum).toHaveBeenCalledTimes(1);
        expect(progress()).toEqual(progressRow(DONE));
    });

    test('when the rewrite fails, calendars work and the next start tries it again', () => {
        insertPlain('alice', 0, SERVER_A, 'first-password');
        const failure = new StorageError('another connection still uses the database');
        vacuum.mockImplementationOnce(() => {
            throw failure;
        });

        expect(reason(openCalendarRegistry(db, KEY))).toBe('available');
        expect(decrypted()).toEqual(['first-password']);
        expect(progress()).toEqual(progressRow(REMAINS_LEFT));
        expect(mockLogger.warn.mock.calls).toEqual([[{
            error: { code: 'STORAGE_ERROR', message: 'StorageError: another connection still uses the database' },
            msg:   'Could not rewrite the database file; old plain-text calendar passwords can remain in it until a later start succeeds',
        }]]);

        openCalendarRegistry(db, KEY);
        expect(vacuum).toHaveBeenCalledTimes(2);
        expect(progress()).toEqual(progressRow(DONE));
    });

    test('a failure part-way encrypts nothing and is not taken for a key problem', () => {
        insertPlain('alice', 0, SERVER_A, 'first-password');
        insertPlain('alice', 1, SERVER_B, 'second-password');
        db.run(`
            CREATE TRIGGER reject_update BEFORE UPDATE ON calendar_servers
            WHEN new.position = 1 BEGIN SELECT RAISE(ABORT, 'update rejected'); END;
        `);

        expect(() => openCalendarRegistry(db, KEY)).toThrow(SQLiteError);
        expect(storedPasswords()).toEqual(['first-password', 'second-password']);
        expect(progress()).toEqual([]);
    });

    test('a stored URL with a password in it gives a warning that names the server and not the URL, and changes nothing (#262)', () => {
        insertPlain('alice', 0, SERVER_A, 'first-password');
        insertPlain('SHARED', 0, SERVER_B, 'second-password');
        openCalendarRegistry(db, KEY);
        expect(mockLogger.warn).not.toHaveBeenCalled();
        const url = 'https://alice:marker-secret@cal.example.com/';
        db.query("UPDATE calendar_servers SET server_url = $url WHERE scope = 'SHARED'").run({ url });

        expect(reason(openCalendarRegistry(db, KEY))).toBe('available');

        expect(mockLogger.warn.mock.calls).toEqual([[{
            servers: [{ scope: 'SHARED', description: 'Home' }],
            msg:     'The stored URL of these calendar servers holds a user name or password in plain text; remove each server with /calendar and add it again without them',
        }]]);
        expect(db.query("SELECT server_url FROM calendar_servers WHERE scope = 'SHARED'").get()).toEqual({ server_url: url });
    });

    test('no reason and no log line holds a password or a key', () => {
        insertPlain('alice', 0, SERVER_A, 'first-password');
        const outcomes = [undefined, 'malformed-key', KEY, OTHER_KEY].map(key => reason(openCalendarRegistry(db, key)));
        const output = JSON.stringify([outcomes, mockLogger.info.mock.calls, mockLogger.warn.mock.calls]);

        expect(['first-password', 'malformed-key', KEY, OTHER_KEY].filter(secret => output.includes(secret))).toEqual([]);
    });
});
