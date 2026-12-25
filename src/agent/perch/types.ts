/**
 * Perch Time Types
 *
 * Types for autonomous "Perch Time" scheduling - time-based activity
 * scheduling inspired by Strix's Daily Rhythm system.
 */

import type { PerchSlotName } from '@/config';

/**
 * A perch time slot: one of the slots in `SLOT_CONFIGS` (`@/config/perch-slots`), or
 * `'unscheduled'` for the hours outside all of them, which get the base prompt only.
 */
export type PerchSlot = PerchSlotName | 'unscheduled';

/**
 * Test mode configuration for perch time.
 */
interface PerchTestModeConfig {
    /** Whether to trigger perch once at startup instead of every hour (enables test mode) */
    triggerOnStartup?: boolean
    /** The slot to trigger at startup (default: pre-dawn) */
    forceSlot?:        PerchSlot
}

/**
 * Global perch configuration.
 */
export interface PerchConfig {
    /** Whether perch time is enabled */
    enabled:                boolean
    /** Timezone for schedule (default: system timezone) */
    timezone:               string
    /** Minutes between perch triggers (default: 60) */
    intervalMinutes:        number
    /** Scheduled slot duration in minutes (default: 45) */
    slotWindowMinutes:      number
    /**
     * Grace period after a slot's `endsAt` before the perch driver stops the slot, in minutes
     * (default: 2, see `perchConfigSchema`/`loadConfig` in `@/config`).
     * Optional here (unlike the other perch timing fields) so existing `PerchConfig` literals
     * built before this field existed keep type-checking; `createPerchDriver` falls back to the
     * schema's own default of 2 when it is omitted.
     */
    interruptGraceMinutes?: number
    /** Test mode configuration for manual testing */
    testMode?:              PerchTestModeConfig
}
