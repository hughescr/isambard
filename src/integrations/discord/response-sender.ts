import { logger } from '@hughescr/logger';
import type { DiscordCapability } from './capability';
import { type ResponseRouter, WellKnownChannelNotFoundError  } from './channel-registry';
import { type ChannelId } from './types';
import type { EnvelopeKind, SendOutcome } from '@/agent';
import { InvariantViolationError, ResponseUnavailableError } from '@/errors';
import type { OutboxItemType } from '@/services';

/**
 * Maps an envelope kind to the outbox item type used when queuing through a
 * {@link DiscordCapability} — `catchup`/`perch` kinds map to `catch_up_output`/`perch_output`;
 * every other envelope kind queues as a plain `agent_response`.
 */
function outboxTypeForEnvelopeKind(kind: EnvelopeKind): OutboxItemType {
    if(kind === 'catchup') {
        return 'catch_up_output';
    }
    if(kind === 'perch') {
        return 'perch_output';
    }
    return 'agent_response';
}

/**
 * One response is one outbox row; sendText owns ordered chunking and prefix progress. The price of
 * one row: a middle part that Discord refuses for good drops the parts after it too. And if the
 * outbox write fails after some parts went out, nothing is committed, so boot recovery can post
 * those parts again.
 */
async function sendViaCapability(
    discordCapability: Pick<DiscordCapability, 'sendText'>,
    targetChannelId:   ChannelId,
    content:           string,
    kind:              EnvelopeKind
): Promise<SendOutcome> {
    const result = await discordCapability.sendText(targetChannelId, content, {
        type: outboxTypeForEnvelopeKind(kind), queueOnDefinitiveFailure: true,
        // A discard notice for this reply must not open another turn (#141).
        ...(kind === 'notification' ? { origin: 'notification' } : {}),
    });
    if(result.status === 'sent') {
        return { kind: 'committed', disposition: 'sent', channelId: targetChannelId, messageIds: result.messageIds };
    }
    if(result.status === 'queued') {
        return { kind: 'committed', disposition: 'queued', channelId: targetChannelId, outboxIds: [result.outboxId] };
    }
    throw new ResponseUnavailableError();
}

/**
 * Configuration for {@link sendEnvelopeResponse}.
 */
interface SendEnvelopeResponseConfig {
    /** Id of the envelope this response answers, for logging only. */
    envelopeId:        string
    /** The envelope kind that produced this response — drives routing via {@link ResponseRouter.resolveEnvelopeTarget}. */
    kind:              EnvelopeKind
    /** The envelope's origin channel; required for `discord`/`notification` kinds. */
    channelId?:        ChannelId
    /** The response text to send. */
    text:              string
    /** Response router for routing decisions. */
    responseRouter:    ResponseRouter
    /** Sends the whole response as one ordered text send, or queues it in the outbox. */
    discordCapability: Pick<DiscordCapability, 'sendText'>
}

/**
 * Sends the response to a conductor envelope, in the form that `Conductor.deliver` takes from its
 * `send` callback. The caller already knows the envelope's `kind`, and there is no discord.js
 * `Message` to reply to or thread through: the response goes directly to the resolved channel, as
 * one ordered text send backed by the outbox.
 *
 * A `discord`/`notification` kind with no `channelId` is a programming error (there is no origin
 * to route to) and throws {@link InvariantViolationError} rather than silently dropping the
 * response. An origin wins even for mapped kinds; a missing well-known channel for
 * `catchup`/`perch`/`wrapup` has no channel to fall back to, so
 * it resolves to `skipped`; `@@NO_RESPONSE@@` also resolves to `skipped` with reason `no-response`.
 *
 * @param config - See {@link SendEnvelopeResponseConfig}.
 * @returns A committed outcome with the message ids (sent) or the one outbox id (queued), or a skip.
 * @throws ResponseUnavailableError when the response reached neither Discord nor the outbox. The
 *   conductor then records nothing, so a later boot replays it.
 */
export async function sendEnvelopeResponse(config: SendEnvelopeResponseConfig): Promise<SendOutcome> {
    const { envelopeId, kind, channelId, text, responseRouter, discordCapability } = config;

    if((kind === 'discord' || kind === 'notification') && channelId === undefined) {
        throw new InvariantViolationError('sendEnvelopeResponse', `channelId is required for envelope kind: ${kind}`);
    }

    let resolved: { targetChannelId: ChannelId, shouldSend: boolean, content: string };
    try {
        resolved = await responseRouter.resolveEnvelopeTarget(kind, text, channelId);
    } catch (routeError: unknown) {
        if(routeError instanceof WellKnownChannelNotFoundError) {
            logger.error({
                error:       routeError,
                envelopeId,
                kind,
                channelType: routeError.context.channelType,
                msg:         `Cannot route envelope response: well-known channel #${routeError.context.channelType} not configured. Response skipped.`,
            });
            return { kind: 'skipped', reason: `Well-known channel #${routeError.context.channelType} not configured` };
        }
        throw routeError;
    }

    if(!resolved.shouldSend) {
        logger.info({
            envelopeId,
            kind,
            fullResponse: text,
            msg:          'Agent chose not to respond (@@NO_RESPONSE@@ sentinel detected)',
        });
        return { kind: 'skipped', reason: 'no-response' };
    }

    return sendViaCapability(discordCapability, resolved.targetChannelId, resolved.content, kind);
}
