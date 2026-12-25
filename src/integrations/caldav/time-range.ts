/**
 * The one rule for showing a {@link CalendarTimeRange} in a display zone.
 *
 * A `floating` wall-clock time is read in the display zone, never in the host zone. One that falls in
 * a DST gap shifts forward by the gap (Luxon's rule), and one that occurs twice is the earlier of the
 * two. An `all_day` range is never converted to an instant.
 *
 * @module integrations/caldav/time-range
 */

import { DateTime } from 'luxon';
import type { CalendarTimeRange, LocalDateTime } from './types';
import { CaldavError, withReaderText } from '@/errors';

/** A floating wall-clock time as an instant in `displayZone`, under the module's DST policy. */
export function resolveFloating(value: LocalDateTime, displayZone: string): DateTime {
    const resolved = DateTime.fromISO(value, { zone: displayZone });
    if(!resolved.isValid) {
        throw withReaderText(new CaldavError('Invalid calendar display zone'), `Invalid calendar display zone: ${displayZone}`);
    }
    // Luxon lists an ambiguous (repeated) wall time's instants earliest first; any other time has one.
    return resolved.getPossibleOffsets()[0]!;
}

/** Epoch-millisecond endpoints of a floating or timed range. All-day ranges have no instant form. */
export function resolveToInstant(range: Exclude<CalendarTimeRange, { kind: 'all_day' }>, displayZone: string): { startMs: number, endMs: number } {
    switch(range.kind) {
        case 'floating': {
            return { startMs: resolveFloating(range.start, displayZone).toMillis(), endMs: resolveFloating(range.end, displayZone).toMillis() };
        }
        case 'timed': {
            return { startMs: range.start.getTime(), endMs: range.end.getTime() };
        }
    }
}

/**
 * The `YYYY-MM-DD` day a range starts on for a viewer in `displayZone`; all-day dates never move.
 *
 * Keep `timed` directly after `all_day`: an `all_day` start that fell through into `floating` would
 * give the same result, so no test could catch a mutant that removes the `all_day` case.
 */
export function displayDay(range: CalendarTimeRange, displayZone: string): string {
    switch(range.kind) {
        case 'all_day': {
            return range.start;
        }
        case 'timed': {
            return DateTime.fromJSDate(range.start, { zone: displayZone }).toFormat('yyyy-MM-dd');
        }
        case 'floating': {
            return range.start.slice(0, 10);
        }
    }
}

/**
 * Sort position of a range within one display day: all-day ranges ahead of every floating or timed
 * start (which order by their resolved instant). Only meaningful between ranges on the same day.
 */
export function dayOrderMs(range: CalendarTimeRange, displayZone: string): number {
    switch(range.kind) {
        case 'all_day': {
            // Stryker disable next-line LlmProperty: Number.MIN_SAFE_INTEGER is exactly -Number.MAX_SAFE_INTEGER (-(2^53 - 1)), so the negated constant is the same number. Other LlmProperty mutants of this line are observable and are pinned by time-range.test.ts "dayOrderMs places an all-day range ahead of every instant" and formatter.test.ts "sorts all-day events before timed events on same day".
            return Number.MIN_SAFE_INTEGER;
        }
        case 'floating':
        case 'timed': {
            return resolveToInstant(range, displayZone).startMs;
        }
    }
}

/**
 * Zone-independent total-order key for raw event lists that have no display zone (the CalDAV
 * client's merged results): start date (all-day date / floating local date / timed UTC date),
 * then all-day, floating, timed, then the local or UTC time of day. Plain string comparison of
 * these keys is transitive across mixed variants.
 */
export function calendarSortKey(range: CalendarTimeRange): string {
    switch(range.kind) {
        case 'all_day': {
            return `${range.start}|0|`;
        }
        case 'floating': {
            return `${range.start.slice(0, 10)}|1|${range.start.slice(11)}`;
        }
        case 'timed': {
            const iso = range.start.toISOString();
            return `${iso.slice(0, 10)}|2|${iso.slice(11)}`;
        }
    }
}
