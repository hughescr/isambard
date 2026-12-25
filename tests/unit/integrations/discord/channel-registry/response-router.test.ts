import { describe, it, expect, beforeEach, mock } from 'bun:test';
import type { ChannelRegistryManager } from '../../../../../src/integrations/discord/channel-registry/manager';
import { ENVELOPE_KIND_TO_CHANNEL, ResponseRouter } from '../../../../../src/integrations/discord/channel-registry/response-router';
import { NO_RESPONSE_SENTINEL } from '../../../../../src/integrations/discord/channel-registry/sentinel';
import { createChannelId } from '../../../../../src/integrations/discord/types';
import { EVERY_ENVELOPE_KIND } from '../../../../helpers/envelope-kinds';
import { WellKnownChannelNotFoundError } from '@/errors';

describe('ResponseRouter', () => {
    let router: ResponseRouter;
    let mockManager: ChannelRegistryManager;

    const ORIGIN_CHANNEL = createChannelId('origin-123');
    const CATCHUP_CHANNEL = createChannelId('catchup-456');
    const PERCH_CHANNEL = createChannelId('perch-789');
    const FALLBACK_CHANNEL = createChannelId('fallback-999');

    beforeEach(() => {
        // Create minimal mocks with just the methods we need
        mockManager = {
            wellKnownChannelId: mock(() => undefined),
        } as unknown as ChannelRegistryManager;

        router = new ResponseRouter({
            manager: mockManager,
        });
    });

    describe('routeToFallback', () => {
        it('should route to the fallback channel and set isFallback=true', async () => {
            mockManager.wellKnownChannelId = mock(() => FALLBACK_CHANNEL);

            const result = await router.routeToFallback('Operator notification');

            expect(mockManager.wellKnownChannelId).toHaveBeenCalledWith('fallback');
            expect(result.targetChannelId).toBe(FALLBACK_CHANNEL);
            expect(result.shouldSend).toBe(true);
            expect(result.content).toBe('Operator notification');
            expect(result.isFallback).toBe(true);
        });

        it('should pass sentinel-free content through without trimming it', async () => {
            mockManager.wellKnownChannelId = mock(() => FALLBACK_CHANNEL);

            const result = await router.routeToFallback('  padded notice \n');

            expect(result.shouldSend).toBe(true);
            expect(result.content).toBe('  padded notice \n');
        });

        it('should process sentinel in content', async () => {
            mockManager.wellKnownChannelId = mock(() => FALLBACK_CHANNEL);

            const result = await router.routeToFallback(`${NO_RESPONSE_SENTINEL} Silent`);

            expect(result.shouldSend).toBe(false);
            expect(result.content).toBe('Silent');
            expect(result.isFallback).toBe(true);
        });

        it('should throw WellKnownChannelNotFoundError when no fallback channel is configured', async () => {
            mockManager.wellKnownChannelId = mock(() => undefined);

            await expect(router.routeToFallback('Notification')).rejects.toThrow(WellKnownChannelNotFoundError);
        });
    });

    describe('ENVELOPE_KIND_TO_CHANNEL', () => {
        it('maps catchup, perch and wrapup envelope kinds to their well-known channels, and nothing else', () => {
            expect(ENVELOPE_KIND_TO_CHANNEL).toEqual({
                catchup: 'catch-up',
                perch:   'perch-time',
                wrapup:  'perch-time',
            });
        });
    });

    describe('resolveDeliveryTarget', () => {
        it('uses the recorded origin ahead of each mapped channel without consulting the registry', () => {
            for(const kind of ['catchup', 'perch', 'wrapup'] as const) {
                expect(router.resolveDeliveryTarget({ kind, channelId: ORIGIN_CHANNEL })).toEqual({ kind: 'origin', channelId: ORIGIN_CHANNEL });
            }
            expect(mockManager.wellKnownChannelId).not.toHaveBeenCalled();
        });

        it('classifies every kind without an origin explicitly', () => {
            for(const kind of EVERY_ENVELOPE_KIND) {
                const channel = ENVELOPE_KIND_TO_CHANNEL[kind];
                expect(router.resolveDeliveryTarget({ kind })).toEqual(channel === undefined
                    ? { kind: 'fallback' }
                    : { kind: 'well-known', channel });
            }
            expect(mockManager.wellKnownChannelId).not.toHaveBeenCalled();
        });
    });

    describe('resolveEnvelopeTarget', () => {
        it('routes a mapped kind with an origin to the origin, not the well-known channel', async () => {
            const result = await router.resolveEnvelopeTarget('catchup', 'Reply', ORIGIN_CHANNEL);
            expect(result).toEqual({ targetChannelId: ORIGIN_CHANNEL, shouldSend: true, content: 'Reply' });
            expect(mockManager.wellKnownChannelId).not.toHaveBeenCalled();
        });

        it('routes a channel-less wrapup to perch-time', async () => {
            mockManager.wellKnownChannelId = mock(() => PERCH_CHANNEL);
            const result = await router.resolveEnvelopeTarget('wrapup', 'Wrapup');
            expect(mockManager.wellKnownChannelId).toHaveBeenCalledWith('perch-time');
            expect(result.targetChannelId).toBe(PERCH_CHANNEL);
        });

        it('resolves a catchup envelope to the catch-up well-known channel', async () => {
            mockManager.wellKnownChannelId = mock(() => CATCHUP_CHANNEL);

            const result = await router.resolveEnvelopeTarget('catchup', 'Here is the digest');

            expect(mockManager.wellKnownChannelId).toHaveBeenCalledWith('catch-up');
            expect(result.targetChannelId).toBe(CATCHUP_CHANNEL);
            expect(result.shouldSend).toBe(true);
            expect(result.content).toBe('Here is the digest');
        });

        it('resolves a perch envelope to the perch-time well-known channel', async () => {
            mockManager.wellKnownChannelId = mock(() => PERCH_CHANNEL);

            const result = await router.resolveEnvelopeTarget('perch', 'Perch report');

            expect(mockManager.wellKnownChannelId).toHaveBeenCalledWith('perch-time');
            expect(result.targetChannelId).toBe(PERCH_CHANNEL);
            expect(result.content).toBe('Perch report');
        });

        it('applies @@NO_RESPONSE@@ sentinel processing exactly like routeResponse', async () => {
            mockManager.wellKnownChannelId = mock(() => CATCHUP_CHANNEL);

            const result = await router.resolveEnvelopeTarget('catchup', `Nothing new. ${NO_RESPONSE_SENTINEL}`);

            expect(result.shouldSend).toBe(false);
            expect(result.content).toBe('Nothing new.');
        });

        it('throws WellKnownChannelNotFoundError when the catchup channel is missing, with no fallback attempt', async () => {
            mockManager.wellKnownChannelId = mock(() => undefined);

            await expect(router.resolveEnvelopeTarget('catchup', 'text')).rejects.toThrow(WellKnownChannelNotFoundError);
            expect(mockManager.wellKnownChannelId).toHaveBeenCalledTimes(1);
            expect(mockManager.wellKnownChannelId).toHaveBeenCalledWith('catch-up');
        });

        it('throws WellKnownChannelNotFoundError when the perch channel is missing', async () => {
            mockManager.wellKnownChannelId = mock(() => undefined);

            await expect(router.resolveEnvelopeTarget('perch', 'text')).rejects.toThrow(WellKnownChannelNotFoundError);
        });

        it('routes a discord-kind envelope to the given originChannelId', async () => {
            const result = await router.resolveEnvelopeTarget('discord', 'reply text', ORIGIN_CHANNEL);

            expect(mockManager.wellKnownChannelId).not.toHaveBeenCalled();
            expect(result.targetChannelId).toBe(ORIGIN_CHANNEL);
            expect(result.shouldSend).toBe(true);
            expect(result.content).toBe('reply text');
        });

        it('routes a notification-kind envelope to the given originChannelId', async () => {
            const result = await router.resolveEnvelopeTarget('notification', 'notice text', ORIGIN_CHANNEL);

            expect(result.targetChannelId).toBe(ORIGIN_CHANNEL);
        });

        it('throws InvariantViolationError for a discord-kind envelope with no originChannelId', async () => {
            await expect(router.resolveEnvelopeTarget('discord', 'reply text')).rejects.toMatchObject({
                context: {
                    location:  'resolveEnvelopeTarget',
                    invariant: 'originChannelId is required for envelope kind: discord',
                },
            });
        });

        it('throws InvariantViolationError for a notification-kind envelope with no originChannelId', async () => {
            await expect(router.resolveEnvelopeTarget('notification', 'notice text')).rejects.toMatchObject({
                context: {
                    location:  'resolveEnvelopeTarget',
                    invariant: 'originChannelId is required for envelope kind: notification',
                },
            });
        });
    });
});
