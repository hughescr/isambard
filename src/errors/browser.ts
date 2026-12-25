/**
 * Browser Error Classes
 *
 * Hierarchical error classes for browser automation operations.
 * All errors extend BrowserError which extends IsambardError.
 */

import { IsambardError } from './base';
import { withReaderText } from './reader-text';

// ============================================================================
// Base Browser Error
// ============================================================================

/**
 * Base error class for all browser automation errors.
 */
export class BrowserError extends IsambardError {}

// ============================================================================
// Navigate Errors
// ============================================================================

/**
 * Error thrown when navigate() times out after all retry attempts.
 * The view is closed; the next call will lazy-reinit.
 */
export class BrowserNavigateTimeoutError extends BrowserError {
    declare public readonly context: { host: string | undefined, attempts: number };

    /** The whole URL is only in the text for the reader: its path and query can be private, so the log must not hold them. */
    constructor(url: string, attempts: number) {
        const outcome = `timed out after ${attempts} attempts; view closed, next call will lazy-reinit`;
        super(`navigate() ${outcome}`, { host: URL.parse(url)?.host, attempts });
        withReaderText(this, `navigate(${url}) ${outcome}`);
    }
}
