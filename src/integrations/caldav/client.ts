import { createHash } from 'node:crypto';
import { logger } from '@hughescr/logger';
import { DateTime } from 'luxon';
import * as ical from 'node-ical';
import { expandRecurringEvent } from 'node-ical';
import { createDAVClient, type DAVCalendar, type DAVCalendarObject } from 'tsdav';
import type { CalendarServerEntry } from './calendar-registry/types';
import { calendarSortKey } from './time-range';
import { createCalendarTimeRange, type CalendarInfo, type CalendarEvent, type CalendarEventsResult, type FailedCalendarEvent, type CalendarTimeRange, type UnavailableCalendar } from './types';
import { CaldavAuthError, CaldavError, CaldavTimeoutError } from '@/errors';
import type { ServiceHealthRegistry } from '@/services';

const CONSECUTIVE_FAILURE_THRESHOLD = 3;

/** What node-ical decoded for one VEVENT's (or one recurrence instance's) time. */
interface IcalTimeSource {
    start:        ical.DateWithTimeZone | undefined
    end:          ical.DateWithTimeZone | undefined
    isAllDay:     boolean
    /** The series DTSTART, set only for an RRULE-generated (non-override) instance. */
    seriesStart?: ical.DateWithTimeZone
}

const HOST_DATE_FORMAT = 'yyyy-MM-dd';
const HOST_WALL_CLOCK_FORMAT = "yyyy-MM-dd'T'HH:mm:ss";

/** node-ical builds DATE and zone-less DATE-TIME values from host-local components (`new Date(y, m, d, …)`), so read them back the same way (Luxon's default zone is the host zone). */
function hostLocal(date: Date, format: string): string {
    return DateTime.fromJSDate(date).toFormat(format);
}

/**
 * Classifies node-ical's decoded values into a checked {@link CalendarTimeRange}:
 * - a value node-ical could not parse is left as a raw string; it keeps the legacy `new Date(string)` instant reading;
 * - an all-day event's dates are its host-local calendar components (node-ical's exclusive DTEND);
 * - a `Date` carrying node-ical's runtime `tz` (a TZID, a borrowed VTIMEZONE, or `Etc/UTC` for a `Z` value) is a timed instant;
 * - any other `Date` is a floating wall-clock time. node-ical expands a floating RRULE in UTC, so an
 *   RRULE-generated instance's host-local hours drift across a host DST change: its nominal wall
 *   time is the series DTSTART's wall time advanced by the instance's elapsed offset from it, and it
 *   keeps the series' wall-clock span (DTSTART to DTEND), not node-ical's elapsed duration.
 *
 * Throws `RangeError` (from {@link createCalendarTimeRange}) when the values do not form a valid range.
 */
function buildTimeRange({ start, end, isAllDay, seriesStart }: IcalTimeSource): CalendarTimeRange {
    if(!(start instanceof Date) || !(end instanceof Date)) {
        return createCalendarTimeRange({ kind: 'timed', start: new Date(String(start)), end: new Date(String(end)) });
    }
    if(isAllDay) {
        return createCalendarTimeRange({ kind: 'all_day', start: hostLocal(start, HOST_DATE_FORMAT), endExclusive: hostLocal(end, HOST_DATE_FORMAT) });
    }
    // boundary cast: node-ical DateWithTimeZone lacks a `.tz` property in its .d.ts; the property exists at runtime and contains the TZID string
    const timezone = (start as Date & { tz?: string }).tz;
    if(timezone) {
        return createCalendarTimeRange({ kind: 'timed', start, end, timezone });
    }
    if(!(seriesStart instanceof Date)) {
        return createCalendarTimeRange({ kind: 'floating', start: hostLocal(start, HOST_WALL_CLOCK_FORMAT), end: hostLocal(end, HOST_WALL_CLOCK_FORMAT) });
    }
    // node-ical gives every instance the series' elapsed (DTEND - DTSTART) duration, which differs from its
    // wall-clock span when that first interval crosses a host DST change; map it back onto the series wall clock.
    const seriesWallStart = DateTime.fromISO(hostLocal(seriesStart, HOST_WALL_CLOCK_FORMAT), { zone: 'utc' });
    const seriesWallEnd = DateTime.fromISO(hostLocal(new Date(seriesStart.getTime() + end.getTime() - start.getTime()), HOST_WALL_CLOCK_FORMAT), { zone: 'utc' });
    const nominalStart = seriesWallStart.plus(start.getTime() - seriesStart.getTime());
    const nominalEnd = nominalStart.plus(seriesWallEnd.diff(seriesWallStart));
    return createCalendarTimeRange({ kind: 'floating', start: nominalStart.toFormat(HOST_WALL_CLOCK_FORMAT), end: nominalEnd.toFormat(HOST_WALL_CLOCK_FORMAT) });
}

