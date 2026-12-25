import { describe, test, expect } from 'bun:test';
import { dayWindow, EMPTY_DAY_AGENDA, eventsInWindow, renderDayAgenda } from '../../../../src/agent/session/day-agenda';
import { createLocalDate, createLocalDateTime, type CalendarEvent } from '../../../../src/integrations/caldav';

function makeEvent(overrides: Partial<CalendarEvent> & { start?: Date, end?: Date } = {}): CalendarEvent {
    const { start, end, ...fields } = overrides;
    return {
        uid:           'uid-1',
        summary:       'Meeting',
        time:          { kind: 'timed', start: start ?? new Date('2026-03-08T17:00:00.000Z'), end: end ?? new Date('2026-03-08T18:00:00.000Z') },
        calendarLabel: 'Work',
        ...fields,
    };
}

describe('dayWindow', () => {
    test('America/Los_Angeles on a normal day spans a full 24 hours', () => {
        // 2026-01-15 is well clear of any DST transition in America/Los_Angeles.
        const nowMs = new Date('2026-01-15T20:00:00.000Z').getTime();
        const { startMs, endMs } = dayWindow(nowMs, 'America/Los_Angeles');

        expect(endMs - startMs).toBeCloseTo(24 * 60 * 60 * 1000, -3);
    });

    test('America/Los_Angeles on the spring-forward DST day is a short (23-hour) day', () => {
        // 2026-03-08 is the US spring-forward date: clocks jump 02:00 -> 03:00 local.
        const nowMs = new Date('2026-03-08T20:00:00.000Z').getTime();
        const { startMs, endMs } = dayWindow(nowMs, 'America/Los_Angeles');

        expect(endMs - startMs).toBeCloseTo(23 * 60 * 60 * 1000, -3);
    });

    test('two instants on the same America/Los_Angeles calendar day produce the identical window', () => {
        const morning   = new Date('2026-01-15T16:00:00.000Z').getTime(); // 08:00 PST
        const afternoon = new Date('2026-01-16T02:00:00.000Z').getTime(); // 18:00 PST same local day

        expect(dayWindow(morning, 'America/Los_Angeles')).toEqual(dayWindow(afternoon, 'America/Los_Angeles'));
    });

    test('Pacific/Auckland (a positive UTC offset zone) computes local-day bounds distinct from UTC', () => {
        // 2026-01-15T10:00:00Z is 2026-01-15T23:00:00+13:00 in Auckland (NZDT, UTC+13 in January).
        const nowMs = new Date('2026-01-15T10:00:00.000Z').getTime();
        const { startMs, endMs } = dayWindow(nowMs, 'Pacific/Auckland');

        // Local midnight 2026-01-15T00:00:00+13:00 = 2026-01-14T11:00:00Z
        expect(startMs).toBe(new Date('2026-01-14T11:00:00.000Z').getTime());
        // Local end-of-day 2026-01-15T23:59:59.999+13:00 = 2026-01-15T10:59:59.999Z
        expect(endMs).toBe(new Date('2026-01-15T10:59:59.999Z').getTime());
    });
});

