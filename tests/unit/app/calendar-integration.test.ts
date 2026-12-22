import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { MessageFlags, type ChatInputCommandInteraction } from 'discord.js';
import { createTestDatabase } from '../../helpers/sqlite-test-db';
import { mockLogger } from '../../setup';
import { createCalendarIntegration } from '@/app/calendar-integration';
import { TransactionRollbackFailedError } from '@/errors';
import { CalDAVClient, CalendarRegistryBackend, createCalendarServerId } from '@/integrations/caldav';
import { CalendarCommandHandler } from '@/integrations/discord';
import type { ServiceHealthRegistry } from '@/services';

const KEY = Buffer.alloc(32, 7).toString('base64');
const ADMIN = 'admin-1';

describe('createCalendarIntegration', () => {
    let db: Database;
    let sendEvent: ReturnType<typeof mock>;
    let healthRegistry: ServiceHealthRegistry;

    beforeEach(() => {
        db = createTestDatabase();
        sendEvent = mock(() => undefined);
        healthRegistry = { sendEvent } as unknown as ServiceHealthRegistry;
        mockLogger.error.mockClear();
    });

    afterEach(() => {
        db.close();
    });

    test('with a usable key, builds the service and the command handler on one client and one registry', async () => {
        const { calendarService, calendarHandler } = createCalendarIntegration(db, KEY, healthRegistry, ADMIN);

        expect(calendarService?.client).toBeInstanceOf(CalDAVClient);
        expect(calendarService?.registry).toBeInstanceOf(CalendarRegistryBackend);
        expect(calendarHandler).toBeInstanceOf(CalendarCommandHandler);
        expect(calendarHandler).toMatchObject({ caldavClient: calendarService?.client, registry: calendarService?.registry, adminDiscordUserId: ADMIN });
        expect(await calendarService?.registry.listRegisteredUserIds()).toEqual([]);
        expect(sendEvent.mock.calls).toEqual([['caldav', { type: 'CONFIGURE' }], ['caldav', { type: 'CONNECT_SUCCESS' }]]);
        expect(mockLogger.error).not.toHaveBeenCalled();
    });

    test('without a usable key, logs one line, has no service and answers /calendar with the reason', async () => {
        const { calendarService, calendarHandler } = createCalendarIntegration(db, undefined, healthRegistry, ADMIN);
        const reply = mock(async () => undefined);
        await calendarHandler.handle({ reply } as unknown as ChatInputCommandInteraction);

        expect(calendarService).toBeUndefined();
        expect(reply.mock.calls as unknown[][]).toEqual([[{ content: 'Calendars are off: DATABASE_ENCRYPTION_KEY is not set.', flags: MessageFlags.Ephemeral }]]);
        expect(mockLogger.error.mock.calls).toEqual([[{
            msg: 'Calendars are off: DATABASE_ENCRYPTION_KEY is not set. See "The database encryption key" in docs/storage-operations.md',
        }]]);
        expect(sendEvent).not.toHaveBeenCalled();
    });

    test('reports a calendar server that keeps failing to the health registry', async () => {
        const { calendarService } = createCalendarIntegration(db, KEY, healthRegistry, ADMIN);
        // Not a URL, so connecting fails without any network access.
        const server = { serverId: createCalendarServerId('550e8400-e29b-41d4-a716-446655440001'), description: 'Home', serverUrl: 'not-a-url', username: 'alice', password: 'dummy', calendars: [] };
        sendEvent.mockClear();

        // The client reports the third failure in a row.
        await calendarService?.client.getEvents([server, server, server], new Date(0), new Date(1));

        expect(sendEvent.mock.calls).toEqual([['caldav', { type: 'CONNECTION_LOST', error: 'Failed to connect to CalDAV server: not-a-url' }]]);
    });

    test('a database error turns calendars off with a fixed reason and does not escape', async () => {
        const failure = Object.assign(new RangeError('database is locked'), { code: 'SQLITE_BUSY' });
        const run = db.run.bind(db);
        spyOn(db, 'run').mockImplementation((sql: string) => {
            if(sql === 'BEGIN IMMEDIATE') {
                throw failure;
            }
            return run(sql);
        });

        const { calendarService, calendarHandler } = createCalendarIntegration(db, KEY, healthRegistry, ADMIN);
        const reply = mock(async () => undefined);
        await calendarHandler.handle({ reply } as unknown as ChatInputCommandInteraction);

        expect(calendarService).toBeUndefined();
        expect(reply.mock.calls as unknown[][]).toEqual([[{
            content: 'Calendars are off: a database error stopped the check of the stored calendar passwords.',
            flags:   MessageFlags.Ephemeral,
        }]]);
        expect(mockLogger.error.mock.calls).toEqual([[{
            error: { code: 'SQLITE_BUSY', message: 'RangeError: database is locked' },
            msg:   'Calendars are off: a database error stopped the check of the stored calendar passwords. See "The database encryption key" in docs/storage-operations.md',
        }]]);
        expect(sendEvent).not.toHaveBeenCalled();
    });

    test('a transaction that could not be rolled back stops the start, because every store shares the connection', () => {
        db.run('DROP TABLE calendar_entries');
        db.run('DROP TABLE calendar_servers');
        const run = db.run.bind(db);
        const spy = spyOn(db, 'run').mockImplementation((sql: string) => {
            if(sql === 'ROLLBACK') {
                throw new RangeError('rollback failed');
            }
            return run(sql);
        });

        try {
            expect(() => createCalendarIntegration(db, KEY, healthRegistry, ADMIN)).toThrow(TransactionRollbackFailedError);
            expect(mockLogger.error).not.toHaveBeenCalled();
            expect(sendEvent).not.toHaveBeenCalled();
        } finally {
            spy.mockRestore();
        }
    });
});