/**
 * The identity of an override's occurrence: its RECURRENCE-ID, in the form that {@link occurrenceStart}
 * gives the generated occurrence it replaces. A value node-ical could not parse stays its raw text.
 */
function overriddenOccurrence(recurrenceId: ical.DateWithTimeZone): string {
    if(!(recurrenceId instanceof Date)) {
        return String(recurrenceId);
    }
    // boundary cast: node-ical sets `.tz` (as on an event's start) and `.dateOnly` at runtime; its .d.ts lacks them
    const { tz, dateOnly } = recurrenceId as Date & { tz?: string, dateOnly?: boolean };
    if(dateOnly) {
        return hostLocal(recurrenceId, HOST_DATE_FORMAT);
    }
    return tz ? recurrenceId.toISOString() : hostLocal(recurrenceId, HOST_WALL_CLOCK_FORMAT);
}

/** The identity of an RRULE-generated occurrence: when it starts, as an ISO instant, a date or a wall-clock time. */
function occurrenceStart(time: CalendarTimeRange): string {
    return time.kind === 'timed' ? time.start.toISOString() : time.start;
}

/** Zone-independent order for merged raw events by {@link calendarSortKey}; the stable sort keeps server/parse order for equal keys. */
function compareRawEvents(a: CalendarEvent, b: CalendarEvent): number {
    return calendarSortKey(a.time).localeCompare(calendarSortKey(b.time));
}

/**
 * The text of a calendar object with a marker property before each RRULE. node-ical drops a rule
 * that it cannot read and then parses the event as a single one; the marker, which it keeps on the
 * component that holds it, tells such an event from a one-off event (a VTIMEZONE has rules too).
 * Lines are unfolded first, as node-ical does, since a fold can split the property name.
 */
function markRepeatRules(data: string): string {
    return data.replaceAll(/\r?\n[ \t]/g, '').replaceAll(/\nRRULE(?=[:;])/gi, '\nX-ISAMBARD-RRULE:1$&');
}

/** Whether node-ical ignored this event's own repeat rule; see {@link markRepeatRules}. */
function isRepeatRuleIgnored(vevent: ical.VEvent): boolean {
    // node-ical stores an unknown X- property without the prefix; its .d.ts cannot name this one.
    // An empty rule in lower case leaves '' in `rrule`, not undefined.
    return !vevent.rrule && 'ISAMBARD-RRULE' in vevent;
}

/** The events parsed out of calendar objects, and the VEVENTs that could not be represented. */
type ParsedEvents = Pick<CalendarEventsResult, 'events' | 'failed'>;

/** Where an event was read from. */
interface EventOrigin {
    calendarLabel: string
    /** See {@link CalendarEvent.objectId}. */
    objectId:      string
}

const CALENDAR_NOT_LISTED = 'the server does not list this calendar at its registered path';

/**
 * A calendar's identity within one server account: its URL path, resolved against the server URL.
 * The host is deliberately ignored. tsdav 2.5.2 resolves listed calendar hrefs against the
 * account's calendar-home-set, which iCloud serves from a partition host (pNN-caldav.icloud.com),
 * while registrations made with earlier tsdav versions stored caldav.icloud.com URLs for the same
 * calendars; an exact URL comparison then matched none of them.
 *
 * `undefined` when the URL cannot be parsed against the server URL.
 */
