import type { Logger } from '@hughescr/logger';
import type { DiscordCapability } from '../capability';
import type { ResponseRouter } from '../channel-registry';
import { sendEnvelopeResponse } from '../response-sender';
import type { Conductor, DeliverableEnvelope, SendOutcome, TurnResult, WakeTurnDelivery } from '@/agent';

/** First line of `text`, for the default `task` fallback prefix's summary excerpt. */
function firstLine(text: string): string {
    // String#split always returns at least one element, including for an empty string.
    return text.split('\n')[0]!;
}

/** Default {@link CreateWakeTurnDeliveryParams.fallbackPrefix}: distinct wording for a `notification` bridge reply vs. an unrouted `task` wake-turn reply. */
function defaultFallbackPrefix(envelope: DeliverableEnvelope): string {
    if(envelope.kind === 'notification') {
        return 'Reply to a host notification:\n';
    }
    return `Background work finished (${firstLine(envelope.text)}) — no origin channel was recorded, so this landed here:\n`;
}

/** Dependencies for {@link createWakeTurnDelivery}. */
export interface CreateWakeTurnDeliveryParams {
    conductor:         Pick<Conductor, 'deliver'>
    responseRouter:    ResponseRouter
    /** Forwarded to every `sendEnvelopeResponse` call unchanged. */
    discordCapability: DiscordCapability
    logger:            Pick<Logger, 'warn' | 'error'>
    /** Overrides the prefix of a reply in the fallback channel; defaults to {@link defaultFallbackPrefix}. */
    fallbackPrefix?:   (envelope: DeliverableEnvelope) => string
}

/**
 * Builds the delivery callback wired to `setWakeTurnDelivery` of a session and
 * `NotificationBridge.attachReplyDelivery`. A reply goes to the channel that the envelope names, or
 * else to the well-known channel of its kind. Only a kind that has no well-known channel in the
 * router goes to the fallback channel, with a prefix that explains it. When the kind has one but
 * nobody has set it, the reply is skipped, even if there is a fallback channel.
 */
export function createWakeTurnDelivery(params: CreateWakeTurnDeliveryParams): WakeTurnDelivery {
    const { conductor, responseRouter, discordCapability, logger, fallbackPrefix } = params;

    /** Delivers once through the conductor; a failure is logged and never thrown to the caller. */
    async function deliverViaConductor(envelope: DeliverableEnvelope, send: () => Promise<SendOutcome>): Promise<void> {
        try {
            await conductor.deliver(envelope.id, send);
        } catch (err) {
            logger.error({ err, envelopeId: envelope.id, kind: envelope.kind }, 'Wake turn response delivery failed');
        }
    }

    async function deliverToKnownTarget(envelope: DeliverableEnvelope, text: string): Promise<void> {
        await deliverViaConductor(envelope, async () => {
            return sendEnvelopeResponse({
                envelopeId: envelope.id,
                kind:       envelope.kind,
                channelId:  envelope.channelId,
                text,
                responseRouter,
                discordCapability,
            });
        });
    }

    async function deliverToFallback(envelope: DeliverableEnvelope, text: string): Promise<void> {
        const prefixedText = (fallbackPrefix ?? defaultFallbackPrefix)(envelope) + text;
        await deliverViaConductor(envelope, async () => {
            const routing = await responseRouter.routeToFallback(prefixedText);
            return sendEnvelopeResponse({
                envelopeId: envelope.id,
                kind:       envelope.kind,
                channelId:  routing.targetChannelId,
                text:       prefixedText,
                responseRouter,
                discordCapability,
            });
        });
    }

    return async function deliverWakeTurn(envelope: DeliverableEnvelope, result: TurnResult): Promise<void> {
        // Only a completed turn carries a reply (failed/interrupted/withdrawn all have response: null).
        // Stryker disable next-line llm: response is a string on the completed arm, so `=== ''` and `!response` are equivalent there.
        if(result.status !== 'completed' || result.response === '') {
            return;
        }
        const text = result.response;
        const target = responseRouter.resolveDeliveryTarget(envelope);
        switch(target.kind) {
            case 'origin':
            case 'well-known': {
                await deliverToKnownTarget(envelope, text);
                return;
            }
            case 'fallback': {
                await deliverToFallback(envelope, text);
            }
        }
    };
}
