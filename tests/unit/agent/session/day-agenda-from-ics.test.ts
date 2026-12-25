import { afterEach, describe, expect, test } from 'bun:test';
import type { DAVCalendarObject } from 'tsdav';
import { mockLogger } from '../../../setup';
import { createContextPolicy } from '@/agent/session/context-policy';
import type { CalendarServerEntry } from '@/integrations/caldav';
import { CalDAVClient, type CalDAVClientDependencies } from '@/integrations/caldav/client';

/** `ContextPolicy.calendarAgenda` over the real CalDAV client and the real node-ical; only the DAV transport is a double. */

const TZ = 'America/Los_Angeles';
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** Noon in `TZ` on 2026-01-14. */
const T0 = Date.parse('2026-01-14T20:00:00.000Z');

const HOME = { calendarPath: '/cal/home/', label: 'Home' };
const WORK = { calendarPath: '/cal/work/', label: 'Work' };

const vevent = (...lines: string[]): string => ['BEGIN:VEVENT', ...lines, 'END:VEVENT'].join('\r\n');
const vcalendar = (...components: string[]): string => ['BEGIN:VCALENDAR', ...components, 'END:VCALENDAR'].join('\r\n');
/** An event of one hour that starts at `hour` on 2026-01-14, `TZ` time. */
const meeting = (uid: string, hour = 15) => vcalendar(vevent(`UID:${uid}`, `SUMMARY:${uid}`, `DTSTART;TZID=${TZ}:20260114T${hour}0000`, `DTEND;TZID=${TZ}:20260114T${hour + 1}0000`));

/** What one poll reads: the texts of the objects in each calendar, by its label. A calendar that is left out is not registered. */
type Read = Partial<Record<'Home' | 'Work', string[]>>;

/** Returns a function that moves the clock on by `afterMs`, polls for the next element of `reads`, marks the result as shown and returns its text. */
function setup(reads: Read[]) {
    let t = T0;
    let next = 0;
    const dav = {
        fetchCalendars:       async () => [HOME, WORK].map(({ calendarPath }) => ({ url: `https://caldav.example.com${calendarPath}` })),
        fetchCalendarObjects: async ({ calendar }: { calendar: { url: string } }): Promise<DAVCalendarObject[]> => {
            const texts = reads[next - 1][calendar.url.includes('/home/') ? 'Home' : 'Work'] ?? [];
            return texts.map((data, index) => ({ url: `${calendar.url}${index}.ics`, data }));
        },
    };
    const dependencies: CalDAVClientDependencies = {
        // boundary cast: the double implements only the two transport calls that the client makes
        createDAVClient: (async () => dav) as unknown as CalDAVClientDependencies['createDAVClient'],
    };
    const client = new CalDAVClient({ cacheTtlMs: 0, dependencies });
    const policy = createContextPolicy({
        now:            () => t,
        contextBuilder: {
            loadRecentEventsSince: async () => [],
            loadStateTopSet:       async () => [],
            loadCalendarAgenda:    async (_userId, now) => {
                const read = reads[next++];
                const server: CalendarServerEntry = {
                    serverId:    '00000000-0000-0000-0000-000000000001' as CalendarServerEntry['serverId'],
                    description: 'iCloud',
                    serverUrl:   'https://caldav.example.com',
                    username:    'user',
                    password:    'pass',
                    calendars:   [HOME, WORK].filter(({ label }) => label in read),
                };
                const { unavailable, ...result } = await client.getContextEvents([server], now);
                return { ...result, unread: unavailable };
            },
        },
    });
    return async (afterMs = 0): Promise<string | undefined> => {
        t += afterMs;
        const agenda = await policy.calendarAgenda('u1', TZ);
        policy.markCalendarSeen('u1', agenda);
        return agenda?.text;
    };
}

/** The agenda of 2026-01-14 with these lines. */
const today = (...lines: string[]) => ['## Calendar', '### Today (Wed Jan 14)', ...lines].join('\n');

afterEach(() => {
    mockLogger.warn.mockClear();
});

describe('calendarAgenda over real ICS text', () => {
    test('lists a nightly event that spans midnight under the day on which each night starts', async () => {
        const nightly = vcalendar(vevent('UID:sleep', 'SUMMARY:Sleep', `DTSTART;TZID=${TZ}:20260101T230000`, `DTEND;TZID=${TZ}:20260102T070000`, 'RRULE:FREQ=DAILY'));
        const poll = setup([{ Home: [nightly] }, { Home: [nightly] }]);
        await poll();

        expect(await poll(DAY_MS)).toBe([
            '## Calendar',
            '### Yesterday (Wed Jan 14)',
            '- 23:00–07:00 PST (07:00–15:00 UTC): Sleep [Home]',
            '### Today (Thu Jan 15)',
            '- 23:00–07:00 PST (07:00–15:00 UTC): Sleep [Home]',
        ].join('\n'));
    });

    test('mentions an event whose object can no longer be read, once, and lists it again later (#248)', async () => {
        const poll = setup([{ Home: [meeting('work')] }, { Home: [''] }, { Home: [''] }, { Home: [meeting('work')] }]);
        const complete = today('- 15:00–16:00 PST (23:00–00:00 UTC): work [Home]');
        expect(await poll()).toBe(complete);

        expect(await poll(HOUR_MS)).toBe("⚠️ 1 event couldn't be parsed and may be missing from this list, not cancelled.");
        expect(await poll(HOUR_MS)).toBeUndefined();
        expect(await poll(HOUR_MS)).toBe(complete);
    });

    describe('with the same event in two calendars (#265)', () => {
        const atWork = '- 15:00–16:00 PST (23:00–00:00 UTC): sync [Work]';

        test('shows it once, and both times when only one copy moves', async () => {
            const poll = setup([{ Home: [meeting('sync')], Work: [meeting('sync')] }, { Home: [meeting('sync', 13)], Work: [meeting('sync')] }]);
            expect(await poll()).toBe(today('- 15:00–16:00 PST (23:00–00:00 UTC): sync [Home, Work]'));

            expect(await poll(HOUR_MS)).toBe(today('- 13:00–14:00 PST (21:00–22:00 UTC): sync [Home]', atWork));
        });

        test('shows what is left when one copy is deleted', async () => {
            const poll = setup([{ Home: [meeting('sync')], Work: [meeting('sync')] }, { Home: [], Work: [meeting('sync')] }]);
            await poll();

            expect(await poll(HOUR_MS)).toBe(today(atWork));
        });
    });

    test('shows the agenda without a calendar that was removed, and does not call its events cancelled (#265)', async () => {
        const poll = setup([{ Home: [meeting('dentist')], Work: [meeting('sync')] }, { Work: [meeting('sync')] }, {}]);
        await poll();

        expect(await poll(HOUR_MS)).toBe(today('- 15:00–16:00 PST (23:00–00:00 UTC): sync [Work]'));
        expect(await poll(HOUR_MS)).toBe('No calendar events today.');
    });
});
