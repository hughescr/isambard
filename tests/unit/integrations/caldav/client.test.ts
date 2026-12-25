import { describe, test, expect, mock, beforeEach, afterEach, jest, spyOn } from 'bun:test';
import { printedCalls } from '../../../helpers/printed-log';
import { mockLogger } from '../../../setup';
import { CaldavAuthError, CaldavTimeoutError, readerText, withReaderText } from '@/errors';
import { createCalendarServerId, type CalendarServerEntry } from '@/integrations/caldav/calendar-registry/types';
import { CalDAVClient, type CalDAVClientDependencies } from '@/integrations/caldav/client';
import type { CalendarEventsResult } from '@/integrations/caldav/types';
import type { ServiceHealthRegistry } from '@/services';

// ---------------------------------------------------------------------------
// Per-client tsdav test double
// ---------------------------------------------------------------------------

const mockFetchCalendars        = mock(async (_params?: { fetchOptions?: RequestInit }): Promise<Record<string, unknown>[]> => ([]));
const mockFetchCalendarObjects  = mock(async (_params?: { calendar: { url: string }, fetchOptions?: RequestInit }): Promise<Record<string, unknown>[]> => ([]));

const mockDAVClient = {
    fetchCalendars:       mockFetchCalendars,
    fetchCalendarObjects: mockFetchCalendarObjects,
};

const mockCreateDAVClient = mock(async (_params?: { fetchOptions?: RequestInit }): Promise<typeof mockDAVClient> => mockDAVClient);

// The test doubles return fixture data instead of the libraries' full response types.
const TEST_DEPENDENCIES = { createDAVClient: mockCreateDAVClient } as unknown as CalDAVClientDependencies;

function createClient(options: ConstructorParameters<typeof CalDAVClient>[0] = {}): CalDAVClient {
    return new CalDAVClient({ dependencies: TEST_DEPENDENCIES, ...options });
}

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const BASE_DATE = new Date('2025-06-15T12:00:00.000Z');

/** The fixed reasons the model is told, never the caught error's own text. */
const REASON_TIMEOUT = 'the calendar server timed out';
const REASON_AUTH = 'the calendar server could not be reached or rejected the credentials';
const REASON_OTHER = 'the calendar server could not be read';

/** Flush the microtask queue N times to let async chains progress without advancing fake timers. */
async function drainMicrotasks(ticks = 10): Promise<void> {
    for(let i = 0; i < ticks; i++) {
        // eslint-disable-next-line no-await-in-loop -- intentional sequential microtask flushing
        await Promise.resolve();
    }
}

function makeServer(overrides: Partial<CalendarServerEntry> = {}): CalendarServerEntry {
    return {
        serverId:    '00000000-0000-0000-0000-000000000001' as CalendarServerEntry['serverId'],
        description: 'Test Server',
        serverUrl:   'https://caldav.example.com',
        username:    'testuser',
        password:    'testpass',
        calendars:   [{ calendarPath: '/calendars/testuser/default/', label: 'Personal' }],
        ...overrides,
    };
}

function makeDAVCalendar(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        url:         '/calendars/testuser/default/',
        displayName: 'Personal Calendar',
        ...overrides,
    };
}

/** A calendar object with one event: from 14:00 to 15:00 UTC on 2025-06-15, unless `times` says otherwise. */
function makeCalendarObject(uid: string, ...times: string[]): Record<string, unknown> {
    const lines = times.length > 0 ? times : ['DTSTART:20250615T140000Z', 'DTEND:20250615T150000Z'];
    return { url: '/calendars/testuser/default/event1.ics', data: ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', `UID:${uid}`, ...lines, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n') };
}

function makeHealthRegistry(): {
    registry:  ServiceHealthRegistry
    sendEvent: ReturnType<typeof mock>
} {
    const sendEvent = mock(() => undefined);
    return {
        registry: { sendEvent } as unknown as ServiceHealthRegistry,
        sendEvent,
    };
}

// ---------------------------------------------------------------------------
// discoverCalendars
// ---------------------------------------------------------------------------

describe('CalDAVClient.discoverCalendars', () => {
    beforeEach(() => {
        mockCreateDAVClient.mockReset();
        mockFetchCalendars.mockReset();
        mockFetchCalendarObjects.mockReset();

        mockLogger.debug.mockClear();
        mockLogger.error.mockClear();
        mockLogger.warn.mockClear();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    test('returns CalendarInfo[] from server', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [
            makeDAVCalendar(),
            makeDAVCalendar({
                url:                 '/calendars/testuser/work/',
                displayName:         'Work',
                calendarColor:       '#ff0000',
                calendarDescription: 'Work calendar',
            }),
        ]);

        const client = createClient();
        const result = await client.discoverCalendars('https://caldav.example.com', 'user', 'pass');

        expect(result).toHaveLength(2);
        expect(result[0]).toEqual({
            path:        '/calendars/testuser/default/',
            displayName: 'Personal Calendar',
            color:       undefined,
            description: undefined,
        });
        expect(result[1]).toEqual({
            path:        '/calendars/testuser/work/',
            displayName: 'Work',
            color:       '#ff0000',
            description: 'Work calendar',
        });
    });

    test('uses url as displayName when displayName is missing', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [
            { url: '/calendars/testuser/default/' },
        ]);

        const client = createClient();
        const result = await client.discoverCalendars('https://caldav.example.com', 'user', 'pass');

        expect(result[0]?.displayName).toBe('/calendars/testuser/default/');
    });

    test.each(['', ' ', '  \t\n '])('uses url as displayName when displayName is empty or whitespace-only (%j)', async (displayName) => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [
            { url: '/calendars/testuser/default/', displayName },
        ]);

        const result = await createClient().discoverCalendars('https://caldav.example.com', 'user', 'pass');

        expect(result[0]?.displayName).toBe('/calendars/testuser/default/');
    });

    test('keeps a single-character displayName', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [
            { url: '/calendars/testuser/default/', displayName: 'W' },
        ]);

        const result = await createClient().discoverCalendars('https://caldav.example.com', 'user', 'pass');

        expect(result[0]?.displayName).toBe('W');
    });

    test('keeps a non-empty displayName untrimmed', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [
            { url: '/calendars/testuser/default/', displayName: ' Work ' },
        ]);

        const result = await createClient().discoverCalendars('https://caldav.example.com', 'user', 'pass');

        expect(result[0]?.displayName).toBe(' Work ');
    });

    test('calls createDAVClient with correct params', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => []);

        const client = createClient();
        await client.discoverCalendars('https://caldav.example.com', 'myuser', 'mypass');

        expect(mockCreateDAVClient).toHaveBeenCalledWith({
            serverUrl:          'https://caldav.example.com',
            credentials:        { username: 'myuser', password: 'mypass' },
            authMethod:         'Basic',
            defaultAccountType: 'caldav',
            fetchOptions:       { signal: expect.any(AbortSignal) },
        });
    });

    test('throws CaldavAuthError when createDAVClient fails', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<never> => {
            throw new Error('Connection refused');
        });

        const client = createClient();
        await expect(
            client.discoverCalendars('https://bad.example.com', 'user', 'pass')
        ).rejects.toBeInstanceOf(CaldavAuthError);
    });

    test('a failed connection keeps its cause, and leaves the URL and the user name out of its message and context', async () => {
        const failure = new Error('Connection refused');
        mockCreateDAVClient.mockImplementation(async (): Promise<never> => {
            throw failure;
        });

        const client = createClient();
        let thrown: unknown;
        try {
            await client.discoverCalendars('https://bad.example.com', 'secret-user', 'pass');
        } catch (e) {
            thrown = e;
        }

        expect(thrown).toBeInstanceOf(CaldavAuthError);
        const err = thrown as CaldavAuthError;
        expect(err.message).toBe('Failed to connect to CalDAV server');
        expect(err.context).toBeUndefined();
        expect(err.cause).toBe(failure);
        expect(readerText(err)).toBe('Failed to connect to CalDAV server: https://bad.example.com');
    });

    test('labels discover-calendar timeouts as fetchCalendars', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation((): Promise<never> => new Promise(() => {}));

        jest.useFakeTimers();
        const client = createClient({ timeoutMs: 50 });
        const pending = client.discoverCalendars('https://caldav.example.com', 'user', 'pass');
        await drainMicrotasks();
        jest.advanceTimersByTime(50);
        await expect(pending)
            .rejects.toMatchObject({ context: { operation: 'fetchCalendars' } });
    });
});

