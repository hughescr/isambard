/**
 * Active Status Generator
 *
 * Generates Discord status text based on the current agent activity phase.
 * Fast, synchronous, deterministic - maps phases to pre-defined status messages.
 */

import type { ActivitiesOptions, ActivityType } from 'discord.js';
import { type PresencePhase, ToolStatusMap  } from './types.js';

/**
 * Interface for generating status text based on current activity phase.
 */
export interface ActiveStatusGenerator {
    /**
   * Generate Discord activity for the current agent activity phase.
   * This is fast and synchronous - uses pre-defined mappings.
   *
   * @param phase - Current presence phase
   * @returns Discord activity configuration
   */
    generate(phase: PresencePhase): ActivitiesOptions
}

/**
 * Dependencies for creating an active status generator.
 */
interface ActiveStatusGeneratorDeps {
    /** Logger instance for structured logging */
    logger: {
        debug: (message: unknown, ...args: unknown[]) => void
        warn:  (message: unknown, ...args: unknown[]) => void
        error: (message: unknown, ...args: unknown[]) => void
    }
    /** Discord activity type (e.g., ActivityType.Custom) */
    activityType: ActivityType
}

/**
 * Creates the generator of the fixed label for a phase, which the status shows until the turn has a
 * synopsis. Do not call it for the idle phase.
 */
export function createActiveStatusGenerator(
    deps: ActiveStatusGeneratorDeps
): ActiveStatusGenerator {
    const { logger, activityType } = deps;

    return {
        generate(phase: PresencePhase): ActivitiesOptions {
            logger.debug({ phase }, 'Generating active status');

            let baseStatus: string;

            switch(phase.type) {
                case 'idle': {
                    // Should not be called for idle - caller's responsibility
                    logger.warn('Active status generator called for idle phase');
                    baseStatus = 'Idle';
                    break;
                }

                case 'thinking': {
                    baseStatus = 'Thinking...';
                    break;
                }

                case 'using_tool': {
                    baseStatus = ToolStatusMap[phase.toolName] ?? 'Working...';
                    break;
                }

                case 'responding': {
                    baseStatus = 'Responding...';
                    break;
                }

                default: {
                    // Exhaustiveness check - TypeScript will error if we miss a case
                    const _exhaustive: never = phase;
                    logger.error({ phase: _exhaustive }, 'Unknown presence phase');
                    baseStatus = 'Processing...';
                }
            }

            return { name: baseStatus, type: activityType };
        },
    };
}
