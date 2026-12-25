/**
 * Tests for the Bluesky DM poller (Q8): a health-gated setInterval tick that lists unread
 * conversations, picks the new ones with the real `BskyCheckpointManager` over an in-memory store,
 * raises exactly one accumulate notification per non-empty batch, and stores the batch as seen only
 * once that notification has been accepted.
 */
import { describe, it, expect, beforeEach, afterEach, mock, jest } from 'bun:test';
import { FakeClock } from '../../../helpers/fake-clock';
import { makeHealthRegistry } from '../../../helpers/fake-health-registry';
import { createFakeOperationalStateStore, type FakeOperationalStateStore } from '../../../helpers/fake-operational-state-store';
import { mockLogger } from '../../../setup';
import type { NotifyParams } from '@/agent';
import type { Envelope } from '@/agent/session';
import { createNotificationBridge, type CreateNotificationBridgeParams, type NotificationConductor } from '@/agent/session/notification-bridge';
import type { BlueskyClient, BskyConversation } from '@/integrations/bsky';
import { BskyCheckpointManager } from '@/integrations/bsky/checkpoint';
import {
    createBskyDmPoller, DEFAULT_DM_POLL_INTERVAL_MS, type BskyDmPollerOptions
} from '@/integrations/bsky/dm-poller';
import type { OperationalStateKey } from '@/storage/operational-state';

const DM_KEY: OperationalStateKey = { owner: 'bsky', name: 'dm/checkpoint' };

/** Flush enough microtask turns for a tick's `await`-chain (list, read, notify, read, put) to settle. */
async function flushMicrotasks(): Promise<void> {
    for(let i = 0; i < 12; i++) {
        // eslint-disable-next-line no-await-in-loop -- sequential microtask flush by design
        await Promise.resolve();
    }
}

function makeConvo(messageId: string, sentAt = '2026-01-01T00:00:00.000Z'): BskyConversation {
    return {
        id:          `convo-of-${messageId}`,
        rev:         'rev-1',
        members:     [],
        muted:       false,
        unreadCount: 1,
        lastMessage: { id: messageId, rev: 'rev-1', text: 'hi', senderDid: 'did:plc:them', sentAt },
    };
}

