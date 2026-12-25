import { logger } from '@hughescr/logger';
import type { Client, Message } from 'discord.js';
import {
    type ChannelRegistryManager,
    discoverAllChannels,
    setupChannelEventHandlers,
    type DMTracker
} from '../channel-registry';
import { createMessageHandler, type PerchRoutingDeps } from '../handlers';
import type { InboxManager } from '../inbox';
import type { IngressGate } from '../ingress-gate';
import type { MessageCoordinator } from '../message-coordinator';
import { createUserId, createChannelId, createGuildId, type ExchangeSpeaker } from '../types';
import { type AnswerClassifier, type QuestionRegistry } from '@/agent';
import { safeAsyncHandler } from '@/utils';

/**
 * Lets the channel registry follow the channels that exist: stores the new ones, now and later, and
 * looks up the direct messages that have no name yet. Nothing waits for that lookup; each part logs
 * its own failures. Call it once, when the client is ready.
 */
export function initializeChannelRegistry(client: Client, channelRegistry: ChannelRegistryManager): void {
    setupChannelEventHandlers(client, channelRegistry);
    discoverAllChannels(client, channelRegistry);
    void channelRegistry.lookUpDirectChannels();
}

/**
 * Parameters for setting up message processing.
 */
interface SetupMessageProcessingParams {
    client:           Client
    readyClient:      Client
    channelRegistry:  ChannelRegistryManager
    addRecentMessage: (content: string, author: ExchangeSpeaker) => void
    /** Read for each message that the gate lets pass: it can exist later than the handler. */
    coordinator:      MessageCoordinator
    questionRegistry: QuestionRegistry
    answerClassifier: AnswerClassifier
    inboxManager:     InboxManager | undefined
    dmTracker:        DMTracker
    /** Forwarded to `createMessageHandler` — gates live messages during boot. */
    ingressGate:      IngressGate<Message>
    /** Forwarded to `createMessageHandler` — routes a well-known `perch-time` channel message to the perch conductor instead of `coordinator`. Omitted whenever no perch conductor exists (or a rejected/omitted perch `open()`). Read for each message, like `coordinator`. */
    perch?:           PerchRoutingDeps
}

/**
 * Sets up message processing by registering the messageCreate handler. The bot calls it before the
 * sessions open: the ingress gate holds the messages until then.
 *
 * @param params - Configuration for message processing
 */
export function setupMessageProcessing(params: SetupMessageProcessingParams): void {
    const {
        client,
        readyClient,
        channelRegistry,
        addRecentMessage,
        questionRegistry,
        answerClassifier,
        inboxManager,
        dmTracker,
        ingressGate,
    } = params;

    client.on('messageCreate', safeAsyncHandler(createMessageHandler({
        botUserId: createUserId(readyClient.user!.id),
        channelRegistry,
        addRecentMessage,
        get coordinator() { return params.coordinator; },
        questionRegistry,
        answerClassifier,
        inboxManager,
        dmTracker,
        ingressGate,
        get perch() { return params.perch; },
    }), logger, 'messageCreate handler'));
}

/**
 * Sets up channel cleanup event handlers for the Discord client.
 *
 * @param params - Configuration for channel cleanup
 */
export function setupChannelCleanupHandlers(params: {
    client:          Client
    coordinator:     MessageCoordinator | undefined
    channelRegistry: ChannelRegistryManager
}): void {
    const { client, coordinator, channelRegistry } = params;

    // Register channel cleanup event handlers (if coordinator exists)
    // channelDelete: Clean up coordinator state when a channel is deleted
    client.on('channelDelete', (channel) => {
        const channelUnknown: unknown = channel;
        if(!(typeof channelUnknown === 'object' && channelUnknown !== null && 'id' in channelUnknown)) {
            return;
        }

        const channelId = createChannelId(channel.id);
        if(coordinator) {
            coordinator.removeChannel(channelId);
        }
    });

    // guildDelete: Clean up coordinator state for all channels in a guild when bot leaves. By now the
    // client has forgotten the channels of the guild, so their ids come from the database.
    client.on('guildDelete', safeAsyncHandler(async (guild) => {
        coordinator?.removeGuildChannels(channelRegistry.channelIdsInScope(createGuildId(guild.id)));
    }, logger, 'guildDelete handler'));
}
