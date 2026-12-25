import { afterEach, expect, jest, test } from 'bun:test';
import { setupRetryContext } from '@/utils/retry/defaults';
import { retryPolicySchema } from '@/utils/retry/types';

afterEach(() => {
    jest.useRealTimers();
});

test('invalid retry policy falls back to schema defaults', () => {
    const { policy } = setupRetryContext({ maxAttempts: -1, baseDelayMs: -100 }, {});
    expect(policy).toEqual(retryPolicySchema.parse({}));
});

test('default retry sleep resolves after its timer fires', async () => {
    jest.useFakeTimers();
    const { deps } = setupRetryContext({}, {});
    const outcome = deps.sleep(1);
    jest.advanceTimersByTime(1);

    await expect(outcome).resolves.toBeUndefined();
});
