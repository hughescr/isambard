import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { logger } from '@hughescr/logger';
import type { Client } from 'discord.js';
import { createMemoryMCPServer, createDiscordMCPServer, createDiscordInboxMCPServer, createBskyMCPServer, createBrowserMCPServer, createCaldavMCPServer, createWikipediaMCPServer, createContactsMCPServer, createPersonContextMCPServer, createMediaMCPServer, createHealthMCPServer, createZoteroMCPServer, type BrowserAdapter, type BrowserHostPolicy, type QuestionRegistry, type PersonHistoryCoordinator, type SessionRole, type MemorySearchVectors, type MemoryKeywordSearch, type MemoryRevisionPorts } from '@/agent';
import { BskyCheckpointManager, type BlueskyClient, type BskyRejectionBackend, type BskyReplyInput } from '@/integrations/bsky';
import type { CalDAVClient, CalendarRegistryBackend } from '@/integrations/caldav';
import { DMTracker, resolveChannelId, splitMessage, withDiscordRetry, buildQuestionButtons, type DiscordCapability, type VerifiedSender, type MessageSearchService, type ChannelRegistryManager, type InboxManager } from '@/integrations/discord';
import type { ZoteroDeps } from '@/integrations/zotero';
import type { ServiceHealthRegistry, ReconnectionLoop, TokenBucketRateLimiter } from '@/services';
import type { MemoryToolBackend, MemoryPath, ContactBackend, ContactChangeRequest, PersonAllowlist, EmbedderLike, OperationalStateStore } from '@/storage';

/**
 * Options for creating MCP servers.
 */
export interface MCPServersOptions {
    /**
     * Memory tool backend for the memory MCP server.
     */
    memoryBackend: MemoryToolBackend

    /**
     * The keyword read of the memory content search: synchronous, over the storage layer's one
     * connection. Required because the `search_content` tool is always registered.
     */
    memoryKeywordSearch: MemoryKeywordSearch

    /**
     * The reads of the memory revision history (`listRevisions`, `viewRevision`): synchronous, over
     * the storage layer's one connection. Restoring goes through `memoryBackend`.
     */
    memoryRevisions: MemoryRevisionPorts

    /**
     * Operational-state store for the Bluesky checkpoint manager.
     */
    operationalStateStore: OperationalStateStore

    /**
     * Message search service for Discord message history.
     */
    messageSearchService: MessageSearchService

    /**
     * Discord client for sending messages and fetching channels.
     */
    discordClient: Client

    /**
     * Outbox-backed Discord send facade. The Discord MCP server's plain-text sendDiscordMessage
     * goes through its `sendText`, so a message is queued (not lost) while Discord is unavailable.
     */
    discordCapability: Pick<DiscordCapability, 'isReady' | 'sendText'>

    /**
     * Sender for the Discord messages, threads and questions that are never queued. Shared by
     * every session's servers, so that shutdown can stop them all at once.
     */
    verifiedSender: Pick<VerifiedSender, 'sendMessage' | 'startThread'>

    /**
     * Question registry for interactive questions.
     */
    questionRegistry: QuestionRegistry

    /**
     * Channel registry for channel name resolution and mute management.
     */
    channelRegistry: ChannelRegistryManager

    /**
     * Inbox manager for accessing unread messages.
     */
    inboxManager: InboxManager

    /**
     * Server timezone for localTimestamp enrichment in Discord message history.
     * The MCP server is a shared, session-level resource created at startup.
     * Per-user timezone would require threading user context into each tool call.
     * The agent's prompts and message formatting use per-user timezone where available.
     */
    timezone: string

    /**
     * Optional callback to record memory access for scoring.
     */
    recordAccess?: (paths: MemoryPath[]) => Promise<void>

    /**
     * Optional Bluesky client for AT Protocol integration.
     */
    bskyClient?: BlueskyClient

    /**
     * Optional Bluesky allowlist for gating outbound posts.
     */
    bskyAllowlist?: PersonAllowlist

    /**
     * Optional rate limiter for Bluesky outbound posts.
     */
    bskyRateLimiter?: TokenBucketRateLimiter

