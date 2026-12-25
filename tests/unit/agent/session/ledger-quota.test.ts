/**
 * Quota folding in the pure ledger reducer.
 * Fake timers pin `Date.now()` to SENTINEL, far from every event's explicit `at`, so any output
 * Date that happens to equal SENTINEL proves the reducer read the clock instead of the event.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import type { SDKMessage, SDKRateLimitInfo } from '@anthropic-ai/claude-agent-sdk';
import { type Ledger, initialLedger, reduceLedger } from '@/agent/session/ledger';

const SENTINEL = new Date('2099-01-01T00:00:00Z');
const T1 = new Date('2026-09-04T12:00:00Z');
const T2 = new Date('2026-09-04T12:00:01Z');

/** Probe P4's verbatim five-hour reset (unix seconds) and its Date equivalent. */
const FIVE_HOUR_RESET_SECONDS = 1_788_993_000;
const FIVE_HOUR_RESET = new Date(FIVE_HOUR_RESET_SECONDS * 1000);
const SEVEN_DAY_RESET_SECONDS = 1_789_466_400;
const SEVEN_DAY_RESET = new Date(SEVEN_DAY_RESET_SECONDS * 1000);

beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(SENTINEL);
});

afterEach(() => {
    jest.useRealTimers();
});

/**
 * The `rate_limit_event` frame exactly as probe P4 recorded it: `unifiedWindows` is emitted on
 * every frame but is undeclared in `sdk.d.ts`, so it is widened to `unknown` here rather than
 * pretending the SDK types it.
 */
type RateLimitInfoWithWindows = SDKRateLimitInfo & { unifiedWindows?: unknown };

function rateLimitEvent(info: Partial<RateLimitInfoWithWindows>): SDKMessage {
    return {
        type:            'rate_limit_event',
        rate_limit_info: { status: 'allowed_warning', ...info },
        uuid:            '222a99c1-0000-4000-8000-000000000000',
        session_id:      '9301c9ba-0000-4000-8000-000000000000',
    };
}

function fold(ledger: Ledger, frame: SDKMessage, at = T1): Ledger {
    return reduceLedger(ledger, { type: 'sdk_frame', frame, at }).ledger;
}

/** Folds one frame that carries these `unifiedWindows` and nothing else. */
function foldWindows(ledger: Ledger, unifiedWindows: Record<string, unknown>, at = T1): Ledger {
    return fold(ledger, rateLimitEvent({ unifiedWindows }), at);
}

describe('reduceLedger rate_limit_event: one window', () => {
    function sevenDay(utilization: unknown, resetsAt?: unknown): unknown {
        return foldWindows(initialLedger('conversation'), { seven_day: { utilization, resetsAt } }).quota?.sevenDay;
    }

    it('scales the SDK 0-1 utilization fraction to 0-100 percent and reads resetsAt as unix seconds', () => {
        expect(sevenDay(0.53, SEVEN_DAY_RESET_SECONDS)).toStrictEqual({ utilization: 53, resetsAt: SEVEN_DAY_RESET, observedAt: T1 });
    });

    it('keeps the fractional part of a scaled utilization instead of rounding it to a whole percent', () => {
        expect(sevenDay(0.425)).toStrictEqual({ utilization: 42.5, observedAt: T1 });
        expect(sevenDay(0.075)).toStrictEqual({ utilization: 7.5, observedAt: T1 });
    });

    it.each([undefined, 'soon', SEVEN_DAY_RESET.toISOString(), Number.NaN, Number.POSITIVE_INFINITY, true])('omits a resetsAt of %p, which is not a finite number', (resetsAt) => {
        expect(sevenDay(0.02, resetsAt)).toStrictEqual({ utilization: 2, observedAt: T1 });
    });

    it('accepts both ends of the 0-1 fraction', () => {
        expect(sevenDay(0)).toStrictEqual({ utilization: 0, observedAt: T1 });
        expect(sevenDay(1)).toStrictEqual({ utilization: 100, observedAt: T1 });
    });

    // A percent-shaped 87 must not be filed as a real 87%, still less as a 100% that pauses perch.
    it.each([87, 1.5, -0.25, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])('rejects a utilization of %p, outside 0-1, rather than clamping it', (utilization) => {
        expect(sevenDay(utilization)).toBeUndefined();
    });

    it.each([undefined, '0.53', Number.NaN])('rejects a utilization of %p, which is absent, non-numeric or not a number', (utilization) => {
        expect(sevenDay(utilization, SEVEN_DAY_RESET_SECONDS)).toBeUndefined();
    });
});

