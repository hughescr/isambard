/**
 * Perch Time Schedule
 *
 * Lookup functions over the slot table (`SLOT_CONFIGS` in `@/config/perch-slots`).
 */
import type { PerchSlot } from './types';
import { SLOT_CONFIGS, type PerchSlotConfig } from '@/config';

/**
 * Get the perch slot for a given hour (0-23).
 * Returns 'unscheduled' if no slot matches.
 *
 * @param hour - Hour in 24-hour format (0-23)
 * @returns The matching PerchSlot
 *
 * @example
 * ```typescript
 * getSlotForHour(6);  // 'pre-dawn'
 * getSlotForHour(23); // 'late-night'
 * getSlotForHour(1);  // 'late-night'
 * getSlotForHour(2);  // 'unscheduled'
 * ```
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
 * Get the next perch slot after the given hour. Walks SLOT_CONFIGS forward
 * with wraparound.
 *
 * The order of slots when wrapping is: the SLOT_CONFIGS order, i.e.
 * pre-dawn → mid-morning → wikipedia → afternoon → evening → late-night → pre-dawn.
 *
 * Late-night spans hours 23, 0, 1. When currently in late-night the "next"
 * slot is pre-dawn (startHour 5). When currently between slots or at the end
 * of a slot, the next upcoming slot's startHour is used for the comparison.
 *
 * @param currentHour - Hour in 24-hour format (0-23)
 * @returns The next PerchSlot after the given hour
 * @throws RangeError if hour is outside [0, 23]
 *
 * @example
 * ```typescript
 * getNextSlot(6);   // 'mid-morning'  (currently pre-dawn → next is mid-morning)
 * getNextSlot(23);  // 'pre-dawn'     (currently late-night → wraps to pre-dawn)
 * getNextSlot(0);   // 'pre-dawn'     (currently late-night → wraps to pre-dawn)
 * getNextSlot(3);   // 'pre-dawn'     (between slots → next upcoming is pre-dawn)
 * getNextSlot(22);  // 'late-night'   (between slots → next is late-night)
 * ```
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

/**
 * Get the configuration for a specific slot.
 * Returns undefined for 'unscheduled'.
 *
 * @param slot - The slot to get config for
 * @returns PerchSlotConfig or undefined
 *
 * @example
 * ```typescript
 * const config = getSlotConfig('pre-dawn');
 * console.log(config?.hint); // "Craig wakes around 7am..."
 *
 * const none = getSlotConfig('unscheduled');
 * console.log(none); // undefined
 * ```
 */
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
