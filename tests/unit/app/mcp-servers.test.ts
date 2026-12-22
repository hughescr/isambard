import { describe, test, expect, beforeEach, afterEach, spyOn, mock } from 'bun:test';
import type { Client, Message, TextChannel } from 'discord.js';
import { noKeywordSearch } from '../../helpers/no-keyword-search';
import { noRevisions } from '../../helpers/no-revisions';
import { mockLogger } from '../../setup';
import type { BrowserAdapter } from '@/agent/browser';
import * as browserMcpModule from '@/agent/browser-mcp-server';
import * as bskyMcpModule from '@/agent/bsky-mcp-server';
import * as contactsMcpModule from '@/agent/contacts-mcp-server';
import * as discordInboxMcpModule from '@/agent/discord-inbox-mcp-server';
import * as discordMcpModule from '@/agent/discord-mcp-server';
import * as healthMcpModule from '@/agent/health-mcp-server';
import type { PersonHistoryCoordinator } from '@/agent/history-providers';
import * as mediaMcpModule from '@/agent/media-mcp-server';
import * as memoryMcpModule from '@/agent/memory-mcp-server';
import type { createMemoryMCPServer } from '@/agent/memory-mcp-server';
import * as personContextMcpModule from '@/agent/person-context-mcp-server';
import type { QuestionRegistry } from '@/agent/question-registry/registry';
import { createChannelId } from '@/agent/types';
import * as wikipediaMcpModule from '@/agent/wikipedia-mcp-server';
import * as zoteroMcpModule from '@/agent/zotero-mcp-server';
import * as mcpServersModule from '@/app/mcp-servers';
import type { MCPServersOptions } from '@/app/mcp-servers';
import * as bskyCheckpointModule from '@/integrations/bsky/checkpoint';
import { BskyCheckpointManager } from '@/integrations/bsky/checkpoint/checkpoint-manager';
import type { BlueskyClient } from '@/integrations/bsky/client';
import * as channelRegistryModule from '@/integrations/discord/channel-registry';
import type { DMTracker } from '@/integrations/discord/channel-registry/dm-tracker';
import type { ChannelRegistryManager } from '@/integrations/discord/channel-registry/manager';
import type { InboxManager } from '@/integrations/discord/inbox/inbox-manager';
import type { MessageSearchService } from '@/integrations/discord/message-history/search';
import { splitMessage } from '@/integrations/discord/messages';
import type { ZoteroDeps } from '@/integrations/zotero';
import type { ServiceHealthRegistry } from '@/services';
import type { TokenBucketRateLimiter } from '@/services/rate-limiters/token-bucket';
import type { ContactBackend, ContactChangeRequest, PersonAllowlist } from '@/storage';
import type { MemoryToolBackend } from '@/storage/memory-tool/backend';
import type { OperationalStateStore } from '@/storage/operational-state';

type McpServerInstance = ReturnType<typeof createMemoryMCPServer>;

/**
 * P13b: the old `createMCPServers` one-shot-path convenience wrapper is gone — every caller
 * now goes through `createMcpSharedDeps` + `createMcpServerInstances({ role: 'conversation' })`
 * directly (see `mcp-servers.ts`'s own doc comment). This test helper reproduces the wrapper's
 * exact former behaviour so the (still-valuable) per-server wiring assertions below don't need
 * rewriting.
 */
function buildConversationServers(options: MCPServersOptions): ReturnType<typeof mcpServersModule.createMcpServerInstances> {
    const shared = mcpServersModule.createMcpSharedDeps(options);
    return mcpServersModule.createMcpServerInstances(shared, { role: 'conversation' });
}

