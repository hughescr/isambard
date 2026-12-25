/**
 * Context injection policy for the long-lived session core.
 *
 * Owns two independent, per-process gates that decide what re-seeds into an envelope's
 * context sections rather than being re-sent on every turn:
 *
 * - Per-user memory: {@link ContextPolicy.shouldInjectUserMemory} answers whether the
 *   `[About this user]` block should be rendered again for a given user, and
 *   {@link ContextPolicy.markInjected} records that it just was. Both take the block's
 *   current text (R1): a user's memory block is re-injected on first contact, or whenever its
 *   content fingerprint (`contentFingerprint`, a cheap stable hash — see below) differs from
 *   the fingerprint recorded at the last `markInjected` call. There is no time window; an
 *   unchanged block is never re-injected no matter how long it has been, and a changed block
 *   is re-injected immediately regardless of how little time has passed.
 * - Events delta: {@link ContextPolicy.eventsDelta} returns the memory-preview-formatted
 *   events recorded since the mark (or `[]` before the first one), together with the time of the
 *   read. {@link ContextPolicy.markEventsSeen} takes that time once the events were submitted, so
 *   what is written during the turn (also by Izzy's own tools) comes up in the next delta. The
 *   query includes the mark itself, so an event of that very millisecond can appear twice, but
 *   none is lost. {@link ContextPolicy.eventsSinceMs} exposes the mark (an absolute
 *   epoch ms) so a caller building its own windowed query (the boot bundle, after a
 *   compaction) can render "events since the mark" without going through `eventsDelta`'s own
 *   memory-preview formatting, and {@link ContextPolicy.markEventsSeenAt} seeds the mark
 *   directly from a journal-derived boundary (e.g. after a restart) rather than "now". This
 *   policy owns the events mark itself (an injected `now: () => number`, not `Date.now()`
 *   directly), which is what lets it be driven deterministically in tests and reset at
 *   compaction time.
 * - State top-set delta: {@link ContextPolicy.stateTopSetDelta} diffs the CURRENT state top set
 *   (`loadStateTopSet(now)` — the same top-8-full-plus-30-preview set `loadHotState` renders)
 *   against the set last recorded by {@link ContextPolicy.markStateTopSetSeen},
 *   reporting paths that newly entered the set (`added`), paths that fell out of it
 *   (`removed`), and paths present at both marks whose content fingerprint
 *   (`StateTopSetItem.contentFingerprint`, a hash of the item's content — deliberately NOT its
 *   `updatedAt`, which `create` and an ordinary `update` stamp even when the content is
 *   unchanged) differs (`changed`). Empty before the first mark, matching `eventsDelta`.
 *   `markStateTopSetSeen` takes the {@link StateTopSetRead} behind the submitted delta and reads
 *   nothing itself, so a change written during the turn is still reported by the next delta.
 *
 * Both of these marks ignore a read that is older than the one already recorded (two turns can end
 * in the opposite order), and one that is not newer than the last {@link ContextPolicy.resetAll}
 * (what it showed was compacted away). State reads are numbered for this, since two can fall in one
 * millisecond and the older one must not win; an event read in doubt is only shown twice.
 *
 * {@link ContextPolicy.resetAll} clears every user fingerprint mark, the state top-set mark
 * (except what this compaction's own start text showed: {@link ContextPolicy.markStateReseeded}),
 * the calendar polls and what was shown of them, and the health mark — but deliberately NOT the events
 * mark (R1): a compaction can run for minutes with perch active in parallel, and events written
 * during that window must still be captured by the next `eventsDelta`/`eventsSinceMs` read
 * rather than falling through a reset boundary. The compaction sink (P9) calls `resetAll` after
 * a compaction completes so every OTHER gate re-arms as if this were a cold start.
 *
 * - Calendar agenda (Q12, #317): {@link ContextPolicy.calendarAgenda} returns the day's whole
 *   agenda, as text, when it differs from the one that this user's turns showed last. It replaces
 *   the earlier one; no list says what changed. It is a per-user hourly HOST POLL, not
 *   a per-call fetch: `calendarPollIntervalMs` (default 60 minutes) gates how often
 *   `contextBuilder.loadCalendarAgenda` is actually called, and a local-day rollover (per
 *   {@link dayWindow}, computed from the caller-supplied IANA `timezone`) forces a fresh poll
 *   even inside the interval, so the CalDAV query window realigns to the new day. Between polls
 *   the text of that user's last poll is reused, unless the caller's zone changed.
 *   A day without events has a text of its own, so a day that becomes empty is shown. Before
 *   anything was shown, an empty day is not: a user without calendars gets no section.
 *   What a poll could not read or parse is named in the text ({@link renderDayAgenda}), so a
 *   gap is never taken for a cancellation, and the agenda is shown again once it is complete. A
 *   poll that left out a calendar is reused for at most
 *   {@link DEFAULT_INCOMPLETE_CALENDAR_POLL_INTERVAL_MS}; one with unparsed events for the full
 *   interval, since a retry would read the same data.
 *   {@link ContextPolicy.markCalendarSeen} takes the agenda that the envelope carried, because
 *   another channel's turn for the same user can replace the poll cache before this turn settles.
 *   Turns run one at a time, so the order in which they are marked is the order in which Izzy saw
 *   them, whichever was polled first. An agenda from before the last `resetAll()` was compacted
 *   away and is ignored. Nothing is kept for a withdrawn turn.
 * - Health note (Q12): {@link ContextPolicy.healthNote} renders `healthRegistry.buildStatusSummary()`
 *   as the `[Service health]` body only when the registry's underlying STATE has changed since
 *   the last {@link ContextPolicy.markHealthSeen} mark — including the transition back to
 *   nominal, which has no summary text of its own (`buildStatusSummary()` returns `undefined`
 *   when every service is online) and is rendered as the fixed string `'All services are back
 *   online.'` instead. The initial, unmarked baseline is treated as "all online" (`undefined`),
 *   so a pre-existing outage is still surfaced the first time `healthNote()` is called after
 *   construction or a `resetAll()`.
 *   `healthRegistry` is optional; `healthNote()` returns `undefined` unconditionally without one.
 *   Deliberately does NOT compare `buildStatusSummary()`'s own rendered text across calls: that
 *   string embeds a live relative-time-offline display and a whole-second retry countdown (see
 *   `src/services/health-registry.ts`'s `buildServiceStatusLine`/`buildRetryPart`), so it differs
 *   on almost every call during an ongoing outage even though nothing has actually changed. The
 *   comparison key instead comes from `getAll()` — per-service `state` plus `lastError?.code`,
 *   which only moves on a real transition — and `buildStatusSummary()` is called only to render
 *   the body once a change has already been detected. {@link ContextPolicy.markHealthSeen}
 *   takes the {@link HealthNote} that the envelope carried and commits the state it was rendered
 *   from, so a state change that lands during the turn, or that only another channel's withdrawn
 *   turn carried, is never marked seen without having been shown. A turn that carried no note
 *   showed no state and so marks nothing: another turn's note may still be pending, and "unchanged"
 *   was only true against the mark at that time. Notes are numbered, and a note no newer than the
 *   last one marked, or created before the last `resetAll()`, is ignored; the numbers live in the
 *   notes themselves, so withdrawn turns leave nothing behind.
 *
 * @module agent/session/context-policy
 */
