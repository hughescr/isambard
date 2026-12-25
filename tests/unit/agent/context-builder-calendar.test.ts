import { describe, test, expect, afterEach, beforeEach, jest, mock, spyOn } from 'bun:test';
import { Settings } from 'luxon';
import { createContextBuilder, type CalendarService } from '../../../src/agent/context-builder';
import * as timeHeader from '../../../src/agent/time-header';
import { CaldavAuthError, CaldavTimeoutError } from '../../../src/errors';
import { CalendarRegistryBackend, createCalendarServerId, createLocalDate, formatCalendarContext, type CalDAVClient, type CalendarEventsResult, type CalendarServerEntry } from '../../../src/integrations/caldav';
import { ColumnCipher } from '../../../src/storage';
import { MemoryToolBackend } from '../../../src/storage/memory-tool/backend';
import { createTestDatabase } from '../../helpers/sqlite-test-db';
import { mockLogger } from '../../setup';

const ALL_UNREAD_NOTE = '⚠️ The calendars could not be read, so their events are missing from this list, not cancelled.';

describe('createContextBuilder calendar context injection', () => {
    let db: ReturnType<typeof createTestDatabase>;
    let backend: MemoryToolBackend;
    let mockCalDAVClient: CalDAVClient;
    let mockCalendarRegistry: CalendarRegistryBackend;

    const fakeServer: CalendarServerEntry = {
        serverId:    '00000000-0000-0000-0000-000000000001' as CalendarServerEntry['serverId'],
        description: 'Test server',
        serverUrl:   'https://cal.example.com',
        username:    'user',
        password:    'pass',
        calendars:   [{ calendarPath: '/calendars/main/', label: 'Main' }],
    };

    const fakeEvent = {
        uid:           'evt-001',
        summary:       'Team meeting',
        time:          { kind: 'timed' as const, start: new Date('2026-03-18T10:00:00Z'), end: new Date('2026-03-18T11:00:00Z') },
        calendarLabel: 'Main',
        status:        'confirmed' as const,
    };

    function setupBackendMocks(): void {
        backend.list = mock(async () => ({ items: [] }));
        backend.getStateItemsScored = mock(async () => []);
        backend.searchByTimeRange = mock(async () => []);
        backend.listByLayer = mock(async () => ({ items: [] }));
    }

    beforeEach(() => {
        mockLogger.info.mockClear();
        mockLogger.error.mockClear();
        mockLogger.debug.mockClear();
        mockLogger.warn.mockClear();

        db = createTestDatabase();
        backend = new MemoryToolBackend(db);

        mockCalDAVClient = {
            getContextEvents: mock(async (): Promise<CalendarEventsResult> => ({ events: [fakeEvent], failed: [], unavailable: [] })),
        } as unknown as CalDAVClient;

        mockCalendarRegistry = {
            getAllCalendars: mock(async () => [fakeServer]),
            listAllServers:  mock(async () => [fakeServer]),
        } as unknown as CalendarRegistryBackend;
    });

    afterEach(() => {
        jest.useRealTimers();
        db.close();
    });

    describe('buildPerchContext with calendarService', () => {
        test('should include calendar section when calendarService is configured and users have calendars', async () => {
            setupBackendMocks();

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));

            expect(result).toContain('## Calendar');
            expect(result).toContain('Team meeting');
        });

        test('should include failed-event notes from every perch calendar user', async () => {
            setupBackendMocks();

            mockCalDAVClient.getContextEvents = mock(async (): Promise<CalendarEventsResult> => ({
                events:      [fakeEvent],
                failed:      [{ uid: 'bad-uid', reason: 'Malformed RRULE' }],
                unavailable: [],
            }));

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));

            expect(result).toContain('Team meeting');
            expect(result).toContain("1 event couldn't be parsed");
        });

        test('shows recurrence failures when perch has no displayable calendar events', async () => {
            setupBackendMocks();

            mockCalDAVClient.getContextEvents = mock(async (): Promise<CalendarEventsResult> => ({
                events:      [],
                failed:      [{ uid: 'bad-uid', reason: 'Malformed RRULE' }],
                unavailable: [],
            }));

            const contextBuilder = createContextBuilder({ backend, calendarService: { client: mockCalDAVClient, registry: mockCalendarRegistry } });
            const result = await contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));

            expect(result).toContain('## Calendar\nNo calendar events could be displayed.');
            expect(result).toContain("1 event couldn't be parsed");
            expect(result).not.toContain('Team meeting');
        });

        test('names the unread calendars after the events that were read (perch)', async () => {
            setupBackendMocks();

            mockCalDAVClient.getContextEvents = mock(async (): Promise<CalendarEventsResult> => ({
                events:      [fakeEvent],
                failed:      [{ uid: 'bad-uid', reason: 'Malformed RRULE' }],
                unavailable: [{ server: 'iCloud', calendar: 'Home', reason: 'timed out' }],
            }));

            const contextBuilder = createContextBuilder({ backend, calendarService: { client: mockCalDAVClient, registry: mockCalendarRegistry } });
            const result = await contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));

            expect(result).toContain('Team meeting');
            expect(result).toContain("1 event couldn't be parsed and may be missing from this list, not cancelled.\n\n⚠️ Some calendars could not be read, so their events are missing from this list, not cancelled: Home (iCloud).");
        });

        test('names the unread calendars when there are no events and no recurrence failures (perch)', async () => {
            setupBackendMocks();

            mockCalDAVClient.getContextEvents = mock(async (): Promise<CalendarEventsResult> => ({
                events:      [],
                failed:      [],
                unavailable: [{ server: 'iCloud', calendar: 'Home', reason: 'timed out' }],
            }));

            const contextBuilder = createContextBuilder({ backend, calendarService: { client: mockCalDAVClient, registry: mockCalendarRegistry } });
            const result = await contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));

            expect(result).toContain('## Calendar\nNo calendar events could be displayed.\n\n⚠️ Some calendars could not be read, so their events are missing from this list, not cancelled: Home (iCloud).');
        });

        test('a complete read renders the formatted events and nothing else', async () => {
            setupBackendMocks();

            const now = new Date('2026-03-18T10:00:00Z');
            // The time header reads the clock, and the two contexts below must share it.
            jest.useFakeTimers();
            jest.setSystemTime(now);

            const withCalendar = await createContextBuilder({ backend, calendarService: { client: mockCalDAVClient, registry: mockCalendarRegistry } }).buildPerchContext(now);
            const withoutCalendar = await createContextBuilder({ backend }).buildPerchContext(now);

            const section = formatCalendarContext([fakeEvent], now, 'UTC');
            expect(withCalendar).toContain(section);
            expect(withCalendar.replace(section, '').trim()).toBe(withoutCalendar.trim());
        });

        describe.sequential('calendar day boundaries', () => {
            let originalZone: typeof Settings.defaultZone;
            let restoreTimeHeader: () => void;

            beforeEach(() => {
                originalZone = Settings.defaultZone;
                Settings.defaultZone = 'UTC';
                jest.useFakeTimers();
                const header = spyOn(timeHeader, 'formatTimeHeader').mockReturnValue('## Current Time');
                restoreTimeHeader = () => {
                    header.mockRestore();
                };
                setupBackendMocks();
            });

            afterEach(() => {
                restoreTimeHeader();
                Settings.defaultZone = originalZone;
                jest.useRealTimers();
            });

            test('keeps the supplied context clock when the calendar read crosses midnight', async () => {
                const now = new Date('2026-03-18T23:59:00Z');
                jest.setSystemTime(now);
                mockCalDAVClient.getContextEvents = mock(async (): Promise<CalendarEventsResult> => {
                    jest.advanceTimersByTime(60_000);
                    return { events: [fakeEvent], failed: [], unavailable: [] };
                });
                const builder = createContextBuilder({ backend, calendarService: { client: mockCalDAVClient, registry: mockCalendarRegistry } });

                expect(await builder.buildPerchContext(now)).toContain('Today (Wed Mar 18)');
            });

            test('groups events by the server timezone when their UTC date differs', async () => {
                Settings.defaultZone = 'America/Los_Angeles';
                const now = new Date('2026-03-18T23:59:00Z');
                jest.setSystemTime(now);
                mockCalDAVClient.getContextEvents = mock(async (): Promise<CalendarEventsResult> => ({
                    events:      [{ ...fakeEvent, time: { kind: 'timed', start: new Date('2026-03-19T06:30:00Z'), end: new Date('2026-03-19T07:00:00Z') } }],
                    failed:      [],
                    unavailable: [],
                }));
                const builder = createContextBuilder({ backend, calendarService: { client: mockCalDAVClient, registry: mockCalendarRegistry } });

                expect(await builder.buildPerchContext(now)).toContain('Today (Wed Mar 18)');
            });
        });

        test('should NOT include calendar section when calendarService is not configured for perch', async () => {
            setupBackendMocks();

            const contextBuilder = createContextBuilder({ backend });
            const result = await contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));

            expect(result).not.toContain('## Calendar');
        });

        test('should NOT include calendar section when getContextEvents returns empty for perch', async () => {
            setupBackendMocks();

            mockCalDAVClient.getContextEvents = mock(async (): Promise<CalendarEventsResult> => ({ events: [], failed: [], unavailable: [] }));

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));

            expect(result).not.toContain('## Calendar');
        });

        test('should return calendar unavailable message on error for perch', async () => {
            setupBackendMocks();

            mockCalendarRegistry.listAllServers = mock(async () => {
                throw new Error('database scan error');
            });

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });

            // Should not throw
            const result = await contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));

            expect(result).toContain(`[Calendar unavailable: database scan error]\n${ALL_UNREAD_NOTE}`);
            expect(mockLogger.warn).toHaveBeenCalledWith(
                expect.objectContaining({ error: expect.any(Error) }),
                'Failed to load perch calendar context'
            );
        });

        describe('with the real registry', () => {
            const cipher = ColumnCipher.fromBase64Key(Buffer.alloc(32, 7).toString('base64'))!;
            const serverNamed = (name: string, index: number): CalendarServerEntry => ({ ...fakeServer, serverId: createCalendarServerId(`550e8400-e29b-41d4-a716-44665544000${index}`), description: name });
            const shared = serverNamed('shared', 1);
            const alice = serverNamed('alice', 2);
            const bob = serverNamed('bob', 3);

            test.each<[string, [string, CalendarServerEntry][], CalendarServerEntry[]]>([
                ['two users have calendars', [['user-bob', bob], ['user-alice', alice]], [alice, bob, shared]],
                ['no user has a calendar', [], [shared]],
            ])('reads each stored calendar once, the shared one included, when %s', async (_name, personal, expected) => {
                setupBackendMocks();
                const registry = new CalendarRegistryBackend(db, cipher);
                await registry.addSharedServer(shared);
                for(const [userId, server] of personal) {
                    // eslint-disable-next-line no-await-in-loop -- the order of the registrations is part of the test
                    await registry.addServer(userId, server);
                }
                const now = new Date('2026-03-18T10:00:00Z');
                const reads: CalendarServerEntry[][] = [];
                mockCalDAVClient.getContextEvents = mock(async (servers: CalendarServerEntry[], at: Date): Promise<CalendarEventsResult> => {
                    expect(at).toBe(now);
                    reads.push(servers);
                    return { events: servers.map(({ serverId, description }) => ({ ...fakeEvent, uid: serverId, summary: `Meeting of ${description}` })), failed: [], unavailable: [] };
                });

                const result = await createContextBuilder({ backend, calendarService: { client: mockCalDAVClient, registry } }).buildPerchContext(now);

                expect(reads.flat()).toEqual(expected);
                expect([...result.matchAll(/Meeting of \w+/g)].map(([meeting]) => meeting)).toEqual(expected.map(({ description }) => `Meeting of ${description}`));
            });
        });

        test('should use UTC timezone for perch calendar context', async () => {
            setupBackendMocks();

            mockCalDAVClient.getContextEvents = mock(async (): Promise<CalendarEventsResult> => ({ events: [{
                uid:           'evt-allday',
                summary:       'UTC perch event',
                time:          { kind: 'all_day', start: createLocalDate('2026-03-18'), endExclusive: createLocalDate('2026-03-19') },
                calendarLabel: 'Work',
            }], failed: [], unavailable: [] }));

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));

            expect(result).toContain('## Calendar');
            expect(result).toContain('UTC perch event');
        });

        test.each([
            [new CaldavTimeoutError('Calendar request timed out', { timeoutMs: 10_000, operation: 'fetchCalendars' }), '10000'],
            [new CaldavTimeoutError('Calendar request timed out', { timeoutMs: 0, operation: 'fetchCalendars' }), '0'],
            [new CaldavTimeoutError('Calendar request timed out'), 'unknown'],
        ] as const)('describes a perch calendar timeout (%p) with duration %s', async (error, duration) => {
            setupBackendMocks();
            mockCalDAVClient.getContextEvents = mock(async () => {
                throw error;
            });

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));

            expect(result).toContain(`[Calendar unavailable: connection to calendar server timed out after ${duration}ms]\n${ALL_UNREAD_NOTE}`);
        });

        test('should return auth-specific message on CaldavAuthError for perch', async () => {
            setupBackendMocks();

            mockCalendarRegistry.listAllServers = mock(async () => {
                throw new CaldavAuthError('Auth failed');
            });

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));

            expect(result).toContain(`[Calendar unavailable: authentication failed for calendar server]\n${ALL_UNREAD_NOTE}`);
        });

        test('should return generic message for non-Error thrown value for perch', async () => {
            setupBackendMocks();

            mockCalendarRegistry.listAllServers = mock(async () => {
                throw 42; // non-Error value — testing String(error) branch
            });

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));

            expect(result).toContain(`[Calendar unavailable: 42]\n${ALL_UNREAD_NOTE}`);
        });
    });
});
