/**
 * Perch Time Scheduler
 *
 * Triggers perch once in every clock hour, at a minute that is calculated from the hour. It decides
 * nothing else: whether a slot may run, and which one, is up to the perch driver
 * (`perch-driver.ts`).
 */

import type { Logger } from '@hughescr/logger';
import { DateTime } from 'luxon';
import { type PerchSlot, type PerchConfig } from './types';

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

/** Delay before the start-up test trigger, so that the bot is fully initialized. */
const TEST_TRIGGER_DELAY_MS = 1000;

/**
 * Dependencies for the perch scheduler.
 */
export interface PerchSchedulerDeps {
    /** Logger instance */
    logger:         Pick<Logger, 'info' | 'debug'>
    /** Perch configuration */
    config:         PerchConfig
    /** Called at each trigger; `slot` is given only by the start-up test mode. */
    onPerchTrigger: (slot?: PerchSlot) => void
}

/**
 * Interface for the perch scheduler.
 */
export interface PerchScheduler {
    /** Start the scheduler */
    start(): void
    /** Stop the scheduler */
    stop(): void
}

/**
 * The first trigger time after `afterMs`. Each hour since the epoch has exactly one trigger, whose
 * minute is a hash of that hour. So a restart keeps the schedule, and since the hours are counted in
 * UTC, a change of the local clock neither skips nor repeats a trigger.
 * @param afterMs Epoch milliseconds
 * @returns Epoch milliseconds of the next trigger, always later than `afterMs`
 */
export function nextTriggerAfter(afterMs: number): number {
    const hour = Math.floor(afterMs / HOUR_MS);
    const triggerIn = (h: number): number => h * HOUR_MS + (Bun.hash.xxHash32(String(h)) % 60) * MINUTE_MS;
    const thisHour = triggerIn(hour);
    return thisHour > afterMs ? thisHour : triggerIn(hour + 1);
}

/**
 * Create a perch scheduler.
 *
 * @param deps - Scheduler dependencies
 * @returns PerchScheduler instance
 */
export function createPerchScheduler(deps: PerchSchedulerDeps): PerchScheduler {
    const { logger, config, onPerchTrigger } = deps;
    let timeout: ReturnType<typeof setTimeout> | undefined;

    /**
     * Schedules the next trigger after now. When the timer fires before the trigger time (a little
     * early, or because the clock was set back), it only schedules again. A trigger at that moment
     * would be repeated at the trigger time.
     */
    function scheduleNextTrigger(): void {
        const now = Date.now();
        const nextMs = nextTriggerAfter(now);
        const delayMs = nextMs - now;
        timeout = setTimeout(() => {
            const isDue = Date.now() >= nextMs;
            // Before the callback, so that a trigger that throws does not end the schedule.
            scheduleNextTrigger();
            if(isDue) {
                onPerchTrigger();
            }
        }, delayMs);

        logger.debug({
            delaySeconds: Math.round(delayMs / 1000),
            nextTrigger:  DateTime.fromMillis(nextMs, { zone: config.timezone }).toISO({ suppressMilliseconds: true }),
        }, 'Next perch trigger scheduled');
    }

    return {
        start(): void {
            clearTimeout(timeout);

            if(config.testMode?.triggerOnStartup) {
                const slot = config.testMode.forceSlot ?? 'pre-dawn';
                logger.info({ slot }, 'Perch scheduler in test mode: one trigger at start-up, no hourly triggers');
                timeout = setTimeout(() => {
                    onPerchTrigger(slot);
                }, TEST_TRIGGER_DELAY_MS);
                return;
            }

            scheduleNextTrigger();
            logger.info({
                timezone:        config.timezone,
                intervalMinutes: config.intervalMinutes,
            }, 'Perch scheduler started with one trigger per hour');
        },

        stop(): void {
            clearTimeout(timeout);
            logger.info('Perch scheduler stopped');
        },
    };
}