import { formatMemoryPreview, type ContextBuilder } from '../context-builder';
import { dayWindow, EMPTY_DAY_AGENDA, renderDayAgenda } from './day-agenda';
import type { ServiceHealthRegistry, ServiceHealthEntry, ServiceName } from '@/services';

/** The subset of `ContextBuilder` this policy depends on for the events-delta gate. */
export type EventsDeltaSource = Pick<ContextBuilder, 'loadRecentEventsSince'>;

/** The subset of `ContextBuilder` this policy depends on for the state-top-set-delta gate. */
export type StateTopSetSource = Pick<ContextBuilder, 'loadStateTopSet'>;

/** The subset of `ContextBuilder` this policy depends on for the calendar-agenda gate. */
export type CalendarAgendaSource = Pick<ContextBuilder, 'loadCalendarAgenda'>;

/** Default poll cadence for {@link ContextPolicy.calendarAgenda} — one hour. */
export const DEFAULT_CALENDAR_POLL_INTERVAL_MS = 60 * 60 * 1000;

/** Longest time that {@link ContextPolicy.calendarAgenda} reuses an incomplete poll — five minutes, or the configured poll interval when that is shorter. */
export const DEFAULT_INCOMPLETE_CALENDAR_POLL_INTERVAL_MS = 5 * 60 * 1000;

