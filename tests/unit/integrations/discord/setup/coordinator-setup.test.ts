/**
 * Tests for coordinator-setup.ts — response-send path channel tracking (FIX A).
 *
 * Verifies that when a response is successfully sent to a Discord channel,
 * that channel ID is pushed into the recent-channels ring buffer.
 * The error path (send fails, i.e. sent: false) must NOT push the channel ID.
 */
import { describe, test, expect, mock, jest, afterEach, spyOn } from 'bun:test';
import type { Client, Message } from 'discord.js';
import { mockGenerateText, mockLogger } from '../../../../setup';
import { type StreamTracker, type SendOutcome  } from '@/agent';
import type { ChannelRegistryManager } from '@/integrations/discord/channel-registry/manager';
import * as messageCoordinatorModule from '@/integrations/discord/message-coordinator';
import type { MessageCoordinatorConfig, MessageProcessor } from '@/integrations/discord/message-coordinator';
import * as responseSenderModule from '@/integrations/discord/response-sender';
import { setupCoordinatorIntegration } from '@/integrations/discord/setup/coordinator-setup';
import { createChannelId, createGuildId, createUserId, type DiscordMessageContext } from '@/integrations/discord/types';

// ---------------------------------------------------------------------------
// Minimal mocks
// ---------------------------------------------------------------------------

async function drainMicrotasks(ticks = 10): Promise<void> {
    for(let i = 0; i < ticks; i++) {
        // eslint-disable-next-line no-await-in-loop -- intentional sequential microtask flushing
        await Promise.resolve();
    }
}

function makeMockClient(): Client {
    return {
        guilds: { cache: { get: mock(() => undefined) } },
    } as unknown as Client;
}

function makeMockChannelRegistry(): ChannelRegistryManager {
    return {
        isReady:            mock(() => true),
        getUnmutedChannels: mock(async () => []),
    } as unknown as ChannelRegistryManager;
}

function makeMockResponseRouter() {
    return {} as unknown as Parameters<typeof setupCoordinatorIntegration>[0]['responseRouter'];
}

function makeMockRateLimiter() {
    return {} as unknown as Parameters<typeof setupCoordinatorIntegration>[0]['rateLimiter'];
}

// ---------------------------------------------------------------------------
// P9/P13b: the conductor branch is the only path — createConductorProcessor is always the
// processor (never agent.handleInput, which no longer exists); onResponse delivers idempotently.
// Presence/activity-phase transitions are driven entirely by the conductor's own ledger.
// ---------------------------------------------------------------------------