    /**
     * Optional callback to request admin approval for an outbound Bluesky reply.
     */
    bskySendApprovalRequest?: (
        text:         string,
        targetHandle: string,
        reply:        BskyReplyInput
    ) => Promise<void>

    /**
     * Optional callback to request admin approval for an outbound Bluesky DM.
     */
    bskySendDMApprovalRequest?: (text: string, targetHandles: string[], convoId: string) => Promise<void>

    /**
     * Optional Bluesky rejection backend for rejected post tracking.
     */
    bskyRejectionBackend?: BskyRejectionBackend

    /**
     * Optional CalDAV client for calendar integration.
     */
    caldavClient?: CalDAVClient

    /**
     * Optional CalDAV calendar registry backend.
     */
    caldavRegistry?: CalendarRegistryBackend

    /**
     * Optional deps for the contacts MCP server. It needs both: the backend for lookups and the
     * callback that posts create/update requests to the admin review channel (always wired, since
     * that channel is required top-level config).
     */
    contacts?: {
        backend:             ContactBackend
        sendApprovalRequest: (details: ContactChangeRequest) => Promise<void>
    }

    /**
     * Optional PersonHistoryCoordinator for the user context MCP server.
     */
    historyCoordinator?: PersonHistoryCoordinator

    /**
     * Optional service health registry for fast-fail guards in MCP tool handlers.
     * When provided, MCP servers can check service availability before attempting
     * operations that would otherwise time out when a service is offline.
     */
    healthRegistry?: ServiceHealthRegistry

    /**
     * Optional reconnection loop for Discord. When provided, MCP tool health
     * checks can trigger an immediate reconnection attempt on failure.
     */
    discordReconnectionLoop?: ReconnectionLoop

    /**
     * Optional reconnection loop for Bluesky. When provided, MCP tool health
     * checks can trigger an immediate reconnection attempt on failure.
     */
    bskyReconnectionLoop?: ReconnectionLoop

    /**
     * Optional reconnection loop for Email. When provided, MCP tool health
     * checks can trigger an immediate reconnection attempt on failure.
     */
    emailReconnectionLoop?: ReconnectionLoop

    /**
     * Optional browser adapter for the browser MCP server.
     * When provided, the browser MCP server is included.
     */
    browserAdapter?: BrowserAdapter

    /**
     * Optional browser host policy (URL allowlist) for the browser MCP server.
     */
    browserPolicy?: BrowserHostPolicy

    /**
     * Maximum screenshot size in bytes for the browser MCP server.
     */
    browserMaxScreenshotBytes?: number

    /**
     * Maximum text size in bytes for the browser MCP server.
     */
    browserMaxTextBytes?: number

    /**
     * Optional vector store for semantic memory search.
     * When provided alongside `embedder`, the `search_content` MCP tool also ranks by meaning.
     */
    vectors?: MemorySearchVectors

    /**
     * Optional embedder for encoding semantic search queries.
     * When provided alongside `vectors`, the `search_content` MCP tool also ranks by meaning.
     */
    embedder?: EmbedderLike

    /**
     * Optional person allowlist for validating the Discord MCP server's
     * askUserQuestion requestingUserId argument.
     */
    personAllowlist?: PersonAllowlist

    /**
     * Optional Zotero dependencies (built once by `createZoteroDeps` when `ZOTERO_API_KEY`
     * is set). When present, the Zotero MCP server is built for every role, using the browser host
     * policy and the browser byte caps for URL fetches.
     */
    zotero?: ZoteroDeps

}

/**
 * MCP server configurations.
 */
interface MCPServers {
    /**
     * Memory MCP server for deep memory access.
     */
    memoryMcpServer: McpServerConfig

    /**
     * Discord MCP server for message history and sending.
     */
    discordMcpServer: McpServerConfig

    /**
     * Inbox MCP server for unread message management.
     */
    inboxMcpServer: McpServerConfig

    /**
     * Bluesky MCP server for AT Protocol feed reading and interaction.
     */
    bskyMcpServer?: McpServerConfig

