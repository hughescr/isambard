/**
 * Bluesky Error Classes
 *
 * Hierarchical error classes for Bluesky AT Protocol integration.
 * All errors extend BskyError which extends IsambardError.
 */

import { IsambardError } from './base';

/**
 * Base error class for all Bluesky integration errors.
 */
export class BskyError extends IsambardError {}

/**
 * Error thrown when Bluesky authentication fails.
 */
export class BskyAuthError extends BskyError {}

/**
 * Error thrown when Bluesky rate limits are exceeded.
 */
export class BskyRateLimitError extends BskyError {}

/**
 * Error thrown when Bluesky content validation fails.
 */
export class BskyValidationError extends BskyError {}
