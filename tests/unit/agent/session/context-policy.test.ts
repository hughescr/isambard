import { afterEach, describe, expect, jest, test } from 'bun:test';
import { DateTime } from 'luxon';
import { makeHealthEntry, makeHealthRegistry } from '../../../helpers/fake-health-registry';
import { dayWindow } from '@/agent/session/calendar-delta';
import { createContextPolicy, DEFAULT_INCOMPLETE_CALENDAR_POLL_INTERVAL_MS, type CalendarDelta, type EventsDeltaSource, type StateTopSetSource, type CalendarAgendaSource } from '@/agent/session/context-policy';
import { createLocalDateTime, type CalendarEvent, type LocalDate } from '@/integrations/caldav';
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

/** A `CalendarEvent` guaranteed to fall inside `nowMs`'s local `TZ` day window, so `toAgenda` keeps it. */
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

describe('createContextPolicy — calendarDelta / markCalendarSeen', () => {
    test('display zone scopes an early floating event and repeated same-day polls stay unchanged', async () => {
        let t = new Date('2026-03-01T17:00:00Z').getTime();
        const event = makeEvent(t, { time: { kind: 'floating', start: createLocalDateTime('2026-03-01T01:00:00'), end: createLocalDateTime('2026-03-01T01:30:00') } });
        const loadCalendarAgenda = jest.fn<CalendarAgendaSource['loadCalendarAgenda']>().mockResolvedValue(complete([event]));
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda } });
        const first = await policy.calendarDelta('u1', TZ);
        expect(first.events).toEqual([event]);
        expect(first.agenda).toHaveLength(1);
        policy.markCalendarSeen('u1', first);
        t += 2 * HOUR_MS;
        const second = await policy.calendarDelta('u1', TZ);
        expect(second.polled).toBe(true);
        expect(second.added).toEqual([]);
        expect(second.changed).toEqual([]);
        expect(second.removed).toEqual([]);
        expect(second.agenda).toEqual(first.agenda);
    });

    test('the first calendarDelta call for a user polls and reports isFirst with empty lists', async () => {
        const t = T0;
        const events = [makeEvent(t)];
        const loadCalendarAgenda = jest.fn<CalendarAgendaSource['loadCalendarAgenda']>().mockResolvedValue(complete(events));
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda } });

        const result = await policy.calendarDelta('u1', TZ);

        expect(loadCalendarAgenda).toHaveBeenCalledTimes(1);
        expect(loadCalendarAgenda).toHaveBeenCalledWith('u1', new Date(t));
        expect(result.polled).toBe(true);
        expect(result.isFirst).toBe(true);
        expect(result.added).toEqual([]);
        expect(result.removed).toEqual([]);
        expect(result.changed).toEqual([]);
        expect(result.agenda).toHaveLength(1);
        expect(result.agenda[0].uid).toBe('uid-1');
        expect(result.events).toEqual(events);
    });

    test('calendarDelta window-scopes the raw events field to the day window, dropping events the CalDAV rolling query fetched from outside it', async () => {
        const t = T0;
        const window = dayWindow(t, TZ);
        const inWindowEvent = makeEvent(t, { uid: 'in-window' });
        // Entirely before the window: both start and end are before window.startMs.
        const outOfWindowEvent = makeEvent(t, {
            uid:  'out-of-window',
            time: { kind: 'timed', start: new Date(window.startMs - 2 * HOUR_MS), end: new Date(window.startMs - HOUR_MS) },
        });
        const loadCalendarAgenda = jest.fn<CalendarAgendaSource['loadCalendarAgenda']>().mockResolvedValue(complete([outOfWindowEvent, inWindowEvent]));
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda } });

        const result = await policy.calendarDelta('u1', TZ);

        // A dropped `eventsInWindow` call would report both raw fetched events here, unscoped.
        expect(result.events).toEqual([inWindowEvent]);
        expect(result.agenda).toHaveLength(1);
        expect(result.agenda[0].uid).toBe('in-window');
    });

    test('a second call inside the poll interval reuses the cache instead of polling again', async () => {
        let t = T0;
        const loadCalendarAgenda = jest.fn<CalendarAgendaSource['loadCalendarAgenda']>().mockResolvedValue(complete([makeEvent(t)]));
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda } });

        await policy.calendarDelta('u1', TZ);
        t += HOUR_MS - 1;

        const result = await policy.calendarDelta('u1', TZ);

        expect(loadCalendarAgenda).toHaveBeenCalledTimes(1);
        expect(result.polled).toBe(false);
    });

    test('a call at/after the poll interval re-polls', async () => {
        let t = T0;
        const loadCalendarAgenda = jest.fn<CalendarAgendaSource['loadCalendarAgenda']>().mockResolvedValue(complete([makeEvent(t)]));
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda } });

        await policy.calendarDelta('u1', TZ);
        t += HOUR_MS;

        const result = await policy.calendarDelta('u1', TZ);

        expect(loadCalendarAgenda).toHaveBeenCalledTimes(2);
        expect(result.polled).toBe(true);
    });

    test('respects a custom calendarPollIntervalMs', async () => {
        let t = T0;
        const loadCalendarAgenda = jest.fn<CalendarAgendaSource['loadCalendarAgenda']>().mockResolvedValue(complete([makeEvent(t)]));
        const policy = createContextPolicy({
            now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda }, calendarPollIntervalMs: 5 * 60_000,
        });

        await policy.calendarDelta('u1', TZ);
        t += 5 * 60_000;
        await policy.calendarDelta('u1', TZ);

        expect(loadCalendarAgenda).toHaveBeenCalledTimes(2);
    });

    test('a local-day rollover forces a re-poll even well inside the poll interval', async () => {
        // Start one minute before local midnight in TZ, so crossing into the next day takes far
        // less elapsed time than the default 60-minute poll interval -- isolating the rollover
        // trigger from the elapsed-time trigger (both are near-simultaneously true near T0 itself).
        let t = dayWindow(T0, TZ).endMs - 60_000;
        const loadCalendarAgenda = jest.fn<CalendarAgendaSource['loadCalendarAgenda']>().mockImplementation((_userId, now) => Promise.resolve(complete([makeEvent(now.getTime())])));
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda } });

        await policy.calendarDelta('u1', TZ);
        t += 2 * 60_000; // crosses local midnight, well under calendarPollIntervalMs (1 hour)

        const result = await policy.calendarDelta('u1', TZ);

        expect(loadCalendarAgenda).toHaveBeenCalledTimes(2);
        expect(result.polled).toBe(true);
    });

    test('markCalendarSeen ignores a delta that the policy did not return', async () => {
        const t = T0;
        const loadCalendarAgenda = jest.fn<CalendarAgendaSource['loadCalendarAgenda']>().mockResolvedValue(complete([makeEvent(t)]));
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda } });

        policy.markCalendarSeen('u1', { agenda: [], events: [], added: [], removed: [], changed: [], isFirst: false, polled: false });

        const result = await policy.calendarDelta('u1', TZ);
        expect(result.isFirst).toBe(true);
    });

    test('markCalendarSeen commits the given agenda as the baseline, so a later unchanged poll reports no diff', async () => {
        let t = T0;
        const loadCalendarAgenda = jest.fn<CalendarAgendaSource['loadCalendarAgenda']>().mockResolvedValue(complete([makeEvent(t)]));
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda } });

        policy.markCalendarSeen('u1', await policy.calendarDelta('u1', TZ));
        t += HOUR_MS;

        const result = await policy.calendarDelta('u1', TZ);

        expect(result.isFirst).toBe(false);
        expect(result.added).toEqual([]);
        expect(result.removed).toEqual([]);
        expect(result.changed).toEqual([]);
    });

    test('an added event is reported after a poll picks it up and the prior agenda was marked', async () => {
        let t = T0;
        const loadCalendarAgenda = jest.fn<CalendarAgendaSource['loadCalendarAgenda']>()
            .mockResolvedValueOnce(complete([makeEvent(t, { uid: 'uid-1' })]))
            .mockResolvedValueOnce(complete([makeEvent(t, { uid: 'uid-1' }), makeEvent(t, { uid: 'uid-2', time: { kind: 'timed', start: new Date(dayWindow(t, TZ).startMs + 3 * HOUR_MS), end: new Date(dayWindow(t, TZ).startMs + 4 * HOUR_MS) } })]));
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda } });

        policy.markCalendarSeen('u1', await policy.calendarDelta('u1', TZ));
        t += HOUR_MS;

        const result = await policy.calendarDelta('u1', TZ);

        expect(result.added.map(entry => entry.uid)).toEqual(['uid-2']);
        expect(result.removed).toEqual([]);
        expect(result.changed).toEqual([]);
    });

    test('calendar poll cache and baseline are tracked independently per user', async () => {
        const t = T0;
        const loadCalendarAgenda = jest.fn<CalendarAgendaSource['loadCalendarAgenda']>().mockResolvedValue(complete([makeEvent(t)]));
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda } });

        policy.markCalendarSeen('u1', await policy.calendarDelta('u1', TZ));

        const result = await policy.calendarDelta('u2', TZ);

        expect(result.isFirst).toBe(true);
        expect(loadCalendarAgenda).toHaveBeenCalledTimes(2);
    });

    test('resetAll clears the calendar poll cache and baselines, so the next calendarDelta polls and reports isFirst again', async () => {
        let t = T0;
        const loadCalendarAgenda = jest.fn<CalendarAgendaSource['loadCalendarAgenda']>().mockResolvedValue(complete([makeEvent(t)]));
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda } });

        policy.markCalendarSeen('u1', await policy.calendarDelta('u1', TZ));
        policy.resetAll();
        t += 1000;

        const result = await policy.calendarDelta('u1', TZ);

        expect(loadCalendarAgenda).toHaveBeenCalledTimes(2);
        expect(result.polled).toBe(true);
        expect(result.isFirst).toBe(true);
    });
});