// ---------------------------------------------------------------------------
// getEvents
// ---------------------------------------------------------------------------

describe('CalDAVClient.getEvents', () => {
    beforeEach(() => {
        mockCreateDAVClient.mockReset();
        mockFetchCalendars.mockReset();
        mockFetchCalendarObjects.mockReset();

        mockLogger.debug.mockClear();
        mockLogger.error.mockClear();
        mockLogger.warn.mockClear();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    test('returns empty events and failed arrays for empty servers list', async () => {
        const client = createClient();
        const result = await client.getEvents([], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));
        expect(result).toEqual({ events: [], failed: [], unavailable: [] });
    });

    test('fetches independent calendars with at most two requests in flight', async () => {
        const firstGate = Promise.withResolvers<void>();
        const thirdStarted = Promise.withResolvers<void>();
        let active = 0;
        let maxActive = 0;
        const paths = ['/calendars/testuser/one/', '/calendars/testuser/two/', '/calendars/testuser/three/'];
        mockCreateDAVClient.mockImplementation(async () => mockDAVClient);
        mockFetchCalendars.mockImplementation(async () => paths.map(url => makeDAVCalendar({ url })));
        mockFetchCalendarObjects.mockImplementation(async (params) => {
            active++;
            maxActive = Math.max(maxActive, active);
            if(params?.calendar.url === paths[0]) {
                await firstGate.promise;
            }
            if(params?.calendar.url === paths[2]) {
                thirdStarted.resolve();
            }
            active--;
            return [];
        });
        const server = makeServer({ calendars: paths.map((calendarPath, index) => ({ calendarPath, label: `Calendar ${index}` })) });
        const client = createClient();
        const pending = client.getEvents([server], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));

        try {
            await Promise.race([
                thirdStarted.promise,
                drainMicrotasks(200).then(() => { throw new Error('third calendar did not start before the first completed'); }),
            ]);
            expect(maxActive).toBe(2);
        } finally {
            firstGate.resolve();
        }

        expect(await pending).toEqual({ events: [], failed: [], unavailable: [] });
        expect(mockFetchCalendarObjects).toHaveBeenCalledTimes(3);
    });

    test('labels each calendar\'s events with that calendar\'s own label', async () => {
        const pathOne = '/calendars/testuser/one/';
        const pathTwo = '/calendars/testuser/two/';
        mockCreateDAVClient.mockImplementation(async () => mockDAVClient);
        mockFetchCalendars.mockImplementation(async () => [pathOne, pathTwo].map(url => makeDAVCalendar({ url })));
        mockFetchCalendarObjects.mockImplementation(async params => [makeCalendarObject(params?.calendar.url ?? '')]);

        const server = makeServer({ calendars: [{ calendarPath: pathOne, label: 'One' }, { calendarPath: pathTwo, label: 'Two' }] });

        const { events } = await createClient().getEvents([server], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));

        // Both events share one start time, so the stable sort keeps calendar order.
        expect(events.map(event => [event.uid, event.calendarLabel])).toEqual([[pathOne, 'One'], [pathTwo, 'Two']]);
    });

    test('stops queued calendar fetches and returns after the first failure while another fetch is pending', async () => {
        const secondStarted = Promise.withResolvers<void>();
        const secondGate = Promise.withResolvers<Record<string, unknown>[]>();
        const paths = ['/calendars/testuser/one/', '/calendars/testuser/two/', '/calendars/testuser/three/'];
        mockCreateDAVClient.mockImplementation(async () => mockDAVClient);
        mockFetchCalendars.mockImplementation(async () => paths.map(url => makeDAVCalendar({ url })));
        mockFetchCalendarObjects.mockImplementation(async (params) => {
            if(params?.calendar.url === paths[0]) {
                await secondStarted.promise;
                throw new Error('first calendar failed');
            }
            if(params?.calendar.url === paths[1]) {
                secondStarted.resolve();
                return secondGate.promise;
            }
            throw new Error('queued calendar must not start');
        });
        const server = makeServer({ calendars: paths.map((calendarPath, index) => ({ calendarPath, label: `Calendar ${index}` })) });
        const client = createClient();
        const pending = client.getEvents([server], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));

        try {
            const result = await Promise.race([
                pending,
                drainMicrotasks(200).then(() => { throw new Error('server result waited for another in-flight calendar'); }),
            ]);
            expect(result).toEqual({ events: [], failed: [], unavailable: [0, 1, 2].map(index => ({ server: 'Test Server', calendar: `Calendar ${index}`, reason: REASON_OTHER })) });
            expect(mockFetchCalendarObjects).toHaveBeenCalledTimes(2);
            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        } finally {
            secondGate.resolve([]);
        }
        await drainMicrotasks();
        expect(mockFetchCalendarObjects).toHaveBeenCalledTimes(2);
    });

    test('orders mixed all-day, floating and timed events by the zone-independent sort key', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeDAVCalendar()]);
        mockFetchCalendarObjects.mockImplementation(async (): Promise<Record<string, unknown>[]> => [
            makeCalendarObject('timed', 'DTSTART:20250615T080000Z'),
            makeCalendarObject('floating', 'DTSTART:20250615T090000'),
            makeCalendarObject('all-day', 'DTSTART;VALUE=DATE:20250615'),
            makeCalendarObject('previous', 'DTSTART:20250614T230000Z'),
        ]);

        const { events } = await createClient().getEvents([makeServer()], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));

        expect(events.map(event => event.uid)).toEqual(['previous', 'all-day', 'floating', 'timed']);
    });

    test('sorts events by start time', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeDAVCalendar()]);
        mockFetchCalendarObjects.mockImplementation(async (): Promise<Record<string, unknown>[]> => [
            makeCalendarObject('event-2', 'DTSTART:20250615T160000Z'),
            makeCalendarObject('event-1', 'DTSTART:20250615T140000Z'),
        ]);

        const { events } = await createClient().getEvents([makeServer()], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));

        expect(events.map(event => event.uid)).toEqual(['event-1', 'event-2']);
    });

    test('preserves server order when events have equal start times', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeDAVCalendar()]);
        mockFetchCalendarObjects
                .mockImplementationOnce(async (): Promise<Record<string, unknown>[]> => [makeCalendarObject('first-server')])
                .mockImplementationOnce(async (): Promise<Record<string, unknown>[]> => [makeCalendarObject('second-server')]);
        const secondServer = makeServer({
            serverId:  '00000000-0000-0000-0000-000000000002' as CalendarServerEntry['serverId'],
            serverUrl: 'https://server2.example.com',
        });

        const result = await createClient().getEvents([makeServer(), secondServer], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));

        expect(result.events.map(event => event.uid)).toEqual(['first-server', 'second-server']);
        expect(mockCreateDAVClient).toHaveBeenCalledTimes(2);
    });

    test('preserves calendar-object order when events have equal start times', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeDAVCalendar()]);
        mockFetchCalendarObjects.mockImplementation(async (): Promise<Record<string, unknown>[]> => [
            makeCalendarObject('first'), makeCalendarObject('second'),
        ]);

        const result = await createClient().getEvents([makeServer()], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));

        expect(result.events.map(event => event.uid)).toEqual(['first', 'second']);
    });

    test('preserves every calendar result when concurrent fetches complete out of order', async () => {
        const firstFetch = Promise.withResolvers<Record<string, unknown>[]>();
        const paths = ['/calendars/testuser/first/', '/calendars/testuser/second/'];
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => paths.map(url => makeDAVCalendar({ url })));
        mockFetchCalendarObjects.mockImplementation(async (options) => {
            const calendar = options?.calendar;
            if(calendar === undefined) {
                throw new Error('Expected calendar fetch options');
            }
            if(calendar.url === paths[0]) {
                return firstFetch.promise;
            }
            firstFetch.resolve([makeCalendarObject('first')]);
            return [makeCalendarObject('second')];
        });

        const server = makeServer({ calendars: paths.map((calendarPath, index) => ({ calendarPath, label: `Calendar ${index}` })) });

        const result = await createClient().getEvents([server], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));

        expect(result.events.map(event => event.uid)).toHaveLength(2);
        expect(result.events.map(event => event.uid)).toEqual(expect.arrayContaining(['first', 'second']));
    });

    describe('calendar objects that cannot be read', () => {
        const ics = (...lines: string[]): string => ['BEGIN:VCALENDAR', 'BEGIN:VEVENT', ...lines, 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
        const at = (name: string, data: string) => ({ url: `https://caldav.example.com/calendars/testuser/default/${name}.ics`, data });
        const readable = (uid: string) => ics(`UID:${uid}`, 'DTSTART:20250615T140000Z', 'DTEND:20250615T150000Z');

        beforeEach(() => {
            mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
            mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeDAVCalendar()]);
        });

        const readFrom = async (servers: CalendarServerEntry[], ...objects: Record<string, unknown>[]): Promise<CalendarEventsResult> => {
            mockFetchCalendarObjects.mockImplementation(async (): Promise<Record<string, unknown>[]> => objects);
            return createClient().getEvents(servers, BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));
        };
        const read = async (...objects: Record<string, unknown>[]) => readFrom([makeServer()], ...objects);

        test.each([
            ['that makes the parser throw', ['UID:bad', 'DTSTART:20250615T140000Z', 'DTSTART:20250615T140000Z'], 'Error: duplicate DTSTART encountered, line=DTSTART:20250615T140000Z'],
            ['with two events that have no UID', ['DTSTART:20250615T140000Z', 'END:VEVENT', 'BEGIN:VEVENT', 'UID:', 'DTSTART:20250616T140000Z'], 'CaldavError: calendar object holds more than one event without a UID'],
        ])('an object %s fails alone, named by its calendar', async (_name, lines, reason) => {
            mockLogger.warn.mockClear();

            const result = await read(at('one', readable('one')), at('bad', ics(...lines)), at('two', readable('two')));

            expect(result.events.map(event => event.uid)).toEqual(['one', 'two']);
            expect(result.failed).toEqual([{ uid: expect.stringMatching(/^[0-9a-f]{64}$/), calendarLabel: 'Personal', reason }]);
            expect(result.unavailable).toEqual([]);
            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
            expect(mockLogger.warn).toHaveBeenCalledWith({ error: expect.any(Error), path: '/calendars/testuser/default/bad.ics' }, 'Failed to read calendar object; it will appear in failed[] for caller visibility');
        });

        const NO_EVENT = 'CaldavError: calendar object holds no complete event';

        test.each<[string, string | undefined, string]>([
            ['with no body', undefined, expect.stringContaining('TypeError')],
            ['with an empty body', '', NO_EVENT],
            ['that is a web page', '<!DOCTYPE html>\n<html><body>Service unavailable</body></html>', NO_EVENT],
            ['that is an empty calendar', 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR', NO_EVENT],
            ['that is cut off before the end of its event', readable('cut').split('\r\nEND:VEVENT')[0], NO_EVENT],
            ['with only a to-do', readable('todo').replaceAll('VEVENT', 'VTODO'), NO_EVENT],
        ])('an object %s fails under its own token instead of reading as empty', async (_name, data, reason) => {
            const before = await read(at('one', readable('one')));
            const after = await read({ ...at('one', ''), data }, at('two', readable('two')));

            expect(after.events.map(event => event.uid)).toEqual(['two']);
            expect(after.failed).toEqual([{ uid: before.events[0].objectId!, calendarLabel: 'Personal', reason }]);
        });

        describe('because of the repeat rule', () => {
            const REASON = 'the repeat rule (RRULE) of the event could not be read';
            const start = 'DTSTART:20250615T140000Z';
            const ZONE = ['BEGIN:VTIMEZONE', 'TZID:Zone', 'BEGIN:STANDARD', 'DTSTART:19701101T020000', 'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU', 'TZOFFSETFROM:-0700', 'TZOFFSETTO:-0800', 'END:STANDARD', 'END:VTIMEZONE'].join('\r\n');
            /** The object with a time zone, which has a repeat rule of its own, before its event. */
            const inZone = (data: string): string => data.replace('BEGIN:VEVENT', `${ZONE}\r\nBEGIN:VEVENT`);

            beforeEach(() => {
                // node-ical prints a line for each rule that it ignores.
                spyOn(console, 'warn').mockImplementation(() => undefined);
            });

            afterEach(() => {
                jest.restoreAllMocks();
            });

            test.each([
                ['an unknown day', 'RRULE:FREQ=DAILY;BYDAY=ZZ'],
                ['no frequency, in lower case', 'rrule:garbage'],
                ['no value', 'RRULE:'],
                ['no value, in lower case', 'rrule:'],
                ['a parameter', 'RRULE;X-A=1:FREQ=DAILY;BYDAY=ZZ'],
                ['a folded name', 'RR\r\n ULE:FREQ=DAILY;BYDAY=ZZ'],
                ['a name folded with LF and a tab', 'RR\n\tULE:FREQ=DAILY;BYDAY=ZZ'],
            ])('an event whose rule node-ical ignored fails, not only its other occurrences: %s', async (_name, rule) => {
                mockLogger.warn.mockClear();

                const result = await read(at('bad', ics('UID:bad', start, rule)), at('two', readable('two')));

                expect(result.events.map(event => event.uid)).toEqual(['two']);
                expect(result.failed).toEqual([{ uid: 'bad', reason: REASON }]);
                expect(mockLogger.warn.mock.calls).toEqual([[{ uid: 'bad', reason: REASON }, 'Failed to read recurring event; it will appear in failed[] for caller visibility']]);
            });

            test('an ignored rule is found after a rule of the time zone and an earlier folded line', async () => {
                const data = inZone(ics('UID:bad', start, 'DESCRIPTION:Long\r\n er', 'RR\r\n ULE:garbage'));
                const { events, failed } = await read(at('bad', data));
                expect(events).toEqual([]);
                expect(failed).toEqual([{ uid: 'bad', reason: REASON }]);
            });

            test('two events of one object whose rules node-ical ignored are both named, in their order', async () => {
                const { failed } = await read(at('bad', ics('UID:first', start, 'RRULE:garbage', 'END:VEVENT', 'BEGIN:VEVENT', 'UID:second', start, 'RRULE:garbage')));
                expect(failed.map(({ uid }) => uid)).toEqual(['first', 'second']);
            });

            test('an event without a UID whose rule node-ical ignored is named by its object and calendar', async () => {
                const { failed } = await read(at('bad', ics(start, 'RRULE:garbage')));
                expect(failed).toEqual([{ uid: expect.stringMatching(/^[0-9a-f]{64}$/), calendarLabel: 'Personal', reason: REASON }]);
            });

            test.each([
                ['of its time zone', inZone(readable('one'))],
                ['quoted in its description', ics('UID:one', start, 'DESCRIPTION:The old rule:\r\n RRULE:garbage')],
                ['named by another property', ics('UID:one', start, 'RRULE-NOTE:garbage')],
            ])('a one-off event does not fail because of a rule %s', async (_name, data) => {
                const result = await read(at('one', data));
                expect(result.events.map(event => event.uid)).toEqual(['one']);
                expect(result.failed).toEqual([]);
            });

            test('a readable series is expanded, and is no failure when it has no occurrence in the window', async () => {
                const result = await read(at('daily', ics('UID:daily', start, 'RRULE:FREQ=DAILY;COUNT=2')), at('past', ics('UID:past', 'DTSTART:20240615T140000Z', 'RRULE:FREQ=DAILY;COUNT=2')));
                expect(result.events.map(event => event.uid)).toEqual(['daily', 'daily']);
                expect(result.failed).toEqual([]);
            });
        });

        test('an event carries the token of its object, which also stands in for a missing UID', async () => {
            const first = await read(at('one', readable('one')), at('two', ics('DTSTART:20250615T140000Z')), at('three', ics('UID:', 'DTSTART:20250615T140000Z')), at('four', ics('DTSTART:20250615T140000Z', 'DTEND:20250615T130000Z')));
            const [one, two, three] = first.events;

            expect(first.events).toHaveLength(3);
            expect(one.uid).toBe('one');
            expect(two.uid).toBe(two.objectId!);
            expect(three.uid).toBe(three.objectId!);
            expect(first.failed).toEqual([{ uid: expect.any(String), calendarLabel: 'Personal', recurrenceId: undefined, reason: 'RangeError: Invalid timed calendar endpoints' }]);
            expect(new Set([one.objectId, two.uid, three.uid, first.failed[0].uid]).size).toBe(4);
        });

        test('an object keeps its token when it can no longer be read, or is listed at another host', async () => {
            const before = await read(at('one', readable('one')));
            const after = await read({ ...at('one', ics('UID:one', 'DTSTART:20250615T140000Z', 'DTSTART:20250615T140000Z')), url: 'https://p01-caldav.example.com/calendars/testuser/default/one.ics' });
            expect(after.failed[0].uid).toBe(before.events[0].objectId!);
        });

        test('objects at the same path in different accounts have different tokens', async () => {
            // The client caches by server id, so each needs its own.
            const serverId = (last: number) => `00000000-0000-0000-0000-00000000000${last}` as CalendarServerEntry['serverId'];
            const accounts = [makeServer(), makeServer({ serverId: serverId(2), username: 'other' }), makeServer({ serverId: serverId(3), serverUrl: 'https://caldav.example.org' })];
            const { events } = await readFrom(accounts, at('one', readable('one')));
            expect(new Set(events.map(event => event.objectId)).size).toBe(3);
        });

        test('objects whose URLs cannot be parsed have different tokens', async () => {
            const { events } = await read({ url: 'https://[', data: readable('one') }, { url: 'https://]', data: readable('two') });
            expect(new Set(events.map(event => event.objectId)).size).toBe(2);
        });
    });

    test('reports a registered calendar the server does not list as unavailable instead of dropping it silently', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [
            makeDAVCalendar({ url: '/calendars/testuser/OTHER/' }),
        ]);
        mockFetchCalendarObjects.mockImplementation(async (): Promise<Record<string, unknown>[]> => []);

        const client = createClient();
        const result = await client.getEvents([makeServer()], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));

        expect(mockFetchCalendarObjects).not.toHaveBeenCalled();
        expect(result).toEqual({
            events:      [],
            failed:      [],
            unavailable: [{ server: 'Test Server', calendar: 'Personal', reason: 'the server does not list this calendar at its registered path' }],
        });
        expect(mockLogger.warn).toHaveBeenCalledWith(
            { serverId: '00000000-0000-0000-0000-000000000001', calendars: 1 },
            'Registered calendars are not listed by the CalDAV server; reporting them as unavailable'
        );
    });

    test('reads the listed calendars and reports only the unlisted ones when a server lists some', async () => {
        const listed = '/calendars/testuser/listed/';
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeDAVCalendar({ url: listed })]);
        mockFetchCalendarObjects.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeCalendarObject('event-uid-1')]);

        const server = makeServer({ calendars: [
            { calendarPath: '/calendars/testuser/gone/', label: 'Gone' },
            { calendarPath: listed, label: 'Listed' },
            { calendarPath: '/calendars/testuser/also-gone/', label: 'Also gone' },
        ] });

        const result = await createClient().getEvents([server], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));

        expect(result.events.map(event => event.calendarLabel)).toEqual(['Listed']);
        expect(result.unavailable.map(entry => entry.calendar)).toEqual(['Gone', 'Also gone']);
        expect(mockLogger.warn).toHaveBeenCalledWith(
            { serverId: '00000000-0000-0000-0000-000000000001', calendars: 2 },
            'Registered calendars are not listed by the CalDAV server; reporting them as unavailable'
        );
    });

    test('logs no unlisted-calendar warning when the server lists every registered calendar', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeDAVCalendar()]);
        mockFetchCalendarObjects.mockImplementation(async (): Promise<Record<string, unknown>[]> => []);

        const result = await createClient().getEvents([makeServer()], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));

        expect(result).toEqual({ events: [], failed: [], unavailable: [] });
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test('matches a registered calendar URL to the calendar the server lists on another host by its path', async () => {
        // tsdav 2.5.2 resolves calendar hrefs against the account's calendar-home-set, which iCloud
        // serves from a partition host, while registrations made earlier stored caldav.icloud.com URLs.
        const listed = makeDAVCalendar({ url: 'https://p53-caldav.icloud.com/123/calendars/home/' });
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [listed]);
        mockFetchCalendarObjects.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeCalendarObject('event-uid-1')]);

        const server = makeServer({
            serverUrl: 'https://caldav.icloud.com',
            calendars: [{ calendarPath: 'https://caldav.icloud.com/123/calendars/home/', label: 'Home' }],
        });
        const start = BASE_DATE;
        const end = new Date('2025-06-18T12:00:00.000Z');

        const result = await createClient().getEvents([server], start, end);

        expect(mockFetchCalendarObjects).toHaveBeenCalledWith({ calendar: listed, timeRange: { start: start.toISOString(), end: end.toISOString() }, fetchOptions: { signal: expect.any(AbortSignal) } });
        expect(result.events.map(event => [event.uid, event.calendarLabel])).toEqual([['event-uid-1', 'Home']]);
        expect(result.unavailable).toEqual([]);
    });

    test('reads the calendar listed at the exact registered URL when another listed calendar on a different host shares its path', async () => {
        const otherHost = makeDAVCalendar({ url: 'https://p53-caldav.icloud.com/123/calendars/home/' });
        const exact = makeDAVCalendar({ url: 'https://caldav.icloud.com/123/calendars/home/' });
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [exact, otherHost]);
        mockFetchCalendarObjects.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeCalendarObject('event-uid-1')]);

        const server = makeServer({
            serverUrl: 'https://caldav.icloud.com',
            calendars: [{ calendarPath: 'https://caldav.icloud.com/123/calendars/home/', label: 'Home' }],
        });
        const start = BASE_DATE;
        const end = new Date('2025-06-18T12:00:00.000Z');

        const result = await createClient().getEvents([server], start, end);

        expect(mockFetchCalendarObjects).toHaveBeenCalledTimes(1);
        expect(mockFetchCalendarObjects).toHaveBeenCalledWith({ calendar: exact, timeRange: { start: start.toISOString(), end: end.toISOString() }, fetchOptions: { signal: expect.any(AbortSignal) } });
        expect(result.events.map(event => event.calendarLabel)).toEqual(['Home']);
        expect(result.unavailable).toEqual([]);
    });

    test('reports a registered calendar as unavailable instead of guessing when several listed calendars share its path and none matches exactly', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [
            makeDAVCalendar({ url: 'https://p53-caldav.icloud.com/123/calendars/home/' }),
            makeDAVCalendar({ url: 'https://p54-caldav.icloud.com/123/calendars/home/' }),
        ]);
        mockFetchCalendarObjects.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeCalendarObject('event-uid-1')]);

        const server = makeServer({
            serverUrl: 'https://caldav.icloud.com',
            calendars: [{ calendarPath: 'https://caldav.icloud.com/123/calendars/home/', label: 'Home' }],
        });

        const result = await createClient().getEvents([server], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));

        expect(mockFetchCalendarObjects).not.toHaveBeenCalled();
        expect(result).toEqual({
            events:      [],
            failed:      [],
            unavailable: [{ server: 'Test Server', calendar: 'Home', reason: 'the server lists more than one calendar at this path' }],
        });
    });

    test('keys the path fallback on the whole URL path, so listed URLs that differ only in the first character of an opaque path stay distinct', async () => {
        // Opaque paths (no leading slash) are the only URLs whose path does not start with "/"; a key that drops the first character would conflate these two listings.
        const wanted = makeDAVCalendar({ url: 'urn:ahome' });
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [wanted, makeDAVCalendar({ url: 'urn:bhome' })]);
        mockFetchCalendarObjects.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeCalendarObject('event-uid-1')]);

        const server = makeServer({ calendars: [{ calendarPath: 'tag:ahome', label: 'Home' }] });
        const start = BASE_DATE;
        const end = new Date('2025-06-18T12:00:00.000Z');

        const result = await createClient().getEvents([server], start, end);

        expect(mockFetchCalendarObjects).toHaveBeenCalledTimes(1);
        expect(mockFetchCalendarObjects).toHaveBeenCalledWith({ calendar: wanted, timeRange: { start: start.toISOString(), end: end.toISOString() }, fetchOptions: { signal: expect.any(AbortSignal) } });
        expect(result.unavailable).toEqual([]);
    });

    test('reports a malformed registered calendar path as unavailable and still reads its valid sibling', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeDAVCalendar()]);
        mockFetchCalendarObjects.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeCalendarObject('event-uid-1')]);

        const server = makeServer({ calendars: [
            { calendarPath: 'https://[', label: 'Broken' },
            { calendarPath: '/calendars/testuser/default/', label: 'Personal' },
        ] });

        const result = await createClient().getEvents([server], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));

        expect(result.events.map(event => event.calendarLabel)).toEqual(['Personal']);
        expect(result.unavailable).toEqual([{ server: 'Test Server', calendar: 'Broken', reason: 'the registered calendar path is not a valid URL' }]);
        expect(mockLogger.warn).not.toHaveBeenCalledWith(expect.anything(), 'Failed to fetch events from CalDAV server, continuing with partial results');
    });

    test('ignores a listed calendar whose URL cannot be parsed when falling back to path matching', async () => {
        const fallback = makeDAVCalendar({ url: 'https://p53-caldav.icloud.com/123/calendars/home/' });
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeDAVCalendar({ url: 'https://[' }), fallback]);
        mockFetchCalendarObjects.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeCalendarObject('event-uid-1')]);

        const server = makeServer({
            serverUrl: 'https://caldav.icloud.com',
            calendars: [{ calendarPath: 'https://caldav.icloud.com/123/calendars/home/', label: 'Home' }],
        });

        const result = await createClient().getEvents([server], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));

        expect(mockFetchCalendarObjects).toHaveBeenCalledTimes(1);
        expect(result.events.map(event => event.calendarLabel)).toEqual(['Home']);
        expect(result.unavailable).toEqual([]);
    });

    test.each([
        ['a timeout', new CaldavTimeoutError('timed out talking to https://alice:s3cr3t-token@caldav.example.com', { timeoutMs: 1 }), REASON_TIMEOUT],
        ['an authentication failure', new CaldavAuthError('Failed to connect to CalDAV server: https://alice:s3cr3t-token@caldav.example.com', { originalError: 's3cr3t-token' }), REASON_AUTH],
        ['any other error', new Error('upstream said: 500 s3cr3t-token https://alice:s3cr3t-token@caldav.example.com'), REASON_OTHER],
    ])('tells the model only a fixed reason when a server read fails with %s, while logging the full error', async (_name, error, reason) => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<never> => {
            throw error;
        });
        const server = makeServer({ serverUrl: 'https://alice:s3cr3t-token@caldav.example.com' });

        const result = await createClient().getEvents([server], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));

        expect(result.unavailable).toEqual([{ server: 'Test Server', calendar: 'Personal', reason }]);
        const told = JSON.stringify(result);
        expect(told).not.toContain('s3cr3t-token');
        expect(told).not.toContain('caldav.example.com');
        expect(mockLogger.warn).toHaveBeenCalledWith(
            { error, serverId: '00000000-0000-0000-0000-000000000001' },
            'Failed to fetch events from CalDAV server, continuing with partial results'
        );
    });

    test('prints neither the server URL nor a calendar name when a server cannot be read or does not list a calendar', async () => {
        const server = makeServer({ serverUrl: 'https://caldav.example.com/?token=s3cr3t-token', calendars: [{ calendarPath: '/gone/', label: 'Dear Alice' }] });
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockCreateDAVClient.mockImplementationOnce(async (): Promise<never> => {
            throw new TypeError('no answer from https://caldav.example.com/?token=s3cr3t-token');
        });
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => []);

        const client = createClient();
        await client.getEvents([server], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));
        await client.getEvents([server], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));

        expect(printedCalls('warn')).toEqual([
            '[WARN] Failed to fetch events from CalDAV server, continuing with partial results '
            + '{"error":{"name":"CaldavAuthError","code":"CALDAV_AUTH_ERROR","cause":{"name":"TypeError"},"message":"Failed to connect to CalDAV server"},"serverId":"00000000-0000-0000-0000-000000000001"}',
            '[WARN] {"serverId":"00000000-0000-0000-0000-000000000001","calendars":1} {"0":"Registered calendars are not listed by the CalDAV server; reporting them as unavailable"}',
        ]);
    });

    test('calls fetchCalendarObjects with correct timeRange', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [
            makeDAVCalendar(),
        ]);
        mockFetchCalendarObjects.mockImplementation(async (): Promise<Record<string, unknown>[]> => []);

        const client = createClient();
        const start = new Date('2025-06-10T00:00:00.000Z');
        const end   = new Date('2025-06-20T00:00:00.000Z');
        await client.getEvents([makeServer()], start, end);

        expect(mockFetchCalendarObjects).toHaveBeenCalledWith({
            calendar:     makeDAVCalendar(),
            timeRange:    { start: start.toISOString(), end: end.toISOString() },
            fetchOptions: { signal: expect.any(AbortSignal) },
        });
    });

    test('returns empty results on network error (partial failure)', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<never> => {
            throw withReaderText(new Error('own words'), 'Network error');
        });

        const client = createClient();
        const { events, unavailable } = await client.getEvents([makeServer()], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));
        expect(events).toEqual([]);
        expect(unavailable).toEqual([{ server: 'Test Server', calendar: 'Personal', reason: REASON_OTHER }]);
        expect(mockLogger.warn).toHaveBeenCalledWith(
            { error: expect.any(Error), serverId: '00000000-0000-0000-0000-000000000001' },
            expect.stringContaining('Failed to fetch')
        );
    });

    test('reports every registered calendar of a failed server as unavailable, beside a healthy server\'s events', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars
            .mockImplementationOnce(async (): Promise<never> => {
                throw 'socket hang up';
            })
            .mockImplementationOnce(async (): Promise<Record<string, unknown>[]> => [makeDAVCalendar()]);
        mockFetchCalendarObjects.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeCalendarObject('event-uid-1')]);

        const failing = makeServer({
            description: 'Failing',
            calendars:   [
                { calendarPath: '/calendars/testuser/a/', label: 'A' },
                { calendarPath: '/calendars/testuser/b/', label: 'B' },
            ],
        });
        const healthy = makeServer({ serverId: '00000000-0000-0000-0000-000000000002' as CalendarServerEntry['serverId'], description: 'Healthy' });

        const result = await createClient().getEvents([failing, healthy], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));

        expect(result.events.map(event => event.calendarLabel)).toEqual(['Personal']);
        expect(result.unavailable).toEqual([
            { server: 'Failing', calendar: 'A', reason: REASON_OTHER },
            { server: 'Failing', calendar: 'B', reason: REASON_OTHER },
        ]);
    });

    test('labels event-fetch calendar discovery timeouts as fetchCalendars', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation((): Promise<never> => new Promise(() => {}));

        jest.useFakeTimers();
        const client = createClient({ timeoutMs: 50 });
        const pending = client.getEvents([makeServer()], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));
        await drainMicrotasks();
        const signal = mockFetchCalendars.mock.calls[0]?.[0]?.fetchOptions?.signal;
        expect(signal?.aborted).toBe(false);
        jest.advanceTimersByTime(50);
        const { unavailable } = await pending;
        expect(signal?.aborted).toBe(true);
        const loggedError = (mockLogger.warn.mock.calls[0][0] as { error: CaldavTimeoutError }).error;
        expect(loggedError.context).toMatchObject({ operation: 'fetchCalendars' });
        expect(unavailable).toEqual([{ server: 'Test Server', calendar: 'Personal', reason: REASON_TIMEOUT }]);
    });

    test('returns empty results on auth error (partial failure)', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<never> => {
            throw new Error('401 Unauthorized');
        });

        const client = createClient();
        const { events } = await client.getEvents([makeServer()], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));
        expect(events).toEqual([]);
    });

    // -----------------------------------------------------------------------
    // Health registry events
    // -----------------------------------------------------------------------

    test('no health events emitted when registry not configured', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<never> => {
            throw withReaderText(new Error('own words'), 'Network error');
        });

        // Should not crash when no health registry: getEvents swallows the
        // fetch failure, returns empty results, and emits no health events.
        const client = createClient();
        const result = await client.getEvents([makeServer()], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));
        expect(result).toEqual({ events: [], failed: [], unavailable: [{ server: 'Test Server', calendar: 'Personal', reason: REASON_OTHER }] });
    });

    test('no CONNECTION_LOST until 3 consecutive server failures', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<never> => {
            throw withReaderText(new Error('own words'), 'Network error');
        });

        const { registry, sendEvent } = makeHealthRegistry();
        const client = createClient({ healthRegistry: registry });
        const server = makeServer();
        const end    = new Date('2025-06-18T12:00:00.000Z');

        // Two failures — below threshold
        await client.getEvents([server], BASE_DATE, end);
        await client.getEvents([server], BASE_DATE, end);

        expect(sendEvent).not.toHaveBeenCalledWith('caldav', expect.objectContaining({ type: 'CONNECTION_LOST' }));
    });

    test('emits CONNECTION_LOST after 3 consecutive server failures', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<never> => {
            throw withReaderText(new Error('own words'), 'Network error');
        });

        const { registry, sendEvent } = makeHealthRegistry();
        // Use 0ms TTL so each call re-fetches (no cache hits that bypass failure tracking)
        const client = createClient({ healthRegistry: registry, cacheTtlMs: 0 });
        const server = makeServer();
        const end    = new Date('2025-06-18T12:00:00.000Z');

        await client.getEvents([server], BASE_DATE, end); // failure 1
        await client.getEvents([server], BASE_DATE, end); // failure 2
        await client.getEvents([server], BASE_DATE, end); // failure 3 — threshold

        expect(sendEvent).toHaveBeenCalledWith('caldav', expect.objectContaining({
            type:  'CONNECTION_LOST',
            error: 'Network error',
        }));
    });

    test('emits CONNECT_SUCCESS after recovery from 3+ failures', async () => {
        let fetchCalendarsCallCount = 0;
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => {
            fetchCalendarsCallCount++;
            if(fetchCalendarsCallCount <= 3) {
                throw withReaderText(new Error('own words'), 'Network error');
            }
            return [makeDAVCalendar()];
        });
        mockFetchCalendarObjects.mockImplementation(async (): Promise<Record<string, unknown>[]> => []);

        const { registry, sendEvent } = makeHealthRegistry();
        const client = createClient({ healthRegistry: registry, cacheTtlMs: 0 });
        const server = makeServer();
        const end    = new Date('2025-06-18T12:00:00.000Z');

        await client.getEvents([server], BASE_DATE, end); // failure 1
        await client.getEvents([server], BASE_DATE, end); // failure 2
        await client.getEvents([server], BASE_DATE, end); // failure 3 — CONNECTION_LOST emitted
        await client.getEvents([server], BASE_DATE, end); // success — CONNECT_SUCCESS emitted

        expect(sendEvent).toHaveBeenCalledWith('caldav', expect.objectContaining({ type: 'CONNECTION_LOST' }));
        expect(sendEvent).toHaveBeenCalledWith('caldav', { type: 'CONNECT_SUCCESS' });
    });

    test('a recovery resets the failure streak before counting later failures', async () => {
        let shouldFail = true;
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => {
            if(shouldFail) {
                throw withReaderText(new Error('own words'), 'Network error');
            }
            return [];
        });
        const { registry, sendEvent } = makeHealthRegistry();
        const client = createClient({ healthRegistry: registry, cacheTtlMs: 0 });
        const server = makeServer();
        const end = new Date('2025-06-18T12:00:00.000Z');

        await client.getEvents([server], BASE_DATE, end);
        await client.getEvents([server], BASE_DATE, end);
        await client.getEvents([server], BASE_DATE, end);
        shouldFail = false;
        await client.getEvents([server], BASE_DATE, end);
        sendEvent.mockClear();
        shouldFail = true;
        await client.getEvents([server], BASE_DATE, end);
        await client.getEvents([server], BASE_DATE, end);
        expect(sendEvent).not.toHaveBeenCalledWith('caldav', expect.objectContaining({ type: 'CONNECTION_LOST' }));
        await client.getEvents([server], BASE_DATE, end);
        expect(sendEvent).toHaveBeenCalledWith('caldav', expect.objectContaining({ type: 'CONNECTION_LOST' }));
    });

    test('no CONNECT_SUCCESS on success when no prior failures', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [
            makeDAVCalendar(),
        ]);
        mockFetchCalendarObjects.mockImplementation(async (): Promise<Record<string, unknown>[]> => []);

        const { registry, sendEvent } = makeHealthRegistry();
        const client = createClient({ healthRegistry: registry, cacheTtlMs: 0 });
        const server = makeServer();

        await client.getEvents([server], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));

        // No CONNECT_SUCCESS when already online (no failures tracked)
        expect(sendEvent).not.toHaveBeenCalledWith('caldav', { type: 'CONNECT_SUCCESS' });
    });

    test('CONNECTION_LOST stringifies a non-Error failure value', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<never> => {
            // Non-Error rejection: exercises the String(error) fallback in the health event payload
            throw 'socket hang up';
        });

        const { registry, sendEvent } = makeHealthRegistry();
        const client = createClient({ healthRegistry: registry, cacheTtlMs: 0 });
        const server = makeServer();
        const end    = new Date('2025-06-18T12:00:00.000Z');

        await client.getEvents([server], BASE_DATE, end);
        await client.getEvents([server], BASE_DATE, end);
        await client.getEvents([server], BASE_DATE, end);

        expect(sendEvent).toHaveBeenCalledWith('caldav', { type: 'CONNECTION_LOST', error: 'socket hang up' });
    });
});

