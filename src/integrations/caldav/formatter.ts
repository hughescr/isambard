import { DateTime } from 'luxon';
import { dayOrderMs, displayDay, resolveToInstant } from './time-range';
import type { CalendarEvent, CalendarTimeRange, FailedCalendarEvent, UnreadCalendars } from './types';

/**
 * Format calendar events for context injection.
 * Groups by day, shows relative timing, includes all details since events are small.
 *
 * @param events - Calendar events to format
 * @param now - Current time reference
 * @param displayTimezone - IANA zone the agenda is rendered in (Izzy's local zone for perch context, the viewer's for a DM)
 * @returns Formatted calendar context string
 */
export function formatCalendarContext(
    events:          CalendarEvent[],
    now:             Date,
    displayTimezone: string
): string {
    // Stryker disable next-line llm: an array length is a non-negative integer, so `<= 0` and `=== 0` select the same inputs.
    if(events.length === 0) {
        return '';
    }

    const nowDT      = DateTime.fromJSDate(now, { zone: displayTimezone });
    const todayStart = nowDT.startOf('day');

    // Group events by day
    const dayGroups = new Map<string, CalendarEvent[]>();

    for(const event of events) {
        const dayKey   = displayDay(event.time, displayTimezone);
        const existing = dayGroups.get(dayKey) ?? [];
        existing.push(event);
        dayGroups.set(dayKey, existing);
    }

    // Sort days chronologically
    const sortedDays = [...dayGroups.entries()].toSorted(([a], [b]) => a.localeCompare(b));

    const sections: string[] = ['## Calendar'];

    for(const [dayKey, dayEvents] of sortedDays) {
        const dayDT    = DateTime.fromISO(dayKey, { zone: displayTimezone });
        const dayLabel = formatDayLabel(dayDT, todayStart);

        sections.push(`### ${dayLabel}`);

        // Sort events: all-day first, then by start time
        const sorted = dayEvents.toSorted((a, b) => dayOrderMs(a.time, displayTimezone) - dayOrderMs(b.time, displayTimezone));

        for(const event of sorted) {
            sections.push(formatEventLine(event, displayTimezone));
        }
    }

    return sections.join('\n');
}

function formatDayLabel(dayDT: DateTime, todayStart: DateTime): string {
    // Stryker disable next-line llm: dayDT is parsed from a date-only yyyy-MM-dd key, so it already sits at the start of its day in this zone (luxon resolves a DST midnight gap identically for both).
    const diff    = dayDT.startOf('day').diff(todayStart, 'days').days;
    const dayName = dayDT.toFormat('ccc');   // Mon, Tue, etc.
    const dateStr = dayDT.toFormat('LLL d'); // Mar 18

    if(diff === -1) {
        return `Yesterday (${dayName} ${dateStr})`;
    }
    if(diff === 0) {
        return `Today (${dayName} ${dateStr})`;
    }
    if(diff === 1) {
        return `Tomorrow (${dayName} ${dateStr})`;
    }
    return `${dayName} ${dateStr}`;
}

function formatTimeRange(startMs: number, endMs: number, zone: string): string {
    const startDT = DateTime.fromMillis(startMs, { zone });
    const endDT   = DateTime.fromMillis(endMs, { zone });
    const startTime = startDT.toFormat('HH:mm');
    const endTime   = endDT.toFormat('HH:mm');
    const abbr      = startDT.toFormat('ZZZZ');
    return `${startTime}–${endTime} ${abbr}`;
}

