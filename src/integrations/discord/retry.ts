import { AFTER_BACKOFF, isNetworkError, retryAsync, type RetryPolicy, type RetryDeps } from '@/utils';

interface DiscordRetryOptions {
    policy?: Partial<RetryPolicy>
    deps?:   Partial<RetryDeps>
}

/**
 * True when a Discord request got no answer: the network failed, or discord.js gave up waiting
 * (`AbortError`). Discord may have carried out such a request all the same.
 */
export function isUnansweredDiscordRequest(error: unknown): boolean {
    return (error instanceof Error && error.name === 'AbortError') || isNetworkError(error);
}

/**
 * Runs a Discord operation, and repeats it with exponential backoff while it gets no answer. A
 * refusal is final: discord.js waits out rate limits itself, and any other refusal would come again.
 *
 * @param operation The async operation to retry
 * @param options Retry configuration (policy, deps)
 * @returns The result of the operation
 * @throws The last error, when the attempts are used up or Discord refused
 *
 * @example
 * ```typescript
 * const message = await withDiscordRetry(
 *   () => channel.send('Hello'),
 *   { policy: { maxAttempts: 5 } }
 * );
 * ```
 */
export async function withDiscordRetry<T>(
    operation: () => Promise<T>,
    options: DiscordRetryOptions = {}
): Promise<T> {
    return retryAsync(operation, {
        ...options,
        repeatAfter: error => (isUnansweredDiscordRequest(error) ? AFTER_BACKOFF : undefined),
    });
}