// ---------------------------------------------------------------------------
// Cache behavior
// ---------------------------------------------------------------------------

describe('CalDAVClient cache', () => {
    beforeEach(() => {
        mockCreateDAVClient.mockReset();
        mockFetchCalendars.mockReset();
        mockFetchCalendarObjects.mockReset();

        mockLogger.debug.mockClear();
        mockLogger.error.mockClear();
        mockLogger.warn.mockClear();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    test('second call within TTL hits cache and does not re-fetch', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeDAVCalendar()]);
        mockFetchCalendarObjects.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeCalendarObject('event-1')]);
        const end = new Date('2025-06-18T00:00:00.000Z');
        const client = createClient();

        const first  = await client.getEvents([makeServer()], BASE_DATE, end);
        const second = await client.getEvents([makeServer()], BASE_DATE, end);

        expect(mockFetchCalendars).toHaveBeenCalledTimes(1);
        expect(second.events.map(event => event.uid)).toEqual(['event-1']);
        expect(second).toEqual(first);
    });

    test('default options cache expires at exactly 300000ms', async () => {
        jest.useFakeTimers();
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => []);
        const client = createClient({});
        const server = makeServer();
        const end = new Date('2025-06-18T12:00:00.000Z');

        await client.getEvents([server], BASE_DATE, end);
        jest.advanceTimersByTime(299_999);
        await client.getEvents([server], BASE_DATE, end);
        expect(mockFetchCalendars).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(1);
        await client.getEvents([server], BASE_DATE, end);
        expect(mockFetchCalendars).toHaveBeenCalledTimes(2);
    });

    test('a cache hit preserves the calendars the server did not list', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeDAVCalendar({ url: '/calendars/testuser/OTHER/' })]);
        const start  = new Date('2025-06-15T00:00:00.000Z');
        const end    = new Date('2025-06-18T00:00:00.000Z');
        const client = createClient();

        await client.getEvents([makeServer()], start, end);
        const second = await client.getEvents([makeServer()], start, end);

        expect(mockFetchCalendars).toHaveBeenCalledTimes(1);
        expect(second.unavailable).toEqual([{ server: 'Test Server', calendar: 'Personal', reason: 'the server does not list this calendar at its registered path' }]);
    });

    test('unavailable calendars keep server order across fresh, cached and failed servers', async () => {
        const unlisted = async (): Promise<Record<string, unknown>[]> => [makeDAVCalendar({ url: '/calendars/testuser/OTHER/' })];
        const failure = async (): Promise<never> => {
            throw withReaderText(new Error('own words'), 'Network error');
        };
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars
            .mockImplementationOnce(unlisted) // primes the cache for 'Cached'
            .mockImplementationOnce(unlisted) // 'First'
            .mockImplementationOnce(failure) // 'Failing'
            .mockImplementationOnce(unlisted); // 'Last'
        const serverNamed = (description: string, index: number): CalendarServerEntry => makeServer({
            serverId: `00000000-0000-0000-0000-00000000000${index}` as CalendarServerEntry['serverId'],
            description,
        });
        const cached = serverNamed('Cached', 1);
        const start  = new Date('2025-06-15T00:00:00.000Z');
        const end    = new Date('2025-06-18T00:00:00.000Z');
        const client = createClient();
        await client.getEvents([cached], start, end);

        const result = await client.getEvents([serverNamed('First', 2), cached, serverNamed('Failing', 3), serverNamed('Last', 4)], start, end);

        expect(result.unavailable.map(entry => entry.server)).toEqual(['First', 'Cached', 'Failing', 'Last']);
    });

    test('a cache hit preserves the failures of the read', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeDAVCalendar()]);
        mockFetchCalendarObjects.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeCalendarObject('bad-event', 'DTSTART:garbage')]);
        const end = new Date('2025-06-18T00:00:00.000Z');
        const client = createClient();

        const first  = await client.getEvents([makeServer()], BASE_DATE, end);
        const second = await client.getEvents([makeServer()], BASE_DATE, end);

        expect(first.failed.map(failure => failure.uid)).toEqual(['bad-event']);
        expect(second.failed).toEqual(first.failed);
        expect(mockFetchCalendars).toHaveBeenCalledTimes(1);
    });

    test('a later cached server keeps its equal-time event after an earlier fresh server event', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeDAVCalendar()]);
        mockFetchCalendarObjects
                .mockImplementationOnce(async (): Promise<Record<string, unknown>[]> => [makeCalendarObject('cached-second')])
                .mockImplementationOnce(async (): Promise<Record<string, unknown>[]> => [makeCalendarObject('fresh-first')]);
        const cachedServer = makeServer({
            serverId:  '00000000-0000-0000-0000-000000000002' as CalendarServerEntry['serverId'],
            serverUrl: 'https://cached.example.com',
        });
        const client = createClient();
        const end = new Date('2025-06-18T12:00:00.000Z');

        await client.getEvents([cachedServer], BASE_DATE, end);
        const result = await client.getEvents([makeServer(), cachedServer], BASE_DATE, end);

        expect(result.events.map(event => event.uid)).toEqual(['fresh-first', 'cached-second']);
    });

    test('a later cached server keeps its failure after an earlier fresh server failure', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeDAVCalendar()]);
        mockFetchCalendarObjects
                .mockImplementationOnce(async (): Promise<Record<string, unknown>[]> => [makeCalendarObject('cached-failure', 'DTSTART:garbage')])
                .mockImplementationOnce(async (): Promise<Record<string, unknown>[]> => [makeCalendarObject('fresh-failure', 'DTSTART:garbage')]);
        const cachedServer = makeServer({
            serverId:  '00000000-0000-0000-0000-000000000002' as CalendarServerEntry['serverId'],
            serverUrl: 'https://cached.example.com',
        });
        const client = createClient();
        const end = new Date('2025-06-18T12:00:00.000Z');

        await client.getEvents([cachedServer], BASE_DATE, end);
        const result = await client.getEvents([makeServer(), cachedServer], BASE_DATE, end);

        expect(result.failed.map(failure => failure.uid)).toEqual(['fresh-failure', 'cached-failure']);
    });

    test('expired cache re-fetches', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [
            makeDAVCalendar(),
        ]);
        mockFetchCalendarObjects.mockImplementation(async (): Promise<Record<string, unknown>[]> => []);

        const start = new Date('2025-06-15T00:00:00.000Z');
        const end   = new Date('2025-06-18T00:00:00.000Z');
        const client = createClient({ cacheTtlMs: 0 }); // 0ms TTL — immediately expired

        await client.getEvents([makeServer()], start, end);
        await client.getEvents([makeServer()], start, end);

        // Should have fetched twice since TTL is 0
        expect(mockFetchCalendars).toHaveBeenCalledTimes(2);
    });

    describe('separates', () => {
        const START = new Date('2025-06-15T09:00:00.000Z');
        const END = new Date('2025-06-15T09:30:00.000Z');
        const withPaths = (...paths: string[]) => makeServer({ calendars: paths.map(calendarPath => ({ calendarPath, label: 'Label' })) });
        type Read = [server: CalendarServerEntry, start: Date, end: Date];

        test.each<[string, Read, Read]>([
            ['ranges whose ends are in the same hour', [makeServer(), START, END], [makeServer(), START, new Date('2025-06-15T09:59:00.000Z')]],
            ['ranges that start a millisecond apart', [makeServer(), START, END], [makeServer(), new Date('2025-06-15T09:00:00.001Z'), END]],
            ['server ids that differ only in case', [makeServer({ serverId: createCalendarServerId('aabbccdd-1111-4222-8333-444455556666') }), START, END], [makeServer({ serverId: createCalendarServerId('AABBCCDD-1111-4222-8333-444455556666') }), START, END]],
            ['server URLs that differ only in case', [makeServer({ serverUrl: 'https://example.com/CalDAV' }), START, END], [makeServer({ serverUrl: 'https://example.com/caldav' }), START, END]],
            ['other calendars of one server', [withPaths('/a'), START, END], [withPaths('/b'), START, END]],
            ['calendar paths that contain a comma', [withPaths('a', 'b,c'), START, END], [withPaths('a,b', 'c'), START, END]],
        ])('%s', async (_name, first, second) => {
            mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
            mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => []);
            const client = createClient();
            await client.getEvents([first[0]], first[1], first[2]);
            await client.getEvents([second[0]], second[1], second[2]);
            expect(mockFetchCalendars).toHaveBeenCalledTimes(2);
            await client.getEvents([first[0]], first[1], first[2]);
            await client.getEvents([second[0]], second[1], second[2]);
            expect(mockFetchCalendars).toHaveBeenCalledTimes(2);
        });
    });

    test('a read does not get the answer of an earlier read of a shorter range', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeDAVCalendar()]);
        mockFetchCalendarObjects
                .mockImplementationOnce(async (): Promise<Record<string, unknown>[]> => [])
                .mockImplementationOnce(async (): Promise<Record<string, unknown>[]> => [makeCalendarObject('at-0945', 'DTSTART:20250615T094500Z')]);
        const client = createClient();
        const start = new Date('2025-06-15T09:00:00.000Z');

        await client.getEvents([makeServer()], start, new Date('2025-06-15T09:30:00.000Z'));
        const { events } = await client.getEvents([makeServer()], start, new Date('2025-06-15T09:59:00.000Z'));

        expect(events.map(event => event.uid)).toEqual(['at-0945']);
    });

    test('a read drops every expired result, not only its own', async () => {
        jest.useFakeTimers();
        jest.setSystemTime(BASE_DATE);
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => []);
        const client = createClient();
        const end = new Date('2025-06-18T12:00:00.000Z');
        await client.getEvents([makeServer()], BASE_DATE, end);
        jest.setSystemTime(BASE_DATE.getTime() + 300_000);
        await client.getEvents([makeServer({ serverUrl: 'https://other.example.com' })], BASE_DATE, end);

        // With the clock set back, only a result that is gone is read again.
        jest.setSystemTime(BASE_DATE);
        await client.getEvents([makeServer()], BASE_DATE, end);

        expect(mockFetchCalendars).toHaveBeenCalledTimes(3);
    });

    test('a result that expires while an earlier server is read is read again', async () => {
        jest.useFakeTimers();
        jest.setSystemTime(BASE_DATE);
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => []);
        const client = createClient();
        const end = new Date('2025-06-18T12:00:00.000Z');
        const cached = makeServer({ serverUrl: 'https://cached.example.com' });
        await client.getEvents([cached], BASE_DATE, end);
        jest.setSystemTime(BASE_DATE.getTime() + 299_000);
        mockFetchCalendars.mockImplementationOnce(async (): Promise<Record<string, unknown>[]> => {
            jest.setSystemTime(BASE_DATE.getTime() + 304_000);
            return [];
        });

        await client.getEvents([makeServer(), cached], BASE_DATE, end);

        expect(mockFetchCalendars).toHaveBeenCalledTimes(3);
    });

    test.each([
        ['start', new Date(Number.NaN), BASE_DATE],
        ['end', BASE_DATE, new Date(Number.NaN)],
    ])('an invalid %s date rejects', async (_name, start, end) => {
        await expect(createClient().getEvents([makeServer()], start, end)).rejects.toThrow(RangeError);
    });
});

