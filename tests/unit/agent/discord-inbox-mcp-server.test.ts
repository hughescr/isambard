import { describe, test, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { mockLogger } from '../../setup';
import { createDiscordInboxMCPServer } from '@/agent/discord-inbox-mcp-server';
import type { DiscordMcpChannelRegistry, MCPInboxManager } from '@/agent/discord-ports';
import * as textGenerator from '@/agent/text-generator';
import type { UnreadMessage, UnreadOverview, ChannelSummaryResponse } from '@/integrations/discord/inbox/types';
import { createChannelId } from '@/integrations/discord/types';

describe('createDiscordInboxMCPServer', () => {
    let mockInboxManager: MCPInboxManager;
    let mockChannelRegistry: DiscordMcpChannelRegistry;
    const spies: ReturnType<typeof spyOn>[] = [];

    beforeEach(() => {
        mockLogger.info.mockClear();
        mockInboxManager = {
            getUnreadOverview: mock(() => ({
                totalUnread: 0,
                channels:    [],
            })),
            getChannelMessages: mock(() => []),
            getMessage:         mock(() => undefined),
            markAsRead:         mock(async () => { /* intentionally empty */ }),
            markChannelRead:    mock(async () => { /* intentionally empty */ }),
        };

        mockChannelRegistry = {
            resolveChannelId:   mock((nameOrId: string) => nameOrId),
            getAllChannels:     mock(() => []),
            getUnmutedChannels: mock(async () => []),
            muteChannel:        mock(async () => { /* intentionally empty */ }),
            unmuteChannel:      mock(async () => { /* intentionally empty */ }),
        } as unknown as DiscordMcpChannelRegistry;
    });

    afterEach(() => {
        // Restore all spies to prevent test interference when running concurrently
        for(const spy of spies) {
            spy.mockRestore();
        }
        spies.length = 0;
    });

    // Helper function to get tool handler from server instance
    const getToolHandler = (server: ReturnType<typeof createDiscordInboxMCPServer>, toolName: string): ((args: Record<string, unknown>) => Promise<CallToolResult>) => {
        const instance = server.instance as unknown as { _registeredTools: Record<string, { handler: (args: Record<string, unknown>) => Promise<CallToolResult> }> };
        return instance._registeredTools[toolName].handler;
    };

    // Helper function to extract text content from CallToolResult

    const getTextContent = (result: CallToolResult): string | undefined => {
        const content = result.content[0] as Record<string, unknown> | undefined;
        if(content && 'text' in content && typeof content.text === 'string') {
            return content.text;
        }
        return undefined;
    };

    // Helper function to safely parse JSON with type casting
    const parseJSON = <T>(text: string): T => {
        return JSON.parse(text) as T;
    };

    describe('createDiscordInboxMCPServer function', () => {
        test('should create MCP server with correct properties', () => {
            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);

            expect(server.name).toBe('inbox');
            expect(server.type).toBe('sdk');
            expect((server.instance as unknown as { server: { _serverInfo: { version: string } } }).server._serverInfo.version).toBe('1.0.0');
        });

        test.each([
            ['getUnreadOverview', 'Get a high-level overview of unread messages across all channels. Returns counts only, no message content.'],
            ['getChannelSummary', 'Get an AI-generated summary of unread messages in a channel, plus message metadata for selective reading. Accepts channel ID or #channel-name format.'],
            ['fetchMessages', 'Fetch full content of specific messages by ID. Use after reviewing channel summary to get details. Accepts channel ID or #channel-name format.'],
            ['markAsRead', 'Mark specific messages as read. Updates the checkpoint for the channel. Accepts channel ID or #channel-name format.'],
            ['markChannelRead', 'Mark all messages in a channel as read. Updates the checkpoint to the latest message. Accepts channel ID or #channel-name format.'],
        ])('should have %s tool with correct description', (toolName, expectedDescription) => {
            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const tool = (server.instance as unknown as { _registeredTools: Record<string, { description: string }> })._registeredTools[toolName];

            expect(tool.description).toBe(expectedDescription);
        });
    });

    describe('getUnreadOverview tool', () => {
        test('should return empty overview when no unread messages', async () => {
            mockInboxManager.getUnreadOverview = mock(() => ({
                totalUnread: 0,
                channels:    [],
            }));

            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const handler = getToolHandler(server, 'getUnreadOverview');

            const result: CallToolResult = await handler({});

            expect(result.content).toBeDefined();
            expect(result.content[0]?.type).toBe('text');

            const text = getTextContent(result);
            expect(text).toBeDefined();
            const parsed = parseJSON<UnreadOverview>(text!);
            expect(parsed.totalUnread).toBe(0);
            expect(parsed.channels).toEqual([]);
            expect(mockInboxManager.getUnreadOverview).toHaveBeenCalledTimes(1);
            expect(mockLogger.info).toHaveBeenCalledWith({
                totalUnread:  0,
                channelCount: 0,
                msg:          'Unread overview retrieved',
            });
        });

        test('should return overview with unread messages', async () => {
            const overview: UnreadOverview = {
                totalUnread: 10,
                channels:    [
                    {
                        channelId:    createChannelId('123456789'),
                        channelName:  'general',
                        messageCount: 5,
                    },
                    {
                        channelId:    createChannelId('987654321'),
                        channelName:  'random',
                        messageCount: 5,
                    },
                ],
            };

            mockInboxManager.getUnreadOverview = mock(() => overview);

            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const handler = getToolHandler(server, 'getUnreadOverview');

            const result: CallToolResult = await handler({});

            expect(result.content).toBeDefined();
            const text = getTextContent(result);
            expect(text).toBeDefined();
            const parsed = parseJSON<UnreadOverview>(text!);
            expect(parsed).toEqual(overview);
        });

        test('should return error on exception', async () => {
            mockInboxManager.getUnreadOverview = mock(() => {
                throw new Error('Test error');
            });

            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const handler = getToolHandler(server, 'getUnreadOverview');

            const result: CallToolResult = await handler({});

            expect(result.isError).toBe(true);
            const text = getTextContent(result);
            expect(text).toContain('Error: Test error');
        });

        test('should handle non-Error exceptions', async () => {
            mockInboxManager.getUnreadOverview = mock(() => {
                throw new Error('string error');
            });

            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const handler = getToolHandler(server, 'getUnreadOverview');

            const result: CallToolResult = await handler({});

            expect(result.isError).toBe(true);
            const text = getTextContent(result);
            expect(text).toContain('Error: string error');
        });
    });

    describe('getChannelSummary tool', () => {
        test('should return empty summary when no messages', async () => {
            mockInboxManager.getChannelMessages = mock(() => []);

            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const handler = getToolHandler(server, 'getChannelSummary');

            const result: CallToolResult = await handler({ channelId: '123456789' });

            expect(result.content).toBeDefined();
            const text = getTextContent(result);
            expect(text).toBeDefined();
            const parsed = parseJSON<ChannelSummaryResponse>(text!);
            expect(parsed.messageCount).toBe(0);
            expect(parsed.summary).toBe('No unread messages in this channel.');
            expect(parsed.authors).toEqual([]);
            expect(parsed.messages).toEqual([]);
            expect(parsed.timeRange).toEqual({ start: '', end: '' });
        });

        test('should generate summary for messages', async () => {
            const messages: UnreadMessage[] = [
                {
                    id:          '111',
                    channelId:   createChannelId('123456789'),
                    channelName: 'general',
                    guildId:     'DM',
                    author:      'Alice',
                    content:     'Hello everyone!',
                    timestamp:   '2025-01-24T10:00:00.000Z',
                    isRead:      false,
                },
                {
                    id:          '222',
                    channelId:   createChannelId('123456789'),
                    channelName: 'general',
                    guildId:     'DM',
                    author:      'Bob',
                    content:     'Hi Alice!',
                    timestamp:   '2025-01-24T10:05:00.000Z',
                    isRead:      false,
                },
            ];

            mockInboxManager.getChannelMessages = mock(() => messages);

            // Mock the text generator
            const spy = spyOn(textGenerator, 'generateTextWithSystemPrompt').mockResolvedValue('Alice greeted everyone and Bob responded.');
            spies.push(spy);

            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const handler = getToolHandler(server, 'getChannelSummary');

            const result: CallToolResult = await handler({ channelId: '123456789' });

            expect(spy).toHaveBeenCalledWith(
                `You are summarizing Discord messages for Izzy (Isambard), an AI assistant who missed them while offline. Izzy is the reader: write to them as "you". Anything said to or asked of Izzy or Isambard, with or without "@", is addressed to the reader.

Write 2-4 plain sentences, without a heading, label or list, that cover:
- Key topics or questions discussed
- Who participated and what they said
- Any action items or requests directed at Izzy; if there are none, do not invent one

Keep it factual and actionable. Izzy will decide whether to read full messages based on this summary.`,
                'Summarize these 2 messages:\n\n[Alice at 2025-01-24T10:00:00.000Z]: Hello everyone!\n[Bob at 2025-01-24T10:05:00.000Z]: Hi Alice!'
            );

            expect(result.content).toBeDefined();
            const text = getTextContent(result);
            expect(text).toBeDefined();
            const parsed = parseJSON<ChannelSummaryResponse>(text!);

            expect(parsed.channelId).toBe(createChannelId('123456789'));
            expect(parsed.channelName).toBe('general');
            expect(parsed.messageCount).toBe(2);
            expect(parsed.summary).toBe('Alice greeted everyone and Bob responded.');
            expect(parsed.authors).toEqual(['Alice', 'Bob']);
            expect(parsed.timeRange.start).toBe('2025-01-24T10:00:00.000Z');
            expect(parsed.timeRange.end).toBe('2025-01-24T10:05:00.000Z');
            expect(parsed.messages).toHaveLength(2);
            expect(parsed.messages[0].id).toBe('111');
            expect(parsed.messages[0].sizeChars).toBe(15);
            expect(mockLogger.info).toHaveBeenCalledWith({
                channelId:    createChannelId('123456789'),
                channelName:  'general',
                messageCount: 2,
                authorCount:  2,
                msg:          'Channel summary generated',
            });
        });

        test('channelName comes from the first message in the array, not the last', async () => {
            const messages: UnreadMessage[] = [
                {
                    id:          '111',
                    channelId:   createChannelId('123456789'),
                    channelName: 'first-channel-name',
                    guildId:     'DM',
                    author:      'Alice',
                    content:     'Hello everyone!',
                    timestamp:   '2025-01-24T10:00:00.000Z',
                    isRead:      false,
                },
                {
                    id:          '222',
                    channelId:   createChannelId('123456789'),
                    channelName: 'last-channel-name',
                    guildId:     'DM',
                    author:      'Bob',
                    content:     'Hi Alice!',
                    timestamp:   '2025-01-24T10:05:00.000Z',
                    isRead:      false,
                },
            ];

            mockInboxManager.getChannelMessages = mock(() => messages);
            const spy = spyOn(textGenerator, 'generateTextWithSystemPrompt').mockResolvedValue('Summary');
            spies.push(spy);

            const handler = getToolHandler(createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry), 'getChannelSummary');
            const result: CallToolResult = await handler({ channelId: '123456789' });

            const text = getTextContent(result);
            expect(text).toBeDefined();
            const parsed = parseJSON<ChannelSummaryResponse>(text!);
            expect(parsed.channelName).toBe('first-channel-name');
        });

        test('rejects a resolved channel ID that fails the ChannelId validation', async () => {
            mockChannelRegistry.resolveChannelId = mock(() => '' as ReturnType<typeof createChannelId>);

            const handler = getToolHandler(createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry), 'getChannelSummary');
            const result = await handler({ channelId: '#missing' });

            expect(result.isError).toBe(true);
            expect(mockInboxManager.getChannelMessages).not.toHaveBeenCalled();
        });

        test('should reject a message whose timestamp is undefined', async () => {
            const malformed = {
                id:          '111',
                channelId:   createChannelId('123456789'),
                channelName: 'general',
                guildId:     'DM',
                author:      'Alice',
                content:     'Hello',
                timestamp:   undefined,
                isRead:      false,
            } as unknown as UnreadMessage;
            mockInboxManager.getChannelMessages = mock(() => [malformed]);
            const summarySpy = spyOn(textGenerator, 'generateTextWithSystemPrompt').mockResolvedValue('Summary');
            spies.push(summarySpy);

            const handler = getToolHandler(createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry), 'getChannelSummary');
            const result = await handler({ channelId: '123456789' });

            expect(result.isError).toBe(true);
            expect(getTextContent(result)).toContain('Invariant violated in channelSummary tool: timestamps empty despite messages.length > 0');
        });

        test('rejects a missing latest timestamp even when the earliest timestamp exists', async () => {
            const malformedMessages = [
                {
                    id:          'first',
                    channelId:   createChannelId('123456789'),
                    channelName: 'general',
                    guildId:     'DM',
                    author:      'Alice',
                    content:     'First',
                    timestamp:   '2025-01-01T10:00:00.000Z',
                    isRead:      false,
                },
                {
                    id:          'last',
                    channelId:   createChannelId('123456789'),
                    channelName: 'general',
                    guildId:     'DM',
                    author:      'Bob',
                    content:     'Last',
                    timestamp:   undefined,
                    isRead:      false,
                },
            ] as unknown as UnreadMessage[];
            mockInboxManager.getChannelMessages = mock(() => malformedMessages);
            const summarySpy = spyOn(textGenerator, 'generateTextWithSystemPrompt').mockResolvedValue('Summary');
            spies.push(summarySpy);

            const handler = getToolHandler(createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry), 'getChannelSummary');
            const result = await handler({ channelId: '123456789' });

            expect(result.isError).toBe(true);
            expect(getTextContent(result)).toContain('timestamps empty despite messages.length > 0');
        });

        test('reports the number of distinct authors in summary telemetry', async () => {
            const messages: UnreadMessage[] = [
                { id: 'one', channelId: createChannelId('123456789'), channelName: 'general', guildId: 'DM', author: 'Alice', content: 'One', timestamp: '2025-01-01T10:00:00.000Z', isRead: false },
                { id: 'two', channelId: createChannelId('123456789'), channelName: 'general', guildId: 'DM', author: 'Alice', content: 'Two', timestamp: '2025-01-01T10:01:00.000Z', isRead: false },
            ];
            mockInboxManager.getChannelMessages = mock(() => messages);
            const summarySpy = spyOn(textGenerator, 'generateTextWithSystemPrompt').mockResolvedValue('Summary');
            spies.push(summarySpy);

            const handler = getToolHandler(createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry), 'getChannelSummary');
            await handler({ channelId: '123456789' });

            expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({ authorCount: 1 }));
        });

        test.each([
            ['null',         null],
            ['undefined',    undefined],
            ['empty string', ''],
        ])('should handle AI summary generation failure (%s)', async (_label, generated) => {
            const messages: UnreadMessage[] = [
                {
                    id:          '111',
                    channelId:   createChannelId('123456789'),
                    channelName: 'general',
                    guildId:     'DM',
                    author:      'Alice',
                    content:     'Hello',
                    timestamp:   '2025-01-24T10:00:00.000Z',
                    isRead:      false,
                },
            ];

            mockInboxManager.getChannelMessages = mock(() => messages);

            // Mock the text generator to return a missing or empty summary
            const spy = spyOn(textGenerator, 'generateTextWithSystemPrompt').mockResolvedValue(generated as unknown as string);
            spies.push(spy);

            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const handler = getToolHandler(server, 'getChannelSummary');

            const result: CallToolResult = await handler({ channelId: '123456789' });

            const text = getTextContent(result);
            expect(text).toBeDefined();
            const parsed = parseJSON<ChannelSummaryResponse>(text!);
            expect(parsed.summary).toBe('Unable to generate summary.');
        });

        test('should deduplicate authors', async () => {
            const messages: UnreadMessage[] = [
                {
                    id:          '111',
                    channelId:   createChannelId('123456789'),
                    channelName: 'general',
                    guildId:     'DM',
                    author:      'Alice',
                    content:     'First',
                    timestamp:   '2025-01-24T10:00:00.000Z',
                    isRead:      false,
                },
                {
                    id:          '222',
                    channelId:   createChannelId('123456789'),
                    channelName: 'general',
                    guildId:     'DM',
                    author:      'Alice',
                    content:     'Second',
                    timestamp:   '2025-01-24T10:05:00.000Z',
                    isRead:      false,
                },
            ];

            mockInboxManager.getChannelMessages = mock(() => messages);

            const spy = spyOn(textGenerator, 'generateTextWithSystemPrompt').mockResolvedValue('Alice sent two messages.');
            spies.push(spy);

            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const handler = getToolHandler(server, 'getChannelSummary');

            const result: CallToolResult = await handler({ channelId: '123456789' });

            const text = getTextContent(result);
            expect(text).toBeDefined();
            const parsed = parseJSON<ChannelSummaryResponse>(text!);
            expect(parsed.authors).toEqual(['Alice']);
        });

        test('should sort timestamps correctly to find earliest and latest', async () => {
            // Messages with out-of-order timestamps
            const messages: UnreadMessage[] = [
                {
                    id:          '111',
                    channelId:   createChannelId('123456789'),
                    channelName: 'general',
                    guildId:     'DM',
                    author:      'Alice',
                    content:     'First',
                    timestamp:   '2025-01-01T10:00:00.000Z',
                    isRead:      false,
                },
                {
                    id:          '222',
                    channelId:   createChannelId('123456789'),
                    channelName: 'general',
                    guildId:     'DM',
                    author:      'Bob',
                    content:     'Second',
                    timestamp:   '2025-01-01T08:00:00.000Z', // Earliest
                    isRead:      false,
                },
                {
                    id:          '333',
                    channelId:   createChannelId('123456789'),
                    channelName: 'general',
                    guildId:     'DM',
                    author:      'Charlie',
                    content:     'Third',
                    timestamp:   '2025-01-01T09:00:00.000Z',
                    isRead:      false,
                },
            ];

            mockInboxManager.getChannelMessages = mock(() => messages);

            const spy = spyOn(textGenerator, 'generateTextWithSystemPrompt').mockResolvedValue('Conversation summary.');
            spies.push(spy);

            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const handler = getToolHandler(server, 'getChannelSummary');

            const result: CallToolResult = await handler({ channelId: '123456789' });

            const text = getTextContent(result);
            expect(text).toBeDefined();
            const parsed = parseJSON<ChannelSummaryResponse>(text!);
            // Verify that timeRange.start is the earliest timestamp
            expect(parsed.timeRange.start).toBe('2025-01-01T08:00:00.000Z');
            // Verify that timeRange.end is the latest timestamp
            expect(parsed.timeRange.end).toBe('2025-01-01T10:00:00.000Z');
        });

        test('should return error on exception', async () => {
            mockInboxManager.getChannelMessages = mock(() => {
                throw new Error('Test error');
            });

            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const handler = getToolHandler(server, 'getChannelSummary');

            const result: CallToolResult = await handler({ channelId: '123456789' });

            expect(result.isError).toBe(true);
            const text = getTextContent(result);
            expect(text).toContain('Error: Test error');
        });
    });

    describe('fetchMessages tool', () => {
        test('should return empty array when no messages found', async () => {
            mockInboxManager.getMessage = mock(() => undefined);

            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const handler = getToolHandler(server, 'fetchMessages');

            const result: CallToolResult = await handler({
                channelId:  '123456789',
                messageIds: ['111', '222'],
            });

            expect(result.content).toBeDefined();
            const text = getTextContent(result);
            expect(text).toBeDefined();
            const parsed = parseJSON<{ messages: UnreadMessage[] }>(text!);
            // Deep-equal on the whole payload (not just .messages) so an extra top-level
            // field such as a stray `count` would fail this assertion.
            expect(parsed).toEqual({ messages: [] });
        });

        test('should fetch messages by IDs', async () => {
            const message1: UnreadMessage = {
                id:          '111',
                channelId:   createChannelId('123456789'),
                channelName: 'general',
                guildId:     'DM',
                author:      'Alice',
                content:     'Hello',
                timestamp:   '2025-01-24T10:00:00.000Z',
                isRead:      false,
            };

            const message2: UnreadMessage = {
                id:          '222',
                channelId:   createChannelId('123456789'),
                channelName: 'general',
                guildId:     'DM',
                author:      'Bob',
                content:     'Hi',
                timestamp:   '2025-01-24T10:05:00.000Z',
                isRead:      false,
            };

            mockInboxManager.getMessage = mock((_channelId, messageId): UnreadMessage | undefined => {
                if(messageId === '111') {
                    return message1;
                }
                if(messageId === '222') {
                    return message2;
                }
                return undefined;
            });

            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const handler = getToolHandler(server, 'fetchMessages');

            const result: CallToolResult = await handler({
                channelId:  '123456789',
                messageIds: ['111', '222'],
            });

            const text = getTextContent(result);
            expect(text).toBeDefined();
            const parsed = parseJSON<{ messages: UnreadMessage[] }>(text!);
            expect(parsed.messages).toHaveLength(2);
            expect(parsed.messages[0]?.id).toBe('111');
            expect(parsed.messages[0]?.author).toBe('Alice');
            expect(parsed.messages[0]?.content).toBe('Hello');
            expect(parsed.messages[1]?.id).toBe('222');
            expect(parsed.messages[1]?.author).toBe('Bob');
            expect(mockInboxManager.getMessage).toHaveBeenCalledTimes(2);
            expect(mockLogger.info).toHaveBeenCalledWith({
                channelId:      createChannelId('123456789'),
                requestedCount: 2,
                fetchedCount:   2,
                msg:            'Messages fetched',
            });
        });

        test('should preserve an empty message timestamp rather than substituting a fallback', async () => {
            const message: UnreadMessage = {
                id:          '111',
                channelId:   createChannelId('123456789'),
                channelName: 'general',
                guildId:     'DM',
                author:      'Alice',
                content:     'Hello',
                timestamp:   '',
                isRead:      false,
            };

            mockInboxManager.getMessage = mock(() => message);

            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const handler = getToolHandler(server, 'fetchMessages');

            const result: CallToolResult = await handler({
                channelId:  '123456789',
                messageIds: ['111'],
            });

            const text = getTextContent(result);
            expect(text).toBeDefined();
            const parsed = parseJSON<{ messages: UnreadMessage[] }>(text!);
            expect(parsed.messages[0]?.timestamp).toBe('');
        });

        test('should resolve channel names through the channel registry rather than using the raw argument', async () => {
            mockChannelRegistry.resolveChannelId = mock((nameOrId: string) => createChannelId(nameOrId === '#general' ? '123456789' : nameOrId));
            mockInboxManager.getMessage = mock(() => undefined);

            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const handler = getToolHandler(server, 'fetchMessages');

            await handler({
                channelId:  '#general',
                messageIds: ['111'],
            });

            expect(mockInboxManager.getMessage).toHaveBeenCalledWith(createChannelId('123456789'), '111');
        });

        test('should reject a channel id that resolves to an empty string', async () => {
            mockChannelRegistry.resolveChannelId = mock(() => createChannelId(''));

            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const handler = getToolHandler(server, 'fetchMessages');

            const result: CallToolResult = await handler({
                channelId:  '#unknown',
                messageIds: ['111'],
            });

            expect(result.isError).toBe(true);
            expect(mockInboxManager.getMessage).not.toHaveBeenCalled();
        });

        test('should skip non-existent messages', async () => {
            const message1: UnreadMessage = {
                id:          '111',
                channelId:   createChannelId('123456789'),
                channelName: 'general',
                guildId:     'DM',
                author:      'Alice',
                content:     'Hello',
                timestamp:   '2025-01-24T10:00:00.000Z',
                isRead:      false,
            };

            mockInboxManager.getMessage = mock((_channelId, messageId): UnreadMessage | undefined => {
                if(messageId === '111') {
                    return message1;
                }
                return undefined;
            });

            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const handler = getToolHandler(server, 'fetchMessages');

            const result: CallToolResult = await handler({
                channelId:  '123456789',
                messageIds: ['111', '999'],
            });

            const text = getTextContent(result);
            expect(text).toBeDefined();
            const parsed = parseJSON<{ messages: UnreadMessage[] }>(text!);
            expect(parsed.messages).toHaveLength(1);
            expect(parsed.messages[0]?.id).toBe('111');
            // requestedCount (2) and fetchedCount (1) must reflect the input and output
            // arrays independently — neither can be substituted for the other.
            expect(mockLogger.info).toHaveBeenCalledWith({
                channelId:      createChannelId('123456789'),
                requestedCount: 2,
                fetchedCount:   1,
                msg:            'Messages fetched',
            });
        });

        test('should return error on exception', async () => {
            mockInboxManager.getMessage = mock(() => {
                throw new Error('Test error');
            });

            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const handler = getToolHandler(server, 'fetchMessages');

            const result: CallToolResult = await handler({
                channelId:  '123456789',
                messageIds: ['111'],
            });

            expect(result.isError).toBe(true);
            const text = getTextContent(result);
            expect(text).toBeDefined();
            expect(text!).toContain('Error: Test error');
        });
    });

    describe('markAsRead tool', () => {
        test('should mark messages as read', async () => {
            mockInboxManager.markAsRead = mock(async () => { /* intentionally empty */ });

            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const handler = getToolHandler(server, 'markAsRead');

            const result: CallToolResult = await handler({
                channelId:  '123456789',
                messageIds: ['111', '222'],
            });

            expect(result.content).toBeDefined();
            const text = getTextContent(result);
            expect(text).toBeDefined();
            const parsed = parseJSON<{ success: boolean, markedCount: number }>(text!);
            expect(parsed.success).toBe(true);
            expect(parsed.markedCount).toBe(2);
            expect(mockInboxManager.markAsRead).toHaveBeenCalledTimes(1);
            expect(mockInboxManager.markAsRead).toHaveBeenCalledWith(
                createChannelId('123456789'),
                ['111', '222']
            );
            expect(mockLogger.info).toHaveBeenCalledWith({
                channelId:   createChannelId('123456789'),
                markedCount: 2,
                msg:         'Messages marked as read',
            });
        });

        test('should handle empty message list', async () => {
            mockInboxManager.markAsRead = mock(async () => { /* intentionally empty */ });

            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const handler = getToolHandler(server, 'markAsRead');

            const result: CallToolResult = await handler({
                channelId:  '123456789',
                messageIds: [],
            });

            const text = getTextContent(result);
            expect(text).toBeDefined();
            const parsed = parseJSON<{ success: boolean, markedCount: number }>(text!);
            expect(parsed.success).toBe(true);
            expect(parsed.markedCount).toBe(0);
        });

        test('should return error on exception', async () => {
            mockInboxManager.markAsRead = mock(async () => {
                throw new Error('Test error');
            });

            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const handler = getToolHandler(server, 'markAsRead');

            const result: CallToolResult = await handler({
                channelId:  '123456789',
                messageIds: ['111'],
            });

            expect(result.isError).toBe(true);
            const text = getTextContent(result);
            expect(text).toBeDefined();
            expect(text!).toContain('Error: Test error');
        });
    });

    describe('markChannelRead tool', () => {
        test('should mark channel as read', async () => {
            mockInboxManager.markChannelRead = mock(async () => { /* intentionally empty */ });

            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const handler = getToolHandler(server, 'markChannelRead');

            const result: CallToolResult = await handler({ channelId: '123456789' });

            expect(result.content).toBeDefined();
            const text = getTextContent(result);
            expect(text).toBeDefined();
            const parsed = parseJSON<{ success: boolean }>(text!);
            expect(parsed.success).toBe(true);
            expect(mockInboxManager.markChannelRead).toHaveBeenCalledTimes(1);
            expect(mockInboxManager.markChannelRead).toHaveBeenCalledWith(
                createChannelId('123456789')
            );
            expect(mockLogger.info).toHaveBeenCalledWith({
                channelId: createChannelId('123456789'),
                msg:       'Channel marked as read',
            });
        });

        test('should return error on exception', async () => {
            mockInboxManager.markChannelRead = mock(async () => {
                throw new Error('Test error');
            });

            const server = createDiscordInboxMCPServer(mockInboxManager, mockChannelRegistry);
            const handler = getToolHandler(server, 'markChannelRead');

            const result: CallToolResult = await handler({ channelId: '123456789' });

            expect(result.isError).toBe(true);
            const text = getTextContent(result);
            expect(text).toBeDefined();
            expect(text!).toContain('Error: Test error');
        });
    });
});
