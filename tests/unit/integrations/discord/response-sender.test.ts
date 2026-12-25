/**
 * Tests for Discord Response Sender's envelope-based send path.
 *
 * Verifies that:
 * - Response routing is delegated to responseRouter.resolveEnvelopeTarget
 * - WellKnownChannelNotFoundError resolves to a skip, never a throw
 * - @@NO_RESPONSE@@ sentinel is respected
 * - The whole response goes through the DiscordCapability as one text send, with the right item type
 * - The outcome has the form that Conductor.deliver takes, and an unavailable send rejects
 */

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { Client, TextChannel } from 'discord.js';
import { mockLogger } from '../../../setup';
import { InvariantViolationError, ResponseUnavailableError } from '@/errors';
import { WellKnownChannelNotFoundError } from '@/errors/discord';
import { DiscordCapabilityImpl, type DiscordCapability } from '@/integrations/discord/capability';
import { ResponseRouter } from '@/integrations/discord/channel-registry/response-router';
import { DISCORD_MAX_LENGTH } from '@/integrations/discord/messages';
import { DELIVERY_TOKEN_MAX_LENGTH } from '@/integrations/discord/outbox-replay';
import { sendEnvelopeResponse } from '@/integrations/discord/response-sender';
import type { ChannelId } from '@/integrations/discord/types';
import type { OutboxItem } from '@/services';
import { decodeDeliveryCode, maxContentLengthForDeliveryCode } from '@/utils/delivery-code';

const TARGET = 'target-channel-456' as ChannelId;

