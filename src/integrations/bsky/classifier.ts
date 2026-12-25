import { BskyRateLimitError } from '@/errors';
import { AFTER_BACKOFF } from '@/utils';

/**
 * When to repeat a refused Bluesky read (a `RepeatAfter`): only after a rate limit, and not before
 * the time that the server named. The client turns every failure into a `BskyError` first; one that
 * is no rate limit would only fail again, or needs a new login.
 */
export function repeatBskyRead(error: unknown): number | undefined {
    if(!(error instanceof BskyRateLimitError)) {
        return undefined;
    }
    const retryAfterMs = error.context?.retryAfterMs;
    return typeof retryAfterMs === 'number' ? retryAfterMs : AFTER_BACKOFF;
}
