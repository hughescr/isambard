import { z } from 'zod';

/**
 * Decides about a failed operation: `undefined` for "do not repeat it", or the least number of
 * milliseconds to wait before the next attempt. A longer backoff of the loop wins, so
 * {@link AFTER_BACKOFF} is the answer when the service names no time.
 */
export type RepeatAfter = (error: unknown) => number | undefined;

/** The answer of a {@link RepeatAfter} for "repeat it after the usual backoff". */
// Stryker disable next-line llm,NumberLiteralValue: retryAsync takes the larger of this and the backoff, which is >= 50 for any schema-valid policy (baseDelayMs >= 100, jitterFraction <= 0.5, maxDelayMs >= 1000), so 0, 1 and -1 are indistinguishable
export const AFTER_BACKOFF = 0;

/** What the conductor asks about a failed turn; it treats `transient` and `rate_limited` alike. */
export interface ErrorClassification {
    category:      'transient' | 'permanent' | 'rate_limited'
    retryAfterMs?: number
    message:       string
}

export interface RetryDeps {
    sleep: (ms: number) => Promise<void>
    now:   () => number
}

export const retryPolicySchema = z.object({
    maxAttempts:       z.number().int().min(1).max(10).default(3),
    baseDelayMs:       z.number().int().min(100).max(30_000).default(1000),
    maxDelayMs:        z.number().int().min(1000).max(600_000).default(30_000),
    backoffMultiplier: z.number().min(1).max(4).default(2),
    jitterFraction:    z.number().min(0).max(0.5).default(0.1),
});

export type RetryPolicy = z.infer<typeof retryPolicySchema>;