function calendarPathKey(url: string, serverUrl: string): string | undefined {
    if(!URL.canParse(url, serverUrl)) {
        return undefined;
    }
    return new URL(url, serverUrl).pathname;
}

const CALENDAR_PATH_INVALID = 'the registered calendar path is not a valid URL';
const CALENDAR_PATH_AMBIGUOUS = 'the server lists more than one calendar at this path';
const SERVER_TIMED_OUT = 'the calendar server timed out';
const SERVER_REJECTED_CREDENTIALS = 'the calendar server could not be reached or rejected the credentials';
const SERVER_UNREADABLE = 'the calendar server could not be read';

/**
 * The reason the model is told when a whole server could not be read. It is chosen from the
 * error's class, never its text: that can carry the configured server URL (userinfo included)
 * or part of an upstream response body.
 */
function serverFailureReason(error: unknown): string {
    if(error instanceof CaldavTimeoutError) {
        return SERVER_TIMED_OUT;
    }
    if(error instanceof CaldavAuthError) {
        return SERVER_REJECTED_CREDENTIALS;
    }
    return SERVER_UNREADABLE;
}

/**
 * Finds the listed calendar for a registered path: the exact listed URL first, then, only when
 * exactly one listed calendar has the same URL path, that one. `reason` says why none was found.
 */
function matchListedCalendar(registeredPath: string, serverUrl: string, byUrl: Map<string, DAVCalendar>, byPath: Map<string, DAVCalendar[]>): { calendar: DAVCalendar } | { reason: string } {
    const exact = byUrl.get(registeredPath);
    if(exact) {
        return { calendar: exact };
    }
    const key = calendarPathKey(registeredPath, serverUrl);
    if(key === undefined) {
        return { reason: CALENDAR_PATH_INVALID };
    }
    const candidates = byPath.get(key) ?? [];
    if(candidates.length > 1) {
        return { reason: CALENDAR_PATH_AMBIGUOUS };
    }
    const [only] = candidates;
    return only ? { calendar: only } : { reason: CALENDAR_NOT_LISTED };
}

/** Indexes the listed calendars by path; a listed URL that cannot be parsed is never a path-fallback candidate. */
function groupCalendarsByPath(calendars: DAVCalendar[], serverUrl: string): Map<string, DAVCalendar[]> {
    const byPath = new Map<string, DAVCalendar[]>();
    for(const calendar of calendars) {
        const key = calendarPathKey(calendar.url, serverUrl);
        if(key !== undefined) {
            // Stryker disable next-line LlmArgument: the only reader of these groups is matchListedCalendar (client.ts:127-132), which uses a group's length and, when it holds exactly one calendar, that sole element, so the order inside a group of two or more is never observed; the other LlmArgument mutants on this line (dropping the new calendar or the existing group) are pinned by the test "reports a registered calendar as unavailable instead of guessing when several listed calendars share its path and none matches exactly".
            byPath.set(key, [...byPath.get(key) ?? [], calendar]);
        }
    }
    return byPath;
}

interface CachedResult {
    events:      CalendarEvent[]
    failed:      FailedCalendarEvent[]
    unavailable: UnavailableCalendar[]
    expiresAt:   number
}

type AttendeeItem = ical.Attendee;

interface CalDAVClientOptions {
    cacheTtlMs?:     number
    timeoutMs?:      number
    healthRegistry?: ServiceHealthRegistry
    dependencies?:   CalDAVClientDependencies
}

/** Dependencies supplied per client so test doubles cannot replace process-wide modules. */
export interface CalDAVClientDependencies {
    createDAVClient:      typeof createDAVClient
    parseICS:             typeof ical.sync.parseICS
    expandRecurringEvent: typeof expandRecurringEvent
}

const DEFAULT_DEPENDENCIES: CalDAVClientDependencies = {
    createDAVClient,
    parseICS: ical.sync.parseICS,
    expandRecurringEvent,
};

/**
 * CalDAV client wrapping tsdav and node-ical for calendar event fetching.
 */
export class CalDAVClient {
    readonly #cacheTtlMs:      number;
    readonly #timeoutMs:       number;
    readonly #cache =          new Map<string, CachedResult>();
    readonly #healthRegistry?: ServiceHealthRegistry;
    readonly #dependencies:    CalDAVClientDependencies;
    #consecutiveFailures =     0;

