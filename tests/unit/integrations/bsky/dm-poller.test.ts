/**
 * Tests for the Bluesky DM poller (Q8): a health-gated setInterval tick that lists unread
 * conversations, runs them through `BskyCheckpointManager.processDirectMessages` (which persists
 * the checkpoint itself), and raises exactly one accumulate notification per non-empty batch.
 */
import { describe, it, expect, beforeEach, afterEach, mock, jest } from 'bun:test';
import { makeHealthRegistry } from '../../../helpers/fake-health-registry';
import { mockLogger } from '../../../setup';
import type { NotifyParams } from '@/agent';
import type { BlueskyClient, BskyConversation } from '@/integrations/bsky';
import type { BskyCheckpointManager } from '@/integrations/bsky/checkpoint';
import {
    createBskyDmPoller, DEFAULT_DM_POLL_INTERVAL_MS, type BskyDmPollerOptions
} from '@/integrations/bsky/dm-poller';

/** Flush enough microtask turns for a tick's `await`-chain (listConversations → processDirectMessages) to settle. */
async function flushMicrotasks(): Promise<void> {
    for(let i = 0; i < 5; i++) {
        // eslint-disable-next-line no-await-in-loop -- sequential microtask flush by design
        await Promise.resolve();
    }
}

function makeConvo(overrides: Partial<BskyConversation> = {}): BskyConversation {
    return {
        id:          'convo-1',
        rev:         'rev-1',
        members:     [],
        muted:       false,
        unreadCount: 1,
        lastMessage: {
            id: 'msg-1', rev: 'rev-1', text: 'hi', senderDid: 'did:plc:them', sentAt: '2026-01-01T00:00:00.000Z',
        },
        ...overrides,
    };
}