    /**
     * CalDAV MCP server for calendar queries.
     */
    caldavMcpServer?: McpServerConfig

    /**
     * Wikipedia MCP server for random article discovery.
     */
    wikipediaMcpServer: McpServerConfig

    /**
     * Contacts MCP server for address book management.
     */
    contactsMcpServer?: McpServerConfig

    /**
     * Person context MCP server for cross-platform person history (wire name `user-context`).
     */
    personContextMcpServer?: McpServerConfig

    /**
     * Media MCP server for video and audio processing tools.
     */
    mediaMcpServer: McpServerConfig

    /**
     * Browser MCP server for web browser automation.
     */
    browserMcpServer?: McpServerConfig

    /**
     * Email MCP server for sending and managing email, when the caller passes an
     * `emailServerFactory` to {@link createMcpServerInstances}.
     */
    emailMcpServer?: McpServerConfig

    /**
     * Health MCP server exposing {@link ServiceHealthRegistry} state as a read-only pull
     * tool, built whenever a `healthRegistry` is supplied. Deliberately not wrapped in a
     * health guard — it must answer even during an outage.
     */
    healthMcpServer?: McpServerConfig

    /**
     * Zotero MCP server for the shared group library, built when `options.zotero` is supplied.
     */
    zoteroMcpServer?: McpServerConfig
}

/**
 * Dependencies shared across every MCP server instance set created for a session.
 * Built once via {@link createMcpSharedDeps} and passed to every
 * {@link createMcpServerInstances} call so singleton state (DMTracker,
 * BskyCheckpointManager) is constructed exactly once regardless of how many
 * per-session server sets are built from it.
 */
export interface McpSharedDeps {
    /** The options this session's MCP servers are built from. */
    options: MCPServersOptions

    /** Username-to-DM-channel resolver, shared across every server set. */
    dmTracker: DMTracker

    /** Bluesky feed/notification checkpoint tracker, shared across every server set. */
    bskyCheckpointManager: BskyCheckpointManager
}

/**
 * Options for {@link createMcpServerInstances}.
 */
export interface CreateMcpServerInstancesOptions {
    /** Which kind of session this server set is for; gates the browser MCP server. */
    role: SessionRole

    /**
     * Optional factory that builds a fresh email MCP server instance for this
     * session, closing over the email integration's shared dependencies (see
     * `EmailSetupResult.createEmailMcpServerInstance`). Omit when the caller wires
     * email separately (the old one-shot path does this today).
     */
    emailServerFactory?: () => McpServerConfig

    /**
     * Whether this session is in a notification turn right now. A `sendDiscordMessage` made in
     * one is queued with `origin: 'notification'`, like an automatic reply to that turn, so its
     * discard notice does not wake Izzy into another turn (#141). Omitted, no send is marked.
     */
    inNotificationTurn?: () => boolean
}

/**
 * The Zotero MCP server shares the browser's host policy, but owns its page and PDF caps.
 * It is built whenever Zotero dependencies are provided, independent of browser byte caps.
 */
function buildZoteroMcpServer(zotero: ZoteroDeps, options: MCPServersOptions): McpServerConfig {
    return createZoteroMCPServer({
        ...zotero,
        // Stryker disable next-line llm: browserPolicy is typed BrowserHostPolicy | undefined (object or nullish), so || and ?? select the same value.
        hostPolicy: options.browserPolicy ?? { allowlist: undefined },
    });
}

/**
 * Builds the dependencies shared across every MCP server instance set for a
 * session's lifetime: singleton state (DMTracker, BskyCheckpointManager) that must
 * be constructed exactly once, plus the options every instance set is built from.
 *
 * Call this once per app/session; pass the result to {@link createMcpServerInstances}
 * as many times as needed (once per concurrent MCP server instance set required —
 * e.g. one for the conversation session, one for the perch session).
 *
 * @param options - Options containing all required dependencies
 * @returns Shared dependencies for {@link createMcpServerInstances}
 */
