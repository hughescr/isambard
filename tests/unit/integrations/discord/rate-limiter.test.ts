/**
 * Tests for Discord Rate Limiter
 *
 * Verifies that:
 * - Messages to the same channel are sent sequentially (queued)
 * - Messages to different channels can be sent concurrently (up to global limit)
 * - Global concurrency limit is respected across all channels
 * - Queue cleanup works properly on stop()
 * - Errors in one send don't break subsequent sends in the queue
 */

import { describe, expect, test, mock } from 'bun:test';
import type { TextChannel, Message } from 'discord.js';
import { DiscordRateLimiter, type LimitFunction } from '@/integrations/discord/rate-limiter';

// Synchronous mock limit function that just executes immediately (no p-limit overhead)
const syncLimit: LimitFunction = async <T>(fn: () => PromiseLike<T>): Promise<T> => fn();

/** Flushes enough microtask ticks for a chained promise sequence to settle. */
async function flushMicrotasks(count = 10): Promise<void> {
    for(let i = 0; i < count; i += 1) {
        // eslint-disable-next-line no-await-in-loop -- deterministic microtask-drain helper used only in tests, not a real async loop
        await Promise.resolve();
    }
}

describe('new DiscordRateLimiter', () => {
    test('sends single message to channel', async () => {
        const mockChannel = {
            id:   'channel-1',
            send: mock().mockResolvedValue({ id: 'msg-1' }),
        } as unknown as TextChannel;

        const limiter = new DiscordRateLimiter({ limitFn: syncLimit });

        const result = await limiter.sendToChannel(mockChannel, 'Hello');

        expect(mockChannel.send).toHaveBeenCalledWith('Hello');
        expect(result.id).toBe('msg-1');

        limiter.stop();
    });

    test('queues multiple messages to same channel sequentially', async () => {
        const sendOrder: number[] = [];
        let sendCounter = 0;

        const mockChannel = {
            id:   'channel-1',
            send: mock(async () => {
                const order = ++sendCounter;
                sendOrder.push(order);
                // No delay - instant resolution
                return { id: `msg-${order}` };
            }),
        } as unknown as TextChannel;

        const limiter = new DiscordRateLimiter({ limitFn: syncLimit });

        // Start 3 sends to same channel concurrently
        const promise1 = limiter.sendToChannel(mockChannel, 'Message 1');
        const promise2 = limiter.sendToChannel(mockChannel, 'Message 2');
        const promise3 = limiter.sendToChannel(mockChannel, 'Message 3');

        const results = await Promise.all([promise1, promise2, promise3]);

        // Verify messages were sent in order (sequential)
        expect(sendOrder).toEqual([1, 2, 3]);
        expect(results[0].id).toBe('msg-1');
        expect(results[1].id).toBe('msg-2');
        expect(results[2].id).toBe('msg-3');

        limiter.stop();
    });

    test('allows concurrent sends to different channels', async () => {
        const sendOrder: string[] = [];

        const createMockChannel = (id: string) => ({
            id,
            send: mock(() => {
                sendOrder.push(id);
                return Promise.resolve({ id: `msg-${id}` });
            }),
        } as unknown as TextChannel);

        const mockChannel1 = createMockChannel('channel-1');
        const mockChannel2 = createMockChannel('channel-2');

        const limiter = new DiscordRateLimiter({ globalConcurrency: 10, limitFn: syncLimit });

        // Send to different channels concurrently
        const [result1, result2] = await Promise.all([
            limiter.sendToChannel(mockChannel1, 'Message 1'),
            limiter.sendToChannel(mockChannel2, 'Message 2'),
        ]);

        // Both channels should have been sent to
        expect(sendOrder).toHaveLength(2);
        expect(mockChannel1.send).toHaveBeenCalledWith('Message 1');
        expect(mockChannel2.send).toHaveBeenCalledWith('Message 2');

        expect(result1.id).toBe('msg-channel-1');
        expect(result2.id).toBe('msg-channel-2');

        limiter.stop();
    });

    test('respects global concurrency limit', async () => {
        // No limitFn injected: the synchronous stand-in would ignore globalConcurrency entirely,
        // so this exercises the real p-limit instance built from the explicit option.
        const started: string[] = [];
        const releases: ((msg: Message) => void)[] = [];

        // 3 different channels whose sends only finish when the test releases them
        const channels = Array.from({ length: 3 }, (_, i) => ({
            id:   `channel-${i}`,
            send: mock(() => {
                started.push(`channel-${i}`);
                return new Promise<Message>((resolve) => {
                    releases[i] = resolve;
                });
            }),
        } as unknown as TextChannel));

        const limiter = new DiscordRateLimiter({ globalConcurrency: 2 });

        const promises = channels.map(ch => limiter.sendToChannel(ch, 'test'));
        await flushMicrotasks();

        // Only 2 may be in flight; the third waits for a free slot
        expect(started).toEqual(['channel-0', 'channel-1']);

        releases[0]({ id: 'msg-0' } as Message);
        await flushMicrotasks();

        expect(started).toEqual(['channel-0', 'channel-1', 'channel-2']);

        releases[1]({ id: 'msg-1' } as Message);
        releases[2]({ id: 'msg-2' } as Message);
        await Promise.all(promises);

        limiter.stop();
    });

    test('error in one send does not break subsequent sends in queue', async () => {
        const mockChannel = {
            id:   'channel-1',
            send: mock()
                .mockRejectedValueOnce(new Error('Send failed'))
                .mockResolvedValueOnce({ id: 'msg-2' })
                .mockResolvedValueOnce({ id: 'msg-3' }),
        } as unknown as TextChannel;

        const limiter = new DiscordRateLimiter({ limitFn: syncLimit });

        // First send fails
        await expect(
            limiter.sendToChannel(mockChannel, 'Message 1')
        ).rejects.toThrow('Send failed');

        // Second and third sends should still work
        const result2 = await limiter.sendToChannel(mockChannel, 'Message 2');
        const result3 = await limiter.sendToChannel(mockChannel, 'Message 3');

        expect(result2.id).toBe('msg-2');
        expect(result3.id).toBe('msg-3');

        limiter.stop();
    });

    test('replyToMessage works correctly', async () => {
        const mockMessage = {
            id:        'msg-original',
            channelId: 'channel-1',
            reply:     mock().mockResolvedValue({ id: 'msg-reply' }),
        } as unknown as Message;

        const limiter = new DiscordRateLimiter({ limitFn: syncLimit });

        const result = await limiter.replyToMessage(mockMessage, 'Reply text');

        expect(mockMessage.reply).toHaveBeenCalledWith('Reply text');
        expect(result.id).toBe('msg-reply');

        limiter.stop();
    });

    test('uses custom logger if provided', async () => {
        const mockLogger = {
            debug: mock(),
        };

        const mockChannel = {
            id:   'channel-1',
            send: mock().mockResolvedValue({ id: 'msg-1' }),
        } as unknown as TextChannel;

        const limiter = new DiscordRateLimiter({ logger: mockLogger, limitFn: syncLimit });

        await limiter.sendToChannel(mockChannel, 'Test message');

        // Logger should be called for queuing
        expect(mockLogger.debug).toHaveBeenCalled();

        limiter.stop();
    });

    test('stop() cleans up pending queues', async () => {
        let releaseFirst!: (message: Message) => void;
        const firstResult = new Promise<Message>((resolve) => {
            releaseFirst = resolve;
        });
        const mockChannel = {
            id:   'channel-1',
            send: mock()
                .mockImplementationOnce(() => firstResult)
                .mockResolvedValueOnce({ id: 'msg-2' }),
        } as unknown as TextChannel;

        const limiter = new DiscordRateLimiter({ limitFn: syncLimit });

        const first = limiter.sendToChannel(mockChannel, 'Long message');
        await Promise.resolve();
        await Promise.resolve();
        expect(mockChannel.send).toHaveBeenCalledTimes(1);

        limiter.stop();
        const second = limiter.sendToChannel(mockChannel, 'New message after stop');
        await Promise.resolve();
        await Promise.resolve();

        // Clearing the per-channel queue lets a later request proceed independently
        // while the already-started request is still allowed to finish.
        expect(mockChannel.send).toHaveBeenCalledTimes(2);
        const secondMessage = await second;
        expect(secondMessage.id).toBe('msg-2');
        releaseFirst({ id: 'msg-1' } as Message);
        const firstMessage = await first;
        expect(firstMessage.id).toBe('msg-1');
    });

    test('default globalConcurrency limits concurrent sends across channels to 5', async () => {
        // No limitFn injected here: this exercises the real p-limit instance built from the
        // constructor's default `globalConcurrency = 5`, not the synchronous test stand-in.
        const started: string[] = [];
        const releases: ((msg: Message) => void)[] = [];

        // Create 6 different channels whose sends never resolve on their own, so we can
        // observe exactly how many are allowed to start before the global limit is hit.
        const channels = Array.from({ length: 6 }, (_, i) => ({
            id:   `channel-${i}`,
            send: mock(() => {
                started.push(`channel-${i}`);
                return new Promise<Message>((resolve) => {
                    releases[i] = resolve;
                });
            }),
        } as unknown as TextChannel));

        const limiter = new DiscordRateLimiter({});

        const promises = channels.map(ch => limiter.sendToChannel(ch, 'test'));

        // Flush microtasks so every send p-limit will start immediately has had the chance to.
        await flushMicrotasks();

        // Only the default concurrency (5) should have started; the 6th stays queued.
        expect(started).toHaveLength(5);

        releases[0]({ id: 'msg-0' } as Message);

        await flushMicrotasks();

        // Freeing one slot lets the 6th channel's send start.
        expect(started).toHaveLength(6);

        for(let i = 1; i < 6; i++) {
            releases[i]({ id: `msg-${i}` } as Message);
        }
        await Promise.all(promises);

        limiter.stop();
    });

    test('logs debug message when recovering from queue error', async () => {
        const mockLogger = {
            debug: mock(),
        };

        const mockChannel = {
            id:   'channel-1',
            send: mock()
                .mockRejectedValueOnce(new Error('First send failed'))
                .mockResolvedValueOnce({ id: 'msg-2' }),
        } as unknown as TextChannel;

        const limiter = new DiscordRateLimiter({ logger: mockLogger, limitFn: syncLimit });

        // First send fails
        await expect(
            limiter.sendToChannel(mockChannel, 'Message 1')
        ).rejects.toThrow('First send failed');

        // Second send should work and logger should have been called for error recovery
        await limiter.sendToChannel(mockChannel, 'Message 2');

        // Verify debug was called with error recovery message
        const debugCalls = mockLogger.debug.mock.calls as [Record<string, unknown>][];
        const errorRecoveryCalls = debugCalls.filter(call => call[0].msg === 'Previous send in queue failed, continuing queue');
        expect(errorRecoveryCalls).toHaveLength(1);
        expect(errorRecoveryCalls[0][0].channelId).toBe('channel-1');

        limiter.stop();
    });

    test('logs debug messages during queue execution', async () => {
        const mockLogger = {
            debug: mock(),
        };

        const mockChannel = {
            id:   'channel-1',
            send: mock().mockResolvedValue({ id: 'msg-1' }),
        } as unknown as TextChannel;

        const limiter = new DiscordRateLimiter({ logger: mockLogger, limitFn: syncLimit });

        await limiter.sendToChannel(mockChannel, 'Test message');

        // Verify all expected debug calls
        const debugCalls = mockLogger.debug.mock.calls as [Record<string, unknown>][];

        // Should have: queueing, executing, and sending
        const queueingCalls = debugCalls.filter(call => call[0].msg === 'Queueing send to channel');
        const executingCalls = debugCalls.filter(call => call[0].msg === 'Executing queued operation');
        const sendingCalls = debugCalls.filter(call => call[0].msg === 'Sending to channel');

        expect(queueingCalls).toHaveLength(1);
        expect(queueingCalls[0][0].channelId).toBe('channel-1');
        expect(queueingCalls[0][0].contentLength).toBe(12);

        expect(executingCalls).toHaveLength(1);
        expect(executingCalls[0][0].channelId).toBe('channel-1');

        expect(sendingCalls).toHaveLength(1);
        expect(sendingCalls[0][0].channelId).toBe('channel-1');

        limiter.stop();
    });

    test('works correctly without logger', async () => {
        const mockChannel = {
            id:   'channel-1',
            send: mock().mockResolvedValue({ id: 'msg-1' }),
        } as unknown as TextChannel;

        // Create limiter without logger
        const limiter = new DiscordRateLimiter({ limitFn: syncLimit });

        // Should work normally
        const result = await limiter.sendToChannel(mockChannel, 'Hello');
        expect(result.id).toBe('msg-1');

        limiter.stop();
    });

    test('handles error recovery without logger', async () => {
        const mockChannel = {
            id:   'channel-1',
            send: mock()
                .mockRejectedValueOnce(new Error('Send failed'))
                .mockResolvedValueOnce({ id: 'msg-2' }),
        } as unknown as TextChannel;

        // Create limiter without logger
        const limiter = new DiscordRateLimiter({ limitFn: syncLimit });

        // First send fails
        await expect(
            limiter.sendToChannel(mockChannel, 'Message 1')
        ).rejects.toThrow('Send failed');

        // Second send should still work (queue recovery works without logger)
        const result = await limiter.sendToChannel(mockChannel, 'Message 2');
        expect(result.id).toBe('msg-2');

        limiter.stop();
    });

    test('sendToChannel after stop() still completes in-flight requests', async () => {
        const mockChannel = {
            id:   'channel-1',
            send: mock().mockResolvedValue({ id: 'msg-1' }),
        } as unknown as TextChannel;

        const limiter = new DiscordRateLimiter({ limitFn: syncLimit });

        // Start a send
        const promise = limiter.sendToChannel(mockChannel, 'Message');

        // Stop immediately
        limiter.stop();

        // The in-flight request should complete
        const result = await promise;
        expect(result.id).toBe('msg-1');
    });

    test('multiple sequential stop() calls clear the queues once and then report none pending', async () => {
        const mockLogger = { debug: mock() };
        const mockChannel = {
            id:   'channel-1',
            send: mock().mockResolvedValue({ id: 'msg-1' }),
        } as unknown as TextChannel;
        const limiter = new DiscordRateLimiter({ logger: mockLogger, limitFn: syncLimit });
        await limiter.sendToChannel(mockChannel, 'Message');

        // Call stop multiple times
        limiter.stop();
        limiter.stop();
        limiter.stop();

        const debugCalls = mockLogger.debug.mock.calls as [Record<string, unknown>][];
        const pendingCounts = debugCalls
            .filter(call => call[0].msg === 'Stopping rate limiter')
            .map(call => call[0].pendingQueueCount);
        expect(pendingCounts).toEqual([1, 0, 0]);
    });

    test('handles very long message content', async () => {
        const longMessage = 'x'.repeat(10_000);

        const mockChannel = {
            id:   'channel-1',
            send: mock().mockResolvedValue({ id: 'msg-1' }),
        } as unknown as TextChannel;

        const limiter = new DiscordRateLimiter({ limitFn: syncLimit });

        const result = await limiter.sendToChannel(mockChannel, longMessage);

        expect(mockChannel.send).toHaveBeenCalledWith(longMessage);
        expect(result.id).toBe('msg-1');

        limiter.stop();
    });

    test('handles channels with numeric string IDs', async () => {
        const mockChannel = {
            id:   '123456789012345678',
            send: mock().mockResolvedValue({ id: 'msg-1' }),
        } as unknown as TextChannel;

        const limiter = new DiscordRateLimiter({ limitFn: syncLimit });

        const result = await limiter.sendToChannel(mockChannel, 'Test');

        expect(mockChannel.send).toHaveBeenCalledWith('Test');
        expect(result.id).toBe('msg-1');

        limiter.stop();
    });

    test('logs stop() with pending queue count', async () => {
        const mockLogger = {
            debug: mock(),
        };

        const mockChannel = {
            id:   'channel-1',
            send: mock().mockResolvedValue({ id: 'msg-1' }),
        } as unknown as TextChannel;

        const limiter = new DiscordRateLimiter({ logger: mockLogger, limitFn: syncLimit });

        // Start a send to create a queue
        await limiter.sendToChannel(mockChannel, 'Message');

        // Stop and check logging
        limiter.stop();

        const debugCalls = mockLogger.debug.mock.calls as [Record<string, unknown>][];
        const stopCalls = debugCalls.filter(call => call[0].msg === 'Stopping rate limiter');

        expect(stopCalls).toHaveLength(1);
        expect(stopCalls[0][0]).toHaveProperty('pendingQueueCount');
    });

    test('replyToMessage logs with message ID', async () => {
        const mockLogger = {
            debug: mock(),
        };

        const mockMessage = {
            id:        'msg-original',
            channelId: 'channel-1',
            reply:     mock().mockResolvedValue({ id: 'msg-reply' }),
        } as unknown as Message;

        const limiter = new DiscordRateLimiter({ logger: mockLogger, limitFn: syncLimit });

        await limiter.replyToMessage(mockMessage, 'Reply text');

        const debugCalls = mockLogger.debug.mock.calls as [Record<string, unknown>][];
        const queueingCalls = debugCalls.filter(call => call[0].msg === 'Queueing reply to message');
        const replyingCalls = debugCalls.filter(call => call[0].msg === 'Replying to message');

        expect(queueingCalls).toHaveLength(1);
        expect(queueingCalls[0][0].messageId).toBe('msg-original');
        expect(queueingCalls[0][0].channelId).toBe('channel-1');

        expect(replyingCalls).toHaveLength(1);
        expect(replyingCalls[0][0].messageId).toBe('msg-original');

        limiter.stop();
    });
});