// ---------------------------------------------------------------------------
// getContextEvents
// ---------------------------------------------------------------------------

describe('CalDAVClient.getContextEvents', () => {
    beforeEach(() => {
        mockCreateDAVClient.mockReset();
        mockFetchCalendars.mockReset();
        mockFetchCalendarObjects.mockReset();

        mockLogger.debug.mockClear();
        mockLogger.error.mockClear();
        mockLogger.warn.mockClear();
    });

    test.each([
        ['on the hour', '2025-06-15T12:00:00.000Z', '2025-06-14T11:00:00.000Z', '2025-06-18T12:00:00.000Z'],
        ['within an hour, widened to full hours', '2025-06-15T12:20:00.000Z', '2025-06-14T11:00:00.000Z', '2025-06-18T13:00:00.000Z'],
    ])('reads from 25 hours ago, the length of the longest local day, to 3 days in the future: %s', async (_name, now, start, end) => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [makeDAVCalendar()]);
        mockFetchCalendarObjects.mockImplementation(async (): Promise<Record<string, unknown>[]> => []);

        await createClient().getContextEvents([makeServer()], new Date(now));

        expect(mockFetchCalendarObjects).toHaveBeenCalledTimes(1);
        expect(mockFetchCalendarObjects).toHaveBeenCalledWith({ calendar: makeDAVCalendar(), timeRange: { start, end }, fetchOptions: { signal: expect.any(AbortSignal) } });
    });

    test('reads within one hour share a cached result, and the next hour does not', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => []);
        const client = createClient();

        await client.getContextEvents([makeServer()], new Date('2025-06-15T12:56:00.000Z'));
        await client.getContextEvents([makeServer()], new Date('2025-06-15T12:59:59.999Z'));
        expect(mockFetchCalendars).toHaveBeenCalledTimes(1);
        await client.getContextEvents([makeServer()], new Date('2025-06-15T13:00:01.000Z'));
        expect(mockFetchCalendars).toHaveBeenCalledTimes(2);
    });
});