    constructor(optionsOrCacheTtlMs: CalDAVClientOptions | number = {}, timeoutMs = 15_000, dependencies: CalDAVClientDependencies = DEFAULT_DEPENDENCIES) {
        if(typeof optionsOrCacheTtlMs === 'number') {
            this.#cacheTtlMs     = optionsOrCacheTtlMs;
            this.#timeoutMs      = timeoutMs;
            this.#healthRegistry = undefined;
            this.#dependencies   = dependencies;
        } else {
            this.#cacheTtlMs     = optionsOrCacheTtlMs.cacheTtlMs ?? 300_000;
            this.#timeoutMs      = optionsOrCacheTtlMs.timeoutMs ?? 15_000;
            this.#healthRegistry = optionsOrCacheTtlMs.healthRegistry;
            this.#dependencies   = optionsOrCacheTtlMs.dependencies ?? DEFAULT_DEPENDENCIES;
        }
    }

    /**
     * Discover calendars on a CalDAV server.
     * Used during the /calendar add-server flow.
     */
    async discoverCalendars(serverUrl: string, username: string, password: string): Promise<CalendarInfo[]> {
        const client = await this.#createClient(serverUrl, username, password);
        const calendars = await this.#withTimeout(client.fetchCalendars(), this.#timeoutMs, 'fetchCalendars');
        return calendars.map((cal) => {
            // boundary cast: tsdav DAVCalendar omits calendarColor/calendarDescription from its .d.ts; these properties exist at runtime per CalDAV RFC 4791
            const calRecord = cal as unknown as Record<string, unknown>;
            const rawDisplayName = cal.displayName;
            const displayName = typeof rawDisplayName === 'string' && rawDisplayName.trim() !== '' ? rawDisplayName : cal.url;
            return {
                path:        cal.url,
                displayName,
                color:       calRecord.calendarColor as string | undefined,
                description: calRecord.calendarDescription as string | undefined,
            };
        });
    }

