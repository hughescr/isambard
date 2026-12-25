import { beforeEach, describe, expect, it, mock } from 'bun:test';
import { retryAsync } from '@/utils/retry/retry-async';
import type { RetryPolicy } from '@/utils/retry/types';

/** An operation that fails with each of `failures` in turn and then gives 'success'. */
function failingWith(...failures: Error[]) {
    const left = [...failures];
    return mock((): Promise<string> => {
        const failure = left.shift();
        return failure === undefined ? Promise.resolve('success') : Promise.reject(failure);
    });
}

const first = new Error('first');
const second = new Error('second');
const third = new Error('third');

describe('retryAsync', () => {
    // Without jitter the backoff is exactly 1000 ms, 2000 ms, 4000 ms, ...
    const policy: Partial<RetryPolicy> = { jitterFraction: 0 };
    const sleep = mock((_ms: number) => Promise.resolve());

    beforeEach(() => {
        sleep.mockClear();
    });

    it('gives the result of a first success without a decision or a wait', async () => {
        const operation = failingWith();
        const repeatAfter = mock(() => 0);

        expect(await retryAsync(operation, { policy, repeatAfter, deps: { sleep } })).toBe('success');

        expect(operation).toHaveBeenCalledTimes(1);
        expect(repeatAfter).not.toHaveBeenCalled();
        expect(sleep).not.toHaveBeenCalled();
    });

    it('asks about each failure and waits the exponential backoff before the next attempt', async () => {
        const operation = failingWith(first, second);
        const repeatAfter = mock((_error: unknown) => 0);

        expect(await retryAsync(operation, { policy, repeatAfter, deps: { sleep } })).toBe('success');

        expect(operation).toHaveBeenCalledTimes(3);
        expect(repeatAfter.mock.calls).toEqual([[first], [second]]);
        expect(sleep.mock.calls).toEqual([[1000], [2000]]);
    });

    it('throws at once when the answer is no', async () => {
        const operation = failingWith(first);

        await expect(retryAsync(operation, { policy, repeatAfter: () => undefined, deps: { sleep } })).rejects.toBe(first);

        expect(operation).toHaveBeenCalledTimes(1);
        expect(sleep).not.toHaveBeenCalled();
    });

    it('throws the later error when the answer becomes no', async () => {
        const operation = failingWith(first, second);

        await expect(retryAsync(operation, { policy, repeatAfter: error => (error === first ? 0 : undefined), deps: { sleep } })).rejects.toBe(second);

        expect(operation).toHaveBeenCalledTimes(2);
        expect(sleep).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['longer than the backoff', 5000, 5000],
        ['longer than the greatest backoff', 60_000, 60_000],
        ['shorter than the backoff', 10, 1000],
        ['zero', 0, 1000],
    ])('waits the larger of the answer and the backoff: %s', async (_label, answer, waited) => {
        await retryAsync(failingWith(first), { policy, repeatAfter: () => answer, deps: { sleep } });

        expect(sleep.mock.calls).toEqual([[waited]]);
    });

    it('caps the backoff at maxDelayMs', async () => {
        await retryAsync(failingWith(first, second, third), { policy: { ...policy, maxAttempts: 4, maxDelayMs: 1500 }, deps: { sleep } });

        expect(sleep.mock.calls).toEqual([[1000], [1500], [1500]]);
    });

    it.each([1, 2, 5])('makes exactly %s attempts and does not wait after the last', async (maxAttempts) => {
        const operation = mock(() => Promise.reject(first));

        await expect(retryAsync(operation, { policy: { ...policy, maxAttempts }, repeatAfter: () => 0, deps: { sleep } })).rejects.toBe(first);

        expect(operation).toHaveBeenCalledTimes(maxAttempts);
        expect(sleep).toHaveBeenCalledTimes(maxAttempts - 1);
    });

    it('propagates a rejection from the sleep dep instead of retrying immediately', async () => {
        const sleepError = new Error('sleep failed');
        const operation = failingWith(first);

        await expect(retryAsync(operation, { policy, deps: { sleep: () => Promise.reject(sleepError) } })).rejects.toBe(sleepError);

        expect(operation).toHaveBeenCalledTimes(1);
    });

    it('repeats every failure, three attempts in all, when it is told nothing', async () => {
        const operation = mock(() => Promise.reject(first));

        await expect(retryAsync(operation, { deps: { sleep } })).rejects.toBe(first);

        expect(operation).toHaveBeenCalledTimes(3);
    });

    it('needs no options for a success', async () => {
        expect(await retryAsync(failingWith())).toBe('success');
    });
});