describe('createMcpSharedDeps + createMcpServerInstances (conversation role) — per-server wiring', () => {
    let spies: ReturnType<typeof spyOn>[];
    let mockOptions: MCPServersOptions;

    beforeEach(() => {
        spies = [];
        mockLogger.warn.mockClear();
        mockLogger.info.mockClear();
        mockLogger.error.mockClear();
        mockLogger.debug.mockClear();

        // Create mock options with all required properties
        mockOptions = {
            memoryBackend:         {} as unknown as MemoryToolBackend,
            memoryKeywordSearch:   noKeywordSearch,
            memoryRevisions:       noRevisions,
            operationalStateStore: {} as unknown as OperationalStateStore,
            messageSearchService:  {} as unknown as MessageSearchService,
            discordClient:         {} as unknown as Client,
            discordCapability:     { isReady: mock(() => true), sendText: mock(async () => ({ status: 'sent' as const, messageIds: [], chunkCount: 0 })) },
            verifiedSender:        { sendMessage: mock(async () => ({}) as Message), startThread: mock(async () => ({ id: 'thread' })) },
            questionRegistry:      {} as unknown as QuestionRegistry,
            channelRegistry:       {} as unknown as ChannelRegistryManager,
            inboxManager:          {} as unknown as InboxManager,
            timezone:              'America/New_York',
        };
    });

    afterEach(() => {
        for(const spy of spies) {
            try {
                spy.mockRestore();
            } catch{
                // Ignore errors - spy may already be restored
            }
        }
        spies.length = 0;
    });

    test('should return all MCP server configs including wikipedia', () => {
        // Mock all MCP server creation functions
        const mockMemoryMcpServer = { name: 'memory', version: '1.0.0' } as unknown as McpServerInstance;
        const createMemoryMcpServerSpy = spyOn(memoryMcpModule, 'createMemoryMCPServer').mockReturnValue(mockMemoryMcpServer);

        const mockDiscordMcpServer = { name: 'discord', version: '1.0.0' } as unknown as McpServerInstance;
        const createDiscordMcpServerSpy = spyOn(discordMcpModule, 'createDiscordMCPServer').mockReturnValue(mockDiscordMcpServer);

        const mockInboxMcpServer = { name: 'inbox', version: '1.0.0' } as unknown as McpServerInstance;
        const createInboxMcpServerSpy = spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue(mockInboxMcpServer);

        const mockWikipediaMcpServer = { name: 'wikipedia', version: '1.0.0' } as unknown as McpServerInstance;
        const createWikipediaMcpServerSpy = spyOn(wikipediaMcpModule, 'createWikipediaMCPServer').mockReturnValue(mockWikipediaMcpServer);

        const mockMediaMcpServer = { name: 'media', version: '1.0.0' } as unknown as McpServerInstance;
        const createMediaMcpServerSpy = spyOn(mediaMcpModule, 'createMediaMCPServer').mockReturnValue(mockMediaMcpServer);

        spies.push(createMemoryMcpServerSpy, createDiscordMcpServerSpy, createInboxMcpServerSpy, createWikipediaMcpServerSpy, createMediaMcpServerSpy);

        const result = buildConversationServers(mockOptions);

        // Verify all servers are returned
        expect(result).toBeDefined();
        expect(result.memoryMcpServer).toBe(mockMemoryMcpServer);
        expect(result.discordMcpServer).toBe(mockDiscordMcpServer);
        expect(result.inboxMcpServer).toBe(mockInboxMcpServer);
        expect(result.wikipediaMcpServer).toBe(mockWikipediaMcpServer);
        expect(result.mediaMcpServer).toBe(mockMediaMcpServer);
    });

    test('should always create wikipedia MCP server', () => {
        const mockWikipediaMcpServer = { name: 'wikipedia', version: '1.0.0' } as unknown as McpServerInstance;
        const createWikipediaMcpServerSpy = spyOn(wikipediaMcpModule, 'createWikipediaMCPServer').mockReturnValue(mockWikipediaMcpServer);

        spies.push(
            spyOn(memoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            createWikipediaMcpServerSpy
        );

        const result = buildConversationServers(mockOptions);

        expect(result.wikipediaMcpServer).toBe(mockWikipediaMcpServer);
        expect(createWikipediaMcpServerSpy).toHaveBeenCalledTimes(1);
        expect(createWikipediaMcpServerSpy).toHaveBeenCalledWith();
    });

    test('should always create media MCP server', () => {
        const mockMediaMcpServer = { name: 'media', version: '1.0.0' } as unknown as McpServerInstance;
        const createMediaMcpServerSpy = spyOn(mediaMcpModule, 'createMediaMCPServer').mockReturnValue(mockMediaMcpServer);

        spies.push(
            spyOn(memoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            createMediaMcpServerSpy
        );

        const result = buildConversationServers(mockOptions);

        expect(result.mediaMcpServer).toBe(mockMediaMcpServer);
        expect(createMediaMcpServerSpy).toHaveBeenCalledTimes(1);
        expect(createMediaMcpServerSpy).toHaveBeenCalledWith();
    });

    test('creates contactsMcpServer from the grouped contacts deps', () => {
        const mockContactsMcpServer = { name: 'contacts', version: '1.0.0' } as unknown as McpServerInstance;
        const createContactsMcpServerSpy = spyOn(contactsMcpModule, 'createContactsMCPServer').mockReturnValue(mockContactsMcpServer);
        spies.push(createContactsMcpServerSpy);
        const backend = {} as unknown as ContactBackend;
        const sendApprovalRequest = mock(async (_details: ContactChangeRequest): Promise<void> => { /* intentionally empty */ });

        const result = buildConversationServers({ ...mockOptions, contacts: { backend, sendApprovalRequest } });

        expect(result.contactsMcpServer).toBe(mockContactsMcpServer);
        expect(createContactsMcpServerSpy).toHaveBeenCalledTimes(1);
        const [contactsOptions] = createContactsMcpServerSpy.mock.calls[0];
        expect(contactsOptions.backend).toBe(backend);
        expect(contactsOptions.sendContactApprovalRequest).toBe(sendApprovalRequest);
    });

    test('contactsMcpServer is undefined when contacts is omitted', () => {
        const createContactsMcpServerSpy = spyOn(contactsMcpModule, 'createContactsMCPServer');
        spies.push(createContactsMcpServerSpy);

        const result = buildConversationServers(mockOptions);

        expect(result.contactsMcpServer).toBeUndefined();
        expect(createContactsMcpServerSpy).not.toHaveBeenCalled();
    });

    test('should pass correct args to createMemoryMCPServer', () => {
        // Mock all three MCP server creation functions
        const createMemoryMcpServerSpy = spyOn(memoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as McpServerInstance);

        spies.push(
            createMemoryMcpServerSpy,
            spyOn(discordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as McpServerInstance)
        );

        buildConversationServers(mockOptions);

        // Verify createMemoryMCPServer was called with correct args
        expect(createMemoryMcpServerSpy).toHaveBeenCalledTimes(1);
        expect(createMemoryMcpServerSpy).toHaveBeenCalledWith(mockOptions.memoryBackend, {
            keywordSearch: noKeywordSearch,
            revisions:     noRevisions,
            recordAccess:  undefined,
        });
    });

    test('should pass recordAccess callback to createMemoryMCPServer', () => {
        // Set up a mock recordAccess callback
        const mockRecordAccess = mock(async () => { /* intentionally empty */ });
        const optionsWithRecordAccess = { ...mockOptions, recordAccess: mockRecordAccess };

        const createMemoryMcpServerSpy = spyOn(memoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as McpServerInstance);

        spies.push(
            createMemoryMcpServerSpy,
            spyOn(discordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as McpServerInstance)
        );

        buildConversationServers(optionsWithRecordAccess);

        expect(createMemoryMcpServerSpy).toHaveBeenCalledWith(mockOptions.memoryBackend, {
            keywordSearch: noKeywordSearch,
            revisions:     noRevisions,
            recordAccess:  mockRecordAccess,
        });
    });

    test('should pass correct args to createDiscordMCPServer', () => {
        // Mock all three MCP server creation functions
        const createDiscordMcpServerSpy = spyOn(discordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as McpServerInstance);

        spies.push(
            spyOn(memoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            createDiscordMcpServerSpy,
            spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as McpServerInstance)
        );

        buildConversationServers(mockOptions);

        // Verify createDiscordMCPServer was called with single options object
        expect(createDiscordMcpServerSpy).toHaveBeenCalledTimes(1);
        expect(createDiscordMcpServerSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                searchService:    mockOptions.messageSearchService,
                client:           mockOptions.discordClient,
                questionRegistry: mockOptions.questionRegistry,
                timezone:         mockOptions.timezone,
            })
        );
    });

    test('forwards maxLength through the messageSplitter wiring', () => {
        const createDiscordMcpServerSpy = spyOn(discordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as McpServerInstance);

        spies.push(
            spyOn(memoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            createDiscordMcpServerSpy,
            spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as McpServerInstance)
        );

        buildConversationServers(mockOptions);

        const { messageSplitter } = createDiscordMcpServerSpy.mock.calls[0][0];
        expect(messageSplitter.splitMessage('a'.repeat(3000), 100)).toEqual(splitMessage('a'.repeat(3000), 100));
    });

    test('hands every session\'s Discord server the shared verified sender', async () => {
        const createDiscordMcpServerSpy = spyOn(discordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as McpServerInstance);
        spies.push(
            spyOn(memoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            createDiscordMcpServerSpy,
            spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as McpServerInstance)
        );
        const sent = { id: 'sent' } as Message;
        const shared = { sendMessage: mock(async () => sent), startThread: mock(async () => ({ id: 'thread-1' })) };
        buildConversationServers({ ...mockOptions, verifiedSender: shared });
        const { verifiedSender } = createDiscordMcpServerSpy.mock.calls[0][0];
        const channel = { id: 'ch-1' } as TextChannel;
        const send = async (): Promise<Message> => sent;

        await expect(verifiedSender.sendMessage(channel, 'iztoken', send)).resolves.toBe(sent);
        await expect(verifiedSender.startThread(sent, 'Plans')).resolves.toEqual({ id: 'thread-1' });
        expect(shared.sendMessage.mock.calls as unknown[]).toEqual([[channel, 'iztoken', send]]);
        expect(shared.startThread.mock.calls as unknown[]).toEqual([[sent, 'Plans']]);
    });

    test('adapts the Discord capability into the outbound sender with reply priority and type', async () => {
        const createDiscordMcpServerSpy = spyOn(discordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as McpServerInstance);
        spies.push(
            spyOn(memoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            createDiscordMcpServerSpy,
            spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as McpServerInstance)
        );
        const queued = { status: 'queued' as const, outboxId: 'outbox-1', mayBePosted: true, sentMessageIds: [], chunkCount: 1 };
        let ready = true;
        const discordCapability = {
            isReady:  mock(() => ready),
            sendText: mock(async () => queued),
        };

        buildConversationServers({ ...mockOptions, discordCapability });

        const { outboundSender } = createDiscordMcpServerSpy.mock.calls[0][0];
        expect(await outboundSender.sendText(createChannelId('ch-1'), 'hello', { replyToMessageId: 'r-1' })).toBe(queued);
        expect(discordCapability.sendText).toHaveBeenCalledWith('ch-1', 'hello', { replyToMessageId: 'r-1', priority: 'high', type: 'agent_response' });
        expect(outboundSender.isReady()).toBe(true);
        ready = false;
        expect(outboundSender.isReady()).toBe(false);
    });

    test('marks a tool send made during a notification turn with notification origin, and only then', async () => {
        const createDiscordMcpServerSpy = spyOn(discordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as McpServerInstance);
        spies.push(
            spyOn(memoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            createDiscordMcpServerSpy,
            spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as McpServerInstance)
        );
        const discordCapability = {
            isReady:  mock(() => true),
            sendText: mock(async (..._args: unknown[]) => ({ status: 'sent' as const, messageIds: [], chunkCount: 1 })),
        };
        let notificationTurn = true;
        const inNotificationTurn = mock(() => notificationTurn);

        mcpServersModule.createMcpServerInstances(mcpServersModule.createMcpSharedDeps({ ...mockOptions, discordCapability }), { role: 'conversation', inNotificationTurn });

        const { outboundSender } = createDiscordMcpServerSpy.mock.calls[0][0];
        await outboundSender.sendText(createChannelId('ch-1'), 'during', {});
        notificationTurn = false;
        await outboundSender.sendText(createChannelId('ch-1'), 'after', {});
        expect(discordCapability.sendText.mock.calls[0][2]).toStrictEqual({ replyToMessageId: undefined, priority: 'high', type: 'agent_response', origin: 'notification' });
        expect(discordCapability.sendText.mock.calls[1][2]).toStrictEqual({ replyToMessageId: undefined, priority: 'high', type: 'agent_response' });
    });

    test('should pass personAllowlist through to createDiscordMCPServer', () => {
        const createDiscordMcpServerSpy = spyOn(discordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as McpServerInstance);

        spies.push(
            spyOn(memoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            createDiscordMcpServerSpy,
            spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as McpServerInstance)
        );

        const mockPersonAllowlist = {} as unknown as PersonAllowlist;

        buildConversationServers({ ...mockOptions, personAllowlist: mockPersonAllowlist });

        expect(createDiscordMcpServerSpy).toHaveBeenCalledWith(
            expect.objectContaining({ personAllowlist: mockPersonAllowlist })
        );
    });

    test('should pass correct args to createDiscordInboxMCPServer', () => {
        // Mock all three MCP server creation functions
        const createInboxMcpServerSpy = spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as McpServerInstance);

        spies.push(
            spyOn(memoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            createInboxMcpServerSpy
        );

        buildConversationServers(mockOptions);

        // Verify createDiscordInboxMCPServer was called with correct args
        expect(createInboxMcpServerSpy).toHaveBeenCalledTimes(1);
        expect(createInboxMcpServerSpy).toHaveBeenCalledWith(
            mockOptions.inboxManager,
            expect.objectContaining({
                resolveChannelId:   expect.any(Function),
                muteChannel:        expect.any(Function),
                unmuteChannel:      expect.any(Function),
                getAllChannels:     expect.any(Function),
                getUnmutedChannels: expect.any(Function),
            }),
            mockOptions.healthRegistry,
            mockOptions.discordReconnectionLoop
        );
    });

    test('should throw when createMemoryMCPServer throws', () => {
        // Mock createMemoryMCPServer to throw
        const createMemoryMcpServerSpy = spyOn(memoryMcpModule, 'createMemoryMCPServer').mockImplementation(() => {
            throw new Error('Memory MCP server creation failed');
        });

        // Mock other MCP servers (shouldn't be called due to early failure)
        spies.push(
            createMemoryMcpServerSpy,
            spyOn(discordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as McpServerInstance)
        );

        expect(() => buildConversationServers(mockOptions)).toThrow('Memory MCP server creation failed');
    });

    test('should throw when createDiscordMCPServer throws', () => {
        // Mock createDiscordMCPServer to throw
        const createDiscordMcpServerSpy = spyOn(discordMcpModule, 'createDiscordMCPServer').mockImplementation(() => {
            throw new Error('Discord MCP server creation failed');
        });

        // Mock createDiscordInboxMCPServer (shouldn't be called due to early failure)
        spies.push(
            spyOn(memoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            createDiscordMcpServerSpy,
            spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as McpServerInstance)
        );

        expect(() => buildConversationServers(mockOptions)).toThrow('Discord MCP server creation failed');
    });

    test('should throw when createDiscordInboxMCPServer throws', () => {
        // Mock createDiscordInboxMCPServer to throw
        const createInboxMcpServerSpy = spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockImplementation(() => {
            throw new Error('Inbox MCP server creation failed');
        });

        spies.push(
            spyOn(memoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            createInboxMcpServerSpy
        );

        expect(() => buildConversationServers(mockOptions)).toThrow('Inbox MCP server creation failed');
    });

    test('should not create bskyMcpServer when bskyClient is not provided', () => {
        const createBskyMcpServerSpy = spyOn(bskyMcpModule, 'createBskyMCPServer').mockReturnValue({} as unknown as McpServerInstance);

        spies.push(
            spyOn(memoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            createBskyMcpServerSpy
        );

        const result = buildConversationServers(mockOptions);

        expect(result.bskyMcpServer).toBeUndefined();
        expect(createBskyMcpServerSpy).not.toHaveBeenCalled();
    });

    test('should create bskyMcpServer when bskyClient is provided', () => {
        const mockBskyMcpServer = { name: 'bsky', version: '1.0.0' } as unknown as McpServerInstance;
        const createBskyMcpServerSpy = spyOn(bskyMcpModule, 'createBskyMCPServer').mockReturnValue(mockBskyMcpServer);

        spies.push(
            spyOn(memoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            createBskyMcpServerSpy
        );

        const mockBskyClient = {} as unknown as BlueskyClient;
        const result = buildConversationServers({ ...mockOptions, bskyClient: mockBskyClient });

        expect(result.bskyMcpServer).toBe(mockBskyMcpServer);
        expect(createBskyMcpServerSpy).toHaveBeenCalledTimes(1);
        expect(createBskyMcpServerSpy).toHaveBeenCalledWith({
            client:              mockBskyClient,
            checkpointManager:   expect.any(BskyCheckpointManager),
            rateLimiter:         undefined,
            allowlist:           undefined,
            sendApprovalRequest: undefined,
        });
    });

    test('should pass bsky safety rail fields to createBskyMCPServer when provided', () => {
        const mockBskyMcpServer = { name: 'bsky', version: '1.0.0' } as unknown as McpServerInstance;
        const createBskyMcpServerSpy = spyOn(bskyMcpModule, 'createBskyMCPServer').mockReturnValue(mockBskyMcpServer);

        spies.push(
            spyOn(memoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            createBskyMcpServerSpy
        );

        const mockBskyClient       = {} as unknown as BlueskyClient;
        const mockPersonAllowlist    = {} as unknown as PersonAllowlist;
        const mockBskyRateLimiter  = {} as unknown as TokenBucketRateLimiter;
        const mockSendApproval     = mock(async () => { /* no-op */ });

        buildConversationServers({
            ...mockOptions,
            bskyClient:              mockBskyClient,
            bskyAllowlist:           mockPersonAllowlist,
            bskyRateLimiter:         mockBskyRateLimiter,
            bskySendApprovalRequest: mockSendApproval,
        });

        expect(createBskyMcpServerSpy).toHaveBeenCalledTimes(1);
        expect(createBskyMcpServerSpy).toHaveBeenCalledWith({
            client:              mockBskyClient,
            checkpointManager:   expect.any(BskyCheckpointManager),
            rateLimiter:         mockBskyRateLimiter,
            allowlist:           mockPersonAllowlist,
            sendApprovalRequest: mockSendApproval,
        });
    });

    // -------------------------------------------------------------------------
    // Browser MCP server (FIX 5 + FIX 7)
    // -------------------------------------------------------------------------

    test('should create browserMcpServer when browserAdapter and byte caps are provided', () => {
        const mockBrowserMcpServer = { name: 'browser', version: '1.0.0' } as unknown as McpServerInstance;
        const createBrowserMcpServerSpy = spyOn(browserMcpModule, 'createBrowserMCPServer').mockReturnValue(mockBrowserMcpServer);

        spies.push(
            spyOn(memoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            createBrowserMcpServerSpy
        );

        const fakeBrowserAdapter = {} as unknown as BrowserAdapter;
        const fakeBrowserPolicy = { allowlist: ['example.com'] };
        const result = buildConversationServers({
            ...mockOptions,
            browserAdapter:            fakeBrowserAdapter,
            browserPolicy:             fakeBrowserPolicy,
            browserMaxScreenshotBytes: 2_000_000,
            browserMaxTextBytes:       100_000,
        });

        expect(result.browserMcpServer).toBe(mockBrowserMcpServer);
        expect(createBrowserMcpServerSpy).toHaveBeenCalledTimes(1);
        expect(createBrowserMcpServerSpy).toHaveBeenCalledWith(expect.objectContaining({
            adapter:            fakeBrowserAdapter,
            policy:             fakeBrowserPolicy,
            maxScreenshotBytes: 2_000_000,
            maxTextBytes:       100_000,
        }));
    });

    test('should skip browserMcpServer and log error when browserAdapter provided but byte caps missing', () => {
        const createBrowserMcpServerSpy = spyOn(browserMcpModule, 'createBrowserMCPServer').mockReturnValue({} as unknown as McpServerInstance);

        spies.push(
            spyOn(memoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            createBrowserMcpServerSpy
        );

        const fakeBrowserAdapter = {} as unknown as BrowserAdapter;
        const result = buildConversationServers({
            ...mockOptions,
            browserAdapter: fakeBrowserAdapter,
            // browserMaxScreenshotBytes and browserMaxTextBytes intentionally omitted
        });

        expect(result.browserMcpServer).toBeUndefined();
        expect(createBrowserMcpServerSpy).not.toHaveBeenCalled();
        expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('required when browserAdapter'));
    });

    test('should log warn when browserAdapter provided without browserPolicy', () => {
        const createBrowserMcpServerSpy = spyOn(browserMcpModule, 'createBrowserMCPServer').mockReturnValue({} as unknown as McpServerInstance);

        spies.push(
            spyOn(memoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            createBrowserMcpServerSpy
        );

        const fakeBrowserAdapter = {} as unknown as BrowserAdapter;
        const result = buildConversationServers({
            ...mockOptions,
            browserAdapter:            fakeBrowserAdapter,
            browserMaxScreenshotBytes: 2_000_000,
            browserMaxTextBytes:       100_000,
            // browserPolicy intentionally omitted
        });

        expect(createBrowserMcpServerSpy).toHaveBeenCalledTimes(1);
        expect(createBrowserMcpServerSpy).toHaveBeenCalledWith(expect.objectContaining({
            adapter: fakeBrowserAdapter,
            policy:  { allowlist: undefined },
        }));
        const browserArgs = createBrowserMcpServerSpy.mock.calls[0][0];
        expect(Object.hasOwn(browserArgs.policy, 'allowlist')).toBe(true);
        expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('browserPolicy'));
        expect(result.browserMcpServer).toBeDefined();
    });

    test('should not log warn when browserAdapter and browserPolicy are both provided', () => {
        const createBrowserMcpServerSpy = spyOn(browserMcpModule, 'createBrowserMCPServer').mockReturnValue({} as unknown as McpServerInstance);

        spies.push(
            spyOn(memoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            createBrowserMcpServerSpy
        );

        const fakeBrowserAdapter = {} as unknown as BrowserAdapter;
        buildConversationServers({
            ...mockOptions,
            browserAdapter:            fakeBrowserAdapter,
            browserPolicy:             { allowlist: ['example.com'] },
            browserMaxScreenshotBytes: 2_000_000,
            browserMaxTextBytes:       100_000,
        });

        expect(createBrowserMcpServerSpy).toHaveBeenCalledTimes(1);
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test('should not create browserMcpServer when browserAdapter is absent', () => {
        const createBrowserMcpServerSpy = spyOn(browserMcpModule, 'createBrowserMCPServer').mockReturnValue({} as unknown as McpServerInstance);

        spies.push(
            spyOn(memoryMcpModule, 'createMemoryMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordMcpModule, 'createDiscordMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockReturnValue({} as unknown as McpServerInstance),
            createBrowserMcpServerSpy
        );

        // No browser-related options passed
        const result = buildConversationServers(mockOptions);

        expect(result.browserMcpServer).toBeUndefined();
        expect(createBrowserMcpServerSpy).not.toHaveBeenCalled();
        expect(mockLogger.error).not.toHaveBeenCalledWith(expect.stringContaining('browser'));
    });
});

describe('createMcpSharedDeps / createMcpServerInstances', () => {
    let spies: ReturnType<typeof spyOn>[];
    let mockOptions: MCPServersOptions;

    /** Builds a fresh, distinct mock McpServerConfig-shaped object for identity checks. */
    function freshServerConfig(name: string): McpServerInstance {
        return { name, version: '1.0.0' } as unknown as McpServerInstance;
    }

    beforeEach(() => {
        spies = [];
        mockOptions = {
            memoryBackend:         {} as unknown as MemoryToolBackend,
            memoryKeywordSearch:   noKeywordSearch,
            memoryRevisions:       noRevisions,
            operationalStateStore: {} as unknown as OperationalStateStore,
            messageSearchService:  {} as unknown as MessageSearchService,
            discordClient:         {} as unknown as Client,
            discordCapability:     { isReady: mock(() => true), sendText: mock(async () => ({ status: 'sent' as const, messageIds: [], chunkCount: 0 })) },
            verifiedSender:        { sendMessage: mock(async () => ({}) as Message), startThread: mock(async () => ({ id: 'thread' })) },
            questionRegistry:      {} as unknown as QuestionRegistry,
            channelRegistry:       {} as unknown as ChannelRegistryManager,
            inboxManager:          {} as unknown as InboxManager,
            timezone:              'America/New_York',
        };

        spies.push(
            spyOn(memoryMcpModule, 'createMemoryMCPServer').mockImplementation(() => freshServerConfig('memory')),
            spyOn(discordMcpModule, 'createDiscordMCPServer').mockImplementation(() => freshServerConfig('discord')),
            spyOn(healthMcpModule, 'createHealthMCPServer').mockImplementation(() => freshServerConfig('health')),
            spyOn(discordInboxMcpModule, 'createDiscordInboxMCPServer').mockImplementation(() => freshServerConfig('inbox')),
            spyOn(wikipediaMcpModule, 'createWikipediaMCPServer').mockImplementation(() => freshServerConfig('wikipedia')),
            spyOn(mediaMcpModule, 'createMediaMCPServer').mockImplementation(() => freshServerConfig('media'))
        );
    });

    afterEach(() => {
        for(const spy of spies) {
            try {
                spy.mockRestore();
            } catch{
                // Ignore errors - spy may already be restored
            }
        }
        spies.length = 0;
    });

    test('createMcpSharedDeps constructs DMTracker and BskyCheckpointManager exactly once', () => {
        const fakeDmTracker = {} as unknown as DMTracker;
        const fakeCheckpointManager = {} as unknown as BskyCheckpointManager;
        // Class constructor spies must supply a mockImplementation — bun's default
        // call-through wrapper drops `new.target`, which throws for real class bodies.
        // @ts-expect-error - Mocking constructor
        const dmTrackerSpy = spyOn(channelRegistryModule, 'DMTracker').mockImplementation(() => fakeDmTracker);
        // @ts-expect-error - Mocking constructor
        const checkpointSpy = spyOn(bskyCheckpointModule, 'BskyCheckpointManager').mockImplementation(() => fakeCheckpointManager);
        spies.push(dmTrackerSpy, checkpointSpy);

        const shared = mcpServersModule.createMcpSharedDeps(mockOptions);

        expect(dmTrackerSpy).toHaveBeenCalledTimes(1);
        expect(checkpointSpy).toHaveBeenCalledTimes(1);
        expect(checkpointSpy).toHaveBeenCalledWith({ store: mockOptions.operationalStateStore });
        expect(shared.dmTracker).toBe(fakeDmTracker);
        expect(shared.bskyCheckpointManager).toBe(fakeCheckpointManager);
    });

    test('createMcpServerInstances does not reconstruct DMTracker or BskyCheckpointManager across calls', () => {
        const fakeDmTracker = {} as unknown as DMTracker;
        const fakeCheckpointManager = {} as unknown as BskyCheckpointManager;
        // @ts-expect-error - Mocking constructor
        const dmTrackerSpy = spyOn(channelRegistryModule, 'DMTracker').mockImplementation(() => fakeDmTracker);
        // @ts-expect-error - Mocking constructor
        const checkpointSpy = spyOn(bskyCheckpointModule, 'BskyCheckpointManager').mockImplementation(() => fakeCheckpointManager);
        spies.push(dmTrackerSpy, checkpointSpy);

        const shared = mcpServersModule.createMcpSharedDeps(mockOptions);
        expect(dmTrackerSpy).toHaveBeenCalledTimes(1);
        expect(checkpointSpy).toHaveBeenCalledTimes(1);

        mcpServersModule.createMcpServerInstances(shared, { role: 'conversation' });
        mcpServersModule.createMcpServerInstances(shared, { role: 'conversation' });

        expect(dmTrackerSpy).toHaveBeenCalledTimes(1);
        expect(checkpointSpy).toHaveBeenCalledTimes(1);
    });

    test('createMcpServerInstances returns distinct instance objects per server across two calls', () => {
        const shared = mcpServersModule.createMcpSharedDeps(mockOptions);

        const first = mcpServersModule.createMcpServerInstances(shared, { role: 'conversation' });
        const second = mcpServersModule.createMcpServerInstances(shared, { role: 'conversation' });

        expect(first.memoryMcpServer).not.toBe(second.memoryMcpServer);
        expect(first.discordMcpServer).not.toBe(second.discordMcpServer);
        expect(first.inboxMcpServer).not.toBe(second.inboxMcpServer);
        expect(first.wikipediaMcpServer).not.toBe(second.wikipediaMcpServer);
        expect(first.mediaMcpServer).not.toBe(second.mediaMcpServer);
    });

    test("role 'perch' has no browserMcpServer even with a browserAdapter", () => {
        const shared = mcpServersModule.createMcpSharedDeps({
            ...mockOptions,
            browserAdapter:            {} as unknown as BrowserAdapter,
            browserMaxScreenshotBytes: 2_000_000,
            browserMaxTextBytes:       100_000,
        });
        const createBrowserMcpServerSpy = spyOn(browserMcpModule, 'createBrowserMCPServer').mockReturnValue({} as unknown as McpServerInstance);
        spies.push(createBrowserMcpServerSpy);

        const result = mcpServersModule.createMcpServerInstances(shared, { role: 'perch' });

        expect(result.browserMcpServer).toBeUndefined();
        expect(createBrowserMcpServerSpy).not.toHaveBeenCalled();
    });

    test("role 'conversation' creates browserMcpServer when a browserAdapter and byte caps are provided", () => {
        const shared = mcpServersModule.createMcpSharedDeps({
            ...mockOptions,
            browserAdapter:            {} as unknown as BrowserAdapter,
            browserPolicy:             { allowlist: undefined },
            browserMaxScreenshotBytes: 2_000_000,
            browserMaxTextBytes:       100_000,
        });
        const mockBrowserMcpServer = freshServerConfig('browser');
        const createBrowserMcpServerSpy = spyOn(browserMcpModule, 'createBrowserMCPServer').mockReturnValue(mockBrowserMcpServer);
        spies.push(createBrowserMcpServerSpy);

        const result = mcpServersModule.createMcpServerInstances(shared, { role: 'conversation' });

        expect(result.browserMcpServer).toBe(mockBrowserMcpServer);
        expect(createBrowserMcpServerSpy).toHaveBeenCalledTimes(1);
    });

    test('attaches emailServerFactory result as emailMcpServer when provided', () => {
        const shared = mcpServersModule.createMcpSharedDeps(mockOptions);
        const mockEmailMcpServer = freshServerConfig('email');
        const emailServerFactory = mock(() => mockEmailMcpServer);

        const result = mcpServersModule.createMcpServerInstances(shared, { role: 'conversation', emailServerFactory });

        expect(result.emailMcpServer).toBe(mockEmailMcpServer);
        expect(emailServerFactory).toHaveBeenCalledTimes(1);
    });

    test('emailMcpServer is undefined when emailServerFactory is omitted', () => {
        const shared = mcpServersModule.createMcpSharedDeps(mockOptions);

        const result = mcpServersModule.createMcpServerInstances(shared, { role: 'conversation' });

        expect(result.emailMcpServer).toBeUndefined();
    });

    test('attaches healthMcpServer when healthRegistry is supplied', () => {
        const shared = mcpServersModule.createMcpSharedDeps({
            ...mockOptions,
            healthRegistry: {} as unknown as ServiceHealthRegistry,
        });
        const mockHealthMcpServer = freshServerConfig('health');
        const createHealthMcpServerSpy = spyOn(healthMcpModule, 'createHealthMCPServer').mockReturnValue(mockHealthMcpServer);
        spies.push(createHealthMcpServerSpy);

        const result = mcpServersModule.createMcpServerInstances(shared, { role: 'conversation' });

        expect(result.healthMcpServer).toBe(mockHealthMcpServer);
        expect(createHealthMcpServerSpy).toHaveBeenCalledTimes(1);
    });

    test('builds the person context server with the history coordinator and the same health registry', () => {
        const historyCoordinator = {} as unknown as PersonHistoryCoordinator;
        const healthRegistry = {} as unknown as ServiceHealthRegistry;
        const shared = mcpServersModule.createMcpSharedDeps({ ...mockOptions, historyCoordinator, healthRegistry });
        const mockPersonContextServer = freshServerConfig('user-context');
        const createPersonContextSpy = spyOn(personContextMcpModule, 'createPersonContextMCPServer').mockReturnValue(mockPersonContextServer);
        spies.push(createPersonContextSpy, spyOn(healthMcpModule, 'createHealthMCPServer').mockReturnValue(freshServerConfig('health')));

        const result = mcpServersModule.createMcpServerInstances(shared, { role: 'conversation' });

        expect(result.personContextMcpServer).toBe(mockPersonContextServer);
        expect(createPersonContextSpy).toHaveBeenCalledTimes(1);
        const [personContextOptions] = createPersonContextSpy.mock.calls[0];
        expect(personContextOptions.coordinator).toBe(historyCoordinator);
        expect(personContextOptions.healthRegistry).toBe(healthRegistry);
    });

    test('healthMcpServer is undefined when healthRegistry is omitted', () => {
        const shared = mcpServersModule.createMcpSharedDeps(mockOptions);

        const result = mcpServersModule.createMcpServerInstances(shared, { role: 'conversation' });

        expect(result.healthMcpServer).toBeUndefined();
    });

    describe('zotero', () => {
        const zotero = { client: {}, metadata: {}, maxStoredFileBytes: 52_428_800, izzyUserId: 21_862_647, addPapersLock: {} } as unknown as ZoteroDeps;

        test.each(['conversation', 'perch'] as const)('passes only the Zotero deps and the browser host policy for the %s role', (role) => {
            const mockZoteroServer = freshServerConfig('zotero');
            const createZoteroSpy = spyOn(zoteroMcpModule, 'createZoteroMCPServer').mockReturnValue(mockZoteroServer);
            spies.push(createZoteroSpy);
            const policy = { allowlist: ['example.org'] };
            const shared = mcpServersModule.createMcpSharedDeps({ ...mockOptions, zotero, browserPolicy: policy, browserMaxTextBytes: 100_000, browserMaxScreenshotBytes: 2_000_000 });

            const result = mcpServersModule.createMcpServerInstances(shared, { role });

            expect(result.zoteroMcpServer).toBe(mockZoteroServer);
            expect(createZoteroSpy).toHaveBeenCalledTimes(1);
            expect(createZoteroSpy.mock.calls[0][0]).toEqual({ ...zotero, hostPolicy: policy });
        });

        test('defaults to a permissive policy object when no browser policy is given', () => {
            const createZoteroSpy = spyOn(zoteroMcpModule, 'createZoteroMCPServer').mockReturnValue(freshServerConfig('zotero'));
            spies.push(createZoteroSpy);
            const shared = mcpServersModule.createMcpSharedDeps({ ...mockOptions, zotero, browserMaxTextBytes: 1, browserMaxScreenshotBytes: 2 });

            mcpServersModule.createMcpServerInstances(shared, { role: 'conversation' });

            const { hostPolicy } = createZoteroSpy.mock.calls[0][0];
            expect(hostPolicy).toEqual({ allowlist: undefined });
            expect(Object.hasOwn(hostPolicy, 'allowlist')).toBe(true);
        });

        test.each([
            ['no caps', {}],
            ['text cap only', { browserMaxTextBytes: 1 }],
            ['screenshot cap only', { browserMaxScreenshotBytes: 2 }],
        ])('builds the zotero server when browser caps are absent (%s)', (_label, caps) => {
            const mockZoteroServer = freshServerConfig('zotero');
            const createZoteroSpy = spyOn(zoteroMcpModule, 'createZoteroMCPServer').mockReturnValue(mockZoteroServer);
            spies.push(createZoteroSpy);
            mockLogger.error.mockClear();
            const shared = mcpServersModule.createMcpSharedDeps({ ...mockOptions, zotero, ...caps });

            const result = mcpServersModule.createMcpServerInstances(shared, { role: 'conversation' });

            expect(result.zoteroMcpServer).toBe(mockZoteroServer);
            expect(createZoteroSpy).toHaveBeenCalledTimes(1);
            expect(createZoteroSpy.mock.calls[0][0]).toEqual({ ...zotero, hostPolicy: { allowlist: undefined } });
            expect(mockLogger.error).not.toHaveBeenCalled();
        });

        test('is absent when Zotero is not configured', () => {
            const createZoteroSpy = spyOn(zoteroMcpModule, 'createZoteroMCPServer');
            spies.push(createZoteroSpy);
            const shared = mcpServersModule.createMcpSharedDeps({ ...mockOptions, browserMaxTextBytes: 1, browserMaxScreenshotBytes: 2 });

            const result = mcpServersModule.createMcpServerInstances(shared, { role: 'conversation' });

            expect(result.zoteroMcpServer).toBeUndefined();
            expect(createZoteroSpy).not.toHaveBeenCalled();
        });
    });
});

describe('createMCPServers (P13b: the one-shot-path wrapper is deleted)', () => {
    test('the module no longer exports createMCPServers', () => {
        expect(mcpServersModule).not.toHaveProperty('createMCPServers');
    });
});