export function createMcpSharedDeps(options: MCPServersOptions): McpSharedDeps {
    return {
        options,
        dmTracker:             new DMTracker(options.channelRegistry, options.discordClient),
        bskyCheckpointManager: new BskyCheckpointManager({ store: options.operationalStateStore }),
    };
}

/**
 * Creates a fresh MCP server instance set from shared dependencies.
 *
 * Every call builds brand-new server instances (one `createSdkMcpServer()` call per
 * server) — an underlying SDK MCP server instance can only be connected to one
 * session at a time, so each session needing its own set (the conversation session,
 * the perch session) must call this separately, passing the same {@link McpSharedDeps}
 * so singleton state (DMTracker, BskyCheckpointManager) is not reconstructed.
 *
 * This factory consolidates the creation of thirteen MCP servers:
 * 1. Memory MCP server - for deep memory access (view, store, search)
 * 2. Discord MCP server - for message history and sending messages
 * 3. Inbox MCP server - for unread message management
 * 4. Bluesky MCP server - for AT Protocol feed reading and interaction (optional)
 * 5. CalDAV MCP server - for calendar queries (optional)
 * 6. Wikipedia MCP server - for random article discovery during perch time
 * 7. Contacts MCP server - for address book management (optional)
 * 8. User context MCP server - for cross-platform person history (optional)
 * 9. Media MCP server - for video and audio processing tools
 * 10. Email MCP server - built from `params.emailServerFactory` when given (optional)
 * 11. Browser MCP server - for web browser automation; 'conversation' role only
 * 12. Health MCP server - read-only service-health reporting, built from `options.healthRegistry` when given (optional)
 * 13. Zotero MCP server - the shared Zotero group library, built from `options.zotero` when given; every role (optional)
 *
 * @param shared - Dependencies shared across every instance set (see {@link createMcpSharedDeps})
 * @param params - Which role this instance set is for, and an optional email server factory
 * @returns Object containing all MCP server configurations for this instance set
 */