describe('sendEnvelopeResponse', () => {
    let mockResponseRouter: ResponseRouter;
    let mockResolveEnvelopeTarget: ReturnType<typeof mock>;
    let mockSendText: ReturnType<typeof mock<DiscordCapability['sendText']>>;
    let discordCapability: Pick<DiscordCapability, 'sendText'>;

    /** Makes the router send `content` to `targetChannelId`. */
    function routeTo(targetChannelId: ChannelId, content: string, shouldSend = true): void {
        mockResolveEnvelopeTarget.mockResolvedValue({ targetChannelId, shouldSend, content });
    }

    /** A real capability over one channel, with Discord online or offline. */
    function realCapability(online: boolean) {
        let id = 0;
        const send = mock(async (_payload: { content: string, nonce: string, enforceNonce: boolean }) => ({ id: `message-${id++}` }));
        const fetch = mock(async () => ({ send }) as unknown as TextChannel);
        const enqueue = mock(async (_item: OutboxItem) => undefined);
        const capability = new DiscordCapabilityImpl({
            registry:      { isAvailable: mock(() => online) } as never,
            logger:        { warn: mock(), error: mock(), info: mock() },
            outboxBackend: { enqueue },
        });
        capability.setClient({ channels: { fetch } } as unknown as Client);
        return { capability, send, fetch, enqueue };
    }

    beforeEach(() => {
        mockLogger.info.mockClear();
        mockLogger.warn.mockClear();
        mockLogger.error.mockClear();
        mockResolveEnvelopeTarget = mock();
        mockResponseRouter = {
            resolveEnvelopeTarget: mockResolveEnvelopeTarget,
        } as unknown as ResponseRouter;
        mockSendText = mock<DiscordCapability['sendText']>(async () => ({ status: 'sent', messageIds: ['msg-123'], chunkCount: 1 }));
        discordCapability = { sendText: mockSendText };
    });

    // `mockLogger` is the suite-wide preload singleton shared by every test file, and
    // `bunfig.toml` randomizes file order. The missing-well-known-channel tests below
    // drive `logger.error`; leaving those calls recorded lets them surface in whichever
    // file happens to run next (seen as an order-dependent failure of perch-setup's
    // `not.toHaveBeenCalled()` sentinel test under `--seed 1072740724`).
    afterEach(() => {
        mockLogger.info.mockClear();
        mockLogger.warn.mockClear();
        mockLogger.error.mockClear();
    });

    test('a mapped kind with an origin sends to its start channel without well-known lookup', async () => {
        const getWellKnownChannel = mock(async () => null);
        const responseRouter = new ResponseRouter({ manager: { getWellKnownChannel } as never });
        const result = await sendEnvelopeResponse({
            envelopeId: 'origin-catchup',
            kind:       'catchup',
            channelId:  TARGET,
            text:       'Reply to the start channel',
            responseRouter,
            discordCapability,
        });
        expect(result).toStrictEqual({ kind: 'committed', disposition: 'sent', channelId: TARGET, messageIds: ['msg-123'] });
        expect(getWellKnownChannel).not.toHaveBeenCalled();
        expect(mockSendText).toHaveBeenCalledTimes(1);
    });

    test('sends the response router content to the resolved channel rather than the source text', async () => {
        routeTo(TARGET, 'Sanitized response');

        await sendEnvelopeResponse({
            envelopeId:     'env-routed-content',
            kind:           'catchup',
            text:           'Source response',
            responseRouter: mockResponseRouter,
            discordCapability,
        });

        expect(mockResolveEnvelopeTarget).toHaveBeenCalledWith('catchup', 'Source response', undefined);
        expect(mockSendText.mock.calls).toEqual([[TARGET, 'Sanitized response', { type: 'catch_up_output', queueOnDefinitiveFailure: true }]]);
    });

    test('passes channelId through to resolveEnvelopeTarget as the originChannelId', async () => {
        routeTo('origin-channel-123' as ChannelId, 'reply text');

        await sendEnvelopeResponse({
            envelopeId:     'env-3',
            kind:           'discord',
            channelId:      'origin-channel-123' as ChannelId,
            text:           'reply text',
            responseRouter: mockResponseRouter,
            discordCapability,
        });

        expect(mockResolveEnvelopeTarget).toHaveBeenCalledWith('discord', 'reply text', 'origin-channel-123');
    });

    test('throws InvariantViolationError for a discord kind with no channelId, without resolving', async () => {
        const error = await sendEnvelopeResponse({
            envelopeId:     'env-4',
            kind:           'discord',
            text:           'reply text',
            responseRouter: mockResponseRouter,
            discordCapability,
        }).catch(error_ => error_);

        expect(error).toBeInstanceOf(InvariantViolationError);
        expect((error as InvariantViolationError).context).toEqual({
            location: 'sendEnvelopeResponse', invariant: 'channelId is required for envelope kind: discord',
        });
        expect(mockResolveEnvelopeTarget).not.toHaveBeenCalled();
    });

    test('throws InvariantViolationError for a notification kind with no channelId', async () => {
        await expect(sendEnvelopeResponse({
            envelopeId:     'env-4b',
            kind:           'notification',
            text:           'notice text',
            responseRouter: mockResponseRouter,
            discordCapability,
        })).rejects.toThrow(InvariantViolationError);
    });

    test('a missing well-known channel for a catchup kind resolves to a skip that names it, no throw', async () => {
        mockResolveEnvelopeTarget.mockRejectedValue(new WellKnownChannelNotFoundError('catch-up'));

        const result = await sendEnvelopeResponse({
            envelopeId:     'env-5',
            kind:           'catchup',
            text:           'Digest text',
            responseRouter: mockResponseRouter,
            discordCapability,
        });

        expect(result).toStrictEqual({ kind: 'skipped', reason: 'Well-known channel #catch-up not configured' });
        expect(mockSendText).not.toHaveBeenCalled();
        expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({
            envelopeId:  'env-5', kind:        'catchup', channelType: 'catch-up',
            msg:         'Cannot route envelope response: well-known channel #catch-up not configured. Response skipped.',
        }));
    });

    test('a missing well-known channel for a perch kind resolves to a skip that names it', async () => {
        mockResolveEnvelopeTarget.mockRejectedValue(new WellKnownChannelNotFoundError('perch-time'));

        const result = await sendEnvelopeResponse({
            envelopeId:     'env-6',
            kind:           'perch',
            text:           'Perch report',
            responseRouter: mockResponseRouter,
            discordCapability,
        });

        expect(result).toStrictEqual({ kind: 'skipped', reason: 'Well-known channel #perch-time not configured' });
    });

    test('any other routing failure rejects', async () => {
        const failure = new Error('registry read failed');
        mockResolveEnvelopeTarget.mockRejectedValue(failure);

        await expect(sendEnvelopeResponse({
            envelopeId:     'env-route-error',
            kind:           'catchup',
            text:           'Digest text',
            responseRouter: mockResponseRouter,
            discordCapability,
        })).rejects.toBe(failure);
        expect(mockLogger.error).not.toHaveBeenCalled();
    });

    test('the @@NO_RESPONSE@@ sentinel resolves to a skip with reason no-response', async () => {
        routeTo(TARGET, '', false);

        const result = await sendEnvelopeResponse({
            envelopeId:     'env-7',
            kind:           'catchup',
            text:           'Nothing new. @@NO_RESPONSE@@',
            responseRouter: mockResponseRouter,
            discordCapability,
        });

        expect(result).toStrictEqual({ kind: 'skipped', reason: 'no-response' });
        expect(mockSendText).not.toHaveBeenCalled();
        expect(mockLogger.info).toHaveBeenCalledWith({
            envelopeId:   'env-7', kind:         'catchup', fullResponse: 'Nothing new. @@NO_RESPONSE@@',
            msg:          'Agent chose not to respond (@@NO_RESPONSE@@ sentinel detected)',
        });
    });

    test('a response queued in the outbox is committed as queued, with its outbox id', async () => {
        routeTo(TARGET, 'Digest text');
        mockSendText.mockResolvedValue({ status: 'queued', outboxId: 'outbox-1', mayBePosted: false, sentMessageIds: [], chunkCount: 1 });

        const result = await sendEnvelopeResponse({
            envelopeId:     'env-11',
            kind:           'catchup',
            text:           'Digest text',
            responseRouter: mockResponseRouter,
            discordCapability,
        });

        expect(result).toStrictEqual({ kind: 'committed', disposition: 'queued', channelId: TARGET, outboxIds: ['outbox-1'] });
    });

    test.each([
        ['unavailable', { status: 'unavailable', sentMessageIds: [], chunkCount: 1 }],
        ['failed', { status: 'failed', error: 'rejected', sentMessageIds: [], chunkCount: 1 }],
    ] as const)('rejects when the text send is %s, so that nothing is recorded as delivered', async (_status, sendResult) => {
        routeTo('perch-channel-1' as ChannelId, 'Perch report');
        mockSendText.mockResolvedValue({ ...sendResult, sentMessageIds: [] });

        await expect(sendEnvelopeResponse({
            envelopeId:     'env-13',
            kind:           'perch',
            text:           'Perch report',
            responseRouter: mockResponseRouter,
            discordCapability,
        })).rejects.toThrow(ResponseUnavailableError);
        expect(mockSendText).toHaveBeenCalledTimes(1);
    });

    test('rejects with the error of a text send that throws', async () => {
        const failure = new Error('outbox write failed');
        routeTo(TARGET, 'Digest text');
        mockSendText.mockRejectedValue(failure);

        await expect(sendEnvelopeResponse({
            envelopeId:     'env-throws',
            kind:           'catchup',
            text:           'Digest text',
            responseRouter: mockResponseRouter,
            discordCapability,
        })).rejects.toBe(failure);
    });

    test.each([
        ['discord', { type: 'agent_response', queueOnDefinitiveFailure: true }],
        ['perch', { type: 'perch_output', queueOnDefinitiveFailure: true }],
        ['catchup', { type: 'catch_up_output', queueOnDefinitiveFailure: true }],
        // A discard notice for this reply must not open another turn (#141).
        ['notification', { type: 'agent_response', queueOnDefinitiveFailure: true, origin: 'notification' }],
    ] as const)('a %s envelope sends with its own outbox type and origin', async (kind, options) => {
        routeTo('origin-channel-123' as ChannelId, 'reply text');

        await sendEnvelopeResponse({
            envelopeId:     'env-12',
            kind,
            channelId:      'origin-channel-123' as ChannelId,
            text:           'reply text',
            responseRouter: mockResponseRouter,
            discordCapability,
        });

        expect(mockSendText.mock.calls).toStrictEqual([['origin-channel-123' as ChannelId, 'reply text', options]]);
    });

    test('with a real capability, splits against the delivery-code budget and returns the message ids in send order', async () => {
        const content = 'a'.repeat(2500);
        const { capability, send } = realCapability(true);
        routeTo(TARGET, content);

        const result = await sendEnvelopeResponse({
            envelopeId:        'env-delivery-code-boundary',
            kind:              'catchup',
            text:              content,
            responseRouter:    mockResponseRouter,
            discordCapability: capability,
        });

        expect(result).toStrictEqual({ kind: 'committed', disposition: 'sent', channelId: TARGET, messageIds: ['message-0', 'message-1'] });
        const payloads = send.mock.calls.map(call => call[0]);
        expect(payloads).toHaveLength(2);
        expect(payloads.every(payload => payload.content.length <= DISCORD_MAX_LENGTH && payload.enforceNonce)).toBe(true);
        expect(payloads.map(payload => decodeDeliveryCode(payload.content))).toEqual(payloads.map(payload => payload.nonce));
        expect(new Set(payloads.map(payload => payload.nonce)).size).toBe(2);
    });

    test('a multi-part offline response persists one complete text row and returns one outbox ID', async () => {
        const content = 'a'.repeat(maxContentLengthForDeliveryCode('0'.repeat(DELIVERY_TOKEN_MAX_LENGTH), DISCORD_MAX_LENGTH) + 1);
        const { capability, fetch, enqueue } = realCapability(false);
        routeTo(TARGET, content);

        const result = await sendEnvelopeResponse({
            envelopeId:        'env-worst-case-budget',
            kind:              'catchup',
            text:              'original text',
            responseRouter:    mockResponseRouter,
            discordCapability: capability,
        });

        expect(enqueue).toHaveBeenCalledTimes(1);
        expect(result).toStrictEqual({ kind: 'committed', disposition: 'queued', channelId: TARGET, outboxIds: [enqueue.mock.calls[0][0].id] });
        expect(enqueue.mock.calls[0][0]).toMatchObject({ payload: { text: content }, type: 'catch_up_output' });
        expect(fetch).not.toHaveBeenCalled();
    });
});
