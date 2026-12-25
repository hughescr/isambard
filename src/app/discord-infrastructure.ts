import type { Database } from 'bun:sqlite';
import { logger } from '@hughescr/logger';
import type { Client } from 'discord.js';
import type { DiscordConfig } from '@/config';
import {
    createDiscordClient,
    ChannelRegistryBackend,
    ChannelRegistryManager,
    createMessageFetcher,
    createMessageSummarizer,
    createMessageSearchService,
    CheckpointManager,
    InboxManager,
    type ChannelRegistryManager as ChannelRegistryManagerType,
    type MessageFetcher,
    type MessageSummarizer,
    type MessageSearchService,
    type InboxManager as InboxManagerType
} from '@/integrations/discord';
import type { OperationalStateStore } from '@/storage';

/**
 * Options for creating Discord infrastructure.
 */
interface DiscordInfrastructureOptions {
    /** Discord configuration (bot token, home guild, etc.) */
    discordConfig:         DiscordConfig
    /** The open database; the channel registry backend keeps its records in it */
    db:                    Database
    /** Operational-state store for the inbox checkpoint manager */
    operationalStateStore: OperationalStateStore
    /** Optional construction owner; called as soon as the client is acquired. */
    onClientCreated?:      (client: Client) => void
}

/**
 * Discord infrastructure components.
 */
interface DiscordInfrastructure {
    /** Discord.js client (not logged in yet) */
    discordClient:        Client
    /** Channel registry manager for tracking Discord channels */
    channelRegistry:      ChannelRegistryManagerType
    /** Message search service for fetching Discord message history */
    messageSearchService: MessageSearchService
    /** Inbox manager for tracking unread messages */
    inboxManager:         InboxManagerType
}

/**
 * Creates the Discord client and what is built directly on it: the channel registry, the message
 * search and the inbox. The client is NOT logged in; the caller does that when it is ready.
 *
 * @throws If any component fails to initialize
 */
export function createDiscordInfrastructure(options: DiscordInfrastructureOptions): DiscordInfrastructure {
    const { discordConfig, db, operationalStateStore, onClientCreated } = options;

    // Create Discord client early (shared with bot and channel registry)
    const discordClient = createDiscordClient(discordConfig);
    let ownershipRegistered = false;
    try {
        // Stryker disable next-line llm: options.onClientCreated is a function or absent, so the optional call and the && form skip it for exactly the same values and invoke it identically otherwise
        onClientCreated?.(discordClient);
        ownershipRegistered = onClientCreated !== undefined;
        // Create channel registry (REQUIRED - bot cannot start without it)
        // Must be created after Discord client since it fetches channel info from Discord API
        const channelRegistryBackend = new ChannelRegistryBackend(db);
        const channelRegistry = new ChannelRegistryManager({
            backend:     channelRegistryBackend,
            homeGuildId: discordConfig.homeGuildId,
            client:      discordClient,
        });

        // Create message history components
        const messageFetcher: MessageFetcher = createMessageFetcher(discordClient);
        const messageSummarizer: MessageSummarizer = createMessageSummarizer({});

        // Create message search service
        const messageSearchService: MessageSearchService = createMessageSearchService({
            fetcher:    messageFetcher,
            summarizer: messageSummarizer,
        });

        logger.info('Discord message history enabled');

        // Create checkpoint manager for inbox
        const checkpointManager = new CheckpointManager({ store: operationalStateStore });

        // Create inbox manager with channel registry
        const inboxManager: InboxManagerType = new InboxManager({
            checkpointManager,
            messageSearchService,
            channelRegistry,
            config: discordConfig.inbox,  // Optional inbox config from Discord config
        });

        logger.info('Inbox system initialized');

        return {
            discordClient,
            channelRegistry,
            messageSearchService,
            inboxManager,
        };
    } catch (error) {
        // Ownership has not reached the caller. Do not mask the constructor error
        // if discord.js also fails while releasing the partially built client.
        if(!ownershipRegistered) {
            void Promise.resolve().then(() => discordClient.destroy()).catch(() => {
                /* Preserve the constructor error, including synchronous destroy failures. */
            });
        }
        throw error;
    }
}
