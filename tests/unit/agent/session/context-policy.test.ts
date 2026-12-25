import { afterEach, describe, expect, jest, test } from 'bun:test';
import { DateTime } from 'luxon';
import { makeHealthEntry, makeHealthRegistry } from '../../../helpers/fake-health-registry';
import { createContextPolicy, DEFAULT_INCOMPLETE_CALENDAR_POLL_INTERVAL_MS, type EventsDeltaSource, type StateTopSetSource, type CalendarAgendaSource } from '@/agent/session/context-policy';
import { dayWindow } from '@/agent/session/day-agenda';
import type { CalendarEvent, LocalDate } from '@/integrations/caldav';
import { serviceNameSchema, type ServiceHealthEntry, type ServiceName } from '@/services/types';
import { createMemoryPath, type MemoryToolItemData } from '@/storage';

const T0 = 1_700_000_000_000;
const HOUR_MS = 60 * 60 * 1000;
const TZ = 'America/Los_Angeles';

function makeItem(overrides: Partial<MemoryToolItemData> = {}): MemoryToolItemData {
    return {
        path:        createMemoryPath('/events/1'),
        content:     'something happened',
        contentType: 'text/plain',
        metadata:    {},
        createdAt:   new Date(T0).toISOString(),
        updatedAt:   new Date(T0).toISOString(),
        ...overrides,
    };
}

/** A `CalendarEvent` guaranteed to fall inside `nowMs`'s local `TZ` day window, so the agenda keeps it. */
function makeEvent(nowMs: number, overrides: Partial<CalendarEvent> = {}): CalendarEvent {
    const window = dayWindow(nowMs, TZ);
    return {
        uid:           'uid-1',
        summary:       'Standup',
        time:          { kind: 'timed', start: new Date(window.startMs + HOUR_MS), end: new Date(window.startMs + HOUR_MS + 30 * 60 * 1000) },
        calendarLabel: 'Work',
        ...overrides,
    };
}

afterEach(() => {
    jest.restoreAllMocks();
});

describe('createContextPolicy — shouldInjectUserMemory / markInjected (fingerprint-based, R1)', () => {
    test('first contact injects (no fingerprint recorded yet)', () => {
        const t = T0;
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda: jest.fn() } });

        expect(policy.shouldInjectUserMemory('u1', 'about u1')).toBe(true);
    });

    test('the same block content does not re-inject, no matter how much time passes', () => {
        let t = T0;
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda: jest.fn() } });

        policy.markInjected('u1', 'about u1');
        t += 365 * 24 * 60 * 60 * 1000;

        expect(policy.shouldInjectUserMemory('u1', 'about u1')).toBe(false);
    });

    test('a changed block re-injects immediately, with no elapsed time', () => {
        const t = T0;
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda: jest.fn() } });

        policy.markInjected('u1', 'about u1 v1');

        expect(policy.shouldInjectUserMemory('u1', 'about u1 v2')).toBe(true);
    });

    test('marks are tracked independently per user', () => {
        const t = T0;
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda: jest.fn() } });

        policy.markInjected('u1', 'about u1');

        expect(policy.shouldInjectUserMemory('u1', 'about u1')).toBe(false);
        expect(policy.shouldInjectUserMemory('u2', 'about u1')).toBe(true);
    });

    test('resetAll re-arms every user, even for an unchanged block', () => {
        const t = T0;
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda: jest.fn() } });

        policy.markInjected('u1', 'about u1');
        policy.markInjected('u2', 'about u2');
        policy.resetAll();

        expect(policy.shouldInjectUserMemory('u1', 'about u1')).toBe(true);
        expect(policy.shouldInjectUserMemory('u2', 'about u2')).toBe(true);
    });
});

describe('createContextPolicy — eventsSinceMs / markEventsSeenAt (R1)', () => {
    test('eventsSinceMs is undefined before any mark', () => {
        const policy = createContextPolicy({ now: () => T0, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda: jest.fn() } });

        expect(policy.eventsSinceMs()).toBeUndefined();
    });

    test('markEventsSeen sets eventsSinceMs to the time of the read, not to the current clock time', () => {
        const policy = createContextPolicy({ now: () => T0, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda: jest.fn() } });

        policy.markEventsSeen(T0 - 700);

        expect(policy.eventsSinceMs()).toBe(T0 - 700);
    });

    test('markEventsSeen moves the mark forward, never back to an older read', () => {
        const policy = createContextPolicy({ now: () => T0, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda: jest.fn() } });

        policy.markEventsSeen(T0 - 700);
        policy.markEventsSeen(T0 - 300);
        expect(policy.eventsSinceMs()).toBe(T0 - 300);

        policy.markEventsSeen(T0 - 700);
        expect(policy.eventsSinceMs()).toBe(T0 - 300);
    });

    test('markEventsSeen ignores a read that is not newer than the last resetAll', () => {
        let t = T0;
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda: jest.fn() } });

        policy.markEventsSeenAt(T0 - 1000);
        policy.resetAll();
        t += 5000;

        policy.markEventsSeen(T0 - 1);
        expect(policy.eventsSinceMs()).toBe(T0 - 1000);
        policy.markEventsSeen(T0);
        expect(policy.eventsSinceMs()).toBe(T0 - 1000);
        policy.markEventsSeen(T0 + 1);
        expect(policy.eventsSinceMs()).toBe(T0 + 1);
    });

    test('markEventsSeenAt seeds an arbitrary mark, independent of the current clock time', () => {
        const policy = createContextPolicy({ now: () => T0, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda: jest.fn() } });

        policy.markEventsSeenAt(T0 - 5000);

        expect(policy.eventsSinceMs()).toBe(T0 - 5000);
    });

    test('resetAll does NOT clear the events mark', () => {
        const policy = createContextPolicy({ now: () => T0, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda: jest.fn() } });

        policy.markEventsSeenAt(T0 - 1000);
        policy.resetAll();

        expect(policy.eventsSinceMs()).toBe(T0 - 1000);
    });
});

