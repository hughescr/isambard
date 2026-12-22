/**
 * The DM poller's tick runs unawaited from a `setInterval` callback, so it must never reject (an
 * unhandled rejection is fatal under Bun) even when the health check or the logger throws (#236).
 */
import { describe, it, expect, beforeEach, afterEach, mock, jest } from 'bun:test';
import { makeHealthRegistry } from '../../../helpers/fake-health-registry';
import { mockLogger } from '../../../setup';
import type { BlueskyClient } from '@/integrations/bsky';
import type { BskyCheckpointManager } from '@/integrations/bsky/checkpoint';
import { createBskyDmPoller, type BskyDmPollerOptions } from '@/integrations/bsky/dm-poller';

/** Flush enough microtask turns for a tick's `await`-chain to settle. */
async function flushMicrotasks(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
}

describe('bsky-dm-poller tick guard', () => {
    let listConversations: ReturnType<typeof mock>;
    let notify: ReturnType<typeof mock>;
    let isAvailable: ReturnType<typeof mock>;
    let options: BskyDmPollerOptions;

    beforeEach(() => {
        jest.useFakeTimers();
        mockLogger.error.mockClear();

        listConversations = mock(async () => ({ conversations: [] }));
        notify = mock(() => true);
        isAvailable = mock(() => true);

        options = {
            client:            { listConversations } as unknown as BlueskyClient,
            checkpointManager: {
                processDirectMessages:   mock(async () => ({ newConvos: [], totalFetched: 0, lastSeenSentAt: undefined, hadExistingCheckpoint: true })),
                unprocessDirectMessages: mock(async () => undefined),
            } as unknown as BskyCheckpointManager,
            notify,
            healthRegistry: { ...makeHealthRegistry({ available: { bsky: true } }), isAvailable },
            intervalMs:     1000,
        };
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it('logs a throwing health check through the default logger, skips the poll, and keeps ticking', async () => {
        const healthError = new Error('health registry exploded');
        isAvailable.mockImplementation(() => {
            throw healthError;
        });
        const poller = createBskyDmPoller(options);

        poller.start();
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();

        expect(isAvailable).toHaveBeenCalledTimes(1);
        expect(isAvailable).toHaveBeenCalledWith('bsky');
        expect(mockLogger.error).toHaveBeenCalledTimes(1);
        expect(mockLogger.error).toHaveBeenCalledWith({ err: healthError, msg: 'Bluesky DM poll tick failed' });
        expect(listConversations).not.toHaveBeenCalled();

        jest.advanceTimersByTime(1000);
        await flushMicrotasks();

        expect(isAvailable).toHaveBeenCalledTimes(2);
        expect(mockLogger.error).toHaveBeenCalledTimes(2);
        await poller.stop();
    });

    it('a throwing logger does not turn a failed poll into an unhandled rejection, and the poller keeps ticking', async () => {
        const pollError = new Error('bsky unavailable');
        listConversations.mockImplementation(async () => {
            throw pollError;
        });
        const injectedError = mock((..._args: unknown[]) => {
            throw new Error('logger exploded');
        });
        options.logger = { error: injectedError } as unknown as BskyDmPollerOptions['logger'];
        const poller = createBskyDmPoller(options);

        poller.start();
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();

        expect(injectedError).toHaveBeenCalledTimes(1);
        expect(injectedError).toHaveBeenCalledWith({ err: pollError, msg: 'Bluesky DM poll tick failed' });

        jest.advanceTimersByTime(1000);
        await flushMicrotasks();

        expect(listConversations).toHaveBeenCalledTimes(2);
        expect(injectedError).toHaveBeenCalledTimes(2);
        await poller.stop();
    });

    it('a throwing health check and a throwing logger together do not reject the tick, and the poller keeps ticking', async () => {
        const healthError = new Error('health registry exploded');
        isAvailable.mockImplementation(() => {
            throw healthError;
        });
        const injectedError = mock((..._args: unknown[]) => {
            throw new Error('logger exploded');
        });
        options.logger = { error: injectedError } as unknown as BskyDmPollerOptions['logger'];
        const poller = createBskyDmPoller(options);

        poller.start();
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();

        expect(isAvailable).toHaveBeenCalledTimes(2);
        expect(injectedError).toHaveBeenCalledTimes(2);
        expect(injectedError).toHaveBeenCalledWith({ err: healthError, msg: 'Bluesky DM poll tick failed' });
        expect(listConversations).not.toHaveBeenCalled();
        expect(mockLogger.error).not.toHaveBeenCalled();
        await poller.stop();
    });

    it('a throwing health check recovers: once it stops throwing, the next tick polls normally', async () => {
        isAvailable.mockImplementationOnce(() => {
            throw new Error('health registry exploded');
        });
        const poller = createBskyDmPoller(options);

        poller.start();
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();
        expect(listConversations).not.toHaveBeenCalled();

        jest.advanceTimersByTime(1000);
        await flushMicrotasks();

        expect(listConversations).toHaveBeenCalledTimes(1);
        expect(mockLogger.error).toHaveBeenCalledTimes(1);
        await poller.stop();
    });
});
