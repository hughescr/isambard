import { describe, test, expect, afterEach, beforeEach, mock } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { createCaldavMCPServer as createServer } from '../../../src/agent/caldav-mcp-server';
import { createContextBuilder } from '../../../src/agent/context-builder';
import { createUserId, type UserResolveResult } from '../../../src/agent/types';
import { createLocalDate, createLocalDateTime, type CalDAVClient, type CalendarRegistryBackend, type CalendarEvent, type CalendarEventsResult } from '../../../src/integrations/caldav';
import type { CalendarServerEntry } from '../../../src/integrations/caldav/calendar-registry/types';
import { CalDAVClient as RealCalDAVClient, type CalDAVClientDependencies } from '../../../src/integrations/caldav/client';
import { ServiceHealthRegistryImpl } from '../../../src/services/health-registry';
import type { MemoryToolBackend } from '../../../src/storage';
import { mockLogger, textContent } from '../../setup';

interface RegisteredTool {
    handler:     (...args: unknown[]) => Promise<CallToolResult>
    description: string
    inputSchema: { shape: z.ZodRawShape }
    annotations: Record<string, boolean>
}
interface RegisteredToolInstance { _registeredTools: Record<string, RegisteredTool>, server: { _serverInfo: { version: string } } }

// Existing tool tests use a distinct resolved test ID unless they explicitly exercise resolution.
const defaultResolveUser: Parameters<typeof createServer>[0]['resolveUser'] = async name => ({
    status: 'resolved',
    user:   { userId: createUserId(`id:${name}`), username: name, displayName: name, nickname: null },
});
function createServerWithStubResolver(options: Omit<Parameters<typeof createServer>[0], 'resolveUser'> & { resolveUser?: Parameters<typeof createServer>[0]['resolveUser'] }): ReturnType<typeof createServer> {
    return createServer({ ...options, resolveUser: options.resolveUser ?? defaultResolveUser });
}

// Helpers to build test data

const mockServerEntry = (overrides: Partial<CalendarServerEntry> = {}): CalendarServerEntry => ({
    serverId:    '00000000-0000-0000-0000-000000000001' as CalendarServerEntry['serverId'],
    description: 'Personal iCloud',
    serverUrl:   'https://caldav.icloud.com',
    username:    'test@icloud.com',
    password:    'super-secret',
    calendars:   [{ calendarPath: '/home/calendars/home/', label: 'Home' }],
    ...overrides,
});

const mockEvent = (overrides: Partial<CalendarEvent> & { end?: Date, timezone?: string } = {}): CalendarEvent => {
    const { end, timezone, ...fields } = overrides;
    return {
        uid:           'event-uid-1',
        summary:       'Team standup',
        calendarLabel: 'Home',
        time:          { kind: 'timed', start: new Date('2026-03-18T09:00:00.000Z'), end: end ?? new Date('2026-03-18T09:30:00.000Z'), timezone },
        ...fields,
    };
};

