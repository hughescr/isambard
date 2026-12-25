import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { printedCalls } from '../../../helpers/printed-log';
import { mockLogger } from '../../../setup';
import { CaldavError } from '@/errors';
import type { CalendarServerEntry } from '@/integrations/caldav/calendar-registry/types';
import { CalDAVClient, type CalDAVClientDependencies } from '@/integrations/caldav/client';
import { createCalendarTimeRange, type CalendarEventsResult } from '@/integrations/caldav/types';

/** How the client reads real calendar text through the real node-ical; only the DAV transport is a double. */

const CALENDAR_URL = 'https://caldav.example.com/calendars/default/';
const SERVER: CalendarServerEntry = {
    serverId:    '00000000-0000-0000-0000-000000000001' as CalendarServerEntry['serverId'],
    description: 'Test Server',
    serverUrl:   'https://caldav.example.com',
    username:    'testuser',
    password:    'testpass',
    calendars:   [{ calendarPath: CALENDAR_URL, label: 'Personal' }],
};
const LOS_ANGELES = 'America/Los_Angeles';

/** A window without a clock change in it. */
const JUNE = { from: '2025-06-14T00:00:00Z', to: '2025-06-20T00:00:00Z' };
/** Daylight saving time starts in Los Angeles on 8 March 2026. */
const MARCH = { from: '2026-03-01T00:00:00Z', to: '2026-03-31T00:00:00Z' };

const START = 'DTSTART:20250615T140000Z';
const END = 'DTEND:20250615T150000Z';

const vevent = (...lines: string[]): string => ['BEGIN:VEVENT', ...lines, 'END:VEVENT'].join('\r\n');
const vcalendar = (...components: string[]): string => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...components, 'END:VCALENDAR'].join('\r\n');

/** Reads one calendar object that holds `components`. */
async function read(window: { from: string, to: string }, ...components: string[]): Promise<CalendarEventsResult> {
    const dav = {
        fetchCalendars:       async () => [{ url: CALENDAR_URL }],
        fetchCalendarObjects: async () => [{ url: `${CALENDAR_URL}object.ics`, data: vcalendar(...components) }],
    };
    const dependencies: CalDAVClientDependencies = {
        // boundary cast: the double implements only the two transport calls that the client makes
        createDAVClient: (async () => dav) as unknown as CalDAVClientDependencies['createDAVClient'],
    };
    return new CalDAVClient({ dependencies }).getEvents([SERVER], new Date(window.from), new Date(window.to));
}

/** The only event of a one-off meeting with these extra lines. */
async function readOne(...lines: string[]) {
    const { events, failed } = await read(JUNE, vevent('UID:one', START, END, ...lines));
    expect(failed).toEqual([]);
    expect(events).toHaveLength(1);
    return events[0];
}

const allDay = (start: string, endExclusive: string) => createCalendarTimeRange({ kind: 'all_day', start, endExclusive });
const floating = (start: string, end: string) => createCalendarTimeRange({ kind: 'floating', start, end });
const timed = (start: string, end: string, timezone?: string) => createCalendarTimeRange({ kind: 'timed', start: new Date(start), end: new Date(end), timezone });

