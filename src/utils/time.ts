import { logger } from '@hughescr/logger';
import { DateTime, IANAZone } from 'luxon';
import { z } from 'zod';

/**
 * Time thresholds for relative time formatting.
 * These constants define the boundaries between different time units.
 */
const SECONDS_THRESHOLD = 60;  // < 60 seconds = "just now"
const MINUTES_THRESHOLD = 60;  // < 60 minutes = show minutes
const HOURS_THRESHOLD = 24;    // < 24 hours = show hours
const DAYS_THRESHOLD = 7;      // < 7 days = show days
const MONTHS_THRESHOLD = 12;   // < 12 months = show months

/**
 * Time of day categories based on UTC hour.
 */
export const timeOfDaySchema = z.enum(['morning', 'afternoon', 'evening', 'night']);
type TimeOfDay = z.infer<typeof timeOfDaySchema>;

/**
 * Day of week names.
 */
export const dayOfWeekSchema = z.enum([
    'Sunday',
    'Monday',
    'Tuesday',
    'Wednesday',
    'Thursday',
    'Friday',
    'Saturday',
]);
type DayOfWeek = z.infer<typeof dayOfWeekSchema>;

/**
 * Complete time context for prompt injection.
 */
export const timeContextSchema = z.object({
    utc:           z.iso.datetime(),
    dayOfWeek:     dayOfWeekSchema,
    timeOfDay:     timeOfDaySchema,
    utcDayOfWeek:  dayOfWeekSchema,
    utcTimeOfDay:  timeOfDaySchema,
    userTimezone:  z.string().optional(),
    userLocalTime: z.string().optional(),
});
export type TimeContext = z.infer<typeof timeContextSchema>;

/**
 * Formats a date as short relative time for search results using Luxon.
 * @param date - The date to format
 * @param now - Optional reference time (defaults to current time)
 * @returns Compact form like "2h ago", "3d ago", "2w ago"
 */
export function formatShortRelativeTime(date: Date, now: Date = new Date()): string {
    const dtDate = DateTime.fromJSDate(date);
    const dtNow = DateTime.fromJSDate(now);

    const seconds = Math.floor(dtNow.diff(dtDate, 'seconds').seconds);

    if(seconds < SECONDS_THRESHOLD) {
        return 'now';
    }

    const minutes = Math.floor(dtNow.diff(dtDate, 'minutes').minutes);
    if(minutes < MINUTES_THRESHOLD) {
        return `${minutes}m ago`;
    }

    const hours = Math.floor(dtNow.diff(dtDate, 'hours').hours);
    if(hours < HOURS_THRESHOLD) {
        return `${hours}h ago`;
    }

    const days = Math.floor(dtNow.diff(dtDate, 'days').days);
    if(days < DAYS_THRESHOLD) {
        return `${days}d ago`;
    }

    const weeks = Math.floor(dtNow.diff(dtDate, 'weeks').weeks);
    const months = Math.floor(dtNow.diff(dtDate, 'months').months);
    if(months < 1) {
        return `${weeks}w ago`;
    }

    if(months < MONTHS_THRESHOLD) {
        return `${months}mo ago`;
    }

    const years = Math.floor(dtNow.diff(dtDate, 'years').years);
    return `${years}y ago`;
}

/**
 * Resolves a timezone string to a valid IANA timezone.
 * @param userTimezone - Optional IANA timezone string
 * @returns Valid IANA timezone string (never undefined)
 */
export function resolveTimezone(userTimezone?: string): string {
    if(userTimezone) {
        if(IANAZone.isValidZone(userTimezone)) {
            return userTimezone;
        } else {
            logger.warn({ userTimezone }, 'Invalid timezone provided, falling back to server timezone');
        }
    }

    try {
        // Stryker disable next-line llm: Luxon's zoneName getter returns `this.isValid ? this.zone.name : null`; DateTime.local() with no arguments always yields a valid DateTime, so `.zoneName` and `.zone.name` are observationally identical here.
        return DateTime.local().zoneName;
    } catch{
        // Silent: DateTime.local().zoneName throws only on extreme misconfiguration where the system timezone
        // is unresolvable. Falling back to 'UTC' is the correct safe default; logging every
        // occurrence would not be actionable and the fallback value is the observable signal.
        return 'UTC';
    }
}

/**
 * Formats an ISO string as local datetime in the specified timezone.
 * @param isoString - ISO 8601 datetime string
 * @param timezone - IANA timezone string
 * @returns Local datetime string in format "YYYY-MM-DDTHH:mm:ss"
 */
export function formatLocalDateTime(isoString: string, timezone: string): string {
    return DateTime.fromISO(isoString).setZone(timezone).toFormat("yyyy-MM-dd'T'HH:mm:ss");
}

/**
 * Gets the time of day category of the local hour in the timezone.
 * @param timezone - Optional IANA timezone (defaults to server timezone)
 */
export function getTimeOfDay(date: Date, timezone?: string): TimeOfDay {
    const tz = timezone ?? resolveTimezone();
    const hour = DateTime.fromJSDate(date).setZone(tz).hour;

    if(hour >= 5 && hour < 12) {
        return 'morning';
    }
    // Stryker disable next-line NumberLiteralValue: hour 11 returns from the preceding morning branch before this condition
    if(hour >= 12 && hour < 17) {
        return 'afternoon';
    }
    // Stryker disable next-line NumberLiteralValue: hour 16 returns from the preceding afternoon branch before this condition
    if(hour >= 17 && hour < 21) {
        return 'evening';
    }
    return 'night';
}