describe('createContextPolicy — eventsDelta / markEventsSeen', () => {
    test('eventsDelta returns [] before markEventsSeen has ever been called', async () => {
        const t = T0;
        const loadRecentEventsSince = jest.fn<EventsDeltaSource['loadRecentEventsSince']>();
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince, loadStateTopSet: jest.fn(), loadCalendarAgenda: jest.fn() } });

        const result = await policy.eventsDelta();

        expect(result).toEqual({ events: [], readAtMs: T0 });
        expect(loadRecentEventsSince).not.toHaveBeenCalled();
    });

    test('an event written after the read is still in the window of the next delta, however long the turn took (#270)', async () => {
        let t = T0;
        const loadRecentEventsSince = jest.fn<EventsDeltaSource['loadRecentEventsSince']>().mockImplementation(() => {
            // The clock moves on while the query runs: the read is as old as its start.
            t += 5;
            return Promise.resolve([]);
        });
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince, loadStateTopSet: jest.fn(), loadCalendarAgenda: jest.fn() } });
        policy.markEventsSeen(T0);
        t = T0 + 1000;

        const shown = await policy.eventsDelta();
        expect(shown).toEqual({ events: [], readAtMs: T0 + 1000 });
        t = T0 + 60_000;
        policy.markEventsSeen(shown.readAtMs);
        await policy.eventsDelta();

        expect(loadRecentEventsSince).toHaveBeenLastCalledWith(59_000, 50, new Date(T0 + 60_000));
    });

    test('after markEventsSeen at t0, eventsDelta calls loadRecentEventsSince(t - t0, 50, new Date(t)) exactly once and formats results', async () => {
        let t = T0;
        const item = makeItem({ path: createMemoryPath('/events/2'), content: 'a deployed thing' });
        const loadRecentEventsSince = jest.fn<EventsDeltaSource['loadRecentEventsSince']>().mockResolvedValue([item]);
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince, loadStateTopSet: jest.fn(), loadCalendarAgenda: jest.fn() } });

        policy.markEventsSeen(t);
        const advanceMs = 90_000;
        t += advanceMs;

        const { events: result } = await policy.eventsDelta();

        expect(loadRecentEventsSince).toHaveBeenCalledTimes(1);
        expect(loadRecentEventsSince).toHaveBeenCalledWith(advanceMs, 50, new Date(t));
        expect(result).toHaveLength(1);
        expect(result[0]).toContain('/events/2');
        expect(result[0]).toContain('a deployed thing');
    });

    test('eventsDelta result is exactly one formatMemoryPreview line per item, in order', async () => {
        let t = T0;
        const itemA = makeItem({ path: createMemoryPath('/events/a'), content: 'first' });
        const itemB = makeItem({ path: createMemoryPath('/events/b'), content: 'second' });
        const loadRecentEventsSince = jest.fn<EventsDeltaSource['loadRecentEventsSince']>().mockResolvedValue([itemA, itemB]);
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince, loadStateTopSet: jest.fn(), loadCalendarAgenda: jest.fn() } });

        policy.markEventsSeen(t);
        t += 1000;

        const { events: result } = await policy.eventsDelta();

        expect(result).toHaveLength(2);
        expect(result[0]).toContain('/events/a');
        expect(result[0]).toContain('first');
        expect(result[1]).toContain('/events/b');
        expect(result[1]).toContain('second');
    });

    test('respects a custom eventLimit', async () => {
        let t = T0;
        const loadRecentEventsSince = jest.fn<EventsDeltaSource['loadRecentEventsSince']>().mockResolvedValue([]);
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince, loadStateTopSet: jest.fn(), loadCalendarAgenda: jest.fn() }, eventLimit: 10 });

        policy.markEventsSeen(t);
        t += 1000;
        await policy.eventsDelta();

        expect(loadRecentEventsSince).toHaveBeenCalledWith(1000, 10, new Date(t));
    });

    test('resetAll does NOT clear the events mark (R1: the events mark survives compaction/reset), so eventsDelta still queries against it', async () => {
        let t = T0;
        const loadRecentEventsSince = jest.fn<EventsDeltaSource['loadRecentEventsSince']>().mockResolvedValue([makeItem()]);
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince, loadStateTopSet: jest.fn(), loadCalendarAgenda: jest.fn() } });

        policy.markEventsSeen(t);
        policy.resetAll();
        t += 1000;

        const { events: result } = await policy.eventsDelta();

        expect(result).toHaveLength(1);
        expect(loadRecentEventsSince).toHaveBeenCalledWith(1000, 50, new Date(t));
    });
});

