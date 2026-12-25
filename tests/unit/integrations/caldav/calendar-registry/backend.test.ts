import { type Database, SQLiteError } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { logger } from '@hughescr/logger';
import { ZodError } from 'zod';
import { createTestDatabase } from '../../../../helpers/sqlite-test-db';
import { ColumnDecryptionError, InvariantViolationError, ValidationError } from '@/errors';
import { CalendarRegistryBackend } from '@/integrations/caldav/calendar-registry/backend';
import { createCalendarServerId, type CalendarServerEntry } from '@/integrations/caldav/calendar-registry/types';
import { ColumnCipher } from '@/storage';

const CREATED = '2026-01-01T00:00:00.000Z';
const UPDATED = '2026-01-02T00:00:00.000Z';
const first = { calendarPath: '/cal/first', label: 'First' };
const middle = { calendarPath: '/cal/middle', label: 'Middle' };
const last = { calendarPath: '/cal/last', label: 'Last' };
const server: CalendarServerEntry = {
    serverId:    createCalendarServerId('550e8400-e29b-41d4-a716-446655440001'),
    description: 'Personal',
    serverUrl:   'https://caldav.example.com/',
    username:    'alice',
    password:    'test-password',
    calendars:   [first],
};
const other: CalendarServerEntry = {
    ...server,
    serverId:    createCalendarServerId('550e8400-e29b-41d4-a716-446655440002'),
    description: 'Other account',
    serverUrl:   'https://other.example.com/',
    username:    'bob',
    password:    'other-test-password',
    calendars:   [middle, last],
};