/**
 * Gets the full day name for a date in the specified timezone.
 * @param date - The date
 * @param timezone - Optional IANA timezone (defaults to server timezone)
 * @returns Full day name (e.g., "Monday", "Tuesday")
 */
export function getDayOfWeek(date: Date, timezone?: string): DayOfWeek {
    const tz = timezone ?? resolveTimezone();
    return DateTime.fromJSDate(date).setZone(tz).weekdayLong as DayOfWeek;
}

/**
 * Builds a complete time context for prompt injection.
 * @param userTimezone - Optional IANA timezone (e.g., "America/Los_Angeles")
 * @returns TimeContext object with UTC time and local time (always populated)
 */
export function getCurrentTimeContext(userTimezone?: string): TimeContext {
    const now = new Date();
    const resolvedTimezone = resolveTimezone(userTimezone);

    const context: TimeContext = {
        utc:           now.toISOString(),
        dayOfWeek:     getDayOfWeek(now, resolvedTimezone),
        timeOfDay:     getTimeOfDay(now, resolvedTimezone),
        utcDayOfWeek:  getDayOfWeek(now, 'UTC'),
        utcTimeOfDay:  getTimeOfDay(now, 'UTC'),
        userTimezone:  resolvedTimezone,
        userLocalTime: formatLocalDateTime(now.toISOString(), resolvedTimezone),
    };

    return context;
}

/**
 * Dependencies for {@link createTimeHeaderFormatter}: the label a time header's server-timezone
 * line is stamped with.
 */
export interface TimeHeaderFormatterDeps {
    /** Label for the server-timezone line, e.g. `'- ${selfLabel}: ...'`. Pure utils has no
     * product-name knowledge, so the caller supplies it — see `src/agent/time-header.ts` for
     * the bound instance every producer in this codebase actually imports. */
    selfLabel: string
}

/**
 * Builds a formatter of the time header. The user's line is there only when their timezone differs
 * from the server's.
 * @example
 * ```
 * const formatTimeHeader = createTimeHeaderFormatter({ selfLabel: 'Assistant' });
 * formatTimeHeader('America/New_York');
 * // ## Current Time
 * // - UTC: 2026-02-09T22:30:00.000Z (Sunday evening)
 * // - Assistant: 2026-02-09T14:30:00 America/Los_Angeles (Sunday afternoon)
 * // - User: 2026-02-09T17:30:00 America/New_York (Sunday evening)
 * ```
 */
export function createTimeHeaderFormatter({ selfLabel }: TimeHeaderFormatterDeps): (userTimezone?: string) => string {
    return function formatTimeHeader(userTimezone?: string): string {
        const timeContext = getCurrentTimeContext();
        const selfTimezone = resolveTimezone();
        const selfLocal = formatLocalDateTime(timeContext.utc, selfTimezone);
        const selfDow = getDayOfWeek(new Date(timeContext.utc), selfTimezone);
        const selfTod = getTimeOfDay(new Date(timeContext.utc), selfTimezone);

        const lines = [
            '## Current Time',
            `- UTC: ${timeContext.utc} (${timeContext.utcDayOfWeek} ${timeContext.utcTimeOfDay})`,
            `- ${selfLabel}: ${selfLocal} ${selfTimezone} (${selfDow} ${selfTod})`,
        ];

        if(userTimezone && userTimezone !== selfTimezone) {
            const userLocal = formatLocalDateTime(timeContext.utc, userTimezone);
            const userDow = getDayOfWeek(new Date(timeContext.utc), userTimezone);
            const userTod = getTimeOfDay(new Date(timeContext.utc), userTimezone);
            lines.push(`- User: ${userLocal} ${userTimezone} (${userDow} ${userTod})`);
        }

        return lines.join('\n');
    };
}

/**
 * Short US timezone abbreviations folded to their one-letter-suffix form for envelope stamps.
 * Every other `Intl` short zone name (UTC, GMT, JST, GMT+9, ...) passes through verbatim.
 */
const ENVELOPE_ZONE_ABBREVIATION_FOLD: Record<string, string> = {
    PST: 'PT',
    PDT: 'PT',
    EST: 'ET',
    EDT: 'ET',
    CST: 'CT',
    CDT: 'CT',
    MST: 'MT',
    MDT: 'MT',
};

/**
 * Formats the timestamp of an envelope header: the local time in `timezone` and a short zone label.
 * @param now Envelope creation time
 * @param timezone IANA timezone string
 * @returns Stamp like '2026-09-04 14:07 PT'
 */
export function formatEnvelopeStamp(now: Date, timezone: string): string {
    const localStamp = DateTime.fromJSDate(now).setZone(timezone).toFormat('yyyy-MM-dd HH:mm');
    const zoneParts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, timeZoneName: 'short' }).formatToParts(now);
    const zoneAbbreviation = zoneParts.find(part => part.type === 'timeZoneName')?.value ?? timezone;
    const zoneLabel = ENVELOPE_ZONE_ABBREVIATION_FOLD[zoneAbbreviation] ?? zoneAbbreviation;

    return `${localStamp} ${zoneLabel}`;
}
