import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import type { Client } from 'discord.js';
import { createMemoryMCPServer, createDiscordMCPServer, createDiscordInboxMCPServer, createBskyMCPServer, createBrowserMCPServer, createCaldavMCPServer, createWikipediaMCPServer, createContactsMCPServer, createPersonContextMCPServer, createMediaMCPServer, createHealthMCPServer, createZoteroMCPServer, type QuestionRegistry, type PersonHistoryCoordinator, type SessionMcpServers, type SessionRole } from '@/agent';
import { BskyCheckpointManager } from '@/integrations/bsky';
import { DMTracker, splitMessage, withDiscordRetry, buildQuestionButtons, type DiscordCapability, type MessageSearchService, type ChannelRegistryManager, type InboxManager } from '@/integrations/discord';
import type { ServiceHealthRegistry, ReconnectionLoop } from '@/services';
import type { MemoryToolBackend, OperationalStateStore, PersonAllowlist } from '@/storage';

/** What the tool servers are built from, grouped by server. A server whose group is absent is not built. */
export interface MCPServersOptions {
    /** Where the tools read whether the service that they need is up, and what the health server reports. */
    healthRegistry:        ServiceHealthRegistry
    /** Keeps the position up to which Izzy has read Bluesky. */
    operationalStateStore: OperationalStateStore
    memory:                { backend: MemoryToolBackend } & Parameters<typeof createMemoryMCPServer>[1]
    /** For the Discord server and the inbox server. */
    discord: {
        client:               Client
        messageSearchService: MessageSearchService
        /** Sends plain text, which it queues (does not lose) while Discord is unavailable. */
        capability:           Pick<DiscordCapability, 'isReady' | 'sendText'>
        /** Sends what is never queued. Shared by every session, so that shutdown can stop all its sends at once. */
        verifiedSender:       Parameters<typeof createDiscordMCPServer>[0]['verifiedSender']
        questionRegistry:     QuestionRegistry
        channelRegistry:      ChannelRegistryManager
        inboxManager:         InboxManager
        /** For the local timestamps in message history. The servers outlive a turn, so this cannot be a user's own zone. */
        timezone:             string
        personAllowlist?:     PersonAllowlist
        reconnectionLoop?:    ReconnectionLoop
    }
    bsky?:               Omit<Parameters<typeof createBskyMCPServer>[0], 'checkpointManager' | 'healthRegistry'>
    calendar?:           Pick<Parameters<typeof createCaldavMCPServer>[0], 'client' | 'registry'>
    contacts?:           Parameters<typeof createContactsMCPServer>[0]
    historyCoordinator?: PersonHistoryCoordinator
    /** One browser, so only the conversation gets its server. */
    browser?:            Parameters<typeof createBrowserMCPServer>[0]
    zotero?:             Parameters<typeof createZoteroMCPServer>[0]
}

/** What every session's servers share: the options, and the two objects that must exist only once. */
export interface McpSharedDeps {
    options:               MCPServersOptions
    /** Finds the direct-message channel of a user by name. */
    dmTracker:             DMTracker
    /** The position up to which Izzy has read Bluesky. */
    bskyCheckpointManager: BskyCheckpointManager
}

/**
 * Options for {@link createMcpServerInstances}.
 */
export interface CreateMcpServerInstancesOptions {
    /** Which kind of session this server set is for; gates the browser MCP server. */
    role: SessionRole

    /**
     * Builds the session's own email server from the email integration's shared dependencies (see
     * `EmailSetupResult.createEmailMcpServerInstance`). Omitted while email is not configured.
     */
    emailServerFactory?: () => McpServerConfig

    /**
     * Whether this session is in a notification turn right now. A `sendDiscordMessage` made in
     * one is queued with `origin: 'notification'`, like an automatic reply to that turn, so its
     * discard notice does not wake Izzy into another turn (#141). Omitted, no send is marked.
     */
    inNotificationTurn?: () => boolean
}

/** Call this once per application, and pass the result to {@link createMcpServerInstances} for each session. */
export function createMcpSharedDeps(options: MCPServersOptions): McpSharedDeps {
    return {
        options,
        dmTracker:             new DMTracker(options.discord.channelRegistry, options.discord.client),
        bskyCheckpointManager: new BskyCheckpointManager({ store: options.operationalStateStore }),
    };
}

/**
 * Builds the tool servers of one session, under the names that the SDK gives them. Every call
 * builds new servers, because a server can be connected to only one session at a time.
 *
 * To be in this result does not permit a server's tools: the explicit list in `buildAllowedTools` does.
 */
export function createMcpServerInstances({ options, dmTracker, bskyCheckpointManager }: McpSharedDeps, params: CreateMcpServerInstancesOptions): SessionMcpServers {
    const { healthRegistry, discord, bsky, calendar, contacts, historyCoordinator, browser, zotero } = options;
    const { channelRegistry, capability, reconnectionLoop } = discord;
    const { backend, ...memoryOptions } = options.memory;

    return {
        memory:  createMemoryMCPServer(backend, memoryOptions),
        discord: createDiscordMCPServer({
            searchService:    discord.messageSearchService,
            client:           discord.client,
            questionRegistry: discord.questionRegistry,
            channelRegistry,
            dmTracker,
            messageSplitter:  { splitMessage },
            buttonBuilder:    { buildQuestionButtons },
            retryHelper:      { withRetry: withDiscordRetry },
            verifiedSender:   discord.verifiedSender,
            timezone:         discord.timezone,
            healthRegistry,
            reconnectionLoop,
            personAllowlist:  discord.personAllowlist,
            outboundSender:   {
                isReady:  () => capability.isReady(),
                sendText: (channelId, content, sendOptions) => capability.sendText(channelId, content, {
                    replyToMessageId: sendOptions.replyToMessageId,
                    type:             'agent_response',
                    ...(params.inNotificationTurn?.() === true ? { origin: 'notification' } : {}),
                }),
            },
        }),
        inbox:          createDiscordInboxMCPServer(discord.inboxManager, channelRegistry, healthRegistry, reconnectionLoop),
        bsky:           bsky && createBskyMCPServer({ ...bsky, checkpointManager: bskyCheckpointManager, healthRegistry }),
        caldav:         calendar && createCaldavMCPServer({ ...calendar, resolveUser: name => dmTracker.resolveUserByName(name), healthRegistry }),
        wikipedia:      createWikipediaMCPServer(),
        contacts:       contacts && createContactsMCPServer(contacts),
        'user-context': historyCoordinator && createPersonContextMCPServer({ coordinator: historyCoordinator, healthRegistry }),
        media:          createMediaMCPServer(),
        browser:        params.role === 'conversation' ? browser && createBrowserMCPServer(browser) : undefined,
        email:          params.emailServerFactory?.(),
        health:         createHealthMCPServer({ healthRegistry }),
        zotero:         zotero && createZoteroMCPServer(zotero),
    };
}