describe('eventsInWindow', () => {
    const window = { startMs: new Date('2026-03-08T08:00:00.000Z').getTime(), endMs: new Date('2026-03-09T07:59:59.999Z').getTime() };

    test.each([
        ['drops an event entirely before the window', '2026-03-08T01:00:00.000Z', '2026-03-08T02:00:00.000Z', false],
        ['drops an event that ends one millisecond before the window', '2026-03-08T06:00:00.000Z', '2026-03-08T07:59:59.999Z', false],
        ['keeps an event that ends exactly at the start of the window', '2026-03-08T07:00:00.000Z', '2026-03-08T08:00:00.000Z', true],
        ['keeps an event across the start of the window', '2026-03-08T07:00:00.000Z', '2026-03-08T09:00:00.000Z', true],
        ['keeps an event across the end of the window', '2026-03-09T07:00:00.000Z', '2026-03-09T09:00:00.000Z', true],
        ['keeps an event that starts exactly at the end of the window', '2026-03-09T07:59:59.999Z', '2026-03-09T09:00:00.000Z', true],
        ['drops an event that starts one millisecond after the window', '2026-03-09T08:00:00.000Z', '2026-03-09T10:00:00.000Z', false],
    ])('%s', (_name, start, end, isKept) => {
        const event = makeEvent({ start: new Date(start), end: new Date(end) });
        expect(eventsInWindow([event], window, 'America/Los_Angeles')).toEqual(isKept ? [event] : []);
    });

    test('keeps only events overlapping the window', () => {
        const inside  = makeEvent({ uid: 'inside', start: new Date('2026-03-08T17:00:00.000Z'), end: new Date('2026-03-08T18:00:00.000Z') });
        const outside = makeEvent({ uid: 'outside', start: new Date('2026-03-09T09:00:00.000Z'), end: new Date('2026-03-09T10:00:00.000Z') });

        expect(eventsInWindow([inside, outside], window, 'America/Los_Angeles')).toEqual([inside]);
    });

    test('all-day March 1 exclusive end overlaps March 1 but not March 2', () => {
        const event = makeEvent({ time: { kind: 'all_day', start: createLocalDate('2026-03-01'), endExclusive: createLocalDate('2026-03-02') } });
        const march1 = dayWindow(new Date('2026-03-01T18:00:00Z').getTime(), 'America/Los_Angeles');
        const march2 = dayWindow(new Date('2026-03-02T18:00:00Z').getTime(), 'America/Los_Angeles');
        expect(eventsInWindow([event], march1, 'America/Los_Angeles')).toEqual([event]);
        expect(eventsInWindow([event], march2, 'America/Los_Angeles')).toEqual([]);
    });

    test('all-day dates starting after the window day are dropped and a multi-day span covering it is kept', () => {
        const march1 = dayWindow(new Date('2026-03-01T18:00:00Z').getTime(), 'America/Los_Angeles');
        const tomorrow = makeEvent({ uid: 'tomorrow', time: { kind: 'all_day', start: createLocalDate('2026-03-02'), endExclusive: createLocalDate('2026-03-03') } });
        const spanning = makeEvent({ uid: 'spanning', time: { kind: 'all_day', start: createLocalDate('2026-02-27'), endExclusive: createLocalDate('2026-03-04') } });
        expect(eventsInWindow([tomorrow, spanning], march1, 'America/Los_Angeles')).toEqual([spanning]);
    });

    test('all-day events are compared against the first and last dates of a multi-day window', () => {
        const zone = 'America/Los_Angeles';
        const multiDay = { startMs: new Date('2026-03-01T18:00:00Z').getTime(), endMs: new Date('2026-03-03T18:00:00Z').getTime() };
        const allDay = (uid: string, start: string, endExclusive: string): CalendarEvent => makeEvent({ uid, time: { kind: 'all_day', start: createLocalDate(start), endExclusive: createLocalDate(endExclusive) } });
        const endsBefore = allDay('ends-before', '2026-02-28', '2026-03-01');
        const firstDay = allDay('first-day', '2026-03-01', '2026-03-02');
        const middle = allDay('middle', '2026-03-02', '2026-03-03');
        const lastDay = allDay('last-day', '2026-03-03', '2026-03-04');
        const startsAfter = allDay('starts-after', '2026-03-04', '2026-03-05');

        expect(eventsInWindow([endsBefore, firstDay, middle, lastDay, startsAfter], multiDay, zone)).toEqual([firstDay, middle, lastDay]);
    });

    test('all-day window dates come from the display zone, not UTC', () => {
        // 2026-03-01T20:00Z is already March 2 in Tokyo.
        const tokyoDay = dayWindow(new Date('2026-03-01T20:00:00Z').getTime(), 'Asia/Tokyo');
        const march1 = makeEvent({ uid: 'march-1', time: { kind: 'all_day', start: createLocalDate('2026-03-01'), endExclusive: createLocalDate('2026-03-02') } });
        const march2 = makeEvent({ uid: 'march-2', time: { kind: 'all_day', start: createLocalDate('2026-03-02'), endExclusive: createLocalDate('2026-03-03') } });
        expect(eventsInWindow([march1, march2], tokyoDay, 'Asia/Tokyo')).toEqual([march2]);
    });

    test('floating 09:00 resolves within the requested display-zone day, not UTC midnight', () => {
        const event = makeEvent({ time: { kind: 'floating', start: createLocalDateTime('2026-03-01T09:00:00'), end: createLocalDateTime('2026-03-01T09:30:00') } });
        const laWindow = dayWindow(new Date('2026-03-01T18:00:00Z').getTime(), 'America/Los_Angeles');
        expect(eventsInWindow([event], laWindow, 'America/Los_Angeles')).toEqual([event]);
        const instantWindow = { startMs: new Date('2026-03-01T17:15:00Z').getTime(), endMs: new Date('2026-03-01T17:20:00Z').getTime() };
        expect(eventsInWindow([event], instantWindow, 'UTC')).toEqual([]);
        expect(eventsInWindow([event], instantWindow, 'America/Los_Angeles')).toEqual([event]);
    });

    test('returns [] for an empty events array', () => {
        expect(eventsInWindow([], window, 'America/Los_Angeles')).toEqual([]);
    });
});

