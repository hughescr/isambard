/**
 * Session ID extraction
 *
 * Extracts session IDs from SDK stream events.
 */

import type { SystemEvent } from './types';

/**
 * The session ID in the 'init' system event that the SDK emits at the start of each query, or
 * undefined for any other event.
 */
export const extractSessionId = (event: unknown): string | undefined => {
    if(!(typeof event === 'object' && event !== null)) {
        return undefined;
    }

    const typedEvent = event as Partial<SystemEvent>;

    if(typedEvent.type !== 'system' || typedEvent.subtype !== 'init') {
        return undefined;
    }

    return typedEvent.session_id;
};