    /**
     * Fetch events from specified server entries in a date range.
     * Groups by server to minimize connections.
     *
     * Returns `{ events, failed, unavailable }` — nothing is silently dropped: each calendar
     * object that could not be read or holds no complete event, and each event whose repeat rule
     * could not be read or expanded or whose time could not be decoded, appears in `failed` with
     * its identity, reason string, and the rrule string if available; each registered calendar
     * the read could not cover (its server failed, or the server does not list it) appears
     * in `unavailable` with the reason.
     */
    async getEvents(servers: CalendarServerEntry[], start: Date, end: Date): Promise<CalendarEventsResult> {
        const allEvents: CalendarEvent[]             = [];
        const allFailed: FailedCalendarEvent[]       = [];
        const allUnavailable: UnavailableCalendar[]  = [];

        for(const server of servers) {
            const cacheKey = this.#buildCacheKey(server, start, end);
            const cached = this.#cache.get(cacheKey);
            if(cached && cached.expiresAt > Date.now()) {
                allEvents.push(...cached.events);
                allFailed.push(...cached.failed);
                allUnavailable.push(...cached.unavailable);
                continue;
            }

            try {
                // eslint-disable-next-line no-await-in-loop -- preserve server-order partial results and consecutive-failure threshold health events
                const result = await this.#fetchServerEvents(server, start, end);
                this.#cache.set(cacheKey, {
                    events:      result.events,
                    failed:      result.failed,
                    unavailable: result.unavailable,
                    expiresAt:   Date.now() + this.#cacheTtlMs,
                });
                allEvents.push(...result.events);
                allFailed.push(...result.failed);
                allUnavailable.push(...result.unavailable);
                this.#recordSuccess();
            } catch (error) {
                // Continue with the other servers, but name this server's calendars as unread so the caller never mistakes the gap for an empty calendar.
                logger.warn({ error, serverUrl: server.serverUrl }, 'Failed to fetch events from CalDAV server, continuing with partial results');
                this.#recordFailure(error);
                const reason = serverFailureReason(error);
                allUnavailable.push(...server.calendars.map(calEntry => ({ server: server.description, calendar: calEntry.label, reason })));
            }
        }

        return {
            // Stryker disable next-line llm: sorting mutates only this fresh local array, so returned ordered contents are identical.
            events:      allEvents.toSorted(compareRawEvents),
            failed:      allFailed,
            unavailable: allUnavailable,
        };
    }

    /**
     * Convenience: fetch events for context injection (past 25 hours + next 3 days). The local day
     * on which daylight saving time ends has 25 hours, so this always covers all of today.
     */
    async getContextEvents(servers: CalendarServerEntry[], now = new Date()): Promise<CalendarEventsResult> {
        const start = new Date(now.getTime() - 25 * 60 * 60 * 1000);
        const end   = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);
        return this.getEvents(servers, start, end);
    }

    /**
     * Clear the cache (e.g., after adding/removing calendars).
     */
    invalidateCache(): void {
        this.#cache.clear();
    }

    // --- Private helpers ---

    #recordSuccess(): void {
        if(this.#healthRegistry === undefined) {
            return;
        }
        const wasOffline = this.#consecutiveFailures >= CONSECUTIVE_FAILURE_THRESHOLD;
        this.#consecutiveFailures = 0;
        if(wasOffline) {
            this.#healthRegistry.sendEvent('caldav', { type: 'CONNECT_SUCCESS' });
        }
    }

    #recordFailure(error: unknown): void {
        if(this.#healthRegistry === undefined) {
            return;
        }
        this.#consecutiveFailures++;
        if(this.#consecutiveFailures >= CONSECUTIVE_FAILURE_THRESHOLD) {
            this.#healthRegistry.sendEvent('caldav', {
                type:  'CONNECTION_LOST',
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    async #fetchServerEvents(server: CalendarServerEntry, start: Date, end: Date): Promise<CalendarEventsResult> {
        const client = await this.#createClient(server.serverUrl, server.username, server.password);
        const calendars = await this.#withTimeout(client.fetchCalendars(), this.#timeoutMs, 'fetchCalendars');
        const events: CalendarEvent[]       = [];
        const failed: FailedCalendarEvent[] = [];

        const calendarByUrl = new Map(calendars.map((calendar: DAVCalendar) => [calendar.url, calendar]));
        const calendarsByPath = groupCalendarsByPath(calendars, server.serverUrl);
        const matchingCalendars: { calEntry: CalendarServerEntry['calendars'][number], davCalendar: DAVCalendar }[] = [];
        const unavailable: UnavailableCalendar[] = [];
        for(const calEntry of server.calendars) {
            const match = matchListedCalendar(calEntry.calendarPath, server.serverUrl, calendarByUrl, calendarsByPath);
            if('calendar' in match) {
                matchingCalendars.push({ calEntry, davCalendar: match.calendar });
            } else {
                unavailable.push({ server: server.description, calendar: calEntry.label, reason: match.reason });
            }
        }
        if(unavailable.length > 0) {
            logger.warn({ serverUrl: server.serverUrl, calendars: unavailable.map(entry => entry.calendar) }, 'Registered calendars are not listed by the CalDAV server; reporting them as unavailable');
        }
        const fetched: DAVCalendarObject[][] = [];
        let nextIndex = 0;
        let stopped = false;
        const fetchWorker = async (): Promise<void> => {
            while(nextIndex < matchingCalendars.length && !stopped) {
                const index = nextIndex++;
                const davCalendar = matchingCalendars[index]!.davCalendar;
                try {
                    // eslint-disable-next-line no-await-in-loop -- each worker admits one calendar at a time, with at most two in flight
                    fetched[index] = await this.#withTimeout(client.fetchCalendarObjects({
                        calendar:  davCalendar,
                        timeRange: { start: start.toISOString(), end: end.toISOString() },
                    }), this.#timeoutMs, 'fetchCalendarObjects');
                } catch (error) {
                    // eslint-disable-next-line eslint-core/require-atomic-updates -- this flag only transitions from false to true
                    stopped = true;
                    throw error;
                }
            }
        };
        // Promise.all rejects on the first failure and observes the other in-flight worker.
        await Promise.all(Array.from({ length: Math.min(2, matchingCalendars.length) }, fetchWorker));
        for(const [index, calObjects] of fetched.entries()) {
            const calEntry = matchingCalendars[index]!.calEntry;
            for(const obj of calObjects) {
                const path = calendarPathKey(obj.url, server.serverUrl) ?? obj.url;
                // Hashed: a path alone is not unique across accounts, and it can contain the account's name.
                const objectId = createHash('sha256').update(JSON.stringify([server.serverUrl, server.username, path])).digest('hex');
                const result = this.#readObject(obj.data as string, path, { calendarLabel: calEntry.label, objectId }, start, end);
                events.push(...result.events);
                failed.push(...result.failed);
            }
        }

        return { events, failed, unavailable };
    }

    async #withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_resolve, reject) => {
            timeoutId = setTimeout(() => {
                reject(new CaldavTimeoutError(
                    `CalDAV operation timed out after ${ms}ms: ${label}`,
                    { timeoutMs: ms, operation: label }
                ));
            }, ms);
        });
        try {
            return await Promise.race([promise, timeout]);
        } finally {
            clearTimeout(timeoutId);
        }
    }

    async #createClient(serverUrl: string, username: string, password: string) {
        try {
            return await this.#withTimeout(this.#dependencies.createDAVClient({
                serverUrl,
                credentials:        { username, password },
                authMethod:         'Basic',
                defaultAccountType: 'caldav',
            }), this.#timeoutMs, 'connect');
        } catch (error) {
            if(error instanceof CaldavTimeoutError) {
                throw error;
            }
            throw new CaldavAuthError(
                `Failed to connect to CalDAV server: ${serverUrl}`,
                { serverUrl, originalError: String(error) }
            );
        }
    }

    /** The events of one calendar object, or — when it cannot be read — one `failed[]` entry for all of it, so one bad object never costs the others on its server. */
    #readObject(data: string, path: string, origin: EventOrigin, rangeStart: Date, rangeEnd: Date): ParsedEvents {
        try {
            return this.#extractEvents(this.#dependencies.parseICS(markRepeatRules(data)), origin, rangeStart, rangeEnd);
        } catch (error) {
            logger.warn({ error, path }, 'Failed to read calendar object; it will appear in failed[] for caller visibility');
            return { events: [], failed: [{ ...this.#identify(undefined, origin), reason: String(error) }] };
        }
    }

    /** What a failure of `vevent`, or of its whole object, is identified by: its UID, else the object, with the calendar to name it by. node-ical leaves a missing `uid` unset or empty. */
    #identify(vevent: ical.VEvent | undefined, { objectId, calendarLabel }: EventOrigin): Pick<FailedCalendarEvent, 'uid' | 'calendarLabel'> {
        const uid = this.#extractParameterValue(vevent?.uid);
        return uid === undefined ? { uid: objectId, calendarLabel } : { uid };
    }

    #extractEvents(parsed: ical.CalendarResponse, origin: EventOrigin, rangeStart: Date, rangeEnd: Date): ParsedEvents {
        const events: CalendarEvent[]       = [];
        const failed: FailedCalendarEvent[] = [];

        const vevents = Object.values(parsed).filter(component => component?.type === 'VEVENT');
        if(vevents.length === 0) {
            // The server was asked for objects with events, so this one is damaged or not a calendar object at all.
            throw new CaldavError('calendar object holds no complete event');
        }
        if(vevents.filter(vevent => !this.#extractParameterValue(vevent.uid)).length > 1) {
            // They could not be told apart from one read to the next.
            throw new CaldavError('calendar object holds more than one event without a UID');
        }

        for(const vevent of vevents) {
            if(isRepeatRuleIgnored(vevent)) {
                const reason = 'the repeat rule (RRULE) of the event could not be read';
                logger.warn({ uid: vevent.uid, reason }, 'Failed to read recurring event; it will appear in failed[] for caller visibility');
                failed.push({ ...this.#identify(vevent, origin), reason });
                continue;
            }

            if(vevent.rrule || vevent.recurrences) {
                const result = this.#expandRecurringVEvent(vevent, origin, rangeStart, rangeEnd);
                events.push(...result.events);
                failed.push(...result.failed);
                continue;
            }

            this.#appendEvent(events, failed, vevent, { start: vevent.start, end: vevent.end, isAllDay: this.#isAllDay(vevent) }, origin);
        }

        return { events, failed };
    }

    #expandRecurringVEvent(vevent: ical.VEvent, origin: EventOrigin, rangeStart: Date, rangeEnd: Date): ParsedEvents {
        let instances: ical.EventInstance[];
        try {
            instances = this.#dependencies.expandRecurringEvent(vevent, { from: rangeStart, to: rangeEnd, expandOngoing: true });
        } catch (error) {
            // Extract the rrule string for diagnostics (may be absent for recurrences-only events)
            const rruleRaw = vevent.rrule as unknown;
            // eslint-disable-next-line @typescript-eslint/no-base-to-string -- rrule is a node-ical RRule object; toString() produces the RRULE string, best-effort for diagnostics
            const rruleStr = rruleRaw ? String(rruleRaw) : undefined;
            const reason   = error instanceof Error ? error.message : String(error);
            logger.warn({ error, uid: vevent.uid, rrule: rruleStr }, 'Failed to expand recurring event; it will appear in failed[] for caller visibility');
            return {
                events: [],
                failed: [{ ...this.#identify(vevent, origin), reason, rrule: rruleStr }],
            };
        }

        if(instances.length === 0) {
            logger.debug({ uid: vevent.uid, summary: vevent.summary }, 'Recurring event had rrule/recurrences but produced no instances in range');
            return { events: [], failed: [] };
        }

        const events: CalendarEvent[] = [];
        const failed: FailedCalendarEvent[] = [];
        for(const instance of instances) {
            // An override instance carries its own rescheduled start and its RECURRENCE-ID; only RRULE-generated instances need the series DTSTART.
            const seriesStart = instance.isRecurring && !instance.isOverride ? vevent.start : undefined;
            this.#appendEvent(events, failed, instance.event, { start: instance.start, end: instance.end, isAllDay: instance.isFullDay, seriesStart }, origin);
        }
        return { events, failed };
    }

    /** Appends the decoded event, or — when its time cannot be decoded — a `failed[]` entry, so one bad VEVENT never costs its neighbours. */
    #appendEvent(events: CalendarEvent[], failed: FailedCalendarEvent[], vevent: ical.VEvent, source: IcalTimeSource, origin: EventOrigin): void {
        const identity = this.#identify(vevent, origin);
        const overrideId = vevent.recurrenceid ? overriddenOccurrence(vevent.recurrenceid) : undefined;
        let time: CalendarTimeRange;
        try {
            time = buildTimeRange(source);
        } catch (error) {
            logger.warn({ uid: vevent.uid, error }, 'Failed to decode calendar event time; it will appear in failed[] for caller visibility');
            // Without an overrideId the whole event fails: generated occurrences all have the series' own times.
            failed.push({ ...identity, recurrenceId: overrideId, reason: String(error) });
            return;
        }
        const recurrenceId = overrideId ?? (source.seriesStart && occurrenceStart(time));
        events.push({ uid: identity.uid, time, recurrenceId, ...origin, ...this.#extractDetails(vevent) });
    }

    #extractDetails(vevent: ical.VEvent): Pick<CalendarEvent, 'summary' | 'location' | 'description' | 'attendees' | 'status'> {
        return {
            summary:     this.#extractParameterValue(vevent.summary) ?? '(No title)',
            location:    this.#extractParameterValue(vevent.location) ?? undefined,
            description: this.#extractParameterValue(vevent.description) ?? undefined,
            attendees:   this.#extractAttendees(vevent),
            status:      this.#normalizeStatus(vevent.status),
        };
    }

    #extractParameterValue(value: ical.ParameterValue | undefined): string | undefined {
        // Stryker disable next-line llm: === and == differ only for null, which node-ical's ParameterValue never produces.
        if(value === undefined) {
            return undefined;
        }
        if(typeof value === 'string') {
            return value.length > 0 ? value : undefined;
        }
        // ParameterValue object: { val: string, params: Record<string, string> }
        const str = value.val;
        return str.length > 0 ? str : undefined;
    }

    #extractAttendees(vevent: ical.VEvent): string[] | undefined {
        // Stryker disable next-line llm: node-ical's attendee is undefined when absent, never null; an empty-string attendee yields undefined on either branch.
        if(!vevent.attendee) {
            return undefined;
        }
        const attendees: AttendeeItem[] = Array.isArray(vevent.attendee) ? vevent.attendee : [vevent.attendee];
        const names = attendees
            .map((a): string => {
                if(typeof a === 'string') {
                    return a.replace('mailto:', '');
                }
                // ParameterValue object with optional CN param
                // Stryker disable next-line llm: params is always an object on node-ical Attendee values; falsy params are out of contract.
                if('params' in a) {
                    const cn = (a.params as Record<string, unknown>).CN as string | undefined;
                    if(cn) {
                        return cn;
                    }
                    const val = (a as { val?: string }).val ?? '';
                    // Stryker disable next-line llm: node-ical passes attendee values through untrimmed; trimming only alters malformed whitespace-padded mailto URIs, not supported values.
                    return val.replace('mailto:', '');
                }
                return '';
            })
            .filter((name): name is string => name.length > 0);
        // Stryker disable next-line llm: an array length is a non-negative integer, so > 0 and >= 1 are identical.
        return names.length > 0 ? names : undefined;
    }

    #isAllDay(vevent: ical.VEvent): boolean {
        // All-day events have datetype 'date' or start.dateOnly === true
        if(vevent.datetype === 'date') {
            return true;
        }
        // boundary cast: node-ical VEvent.start is typed as Date but carries a `.dateOnly` boolean at runtime for all-day events
        const start = vevent.start as unknown as Record<string, unknown>;
        return start.dateOnly === true;
    }

    #normalizeStatus(status?: string): CalendarEvent['status'] {
        if(!status) {
            return undefined;
        }
        const normalized = status.toLowerCase();
        if(normalized === 'confirmed') {
            return 'confirmed';
        }
        if(normalized === 'tentative') {
            return 'tentative';
        }
        if(normalized === 'cancelled') {
            return 'cancelled';
        }
        return undefined;
    }

    #buildCacheKey(server: CalendarServerEntry, start: Date, end: Date): string {
        // Round absolute instants to the UTC hour so repeated local DST hours stay distinct.
        // Stryker disable next-line llm: valid Date construction and copying its timestamp are equivalent here.
        const startHour = new Date(start);
        // Stryker disable next-line NumberLiteralValue: every constant sub-hour offset defines the same private hour-bucket partition.
        startHour.setUTCMinutes(0, 0, 0);
        // Stryker disable next-line llm: valid Date construction and copying its timestamp are equivalent here.
        const endHour = new Date(end);
        // Stryker disable next-line NumberLiteralValue: every constant sub-hour offset defines the same private hour-bucket partition.
        endHour.setUTCMinutes(0, 0, 0);

        const calPaths = JSON.stringify(server.calendars.map(c => c.calendarPath).toSorted((a, b) => {
            // Stryker disable next-line EqualityOperator,llm: either string order and equal-string ties give one key per path multiset.
            if(a < b) {
                // Stryker disable next-line NumberLiteralValue: sort inspects only the sign of the comparator result.
                return -1;
            }
            // Stryker disable next-line ConditionalExpression,EqualityOperator,llm,BlockStatement: Bun's tie/half comparators give one key per path multiset.
            if(a > b) {
                // Stryker disable next-line NumberLiteralValue: sign-equivalent and Bun half comparators give one key per path multiset.
                return 1;
            }
            // Stryker disable next-line NumberLiteralValue: identical strings are interchangeable in the key, so the tie value is unobservable.
            return 0;
        }));
        return `${server.serverId}|${server.serverUrl}|${calPaths}|${startHour.toISOString()}|${endHour.toISOString()}`;
    }
}