describe('bsky-dm-poller', () => {
    let listConversations: ReturnType<typeof mock>;
    let processDirectMessages: ReturnType<typeof mock>;
    let unprocessDirectMessages: ReturnType<typeof mock>;
    let notify: ReturnType<typeof mock>;
    let options: BskyDmPollerOptions;

    beforeEach(() => {
        jest.useFakeTimers();
        mockLogger.error.mockClear();

        listConversations = mock(async () => ({ conversations: [makeConvo()] }));
        processDirectMessages = mock(async () => ({
            newConvos: [makeConvo()], totalFetched: 1, lastSeenSentAt: '2026-01-01T00:00:00.000Z', hadExistingCheckpoint: true,
        }));
        unprocessDirectMessages = mock(async () => undefined);
        notify = mock((_params: NotifyParams) => true);

        options = {
            client:            { listConversations } as unknown as BlueskyClient,
            checkpointManager: { processDirectMessages, unprocessDirectMessages } as unknown as BskyCheckpointManager,
            notify,
            healthRegistry:    makeHealthRegistry({ available: { bsky: true } }),
            intervalMs:        1000,
        };
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    it('skips the tick entirely when bsky is unavailable', async () => {
        options.healthRegistry = makeHealthRegistry({ available: { bsky: false } });
        const poller = createBskyDmPoller(options);

        poller.start();
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();

        expect(listConversations).not.toHaveBeenCalled();
        expect(notify).not.toHaveBeenCalled();
    });

    it('calls notify exactly once for a non-empty batch, keyed and worded on the newest lastMessage.id even when it is neither the first nor the last array element', async () => {
        processDirectMessages.mockImplementation(async () => ({
            // Newest message listed in the MIDDLE — pins that selection sorts by sentAt rather
            // than trusting array position: `newConvos[0]` would pick 'msg-mid', and `.at(-1)` on
            // unsorted input would pick 'msg-old', so only an actual sort-by-sentAt lands on
            // 'msg-new' here.
            newConvos: [
                makeConvo({ id: 'a', lastMessage: { id: 'msg-mid', rev: 'r', text: 't', senderDid: 'd', sentAt: '2026-01-02T00:00:00.000Z' } }),
                makeConvo({ id: 'b', lastMessage: { id: 'msg-new', rev: 'r', text: 't', senderDid: 'd', sentAt: '2026-01-03T00:00:00.000Z' } }),
                makeConvo({ id: 'c', lastMessage: { id: 'msg-old', rev: 'r', text: 't', senderDid: 'd', sentAt: '2026-01-01T00:00:00.000Z' } }),
            ],
            totalFetched: 3, lastSeenSentAt: '2026-01-03T00:00:00.000Z', hadExistingCheckpoint: true,
        }));
        const poller = createBskyDmPoller(options);

        poller.start();
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();

        expect(listConversations).toHaveBeenCalledTimes(1);
        expect(listConversations).toHaveBeenCalledWith(undefined, undefined, 'unread');
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify.mock.calls[0]?.[0]).toMatchObject({
            source: 'bsky-dm',
            text:   '3 new unread Bluesky conversation(s)',
            wake:   false,
            key:    'msg-new',
        });
    });

    it('unprocesses the batch\'s message ids when notify() cannot deliver (conductor not yet open) so the next tick retries', async () => {
        processDirectMessages.mockImplementation(async () => ({
            newConvos: [
                makeConvo({ id: 'a', lastMessage: { id: 'msg-a', rev: 'r', text: 't', senderDid: 'd', sentAt: '2026-01-01T00:00:00.000Z' } }),
                makeConvo({ id: 'b', lastMessage: { id: 'msg-b', rev: 'r', text: 't', senderDid: 'd', sentAt: '2026-01-02T00:00:00.000Z' } }),
            ],
            totalFetched: 2, lastSeenSentAt: '2026-01-02T00:00:00.000Z', hadExistingCheckpoint: true,
        }));
        notify.mockImplementation(() => false);
        const poller = createBskyDmPoller(options);

        poller.start();
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();

        expect(unprocessDirectMessages).toHaveBeenCalledTimes(1);
        expect(unprocessDirectMessages).toHaveBeenCalledWith(['msg-a', 'msg-b']);
    });

    it('propagates a rejection from unprocessDirectMessages into the tick\'s catch handler (proves the await is not dropped)', async () => {
        notify.mockImplementation(() => false);
        unprocessDirectMessages.mockImplementation(async () => {
            throw new Error('unprocess failed');
        });
        const poller = createBskyDmPoller(options);

        poller.start();
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();

        expect(mockLogger.error).toHaveBeenCalledWith({
            err: expect.any(Error),
            msg: 'Bluesky DM poll tick failed',
        });
    });

    it('does not unprocess anything when notify() delivers successfully', async () => {
        const poller = createBskyDmPoller(options);

        poller.start();
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();

        expect(notify).toHaveBeenCalledTimes(1);
        expect(unprocessDirectMessages).not.toHaveBeenCalled();
    });

    it('calls notify nothing for an empty batch', async () => {
        processDirectMessages.mockImplementation(async () => ({
            newConvos: [], totalFetched: 0, lastSeenSentAt: undefined, hadExistingCheckpoint: false,
        }));
        const poller = createBskyDmPoller(options);

        poller.start();
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();

        expect(notify).not.toHaveBeenCalled();
        // Pins the `newConvos.length > 0` guard itself (not just its consequence): a mutant that
        // widens the comparison to `>= 0` (or forces the branch to always-true) still ends up with
        // `notify` uncalled here, because `newestMessageId([])` throws on the empty array and the
        // tick's outer catch swallows it — but the original code never enters that branch at all
        // for an empty batch, so it never throws or logs. Asserting no error was logged catches
        // the mutant that the notify-call-count assertion above cannot distinguish.
        expect(mockLogger.error).not.toHaveBeenCalled();
    });

    it('start() is idempotent — a second start() while running does not create a second interval', async () => {
        const poller = createBskyDmPoller(options);

        poller.start();
        poller.start();
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();

        expect(listConversations).toHaveBeenCalledTimes(1);
    });

    it('keeps ticking on every interval, not just the first', async () => {
        const poller = createBskyDmPoller(options);

        poller.start();
        jest.advanceTimersByTime(3000);
        await flushMicrotasks();

        expect(listConversations).toHaveBeenCalledTimes(3);
        await poller.stop();
    });

    it('joins overlapping ticks through their checkpoint writes on shutdown', async () => {
        const first = Promise.withResolvers<void>();
        const last = Promise.withResolvers<void>();
        processDirectMessages.mockImplementationOnce(async () => {
            await first.promise;
            return { newConvos: [makeConvo()] };
        }).mockImplementationOnce(async () => {
            await last.promise;
            return { newConvos: [makeConvo()] };
        });
        const poller = createBskyDmPoller(options);
        poller.start();
        jest.advanceTimersByTime(2000);
        const close = mock(() => undefined);
        const stopping = Promise.resolve(poller.stop()).then(close);
        jest.advanceTimersByTime(1000);
        last.resolve();
        await flushMicrotasks();
        expect(listConversations).toHaveBeenCalledTimes(2);
        expect(notify).toHaveBeenCalledTimes(1);
        expect(close).not.toHaveBeenCalled();
        first.resolve();
        await stopping;
        expect(notify).toHaveBeenCalledTimes(2);
        expect(close).toHaveBeenCalledTimes(1);
        // A completed poll must not remain in the next join, even behind a stuck sibling.
        const join = jest.spyOn(Promise, 'all');
        await poller.stop();
        expect([...join.mock.calls[0][0]]).toHaveLength(0);
    });

    it('start() after stop() begins polling again', async () => {
        const poller = createBskyDmPoller(options);

        poller.start();
        await poller.stop();
        poller.start();
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();

        expect(listConversations).toHaveBeenCalledTimes(1);
        await poller.stop();
    });

    it('stop() before any start() is a no-op', async () => {
        const poller = createBskyDmPoller(options);
        await expect(poller.stop()).resolves.toBeUndefined();
    });

    it('stop() clears the interval so no further ticks fire', async () => {
        const poller = createBskyDmPoller(options);

        poller.start();
        await poller.stop();
        jest.advanceTimersByTime(5000);
        await flushMicrotasks();

        expect(listConversations).not.toHaveBeenCalled();
    });

    it('catches and logs a tick that throws, without propagating', async () => {
        listConversations.mockImplementation(async () => {
            throw new Error('bsky unavailable');
        });
        const poller = createBskyDmPoller(options);

        poller.start();
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();

        expect(mockLogger.error).toHaveBeenCalledWith({
            err: expect.any(Error),
            msg: 'Bluesky DM poll tick failed',
        });
        expect(notify).not.toHaveBeenCalled();
    });

    it('logs a failed tick through an injected logger instead of the default one', async () => {
        listConversations.mockImplementation(async () => {
            throw new Error('bsky unavailable');
        });
        const injectedError = mock((..._args: unknown[]) => undefined);
        options.logger = { error: injectedError } as unknown as BskyDmPollerOptions['logger'];
        const poller = createBskyDmPoller(options);

        poller.start();
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();

        expect(injectedError).toHaveBeenCalled();
        expect(mockLogger.error).not.toHaveBeenCalled();
    });

    it('exports a default poll interval of exactly 2 minutes', () => {
        expect(DEFAULT_DM_POLL_INTERVAL_MS).toBe(120_000);
    });
});
