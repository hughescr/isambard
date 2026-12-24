import { describe, test, expect, beforeEach, afterEach, jest } from 'bun:test';
import { getSlotForHour } from '@/agent/perch/schedule';
import { createPerchScheduler, nextTriggerAfter, type PerchScheduler } from '@/agent/perch/scheduler';
import type { PerchConfig } from '@/agent/perch/types';

const HOUR_MS = 3_600_000;
const ZONE = 'America/Los_Angeles';

/** `nextTriggerAfter` on ISO strings. */
function nextTrigger(after: string): string {
    return new Date(nextTriggerAfter(Date.parse(after))).toISOString();
}

/** The first `count` trigger times after `after`, each calculated from the one before it. */
function triggersAfter(after: string, count: number): number[] {
    const times: number[] = [];
    let last = Date.parse(after);
    for(let i = 0; i < count; i += 1) {
        last = nextTriggerAfter(last);
        times.push(last);
    }
    return times;
}

describe('nextTriggerAfter', () => {
    // Fixed values: the minute must be the same in every process and in every Bun version.
    test('calculates the minute from the hour', () => {
        expect(nextTrigger('2026-12-01T18:00:00.000Z')).toBe('2026-12-01T18:22:00.000Z');
        expect(nextTrigger('2026-12-01T19:00:00.000Z')).toBe('2026-12-01T19:29:00.000Z');
        expect(nextTrigger('2026-12-01T20:00:00.000Z')).toBe('2026-12-01T20:59:00.000Z');
    });

    test('is strictly later than the given time, so a trigger is never followed by itself', () => {
        expect(nextTrigger('2026-12-01T18:21:59.999Z')).toBe('2026-12-01T18:22:00.000Z');
        expect(nextTrigger('2026-12-01T18:22:00.000Z')).toBe('2026-12-01T19:29:00.000Z');
    });

    test('handles an hour whose minute is 0', () => {
        expect(triggersAfter('2026-12-03T01:59:00.000Z', 1)).toEqual([Date.parse('2026-12-03T02:00:00.000Z')]);
        expect(new Date(nextTriggerAfter(Date.parse('2026-12-03T02:00:00.000Z'))).getUTCHours()).toBe(3);
    });

    // The time zone data of the test preload has no summer time, so each row states the clock change.
    test.each([
        ['a day without a clock change', '2026-12-01T20:00:00.000Z', { at: '2026-12-02T09:00:00.000Z', before: -8, after: -8 }, 3],
        ['the end of summer time (the local hour from 1am occurs twice)', '2026-10-31T19:00:00.000Z', { at: '2026-11-01T09:00:00.000Z', before: -7, after: -8 }, 4],
        ['the start of summer time (the local hour from 2am does not exist)', '2027-03-13T20:00:00.000Z', { at: '2027-03-14T10:00:00.000Z', before: -8, after: -7 }, 3],
    ])('triggers once in every hour of %s', (_label, noon, change, lateNightTriggers) => {
        const times = triggersAfter(noon, 24);
        const firstHour = Date.parse(noon) / HOUR_MS;

        expect(times.map(time => Math.floor(time / HOUR_MS))).toEqual(Array.from({ length: 24 }, (_, i) => firstHour + i));
        const slots = times.map((time) => {
            const offsetHours = time < Date.parse(change.at) ? change.before : change.after;
            return getSlotForHour(new Date(time + offsetHours * HOUR_MS).getUTCHours());
        });
        expect(slots.filter(slot => slot === 'late-night')).toHaveLength(lateNightTriggers);
    });

    test('spreads the minutes over the whole hour', () => {
        const minutes = new Set(triggersAfter('2026-12-01T00:00:00.000Z', 1000).map(time => new Date(time).getUTCMinutes()));
        expect(minutes.size).toBe(60);
    });
});