function buildTimeSuffix(time: Extract<CalendarTimeRange, { kind: 'timed' }>, displayTimezone: string): string {
    // Collect all relevant timezones, deduplicate, preserve order.
    // Primary display timezone is already shown by formatEventLine, so skip it.
    const seen = new Set<string>([displayTimezone]);
    const suffixZones: string[] = [];

    // Event's native timezone (from iCal data)
    // Stryker disable next-line llm: the very next guard is a truthiness check, and undefined and '' are both falsy there, so the `|| ''` fallback is inert.
    const eventTz = time.timezone;
    if(eventTz && !seen.has(eventTz)) {
        // Stryker disable next-line ArrayMethodSwap: suffixZones is newly allocated and still empty here, so this first insertion has the same order.
        suffixZones.push(eventTz);
        seen.add(eventTz);
    }

    // UTC as reference
    if(!seen.has('UTC')) {
        suffixZones.push('UTC');
    }

    if(suffixZones.length === 0) {
        return '';
    }

    const parts = suffixZones.map(tz => formatTimeRange(time.start.getTime(), time.end.getTime(), tz));
    return ` (${parts.join(' / ')})`;
}

function formatEventLine(event: CalendarEvent, displayTimezone: string): string {
    let line: string;

    switch(event.time.kind) {
        case 'all_day': {
            line = `- All day: ${event.summary}`;
            break;
        }
        case 'floating': {
            // A floating time has no native zone, so there is no suffix: it is shown in (and means) the display zone.
            const { startMs, endMs } = resolveToInstant(event.time, displayTimezone);
            line = `- ${formatTimeRange(startMs, endMs, displayTimezone)}: ${event.summary}`;
            break;
        }
        case 'timed': {
            const displayRange = formatTimeRange(event.time.start.getTime(), event.time.end.getTime(), displayTimezone);
            const suffix = buildTimeSuffix(event.time, displayTimezone);
            line = `- ${displayRange}${suffix}: ${event.summary}`;
            break;
        }
    }

    // Calendar label
    line += ` [${event.calendarLabel}]`;

    // Location
    if(event.location) {
        line += ` @ ${event.location}`;
    }

    // Attendee count
    if(event.attendees && event.attendees.length > 0) {
        const count  = event.attendees.length;
        const plural = count === 1 ? 'attendee' : 'attendees';
        line += ` (${count} ${plural})`;
    }

    // Status if not confirmed (tentative or cancelled)
    if(event.status && event.status !== 'confirmed') {
        line += ` [${event.status}]`;
    }

    return line;
}

/**
 * The one-line note that says how many events an agenda may leave out because they could not be
 * expanded or decoded. It gives no reason, which is only diagnostic.
 *
 * @param failed - The events that could not be parsed
 * @returns The note, or `undefined` when every event was parsed
 */
export function formatUnparsedEventsNote(failed: readonly FailedCalendarEvent[]): string | undefined {
    if(failed.length === 0) {
        return undefined;
    }
    const plural = failed.length === 1 ? 'event' : 'events';
    return `⚠️ ${failed.length} ${plural} couldn't be parsed and may be missing from this list, not cancelled.`;
}

/**
 * The one-line note that says which calendars an agenda leaves out, so that a gap is never taken
 * for an empty or cancelled schedule. It holds only the user-entered calendar and server labels,
 * on one line, never the failure reason, which can carry a URL or credentials. Each distinct label
 * is named once: several users can share a calendar, and different calendars can share a label, so
 * the note gives no count.
 *
 * @param unread - What the read could not cover
 * @returns The note, or `undefined` when every calendar was read
 */
export function formatUnreadCalendarsNote(unread: UnreadCalendars): string | undefined {
    if(unread === 'all') {
        return '⚠️ The calendars could not be read, so their events are missing from this list, not cancelled.';
    }
    if(unread.length === 0) {
        return undefined;
    }
    const names = new Set(unread.map(({ calendar, server }) => `${toSingleLine(calendar)} (${toSingleLine(server)})`));
    return `⚠️ Some calendars could not be read, so their events are missing from this list, not cancelled: ${[...names].join(', ')}.`;
}

/** Collapses every run of whitespace and control characters (U+0085 NEXT LINE is not in `\s`) to one space. */
function toSingleLine(label: string): string {
    return label.replaceAll(/[\s\p{Cc}]+/gu, ' ').trim();
}