describe('setupCoordinatorIntegration — conductor branch', () => {
    const spies: ReturnType<typeof spyOn>[] = [];

    afterEach(() => {
        for(const spy of spies) {
            try {
                spy.mockRestore();
            } catch{
                // already restored
            }
        }
        spies.length = 0;
        jest.restoreAllMocks();
    });

    function makeConductorParams(overrides: Record<string, unknown> = {}) {
        return {
            presenceManager:       undefined,
            responseRouter:        makeMockResponseRouter(),
            rateLimiter:           makeMockRateLimiter(),
            readyClient:           makeMockClient(),
            channelRegistry:       makeMockChannelRegistry(),
            conversationConductor: {
                submit: mock(() => Promise.resolve({
                    status: 'completed', envelopeId: 'env-1', response: 'ok', sessionId: 'sess-1', contextUsagePercent: 0,
                })),
                subscribeTurn: mock(() => mock(() => undefined)),
                deliver:       mock(async (_envelopeId: string, send: () => Promise<SendOutcome>) => {
                    await send();
                    return { outcome: 'committed' as const, disposition: 'sent' as const };
                }),
            },
            contextPolicy: {
                shouldInjectUserMemory: mock(() => false),
                markInjected:           mock(() => undefined),
                eventsDelta:            mock(() => Promise.resolve({ events: [], readAtMs: 0 })),
                markEventsSeen:         mock(() => undefined),
                stateTopSetDelta:       mock(() => Promise.resolve({ delta: { added: [], removed: [], changed: [] }, sequence: 1, fingerprints: new Map() })),
                markStateTopSetSeen:    mock(() => undefined),
                calendarDelta:          mock(() => Promise.resolve({ agenda: [], events: [], added: [], removed: [], changed: [], isFirst: false, polled: false })),
                markCalendarSeen:       mock(() => undefined),
                healthNote:             mock(() => undefined),
                markHealthSeen:         mock(() => undefined),
                resetAll:               mock(() => undefined),
            },
            deliveryGuard:    { alreadyDelivered: mock(() => false), markDelivered: mock(() => undefined) },
            journal:          { append: mock(() => undefined), flush: mock(() => Promise.resolve()), readSince: mock(() => Promise.resolve([])) },
            inboxManager:     { recordHandled: mock(() => Promise.resolve()) },
            envelopeProvider: {
                resolveNames:    mock(() => Promise.resolve({ channelName: 'general', authorName: 'craig', isDM: false })),
                toEnvelopeInput: mock(() => ({
                    messageId: 'msg-1', channelId: 'chan-1', channelName: 'general', authorId: 'user-1', authorName: 'craig', content: 'hello', createdAt: new Date(0), isDM: false, channelList: [],
                })),
                channelList: mock(() => Promise.resolve([])),
            },
            contextBuilder: { loadUserTimezone: mock(() => Promise.resolve(undefined)), loadUserMemories: mock(() => Promise.resolve('')) },
            ...overrides,
        } as unknown as Parameters<typeof setupCoordinatorIntegration>[0];
    }

    /** Mocks the MessageCoordinator constructor and captures the whole config it was built with. */
    function captureConfig(params: Parameters<typeof setupCoordinatorIntegration>[0]): MessageCoordinatorConfig {
        let captured: MessageCoordinatorConfig | undefined;
        // @ts-expect-error - Mocking class constructor; mockImplementation typed as never for constructors
        spies.push(spyOn(messageCoordinatorModule, 'MessageCoordinator').mockImplementation((config: MessageCoordinatorConfig): messageCoordinatorModule.MessageCoordinator => {
            captured = config;
            return { setProcessor: mock(() => undefined), stop: mock(() => undefined) } as unknown as messageCoordinatorModule.MessageCoordinator;
        }));
        setupCoordinatorIntegration(params);
        return captured!;
    }

    function makeMinimalContext(): DiscordMessageContext {
        return {
            guildId:   createGuildId('1'),
            channelId: createChannelId('chan-1'),
            userId:    createUserId('user-1'),
            username:  'craig',
            messageId: 'msg-1',
            content:   'hello',
            timestamp: new Date(0).toISOString(),
            botUserId: createUserId('bot-1'),
        };
    }

    /** A minimal batch Message — only the fields `onResponse`'s conductor branch reads. */
    function makeBatchMessage(channelId: string, id: string, createdAt: Date): Message {
        return { id, channelId, createdAt } as unknown as Message;
    }

    test('selects createConductorProcessor as its processor', () => {
        const params = makeConductorParams();
        let capturedProcessor: MessageProcessor | undefined;
        // @ts-expect-error - Mocking class constructor; mockImplementation typed as never for constructors
        spies.push(spyOn(messageCoordinatorModule, 'MessageCoordinator').mockImplementation((): messageCoordinatorModule.MessageCoordinator => ({
            setProcessor: mock((fn: MessageProcessor) => { capturedProcessor = fn; }),
            stop:         mock(() => undefined),
        } as unknown as messageCoordinatorModule.MessageCoordinator)));

        setupCoordinatorIntegration(params);

        expect(capturedProcessor).toBeDefined();
    });

    test('the selected processor actually routes through conductor.submit when invoked', async () => {
        const params = makeConductorParams();
        let capturedProcessor: MessageProcessor | undefined;
        // @ts-expect-error - Mocking class constructor; mockImplementation typed as never for constructors
        spies.push(spyOn(messageCoordinatorModule, 'MessageCoordinator').mockImplementation((): messageCoordinatorModule.MessageCoordinator => ({
            setProcessor: mock((fn: MessageProcessor) => { capturedProcessor = fn; }),
            stop:         mock(() => undefined),
        } as unknown as messageCoordinatorModule.MessageCoordinator)));

        setupCoordinatorIntegration(params);
        expect(capturedProcessor).toBeDefined();

        await capturedProcessor!([makeMinimalContext()], null, new AbortController().signal);

        expect(params.conversationConductor.submit).toHaveBeenCalled();
    });

    test('configures the MessageCoordinator with a 250ms debounce window', () => {
        const params = makeConductorParams();
        const config = captureConfig(params);

        expect(config.debounceMs).toBe(250);
    });

    test('onProcessingEnd is a no-op in conductor mode — the ledger shim is the sole writer of the idle transition', () => {
        const params = makeConductorParams();
        const config = captureConfig(params);

        // setupCoordinatorIntegration takes no BotStateManager at all (see SetupCoordinatorParams'
        // own doc) — proving onProcessingEnd calls nothing observable is really just proving it
        // does not throw, since there is nothing left in scope for it to call.
        expect(() => config.onProcessingEnd?.({ wasInterrupted: true, willContinue: false })).not.toThrow();
    });

    test('onResponse delivers through conversationConductor.deliver keyed on the CONDUCTOR'
      + "'s envelope id (not the triggering Discord message id), sending via sendEnvelopeResponse to the origin channel", async () => {
        const addRecentChannel = mock(() => undefined);
        const deliveredPayloads: SendOutcome[] = [];
        const deliver = mock(async (_envelopeId: string, send: () => Promise<SendOutcome>) => {
            const payload = await send();
            deliveredPayloads.push(payload);
            return { outcome: 'committed' as const, disposition: 'sent' as const };
        });
        const params = makeConductorParams({ addRecentChannel, conversationConductor: { submit: mock(() => Promise.resolve()), subscribeTurn: mock(() => mock(() => undefined)), deliver } });
        spies.push(spyOn(responseSenderModule, 'sendEnvelopeResponse').mockResolvedValue({ status: 'sent', channelId: 'channel-1' as never, messageIds: [] }));
        const config = captureConfig(params);

        const discordMessage = {
            id: 'msg-1', content: 'hi', channelId: '123', channel: { id: '123', isDMBased: () => false },
        } as unknown as Message;
        const batch = [makeBatchMessage('123', 'msg-1', new Date(0))];

        await config.onResponse?.({
            response: 'hello', sessionId: 'sess-1', wasInterrupted: false, streamTracker: {} as StreamTracker, envelopeId: 'env-999',
        }, discordMessage, batch);

        expect(responseSenderModule.sendEnvelopeResponse).toHaveBeenCalledWith(expect.objectContaining({
            envelopeId: 'env-999', kind: 'discord', channelId: '123', text: 'hello',
        }));
        expect(deliver).toHaveBeenCalledWith('env-999', expect.any(Function));
        expect(deliveredPayloads).toEqual([{ kind: 'committed', disposition: 'sent', channelId: createChannelId('channel-1'), messageIds: [] }]);
        expect(addRecentChannel).toHaveBeenCalledWith('123');
    });

    test('onResponse forwards params.discordCapability to sendEnvelopeResponse so a Discord outage queues to the real outbox instead of losing the response', async () => {
        const discordCapability = { sendToChannel: mock(() => Promise.resolve({ status: 'sent' as const })) };
        const params = makeConductorParams({ discordCapability });
        spies.push(spyOn(responseSenderModule, 'sendEnvelopeResponse').mockResolvedValue({ status: 'sent', channelId: 'channel-1' as never, messageIds: [] }));
        const config = captureConfig(params);

        const discordMessage = {
            id: 'msg-1', content: 'hi', channelId: '123', channel: { id: '123', isDMBased: () => false },
        } as unknown as Message;
        const batch = [makeBatchMessage('123', 'msg-1', new Date(0))];

        await config.onResponse?.({
            response: 'hello', sessionId: 'sess-1', wasInterrupted: false, streamTracker: {} as StreamTracker, envelopeId: 'env-999',
        }, discordMessage, batch);

        expect(responseSenderModule.sendEnvelopeResponse).toHaveBeenCalledWith(expect.objectContaining({ discordCapability }));
    });

    test('onResponse refuses a duplicate delivery for an already-delivered envelope id (conversationConductor.deliver\'s own idempotency)', async () => {
        const deliver = mock(async () => ({ outcome: 'already-committed' as const }));
        const params = makeConductorParams({
            conversationConductor: { submit: mock(() => Promise.resolve()), subscribeTurn: mock(() => mock(() => undefined)), deliver },
        });
        spies.push(spyOn(responseSenderModule, 'sendEnvelopeResponse').mockResolvedValue({ status: 'sent', channelId: 'channel-1' as never, messageIds: [] }));
        const config = captureConfig(params);

        const discordMessage = {
            id: 'msg-1', content: 'hi', channelId: '123', channel: { id: '123', isDMBased: () => false },
        } as unknown as Message;
        const batch = [makeBatchMessage('123', 'msg-1', new Date(0))];

        await config.onResponse?.({
            response: 'hello', sessionId: 'sess-1', wasInterrupted: false, streamTracker: {} as StreamTracker, envelopeId: 'env-1',
        }, discordMessage, batch);

        expect(responseSenderModule.sendEnvelopeResponse).not.toHaveBeenCalled();
    });

    test('does not send an envelope-less response, but still records the returned session id', async () => {
        const setLastSessionId = mock(() => undefined);
        const params = makeConductorParams({ setLastSessionId });
        const sendEnvelopeResponse = spyOn(responseSenderModule, 'sendEnvelopeResponse');
        spies.push(sendEnvelopeResponse);
        const config = captureConfig(params);
        const discordMessage = { id: 'msg-1', content: 'hi', channelId: '123' } as unknown as Message;

        await config.onResponse?.({
            response: 'hello', sessionId: 'sess-without-envelope', wasInterrupted: false, streamTracker: {} as StreamTracker, envelopeId: undefined,
        }, discordMessage, [makeBatchMessage('123', 'msg-1', new Date(0))]);

        expect(sendEnvelopeResponse).not.toHaveBeenCalled();
        expect(mockLogger.warn).toHaveBeenCalledWith({ msg: 'Conductor response has no envelopeId — cannot deliver idempotently, skipping send' });
        expect(setLastSessionId).toHaveBeenCalledWith('sess-without-envelope');
    });

    test('adds a channel only after a conductor-confirmed delivery and logs unexpected delivery failures', async () => {
        const addRecentChannel = mock(() => undefined);
        const deliveryError = new Error('journal unavailable');
        const params = makeConductorParams({
            addRecentChannel,
            conversationConductor: { submit: mock(() => Promise.resolve()), subscribeTurn: mock(() => mock(() => undefined)), deliver: mock(() => Promise.reject(deliveryError)) },
        });
        const config = captureConfig(params);
        const discordMessage = { id: 'msg-1', content: 'hi', channelId: '123' } as unknown as Message;

        await config.onResponse?.({
            response: 'hello', sessionId: 'sess-1', wasInterrupted: false, streamTracker: {} as StreamTracker, envelopeId: 'env-1',
        }, discordMessage, [makeBatchMessage('123', 'msg-1', new Date(0))]);

        expect(addRecentChannel).not.toHaveBeenCalled();
        expect(mockLogger.error).toHaveBeenCalledWith({ err: deliveryError, envelopeId: 'env-1', msg: 'Conductor response delivery failed' });
    });

    test('does not add a channel when the conductor rejects a duplicate delivery without invoking its send callback', async () => {
        const addRecentChannel = mock(() => undefined);
        const params = makeConductorParams({
            addRecentChannel,
            conversationConductor: { submit: mock(() => Promise.resolve()), subscribeTurn: mock(() => mock(() => undefined)), deliver: mock(async () => ({ outcome: 'already-committed' as const })) },
        });
        const config = captureConfig(params);
        const discordMessage = { id: 'msg-1', content: 'hi', channelId: '123' } as unknown as Message;

        await config.onResponse?.({
            response: 'hello', sessionId: 'sess-1', wasInterrupted: false, streamTracker: {} as StreamTracker, envelopeId: 'env-duplicate',
        }, discordMessage, [makeBatchMessage('123', 'msg-1', new Date(0))]);

        expect(addRecentChannel).not.toHaveBeenCalled();
    });

    test('onResponse keeps addRecentMessage(\'izzy\') and the discord-exchange activity-log write (folded idle-status-inputs gap)', async () => {
        const addRecentMessage = mock(() => undefined);
        const activityLogger = { log: mock(() => Promise.resolve()) };
        const params = makeConductorParams({ addRecentMessage, activityLogger });
        spies.push(spyOn(responseSenderModule, 'sendEnvelopeResponse').mockResolvedValue({ status: 'sent', channelId: 'channel-1' as never, messageIds: [] }));
        mockGenerateText.mockResolvedValueOnce('Craig asked about the weather; Izzy answered.');
        const config = captureConfig(params);

        const discordMessage = {
            id: 'msg-1', content: 'what\'s the weather', channelId: '123', channel: { id: '123', isDMBased: () => false },
        } as unknown as Message;
        const batch = [makeBatchMessage('123', 'msg-1', new Date(0))];

        await config.onResponse?.({
            response: 'It\'s sunny.', sessionId: 'sess-1', wasInterrupted: false, streamTracker: {} as StreamTracker, envelopeId: 'env-1',
        }, discordMessage, batch);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        expect(addRecentMessage).toHaveBeenCalledWith('It\'s sunny.', 'izzy');
        expect(activityLogger.log).toHaveBeenCalledWith(expect.objectContaining({ type: 'discord-exchange', summary: 'Craig asked about the weather; Izzy answered.' }));
    });

    test('falls back to the stable exchange summary and warns if asynchronous activity logging fails', async () => {
        const activityLogger = { log: mock(() => Promise.reject(new Error('activity store unavailable'))) };
        const params = makeConductorParams({ activityLogger });
        spies.push(spyOn(responseSenderModule, 'sendEnvelopeResponse').mockResolvedValue({ status: 'sent', channelId: 'channel-1' as never, messageIds: [] }));
        mockGenerateText.mockResolvedValueOnce('');
        const config = captureConfig(params);
        const discordMessage = { id: 'msg-1', content: 'hello', channelId: '123' } as unknown as Message;

        await config.onResponse?.({
            response: 'reply', sessionId: 'sess-1', wasInterrupted: false, streamTracker: {} as StreamTracker, envelopeId: 'env-1',
        }, discordMessage, [makeBatchMessage('123', 'msg-1', new Date(0))]);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        expect(activityLogger.log).toHaveBeenCalledWith({ type: 'discord-exchange', summary: 'Discord exchange in channel' });
        expect(mockLogger.warn).toHaveBeenCalledWith(expect.objectContaining({ channelId: '123', msg: 'Activity log failed for Discord exchange' }));
    });

    test('limits exchange summarization input to 500 characters per side', async () => {
        const activityLogger = { log: mock(() => Promise.resolve()) };
        const params = makeConductorParams({ activityLogger });
        // Without a stub the shared mock calls through to the real generator, which would still be
        // in flight (with its deadline timer armed) when this test ends
        mockGenerateText.mockResolvedValueOnce('');
        spies.push(spyOn(responseSenderModule, 'sendEnvelopeResponse').mockResolvedValue({ status: 'sent', channelId: 'channel-1' as never, messageIds: [] }));
        const config = captureConfig(params);
        const userContent = 'u'.repeat(501);
        const response = 'r'.repeat(501);
        const discordMessage = { id: 'msg-1', content: userContent, channelId: '123' } as unknown as Message;

        await config.onResponse?.({
            response, sessionId: 'sess-1', wasInterrupted: false, streamTracker: {} as StreamTracker, envelopeId: 'env-1',
        }, discordMessage, [makeBatchMessage('123', 'msg-1', new Date(0))]);
        await Promise.resolve();

        expect(mockGenerateText).toHaveBeenCalledWith(`Summarize this Discord exchange in one sentence (max 30 words):\nUser: ${'u'.repeat(500)}\nIzzy: ${'r'.repeat(500)}`);
    });

    // ---------------------------------------------------------------------------
    // P10: recordHandled watermark + journal-on-delivered-or-queued-only
    // ---------------------------------------------------------------------------

    test('onResponse records the HANDLED watermark on a sent response', async () => {
        const recordHandled = mock(() => Promise.resolve());
        const params = makeConductorParams({ inboxManager: { recordHandled } });
        spies.push(spyOn(responseSenderModule, 'sendEnvelopeResponse').mockResolvedValue({ status: 'sent', channelId: 'channel-1' as never, messageIds: [] }));
        const config = captureConfig(params);

        const discordMessage = {
            id: 'msg-1', content: 'hi', channelId: '123', channel: { id: '123', isDMBased: () => false },
        } as unknown as Message;
        const batch = [makeBatchMessage('123', 'msg-1', new Date(1000))];

        await config.onResponse?.({
            response: 'hello', sessionId: 'sess-1', wasInterrupted: false, streamTracker: {} as StreamTracker, envelopeId: 'env-1',
        }, discordMessage, batch);

        expect(recordHandled).toHaveBeenCalledWith('123', 'msg-1', new Date(1000).toISOString());
    });

    test('onResponse records the HANDLED watermark on a no-response (@@NO_RESPONSE@@) skip', async () => {
        const recordHandled = mock(() => Promise.resolve());
        const params = makeConductorParams({ inboxManager: { recordHandled } });
        spies.push(spyOn(responseSenderModule, 'sendEnvelopeResponse').mockResolvedValue({ status: 'skipped', reason: 'no-response' }));
        const config = captureConfig(params);

        const discordMessage = {
            id: 'msg-1', content: 'hi', channelId: '123', channel: { id: '123', isDMBased: () => false },
        } as unknown as Message;
        const batch = [makeBatchMessage('123', 'msg-1', new Date(1000))];

        await config.onResponse?.({
            response: '@@NO_RESPONSE@@', sessionId: 'sess-1', wasInterrupted: false, streamTracker: {} as StreamTracker, envelopeId: 'env-1',
        }, discordMessage, batch);

        expect(recordHandled).toHaveBeenCalledWith('123', 'msg-1', new Date(1000).toISOString());
    });

    test('onResponse records the HANDLED watermark on an outbox-queued send', async () => {
        const recordHandled = mock(() => Promise.resolve());
        const params = makeConductorParams({ inboxManager: { recordHandled } });
        spies.push(spyOn(responseSenderModule, 'sendEnvelopeResponse').mockResolvedValue({ status: 'queued', channelId: 'channel-1' as never, outboxIds: ['outbox-1'] }));
        const config = captureConfig(params);

        const discordMessage = {
            id: 'msg-1', content: 'hi', channelId: '123', channel: { id: '123', isDMBased: () => false },
        } as unknown as Message;
        const batch = [makeBatchMessage('123', 'msg-1', new Date(1000))];

        await config.onResponse?.({
            response: 'hello', sessionId: 'sess-1', wasInterrupted: false, streamTracker: {} as StreamTracker, envelopeId: 'env-1',
        }, discordMessage, batch);

        expect(recordHandled).toHaveBeenCalledWith('123', 'msg-1', new Date(1000).toISOString());
    });

    test('onResponse records one HANDLED watermark per channel for a multi-channel batch, keyed to each channel\'s newest message', async () => {
        const recordHandled = mock(() => Promise.resolve());
        const params = makeConductorParams({ inboxManager: { recordHandled } });
        spies.push(spyOn(responseSenderModule, 'sendEnvelopeResponse').mockResolvedValue({ status: 'sent', channelId: 'channel-1' as never, messageIds: [] }));
        const config = captureConfig(params);

        const discordMessage = {
            id: 'msg-1', content: 'hi', channelId: '123', channel: { id: '123', isDMBased: () => false },
        } as unknown as Message;
        const batch = [
            makeBatchMessage('123', '100', new Date(1000)),
            makeBatchMessage('123', '101', new Date(2000)),
            makeBatchMessage('123', '100', new Date(3000)),
            makeBatchMessage('456', '200', new Date(1500)),
            makeBatchMessage('456', '200', new Date(2500)),
        ];

        await config.onResponse?.({
            response: 'hello', sessionId: 'sess-1', wasInterrupted: false, streamTracker: {} as StreamTracker, envelopeId: 'env-1',
        }, discordMessage, batch);

        expect(recordHandled).toHaveBeenCalledTimes(2);
        expect(recordHandled).toHaveBeenCalledWith('123', '101', new Date(2000).toISOString());
        expect(recordHandled).toHaveBeenCalledWith('456', '200', new Date(1500).toISOString());
    });

    test('bounds concurrent watermark writes, drains them, and warns in batch order', async () => {
        const first  = Promise.withResolvers<void>();
        const second = Promise.withResolvers<void>();
        const third  = Promise.withResolvers<void>();
        const fourth = Promise.withResolvers<void>();
        const writes = new Map([['123', first], ['456', second], ['789', third], ['999', fourth]]);
        const admitted: string[] = [];
        const recordHandled = mock((channelId: string) => {
            admitted.push(channelId);
            return writes.get(channelId)!.promise;
        });
        const params = makeConductorParams({ inboxManager: { recordHandled } });
        spies.push(spyOn(responseSenderModule, 'sendEnvelopeResponse').mockResolvedValue({ status: 'sent', channelId: 'channel-1' as never, messageIds: [] }));
        mockLogger.warn.mockClear();
        const config = captureConfig(params);
        const discordMessage = { id: '100', content: 'hi', channelId: '123' } as unknown as Message;
        const batch = [
            makeBatchMessage('123', '100', new Date(1000)),
            makeBatchMessage('456', '200', new Date(2000)),
            makeBatchMessage('789', '300', new Date(3000)),
            makeBatchMessage('999', '400', new Date(4000)),
        ];

        const response = config.onResponse!({
            response: 'hello', sessionId: 'sess-1', wasInterrupted: false, streamTracker: {} as StreamTracker, envelopeId: 'env-1',
        }, discordMessage, batch);
        await drainMicrotasks();
        expect(admitted).toEqual(['123', '456', '789']);

        const firstError = new Error('first write failed');
        const thirdError = new Error('third write failed');
        third.reject(thirdError);
        second.resolve();
        await drainMicrotasks();
        expect(admitted).toEqual(['123', '456', '789', '999']);
        expect(mockLogger.warn).not.toHaveBeenCalled();

        first.reject(firstError);
        fourth.resolve();
        await response;
        expect(mockLogger.warn).toHaveBeenNthCalledWith(1, { err: firstError, channelId: '123', msg: 'Failed to record handled watermark' });
        expect(mockLogger.warn).toHaveBeenNthCalledWith(2, { err: thirdError, channelId: '789', msg: 'Failed to record handled watermark' });
    });

    test('serializes watermark writes to the same channel across overlapping responses', async () => {
        const firstWrite = Promise.withResolvers<void>();
        let callCount = 0;
        const recordHandled = mock(() => {
            callCount++;
            return callCount === 1 ? firstWrite.promise : Promise.resolve();
        });
        const params = makeConductorParams({ inboxManager: { recordHandled } });
        spies.push(spyOn(responseSenderModule, 'sendEnvelopeResponse').mockResolvedValue({ status: 'sent', channelId: 'channel-1' as never, messageIds: [] }));
        const config = captureConfig(params);
        const discordMessage = { id: '100', content: 'hi', channelId: '123' } as unknown as Message;
        const result = { response: 'hello', sessionId: 'sess-1', wasInterrupted: false, streamTracker: {} as StreamTracker, envelopeId: 'env-1' };

        const firstResponse = config.onResponse!(result, discordMessage, [makeBatchMessage('123', '100', new Date(1000))]);
        await drainMicrotasks();
        const secondResponse = config.onResponse!({ ...result, envelopeId: 'env-2' }, discordMessage, [makeBatchMessage('123', '101', new Date(2000))]);
        await drainMicrotasks();
        expect(recordHandled).toHaveBeenCalledTimes(1);

        firstWrite.resolve();
        await Promise.all([firstResponse, secondResponse]);
        expect(recordHandled).toHaveBeenCalledTimes(2);
        expect(recordHandled).toHaveBeenNthCalledWith(1, '123', '100', new Date(1000).toISOString());
        expect(recordHandled).toHaveBeenNthCalledWith(2, '123', '101', new Date(2000).toISOString());
    });

    test('retains the newest pending tail while an earlier same-channel write settles, then deletes the settled final tail', async () => {
        const firstWrite = Promise.withResolvers<void>();
        const secondWrite = Promise.withResolvers<void>();
        let calls = 0;
        const recordHandled = mock(() => (++calls === 1 ? firstWrite.promise : secondWrite.promise));
        const params = makeConductorParams({ inboxManager: { recordHandled } });
        spies.push(spyOn(responseSenderModule, 'sendEnvelopeResponse').mockResolvedValue({ status: 'sent', channelId: 'channel-1' as never, messageIds: [] }));
        const deleteSpy = spyOn(Map.prototype, 'delete');
        spies.push(deleteSpy);
        const config = captureConfig(params);
        const discordMessage = { id: '100', content: 'hi', channelId: '123' } as unknown as Message;
        const result = { response: 'hello', sessionId: 'sess-1', wasInterrupted: false, streamTracker: {} as StreamTracker };

        const firstResponse = config.onResponse!({ ...result, envelopeId: 'env-1' }, discordMessage, [makeBatchMessage('123', '100', new Date(1000))]);
        await drainMicrotasks();
        const secondResponse = config.onResponse!({ ...result, envelopeId: 'env-2' }, discordMessage, [makeBatchMessage('123', '101', new Date(2000))]);
        await drainMicrotasks();
        firstWrite.resolve();
        await drainMicrotasks();
        expect(deleteSpy).not.toHaveBeenCalledWith('123');

        secondWrite.resolve();
        await Promise.all([firstResponse, secondResponse]);
        await Promise.resolve();
        expect(deleteSpy).toHaveBeenCalledTimes(1);
        expect(deleteSpy).toHaveBeenCalledWith('123');
    });

    test('onResponse returns tagged sent, queued, and skipped outcomes to conductor.deliver', async () => {
        const deliverCalls: SendOutcome[] = [];
        const deliver = mock(async (_envelopeId: string, send: () => Promise<SendOutcome>) => {
            const outcome = await send();
            deliverCalls.push(outcome);
            return outcome.kind === 'skipped'
                ? { outcome: 'skipped' as const }
                : { outcome: 'committed' as const, disposition: outcome.disposition };
        });
        const params = makeConductorParams({
            conversationConductor: { submit: mock(() => Promise.resolve()), subscribeTurn: mock(() => mock(() => undefined)), deliver },
        });
        const discordMessage = {
            id: 'msg-1', content: 'hi', channelId: '123', channel: { id: '123', isDMBased: () => false },
        } as unknown as Message;
        const batch = [makeBatchMessage('123', 'msg-1', new Date(1000))];

        const sendEnvelopeResponseSpy = spyOn(responseSenderModule, 'sendEnvelopeResponse');
        spies.push(sendEnvelopeResponseSpy);

        // Sent: the send callback resolves normally — deliver's real implementation would journal.
        sendEnvelopeResponseSpy.mockResolvedValueOnce({ status: 'sent', channelId: 'channel-1' as never, messageIds: [] });
        const config = captureConfig(params);
        await config.onResponse?.({
            response: 'a', sessionId: 'sess-1', wasInterrupted: false, streamTracker: {} as StreamTracker, envelopeId: 'env-a',
        }, discordMessage, batch);

        // Queued: also resolves normally — the outbox owns the retry, so this still journals.
        sendEnvelopeResponseSpy.mockResolvedValueOnce({ status: 'queued', channelId: 'channel-1' as never, outboxIds: ['outbox-1'] });
        await config.onResponse?.({
            response: 'b', sessionId: 'sess-1', wasInterrupted: false, streamTracker: {} as StreamTracker, envelopeId: 'env-b',
        }, discordMessage, batch);

        // No-response is returned as skipped, so the real conductor does not journal it.
        sendEnvelopeResponseSpy.mockResolvedValueOnce({ status: 'skipped', reason: 'no-response' });
        await config.onResponse?.({
            response: '@@NO_RESPONSE@@', sessionId: 'sess-1', wasInterrupted: false, streamTracker: {} as StreamTracker, envelopeId: 'env-c',
        }, discordMessage, batch);

        expect(deliverCalls).toEqual([
            { kind: 'committed', disposition: 'sent', channelId: createChannelId('channel-1'), messageIds: [] },
            { kind: 'committed', disposition: 'queued', channelId: createChannelId('channel-1'), outboxIds: ['outbox-1'] },
            { kind: 'skipped', reason: 'no-response' },
        ]);
    });

    test('suppresses the expected no-response delivery sentinel without treating it as a conductor failure', async () => {
        const deliver = mock(async (_envelopeId: string, send: () => Promise<unknown>) => send());
        const params = makeConductorParams({
            conversationConductor: { submit: mock(() => Promise.resolve()), subscribeTurn: mock(() => mock(() => undefined)), deliver },
        });
        spies.push(spyOn(responseSenderModule, 'sendEnvelopeResponse').mockResolvedValue({ status: 'skipped', reason: 'no-response' }));
        const config = captureConfig(params);
        const discordMessage = { id: 'msg-1', content: 'hi', channelId: '123' } as unknown as Message;
        mockLogger.error.mockClear();

        await config.onResponse?.({
            response: '@@NO_RESPONSE@@', sessionId: 'sess-1', wasInterrupted: false, streamTracker: {} as StreamTracker, envelopeId: 'env-no-response',
        }, discordMessage, [makeBatchMessage('123', 'msg-1', new Date(0))]);

        expect(mockLogger.error).not.toHaveBeenCalled();
    });
});