// ---------------------------------------------------------------------------
// Timeout behavior
// ---------------------------------------------------------------------------

describe('CalDAVClient timeout', () => {
    beforeEach(() => {
        mockCreateDAVClient.mockReset();
        mockFetchCalendars.mockReset();
        mockFetchCalendarObjects.mockReset();

        mockLogger.debug.mockClear();
        mockLogger.error.mockClear();
        mockLogger.warn.mockClear();
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    test('the default timeout fires at exactly 15000ms', async () => {
        mockCreateDAVClient.mockImplementation((): Promise<never> => new Promise(() => {}));
        const pending = createClient().discoverCalendars('https://caldav.example.com', 'user', 'pass');
        let settled = false;
        void pending.catch(() => {
            settled = true;
        });

        jest.advanceTimersByTime(14_999);
        await drainMicrotasks();
        try {
            expect(settled).toBe(false);
            jest.advanceTimersByTime(1);
            await drainMicrotasks();
            expect(settled).toBe(true);
        } finally {
            jest.advanceTimersByTime(1);
        }
        await expect(pending).rejects.toBeInstanceOf(CaldavTimeoutError);
    });

    test('an explicit options timeout of 0 is honoured rather than replaced by the 15000ms default', async () => {
        mockCreateDAVClient.mockImplementation((): Promise<never> => new Promise(() => {}));
        const pending = createClient({ timeoutMs: 0 }).discoverCalendars('https://caldav.example.com', 'user', 'pass');
        let settled = false;
        void pending.catch(() => {
            settled = true;
        });

        jest.advanceTimersByTime(0);
        await drainMicrotasks();
        try {
            expect(settled).toBe(true);
        } finally {
            jest.advanceTimersByTime(15_000);
        }
        await expect(pending).rejects.toBeInstanceOf(CaldavTimeoutError);
    });

    test('uses the real client factory by default', async () => {
        // 'not a url' cannot be fetched, so the real tsdav fails locally with no network traffic.
        await expect(new CalDAVClient({}).discoverCalendars('not a url', 'user', 'pass')).rejects.toBeInstanceOf(CaldavAuthError);
        expect(mockCreateDAVClient).not.toHaveBeenCalled();
    });

    test('reports the deadline error even if aborting the connection rejects the transport', async () => {
        const transport = Promise.withResolvers<never>();
        const onAbort = mock(() => transport.reject(new Error('transport aborted')));
        mockCreateDAVClient.mockImplementation((params) => {
            params?.fetchOptions?.signal?.addEventListener('abort', onAbort, { once: true });
            return transport.promise;
        });

        const client = createClient({ timeoutMs: 50 });
        const promise = client.discoverCalendars('https://caldav.example.com', 'user', 'pass');
        const signal = mockCreateDAVClient.mock.calls[0]?.[0]?.fetchOptions?.signal;
        expect(signal?.aborted).toBe(false);
        jest.advanceTimersByTime(50);
        expect(signal?.aborted).toBe(true);
        expect(signal?.reason).toBeInstanceOf(CaldavTimeoutError);
        expect(onAbort).toHaveBeenCalledTimes(1);
        await expect(promise).rejects.toBe(signal?.reason);
    });

    test('CaldavTimeoutError has correct context for connect timeout', async () => {
        mockCreateDAVClient.mockImplementation(
            (): Promise<never> => new Promise(() => {})
        );

        const client = createClient({ timeoutMs: 50 });
        const promise = client.discoverCalendars('https://caldav.example.com', 'user', 'pass');
        jest.advanceTimersByTime(50);
        let thrown: unknown;
        try {
            await promise;
        } catch (e) {
            thrown = e;
        }

        expect(thrown).toBeInstanceOf(CaldavTimeoutError);
        const err = thrown as CaldavTimeoutError;
        expect(err.context).toMatchObject({ timeoutMs: 50, operation: 'connect' });
        expect(err.message).toContain('50ms');
        expect(err.message).toContain('connect');
    });

    test('throws CaldavTimeoutError when fetchCalendars hangs', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(
            (): Promise<never> => new Promise(() => {})
        );

        const client = createClient({ timeoutMs: 50 });
        const promise = client.discoverCalendars('https://caldav.example.com', 'user', 'pass');
        // Drain microtasks to let createDAVClient resolve and its withTimeout chain complete,
        // so that discoverCalendars reaches the fetchCalendars withTimeout and registers its timer
        await drainMicrotasks(10);
        const signal = mockFetchCalendars.mock.calls[0]?.[0]?.fetchOptions?.signal;
        expect(signal?.aborted).toBe(false);
        jest.advanceTimersByTime(50);
        await expect(promise).rejects.toBeInstanceOf(CaldavTimeoutError);
        expect(signal?.aborted).toBe(true);
    });

    test('throws CaldavTimeoutError when fetchCalendarObjects hangs in getEvents', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => [
            { url: '/calendars/testuser/default/', displayName: 'Personal Calendar' },
        ]);
        mockFetchCalendarObjects.mockImplementation(
            (): Promise<never> => new Promise(() => {})
        );

        const client = createClient({ timeoutMs: 50 });
        const server = makeServer();
        // getEvents catches errors per-server, so this should not throw but log warning
        const resultPromise = client.getEvents([server], BASE_DATE, new Date('2025-06-18T12:00:00.000Z'));
        // Drain microtasks to let createDAVClient and fetchCalendars resolve through their withTimeout chains
        // before fetchCalendarObjects withTimeout registers its timer
        await drainMicrotasks(20);
        const signal = mockFetchCalendarObjects.mock.calls[0]?.[0]?.fetchOptions?.signal;
        expect(signal?.aborted).toBe(false);
        jest.advanceTimersByTime(50);
        const result = await resultPromise;
        expect(signal?.aborted).toBe(true);
        expect(result).toEqual({ events: [], failed: [], unavailable: [{ server: 'Test Server', calendar: 'Personal', reason: REASON_TIMEOUT }] });
        expect(mockLogger.warn).toHaveBeenCalledWith(
            { error: expect.any(CaldavTimeoutError), serverId: server.serverId },
            'Failed to fetch events from CalDAV server, continuing with partial results'
        );
        const loggedError = (mockLogger.warn.mock.calls[0][0] as { error: CaldavTimeoutError }).error;
        expect(loggedError.context).toMatchObject({ timeoutMs: 50, operation: 'fetchCalendarObjects' });
        expect(loggedError.message).toContain('fetchCalendarObjects');
    });

    test('does not timeout when operations complete quickly', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => []);

        const client = createClient({ timeoutMs: 5000 });
        const result = await client.discoverCalendars('https://caldav.example.com', 'user', 'pass');
        expect(result).toEqual([]);
    });

    test('clears timeout timer on successful operation', async () => {
        mockCreateDAVClient.mockImplementation(async (): Promise<typeof mockDAVClient> => mockDAVClient);
        mockFetchCalendars.mockImplementation(async (): Promise<Record<string, unknown>[]> => []);

        const client = createClient({ timeoutMs: 5000 });
        // Should not leak timers: the connect + fetchCalendars withTimeout
        // wrappers both clear their timer in finally on success.
        const result = await client.discoverCalendars('https://caldav.example.com', 'user', 'pass');
        expect(result).toEqual([]);
        // If a timer wasn't cleared it would remain pending and fire after the test.
        expect(jest.getTimerCount()).toBe(0);
    });
});
