/**
 * Perch Time Schedule
 *
 * Lookup functions over the slot table (`SLOT_CONFIGS` in `@/config/perch-slots`).
 */
import type { PerchSlot } from './types';
import { SLOT_CONFIGS, type PerchSlotConfig } from '@/config';

/**
 * The slot of the given hour, or 'unscheduled'. A slot's end hour is not part of it, and the
 * late-night slot spans midnight.
 *
 * @param hour - Hour in 24-hour format (0-23)
 * @throws RangeError if hour is outside [0, 23]
 */
export function getSlotForHour(hour: number): PerchSlot {
    validateHour(hour);
    return SLOT_CONFIGS.find(({ startHour, endHour }) => hoursFrom(startHour, hour) < hoursFrom(startHour, endHour))?.slot ?? 'unscheduled';
}

/** Hours from `from` forward to `to`, across midnight when `to` is the smaller one. */
function hoursFrom(from: number, to: number): number {
    return (to - from + 24) % 24;
}

/**
 * The slot that starts next after the given hour, never the one that is under way. Past the last
 * start of the day it is the first slot of the table.
 *
 * @param currentHour - Hour in 24-hour format (0-23)
 * @throws RangeError if hour is outside [0, 23]
 */
export function getNextSlot(currentHour: number): PerchSlot {
    validateHour(currentHour);
    return nextUpcomingSlot(currentHour);
}

/**
 * Reject hours outside the public 24-hour range. NaN intentionally preserves
 * the established lookup behavior because both comparisons are false.
 */
function validateHour(hour: number): void {
    // Stryker disable next-line llm: JavaScript comparisons treat -0 and 0 identically at both hour-validation bounds.
    if(hour < 0 || hour > 23) {
        throw new RangeError(`Hour must be between 0 and 23, got ${hour}`);
    }
}

/**
 * Find the first slot whose start hour is strictly later than the current
 * hour. If no slot starts later in the same day, wrap to the first
 * SLOT_CONFIGS entry ('pre-dawn').
 */
function nextUpcomingSlot(currentHour: number): PerchSlot {
    // The slots are ordered by start hour, including late-night at 23.
    return SLOT_CONFIGS.find(c => c.startHour > currentHour)?.slot ?? 'pre-dawn';
}

/** The slot's row in the table; undefined for 'unscheduled'. */
export function getSlotConfig(slot: PerchSlot): PerchSlotConfig | undefined {
    return SLOT_CONFIGS.find(config => config.slot === slot);
}

/** An hour of the day in 12-hour format: `0` is `12am`, `14` is `2pm`. */
function formatHour(hour: number): string {
    return `${hour % 12 || 12}${hour < 12 ? 'am' : 'pm'}`;
}

/**
 * The label of a slot in its envelope: its title and its hours, e.g. `Late Night (11pm-2am Pacific)`.
 *
 * @param slot - The slot to format
 * @returns Human-readable slot name
 */
export function formatSlotName(slot: PerchSlot): string {
    const config = getSlotConfig(slot);
    return config
        ? `${config.title} (${formatHour(config.startHour)}-${formatHour(config.endHour)} Pacific)`
        : 'Unscheduled';
}