export function createMcpServerInstances(shared: McpSharedDeps, params: CreateMcpServerInstancesOptions): MCPServers {
    const { options, dmTracker, bskyCheckpointManager } = shared;

    const memoryMcpServer = createMemoryMCPServer(options.memoryBackend, {
        keywordSearch: options.memoryKeywordSearch,
        revisions:     options.memoryRevisions,
        recordAccess:  options.recordAccess,
        vectors:       options.vectors,
        embedder:      options.embedder,
    });

    const discordMcpServer = createDiscordMCPServer({
        searchService:    options.messageSearchService,
        client:           options.discordClient,
        questionRegistry: options.questionRegistry,
        channelRegistry:  {
            resolveChannelId:   nameOrId => resolveChannelId(nameOrId, options.channelRegistry),
            muteChannel:        channelId => options.channelRegistry.muteChannel(channelId),
            unmuteChannel:      channelId => options.channelRegistry.unmuteChannel(channelId),
            getAllChannels:     () => options.channelRegistry.getAllChannels(),
            getUnmutedChannels: () => options.channelRegistry.getUnmutedChannels(),
        },
        dmTracker: {
            getOrCreateDMByUsername: username => dmTracker.getOrCreateDMByUsername(username),
        },
        messageSplitter: {
            splitMessage: (content, maxLength) => splitMessage(content, maxLength),
        },
        buttonBuilder: {
            buildQuestionButtons: config => buildQuestionButtons(config),
        },
        retryHelper: {
            withRetry: fn => withDiscordRetry(fn),
        },
        verifiedSender: {
            sendMessage: (channel, deliveryToken, send) => options.verifiedSender.sendMessage(channel, deliveryToken, send),
            startThread: (message, name) => options.verifiedSender.startThread(message, name),
        },
        timezone:         options.timezone,
        healthRegistry:   options.healthRegistry,
        reconnectionLoop: options.discordReconnectionLoop,
        personAllowlist:  options.personAllowlist,
        outboundSender:   {
            isReady:  () => options.discordCapability.isReady(),
            // 'high' matches the priority conversation replies are queued with.
            sendText: (channelId, content, sendOptions) => options.discordCapability.sendText(channelId, content, {
                replyToMessageId: sendOptions.replyToMessageId,
                priority:         'high',
                type:             'agent_response',
                ...(params.inNotificationTurn?.() === true ? { origin: 'notification' } : {}),
            }),
        },
    });

    const inboxMcpServer = createDiscordInboxMCPServer(
        options.inboxManager,
        {
            resolveChannelId:   nameOrId => resolveChannelId(nameOrId, options.channelRegistry),
            muteChannel:        channelId => options.channelRegistry.muteChannel(channelId),
            unmuteChannel:      channelId => options.channelRegistry.unmuteChannel(channelId),
            getAllChannels:     () => options.channelRegistry.getAllChannels(),
            getUnmutedChannels: () => options.channelRegistry.getUnmutedChannels(),
        },
        options.healthRegistry,
        options.discordReconnectionLoop
    );

    const bskyMcpServer = options.bskyClient
        ? createBskyMCPServer({
            client:                options.bskyClient,
            checkpointManager:     bskyCheckpointManager,
            rateLimiter:           options.bskyRateLimiter,
            allowlist:             options.bskyAllowlist,
            sendApprovalRequest:   options.bskySendApprovalRequest,
            sendDMApprovalRequest: options.bskySendDMApprovalRequest,
            rejectionBackend:      options.bskyRejectionBackend,
            healthRegistry:        options.healthRegistry,
            reconnectionLoop:      options.bskyReconnectionLoop,
        })
        : undefined;

    const caldavMcpServer = options.caldavClient && options.caldavRegistry
        ? createCaldavMCPServer({
            client:         options.caldavClient,
            registry:       options.caldavRegistry,
            resolveUser:    name => dmTracker.resolveUserByName(name),
            healthRegistry: options.healthRegistry,
        })
        : undefined;

    const wikipediaMcpServer = createWikipediaMCPServer();

    const contactsMcpServer = options.contacts
        ? createContactsMCPServer({
            backend:                    options.contacts.backend,
            sendContactApprovalRequest: options.contacts.sendApprovalRequest,
        })
        : undefined;

    const personContextMcpServer = options.historyCoordinator
        ? createPersonContextMCPServer({ coordinator: options.historyCoordinator, healthRegistry: options.healthRegistry })
        : undefined;

    const mediaMcpServer = createMediaMCPServer();

    const emailMcpServer = params.emailServerFactory?.();

    const healthMcpServer = options.healthRegistry
        ? createHealthMCPServer({ healthRegistry: options.healthRegistry })
        : undefined;

    let browserMcpServer: McpServerConfig | undefined;
    if(params.role === 'conversation' && options.browserAdapter) {
        if(options.browserMaxScreenshotBytes === undefined || options.browserMaxTextBytes === undefined) {
            logger.error('browserMaxScreenshotBytes and browserMaxTextBytes are required when browserAdapter is provided; skipping browser MCP server');
            // browserMcpServer stays undefined — rest of startup continues without browser tools
        } else {
            if(options.browserPolicy === undefined) {
                logger.warn('browserPolicy not provided; defaulting to permissive (no allowlist). Consider passing a browserPolicy explicitly.');
            }
            browserMcpServer = createBrowserMCPServer({
                adapter:            options.browserAdapter,
                // Stryker disable next-line llm: browserPolicy is typed BrowserHostPolicy | undefined (object or nullish), so || and ?? select the same value.
                policy:             options.browserPolicy ?? { allowlist: undefined },
                maxScreenshotBytes: options.browserMaxScreenshotBytes,
                maxTextBytes:       options.browserMaxTextBytes,
            });
        }
    }

    const zoteroMcpServer = options.zotero ? buildZoteroMcpServer(options.zotero, options) : undefined;

    return {
        memoryMcpServer,
        discordMcpServer,
        inboxMcpServer,
        bskyMcpServer,
        caldavMcpServer,
        wikipediaMcpServer,
        contactsMcpServer,
        personContextMcpServer,
        mediaMcpServer,
        browserMcpServer,
        emailMcpServer,
        healthMcpServer,
        zoteroMcpServer,
    };
}
