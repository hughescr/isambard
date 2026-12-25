import { describe, expect, it } from 'bun:test';
import { BskyAuthError, BskyError, BskyRateLimitError, BskyValidationError } from '@/errors';
import { repeatBskyRead } from '@/integrations/bsky/classifier';

describe('repeatBskyRead', () => {
    it.each([
        ['at the time that the server named', { retryAtMs: 90_000, retryAfterMs: 30_000 }, 30_000],
        ['after the backoff when that time has passed', { retryAtMs: 1, retryAfterMs: 0 }, 0],
        ['after the backoff when the server named no time', undefined, 0],
        ['after the backoff when the context has no wait', { retryAtMs: 90_000 }, 0],
        ['after the backoff when the wait is no number', { retryAfterMs: 'unknown' }, 0],
    ])('repeats a rate-limited read %s', (_label, context, waitMs) => {
        expect(repeatBskyRead(new BskyRateLimitError('Slow down', context))).toBe(waitMs);
    });

    it.each([
        new BskyAuthError('Authentication required'),
        new BskyValidationError('Post too long'),
        new BskyError('Post not found', { retryAfterMs: 30_000 }),
    ])('never repeats after %s', (error) => {
        expect(repeatBskyRead(error)).toBeUndefined();
    });
});