describe('createPerchScheduler', () => {
    const logger = { info: jest.fn(), debug: jest.fn() };
    const onPerchTrigger = jest.fn();
    const config: PerchConfig = { enabled: true, timezone: ZONE, intervalMinutes: 60, slotWindowMinutes: 45 };
    let scheduler: PerchScheduler;

    /** Moves the clock to `iso` and fires every timer that is due by then. */
    function advanceTo(iso: string): void {
        jest.advanceTimersByTime(Date.parse(iso) - Date.now());
    }

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-12-01T18:00:00.400Z'));
        logger.info.mockClear();
        logger.debug.mockClear();
        onPerchTrigger.mockReset();
        scheduler = createPerchScheduler({ logger, config, onPerchTrigger });
    });

    afterEach(() => {
        scheduler.stop();
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    test('triggers at the calculated minute of every hour, and names no slot', () => {
        scheduler.start();

        advanceTo('2026-12-01T18:21:59.999Z');
        expect(onPerchTrigger).not.toHaveBeenCalled();
        advanceTo('2026-12-01T18:22:00.000Z');
        expect(onPerchTrigger).toHaveBeenCalledTimes(1);
        advanceTo('2026-12-01T19:28:59.999Z');
        expect(onPerchTrigger).toHaveBeenCalledTimes(1);
        advanceTo('2026-12-01T20:59:00.000Z');
        expect(onPerchTrigger.mock.calls).toEqual([[], [], []]);
    });

    test('logs the start and each next trigger', () => {
        scheduler.start();

        expect(logger.info.mock.calls).toEqual([[{ timezone: ZONE, intervalMinutes: 60 }, 'Perch scheduler started with one trigger per hour']]);
        // 1319.6 seconds: rounded, not cut off.
        expect(logger.debug.mock.calls).toEqual([[{ delaySeconds: 1320, nextTrigger: '2026-12-01T10:22:00-08:00' }, 'Next perch trigger scheduled']]);

        advanceTo('2026-12-01T18:22:00.000Z');
        expect(logger.debug).toHaveBeenLastCalledWith({ delaySeconds: 67 * 60, nextTrigger: '2026-12-01T11:29:00-08:00' }, 'Next perch trigger scheduled');
    });

    test('a restart within an hour keeps the schedule', () => {
        scheduler.start();
        scheduler.stop();
        advanceTo('2026-12-01T18:15:00.000Z');
        scheduler.start();
        advanceTo('2026-12-01T18:23:00.000Z');
        expect(onPerchTrigger).toHaveBeenCalledTimes(1);

        // The trigger of this hour is over, so another restart does not repeat it.
        scheduler.stop();
        scheduler.start();
        advanceTo('2026-12-01T19:28:59.999Z');
        expect(onPerchTrigger).toHaveBeenCalledTimes(1);
        advanceTo('2026-12-01T19:29:00.000Z');
        expect(onPerchTrigger).toHaveBeenCalledTimes(2);
    });

    test.each([
        ['without a restart', false],
        ['with a restart before the calculated minute', true],
    ])('a timer that fires early waits for the calculated minute and triggers once, %s', (_label, restart) => {
        scheduler.start();
        advanceTo('2026-12-01T18:21:00.000Z');
        jest.setSystemTime(new Date('2026-12-01T18:20:59.000Z'));
        jest.advanceTimersByTime(60_000);

        expect(Date.now()).toBe(Date.parse('2026-12-01T18:21:59.000Z'));
        expect(onPerchTrigger).not.toHaveBeenCalled();
        expect(logger.debug).toHaveBeenLastCalledWith({ delaySeconds: 1, nextTrigger: '2026-12-01T10:22:00-08:00' }, 'Next perch trigger scheduled');

        if(restart) {
            scheduler.stop();
            scheduler.start();
        }
        advanceTo('2026-12-01T18:22:00.000Z');
        expect(onPerchTrigger).toHaveBeenCalledTimes(1);
        advanceTo('2026-12-01T19:28:59.999Z');
        expect(onPerchTrigger).toHaveBeenCalledTimes(1);
        advanceTo('2026-12-01T19:29:00.000Z');
        expect(onPerchTrigger).toHaveBeenCalledTimes(2);
    });

    test('a trigger that throws does not end the schedule', () => {
        onPerchTrigger.mockImplementationOnce(() => {
            throw new Error('trigger failed');
        });
        scheduler.start();

        expect(() => {
            advanceTo('2026-12-01T18:22:00.000Z');
        }).toThrow('trigger failed');
        advanceTo('2026-12-01T19:29:00.000Z');
        expect(onPerchTrigger).toHaveBeenCalledTimes(2);
    });

    test('a second start replaces the first', () => {
        scheduler.start();
        scheduler.start();
        advanceTo('2026-12-01T18:22:00.000Z');

        expect(onPerchTrigger).toHaveBeenCalledTimes(1);
    });

    test('stop cancels the next trigger', () => {
        scheduler.start();
        scheduler.stop();
        advanceTo('2026-12-01T20:59:00.000Z');

        expect(onPerchTrigger).not.toHaveBeenCalled();
        expect(logger.info).toHaveBeenLastCalledWith('Perch scheduler stopped');
    });

    describe('start-up test mode', () => {
        test.each([
            ['the forced slot', { triggerOnStartup: true, forceSlot: 'wikipedia' as const }, 'wikipedia'],
            ['pre-dawn when no slot is forced', { triggerOnStartup: true }, 'pre-dawn'],
        ])('triggers %s once, one second after the start', (_label, testMode, slot) => {
            scheduler = createPerchScheduler({ logger, config: { ...config, testMode }, onPerchTrigger });
            scheduler.start();

            jest.advanceTimersByTime(999);
            expect(onPerchTrigger).not.toHaveBeenCalled();
            jest.advanceTimersByTime(1);
            expect(onPerchTrigger.mock.calls).toEqual([[slot]]);
            jest.advanceTimersByTime(3 * HOUR_MS);
            expect(onPerchTrigger).toHaveBeenCalledTimes(1);
            expect(logger.info.mock.calls).toEqual([[{ slot }, 'Perch scheduler in test mode: one trigger at start-up, no hourly triggers']]);
            expect(logger.debug).not.toHaveBeenCalled();
        });

        test('stop cancels the start-up trigger', () => {
            scheduler = createPerchScheduler({ logger, config: { ...config, testMode: { triggerOnStartup: true } }, onPerchTrigger });
            scheduler.start();
            scheduler.stop();
            jest.advanceTimersByTime(1000);

            expect(onPerchTrigger).not.toHaveBeenCalled();
        });

        test('without triggerOnStartup the hourly schedule runs, and a forced slot is ignored', () => {
            scheduler = createPerchScheduler({ logger, config: { ...config, testMode: { triggerOnStartup: false, forceSlot: 'evening' } }, onPerchTrigger });
            scheduler.start();
            advanceTo('2026-12-01T18:22:00.000Z');

            expect(onPerchTrigger.mock.calls).toEqual([[]]);
        });
    });
});
