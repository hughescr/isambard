import { setupRetryContext } from './defaults';
import { calculateDelay } from './delay';
import { AFTER_BACKOFF, type RepeatAfter, type RetryDeps, type RetryPolicy } from './types';

interface RetryAsyncOptions {
    policy?:      Partial<RetryPolicy>
    /** Decides after each failure. Without it, every failure is repeated after the backoff. */
    repeatAfter?: RepeatAfter
    deps?:        Partial<RetryDeps>
}

/**
 * Runs an async operation, and repeats it with exponential backoff and jitter while `repeatAfter` allows it.
 *
 * @param operation - The async operation to retry
 * @param options - Configuration options
 * @returns The result of the operation
 * @throws The last error, when the attempts are used up or `repeatAfter` says no
 *
 * @warning Total wall-clock time grows exponentially with maxAttempts due to exponential backoff.
 * With default settings (1s base delay), maxAttempts=3 takes ~3s total, maxAttempts=10 takes
 * ~17 minutes. Consider the total wall-clock time impact when setting maxAttempts.
 */
export async function retryAsync<T>(
    operation: () => Promise<T>,
    options: RetryAsyncOptions = {}
): Promise<T> {
    const { repeatAfter = () => AFTER_BACKOFF, policy: policyInput = {}, deps: depsInput = {} } = options;

    const { policy, deps } = setupRetryContext(policyInput, depsInput);

    const { maxAttempts } = policy;
    const { sleep } = deps;

    let lastError: unknown;

    for(let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            // eslint-disable-next-line no-await-in-loop -- sequential: retry loop, each attempt depends on prior failure
            return await operation();
        } catch (error) {
            lastError = error;

            const leastWaitMs = repeatAfter(error);
            if(leastWaitMs === undefined || attempt === maxAttempts) {
                throw error;
            }

            // The larger one counts: a time that the server named is respected, and one that has
            // passed already (clock skew, a window that just rolled over) does not bypass the backoff.
            // eslint-disable-next-line no-await-in-loop -- sequential: retry backoff delay between attempts
            await sleep(Math.max(leastWaitMs, calculateDelay(attempt, policy)));
        }
    }

    // This should never be reached, but TypeScript needs it
    throw lastError;
}
