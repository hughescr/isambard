/**
 * CalDAV Error Classes
 *
 * Hierarchical error classes for CalDAV calendar integration.
 * All errors extend CaldavError which extends IsambardError.
 */

import { IsambardError } from './base';
import { withReaderText } from './reader-text';

/**
 * Base error class for all CalDAV integration errors.
 */
export class CaldavError extends IsambardError {}

/**
 * Error thrown when CalDAV authentication fails.
 */
export class CaldavAuthError extends CaldavError {}

/**
 * Error thrown when a CalDAV operation times out.
 */
export class CaldavTimeoutError extends CaldavError {}

/**
 * Error thrown when multiple CalDAV servers or calendars match the given input.
 * Prompts the user to use an exact ID.
 */
export class AmbiguousCalendarMatchError extends CaldavError {
    declare public readonly context: { entityType: 'server' | 'calendar', matchCount: number };

    /** The names and ids of the matches are only in the text for the reader, because the log must not hold them. */
    constructor(entityType: 'server' | 'calendar', input: string, matches: { id: string, label: string }[]) {
        super(`The given name matches ${matches.length} ${entityType}s. Please use the exact ID.`, { entityType, matchCount: matches.length });
        const matchList = matches.map(m => `"${m.label}" (${m.id})`).join(', ');
        withReaderText(this, `Multiple ${entityType}s match "${input}": ${matchList}. Please use the exact ID.`);
    }
}
