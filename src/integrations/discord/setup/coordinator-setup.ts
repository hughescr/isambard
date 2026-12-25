import { logger } from '@hughescr/logger';
import type { Message } from 'discord.js';
import type { DiscordCapability } from '../capability';
import type { ResponseRouter } from '../channel-registry';
import type { InboxManager } from '../inbox';
import { MessageCoordinator } from '../message-coordinator';
import { sendEnvelopeResponse } from '../response-sender';
import { createChannelId, type ExchangeSpeaker } from '../types';
import { createConductorProcessor, type DiscordEnvelopeDeps } from './conductor-processor';
import {
    type ActivityLogger, type ContextBuilder, type ConversationSession, generateText
} from '@/agent';
import { resolveTimezone } from '@/utils';

/**
 * Parameters for setting up coordinator integration: the opened conversation session, and what the
 * bot adds. `createConductorProcessor` makes the coordinator's processor from the session, and
 * `onResponse` delivers through its `conductor.deliver`, which refuses a second delivery of the same
 * envelope, also across a restart.
 */
interface SetupCoordinatorParams extends Pick<ConversationSession, 'conductor' | 'contextPolicy' | 'timeHeader'> {
    responseRouter:    ResponseRouter
    addRecentMessage?: (content: string, author: ExchangeSpeaker) => void
    activityLogger?:   ActivityLogger
    discordCapability: DiscordCapability
    /**
     * Advances each channel's HANDLED watermark (`recordHandled`) once a batch's envelope has
     * finished being handled (sent, `@@NO_RESPONSE@@` skip, or outbox-queued).
     */
    inboxManager?:     InboxManager
    envelopeProvider:  DiscordEnvelopeDeps
    /** `createConductorProcessor`'s own dependency. */
    contextBuilder?:   Pick<ContextBuilder, 'loadUserTimezone' | 'loadUserMemories'>
}

/**
 * The message with the highest ID per channel: the one to which the HANDLED watermark of the channel
 * advances. A batch normally has one channel.
 */
function newestMessagePerChannel(batch: Message[]): Map<string, Message> {
    const newest = new Map<string, Message>();
    for(const message of batch) {
        const existing = newest.get(message.channelId);
        // Stryker disable next-line llm: Map.get returns Message or undefined, and every Message object is truthy, so both guards are equivalent.
        if(!existing || BigInt(message.id) > BigInt(existing.id)) {
            newest.set(message.channelId, message);
        }
    }
    return newest;
}

/**
 * Creates the message coordinator of the conversation session. A response is delivered under the ID of
 * its envelope, not of a Discord message, because one batch can hold several messages.
 *
 * A response that the outbox holds counts as delivered: the outbox sends it later, and without the
 * record in the journal the next boot would send a second copy. The HANDLED watermarks advance after
 * every response, also one that was queued, skipped (`@@NO_RESPONSE@@`) or not delivered: the message
 * was answered and must not be replayed.
 */
export function setupCoordinatorIntegration(params: SetupCoordinatorParams): MessageCoordinator {
    const {
        conductor, contextPolicy, timeHeader,
        responseRouter, discordCapability, envelopeProvider, contextBuilder, inboxManager,
    } = params;

    async function deliverAndMark(
        response: string,
        envelopeId: string | undefined,
        discordMessage: Message,
        batch: Message[]
    ): Promise<void> {
        // Stryker disable next-line llm: envelopeId is string or undefined, never null, so strict and loose undefined checks are equivalent.
        if(envelopeId === undefined) {
            logger.warn({ msg: 'Conductor response has no envelopeId — cannot deliver idempotently, skipping send' });
            return;
        }

        try {
            await conductor.deliver(envelopeId, () => sendEnvelopeResponse({
                envelopeId,
                kind:      'discord',
                channelId: createChannelId(discordMessage.channelId),
                text:      response,
                responseRouter,
                discordCapability,
            }));
        } catch (err) {
            logger.error({ err, envelopeId, msg: 'Conductor response delivery failed' });
        }

        // A settled response advances each channel's watermark even when delivery queued or skipped.
        // The writes need no order here: the coordinator starts a channel's next turn only after this
        // one is recorded, and CheckpointManager.updateHandled never moves a watermark back.
        if(inboxManager) {
            await Promise.all([...newestMessagePerChannel(batch)].map(async ([channelId, message]) => {
                try {
                    await inboxManager.recordHandled(createChannelId(channelId), message.id, message.createdAt.toISOString());
                } catch (err) {
                    logger.warn({ err, channelId, msg: 'Failed to record handled watermark' });
                }
            }));
        }
    }

    function logExchange(response: string, discordMessage: Message): void {
        if(!params.activityLogger) {
            return;
        }
        const userContent = discordMessage.content;
        const actLogger = params.activityLogger;
        void (async () => {
            try {
                let summary = 'Discord exchange in channel';
                const generated = await generateText(
                    `Summarize this Discord exchange in one sentence (max 30 words):\nUser: ${userContent.slice(0, 500)}\nIzzy: ${response.slice(0, 500)}`
                );
                if(generated) {
                    summary = generated;
                }
                await actLogger.log({ type: 'discord-exchange', summary });
            } catch (err) {
                logger.warn({ err, channelId: discordMessage.channelId, msg: 'Activity log failed for Discord exchange' });
            }
        })();
    }

    return new MessageCoordinator({
        processor: createConductorProcessor({
            conductor,
            contextPolicy,
            timeHeader,
            envelopeProvider,
            contextBuilder: contextBuilder!,
            resolveTimezone,
            logger,
        }),
        debounceMs: 250,
        onResponse: async (result, discordMessage, batch) => {
            if(result.response) {
                params.addRecentMessage?.(result.response, 'izzy');
                await deliverAndMark(result.response, result.envelopeId, discordMessage, batch);
                logExchange(result.response, discordMessage);
            }
        },
    });
}
