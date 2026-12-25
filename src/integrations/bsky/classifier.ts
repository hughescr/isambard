import { type BskyError, BskyRateLimitError } from '@/errors';
import { type ErrorClassification, type ErrorClassifier } from '@/utils';

/**
 * Creates an error classifier for the Bluesky client, which turns every failure into a `BskyError` first.
 *
 * Classification rules:
 * - `BskyRateLimitError` → `rate_limited` (with optional `retryAfterMs` from context)
 * - Any other `BskyError` → `permanent` (domain errors are not transient; auth errors require re-login)
 */
export function createBskyClassifier(): ErrorClassifier {
    return (error: unknown): ErrorClassification => {
        if(error instanceof BskyRateLimitError) {
            // Stryker disable next-line llm: error.context is proven defined by the typeof guard above; optional chaining here is a no-op
            const retryAfterMs = typeof error.context?.retryAfterMs === 'number'
                ? error.context.retryAfterMs
                : undefined;
            return {
                category: 'rate_limited',
                message:  error.message,
                ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
            };
        }

        return { category: 'permanent', message: (error as BskyError).message || 'Bluesky error' };
    };
}