describe('DiscordRateLimiter embed payloads', () => {
    test('sendPayloadToChannel sends an embeds payload through the channel queue', async () => {
        const mockChannel = {
            id:   'channel-1',
            send: mock().mockResolvedValue({ id: 'msg-1' }),
        } as unknown as TextChannel;

        const limiter = new DiscordRateLimiter({ limitFn: syncLimit });

        const result = await limiter.sendPayloadToChannel(mockChannel, { embeds: [] });

        expect(mockChannel.send).toHaveBeenCalledWith({ embeds: [] });
        expect(result.id).toBe('msg-1');

        limiter.stop();
    });

    test('sendPayloadToChannel queues behind an earlier send to the same channel', async () => {
        const order: string[] = [];
        const mockChannel = {
            id:   'channel-1',
            send: mock(async (arg: unknown) => {
                order.push(typeof arg === 'string' ? arg : 'payload');
                return { id: 'msg' };
            }),
        } as unknown as TextChannel;

        const limiter = new DiscordRateLimiter({ limitFn: syncLimit });

        const first = limiter.sendToChannel(mockChannel, 'text');
        const second = limiter.sendPayloadToChannel(mockChannel, { embeds: [] });
        await Promise.all([first, second]);

        expect(order).toEqual(['text', 'payload']);

        limiter.stop();
    });

    test('sendPayloadToChannel logs queueing and sending with the channel id', async () => {
        const mockLogger = { debug: mock() };
        const mockChannel = {
            id:   'channel-9',
            send: mock().mockResolvedValue({ id: 'msg-1' }),
        } as unknown as TextChannel;

        const limiter = new DiscordRateLimiter({ logger: mockLogger, limitFn: syncLimit });
        await limiter.sendPayloadToChannel(mockChannel, { embeds: [] });

        const debugCalls = mockLogger.debug.mock.calls as [Record<string, unknown>][];
        const queueing = debugCalls.filter(call => call[0].msg === 'Queueing payload send to channel');
        const sending = debugCalls.filter(call => call[0].msg === 'Sending payload to channel');

        expect(queueing).toHaveLength(1);
        expect(queueing[0][0].channelId).toBe('channel-9');
        expect(sending).toHaveLength(1);
        expect(sending[0][0].channelId).toBe('channel-9');

        limiter.stop();
    });

    test('sendPayloadToChannel works without a logger', async () => {
        const mockChannel = {
            id:   'channel-1',
            send: mock().mockResolvedValue({ id: 'msg-1' }),
        } as unknown as TextChannel;

        const limiter = new DiscordRateLimiter({ limitFn: syncLimit });
        const result = await limiter.sendPayloadToChannel(mockChannel, { embeds: [] });

        expect(result.id).toBe('msg-1');
        limiter.stop();
    });

    test('editMessage edits through the queue for the message channel', async () => {
        const mockMessage = {
            id:        'msg-original',
            channelId: 'channel-1',
            edit:      mock().mockResolvedValue({ id: 'msg-edited' }),
        } as unknown as Message;

        const limiter = new DiscordRateLimiter({ limitFn: syncLimit });

        const result = await limiter.editMessage(mockMessage, { embeds: [] });

        expect(mockMessage.edit).toHaveBeenCalledWith({ embeds: [] });
        expect(result.id).toBe('msg-edited');

        limiter.stop();
    });

    test('editMessage queues behind an earlier send to the same channel', async () => {
        const order: string[] = [];
        const mockChannel = {
            id:   'channel-1',
            send: mock(async () => {
                order.push('send');
                return { id: 'msg' };
            }),
        } as unknown as TextChannel;
        const mockMessage = {
            id:        'msg-original',
            channelId: 'channel-1',
            edit:      mock(async () => {
                order.push('edit');
                return { id: 'msg-edited' };
            }),
        } as unknown as Message;

        const limiter = new DiscordRateLimiter({ limitFn: syncLimit });

        const first = limiter.sendToChannel(mockChannel, 'text');
        const second = limiter.editMessage(mockMessage, { embeds: [] });
        await Promise.all([first, second]);

        expect(order).toEqual(['send', 'edit']);

        limiter.stop();
    });

    test('editMessage logs queueing and editing with the message and channel ids', async () => {
        const mockLogger = { debug: mock() };
        const mockMessage = {
            id:        'msg-original',
            channelId: 'channel-7',
            edit:      mock().mockResolvedValue({ id: 'msg-edited' }),
        } as unknown as Message;

        const limiter = new DiscordRateLimiter({ logger: mockLogger, limitFn: syncLimit });
        await limiter.editMessage(mockMessage, { embeds: [] });

        const debugCalls = mockLogger.debug.mock.calls as [Record<string, unknown>][];
        const queueing = debugCalls.filter(call => call[0].msg === 'Queueing edit of message');
        const editing = debugCalls.filter(call => call[0].msg === 'Editing message');

        expect(queueing).toHaveLength(1);
        expect(queueing[0][0].messageId).toBe('msg-original');
        expect(queueing[0][0].channelId).toBe('channel-7');
        expect(editing).toHaveLength(1);
        expect(editing[0][0].messageId).toBe('msg-original');
        expect(editing[0][0].channelId).toBe('channel-7');

        limiter.stop();
    });

    test('editMessage works without a logger', async () => {
        const mockMessage = {
            id:        'msg-original',
            channelId: 'channel-1',
            edit:      mock().mockResolvedValue({ id: 'msg-edited' }),
        } as unknown as Message;

        const limiter = new DiscordRateLimiter({ limitFn: syncLimit });
        const result = await limiter.editMessage(mockMessage, { embeds: [] });

        expect(result.id).toBe('msg-edited');
        limiter.stop();
    });
});