describe('bsky-dm-poller', () => {
    let listConversations: ReturnType<typeof mock>;
    let notify: ReturnType<typeof mock>;
    let store: FakeOperationalStateStore;
    let options: BskyDmPollerOptions;

    /** The message ids stored as seen, or undefined when nothing was stored. */
    function seenIds(): unknown {
        return (store.stored(DM_KEY) as { processedMessageIds: unknown } | undefined)?.processedMessageIds;
    }

    beforeEach(() => {
        jest.useFakeTimers();
        mockLogger.error.mockClear();

        listConversations = mock(async () => ({ conversations: [makeConvo('msg-1')] }));
        notify = mock((_params: NotifyParams) => true);
        store = createFakeOperationalStateStore();

        options = {
            client:            { listConversations } as unknown as BlueskyClient,
            checkpointManager: new BskyCheckpointManager({ store }),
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

    it('calls notify exactly once for a non-empty batch, keyed on all its message ids in sorted order', async () => {
        listConversations.mockImplementation(async () => ({
            conversations: [makeConvo('msg-b'), makeConvo('msg-c'), makeConvo('msg-a')],
        }));
        const poller = createBskyDmPoller(options);

        poller.start();
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();

        expect(listConversations).toHaveBeenCalledTimes(1);
        expect(listConversations).toHaveBeenCalledWith(undefined, undefined, 'unread');
        expect(notify.mock.calls).toEqual([[{
            source: 'bsky-dm',
            text:   '3 new unread Bluesky conversation(s)',
            wake:   false,
            key:    '["msg-a","msg-b","msg-c"]',
        }]]);
        expect(seenIds()).toEqual(['msg-b', 'msg-c', 'msg-a']);
    });

    it('announces an older message that joins the batch after a failed save, through the real bridge', async () => {
        const appendWithoutTurn = mock((_envelope: Envelope) => true);
        const bridge = createNotificationBridge({
            clock:      new FakeClock(0),
            timezone:   'UTC',
            timeHeader: () => 'HEADER',
            logger:     mockLogger as unknown as CreateNotificationBridgeParams['logger'],
        });
        bridge.attachConductor({ appendWithoutTurn, status: () => ({ lifecycle: 'open' }) } as unknown as NotificationConductor);
        options.notify = bridge.notify;
        const newer = makeConvo('msg-newer', '2026-01-02T00:00:00.000Z');
        const older = makeConvo('msg-older', '2026-01-01T00:00:00.000Z');
        listConversations
            .mockImplementationOnce(async () => ({ conversations: [newer] }))
            .mockImplementationOnce(async () => ({ conversations: [newer, older] }));
        store.put.mockImplementationOnce(async () => {
            throw new Error('database is locked');
        });
        const poller = createBskyDmPoller(options);

        poller.start();
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();
        expect(appendWithoutTurn).toHaveBeenCalledTimes(1);
        expect(seenIds()).toBeUndefined();

        jest.advanceTimersByTime(1000);
        await flushMicrotasks();
        expect(appendWithoutTurn).toHaveBeenCalledTimes(2);
        expect(appendWithoutTurn.mock.calls[1][0].text).toContain('2 new unread Bluesky conversation(s)');
        expect(seenIds()).toEqual(['msg-newer', 'msg-older']);
    });

    it('stores nothing as seen before the notice is accepted', async () => {
        const storedAtNotify: unknown[] = [];
        notify.mockImplementation(() => {
            storedAtNotify.push(seenIds());
            return true;
        });
        const poller = createBskyDmPoller(options);

        poller.start();
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();

        expect(storedAtNotify).toEqual([undefined]);
        expect(seenIds()).toEqual(['msg-1']);
        expect(store.put).toHaveBeenCalledTimes(1);
    });

    it('a refused notice writes nothing, and the next tick offers the same batch again', async () => {
        notify.mockImplementationOnce(() => false);
        const poller = createBskyDmPoller(options);

        poller.start();
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();
        expect(notify).toHaveBeenCalledTimes(1);
        expect(store.put).not.toHaveBeenCalled();

        jest.advanceTimersByTime(1000);
        await flushMicrotasks();
        expect(notify.mock.calls.map(([params]) => (params as NotifyParams).key)).toEqual(['["msg-1"]', '["msg-1"]']);
        expect(seenIds()).toEqual(['msg-1']);
    });

    it('logs a failed save after an accepted notice, and offers the batch again on the next tick', async () => {
        const saveError = new Error('database is locked');
        store.put.mockImplementationOnce(async () => {
            throw saveError;
        });
        const poller = createBskyDmPoller(options);

        poller.start();
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();
        expect(mockLogger.error.mock.calls).toEqual([[{ err: saveError, msg: 'Bluesky DM poll tick failed' }]]);
        expect(seenIds()).toBeUndefined();

        jest.advanceTimersByTime(1000);
        await flushMicrotasks();
        expect(notify).toHaveBeenCalledTimes(2);
        expect(seenIds()).toEqual(['msg-1']);
    });

    it('does not notify, write or log an error when every message was already seen', async () => {
        const poller = createBskyDmPoller(options);

        poller.start();
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();
        jest.advanceTimersByTime(1000);
        await flushMicrotasks();

        expect(listConversations).toHaveBeenCalledTimes(2);
        expect(notify).toHaveBeenCalledTimes(1);
        expect(store.put).toHaveBeenCalledTimes(1);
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
        listConversations.mockImplementationOnce(async () => {
            await first.promise;
            return { conversations: [makeConvo('msg-first')] };
        }).mockImplementationOnce(async () => {
            await last.promise;
            return { conversations: [makeConvo('msg-last')] };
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
        const write = Promise.withResolvers<void>();
        store.put.mockImplementationOnce(() => write.promise);
        first.resolve();
        await flushMicrotasks();
        expect(notify).toHaveBeenCalledTimes(2);
        expect(close).not.toHaveBeenCalled();
        write.resolve();
        await stopping;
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