describe('createContextPolicy — stateTopSetDelta / markStateTopSetSeen', () => {
    /** A policy whose clock and state memories (path to fingerprint) the test sets directly. */
    function makeStatePolicy(initial: Record<string, string>) {
        const world = { t: T0, state: initial };
        const loadStateTopSet = jest.fn<StateTopSetSource['loadStateTopSet']>().mockImplementation(() => Promise.resolve(
            Object.entries(world.state).map(([path, contentFingerprint]) => ({ path: createMemoryPath(path), contentFingerprint }))
        ));
        const policy = createContextPolicy({ now: () => world.t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet, loadCalendarAgenda: jest.fn() } });
        return { world, policy, loadStateTopSet };
    }

    test('the first stateTopSetDelta reports nothing, but carries the number and the fingerprints of its read', async () => {
        const { policy, loadStateTopSet } = makeStatePolicy({ '/state/a': 'fp-a' });

        const result = await policy.stateTopSetDelta();

        expect(result).toEqual({
            delta:        { added: [], removed: [], changed: [] },
            sequence:     1,
            fingerprints: new Map([['/state/a', 'fp-a']]),
        });
        expect(loadStateTopSet).toHaveBeenCalledTimes(1);
        expect(loadStateTopSet).toHaveBeenCalledWith(new Date(T0));
    });

    test('a change written after the read is reported by the next delta, and marking reads nothing (#270)', async () => {
        const { world, policy, loadStateTopSet } = makeStatePolicy({ '/state/a': 'fp-a-v1' });
        const shown = await policy.stateTopSetDelta();
        world.state = { '/state/a': 'fp-a-v2', '/state/b': 'fp-b' };
        world.t += 60_000;

        policy.markStateTopSetSeen(shown);
        expect(loadStateTopSet).toHaveBeenCalledTimes(1);

        const { delta } = await policy.stateTopSetDelta();
        expect(delta).toEqual({ added: ['/state/b'], removed: [], changed: ['/state/a'] });
    });

    test('an unmarked read, as of a withdrawn turn, changes nothing: the next delta reports the same change again', async () => {
        const { world, policy } = makeStatePolicy({});
        policy.markStateTopSetSeen(await policy.stateTopSetDelta());
        world.state = { '/state/a': 'fp-a' };
        world.t += 1;

        const withdrawn = await policy.stateTopSetDelta();
        const next = await policy.stateTopSetDelta();

        expect(withdrawn.delta.added).toEqual(['/state/a']);
        expect(next.delta.added).toEqual(['/state/a']);
    });

    test.each([
        ['older', 'newer'],
        ['newer', 'older'],
    ] as const)('of two reads in the same millisecond, the newer one is the baseline when the turns end %s first, %s last', async (first, last) => {
        const { world, policy } = makeStatePolicy({});
        const older = await policy.stateTopSetDelta();
        world.state = { '/state/a': 'fp-a' };
        const newer = await policy.stateTopSetDelta();
        const reads = { older, newer };

        policy.markStateTopSetSeen(reads[first]);
        policy.markStateTopSetSeen(reads[last]);

        const { delta } = await policy.stateTopSetDelta();
        expect(delta).toEqual({ added: [], removed: [], changed: [] });
    });

    test('in the millisecond of a resetAll, a read from before it does not become the baseline, and one from after it does', async () => {
        const { world, policy } = makeStatePolicy({});
        const beforeReset = await policy.stateTopSetDelta();
        policy.resetAll();
        world.state = { '/state/a': 'fp-a' };

        policy.markStateTopSetSeen(beforeReset);

        const afterReset = await policy.stateTopSetDelta();
        expect(afterReset.delta).toEqual({ added: [], removed: [], changed: [] });
        policy.markStateTopSetSeen(afterReset);
        world.state = {};
        const { delta } = await policy.stateTopSetDelta();
        expect(delta.removed).toEqual(['/state/a']);
    });

    test('a read that was still running at a resetAll counts as older than it', async () => {
        const gate = Promise.withResolvers<[]>();
        const { policy, loadStateTopSet } = makeStatePolicy({ '/state/a': 'fp-a' });
        loadStateTopSet.mockImplementationOnce(() => gate.promise);
        const running = policy.stateTopSetDelta();
        policy.resetAll();
        gate.resolve([]);

        policy.markStateTopSetSeen(await running);

        const { delta } = await policy.stateTopSetDelta();
        expect(delta.added).toEqual([]);
    });

    test.each(['before', 'after'])('the state that a compaction re-seeded is the baseline after its resetAll, when it is marked %s that', async (marked) => {
        const { world, policy } = makeStatePolicy({ '/state/a': 'v0' });
        const interruptedTurn = await policy.stateTopSetDelta();
        world.state = { '/state/a': 'v1' };
        if(marked === 'after') {
            policy.resetAll();
        }
        policy.markStateReseeded(await policy.stateTopSetDelta());
        if(marked === 'before') {
            policy.resetAll();
        }

        policy.markStateTopSetSeen(interruptedTurn);
        const unchanged = await policy.stateTopSetDelta();
        world.state = { '/state/a': 'v2' };
        const changed = await policy.stateTopSetDelta();

        expect(unchanged.delta).toEqual({ added: [], removed: [], changed: [] });
        expect(changed.delta).toEqual({ added: [], removed: [], changed: ['/state/a'] });
    });

    test('re-seeded state survives only one resetAll: a later compaction that re-seeded nothing leaves no baseline', async () => {
        const { world, policy } = makeStatePolicy({ '/state/a': 'v0' });
        policy.markStateReseeded(await policy.stateTopSetDelta());
        policy.resetAll();
        policy.resetAll();
        world.state = { '/state/a': 'v1' };

        const { delta } = await policy.stateTopSetDelta();

        expect(delta).toEqual({ added: [], removed: [], changed: [] });
    });

    test('a path present now but absent from the last mark appears in added', async () => {
        let t = T0;
        const loadStateTopSet = jest.fn<StateTopSetSource['loadStateTopSet']>()
            .mockResolvedValueOnce([{ path: createMemoryPath('/state/a'), contentFingerprint: 'fp-a' }])
            .mockResolvedValueOnce([
                { path: createMemoryPath('/state/a'), contentFingerprint: 'fp-a' },
                { path: createMemoryPath('/state/b'), contentFingerprint: 'fp-b' },
            ]);
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet, loadCalendarAgenda: jest.fn() } });

        policy.markStateTopSetSeen(await policy.stateTopSetDelta());
        t += 1000;

        const { delta: result } = await policy.stateTopSetDelta();

        expect(result.added).toEqual(['/state/b']);
        expect(result.removed).toEqual([]);
        expect(result.changed).toEqual([]);
        expect(loadStateTopSet).toHaveBeenLastCalledWith(new Date(t));
    });

    test('a path present at the last mark but absent now appears in removed', async () => {
        let t = T0;
        const loadStateTopSet = jest.fn<StateTopSetSource['loadStateTopSet']>()
            .mockResolvedValueOnce([
                { path: createMemoryPath('/state/a'), contentFingerprint: 'fp-a' },
                { path: createMemoryPath('/state/b'), contentFingerprint: 'fp-b' },
            ])
            .mockResolvedValueOnce([{ path: createMemoryPath('/state/a'), contentFingerprint: 'fp-a' }]);
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet, loadCalendarAgenda: jest.fn() } });

        policy.markStateTopSetSeen(await policy.stateTopSetDelta());
        t += 1000;

        const { delta: result } = await policy.stateTopSetDelta();

        expect(result.added).toEqual([]);
        expect(result.removed).toEqual(['/state/b']);
        expect(result.changed).toEqual([]);
    });

    test('a path present at both marks with a different contentFingerprint appears in changed, not added or removed', async () => {
        let t = T0;
        const loadStateTopSet = jest.fn<StateTopSetSource['loadStateTopSet']>()
            .mockResolvedValueOnce([{ path: createMemoryPath('/state/a'), contentFingerprint: 'fp-a-v1' }])
            .mockResolvedValueOnce([{ path: createMemoryPath('/state/a'), contentFingerprint: 'fp-a-v2' }]);
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet, loadCalendarAgenda: jest.fn() } });

        policy.markStateTopSetSeen(await policy.stateTopSetDelta());
        t += 1000;

        const { delta: result } = await policy.stateTopSetDelta();

        expect(result.added).toEqual([]);
        expect(result.removed).toEqual([]);
        expect(result.changed).toEqual(['/state/a']);
    });

    test('a path unchanged across two calls is reported in neither', async () => {
        let t = T0;
        const loadStateTopSet = jest.fn<StateTopSetSource['loadStateTopSet']>()
            .mockResolvedValueOnce([{ path: createMemoryPath('/state/a'), contentFingerprint: 'fp-a' }])
            .mockResolvedValueOnce([{ path: createMemoryPath('/state/a'), contentFingerprint: 'fp-a' }]);
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet, loadCalendarAgenda: jest.fn() } });

        policy.markStateTopSetSeen(await policy.stateTopSetDelta());
        t += 1000;

        const { delta: result } = await policy.stateTopSetDelta();

        expect(result).toEqual({ added: [], removed: [], changed: [] });
    });

    test('multiple added paths appear in currentItems iteration order, not reversed', async () => {
        let t = T0;
        const loadStateTopSet = jest.fn<StateTopSetSource['loadStateTopSet']>()
            .mockResolvedValueOnce([{ path: createMemoryPath('/state/a'), contentFingerprint: 'fp-a' }])
            .mockResolvedValueOnce([
                { path: createMemoryPath('/state/a'), contentFingerprint: 'fp-a' },
                { path: createMemoryPath('/state/x'), contentFingerprint: 'fp-x' },
                { path: createMemoryPath('/state/y'), contentFingerprint: 'fp-y' },
            ]);
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet, loadCalendarAgenda: jest.fn() } });

        policy.markStateTopSetSeen(await policy.stateTopSetDelta());
        t += 1000;

        const { delta: result } = await policy.stateTopSetDelta();

        // A reversed (unshift) build would report ['/state/y', '/state/x'] instead.
        expect(result.added).toEqual(['/state/x', '/state/y']);
    });

    test('multiple changed paths appear in currentItems iteration order, not reversed', async () => {
        let t = T0;
        const loadStateTopSet = jest.fn<StateTopSetSource['loadStateTopSet']>()
            .mockResolvedValueOnce([
                { path: createMemoryPath('/state/x'), contentFingerprint: 'fp-x-v1' },
                { path: createMemoryPath('/state/y'), contentFingerprint: 'fp-y-v1' },
            ])
            .mockResolvedValueOnce([
                { path: createMemoryPath('/state/x'), contentFingerprint: 'fp-x-v2' },
                { path: createMemoryPath('/state/y'), contentFingerprint: 'fp-y-v2' },
            ]);
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet, loadCalendarAgenda: jest.fn() } });

        policy.markStateTopSetSeen(await policy.stateTopSetDelta());
        t += 1000;

        const { delta: result } = await policy.stateTopSetDelta();

        // A reversed (unshift) build would report ['/state/y', '/state/x'] instead.
        expect(result.changed).toEqual(['/state/x', '/state/y']);
    });

    test('multiple removed paths appear in baseline iteration order, not reversed', async () => {
        let t = T0;
        const loadStateTopSet = jest.fn<StateTopSetSource['loadStateTopSet']>()
            .mockResolvedValueOnce([
                { path: createMemoryPath('/state/x'), contentFingerprint: 'fp-x' },
                { path: createMemoryPath('/state/y'), contentFingerprint: 'fp-y' },
            ])
            .mockResolvedValueOnce([]);
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet, loadCalendarAgenda: jest.fn() } });

        policy.markStateTopSetSeen(await policy.stateTopSetDelta());
        t += 1000;

        const { delta: result } = await policy.stateTopSetDelta();

        // A reversed (unshift) build would report ['/state/y', '/state/x'] instead.
        expect(result.removed).toEqual(['/state/x', '/state/y']);
    });

    test('resetAll clears the state-top-set mark, so the next stateTopSetDelta behaves as first-mark again', async () => {
        let t = T0;
        const loadStateTopSet = jest.fn<StateTopSetSource['loadStateTopSet']>()
            .mockResolvedValueOnce([{ path: createMemoryPath('/state/a'), contentFingerprint: 'fp-a' }])
            .mockResolvedValueOnce([]);
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet, loadCalendarAgenda: jest.fn() } });

        policy.markStateTopSetSeen(await policy.stateTopSetDelta());
        policy.resetAll();
        t += 1000;

        const { delta: result } = await policy.stateTopSetDelta();

        expect(result).toEqual({ added: [], removed: [], changed: [] });
        expect(loadStateTopSet).toHaveBeenCalledTimes(2);
    });
});

