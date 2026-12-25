import type { ChannelId } from '../types';
import type { ChannelRegistryManager } from './manager';
import type { WellKnownChannel } from './types';
import { processResponse, type EnvelopeKind, type Envelope } from '@/agent';
import { InvariantViolationError, WellKnownChannelNotFoundError } from '@/errors';

export interface RoutingResult {
    /** The channel to send the response to */
    targetChannelId: ChannelId
    /** Whether to actually send (false if sentinel detected) */
    shouldSend:      boolean
    /** The cleaned response content */
    content:         string
    /** Whether we fell back to DM due to missing channel */
    isFallback:      boolean
    /** Error message if fallback was needed */
    fallbackReason?: string
}

interface ResponseRouterConfig {
    manager: ChannelRegistryManager
}

/** Well-known targets for channel-less conductor envelopes; an explicit origin always wins. */
export const ENVELOPE_KIND_TO_CHANNEL: Partial<Record<EnvelopeKind, WellKnownChannel>> = {
    catchup: 'catch-up',
    perch:   'perch-time',
    wrapup:  'perch-time',
};

/** Classification only; the caller owns well-known lookup and fallback delivery. */
export type EnvelopeDeliveryTarget
    = | { kind: 'origin', channelId: ChannelId }
      | { kind: 'well-known', channel: WellKnownChannel }
      | { kind: 'fallback' };

/** Result of {@link ResponseRouter.resolveEnvelopeTarget}. */
export interface EnvelopeRoutingResult {
    /** The channel to send the response to */
    targetChannelId: ChannelId
    /** Whether to actually send (false if sentinel detected) */
    shouldSend:      boolean
    /** The cleaned response content */
    content:         string
}

export class ResponseRouter {
    constructor(private readonly config: ResponseRouterConfig) {}

    /** Classifies without I/O: start channel, then well-known kind, then caller-managed fallback. */
    resolveDeliveryTarget(envelope: Pick<Envelope, 'kind' | 'channelId'>): EnvelopeDeliveryTarget {
        if(envelope.channelId !== undefined) {
            return { kind: 'origin', channelId: envelope.channelId };
        }
        const channel = ENVELOPE_KIND_TO_CHANNEL[envelope.kind];
        return channel === undefined ? { kind: 'fallback' } : { kind: 'well-known', channel };
    }

    /** The channel that holds a role now; throws {@link WellKnownChannelNotFoundError} when none does. */
    private wellKnownChannelId(role: WellKnownChannel): ChannelId {
        const channelId = this.config.manager.wellKnownChannelId(role);
        if(channelId === undefined) {
            throw new WellKnownChannelNotFoundError(role);
        }
        return channelId;
    }

    /**
     * Finds the channel of a conductor response, and takes the `@@NO_RESPONSE@@` sentinel out of its
     * text. It never uses the fallback channel: without an origin or a well-known channel for `kind`
     * it throws, and the caller must handle the fallback itself.
     *
     * @throws {WellKnownChannelNotFoundError} If no channel has the role that `kind` maps to
     */
    async resolveEnvelopeTarget(
        kind: EnvelopeKind,
        response: string,
        originChannelId?: ChannelId
    ): Promise<EnvelopeRoutingResult> {
        const { shouldSend, content } = processResponse(response);

        const target = this.resolveDeliveryTarget({ kind, channelId: originChannelId });
        switch(target.kind) {
            case 'origin': {
                return { targetChannelId: target.channelId, shouldSend, content };
            }
            case 'well-known': {
                return { targetChannelId: this.wellKnownChannelId(target.channel), shouldSend, content };
            }
            case 'fallback': {
                throw new InvariantViolationError('resolveEnvelopeTarget', `originChannelId is required for envelope kind: ${kind}`);
            }
        }
    }

    /**
     * Routes an operator notification directly to the configured fallback channel.
     *
     * @param content - The notification content to send
     * @returns Routing result targeting the fallback channel, or throws WellKnownChannelNotFoundError
     *          if no fallback channel is configured.
     */
    async routeToFallback(content: string): Promise<RoutingResult> {
        const { shouldSend, content: processedContent } = processResponse(content);

        return {
            targetChannelId: this.wellKnownChannelId('fallback'),
            shouldSend,
            content:         processedContent,
            isFallback:      true,
        };
    }
}
