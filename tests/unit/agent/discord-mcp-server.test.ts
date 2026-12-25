import { describe, test, expect, beforeEach, mock, afterEach, jest } from 'bun:test';
import path from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { Client, Message, MessageCreateOptions } from 'discord.js';
import { createDiscordMCPServer } from '../../../src/agent/discord-mcp-server';
import type { DiscordMcpChannelRegistry, MCPMessageSearchService } from '../../../src/agent/discord-ports';
import type { QuestionRegistry } from '../../../src/agent/question-registry';
import { PathSecurityError } from '../../../src/errors';
import type { SearchResponse, DiscordSearchResult } from '../../../src/integrations/discord/message-history/types';
import type { ChannelId, GuildId } from '../../../src/integrations/discord/types';
import { appendDeliveryCode, decodeDeliveryCode, deliveryTokenForBase, maxContentLengthForDeliveryCode } from '../../../src/utils/delivery-code';
import { printedCalls } from '../../helpers/printed-log';
import { mockFsPromises, mockLogger, resetMockFsPrefix, textContent } from '../../setup';

interface ZodShapeEntry {
    description?: string
    safeParse:    (v: unknown) => { success: boolean }
    unwrap:       () => { safeParse: (v: unknown) => { success: boolean } }
}
interface RegisteredTool {
    _meta?:      Record<string, unknown>
    handler:     (...args: unknown[]) => Promise<CallToolResult>
    description: string
    inputSchema: { shape: Record<string, ZodShapeEntry> }
    annotations: Record<string, boolean>
}
interface RegisteredToolInstance { _registeredTools: Record<string, RegisteredTool>, server: { _serverInfo: { version: string } } }

interface MockChannelFetch {
    fetch: ReturnType<typeof mock>
}
interface MockDiscordClient {
    user:     { id: string }
    channels: MockChannelFetch
    guilds?:  { cache: { values: ReturnType<typeof mock> } }
    users?:   { fetch: ReturnType<typeof mock> }
}
interface MockQuestionRegistry {
    register: ReturnType<typeof mock>
}
interface MockChannelRegistry {
    resolveChannelId:   ReturnType<typeof mock>
    muteChannel:        ReturnType<typeof mock>
    unmuteChannel:      ReturnType<typeof mock>
    getAllChannels:     ReturnType<typeof mock>
    getUnmutedChannels: ReturnType<typeof mock>
}
interface MockDMTracker {
    getOrCreateDMByUsername: ReturnType<typeof mock>
}
interface MockMessageSplitter {
    splitMessage: ReturnType<typeof mock>
}
interface MockButtonBuilder {
    buildQuestionButtons: ReturnType<typeof mock>
}
interface MockRetryHelper {
    withRetry: ReturnType<typeof mock>
}
interface MockVerifiedSender {
    sendMessage: ReturnType<typeof mock>
    startThread: ReturnType<typeof mock>
}
interface MockPersonAllowlist {
    isAllowed: ReturnType<typeof mock>
}
interface MockOutboundSender {
    isReady:  ReturnType<typeof mock>
    sendText: ReturnType<typeof mock>
}
interface MockHealthRegistry {
    isAvailable: ReturnType<typeof mock>
    getEntry:    ReturnType<typeof mock>
}

/** Arguments that route sendDiscordMessage down its direct (never queued) path in a channel without thread support. */
const DIRECT_SEND = { createThread: true, threadName: 'direct-path thread' } as const;

// Helper to create mock search result
const createMockSearchResult = (overrides: Partial<DiscordSearchResult> = {}): DiscordSearchResult => ({
    id:        '1234567890123456789',
    channelId: '9876543210987654321' as ChannelId,
    guildId:   '1111111111111111111' as GuildId,
    author:    {
        id:          '2222222222222222222',
        username:    'testuser',
        displayName: 'Test User',
    },
    content:     'Test message content',
    timestamp:   '2025-01-01T12:00:00.000Z',
    attachments: [],
    embeds:      [],
    reactions:   [],
    ...overrides,
});

// Helper to create mock search response
const createMockSearchResponse = (overrides: Partial<SearchResponse> = {}): SearchResponse => ({
    messages: [],
    metadata: {
        coverage:         'complete',
        fetched:          0,
        matchedInFetched: 0,
        timeRange:        {
            start: '2025-01-01T00:00:00.000Z',
            end:   '2025-01-07T00:00:00.000Z',
        },
    },
    ...overrides,
});