describe('renderDayAgenda', () => {
    const ZONE = 'America/Los_Angeles';
    const NOON = Date.parse('2026-03-08T19:00:00.000Z');
    const UNPARSED_NOTE = "⚠️ 1 event couldn't be parsed and may be missing from this list, not cancelled.";
    const HOME_NOTE = '⚠️ Some calendars could not be read, so their events are missing from this list, not cancelled: Home (iCloud).';
    const failed = [{ uid: 'bad', reason: 'no time' }];
    const unread = [{ server: 'iCloud', calendar: 'Home', reason: 'timed out' }];

    test('lists the events of the day in the display zone, and no others', () => {
        const events = [
            makeEvent(),
            makeEvent({ uid: 'floating', summary: 'Breakfast', time: { kind: 'floating', start: createLocalDateTime('2026-03-08T08:30:00'), end: createLocalDateTime('2026-03-08T08:45:00') } }),
            makeEvent({ uid: 'tomorrow', summary: 'Tomorrow', start: new Date('2026-03-09T17:00:00.000Z'), end: new Date('2026-03-09T18:00:00.000Z') }),
        ];
        expect(renderDayAgenda({ events, failed: [], unread: [] }, NOON, ZONE)).toBe([
            '## Calendar',
            '### Today (Sun Mar 8)',
            '- 08:30–08:45 PDT: Breakfast [Work]',
            '- 10:00–11:00 PDT (17:00–18:00 UTC): Meeting [Work]',
        ].join('\n'));
    });

    test('is the same whatever the order in which the server lists events that start together', () => {
        const events = ['b', 'c', 'a'].map(uid => makeEvent({ uid, summary: `Meeting ${uid}` }));
        const text = renderDayAgenda({ events, failed: [], unread: [] }, NOON, ZONE);
        expect(text.match(/Meeting ./g)).toEqual(['Meeting a', 'Meeting b', 'Meeting c']);
        expect(renderDayAgenda({ events: events.toReversed(), failed: [], unread: [] }, NOON, ZONE)).toBe(text);
    });

    test('shows the copies of an event that look the same as one line that names each calendar once', () => {
        const copies = [
            makeEvent({ calendarLabel: 'Work', objectId: 'a', description: 'Invitation' }),
            makeEvent({ calendarLabel: 'Home', objectId: 'b' }),
            makeEvent({ calendarLabel: 'Work', objectId: 'c' }),
        ];
        expect(renderDayAgenda({ events: copies, failed: [], unread: [] }, NOON, ZONE)).toBe('## Calendar\n### Today (Sun Mar 8)\n- 10:00–11:00 PDT (17:00–18:00 UTC): Meeting [Work, Home]');
    });

    test.each<[string, Partial<CalendarEvent>]>([
        ['UID', { uid: 'uid-2' }],
        ['occurrence', { recurrenceId: '2026-03-08T17:00:00.000Z' }],
        ['time', { time: { kind: 'timed', start: new Date('2026-03-08T17:00:00.000Z'), end: new Date('2026-03-08T19:00:00.000Z') } }],
        ['title', { summary: 'Other' }],
        ['location', { location: 'Room 1' }],
        ['attendees', { attendees: ['Alice'] }],
        ['status', { status: 'tentative' }],
    ])('keeps two events apart that differ in their %s', (_name, difference) => {
        const text = renderDayAgenda({ events: [makeEvent(), makeEvent({ calendarLabel: 'Home', ...difference })], failed: [], unread: [] }, NOON, ZONE);
        expect(text.match(/\[(?:Work|Home)[^\]]*\]/g)).toEqual(['[Work]', '[Home]']);
    });

    test('adds a note for what could not be parsed, then one for what could not be read', () => {
        expect(renderDayAgenda({ events: [makeEvent()], failed, unread }, NOON, ZONE)).toBe(`## Calendar\n### Today (Sun Mar 8)\n- 10:00–11:00 PDT (17:00–18:00 UTC): Meeting [Work]\n\n${UNPARSED_NOTE}\n\n${HOME_NOTE}`);
    });

    test('says that the day is empty only when nothing is missing', () => {
        expect(renderDayAgenda({ events: [], failed: [], unread: [] }, NOON, ZONE)).toBe(EMPTY_DAY_AGENDA);
        expect(EMPTY_DAY_AGENDA).toBe('No calendar events today.');
        expect(renderDayAgenda({ events: [], failed, unread: [] }, NOON, ZONE)).toBe(UNPARSED_NOTE);
        expect(renderDayAgenda({ events: [], failed: [], unread }, NOON, ZONE)).toBe(HOME_NOTE);
    });
});
