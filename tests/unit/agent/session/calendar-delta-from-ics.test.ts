import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as ical from 'node-ical';
import type { DAVCalendarObject } from 'tsdav';
import { mockLogger } from '../../../setup';
import { createContextPolicy } from '@/agent/session/context-policy';
import type { CalendarServerEntry } from '@/integrations/caldav';
import { CalDAVClient, type CalDAVClientDependencies } from '@/integrations/caldav/client';

/** `ContextPolicy.calendarDelta` over the real CalDAV client and the real node-ical; only the DAV transport is a double. */

const TZ = 'America/Los_Angeles';
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** Noon in `TZ` on 2026-01-14. */
const T0 = Date.parse('2026-01-14T20:00:00.000Z');

const SERVER: CalendarServerEntry = {
    serverId:    '00000000-0000-0000-0000-000000000001' as CalendarServerEntry['serverId'],
    description: 'iCloud',
    serverUrl:   'https://caldav.example.com',
    username:    'user',
    password:    'pass',
    calendars:   [{ calendarPath: '/cal/home/', label: 'Home' }],
};

const vevent = (...lines: string[]): string => ['BEGIN:VEVENT', ...lines, 'END:VEVENT'].join('\r\n');
const vcalendar = (...components: string[]): string => ['BEGIN:VCALENDAR', ...components, 'END:VCALENDAR'].join('\r\n');

/**
 * Returns a function that moves the clock on by `afterMs`, polls and marks the result as shown. Each
 * poll reads the next element of `reads`, a map from an object's file name to its ICS text. The
 * result lists what the poll reported: `+`, `-` and `~` entries, then any new note.
 */
function setup(reads: Record<string, string>[]) {
    let t = T0;
    let next = 0;
    const dav = {
        fetchCalendars:       async () => [{ url: 'https://caldav.example.com/cal/home/' }],
        fetchCalendarObjects: async (): Promise<DAVCalendarObject[]> => Object.entries(reads[next++]).map(([path, data]) => ({ url: `https://caldav.example.com/cal/home/${path}`, data })),
    };
    const dependencies: CalDAVClientDependencies = {
        // boundary cast: the double implements only the two transport calls that the client makes
        createDAVClient:      (async () => dav) as unknown as CalDAVClientDependencies['createDAVClient'],
        parseICS:             ical.sync.parseICS,
        expandRecurringEvent: ical.expandRecurringEvent,
    };
    const client = new CalDAVClient({ cacheTtlMs: 0, dependencies });
    const policy = createContextPolicy({
        now:            () => t,
        contextBuilder: {
            loadRecentEventsSince: async () => [],
            loadStateTopSet:       async () => [],
            loadCalendarAgenda:    async (_userId, now) => {
                const { unavailable, ...read } = await client.getContextEvents([SERVER], now);
                return { ...read, unread: unavailable };
            },
        },
    });
    return async (afterMs = 0): Promise<string[]> => {
        t += afterMs;
        const delta = await policy.calendarDelta('u1', TZ);
        policy.markCalendarSeen('u1', delta);
        const lines = (sign: string, entries: typeof delta.agenda) => entries.map(entry => `${sign} ${entry.summary} ${entry.recurrenceId ?? ''}`.trim());
        return [...lines('+', delta.added), ...lines('-', delta.removed), ...lines('~', delta.changed), ...delta.unparsed?.isNew ? [delta.unparsed.note] : [], ...delta.unread?.isNew ? [delta.unread.note] : []];
    };
}

afterEach(() => {
    mockLogger.warn.mockClear();
});