describe('CalendarRegistryBackend', () => {
    let db: Database;
    let backend: CalendarRegistryBackend;
    let now: string;
    const cipher = ColumnCipher.fromBase64Key(Buffer.alloc(32, 7).toString('base64'))!;

    function storedPasswords(): string[] {
        return db.query<{ password: string }, []>('SELECT password FROM calendar_servers ORDER BY scope, position').all().map(row => row.password);
    }

    beforeEach(() => {
        db = createTestDatabase();
        now = CREATED;
        backend = new CalendarRegistryBackend(db, cipher, () => new Date(now));
    });

    afterEach(() => {
        db.close();
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    test('leaves a password that an older build stored in a URL out of every read, and out of the row at the next edit (#262)', async () => {
        await backend.addServer('alice', { ...other, serverUrl: 'https://bob:marker-secret@other.example.com/', calendars: [middle, { ...last, calendarPath: 'https://bob:marker-secret@other.example.com/cal' }] });
        const clean = { ...other, calendars: [middle, { ...last, calendarPath: 'https://other.example.com/cal' }] };
        const stored = () => db.query('SELECT server_url, calendar_path FROM calendar_servers JOIN calendar_entries USING (scope) ORDER BY calendar_path DESC LIMIT 1').get();

        expect(await backend.getAllCalendars('alice')).toEqual([clean]);
        expect(stored()).toEqual({ server_url: 'https://bob:marker-secret@other.example.com/', calendar_path: 'https://bob:marker-secret@other.example.com/cal' });

        expect(await backend.removeCalendar('alice', other.serverId, middle.calendarPath)).toBe(true);
        expect(stored()).toEqual({ server_url: 'https://other.example.com/', calendar_path: 'https://other.example.com/cal' });
    });

    test('registers a server and its ordered calendars', async () => {
        await backend.addServer('alice', other);
        expect(await backend.getUserRecord('alice')).toStrictEqual({
            scope: { kind: 'personal', userId: 'alice' }, servers: [other], createdAt: CREATED, updatedAt: CREATED,
        });
        expect(db.query('SELECT * FROM calendar_servers').all()).toStrictEqual([{
            scope:       'alice',
            position:    0,
            server_id:   other.serverId,
            description: other.description,
            server_url:  other.serverUrl,
            username:    other.username,
            password:    expect.stringMatching(/^enc:v1:/u),
        }]);
        expect(storedPasswords().map(stored => cipher.decrypt(stored, { table: 'calendar_servers', column: 'password', row: ['alice', other.serverId] }))).toEqual([other.password]);
        expect(db.query('SELECT * FROM calendar_entries ORDER BY position').all()).toStrictEqual([
            { scope: 'alice', server_position: 0, position: 0, calendar_path: middle.calendarPath, label: middle.label },
            { scope: 'alice', server_position: 0, position: 1, calendar_path: last.calendarPath, label: last.label },
        ]);
        expect(await backend.getAllCalendars('alice')).toStrictEqual([other]);
    });

    test('encrypts a password again with a new nonce on each edit of its scope, whatever it begins with', async () => {
        const prefixed = { ...server, password: 'enc:v1:my-password' };
        await backend.addServer('alice', prefixed);
        const before = storedPasswords();
        await backend.addServer('alice', other);
        await backend.addSharedServer(prefixed);

        expect(await backend.getAllCalendars('alice')).toStrictEqual([prefixed, other, prefixed]);
        const after = storedPasswords();
        expect(new Set([...before, ...after]).size).toBe(4);
        expect(after.filter(stored => stored.includes('password'))).toEqual([]);
    });

    test('a password that does not decrypt fails reads and edits of its scope, and no edit changes a row', async () => {
        await backend.addServer('alice', server);
        await backend.addServer('alice', other);
        await backend.addServer('bob', other);
        const dump = () => db.query('SELECT * FROM calendar_servers').all();
        db.run("UPDATE calendar_servers SET password = 'enc:v1:damaged' WHERE scope = 'alice' AND position = 0");
        const before = dump();

        await expect(backend.getUserRecord('alice')).rejects.toEqual(new ColumnDecryptionError({ table: 'calendar_servers', column: 'password', row: ['alice', server.serverId] }));
        await expect(backend.addServer('alice', other)).rejects.toBeInstanceOf(ColumnDecryptionError);
        await expect(backend.removeServer('alice', server.serverId)).rejects.toBeInstanceOf(ColumnDecryptionError);
        await expect(backend.removeCalendar('alice', other.serverId, middle.calendarPath)).rejects.toBeInstanceOf(ColumnDecryptionError);
        expect(dump()).toStrictEqual(before);
        expect(await backend.getAllCalendars('bob')).toStrictEqual([other]);
    });

    test('uses the system clock by default', async () => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date(CREATED));
        await new CalendarRegistryBackend(db, cipher).addServer('alice', server);
        expect(db.query('SELECT created_at, updated_at FROM calendar_registrations').get()).toStrictEqual({
            created_at: CREATED, updated_at: CREATED,
        });
    });

    test('appends duplicate server IDs as separate ordered entries and retains creation time', async () => {
        const duplicate = { ...other, serverId: server.serverId };
        await backend.addServer('alice', server);
        now = UPDATED;
        await backend.addServer('alice', duplicate);
        expect(await backend.getUserRecord('alice')).toStrictEqual({
            scope: { kind: 'personal', userId: 'alice' }, servers: [server, duplicate], createdAt: CREATED, updatedAt: UPDATED,
        });
    });

    test('removes a middle calendar and rewrites dense positions without changing other servers', async () => {
        await backend.addServer('alice', other);
        await backend.addServer('alice', { ...server, calendars: [first, middle, last] });
        now = UPDATED;

        expect(await backend.removeCalendar('alice', server.serverId, middle.calendarPath)).toBe(true);
        expect(await backend.getUserRecord('alice')).toStrictEqual({
            scope:     { kind: 'personal', userId: 'alice' },
            servers:   [other, { ...server, calendars: [first, last] }],
            createdAt: CREATED,
            updatedAt: UPDATED,
        });
        expect(db.query(`
            SELECT position, calendar_path FROM calendar_entries
            WHERE server_position = 1 ORDER BY position
        `).all()).toStrictEqual([
            { position: 0, calendar_path: first.calendarPath },
            { position: 1, calendar_path: last.calendarPath },
        ]);
    });

    test('removes the server on last calendar removal, including all entries sharing its ID as before', async () => {
        await backend.addServer('alice', server);
        await backend.addServer('alice', other);
        await backend.addServer('alice', { ...other, serverId: server.serverId });
        now = UPDATED;
        expect(await backend.removeCalendar('alice', server.serverId, first.calendarPath)).toBe(true);
        expect(await backend.getUserRecord('alice')).toStrictEqual({
            scope: { kind: 'personal', userId: 'alice' }, servers: [other], createdAt: CREATED, updatedAt: UPDATED,
        });
    });

    test('removes a middle server and reassigns the following server and calendar positions', async () => {
        const third = { ...server, serverId: createCalendarServerId('550e8400-e29b-41d4-a716-446655440003') };
        await backend.addServer('alice', server);
        await backend.addServer('alice', other);
        await backend.addServer('alice', third);
        expect(await backend.removeServer('alice', other.serverId)).toBe(true);

        expect(await backend.getAllCalendars('alice')).toStrictEqual([server, third]);
        expect(db.query('SELECT position, server_id FROM calendar_servers ORDER BY position').all()).toStrictEqual([
            { position: 0, server_id: server.serverId }, { position: 1, server_id: third.serverId },
        ]);
    });

    test('removes all matching server IDs and keeps the empty registration and its creation time', async () => {
        await backend.addServer('alice', server);
        await backend.addServer('alice', { ...other, serverId: server.serverId });
        now = UPDATED;
        expect(await backend.removeServer('alice', server.serverId)).toBe(true);
        expect(await backend.getUserRecord('alice')).toStrictEqual({
            scope: { kind: 'personal', userId: 'alice' }, servers: [], createdAt: CREATED, updatedAt: UPDATED,
        });
        expect(db.query('SELECT * FROM calendar_entries').all()).toStrictEqual([]);
    });

    test('handles missing registrations and empty listings', async () => {
        expect(await backend.getUserRecord('alice')).toBeNull();
        expect(await backend.getSharedRecord()).toBeNull();
        expect(await backend.getAllCalendars('alice')).toStrictEqual([]);
        expect(await backend.listAllServers()).toStrictEqual([]);
        expect(await backend.removeServer('alice', server.serverId)).toBe(false);
        expect(await backend.removeCalendar('alice', server.serverId, first.calendarPath)).toBe(false);
        expect(await backend.getUserRecord('alice')).toBeNull();
    });

    test('an unmatched server or calendar never changes a registration', async () => {
        await backend.addServer('alice', server);
        now = UPDATED;
        expect(await backend.removeServer('alice', other.serverId)).toBe(false);
        expect(await backend.removeCalendar('alice', other.serverId, first.calendarPath)).toBe(false);
        expect(await backend.removeCalendar('alice', server.serverId, middle.calendarPath)).toBe(false);
        expect(await backend.getUserRecord('alice')).toStrictEqual({
            scope: { kind: 'personal', userId: 'alice' }, servers: [server], createdAt: CREATED, updatedAt: CREATED,
        });
    });

    test('combines the personal servers of a user, or of every user in ascending order, with the shared ones', async () => {
        const third = { ...server, serverId: createCalendarServerId('550e8400-e29b-41d4-a716-446655440003') };
        await backend.addSharedServer(other);
        expect(await backend.getAllCalendars('alice')).toStrictEqual([other]);
        expect(await backend.listAllServers()).toStrictEqual([other]);
        // 'SHARED' sorts between these two.
        await backend.addServer('alice', third);
        await backend.addServer('123', server);
        expect(await backend.getAllCalendars('alice')).toStrictEqual([third, other]);
        expect(await backend.listAllServers()).toStrictEqual([server, third, other]);
    });

    test('a listing of every server skips an invalid registration and fails on a password that does not decrypt', async () => {
        const warn = spyOn(logger, 'warn');
        await backend.addServer('alice', server);
        await backend.addSharedServer(other);
        db.run("UPDATE calendar_servers SET server_url = 'not a URL' WHERE scope = 'alice'");
        expect(await backend.listAllServers()).toStrictEqual([other]);
        expect(warn).toHaveBeenCalledWith(expect.objectContaining({ scope: 'alice' }), 'CalendarRegistryBackend.getRecord: stored row failed validation');

        db.run("UPDATE calendar_servers SET password = 'enc:v1:damaged' WHERE scope = 'SHARED'");
        await expect(backend.listAllServers()).rejects.toBeInstanceOf(ColumnDecryptionError);
    });

    test('shared edits leave personal registrations alone', async () => {
        await backend.addSharedServer(other);
        await backend.addSharedServer(server);
        await backend.addServer('alice', other);
        now = UPDATED;
        expect(await backend.removeSharedCalendar(other.serverId, middle.calendarPath)).toBe(true);
        expect(await backend.getSharedRecord()).toStrictEqual({
            scope: { kind: 'shared' }, servers: [{ ...other, calendars: [last] }, server], createdAt: CREATED, updatedAt: UPDATED,
        });
        expect(await backend.removeSharedServer(server.serverId)).toBe(true);
        expect(await backend.removeSharedCalendar(other.serverId, last.calendarPath)).toBe(true);
        expect(await backend.getSharedRecord()).toStrictEqual({
            scope: { kind: 'shared' }, servers: [], createdAt: CREATED, updatedAt: UPDATED,
        });
        expect(await backend.getAllCalendars('alice')).toStrictEqual([other]);
    });

    test('rejects SHARED and empty IDs for personal reads and writes', async () => {
        const message = 'Invariant violated in CalendarRegistryBackend.personalScope: Personal user ID SHARED collides with the shared registry key';
        const expected = new InvariantViolationError('CalendarRegistryBackend.personalScope', 'Personal user ID SHARED collides with the shared registry key');
        await expect(backend.getUserRecord('SHARED')).rejects.toBeInstanceOf(InvariantViolationError);
        await expect(backend.getAllCalendars('SHARED')).rejects.toThrow(message);
        await expect(backend.addServer('SHARED', server)).rejects.toEqual(expected);
        await expect(backend.removeServer('SHARED', server.serverId)).rejects.toEqual(expected);
        await expect(backend.removeCalendar('SHARED', server.serverId, first.calendarPath)).rejects.toEqual(expected);
        await expect(backend.getUserRecord('')).rejects.toBeInstanceOf(ZodError);
        expect(await backend.getSharedRecord()).toBeNull();
    });

    test.each(['SHARED2', 'SHAREDx', 'shared'])('accepts the personal ID %s, which only resembles the shared key', async (userId) => {
        await backend.addServer(userId, server);
        expect(await backend.getUserRecord(userId)).toStrictEqual({
            scope: { kind: 'personal', userId }, servers: [server], createdAt: CREATED, updatedAt: CREATED,
        });
        expect(await backend.getSharedRecord()).toBeNull();
    });

    test('rejects a malformed stored record with a warning', async () => {
        const warn = spyOn(logger, 'warn');
        await backend.addServer('alice', server);
        db.run("UPDATE calendar_servers SET server_url = 'not a URL' WHERE scope = 'alice'");
        expect(await backend.getUserRecord('alice')).toBeNull();
        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({ scope: 'alice', issues: [expect.objectContaining({ path: ['servers', 0, 'serverUrl'] })] }),
            'CalendarRegistryBackend.getRecord: stored row failed validation'
        );
    });

    test('a stored server with no calendar entries is reported as having an empty calendar list', async () => {
        const warn = spyOn(logger, 'warn');
        await backend.addServer('alice', server);
        db.run("DELETE FROM calendar_entries WHERE scope = 'alice'");
        expect(await backend.getUserRecord('alice')).toBeNull();
        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({ scope: 'alice', issues: [expect.objectContaining({ code: 'too_small', path: ['servers', 0, 'calendars'] })] }),
            'CalendarRegistryBackend.getRecord: stored row failed validation'
        );
    });

    test('rejects an invalid incoming server without poisoning existing calendars', async () => {
        await backend.addServer('alice', server);
        now = UPDATED;
        const invalid = { ...other, calendars: [{ calendarPath: '/invalid', label: '' }] };
        await expect(backend.addServer('alice', invalid)).rejects.toBeInstanceOf(ValidationError);
        await expect(backend.addSharedServer(invalid)).rejects.toThrow(/label/);
        expect(await backend.getAllCalendars('alice')).toStrictEqual([server]);
        expect(await backend.getSharedRecord()).toBeNull();
        expect(db.query('SELECT updated_at FROM calendar_registrations').get()).toStrictEqual({ updated_at: CREATED });
    });

    test('adding a server never replaces an unreadable registration', async () => {
        const warn = spyOn(logger, 'warn');
        await backend.addServer('alice', server);
        db.run("UPDATE calendar_entries SET label = '' WHERE scope = 'alice'");
        now = UPDATED;
        await expect(backend.addServer('alice', other)).rejects.toThrow(/label/);
        expect(db.query('SELECT server_id FROM calendar_servers').all()).toStrictEqual([{ server_id: server.serverId }]);
        expect(db.query('SELECT label FROM calendar_entries').all()).toStrictEqual([{ label: '' }]);
        expect(db.query('SELECT updated_at FROM calendar_registrations').get()).toStrictEqual({ updated_at: CREATED });
        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({ scope: 'alice', issues: [expect.objectContaining({ path: ['servers', 0, 'calendars', 0, 'label'] })] }),
            'CalendarRegistryBackend.getRecord: stored row failed validation'
        );
    });

    test('rolls back registration timestamps and every child when an entry insert fails mid-edit', async () => {
        await backend.addServer('alice', server);
        now = UPDATED;
        db.run(`
            CREATE TRIGGER reject_calendar BEFORE INSERT ON calendar_entries
            WHEN new.label = 'Last' BEGIN SELECT RAISE(ABORT, 'entry rejected'); END;
        `);

        await expect(backend.addServer('alice', other)).rejects.toBeInstanceOf(SQLiteError);
        expect(await backend.getUserRecord('alice')).toStrictEqual({
            scope: { kind: 'personal', userId: 'alice' }, servers: [server], createdAt: CREATED, updatedAt: CREATED,
        });
    });
});
