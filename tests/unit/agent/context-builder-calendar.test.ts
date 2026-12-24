import { describe, test, expect, afterEach, beforeEach, jest, mock } from 'bun:test';
import { createContextBuilder, type CalendarService } from '../../../src/agent/context-builder';
import { CaldavAuthError, CaldavTimeoutError } from '../../../src/errors';
import { CalendarRegistryBackend, createCalendarServerId, createLocalDate, formatCalendarContext, type CalDAVClient, type CalendarEventsResult, type CalendarServerEntry } from '../../../src/integrations/caldav';
import { ColumnCipher } from '../../../src/storage';
import { MemoryToolBackend } from '../../../src/storage/memory-tool/backend';
import { createMemoryPath } from '../../../src/storage/memory-tool/types';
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

        test('should return timeout-specific message on CaldavTimeoutError for perch', async () => {
            setupBackendMocks();

            mockCalDAVClient.getContextEvents = mock(async () => {
                throw new CaldavTimeoutError('CalDAV operation timed out after 10000ms: fetchCalendars', { timeoutMs: 10_000, operation: 'fetchCalendars' });
            });

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));

            expect(result).toContain(`[Calendar unavailable: connection to calendar server timed out after 10000ms]\n${ALL_UNREAD_NOTE}`);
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

    describe('buildUserMessagePrefix with calendarService', () => {
        test('should include calendar section when calendarService is configured and user has calendars with events', async () => {
            setupBackendMocks();

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildUserMessagePrefix('user123');

            expect(result).toContain('## Calendar');
            expect(result).toContain('Team meeting');
        });

        test('should NOT include calendar section when calendarService is not configured', async () => {
            setupBackendMocks();

            const contextBuilder = createContextBuilder({ backend });
            const result = await contextBuilder.buildUserMessagePrefix('user123');

            expect(result).not.toContain('## Calendar');
            expect(result).not.toContain('[Calendar unavailable:');
        });

        test('should NOT include calendar section when user has no calendars', async () => {
            setupBackendMocks();

            mockCalendarRegistry.getAllCalendars = mock(async () => []);

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildUserMessagePrefix('user123');

            expect(result).not.toContain('## Calendar');
        });

        test('should NOT include calendar section when getContextEvents returns empty', async () => {
            setupBackendMocks();

            mockCalDAVClient.getContextEvents = mock(async (): Promise<CalendarEventsResult> => ({ events: [], failed: [], unavailable: [] }));

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildUserMessagePrefix('user123');

            expect(result).not.toContain('## Calendar');
        });

        test('shows recurrence failures when a user has no displayable calendar events', async () => {
            setupBackendMocks();
            mockCalDAVClient.getContextEvents = mock(async (): Promise<CalendarEventsResult> => ({
                events:      [],
                failed:      [{ uid: 'bad-uid', reason: 'Malformed RRULE' }],
                unavailable: [],
            }));

            const contextBuilder = createContextBuilder({ backend, calendarService: { client: mockCalDAVClient, registry: mockCalendarRegistry } });
            const result = await contextBuilder.buildUserMessagePrefix('user123');

            expect(result).toContain('## Calendar\nNo calendar events could be displayed.');
            expect(result).toContain("1 event couldn't be parsed");
            expect(result).not.toContain('Team meeting');
        });

        test('names the unread calendars after the events that were read (user)', async () => {
            setupBackendMocks();
            mockCalDAVClient.getContextEvents = mock(async (): Promise<CalendarEventsResult> => ({
                events:      [fakeEvent],
                failed:      [{ uid: 'bad-uid', reason: 'Malformed RRULE' }],
                unavailable: [{ server: 'iCloud', calendar: 'Home', reason: 'timed out' }],
            }));

            const contextBuilder = createContextBuilder({ backend, calendarService: { client: mockCalDAVClient, registry: mockCalendarRegistry } });
            const result = await contextBuilder.buildUserMessagePrefix('user123');

            expect(result).toContain('Team meeting');
            expect(result).toContain("1 event couldn't be parsed and may be missing from this list, not cancelled.\n\n⚠️ Some calendars could not be read, so their events are missing from this list, not cancelled: Home (iCloud).");
        });

        test('names the unread calendars when there are no events and no recurrence failures (user)', async () => {
            setupBackendMocks();
            mockCalDAVClient.getContextEvents = mock(async (): Promise<CalendarEventsResult> => ({
                events:      [],
                failed:      [],
                unavailable: [{ server: 'iCloud', calendar: 'Home', reason: 'timed out' }],
            }));

            const contextBuilder = createContextBuilder({ backend, calendarService: { client: mockCalDAVClient, registry: mockCalendarRegistry } });
            const result = await contextBuilder.buildUserMessagePrefix('user123');

            expect(result).toContain('## Calendar\nNo calendar events could be displayed.\n\n⚠️ Some calendars could not be read, so their events are missing from this list, not cancelled: Home (iCloud).');
        });

        test('calendar section should appear after user memories and before hot state', async () => {
            // Set up user memories, hot state, and calendar events
            backend.list = mock(async () => ({
                items: [{
                    path:           createMemoryPath('/users/user123/pref'),
                    content:        'Likes cats',
                    contentPreview: 'Likes cats',
                    contentType:    'text/plain' as const,
                    metadata:       {},
                    version:        1,
                    createdAt:      '2025-01-15T10:00:00.000Z',
                    updatedAt:      '2025-01-15T10:00:00.000Z',
                }],
            }));
            backend.getStateItemsScored = mock(async () => [
                {
                    item: {
                        path:        createMemoryPath('/state/task.md'),
                        content:     'Current task',
                        contentType: 'text/markdown' as const,
                        metadata:    {},
                        version:     1,
                        createdAt:   '2025-01-15T10:00:00.000Z',
                        updatedAt:   '2025-01-15T10:00:00.000Z',
                    },
                    score: 0.95,
                },
            ]);
            backend.searchByTimeRange = mock(async () => []);
            backend.listByLayer = mock(async () => ({ items: [] }));

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildUserMessagePrefix('user123');

            const userMemoriesPos = result.indexOf('[About this user]');
            const calendarPos     = result.indexOf('## Calendar');
            const hotStatePos     = result.indexOf('[Current state]');

            expect(userMemoriesPos).toBeGreaterThan(-1);
            expect(calendarPos).toBeGreaterThan(-1);
            expect(hotStatePos).toBeGreaterThan(-1);

            expect(calendarPos).toBeGreaterThan(userMemoriesPos);
            expect(hotStatePos).toBeGreaterThan(calendarPos);
        });

        test('calendar section should appear after time header and before hot state when no user memories', async () => {
            backend.list = mock(async () => ({ items: [] }));
            backend.getStateItemsScored = mock(async () => [
                {
                    item: {
                        path:        createMemoryPath('/state/task.md'),
                        content:     'Current task',
                        contentType: 'text/markdown' as const,
                        metadata:    {},
                        version:     1,
                        createdAt:   '2025-01-15T10:00:00.000Z',
                        updatedAt:   '2025-01-15T10:00:00.000Z',
                    },
                    score: 0.95,
                },
            ]);
            backend.searchByTimeRange = mock(async () => []);
            backend.listByLayer = mock(async () => ({ items: [] }));

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildUserMessagePrefix('user123');

            const timeHeaderPos = result.indexOf('## Current Time');
            const calendarPos   = result.indexOf('## Calendar');
            const hotStatePos   = result.indexOf('[Current state]');

            expect(timeHeaderPos).toBeGreaterThan(-1);
            expect(calendarPos).toBeGreaterThan(-1);
            expect(hotStatePos).toBeGreaterThan(-1);

            expect(calendarPos).toBeGreaterThan(timeHeaderPos);
            expect(hotStatePos).toBeGreaterThan(calendarPos);
        });

        test('should return calendar unavailable message on calendar loading error', async () => {
            setupBackendMocks();

            mockCalendarRegistry.getAllCalendars = mock(async () => {
                throw new Error('database timeout');
            });

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });

            // Should not throw
            const result = await contextBuilder.buildUserMessagePrefix('user123');

            expect(result).toContain(`[Calendar unavailable: database timeout]\n${ALL_UNREAD_NOTE}`);
            expect(mockLogger.warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    userId: 'user123',
                }),
                'Failed to load calendar context'
            );
        });

        test('should return calendar unavailable message on getContextEvents error', async () => {
            setupBackendMocks();

            mockCalDAVClient.getContextEvents = mock(async () => {
                throw new Error('CalDAV connection failed');
            });

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });

            // Should not throw
            const result = await contextBuilder.buildUserMessagePrefix('user123');

            expect(result).toContain(`[Calendar unavailable: CalDAV connection failed]\n${ALL_UNREAD_NOTE}`);
            expect(mockLogger.warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    userId: 'user123',
                }),
                'Failed to load calendar context'
            );
        });

        test('should return timeout-specific message on CaldavTimeoutError', async () => {
            setupBackendMocks();

            mockCalendarRegistry.getAllCalendars = mock(async () => {
                throw new CaldavTimeoutError('CalDAV operation timed out after 15000ms: connect', { timeoutMs: 15_000, operation: 'connect' });
            });

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildUserMessagePrefix('user123');

            expect(result).toContain(`[Calendar unavailable: connection to calendar server timed out after 15000ms]\n${ALL_UNREAD_NOTE}`);
        });

        test('describes a timeout without duration metadata as unknown', async () => {
            setupBackendMocks();
            mockCalendarRegistry.getAllCalendars = mock(async () => {
                throw new CaldavTimeoutError('Calendar request timed out');
            });
            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildUserMessagePrefix('user123');

            expect(result).toContain(`[Calendar unavailable: connection to calendar server timed out after unknownms]\n${ALL_UNREAD_NOTE}`);
        });

        test('should return auth-specific message on CaldavAuthError', async () => {
            setupBackendMocks();

            mockCalendarRegistry.getAllCalendars = mock(async () => {
                throw new CaldavAuthError('Auth failed', { serverUrl: 'https://cal.example.com' });
            });

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildUserMessagePrefix('user123');

            expect(result).toContain(`[Calendar unavailable: authentication failed for calendar server]\n${ALL_UNREAD_NOTE}`);
        });

        test('should return generic message for non-Error thrown value', async () => {
            setupBackendMocks();

            mockCalendarRegistry.getAllCalendars = mock(async () => {
                throw 'string error'; // non-Error value — testing String(error) branch
            });

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildUserMessagePrefix('user123');

            expect(result).toContain(`[Calendar unavailable: string error]\n${ALL_UNREAD_NOTE}`);
        });

        test('should pass userTimezone to formatCalendarContext when provided', async () => {
            setupBackendMocks();

            // Use an all-day event to avoid timezone-dependent time rendering
            mockCalDAVClient.getContextEvents = mock(async (): Promise<CalendarEventsResult> => ({ events: [{
                uid:           'evt-allday',
                summary:       'All day event',
                time:          { kind: 'all_day', start: createLocalDate('2026-03-18'), endExclusive: createLocalDate('2026-03-19') },
                calendarLabel: 'Main',
            }], failed: [], unavailable: [] }));

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildUserMessagePrefix('user123', 'America/New_York');

            // Calendar section should be present and contain the event
            expect(result).toContain('## Calendar');
            expect(result).toContain('All day event');
        });

        test('should use server local timezone as default when userTimezone is not provided', async () => {
            setupBackendMocks();

            mockCalDAVClient.getContextEvents = mock(async (): Promise<CalendarEventsResult> => ({ events: [{
                uid:           'evt-allday',
                summary:       'UTC event',
                time:          { kind: 'all_day', start: createLocalDate('2026-03-18'), endExclusive: createLocalDate('2026-03-19') },
                calendarLabel: 'Work',
            }], failed: [], unavailable: [] }));

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildUserMessagePrefix('user123');

            expect(result).toContain('## Calendar');
            expect(result).toContain('UTC event');
        });

        test('should pass userId to getAllCalendars', async () => {
            setupBackendMocks();

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            await contextBuilder.buildUserMessagePrefix('user-xyz');

            expect(mockCalendarRegistry.getAllCalendars).toHaveBeenCalledWith('user-xyz');
        });

        test('should append failed-events note to calendar section when expansions fail', async () => {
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
            const result = await contextBuilder.buildUserMessagePrefix('user123');

            expect(result).toContain('## Calendar');
            expect(result).toContain('Team meeting');
            expect(result).toContain("1 event couldn't be parsed");
        });

        test('plural note when multiple expansions fail', async () => {
            setupBackendMocks();

            mockCalDAVClient.getContextEvents = mock(async (): Promise<CalendarEventsResult> => ({
                events: [fakeEvent],
                failed: [
                    { uid: 'bad-1', reason: 'Malformed RRULE' },
                    { uid: 'bad-2', reason: 'Unsupported BYDAY' },
                ],
                unavailable: [],
            }));

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildUserMessagePrefix('user123');

            expect(result).toContain("2 events couldn't be parsed");
        });

        test('no failed note appended when all expansions succeed', async () => {
            setupBackendMocks();

            // Default mock already returns failed: []
            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildUserMessagePrefix('user123');

            expect(result).toContain('## Calendar');
            expect(result).not.toContain("couldn't be parsed");
        });

        test('should still include other sections when calendar section is present', async () => {
            backend.list = mock(async () => ({
                items: [{
                    path:           createMemoryPath('/users/user123/pref'),
                    content:        'Likes cats',
                    contentPreview: 'Likes cats',
                    contentType:    'text/plain' as const,
                    metadata:       {},
                    version:        1,
                    createdAt:      '2025-01-15T10:00:00.000Z',
                    updatedAt:      '2025-01-15T10:00:00.000Z',
                }],
            }));
            backend.getStateItemsScored = mock(async () => []);
            backend.searchByTimeRange = mock(async () => []);
            backend.listByLayer = mock(async () => ({ items: [] }));

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildUserMessagePrefix('user123');

            // Should have both calendar section and user memories
            expect(result).toContain('## Calendar');
            expect(result).toContain('[About this user]');
            expect(result).toContain('Likes cats');
            // Should end with \n\n
            expect(result).toMatch(/\n\n$/);
        });
    });
});