describe('calendarDelta over real ICS text', () => {
    const nightly = (startHour: string, endHour: string, ...lines: string[]) => vcalendar(vevent(
        'UID:sleep', 'SUMMARY:Sleep', `DTSTART;TZID=${TZ}:20260101T${startHour}0000`, `DTEND;TZID=${TZ}:20260102T${endHour}0000`, 'RRULE:FREQ=DAILY', ...lines
    ));

    test('a nightly event that spans midnight is never changed by a new day, but moving it is a change (#250)', async () => {
        const poll = setup([
            { 'sleep.ics': nightly('23', '07') }, { 'sleep.ics': nightly('23', '07') }, { 'sleep.ics': nightly('23', '07') }, { 'sleep.ics': nightly('22', '06') },
        ]);
        await poll();

        expect(await poll(DAY_MS)).toEqual(['+ Sleep 2026-01-16T07:00:00.000Z']);
        expect(await poll(DAY_MS)).toEqual(['+ Sleep 2026-01-17T07:00:00.000Z']);
        expect(await poll(HOUR_MS)).toEqual(['~ Sleep 2026-01-16T06:00:00.000Z', '~ Sleep 2026-01-17T06:00:00.000Z']);
    });

    test('a cancelled occurrence that spans midnight is a removal, not a change into the next one', async () => {
        const poll = setup([{ 'sleep.ics': nightly('23', '07') }, { 'sleep.ics': nightly('23', '07', `EXDATE;TZID=${TZ}:20260114T230000`) }]);
        await poll();

        expect(await poll(DAY_MS)).toEqual(['+ Sleep 2026-01-16T07:00:00.000Z', '- Sleep 2026-01-15T07:00:00.000Z']);
    });

    test('editing one occurrence is a change of that occurrence', async () => {
        const edited = vcalendar(
            nightly('23', '07').split('\r\n').slice(1, -1).join('\r\n'),
            vevent('UID:sleep', 'SUMMARY:Early night', `RECURRENCE-ID;TZID=${TZ}:20260114T230000`, `DTSTART;TZID=${TZ}:20260114T210000`, `DTEND;TZID=${TZ}:20260115T070000`)
        );
        const poll = setup([{ 'sleep.ics': nightly('23', '07') }, { 'sleep.ics': edited }]);
        await poll();

        expect(await poll(HOUR_MS)).toEqual(['~ Early night 2026-01-15T07:00:00.000Z']);
    });

    describe('with an object that cannot be read (#248)', () => {
        const NOTE = "⚠️ 1 event couldn't be parsed and may be missing from this list, not cancelled.";
        const meeting = (uid: string) => vcalendar(vevent(`UID:${uid}`, `SUMMARY:${uid}`, `DTSTART;TZID=${TZ}:20260114T150000`, `DTEND;TZID=${TZ}:20260114T160000`));
        const broken = vcalendar(vevent('UID:work', 'DTSTART:20260114T230000Z', 'DTSTART:20260114T230000Z'));

        test('its event is mentioned, not removed, while genuine changes are reported, and it returns without a change', async () => {
            const poll = setup([
                { 'a.ics': meeting('work'), 'b.ics': meeting('home') }, { 'a.ics': broken, 'c.ics': meeting('new') }, { 'a.ics': meeting('work'), 'c.ics': meeting('new') },
            ]);
            await poll();

            expect(await poll(HOUR_MS)).toEqual(['+ new', '- home', NOTE]);
            expect(await poll(HOUR_MS)).toEqual([]);
        });

        test('an event whose object now reads as no event at all is mentioned, not removed', async () => {
            const poll = setup([{ 'a.ics': meeting('work') }, { 'a.ics': '' }, { 'a.ics': meeting('work') }]);
            await poll();

            expect(await poll(HOUR_MS)).toEqual([NOTE]);
            expect(await poll(HOUR_MS)).toEqual([]);
        });

        test('the occurrences of an event whose repeat rule became unreadable are mentioned, not removed', async () => {
            const warn = spyOn(console, 'warn').mockImplementation(() => undefined);
            const poll = setup([{ 'sleep.ics': nightly('23', '07') }, { 'sleep.ics': nightly('23', '07').replace('FREQ=DAILY', 'FREQ=DAILY;BYDAY=ZZ') }]);
            await poll();

            expect(await poll(HOUR_MS)).toEqual([NOTE]);
            warn.mockRestore();
        });

        test('an object that never parses hides no removal and is mentioned once', async () => {
            const poll = setup([
                { 'bad.ics': broken, 'a.ics': meeting('a'), 'b.ics': meeting('b') }, { 'bad.ics': broken, 'a.ics': meeting('a') }, { 'bad.ics': broken },
            ]);

            expect(await poll()).toEqual([NOTE]);
            expect(await poll(HOUR_MS)).toEqual(['- b']);
            expect(await poll(HOUR_MS)).toEqual(['- a']);
        });

        test('its event is not removed when it had silently moved to that object', async () => {
            const poll = setup([{ 'a.ics': meeting('work') }, { 'b.ics': meeting('work') }, { 'b.ics': broken }]);
            await poll();

            expect(await poll(HOUR_MS)).toEqual([]);
            expect(await poll(HOUR_MS)).toEqual([NOTE]);
        });

        test('an occurrence is not removed when its event had silently started to repeat', async () => {
            const repeating = meeting('work').replace('END:VEVENT', 'RRULE:FREQ=DAILY\r\nEND:VEVENT');
            const endsBeforeItStarts = vevent('UID:work', `RECURRENCE-ID;TZID=${TZ}:20260114T150000`, `DTSTART;TZID=${TZ}:20260114T160000`, `DTEND;TZID=${TZ}:20260114T150000`);
            const poll = setup([{ 'a.ics': meeting('work') }, { 'a.ics': repeating }, { 'a.ics': repeating.replace('END:VCALENDAR', `${endsBeforeItStarts}\r\nEND:VCALENDAR`) }]);
            await poll();

            expect(await poll(HOUR_MS)).toEqual([]);
            expect(await poll(HOUR_MS)).toEqual([NOTE]);
        });

        test('a broken object that is deleted is a removal', async () => {
            const poll = setup([{ 'a.ics': meeting('work') }, { 'a.ics': broken }, {}]);
            await poll();
            await poll(HOUR_MS);

            expect(await poll(HOUR_MS)).toEqual(['- work']);
        });

        test('an edited occurrence that cannot be decoded does not hide the cancellation of another one', async () => {
            const series = (...lines: string[]) => vevent('UID:sleep', 'SUMMARY:Sleep', `DTSTART;TZID=${TZ}:20260101T230000`, `DTEND;TZID=${TZ}:20260102T070000`, 'RRULE:FREQ=DAILY', ...lines);
            const endsBeforeItStarts = vevent('UID:sleep', `RECURRENCE-ID;TZID=${TZ}:20260113T230000`, `DTSTART;TZID=${TZ}:20260114T000000`, `DTEND;TZID=${TZ}:20260113T230000`);
            const poll = setup([{ 'a.ics': vcalendar(series()) }, { 'a.ics': vcalendar(series(`EXDATE;TZID=${TZ}:20260114T230000`), endsBeforeItStarts) }]);
            await poll();

            expect(await poll(HOUR_MS)).toEqual(['- Sleep 2026-01-15T07:00:00.000Z', NOTE]);
        });
    });
});
