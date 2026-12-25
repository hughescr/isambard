import { describe, expect, test, mock } from 'bun:test';
import { originalWithDiscordRetry as withDiscordRetry } from '../../../setup';
import { isUnansweredDiscordRequest } from '@/integrations/discord/retry';

const lostConnection = Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' });

describe('isUnansweredDiscordRequest', () => {
    test.each([
        ['a lost connection', lostConnection],
        ['a network error that is no Error', { code: 'ETIMEDOUT' }],
        ['a request that discord.js gave up', Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })],
    ])('is true for %s', (_label, error) => {
        expect(isUnansweredDiscordRequest(error)).toBe(true);
    });

    test.each([
        ['a rate limit', Object.assign(new Error('rate limit exceeded'), { name: 'RateLimitError', status: 429 })],
        ['a server error', Object.assign(new Error('Internal Server Error'), { status: 500 })],
        ['any other refusal', new Error('Missing Permissions')],
        ['an object that is only named AbortError', { name: 'AbortError' }],
        ['a string', 'AbortError'],
        ['null', null],
        ['undefined', undefined],
    ])('is false for %s', (_label, error) => {
        expect(isUnansweredDiscordRequest(error)).toBe(false);
    });
});

describe('withDiscordRetry', () => {
    test('succeeds on first attempt without retry', async () => {
        const operation = mock().mockResolvedValue('success');

        const result = await withDiscordRetry(operation);

        expect(result).toBe('success');
        expect(operation).toHaveBeenCalledTimes(1);
    });

    test('repeats an unanswered request after the backoff', async () => {
        const operation = mock()
            .mockRejectedValueOnce(lostConnection)
            .mockResolvedValueOnce('success');
        const sleep = mock().mockResolvedValue(undefined);

        const result = await withDiscordRetry(operation, { policy: { jitterFraction: 0 }, deps: { sleep } });

        expect(result).toBe('success');
        expect(operation).toHaveBeenCalledTimes(2);
        expect(sleep.mock.calls).toEqual([[1000]]);
    });

    test('throws the error after three attempts by default', async () => {
        const operation = mock().mockRejectedValue(lostConnection);
        const sleep = mock().mockResolvedValue(undefined);

        await expect(withDiscordRetry(operation, { deps: { sleep } })).rejects.toBe(lostConnection);

        expect(operation).toHaveBeenCalledTimes(3);
        expect(sleep).toHaveBeenCalledTimes(2);
    });

    test('uses custom retry policy', async () => {
        const operation = mock().mockRejectedValue(lostConnection);
        const sleep = mock().mockResolvedValue(undefined);

        await expect(withDiscordRetry(operation, {
            policy: { maxAttempts: 4, baseDelayMs: 2000, jitterFraction: 0 },
            deps:   { sleep },
        })).rejects.toBe(lostConnection);

        expect(sleep.mock.calls).toEqual([[2000], [4000], [8000]]);
    });

    test.each(['rate limit exceeded', 'Invalid channel ID'])('does not repeat a refusal: %s', async (message) => {
        const refusal = new Error(message);
        const operation = mock().mockRejectedValue(refusal);

        await expect(withDiscordRetry(operation)).rejects.toBe(refusal);

        expect(operation).toHaveBeenCalledTimes(1);
    });
});