/** Inputs to {@link createContextPolicy}. */
export interface CreateContextPolicyParams {
    /** Millisecond clock, e.g. `() => clock.now()`. Plain function so this module stays independent of any particular Clock type. */
    now:                     () => number
    contextBuilder:          EventsDeltaSource & StateTopSetSource & CalendarAgendaSource
    /** Max events fetched per `eventsDelta()` call. Defaults to 50. */
    eventLimit?:             number
    /** Drives {@link ContextPolicy.healthNote}/{@link ContextPolicy.markHealthSeen}. Omit to disable the gate entirely — `healthNote()` then always returns `undefined`. `getAll()` feeds the change-detection fingerprint; `buildStatusSummary()` renders the body once a change is detected — see the module doc's healthNote paragraph. */
    healthRegistry?:         Pick<ServiceHealthRegistry, 'buildStatusSummary' | 'getAll'>
    /** How often {@link ContextPolicy.calendarAgenda} actually polls `loadCalendarAgenda` for a given user, absent a local-day rollover. An incomplete poll is retried sooner, after {@link DEFAULT_INCOMPLETE_CALENDAR_POLL_INTERVAL_MS}. Defaults to {@link DEFAULT_CALENDAR_POLL_INTERVAL_MS}. */
    calendarPollIntervalMs?: number
}

/** {@link ContextPolicy.calendarAgenda}'s result: what to show, and what {@link ContextPolicy.markCalendarSeen} needs to record it as shown. */
export interface CalendarAgenda {
    /** The `[Calendar]` body: the whole agenda of the user's day, see {@link renderDayAgenda}. */
    text:       string
    /** How many times `resetAll()` had run when this agenda was returned. */
    resetCount: number
}

/** {@link ContextPolicy.healthNote}'s result: what to show, and what {@link ContextPolicy.markHealthSeen} needs to record it as shown. */
export interface HealthNote {
    /** The `[Service health]` body. */
    text:     string
    /** The service state that `text` was rendered from; `undefined` when every service is online or disabled. */
    stateKey: string | undefined
    /** This note's position among all notes that the policy has returned, starting at 1; higher is newer. */
    sequence: number
}

/** {@link ContextPolicy.eventsDelta}'s result: what to show, and what {@link ContextPolicy.markEventsSeen} needs to record it as shown. */
export interface EventsDelta {
    /** Memory-preview-formatted events recorded since the mark. */
    events:   string[]
    /** When the read began (absolute epoch ms). An event recorded later may be missing from `events`. */
    readAtMs: number
}

/** The paths that changed between two state-top-set marks. */
export interface StateTopSetDelta {
    /** Paths present now that were absent from the last mark's set. */
    added:   string[]
    /** Paths present at the last mark's set that are absent now. */
    removed: string[]
    /** Paths present at both marks whose content fingerprint differs. */
    changed: string[]
}

/** {@link ContextPolicy.stateTopSetDelta}'s result: what to show, and what {@link ContextPolicy.markStateTopSetSeen} needs to record it as shown. */
export interface StateTopSetRead {
    delta:        StateTopSetDelta
    /** This read's position among all state reads of the policy, in the order in which they started, from 1; higher is newer. */
    sequence:     number
    /** The content fingerprint of each path in the set that was read. */
    fingerprints: ReadonlyMap<string, string>
}

