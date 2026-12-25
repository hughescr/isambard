import { describe, test, expect, beforeEach, afterEach, mock, jest } from 'bun:test';
import { mockLogger } from '../../../../setup';
import type { ChannelRegistryManager } from '@/integrations/discord/channel-registry/manager';
import type { CheckpointManager } from '@/integrations/discord/inbox/checkpoint-manager';
import { InboxManager } from '@/integrations/discord/inbox/inbox-manager';
import type { DiscordChannelCheckpoint } from '@/integrations/discord/inbox/types';
import type { MessageSearchService } from '@/integrations/discord/message-history/search';
import { timestampToSnowflake } from '@/integrations/discord/message-history/snowflake';
import { createChannelId, createGuildId, createUserId } from '@/integrations/discord/types';

describe('InboxManager', () => {
    let mockCheckpointManager: CheckpointManager;
    let mockMessageSearchService: MessageSearchService;
    let mockChannelRegistry: ChannelRegistryManager;
    let manager: InboxManager;

    const channelId = createChannelId('123456789');
    const guildId = createGuildId('987654321');
    const nowIso = '2025-01-25T12:00:00.000Z';

    beforeEach(() => {
        // Use fake timers with a fixed system time for deterministic tests
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2025-01-25T12:00:00.000Z'));

        // Clear logger mocks
        mockLogger.info.mockClear();
        mockLogger.warn.mockClear();
        mockLogger.debug.mockClear();

        mockCheckpointManager = {
            load:                mock(async () => undefined),
            save:                mock(async () => { /* intentionally empty */ }),
            initializeIfMissing: mock(async () => ({
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: nowIso,
                updatedAt:  nowIso,
            })),
            updateLastSeen: mock(async () => ({
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: nowIso,
                updatedAt:  nowIso,
            })),
            recordRead: mock(async () => ({
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: nowIso,
                updatedAt:  nowIso,
            })),
            updateHandled: mock(async () => ({
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: nowIso,
                updatedAt:  nowIso,
                handled:    { messageId: '111222333', at: nowIso },
            })),
            listAll: mock(async () => []),
        } as unknown as CheckpointManager;

        mockMessageSearchService = {
            searchMessages: mock(async () => ({
                messages: [],
                metadata: {
                    coverage:         'complete' as const, fetched:          0, matchedInFetched: 0,
                    timeRange:        {
                        start: new Date().toISOString(),
                        end:   new Date().toISOString(),
                    },
                },
            })),
        } as unknown as MessageSearchService;

        mockChannelRegistry = {
            getUnmutedChannels:        mock(async () => []),  // Empty by default, tests will populate as needed
            processesOrdinaryMessages: mock(async () => true),
        } as unknown as ChannelRegistryManager;

        manager = new InboxManager({
            checkpointManager:    mockCheckpointManager,
            messageSearchService: mockMessageSearchService,
            channelRegistry:      mockChannelRegistry,
        });
    });

    afterEach(() => {
        // Restore real timers after each test
        jest.useRealTimers();
    });

    function makeSearchMessage(id: string, timestamp: string) {
        return {
            id,
            channelId,
            guildId:     null,
            author:      { id: createUserId(`user-${id}`), username: `user-${id}`, displayName: `User ${id}` },
            content:     `message-${id}`,
            timestamp,
            attachments: [],
            embeds:      [],
            reactions:   [],
        };
    }

    const searchedChannel = (id: string) => ({ channelId: createChannelId(id), channelName: `#${id}`, guildId, isMuted: false }) as Awaited<ReturnType<ChannelRegistryManager['getUnmutedChannels']>>[number];

    /** Registers channels that have a checkpoint of now, so that their search succeeds without a request. */
    function makeSearchable(...ids: string[]): void {
        mockChannelRegistry.getUnmutedChannels = mock(async () => ids.map(id => searchedChannel(id)));
        mockCheckpointManager.load = mock(async id => (ids.includes(id) ? { service: 'discord' as const, channelId: id, guildId, lastSeenAt: nowIso, updatedAt: nowIso } : undefined));
    }

    function managerForLoadedMessages(messages: ReturnType<typeof makeSearchMessage>[]) {
        const registry = {
            getUnmutedChannels: mock(async () => [{ channelId, channelName: '#test-channel', guildId, isMuted: false }]),
        } as unknown as ChannelRegistryManager;
        const loadedManager = new InboxManager({
            checkpointManager:    mockCheckpointManager,
            messageSearchService: mockMessageSearchService,
            channelRegistry:      registry,
        });
        mockCheckpointManager.load = mock(async () => ({
            service:    'discord' as const,
            channelId,
            guildId,
            lastSeenAt: new Date(Date.now() - 60_000).toISOString(),
            updatedAt:  nowIso,
        }));
        mockMessageSearchService.searchMessages = mock(async () => ({
            messages,
            metadata: { coverage: 'complete' as const, fetched: messages.length, matchedInFetched: messages.length, timeRange: { start: nowIso, end: nowIso } },
        }));
        return loadedManager;
    }

    describe('updateChannelMetadata', () => {
        test('should update channel metadata cache', () => {
            manager.updateChannelMetadata(channelId, 'general', guildId);

            // Verify metadata is cached by checking getChannelName
            expect(manager.getChannelName(channelId)).toBe('general');
            expect(mockLogger.debug).toHaveBeenCalledWith({
                channelId,
                channelName: 'general',
                guildId,
                msg:         'Channel metadata updated',
            });
        });

        test('should handle DM channel', () => {
            manager.updateChannelMetadata(channelId, 'DM with User', 'DM');

            expect(manager.getChannelName(channelId)).toBe('DM with User');
        });

        test('should allow updating multiple channels', () => {
            const channel1Id = createChannelId('111111111');
            const channel2Id = createChannelId('222222222');

            manager.updateChannelMetadata(channel1Id, 'general', createGuildId('999999999'));
            manager.updateChannelMetadata(channel2Id, 'random', createGuildId('888888888'));

            expect(manager.getChannelName(channel1Id)).toBe('general');
            expect(manager.getChannelName(channel2Id)).toBe('random');
        });

        test('should overwrite existing metadata', () => {
            manager.updateChannelMetadata(channelId, 'old-name', guildId);
            manager.updateChannelMetadata(channelId, 'new-name', guildId);

            expect(manager.getChannelName(channelId)).toBe('new-name');
        });
    });

    describe('loadUnread', () => {
        test('should return zero when no unmuted channels', async () => {
            // Manager has empty channelRegistry from beforeEach
            const total = await manager.loadUnread();

            expect(total).toBe(0);
        });

        test('should warn when checkpoint initialization does not produce a checkpoint', async () => {
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: '#test-channel',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;
            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });
            mockCheckpointManager.load = mock(async () => undefined);
            mockCheckpointManager.initializeIfMissing = mock(async () => undefined as never);

            const total = await managerWithChannel.loadUnread();

            expect(total).toBe(0);
            expect(mockLogger.warn).toHaveBeenCalledWith(expect.objectContaining({
                channelId,
                msg: 'Checkpoint missing after initialization',
            }));
            expect(mockMessageSearchService.searchMessages).not.toHaveBeenCalled();
        });

        test('should load messages for channels with sufficient gap', async () => {
            // Create mock registry with one unmuted channel
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: '#test-channel',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(), // 10 minutes ago
                updatedAt:  nowIso,
            };

            const mockMessages = [
                {
                    id:          '111',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user1'), username: 'alice', displayName: 'Alice' },
                    content:     'Hello',
                    timestamp:   new Date(Date.now() - 5 * 60 * 1000).toISOString(),
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
            ];

            mockCheckpointManager.load = mock(async () => checkpoint);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: mockMessages,
                metadata: {
                    coverage:         'complete' as const, fetched:          mockMessages.length, matchedInFetched: mockMessages.length,
                    timeRange:        {
                        start: mockMessages[0].timestamp,
                        end:   mockMessages[0].timestamp,
                    },
                },
            }));

            const total = await managerWithChannel.loadUnread();

            expect(total).toBe(1);
            expect(mockMessageSearchService.searchMessages).toHaveBeenCalledTimes(1);
            expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({
                channelId,
                messageCount: 1,
                msg:          'Loaded 1 unread messages for channel',
            }));
            expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({
                totalLoaded: 1,
                msg:         'Inbox loaded: 1 unread messages across 1 channels',
            }));
        });

        test('should limit catch-up age to maxCatchUpAgeDays', async () => {
            // Create mock registry with one unmuted channel
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: '#test-channel',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString(), // 30 days ago
                updatedAt:  nowIso,
            };

            mockCheckpointManager.load = mock(async () => checkpoint);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: [],
                metadata: {
                    coverage:         'complete' as const, fetched:          0, matchedInFetched: 0,
                    timeRange:        {
                        start: new Date().toISOString(),
                        end:   new Date().toISOString(),
                    },
                },
            }));

            await managerWithChannel.loadUnread();

            expect(mockMessageSearchService.searchMessages).toHaveBeenCalledTimes(1);
            const call = (mockMessageSearchService.searchMessages as ReturnType<typeof mock>).mock.calls[0][0] as { startTime: Date, limit: number };

            // Check that startTime is not 30 days ago, but limited to maxCatchUpAgeDays (7 days)
            // With fake timers, this is deterministic
            const startTime = new Date(call.startTime);
            const expectedStart = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
            expect(startTime.getTime()).toBe(expectedStart.getTime());
        });

        test('should respect maxCatchUpMessages limit', async () => {
            // Create mock registry with one unmuted channel
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: '#test-channel',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            mockCheckpointManager.load = mock(async () => checkpoint);

            await managerWithChannel.loadUnread();

            const call = (mockMessageSearchService.searchMessages as ReturnType<typeof mock>).mock.calls[0][0] as { limit: number };
            expect(call.limit).toBe(100); // Default maxCatchUpMessages
        });

        test('should use channel name from registry', async () => {
            // Create mock registry with one unmuted channel
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: 'general',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            const mockMessages = [
                {
                    id:          '111',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user1'), username: 'alice', displayName: 'Alice' },
                    content:     'Hello',
                    timestamp:   nowIso,
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
            ];

            mockCheckpointManager.load = mock(async () => checkpoint);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: mockMessages,
                metadata: {
                    coverage:         'complete' as const, fetched:          mockMessages.length, matchedInFetched: mockMessages.length,
                    timeRange:        {
                        start: mockMessages[0].timestamp,
                        end:   mockMessages[0].timestamp,
                    },
                },
            }));

            await managerWithChannel.loadUnread();

            const messages = managerWithChannel.getChannelMessages(channelId);
            expect(messages[0].channelName).toBe('general');
        });

        test('should use channel name from registry metadata', async () => {
            // Create mock registry with channel metadata
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: '#registered-channel',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            const mockMessages = [
                {
                    id:          '111',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user1'), username: 'alice', displayName: 'Alice' },
                    content:     'Hello',
                    timestamp:   nowIso,
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
            ];

            mockCheckpointManager.load = mock(async () => checkpoint);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: mockMessages,
                metadata: {
                    coverage:         'complete' as const, fetched:          mockMessages.length, matchedInFetched: mockMessages.length,
                    timeRange:        {
                        start: mockMessages[0].timestamp,
                        end:   mockMessages[0].timestamp,
                    },
                },
            }));

            await managerWithChannel.loadUnread();

            const messages = managerWithChannel.getChannelMessages(channelId);
            expect(messages[0].channelName).toBe('#registered-channel');
        });

        test('should continue processing channels despite errors', async () => {
            const channel1Id = createChannelId('111111111');
            const channel2Id = createChannelId('222222222');

            // Create mock registry with two unmuted channels
            const mockRegistryWithChannels = {
                getUnmutedChannels: mock(async () => [
                    { channelId: channel1Id, channelName: '#channel-1', guildId, isMuted: false },
                    { channelId: channel2Id, channelName: '#channel-2', guildId, isMuted: false },
                ]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannels = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannels,
            });

            const checkpoint1: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId:  channel1Id,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            const checkpoint2: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId:  channel2Id,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            const mockMessages = [
                {
                    id:          '333',
                    channelId:   channel2Id,
                    guildId:     null,
                    author:      { id: createUserId('user1'), username: 'bob', displayName: 'Bob' },
                    content:     'Success',
                    timestamp:   nowIso,
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
            ];

            // Mock load to return checkpoints for each channel
            mockCheckpointManager.load = mock(async (id) => {
                if(id === channel1Id) {
                    return checkpoint1;
                }
                if(id === channel2Id) {
                    return checkpoint2;
                }
                return undefined;
            });

            // First call throws error, second succeeds
            let searchCallCount = 0;
            mockMessageSearchService.searchMessages = mock(async () => {
                searchCallCount++;
                if(searchCallCount === 1) {
                    throw new Error('Network error');
                }
                return {
                    messages: mockMessages,
                    metadata: {
                        coverage:         'complete' as const, fetched:          mockMessages.length, matchedInFetched: mockMessages.length,
                        timeRange:        {
                            start: mockMessages[0].timestamp,
                            end:   mockMessages[0].timestamp,
                        },
                    },
                };
            });

            const total = await managerWithChannels.loadUnread();

            expect(total).toBe(1);
            expect(mockMessageSearchService.searchMessages).toHaveBeenCalledTimes(2);
            expect(mockLogger.warn).toHaveBeenCalledWith(expect.objectContaining({
                channelId: channel1Id,
                msg:       expect.stringContaining('Failed to load unread messages for channel'),
            }));
        });

        test.each([
            [14_999, false],
            [15_000, true],
        ])('waits for the search of one channel for at most 15 seconds (after %i ms: over %p), and keeps the mail of the others', async (ms, over) => {
            const slowId = createChannelId('111111111');
            managerForLoadedMessages([makeSearchMessage('100', nowIso)]);
            mockChannelRegistry.getUnmutedChannels = mock(async () => [slowId, channelId].map(id => ({ channelId: id, channelName: '#c', guildId, isMuted: false }))) as unknown as ChannelRegistryManager['getUnmutedChannels'];
            const search = mockMessageSearchService.searchMessages;
            mockMessageSearchService.searchMessages = mock(async options => (options.channelId === slowId ? Promise.withResolvers<never>().promise : search(options)));
            const inbox = new InboxManager({ checkpointManager: mockCheckpointManager, messageSearchService: mockMessageSearchService, channelRegistry: mockChannelRegistry });
            let total: number | undefined;
            const loading = (async () => {
                total = await inbox.loadUnread();
            })();
            await jest.advanceTimersByTimeAsync(ms);
            expect(total).toBe(over ? 1 : undefined);
            // The limit of a finished search is gone.
            expect(jest.getTimerCount()).toBe(over ? 0 : 1);
            await jest.advanceTimersByTimeAsync(1);
            await loading;

            expect(inbox.getChannelMessages(channelId).map(({ id }) => id)).toEqual(['100']);
            expect(mockLogger.warn.mock.calls.map(([entry]) => entry)).toEqual([{
                channelId: slowId,
                error:     expect.objectContaining({ name: 'MessageFetchError' }),
                msg:       'Failed to load unread messages for channel: Failed to fetch messages from channel 111111111: no answer within 15 seconds',
            }]);
        });

        test('should log summary with success and fail counts', async () => {
            const channel1Id = createChannelId('111111111');
            const channel2Id = createChannelId('222222222');

            // Create mock registry with two unmuted channels
            const mockRegistryWithChannels = {
                getUnmutedChannels: mock(async () => [
                    { channelId: channel1Id, channelName: '#channel-1', guildId, isMuted: false },
                    { channelId: channel2Id, channelName: '#channel-2', guildId, isMuted: false },
                ]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannels = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannels,
            });

            const checkpoint1: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId:  channel1Id,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            const checkpoint2: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId:  channel2Id,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            // Mock load to return checkpoints for each channel
            mockCheckpointManager.load = mock(async (id) => {
                if(id === channel1Id) {
                    return checkpoint1;
                }
                if(id === channel2Id) {
                    return checkpoint2;
                }
                return undefined;
            });

            // First call throws error, second succeeds
            let searchCallCount = 0;
            mockMessageSearchService.searchMessages = mock(async () => {
                searchCallCount++;
                if(searchCallCount === 1) {
                    throw new Error('Network error');
                }
                return {
                    messages: [],
                    metadata: {
                        coverage:         'complete' as const, fetched:          0, matchedInFetched: 0,
                        timeRange:        {
                            start: nowIso,
                            end:   nowIso,
                        },
                    },
                };
            });

            const total = await managerWithChannels.loadUnread();

            // Verify that loadUnread completes successfully despite one channel failing
            expect(total).toBe(0); // No messages loaded since both channels had empty results
            expect(mockMessageSearchService.searchMessages).toHaveBeenCalledTimes(2);

            // Verify the summary log message contains correct counts
            // Look for the log call with successCount and failCount
            const infoCalls = (mockLogger.info as ReturnType<typeof mock>).mock.calls as unknown[][];
            const summaryLogCall = infoCalls.find((call: unknown[]) => typeof call[0] === 'object' && call[0] !== null && 'successCount' in (call[0] as Record<string, unknown>) && 'failCount' in (call[0] as Record<string, unknown>));

            expect(summaryLogCall).toBeDefined();
            const summaryArg = summaryLogCall![0] as Record<string, unknown>;
            expect(summaryArg.successCount).toBe(1);
            expect(summaryArg.failCount).toBe(1);
        });

        test('should filter out bot messages when botUserId is set via setBotUserId', async () => {
            const botUserId = createUserId('bot-user-999');

            // Create mock registry with one unmuted channel
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: '#test-channel',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            // Set bot user ID after construction (like the real bot does after clientReady)
            managerWithChannel.setBotUserId(botUserId);
            expect(mockLogger.debug).toHaveBeenCalledWith({
                botUserId,
                msg: 'Bot user ID set for inbox filtering',
            });

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            // Return three messages: one from a user, one from the bot, one from another user
            const mockMessages = [
                {
                    id:          '111',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user1'), username: 'alice', displayName: 'Alice' },
                    content:     'Hello from Alice',
                    timestamp:   nowIso,
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
                {
                    id:          '222',
                    channelId,
                    guildId:     null,
                    author:      { id: botUserId, username: 'bot', displayName: 'Bot' },
                    content:     'Response from bot',
                    timestamp:   nowIso,
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
                {
                    id:          '333',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user2'), username: 'bob', displayName: 'Bob' },
                    content:     'Hello from Bob',
                    timestamp:   nowIso,
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
            ];

            mockCheckpointManager.load = mock(async () => checkpoint);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: mockMessages,
                metadata: {
                    coverage:         'complete' as const, fetched:          mockMessages.length, matchedInFetched: mockMessages.length,
                    timeRange:        {
                        start: mockMessages[0].timestamp,
                        end:   mockMessages[2].timestamp,
                    },
                },
            }));

            const total = await managerWithChannel.loadUnread();

            // Only the 2 non-bot messages should be loaded
            expect(total).toBe(2);

            const messages = managerWithChannel.getChannelMessages(channelId);
            expect(messages).toHaveLength(2);

            // Non-bot messages are present
            expect(messages.find(m => m.id === '111')).toBeDefined();
            expect(messages.find(m => m.id === '333')).toBeDefined();

            // Bot message is filtered out
            expect(messages.find(m => m.id === '222')).toBeUndefined();
        });

        test('should not filter any messages when botUserId is not set', async () => {
            // Create mock registry with one unmuted channel
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: '#test-channel',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            // Manager created without botUserId
            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            const mockMessages = [
                {
                    id:          '111',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user1'), username: 'alice', displayName: 'Alice' },
                    content:     'Hello from Alice',
                    timestamp:   nowIso,
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
                {
                    id:          '222',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('some-bot'), username: 'bot', displayName: 'Bot' },
                    content:     'Could be a bot message',
                    timestamp:   nowIso,
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
            ];

            mockCheckpointManager.load = mock(async () => checkpoint);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: mockMessages,
                metadata: {
                    coverage:         'complete' as const, fetched:          mockMessages.length, matchedInFetched: mockMessages.length,
                    timeRange:        {
                        start: mockMessages[0].timestamp,
                        end:   mockMessages[1].timestamp,
                    },
                },
            }));

            const total = await managerWithChannel.loadUnread();

            // All messages kept when no botUserId is set
            expect(total).toBe(2);
        });

        test('should log starting message with channel count', async () => {
            const channel1Id = createChannelId('111111111');
            const channel2Id = createChannelId('222222222');
            const channel3Id = createChannelId('333333333');

            const mockRegistryWithChannels = {
                getUnmutedChannels: mock(async () => [
                    { channelId: channel1Id, channelName: '#channel-1', guildId, isMuted: false },
                    { channelId: channel2Id, channelName: '#channel-2', guildId, isMuted: false },
                    { channelId: channel3Id, channelName: '#channel-3', guildId, isMuted: false },
                ]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannels = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannels,
            });

            await managerWithChannels.loadUnread();

            const infoCalls = (mockLogger.info as ReturnType<typeof mock>).mock.calls as unknown[][];
            const startLogCall = infoCalls.find((call: unknown[]) => {
                const arg = call[0];
                if(typeof arg !== 'object' || arg === null) {
                    return false;
                }
                const rec = arg as Record<string, unknown>;
                return 'channelCount' in rec && rec.msg === 'Loading unread messages...';
            });

            expect(startLogCall).toBeDefined();
            const startArg = startLogCall![0] as Record<string, unknown>;
            expect(startArg.channelCount).toBe(3);
        });

        test('should log per-channel debug progress', async () => {
            const channel1Id = createChannelId('111111111');
            const channel2Id = createChannelId('222222222');

            const mockRegistryWithChannels = {
                getUnmutedChannels: mock(async () => [
                    { channelId: channel1Id, channelName: '#channel-1', guildId, isMuted: false },
                    { channelId: channel2Id, channelName: '#channel-2', guildId, isMuted: false },
                ]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannels = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannels,
            });

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId:  channel1Id,
                guildId,
                lastSeenAt: new Date(Date.now() - 5000).toISOString(), // gap too small — skipped
                updatedAt:  nowIso,
            };
            mockCheckpointManager.load = mock(async () => checkpoint);

            await managerWithChannels.loadUnread();

            const debugCalls = (mockLogger.debug as ReturnType<typeof mock>).mock.calls as unknown[][];
            const perChannelCalls = debugCalls.filter((call: unknown[]) => {
                const arg = call[0];
                if(typeof arg !== 'object' || arg === null) {
                    return false;
                }
                const rec = arg as Record<string, unknown>;
                return 'index' in rec && 'total' in rec && rec.msg === 'Loading channel...';
            });

            expect(perChannelCalls).toHaveLength(2);
            const first = perChannelCalls[0][0] as Record<string, unknown>;
            expect(first.index).toBe(1);
            expect(first.total).toBe(2);
            expect(first.channelName).toBe('#channel-1');
        });

        test('should log completion summary with elapsed time', async () => {
            const channel1Id = createChannelId('111111111');

            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [
                    { channelId: channel1Id, channelName: '#channel-1', guildId, isMuted: false },
                ]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            // Give it a checkpoint with a sufficient gap so the channel fully processes (hits successCount++)
            mockCheckpointManager.load = mock(async () => ({
                service:    'discord' as const,
                channelId:  channel1Id,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(), // 10 minutes ago
                updatedAt:  nowIso,
            }));

            await managerWithChannel.loadUnread();

            const infoCalls = (mockLogger.info as ReturnType<typeof mock>).mock.calls as unknown[][];
            const summaryCall = infoCalls.find((call: unknown[]) => {
                const arg = call[0];
                if(typeof arg !== 'object' || arg === null) {
                    return false;
                }
                const rec = arg as Record<string, unknown>;
                return 'elapsedMs' in rec && 'successCount' in rec && 'failCount' in rec;
            });

            expect(summaryCall).toBeDefined();
            const summaryArg = summaryCall![0] as Record<string, unknown>;
            expect(typeof summaryArg.elapsedMs).toBe('number');
            expect(summaryArg.successCount).toBe(1);
            expect(summaryArg.failCount).toBe(0);
        });

        test('should handle empty message results', async () => {
            // Create mock registry with one unmuted channel
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: '#test-channel',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            mockCheckpointManager.load = mock(async () => checkpoint);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: [],
                metadata: {
                    coverage:         'complete' as const, fetched:          0, matchedInFetched: 0,
                    timeRange:        {
                        start: new Date().toISOString(),
                        end:   new Date().toISOString(),
                    },
                },
            }));

            const total = await managerWithChannel.loadUnread();

            expect(total).toBe(0);
        });
    });

    describe('getUnreadOverview', () => {
        test('should return empty overview when no unread messages', () => {
            const overview = manager.getUnreadOverview();

            expect(overview.totalUnread).toBe(0);
            expect(overview.channels).toEqual([]);
        });

        test('should return correct overview with unread messages', async () => {
            // Create mock registry with one unmuted channel
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: 'general',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            // Update metadata cache with channel name for getUnreadOverview
            managerWithChannel.updateChannelMetadata(channelId, 'general', guildId);

            // Load some messages
            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            const mockMessages = [
                {
                    id:          '111',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user1'), username: 'alice', displayName: 'Alice' },
                    content:     'Hello',
                    timestamp:   nowIso,
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
            ];

            mockCheckpointManager.load = mock(async () => checkpoint);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: mockMessages,
                metadata: {
                    coverage:         'complete' as const, fetched:          mockMessages.length, matchedInFetched: mockMessages.length,
                    timeRange:        {
                        start: mockMessages[0].timestamp,
                        end:   mockMessages[0].timestamp,
                    },
                },
            }));

            await managerWithChannel.loadUnread();

            const overview = managerWithChannel.getUnreadOverview();

            expect(overview.totalUnread).toBe(1);
            expect(overview.channels).toHaveLength(1);
            expect(overview.channels[0].channelId).toBe(channelId);
            expect(overview.channels[0].channelName).toBe('general');
            expect(overview.channels[0].messageCount).toBe(1);
        });

        test('should exclude channels with all messages marked as read', async () => {
            // Create mock registry with one unmuted channel
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: '#test-channel',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            const mockMessages = [
                {
                    id:          '111',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user1'), username: 'alice', displayName: 'Alice' },
                    content:     'Hello',
                    timestamp:   nowIso,
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
            ];

            mockCheckpointManager.load = mock(async () => checkpoint);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: mockMessages,
                metadata: {
                    coverage:         'complete' as const, fetched:          mockMessages.length, matchedInFetched: mockMessages.length,
                    timeRange:        {
                        start: mockMessages[0].timestamp,
                        end:   mockMessages[0].timestamp,
                    },
                },
            }));

            await managerWithChannel.loadUnread();
            await managerWithChannel.markChannelRead(channelId);

            const overview = managerWithChannel.getUnreadOverview();

            expect(overview.totalUnread).toBe(0);
            expect(overview.channels).toEqual([]);
        });
    });

    describe('getChannelMessages', () => {
        test('should return empty array for unknown channel', () => {
            const messages = manager.getChannelMessages(channelId);

            expect(messages).toEqual([]);
        });

        test('should return unread messages only', async () => {
            // Create mock registry with one unmuted channel
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: '#test-channel',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            const mockMessages = [
                {
                    id:          '111',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user1'), username: 'alice', displayName: 'Alice' },
                    content:     'First',
                    timestamp:   nowIso,
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
                {
                    id:          '222',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user2'), username: 'bob', displayName: 'Bob' },
                    content:     'Second',
                    timestamp:   nowIso,
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
            ];

            mockCheckpointManager.load = mock(async () => checkpoint);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: mockMessages,
                metadata: {
                    coverage:         'complete' as const, fetched:          mockMessages.length, matchedInFetched: mockMessages.length,
                    timeRange:        {
                        start: mockMessages[0].timestamp,
                        end:   mockMessages[1].timestamp,
                    },
                },
            }));

            await managerWithChannel.loadUnread();
            await managerWithChannel.markAsRead(channelId, ['111']);

            const messages = managerWithChannel.getChannelMessages(channelId);

            expect(messages).toHaveLength(1);
            expect(messages[0].id).toBe('222');
        });
    });

    describe('getMessage', () => {
        test('should return undefined for unknown channel', () => {
            const message = manager.getMessage(channelId, '111');

            expect(message).toBeUndefined();
        });

        test('should return undefined for unknown message', async () => {
            // Create mock registry with one unmuted channel
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: '#test-channel',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            mockCheckpointManager.load = mock(async () => checkpoint);
            await managerWithChannel.loadUnread();

            const message = managerWithChannel.getMessage(channelId, '999');

            expect(message).toBeUndefined();
        });

        test('should return message by ID', async () => {
            // Create mock registry with one unmuted channel
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: '#test-channel',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            const mockMessages = [
                {
                    id:          '111',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user1'), username: 'alice', displayName: 'Alice' },
                    content:     'Hello',
                    timestamp:   nowIso,
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
            ];

            mockCheckpointManager.load = mock(async () => checkpoint);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: mockMessages,
                metadata: {
                    coverage:         'complete' as const, fetched:          mockMessages.length, matchedInFetched: mockMessages.length,
                    timeRange:        {
                        start: mockMessages[0].timestamp,
                        end:   mockMessages[0].timestamp,
                    },
                },
            }));

            await managerWithChannel.loadUnread();

            const message = managerWithChannel.getMessage(channelId, '111');

            expect(message).toBeDefined();
            expect(message?.id).toBe('111');
            expect(message?.author).toBe('Alice');
        });
    });

    describe('markAsRead', () => {
        test('should do nothing for unknown channel', async () => {
            await manager.markAsRead(channelId, ['111']);

            expect(mockCheckpointManager.recordRead).not.toHaveBeenCalled();
        });

        test('should mark messages as read and update checkpoint', async () => {
            // Create mock registry with one unmuted channel
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: '#test-channel',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            // Update metadata
            managerWithChannel.updateChannelMetadata(channelId, 'general', guildId);

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            const mockMessages = [
                {
                    id:          '111',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user1'), username: 'alice', displayName: 'Alice' },
                    content:     'Hello',
                    timestamp:   '2025-01-24T10:00:00.000Z',
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
            ];

            mockCheckpointManager.load = mock(async () => checkpoint);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: mockMessages,
                metadata: {
                    coverage:         'complete' as const, fetched:          mockMessages.length, matchedInFetched: mockMessages.length,
                    timeRange:        {
                        start: mockMessages[0].timestamp,
                        end:   mockMessages[0].timestamp,
                    },
                },
            }));

            await managerWithChannel.loadUnread();

            await managerWithChannel.markAsRead(channelId, ['111']);

            expect(mockCheckpointManager.recordRead).toHaveBeenCalledWith(
                channelId,
                guildId,
                '111',
                '2025-01-24T10:00:00.000Z'
            );

            const messages = managerWithChannel.getChannelMessages(channelId);
            expect(messages).toHaveLength(0);
            expect(mockLogger.debug).toHaveBeenCalledWith(expect.objectContaining({
                channelId,
                messageCount: 1,
                msg:          'Marked 1 messages as read',
            }));
        });

        test('should update checkpoint to latest marked message', async () => {
            // Create mock registry with one unmuted channel
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: '#test-channel',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            // Update metadata
            managerWithChannel.updateChannelMetadata(channelId, 'general', guildId);

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            const mockMessages = [
                {
                    id:          '111',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user1'), username: 'alice', displayName: 'Alice' },
                    content:     'First',
                    timestamp:   '2025-01-24T10:00:00.000Z',
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
                {
                    id:          '222',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user2'), username: 'bob', displayName: 'Bob' },
                    content:     'Second',
                    timestamp:   '2025-01-24T10:05:00.000Z',
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
            ];

            mockCheckpointManager.load = mock(async () => checkpoint);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: mockMessages,
                metadata: {
                    coverage:         'complete' as const, fetched:          mockMessages.length, matchedInFetched: mockMessages.length,
                    timeRange:        {
                        start: mockMessages[0].timestamp,
                        end:   mockMessages[1].timestamp,
                    },
                },
            }));

            await managerWithChannel.loadUnread();

            await managerWithChannel.markAsRead(channelId, ['111', '222']);

            expect(mockCheckpointManager.recordRead).toHaveBeenCalledWith(
                channelId,
                guildId,
                '222',
                '2025-01-24T10:05:00.000Z'
            );
        });

        test('should update checkpoint to highest-timestamp message when messages arrive in reverse chronological order', async () => {
            // This test kills the ConditionalExpression → true mutant on the latestTimestamp comparison.
            // With mutant → true, the LAST iterated message wins (second in array, earlier timestamp).
            // Messages here are in REVERSE order: newer first (222), older second (111).
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: '#test-channel',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            managerWithChannel.updateChannelMetadata(channelId, 'general', guildId);

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            // Messages in REVERSE chronological order: newer first
            const mockMessages = [
                {
                    id:          '222',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user2'), username: 'bob', displayName: 'Bob' },
                    content:     'Second (newer)',
                    timestamp:   '2025-01-24T10:05:00.000Z',
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
                {
                    id:          '111',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user1'), username: 'alice', displayName: 'Alice' },
                    content:     'First (older)',
                    timestamp:   '2025-01-24T10:00:00.000Z',
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
            ];

            mockCheckpointManager.load = mock(async () => checkpoint);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: mockMessages,
                metadata: {
                    coverage:         'complete' as const, fetched:          mockMessages.length, matchedInFetched: mockMessages.length,
                    timeRange:        {
                        start: mockMessages[1].timestamp,
                        end:   mockMessages[0].timestamp,
                    },
                },
            }));

            await managerWithChannel.loadUnread();

            // Mark both messages as read
            await managerWithChannel.markAsRead(channelId, ['111', '222']);

            // Should use the HIGHEST timestamp (222 at 10:05), not the last iterated (111 at 10:00)
            expect(mockCheckpointManager.recordRead).toHaveBeenCalledWith(
                channelId,
                guildId,
                '222',
                '2025-01-24T10:05:00.000Z'
            );
        });

        test('should handle marking non-existent messages', async () => {
            const managerWithChannel = managerForLoadedMessages([makeSearchMessage('111', nowIso)]);
            await managerWithChannel.loadUnread();

            await managerWithChannel.markAsRead(channelId, ['999']);

            expect(mockCheckpointManager.recordRead).not.toHaveBeenCalled();
            expect(managerWithChannel.totalUnread).toBe(1);
        });
    });

    describe('markChannelRead', () => {
        test('should do nothing for unknown channel', async () => {
            await manager.markChannelRead(channelId);

            expect(mockCheckpointManager.recordRead).not.toHaveBeenCalled();
        });

        test('should do nothing for channel with no messages', async () => {
            // Create mock registry with one unmuted channel
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: '#test-channel',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            mockCheckpointManager.load = mock(async () => checkpoint);
            await managerWithChannel.loadUnread();

            await managerWithChannel.markChannelRead(channelId);

            expect(mockCheckpointManager.recordRead).not.toHaveBeenCalled();
        });

        test('should mark all messages as read', async () => {
            // Create mock registry with one unmuted channel
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: '#test-channel',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            // Update metadata
            managerWithChannel.updateChannelMetadata(channelId, 'general', guildId);

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            const mockMessages = [
                {
                    id:          '111',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user1'), username: 'alice', displayName: 'Alice' },
                    content:     'First',
                    timestamp:   '2025-01-24T10:00:00.000Z',
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
                {
                    id:          '222',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user2'), username: 'bob', displayName: 'Bob' },
                    content:     'Second',
                    timestamp:   '2025-01-24T10:05:00.000Z',
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
            ];

            mockCheckpointManager.load = mock(async () => checkpoint);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: mockMessages,
                metadata: {
                    coverage:         'complete' as const, fetched:          mockMessages.length, matchedInFetched: mockMessages.length,
                    timeRange:        {
                        start: mockMessages[0].timestamp,
                        end:   mockMessages[1].timestamp,
                    },
                },
            }));

            await managerWithChannel.loadUnread();

            await managerWithChannel.markChannelRead(channelId);

            expect(mockCheckpointManager.recordRead).toHaveBeenCalledWith(
                channelId,
                guildId,
                '222',
                '2025-01-24T10:05:00.000Z'
            );

            const messages = managerWithChannel.getChannelMessages(channelId);
            expect(messages).toHaveLength(0);
            expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({
                channelId,
                messageCount: 2,
                msg:          'Channel marked as read',
            }));
        });

        test('should use highest-timestamp message as checkpoint when messages arrive in reverse chronological order', async () => {
            // This test kills the ConditionalExpression → true mutant on the latestMessage comparison.
            // With mutant → true, the LAST iterated message wins (second in array, earlier timestamp).
            // Messages here are in REVERSE order: newer first (222), older second (111).
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: '#test-channel',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            managerWithChannel.updateChannelMetadata(channelId, 'general', guildId);

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            // Messages in REVERSE chronological order: newer first
            const mockMessages = [
                {
                    id:          '222',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user2'), username: 'bob', displayName: 'Bob' },
                    content:     'Second (newer)',
                    timestamp:   '2025-01-24T10:05:00.000Z',
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
                {
                    id:          '111',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user1'), username: 'alice', displayName: 'Alice' },
                    content:     'First (older)',
                    timestamp:   '2025-01-24T10:00:00.000Z',
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
            ];

            mockCheckpointManager.load = mock(async () => checkpoint);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: mockMessages,
                metadata: {
                    coverage:         'complete' as const, fetched:          mockMessages.length, matchedInFetched: mockMessages.length,
                    timeRange:        {
                        start: mockMessages[1].timestamp,
                        end:   mockMessages[0].timestamp,
                    },
                },
            }));

            await managerWithChannel.loadUnread();
            await managerWithChannel.markChannelRead(channelId);

            // Should use the HIGHEST timestamp (222 at 10:05), not the last iterated (111 at 10:00)
            expect(mockCheckpointManager.recordRead).toHaveBeenCalledWith(
                channelId,
                guildId,
                '222',
                '2025-01-24T10:05:00.000Z'
            );
        });
    });

    describe('recordActivity', () => {
        const receipt = {
            justBefore:    { messageId: '110', at: '2025-01-25T11:59:59.999Z' },
            unreadPending: true,
            missingSince:  undefined as string | undefined,
            oldestAt:      '2025-01-18T12:00:00.000Z',
        };

        test('should update checkpoint, with the place just before the message', async () => {
            await manager.recordActivity(channelId, guildId, '111', nowIso);

            expect(mockCheckpointManager.updateLastSeen).toHaveBeenCalledWith(
                channelId,
                guildId,
                nowIso,
                '111',
                receipt
            );
            expect(mockLogger.debug).toHaveBeenCalledWith(expect.objectContaining({
                channelId,
                messageId: '111',
                msg:       'Channel activity recorded',
            }));
        });

        test('should handle DM guild ID', async () => {
            await manager.recordActivity(channelId, 'DM', '111', nowIso);

            expect(mockCheckpointManager.updateLastSeen).toHaveBeenCalledWith(
                channelId,
                'DM',
                nowIso,
                '111',
                receipt
            );
        });

        test('says that Izzy knows of the unread mail once it is reported, also when the note of that fails', async () => {
            const failure = new Error('database is locked');
            mockCheckpointManager.listAll = mock(async () => {
                throw failure;
            });
            makeSearchable(channelId);
            await manager.loadUnread();
            await expect(manager.recordUnreadReported([])).rejects.toBe(failure);

            await manager.recordActivity(channelId, guildId, '111', nowIso);

            expect(mockCheckpointManager.updateLastSeen).toHaveBeenCalledWith(channelId, guildId, nowIso, '111', { ...receipt, unreadPending: false });
        });

        test('says whether and since when messages can be missing: since the first loss after which a new connection came', async () => {
            const receipts = async (messageId: string): Promise<unknown> => {
                await manager.recordActivity(channelId, guildId, messageId, nowIso);
                const { unreadPending, missingSince } = (mockCheckpointManager.updateLastSeen as ReturnType<typeof mock>).mock.calls.at(-1)![4] as typeof receipt;
                return [unreadPending, missingSince];
            };
            const loseAt = (time: string): void => {
                jest.setSystemTime(new Date(time));
                manager.noteConnectionLost();
            };
            const [resumed, first, second, third] = ['2025-01-25T12:00:30.000Z', '2025-01-25T12:01:00.000Z', '2025-01-25T12:02:00.000Z', '2025-01-25T12:03:00.000Z'];
            await receipts('110');
            expect(await receipts('111')).toEqual([false, undefined]);
            loseAt(resumed);
            await manager.noteConnectionResumed();
            expect(await receipts('112')).toEqual([true, undefined]);

            loseAt(first);
            expect(await receipts('113')).toEqual([true, first]);
            expect(await receipts('114')).toEqual([false, first]);
            loseAt(second);
            expect(await receipts('115')).toEqual([true, first]);
            manager.noteConnectionReplaced();
            expect(await receipts('116')).toEqual([false, first]);
            loseAt(second);
            manager.noteConnectionReplaced();
            expect(await receipts('117')).toEqual([true, first]);

            makeSearchable(channelId);
            manager.noteConnectionReplaced();
            await manager.loadUnread();
            await manager.recordUnreadReported([]);
            expect(await receipts('118')).toEqual([false, first]);
            loseAt(third);
            expect(await receipts('119')).toEqual([true, first]);
            loseAt(third);
            await manager.noteConnectionResumed();
            expect(await receipts('120')).toEqual([false, first]);
        });
    });

    describe('forgetSeen', () => {
        const failedAt = Date.parse(nowIso);
        const justBefore = '2025-01-25T11:59:59.999Z';
        const messageAt = (ms: number): string => timestampToSnowflake(new Date(ms));
        const loseAt = (ms: number): void => {
            jest.setSystemTime(new Date(ms));
            manager.noteConnectionLost();
        };
        const earlier = failedAt - 60_000;

        test.each([
            ['the message, without a loss', () => undefined, justBefore],
            ['the message, when the connection was lost later', () => loseAt(failedAt + 1000), justBefore],
            ['the loss, when the connection was lost earlier', () => loseAt(earlier), new Date(earlier).toISOString()],
            ['the first message that failed', () => manager.forgetSeen(channelId, guildId, messageAt(earlier)), new Date(earlier - 1).toISOString()],
        ])('begins a channel without a checkpoint just before %s', async (_place, before, expected) => {
            await before();
            await manager.forgetSeen(channelId, guildId, messageAt(failedAt));

            expect((mockCheckpointManager.initializeIfMissing as ReturnType<typeof mock>).mock.calls.at(-1)).toEqual([channelId, guildId, expected]);
        });

        test('logs that this could not be saved, and the next receipt of the channel, but of no other one, still tells it', async () => {
            const failure = new Error('database is locked');
            mockCheckpointManager.initializeIfMissing = mock(async () => {
                throw failure;
            });
            const messageId = messageAt(failedAt);
            await manager.forgetSeen(channelId, guildId, messageId);
            expect(mockLogger.warn.mock.calls).toEqual([
                [{ err: failure, channelId, messageId, msg: 'Cannot save where the search for a message that failed must begin: only this process can still find it' }],
            ]);

            const other = createChannelId('987654321098765432');
            await manager.recordActivity(channelId, guildId, messageAt(failedAt + 1000), nowIso);
            await manager.recordActivity(other, guildId, messageAt(failedAt + 1000), nowIso);
            const receipts = (mockCheckpointManager.updateLastSeen as ReturnType<typeof mock>).mock.calls;
            expect(receipts.map(call => [call[0], (call[4] as { missingSince?: string }).missingSince])).toEqual([[channelId, justBefore], [other, undefined]]);
        });
    });

    describe('recordUnreadReported', () => {
        const unrecovered = [{ kind: 'unread', after: { at: nowIso }, through: { at: nowIso } }];
        const failure = new Error('database is locked');

        test('takes the unread mail out of every checkpoint of a searched channel that holds some, and rejects when that fails', async () => {
            const recordUnreadReported = mock(async (id: string) => {
                if(id === '2') {
                    throw failure;
                }
            });
            Object.assign(mockCheckpointManager, {
                listAll: mock(async () => [{ channelId: '1' }, ...['2', '3', '4', '5'].map(id => ({ channelId: id, unrecovered }))]),
                recordUnreadReported,
            });
            await manager.recordUnreadReported([]);
            // Nothing was searched yet, so Izzy cannot know of it.
            expect(recordUnreadReported).not.toHaveBeenCalled();
            // Channel 4 is not in the registry, and channel 5 has no checkpoint to begin at.
            makeSearchable('1', '2', '3');
            mockChannelRegistry.getUnmutedChannels = mock(async () => ['1', '2', '3', '5'].map(id => searchedChannel(id)));
            await manager.loadUnread();

            await expect(manager.recordUnreadReported([])).rejects.toBe(failure);
            expect(recordUnreadReported.mock.calls).toEqual([['2'], ['3']]);
        });
    });

    describe('unread mail that Izzy read', () => {
        test.each([
            ['markAsRead', (inbox: InboxManager) => inbox.markAsRead(channelId, ['1'])],
            ['markChannelRead', (inbox: InboxManager) => inbox.markChannelRead(channelId)],
        ])('is not to be processed live after %s; a message that came live before is not such mail, and can still fail', async (_tool, markRead) => {
            const inbox = managerForLoadedMessages([makeSearchMessage('1', nowIso), makeSearchMessage('2', nowIso)]);
            await inbox.loadUnread();
            expect(inbox.listUnread().map(({ id }) => id)).toEqual(['1', '2']);
            expect(inbox.noteSeen(channelId, '2')).toBe(true);
            expect(inbox.listUnread().map(({ id }) => id)).toEqual(['1']);
            await markRead(inbox);

            expect(inbox.noteSeen(channelId, '1')).toBe(false);
            expect(inbox.noteSeen(channelId, '2')).toBe(true);
            expect(inbox.noteSeen(channelId, '3')).toBe(true);
            expect(inbox.listUnread()).toEqual([]);
            await inbox.forgetSeen(channelId, guildId, '2');
            expect(inbox.listUnread().map(({ id }) => id)).toEqual(['2']);
        });

        test('is known once it was told, but not what became unread since', async () => {
            const inbox = managerForLoadedMessages([makeSearchMessage('1', nowIso), makeSearchMessage('2', nowIso)]);
            inbox.noteSeen(channelId, '2');
            await inbox.loadUnread();
            const told = inbox.listUnread();
            await inbox.forgetSeen(channelId, guildId, '2');
            await inbox.recordUnreadReported(told);
            expect(inbox.hasUnreported).toBe(true);

            await inbox.recordUnreadReported(inbox.listUnread());
            expect(inbox.hasUnreported).toBe(false);
        });
    });

    test('recordReplayed records the message in the checkpoint, and rejects when that fails', async () => {
        const failure = new Error('database is locked');
        const recordReplayed = mock(async () => {
            throw failure;
        });
        Object.assign(mockCheckpointManager, { recordReplayed });

        await expect(manager.recordReplayed(channelId, '111', nowIso)).rejects.toBe(failure);
        expect(recordReplayed).toHaveBeenCalledWith(channelId, '111', nowIso);
    });

    describe('totalUnread getter', () => {
        test('should return zero when no messages', () => {
            expect(manager.totalUnread).toBe(0);
        });

        test('should return correct count with unread messages', async () => {
            // Create mock registry with one unmuted channel
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: '#test-channel',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            const mockMessages = [
                {
                    id:          '111',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user1'), username: 'alice', displayName: 'Alice' },
                    content:     'First',
                    timestamp:   nowIso,
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
                {
                    id:          '222',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user2'), username: 'bob', displayName: 'Bob' },
                    content:     'Second',
                    timestamp:   nowIso,
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
            ];

            mockCheckpointManager.load = mock(async () => checkpoint);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: mockMessages,
                metadata: {
                    coverage:         'complete' as const, fetched:          mockMessages.length, matchedInFetched: mockMessages.length,
                    timeRange:        {
                        start: mockMessages[0].timestamp,
                        end:   mockMessages[1].timestamp,
                    },
                },
            }));

            await managerWithChannel.loadUnread();

            expect(managerWithChannel.totalUnread).toBe(2);
        });

        test('should exclude read messages from count', async () => {
            // Create mock registry with one unmuted channel
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: '#test-channel',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            const mockMessages = [
                {
                    id:          '111',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user1'), username: 'alice', displayName: 'Alice' },
                    content:     'First',
                    timestamp:   nowIso,
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
                {
                    id:          '222',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user2'), username: 'bob', displayName: 'Bob' },
                    content:     'Second',
                    timestamp:   nowIso,
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
            ];

            mockCheckpointManager.load = mock(async () => checkpoint);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: mockMessages,
                metadata: {
                    coverage:         'complete' as const, fetched:          mockMessages.length, matchedInFetched: mockMessages.length,
                    timeRange:        {
                        start: mockMessages[0].timestamp,
                        end:   mockMessages[1].timestamp,
                    },
                },
            }));

            await managerWithChannel.loadUnread();
            await managerWithChannel.markAsRead(channelId, ['111']);

            expect(managerWithChannel.totalUnread).toBe(1);
        });
    });

    describe('hasUnread getter', () => {
        test('should return false when no messages', () => {
            expect(manager.hasUnread).toBe(false);
        });

        test('should return true with unread messages', async () => {
            // Create mock registry with one unmuted channel
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: '#test-channel',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            const mockMessages = [
                {
                    id:          '111',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user1'), username: 'alice', displayName: 'Alice' },
                    content:     'Hello',
                    timestamp:   nowIso,
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
            ];

            mockCheckpointManager.load = mock(async () => checkpoint);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: mockMessages,
                metadata: {
                    coverage:         'complete' as const, fetched:          mockMessages.length, matchedInFetched: mockMessages.length,
                    timeRange:        {
                        start: mockMessages[0].timestamp,
                        end:   mockMessages[0].timestamp,
                    },
                },
            }));

            await managerWithChannel.loadUnread();

            expect(managerWithChannel.hasUnread).toBe(true);
        });

        test('should return false after marking all as read', async () => {
            // Create mock registry with one unmuted channel
            const mockRegistryWithChannel = {
                getUnmutedChannels: mock(async () => [{
                    channelId,
                    channelName: '#test-channel',
                    guildId,
                    isMuted:     false,
                }]),
            } as unknown as ChannelRegistryManager;

            const managerWithChannel = new InboxManager({
                checkpointManager:    mockCheckpointManager,
                messageSearchService: mockMessageSearchService,
                channelRegistry:      mockRegistryWithChannel,
            });

            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
                updatedAt:  nowIso,
            };

            const mockMessages = [
                {
                    id:          '111',
                    channelId,
                    guildId:     null,
                    author:      { id: createUserId('user1'), username: 'alice', displayName: 'Alice' },
                    content:     'Hello',
                    timestamp:   nowIso,
                    attachments: [],
                    embeds:      [],
                    reactions:   [],
                },
            ];

            mockCheckpointManager.load = mock(async () => checkpoint);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: mockMessages,
                metadata: {
                    coverage:         'complete' as const, fetched:          mockMessages.length, matchedInFetched: mockMessages.length,
                    timeRange:        {
                        start: mockMessages[0].timestamp,
                        end:   mockMessages[0].timestamp,
                    },
                },
            }));

            await managerWithChannel.loadUnread();
            await managerWithChannel.markChannelRead(channelId);

            expect(managerWithChannel.hasUnread).toBe(false);
        });
    });

    describe('recordHandled', () => {
        test('should delegate to checkpointManager.updateHandled', async () => {
            await manager.recordHandled(channelId, '555666777', '2025-01-25T13:00:00.000Z');

            expect(mockCheckpointManager.updateHandled).toHaveBeenCalledTimes(1);
            expect(mockCheckpointManager.updateHandled).toHaveBeenCalledWith(channelId, '555666777', '2025-01-25T13:00:00.000Z');
            expect(mockLogger.debug).toHaveBeenCalledWith(expect.objectContaining({
                channelId,
                messageId: '555666777',
                msg:       'Channel handled watermark recorded',
            }));
        });
    });

    describe('fetch coverage warnings', () => {
        test('warns on incomplete loadUnread coverage and remains silent for complete coverage', async () => {
            const loadedManager = managerForLoadedMessages([]);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: [],
                metadata: { coverage: 'limitReached' as const, fetched: 100, matchedInFetched: 100, timeRange: { start: nowIso, end: nowIso } },
            }));

            await loadedManager.loadUnread();

            expect(mockLogger.warn).toHaveBeenCalledWith(
                { channelId, coverage: 'limitReached', fetched: 100, matchedInFetched: 100 },
                'Discord inbox catch-up reached message fetch limit'
            );
        });

        test('does not warn when loadUnread coverage is complete', async () => {
            const loadedManager = managerForLoadedMessages([]);

            await loadedManager.loadUnread();

            expect(mockLogger.warn).not.toHaveBeenCalled();
        });
    });

    describe('replayUnhandled', () => {
        const otherChannelId = createChannelId('222222222');

        function makeCheckpoint(overrides: Partial<DiscordChannelCheckpoint>): DiscordChannelCheckpoint {
            return {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: nowIso,
                updatedAt:  nowIso,
                ...overrides,
            };
        }

        test('should query from handled.at to 1 ms after lastSeenAt, because the search excludes its end', async () => {
            const checkpoint = makeCheckpoint({
                lastSeenAt: '2025-01-25T13:00:00.000Z',
                handled:    { messageId: '100', at: '2025-01-25T12:00:00.000Z' },
            });
            mockCheckpointManager.listAll = mock(async () => [checkpoint]);

            await manager.replayUnhandled();

            expect(mockMessageSearchService.searchMessages).toHaveBeenCalledTimes(1);
            const call = (mockMessageSearchService.searchMessages as ReturnType<typeof mock>).mock.calls[0][0] as { channelId: string, startTime: Date, endTime: Date, limit: number };
            expect(call.channelId).toBe(channelId);
            expect(call.startTime.toISOString()).toBe('2025-01-25T12:00:00.000Z');
            expect(call.endTime.toISOString()).toBe('2025-01-25T13:00:00.001Z');
            expect(call.limit).toBe(100);
        });

        test('warns when replay coverage reaches the fetch limit', async () => {
            const checkpoint = makeCheckpoint({
                lastSeenAt: '2025-01-25T13:00:00.000Z',
                handled:    { messageId: '100', at: '2025-01-25T12:00:00.000Z' },
            });
            mockCheckpointManager.listAll = mock(async () => [checkpoint]);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: [],
                metadata: { coverage: 'limitReached' as const, fetched: 100, matchedInFetched: 100, timeRange: { start: nowIso, end: nowIso } },
            }));

            await manager.replayUnhandled();

            expect(mockLogger.warn).toHaveBeenCalledWith(
                { channelId, coverage: 'limitReached', fetched: 100, matchedInFetched: 100 },
                'Discord inbox replay reached message fetch limit'
            );
        });

        test('does not warn when replay coverage is complete', async () => {
            const checkpoint = makeCheckpoint({
                lastSeenAt: '2025-01-25T13:00:00.000Z',
                handled:    { messageId: '100', at: '2025-01-25T12:00:00.000Z' },
            });
            mockCheckpointManager.listAll = mock(async () => [checkpoint]);

            await manager.replayUnhandled();

            expect(mockLogger.warn).not.toHaveBeenCalled();
        });

        test('should exclude messages with id <= handled.messageId and bot-authored messages', async () => {
            const botUserId = createUserId('bot-user-999');
            manager.setBotUserId(botUserId);

            const checkpoint = makeCheckpoint({
                lastSeenAt: '2025-01-25T13:00:00.000Z',
                handled:    { messageId: '200', at: '2025-01-25T12:00:00.000Z' },
            });
            mockCheckpointManager.listAll = mock(async () => [checkpoint]);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: [
                    { id: '150', channelId, guildId: null, author: { id: createUserId('u1'), username: 'a', displayName: 'A' }, content: 'stale', timestamp: nowIso, attachments: [], embeds: [], reactions: [] },
                    { id: '200', channelId, guildId: null, author: { id: createUserId('u1'), username: 'a', displayName: 'A' }, content: 'equal-to-watermark', timestamp: nowIso, attachments: [], embeds: [], reactions: [] },
                    { id: '250', channelId, guildId: null, author: { id: botUserId, username: 'izzy', displayName: 'Izzy' }, content: 'bot message', timestamp: nowIso, attachments: [], embeds: [], reactions: [] },
                    { id: '300', channelId, guildId: null, author: { id: createUserId('u2'), username: 'b', displayName: 'B' }, content: 'new', timestamp: nowIso, attachments: [], embeds: [], reactions: [] },
                ],
                metadata: { coverage: 'complete' as const, fetched: 4, matchedInFetched: 4, timeRange: { start: nowIso, end: nowIso } },
            }));

            const result = await manager.replayUnhandled();

            expect(result).toHaveLength(1);
            expect(result[0].id).toBe('300');
            expect(result[0].isRead).toBe(false);
        });

        test('should compare message IDs, not times, when the checkpoint has one', async () => {
            const handled = { messageId: '100', at: '2025-01-25T12:00:00.000Z' };
            mockCheckpointManager.listAll = mock(async () => [
                // Same time but a newer message; then a later time (never written today) but the same message.
                makeCheckpoint({ lastSeenAt: handled.at, lastSeenMessageId: '101', handled }),
                makeCheckpoint({ channelId: otherChannelId, lastSeenAt: '2025-01-25T13:00:00.000Z', lastSeenMessageId: '100', handled }),
            ]);

            await manager.replayUnhandled();

            expect(mockMessageSearchService.searchMessages).toHaveBeenCalledTimes(1);
            expect(mockMessageSearchService.searchMessages).toHaveBeenCalledWith(expect.objectContaining({ channelId }));
        });

        test('should skip channels without a handled field (no known replay baseline)', async () => {
            const checkpoint = makeCheckpoint({ handled: undefined });
            mockCheckpointManager.listAll = mock(async () => [checkpoint]);

            const result = await manager.replayUnhandled();

            expect(result).toEqual([]);
            expect(mockMessageSearchService.searchMessages).not.toHaveBeenCalled();
        });

        test('should skip channels where handled.at >= lastSeenAt', async () => {
            const checkpoint = makeCheckpoint({
                lastSeenAt: '2025-01-25T12:00:00.000Z',
                handled:    { messageId: '100', at: '2025-01-25T12:00:00.000Z' },
            });
            mockCheckpointManager.listAll = mock(async () => [checkpoint]);

            const result = await manager.replayUnhandled();

            expect(result).toEqual([]);
            expect(mockMessageSearchService.searchMessages).not.toHaveBeenCalled();
        });

        test('should exclude channels listed in excludeChannelIds without querying them', async () => {
            const checkpoint = makeCheckpoint({
                lastSeenAt: '2025-01-25T13:00:00.000Z',
                handled:    { messageId: '100', at: '2025-01-25T12:00:00.000Z' },
            });
            mockCheckpointManager.listAll = mock(async () => [checkpoint]);

            const result = await manager.replayUnhandled({ excludeChannelIds: new Set([channelId]) });

            expect(result).toEqual([]);
            expect(mockMessageSearchService.searchMessages).not.toHaveBeenCalled();
        });

        test('should return results channel-major in id order across multiple channels', async () => {
            const checkpointA = makeCheckpoint({
                channelId:  otherChannelId,
                lastSeenAt: '2025-01-25T13:00:00.000Z',
                handled:    { messageId: '100', at: '2025-01-25T12:00:00.000Z' },
            });
            const checkpointB = makeCheckpoint({
                lastSeenAt: '2025-01-25T13:00:00.000Z',
                handled:    { messageId: '100', at: '2025-01-25T12:00:00.000Z' },
            });
            mockCheckpointManager.listAll = mock(async () => [checkpointA, checkpointB]);

            mockMessageSearchService.searchMessages = mock(async (params: { channelId: string }) => {
                if(params.channelId === otherChannelId) {
                    return {
                        messages: [
                            { id: '301', channelId: otherChannelId, guildId: null, author: { id: createUserId('u1'), username: 'a', displayName: 'A' }, content: 'later-arriving', timestamp: nowIso, attachments: [], embeds: [], reactions: [] },
                            { id: '150', channelId: otherChannelId, guildId: null, author: { id: createUserId('u1'), username: 'a', displayName: 'A' }, content: 'earlier', timestamp: nowIso, attachments: [], embeds: [], reactions: [] },
                        ],
                        metadata: { coverage: 'complete' as const, fetched: 2, matchedInFetched: 2, timeRange: { start: nowIso, end: nowIso } },
                    };
                }
                return {
                    messages: [
                        { id: '200', channelId, guildId: null, author: { id: createUserId('u2'), username: 'b', displayName: 'B' }, content: 'channel-b', timestamp: nowIso, attachments: [], embeds: [], reactions: [] },
                    ],
                    metadata: { coverage: 'complete' as const, fetched: 1, matchedInFetched: 1, timeRange: { start: nowIso, end: nowIso } },
                };
            });

            const result = await manager.replayUnhandled();

            // Channel-major: all of channel A's messages (in ascending id order) before channel B's
            expect(result.map(m => m.id)).toEqual(['150', '301', '200']);
        });

        test('should not search later channels after a replay search fails', async () => {
            const handled = { messageId: '100', at: '2025-01-25T12:00:00.000Z' };
            mockCheckpointManager.listAll = mock(async () => [
                makeCheckpoint({ channelId, handled, lastSeenAt: '2025-01-25T13:00:00.000Z' }),
                makeCheckpoint({ channelId: otherChannelId, handled, lastSeenAt: '2025-01-25T13:00:00.000Z' }),
            ]);
            mockMessageSearchService.searchMessages = mock(async () => {
                throw new Error('Discord unavailable');
            });

            await expect(manager.replayUnhandled()).rejects.toThrow('Discord unavailable');
            expect(mockMessageSearchService.searchMessages).toHaveBeenCalledTimes(1);
            expect(mockMessageSearchService.searchMessages).toHaveBeenCalledWith(expect.objectContaining({ channelId }));
        });

        test('should carry the real Discord author id (a snowflake), not just the display name, so downstream envelope attribution never keys on a display name', async () => {
            const checkpoint = makeCheckpoint({
                lastSeenAt: '2025-01-25T13:00:00.000Z',
                handled:    { messageId: '100', at: '2025-01-25T12:00:00.000Z' },
            });
            mockCheckpointManager.listAll = mock(async () => [checkpoint]);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: [
                    { id: '300', channelId, guildId: null, author: { id: createUserId('snowflake-42'), username: 'craig', displayName: 'Craig' }, content: 'new', timestamp: nowIso, attachments: [], embeds: [], reactions: [] },
                ],
                metadata: { coverage: 'complete' as const, fetched: 1, matchedInFetched: 1, timeRange: { start: nowIso, end: nowIso } },
            }));

            const result = await manager.replayUnhandled();

            expect(result[0].authorId).toBe('snowflake-42');
            expect(result[0].author).toBe('Craig');
        });

        test('should never touch the unread map', async () => {
            const checkpoint = makeCheckpoint({
                lastSeenAt: '2025-01-25T13:00:00.000Z',
                handled:    { messageId: '100', at: '2025-01-25T12:00:00.000Z' },
            });
            mockCheckpointManager.listAll = mock(async () => [checkpoint]);
            mockMessageSearchService.searchMessages = mock(async () => ({
                messages: [
                    { id: '300', channelId, guildId: null, author: { id: createUserId('u2'), username: 'b', displayName: 'B' }, content: 'new', timestamp: nowIso, attachments: [], embeds: [], reactions: [] },
                ],
                metadata: { coverage: 'complete' as const, fetched: 1, matchedInFetched: 1, timeRange: { start: nowIso, end: nowIso } },
            }));

            await manager.replayUnhandled();

            expect(manager.hasUnread).toBe(false);
            expect(manager.totalUnread).toBe(0);
            expect(manager.getChannelMessages(channelId)).toEqual([]);
        });
    });

    describe('mutation boundary contracts', () => {
        test('starts the search one millisecond after the checkpoint', async () => {
            const managerWithChannel = managerForLoadedMessages([]);

            await managerWithChannel.loadUnread();

            expect(mockMessageSearchService.searchMessages).toHaveBeenCalledWith(expect.objectContaining({
                startTime: new Date(Date.now() - 59_999),
            }));
        });

        test('does not log or retain a channel whose only fetched message is the bot', async () => {
            const managerWithChannel = managerForLoadedMessages([makeSearchMessage('111', nowIso)]);
            managerWithChannel.setBotUserId(createUserId('user-111'));

            await managerWithChannel.loadUnread();

            expect(managerWithChannel.getUnreadOverview()).toEqual({ totalUnread: 0, channels: [] });
            expect(mockLogger.info).not.toHaveBeenCalledWith(expect.objectContaining({
                channelId,
                messageCount: 0,
            }));
            expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({
                totalLoaded:  0,
                channelCount: 0,
            }));
        });

        test('reports elapsed time as a duration after search work completes', async () => {
            const managerWithChannel = managerForLoadedMessages([]);
            mockMessageSearchService.searchMessages = mock(async () => {
                jest.advanceTimersByTime(25);
                return { messages: [], metadata: { coverage: 'complete' as const, fetched: 0, matchedInFetched: 0, timeRange: { start: nowIso, end: nowIso } } };
            });

            await managerWithChannel.loadUnread();

            expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({
                elapsedMs: 25,
                msg:       'Loaded unread messages summary',
            }));
        });

        test('does not return an unrelated loaded message for an unknown ID', async () => {
            const managerWithChannel = managerForLoadedMessages([makeSearchMessage('111', nowIso)]);
            await managerWithChannel.loadUnread();

            expect(managerWithChannel.getMessage(channelId, 'missing')).toBeUndefined();
        });

        test.each([
            ['markAsRead', (inbox: InboxManager) => inbox.markAsRead(channelId, ['111', '112'])],
            ['markChannelRead', (inbox: InboxManager) => inbox.markChannelRead(channelId)],
        ] as const)('%s records the newest message of one millisecond as read, in one checkpoint write and in the message\'s own guild', async (_name, markRead) => {
            const managerWithChannel = managerForLoadedMessages([
                makeSearchMessage('112', nowIso),
                makeSearchMessage('111', nowIso),
            ]);
            await managerWithChannel.loadUnread();

            await markRead(managerWithChannel);

            expect(mockCheckpointManager.recordRead).toHaveBeenCalledTimes(1);
            expect(mockCheckpointManager.recordRead).toHaveBeenCalledWith(channelId, guildId, '112', nowIso);
            expect(mockCheckpointManager.updateLastSeen).not.toHaveBeenCalled();
            expect(mockCheckpointManager.updateHandled).not.toHaveBeenCalled();
        });

        test('markReplayed takes only the given messages out of the unread mail, without a checkpoint write', async () => {
            const managerWithChannel = managerForLoadedMessages([makeSearchMessage('111', nowIso), makeSearchMessage('112', nowIso)]);
            await managerWithChannel.loadUnread();

            managerWithChannel.markReplayed(createChannelId('999'), new Set(['112']));
            managerWithChannel.markReplayed(channelId, new Set(['111', '113']));

            expect(managerWithChannel.getChannelMessages(channelId).map(message => message.id)).toEqual(['112']);
            expect(mockCheckpointManager.recordRead).not.toHaveBeenCalled();
            expect(mockCheckpointManager.updateHandled).not.toHaveBeenCalled();
        });

        test('markAsRead records the newest message that was read, not the newest unread one', async () => {
            const managerWithChannel = managerForLoadedMessages([makeSearchMessage('111', nowIso), makeSearchMessage('112', nowIso)]);
            await managerWithChannel.loadUnread();

            await managerWithChannel.markAsRead(channelId, ['111']);

            expect(mockCheckpointManager.recordRead).toHaveBeenCalledWith(channelId, guildId, '111', nowIso);
            expect(managerWithChannel.getChannelMessages(channelId).map(message => message.id)).toEqual(['112']);
        });
    });
});
