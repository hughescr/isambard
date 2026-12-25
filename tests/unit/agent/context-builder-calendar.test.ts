import { describe, test, expect, afterEach, beforeEach, jest, mock, spyOn } from 'bun:test';
import { Settings } from 'luxon';
import { createContextBuilder, type CalendarService } from '../../../src/agent/context-builder';
import * as timeHeader from '../../../src/agent/time-header';
import { CaldavAuthError, CaldavTimeoutError } from '../../../src/errors';
import { createLocalDate, formatCalendarContext, type CalDAVClient, type CalendarRegistryBackend, type CalendarEventsResult, type CalendarServerEntry } from '../../../src/integrations/caldav';
import { MemoryToolBackend } from '../../../src/storage/memory-tool/backend';
import { createTestDatabase } from '../../helpers/sqlite-test-db';
import { mockLogger } from '../../setup';

const ALL_UNREAD_NOTE = '⚠️ The calendars could not be read, so their events are missing from this list, not cancelled.';

async function drainMicrotasks(ticks = 10): Promise<void> {
    for(let i = 0; i < ticks; i++) {
        // eslint-disable-next-line no-await-in-loop -- intentional sequential microtask flushing
        await Promise.resolve();
    }
}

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
            getAllCalendars:       mock(async () => [fakeServer]),
            listRegisteredUserIds: mock(async () => []),
        } as unknown as CalendarRegistryBackend;
    });

    afterEach(() => {
        jest.useRealTimers();
        db.close();
    });

    describe('buildPerchContext with calendarService', () => {
        test('should include calendar section when calendarService is configured and users have calendars', async () => {
            setupBackendMocks();

            mockCalendarRegistry.listRegisteredUserIds = mock(async () => ['user-alice']);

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
            mockCalendarRegistry.listRegisteredUserIds = mock(async () => ['user-alice']);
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
            mockCalendarRegistry.listRegisteredUserIds = mock(async () => ['user-alice']);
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
            mockCalendarRegistry.listRegisteredUserIds = mock(async () => ['user-alice']);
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
            mockCalendarRegistry.listRegisteredUserIds = mock(async () => ['user-alice']);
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
            mockCalendarRegistry.listRegisteredUserIds = mock(async () => ['user-alice']);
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
                mockCalendarRegistry.listRegisteredUserIds = mock(async () => ['user-alice']);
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

        test('collects the unread calendars of every perch user, naming a shared one once', async () => {
            setupBackendMocks();
            mockCalendarRegistry.listRegisteredUserIds = mock(async () => ['user-alice', 'user-bob']);
            mockCalendarRegistry.getAllCalendars = mock(async userId => [{ ...fakeServer, description: userId }]);
            mockCalDAVClient.getContextEvents = mock(async (servers): Promise<CalendarEventsResult> => ({
                events:      [],
                failed:      [],
                unavailable: [
                    { server: servers[0]!.description, calendar: 'Home', reason: 'timed out' },
                    { server: 'Shared', calendar: 'Family', reason: 'timed out' },
                ],
            }));

            const contextBuilder = createContextBuilder({ backend, calendarService: { client: mockCalDAVClient, registry: mockCalendarRegistry } });
            const result = await contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));

            expect(result).toContain('Some calendars could not be read, so their events are missing from this list, not cancelled: Home (user-alice), Family (Shared), Home (user-bob).');
        });

        test('should NOT include calendar section when calendarService is not configured for perch', async () => {
            setupBackendMocks();

            const contextBuilder = createContextBuilder({ backend });
            const result = await contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));

            expect(result).not.toContain('## Calendar');
        });

        test('should NOT include calendar section when no users have registered calendars', async () => {
            setupBackendMocks();

            mockCalendarRegistry.listRegisteredUserIds = mock(async () => []);

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));

            expect(result).not.toContain('## Calendar');
        });

        test('should NOT include calendar section when getContextEvents returns empty for perch', async () => {
            setupBackendMocks();

            mockCalendarRegistry.listRegisteredUserIds = mock(async () => ['user-alice']);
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

            mockCalendarRegistry.listRegisteredUserIds = mock(async () => {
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

        test('calendar section should appear after Recent Events and before Email Inbox in perch context', async () => {
            setupBackendMocks();

            mockCalendarRegistry.listRegisteredUserIds = mock(async () => ['user-alice']);

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));

            // Calendar should appear before the spot where inbox would appear
            // We can only check it's present here since there's no inbox service
            expect(result).toContain('## Calendar');
        });

        test('should call getAllCalendars for each registered user ID', async () => {
            setupBackendMocks();

            mockCalendarRegistry.listRegisteredUserIds = mock(async () => ['user-alice', 'user-bob']);
            mockCalendarRegistry.getAllCalendars = mock(async () => [fakeServer]);

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            await contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));

            expect(mockCalendarRegistry.getAllCalendars).toHaveBeenCalledWith('user-alice');
            expect(mockCalendarRegistry.getAllCalendars).toHaveBeenCalledWith('user-bob');
        });

        test('bounds independent registry reads before ordered, sequential CalDAV calls', async () => {
            setupBackendMocks();
            const userIds = Array.from({ length: 10 }, (_, index) => `user-${index}`);
            mockCalendarRegistry.listRegisteredUserIds = mock(async () => userIds);
            const started: string[] = [];
            const release = new Map<string, () => void>();
            let activeRegistry = 0;
            let maxActiveRegistry = 0;
            let firstBatchReady!: () => void;
            let allReady!: () => void;
            const firstBatch = new Promise<void>((resolve) => {
                firstBatchReady = resolve;
            });
            const allStarted = new Promise<void>((resolve) => {
                allReady = resolve;
            });
            mockCalendarRegistry.getAllCalendars = mock((userId: string) => new Promise<CalendarServerEntry[]>((resolve) => {
                started.push(userId);
                activeRegistry++;
                maxActiveRegistry = Math.max(maxActiveRegistry, activeRegistry);
                release.set(userId, () => {
                    activeRegistry--;
                    resolve([{ ...fakeServer, description: userId }]);
                });
                if(started.length === 8) {
                    firstBatchReady();
                }
                if(started.length === userIds.length) {
                    allReady();
                }
            }));
            const clientOrder: string[] = [];
            let activeClient = 0;
            let maxActiveClient = 0;
            mockCalDAVClient.getContextEvents = mock(async (servers: CalendarServerEntry[]): Promise<CalendarEventsResult> => {
                activeClient++;
                maxActiveClient = Math.max(maxActiveClient, activeClient);
                clientOrder.push(servers[0].description);
                await Promise.resolve();
                activeClient--;
                return { events: [fakeEvent], failed: [], unavailable: [] };
            });

            const contextBuilder = createContextBuilder({ backend, calendarService: { client: mockCalDAVClient, registry: mockCalendarRegistry } });
            const building = contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));
            await firstBatch;
            expect(started).toEqual(userIds.slice(0, 8));
            expect(maxActiveRegistry).toBe(8);
            expect(mockCalDAVClient.getContextEvents).not.toHaveBeenCalled();
            for(const userId of userIds.slice(0, 8).toReversed()) {
                release.get(userId)!();
            }
            await allStarted;
            expect(mockCalDAVClient.getContextEvents).not.toHaveBeenCalled();
            for(const userId of userIds.slice(8)) {
                release.get(userId)!();
            }
            expect(await building).toContain('## Calendar');
            expect(clientOrder).toEqual(userIds);
            expect(maxActiveClient).toBe(1);
        });

        test('drains held registry reads, then preserves successful CalDAV prefix and input-order error', async () => {
            setupBackendMocks();
            const userIds = ['first', 'second', 'third', 'fourth'];
            mockCalendarRegistry.listRegisteredUserIds = mock(async () => userIds);
            const started: string[] = [];
            let activeRegistry = 0;
            let thirdReady!: () => void;
            let rejectThird!: (error: Error) => void;
            const thirdStarted = new Promise<void>((resolve) => {
                thirdReady = resolve;
            });
            mockCalendarRegistry.getAllCalendars = mock(async (userId: string) => {
                started.push(userId);
                activeRegistry++;
                try {
                    if(userId === 'third') {
                        const held = new Promise<CalendarServerEntry[]>((_resolve, reject) => {
                            rejectThird = reject;
                            thirdReady();
                        });
                        return await held;
                    }
                    if(userId === 'second') {
                        throw new Error('second registry failed');
                    }
                    return [{ ...fakeServer, description: userId }];
                } finally {
                    activeRegistry--;
                }
            });
            const clientOrder: string[] = [];
            mockCalDAVClient.getContextEvents = mock(async (servers: CalendarServerEntry[]): Promise<CalendarEventsResult> => {
                clientOrder.push(servers[0].description);
                return { events: [fakeEvent], failed: [], unavailable: [] };
            });

            const contextBuilder = createContextBuilder({ backend, calendarService: { client: mockCalDAVClient, registry: mockCalendarRegistry } });
            const building = contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));
            let settled = false;
            void building.then(() => {
                settled = true;
                return undefined;
            });
            await thirdStarted;
            await drainMicrotasks();
            expect(started).toEqual(userIds);
            expect(settled).toBe(false);
            expect(clientOrder).toEqual([]);

            rejectThird(new Error('third registry failed'));
            const result = await building;
            expect(result).toContain(`[Calendar unavailable: second registry failed]\n${ALL_UNREAD_NOTE}`);
            expect(clientOrder).toEqual(['first']);
            expect(activeRegistry).toBe(0);
        });

        test('should merge events from multiple users', async () => {
            setupBackendMocks();

            mockCalendarRegistry.listRegisteredUserIds = mock(async () => ['user-alice', 'user-bob']);
            mockCalendarRegistry.getAllCalendars = mock(async () => [fakeServer]);
            mockCalDAVClient.getContextEvents = mock(async (): Promise<CalendarEventsResult> => ({ events: [fakeEvent], failed: [], unavailable: [] }));

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));

            // Should include calendar section (events from both users merged)
            expect(result).toContain('## Calendar');
            expect(result).toContain('Team meeting');
        });

        test('preserves registered-user aggregation order when events have equal start times', async () => {
            setupBackendMocks();
            mockCalendarRegistry.listRegisteredUserIds = mock(async () => ['user-alice', 'user-bob']);
            mockCalendarRegistry.getAllCalendars = mock(async userId => [{ ...fakeServer, description: userId }]);
            mockCalDAVClient.getContextEvents = mock(async (servers): Promise<CalendarEventsResult> => ({
                events:      [{ ...fakeEvent, uid: servers[0]!.description, summary: `${servers[0]!.description} meeting` }],
                failed:      [],
                unavailable: [],
            }));

            const contextBuilder = createContextBuilder({
                backend,
                calendarService: { client: mockCalDAVClient, registry: mockCalendarRegistry },
            });
            const result = await contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));

            // Calendar formatting uses a stable time sort, so equal-time events retain the
            // returned registry order through the combined perch agenda.
            expect(result.indexOf('user-alice meeting')).toBeLessThan(result.indexOf('user-bob meeting'));
        });

        test('should skip user if getAllCalendars returns empty array', async () => {
            setupBackendMocks();

            mockCalendarRegistry.listRegisteredUserIds = mock(async () => ['user-alice']);
            mockCalendarRegistry.getAllCalendars = mock(async () => []);

            const calendarService: CalendarService = {
                client:   mockCalDAVClient,
                registry: mockCalendarRegistry,
            };

            const contextBuilder = createContextBuilder({ backend, calendarService });
            const result = await contextBuilder.buildPerchContext(new Date('2026-03-18T10:00:00Z'));

            expect(result).not.toContain('## Calendar');
            expect(mockCalDAVClient.getContextEvents).not.toHaveBeenCalled();
        });

        test('should use UTC timezone for perch calendar context', async () => {
            setupBackendMocks();

            mockCalendarRegistry.listRegisteredUserIds = mock(async () => ['user-alice']);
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
            mockCalendarRegistry.listRegisteredUserIds = mock(async () => {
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

            mockCalendarRegistry.listRegisteredUserIds = mock(async () => {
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

            mockCalendarRegistry.listRegisteredUserIds = mock(async () => {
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