describe('createContextPolicy — incomplete calendar polls', () => {
    const MINUTE_MS = 60_000;
    const TOTAL_FAILURE: AgendaRead = { events: [], failed: [], unread: 'all' };
    const HOME_NOTE = '⚠️ Some calendars could not be read, so their events are missing from this list, not cancelled: Home (iCloud).';

    /** A policy whose successive polls return `reads`, on a clock that `poll` moves on by `afterMs` first. */
    function setup(reads: (AgendaRead | Promise<AgendaRead>)[], calendarPollIntervalMs?: number) {
        let t = T0;
        const loadCalendarAgenda = jest.fn<CalendarAgendaSource['loadCalendarAgenda']>();
        for(const read of reads) {
            loadCalendarAgenda.mockReturnValueOnce(Promise.resolve(read));
        }
        const policy = createContextPolicy({ now: () => t, contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda }, calendarPollIntervalMs });
        let last: CalendarDelta | undefined;
        return {
            policy,
            loadCalendarAgenda,
            poll: async (afterMs = 0) => {
                t += afterMs;
                last = await policy.calendarDelta('u1', TZ);
                return last;
            },
            /** Marks the most recent `poll` as shown. */
            mark: () => { policy.markCalendarSeen('u1', last!); },
        };
    }

    const uids = (entries: { uid: string }[]) => entries.map(entry => entry.uid);
    const work = makeEvent(T0, { uid: 'work' });
    const home = makeEvent(T0, { uid: 'home' });

    test('a complete poll carries no unread note', async () => {
        const { poll } = setup([complete([work])]);
        const result = await poll();
        expect(result.unread).toBeUndefined();
    });

    test('an incomplete poll reports what was read as added or changed, and nothing as removed', async () => {
        const moved = { ...work, summary: 'Renamed' };
        const { poll, mark } = setup([complete([work, home]), incomplete([moved, makeEvent(T0, { uid: 'new' })], 'Home')]);
        await poll();
        mark();

        const result = await poll(HOUR_MS);

        expect(uids(result.added)).toEqual(['new']);
        expect(uids(result.changed)).toEqual(['work']);
        expect(result.removed).toEqual([]);
        expect(result.unread).toEqual({ note: HOME_NOTE, isNew: true });
    });

    test('a total failure reports no removals and says that the calendars could not be read', async () => {
        const { poll, mark } = setup([complete([work]), TOTAL_FAILURE]);
        await poll();
        mark();

        const result = await poll(HOUR_MS);

        expect(result.removed).toEqual([]);
        expect(result.isFirst).toBe(false);
        expect(result.unread).toEqual({ note: '⚠️ The calendars could not be read, so their events are missing from this list, not cancelled.', isNew: true });
    });

    test('marking an incomplete poll keeps the unread entries, so only genuine removals show once every calendar is read again', async () => {
        const added = makeEvent(T0, { uid: 'new' });
        const { poll, mark } = setup([complete([work, home]), incomplete([added], 'Home'), complete([home, added]), complete([home, added])]);
        await poll();
        mark();
        await poll(HOUR_MS);
        mark();

        const repeated = await poll();
        expect(repeated.polled).toBe(false);
        expect(repeated.added).toEqual([]);
        expect(repeated.removed).toEqual([]);

        const recovered = await poll(5 * MINUTE_MS);
        expect(recovered.added).toEqual([]);
        expect(recovered.changed).toEqual([]);
        expect(uids(recovered.removed)).toEqual(['work']);
        expect(recovered.unread).toBeUndefined();

        mark();
        const later = await poll(HOUR_MS);
        expect(later.removed).toEqual([]);
    });

    test('a silent repeat of a note does not count as shown when an intervening mark recovered', async () => {
        const { policy, poll, mark } = setup([incomplete([], 'Home'), complete([home]), incomplete([], 'Home')]);
        await poll();
        mark();
        // Two turns poll concurrently after the interval, before either settles.
        const [recovered, failedAgain] = await Promise.all([poll(5 * MINUTE_MS), poll()]);
        expect(recovered.unread).toBeUndefined();
        expect(failedAgain.unread?.isNew).toBe(false);
        policy.markCalendarSeen('u1', recovered);
        policy.markCalendarSeen('u1', failedAgain);

        const next = await poll();
        expect(next.polled).toBe(false);
        expect(next.unread?.isNew).toBe(true);
        mark();
        const repeated = await poll();
        expect(repeated.unread?.isNew).toBe(false);
    });

    test('events of a calendar that was unread on the first poll are added once it is read', async () => {
        const { poll, mark } = setup([incomplete([work], 'Home'), complete([work, home])]);
        const first = await poll();
        expect(first.isFirst).toBe(true);
        mark();

        const result = await poll(5 * MINUTE_MS);

        expect(result.isFirst).toBe(false);
        expect(uids(result.added)).toEqual(['home']);
    });

    test('a first poll that read nothing leaves no baseline, so the next one is still the first', async () => {
        const { poll, mark } = setup([TOTAL_FAILURE, complete([work])]);
        await poll();
        mark();

        const result = await poll(5 * MINUTE_MS);

        expect(result.isFirst).toBe(true);
        expect(uids(result.agenda)).toEqual(['work']);
    });

    test('an incomplete poll is reused for five minutes, then polled again', async () => {
        const { poll, loadCalendarAgenda } = setup([incomplete([work], 'Home'), complete([work])]);
        await poll();
        const reused = await poll(DEFAULT_INCOMPLETE_CALENDAR_POLL_INTERVAL_MS - 1);
        const retried = await poll(1);

        expect(reused.polled).toBe(false);
        expect(retried.polled).toBe(true);
        expect(DEFAULT_INCOMPLETE_CALENDAR_POLL_INTERVAL_MS).toBe(5 * MINUTE_MS);
        expect(loadCalendarAgenda).toHaveBeenCalledTimes(2);
    });

    test('a shorter configured interval also applies to an incomplete poll', async () => {
        const { poll } = setup([incomplete([work], 'Home'), complete([work])], MINUTE_MS);
        await poll();
        const result = await poll(MINUTE_MS);
        expect(result.polled).toBe(true);
    });

    test('the note is new until it is marked, then again when other calendars fail, and after a recovery', async () => {
        const { poll, mark } = setup([
            incomplete([work], 'Home'), incomplete([work], 'Home'), incomplete([work], 'Home', 'Family'), complete([work]), incomplete([work], 'Home', 'Family'),
        ]);
        const isNew = async (afterMs: number) => {
            const { unread } = await poll(afterMs);
            return unread?.isNew;
        };

        expect(await isNew(0)).toBe(true);
        // Not marked (a withdrawn turn): still new.
        expect(await isNew(0)).toBe(true);
        mark();
        expect(await isNew(0)).toBe(false);
        expect(await isNew(5 * MINUTE_MS)).toBe(false);
        expect(await isNew(5 * MINUTE_MS)).toBe(true);
        mark();
        expect(await isNew(5 * MINUTE_MS)).toBeUndefined();
        mark();
        expect(await isNew(HOUR_MS)).toBe(true);
    });

    test('marking commits the delta it is given, even when a newer one was never marked', async () => {
        const { policy, poll } = setup([complete([work, home]), incomplete([work, makeEvent(T0, { uid: 'new' })], 'Home')]);
        const sent = await poll();
        await poll(HOUR_MS);

        policy.markCalendarSeen('u1', sent);

        const next = await poll();
        expect(uids(next.added)).toEqual(['new']);
        expect(next.unread?.isNew).toBe(true);
    });

    test('a late mark of an older delta does not undo a newer one, so a later removal is still reported', async () => {
        const { policy, poll, mark } = setup([complete([work]), complete([work, home]), complete([work])]);
        await poll();
        mark();
        const older = await poll(HOUR_MS - 1);
        const newer = await poll(1);
        expect(older.polled).toBe(false);
        expect(uids(newer.added)).toEqual(['home']);

        policy.markCalendarSeen('u1', newer);
        policy.markCalendarSeen('u1', older);

        const next = await poll(HOUR_MS);
        expect(uids(next.removed)).toEqual(['home']);
    });

    test('marking a turn that already knew about an outage does not announce it again', async () => {
        const { poll, mark } = setup([incomplete([work], 'Home')]);
        const initial = await poll();
        expect(initial.unread?.isNew).toBe(true);
        mark();
        const repeated = await poll();
        expect(repeated.unread?.isNew).toBe(false);
        mark();
        const afterMark = await poll();
        expect(afterMark.unread?.isNew).toBe(false);
    });

    test('a late mark of an older unread note does not undo a recovery, so a new outage is still reported', async () => {
        const { policy, poll, mark } = setup([incomplete([work], 'Home'), complete([work]), incomplete([work], 'Home')]);
        await poll();
        mark();
        const older = await poll(5 * MINUTE_MS - 1);
        const newer = await poll(1);
        expect(older.unread?.isNew).toBe(false);
        expect(newer.unread).toBeUndefined();

        policy.markCalendarSeen('u1', newer);
        policy.markCalendarSeen('u1', older);

        const next = await poll(HOUR_MS);
        expect(next.unread?.isNew).toBe(true);
    });

    test('two deltas that were both issued before either was marked are both committed in order', async () => {
        const { policy, poll } = setup([complete([work]), complete([work, home])]);
        const older = await poll();
        const newer = await poll(HOUR_MS);

        policy.markCalendarSeen('u1', older);
        policy.markCalendarSeen('u1', newer);

        const next = await poll();
        expect(next.isFirst).toBe(false);
        expect(next.added).toEqual([]);
    });

    test('one user\'s newer mark does not block another user\'s older one', async () => {
        const { policy, poll } = setup([complete([work]), complete([work])]);
        const older = await poll();
        const other = await policy.calendarDelta('u2', TZ);

        policy.markCalendarSeen('u2', other);
        policy.markCalendarSeen('u1', older);

        const next = await poll();
        expect(next.isFirst).toBe(false);
    });

    test('a delta from before resetAll is not marked after it', async () => {
        const { policy, poll } = setup([incomplete([work], 'Home'), incomplete([work], 'Home')]);
        const sent = await poll();
        policy.resetAll();

        policy.markCalendarSeen('u1', sent);

        const next = await poll();
        expect(next.isFirst).toBe(true);
        expect(next.unread?.isNew).toBe(true);
    });

    test('resetAll makes the note of a continuing outage new again', async () => {
        const { policy, poll, mark } = setup([incomplete([work], 'Home'), incomplete([work], 'Home')]);
        await poll();
        mark();
        policy.resetAll();
        const result = await poll();
        expect(result.unread?.isNew).toBe(true);
    });

    test('one user\'s mark does not make the note old for another user', async () => {
        const { policy, poll, mark } = setup([incomplete([work], 'Home'), incomplete([work], 'Home')]);
        await poll();
        mark();
        const other = await policy.calendarDelta('u2', TZ);
        expect(other.unread?.isNew).toBe(true);
    });

    describe('overlapping turns (#249, #251)', () => {
        const extra = makeEvent(T0, { uid: 'extra' });
        const summaries = (entries: { summary: string }[]) => entries.map(entry => entry.summary);

        /** Shows `reads[0]`, then lets two turns compare `reads[1]` and `reads[2]` with it before either settles. */
        async function overlap(...reads: [AgendaRead, AgendaRead, AgendaRead, ...AgendaRead[]]) {
            const context = setup(reads);
            await context.poll();
            context.mark();
            const first = await context.poll(HOUR_MS);
            const second = await context.poll(HOUR_MS);
            return { ...context, first, second };
        }

        test.each(['first', 'second'] as const)('an event that only the first turn saw is reported as removed later, when the %s turn settles first', async (settlesFirst) => {
            const { policy, poll, mark, first, second } = await overlap(complete([work]), complete([work, extra]), complete([work]));
            expect(uids(first.added)).toEqual(['extra']);
            expect(second.removed).toEqual([]);
            const settled = settlesFirst === 'first' ? [first, second] : [second, first];
            for(const delta of settled) {
                policy.markCalendarSeen('u1', delta);
            }

            const later = await poll();
            expect(later.polled).toBe(false);
            expect(uids(later.removed)).toEqual(['extra']);
            expect(later.added).toEqual([]);
            expect(later.changed).toEqual([]);
            mark();
            const next = await poll();
            expect(next.removed).toEqual([]);
        });

        test('a slow poll does not replace the cached result of one that started later, but its own turn gets it', async () => {
            const slowRead = Promise.withResolvers<AgendaRead>();
            const { poll, mark } = setup([complete([]), slowRead.promise, complete([work])]);
            await poll();
            mark();
            const slow = poll(HOUR_MS);
            const newer = await poll(1);
            expect(uids(newer.added)).toEqual(['work']);
            mark();
            slowRead.resolve(complete([home]));
            const late = await slow; // withdrawn: never marked
            expect(uids(late.agenda)).toEqual(['home']);

            const cached = await poll();
            expect(cached.polled).toBe(false);
            expect(uids(cached.agenda)).toEqual(['work']);
            expect(cached.removed).toEqual([]);
        });

        test('a finished poll is reused while a later one is still running, and then the later one is', async () => {
            const reads = [Promise.withResolvers<AgendaRead>(), Promise.withResolvers<AgendaRead>()];
            const { poll, loadCalendarAgenda } = setup(reads.map(({ promise }) => promise));
            const first = poll();
            const second = poll(1);
            reads[0].resolve(complete([work]));
            await first;
            const third = await poll(1);
            expect(third.polled).toBe(false);
            expect(uids(third.agenda)).toEqual(['work']);

            reads[1].resolve(complete([home]));
            await second;
            const fourth = await poll(1);
            const fifth = await poll(1);
            expect(uids(fourth.agenda)).toEqual(['home']);
            expect(uids(fifth.agenda)).toEqual(['home']);
            expect(loadCalendarAgenda).toHaveBeenCalledTimes(2);
        });

        test('a poll that is overtaken by a reset is not reused after it', async () => {
            const read = Promise.withResolvers<AgendaRead>();
            const { policy, poll } = setup([read.promise, complete([home])]);
            const early = poll();
            policy.resetAll();
            read.resolve(complete([work]));
            await early;

            const fresh = await poll();
            expect(uids(fresh.agenda)).toEqual(['home']);
        });

        test('an event that only the first of two first-ever turns listed is reported as removed later', async () => {
            const { policy, poll } = setup([complete([work, extra]), complete([work])]);
            const first = await poll();
            const second = await poll(HOUR_MS);
            expect(second.isFirst).toBe(true);
            policy.markCalendarSeen('u1', first);
            policy.markCalendarSeen('u1', second);

            const later = await poll();
            expect(uids(later.removed)).toEqual(['extra']);
        });

        test('a removal that only the first turn saw is followed by an addition', async () => {
            const { policy, poll, first, second } = await overlap(complete([work, extra]), complete([work]), complete([work, extra]));
            expect(uids(first.removed)).toEqual(['extra']);
            expect(second.added).toEqual([]);
            policy.markCalendarSeen('u1', first);
            policy.markCalendarSeen('u1', second);

            const later = await poll();
            expect(uids(later.added)).toEqual(['extra']);
        });

        test('a change that only the first turn saw is reported when it is undone', async () => {
            const { policy, poll, first, second } = await overlap(complete([work]), complete([{ ...work, summary: 'Moved' }]), complete([work]));
            expect(summaries(first.changed)).toEqual(['Moved']);
            expect(second.changed).toEqual([]);
            policy.markCalendarSeen('u1', first);
            policy.markCalendarSeen('u1', second);

            const later = await poll();
            expect(summaries(later.changed)).toEqual(['Standup']);
        });

        test('two turns that show the same changes leave nothing to report', async () => {
            const after = complete([{ ...work, summary: 'Moved' }, extra]);
            const { policy, poll, first, second } = await overlap(complete([work, home]), after, after);
            expect(second.added).toEqual(first.added);
            policy.markCalendarSeen('u1', first);
            policy.markCalendarSeen('u1', second);

            const later = await poll();
            expect(later.added).toEqual([]);
            expect(later.changed).toEqual([]);
            expect(later.removed).toEqual([]);
        });

        test('a poll from before midnight that completes after a newer turn settled does not repeat an addition', async () => {
            const DAY_MS = 24 * HOUR_MS;
            const today = makeEvent(T0 + DAY_MS, { uid: 'today' });
            const slow = Promise.withResolvers<AgendaRead>();
            const { policy, poll, mark } = setup([complete([work]), slow.promise, complete([today]), complete([today])]);
            await poll();
            mark();
            const slowPoll = poll(HOUR_MS);
            const newer = await poll(DAY_MS);
            expect(uids(newer.added)).toEqual(['today']);
            mark();
            slow.resolve(complete([work, extra]));
            const late = await slowPoll;
            // The newer mark forgot the past day's entries, so the late poll cannot know that 'work' was shown.
            expect(uids(late.added)).toEqual(['extra', 'work']);

            // The late poll's turn is withdrawn.
            const afterWithdrawal = await poll();
            expect(afterWithdrawal.added).toEqual([]);

            // A late poll's turn that is shown does not bring the day before back either.
            policy.markCalendarSeen('u1', late);
            const afterShown = await poll();
            expect(afterShown.added).toEqual([]);
            expect(afterShown.removed).toEqual([]);
        });

        test('an unread calendar is mentioned again when a note about another one was shown since', async () => {
            const { policy, poll, first, second } = await overlap(incomplete([work], 'Home'), incomplete([work], 'Office'), incomplete([work, extra], 'Home'), incomplete([work, extra], 'Office'), incomplete([work, extra], 'Office'));
            expect(first.unread?.isNew).toBe(true);
            expect(second.unread).toEqual({ note: HOME_NOTE, isNew: false });
            policy.markCalendarSeen('u1', first);
            policy.markCalendarSeen('u1', second);

            const later = await poll(5 * MINUTE_MS);
            expect(later.unread?.note).toContain('Office');
            expect(later.unread?.isNew).toBe(true);
        });

        test('a poll is not reused for a display zone with the same day bounds but another date', async () => {
            // Like Pacific/Honolulu and Pacific/Kiritimati: the day has the same start and end, but not the same date.
            const [west, east] = ['UTC-10', 'UTC+14'];
            expect(dayWindow(T0, west)).toEqual(dayWindow(T0, east));
            const date = (zone: string) => DateTime.fromMillis(T0, { zone }).toFormat('yyyy-MM-dd') as LocalDate;
            const holiday = makeEvent(T0, { uid: 'holiday', time: { kind: 'all_day', start: date(west), endExclusive: date(east) } });
            const { policy, loadCalendarAgenda } = setup([complete([holiday]), complete([holiday])]);
            const inWest = await policy.calendarDelta('u1', west);
            expect(uids(inWest.agenda)).toEqual(['holiday']);
            policy.markCalendarSeen('u1', inWest);

            const inEast = await policy.calendarDelta('u1', east);
            expect(inEast.polled).toBe(true);
            expect(inEast.agenda).toEqual([]);
            expect(inEast.added).toEqual([]);
            policy.markCalendarSeen('u1', inEast);
            const repeated = await policy.calendarDelta('u1', east);
            expect(repeated.polled).toBe(false);
            expect(repeated.added).toEqual([]);
            expect(loadCalendarAgenda).toHaveBeenCalledTimes(2);
        });
    });

    describe('with events that could not be parsed', () => {
        const NOTE = "⚠️ 1 event couldn't be parsed and may be missing from this list, not cancelled.";

        /** A read of every calendar in which the events with these uids could not be parsed. */
        const unparsed = (events: CalendarEvent[], ...failedUids: string[]): AgendaRead => ({ ...complete(events), failed: failedUids.map(uid => ({ uid, reason: 'bad time' })) });

        test('a poll that parsed every event carries no unparsed note', async () => {
            const { poll } = setup([complete([work])]);
            const result = await poll();
            expect(result.unparsed).toBeUndefined();
        });

        test('a warning that was already shown stays quiet on every later turn, not only on the next one', async () => {
            const { poll, mark } = setup([unparsed([], 'work')]);
            const isNew = async () => {
                const { unparsed: result } = await poll();
                mark();
                return result?.isNew;
            };

            expect(await isNew()).toBe(true);
            expect(await isNew()).toBe(false);
            expect(await isNew()).toBe(false);
        });

        test('an event that stops parsing is mentioned, not removed, while a genuine removal in the same poll is reported', async () => {
            const { poll, mark } = setup([complete([work, home]), unparsed([], 'work')]);
            await poll();
            mark();

            const result = await poll(HOUR_MS);

            expect(uids(result.removed)).toEqual(['home']);
            expect(result.unparsed).toEqual({ note: NOTE, isNew: true, keys: ['work|'] });
            expect(result.unread).toBeUndefined();
        });

        test('an object that could not be parsed at all exempts the events that were read from it, and no others', async () => {
            const fromObject = (event: CalendarEvent, objectId: string) => ({ ...event, objectId });
            const { poll, mark } = setup([complete([fromObject(work, 'object-1'), fromObject(home, 'object-2')]), unparsed([], 'object-1')]);
            await poll();
            mark();

            const result = await poll(HOUR_MS);

            expect(uids(result.removed)).toEqual(['home']);
        });

        test('a failing occurrence is not taken for the earlier version of another one that moved', async () => {
            const at = (hour: number) => {
                const start = new Date(T0 + hour * HOUR_MS);
                return makeEvent(T0, { uid: 'series', recurrenceId: `${hour}`, time: { kind: 'timed', start, end: start } });
            };
            const { poll, mark } = setup([complete([at(0), at(2)]), { ...complete([at(3)]), failed: [{ uid: 'series', recurrenceId: '0', reason: 'bad time' }] }]);
            await poll();
            mark();

            const result = await poll(HOUR_MS);
            expect(result.changed.map(({ recurrenceId }) => recurrenceId)).toEqual(['3']);
            expect(result.added).toEqual([]);
            expect(result.removed).toEqual([]);
        });

        test('a failing occurrence exempts itself, not the other occurrences or another series', async () => {
            const occurrence = (uid: string, recurrenceId: string) => makeEvent(T0, { uid, recurrenceId });
            const failA: AgendaRead = { ...complete([]), failed: [{ uid: 'series', recurrenceId: 'a', reason: 'bad time' }] };
            const failB: AgendaRead = { ...complete([]), failed: [{ uid: 'series', recurrenceId: 'b', reason: 'bad time' }] };
            const { poll, mark } = setup([complete([occurrence('series', 'a'), occurrence('series', 'b'), occurrence('other', 'a')]), failA, failB]);
            await poll();
            mark();

            const result = await poll(HOUR_MS);
            expect(result.removed.map(({ uid, recurrenceId }) => `${uid} ${recurrenceId}`)).toEqual(['other a', 'series b']);
            mark();

            const other = await poll(HOUR_MS);
            expect(other.removed.map(({ uid, recurrenceId }) => `${uid} ${recurrenceId}`)).toEqual(['series a']);
            expect(other.unparsed?.isNew).toBe(true);
        });

        test('an event that parses again unchanged is not reported at all', async () => {
            const { poll, mark } = setup([complete([work, home]), unparsed([home], 'work'), complete([work, home])]);
            await poll();
            mark();
            await poll(HOUR_MS);
            mark();

            const result = await poll(HOUR_MS);

            expect(result.polled).toBe(true);
            expect(result.added).toEqual([]);
            expect(result.changed).toEqual([]);
            expect(result.removed).toEqual([]);
            expect(result.unparsed).toBeUndefined();
        });

        test('an event that is deleted after it stopped parsing is reported as removed, and an earlier removal is not repeated', async () => {
            const { poll, mark } = setup([complete([work, home]), unparsed([], 'work'), complete([])]);
            await poll();
            mark();
            await poll(HOUR_MS);
            mark();

            const result = await poll(HOUR_MS);

            expect(uids(result.removed)).toEqual(['work']);
        });

        test('an event that never parsed is added once it does', async () => {
            const { poll, mark } = setup([unparsed([], 'work'), complete([work])]);
            const first = await poll();
            expect(first.isFirst).toBe(true);
            mark();

            const result = await poll(HOUR_MS);

            expect(result.isFirst).toBe(false);
            expect(uids(result.added)).toEqual(['work']);
        });

        test('the occurrences of a series that still parse replace their kept versions', async () => {
            const occurrence = (recurrenceId: string, summary: string) => makeEvent(T0, { uid: 'series', recurrenceId, summary });
            const { poll, mark } = setup([
                complete([occurrence('a', 'A'), occurrence('b', 'B')]), unparsed([occurrence('a', 'A2')], 'series'), complete([occurrence('a', 'A2'), occurrence('b', 'B')]),
            ]);
            await poll();
            mark();
            const failing = await poll(HOUR_MS);
            expect(failing.changed.map(entry => entry.summary)).toEqual(['A2']);
            expect(failing.removed).toEqual([]);
            mark();

            const result = await poll(HOUR_MS);

            expect(result.added).toEqual([]);
            expect(result.changed).toEqual([]);
            expect(result.removed).toEqual([]);
        });

        test('the note is new until it is marked, then only when another event stops parsing', async () => {
            const { policy, poll, mark } = setup([
                unparsed([], 'a'), unparsed([], 'a'), unparsed([], 'a', 'b'), unparsed([], 'b'), unparsed([], 'a'), complete([]), unparsed([], 'a'), unparsed([], 'a'),
            ]);
            const isNew = async (afterMs: number) => {
                const { unparsed: result } = await poll(afterMs);
                return result?.isNew;
            };

            expect(await isNew(0)).toBe(true);
            // Not marked (a withdrawn turn): still new.
            expect(await isNew(0)).toBe(true);
            mark();
            expect(await isNew(0)).toBe(false);
            expect(await isNew(HOUR_MS)).toBe(false);
            expect(await isNew(HOUR_MS)).toBe(true);
            mark();
            expect(await isNew(HOUR_MS)).toBe(false);
            mark();
            // The count is the same as in the last note, but the event is another one.
            expect(await isNew(HOUR_MS)).toBe(true);
            mark();
            expect(await isNew(HOUR_MS)).toBeUndefined();
            mark();
            expect(await isNew(HOUR_MS)).toBe(true);
            mark();
            policy.resetAll();
            expect(await isNew(0)).toBe(true);
        });

        test('a silent repeat of a note does not count as shown when an intervening mark showed the event parsed', async () => {
            const { policy, poll, mark } = setup([unparsed([], 'work'), complete([work]), unparsed([], 'work')]);
            await poll();
            mark();
            // Two turns poll concurrently after the interval, before either settles.
            const [parsed, failedAgain] = await Promise.all([poll(HOUR_MS), poll()]);
            expect(uids(parsed.added)).toEqual(['work']);
            expect(failedAgain.unparsed?.isNew).toBe(false);
            policy.markCalendarSeen('u1', parsed);
            policy.markCalendarSeen('u1', failedAgain);

            const next = await poll();
            expect(next.polled).toBe(false);
            expect(next.unparsed?.isNew).toBe(true);
            mark();
            const repeated = await poll();
            expect(repeated.unparsed?.isNew).toBe(false);
        });

        test('one user\'s mark does not make the note old for another user', async () => {
            const { policy, poll, mark } = setup([unparsed([], 'a'), unparsed([], 'a')]);
            await poll();
            mark();
            const other = await policy.calendarDelta('u2', TZ);
            expect(other.unparsed?.isNew).toBe(true);
        });

        test('a failing event does not shorten the poll interval', async () => {
            const { poll, loadCalendarAgenda } = setup([unparsed([work], 'home'), complete([work])]);
            await poll();
            const reused = await poll(HOUR_MS - 1);

            expect(reused.polled).toBe(false);
            expect(reused.unparsed?.note).toBe(NOTE);
            expect(loadCalendarAgenda).toHaveBeenCalledTimes(1);
        });

        test('a poll can miss both a calendar and an event', async () => {
            const { poll, mark } = setup([complete([work, home]), { ...unparsed([], 'work'), unread: incomplete([], 'Home').unread }, complete([])]);
            await poll();
            mark();

            const result = await poll(HOUR_MS);
            expect(result.removed).toEqual([]);
            expect(result.unread?.note).toBe(HOME_NOTE);
            expect(result.unparsed?.note).toBe(NOTE);
            mark();

            const recovered = await poll(HOUR_MS);
            expect(uids(recovered.removed)).toEqual(['home', 'work']);
        });
    });

    describe('across local days', () => {
        const DAY_MS = 24 * HOUR_MS;
        /** An event on the local day `day` days after T0's, from `startHour` for `hours` hours. */
        const onDay = (uid: string, day: number, startHour = 9, hours = 1, overrides: Partial<CalendarEvent> = {}): CalendarEvent => {
            const start = dayWindow(T0 + day * DAY_MS, TZ).startMs + startHour * HOUR_MS;
            return makeEvent(T0, { uid, time: { kind: 'timed', start: new Date(start), end: new Date(start + hours * HOUR_MS) }, ...overrides });
        };
        const failing = (events: CalendarEvent[], ...failedUids: string[]): AgendaRead => ({ ...complete(events), failed: failedUids.map(uid => ({ uid, reason: 'bad rule' })) });

        test('yesterday\'s events are not removed, an overnight event is not reported, and the new day\'s events are added', async () => {
            const events = [onDay('past', 0), onDay('overnight', 0, 23, 8), onDay('today', 1)];
            const { poll, mark } = setup([complete(events), complete(events), complete([onDay('today', 1)])]);
            await poll();
            mark();

            const result = await poll(DAY_MS);
            expect(result.isFirst).toBe(false);
            expect(uids(result.added)).toEqual(['today']);
            expect(result.changed).toEqual([]);
            expect(result.removed).toEqual([]);
            mark();

            // The overnight event still belongs to the new day, so deleting it is a genuine removal.
            const later = await poll(HOUR_MS);
            expect(uids(later.removed)).toEqual(['overnight']);
        });

        test('the display zone decides which day an all-day event belongs to', async () => {
            const allDay = (uid: string, day: number) => {
                const { startMs } = dayWindow(T0 + day * DAY_MS, TZ);
                const date = (ms: number) => new Date(ms).toISOString().slice(0, 10) as LocalDate;
                return makeEvent(T0, { uid, time: { kind: 'all_day', start: date(startMs), endExclusive: date(startMs + DAY_MS) } });
            };
            const { poll, mark } = setup([complete([allDay('past', 0)]), complete([allDay('today', 1)])]);
            await poll();
            mark();

            const result = await poll(DAY_MS);
            expect(result.removed).toEqual([]);
            expect(uids(result.added)).toEqual(['today']);
        });

        test('an incomplete poll on a new day keeps no entry of the day before', async () => {
            const { poll, mark } = setup([complete([onDay('past', 0), onDay('overnight', 0, 23, 8)]), incomplete([onDay('today', 1)], 'Home'), complete([onDay('today', 1)])]);
            await poll();
            mark();
            await poll(DAY_MS);
            mark();

            const recovered = await poll(5 * MINUTE_MS);
            expect(uids(recovered.removed)).toEqual(['overnight']);
        });

        test('occurrences of a series that stops parsing are not reported as removed when it recovers two days later', async () => {
            const occurrence = (day: number, startHour = 9, hours = 1) => onDay('series', day, startHour, hours, { recurrenceId: `${day}-${startHour}` });
            const { poll, mark } = setup([
                complete([occurrence(0), occurrence(0, 23, 8)]), failing([], 'series'), failing([], 'series'), complete([occurrence(2)]),
            ]);
            await poll();
            mark();
            const second = await poll(DAY_MS);
            expect(second.removed).toEqual([]);
            mark();
            const third = await poll(DAY_MS);
            expect(third.removed).toEqual([]);
            mark();

            const recovered = await poll(HOUR_MS);
            expect(recovered.removed).toEqual([]);
            expect(recovered.added.map(entry => entry.recurrenceId)).toEqual(['2-9']);
        });

        test('an overnight occurrence that fails across midnight is not added when it parses again that day', async () => {
            const overnight = onDay('series', 0, 23, 8);
            const { poll, mark } = setup([complete([overnight]), failing([], 'series'), complete([overnight])]);
            await poll();
            mark();
            await poll(DAY_MS);
            mark();

            const recovered = await poll(HOUR_MS);
            expect(recovered.added).toEqual([]);
            expect(recovered.changed).toEqual([]);
            expect(recovered.removed).toEqual([]);
        });

        describe('with an event that repeats every night across midnight (#250)', () => {
            /** The occurrence that starts on the local day `day` days after T0's. */
            const night = (day: number, startHour = 23) => onDay('sleep', day, startHour, 8, { recurrenceId: `${day}@${startHour}` });

            test('tonight\'s unchanged occurrence is new on a new day, and nothing is changed', async () => {
                const { poll, mark } = setup([complete([night(-1), night(0), night(1)]), complete([night(0), night(1), night(2)])]);
                await poll();
                mark();

                const result = await poll(DAY_MS);
                expect(result.added).toEqual([expect.objectContaining({ recurrenceId: '1@23' })]);
                expect(result.changed).toEqual([]);
                expect(result.removed).toEqual([]);
                mark();

                const later = await poll();
                expect(later.added).toEqual([]);
                expect(later.changed).toEqual([]);
                expect(later.removed).toEqual([]);
            });

            test('moving the series is a change, on the same day and on a new one', async () => {
                const { poll, mark } = setup([complete([night(-1), night(0)]), complete([night(-1, 22), night(0, 22)]), complete([night(0, 21), night(1, 21)]), complete([night(0, 21), night(1, 21)])]);
                await poll();
                mark();

                const sameDay = await poll(HOUR_MS);
                expect(sameDay.changed.map(entry => entry.recurrenceId)).toEqual(['-1@22', '0@22']);
                expect(sameDay.added).toEqual([]);
                expect(sameDay.removed).toEqual([]);
                mark();

                const newDay = await poll(DAY_MS);
                expect(newDay.changed.map(entry => entry.recurrenceId)).toEqual(['0@21']);
                expect(newDay.added.map(entry => entry.recurrenceId)).toEqual(['1@21']);
                expect(newDay.removed).toEqual([]);
                mark();

                const later = await poll(HOUR_MS);
                expect(later.polled).toBe(true);
                expect(later.changed).toEqual([]);
                expect(later.removed).toEqual([]);
            });

            test('a move that an incomplete poll reported leaves no old occurrence behind', async () => {
                const { poll, mark } = setup([complete([night(0)]), incomplete([night(0, 22)], 'Home'), complete([night(0, 22)])]);
                await poll();
                mark();
                const moved = await poll(HOUR_MS);
                expect(moved.changed.map(entry => entry.recurrenceId)).toEqual(['0@22']);
                mark();

                const recovered = await poll(HOUR_MS);
                expect(recovered.removed).toEqual([]);
                expect(recovered.changed).toEqual([]);
            });

            test('cancelling only tonight\'s occurrence is a removal', async () => {
                const { poll, mark } = setup([complete([night(-1), night(0)]), complete([night(-1)])]);
                await poll();
                mark();

                const result = await poll(HOUR_MS);
                expect(result.removed.map(entry => entry.recurrenceId)).toEqual(['0@23']);
                expect(result.changed).toEqual([]);
            });
        });

        test('an older turn that settles after midnight does not bring the day before back', async () => {
            const { policy, poll } = setup([complete([onDay('past', 0)]), complete([onDay('today', 1)])]);
            const older = await poll();
            const newer = await poll(DAY_MS);
            policy.markCalendarSeen('u1', older);

            const unmarked = await poll();
            expect(unmarked.isFirst).toBe(false);
            expect(unmarked.removed).toEqual([]);
            expect(uids(unmarked.added)).toEqual(['today']);

            policy.markCalendarSeen('u1', newer);
            policy.markCalendarSeen('u1', older);
            const next = await poll();
            expect(next.added).toEqual([]);
            expect(next.removed).toEqual([]);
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
