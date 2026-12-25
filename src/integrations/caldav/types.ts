import { DateTime } from 'luxon';
import { CaldavError, withReaderText } from '@/errors';

/**
 * Calendar info returned from CalDAV server discovery.
 */
export interface CalendarInfo {
    path:         string
    displayName:  string
    color?:       string
    description?: string
}

/** A `YYYY-MM-DD` calendar date. It names a day, not an instant, so it never shifts across zones. */
export type LocalDate = string & { readonly __localDate: unique symbol };

/** A zone-less `YYYY-MM-DDTHH:mm:ss` wall-clock time (an iCalendar floating DATE-TIME). */
export type LocalDateTime = string & { readonly __localDateTime: unique symbol };

const LOCAL_DATE_FORMAT = 'yyyy-MM-dd';
const LOCAL_DATE_TIME_FORMAT = "yyyy-MM-dd'T'HH:mm:ss";

/**
 * Round-trips `value` through `format`, so only a real calendar value in exactly that shape survives.
 * Validity is checked first: an invalid DateTime formats as `Invalid DateTime`, which would round-trip itself.
 */
function isExactLocalValue(value: string, format: string): boolean {
    const parsed = DateTime.fromFormat(value, format, { zone: 'utc' });
    return parsed.isValid && parsed.toFormat(format) === value;
}

/*
 * The values come from a calendar, so the errors below have them only in the text for the reader
 * ({@link withReaderText}), because the log must not hold them.
 */

/** Checked constructor for {@link LocalDate}: rejects impossible dates (`2026-02-29`) and any other shape. */
export function createLocalDate(value: string): LocalDate {
    if(!isExactLocalValue(value, LOCAL_DATE_FORMAT)) {
        throw withReaderText(new CaldavError('Invalid calendar date'), `Invalid calendar date: ${value}`);
    }
    return value as LocalDate;
}

/** Checked constructor for {@link LocalDateTime}: rejects offsets, `Z`, fractional seconds and impossible times. */
export function createLocalDateTime(value: string): LocalDateTime {
    if(!isExactLocalValue(value, LOCAL_DATE_TIME_FORMAT)) {
        throw withReaderText(new CaldavError('Invalid floating calendar time'), `Invalid floating calendar time: ${value}`);
    }
    return value as LocalDateTime;
}

/**
 * When a calendar event happens. The three iCalendar shapes are genuinely different things:
 * - `all_day`: a run of calendar dates, `endExclusive` being the first date not covered.
 * - `floating`: zone-less wall-clock times, interpreted in whoever is viewing's display zone.
 * - `timed`: real instants, with the IANA/offset zone the source calendar gave them.
 */
export type CalendarTimeRange
    = | { kind: 'all_day', start: LocalDate, endExclusive: LocalDate }
      | { kind: 'floating', start: LocalDateTime, end: LocalDateTime }
      | { kind: 'timed', start: Date, end: Date, timezone?: string };

/** Unchecked input for {@link createCalendarTimeRange}: the same variants with plain strings. */
export type CalendarTimeRangeInput
    = | { kind: 'all_day', start: string, endExclusive: string }
      | { kind: 'floating', start: string, end: string }
      | { kind: 'timed', start: Date, end: Date, timezone?: string };

/**
 * The one checked constructor for {@link CalendarTimeRange}. Throws `CaldavError` for a malformed
 * endpoint, an invalid `Date`, or an end before its start (an all-day range must cover at least
 * one date). Timed endpoints are copied so the range never shares a mutable `Date` with its source.
 */
export function createCalendarTimeRange(input: CalendarTimeRangeInput): CalendarTimeRange {
    switch(input.kind) {
        case 'all_day': {
            const start = createLocalDate(input.start);
            const endExclusive = createLocalDate(input.endExclusive);
            if(endExclusive <= start) {
                throw withReaderText(new CaldavError('All-day end must be after start'), `All-day end ${endExclusive} must be after start ${start}`);
            }
            return { kind: 'all_day', start, endExclusive };
        }
        case 'floating': {
            const start = createLocalDateTime(input.start);
            const end = createLocalDateTime(input.end);
            if(end < start) {
                throw withReaderText(new CaldavError('Floating end precedes start'), `Floating end ${end} precedes start ${start}`);
            }
            return { kind: 'floating', start, end };
        }
        case 'timed': {
            const startMs = input.start.getTime();
            const endMs = input.end.getTime();
            if(Number.isNaN(startMs) || Number.isNaN(endMs) || endMs < startMs) {
                throw new CaldavError('Invalid timed calendar endpoints');
            }
            return { kind: 'timed', start: new Date(startMs), end: new Date(endMs), timezone: input.timezone };
        }
    }
}

/**
 * Normalized calendar event.
 */
export interface CalendarEvent {
    /** The event's UID, or its {@link objectId} when it has none. */
    uid:           string
    summary:       string
    time:          CalendarTimeRange
    location?:     string
    description?:  string
    attendees?:    string[]
    calendarLabel: string    // Which calendar this came from
    status?:       'confirmed' | 'tentative' | 'cancelled'
    /**
     * Which occurrence of a repeating event this is, by its start before any rescheduling: an ISO
     * instant, a date or a wall-clock time. An edited occurrence keeps the id of the one it replaces.
     */
    recurrenceId?: string
    /**
     * An opaque token for the calendar object that this event was read from, which holds one event
     * with all its occurrences. It still identifies the event when the object can no longer be
     * parsed. For comparisons only: it means nothing to the agent.
     */
    objectId?:     string
}

/**
 * Something a read could not represent: a calendar object that could not be read at all or in which
 * no complete event was found, a repeating event whose RRULE could not be read, one that could not
 * be expanded, or an event or one edited occurrence whose time could not be decoded.
 */
export interface FailedCalendarEvent {
    /** The event's UID. When that is unknown (the event has none, or the whole object could not be read), the {@link CalendarEvent.objectId}. */
    uid:            string
    /** Set only when the UID is unknown: the label of the event's calendar, to name it by instead of `uid`. */
    calendarLabel?: string
    /** Set only when a single edited occurrence failed: its {@link CalendarEvent.recurrenceId}. The other occurrences were read. */
    recurrenceId?:  string
    reason:         string
}

/**
 * A registered calendar whose events a read could not include: its server failed (connect,
 * calendar discovery or an event fetch), or the server does not list the calendar's registered
 * path. Its events are missing from the result, not absent from the calendar.
 */
export interface UnavailableCalendar {
    /** The registered server's description. */
    server:   string
    /** The calendar's registered label. */
    calendar: string
    reason:   string
}

/**
 * What a calendar read could not cover: the unread calendars (empty when every calendar was read),
 * or `'all'` when the whole read failed, in which case the calendars' names may be unknown.
 */
export type UnreadCalendars = UnavailableCalendar[] | 'all';

/**
 * Result of fetching calendar events.
 * `events` contains successfully parsed events; `failed` contains objects and
 * events that could not be read, expanded or decoded; `unavailable` names every registered calendar
 * the read could not cover — none of them is ever silently dropped.
 */
export interface CalendarEventsResult {
    events:      CalendarEvent[]
    failed:      FailedCalendarEvent[]
    unavailable: UnavailableCalendar[]
}
