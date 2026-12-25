import { expect, test } from 'bun:test';
import { ZoteroRateLimitError } from '@/errors/zotero';

test.each([true, false])('a rate limit says whether the wait is over the budget (%p), which decides about a retry', (overBudget) => {
    expect(new ZoteroRateLimitError('wait', { retryAfterMs: 120_000, overBudget }).overBudget).toBe(overBudget);
});