describe('createCaldavMCPServer', () => {
    let mockClient:   CalDAVClient;
    let mockRegistry: CalendarRegistryBackend;

    beforeEach(() => {
        mockClient = {
            getEvents:         mock(async (): Promise<CalendarEventsResult> => ({ events: [mockEvent()], failed: [], unavailable: [] })),
            getContextEvents:  mock(async (): Promise<CalendarEventsResult> => ({ events: [mockEvent()], failed: [], unavailable: [] })),
            discoverCalendars: mock(async () => []),
            invalidateCache:   mock(() => undefined),
        } as unknown as CalDAVClient;

        mockRegistry = {
            getAllCalendars:      mock(async (): Promise<CalendarServerEntry[]> => [mockServerEntry()]),
            getUserRecord:        mock(async () => null),
            getSharedRecord:      mock(async () => null),
            addServer:            mock(async () => undefined),
            removeServer:         mock(async () => false),
            removeCalendar:       mock(async () => false),
            addSharedServer:      mock(async () => undefined),
            removeSharedServer:   mock(async () => false),
            removeSharedCalendar: mock(async () => false),
        } as unknown as CalendarRegistryBackend;
    });

    afterEach(() => {
        mockLogger.warn.mockClear();
    });

    // Helper to get tool handler from server instance
    const getToolHandler = (server: ReturnType<typeof createServerWithStubResolver>, toolName: string): ((args: Record<string, unknown>) => Promise<CallToolResult>) => {
        const registered = (server.instance as unknown as RegisteredToolInstance)._registeredTools[toolName];
        // The SDK parses tool inputs before invoking a handler, including Zod defaults.
        return async args => registered.handler(z.object(registered.inputSchema.shape).parse(args));
    };

    describe('createCaldavMCPServer function', () => {
        test('should create MCP server with correct properties', () => {
            const server = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });

            expect(server.name).toBe('caldav');
            expect(server.type).toBe('sdk');
            expect((server.instance as unknown as RegisteredToolInstance).server._serverInfo.version).toBe('2.0.0');
        });

        test.each([
            ['getCalendarEvents', 'Get calendar events for a user in a specific date range, including shared calendars. Each event.time is all_day (dates, exclusive end), floating (zone-less local times), or timed (ISO instants and source timezone).'],
            ['getUpcomingEvents', 'Get upcoming calendar events over the next N days (default 7). Each event.time is all_day (dates, exclusive end), floating (zone-less local times), or timed (ISO instants and source timezone).'],
            ['listUserCalendars', 'List all calendar labels configured for a user. Shows calendar names grouped by server, without exposing URLs or credentials.'],
        ])('should have %s tool with correct description', (toolName, expectedDescription) => {
            const server = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const registeredTool = (server.instance as unknown as RegisteredToolInstance)._registeredTools[toolName];

            expect(registeredTool.description).toBe(expectedDescription);
        });

        test.each([
            ['getCalendarEvents', ['user', 'startDate', 'endDate']],
            ['getUpcomingEvents', ['user', 'days']],
            ['listUserCalendars', ['user']],
        ])('should have %s tool with correct input schema fields', (toolName, expectedFields) => {
            const server = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const registeredTool = (server.instance as unknown as RegisteredToolInstance)._registeredTools[toolName];

            for(const field of expectedFields) {
                expect(registeredTool.inputSchema.shape[field]).toBeDefined();
            }
        });

        test.each([
            ['getCalendarEvents'],
            ['getUpcomingEvents'],
            ['listUserCalendars'],
        ])('should have %s tool with readOnlyHint and idempotentHint annotations', (toolName) => {
            const server = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const registeredTool = (server.instance as unknown as RegisteredToolInstance)._registeredTools[toolName];

            expect(registeredTool.annotations.readOnlyHint).toBe(true);
            expect(registeredTool.annotations.idempotentHint).toBe(true);
        });

        test('accepts one-character user lookups but rejects empty names for every calendar tool', () => {
            const tools = (createServerWithStubResolver({ client: mockClient, registry: mockRegistry }).instance as unknown as RegisteredToolInstance)._registeredTools;

            for(const toolName of ['getCalendarEvents', 'getUpcomingEvents', 'listUserCalendars']) {
                const tool = tools[toolName];
                const user = tool.inputSchema.shape.user as z.ZodString;
                expect(user.safeParse('a').success).toBe(true);
                expect(user.safeParse('').success).toBe(false);
            }
        });

        test('accepts a one-day lookahead but rejects zero and negative days', () => {
            const tools = (createServerWithStubResolver({ client: mockClient, registry: mockRegistry }).instance as unknown as RegisteredToolInstance)._registeredTools;
            const days  = tools.getUpcomingEvents.inputSchema.shape.days as z.ZodOptional<z.ZodNumber>;

            expect(days.safeParse(1).success).toBe(true);
            expect(days.safeParse(0).success).toBe(false);
            expect(days.safeParse(-1).success).toBe(false);
        });
    });

    test.each(['getCalendarEvents', 'getUpcomingEvents'])('%s serializes each time variant without a false instant', async (toolName) => {
        (mockClient.getEvents as ReturnType<typeof mock>).mockResolvedValueOnce({ events: [
            mockEvent({ uid: 'date', time: { kind: 'all_day', start: createLocalDate('2026-03-01'), endExclusive: createLocalDate('2026-03-02') } }),
            mockEvent({ uid: 'floating', time: { kind: 'floating', start: createLocalDateTime('2026-03-01T09:00:00'), end: createLocalDateTime('2026-03-01T10:00:00') } }),
            mockEvent({ uid: 'timed', time: { kind: 'timed', start: new Date('2026-03-01T09:00:00Z'), end: new Date('2026-03-01T10:00:00Z'), timezone: 'Etc/UTC' } }),
        ], failed: [], unavailable: [] });
        const server = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
        const handler = getToolHandler(server, toolName);
        const result = await handler({ user: 'user-123', startDate: '2026-03-01', endDate: '2026-03-02' });
        const parsed = JSON.parse(textContent(result.content[0])) as { events: { uid: string, time: Record<string, unknown> }[] };
        expect(parsed.events.map(event => ({ uid: event.uid, time: event.time }))).toEqual([
            { uid: 'date', time: { kind: 'all_day', start: '2026-03-01', endExclusive: '2026-03-02' } },
            { uid: 'floating', time: { kind: 'floating', start: '2026-03-01T09:00:00', end: '2026-03-01T10:00:00' } },
            { uid: 'timed', time: { kind: 'timed', start: '2026-03-01T09:00:00.000Z', end: '2026-03-01T10:00:00.000Z', timezone: 'Etc/UTC' } },
        ]);
        expect(parsed.events[0]).not.toHaveProperty('start');
    });

    test.each(['getCalendarEvents', 'getUpcomingEvents'])('%s names the calendars it could not read and marks the result incomplete', async (toolName) => {
        const unavailable = [
            { server: 'Apple', calendar: 'Home', reason: 'CalDAV operation timed out after 15000ms: connect' },
            { server: 'Apple', calendar: 'Work', reason: 'the server does not list this calendar at its registered path' },
        ];
        (mockClient.getEvents as ReturnType<typeof mock>).mockResolvedValueOnce({ events: [], failed: [], unavailable });
        const handler = getToolHandler(createServerWithStubResolver({ client: mockClient, registry: mockRegistry }), toolName);

        const result = await handler({ user: 'user-123', startDate: '2026-03-01', endDate: '2026-03-02' });
        const parsed = JSON.parse(textContent(result.content[0])) as Record<string, unknown>;

        expect(parsed.count).toBe(0);
        expect(parsed.unavailableCalendars).toEqual(unavailable);
        expect(parsed.warning).toBe('Incomplete result: 2 calendars could not be read (see unavailableCalendars), so their events are missing. Do not report this as the user\'s full schedule.');
    });

    test.each(['getCalendarEvents', 'getUpcomingEvents'])('%s uses the singular for one unreadable calendar', async (toolName) => {
        const unavailable = [{ server: 'Apple', calendar: 'Home', reason: 'socket hang up' }];
        (mockClient.getEvents as ReturnType<typeof mock>).mockResolvedValueOnce({ events: [mockEvent()], failed: [], unavailable });
        const handler = getToolHandler(createServerWithStubResolver({ client: mockClient, registry: mockRegistry }), toolName);

        const result = await handler({ user: 'user-123', startDate: '2026-03-01', endDate: '2026-03-02' });
        const parsed = JSON.parse(textContent(result.content[0])) as Record<string, unknown>;

        expect(parsed.count).toBe(1);
        expect(parsed.unavailableCalendars).toEqual(unavailable);
        expect(parsed.warning).toBe('Incomplete result: 1 calendar could not be read (see unavailableCalendars), so its events are missing. Do not report this as the user\'s full schedule.');
    });

    test.each(['getCalendarEvents', 'getUpcomingEvents'])('%s adds no incompleteness fields when every calendar was read', async (toolName) => {
        (mockClient.getEvents as ReturnType<typeof mock>).mockResolvedValueOnce({ events: [], failed: [], unavailable: [] });
        const handler = getToolHandler(createServerWithStubResolver({ client: mockClient, registry: mockRegistry }), toolName);

        const result = await handler({ user: 'user-123', startDate: '2026-03-01', endDate: '2026-03-02' });
        const parsed = JSON.parse(textContent(result.content[0])) as Record<string, unknown>;

        expect(parsed).not.toHaveProperty('unavailableCalendars');
        expect(parsed).not.toHaveProperty('warning');
    });

    describe('getCalendarEvents tool', () => {
        test('should return events for a user with calendars', async () => {
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'getCalendarEvents');

            const result = await handler({ user: 'user-123', startDate: '2026-03-18', endDate: '2026-03-25' });

            expect(result.isError).toBeUndefined();
            const text   = textContent(result.content[0]);
            const parsed = JSON.parse(text) as { events: unknown[], count: number, failedCount?: number, failedEvents?: string[] };
            expect(parsed.events).toHaveLength(1);
            expect(parsed.count).toBe(1);
            expect(parsed.failedCount).toBeUndefined();
            expect(parsed.failedEvents).toBeUndefined();
        });

        test('should pass servers and parsed dates to client.getEvents', async () => {
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'getCalendarEvents');

            await handler({ user: 'user-123', startDate: '2026-03-18', endDate: '2026-03-25' });

            expect(mockRegistry.getAllCalendars).toHaveBeenCalledWith('id:user-123');
            expect(mockClient.getEvents).toHaveBeenCalledWith(
                [mockServerEntry()],
                new Date('2026-03-18'),
                new Date('2026-03-25')
            );
        });

        test('should include failedCount and failedEvents when expansion failures occur', async () => {
            (mockClient.getEvents as ReturnType<typeof mock>).mockImplementation(async (): Promise<CalendarEventsResult> => ({
                events:      [mockEvent()],
                failed:      [{ uid: 'bad-event', reason: 'Malformed RRULE' }],
                unavailable: [],
            }));
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'getCalendarEvents');

            const result = await handler({ user: 'user-123', startDate: '2026-03-18', endDate: '2026-03-25' });

            expect(result.isError).toBeUndefined();
            const text   = textContent(result.content[0]);
            const parsed = JSON.parse(text) as { events: unknown[], count: number, failedCount: number, failedEvents: string[] };
            expect(parsed.events).toHaveLength(1);
            expect(parsed.count).toBe(1);
            expect(parsed.failedCount).toBe(1);
            expect(parsed.failedEvents).toEqual(['bad-event']);
        });

        test('an unreadable event and one without a UID show no token of their object', async () => {
            mockClient.getEvents = mock(async (): Promise<CalendarEventsResult> => ({ events: [mockEvent({ uid: 'object-1', objectId: 'object-1' })], failed: [{ uid: 'object-2', calendarLabel: 'Work', reason: 'bad' }], unavailable: [] }));
            const handler = getToolHandler(createServerWithStubResolver({ client: mockClient, registry: mockRegistry }), 'getCalendarEvents');

            const result = await handler({ user: 'user-123', startDate: '2026-03-18', endDate: '2026-03-25' });
            const text = textContent(result.content[0]);

            expect(text).not.toContain('object-');
            const parsed = JSON.parse(text) as { failedEvents: string[] };
            expect(parsed.failedEvents).toEqual(['an unreadable event on the calendar "Work"']);
        });

        test('an event names its occurrence but not the object it was read from', async () => {
            mockClient.getEvents = mock(async (): Promise<CalendarEventsResult> => ({ events: [mockEvent({ recurrenceId: '2026-03-18T09:00:00.000Z', objectId: 'object-1' })], failed: [], unavailable: [] }));
            const handler = getToolHandler(createServerWithStubResolver({ client: mockClient, registry: mockRegistry }), 'getCalendarEvents');

            const result = await handler({ user: 'user-123', startDate: '2026-03-18', endDate: '2026-03-25' });

            const text   = textContent(result.content[0]);
            const parsed = JSON.parse(text) as { events: Record<string, unknown>[] };
            expect(parsed.events[0]?.recurrenceId).toBe('2026-03-18T09:00:00.000Z');
            expect(parsed.events[0]?.uid).toBe(mockEvent().uid);
            expect(parsed.events[0]).not.toHaveProperty('objectId');
        });

        test('should serialize event dates to ISO strings', async () => {
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'getCalendarEvents');

            const result = await handler({ user: 'user-123', startDate: '2026-03-18', endDate: '2026-03-25' });

            const text   = textContent(result.content[0]);
            const parsed = JSON.parse(text) as { events: { time: { kind: string, start: string, end: string } }[] };
            expect(parsed.events[0].time).toMatchObject({ kind: 'timed', start: '2026-03-18T09:00:00.000Z', end: '2026-03-18T09:30:00.000Z' });
            expect(parsed.events[0]).not.toHaveProperty('start');
        });

        test('preserves event identity and calendar metadata while serializing dates', async () => {
            (mockClient.getEvents as ReturnType<typeof mock>).mockResolvedValueOnce({
                events:      [mockEvent({ uid: 'uid-preserved', summary: 'Calendar identity', calendarLabel: 'Shared', location: 'Room 4', timezone: 'America/Los_Angeles' })],
                failed:      [],
                unavailable: [],
            });
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'getCalendarEvents');

            const result = await handler({ user: 'user-123', startDate: '2026-03-18', endDate: '2026-03-25' });
            const parsed = JSON.parse(textContent(result.content[0])) as { events: Record<string, unknown>[] };

            expect(parsed.events[0]).toMatchObject({
                uid:           'uid-preserved',
                summary:       'Calendar identity',
                calendarLabel: 'Shared',
                location:      'Room 4',
                time:          { kind: 'timed', timezone: 'America/Los_Angeles', start: '2026-03-18T09:00:00.000Z', end: '2026-03-18T09:30:00.000Z' },
            });
        });

        test('rebuilds each time range from its known fields so stray properties never reach the model', async () => {
            const stray = { internal: 'secret' };
            const dated: unknown[] = [
                { kind: 'all_day', start: '2026-03-18', endExclusive: '2026-03-19', ...stray },
                { kind: 'floating', start: '2026-03-18T09:00:00', end: '2026-03-18T10:00:00', ...stray },
                { kind: 'timed', start: new Date('2026-03-18T09:00:00.000Z'), end: new Date('2026-03-18T09:30:00.000Z'), timezone: 'UTC', ...stray },
            ];
            (mockClient.getEvents as ReturnType<typeof mock>).mockResolvedValueOnce({
                events:      dated.map(time => mockEvent({ time: time as CalendarEvent['time'] })),
                failed:      [],
                unavailable: [],
            });
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'getCalendarEvents');

            const result = await handler({ user: 'user-123', startDate: '2026-03-18', endDate: '2026-03-25' });
            const parsed = JSON.parse(textContent(result.content[0])) as { events: { time: Record<string, unknown> }[] };

            expect(parsed.events.map(event => event.time)).toEqual([
                { kind: 'all_day', start: '2026-03-18', endExclusive: '2026-03-19' },
                { kind: 'floating', start: '2026-03-18T09:00:00', end: '2026-03-18T10:00:00' },
                { kind: 'timed', start: '2026-03-18T09:00:00.000Z', end: '2026-03-18T09:30:00.000Z', timezone: 'UTC' },
            ]);
        });

        test('reports an event with an invalid Date as a tool error instead of serializing null timestamps', async () => {
            // CalDAVClient builds `end` via `new Date(String(undefined))` when a VEVENT has no DTEND,
            // so an Invalid Date is a real production value. The explicit toISOString() mapping throws
            // on it (a RangeError the wrapper turns into an error result); plain JSON serialization
            // would instead call Date.prototype.toJSON, which quietly emits `null`.
            (mockClient.getEvents as ReturnType<typeof mock>).mockResolvedValueOnce({
                events:      [mockEvent({ end: new Date('undefined') })],
                failed:      [],
                unavailable: [],
            });
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'getCalendarEvents');

            const result = await handler({ user: 'user-123', startDate: '2026-03-18', endDate: '2026-03-25' });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toContain('Invalid Date');
        });

        test('should return empty events with message when no calendars configured', async () => {
            (mockRegistry.getAllCalendars as ReturnType<typeof mock>).mockImplementation(async () => []);
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'getCalendarEvents');

            const result = await handler({ user: 'user-with-no-calendars', startDate: '2026-03-18', endDate: '2026-03-25' });

            expect(result.isError).toBeUndefined();
            const text   = textContent(result.content[0]);
            const parsed = JSON.parse(text) as { events: unknown[], message: string };
            expect(parsed.events).toHaveLength(0);
            expect(parsed.message).toBe('No calendars configured for this user');
            expect(mockClient.getEvents).not.toHaveBeenCalled();
        });

        test('should handle errors gracefully', async () => {
            (mockClient.getEvents as ReturnType<typeof mock>).mockImplementation(async () => {
                throw new Error('CalDAV connection failed');
            });
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'getCalendarEvents');

            const result = await handler({ user: 'user-123', startDate: '2026-03-18', endDate: '2026-03-25' });

            expect(result.isError).toBe(true);
            const text = textContent(result.content[0]);
            expect(text).toContain('CalDAV connection failed');
        });
    });

    describe('getUpcomingEvents tool', () => {
        test('MCP call applies the seven-day default when days is omitted', async () => {
            const getEvents = mock(async (): Promise<CalendarEventsResult> => ({ events: [mockEvent()], failed: [], unavailable: [] }));
            const client = { getEvents } as unknown as CalDAVClient;
            const registry = { getAllCalendars: mock(async () => [mockServerEntry()]) } as unknown as CalendarRegistryBackend;
            const server = createServerWithStubResolver({ client, registry });
            const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
            const mcpClient = new Client({ name: 'caldav-contract-test', version: '1.0.0' });

            try {
                await Promise.all([server.instance.connect(serverTransport), mcpClient.connect(clientTransport)]);
                const result = CallToolResultSchema.parse(await mcpClient.callTool({ name: 'getUpcomingEvents', arguments: { user: 'user-123' } }));
                const content = result.content[0];

                expect(result.isError).toBeFalsy();
                expect(content.type).toBe('text');
                if(content.type !== 'text') {
                    throw new Error('Expected a text MCP result');
                }
                const parsed = JSON.parse(content.text) as { daysAhead: number, count: number };
                expect(parsed.daysAhead).toBe(7);
                expect(parsed.count).toBe(1);
                expect(getEvents).toHaveBeenCalledTimes(1);
                const [, start, end] = (getEvents as ReturnType<typeof mock>).mock.calls[0] as [unknown, Date, Date];
                expect(end.getTime() - start.getTime()).toBe(7 * 24 * 60 * 60 * 1000);
            } finally {
                await mcpClient.close();
                await server.instance.close();
            }
        });

        test('should return upcoming events with default 7 days', async () => {
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'getUpcomingEvents');

            const result = await handler({ user: 'user-123' });

            expect(result.isError).toBeUndefined();
            const text   = textContent(result.content[0]);
            const parsed = JSON.parse(text) as { events: unknown[], count: number, daysAhead: number, failedCount?: number, failedEvents?: string[] };
            expect(parsed.events).toHaveLength(1);
            expect(parsed.count).toBe(1);
            expect(parsed.daysAhead).toBe(7);
            expect(parsed.failedCount).toBeUndefined();
            expect(parsed.failedEvents).toBeUndefined();
        });

        test('should include failedCount and failedEvents in getUpcomingEvents when expansion failures occur', async () => {
            (mockClient.getEvents as ReturnType<typeof mock>).mockImplementation(async (): Promise<CalendarEventsResult> => ({
                events:      [],
                failed:      [{ uid: 'bad-weekly', reason: 'Unsupported BYDAY' }, { uid: 'bad-monthly', reason: 'Invalid COUNT' }],
                unavailable: [],
            }));
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'getUpcomingEvents');

            const result = await handler({ user: 'user-123' });

            const text   = textContent(result.content[0]);
            const parsed = JSON.parse(text) as { failedCount: number, failedEvents: string[] };
            expect(parsed.failedCount).toBe(2);
            expect(parsed.failedEvents).toEqual(['bad-weekly', 'bad-monthly']);
        });

        test('should accept custom days parameter', async () => {
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'getUpcomingEvents');

            const result = await handler({ user: 'user-123', days: 14 });

            const text   = textContent(result.content[0]);
            const parsed = JSON.parse(text) as { daysAhead: number };
            expect(parsed.daysAhead).toBe(14);
        });

        test('should pass the correct date range to client based on days', async () => {
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'getUpcomingEvents');

            await handler({ user: 'user-123', days: 7 });

            expect(mockClient.getEvents).toHaveBeenCalledTimes(1);
            const [, callStart, callEnd] = (mockClient.getEvents as ReturnType<typeof mock>).mock.calls[0] as [unknown, Date, Date];
            const expectedEnd = new Date(callStart.getTime() + 7 * 24 * 60 * 60 * 1000);
            expect(callEnd.getTime()).toBe(expectedEnd.getTime());
        });

        test('should return empty events when no calendars configured', async () => {
            (mockRegistry.getAllCalendars as ReturnType<typeof mock>).mockImplementation(async () => []);
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'getUpcomingEvents');

            const result = await handler({ user: 'user-with-no-calendars' });

            expect(result.isError).toBeUndefined();
            const text   = textContent(result.content[0]);
            const parsed = JSON.parse(text) as { events: unknown[], message: string };
            expect(parsed.events).toHaveLength(0);
            expect(parsed.message).toBe('No calendars configured for this user');
            expect(mockClient.getEvents).not.toHaveBeenCalled();
        });

        test('should handle errors gracefully', async () => {
            (mockRegistry.getAllCalendars as ReturnType<typeof mock>).mockImplementation(async () => {
                throw new Error('Registry unavailable');
            });
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'getUpcomingEvents');

            const result = await handler({ user: 'user-123' });

            expect(result.isError).toBe(true);
            const text = textContent(result.content[0]);
            expect(text).toContain('Registry unavailable');
        });

        test('should serialize event dates to ISO strings', async () => {
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'getUpcomingEvents');

            const result = await handler({ user: 'user-123' });

            const text   = textContent(result.content[0]);
            const parsed = JSON.parse(text) as { events: { time: { kind: string, start: string, end: string } }[] };
            expect(parsed.events[0].time).toMatchObject({ kind: 'timed', start: '2026-03-18T09:00:00.000Z', end: '2026-03-18T09:30:00.000Z' });
            expect(parsed.events[0]).not.toHaveProperty('start');
        });

        test('preserves event identity and reports exactly one failed expansion', async () => {
            (mockClient.getEvents as ReturnType<typeof mock>).mockResolvedValueOnce({
                events:      [mockEvent({ uid: 'upcoming-uid', summary: 'Upcoming identity', calendarLabel: 'Work' })],
                failed:      [{ uid: 'one-failed-event', reason: 'Malformed RRULE' }],
                unavailable: [],
            });
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'getUpcomingEvents');

            const result = await handler({ user: 'user-123' });
            const parsed = JSON.parse(textContent(result.content[0])) as { events: Record<string, unknown>[], count: number, failedCount: number, failedEvents: string[] };

            expect(parsed.events[0]).toMatchObject({ uid: 'upcoming-uid', summary: 'Upcoming identity', calendarLabel: 'Work' });
            // count is the number of returned events only; failed expansions are reported separately
            expect(parsed.count).toBe(1);
            expect(parsed.failedCount).toBe(1);
            expect(parsed.failedEvents).toEqual(['one-failed-event']);
        });
    });

    describe('listUserCalendars tool', () => {
        test('should return calendar labels grouped by server description', async () => {
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'listUserCalendars');

            const result = await handler({ user: 'user-123' });

            expect(result.isError).toBeUndefined();
            const text   = textContent(result.content[0]);
            const parsed = JSON.parse(text) as { calendars: { serverDescription: string, calendars: { label: string, path: string }[] }[] };
            expect(parsed.calendars).toHaveLength(1);
            expect(parsed.calendars[0].serverDescription).toBe('Personal iCloud');
            expect(parsed.calendars[0].calendars).toHaveLength(1);
            expect(parsed.calendars[0].calendars[0].label).toBe('Home');
        });

        test('should strip credentials from output', async () => {
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'listUserCalendars');

            const result = await handler({ user: 'user-123' });

            const text   = textContent(result.content[0]);
            // Credentials and server URL must not appear in output
            expect(text).not.toContain('super-secret');
            expect(text).not.toContain('https://caldav.icloud.com');
            // The output should not contain serverUrl, username, or password keys
            const parsed = JSON.parse(text) as { calendars: Record<string, unknown>[] };
            expect(parsed.calendars[0].serverUrl).toBeUndefined();
            expect(parsed.calendars[0].username).toBeUndefined();
            expect(parsed.calendars[0].password).toBeUndefined();
        });

        test('should include calendar path in output', async () => {
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'listUserCalendars');

            const result = await handler({ user: 'user-123' });

            const text   = textContent(result.content[0]);
            const parsed = JSON.parse(text) as { calendars: { calendars: { path: string }[] }[] };
            expect(parsed.calendars[0].calendars[0].path).toBe('/home/calendars/home/');
        });

        test('preserves registry order across multiple calendar servers', async () => {
            (mockRegistry.getAllCalendars as ReturnType<typeof mock>).mockImplementation(async () => [
                mockServerEntry({ description: 'Personal iCloud' }),
                mockServerEntry({
                    description: 'Work Google',
                    calendars:   [{ calendarPath: '/work/calendars/work/', label: 'Work' }],
                }),
            ]);
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'listUserCalendars');

            const result = await handler({ user: 'user-123' });

            const parsed = JSON.parse(textContent(result.content[0])) as { calendars: { serverDescription: string, calendars: { label: string }[] }[] };
            expect(parsed.calendars.map(c => c.serverDescription)).toEqual(['Personal iCloud', 'Work Google']);
            expect(parsed.calendars.map(c => c.calendars[0]?.label)).toEqual(['Home', 'Work']);
        });

        test('should return empty when no calendars configured', async () => {
            (mockRegistry.getAllCalendars as ReturnType<typeof mock>).mockImplementation(async () => []);
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'listUserCalendars');

            const result = await handler({ user: 'user-with-no-calendars' });

            expect(result.isError).toBeUndefined();
            const text   = textContent(result.content[0]);
            const parsed = JSON.parse(text) as { calendars: unknown[], message: string };
            expect(parsed.calendars).toHaveLength(0);
            expect(parsed.message).toBe('No calendars configured for this user');
        });

        test('should handle errors gracefully', async () => {
            (mockRegistry.getAllCalendars as ReturnType<typeof mock>).mockImplementation(async () => {
                throw new Error('database timeout');
            });
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry });
            const handler = getToolHandler(server, 'listUserCalendars');

            const result = await handler({ user: 'user-123' });

            expect(result.isError).toBe(true);
            const text = textContent(result.content[0]);
            expect(text).toContain('database timeout');
        });
    });

    describe('user resolution', () => {
        test.each(['getCalendarEvents', 'getUpcomingEvents', 'listUserCalendars'] as const)('resolves user name to branded ID for %s', async (toolName) => {
            const resolveUser = mock(async (): Promise<UserResolveResult> => ({
                status: 'resolved',
                user:   { userId: createUserId('discord-123'), username: 'craig', displayName: 'Craig', nickname: null },
            }));
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry, resolveUser });
            const handler = getToolHandler(server, toolName);

            await handler({ user: 'Craig', startDate: '2026-03-18', endDate: '2026-03-25' });

            expect(resolveUser).toHaveBeenCalledWith('Craig');
            expect(mockRegistry.getAllCalendars).toHaveBeenCalledWith('discord-123');
        });

        test.each(['getCalendarEvents', 'getUpcomingEvents', 'listUserCalendars'] as const)('returns ambiguous matches without calendar lookup for %s', async (toolName) => {
            const resolveUser = mock(async (): Promise<UserResolveResult> => ({
                status:  'ambiguous',
                matches: [
                    { username: 'craig1', displayName: 'Craig H', nickname: null },
                    { username: 'craig2', displayName: 'Craig S', nickname: null },
                ],
            }));
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry, resolveUser });
            const handler = getToolHandler(server, toolName);

            const result = await handler({ user: 'Craig', startDate: '2026-03-18', endDate: '2026-03-25' });

            expect(result.isError).toBeUndefined();
            const text   = textContent(result.content[0]);
            const parsed = JSON.parse(text) as { error: string, message: string, matches: unknown[] };
            expect(parsed.error).toBe('ambiguous_user');
            expect(parsed.message).toBe('Multiple users match "Craig". Please be more specific.');
            expect(parsed.matches).toHaveLength(2);
            expect(mockRegistry.getAllCalendars).not.toHaveBeenCalled();
        });

        test.each(['getCalendarEvents', 'getUpcomingEvents', 'listUserCalendars'] as const)('returns not_found without calendar lookup for %s', async (toolName) => {
            const resolveUser = mock(async (): Promise<UserResolveResult> => ({
                status: 'not_found',
            }));
            const server  = createServerWithStubResolver({ client: mockClient, registry: mockRegistry, resolveUser });
            const handler = getToolHandler(server, toolName);

            const result = await handler({ user: 'Unknown', startDate: '2026-03-18', endDate: '2026-03-25' });

            const text   = textContent(result.content[0]);
            const parsed = JSON.parse(text) as { error: string, message: string };
            expect(parsed.error).toBe('user_not_found');
            expect(parsed.message).toBe('No user found matching "Unknown".');
            expect(mockRegistry.getAllCalendars).not.toHaveBeenCalled();
        });
    });

    test('three failed reads block the tools until a context refresh succeeds (#169)', async () => {
        let isServerUp = false;
        const fetchCalendars = mock(async () => {
            if(!isServerUp) {
                throw new Error('server down');
            }
            return [{ url: 'https://caldav.icloud.com/home/calendars/home/' }];
        });
        const dependencies = {
            createDAVClient: async () => ({ fetchCalendars, fetchCalendarObjects: async () => [] }),
        } as unknown as CalDAVClientDependencies; // boundary cast: only the DAV transport is a double, and an empty calendar needs no parser
        const healthRegistry = new ServiceHealthRegistryImpl({ logger: mockLogger });
        healthRegistry.sendEvent('caldav', { type: 'CONFIGURE' });
        healthRegistry.sendEvent('caldav', { type: 'CONNECT_SUCCESS' });
        // As in src/index.ts, the tools and the context builder share one client, without a reconnection loop.
        const client = new RealCalDAVClient({ healthRegistry, dependencies });
        // boundary cast: loadCalendarAgenda reads no memories
        const contextBuilder = createContextBuilder({ backend: {} as MemoryToolBackend, calendarService: { client, registry: mockRegistry } });
        const handler = getToolHandler(createServerWithStubResolver({ client, registry: mockRegistry, healthRegistry }), 'getCalendarEvents');
        const callTool = () => handler({ user: 'user-123', startDate: '2026-03-18', endDate: '2026-03-25' });

        for(const expectedState of ['online', 'online', 'offline'] as const) {
            // eslint-disable-next-line no-await-in-loop -- the failures must be consecutive
            const failing = await callTool();
            expect(failing.isError).toBeUndefined();
            expect(healthRegistry.getState('caldav')).toBe(expectedState);
        }

        isServerUp = true;
        fetchCalendars.mockClear();
        const blocked = await callTool();
        expect(blocked.isError).toBe(true);
        expect(textContent(blocked.content[0])).toContain('caldav');
        expect(fetchCalendars).not.toHaveBeenCalled();

        const refreshed = await contextBuilder.loadCalendarAgenda('user-123', new Date('2026-03-18T12:00:00.000Z'));
        expect(refreshed.unread).toEqual([]);
        expect(healthRegistry.getState('caldav')).toBe('online');

        const available = await callTool();
        expect(available.isError).toBeUndefined();
        expect(JSON.parse(textContent(available.content[0]))).toEqual({ events: [], count: 0 });
        healthRegistry.stop();
    });
});