describe('reduceLedger rate_limit_event: one frame', () => {
    it('folds both unifiedWindows into quota with the event stamp', () => {
        const frame = rateLimitEvent({
            rateLimitType:  'seven_day',
            utilization:    0.53,
            resetsAt:       SEVEN_DAY_RESET_SECONDS,
            unifiedWindows: {
                five_hour: { utilization: 0.02, resetsAt: FIVE_HOUR_RESET_SECONDS },
                seven_day: { utilization: 0.53, resetsAt: SEVEN_DAY_RESET_SECONDS },
            },
        });

        expect(fold(initialLedger('conversation'), frame).quota).toEqual({
            fiveHour: { utilization: 2, resetsAt: FIVE_HOUR_RESET, observedAt: T1 },
            sevenDay: { utilization: 53, resetsAt: SEVEN_DAY_RESET, observedAt: T1 },
        });
    });

    it('lets the top-level rateLimitType window win over the same window in unifiedWindows', () => {
        const frame = rateLimitEvent({
            rateLimitType:  'five_hour',
            utilization:    0.9,
            resetsAt:       FIVE_HOUR_RESET_SECONDS,
            unifiedWindows: {
                five_hour: { utilization: 0.02, resetsAt: FIVE_HOUR_RESET_SECONDS },
                seven_day: { utilization: 0.53, resetsAt: SEVEN_DAY_RESET_SECONDS },
            },
        });

        expect(fold(initialLedger('conversation'), frame).quota).toEqual({
            fiveHour: { utilization: 90, resetsAt: FIVE_HOUR_RESET, observedAt: T1 },
            sevenDay: { utilization: 53, resetsAt: SEVEN_DAY_RESET, observedAt: T1 },
        });
    });

    it('folds the top-level window alone when the frame carries no unifiedWindows', () => {
        const frame = rateLimitEvent({ rateLimitType: 'seven_day', utilization: 0.53, resetsAt: SEVEN_DAY_RESET_SECONDS });

        expect(fold(initialLedger('conversation'), frame).quota).toEqual({
            sevenDay: { utilization: 53, resetsAt: SEVEN_DAY_RESET, observedAt: T1 },
        });
    });

    it.each(['overage', 'seven_day_opus', 'seven_days', 'custom_seven_day'])('returns the ledger by reference when the frame names only the untracked window %s', (type) => {
        const before = initialLedger('conversation');

        expect(foldWindows(before, { [type]: { utilization: 0.3 } })).toBe(before);
    });

    it('returns the ledger by reference when the top-level type is one this ledger does not track', () => {
        const before = initialLedger('conversation');

        expect(fold(before, rateLimitEvent({ rateLimitType: 'overage', utilization: 0.3 }))).toBe(before);
    });

    it('returns the ledger by reference when unifiedWindows is not an object and no top-level type is named', () => {
        const before = initialLedger('conversation');

        expect(fold(before, rateLimitEvent({ unifiedWindows: 'nope' }))).toBe(before);
        expect(fold(before, rateLimitEvent({ unifiedWindows: null }))).toBe(before);
        expect(fold(before, rateLimitEvent({ utilization: 0.5 }))).toBe(before);
    });

    it('skips a unifiedWindows entry whose utilization is unusable', () => {
        const after = foldWindows(initialLedger('conversation'), { five_hour: { resetsAt: FIVE_HOUR_RESET_SECONDS }, seven_day: { utilization: 0.53 } });

        expect(after.quota?.fiveHour).toBeUndefined();
        expect(after.quota?.sevenDay).toEqual({ utilization: 53, observedAt: T1 });
    });

    it('skips the top-level window when its rateLimitType is named but its utilization is unusable', () => {
        const frame = rateLimitEvent({ rateLimitType: 'five_hour', unifiedWindows: { seven_day: { utilization: 0.53 } } });
        const after = fold(initialLedger('conversation'), frame);

        expect(after.quota?.fiveHour).toBeUndefined();
        expect(after.quota?.sevenDay).toEqual({ utilization: 53, observedAt: T1 });
    });

    it('shares every untouched sub-object with the previous ledger', () => {
        const before = initialLedger('conversation');
        const after = foldWindows(before, { five_hour: { utilization: 0.02 } });

        expect(after).not.toBe(before);
        expect(after.tasks).toBe(before.tasks);
        expect(after.context).toBe(before.context);
        expect(after.cost).toBe(before.cost);
    });
});