describe('CalDAVClient reading real calendar text', () => {
    beforeEach(() => {
        // node-ical prints a line about a value that it cannot read.
        spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('the time of a one-off event', () => {
        test.each([
            ['dates', ['DTSTART;VALUE=DATE:20250615', 'DTEND;VALUE=DATE:20250617'], allDay('2025-06-15', '2025-06-17')],
            ['a date without an end', ['DTSTART;VALUE=DATE:20250615'], allDay('2025-06-15', '2025-06-16')],
            ['times without a zone', ['DTSTART:20250615T090000', 'DTEND:20250615T100000'], floating('2025-06-15T09:00:00', '2025-06-15T10:00:00')],
            ['UTC times', [START, END], timed('2025-06-15T14:00:00Z', '2025-06-15T15:00:00Z', 'Etc/UTC')],
            ['a UTC time without an end', [START], timed('2025-06-15T14:00:00Z', '2025-06-15T14:00:00Z', 'Etc/UTC')],
            ['times in a named zone', ['DTSTART;TZID=America/New_York:20250615T090000', 'DTEND;TZID=America/New_York:20250615T100000'], timed('2025-06-15T13:00:00Z', '2025-06-15T14:00:00Z', 'America/New_York')],
            ['ISO text, which the parser leaves as it is', ['DTSTART:2025-06-15T14:00:00.000Z', 'DTEND:2025-06-15T15:00:00.000Z'], timed('2025-06-15T14:00:00Z', '2025-06-15T15:00:00Z')],
            ['an end in ISO text after a parsed start', [START, 'DTEND:2025-06-15T15:00:00.000Z'], timed('2025-06-15T14:00:00Z', '2025-06-15T15:00:00Z')],
        ])('is read from %s', async (_name, lines, time) => {
            const { events, failed } = await read(JUNE, vevent('UID:one', ...lines));
            expect(failed).toEqual([]);
            expect(events.map(event => event.time)).toEqual([time]);
        });

        test.each([
            ['UTC times that end before they start', ['DTSTART:20250615T150000Z', 'DTEND:20250615T140000Z'], 'CaldavError: Invalid timed calendar endpoints'],
            ['times without a zone that end before they start', ['DTSTART:20250615T100000', 'DTEND:20250615T090000'], 'CaldavError: Floating end 2025-06-15T09:00:00 precedes start 2025-06-15T10:00:00'],
            ['dates that end before they start', ['DTSTART;VALUE=DATE:20250616', 'DTEND;VALUE=DATE:20250615'], 'CaldavError: All-day end 2025-06-15 must be after start 2025-06-16'],
            ['missing', [], 'CaldavError: Invalid timed calendar endpoints'],
            ['text that is no time', ['DTSTART:garbage', 'DTEND:garbage'], 'CaldavError: Invalid timed calendar endpoints'],
        ])('that is %s fails alone', async (_name, lines, reason) => {
            const { events, failed } = await read(JUNE, vevent('UID:bad', ...lines), vevent('UID:good', START, END));

            expect(events.map(event => event.uid)).toEqual(['good']);
            expect(failed).toEqual([{ uid: 'bad', recurrenceId: undefined, reason }]);
            expect(mockLogger.warn.mock.calls).toEqual([[{ uid: 'bad', error: expect.any(CaldavError) }, 'Failed to decode calendar event time; it will appear in failed[] for caller visibility']]);
            // The log prints everything an own error holds, so the times of the event must not be in it.
            expect(printedCalls('warn').join('\n')).not.toMatch(/2025|garbage/);
        });
    });

    describe('the details of an event', () => {
        test('are read from its properties', async () => {
            expect(await readOne('SUMMARY:Review', 'LOCATION:Room A', 'DESCRIPTION:Bring notes', 'STATUS:CONFIRMED', 'ATTENDEE:mailto:alice@example.com')).toEqual({
                uid:           'one',
                summary:       'Review',
                location:      'Room A',
                description:   'Bring notes',
                status:        'confirmed',
                attendees:     ['alice@example.com'],
                time:          timed('2025-06-15T14:00:00Z', '2025-06-15T15:00:00Z', 'Etc/UTC'),
                calendarLabel: 'Personal',
                objectId:      expect.stringMatching(/^[0-9a-f]{64}$/),
                recurrenceId:  undefined,
            });
        });

        test('are undefined when absent, apart from a title that says so', async () => {
            expect(await readOne()).toMatchObject({ summary: '(No title)', location: undefined, description: undefined, status: undefined, attendees: undefined });
        });

        test.each([
            ['that have parameters', ['SUMMARY;LANGUAGE=de:Titel', 'LOCATION;ALTREP="cid:b":Raum B'], { summary: 'Titel', location: 'Raum B' }],
            ['of one character', ['SUMMARY:S', 'LOCATION;LANGUAGE=en:L'], { summary: 'S', location: 'L' }],
            ['that are empty', ['SUMMARY:', 'LOCATION;LANGUAGE=en:', 'DESCRIPTION:'], { summary: '(No title)', location: undefined, description: undefined }],
        ])('are read from values %s', async (_name, lines, expected) => {
            expect(await readOne(...lines)).toMatchObject(expected);
        });

        test.each([
            ['CONFIRMED', 'confirmed'],
            ['TENTATIVE', 'tentative'],
            ['CANCELLED', 'cancelled'],
            ['UNCONFIRMED', undefined],
            [' CONFIRMED ', undefined],
        ] as const)('hold the status %j as %p', async (text, status) => {
            const event = await readOne(`STATUS:${text}`);
            expect(event.status).toBe(status);
        });

        test.each<[string, string[], string[] | undefined]>([
            ['several addresses', ['ATTENDEE:mailto:alice@example.com', 'ATTENDEE:mailto:bob@example.com'], ['alice@example.com', 'bob@example.com']],
            ['names before addresses', ['ATTENDEE;CN=Alice:mailto:alice@example.com', 'ATTENDEE;ROLE=CHAIR:mailto:bob@example.com', 'ATTENDEE;CN="":mailto:carol@example.com'], ['Alice', 'bob@example.com', 'carol@example.com']],
            ['a value of one character', ['ATTENDEE:A'], ['A']],
            ['nobody, when every value is empty', ['ATTENDEE:', 'ATTENDEE;CN=:'], undefined],
        ])('hold as attendees %s', async (_name, lines, attendees) => {
            const event = await readOne(...lines);
            expect(event.attendees).toEqual(attendees);
        });
    });

    describe('an edited occurrence whose series is not in the object', () => {
        test.each([
            ['its instant', 'RECURRENCE-ID:20250616T140000Z', '2025-06-16T14:00:00.000Z'],
            ['its date', 'RECURRENCE-ID;VALUE=DATE:20250616', '2025-06-16'],
            ['its wall-clock time', 'RECURRENCE-ID:20250616T091500', '2025-06-16T09:15:00'],
            ['the raw text of an unreadable identity', 'RECURRENCE-ID:garbage', 'garbage'],
        ])('is identified by %s', async (_name, line, recurrenceId) => {
            const event = await readOne(line);
            expect(event.recurrenceId).toBe(recurrenceId);
        });
    });

    describe('a repeating event', () => {
        const summary = ({ events }: CalendarEventsResult) => events.map(event => [event.summary, event.recurrenceId, event.time]);

        test('gives each occurrence its own instant, zone and identity, across a clock change', async () => {
            const result = await read(MARCH, vevent('UID:weekly', 'SUMMARY:Weekly', `DTSTART;TZID=${LOS_ANGELES}:20260304T090000`, `DTEND;TZID=${LOS_ANGELES}:20260304T100000`, 'RRULE:FREQ=WEEKLY;COUNT=2'));

            expect(result.failed).toEqual([]);
            expect(result.events.map(event => event.uid)).toEqual(['weekly', 'weekly']);
            expect(summary(result)).toEqual([
                ['Weekly', '2026-03-04T17:00:00.000Z', timed('2026-03-04T17:00:00Z', '2026-03-04T18:00:00Z', LOS_ANGELES)],
                ['Weekly', '2026-03-11T16:00:00.000Z', timed('2026-03-11T16:00:00Z', '2026-03-11T17:00:00Z', LOS_ANGELES)],
            ]);
        });

        test('of whole days gives dates', async () => {
            const result = await read(JUNE, vevent('UID:birthday', 'SUMMARY:Birthday', 'DTSTART;VALUE=DATE:20200616', 'DTEND;VALUE=DATE:20200617', 'RRULE:FREQ=YEARLY'));
            expect(summary(result)).toEqual([['Birthday', '2025-06-16', allDay('2025-06-16', '2025-06-17')]]);
        });

        test('gives the occurrences of the window, with the one that is under way when it opens', async () => {
            const result = await read({ from: '2025-06-15T14:30:00Z', to: '2025-06-17T14:00:00Z' }, vevent('UID:daily', 'DTSTART:20250601T140000Z', 'DTEND:20250601T150000Z', 'RRULE:FREQ=DAILY'));
            expect(result.events.map(event => event.recurrenceId)).toEqual(['2025-06-15T14:00:00.000Z', '2025-06-16T14:00:00.000Z', '2025-06-17T14:00:00.000Z']);
        });

        test('without an occurrence in the window is no failure, and is logged', async () => {
            const result = await read(JUNE, vevent('UID:past', 'SUMMARY:Past', 'DTSTART:20240615T140000Z', 'RRULE:FREQ=DAILY;COUNT=2'));
            expect(result).toEqual({ events: [], failed: [], unavailable: [] });
            expect(mockLogger.debug.mock.calls).toEqual([[{ uid: 'past', summary: 'Past' }, 'Recurring event had rrule/recurrences but produced no instances in range']]);
        });

        test('gives a moved occurrence at its new time only, with its own details and the identity of the one it replaces', async () => {
            const result = await read(
                JUNE,
                vevent('UID:daily', 'SUMMARY:Daily', 'LOCATION:Old room', START, END, 'RRULE:FREQ=DAILY;COUNT=3'),
                vevent('UID:daily', 'SUMMARY:Moved', 'LOCATION:New room', 'RECURRENCE-ID:20250616T140000Z', 'DTSTART:20250616T180000Z', 'DTEND:20250616T183000Z')
            );
            expect(summary(result)).toEqual([
                ['Daily', '2025-06-15T14:00:00.000Z', timed('2025-06-15T14:00:00Z', '2025-06-15T15:00:00Z', 'Etc/UTC')],
                ['Moved', '2025-06-16T14:00:00.000Z', timed('2025-06-16T18:00:00Z', '2025-06-16T18:30:00Z', 'Etc/UTC')],
                ['Daily', '2025-06-17T14:00:00.000Z', timed('2025-06-17T14:00:00Z', '2025-06-17T15:00:00Z', 'Etc/UTC')],
            ]);
            expect(result.events.map(event => event.location)).toEqual(['Old room', 'New room', 'Old room']);
        });

        test('names an edited occurrence that cannot be decoded, and else fails as a whole', async () => {
            const backwards = ['DTSTART:20250616T150000Z', 'DTEND:20250616T140000Z'];
            const reason = 'CaldavError: Invalid timed calendar endpoints';
            const { events, failed } = await read(
                JUNE,
                vevent('UID:daily', START, END, 'RRULE:FREQ=DAILY;COUNT=2'),
                vevent('UID:daily', 'RECURRENCE-ID:20250616T140000Z', ...backwards),
                vevent('UID:series', ...backwards, 'RRULE:FREQ=DAILY;COUNT=1'),
                vevent('UID:single', ...backwards)
            );
            expect(events.map(event => event.recurrenceId)).toEqual(['2025-06-15T14:00:00.000Z']);
            expect(failed).toEqual([{ uid: 'daily', recurrenceId: '2025-06-16T14:00:00.000Z', reason }, { uid: 'series', recurrenceId: undefined, reason }, { uid: 'single', recurrenceId: undefined, reason }]);
        });

        test('keeps the order of the object among events that start together', async () => {
            const { events } = await read(JUNE, vevent('UID:b', START), vevent('UID:c', START, 'RRULE:FREQ=DAILY;COUNT=1'), vevent('UID:a', START));
            expect(events.map(event => event.uid)).toEqual(['b', 'c', 'a']);
        });

        describe('without a time zone, on a host whose clock changes', () => {
            const originalTz = process.env.TZ;

            beforeEach(() => {
                process.env.TZ = LOS_ANGELES;
            });

            afterEach(() => {
                // Bun only re-reads TZ on assignment (deleting it keeps the last zone), and `bun test` defaults to UTC.
                process.env.TZ = originalTz ?? 'Etc/UTC';
                if(originalTz === undefined) {
                    delete process.env.TZ;
                }
            });

            test('keeps its wall-clock times', async () => {
                const result = await read(MARCH, vevent('UID:weekly', 'SUMMARY:Weekly', 'DTSTART:20260304T091530', 'DTEND:20260304T100000', 'RRULE:FREQ=WEEKLY;COUNT=2'));
                expect(result.failed).toEqual([]);
                expect(summary(result)).toEqual([
                    ['Weekly', '2026-03-04T09:15:30', floating('2026-03-04T09:15:30', '2026-03-04T10:00:00')],
                    ['Weekly', '2026-03-11T09:15:30', floating('2026-03-11T09:15:30', '2026-03-11T10:00:00')],
                ]);
            });

            test.each([
                ['at its new time only', 'DTSTART:20260309T140000', [['Daily', '2026-03-07T09:00:00'], ['Daily', '2026-03-08T09:00:00'], ['Moved', '2026-03-09T09:00:00'], ['Daily', '2026-03-10T09:00:00']]],
                ['not at all when its new time is outside the window', 'DTSTART:20260409T140000', [['Daily', '2026-03-07T09:00:00'], ['Daily', '2026-03-08T09:00:00'], ['Daily', '2026-03-10T09:00:00']]],
            ])('gives an occurrence that was moved after the change %s', async (_name, newStart, expected) => {
                const result = await read(
                    MARCH,
                    vevent('UID:daily', 'SUMMARY:Daily', 'DTSTART:20260307T090000', 'DTEND:20260307T100000', 'RRULE:FREQ=DAILY;COUNT=4'),
                    vevent('UID:daily', 'SUMMARY:Moved', 'RECURRENCE-ID:20260309T090000', newStart)
                );
                expect(result.failed).toEqual([]);
                expect(result.events.map(event => [event.summary, event.recurrenceId])).toEqual(expected);
            });

            /** From 23:45 on the evening before the change to 12:30: all of the hourly series but its first occurrence. */
            const NIGHT = { from: '2026-03-08T07:45:00Z', to: '2026-03-08T19:30:00Z' };
            const nightHours = Array.from({ length: 11 }, (_, hour) => ['Hourly', `2026-03-08T${String(hour).padStart(2, '0')}:00:00`]);
            /** The 12 occurrences from 23:00 to 10:00, across the change at 02:00. */
            const hourly = vevent('UID:hourly', 'SUMMARY:Hourly', 'DTSTART:20260307T230000', 'DTEND:20260307T233000', 'RRULE:FREQ=HOURLY;COUNT=12');
            const editedHour = (recurrenceId: string, ...lines: string[]) => vevent('UID:hourly', 'SUMMARY:Edited', `RECURRENCE-ID:${recurrenceId}`, ...lines);

            test('loses only the occurrence that was moved, not its neighbour an hour before', async () => {
                const result = await read(MARCH, hourly, editedHour('20260308T100000', 'DTSTART:20260308T140000', 'DTEND:20260308T143000'));
                expect(result.failed).toEqual([]);
                expect(result.events).toHaveLength(12);
                expect(summary(result).slice(-2)).toEqual([
                    ['Hourly', '2026-03-08T09:00:00', floating('2026-03-08T09:00:00', '2026-03-08T09:30:00')],
                    ['Edited', '2026-03-08T10:00:00', floating('2026-03-08T14:00:00', '2026-03-08T14:30:00')],
                ]);
            });

            test('gives an occurrence that was moved into the window, and keeps those of the window', async () => {
                const { events } = await read(NIGHT, hourly, editedHour('20260307T230000', 'DTSTART:20260308T111500', 'DTEND:20260308T112000'));
                expect(events.map(event => [event.summary, event.recurrenceId])).toEqual([...nightHours, ['Edited', '2026-03-07T23:00:00']]);
            });

            test('keeps an occurrence whose edit has no time', async () => {
                const { events } = await read(NIGHT, hourly, editedHour('20260308T090000'));
                expect(events.map(event => [event.summary, event.recurrenceId])).toEqual(nightHours);
            });

            test('gives an edited occurrence once although the edit repeats the rule', async () => {
                const { events } = await read(NIGHT, hourly, editedHour('20260308T090000', 'DTSTART:20260308T111500', 'RRULE:FREQ=HOURLY;COUNT=2'));
                expect(events.filter(event => event.summary === 'Edited').map(event => [event.recurrenceId, event.time])).toEqual([['2026-03-08T09:00:00', floating('2026-03-08T11:15:00', '2026-03-08T11:15:00')]]);
            });

            test('replaces an occurrence at a time that the clock change skips', async () => {
                const { events } = await read(
                    MARCH,
                    vevent('UID:night', 'SUMMARY:Night', 'DTSTART:20260307T023000', 'RRULE:FREQ=DAILY;COUNT=3'),
                    vevent('UID:night', 'SUMMARY:Moved', 'RECURRENCE-ID:20260308T023000', 'DTSTART:20260308T140000')
                );
                expect(events.map(event => event.summary)).toEqual(['Night', 'Moved', 'Night']);
            });

            const ids = ({ events }: CalendarEventsResult) => events.map(event => event.recurrenceId);

            test.each([
                ['by its time', 'EXDATE:20260309T090000,20260310T090000', ['2026-03-07T09:00:00', '2026-03-08T09:00:00']],
                ['before the change', 'EXDATE:20260307T090000', ['2026-03-08T09:00:00', '2026-03-09T09:00:00', '2026-03-10T09:00:00']],
                ['by its day', 'EXDATE;VALUE=DATE:20260309', ['2026-03-07T09:00:00', '2026-03-08T09:00:00', '2026-03-10T09:00:00']],
                ['at an hour without an occurrence', 'EXDATE:20260309T100000', ['2026-03-07T09:00:00', '2026-03-08T09:00:00', '2026-03-09T09:00:00', '2026-03-10T09:00:00']],
            ])('leaves out an occurrence that is cancelled %s', async (_name, exdate, expected) => {
                const result = await read(MARCH, vevent('UID:daily', 'DTSTART:20260307T090000', 'DTEND:20260307T100000', 'RRULE:FREQ=DAILY;COUNT=4', exdate));
                expect(result.failed).toEqual([]);
                expect(ids(result)).toEqual(expected);
            });

            test('cancels one occurrence of an hourly event, not its neighbours', async () => {
                const { events } = await read(NIGHT, hourly.replace('RRULE', 'EXDATE:20260308T090000\r\nRRULE'));
                expect(events.map(event => [event.summary, event.recurrenceId])).toEqual(nightHours.toSpliced(9, 1));
            });

            /** On the host's clock 02:00 does not exist on the night of the change: a `Date` made from it is 03:00. */
            test.each([
                ['02:00, which the host skips', 'EXDATE:20260308T020000', [2]],
                ['03:00, to which the host skips', 'EXDATE:20260308T030000', [3]],
                ['both', 'EXDATE;VALUE=DATE-TIME:20260308T020000,20260308T030000', [2, 3]],
                ['an instant', 'EXDATE:20260308T160000Z', [9]],
                ['a time in a named zone', 'EXDATE;VALUE=DATE-TIME;TZID=America/New_York:20260308T120000', [9]],
            ])('cancels in an hourly event exactly %s', async (_name, exdate, hours) => {
                const { events } = await read(NIGHT, hourly.replace('RRULE', `${exdate}\r\nRRULE`));
                expect(events.map(event => [event.summary, event.recurrenceId])).toEqual(nightHours.filter((_, hour) => !hours.includes(hour)));
            });

            test('cancels exactly one hour also when its start names its type', async () => {
                const { events } = await read(NIGHT, hourly.replace('DTSTART:', 'DTSTART;VALUE=DATE-TIME:').replace('RRULE', 'EXDATE:20260308T030000\r\nRRULE'));
                expect(events.map(event => [event.summary, event.recurrenceId])).toEqual(nightHours.toSpliced(3, 1));
            });

            test.each([
                ['02:00, which the host skips', ['02']],
                ['03:00, to which the host skips', ['03']],
                ['both', ['02', '03']],
            ])('replaces in an hourly event exactly %s', async (_name, hours) => {
                const { events } = await read(NIGHT, hourly, ...hours.map(hour => editedHour(`20260308T${hour}0000`, `DTSTART:20260308T11${hour}00`)));
                expect(events.map(event => [event.summary, event.recurrenceId])).toEqual([
                    ...nightHours.filter(([, id]) => !hours.includes(id.slice(11, 13))),
                    ...hours.map(hour => ['Edited', `2026-03-08T${hour}:00:00`]),
                ]);
            });

            test('replaces in an hourly event an occurrence that the edit names in another zone', async () => {
                const { events } = await read(NIGHT, hourly, vevent('UID:hourly', 'SUMMARY:Edited', 'RECURRENCE-ID;TZID=America/New_York:20260308T120000', 'DTSTART:20260308T111500'));
                expect(events.map(event => [event.summary, event.recurrenceId])).toEqual([...nightHours.toSpliced(9, 1), ['Edited', '2026-03-08T16:00:00.000Z']]);
            });

            /** The first two occurrences are at 09:00 in New York, which is 06:00 on the host. */
            test('with a zone, but exceptions without one, has those read on the clock of the host', async () => {
                const result = await read(
                    MARCH,
                    vevent('UID:daily', 'SUMMARY:Daily', 'DTSTART;TZID=America/New_York:20260310T090000', 'RRULE:FREQ=DAILY;COUNT=3', 'EXDATE:20260310T060000'),
                    vevent('UID:daily', 'SUMMARY:Moved', 'RECURRENCE-ID:20260311T060000', 'DTSTART:20260311T080000')
                );
                expect(result.events.map(event => [event.summary, event.recurrenceId])).toEqual([['Moved', '2026-03-11T06:00:00'], ['Daily', '2026-03-12T13:00:00.000Z']]);
            });

            test('takes the zone of the calendar for its exceptions too, when the object describes one', async () => {
                const zone = ['BEGIN:VTIMEZONE', 'TZID:America/New_York', 'BEGIN:STANDARD', 'DTSTART:20251102T020000', 'TZOFFSETFROM:-0400', 'TZOFFSETTO:-0500', 'END:STANDARD', 'END:VTIMEZONE'].join('\r\n');
                const { events } = await read(MARCH, zone, vevent('UID:daily', 'DTSTART:20260302T090000', 'RRULE:FREQ=DAILY;COUNT=3', 'EXDATE:20260303T090000'));
                expect(events.map(event => event.recurrenceId)).toEqual(['2026-03-02T14:00:00.000Z', '2026-03-04T14:00:00.000Z']);
            });

            test('leaves out a day by its local date, also late in the evening', async () => {
                const result = await read(MARCH, vevent('UID:late', 'DTSTART:20260309T230000', 'RRULE:FREQ=DAILY;COUNT=3', 'EXDATE;VALUE=DATE:20260310'));
                expect(ids(result)).toEqual(['2026-03-09T23:00:00', '2026-03-11T23:00:00']);
            });

            /** Daily from 09:00 to 09:30 on the host's clock, which is 16:00Z to 16:30Z after the change. */
            test.each([
                ['around the occurrence', '2026-03-11T15:55:00Z', '2026-03-11T16:35:00Z', ['2026-03-11T09:00:00']],
                ['of one instant during the occurrence', '2026-03-11T16:15:00Z', '2026-03-11T16:15:00Z', ['2026-03-11T09:00:00']],
                ['that opens at its end', '2026-03-11T16:30:00Z', '2026-03-11T17:35:00Z', ['2026-03-11T09:00:00']],
                ['that opens just after its end', '2026-03-11T16:30:00.001Z', '2026-03-11T17:35:00Z', []],
                ['that closes at its start', '2026-03-11T14:55:00Z', '2026-03-11T16:00:00Z', ['2026-03-11T09:00:00']],
                ['that closes just before its start', '2026-03-11T14:55:00Z', '2026-03-11T15:59:59.999Z', []],
                ['before the change', '2026-03-05T16:55:00Z', '2026-03-05T17:35:00Z', ['2026-03-05T09:00:00']],
            ])('is found by its wall-clock time in a window %s', async (_name, from, to, expected) => {
                const result = await read({ from, to }, vevent('UID:daily', 'DTSTART:20260304T090000', 'DTEND:20260304T093000', 'RRULE:FREQ=DAILY'));
                expect(result.failed).toEqual([]);
                expect(ids(result)).toEqual(expected);
            });

            test('is found on the last of the several days that it lasts', async () => {
                const result = await read({ from: '2026-03-16T15:00:00Z', to: '2026-03-16T16:00:00Z' }, vevent('UID:weekend', 'DTSTART:20260306T180000', 'DTEND:20260309T090000', 'RRULE:FREQ=WEEKLY'));
                expect(ids(result)).toEqual(['2026-03-13T18:00:00']);
            });

            test('is found by its wall-clock time after the host\'s zone skipped a whole day', async () => {
                // Samoa had no 30 December 2011: its clock went from UTC-10 to UTC+14.
                process.env.TZ = 'Pacific/Apia';
                const result = await read({ from: '2011-12-30T21:59:00Z', to: '2011-12-30T22:01:00Z' }, vevent('UID:weekly', 'DTSTART:20111224T120000', 'DTEND:20111224T130000', 'RRULE:FREQ=WEEKLY;COUNT=3'));
                expect(result.failed).toEqual([]);
                expect(result.events.map(event => event.time)).toEqual([floating('2011-12-31T12:00:00', '2011-12-31T13:00:00')]);
            });

            /** node-ical counts such a series from its start and gives up near 10,000 occurrences, which this one reaches just over a day after the window. */
            test('is read up to a day before node-ical gives up on its number of occurrences', async () => {
                process.env.TZ = 'Etc/UTC';
                const result = await read({ from: '2027-02-20T13:00:00Z', to: '2027-02-20T14:00:00Z' }, vevent('UID:hourly', 'DTSTART:20260101T000000', 'DTEND:20260101T000001', 'RRULE:FREQ=HOURLY;COUNT=20000'));
                expect(result.failed).toEqual([]);
                expect(ids(result)).toEqual(['2027-02-20T13:00:00', '2027-02-20T14:00:00']);
            });

            test('is found by its wall-clock time after the clock went back', async () => {
                const result = await read({ from: '2025-11-05T16:55:00Z', to: '2025-11-05T17:35:00Z' }, vevent('UID:daily', 'DTSTART:20251029T090000', 'DTEND:20251029T093000', 'RRULE:FREQ=DAILY'));
                expect(ids(result)).toEqual(['2025-11-05T09:00:00']);
            });

            test('fails, as any other event, for a window that ends before it opens', async () => {
                const { events, failed } = await read({ from: '2026-03-11T16:35:00Z', to: '2026-03-11T15:55:00Z' }, vevent('UID:daily', 'DTSTART:20260304T090000', 'RRULE:FREQ=DAILY'));
                expect(events).toEqual([]);
                expect(failed).toEqual([{ uid: 'daily', reason: 'CaldavError: options.from must be before or equal to options.to' }]);
                expect(printedCalls('warn')).toEqual([expect.stringContaining('"message":"options.from must be before or equal to options.to"')]);
            });

            test('is not needed for an edited occurrence, which is given once', async () => {
                const { events } = await read(MARCH, vevent('UID:alone', 'RECURRENCE-ID:20260309T090000', 'DTSTART:20260309T140000'));
                expect(events.map(event => [event.recurrenceId, event.time])).toEqual([['2026-03-09T09:00:00', floating('2026-03-09T14:00:00', '2026-03-09T14:00:00')]]);
            });

            test.each([
                ['of whole days', 'DTSTART;VALUE=DATE:20260307', 'RECURRENCE-ID;VALUE=DATE:20260309', 'DTSTART;VALUE=DATE:20260320', ['2026-03-07', '2026-03-08', '2026-03-10', '2026-03-09']],
                ['in a named zone', 'DTSTART;TZID=America/New_York:20260307T090000', 'RECURRENCE-ID;TZID=America/New_York:20260309T090000', 'DTSTART;TZID=America/New_York:20260320T090000', ['2026-03-07T14:00:00.000Z', '2026-03-08T13:00:00.000Z', '2026-03-10T13:00:00.000Z', '2026-03-09T13:00:00.000Z']],
            ])('does not differ from a series %s in how a moved occurrence replaces its own', async (_name, start, recurrenceId, newStart, expected) => {
                const { events } = await read(MARCH, vevent('UID:daily', start, 'RRULE:FREQ=DAILY;COUNT=4'), vevent('UID:daily', recurrenceId, newStart));
                expect(events.map(event => event.recurrenceId)).toEqual(expected);
            });

            test('keeps its wall-clock length when its first occurrence spans the change', async () => {
                const { events } = await read(MARCH, vevent('UID:overnight', 'DTSTART:20260307T230000', 'DTEND:20260308T040000', 'RRULE:FREQ=WEEKLY;COUNT=3'));
                expect(events.map(event => event.time)).toEqual([
                    floating('2026-03-07T23:00:00', '2026-03-08T04:00:00'),
                    floating('2026-03-14T23:00:00', '2026-03-15T04:00:00'),
                    floating('2026-03-21T23:00:00', '2026-03-22T04:00:00'),
                ]);
            });
        });
    });

    describe('a repeating event that cannot be expanded', () => {
        test('fails alone, in the order of the object, and is logged with its rule', async () => {
            const { events, failed } = await read(JUNE, vevent('UID:first', 'RRULE:FREQ=DAILY'), vevent('UID:good', START), vevent('UID:second', 'RRULE:FREQ=WEEKLY'));

            expect(events.map(event => event.uid)).toEqual(['good']);
            expect(failed.map(({ uid }) => uid)).toEqual(['first', 'second']);
            expect(mockLogger.warn).toHaveBeenCalledTimes(2);
            expect(mockLogger.warn).toHaveBeenCalledWith({ error: expect.any(TypeError), uid: 'first', rrule: 'RRULE:FREQ=DAILY' }, 'Failed to expand recurring event; it will appear in failed[] for caller visibility');
        });

        test('is named by its calendar when it has no UID', async () => {
            const { failed } = await read(JUNE, vevent('RRULE:FREQ=DAILY'));
            expect(failed).toMatchObject([{ uid: expect.stringMatching(/^[0-9a-f]{64}$/), calendarLabel: 'Personal' }]);
        });

        test('is logged without a rule when it has none', async () => {
            const { failed } = await read({ from: JUNE.to, to: JUNE.from }, vevent('UID:edited', 'RECURRENCE-ID:20250616T140000Z', START, END));
            expect(failed.map(({ uid }) => uid)).toEqual(['edited']);
            expect(mockLogger.warn).toHaveBeenCalledWith({ error: expect.any(RangeError), uid: 'edited', rrule: undefined }, 'Failed to expand recurring event; it will appear in failed[] for caller visibility');
        });
    });
});