/** Per-user memory gate plus self-owned events-delta and state-top-set-delta tracking. */
export interface ContextPolicy {
    /** True when no fingerprint is recorded for `userId` (since construction or the last `resetAll`), or the recorded fingerprint differs from `block`'s current content fingerprint. No time window (R1). */
    shouldInjectUserMemory: (userId: string, block: string) => boolean
    /** Records `block`'s content fingerprint as `userId`'s just-injected mark. */
    markInjected:           (userId: string, block: string) => void
    /** Clears every user's fingerprint mark, the state-top-set mark (unless the state was re-seeded since the last `resetAll()`), the calendar poll cache/baselines, and the health mark, re-arming every gate EXCEPT the events mark (see the module doc). */
    resetAll:               () => void
    /** The events recorded since the last `markEventsSeen()`/`markEventsSeenAt()` (none before the first mark), and when they were read. */
    eventsDelta:            () => Promise<EventsDelta>
    /** Moves the events high-water mark forward to `readAtMs`, when the events that were shown were read. Ignores a read that is older than the mark, or not newer than the last `resetAll()`. */
    markEventsSeen:         (readAtMs: number) => void
    /** The current events high-water mark (absolute epoch ms), or `undefined` before the first `markEventsSeen`/`markEventsSeenAt` call. Lets a caller (the boot bundle, after a compaction) render its own "events since the mark" window without going through `eventsDelta`'s formatting. */
    eventsSinceMs:          () => number | undefined
    /** Seeds the events high-water mark directly from a journal-derived boundary (e.g. after a restart) rather than "now". */
    markEventsSeenAt:       (ms: number) => void
    /** Reads the state top set: its added/removed/changed paths since the last `markStateTopSetSeen()` (all empty before the first mark), and what was read. */
    stateTopSetDelta:       () => Promise<StateTopSetRead>
    /** Records the read behind the delta that was shown as the next comparison baseline. Ignores a read that is older than the baseline, or not newer than the last `resetAll()`. */
    markStateTopSetSeen:    (read: StateTopSetRead) => void
    /** Like `markStateTopSetSeen`, for the state that a compaction's start text showed: it also stays the baseline through that compaction's `resetAll()`, whichever of the two hooks runs first. */
    markStateReseeded:      (read: StateTopSetRead) => void
    /** This user's agenda of the day when it differs from the one they were last shown, else `undefined` — polls at most once per `calendarPollIntervalMs` (or on a local-day rollover), otherwise reuses the per-user cache. See the module doc for the poll contract. */
    calendarAgenda:         (userId: string, timezone: string) => Promise<CalendarAgenda | undefined>
    /** Records the `calendarAgenda()` result that was shown to this user as the next comparison baseline. Ignores `undefined` (nothing was shown), and an agenda from before the last `resetAll()`. */
    markCalendarSeen:       (userId: string, agenda: CalendarAgenda | undefined) => void
    /** `healthRegistry.buildStatusSummary()` rendered as the `[Service health]` body when it differs from the last `markHealthSeen()` mark (including the return to all-online, rendered as `'All services are back online.'`); `undefined` when unchanged or when no `healthRegistry` was supplied. */
    healthNote:             () => HealthNote | undefined
    /** Records the state behind the `healthNote()` result that was shown as the next comparison baseline. Ignores `undefined` (nothing was shown), and a note that is older than one already marked or than the last `resetAll()`. */
    markHealthSeen:         (note: HealthNote | undefined) => void
}

/**
 * A cheap, deterministic fingerprint of a text block (`Bun.hash(text).toString()`). Mirrors the
 * technique `loadStateTopSet`'s `StateTopSetItem.contentFingerprint` uses (context-builder.ts),
 * but that value is computed inline there and is not an exported helper, so this module defines
 * its own rather than importing one that doesn't exist.
 */
function contentFingerprint(text: string): string {
    return Bun.hash(text).toString();
}

/**
 * A deterministic, non-volatile fingerprint of a health registry's per-service state: `state`
 * plus `lastError?.code` for every service that isn't `'online'` or `'disabled'` (mirroring
 * `buildServiceStatusLine`'s own online/disabled collapse in health-registry.ts), sorted by
 * service name and joined into one string. Deliberately excludes `lastOfflineAt`, `nextRetryAt`,
 * `failureCount` and `lastError.message` — those (and `buildStatusSummary()`'s rendered text
 * built from them) change on almost every call during an ongoing outage without the service's
 * actual state having changed. Returns `undefined` when every service is online or disabled
 * (nothing to report), exactly matching when `buildStatusSummary()` itself returns `undefined`.
 */
function healthStateKey(entries: Readonly<Record<ServiceName, ServiceHealthEntry>>): string | undefined {
    const lines: string[] = [];
    for(const name of Object.keys(entries).toSorted((a, b) => a.localeCompare(b)) as ServiceName[]) {
        const entry = entries[name];
        if(entry.state === 'online' || entry.state === 'disabled') {
            continue;
        }
        lines.push(`${name}:${entry.state}:${entry.lastError?.code ?? ''}`);
    }
    // Stryker disable next-line llm: lines.join('|') is never falsy when nonempty because each line contains a state-delimited prefix, making the ternary and fallback equivalent
    return lines.length > 0 ? lines.join('|') : undefined;
}