describe('createDiscordMCPServer', () => {
    let mockSearchService: MCPMessageSearchService;
    let mockClient: MockDiscordClient;
    let mockQuestionRegistry: MockQuestionRegistry;
    let mockChannelRegistry: MockChannelRegistry;
    let mockDMTracker: MockDMTracker;
    let mockMessageSplitter: MockMessageSplitter;
    let mockButtonBuilder: MockButtonBuilder;
    let mockRetryHelper: MockRetryHelper;
    let mockVerifiedSender: MockVerifiedSender;
    let mockOutboundSender: MockOutboundSender;

    beforeEach(() => {
        mockLogger.info.mockClear();
        mockLogger.warn.mockClear();
        mockSearchService = {
            searchMessages:    mock(() => Promise.resolve(createMockSearchResponse())),
            getRecentMessages: mock(() => Promise.resolve(createMockSearchResponse())),
            getMessageById:    mock(() => Promise.resolve(null)),
            getMessagesById:   mock(() => Promise.resolve([])),
        };

        // Mock Discord client
        mockClient = {
            user: {
                id: 'bot-user-id-12345',
            },
            channels: {
                fetch: mock(async () => ({
                    id:          '123456789012345678',
                    send:        mock(async (_content: string) => ({ id: 'sent-message-id' })),
                    reply:       mock(async (_content: string) => ({ id: 'reply-message-id' })),
                    isTextBased: () => true,
                    isThread:    () => false,
                    isDMBased:   () => false,
                })),
            },
        };

        // Mock question registry
        mockQuestionRegistry = {
            register: mock(() => Promise.resolve({
                questionId: 'test-question-id',
                state:      'cancelled',
                reason:     'interrupted',
                channelId:  '123456789012345678',
            })),
        };

        // Mock channel registry
        mockChannelRegistry = {
            resolveChannelId:   mock((nameOrId: string) => nameOrId as ChannelId),
            muteChannel:        mock(() => Promise.resolve()),
            unmuteChannel:      mock(() => Promise.resolve()),
            getAllChannels:     mock(() => []),
            getUnmutedChannels: mock(() => Promise.resolve([])),
        };

        // Mock DM tracker
        mockDMTracker = {
            getOrCreateDMByUsername: mock(() => Promise.resolve('dm-channel-id' as ChannelId)),
        };

        // Mock message splitter (default: return content in single chunk)
        mockMessageSplitter = {
            splitMessage: mock((content: string) => [content]),
        };

        // Mock button builder (default: return empty array)
        mockButtonBuilder = {
            buildQuestionButtons: mock(() => []),
        };

        // Mock retry helper (default: call fn directly without retry)
        mockRetryHelper = {
            withRetry: mock((fn: () => Promise<unknown>) => fn()),
        };

        // Verified sender (default: every request settles as Discord answered it)
        mockVerifiedSender = {
            sendMessage: mock((_channel: unknown, _deliveryToken: string, send: () => Promise<unknown>) => send()),
            startThread: mock((message: Message, name: string) => message.startThread({ name })),
        };

        // Outbox-backed sender (default: Discord ready, one message sent)
        mockOutboundSender = {
            isReady:  mock(() => true),
            sendText: mock(async () => ({ status: 'sent', messageIds: ['sent-message-id'], chunkCount: 1 })),
        };
    });

    // Helper to create server with current mocks and optional timezone/allowlist/health override
    const createServer = (timezone?: string, personAllowlist?: MockPersonAllowlist, healthRegistry?: MockHealthRegistry): ReturnType<typeof createDiscordMCPServer> => createDiscordMCPServer({
        searchService:    mockSearchService,
        client:           mockClient as unknown as Client,
        questionRegistry: mockQuestionRegistry as unknown as QuestionRegistry,
        channelRegistry:  mockChannelRegistry,
        dmTracker:        mockDMTracker,
        messageSplitter:  mockMessageSplitter,
        buttonBuilder:    mockButtonBuilder,
        retryHelper:      mockRetryHelper,
        verifiedSender:   mockVerifiedSender,
        outboundSender:   mockOutboundSender,
        healthRegistry:   healthRegistry as unknown as Parameters<typeof createDiscordMCPServer>[0]['healthRegistry'],
        timezone,
        personAllowlist:  personAllowlist as unknown as Parameters<typeof createDiscordMCPServer>[0]['personAllowlist'],
    });

    // Helper function to get tool handler from server instance
    const getToolHandler = (server: ReturnType<typeof createDiscordMCPServer>, toolName: string): ((...args: unknown[]) => Promise<CallToolResult>) => {
        return (server.instance as unknown as RegisteredToolInstance)._registeredTools[toolName].handler;
    };

    test.each([
        ['searchMessages', { channelId: '123' }],
        ['getRecentMessages', { channelId: '123' }],
        ['getMessageById', { channelId: '123', messageId: '456' }],
        ['sendDiscordMessage', { channelId: '123', content: 'hello' }],
        ['askUserQuestion', { channelId: '123', question: 'Proceed?' }],
        ['muteChannel', { channelId: '123' }],
        ['unmuteChannel', { channelId: '123' }],
    ])('%s identifies its tool when channel resolution fails', async (toolName, args) => {
        mockChannelRegistry.resolveChannelId = mock(() => {
            throw new Error('route unavailable');
        });

        const result = await getToolHandler(createServer(), toolName)(args);

        expect(result.isError).toBe(true);
        expect(mockLogger.warn).toHaveBeenCalledWith({ tool: toolName, error: new Error('route unavailable') }, 'MCP tool error');
    });

    test('listChannels reports each channel under its own id, name, guild, mute flag and well-known type', async () => {
        const channels = [
            { channelId: 'chan-1', channelName: 'general', guildId: 'guild-1', isMuted: false, isWellKnown: 'general' },
            { channelId: 'chan-2', channelName: 'random', guildId: 'guild-2', isMuted: true, isWellKnown: undefined },
        ];
        mockChannelRegistry.getUnmutedChannels = mock(() => Promise.resolve(channels));

        const result = await getToolHandler(createServer(), 'listChannels')({});

        expect(JSON.parse(textContent(result.content[0]))).toEqual({
            channels: [
                { channelId: 'chan-1', channelName: 'general', guildId: 'guild-1', isMuted: false, wellKnownType: 'general' },
                { channelId: 'chan-2', channelName: 'random', guildId: 'guild-2', isMuted: true },
            ],
            count: 2,
        });
    });

    test('listChannels identifies its tool when channel enumeration fails', async () => {
        mockChannelRegistry.getUnmutedChannels = mock(() => Promise.reject(new Error('registry unavailable')));

        const result = await getToolHandler(createServer(), 'listChannels')({});

        expect(result.isError).toBe(true);
        expect(mockLogger.warn).toHaveBeenCalledWith({ tool: 'listChannels', error: new Error('registry unavailable') }, 'MCP tool error');
    });

    test.each(['searchMessages', 'getRecentMessages'])('%s enriches a result batch and safely leaves malformed records alone', async (toolName) => {
        const response = createMockSearchResponse({
            messages: [
                createMockSearchResult({ id: 'valid', timestamp: '2025-01-15T14:30:00.000Z' }),
                { id: 'bad', timestamp: undefined } as unknown as DiscordSearchResult,
            ],
        });
        const search = mock(async () => response);
        mockSearchService.searchMessages = search;
        mockSearchService.getRecentMessages = search;

        const result = await getToolHandler(createServer('America/Los_Angeles'), toolName)({ channelId: '123456789012345678' });
        const parsed = JSON.parse(textContent(result.content[0])) as { messages: { id: string, localTimestamp?: string }[] };
        expect(result.isError).toBeUndefined();
        expect(parsed.messages).toHaveLength(2);
        expect(parsed.messages[0].localTimestamp).toBe('2025-01-15T06:30:00');
        expect(parsed.messages[1].localTimestamp).toBeUndefined();
        expect(search).toHaveBeenCalledTimes(1);
    });

    describe('createDiscordMCPServer function', () => {
        test.each([
            ['name', (server: ReturnType<typeof createDiscordMCPServer>) => server.name, 'discord'],
            ['type', (server: ReturnType<typeof createDiscordMCPServer>) => server.type, 'sdk'],
            ['version', (server: ReturnType<typeof createDiscordMCPServer>) => (server.instance as unknown as RegisteredToolInstance).server._serverInfo.version, '1.0.0'],
        ])('should create MCP server with correct %s', (_name, accessor, expected) => {
            const server = createServer();
            expect(accessor(server)).toEqual(expected);
        });

        test.each([
            ['searchMessages', 'Search Discord message history by text, time range, or both. It returns the oldest matching page and summarizes newer fetched matches in overflow. Always inspect metadata.coverage, metadata.fetched, and metadata.matchedInFetched: limitReached means the fetch cap was reached, not that all matching messages were fetched. Accepts channel ID or #channel-name format.'],
            ['getRecentMessages', 'Get the most recent messages from a Discord channel. It returns the newest page and a count-only overflow for older fetched messages. Always inspect metadata.coverage, metadata.fetched, and metadata.matchedInFetched: limitReached means the fetch cap was reached, not that all channel messages were fetched. Use searchMessages with time range for summaries. Accepts channel ID or #channel-name format.'],
            ['getMessageById', 'Fetch a specific Discord message by its ID, or multiple messages by an array of IDs. Accepts channel ID or #channel-name format.'],
            ['sendDiscordMessage', `Send a message to a Discord channel or DM to a user. Use this to communicate with users.

CRITICAL: Only use channel IDs from:
1. The channelId in a message you're responding to (preferred)
2. Your memory (/state/discord-channels)
3. Channel name: #general, #off-topic, etc.
4. @username format for DMs (e.g., "@alice" to send a DM)
5. Default: 1451694737026449581 (#general)

NEVER invent or guess channel IDs. If unsure, use #general.

The channel must always be given explicitly — there is no ambient conversation context.

Delivery: plain text messages go through a durable outbox. The result's "status" is "sent" (with messageIds), "queued" (the message could not be sent now, or Discord did not confirm it), or "partially_sent" (the first chunks were sent and the rest are queued). The result's note says whether queued text may already be in the channel. Never send queued text again: the outbox does that, after checking the channel for text that may already be there. If queued text is dropped (for example the message a queued reply answers was deleted, the channel does not exist, or Discord keeps rejecting it), you are notified with that text. Messages with files or createThread are never queued: if Discord is unavailable they return an error, so try again later. While Discord is unavailable, @username cannot be resolved; use the DM channel ID instead.`],
            ['addReaction', 'Add one or more emoji reactions to a Discord message. Accepts channel ID or #channel-name format.'],
            ['askUserQuestion', 'Ask a question and wait for the user to respond. Pauses processing until an answer is received or timeout. The returned state identifies whether the question was answered, timed out, or cancelled. Options are limited to 25 maximum (Discord limit). Accepts channel ID or #channel-name format. The channel and requesting user must always be given explicitly — there is no ambient conversation context. Questions are never queued: if Discord is unavailable this returns an error, so ask again later.'],
        ])('should have %s tool with description', (toolName, expectedDescription) => {
            const server = createServer();
            const tool = (server.instance as unknown as RegisteredToolInstance)._registeredTools[toolName];

            expect(tool.description).toBe(expectedDescription);
        });

        test.each([
            ['searchMessages', ['channelId', 'query', 'startTime', 'endTime', 'limit']],
            ['getRecentMessages', ['channelId', 'limit']],
            ['getMessageById', ['channelId', 'messageId']],
        ])('should have %s tool with correct input schema fields', (toolName, expectedFields) => {
            const server = createServer();
            const tool = (server.instance as unknown as RegisteredToolInstance)._registeredTools[toolName];

            for(const field of expectedFields) {
                expect(tool.inputSchema.shape[field]).toBeDefined();
            }
        });

        test.each([
            ['searchMessages',    { readOnlyHint: true,  destructiveHint: false, idempotentHint: true,  openWorldHint: true }],
            ['getRecentMessages', { readOnlyHint: true,  destructiveHint: false, idempotentHint: false, openWorldHint: true }],
            ['getMessageById',    { readOnlyHint: true,  destructiveHint: false, idempotentHint: true,  openWorldHint: true }],
            ['sendDiscordMessage', { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }],
            ['askUserQuestion',   { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }],
            ['addReaction',       { readOnlyHint: false, destructiveHint: false, idempotentHint: true,  openWorldHint: true }],
            ['muteChannel',       { readOnlyHint: false, destructiveHint: false, idempotentHint: true,  openWorldHint: true }],
            ['unmuteChannel',     { readOnlyHint: false, destructiveHint: false, idempotentHint: true,  openWorldHint: true }],
            ['listChannels',      { readOnlyHint: true,  destructiveHint: false, idempotentHint: true,  openWorldHint: true }],
        ])('should have %s tool with correct annotations', (toolName, expectedAnnotations) => {
            const server = createServer();
            const tool = (server.instance as unknown as RegisteredToolInstance)._registeredTools[toolName];

            expect(tool.annotations).toEqual(expectedAnnotations);
        });

        test('publishes meaningful input guidance for every registered tool', () => {
            const server = createServer();
            const registered = (server.instance as unknown as RegisteredToolInstance)._registeredTools;
            for(const [name, entry] of Object.entries(registered)) {
                expect(entry.description.length).toBeGreaterThan(15);
                for(const [fieldName, schema] of Object.entries(entry.inputSchema.shape)) {
                    expect(schema.description?.length, `${name}.${fieldName}`).toBeGreaterThan(8);
                }
            }
            expect(registered.sendDiscordMessage.description).toContain('NEVER invent or guess channel IDs');
            expect(registered.askUserQuestion.description).toContain('25 maximum');
            expect(registered.askUserQuestion.description).toContain('state');
            expect(registered.muteChannel.description).toContain('will not respond');
        });

        test('should accept timezone parameter for localTimestamp enrichment', () => {
            const server = createServer('America/New_York');
            // Server should be created successfully with timezone parameter
            expect(server.name).toBe('discord');
        });

        test('should mark every Discord tool as always loaded so tool search never defers it', () => {
            const server = createServer();
            const registered = (server.instance as unknown as RegisteredToolInstance)._registeredTools;
            const names = Object.keys(registered);
            expect(names.length).toBeGreaterThan(0);
            for(const name of names) {
                expect(registered[name]._meta).toEqual({ 'anthropic/alwaysLoad': true });
            }
        });
    });

    describe('searchMessages tool', () => {
        test('should return search results as JSON when messages found', async () => {
            const mockMessages = [
                createMockSearchResult({ id: '111', content: 'First message' }),
                createMockSearchResult({ id: '222', content: 'Second message' }),
            ];
            mockSearchService.searchMessages = mock(async () => createMockSearchResponse({
                messages: mockMessages,
                metadata: {
                    coverage:         'complete',
                    fetched:          2,
                    matchedInFetched: 2,
                    timeRange:        {
                        start: '2025-01-01T00:00:00.000Z',
                        end:   '2025-01-07T00:00:00.000Z',
                    },
                },
            }));

            const server = createServer();
            const handler = getToolHandler(server, 'searchMessages');

            const result = await handler({ channelId: '123456789012345678' });

            expect(result.content).toBeDefined();

            expect(result.content).toHaveLength(1);

            expect(result.content[0].type).toBe('text');

            const parsed = JSON.parse(textContent(result.content[0])) as SearchResponse;
            expect(parsed.messages).toHaveLength(2);
            expect(parsed.messages[0].content).toBe('First message');

            expect(result.isError).toBeUndefined();
        });

        test('should parse startTime from ISO string', async () => {
            mockSearchService.searchMessages = mock(async () => createMockSearchResponse());

            const server = createServer();
            const handler = getToolHandler(server, 'searchMessages');

            await handler({
                channelId: '123456789012345678',
                startTime: '2025-01-01T00:00:00.000Z',
            });

            expect(mockSearchService.searchMessages).toHaveBeenCalledWith(
                expect.objectContaining({
                    startTime: new Date('2025-01-01T00:00:00.000Z'),
                })
            );
        });

        test('should parse endTime from ISO string', async () => {
            mockSearchService.searchMessages = mock(async () => createMockSearchResponse());

            const server = createServer();
            const handler = getToolHandler(server, 'searchMessages');

            await handler({
                channelId: '123456789012345678',
                endTime:   '2025-01-15T23:59:59.000Z',
            });

            expect(mockSearchService.searchMessages).toHaveBeenCalledWith(
                expect.objectContaining({
                    endTime: new Date('2025-01-15T23:59:59.000Z'),
                })
            );
        });

        test('should return error when searchService throws Error', async () => {
            mockSearchService.searchMessages = mock(async () => {
                throw new Error('Discord API error');
            });

            const server = createServer();
            const handler = getToolHandler(server, 'searchMessages');

            const result = await handler({ channelId: '123456789012345678' });

            expect(result.content).toBeDefined();

            expect(result.content[0].type).toBe('text');

            expect(textContent(result.content[0])).toBe('Error: Discord API error');
            expect(textContent(result.content[0])).not.toBe('');

            expect(result.isError).toBe(true);
            // Verify error object structure (kills ObjectLiteral and StringLiteral mutants on line 463)
            expect(result.content).toHaveLength(1);
            expect(result.content[0]).toEqual({
                type: 'text',
                text: 'Error: Discord API error',
            });
        });

        test('should return error when searchService throws non-Error', async () => {
            mockSearchService.searchMessages = mock(async () => {
                throw 'Network failure';
            });

            const server = createServer();
            const handler = getToolHandler(server, 'searchMessages');

            const result = await handler({ channelId: '123456789012345678' });

            expect(textContent(result.content[0])).toBe('Error: Network failure');

            expect(result.isError).toBe(true);
        });

        test('should pass producible batch overflow summaries through unchanged', async () => {
            const overflow = {
                mode:            'summarized' as const,
                count:           5,
                summarizedCount: 5,
                batchSummaries:  [{
                    startTimestamp: '2025-01-01T00:00:00.000Z',
                    endTimestamp:   '2025-01-01T00:05:00.000Z',
                    messageCount:   5,
                    authors:        ['someuser'],
                    synopsis:       'Summary of older messages',
                }],
            };
            mockSearchService.searchMessages = mock(async () => createMockSearchResponse({
                messages: [createMockSearchResult()],
                overflow,
            }));

            const server = createServer();
            const handler = getToolHandler(server, 'searchMessages');

            const result = await handler({ channelId: '123456789012345678' });

            const parsed = JSON.parse(textContent(result.content[0])) as SearchResponse;
            expect(parsed.overflow).toEqual(overflow);
        });

        test('should add localTimestamp when timezone is provided', async () => {
            const mockMessages = [
                createMockSearchResult({ id: '111', timestamp: '2025-01-15T14:30:00.000Z' }),
                createMockSearchResult({ id: '222', timestamp: '2025-01-15T16:45:00.000Z' }),
            ];
            mockSearchService.searchMessages = mock(async () => createMockSearchResponse({
                messages: mockMessages,
            }));

            const server = createServer('America/Los_Angeles');
            const handler = getToolHandler(server, 'searchMessages');

            const result = await handler({ channelId: '123456789012345678' });

            const parsed = JSON.parse(textContent(result.content[0])) as SearchResponse;
            expect(parsed.messages[0].localTimestamp).toBeDefined();
            expect(parsed.messages[0].localTimestamp).toBe('2025-01-15T06:30:00');
            expect(parsed.messages[1].localTimestamp).toBe('2025-01-15T08:45:00');
        });

        test('should not add localTimestamp when timezone is not provided', async () => {
            const mockMessages = [
                createMockSearchResult({ id: '111', timestamp: '2025-01-15T14:30:00.000Z' }),
            ];
            mockSearchService.searchMessages = mock(async () => createMockSearchResponse({
                messages: mockMessages,
            }));

            const server = createServer();
            const handler = getToolHandler(server, 'searchMessages');

            const result = await handler({ channelId: '123456789012345678' });

            const parsed = JSON.parse(textContent(result.content[0])) as SearchResponse;
            expect(parsed.messages[0].localTimestamp).toBeUndefined();
        });

        test('should use default limit of 10 when limit not provided', async () => {
            mockSearchService.searchMessages = mock(async () => createMockSearchResponse());

            const server = createServer();
            const handler = getToolHandler(server, 'searchMessages');

            await handler({ channelId: '123456789012345678' });

            expect(mockSearchService.searchMessages).toHaveBeenCalledWith(
                expect.objectContaining({ limit: 10 })
            );
        });
    });

    describe('getRecentMessages tool', () => {
        test('should return recent messages as JSON', async () => {
            const mockMessages = [
                createMockSearchResult({ id: '111', content: 'Recent message 1' }),
                createMockSearchResult({ id: '222', content: 'Recent message 2' }),
            ];
            mockSearchService.getRecentMessages = mock(async () => createMockSearchResponse({
                messages: mockMessages,
                metadata: {
                    coverage:         'complete',
                    fetched:          2,
                    matchedInFetched: 2,
                    timeRange:        {
                        start: '2025-01-01T00:00:00.000Z',
                        end:   '2025-01-07T00:00:00.000Z',
                    },
                },
            }));

            const server = createServer();
            const handler = getToolHandler(server, 'getRecentMessages');

            const result = await handler({ channelId: '123456789012345678' });

            expect(result.content).toBeDefined();

            expect(result.content[0].type).toBe('text');

            const parsed = JSON.parse(textContent(result.content[0])) as SearchResponse;
            expect(parsed.messages).toHaveLength(2);
            expect(parsed.messages[0].content).toBe('Recent message 1');

            expect(result.isError).toBeUndefined();
        });

        test('should return error when searchService throws Error', async () => {
            mockSearchService.getRecentMessages = mock(async () => {
                throw new Error('Channel not found');
            });

            const server = createServer();
            const handler = getToolHandler(server, 'getRecentMessages');

            const result = await handler({ channelId: '123456789012345678' });

            expect(textContent(result.content[0])).toBe('Error: Channel not found');
            expect(textContent(result.content[0])).not.toBe('');

            expect(result.isError).toBe(true);
            // Verify error object structure (kills ObjectLiteral and StringLiteral mutants on line 493)
            expect(result.content).toHaveLength(1);
            expect(result.content[0]).toEqual({
                type: 'text',
                text: 'Error: Channel not found',
            });
        });

        test('should return error when searchService throws non-Error', async () => {
            mockSearchService.getRecentMessages = mock(async () => {
                throw { code: 'TIMEOUT' };
            });

            const server = createServer();
            const handler = getToolHandler(server, 'getRecentMessages');

            const result = await handler({ channelId: '123456789012345678' });

            expect(textContent(result.content[0])).toContain('Error:');

            expect(result.isError).toBe(true);
        });

        test('should add localTimestamp when timezone is provided', async () => {
            const mockMessages = [
                createMockSearchResult({ id: '111', timestamp: '2025-01-15T14:30:00.000Z' }),
                createMockSearchResult({ id: '222', timestamp: '2025-01-15T16:45:00.000Z' }),
            ];
            mockSearchService.getRecentMessages = mock(async () => createMockSearchResponse({
                messages: mockMessages,
            }));

            const server = createServer('America/Los_Angeles');
            const handler = getToolHandler(server, 'getRecentMessages');

            const result = await handler({ channelId: '123456789012345678' });

            const parsed = JSON.parse(textContent(result.content[0])) as SearchResponse;
            expect(parsed.messages[0].localTimestamp).toBeDefined();
            expect(parsed.messages[0].localTimestamp).toBe('2025-01-15T06:30:00');
            expect(parsed.messages[1].localTimestamp).toBe('2025-01-15T08:45:00');
        });

        test('should not add localTimestamp when timezone is not provided', async () => {
            const mockMessages = [
                createMockSearchResult({ id: '111', timestamp: '2025-01-15T14:30:00.000Z' }),
            ];
            mockSearchService.getRecentMessages = mock(async () => createMockSearchResponse({
                messages: mockMessages,
            }));

            const server = createServer();
            const handler = getToolHandler(server, 'getRecentMessages');

            const result = await handler({ channelId: '123456789012345678' });

            const parsed = JSON.parse(textContent(result.content[0])) as SearchResponse;
            expect(parsed.messages[0].localTimestamp).toBeUndefined();
        });

        test('should use default limit of 10 when limit not provided', async () => {
            mockSearchService.getRecentMessages = mock(async () => createMockSearchResponse());

            const server = createServer();
            const handler = getToolHandler(server, 'getRecentMessages');

            await handler({ channelId: '123456789012345678' });

            expect(mockSearchService.getRecentMessages).toHaveBeenCalledWith('123456789012345678', 10);
        });
    });

    describe('getMessageById tool', () => {
        test('should return message as JSON when found', async () => {
            const mockMessage = createMockSearchResult({
                id:      '999888777666555444',
                content: 'Specific message content',
            });
            mockSearchService.getMessageById = mock(async () => mockMessage);

            const server = createServer();
            const handler = getToolHandler(server, 'getMessageById');

            const result = await handler({
                channelId: '123456789012345678',
                messageId: '999888777666555444',
            });

            expect(result.content).toBeDefined();

            expect(result.content[0].type).toBe('text');

            const parsed = JSON.parse(textContent(result.content[0])) as DiscordSearchResult;
            expect(parsed.id).toBe('999888777666555444');
            expect(parsed.content).toBe('Specific message content');

            expect(result.isError).toBeUndefined();
        });

        test('should return "Message not found" when message does not exist', async () => {
            mockSearchService.getMessageById = mock(() => Promise.resolve(null));

            const server = createServer();
            const handler = getToolHandler(server, 'getMessageById');

            const result = await handler({
                channelId: '123456789012345678',
                messageId: '000000000000000000',
            });

            expect(result.content).toBeDefined();

            expect(result.content[0].type).toBe('text');

            expect(textContent(result.content[0])).toBe('Message not found');

            expect(result.isError).toBeUndefined();
        });

        test('should add localTimestamp when timezone is provided', async () => {
            const mockMessage = createMockSearchResult({
                id:        '999888777666555444',
                content:   'Specific message content',
                timestamp: '2025-01-15T14:30:00.000Z',
            });
            mockSearchService.getMessageById = mock(async () => mockMessage);

            const server = createServer('America/Los_Angeles');
            const handler = getToolHandler(server, 'getMessageById');

            const result = await handler({
                channelId: '123456789012345678',
                messageId: '999888777666555444',
            });

            const parsed = JSON.parse(textContent(result.content[0])) as DiscordSearchResult;
            expect(parsed.localTimestamp).toBeDefined();
            expect(parsed.localTimestamp).toBe('2025-01-15T06:30:00');
        });

        test('should not add localTimestamp when timezone is not provided', async () => {
            const mockMessage = createMockSearchResult({
                id:        '999888777666555444',
                content:   'Specific message content',
                timestamp: '2025-01-15T14:30:00.000Z',
            });
            mockSearchService.getMessageById = mock(async () => mockMessage);

            const server = createServer();
            const handler = getToolHandler(server, 'getMessageById');

            const result = await handler({
                channelId: '123456789012345678',
                messageId: '999888777666555444',
            });

            const parsed = JSON.parse(textContent(result.content[0])) as DiscordSearchResult;
            expect(parsed.localTimestamp).toBeUndefined();
        });

        test('should return error when searchService throws Error', async () => {
            mockSearchService.getMessageById = mock(async () => {
                throw new Error('Access denied');
            });

            const server = createServer();
            const handler = getToolHandler(server, 'getMessageById');

            const result = await handler({
                channelId: '123456789012345678',
                messageId: '999888777666555444',
            });

            expect(textContent(result.content[0])).toBe('Error: Access denied');
            expect(textContent(result.content[0])).not.toBe('');

            expect(result.isError).toBe(true);
            // Verify error object structure (kills ObjectLiteral and StringLiteral mutants on line 539)
            expect(result.content).toHaveLength(1);
            expect(result.content[0]).toEqual({
                type: 'text',
                text: 'Error: Access denied',
            });
        });

        test('should return error when searchService throws non-Error', async () => {
            mockSearchService.getMessageById = mock(async () => {
                throw 'Unknown error';
            });

            const server = createServer();
            const handler = getToolHandler(server, 'getMessageById');

            const result = await handler({
                channelId: '123456789012345678',
                messageId: '999888777666555444',
            });

            expect(textContent(result.content[0])).toBe('Error: Unknown error');

            expect(result.isError).toBe(true);
        });

        test('should fetch multiple messages when given array', async () => {
            const mockMessages = [
                createMockSearchResult({ id: '111111111111111111', content: 'First message' }),
                createMockSearchResult({ id: '222222222222222222', content: 'Second message' }),
            ];
            mockSearchService.getMessagesById = mock(async () => mockMessages);

            const server = createServer();
            const handler = getToolHandler(server, 'getMessageById');

            const result = await handler({
                channelId: '123456789012345678',
                messageId: ['111111111111111111', '222222222222222222'],
            });

            expect(result.content).toBeDefined();

            expect(result.content[0].type).toBe('text');

            const parsed = JSON.parse(textContent(result.content[0])) as DiscordSearchResult[];
            expect(parsed).toHaveLength(2);
            expect(parsed[0].content).toBe('First message');
            expect(parsed[1].content).toBe('Second message');

            expect(result.isError).toBeUndefined();
        });

        test('should return array for array input even with single element', async () => {
            const mockMessages = [
                createMockSearchResult({ id: '111111111111111111', content: 'Single message' }),
            ];
            mockSearchService.getMessagesById = mock(async () => mockMessages);

            const server = createServer();
            const handler = getToolHandler(server, 'getMessageById');

            const result = await handler({
                channelId: '123456789012345678',
                messageId: ['111111111111111111'],
            });

            const parsed = JSON.parse(textContent(result.content[0])) as DiscordSearchResult[];
            expect(Array.isArray(parsed)).toBe(true);
            expect(parsed).toHaveLength(1);
        });

        test('should add localTimestamp to all messages when timezone is provided with array input', async () => {
            const mockMessages = [
                createMockSearchResult({
                    id:        '111111111111111111',
                    content:   'First message',
                    timestamp: '2025-01-15T14:30:00.000Z',
                }),
                createMockSearchResult({
                    id:        '222222222222222222',
                    content:   'Second message',
                    timestamp: '2025-01-15T16:45:00.000Z',
                }),
            ];
            mockSearchService.getMessagesById = mock(async () => mockMessages);

            const server = createServer('America/Los_Angeles');
            const handler = getToolHandler(server, 'getMessageById');

            const result = await handler({
                channelId: '123456789012345678',
                messageId: ['111111111111111111', '222222222222222222'],
            });

            const parsed = JSON.parse(textContent(result.content[0])) as DiscordSearchResult[];
            expect(parsed).toHaveLength(2);
            expect(parsed[0].localTimestamp).toBeDefined();
            expect(parsed[0].localTimestamp).toBe('2025-01-15T06:30:00');
            expect(parsed[1].localTimestamp).toBeDefined();
            expect(parsed[1].localTimestamp).toBe('2025-01-15T08:45:00');
        });

        test('should handle empty array', async () => {
            mockSearchService.getMessagesById = mock(async () => []);

            const server = createServer();
            const handler = getToolHandler(server, 'getMessageById');

            const result = await handler({
                channelId: '123456789012345678',
                messageId: [],
            });

            const parsed = JSON.parse(textContent(result.content[0])) as DiscordSearchResult[];
            expect(parsed).toHaveLength(0);

            expect(result.isError).toBeUndefined();
        });

        test('should handle some messages not found in batch', async () => {
            // Only 2 of 3 messages found
            const mockMessages = [
                createMockSearchResult({ id: '111111111111111111', content: 'First message' }),
                createMockSearchResult({ id: '333333333333333333', content: 'Third message' }),
            ];
            mockSearchService.getMessagesById = mock(async () => mockMessages);

            const server = createServer();
            const handler = getToolHandler(server, 'getMessageById');

            const result = await handler({
                channelId: '123456789012345678',
                messageId: ['111111111111111111', '222222222222222222', '333333333333333333'],
            });

            const parsed = JSON.parse(textContent(result.content[0])) as DiscordSearchResult[];
            expect(parsed).toHaveLength(2);

            expect(result.isError).toBeUndefined();
        });

        test('should return error when getMessagesById throws Error', async () => {
            mockSearchService.getMessagesById = mock(async () => {
                throw new Error('Batch fetch failed');
            });

            const server = createServer();
            const handler = getToolHandler(server, 'getMessageById');

            const result = await handler({
                channelId: '123456789012345678',
                messageId: ['111111111111111111'],
            });

            expect(textContent(result.content[0])).toBe('Error: Batch fetch failed');

            expect(result.isError).toBe(true);
        });

        test('should accept union schema for messageId (string or array)', () => {
            const server = createServer();
            const byIdTool = (server.instance as unknown as RegisteredToolInstance)._registeredTools.getMessageById;

            const schema = byIdTool.inputSchema.shape.messageId;

            // Should accept string
            expect(schema.safeParse('123456789012345678').success).toBe(true);
            // Should accept array of strings
            expect(schema.safeParse(['123456789012345678', '987654321098765432']).success).toBe(true);
            // Should accept empty array
            expect(schema.safeParse([]).success).toBe(true);
        });
    });

    describe('limit validation', () => {
        test.each([
            ['searchMessages', 50, true],
            ['searchMessages', 100, true],
            ['searchMessages', 101, false],
            ['searchMessages', 0, false],
            ['searchMessages', -1, false],
            ['getRecentMessages', 25, true],
            ['getRecentMessages', 100, true],
            ['getRecentMessages', 101, false],
        ])('should validate %s limit schema for value %d (expect success: %s)', (toolName, value, expectedSuccess) => {
            const server = createServer();
            const tool = (server.instance as unknown as RegisteredToolInstance)._registeredTools[toolName];
            const result = tool.inputSchema.shape.limit.unwrap().safeParse(value);

            expect(result.success).toBe(expectedSuccess);
        });
    });

    describe('sendDiscordMessage tool', () => {
        afterEach(() => {
            jest.restoreAllMocks();
        });

        test('should have sendDiscordMessage tool with correct description', () => {
            const server = createServer();
            const tool = (server.instance as unknown as RegisteredToolInstance)._registeredTools.sendDiscordMessage;

            expect(tool.description).toBe(`Send a message to a Discord channel or DM to a user. Use this to communicate with users.

CRITICAL: Only use channel IDs from:
1. The channelId in a message you're responding to (preferred)
2. Your memory (/state/discord-channels)
3. Channel name: #general, #off-topic, etc.
4. @username format for DMs (e.g., "@alice" to send a DM)
5. Default: 1451694737026449581 (#general)

NEVER invent or guess channel IDs. If unsure, use #general.

The channel must always be given explicitly — there is no ambient conversation context.

Delivery: plain text messages go through a durable outbox. The result's "status" is "sent" (with messageIds), "queued" (the message could not be sent now, or Discord did not confirm it), or "partially_sent" (the first chunks were sent and the rest are queued). The result's note says whether queued text may already be in the channel. Never send queued text again: the outbox does that, after checking the channel for text that may already be there. If queued text is dropped (for example the message a queued reply answers was deleted, the channel does not exist, or Discord keeps rejecting it), you are notified with that text. Messages with files or createThread are never queued: if Discord is unavailable they return an error, so try again later. While Discord is unavailable, @username cannot be resolved; use the DM channel ID instead.`);
        });

        test('should have correct input schema fields', () => {
            const server = createServer();
            const tool = (server.instance as unknown as RegisteredToolInstance)._registeredTools.sendDiscordMessage;

            const shape = tool.inputSchema.shape;
            expect(shape.channelId).toBeDefined();
            expect(shape.content).toBeDefined();
            expect(shape.replyToMessageId).toBeDefined();
            expect(shape.createThread).toBeDefined();
            expect(shape.threadName).toBeDefined();
            expect(shape.requestingUserId).toBeDefined();
        });

        test.each([
            ['a single file path string', 'attachment.png'],
            ['an array of file path strings', ['attachment1.png', 'attachment2.png']],
        ])('should accept %s for the files field', (_description, value) => {
            const server = createServer();
            const tool = (server.instance as unknown as RegisteredToolInstance)._registeredTools.sendDiscordMessage;

            const result = tool.inputSchema.shape.files.unwrap().safeParse(value);

            expect(result.success).toBe(true);
        });

        test('should send a plain message through the outbox-backed sender', async () => {
            const result = await getToolHandler(createServer(), 'sendDiscordMessage')({
                channelId: '123456789012345678',
                content:   'Test message',
            });

            expect(result).toEqual({ content: [{ type: 'text', text: JSON.stringify({ success: true, status: 'sent', messageIds: ['sent-message-id'], chunksCount: 1 }, null, 2) }] });
            expect(mockOutboundSender.sendText).toHaveBeenCalledTimes(1);
            expect(mockOutboundSender.sendText).toHaveBeenCalledWith('123456789012345678', 'Test message', { replyToMessageId: undefined });
            expect(mockClient.channels.fetch).not.toHaveBeenCalled();
            expect(mockMessageSplitter.splitMessage).not.toHaveBeenCalled();
        });

        test('should log an outbox-backed send with its requestingUserId, channel and status', async () => {
            const infoSpy = mockLogger.info;
            infoSpy.mockClear();

            const result = await getToolHandler(createServer(), 'sendDiscordMessage')({
                channelId:        '#general',
                content:          'Test message',
                requestingUserId: 'user-456',
            });

            expect(result.isError).toBeUndefined();
            expect(infoSpy).toHaveBeenCalledWith({ requestingUserId: 'user-456', channelId: '#general', status: 'sent', msg: 'Outbox-backed message send via MCP tool' });
        });

        test('should pass requestingUserId through to the direct-path "Message sent via MCP tool" log', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                send:        mock(async (_content: string) => ({ id: 'sent-message-id' })),
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
            };
            mockClient.channels.fetch = mock(async () => mockChannel);
            const infoSpy = mockLogger.info;
            infoSpy.mockClear();

            const result = await getToolHandler(createServer(), 'sendDiscordMessage')({
                channelId:        '123456789012345678',
                content:          'Test message',
                requestingUserId: 'user-456',
                ...DIRECT_SEND,
            });

            expect(result.isError).toBeUndefined();
            expect(infoSpy).toHaveBeenCalledWith({ requestingUserId: 'user-456', channelId: '123456789012345678', messageIds: ['sent-message-id'], msg: 'Message sent via MCP tool' });
        });

        test('should resolve #channel-name to channel ID via registry', async () => {
            // Set up channel registry to resolve #test-channel to its ID
            mockChannelRegistry.resolveChannelId = mock((_nameOrId: string) => '999888777666555444' as ChannelId);

            const result = await getToolHandler(createServer(), 'sendDiscordMessage')({
                channelId: '#test-channel',
                content:   'Test message',
            });

            expect(result.isError).toBeUndefined();
            // The RESOLVED channel ID is sent to, not the literal #test-channel
            expect(mockOutboundSender.sendText).toHaveBeenCalledWith('999888777666555444', 'Test message', { replyToMessageId: undefined });
            expect(mockChannelRegistry.resolveChannelId).toHaveBeenCalledWith('#test-channel');
        });

        test('should split and send long messages in multiple chunks', async () => {
            const sentMessages: { content: string, reference?: string }[] = [];
            const mockChannel = {
                isTextBased: () => true,
                send:        mock(async (options: MessageCreateOptions | string) => {
                    const msg = {
                        id:      `msg-${sentMessages.length + 1}`,
                        content: typeof options === 'string' ? options : options.content,
                    };
                    sentMessages.push({
                        content:   msg.content!,
                        reference: typeof options !== 'string' && options.reply ? String((options.reply as { messageReference: string }).messageReference) : undefined,
                    });
                    return msg;
                }),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            // Set up splitter to return 2 chunks for long content
            mockMessageSplitter.splitMessage = mock((content: string) => [
                content.slice(0, 1000),
                content.slice(1000),
            ]);

            const server = createServer();
            const handler = getToolHandler(server, 'sendDiscordMessage');

            // Create content just over 2000 chars (will be split into 2 chunks)
            const longContent = 'a'.repeat(2001);

            const result = await handler({
                channelId: '123456789012345678',
                content:   longContent,
                ...DIRECT_SEND,
            });

            // Should succeed, not error
            expect(result.isError).toBeUndefined();

            // Parse response
            const parsed = JSON.parse(textContent(result.content[0])) as { success: boolean, messageIds: string[], chunksCount: number };
            expect(parsed.success).toBe(true);
            expect(parsed.messageIds).toEqual(['msg-1', 'msg-2']);
            expect(parsed.chunksCount).toBe(2);

            // Verify multiple sends occurred
            expect(sentMessages).toHaveLength(2);
        });

        test('sendDirect tags every chunk with its own decodable delivery code and nonce', async () => {
            const sentPayloads: { content: string, nonce: string, enforceNonce: boolean }[] = [];
            const mockChannel = {
                isTextBased: () => true,
                send:        mock(async (options: MessageCreateOptions) => {
                    sentPayloads.push(options as unknown as { content: string, nonce: string, enforceNonce: boolean });
                    return { id: `msg-${sentPayloads.length}` };
                }),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);
            mockMessageSplitter.splitMessage = mock(() => ['first chunk', 'second chunk']);

            await getToolHandler(createServer(), 'sendDiscordMessage')({
                channelId: '123456789012345678',
                content:   'split message',
                ...DIRECT_SEND,
            });

            expect(sentPayloads).toHaveLength(2);
            const [first, second] = sentPayloads;
            expect(decodeDeliveryCode(first.content)).toBe(first.nonce);
            expect(decodeDeliveryCode(second.content)).toBe(second.nonce);
            expect(first.nonce).not.toBe(second.nonce);
            // The two nonces differ only in their trailing (fixed-width) part suffix.
            expect(first.nonce.slice(0, -6)).toBe(second.nonce.slice(0, -6));
            expect(first.enforceNonce).toBe(true);
            expect(second.enforceNonce).toBe(true);
        });

        test('sendDirect numbers the chunks of a three-part message 0, 1 and 2 in their delivery tokens', async () => {
            const nonces: string[] = [];
            const mockChannel = {
                isTextBased: () => true,
                send:        mock(async (options: MessageCreateOptions) => {
                    nonces.push(options.nonce as string);
                    return { id: `msg-${nonces.length}` };
                }),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);
            mockMessageSplitter.splitMessage = mock(() => ['one', 'two', 'three']);

            await getToolHandler(createServer(), 'sendDiscordMessage')({
                channelId: '123456789012345678',
                content:   'split message',
                ...DIRECT_SEND,
            });

            const base = nonces[0].slice(0, -6);
            expect(nonces).toEqual([0, 1, 2].map((part) => {
                const suffix = deliveryTokenForBase('', part).slice(-6);
                return `${base}${suffix}`;
            }));
        });

        test('sendDirect reserves the delivery-code budget before splitting', async () => {
            const mockChannel = {
                isTextBased: () => true,
                send:        mock(async () => ({ id: 'sent-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            await getToolHandler(createServer(), 'sendDiscordMessage')({
                channelId: '123456789012345678',
                content:   'short',
                ...DIRECT_SEND,
            });

            expect(mockMessageSplitter.splitMessage).toHaveBeenCalledTimes(1);
            const [, budget] = mockMessageSplitter.splitMessage.mock.calls[0] as [string, number];
            expect(budget).toBe(maxContentLengthForDeliveryCode(deliveryTokenForBase('0'.repeat(16), 0)));
            expect(budget).toBeLessThan(2000);
        });

        test('should start a thread from the first message when content is split into chunks', async () => {
            const firstMessage = {
                id:          'first-message',
                startThread: mock(async () => ({ id: 'thread-from-first' })),
            };
            const secondMessage = { id: 'second-message', startThread: mock(async () => ({ id: 'thread-from-second' })) };
            let sendCount = 0;
            const mockChannel = {
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                threads:     {},
                send:        mock(async () => {
                    sendCount++;
                    return sendCount === 1 ? firstMessage : secondMessage;
                }),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);
            mockMessageSplitter.splitMessage = mock(() => ['first chunk', 'second chunk']);

            const result = await getToolHandler(createServer(), 'sendDiscordMessage')({
                channelId:    '123456789012345678',
                content:      'split message',
                createThread: true,
                threadName:   'Split thread',
            });

            const parsed = JSON.parse(textContent(result.content[0])) as { messageIds: string[], threadId: string };
            expect(parsed.messageIds).toEqual(['first-message', 'second-message']);
            expect(parsed.threadId).toBe('thread-from-first');
            expect(firstMessage.startThread).toHaveBeenCalledWith({ name: 'Split thread' });
            expect(secondMessage.startThread).not.toHaveBeenCalled();
        });

        test('should only apply reply to first chunk when splitting', async () => {
            const sentMessages: { content: string, hasReply: boolean }[] = [];
            const mockMessage = {
                id:    'original-msg-id',
                reply: mock(async (content: string) => {
                    const msg = {
                        id: `msg-${sentMessages.length + 1}`,
                        content,
                    };
                    sentMessages.push({
                        content:  msg.content,
                        hasReply: true,
                    });
                    return msg;
                }),
            };
            const mockChannel = {
                isTextBased: () => true,
                messages:    {
                    fetch: mock(async () => mockMessage),
                },
                send: mock(async (options: MessageCreateOptions | string) => {
                    const msg = {
                        id:      `msg-${sentMessages.length + 1}`,
                        content: typeof options === 'string' ? options : options.content,
                    };
                    sentMessages.push({
                        content:  msg.content!,
                        hasReply: false,
                    });
                    return msg;
                }),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            // Set up splitter to return 2 chunks for long content
            mockMessageSplitter.splitMessage = mock((content: string) => [
                content.slice(0, 1000),
                content.slice(1000),
            ]);

            const server = createServer();
            const handler = getToolHandler(server, 'sendDiscordMessage');

            const longContent = 'a'.repeat(2001);

            await handler({
                channelId:        '123456789012345678',
                content:          longContent,
                replyToMessageId: 'original-msg-id',
                ...DIRECT_SEND,
            });

            // First message should have reply
            expect(sentMessages[0].hasReply).toBe(true);
            // Second message should NOT have reply
            expect(sentMessages[1].hasReply).toBe(false);
        });

        test('should return messageIds array even for single chunk', async () => {
            const mockChannel = {
                isTextBased: () => true,
                send:        mock(async () => ({ id: 'msg-1' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'sendDiscordMessage');

            const result = await handler({
                channelId: '123456789012345678',
                content:   'Short message',
                ...DIRECT_SEND,
            });

            const parsed = JSON.parse(textContent(result.content[0])) as { success: boolean, messageIds: string[], chunksCount: number };
            expect(parsed.success).toBe(true);
            expect(parsed.messageIds).toEqual(['msg-1']);
            expect(parsed.chunksCount).toBe(1);
        });

        test('should return error when channel not found', async () => {
            mockClient.channels.fetch = mock(async () => null);

            const server = createServer();
            const handler = getToolHandler(server, 'sendDiscordMessage');

            const result = await handler({
                channelId: '123456789012345678',
                content:   'Test message',
                ...DIRECT_SEND,
            });

            expect(result.isError).toBe(true);

            expect(textContent(result.content[0])).toContain('Channel not found');
            expect(textContent(result.content[0])).not.toBe('');
            // Verify error object structure (kills ObjectLiteral and StringLiteral mutants on lines 86)
            expect(result.content).toHaveLength(1);
            expect(result.content[0].type).toBe('text');
            expect(textContent(result.content[0])).toBe('Error: Channel not found');
            expect(mockLogger.warn).toHaveBeenCalledWith(
                { channelId: '123456789012345678' },
                'Discord tool returned error: Channel not found'
            );
        });

        test('should return error when missing threadName with createThread', async () => {
            const server = createServer();
            const handler = getToolHandler(server, 'sendDiscordMessage');

            const result = await handler({
                channelId:    '123456789012345678',
                content:      'Test message',
                createThread: true,
            });

            expect(result.isError).toBe(true);

            expect(textContent(result.content[0])).toContain('threadName is required');
            expect(mockLogger.warn).toHaveBeenCalledWith({ createThread: true, threadName: undefined }, 'Discord tool returned error: threadName required when createThread is true');
        });

        test('should return error when createThread is true with empty threadName', async () => {
            const server = createServer();
            const handler = getToolHandler(server, 'sendDiscordMessage');

            const result = await handler({
                channelId:    '123456789012345678',
                content:      'Test message',
                createThread: true,
                threadName:   '',
            });

            expect(result.isError).toBe(true);

            expect(textContent(result.content[0])).toContain('threadName is required');
            expect(textContent(result.content[0])).not.toBe('');
            // Verify error object structure (kills ObjectLiteral and StringLiteral mutants on lines 61-62)
            expect(result.content).toHaveLength(1);
            expect(result.content[0].type).toBe('text');
            expect(textContent(result.content[0])).toBe('Error: threadName is required when createThread is true');
            expect(mockLogger.warn).toHaveBeenCalledWith({ createThread: true, threadName: '' }, 'Discord tool returned error: threadName required when createThread is true');
        });

        test('should not create thread when createThread is false with valid threadName', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                send:        mock(async (_content: string) => ({ id: 'sent-message-id' })),
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                threads:     {}, // Channel supports threads
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'sendDiscordMessage');

            const result = await handler({
                channelId:    '123456789012345678',
                content:      'Test message',
                createThread: false,
                threadName:   'Ignored Thread Name',
            });

            expect(result.isError).toBeUndefined();

            // Without createThread the message takes the outbox-backed path, which never creates a thread.
            const parsed = JSON.parse(textContent(result.content[0])) as { success: boolean, messageIds: string[], chunksCount: number, threadId?: string };
            expect(parsed.success).toBe(true);
            expect(parsed.messageIds).toEqual(['sent-message-id']);
            expect(parsed.threadId).toBeUndefined();
            expect(mockOutboundSender.sendText).toHaveBeenCalledWith('123456789012345678', 'Test message', { replyToMessageId: undefined });
            expect(mockChannel.send).not.toHaveBeenCalled();
        });

        test('should not create thread when createThread is undefined even with threadName', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                send:        mock(async (_content: string) => ({ id: 'sent-message-id' })),
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                threads:     {}, // Channel supports threads
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'sendDiscordMessage');

            const result = await handler({
                channelId:    '123456789012345678',
                content:      'Test message',
                createThread: undefined,
                threadName:   'Ignored Thread Name',
            });

            expect(result.isError).toBeUndefined();

            // Without createThread the message takes the outbox-backed path, which never creates a thread.
            const parsed = JSON.parse(textContent(result.content[0])) as { success: boolean, messageIds: string[], chunksCount: number, threadId?: string };
            expect(parsed.success).toBe(true);
            expect(parsed.messageIds).toEqual(['sent-message-id']);
            expect(parsed.threadId).toBeUndefined();
            expect(mockOutboundSender.sendText).toHaveBeenCalledWith('123456789012345678', 'Test message', { replyToMessageId: undefined });
            expect(mockChannel.send).not.toHaveBeenCalled();
        });

        test('should not create thread when threadName is undefined even with createThread true', async () => {
            const server = createServer();
            const handler = getToolHandler(server, 'sendDiscordMessage');

            const result = await handler({
                channelId:    '123456789012345678',
                content:      'Test message',
                createThread: true,
                threadName:   undefined,
            });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toContain('threadName is required');
        });

        test('should send as reply when replyToMessageId provided', async () => {
            const mockMessage = {
                id:    'original-message-id',
                reply: mock(async (_content: string) => ({ id: 'reply-message-id' })),
            };
            const mockChannel = {
                id:       '123456789012345678',
                messages: {
                    fetch: mock(async () => mockMessage),
                },
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
            };

            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'sendDiscordMessage');

            const result = await handler({
                channelId:        '123456789012345678',
                content:          'Reply message',
                replyToMessageId: 'original-message-id',
            });

            expect(result.isError).toBeUndefined();
            // The outbox-backed sender carries the reply reference; the tool itself fetches nothing.
            expect(mockOutboundSender.sendText).toHaveBeenCalledWith('123456789012345678', 'Reply message', { replyToMessageId: 'original-message-id' });
            expect(mockChannel.messages.fetch).not.toHaveBeenCalled();
            expect(mockMessage.reply).not.toHaveBeenCalled();
        });

        test('should send a direct-path reply through the original message', async () => {
            const mockMessage = {
                id:    'original-message-id',
                reply: mock(async (_content: unknown) => ({ id: 'reply-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => ({
                id:          '123456789012345678',
                messages:    { fetch: mock(async () => mockMessage) },
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
            }));

            const result = await getToolHandler(createServer(), 'sendDiscordMessage')({
                channelId:        '123456789012345678',
                content:          'Reply message',
                replyToMessageId: 'original-message-id',
                ...DIRECT_SEND,
            });

            const parsed = JSON.parse(textContent(result.content[0])) as { success: boolean, messageIds: string[], chunksCount: number };
            expect(parsed.messageIds).toEqual(['reply-message-id']);
            expect(parsed.chunksCount).toBe(1);
            expect(mockMessage.reply).toHaveBeenCalledTimes(1);
            const [payload] = mockMessage.reply.mock.calls[0] as [{ content: string, nonce: string, enforceNonce: boolean }];
            expect(payload.content).toBe(appendDeliveryCode('Reply message', payload.nonce));
            expect(payload.enforceNonce).toBe(true);
        });

        test('should create thread when createThread is true', async () => {
            const mockSentMessage = {
                id:          'sent-message-id',
                startThread: mock(async (options: { name: string }) => ({ id: 'thread-id', name: options.name })),
            };
            const mockChannel = {
                id:          '123456789012345678',
                send:        mock(async (_content: string) => mockSentMessage),
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                threads:     {}, // Channel supports threads
            };

            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'sendDiscordMessage');

            const result = await handler({
                channelId:    '123456789012345678',
                content:      'Thread starter message',
                createThread: true,
                threadName:   'Test Thread',
            });

            expect(result.isError).toBeUndefined();

            const parsed = JSON.parse(textContent(result.content[0])) as { success: boolean, messageIds: string[], chunksCount: number, threadId: string };
            expect(parsed.success).toBe(true);
            expect(parsed.messageIds).toEqual(['sent-message-id']);
            expect(parsed.chunksCount).toBe(1);
            expect(parsed.threadId).toBe('thread-id');
            expect(mockSentMessage.startThread).toHaveBeenCalledWith({ name: 'Test Thread' });
        });

        test('should return error when Discord API throws', async () => {
            const mockChannel = {
                id:   '123456789012345678',
                send: mock(async () => {
                    throw new Error('Discord API error');
                }),
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
            };

            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'sendDiscordMessage');

            const result = await handler({
                channelId: '123456789012345678',
                content:   'Test message',
                ...DIRECT_SEND,
            });

            // A direct send is never queued and never claims nothing was posted.
            expect(result).toEqual({
                content: [{ type: 'text', text: 'Error: delivery could not be confirmed: Discord API error. Messages with files or createThread are sent directly and never queued; check the channel before sending again.' }],
                isError: true,
            });
        });

        test('carries on from a chunk that the verified sender found on Discord, as if its response had arrived', async () => {
            const lost = Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' });
            const startThread = mock(async () => ({ id: 'thread-of-found' }));
            const send = mock(async (): Promise<{ id: string }> => ({ id: 'm2' })).mockImplementationOnce(async () => {
                throw lost;
            });
            const channel = { id: '123456789012345678', isTextBased: () => true, isThread: () => false, isDMBased: () => false, threads: {}, send };
            mockClient.channels.fetch = mock(async () => channel);
            mockMessageSplitter.splitMessage = mock(() => ['one', 'two']);
            mockVerifiedSender.sendMessage.mockImplementationOnce(async (_channel: unknown, _token: string, request: () => Promise<unknown>) => {
                await expect(request()).rejects.toBe(lost);
                return { id: 'found', startThread };
            });

            const result = await getToolHandler(createServer(), 'sendDiscordMessage')({ channelId: '123456789012345678', content: 'one two', ...DIRECT_SEND });

            expect(result.isError).toBeUndefined();
            expect(JSON.parse(textContent(result.content[0]))).toEqual({ success: true, messageIds: ['found', 'm2'], chunksCount: 2, threadId: 'thread-of-found' });
            expect(send).toHaveBeenCalledTimes(2);
            // Each chunk is looked for in the channel it went to, by the token that its payload carries.
            const payloads = send.mock.calls.map(call => (call as unknown as [MessageCreateOptions])[0]);
            expect(mockVerifiedSender.sendMessage.mock.calls.map(call => [call[0], call[1]])).toEqual(payloads.map(payload => [channel, payload.nonce]));
            expect(mockVerifiedSender.startThread.mock.calls).toEqual([[{ id: 'found', startThread }, DIRECT_SEND.threadName]]);
        });

        test('sends a direct reply through the verified sender', async () => {
            const reply = mock(async (_options: MessageCreateOptions) => ({ id: 'reply-1' }));
            const channel = { isTextBased: () => true, messages: { fetch: mock(async () => ({ reply })) } };
            mockClient.channels.fetch = mock(async () => channel);

            await getToolHandler(createServer(), 'sendDiscordMessage')({ channelId: '123456789012345678', content: 'answer', replyToMessageId: 'orig-1', ...DIRECT_SEND });

            expect(mockVerifiedSender.sendMessage.mock.calls).toEqual([[channel, reply.mock.calls[0][0].nonce, expect.any(Function)]]);
        });

        test('should list the confirmed chunks when a later direct chunk fails', async () => {
            let sends = 0;
            mockClient.channels.fetch = mock(async () => ({
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async () => {
                    sends += 1;
                    if(sends === 3) {
                        throw 'socket closed';
                    }
                    return { id: `m${sends}` };
                }),
            }));
            mockMessageSplitter.splitMessage = mock(() => ['one', 'two', 'three']);

            const result = await getToolHandler(createServer(), 'sendDiscordMessage')({
                channelId: '123456789012345678',
                content:   'one two three',
                ...DIRECT_SEND,
            });

            expect(result).toEqual({
                content: [{ type: 'text', text: 'Error: only the first 2 of 3 chunks were confirmed sent (messageIds: m1, m2); delivery of the rest could not be confirmed: socket closed. Messages with files or createThread are sent directly and never queued; check the channel before sending the rest again.' }],
                isError: true,
            });
        });

        test('should report every sent message whose thread could not be created', async () => {
            const sentMessage = {
                id:          'first-message-id',
                startThread: mock(async () => {
                    throw new Error('Missing Permissions');
                }),
            };
            let sends = 0;
            mockClient.channels.fetch = mock(async () => ({
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                threads:     {},
                send:        mock(async () => {
                    sends += 1;
                    return sends === 1 ? sentMessage : { id: 'follow-up-message-id' };
                }),
            }));
            mockMessageSplitter.splitMessage = mock(() => ['Thread starter', 'Follow-up']);

            const result = await getToolHandler(createServer(), 'sendDiscordMessage')({
                channelId:    '123456789012345678',
                content:      'Thread starter Follow-up',
                createThread: true,
                threadName:   'New thread',
            });

            expect(result).toEqual({
                content: [{ type: 'text', text: 'Error: the message was sent (messageIds: first-message-id, follow-up-message-id) but the thread could not be created: Missing Permissions. Do not send the message again.' }],
                isError: true,
            });
        });

        test('should report a non-Error thread failure by its string form', async () => {
            mockClient.channels.fetch = mock(async () => ({
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                threads:     {},
                send:        mock(async () => ({
                    id:          'sent-message-id',
                    startThread: mock(async () => {
                        throw 'thread quota';
                    }),
                })),
            }));

            const result = await getToolHandler(createServer(), 'sendDiscordMessage')({
                channelId:    '123456789012345678',
                content:      'Thread starter',
                createThread: true,
                threadName:   'New thread',
            });

            expect(textContent(result.content[0])).toBe('Error: the message was sent (messageIds: sent-message-id) but the thread could not be created: thread quota. Do not send the message again.');
        });

        test('should resolve @username to DM channel and send message', async () => {
            // Mock DM channel
            const mockDMChannel = {
                id:          'dm-channel-id-123',
                send:        mock(async (_content: string) => ({ id: 'sent-dm-message-id' })),
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => true,
            };

            // dmTracker resolves username to DM channel ID
            mockDMTracker.getOrCreateDMByUsername = mock(async () => 'dm-channel-id-123' as ChannelId);

            // Channel fetch returns the DM channel
            mockClient.channels.fetch = mock(async () => mockDMChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'sendDiscordMessage');

            const result = await handler({
                channelId: '@alice',
                content:   'Test DM message',
            });

            expect(result.isError).toBeUndefined();

            const parsed = JSON.parse(textContent(result.content[0])) as { success: boolean, messageIds: string[] };
            expect(parsed.success).toBe(true);
            expect(mockOutboundSender.sendText).toHaveBeenCalledWith('dm-channel-id-123', 'Test DM message', { replyToMessageId: undefined });
            expect(mockDMChannel.send).not.toHaveBeenCalled();

            // Verify DM tracker was called
            expect(mockDMTracker.getOrCreateDMByUsername).toHaveBeenCalledWith('alice');
        });

        test('should resolve @username for a direct-path send', async () => {
            const send = mock(async () => ({ id: 'sent-dm-message-id' }));
            mockDMTracker.getOrCreateDMByUsername = mock(async () => 'dm-channel-id-123' as ChannelId);
            mockClient.channels.fetch = mock(async () => ({ id: 'dm-channel-id-123', send, isTextBased: () => true, isThread: () => false, isDMBased: () => true }));

            const result = await getToolHandler(createServer(), 'sendDiscordMessage')({
                channelId: '@alice',
                content:   'Test DM message',
                ...DIRECT_SEND,
            });

            expect((JSON.parse(textContent(result.content[0])) as { messageIds: string[] }).messageIds).toEqual(['sent-dm-message-id']);
            expect(mockClient.channels.fetch).toHaveBeenCalledWith('dm-channel-id-123');
            expect(mockOutboundSender.sendText).not.toHaveBeenCalled();
        });

        test('should report an unknown @username on the direct path', async () => {
            mockDMTracker.getOrCreateDMByUsername = mock(async () => null);

            const result = await getToolHandler(createServer(), 'sendDiscordMessage')({
                channelId: '@nonexistent',
                content:   'Test DM message',
                ...DIRECT_SEND,
            });

            expect(result).toEqual({ content: [{ type: 'text', text: 'Error: Could not find user @nonexistent in any server' }], isError: true });
            expect(mockClient.channels.fetch).not.toHaveBeenCalled();
        });

        test('should return error when @username not found', async () => {
            // dmTracker returns null when user not found
            mockDMTracker.getOrCreateDMByUsername = mock(async () => null);

            const server = createServer();
            const handler = getToolHandler(server, 'sendDiscordMessage');

            const result = await handler({
                channelId: '@nonexistent',
                content:   'Test DM message',
            });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toBe('Error: Could not find user @nonexistent in any server');
        });

        describe('file attachments', () => {
            afterEach(() => {
                // Clean up mock filesystem after each test
                resetMockFsPrefix(process.cwd());
            });

            test('should attach files when valid paths provided', async () => {
                // Create test files in mock filesystem within CWD
                const testFile1 = path.join(process.cwd(), 'test-file-1.txt');
                const testFile2 = path.join(process.cwd(), 'test-file-2.txt');

                // Use mock filesystem
                await mockFsPromises.writeFile(testFile1, 'test content 1');
                await mockFsPromises.writeFile(testFile2, 'test content 2');

                const mockChannel = {
                    id:   '123456789012345678',
                    send: mock(async (options: MessageCreateOptions) => {
                        // Verify files are included in options and are absolute paths
                        expect(options.files).toBeDefined();
                        expect(Array.isArray(options.files)).toBe(true);
                        expect(options.files as string[]).toHaveLength(2);
                        // Files should be absolute paths after validation
                        for(const file of options.files as string[]) {
                            expect(file.startsWith('/')).toBe(true);
                        }
                        return { id: 'sent-message-id' };
                    }),
                    isTextBased: () => true,
                    isThread:    () => false,
                    isDMBased:   () => false,
                };
                mockClient.channels.fetch = mock(async () => mockChannel);

                const server = createServer();
                const handler = getToolHandler(server, 'sendDiscordMessage');

                const result = await handler({
                    channelId: '123456789012345678',
                    content:   'Test message with files',
                    files:     [testFile1, testFile2],
                });

                expect(result.isError).toBeUndefined();

                const parsed = JSON.parse(textContent(result.content[0])) as { success: boolean, messageIds: string[], filesAttached?: number };
                expect(parsed.success).toBe(true);
                expect(parsed.filesAttached).toBe(2);
                expect(mockChannel.send).toHaveBeenCalled();
            });

            test('should not start a thread for a files send unless createThread is true', async () => {
                const testFile = path.join(process.cwd(), 'no-thread-file.txt');
                await mockFsPromises.writeFile(testFile, 'no thread');
                const startThread = mock(async () => ({ id: 'unwanted-thread-id' }));
                const mockChannel = {
                    id:          '123456789012345678',
                    send:        mock(async () => ({ id: 'sent-message-id', startThread })),
                    isTextBased: () => true,
                    isThread:    () => false,
                    isDMBased:   () => false,
                    threads:     {},
                };
                mockClient.channels.fetch = mock(async () => mockChannel);

                const result = await getToolHandler(createServer(), 'sendDiscordMessage')({
                    channelId:  '123456789012345678',
                    content:    'Attachment with a stray thread name',
                    files:      testFile,
                    threadName: 'Stray thread name',
                });

                const parsed = JSON.parse(textContent(result.content[0])) as { messageIds: string[], threadId?: string };
                expect(parsed.messageIds).toEqual(['sent-message-id']);
                expect(parsed.threadId).toBeUndefined();
                expect(startThread).not.toHaveBeenCalled();
            });

            test('should attach one validated file when a single path is provided', async () => {
                const testFile = path.join(process.cwd(), 'single-file.txt');
                await mockFsPromises.writeFile(testFile, 'single file');
                let sentOptions: MessageCreateOptions | undefined;
                const mockChannel = {
                    id:   '123456789012345678',
                    send: mock(async (options: MessageCreateOptions) => {
                        sentOptions = options;
                        return { id: 'sent-message-id' };
                    }),
                    isTextBased: () => true,
                    isThread:    () => false,
                    isDMBased:   () => false,
                };
                mockClient.channels.fetch = mock(async () => mockChannel);

                const result = await getToolHandler(createServer(), 'sendDiscordMessage')({
                    channelId: '123456789012345678',
                    content:   'One attachment',
                    files:     testFile,
                });

                const parsed = JSON.parse(textContent(result.content[0])) as { filesAttached?: number };
                expect(parsed.filesAttached).toBe(1);
                expect(mockChannel.send).toHaveBeenCalledTimes(1);
                expect(sentOptions?.files).toEqual([testFile]);
                // Attachments are never queued: they bypass the outbox-backed sender entirely.
                expect(mockOutboundSender.sendText).not.toHaveBeenCalled();
                // A files send is still tagged with its own complete delivery code and nonce.
                expect(sentOptions?.nonce).toBeDefined();
                expect(decodeDeliveryCode(sentOptions!.content!)).toBe(sentOptions!.nonce as string);
                expect(sentOptions?.enforceNonce).toBe(true);
            });

            test('should fail a file send with the health error while Discord is unavailable, without touching Discord', async () => {
                const testFile = path.join(process.cwd(), 'offline-file.txt');
                await mockFsPromises.writeFile(testFile, 'offline');
                const healthRegistry = { isAvailable: mock(() => false), getEntry: mock(() => ({ state: 'offline', epoch: 0, failureCount: 1 })) };

                const result = await getToolHandler(createServer(undefined, undefined, healthRegistry), 'sendDiscordMessage')({
                    channelId: '123456789012345678',
                    content:   'With attachment',
                    files:     testFile,
                });

                expect(result).toEqual({
                    content: [{ type: 'text', text: 'The discord service is currently offline. A reconnection attempt is in progress. You can retry this tool call — retrying will trigger an immediate reconnection attempt.' }],
                    isError: true,
                });
                expect(healthRegistry.isAvailable).toHaveBeenCalledWith('discord');
                expect(mockClient.channels.fetch).not.toHaveBeenCalled();
                expect(mockOutboundSender.sendText).not.toHaveBeenCalled();
            });

            test('should report a bad file path before checking Discord health', async () => {
                const healthRegistry = { isAvailable: mock(() => false), getEntry: mock(() => ({ state: 'offline', epoch: 0, failureCount: 1 })) };

                const result = await getToolHandler(createServer(undefined, undefined, healthRegistry), 'sendDiscordMessage')({
                    channelId: '123456789012345678',
                    content:   'Bad file',
                    files:     ['../outside-cwd-file.txt'],
                });

                expect(textContent(result.content[0])).toStartWith('Security Error: ');
                expect(result.isError).toBe(true);
                expect(healthRegistry.isAvailable).not.toHaveBeenCalled();
            });

            test('should not include files in options when files parameter is omitted', async () => {
                const mockChannel = {
                    id:   '123456789012345678',
                    send: mock(async (options: MessageCreateOptions) => {
                        // Verify files property is not included
                        expect(options.files).toBeUndefined();
                        return { id: 'sent-message-id' };
                    }),
                    isTextBased: () => true,
                    isThread:    () => false,
                    isDMBased:   () => false,
                };
                mockClient.channels.fetch = mock(async () => mockChannel);

                const server = createServer();
                const handler = getToolHandler(server, 'sendDiscordMessage');

                const result = await handler({
                    channelId: '123456789012345678',
                    content:   'Test message without files',
                    ...DIRECT_SEND,
                });

                expect(result.isError).toBeUndefined();

                const parsed = JSON.parse(textContent(result.content[0])) as { success: boolean, messageIds: string[] };
                expect(parsed.success).toBe(true);
                expect(mockChannel.send).toHaveBeenCalled();
            });

            test('should not include files in options when files array is empty', async () => {
                const mockChannel = {
                    id:   '123456789012345678',
                    send: mock(async (options: MessageCreateOptions) => {
                        // Verify files property is not included when empty array is provided
                        expect(options.files).toBeUndefined();
                        return { id: 'sent-message-id' };
                    }),
                    isTextBased: () => true,
                    isThread:    () => false,
                    isDMBased:   () => false,
                };
                mockClient.channels.fetch = mock(async () => mockChannel);

                const server = createServer();
                const handler = getToolHandler(server, 'sendDiscordMessage');

                const result = await handler({
                    channelId: '123456789012345678',
                    content:   'Test message with empty files array',
                    files:     [],
                    ...DIRECT_SEND,
                });

                expect(result.isError).toBeUndefined();

                const parsed = JSON.parse(textContent(result.content[0])) as { success: boolean, messageIds: string[] };
                expect(parsed.success).toBe(true);
                expect(mockChannel.send).toHaveBeenCalled();
            });

            test('should send a message with an empty files array through the outbox-backed sender', async () => {
                const result = await getToolHandler(createServer(), 'sendDiscordMessage')({
                    channelId: '123456789012345678',
                    content:   'No attachments after all',
                    files:     [],
                });

                expect(result.isError).toBeUndefined();
                expect(mockOutboundSender.sendText).toHaveBeenCalledWith('123456789012345678', 'No attachments after all', { replyToMessageId: undefined });
                expect(mockClient.channels.fetch).not.toHaveBeenCalled();
            });

            test('should return security error when file validation fails with outside_cwd', async () => {
                const mockChannel = {
                    id:          '123456789012345678',
                    send:        mock(async (_options: MessageCreateOptions) => ({ id: 'should-not-be-called' })),
                    isTextBased: () => true,
                    isThread:    () => false,
                    isDMBased:   () => false,
                };
                mockClient.channels.fetch = mock(async () => mockChannel);

                const server = createServer();
                const handler = getToolHandler(server, 'sendDiscordMessage');

                // Use a path outside CWD (parent directory) to trigger security error
                const result = await handler({
                    channelId: '123456789012345678',
                    content:   'Test message with bad file',
                    files:     ['../outside-cwd-file.txt'],
                });

                expect(result.isError).toBe(true);
                expect(textContent(result.content[0])).toContain('Security Error:');
                expect(textContent(result.content[0])).toContain('SECURITY:');
                expect(textContent(result.content[0])).toContain('outside the working directory');
                // Send should NOT be called due to security error
                expect(mockChannel.send).not.toHaveBeenCalled();
                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.objectContaining({
                        tool:  'sendDiscordMessage',
                        error: expect.any(PathSecurityError),
                        path:  expect.any(String),
                    }),
                    'Discord tool returned security error'
                );
            });
        });

        test('should throw when splitMessage returns empty array (guard against invariant violation)', async () => {
            // Simulate a buggy splitMessage that violates the "always returns ≥1 chunk" invariant
            mockMessageSplitter.splitMessage = mock(() => []);

            const mockChannel = {
                id:          '123456789012345678',
                send:        mock(async () => ({ id: 'sent-message-id' })),
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'sendDiscordMessage');

            const result = await handler({
                channelId: '123456789012345678',
                content:   'Test message',
                ...DIRECT_SEND,
            });

            // The direct-send failure result carries the thrown invariant error's message
            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toContain('splitMessage returned empty chunks array');
            expect(textContent(result.content[0])).toContain('Invariant violated in sendAllChunks:');
        });

        test('should reject a sparse chunk array returned by splitMessage', async () => {
            const chunks = ['first chunk', undefined] as unknown as string[];
            mockMessageSplitter.splitMessage = mock(() => chunks);

            const send = mock(async () => ({ id: 'sent-message-id' }));
            mockClient.channels.fetch = mock(async () => ({
                id:          '123456789012345678',
                send,
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
            }));

            const handler = getToolHandler(createServer(), 'sendDiscordMessage');
            const result = await handler({
                channelId: '123456789012345678',
                content:   'Test message',
                ...DIRECT_SEND,
            });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toContain('chunks[i] undefined despite i < chunks.length');
            expect(textContent(result.content[0])).toContain('Invariant violated in sendAllChunks:');
            expect(send).toHaveBeenCalledTimes(1);
        });
    });

    describe('sendDiscordMessage outbox-backed results', () => {
        const send = async (args: Record<string, unknown> = {}, healthRegistry?: MockHealthRegistry): Promise<CallToolResult> =>
            getToolHandler(createServer(undefined, undefined, healthRegistry), 'sendDiscordMessage')({ channelId: '123456789012345678', content: 'Queued words', ...args });

        test('reports a queued message that was never posted as not yet delivered and not to be resent', async () => {
            mockOutboundSender.sendText = mock(async () => ({ status: 'queued', outboxId: 'outbox-1', mayBePosted: false, sentMessageIds: [], chunkCount: 2 }));

            const result = await send();

            expect(result.isError).toBeUndefined();
            expect(JSON.parse(textContent(result.content[0]))).toEqual({
                success:     true,
                status:      'queued',
                delivered:   false,
                outboxId:    'outbox-1',
                chunksCount: 2,
                note:        'The message could not be sent now and is queued (outbox id outbox-1). It has NOT been posted yet; the outbox will try to send it, so do not send it again. If it is dropped, you will be notified.',
            });
        });

        test('reports a queued message that Discord did not confirm as possibly posted, never as undelivered', async () => {
            mockOutboundSender.sendText = mock(async () => ({ status: 'queued', outboxId: 'outbox-1', mayBePosted: true, sentMessageIds: [], chunkCount: 2 }));

            const result = await send();

            expect(result.isError).toBeUndefined();
            expect(JSON.parse(textContent(result.content[0]))).toEqual({
                success:     true,
                status:      'queued',
                delivered:   'unknown',
                outboxId:    'outbox-1',
                chunksCount: 2,
                note:        'Discord did not confirm the message, so part or all of it may already be in the channel. It is queued (outbox id outbox-1): the outbox checks the channel and sends only what is missing, so do not send it again. If it is dropped, you will be notified.',
            });
        });

        test('reports a partially sent message whose next chunk Discord did not confirm as possibly posted', async () => {
            mockOutboundSender.sendText = mock(async () => ({ status: 'queued', outboxId: 'outbox-2', mayBePosted: true, sentMessageIds: ['m0'], chunkCount: 3 }));

            const result = await send();

            expect(result.isError).toBeUndefined();
            expect(JSON.parse(textContent(result.content[0]))).toEqual({
                success:     true,
                status:      'partially_sent',
                messageIds:  ['m0'],
                outboxId:    'outbox-2',
                chunksCount: 3,
                note:        'The first 1 of 3 chunks were sent. Discord did not confirm the next chunk, so it may already be in the channel too. The rest, including that chunk, are queued (outbox id outbox-2): the outbox checks the channel and sends only what is missing, so do not send them again. If they are dropped, you will be notified.',
            });
        });

        test('reports a partially sent message with its sent ids and the queued remainder that was never posted', async () => {
            mockOutboundSender.sendText = mock(async () => ({ status: 'queued', outboxId: 'outbox-2', mayBePosted: false, sentMessageIds: ['m0'], chunkCount: 3 }));

            const result = await send();

            expect(result.isError).toBeUndefined();
            expect(JSON.parse(textContent(result.content[0]))).toEqual({
                success:     true,
                status:      'partially_sent',
                messageIds:  ['m0'],
                outboxId:    'outbox-2',
                chunksCount: 3,
                note:        'The first 1 of 3 chunks were sent. The rest are queued (outbox id outbox-2). They have NOT been posted yet; the outbox will try to send them, so do not send them again. If they are dropped, you will be notified.',
            });
        });

        test.each([
            ['a rejection before any chunk', { status: 'failed', error: 'Missing Permissions', sentMessageIds: [], chunkCount: 1 }, 'Error: message not sent: Missing Permissions. It was not queued.'],
            ['a rejection after one chunk', { status: 'failed', error: 'Missing Permissions', sentMessageIds: ['m0'], chunkCount: 2 }, 'Error: only the first 1 of 2 chunks were sent (messageIds: m0); the rest were not sent: Missing Permissions. It was not queued.'],
            ['no outbox before any chunk', { status: 'unavailable', sentMessageIds: [], chunkCount: 1 }, 'Error: message not sent: Discord is unavailable and the message could not be queued.'],
            ['no outbox after two chunks', { status: 'unavailable', sentMessageIds: ['m0', 'm1'], chunkCount: 3 }, 'Error: only the first 2 of 3 chunks were sent (messageIds: m0, m1); the rest were not sent: Discord is unavailable and the message could not be queued.'],
        ])('reports %s as an explicit not-sent error', async (_description, outcome, text) => {
            mockOutboundSender.sendText = mock(async () => outcome);

            expect(await send()).toEqual({ content: [{ type: 'text', text }], isError: true });
        });

        test('queues while Discord is unavailable without any live Discord lookup or health guard', async () => {
            mockOutboundSender.isReady = mock(() => false);
            mockOutboundSender.sendText = mock(async () => ({ status: 'queued', outboxId: 'outbox-3', mayBePosted: false, sentMessageIds: [], chunkCount: 1 }));
            mockChannelRegistry.resolveChannelId = mock(() => '999888777666555444' as ChannelId);
            const healthRegistry = { isAvailable: mock(() => false), getEntry: mock(() => ({ state: 'offline', epoch: 0, failureCount: 1 })) };

            const result = await send({ channelId: '#general', replyToMessageId: 'target-1' }, healthRegistry);

            expect((JSON.parse(textContent(result.content[0])) as { status: string }).status).toBe('queued');
            expect(mockOutboundSender.sendText).toHaveBeenCalledWith('999888777666555444', 'Queued words', { replyToMessageId: 'target-1' });
            expect(mockClient.channels.fetch).not.toHaveBeenCalled();
            expect(healthRegistry.isAvailable).not.toHaveBeenCalled();
        });

        test('cannot resolve an @username while Discord is unavailable', async () => {
            mockOutboundSender.isReady = mock(() => false);

            expect(await send({ channelId: '@alice' })).toEqual({
                content: [{ type: 'text', text: 'Error: cannot resolve @alice while Discord is unavailable; use the DM channel id to queue the message.' }],
                isError: true,
            });
            expect(mockDMTracker.getOrCreateDMByUsername).not.toHaveBeenCalled();
            expect(mockOutboundSender.sendText).not.toHaveBeenCalled();
        });

        test('queues a channel alias containing @ when Discord is unavailable', async () => {
            mockOutboundSender.isReady = mock(() => false);
            mockOutboundSender.sendText = mock(async () => ({ status: 'queued', outboxId: 'outbox-4', mayBePosted: false, sentMessageIds: [], chunkCount: 1 }));
            mockChannelRegistry.resolveChannelId = mock(() => '999888777666555444' as ChannelId);

            const result = await send({ channelId: '#alerts@ops' });

            expect((JSON.parse(textContent(result.content[0])) as { status: string }).status).toBe('queued');
            expect(mockChannelRegistry.resolveChannelId).toHaveBeenCalledWith('#alerts@ops');
            expect(mockOutboundSender.sendText).toHaveBeenCalledWith('999888777666555444', 'Queued words', { replyToMessageId: undefined });
        });

        test('reports an unknown @username without sending', async () => {
            mockDMTracker.getOrCreateDMByUsername = mock(async () => null);

            expect(await send({ channelId: '@nobody' })).toEqual({ content: [{ type: 'text', text: 'Error: Could not find user @nobody in any server' }], isError: true });
            expect(mockOutboundSender.sendText).not.toHaveBeenCalled();
        });

        test.each(['', '   \n'])('refuses empty content %p without sending', async (content) => {
            expect(await send({ content })).toEqual({ content: [{ type: 'text', text: 'Error: content is empty; nothing was sent.' }], isError: true });
            expect(mockOutboundSender.sendText).not.toHaveBeenCalled();
        });

        test('sends a createThread request directly after a passing health check', async () => {
            const healthRegistry = { isAvailable: mock(() => true), getEntry: mock(() => ({ state: 'online', epoch: 0, failureCount: 0 })) };
            mockClient.channels.fetch = mock(async () => ({ id: '123456789012345678', isTextBased: () => true, isThread: () => false, isDMBased: () => false, send: mock(async () => ({ id: 'direct-1' })) }));

            const result = await send(DIRECT_SEND, healthRegistry);

            expect((JSON.parse(textContent(result.content[0])) as { messageIds: string[] }).messageIds).toEqual(['direct-1']);
            expect(healthRegistry.isAvailable).toHaveBeenCalledWith('discord');
            expect(mockOutboundSender.sendText).not.toHaveBeenCalled();
        });

        test('fails a createThread request with the health error while Discord is unavailable', async () => {
            const healthRegistry = { isAvailable: mock(() => false), getEntry: mock(() => ({ state: 'offline', epoch: 0, failureCount: 1 })) };

            const result = await send(DIRECT_SEND, healthRegistry);

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toBe('The discord service is currently offline. A reconnection attempt is in progress. You can retry this tool call — retrying will trigger an immediate reconnection attempt.');
            expect(mockClient.channels.fetch).not.toHaveBeenCalled();
            expect(mockOutboundSender.sendText).not.toHaveBeenCalled();
        });
    });

    describe('askUserQuestion tool', () => {
        test('should have askUserQuestion tool with correct description', () => {
            const server = createServer();
            const tool = (server.instance as unknown as RegisteredToolInstance)._registeredTools.askUserQuestion;

            expect(tool.description).toBe('Ask a question and wait for the user to respond. Pauses processing until an answer is received or timeout. The returned state identifies whether the question was answered, timed out, or cancelled. Options are limited to 25 maximum (Discord limit). Accepts channel ID or #channel-name format. The channel and requesting user must always be given explicitly — there is no ambient conversation context. Questions are never queued: if Discord is unavailable this returns an error, so ask again later.');
        });

        test('should have correct input schema fields', () => {
            const server = createServer();
            const tool = (server.instance as unknown as RegisteredToolInstance)._registeredTools.askUserQuestion;

            const shape = tool.inputSchema.shape;
            expect(shape.channelId).toBeDefined();
            expect(shape.question).toBeDefined();
            expect(shape.options).toBeDefined();
            expect(shape.timeoutSeconds).toBeDefined();
            expect(shape.createThread).toBeDefined();
            expect(shape.threadName).toBeDefined();
            expect(shape.targetUserId).toBeDefined();
            expect(shape.requestingUserId).toBeDefined();
        });

        test('should send question to channel', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            await handler({
                channelId: '123456789012345678',
                question:  'What is your favorite color?',
            });

            const [payload] = mockChannel.send.mock.calls[0] as [{ content: string, nonce: string, enforceNonce: boolean }];
            expect(payload.content).toBe(appendDeliveryCode('What is your favorite color?', payload.nonce));
            expect(payload.enforceNonce).toBe(true);
        });

        test('should create buttons when options provided', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            // Set up button builder to return a non-empty components array
            const mockActionRow = { type: 1, components: [{ type: 2, label: 'Yes' }, { type: 2, label: 'No' }] };
            mockButtonBuilder.buildQuestionButtons = mock(() => [mockActionRow]);

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            await handler({
                channelId: '123456789012345678',
                question:  'Choose an option:',
                options:   [
                    { label: 'Yes', value: 'yes' },
                    { label: 'No', value: 'no' },
                ],
            });

            const sendCall = mockChannel.send.mock.calls[0][0] as { content?: string, components?: unknown[] };
            expect(sendCall.components).toBeDefined();
            expect(sendCall.components!.length).toBeGreaterThan(0);
        });

        test('should create a button when one option is provided', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);
            const singleOption = [{ label: 'Continue', value: 'continue' }];
            const actionRows = [{ type: 1, components: [{ type: 2, label: 'Continue' }] }];
            mockButtonBuilder.buildQuestionButtons = mock(() => actionRows);

            await getToolHandler(createServer(), 'askUserQuestion')({
                channelId: '123456789012345678',
                question:  'Continue?',
                options:   singleOption,
            });

            expect(mockButtonBuilder.buildQuestionButtons).toHaveBeenCalledWith(expect.objectContaining({ options: singleOption }));
            expect(mockChannel.send).toHaveBeenCalledWith(expect.objectContaining({ components: actionRows }));
        });

        test('should not create buttons when options is undefined', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            await handler({
                channelId: '123456789012345678',
                question:  'What do you think?',
                options:   undefined,
            });

            const sendCall = mockChannel.send.mock.calls[0][0] as { content?: string, components?: unknown[] };
            expect(sendCall.components).toBeUndefined();
        });

        test('should not create buttons when options is empty array', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            await handler({
                channelId: '123456789012345678',
                question:  'What do you think?',
                options:   [],
            });

            const sendCall = mockChannel.send.mock.calls[0][0] as { content?: string, components?: unknown[] };
            expect(sendCall.components).toBeUndefined();
        });

        test('should create thread when requested', async () => {
            const mockThread = {
                id:          'thread-id',
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
            };
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                threads:     {
                    create: mock(async (_options: unknown) => mockThread),
                },
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            await handler({
                channelId:    '123456789012345678',
                question:     'Thread question?',
                createThread: true,
                threadName:   'Q&A Thread',
            });

            expect(mockChannel.threads.create).toHaveBeenCalledWith({ name: 'Q&A Thread' });
            const [payload] = mockThread.send.mock.calls[0] as [{ content: string, nonce: string, enforceNonce: boolean }];
            expect(payload.content).toBe(appendDeliveryCode('Thread question?', payload.nonce));
            expect(payload.enforceNonce).toBe(true);
        });

        test('should register question in registry with the raw, untagged question text', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            await handler({
                channelId: '123456789012345678',
                question:  'Test question?',
            });

            expect(mockQuestionRegistry.register).toHaveBeenCalled();
            const registerCall = mockQuestionRegistry.register.mock.calls[0][0];
            expect(registerCall.channelId).toBe('123456789012345678');
            // The registry's stored question text has no invisible delivery code, even though the
            // Discord-bound content (checked below) does.
            expect(registerCall.questionText).toBe('Test question?');
            const [sentPayload] = mockChannel.send.mock.calls[0] as [{ content: string }];
            expect(sentPayload.content).not.toBe(registerCall.questionText);
            expect(sentPayload.content.startsWith(registerCall.questionText)).toBe(true);
            expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({
                channelId:   '123456789012345678',
                hasOptions:  false,
                optionCount: 0,
                msg:         'Question asked via MCP tool',
            }));
        });

        test('should use default timeout of 300 seconds when timeoutSeconds not provided', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const beforeMs = Date.now();
            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            await handler({
                channelId: '123456789012345678',
                question:  'Test question?',
            });
            const afterMs = Date.now();

            expect(mockQuestionRegistry.register).toHaveBeenCalled();
            const registerCall = mockQuestionRegistry.register.mock.calls[0][0];
            // Default timeout is 300 seconds = 300000 ms
            expect(registerCall.expiresAt).toBeGreaterThanOrEqual(beforeMs + 300 * 1000);
            expect(registerCall.expiresAt).toBeLessThanOrEqual(afterMs + 300 * 1000);
        });

        test('should use provided timeoutSeconds for expiration calculation', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const beforeMs = Date.now();
            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            await handler({
                channelId:      '123456789012345678',
                question:       'Test question?',
                timeoutSeconds: 60,
            });
            const afterMs = Date.now();

            expect(mockQuestionRegistry.register).toHaveBeenCalled();
            const registerCall = mockQuestionRegistry.register.mock.calls[0][0];
            // 60 seconds = 60000 ms
            expect(registerCall.expiresAt).toBeGreaterThanOrEqual(beforeMs + 60 * 1000);
            expect(registerCall.expiresAt).toBeLessThanOrEqual(afterMs + 60 * 1000);
        });

        test('should return answer when resolved', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            mockQuestionRegistry.register = mock(async () => ({
                questionId: 'q1',
                state:      'answered',
                answer:     {
                    content:     'Blue',
                    responderId: 'user-123',
                    messageId:   'answer-message-id',
                    channelId:   '123456789012345678',
                },
                channelId: '123456789012345678',
            }));

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            const result = await handler({
                channelId: '123456789012345678',
                question:  'What is your favorite color?',
            });

            expect(result.isError).toBeUndefined();

            const parsed = JSON.parse(textContent(result.content[0]));
            expect(parsed.questionId).toBe('q1');
            expect(parsed.answer).toBe('Blue');
            expect(parsed.responderId).toBe('user-123');
            expect(parsed.channelId).toBe('123456789012345678');
            expect(parsed.state).toBe('answered');
            expect(parsed.message).toBe('Question answered');
            expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({
                channelId:         '123456789012345678',
                responderId:       'user-123',
                hasSelectedOption: false,
                msg:               'Question answered',
            }));
        });

        test('should return timeout when no answer', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            mockQuestionRegistry.register = mock(async () => ({
                questionId: 'q1',
                state:      'timed_out',
                channelId:  '123456789012345678',
            }));

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            const result = await handler({
                channelId: '123456789012345678',
                question:  'What is your favorite color?',
            });

            expect(textContent(result.content[0])).toContain('timed_out');

            const parsed = JSON.parse(textContent(result.content[0]));
            expect(parsed.questionId).toBe('q1');
            expect(parsed.state).toBe('timed_out');
            expect(parsed.message).toBe('Question timed out without response');
            expect(parsed.channelId).toBe('123456789012345678');
            expect(mockLogger.info).toHaveBeenCalledWith({
                questionId: expect.any(String),
                channelId:  '123456789012345678',
                threadId:   undefined,
                msg:        'Question timed out without answer',
            });
        });

        test('should return a cancelled state with reason and no answer', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);
            mockQuestionRegistry.register = mock(async () => ({
                questionId: 'q1',
                state:      'cancelled' as const,
                reason:     'interrupted' as const,
                channelId:  '123456789012345678',
            }));

            const handler = getToolHandler(createServer(), 'askUserQuestion');
            const result = await handler({
                channelId: '123456789012345678',
                question:  'What is your favorite color?',
            });
            const parsed = JSON.parse(textContent(result.content[0]));

            expect(parsed).toMatchObject({
                questionId: 'q1',
                channelId:  '123456789012345678',
                state:      'cancelled',
                reason:     'interrupted',
                message:    'Question cancelled: interrupted',
            });
            expect(parsed).not.toHaveProperty('answer');
            expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({
                reason: 'interrupted',
                msg:    'Question cancelled',
            }));
        });

        test('should return error when channel not text-based', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => false,
                isThread:    () => false,
                isDMBased:   () => false,
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            const result = await handler({
                channelId: '123456789012345678',
                question:  'Test question?',
            });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toContain('not a text-based channel');
            expect(textContent(result.content[0])).not.toBe('');
            // Verify error object structure (kills ObjectLiteral mutant on line 174)
            expect(result.content).toHaveLength(1);
            expect(result.content[0].type).toBe('text');
            expect(mockLogger.warn).toHaveBeenCalledWith({ normalizedChannelId: '123456789012345678' }, 'Discord tool returned error: Parent channel is not text-based');
        });

        test('should return error when channel not found', async () => {
            mockClient.channels.fetch = mock(async () => null);

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            const result = await handler({
                channelId: '123456789012345678',
                question:  'Test question?',
            });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toContain('Channel not found');
            expect(textContent(result.content[0])).not.toBe('');
            // Verify error object structure
            expect(result.content).toHaveLength(1);
            expect(result.content[0].type).toBe('text');
        });

        test('should return error when more than 25 options provided', async () => {
            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            // Create 26 options
            const tooManyOptions = Array.from({ length: 26 }, (_, i) => ({
                label: `Option ${i + 1}`,
                value: `option${i + 1}`,
            }));

            const result = await handler({
                channelId: '123456789012345678',
                question:  'Pick one',
                options:   tooManyOptions,
            });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toContain('maximum of 25 buttons');
            expect(mockLogger.warn).toHaveBeenCalledWith({ optionCount: 26 }, 'Discord tool returned error: Too many options (max 25)');
        });

        test('should allow exactly 25 options without error', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            // Create exactly 25 options (the maximum allowed)
            const maxOptions = Array.from({ length: 25 }, (_, i) => ({
                label: `Option ${i + 1}`,
                value: `option${i + 1}`,
            }));

            const result = await handler({
                channelId: '123456789012345678',
                question:  'Pick one',
                options:   maxOptions,
            });

            // 25 options should NOT trigger the error
            expect(result.isError).toBeUndefined();
        });

        test('should include @mention when targetUserId provided', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            await handler({
                channelId:    '123456789012345678',
                question:     'What is your favorite color?',
                targetUserId: 'user-123',
            });

            expect(mockChannel.send).toHaveBeenCalled();
            const sendCall = mockChannel.send.mock.calls[0][0] as { content?: string, components?: unknown[] };
            expect(sendCall.content).toContain('<@user-123>');
            expect(sendCall.content).toContain('What is your favorite color?');
        });

        test('should store targetUserId in question registry', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            await handler({
                channelId:    '123456789012345678',
                question:     'Test question?',
                targetUserId: 'user-456',
            });

            expect(mockQuestionRegistry.register).toHaveBeenCalled();
            const registerCall = mockQuestionRegistry.register.mock.calls[0][0];
            expect(registerCall.targetUserId).toBe('user-456');
        });

        test('should not include @mention when targetUserId is an empty string', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            await getToolHandler(createServer(), 'askUserQuestion')({
                channelId:    '123456789012345678',
                question:     'What is your favorite color?',
                targetUserId: '',
            });

            const sendCall = mockChannel.send.mock.calls[0][0] as { content: string, nonce: string };
            expect(sendCall.content).toBe(appendDeliveryCode('What is your favorite color?', sendCall.nonce));
            expect(sendCall.content).not.toContain('<@');
        });

        test('should not include @mention when targetUserId not provided', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            await handler({
                channelId: '123456789012345678',
                question:  'What is your favorite color?',
            });

            expect(mockChannel.send).toHaveBeenCalled();
            const sendCall = mockChannel.send.mock.calls[0][0] as { content: string, nonce: string, components?: unknown[] };
            expect(sendCall.nonce).toEndWith('000000');
            expect(sendCall.content).toBe(appendDeliveryCode('What is your favorite color?', sendCall.nonce));
            expect(sendCall.content).not.toContain('<@');
        });

        test('accepts a question exactly at the tagged-content budget', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);
            const budget = maxContentLengthForDeliveryCode(deliveryTokenForBase('0'.repeat(16), 0));
            const question = 'a'.repeat(budget);

            const result = await getToolHandler(createServer(), 'askUserQuestion')({
                channelId: '123456789012345678',
                question,
            });

            expect(result.isError).toBeUndefined();
            expect(mockChannel.send).toHaveBeenCalledTimes(1);
        });

        test('rejects a question one character over the tagged-content budget without sending or registering it', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);
            const budget = maxContentLengthForDeliveryCode(deliveryTokenForBase('0'.repeat(16), 0));
            const question = 'a'.repeat(budget + 1);

            const result = await getToolHandler(createServer(), 'askUserQuestion')({
                channelId: '123456789012345678',
                question,
            });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toContain('too long once tagged for delivery verification');
            expect(mockLogger.warn).toHaveBeenCalledWith(
                { length: budget + 1, budget },
                'Discord tool returned error: question too long once tagged for delivery verification'
            );
            expect(mockChannel.send).not.toHaveBeenCalled();
            expect(mockQuestionRegistry.register).not.toHaveBeenCalled();
        });

        test('rejects an over-budget question before touching the channel, even when Discord is unreachable', async () => {
            mockClient.channels.fetch = mock(() => Promise.reject(new Error('Discord unavailable')));
            const budget = maxContentLengthForDeliveryCode(deliveryTokenForBase('0'.repeat(16), 0));
            const question = 'a'.repeat(budget + 1);

            const result = await getToolHandler(createServer(), 'askUserQuestion')({
                channelId: '123456789012345678',
                question,
            });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toContain('too long once tagged for delivery verification');
            expect(mockClient.channels.fetch).not.toHaveBeenCalled();
        });

        test('rejects a mentioned question whose tagged, mentioned content exceeds the budget even though the raw question alone fits', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);
            const budget = maxContentLengthForDeliveryCode(deliveryTokenForBase('0'.repeat(16), 0));
            const question = 'a'.repeat(budget);

            const result = await getToolHandler(createServer(), 'askUserQuestion')({
                channelId:    '123456789012345678',
                question,
                targetUserId: 'user-123',
            });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toContain('too long once tagged for delivery verification');
            expect(mockChannel.send).not.toHaveBeenCalled();
        });

        test('should return error when askUserQuestion encounters Error exception', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => {
                    throw new Error('Discord rate limit exceeded');
                }),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            const result = await handler({
                channelId: '123456789012345678',
                question:  'Test question?',
            });

            expect(result).toEqual({
                content: [{ type: 'text', text: 'Error: the question\'s delivery could not be confirmed (questions are never queued): Discord rate limit exceeded. Check the channel; if the question is not there, ask again when Discord is available.' }],
                isError: true,
            });
            expect(mockQuestionRegistry.register).not.toHaveBeenCalled();
        });

        test('waits for the answer to a question that the verified sender found in the thread created for it', async () => {
            const thread = {
                id:   'qa-thread',
                send: mock(async (_options: MessageCreateOptions) => {
                    throw new Error('Connection reset');
                }),
            };
            const channel = { id: '123456789012345678', isTextBased: () => true, isThread: () => false, isDMBased: () => false, threads: { create: mock(async () => thread) } };
            mockClient.channels.fetch = mock(async () => channel);
            mockVerifiedSender.sendMessage.mockImplementationOnce(async (_channel: unknown, _token: string, request: () => Promise<unknown>) => {
                await expect(request()).rejects.toThrow('Connection reset');
                return { id: 'found-question' };
            });
            mockQuestionRegistry.register = mock(async (question: { questionId: string }) => ({
                questionId: question.questionId,
                state:      'answered',
                answer:     { content: 'yes', responderId: 'user-1' },
                channelId:  '123456789012345678',
                threadId:   'qa-thread',
            }));

            const result = await getToolHandler(createServer(), 'askUserQuestion')({ channelId: '123456789012345678', question: 'Proceed?', createThread: true });

            expect(JSON.parse(textContent(result.content[0]))).toMatchObject({ state: 'answered', answer: 'yes', threadId: 'qa-thread' });
            expect(mockQuestionRegistry.register).toHaveBeenCalledWith(expect.objectContaining({ originMessageId: 'found-question', channelId: '123456789012345678', threadId: 'qa-thread' }));
            // The question is looked for where it was sent, by the token that its payload carries.
            expect(mockVerifiedSender.sendMessage.mock.calls).toEqual([[thread, thread.send.mock.calls[0][0].nonce, expect.any(Function)]]);
        });

        test('should return error when askUserQuestion encounters non-Error exception', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => {
                    throw { code: 50_013, message: 'Missing Permissions' };
                }),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            const result = await handler({
                channelId: '123456789012345678',
                question:  'Test question?',
            });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toBe('Error: the question\'s delivery could not be confirmed (questions are never queued): [object Object]. Check the channel; if the question is not there, ask again when Discord is available.');
        });
    });

    describe('normalizeChannelId helper', () => {
        test('should normalize thread channel to parent channel ID', async () => {
            const mockThread: Record<string, unknown> = {
                id:          'thread-id',
                parentId:    'parent-channel-id',
                isThread:    () => true,
                isTextBased: () => true,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
            };
            const mockParentChannel = {
                id:          'parent-channel-id',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
            };
            mockClient.channels.fetch = mock(async (channelId: string) => {
                if(channelId === 'thread-id') {
                    return mockThread;
                }

                return mockParentChannel;
            });

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            await handler({
                channelId: 'thread-id',
                question:  'Test question in thread?',
            });

            // Verify that the message was sent to the thread
            expect(mockThread.send).toHaveBeenCalled();
            // Verify registration uses parent channel ID
            const registerCall = mockQuestionRegistry.register.mock.calls[0][0];
            expect(registerCall.channelId).toBe('parent-channel-id');
        });

        test('should return non-thread channel as-is', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            await handler({
                channelId: '123456789012345678',
                question:  'Test question?',
            });

            expect(mockChannel.send).toHaveBeenCalled();
            const registerCall = mockQuestionRegistry.register.mock.calls[0][0];
            expect(registerCall.channelId).toBe('123456789012345678');
        });

        test('should return error when parent channel fetch fails', async () => {
            const mockThread = {
                id:          'thread-id',
                parentId:    'parent-channel-id',
                isThread:    () => true,
                isTextBased: () => true,
            };
            mockClient.channels.fetch = mock(async (channelId: string) => {
                if(channelId === 'thread-id') {
                    return mockThread;
                }
                // Parent channel fetch returns null
                return null;
            });

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            const result = await handler({
                channelId: 'thread-id',
                question:  'Test question?',
            });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toContain('Parent channel not found');
            expect(mockLogger.warn).toHaveBeenCalledWith({ normalizedChannelId: 'parent-channel-id' }, 'Discord tool returned error: Parent channel not found');
        });

        test('should return error when parent channel is not text-based', async () => {
            const mockNonTextChannel = {
                id:          'parent-channel-id',
                isTextBased: () => false,
                isThread:    () => false,
            };
            const mockThread = {
                id:          'thread-id',
                parentId:    'parent-channel-id',
                isThread:    () => true,
                isTextBased: () => true,
            };
            mockClient.channels.fetch = mock(async (channelId: string) => {
                if(channelId === 'thread-id') {
                    return mockThread;
                }
                return mockNonTextChannel;
            });

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            const result = await handler({
                channelId: 'thread-id',
                question:  'Test question?',
            });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toContain('Channel is not a text-based channel');
            expect(mockLogger.warn).toHaveBeenCalledWith({ normalizedChannelId: 'parent-channel-id' }, 'Discord tool returned error: Parent channel is not text-based');
        });
    });

    describe('prepareQuestionChannel helper', () => {
        test('uses the original channel unless thread creation is requested', async () => {
            const send = mock(async () => ({ id: 'question-message-id' }));
            const create = mock(async () => ({ id: 'unwanted-thread-id', send }));
            mockClient.channels.fetch = mock(async () => ({
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send,
                threads:     { create },
            }));

            const result = await getToolHandler(createServer(), 'askUserQuestion')({
                channelId: '123456789012345678',
                question:  'Question in this channel?',
            });

            expect(result.isError).toBeUndefined();
            expect(create).not.toHaveBeenCalled();
            expect(send).toHaveBeenCalledTimes(1);
        });

        test('uses the default Q&A thread name when none is supplied', async () => {
            const create = mock(async () => ({ id: 'qa-thread-id', send: mock(async () => ({ id: 'question-message-id' })) }));
            mockClient.channels.fetch = mock(async () => ({
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                threads:     { create },
            }));

            const result = await getToolHandler(createServer(), 'askUserQuestion')({
                channelId:    '123456789012345678',
                question:     'Question in a new thread?',
                createThread: true,
            });

            expect(result.isError).toBeUndefined();
            expect(create).toHaveBeenCalledWith({ name: 'Q&A' });
        });

        test('should use existing thread when available', async () => {
            const mockThread = {
                id:          'existing-thread-id',
                isThread:    () => true,
                isTextBased: () => true,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
            };
            const mockParentChannel = {
                id:          'parent-channel-id',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
            };
            mockClient.channels.fetch = mock(async (channelId: string) => {
                if(channelId === 'existing-thread-id') {
                    return mockThread;
                }
                return mockParentChannel;
            });

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            await handler({
                channelId: 'existing-thread-id',
                question:  'Test question in existing thread?',
            });

            // Verify message sent to existing thread
            expect(mockThread.send).toHaveBeenCalled();
        });

        test('should create new thread when requested', async () => {
            const mockThread = {
                id:          'new-thread-id',
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
                isTextBased: () => true,
                isThread:    () => false,
            };
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                threads:     {
                    create: mock(async (_options: unknown) => mockThread),
                },
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            await handler({
                channelId:    '123456789012345678',
                question:     'Test question?',
                createThread: true,
                threadName:   'New Thread',
            });

            expect(mockChannel.threads.create).toHaveBeenCalledWith({ name: 'New Thread' });
            expect(mockThread.send).toHaveBeenCalled();
        });

        test('should fallback to original channel when thread creation fails gracefully', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
                threads:     {
                    create: mock(async (_options: unknown) => {
                        throw new Error('Thread creation failed');
                    }),
                },
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            const result = await handler({
                channelId:    '123456789012345678',
                question:     'Test question?',
                createThread: true,
                threadName:   'New Thread',
            });

            // Should return error since thread creation threw
            expect(result.isError).toBe(true);
        });

        test('falls back to the original channel when createThread is true but the channel type has no threads collection', async () => {
            const send = mock(async (_content: unknown) => ({ id: 'question-message-id' }));
            const dmChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => true,
                send,
                // DM channels have no `threads` property at all - 'threads' in channel is
                // false even though createThread is true, so this must not attempt to
                // create one.
            };
            mockClient.channels.fetch = mock(async () => dmChannel);

            const result = await getToolHandler(createServer(), 'askUserQuestion')({
                channelId:    '123456789012345678',
                question:     'DM question?',
                createThread: true,
                threadName:   'Some Thread',
            });

            expect(result.isError).toBeUndefined();
            expect(send).toHaveBeenCalledTimes(1);
        });

        test('creates the thread with the exact supplied name, even an empty one (no upstream validation on this path)', async () => {
            const mockThread = {
                id:          'thread-id',
                send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
            };
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                threads:     { create: mock(async (_options: unknown) => mockThread) },
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            // Unlike sendDiscordMessage, askUserQuestion never runs threadName through
            // validateThreadCreation, so an empty string reaches prepareQuestionChannel
            // as-is and must not be coalesced away.
            await getToolHandler(createServer(), 'askUserQuestion')({
                channelId:    '123456789012345678',
                question:     'Thread question?',
                createThread: true,
                threadName:   '',
            });

            expect(mockChannel.threads.create).toHaveBeenCalledWith({ name: '' });
        });
    });

    describe('fetchAndValidateChannel helper', () => {
        test('should reject non-text-based channel', async () => {
            const mockVoiceChannel = {
                id:          '123456789012345678',
                isTextBased: () => false,
            };
            mockClient.channels.fetch = mock(async () => mockVoiceChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'sendDiscordMessage');

            const result = await handler({
                channelId: '123456789012345678',
                content:   'Test message',
                ...DIRECT_SEND,
            });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toContain('Channel is not a text-based channel');
            expect(mockLogger.warn).toHaveBeenCalledWith(
                { channelId: '123456789012345678' },
                'Discord tool returned error: Channel is not text-based'
            );
        });

        test('fetches the channel through the retry helper', async () => {
            const mockVoiceChannel = {
                id:          '123456789012345678',
                isTextBased: () => false,
            };
            mockClient.channels.fetch = mock(async () => mockVoiceChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'sendDiscordMessage');

            await handler({
                channelId: '123456789012345678',
                content:   'Test message',
                ...DIRECT_SEND,
            });

            // Nothing else in this flow calls retryHelper.withRetry before the
            // not-text-based error short-circuits, so exactly one call proves the
            // channel fetch itself was wrapped in the retry helper rather than
            // calling client.channels.fetch directly.
            expect(mockRetryHelper.withRetry).toHaveBeenCalledTimes(1);
        });
    });

    describe('createThreadIfRequested helper', () => {
        test('does not start a thread when the channel lacks thread capability', async () => {
            const startThread = mock(async () => ({ id: 'unwanted-thread-id' }));
            mockClient.channels.fetch = mock(async () => ({
                id:          'text-only-channel-id',
                send:        mock(async () => ({ id: 'sent-message-id', startThread })),
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
            }));

            const result = await getToolHandler(createServer(), 'sendDiscordMessage')({
                channelId:    'text-only-channel-id',
                content:      'Message in a text-only channel',
                createThread: true,
                threadName:   'Unsupported thread',
            });

            expect(result.isError).toBeUndefined();
            expect(startThread).not.toHaveBeenCalled();
        });

        test('does not start another thread from a message already sent in a thread', async () => {
            const startThread = mock(async () => ({ id: 'nested-thread-id' }));
            mockClient.channels.fetch = mock(async () => ({
                id:          'existing-thread-id',
                send:        mock(async () => ({ id: 'sent-message-id', startThread })),
                isTextBased: () => true,
                isThread:    () => true,
                isDMBased:   () => false,
            }));

            const result = await getToolHandler(createServer(), 'sendDiscordMessage')({
                channelId:    'existing-thread-id',
                content:      'Message in an existing thread',
                createThread: true,
                threadName:   'Nested thread',
            });

            expect(result.isError).toBeUndefined();
            expect(startThread).not.toHaveBeenCalled();
            expect(JSON.parse(textContent(result.content[0])).threadId).toBeUndefined();
        });

        test('should return undefined for thread-incapable channels', async () => {
            const mockDMChannel = {
                id:          'dm-channel-id',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => true,  // DM channels can't have threads
                send:        mock(async (_content: unknown) => ({ id: 'sent-message-id', startThread: undefined })),
            };
            mockClient.channels.fetch = mock(async () => mockDMChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'sendDiscordMessage');

            const result = await handler({
                channelId:    'dm-channel-id',
                content:      'Test message',
                createThread: true,
                threadName:   'Test Thread',
            });

            // Should succeed but not create thread
            expect(result.isError).toBeUndefined();
            const parsed = JSON.parse(textContent(result.content[0]));
            expect(parsed.threadId).toBeUndefined();
        });
    });

    describe('triggerUserId resolution', () => {
        const mockAnsweredChannel = {
            id:          '123456789012345678',
            isTextBased: () => true,
            isThread:    () => false,
            isDMBased:   () => false,
            send:        mock(async (_content: unknown) => ({ id: 'question-message-id' })),
        };

        afterEach(() => {
            jest.restoreAllMocks();
        });

        test('should use requestingUserId as triggerUserId when given and allowlisted', async () => {
            mockClient.channels.fetch = mock(async () => mockAnsweredChannel);
            const mockAllowlist: MockPersonAllowlist = { isAllowed: mock(() => true) };

            const server = createServer(undefined, mockAllowlist);
            const handler = getToolHandler(server, 'askUserQuestion');

            await handler({
                channelId:        '123456789012345678',
                question:         'Test question?',
                requestingUserId: 'user-123',
            });

            expect(mockAllowlist.isAllowed).toHaveBeenCalledWith('discord', 'user-123');
            const registerCall = mockQuestionRegistry.register.mock.calls[0][0];
            expect(registerCall.triggerUserId).toBe('user-123');
        });

        test('should use requestingUserId as triggerUserId when no allowlist is configured', async () => {
            mockClient.channels.fetch = mock(async () => mockAnsweredChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            await handler({
                channelId:        '123456789012345678',
                question:         'Test question?',
                requestingUserId: 'user-123',
            });

            const registerCall = mockQuestionRegistry.register.mock.calls[0][0];
            expect(registerCall.triggerUserId).toBe('user-123');
        });

        test('should fallback to clientUser.id when requestingUserId is omitted', async () => {
            mockClient.channels.fetch = mock(async () => mockAnsweredChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            await handler({
                channelId: '123456789012345678',
                question:  'Test question?',
            });

            const registerCall = mockQuestionRegistry.register.mock.calls[0][0];
            expect(registerCall.triggerUserId).toBe('bot-user-id-12345');
        });

        test('should fallback to system when requestingUserId omitted and no clientUser available', async () => {
            const mockClientWithoutUser = {
                user:     null,
                channels: {
                    fetch: mock(async () => mockAnsweredChannel),
                },
            };

            const server = createDiscordMCPServer({
                searchService:    mockSearchService,
                client:           mockClientWithoutUser as unknown as Client,
                questionRegistry: mockQuestionRegistry as unknown as QuestionRegistry,
                channelRegistry:  mockChannelRegistry,
                dmTracker:        mockDMTracker,
                messageSplitter:  mockMessageSplitter,
                buttonBuilder:    mockButtonBuilder,
                retryHelper:      mockRetryHelper,
                verifiedSender:   mockVerifiedSender,
                outboundSender:   mockOutboundSender,
            });
            const handler = getToolHandler(server, 'askUserQuestion');

            await handler({
                channelId: '123456789012345678',
                question:  'Test question?',
            });

            const registerCall = mockQuestionRegistry.register.mock.calls[0][0];
            expect(registerCall.triggerUserId).toBe('system');
        });

        test('should fallback to clientUser.id and log a warning when requestingUserId is not allowlisted', async () => {
            mockClient.channels.fetch = mock(async () => mockAnsweredChannel);
            const mockAllowlist: MockPersonAllowlist = { isAllowed: mock(() => false) };
            const warnSpy = mockLogger.warn;

            const server = createServer(undefined, mockAllowlist);
            const handler = getToolHandler(server, 'askUserQuestion');

            await handler({
                channelId:        '123456789012345678',
                question:         'Test question?',
                requestingUserId: 'hallucinated-user-id',
            });

            expect(mockAllowlist.isAllowed).toHaveBeenCalledWith('discord', 'hallucinated-user-id');
            const registerCall = mockQuestionRegistry.register.mock.calls[0][0];
            expect(registerCall.triggerUserId).toBe('bot-user-id-12345');
            expect(warnSpy).toHaveBeenCalledWith(
                expect.objectContaining({ requestingUserId: 'hallucinated-user-id' }),
                expect.stringContaining('not allowlisted')
            );
        });

        test('should treat an empty-string requestingUserId as absent rather than throwing', async () => {
            mockClient.channels.fetch = mock(async () => mockAnsweredChannel);
            const warnSpy = mockLogger.warn;
            // logger.warn is a shared module-level mock (see tests/setup.ts); spyOn() reuses
            // it rather than wrapping a fresh call-history array, so an adjacent test's calls
            // can still be sitting in it — clear before exercising this test's own behavior.
            warnSpy.mockClear();

            // No allowlist configured: '' would otherwise take the fail-open fast path
            // straight into createUserId(''), which throws (UserId requires non-empty).
            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            const result = await handler({
                channelId:        '123456789012345678',
                question:         'Test question?',
                requestingUserId: '',
            });

            expect(result.isError).toBeUndefined();
            const registerCall = mockQuestionRegistry.register.mock.calls[0][0];
            expect(registerCall.triggerUserId).toBe('bot-user-id-12345');
            expect(warnSpy).not.toHaveBeenCalled();
        });

        test('should attribute interleaved askUserQuestion calls on two servers from the same options to their own requestingUserId', async () => {
            mockClient.channels.fetch = mock(async () => mockAnsweredChannel);

            const serverA = createServer();
            const serverB = createServer();
            const handlerA = getToolHandler(serverA, 'askUserQuestion');
            const handlerB = getToolHandler(serverB, 'askUserQuestion');

            await Promise.all([
                handlerA({ channelId: '123456789012345678', question: 'From A', requestingUserId: 'user-a' }),
                handlerB({ channelId: '123456789012345678', question: 'From B', requestingUserId: 'user-b' }),
            ]);

            const calls = mockQuestionRegistry.register.mock.calls;
            expect(calls).toHaveLength(2);
            const triggerIds = calls.map(call => call[0].triggerUserId).toSorted((a: string, b: string) => a.localeCompare(b));
            expect(triggerIds).toEqual(['user-a', 'user-b']);
        });
    });

    describe('askUserQuestion error handling', () => {
        test('should return error result when tool call throws', async () => {
            mockClient.channels.fetch = mock(async () => {
                throw new Error('Network error');
            });

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            const result = await handler({
                channelId: '123456789012345678',
                question:  'Test question?',
            });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toContain('Network error');
        });
    });

    describe('normalizeChannelId error handling', () => {
        test('should return proper error structure when channel not found in normalizeChannelId', async () => {
            mockClient.channels.fetch = mock(async () => null);

            const server = createServer();
            const handler = getToolHandler(server, 'askUserQuestion');

            const result = await handler({
                channelId: 'invalid-channel-id',
                question:  'Test question?',
            });

            // Verify error structure (kills mutants on line 202-207)
            expect(result.isError).toBe(true);
            expect(result.content).toHaveLength(1);
            expect(result.content[0].type).toBe('text');
            expect(textContent(result.content[0])).toBe('Error: Channel not found');
            expect(textContent(result.content[0])).not.toBe('');
            // Verify the full error object structure
            expect(result).toEqual({
                content: [{ type: 'text', text: 'Error: Channel not found' }],
                isError: true,
            });
            expect(mockLogger.warn).toHaveBeenCalledWith(
                { channelId: 'invalid-channel-id' },
                'Discord tool returned error: Channel not found in normalizeChannelId'
            );
        });
    });

    describe('listChannels tool', () => {
        test('should return only unmuted channels by default', async () => {
            const mockUnmutedChannelRegistry = {
                getAllChannels: mock(() => [
                    {
                        channelId:    '111111111111111111' as ChannelId,
                        channelName:  'general',
                        guildId:      '999999999999999999' as GuildId,
                        isMuted:      false,
                        isWellKnown:  'general',
                        discoveredAt: '2025-01-01T00:00:00.000Z',
                        lastSeenAt:   '2025-01-01T12:00:00.000Z',
                        updatedAt:    '2025-01-01T12:00:00.000Z',
                    },
                    {
                        channelId:    '222222222222222222' as ChannelId,
                        channelName:  'muted-channel',
                        guildId:      '999999999999999999' as GuildId,
                        isMuted:      true,
                        discoveredAt: '2025-01-01T00:00:00.000Z',
                        lastSeenAt:   '2025-01-01T12:00:00.000Z',
                        updatedAt:    '2025-01-01T12:00:00.000Z',
                    },
                ]),
                getUnmutedChannels: mock(async () => [
                    {
                        channelId:    '111111111111111111' as ChannelId,
                        channelName:  'general',
                        guildId:      '999999999999999999' as GuildId,
                        isMuted:      false,
                        isWellKnown:  'general',
                        discoveredAt: '2025-01-01T00:00:00.000Z',
                        lastSeenAt:   '2025-01-01T12:00:00.000Z',
                        updatedAt:    '2025-01-01T12:00:00.000Z',
                    },
                ]),
            };

            const server = createDiscordMCPServer({
                searchService:    mockSearchService,
                client:           mockClient as unknown as Client,
                questionRegistry: mockQuestionRegistry as unknown as QuestionRegistry,
                channelRegistry:  mockUnmutedChannelRegistry as unknown as DiscordMcpChannelRegistry,
                dmTracker:        mockDMTracker,
                messageSplitter:  mockMessageSplitter,
                buttonBuilder:    mockButtonBuilder,
                retryHelper:      mockRetryHelper,
                verifiedSender:   mockVerifiedSender,
                outboundSender:   mockOutboundSender,
            });
            const handler = getToolHandler(server, 'listChannels');

            const result = await handler({});

            expect(result.isError).toBeUndefined();
            const parsed = JSON.parse(textContent(result.content[0]));
            expect(parsed.count).toBe(1);
            expect(parsed.channels).toHaveLength(1);
            expect(parsed.channels[0].channelId).toBe('111111111111111111');
            expect(parsed.channels[0].isMuted).toBe(false);
            expect(mockUnmutedChannelRegistry.getUnmutedChannels).toHaveBeenCalled();
            expect(mockUnmutedChannelRegistry.getAllChannels).not.toHaveBeenCalled();
        });

        test('should return all channels when includesMuted is true', async () => {
            const mockAllChannelsRegistry = {
                getAllChannels: mock(() => [
                    {
                        channelId:    '111111111111111111' as ChannelId,
                        channelName:  'general',
                        guildId:      '999999999999999999' as GuildId,
                        isMuted:      false,
                        isWellKnown:  'general',
                        discoveredAt: '2025-01-01T00:00:00.000Z',
                        lastSeenAt:   '2025-01-01T12:00:00.000Z',
                        updatedAt:    '2025-01-01T12:00:00.000Z',
                    },
                    {
                        channelId:    '222222222222222222' as ChannelId,
                        channelName:  'muted-channel',
                        guildId:      '999999999999999999' as GuildId,
                        isMuted:      true,
                        discoveredAt: '2025-01-01T00:00:00.000Z',
                        lastSeenAt:   '2025-01-01T12:00:00.000Z',
                        updatedAt:    '2025-01-01T12:00:00.000Z',
                    },
                ]),
                getUnmutedChannels: mock(async () => [
                    {
                        channelId:    '111111111111111111' as ChannelId,
                        channelName:  'general',
                        guildId:      '999999999999999999' as GuildId,
                        isMuted:      false,
                        isWellKnown:  'general',
                        discoveredAt: '2025-01-01T00:00:00.000Z',
                        lastSeenAt:   '2025-01-01T12:00:00.000Z',
                        updatedAt:    '2025-01-01T12:00:00.000Z',
                    },
                ]),
            };

            const server = createDiscordMCPServer({
                searchService:    mockSearchService,
                client:           mockClient as unknown as Client,
                questionRegistry: mockQuestionRegistry as unknown as QuestionRegistry,
                channelRegistry:  mockAllChannelsRegistry as unknown as DiscordMcpChannelRegistry,
                dmTracker:        mockDMTracker,
                messageSplitter:  mockMessageSplitter,
                buttonBuilder:    mockButtonBuilder,
                retryHelper:      mockRetryHelper,
                verifiedSender:   mockVerifiedSender,
                outboundSender:   mockOutboundSender,
            });
            const handler = getToolHandler(server, 'listChannels');

            const result = await handler({ includesMuted: true });

            expect(result.isError).toBeUndefined();
            const parsed = JSON.parse(textContent(result.content[0]));
            expect(parsed.count).toBe(2);
            expect(parsed.channels).toHaveLength(2);
            expect(parsed.channels[0].channelId).toBe('111111111111111111');
            expect(parsed.channels[0].isMuted).toBe(false);
            expect(parsed.channels[1].channelId).toBe('222222222222222222');
            expect(parsed.channels[1].isMuted).toBe(true);
            expect(mockAllChannelsRegistry.getAllChannels).toHaveBeenCalled();
            expect(mockAllChannelsRegistry.getUnmutedChannels).not.toHaveBeenCalled();
        });

        test('should return only unmuted channels when includesMuted is false', async () => {
            const mockExcludeMutedRegistry = {
                getAllChannels: mock(() => [
                    {
                        channelId:    '111111111111111111' as ChannelId,
                        channelName:  'general',
                        guildId:      '999999999999999999' as GuildId,
                        isMuted:      false,
                        isWellKnown:  'general',
                        discoveredAt: '2025-01-01T00:00:00.000Z',
                        lastSeenAt:   '2025-01-01T12:00:00.000Z',
                        updatedAt:    '2025-01-01T12:00:00.000Z',
                    },
                    {
                        channelId:    '222222222222222222' as ChannelId,
                        channelName:  'muted-channel',
                        guildId:      '999999999999999999' as GuildId,
                        isMuted:      true,
                        discoveredAt: '2025-01-01T00:00:00.000Z',
                        lastSeenAt:   '2025-01-01T12:00:00.000Z',
                        updatedAt:    '2025-01-01T12:00:00.000Z',
                    },
                ]),
                getUnmutedChannels: mock(async () => [
                    {
                        channelId:    '111111111111111111' as ChannelId,
                        channelName:  'general',
                        guildId:      '999999999999999999' as GuildId,
                        isMuted:      false,
                        isWellKnown:  'general',
                        discoveredAt: '2025-01-01T00:00:00.000Z',
                        lastSeenAt:   '2025-01-01T12:00:00.000Z',
                        updatedAt:    '2025-01-01T12:00:00.000Z',
                    },
                ]),
            };

            const server = createDiscordMCPServer({
                searchService:    mockSearchService,
                client:           mockClient as unknown as Client,
                questionRegistry: mockQuestionRegistry as unknown as QuestionRegistry,
                channelRegistry:  mockExcludeMutedRegistry as unknown as DiscordMcpChannelRegistry,
                dmTracker:        mockDMTracker,
                messageSplitter:  mockMessageSplitter,
                buttonBuilder:    mockButtonBuilder,
                retryHelper:      mockRetryHelper,
                verifiedSender:   mockVerifiedSender,
                outboundSender:   mockOutboundSender,
            });
            const handler = getToolHandler(server, 'listChannels');

            const result = await handler({ includesMuted: false });

            expect(result.isError).toBeUndefined();
            const parsed = JSON.parse(textContent(result.content[0]));
            expect(parsed.count).toBe(1);
            expect(parsed.channels).toHaveLength(1);
            expect(parsed.channels[0].channelId).toBe('111111111111111111');
            expect(parsed.channels[0].isMuted).toBe(false);
            expect(mockExcludeMutedRegistry.getUnmutedChannels).toHaveBeenCalled();
            expect(mockExcludeMutedRegistry.getAllChannels).not.toHaveBeenCalled();
        });

        test('should handle errors from getUnmutedChannels', async () => {
            const mockErrorChannelRegistry = {
                getAllChannels:     mock(() => []),
                getUnmutedChannels: mock(async () => {
                    throw new Error('Database error');
                }),
            };

            const server = createDiscordMCPServer({
                searchService:    mockSearchService,
                client:           mockClient as unknown as Client,
                questionRegistry: mockQuestionRegistry as unknown as QuestionRegistry,
                channelRegistry:  mockErrorChannelRegistry as unknown as DiscordMcpChannelRegistry,
                dmTracker:        mockDMTracker,
                messageSplitter:  mockMessageSplitter,
                buttonBuilder:    mockButtonBuilder,
                retryHelper:      mockRetryHelper,
                verifiedSender:   mockVerifiedSender,
                outboundSender:   mockOutboundSender,
            });
            const handler = getToolHandler(server, 'listChannels');

            const result = await handler({});

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toBe('Error: Database error');
        });
    });

    describe('addReaction tool', () => {
        test.each([
            ['a single emoji string', '👍'],
            ['an array of emoji strings', ['👍', '❤️']],
        ])('should accept %s for the emoji field', (_description, value) => {
            const server = createServer();
            const tool = (server.instance as unknown as RegisteredToolInstance)._registeredTools.addReaction;

            const result = tool.inputSchema.shape.emoji.safeParse(value);

            expect(result.success).toBe(true);
        });

        test('should add single emoji reaction', async () => {
            const mockMessage = {
                id:    'message-123',
                react: mock(async (_emoji: string) => undefined),
            };
            const mockChannel = {
                id:       '123456789012345678',
                messages: {
                    fetch: mock(async () => mockMessage),
                },
                isTextBased: () => true,
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'addReaction');

            const result = await handler({
                channelId: '123456789012345678',
                messageId: 'message-123',
                emoji:     '👍',
            });

            expect(result.isError).toBeUndefined();

            const parsed = JSON.parse(textContent(result.content[0]));
            expect(parsed.success).toBe(true);
            expect(parsed.addedEmojis).toEqual(['👍']);
            expect(parsed.failedEmojis).toBeUndefined();
            expect(mockLogger.warn).not.toHaveBeenCalled();
            expect(mockMessage.react).toHaveBeenCalledWith('👍');
        });

        test('should resolve a channel name before fetching its message', async () => {
            const mockMessage = { id: 'message-123', react: mock(async () => undefined) };
            const mockChannel = {
                id:          'resolved-channel-id',
                messages:    { fetch: mock(async () => mockMessage) },
                isTextBased: () => true,
            };
            mockChannelRegistry.resolveChannelId = mock(() => 'resolved-channel-id' as ChannelId);
            mockClient.channels.fetch = mock(async (channelId: string) => {
                expect(channelId).toBe('resolved-channel-id');
                return mockChannel;
            });

            const result = await getToolHandler(createServer(), 'addReaction')({
                channelId: '#release-notes',
                messageId: 'message-123',
                emoji:     '👍',
            });

            expect(result.isError).toBeUndefined();
            expect(mockChannelRegistry.resolveChannelId).toHaveBeenCalledWith('#release-notes');
            expect(mockMessage.react).toHaveBeenCalledWith('👍');
        });

        test('should add multiple emoji reactions', async () => {
            const mockMessage = {
                id:    'message-123',
                react: mock(async (_emoji: string) => undefined),
            };
            const mockChannel = {
                id:       '123456789012345678',
                messages: {
                    fetch: mock(async () => mockMessage),
                },
                isTextBased: () => true,
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'addReaction');

            const result = await handler({
                channelId: '123456789012345678',
                messageId: 'message-123',
                emoji:     ['👍', '❤️', '🎉'],
            });

            expect(result.isError).toBeUndefined();

            const parsed = JSON.parse(textContent(result.content[0]));
            expect(parsed.success).toBe(true);
            expect(parsed.addedEmojis).toEqual(['👍', '❤️', '🎉']);
            expect(mockMessage.react).toHaveBeenCalledTimes(3);
        });

        test('should handle partial failures', async () => {
            const mockMessage = {
                id:    'message-123',
                react: mock(async (emoji: string) => {
                    if(emoji === '❤️' || emoji === '🚫') {
                        throw new Error('Invalid emoji');
                    }
                }),
            };
            const mockChannel = {
                id:       '123456789012345678',
                messages: {
                    fetch: mock(async () => mockMessage),
                },
                isTextBased: () => true,
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'addReaction');

            const result = await handler({
                channelId: '123456789012345678',
                messageId: 'message-123',
                emoji:     ['👍', '❤️', '🚫', '🎉'],
            });

            expect(result.isError).toBe(true);

            const parsed = JSON.parse(textContent(result.content[0]));
            expect(parsed.success).toBe(false);
            expect(parsed.addedEmojis).toEqual(['👍', '🎉']);
            expect(parsed.failedEmojis).toEqual([
                { emoji: '❤️', error: 'Invalid emoji' },
                { emoji: '🚫', error: 'Invalid emoji' },
            ]);
            expect(mockLogger.warn).toHaveBeenCalledWith(
                {
                    tool:         'addReaction',
                    channelId:    '123456789012345678',
                    messageId:    'message-123',
                    failedEmojis: [
                        { emoji: '❤️', error: new Error('Invalid emoji') },
                        { emoji: '🚫', error: new Error('Invalid emoji') },
                    ],
                },
                'Discord tool returned partial error: Some reactions failed'
            );
        });

        test.each<[string, unknown]>([
            ['object', { request: { headers: { authorization: 'Bot secret' } }, body: 'Dear Alice' }],
            ['string', 'Dear Alice'],
        ])('prints only the type of a reaction failure that is not an error (%s)', async (type, thrown) => {
            mockLogger.warn.mockClear();
            const message = { id: 'message-123', react: mock().mockRejectedValue(thrown) };
            mockClient.channels.fetch = mock(async () => ({ id: '123456789012345678', messages: { fetch: async () => message }, isTextBased: () => true }));

            await getToolHandler(createServer(), 'addReaction')({ channelId: '123456789012345678', messageId: 'message-123', emoji: ['👍'] });

            const [line] = printedCalls('warn');
            expect(line).toContain(`"failedEmojis":[{"emoji":"👍","error":"[non-Error ${type}]"}]`);
            expect(line).not.toMatch(/secret|Alice/u);
        });

        test('should return error when message not found', async () => {
            const mockChannel = {
                id:       '123456789012345678',
                messages: {
                    fetch: mock(async () => { throw new Error('Unknown Message'); }),
                },
                isTextBased: () => true,
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const server = createServer();
            const handler = getToolHandler(server, 'addReaction');

            const result = await handler({
                channelId: '123456789012345678',
                messageId: 'nonexistent-message',
                emoji:     '👍',
            });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toBe('Error: Unknown Message');
            expect(mockLogger.warn).toHaveBeenCalledWith(
                { tool: 'addReaction', error: new Error('Unknown Message') },
                'MCP tool error'
            );
        });

        test('should return error when channel fetch throws exception', async () => {
            mockClient.channels.fetch = mock(async () => {
                throw new Error('Discord API unavailable');
            });

            const server = createServer();
            const handler = getToolHandler(server, 'addReaction');

            const result = await handler({
                channelId: '123456789012345678',
                messageId: 'message-123',
                emoji:     '👍',
            });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toBe('Error: Discord API unavailable');
            // Verify error object structure (kills StringLiteral and ObjectLiteral mutants in catch block)
            expect(result.content).toHaveLength(1);
            expect(result.content[0]).toEqual({
                type: 'text',
                text: 'Error: Discord API unavailable',
            });
        });
    });

    describe('muteChannel tool', () => {
        test('should mute channel by numeric ID', async () => {
            const server = createServer();
            const handler = getToolHandler(server, 'muteChannel');

            const result = await handler({ channelId: '1451694737026449581' });

            expect(result.isError).toBeUndefined();
            expect(mockChannelRegistry.muteChannel).toHaveBeenCalledWith('1451694737026449581');

            const parsed = JSON.parse(textContent(result.content[0]));
            expect(parsed.success).toBe(true);
            expect(parsed.muted).toBe(true);
            expect(parsed.channelId).toBe('1451694737026449581');
            expect(mockLogger.info).toHaveBeenCalledWith({ tool: 'muteChannel', channelId: '1451694737026449581', msg: 'Channel muted' });
        });

        test('should mute channel by name with # prefix', async () => {
            mockChannelRegistry.resolveChannelId = mock((_nameOrId: string) => '1451694737026449581' as ChannelId);

            const server = createServer();
            const handler = getToolHandler(server, 'muteChannel');

            const result = await handler({ channelId: '#general' });

            expect(result.isError).toBeUndefined();
            expect(mockChannelRegistry.muteChannel).toHaveBeenCalledWith('1451694737026449581');
        });

        test('should return error when channel name not found', async () => {
            mockChannelRegistry.resolveChannelId = mock((_nameOrId: string) => {
                throw new Error('Channel not found: nonexistent');
            });

            const server = createServer();
            const handler = getToolHandler(server, 'muteChannel');

            const result = await handler({ channelId: '#nonexistent' });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toContain('Channel not found: nonexistent');
        });

        test('should return error when muteChannel registry call throws', async () => {
            mockChannelRegistry.muteChannel = mock(async () => {
                throw new Error('database unavailable');
            });

            const server = createServer();
            const handler = getToolHandler(server, 'muteChannel');

            const result = await handler({ channelId: '1451694737026449581' });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toBe('Error: database unavailable');
        });
    });

    describe('unmuteChannel tool', () => {
        test('should unmute channel by numeric ID', async () => {
            const server = createServer();
            const handler = getToolHandler(server, 'unmuteChannel');

            const result = await handler({ channelId: '1451694737026449581' });

            expect(result.isError).toBeUndefined();
            expect(mockChannelRegistry.unmuteChannel).toHaveBeenCalledWith('1451694737026449581');

            const parsed = JSON.parse(textContent(result.content[0]));
            expect(parsed.success).toBe(true);
            expect(parsed.muted).toBe(false);
            expect(parsed.channelId).toBe('1451694737026449581');
            expect(mockLogger.info).toHaveBeenCalledWith({ tool: 'unmuteChannel', channelId: '1451694737026449581', msg: 'Channel unmuted' });
        });

        test('should unmute channel by name with # prefix', async () => {
            mockChannelRegistry.resolveChannelId = mock((_nameOrId: string) => '1451694737026449581' as ChannelId);

            const server = createServer();
            const handler = getToolHandler(server, 'unmuteChannel');

            const result = await handler({ channelId: '#general' });

            expect(result.isError).toBeUndefined();
            expect(mockChannelRegistry.unmuteChannel).toHaveBeenCalledWith('1451694737026449581');
        });

        test('should return error when channel name not found', async () => {
            mockChannelRegistry.resolveChannelId = mock((_nameOrId: string) => {
                throw new Error('Channel not found: nonexistent');
            });

            const server = createServer();
            const handler = getToolHandler(server, 'unmuteChannel');

            const result = await handler({ channelId: '#nonexistent' });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toContain('Channel not found: nonexistent');
        });

        test('should return error when unmuteChannel registry call throws', async () => {
            mockChannelRegistry.unmuteChannel = mock(async () => {
                throw new Error('database unavailable');
            });

            const server = createServer();
            const handler = getToolHandler(server, 'unmuteChannel');

            const result = await handler({ channelId: '1451694737026449581' });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toBe('Error: database unavailable');
        });
    });

    describe('listChannels getAllChannels error handling', () => {
        test('should return error when getAllChannels throws (includesMuted: true)', async () => {
            const mockThrowingRegistry = {
                getAllChannels:     mock(() => { throw new Error('Registry unavailable'); }),
                getUnmutedChannels: mock(() => Promise.resolve([])),
            };

            const server = createDiscordMCPServer({
                searchService:    mockSearchService,
                client:           mockClient as unknown as Client,
                questionRegistry: mockQuestionRegistry as unknown as QuestionRegistry,
                channelRegistry:  mockThrowingRegistry as unknown as DiscordMcpChannelRegistry,
                dmTracker:        mockDMTracker,
                messageSplitter:  mockMessageSplitter,
                buttonBuilder:    mockButtonBuilder,
                retryHelper:      mockRetryHelper,
                verifiedSender:   mockVerifiedSender,
                outboundSender:   mockOutboundSender,
            });
            const handler = getToolHandler(server, 'listChannels');

            const result = await handler({ includesMuted: true });

            expect(result.isError).toBe(true);
            expect(textContent(result.content[0])).toBe('Error: Registry unavailable');
        });
    });

    describe('surviving mutant regressions', () => {
        test('addReaction reports a single failed emoji and flags the result as an error', async () => {
            const mockMessage = {
                id:    'message-123',
                react: mock(async (emoji: string) => {
                    if(emoji === '❤️') {
                        throw new Error('Invalid emoji');
                    }
                }),
            };
            const mockChannel = {
                id:          '123456789012345678',
                messages:    { fetch: mock(async () => mockMessage) },
                isTextBased: () => true,
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            const result = await getToolHandler(createServer(), 'addReaction')({
                channelId: '123456789012345678',
                messageId: 'message-123',
                emoji:     ['👍', '❤️'],
            });

            expect(result.isError).toBe(true);

            const parsed = JSON.parse(textContent(result.content[0]));
            expect(parsed.success).toBe(false);
            expect(parsed.addedEmojis).toEqual(['👍']);
            expect(parsed.failedEmojis).toEqual([{ emoji: '❤️', error: 'Invalid emoji' }]);
            expect(mockLogger.warn).toHaveBeenCalled();
        });

        test('normalizeChannelId falls back to the requested channel id when a thread has no parent', async () => {
            const mockThread = {
                id:          'thread-id',
                parentId:    null,
                isThread:    () => true,
                isTextBased: () => true,
            };
            const mockParentChannel = {
                id:          'resolved-channel-id',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async () => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async (channelId: string) => {
                if(channelId === 'resolved-channel-id') {
                    return mockThread;
                }
                return mockParentChannel;
            });

            await getToolHandler(createServer(), 'askUserQuestion')({
                channelId: 'resolved-channel-id',
                question:  'Test question?',
            });

            expect(mockQuestionRegistry.register).toHaveBeenCalled();
            const registerCall = mockQuestionRegistry.register.mock.calls[0][0];
            expect(registerCall.channelId).toBe('resolved-channel-id');
        });

        test('logs hasOptions false when an empty options array is supplied', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async () => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            await getToolHandler(createServer(), 'askUserQuestion')({
                channelId: '123456789012345678',
                question:  'Empty options?',
                options:   [],
            });

            expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({
                hasOptions:  false,
                optionCount: 0,
            }));
        });

        test('separates the target mention from the question with a single space', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async (_options: MessageCreateOptions | string) => ({ id: 'question-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            await getToolHandler(createServer(), 'askUserQuestion')({
                channelId:    '123456789012345678',
                question:     'What is your favorite color?',
                targetUserId: 'user-123',
            });

            const sendCall = mockChannel.send.mock.calls[0][0] as { content: string, nonce: string, enforceNonce: boolean };
            expect(sendCall.content).toBe(appendDeliveryCode('<@user-123> What is your favorite color?', sendCall.nonce));
            expect(decodeDeliveryCode(sendCall.content)).toBe(sendCall.nonce);
            expect(sendCall.enforceNonce).toBe(true);
        });

        test('retries a transient fetch failure when replying to a message', async () => {
            let fetchAttempts = 0;
            const originalMessage = {
                id:    'original-message-id',
                reply: mock(async () => ({ id: 'reply-message-id' })),
            };
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async () => ({ id: 'sent-message-id' })),
                messages:    {
                    fetch: mock(async () => {
                        fetchAttempts++;
                        if(fetchAttempts === 1) {
                            throw new Error('transient fetch failure');
                        }
                        return originalMessage;
                    }),
                },
            };
            mockClient.channels.fetch = mock(async () => mockChannel);
            mockRetryHelper.withRetry = mock((fn: () => Promise<unknown>) => fn().catch(() => fn()));

            const result = await getToolHandler(createServer(), 'sendDiscordMessage')({
                channelId:        '123456789012345678',
                content:          'replying',
                replyToMessageId: 'original-message-id',
                ...DIRECT_SEND,
            });

            expect(result.isError).toBeUndefined();
            expect(originalMessage.reply).toHaveBeenCalled();
            expect(fetchAttempts).toBe(2);
        });

        test('treats an @ as a DM marker only when it is the first character', async () => {
            const mockChannel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                isThread:    () => false,
                isDMBased:   () => false,
                send:        mock(async () => ({ id: 'sent-message-id' })),
            };
            mockClient.channels.fetch = mock(async () => mockChannel);

            await getToolHandler(createServer(), 'sendDiscordMessage')({
                channelId: '#games@night',
                content:   'hello',
            });

            expect(mockDMTracker.getOrCreateDMByUsername).not.toHaveBeenCalled();
            expect(mockChannelRegistry.resolveChannelId).toHaveBeenCalledWith('#games@night');
        });
    });
});