type AgendaRead = Awaited<ReturnType<CalendarAgendaSource['loadCalendarAgenda']>>;

/** A calendar read that covered every calendar. */
function complete(events: CalendarEvent[]): AgendaRead {
    return { events, failed: [], unread: [] };
}

/** A calendar read that covered every calendar except the named ones. */
function incomplete(events: CalendarEvent[], ...calendars: string[]): AgendaRead {
    return { events, failed: [], unread: calendars.map(calendar => ({ server: 'iCloud', calendar, reason: 'timed out' })) };
}

describe('createContextPolicy — calendarAgenda / markCalendarSeen', () => {
    const MINUTE_MS = 60_000;
    const DAY_MS = 24 * HOUR_MS;
    const HOME_NOTE = '⚠️ Some calendars could not be read, so their events are missing from this list, not cancelled: Home (iCloud).';
    /** The agenda of T0's day, 14 November 2023, with an event at 01:00 for each of `summaries`. */
    const agenda = (...summaries: string[]) => ['## Calendar', '### Today (Tue Nov 14)', ...summaries.map(summary => `- 01:00–01:30 PST (09:00–09:30 UTC): ${summary} [Work]`)].join('\n');

    /** A policy whose successive reads return `reads`, on a clock that `poll` moves on by `afterMs` first. */
    function setup(reads: (AgendaRead | Promise<AgendaRead>)[], calendarPollIntervalMs?: number) {
        let t = T0;
        const loadCalendarAgenda = jest.fn<CalendarAgendaSource['loadCalendarAgenda']>();
        for(const read of reads) {
            loadCalendarAgenda.mockReturnValueOnce(Promise.resolve(read));
        }
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda }, calendarPollIntervalMs });
        const poll = async (afterMs = 0, userId = 'u1') => {
            t += afterMs;
            return policy.calendarAgenda(userId, TZ);
        };
        /** Polls, marks the result as shown, and returns its text. */
        const show = async (afterMs = 0, userId = 'u1') => {
            const result = await poll(afterMs, userId);
            policy.markCalendarSeen(userId, result);
            return result?.text;
        };
        const pollText = async (afterMs = 0) => {
            const result = await poll(afterMs);
            return result?.text;
        };
        return { policy, loadCalendarAgenda, poll, pollText, show };
    }

    const named = (uid: string, nowMs = T0) => makeEvent(nowMs, { uid, summary: uid });
    const work = named('work');
    const home = named('home');

    test('gives the whole agenda until it is marked as shown, then nothing while it stays the same', async () => {
        const { show, poll, loadCalendarAgenda } = setup([complete([work]), complete([work])]);
        await poll();
        expect(await show()).toBe(agenda('work'));
        expect(await show()).toBeUndefined();
        expect(await show(HOUR_MS)).toBeUndefined();
        expect(loadCalendarAgenda.mock.calls).toEqual([['u1', new Date(T0)], ['u1', new Date(T0 + HOUR_MS)]]);
    });

    test('gives the whole new agenda after a change, without saying what changed', async () => {
        const { show } = setup([complete([work, home]), complete([{ ...work, summary: 'Renamed' }, home]), complete([home])]);
        await show();
        expect(await show(HOUR_MS)).toBe(agenda('home', 'Renamed'));
        expect(await show(HOUR_MS)).toBe(agenda('home'));
    });

    test('says that a day has become empty, once, and gives the agenda again when it fills', async () => {
        const { show } = setup([complete([work]), complete([]), complete([]), complete([work])]);
        await show();
        expect(await show(HOUR_MS)).toBe('No calendar events today.');
        expect(await show(HOUR_MS)).toBeUndefined();
        expect(await show(HOUR_MS)).toBe(agenda('work'));
    });

    test('gives nothing for an empty day when nothing was shown before', async () => {
        const { show } = setup([complete([])]);
        expect(await show()).toBeUndefined();
    });

    test('a read that fails is a failure of the call, and is not reused', async () => {
        const { policy, loadCalendarAgenda, show } = setup([]);
        loadCalendarAgenda.mockRejectedValueOnce(new Error('unexpected')).mockResolvedValueOnce(complete([work]));
        await expect(policy.calendarAgenda('u1', TZ)).rejects.toThrow('unexpected');
        expect(await show()).toBe(agenda('work'));
    });

    test('keeps the polls and what was shown apart for each user', async () => {
        const { show } = setup([complete([work]), complete([work])]);
        expect(await show()).toBe(agenda('work'));
        expect(await show(0, 'u2')).toBe(agenda('work'));
        expect(await show()).toBeUndefined();
    });

    describe('polling', () => {
        test.each([
            ['an hour by default', undefined, complete([work]), HOUR_MS],
            ['the configured time', 7 * MINUTE_MS, complete([work]), 7 * MINUTE_MS],
            ['five minutes after an incomplete read', undefined, incomplete([work], 'Home'), DEFAULT_INCOMPLETE_CALENDAR_POLL_INTERVAL_MS],
            ['five minutes after a read that failed as a whole', undefined, { events: [], failed: [], unread: 'all' } satisfies AgendaRead, DEFAULT_INCOMPLETE_CALENDAR_POLL_INTERVAL_MS],
            ['a shorter configured time, also after an incomplete read', 2 * MINUTE_MS, incomplete([work], 'Home'), 2 * MINUTE_MS],
            ['an hour after a read with an unparsed event, which a retry would not parse either', undefined, { ...complete([work]), failed: [{ uid: 'bad', reason: 'no time' }] }, HOUR_MS],
        ])('is repeated after %s', async (_name, configured, read, intervalMs) => {
            const { poll, loadCalendarAgenda } = setup([read, read], configured);
            await poll();
            await poll(intervalMs - 1);
            expect(loadCalendarAgenda).toHaveBeenCalledTimes(1);
            await poll(1);
            expect(loadCalendarAgenda).toHaveBeenCalledTimes(2);
        });

        test('is repeated on a new local day, whose agenda is shown although an event is the same', async () => {
            const tomorrow = T0 + DAY_MS;
            const holiday = makeEvent(T0, { uid: 'holiday', summary: 'Holiday', time: { kind: 'all_day', start: '2023-11-13' as LocalDate, endExclusive: '2023-11-17' as LocalDate } });
            const { show, loadCalendarAgenda } = setup([complete([holiday, work, named('next', tomorrow)]), complete([holiday, work, named('next', tomorrow)])]);
            // One minute before midnight, then one minute after it.
            const lastMinute = dayWindow(T0, TZ).endMs - MINUTE_MS - T0;
            expect(await show(lastMinute)).toBe('## Calendar\n### Yesterday (Mon Nov 13)\n- All day: Holiday [Work]\n### Today (Tue Nov 14)\n- 01:00–01:30 PST (09:00–09:30 UTC): work [Work]');
            expect(await show(2 * MINUTE_MS)).toBe('## Calendar\n### Mon Nov 13\n- All day: Holiday [Work]\n### Today (Wed Nov 15)\n- 01:00–01:30 PST (09:00–09:30 UTC): next [Work]');
            expect(loadCalendarAgenda).toHaveBeenCalledTimes(2);
        });

        test('is repeated for a display zone with the same day bounds but another date', async () => {
            // Like Pacific/Honolulu and Pacific/Kiritimati: the day has the same start and end, but not the same date.
            const [west, east] = ['UTC-10', 'UTC+14'];
            expect(dayWindow(T0, west)).toEqual(dayWindow(T0, east));
            const date = (zone: string) => DateTime.fromMillis(T0, { zone }).toFormat('yyyy-MM-dd') as LocalDate;
            const holiday = makeEvent(T0, { summary: 'Holiday', time: { kind: 'all_day', start: date(west), endExclusive: date(east) } });
            const { policy, loadCalendarAgenda } = setup([complete([holiday]), complete([holiday])]);
            const inWest = await policy.calendarAgenda('u1', west);
            expect(inWest?.text).toContain('- All day: Holiday');
            policy.markCalendarSeen('u1', inWest);

            const inEast = await policy.calendarAgenda('u1', east);
            expect(inEast?.text).toBe('No calendar events today.');
            await policy.calendarAgenda('u1', east);
            expect(loadCalendarAgenda).toHaveBeenCalledTimes(2);
        });

        test('a slow read does not replace the result of one that started later, but its own turn gets it', async () => {
            const slowRead = Promise.withResolvers<AgendaRead>();
            const { pollText } = setup([slowRead.promise, complete([work])]);
            const slow = pollText();
            expect(await pollText(1)).toBe(agenda('work'));
            slowRead.resolve(complete([home]));
            expect(await slow).toBe(agenda('home'));

            expect(await pollText()).toBe(agenda('work'));
        });

        test('a finished read is reused while a later one is still running, and then the later one is', async () => {
            const reads = [Promise.withResolvers<AgendaRead>(), Promise.withResolvers<AgendaRead>()];
            const { poll, pollText, loadCalendarAgenda } = setup(reads.map(({ promise }) => promise));
            const first = poll();
            const second = poll(1);
            reads[0].resolve(complete([work]));
            await first;
            expect(await pollText(1)).toBe(agenda('work'));

            reads[1].resolve(complete([home]));
            await second;
            expect(await pollText(1)).toBe(agenda('home'));
            expect(loadCalendarAgenda).toHaveBeenCalledTimes(2);
        });
    });

    describe('with something that could not be read', () => {
        test('names what is missing, once, and gives the complete agenda when it can be read again', async () => {
            const { show } = setup([complete([work, home]), incomplete([work], 'Home'), incomplete([work], 'Home'), complete([work, home])]);
            await show();
            expect(await show(HOUR_MS)).toBe(`${agenda('work')}\n\n${HOME_NOTE}`);
            expect(await show(HOUR_MS)).toBeUndefined();
            expect(await show(HOUR_MS)).toBe(agenda('home', 'work'));
        });

        test('never says that the day is empty while nothing could be read', async () => {
            const { show } = setup([complete([work]), { events: [], failed: [], unread: 'all' }, complete([])]);
            await show();
            expect(await show(HOUR_MS)).toBe('⚠️ The calendars could not be read, so their events are missing from this list, not cancelled.');
            expect(await show(HOUR_MS)).toBe('No calendar events today.');
        });
    });

    describe('marking', () => {
        test('an agenda that only a withdrawn turn carried comes up again', async () => {
            const { pollText } = setup([complete([work])]);
            await pollText();
            expect(await pollText()).toBe(agenda('work'));
        });

        test('a turn that carried no agenda leaves what another turn showed meanwhile', async () => {
            const { policy, poll, show } = setup([complete([work]), complete([work]), complete([work, home])]);
            await show();
            const silent = await poll(HOUR_MS);
            expect(silent).toBeUndefined();
            expect(await show(HOUR_MS)).toBe(agenda('home', 'work'));
            policy.markCalendarSeen('u1', silent);
            expect(await show()).toBeUndefined();
        });

        test('of overlapping turns, the one that Izzy saw last counts, whichever was polled first', async () => {
            const { policy, poll, pollText } = setup([complete([work]), complete([home])]);
            const older = await poll();
            const newer = await poll(HOUR_MS);
            policy.markCalendarSeen('u1', newer);
            policy.markCalendarSeen('u1', older);
            expect(await pollText()).toBe(agenda('home'));
        });

        test('resetAll forgets the polls and what was shown', async () => {
            const { policy, show, loadCalendarAgenda } = setup([complete([work]), complete([work])]);
            await show();
            policy.resetAll();
            expect(await show()).toBe(agenda('work'));
            expect(loadCalendarAgenda).toHaveBeenCalledTimes(2);
        });

        test('an agenda from before resetAll does not count as shown after it', async () => {
            const { policy, poll, show } = setup([complete([work]), complete([work])]);
            const early = await poll();
            policy.resetAll();
            policy.markCalendarSeen('u1', early);
            expect(await show()).toBe(agenda('work'));
        });

        test('a read that a reset overtakes is not reused after it', async () => {
            const read = Promise.withResolvers<AgendaRead>();
            const { policy, poll, pollText } = setup([read.promise, complete([home])]);
            const early = poll();
            policy.resetAll();
            read.resolve(complete([work]));
            await early;
            expect(await pollText()).toBe(agenda('home'));
        });
    });
});