/**
 * Creates a {@link ContextPolicy}.
 * @param params Clock, window and dependencies
 * @returns A fresh policy with no user marks and no events mark
 */
export function createContextPolicy(params: CreateContextPolicyParams): ContextPolicy {
    const { now, contextBuilder, eventLimit = 50, healthRegistry, calendarPollIntervalMs = DEFAULT_CALENDAR_POLL_INTERVAL_MS } = params;

    const userMarks = new Map<string, string>();
    let lastEventsSeenMs: number | undefined;
    /** When `resetAll()` last ran. The events read up to then were compacted away, so they are never marked as seen. */
    let lastResetMs = -Infinity;
    let stateTopSetBaseline: StateTopSetRead['fingerprints'] | undefined;
    /** What a compaction's start text showed, until the next `resetAll()` makes it the baseline. */
    let reseededStateTopSet: StateTopSetRead['fingerprints'] | undefined;
    /** The `sequence` of the last state read that started. */
    let lastStateReadSequence = 0;
    /** `markStateTopSetSeen()` ignores reads up to and including this `sequence`: the last one marked, or the last one started before a `resetAll()`. */
    let settledStateReadSequence = lastStateReadSequence;

    interface CalendarPollCacheEntry {
        /** The agenda, see {@link renderDayAgenda}. */
        text:         string
        /** Whether some calendar could not be read. */
        isIncomplete: boolean
        polledAtMs:   number
        /** The position of this poll's read among all reads, in the order in which they started. */
        readNumber:   bigint
        /** When the day of the agenda starts. */
        dayStartMs:   number
        /** The display zone of the agenda. */
        timezone:     string
    }
    /** Each user's last poll. `resetAll()` replaces the map, so a read that was in flight then can only fill the discarded one. */
    let calendarPollCache = new Map<string, CalendarPollCacheEntry>();
    /** The `readNumber` of the last read that started, with no precision limit. */
    let lastCalendarReadNumber = 0n;
    /** The agenda text that each user's settled turns showed last; absent until one has. */
    const shownAgendas = new Map<string, string>();
    /** How many times `resetAll()` has run. */
    let resetCount = 0;
    // `undefined` doubles as "no mark yet" and "last known state was all-online" — see the
    // module doc's healthNote paragraph for why that collapse is deliberate, not an oversight.
    let lastHealthStateKey: string | undefined;
    /** The `sequence` of the newest {@link HealthNote} returned so far. */
    let lastHealthNoteSequence = 0;
    /** `markHealthSeen()` ignores notes up to and including this `sequence`: the last one marked, or the last one returned before a `resetAll()`. */
    let settledHealthNoteSequence = lastHealthNoteSequence;

    /** The text of `userId`'s last poll when that can be reused, else of a new one. */
    async function pollAgenda(userId: string, timezone: string): Promise<string> {
        const nowMs = now();
        const dayStartMs = dayWindow(nowMs, timezone).startMs;
        const cache = calendarPollCache;
        const cached = cache.get(userId);

        if(cached !== undefined) {
            // Two zones can share a day's bounds but not its date, so the bounds alone do not identify the day.
            const sameDay = cached.dayStartMs === dayStartMs && cached.timezone === timezone;
            const intervalMs = cached.isIncomplete
                ? Math.min(calendarPollIntervalMs, DEFAULT_INCOMPLETE_CALENDAR_POLL_INTERVAL_MS)
                : calendarPollIntervalMs;
            if(sameDay && nowMs - cached.polledAtMs < intervalMs) {
                return cached.text;
            }
        }

        lastCalendarReadNumber++;
        const readNumber = lastCalendarReadNumber;
        const read = await contextBuilder.loadCalendarAgenda(userId, new Date(nowMs));
        const text = renderDayAgenda(read, nowMs, timezone);
        // A slow read never replaces the result of one that started later.
        if(readNumber >= (cache.get(userId)?.readNumber ?? readNumber)) {
            // `unread` is a list or the word 'all', and only an empty list means that nothing is missing.
            cache.set(userId, { text, isIncomplete: read.unread.length > 0, polledAtMs: nowMs, readNumber, dayStartMs, timezone });
        }
        return text;
    }

    function markStateTopSetSeen(read: StateTopSetRead): void {
        if(read.sequence > settledStateReadSequence) {
            settledStateReadSequence = read.sequence;
            stateTopSetBaseline = read.fingerprints;
        }
    }

    return {
        shouldInjectUserMemory(userId: string, block: string): boolean {
            const mark = userMarks.get(userId);
            return mark !== contentFingerprint(block);
        },

        markInjected(userId: string, block: string): void {
            userMarks.set(userId, contentFingerprint(block));
        },

        resetAll(): void {
            lastResetMs = now();
            userMarks.clear();
            stateTopSetBaseline = reseededStateTopSet;
            reseededStateTopSet = undefined;
            settledStateReadSequence = lastStateReadSequence;
            calendarPollCache = new Map();
            shownAgendas.clear();
            resetCount++;
            lastHealthStateKey = undefined;
            settledHealthNoteSequence = lastHealthNoteSequence;
        },

        async eventsDelta(): Promise<EventsDelta> {
            const readAtMs = now();
            if(lastEventsSeenMs === undefined) {
                return { events: [], readAtMs };
            }

            const items = await contextBuilder.loadRecentEventsSince(readAtMs - lastEventsSeenMs, eventLimit, new Date(readAtMs));
            return { events: items.map(item => formatMemoryPreview(item.path, item.content, item.contentPreview, item.updatedAt, new Date(readAtMs))), readAtMs };
        },

        markEventsSeen(readAtMs: number): void {
            if(readAtMs > lastResetMs) {
                lastEventsSeenMs = Math.max(lastEventsSeenMs ?? readAtMs, readAtMs);
            }
        },

        eventsSinceMs(): number | undefined {
            return lastEventsSeenMs;
        },

        markEventsSeenAt(ms: number): void {
            lastEventsSeenMs = ms;
        },

        async stateTopSetDelta(): Promise<StateTopSetRead> {
            const baseline = stateTopSetBaseline;
            lastStateReadSequence++;
            const sequence = lastStateReadSequence;
            const currentItems = await contextBuilder.loadStateTopSet(new Date(now()));
            const fingerprints = new Map<string, string>(currentItems.map(item => [item.path, item.contentFingerprint]));

            const added: string[] = [];
            const removed: string[] = [];
            const changed: string[] = [];
            if(baseline !== undefined) {
                for(const [path, fingerprint] of fingerprints) {
                    const baselineFingerprint = baseline.get(path);
                    if(baselineFingerprint === undefined) {
                        added.push(path);
                    } else if(baselineFingerprint !== fingerprint) {
                        changed.push(path);
                    }
                }
                for(const path of baseline.keys()) {
                    if(!fingerprints.has(path)) {
                        removed.push(path);
                    }
                }
            }

            return { delta: { added, removed, changed }, sequence, fingerprints };
        },

        markStateTopSetSeen,

        markStateReseeded(read: StateTopSetRead): void {
            markStateTopSetSeen(read);
            reseededStateTopSet = read.fingerprints;
        },

        async calendarAgenda(userId: string, timezone: string): Promise<CalendarAgenda | undefined> {
            const text = await pollAgenda(userId, timezone);
            return text === (shownAgendas.get(userId) ?? EMPTY_DAY_AGENDA) ? undefined : { text, resetCount };
        },

        markCalendarSeen(userId: string, agenda: CalendarAgenda | undefined): void {
            if(agenda?.resetCount === resetCount) {
                shownAgendas.set(userId, agenda.text);
            }
        },

        healthNote(): HealthNote | undefined {
            if(!healthRegistry) {
                return undefined;
            }
            const currentKey = healthStateKey(healthRegistry.getAll());
            // Stryker disable next-line llm: both health keys are string | undefined, so == and === agree
            if(currentKey === lastHealthStateKey) {
                return undefined;
            }
            lastHealthNoteSequence++;
            // Stryker disable next-line llm: buildStatusSummary() returns undefined or nonempty joined status lines, never '', so || and ?? agree
            const text = healthRegistry.buildStatusSummary() ?? 'All services are back online.';
            return { text, stateKey: currentKey, sequence: lastHealthNoteSequence };
        },

        markHealthSeen(note: HealthNote | undefined): void {
            if(note === undefined || note.sequence <= settledHealthNoteSequence) {
                return;
            }
            settledHealthNoteSequence = note.sequence;
            lastHealthStateKey = note.stateKey;
        },
    };
}
