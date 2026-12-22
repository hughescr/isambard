import { describe, expect, test } from 'bun:test';
import * as ical from 'node-ical';
import type { DAVCalendarObject } from 'tsdav';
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

describe('calendarDelta over real ICS text', () => {
    const nightly = (startHour: string, endHour: string) => vcalendar(vevent(
        'UID:sleep', 'SUMMARY:Sleep', `DTSTART;TZID=${TZ}:20260101T${startHour}0000`, `DTEND;TZID=${TZ}:20260102T${endHour}0000`, 'RRULE:FREQ=DAILY'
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

    test('editing one occurrence is a change of that occurrence', async () => {
        const edited = vcalendar(
            nightly('23', '07').split('\r\n').slice(1, -1).join('\r\n'),
            vevent('UID:sleep', 'SUMMARY:Early night', `RECURRENCE-ID;TZID=${TZ}:20260114T230000`, `DTSTART;TZID=${TZ}:20260114T210000`, `DTEND;TZID=${TZ}:20260115T070000`)
        );
        const poll = setup([{ 'sleep.ics': nightly('23', '07') }, { 'sleep.ics': edited }]);
        await poll();

        expect(await poll(HOUR_MS)).toEqual(['~ Early night 2026-01-15T07:00:00.000Z']);
    });
});