describe('createContextPolicy — healthNote / markHealthSeen', () => {
    function makeContextBuilder() {
        return { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda: jest.fn() };
    }

    /**
     * Builds a full `getAll()`-shaped entries record for every known {@link ServiceName}, all
     * `'online'` unless overridden — so a test only has to spell out the services it cares about,
     * matching the real `ServiceHealthRegistry.getAll()` contract of always covering every
     * service (never a partial record).
     */
    function makeEntries(overrides: Partial<Record<ServiceName, Partial<ServiceHealthEntry>>> = {}): Record<ServiceName, ServiceHealthEntry> {
        return Object.fromEntries(serviceNameSchema.options.map(name => [
            name,
            makeHealthEntry({ state: 'online', ...overrides[name] }),
        ])) as Record<ServiceName, ServiceHealthEntry>;
    }

    test('returns undefined when no healthRegistry was supplied', () => {
        const policy = createContextPolicy({ now: () => T0, contextBuilder: makeContextBuilder() });

        expect(policy.healthNote()).toBeUndefined();
        expect(() => policy.markHealthSeen(policy.healthNote())).not.toThrow();
    });

    test('surfaces a pre-existing outage the first time healthNote is called (unmarked baseline is treated as all-online)', () => {
        const healthRegistry = makeHealthRegistry({ entries: makeEntries({ email: { state: 'offline' } }), summary: 'email: offline' });
        const policy = createContextPolicy({ now: () => T0, contextBuilder: makeContextBuilder(), healthRegistry });

        expect(policy.healthNote()?.text).toBe('email: offline');
    });

    test('numbers its notes from 1, higher for a newer note', () => {
        const healthRegistry = makeHealthRegistry({ entries: makeEntries({ email: { state: 'offline' } }), summary: 'email: offline' });
        const policy = createContextPolicy({ now: () => T0, contextBuilder: makeContextBuilder(), healthRegistry });

        expect([policy.healthNote()?.sequence, policy.healthNote()?.sequence]).toEqual([1, 2]);
    });

    test('a disabled service produces no note, exactly like an online one', () => {
        const healthRegistry = makeHealthRegistry({ entries: makeEntries({ bsky: { state: 'disabled' } }), summary: undefined });
        const policy = createContextPolicy({ now: () => T0, contextBuilder: makeContextBuilder(), healthRegistry });

        expect(policy.healthNote()).toBeUndefined();
    });

    test('does not re-render when only the volatile rendered text (elapsed time, retry countdown) changes but the service state does not', () => {
        // Reproduces the bug: buildStatusSummary()'s text embeds a live relative-time display and
        // a whole-second retry countdown, so it differs on nearly every call during an ongoing
        // outage even though the underlying service state (getAll()) hasn't moved at all.
        const healthRegistry = makeHealthRegistry({ entries: makeEntries({ caldav: { state: 'offline' } }), summary: 'caldav: offline (offline 3m) retry in ~45s' });
        const policy = createContextPolicy({ now: () => T0, contextBuilder: makeContextBuilder(), healthRegistry });

        policy.markHealthSeen(policy.healthNote());
        jest.spyOn(healthRegistry, 'buildStatusSummary').mockReturnValue('caldav: offline (offline 4m) retry in ~22s');

        expect(policy.healthNote()).toBeUndefined();
    });

    test('returns undefined at construction/first mark when everything is already online', () => {
        const healthRegistry = makeHealthRegistry({ entries: makeEntries(), summary: undefined });
        const policy = createContextPolicy({ now: () => T0, contextBuilder: makeContextBuilder(), healthRegistry });

        expect(policy.healthNote()).toBeUndefined();
    });

    test('renders "All services are back online." on the transition from an outage back to nominal', () => {
        const healthRegistry = makeHealthRegistry({ entries: makeEntries({ email: { state: 'offline' } }), summary: 'email: offline' });
        const policy = createContextPolicy({ now: () => T0, contextBuilder: makeContextBuilder(), healthRegistry });

        policy.markHealthSeen(policy.healthNote());
        jest.spyOn(healthRegistry, 'getAll').mockReturnValue(makeEntries());
        jest.spyOn(healthRegistry, 'buildStatusSummary').mockReturnValue(undefined);

        expect(policy.healthNote()?.text).toBe('All services are back online.');
    });

    test('renders the new summary again when the set of failing services changes without ever going fully online', () => {
        const healthRegistry = makeHealthRegistry({ entries: makeEntries({ email: { state: 'offline' } }), summary: 'email: offline' });
        const policy = createContextPolicy({ now: () => T0, contextBuilder: makeContextBuilder(), healthRegistry });

        policy.markHealthSeen(policy.healthNote());
        jest.spyOn(healthRegistry, 'getAll').mockReturnValue(makeEntries({ email: { state: 'offline' }, bsky: { state: 'offline' } }));
        jest.spyOn(healthRegistry, 'buildStatusSummary').mockReturnValue('email: offline\nbsky: offline');

        expect(policy.healthNote()?.text).toBe('email: offline\nbsky: offline');
    });

    test('a different lastError code for an already-offline service still counts as a real state change', () => {
        const healthRegistry = makeHealthRegistry({
            entries: makeEntries({ caldav: { state: 'offline', lastError: { code: 'ECONNRESET', message: 'reset' } } }), summary: 'caldav: offline [ECONNRESET]',
        });
        const policy = createContextPolicy({ now: () => T0, contextBuilder: makeContextBuilder(), healthRegistry });

        policy.markHealthSeen(policy.healthNote());
        jest.spyOn(healthRegistry, 'getAll').mockReturnValue(makeEntries({ caldav: { state: 'offline', lastError: { code: 'ETIMEDOUT', message: 'timeout' } } }));
        jest.spyOn(healthRegistry, 'buildStatusSummary').mockReturnValue('caldav: offline [ETIMEDOUT]');

        expect(policy.healthNote()?.text).toBe('caldav: offline [ETIMEDOUT]');
    });

    test('markHealthSeen commits the state healthNote() actually observed, not a later re-sample (a mid-turn recovery must still surface as a note)', () => {
        // healthNote() runs at envelope-build time; markHealthSeen() runs after the turn settles,
        // potentially much later. If the registry's state changes in between, markHealthSeen()
        // must still commit what healthNote() saw, not whatever getAll() answers when it is
        // finally called -- otherwise a transition that landed mid-turn is marked seen without
        // ever having been rendered to the user.
        const healthRegistry = makeHealthRegistry({ entries: makeEntries({ email: { state: 'offline' } }), summary: 'email: offline' });
        const policy = createContextPolicy({ now: () => T0, contextBuilder: makeContextBuilder(), healthRegistry });

        const shown = policy.healthNote(); // observes the outage
        // Email recovers while the turn is still in flight, before markHealthSeen() is called.
        jest.spyOn(healthRegistry, 'getAll').mockReturnValue(makeEntries());
        jest.spyOn(healthRegistry, 'buildStatusSummary').mockReturnValue(undefined);
        policy.markHealthSeen(shown);

        // Next turn: still online. The recovery note must still render, because the committed
        // baseline was the outage healthNote() actually showed, not the online state that landed
        // during the race.
        expect(policy.healthNote()?.text).toBe('All services are back online.');
    });

    test('resetAll re-arms the health mark, so an unchanged ongoing outage is surfaced again', () => {
        const healthRegistry = makeHealthRegistry({ entries: makeEntries({ email: { state: 'offline' } }), summary: 'email: offline' });
        const policy = createContextPolicy({ now: () => T0, contextBuilder: makeContextBuilder(), healthRegistry });

        policy.markHealthSeen(policy.healthNote());
        policy.resetAll();

        expect(policy.healthNote()?.text).toBe('email: offline');
    });

    test('healthStateKey joins multi-service entries with | rather than concatenating them (a dropped separator must not let a two-service key collide with an unrelated single-service key)', () => {
        // bsky has no lastError (code falls back to ''), caldav's code is 'A'. Correctly
        // joined with '|' the key is 'bsky:offline:|caldav:offline:A'. If the '|' join were
        // ever weakened to '' (concatenation), the key would instead be
        // 'bsky:offline:caldav:offline:A' -- indistinguishable from a single bsky entry
        // whose own lastError.code happens to be the literal text 'caldav:offline:A' below.
        const healthRegistry = makeHealthRegistry({
            entries: makeEntries({ bsky: { state: 'offline' }, caldav: { state: 'offline', lastError: { code: 'A', message: 'x' } } }),
            summary: 'two offline',
        });
        const policy = createContextPolicy({ now: () => T0, contextBuilder: makeContextBuilder(), healthRegistry });

        policy.markHealthSeen(policy.healthNote());

        jest.spyOn(healthRegistry, 'getAll').mockReturnValue(makeEntries({ bsky: { state: 'offline', lastError: { code: 'caldav:offline:A', message: 'y' } } }));
        jest.spyOn(healthRegistry, 'buildStatusSummary').mockReturnValue('one offline');

        // A real two-services-to-one-service transition must still be reported as a change --
        // a dropped '|' separator would wrongly collapse it into "no change".
        expect(policy.healthNote()?.text).toBe('one offline');
    });

    // If the `entry.lastError?.code ?? ''` fallback default were ever replaced by a non-empty
    // placeholder -- an arbitrary string, the literal 'unknown', or the `?? ''` being dropped
    // entirely (leaving the bare `undefined` interpolated by the template as the literal text
    // "undefined") -- an entry with no lastError would produce the exact same key as a
    // *different* entry whose real lastError.code happens to equal that placeholder text. A real
    // code-less-to-coded transition must still be reported as a change in every case.
    test.each([
        ['an arbitrary placeholder', 'Stryker was here!'],
        ['the literal fallback candidate "unknown"', 'unknown'],
        ['the literal fallback candidate "undefined"', 'undefined'],
    ])('healthStateKey falls back to an empty string, never %s, when an entry has no lastError.code', (_label, craftedCode) => {
        const healthRegistry = makeHealthRegistry({ entries: makeEntries({ bsky: { state: 'offline' } }), summary: 'bsky offline, no code' });
        const policy = createContextPolicy({ now: () => T0, contextBuilder: makeContextBuilder(), healthRegistry });

        policy.markHealthSeen(policy.healthNote());

        jest.spyOn(healthRegistry, 'getAll').mockReturnValue(makeEntries({ bsky: { state: 'offline', lastError: { code: craftedCode, message: 'z' } } }));
        jest.spyOn(healthRegistry, 'buildStatusSummary').mockReturnValue('bsky offline, coded');

        expect(policy.healthNote()?.text).toBe('bsky offline, coded');
    });

    test('healthStateKey builds lines in iteration (sorted) order, not reversed -- a shrinking outage must not collide with the prior multi-service key', () => {
        // bsky offline (no code) + caldav offline (code 'A') sorts as
        // ["bsky:offline:", "caldav:offline:A"]. Correctly pushed and joined with '|' that is
        // "bsky:offline:|caldav:offline:A". If `lines.push` were ever swapped for
        // `lines.unshift`, the same two entries would instead build "caldav:offline:A|bsky:offline:"
        // (caldav's line first). bsky then recovers (a real, must-report change) while caldav's
        // lastError.code is crafted to read literally "A|bsky:offline:" -- under the reversed
        // build this single remaining line is byte-identical to the old two-line reversed key, so
        // a reversed `lines` array would wrongly report no change at all.
        const healthRegistry = makeHealthRegistry({
            entries: makeEntries({ bsky: { state: 'offline' }, caldav: { state: 'offline', lastError: { code: 'A', message: 'x' } } }),
            summary: 'two offline',
        });
        const policy = createContextPolicy({ now: () => T0, contextBuilder: makeContextBuilder(), healthRegistry });

        policy.markHealthSeen(policy.healthNote());

        jest.spyOn(healthRegistry, 'getAll').mockReturnValue(makeEntries({ caldav: { state: 'offline', lastError: { code: 'A|bsky:offline:', message: 'y' } } }));
        jest.spyOn(healthRegistry, 'buildStatusSummary').mockReturnValue('bsky recovered');

        expect(policy.healthNote()?.text).toBe('bsky recovered');
    });

    test('healthStateKey separates lines with | rather than , (a weakened separator must not let a shrinking outage collide with a crafted single-line key)', () => {
        // discord offline (no code) + email offline (code 'X') correctly joins to
        // "discord:offline:|email:offline:X". If the '|' join were ever weakened to ',', the same
        // two lines would instead join to "discord:offline:,email:offline:X". discord then recovers
        // (a real, must-report change) while email's lastError.code is crafted to read literally
        // ",email:offline:X" -- under a ',' join the single remaining discord line
        // ("discord:offline:,email:offline:X") is byte-identical to the old ','-joined two-line
        // key, so a ',' separator would wrongly report no change at all.
        const healthRegistry = makeHealthRegistry({
            entries: makeEntries({ discord: { state: 'offline' }, email: { state: 'offline', lastError: { code: 'X', message: 'x' } } }),
            summary: 'two offline',
        });
        const policy = createContextPolicy({ now: () => T0, contextBuilder: makeContextBuilder(), healthRegistry });

        policy.markHealthSeen(policy.healthNote());

        jest.spyOn(healthRegistry, 'getAll').mockReturnValue(makeEntries({ discord: { state: 'offline', lastError: { code: ',email:offline:X', message: 'y' } } }));
        jest.spyOn(healthRegistry, 'buildStatusSummary').mockReturnValue('email recovered');

        expect(policy.healthNote()?.text).toBe('email recovered');
    });

    test('healthStateKey keys on lastError.code, not lastError.message -- an unchanged message must not mask a real code change', () => {
        // caldav's code changes (A -> B) while its message stays exactly the same ('same'). The
        // real state genuinely changed (a different failure code) and must be reported. If the
        // key were ever built from `lastError.message` instead of `lastError.code`, the unchanged
        // message would produce an identical key and the change would be wrongly suppressed.
        const healthRegistry = makeHealthRegistry({
            entries: makeEntries({ caldav: { state: 'offline', lastError: { code: 'A', message: 'same' } } }),
            summary: 'caldav: offline [A]',
        });
        const policy = createContextPolicy({ now: () => T0, contextBuilder: makeContextBuilder(), healthRegistry });

        policy.markHealthSeen(policy.healthNote());

        jest.spyOn(healthRegistry, 'getAll').mockReturnValue(makeEntries({ caldav: { state: 'offline', lastError: { code: 'B', message: 'same' } } }));
        jest.spyOn(healthRegistry, 'buildStatusSummary').mockReturnValue('caldav: offline [B]');

        expect(policy.healthNote()?.text).toBe('caldav: offline [B]');
    });

    describe('overlapping turns (#244)', () => {
        /** A policy over a registry whose email service is switched between online and a coded outage. */
        function makeSwitchable() {
            const healthRegistry = makeHealthRegistry({ entries: makeEntries() });
            const policy = createContextPolicy({ now: () => T0, contextBuilder: makeContextBuilder(), healthRegistry });
            function setEmail(code: string | undefined): void {
                jest.spyOn(healthRegistry, 'getAll').mockReturnValue(makeEntries(code === undefined ? {} : { email: { state: 'offline', lastError: { code, message: 'x' } } }));
                jest.spyOn(healthRegistry, 'buildStatusSummary').mockReturnValue(code === undefined ? undefined : `email: ${code}`);
            }
            return { policy, setEmail };
        }

        test('settling an older turn does not mark a change that only a withdrawn turn carried', () => {
            const { policy, setEmail } = makeSwitchable();
            setEmail('A');
            const older = policy.healthNote();
            setEmail('B');
            expect(policy.healthNote()?.text).toBe('email: B'); // withdrawn: never marked

            policy.markHealthSeen(older);

            expect(policy.healthNote()?.text).toBe('email: B');
        });

        test('settling a turn that carried no note does not mark a change that only a withdrawn turn carried', () => {
            const { policy, setEmail } = makeSwitchable();
            const older = policy.healthNote();
            setEmail('A');
            policy.healthNote(); // withdrawn: never marked

            policy.markHealthSeen(older);

            expect(policy.healthNote()?.text).toBe('email: A');
        });

        test('a late mark by an older turn does not undo a newer one', () => {
            const { policy, setEmail } = makeSwitchable();
            setEmail('A');
            const older = policy.healthNote();
            setEmail('B');
            policy.markHealthSeen(policy.healthNote());

            policy.markHealthSeen(older);

            expect(policy.healthNote()).toBeUndefined();
            setEmail('A');
            expect(policy.healthNote()?.text).toBe('email: A');
        });

        test('turns that settle in order each move the mark', () => {
            const { policy, setEmail } = makeSwitchable();
            setEmail('A');
            const older = policy.healthNote();
            setEmail('B');
            const newer = policy.healthNote();

            policy.markHealthSeen(older);
            policy.markHealthSeen(newer);

            expect(policy.healthNote()).toBeUndefined();
        });

        test('a recovery that a newer turn had nothing to say about is still shown once the outage note settles', () => {
            const { policy, setEmail } = makeSwitchable();
            setEmail('A');
            const outage = policy.healthNote();
            setEmail(undefined);
            const nothing = policy.healthNote(); // the outage is not marked yet, so online is unchanged
            expect(nothing).toBeUndefined();

            policy.markHealthSeen(outage);
            policy.markHealthSeen(nothing);

            expect(policy.healthNote()?.text).toBe('All services are back online.');
        });

        test('resetAll invalidates the notes of turns that are still pending', () => {
            const { policy, setEmail } = makeSwitchable();
            setEmail('A');
            const older = policy.healthNote();
            const latest = policy.healthNote();
            policy.resetAll();

            policy.markHealthSeen(older);
            policy.markHealthSeen(latest);
            const afterReset = policy.healthNote();

            expect(afterReset?.text).toBe('email: A');
            policy.markHealthSeen(afterReset);
            expect(policy.healthNote()).toBeUndefined();
        });
    });
});