/**
 * A quota reading that moved nothing must not allocate a new ledger: every subscriber
 * (`quota-notes`, the presence renderer) is woken by a changed reference.
 */
describe('reduceLedger rate_limit_event: across frames', () => {
    const FIVE_HOUR = { utilization: 0.5, resetsAt: FIVE_HOUR_RESET_SECONDS };

    it('keeps a window an earlier event set when a later event does not carry it, by the SAME observation object', () => {
        const first = foldWindows(initialLedger('conversation'), { five_hour: { utilization: 0.02 } });
        const second = foldWindows(first, { seven_day: { utilization: 0.53 } }, T2);

        expect(second.quota).toEqual({
            fiveHour: { utilization: 2, observedAt: T1 },
            sevenDay: { utilization: 53, observedAt: T2 },
        });
        expect(second.quota?.fiveHour).toBe(first.quota?.fiveHour);
    });

    it('returns the ledger by reference when a frame repeats the current reading exactly', () => {
        const first = foldWindows(initialLedger('perch'), { five_hour: FIVE_HOUR, seven_day: { utilization: 0.25 } });

        const second = foldWindows(first, { five_hour: { ...FIVE_HOUR }, seven_day: { utilization: 0.25 } }, T2);

        expect(second).toBe(first);
        expect(second.quota?.fiveHour?.observedAt).toEqual(T1);
    });

    it('refreshes only the seven-day window when only its utilization moves', () => {
        const first = foldWindows(initialLedger('perch'), { five_hour: FIVE_HOUR, seven_day: { utilization: 0.25 } });

        const second = foldWindows(first, { five_hour: FIVE_HOUR, seven_day: { utilization: 0.5 } }, T2);

        expect(second.quota?.sevenDay).toEqual({ utilization: 50, observedAt: T2 });
        expect(second.quota?.fiveHour).toBe(first.quota?.fiveHour);
    });

    it('refreshes only the five-hour window when only its utilization moves', () => {
        const first = foldWindows(initialLedger('perch'), { five_hour: FIVE_HOUR, seven_day: { utilization: 0.25 } });

        const second = foldWindows(first, { five_hour: { ...FIVE_HOUR, utilization: 0.75 }, seven_day: { utilization: 0.25 } }, T2);

        expect(second.quota?.fiveHour).toEqual({ utilization: 75, resetsAt: FIVE_HOUR_RESET, observedAt: T2 });
        expect(second.quota?.sevenDay).toBe(first.quota?.sevenDay);
    });

    it('refreshes when only resetsAt moves — the window rolled over at the same utilization', () => {
        const first = foldWindows(initialLedger('perch'), { five_hour: FIVE_HOUR });

        const second = foldWindows(first, { five_hour: { utilization: 0.5, resetsAt: SEVEN_DAY_RESET_SECONDS } }, T2);

        expect(second.quota?.fiveHour).toEqual({ utilization: 50, resetsAt: SEVEN_DAY_RESET, observedAt: T2 });
    });

    it('refreshes when a window loses its resetsAt while the utilization stands', () => {
        const first = foldWindows(initialLedger('perch'), { five_hour: FIVE_HOUR });

        const second = foldWindows(first, { five_hour: { utilization: 0.5 } }, T2);

        expect(second.quota?.fiveHour).toStrictEqual({ utilization: 50, observedAt: T2 });
    });
});
