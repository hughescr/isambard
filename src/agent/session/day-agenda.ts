/**
 * One local day's agenda as text: which events belong to the day, and how the agent is shown them.
 * Pure module -- no I/O, no service dependencies. `ContextPolicy.calendarAgenda` compares the text
 * with the one it showed last, so two reads of the same events must give the same text.
 *
 * Event times keep their `CalendarTimeRange` variant throughout: an all-day date is matched against
 * the window's local dates (never converted to an instant), and a floating wall-clock time is
 * resolved in the viewer's display zone by the CalDAV module's single policy (`resolveToInstant`).
 *
 * @module agent/session/day-agenda
 */

import { DateTime } from 'luxon';
import type { ContextBuilder } from '../context-builder';
import { formatCalendarContext, formatUnparsedEventsNote, formatUnreadCalendarsNote, resolveToInstant, type CalendarEvent, type CalendarTimeRange } from '@/integrations/caldav';

/** The agenda of a day without events. It says nothing about why, since an event that is gone need not have been cancelled. */
export const EMPTY_DAY_AGENDA = 'No calendar events today.';

/**
 * Local-calendar-day bounds, in `timezone`, covering the instant `nowMs`. Two instants that
 * fall on the same local calendar day always yield the identical `{startMs, endMs}` pair, so two
 * polls made hours apart show the same day's agenda instead of two slightly offset windows.
 */
export function dayWindow(nowMs: number, timezone: string): { startMs: number, endMs: number } {
    const dt = DateTime.fromMillis(nowMs, { zone: timezone });
    return {
        startMs: dt.startOf('day').toMillis(),
        endMs:   dt.endOf('day').toMillis(),
    };
}

/**
 * The subset of `events` that overlaps `window`, as seen from `displayZone`:
 * - floating and timed events (floating resolved in `displayZone`) are kept when
 *   `end >= window.startMs AND start <= window.endMs` -- inclusive on both boundaries, so an event
 *   ending exactly at the window's start, or starting exactly at its end, counts as overlapping, and
 *   an event straddling midnight is kept while one entirely before or after the window is dropped;
 * - all-day events are compared as dates against the window's first and last local dates in
 *   `displayZone`, with an exclusive end: `start <= lastDate AND endExclusive > firstDate`, so a
 *   one-day event on the day after the window's last date, or ending (exclusively) on its first
 *   date, is dropped.
 */
export function eventsInWindow<T extends { time: CalendarTimeRange }>(events: readonly T[], window: { startMs: number, endMs: number }, displayZone: string): T[] {
    const bounds: WindowBounds = {
        ...window,
        firstDate: DateTime.fromMillis(window.startMs, { zone: displayZone }).toFormat('yyyy-MM-dd'),
        lastDate:  DateTime.fromMillis(window.endMs, { zone: displayZone }).toFormat('yyyy-MM-dd'),
    };
    return events.filter(event => overlapsWindow(event.time, bounds, displayZone));
}

/** A day window as both instants and its first/last local dates in the display zone. */
interface WindowBounds {
    startMs:   number
    endMs:     number
    firstDate: string
    lastDate:  string
}

/** {@link eventsInWindow}'s per-variant overlap predicate. */
function overlapsWindow(time: CalendarTimeRange, bounds: WindowBounds, displayZone: string): boolean {
    switch(time.kind) {
        case 'all_day': {
            return time.start <= bounds.lastDate && time.endExclusive > bounds.firstDate;
        }
        case 'floating':
        case 'timed': {
            const { startMs, endMs } = resolveToInstant(time, displayZone);
            return endMs >= bounds.startMs && startMs <= bounds.endMs;
        }
    }
}

/**
 * `events` with the copies of one occurrence that several calendars hold joined into one event,
 * labelled with all those calendars. Copies that would not look the same in the agenda stay apart.
 */
function joinCopies(events: readonly CalendarEvent[]): CalendarEvent[] {
    const groups = Map.groupBy(events, ({ uid, recurrenceId, time, summary, location, attendees, status }) => JSON.stringify([uid, recurrenceId, time, summary, location, attendees, status]));
    return [...groups.values()].map(copies => ({
        ...copies[0]!, // a group is never empty
        calendarLabel: [...new Set(copies.map(event => event.calendarLabel))].join(', '),
    }));
}

/**
 * The agenda of the local day that holds `nowMs`: its events, then a note for events that could not
 * be parsed and one that names the calendars that could not be read. {@link EMPTY_DAY_AGENDA} when
 * there is neither an event nor a note. An event that is the same in several calendars is listed
 * once, with all their labels. Events that start together are in the order of their UIDs, since a
 * server need not list them in the same order each time.
 */
export function renderDayAgenda({ events, failed, unread }: Awaited<ReturnType<ContextBuilder['loadCalendarAgenda']>>, nowMs: number, timezone: string): string {
    const today = joinCopies(eventsInWindow(events, dayWindow(nowMs, timezone), timezone)).toSorted((a, b) => a.uid.localeCompare(b.uid));
    const parts = [formatCalendarContext(today, new Date(nowMs), timezone), formatUnparsedEventsNote(failed), formatUnreadCalendarsNote(unread)];
    return parts.filter(Boolean).join('\n\n') || EMPTY_DAY_AGENDA;
}
