import type { RetryPolicy } from './types';

/**
 * The wait in milliseconds after a failed attempt: exponential backoff with jitter, capped at
 * `maxDelayMs` after the jitter.
 *
 * @param attemptNumber - The attempt that failed, counted from 1
 * @param random - Returns a value in [0, 1]
 */
export const calculateDelay = (
    attemptNumber: number,
    policy: RetryPolicy,
    random: () => number = Math.random
): number => {
    const { baseDelayMs, backoffMultiplier, jitterFraction, maxDelayMs } = policy;

    // Calculate exponential backoff: baseDelayMs * backoffMultiplier^(attempt - 1)
    const exponentialDelay = baseDelayMs * backoffMultiplier ** (attemptNumber - 1);

    // Apply jitter: delay * (1 + jitterFraction * (random() * 2 - 1))
    // This gives us ±jitterFraction variance
    const jitter = 1 + jitterFraction * (random() * 2 - 1);
    const delayWithJitter = exponentialDelay * jitter;

    // Cap at maxDelayMs
    return Math.min(delayWithJitter, maxDelayMs);
};
