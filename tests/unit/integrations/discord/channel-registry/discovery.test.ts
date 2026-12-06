import { describe, it, expect, beforeEach, mock, type Mock, afterEach, spyOn, jest } from 'bun:test';
import type { Client, Guild, GuildChannel } from 'discord.js';
import { mockLogger } from '../../../../setup';
import {
    discoverAllChannels,
    setupChannelEventHandlers
} from '@/integrations/discord/channel-registry/discovery';
import type { ChannelRegistryManager } from '@/integrations/discord/channel-registry/manager';
import type { ChannelMetadata } from '@/integrations/discord/channel-registry/types';
import { createChannelId, createGuildId } from '@/integrations/discord/types';

const noop = (): undefined => undefined;

async function drainMicrotasks(ticks = 10): Promise<void> {
    for(let i = 0; i < ticks; i++) {
        // eslint-disable-next-line no-await-in-loop -- intentional sequential microtask flushing
        await Promise.resolve();
    }
}

describe('discovery', () => {
    let mockManager: ChannelRegistryManager;
    let mockClient: Client;
    let mockGuild: Guild;

    beforeEach(() => {
        mockLogger.info.mockClear();
        // Mock manager
        mockManager = {
            getChannel:    mock(() => Promise.resolve(null)),
            upsertChannel: mock(noop),
            deleteChannel: mock(noop),
        } as unknown as ChannelRegistryManager;

        // Mock guild
        mockGuild = {
            id:       '111222333444555666',
            channels: {
                fetch: mock(async () => new Map()),
            },
        } as unknown as Guild;

        // Mock client
        mockClient = {
            guilds: {
                cache: new Map(),
            },
            on: mock(noop),
        } as unknown as Client;
    });

    afterEach(() => {
        jest.useRealTimers();
        // Clear all mocks
        (mockManager.getChannel as Mock<() => Promise<ChannelMetadata | null>>).mockClear();
        (mockManager.upsertChannel as Mock<(metadata: ChannelMetadata) => Promise<void>>).mockClear();
        (mockManager.deleteChannel as Mock<(channelId: string) => Promise<void>>).mockClear();
    });

    describe('discoverAllChannels', () => {
        it('should return empty result when no guilds', async () => {
            const result = await discoverAllChannels(mockClient, mockManager);

            expect(result).toEqual({
                discovered: 0,
                updated:    0,
                errors:     [],
            });
            expect(mockLogger.info).toHaveBeenCalledTimes(2);
        });

        it('logs discovery boundaries with the measured elapsed time', async () => {
            const now = spyOn(Date, 'now')
                .mockReturnValueOnce(1000)
                .mockReturnValueOnce(1025);
            try {
                await discoverAllChannels(mockClient, mockManager);

                expect(mockLogger.info).toHaveBeenNthCalledWith(1, {
                    guildCount: 0,
                    msg:        'Discovering channels across guilds...',
                });
                expect(mockLogger.info).toHaveBeenNthCalledWith(2, {
                    discovered: 0,
                    updated:    0,
                    elapsedMs:  25,
                    msg:        'Channel discovery complete',
                });
            } finally {
                now.mockRestore();
            }
        });

        it('should discover channels from single guild', async () => {
            // Create mock text channel
            const mockChannel = {
                id:   'channel-1',
                name: 'general',
                send: mock(noop), // Makes it text-based
            } as unknown as GuildChannel;

            mockGuild.channels.fetch = mock(async () => {
                return new Map([['channel-1', mockChannel]]);
            }) as unknown as typeof mockGuild.channels.fetch;

            mockClient.guilds.cache.set('111222333444555666', mockGuild);

            const result = await discoverAllChannels(mockClient, mockManager);

            expect(result.discovered).toBe(1);
            expect(result.updated).toBe(0);
            expect(result.errors).toHaveLength(0);
            expect(mockManager.upsertChannel).toHaveBeenCalledTimes(1);
        });

        it('should update channels already in registry', async () => {
            const mockChannel = {
                id:   'channel-1',
                name: 'general-renamed',
                send: mock(noop),
            } as unknown as GuildChannel;

            mockGuild.channels.fetch = mock(async () => {
                return new Map([['channel-1', mockChannel]]);
            }) as unknown as typeof mockGuild.channels.fetch;

            mockClient.guilds.cache.set('111222333444555666', mockGuild);

            // Mock existing channel with old name
            (mockManager.getChannel as Mock<() => Promise<ChannelMetadata | null>>).mockResolvedValue({
                channelId:    createChannelId('channel-1'),
                guildId:      createGuildId('111222333444555666'),
                channelName:  'general',
                isMuted:      false,
                discoveredAt: '2025-01-01T00:00:00.000Z',
                lastSeenAt:   '2025-01-01T00:00:00.000Z',
                updatedAt:    '2025-01-01T00:00:00.000Z',
            });

            const result = await discoverAllChannels(mockClient, mockManager);

            expect(result.discovered).toBe(0);
            expect(result.updated).toBe(1);
            expect(result.errors).toHaveLength(0);
            expect(mockManager.upsertChannel).toHaveBeenCalledTimes(1);

            // Verify the updated metadata
            const call = (mockManager.upsertChannel as ReturnType<typeof mock>).mock.calls[0];
            const metadata = call[0] as ChannelMetadata;

            expect(metadata.channelName).toBe('general-renamed');
            expect(metadata.isMuted).toBe(false);
            expect(metadata.discoveredAt).toBe('2025-01-01T00:00:00.000Z');
            expect(metadata.lastSeenAt).not.toBe('2025-01-01T00:00:00.000Z');
            expect(metadata.updatedAt).not.toBe('2025-01-01T00:00:00.000Z');
        });

        it('records failures while refreshing existing channel metadata', async () => {
            const mockChannel = {
                id:   'channel-1',
                name: 'general-renamed',
                send: mock(noop),
            } as unknown as GuildChannel;
            mockGuild.channels.fetch = mock(async () => new Map([['channel-1', mockChannel]])) as unknown as typeof mockGuild.channels.fetch;
            mockClient.guilds.cache.set('111222333444555666', mockGuild);
            (mockManager.getChannel as Mock<() => Promise<ChannelMetadata | null>>).mockResolvedValue({
                channelId:    createChannelId('channel-1'),
                guildId:      createGuildId('111222333444555666'),
                channelName:  'general',
                isMuted:      false,
                discoveredAt: '2025-01-01T00:00:00.000Z',
                lastSeenAt:   '2025-01-01T00:00:00.000Z',
                updatedAt:    '2025-01-01T00:00:00.000Z',
            });
            mockManager.upsertChannel = mock(async () => {
                throw new Error('metadata write failed');
            });

            const result = await discoverAllChannels(mockClient, mockManager);

            expect(result).toEqual({
                discovered: 0,
                updated:    0,
                errors:     [{ guildId: '111222333444555666', error: 'metadata write failed' }],
            });
        });

        it('should preserve user settings when updating channels', async () => {
            const mockChannel = {
                id:   'channel-1',
                name: 'general-renamed',
                send: mock(noop),
            } as unknown as GuildChannel;

            mockGuild.channels.fetch = mock(async () => {
                return new Map([['channel-1', mockChannel]]);
            }) as unknown as typeof mockGuild.channels.fetch;

            mockClient.guilds.cache.set('111222333444555666', mockGuild);

            // Mock existing channel with user settings
            (mockManager.getChannel as Mock<() => Promise<ChannelMetadata | null>>).mockResolvedValue({
                channelId:    createChannelId('channel-1'),
                guildId:      createGuildId('111222333444555666'),
                channelName:  'general',
                isMuted:      true,  // User muted this channel
                isWellKnown:  'general' as const,  // Admin marked as well-known
                discoveredAt: '2025-01-01T00:00:00.000Z',
                lastSeenAt:   '2025-01-01T00:00:00.000Z',
                updatedAt:    '2025-01-01T00:00:00.000Z',
            });

            const result = await discoverAllChannels(mockClient, mockManager);

            expect(result.discovered).toBe(0);
            expect(result.updated).toBe(1);

            // Verify user settings are preserved
            const call = (mockManager.upsertChannel as ReturnType<typeof mock>).mock.calls[0];
            const metadata = call[0] as ChannelMetadata;

            expect(metadata.channelName).toBe('general-renamed');  // Updated from Discord
            expect(metadata.isMuted).toBe(true);  // Preserved user setting
            expect(metadata.isWellKnown).toBe('general');  // Preserved admin setting
            expect(metadata.discoveredAt).toBe('2025-01-01T00:00:00.000Z');  // Preserved
            expect(metadata.lastSeenAt).not.toBe('2025-01-01T00:00:00.000Z');  // Updated
            expect(metadata.updatedAt).not.toBe('2025-01-01T00:00:00.000Z');  // Updated
        });

        it('should skip non-text channels', async () => {
            // Category channel (no send method)
            const mockCategory = {
                id:   'category-1',
                name: 'category',
                type: 4, // CategoryChannel type
            } as unknown as GuildChannel;

            mockGuild.channels.fetch = mock(async () => {
                return new Map([['category-1', mockCategory]]);
            }) as unknown as typeof mockGuild.channels.fetch;

            mockClient.guilds.cache.set('111222333444555666', mockGuild);

            const result = await discoverAllChannels(mockClient, mockManager);

            expect(result.discovered).toBe(0);
            expect(result.updated).toBe(0);
            expect(result.errors).toHaveLength(0);
            expect(mockManager.upsertChannel).not.toHaveBeenCalled();
        });

        it('should skip null channels', async () => {
            mockGuild.channels.fetch = mock(async () => {
                return new Map([['channel-1', null]]);
            }) as unknown as typeof mockGuild.channels.fetch;

            mockClient.guilds.cache.set('111222333444555666', mockGuild);

            const result = await discoverAllChannels(mockClient, mockManager);

            expect(result.discovered).toBe(0);
            expect(result.updated).toBe(0);
            expect(result.errors).toHaveLength(0);
        });

        it('should handle multiple guilds', async () => {
            const mockGuild1 = {
                id:       '111222333444555666',
                channels: {
                    fetch: mock(async () => new Map([
                        ['channel-1', {
                            id:   'channel-1',
                            name: 'general',
                            send: mock(noop),
                        }],
                    ])),
                },
            } as unknown as Guild;

            const mockGuild2 = {
                id:       '222333444555666777',
                channels: {
                    fetch: mock(async () => new Map([
                        ['channel-2', {
                            id:   'channel-2',
                            name: 'announcements',
                            send: mock(noop),
                        }],
                    ])),
                },
            } as unknown as Guild;

            mockClient.guilds.cache.set('111222333444555666', mockGuild1);
            mockClient.guilds.cache.set('222333444555666777', mockGuild2);

            const result = await discoverAllChannels(mockClient, mockManager);

            expect(result.discovered).toBe(2);
            expect(result.updated).toBe(0);
            expect(result.errors).toHaveLength(0);
            expect(mockManager.upsertChannel).toHaveBeenCalledTimes(2);
        });

        it('should capture errors from guild discovery', async () => {
            mockGuild.channels.fetch = mock(async () => {
                throw new Error('Network error');
            });

            mockClient.guilds.cache.set('111222333444555666', mockGuild);

            const result = await discoverAllChannels(mockClient, mockManager);

            expect(result.discovered).toBe(0);
            expect(result.updated).toBe(0);
            expect(result.errors).toHaveLength(1);
            expect(result.errors[0]).toEqual({
                guildId: '111222333444555666',
                error:   'Network error',
            });
        });

        it('preserves cache order when collecting guild discovery errors', async () => {
            const firstGuild = {
                id:       'guild-first',
                channels: {
                    fetch: mock(async () => {
                        throw new Error('first failure');
                    }),
                },
            } as unknown as Guild;
            const secondGuild = {
                id:       'guild-second',
                channels: {
                    fetch: mock(async () => {
                        throw new Error('second failure');
                    }),
                },
            } as unknown as Guild;
            mockClient.guilds.cache.set('guild-first', firstGuild);
            mockClient.guilds.cache.set('guild-second', secondGuild);

            const result = await discoverAllChannels(mockClient, mockManager);

            expect(result.errors).toEqual([
                { guildId: 'guild-first', error: 'first failure' },
                { guildId: 'guild-second', error: 'second failure' },
            ]);
        });

        it('limits concurrent guild channel fetches to three', async () => {
            let releaseFetches!: () => void;
            const fetchesReleased = new Promise<void>((resolve) => {
                releaseFetches = resolve;
            });
            let fetchesStarted = 0;
            const createBlockedGuild = (id: string): Guild => ({
                id,
                channels: {
                    fetch: mock(async () => {
                        fetchesStarted++;
                        await fetchesReleased;
                        return new Map();
                    }),
                },
            }) as unknown as Guild;

            for(let index = 1; index <= 4; index++) {
                mockClient.guilds.cache.set(`guild-${index}`, createBlockedGuild(`guild-${index}`));
            }

            const pending = discoverAllChannels(mockClient, mockManager);

            expect(fetchesStarted).toBe(3);
            releaseFetches();
            await pending;
        });

        it('stringifies null failures from guild discovery', async () => {
            mockGuild.channels.fetch = mock(async () => {
                throw null;
            });
            mockClient.guilds.cache.set('111222333444555666', mockGuild);

            const result = await discoverAllChannels(mockClient, mockManager);

            expect(result.errors).toEqual([{ guildId: '111222333444555666', error: 'null' }]);
        });

        it('waits for admitted upserts after failure and starts no queued write', async () => {
            const channels = new Map<string, GuildChannel>();
            for(let index = 1; index <= 6; index++) {
                channels.set(`channel-${index}`, {
                    id:   `channel-${index}`,
                    name: `channel-${index}`,
                    send: mock(noop),
                } as unknown as GuildChannel);
            }
            mockGuild.channels.fetch = mock(async () => channels) as unknown as typeof mockGuild.channels.fetch;
            mockClient.guilds.cache.set('111222333444555666', mockGuild);

            let rejectFirst!: (error: Error) => void;
            const firstWrite = new Promise<void>((_resolve, reject) => {
                rejectFirst = reject;
            });
            let releaseOthers!: () => void;
            const heldWrite = new Promise<void>((resolve) => {
                releaseOthers = resolve;
            });
            let signalFiveStarted!: () => void;
            const fiveStarted = new Promise<void>((resolve) => {
                signalFiveStarted = resolve;
            });
            const started: string[] = [];
            mockManager.upsertChannel = mock((metadata: ChannelMetadata) => {
                started.push(metadata.channelId);
                if(started.length === 5) {
                    signalFiveStarted();
                }
                return metadata.channelId === 'channel-1' ? firstWrite : heldWrite;
            });

            const pending = discoverAllChannels(mockClient, mockManager);
            let completed = false;
            const observed = pending.then((result) => {
                completed = true;
                return result;
            });
            await fiveStarted;
            rejectFirst(new Error('upsert failed'));
            await drainMicrotasks();

            expect(started).toEqual(['channel-1', 'channel-2', 'channel-3', 'channel-4', 'channel-5']);
            expect(completed).toBe(false);
            expect(mockLogger.info).toHaveBeenCalledTimes(1);

            releaseOthers();
            const result = await observed;
            expect(completed).toBe(true);
            expect(result.errors).toEqual([{ guildId: '111222333444555666', error: 'upsert failed' }]);
            expect(started).toHaveLength(5);
            expect(mockLogger.info).toHaveBeenCalledTimes(2);
        });

        it('should handle non-Error exceptions', async () => {
            mockGuild.channels.fetch = mock(async () => {
                throw 'String error';
            });

            mockClient.guilds.cache.set('111222333444555666', mockGuild);

            const result = await discoverAllChannels(mockClient, mockManager);

            expect(result.errors).toHaveLength(1);
            expect(result.errors[0]).toEqual({
                guildId: '111222333444555666',
                error:   'String error',
            });
        });

        it('should create correct channel metadata', async () => {
            const mockChannel = {
                id:   'channel-1',
                name: 'general',
                send: mock(noop),
            } as unknown as GuildChannel;

            mockGuild.channels.fetch = mock(async () => {
                return new Map([['channel-1', mockChannel]]);
            }) as unknown as typeof mockGuild.channels.fetch;

            mockClient.guilds.cache.set('111222333444555666', mockGuild);

            await discoverAllChannels(mockClient, mockManager);

            expect(mockManager.upsertChannel).toHaveBeenCalledTimes(1);
            const call = (mockManager.upsertChannel as ReturnType<typeof mock>).mock.calls[0];
            const metadata = call[0] as ChannelMetadata;

            expect(metadata.channelId).toBe(createChannelId('channel-1'));
            expect(metadata.guildId).toBe(createGuildId('111222333444555666'));
            expect(metadata.channelName).toBe('general');
            expect(metadata.isMuted).toBe(false);
            expect(metadata.discoveredAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
            expect(metadata.lastSeenAt).toBe(metadata.discoveredAt);
            expect(metadata.updatedAt).toBe(metadata.discoveredAt);
        });
    });

    describe('setupChannelEventHandlers', () => {
        it('should register event handlers on client', () => {
            setupChannelEventHandlers(mockClient, mockManager);

            expect(mockClient.on).toHaveBeenCalledTimes(3);
            expect(mockClient.on).toHaveBeenCalledWith('channelCreate', expect.any(Function));
            expect(mockClient.on).toHaveBeenCalledWith('channelUpdate', expect.any(Function));
            expect(mockClient.on).toHaveBeenCalledWith('channelDelete', expect.any(Function));
        });

        describe('channelCreate handler', () => {
            it('should upsert new text channel', async () => {
                setupChannelEventHandlers(mockClient, mockManager);

                const handler = (mockClient.on as ReturnType<typeof mock>).mock.calls.find(call => call[0] === 'channelCreate')?.[1];

                const mockChannel = {
                    id:    'channel-1',
                    name:  'new-channel',
                    guild: mockGuild,
                    send:  mock(noop),
                } as unknown as GuildChannel;

                await handler(mockChannel);

                expect(mockManager.upsertChannel).toHaveBeenCalledTimes(1);

                const metadata = (mockManager.upsertChannel as ReturnType<typeof mock>).mock.calls[0]?.[0] as ChannelMetadata;
                expect(metadata.channelId).toBe(createChannelId('channel-1'));
                expect(metadata.channelName).toBe('new-channel');
            });

            it('should ignore channels without guild', async () => {
                setupChannelEventHandlers(mockClient, mockManager);

                const handler = (mockClient.on as ReturnType<typeof mock>).mock.calls.find(call => call[0] === 'channelCreate')?.[1];

                const mockChannel = {
                    id:   'channel-1',
                    name: 'dm-channel',
                } as unknown as GuildChannel;

                await handler(mockChannel);

                expect(mockManager.upsertChannel).not.toHaveBeenCalled();
            });

            it('should ignore non-text channels', async () => {
                setupChannelEventHandlers(mockClient, mockManager);

                const handler = (mockClient.on as ReturnType<typeof mock>).mock.calls.find(call => call[0] === 'channelCreate')?.[1];

                const mockChannel = {
                    id:    'category-1',
                    name:  'category',
                    guild: mockGuild,
                    type:  4,
                } as unknown as GuildChannel;

                await handler(mockChannel);

                expect(mockManager.upsertChannel).not.toHaveBeenCalled();
            });

            it('should ignore a string value (hasGuild type guard — non-object)', async () => {
                setupChannelEventHandlers(mockClient, mockManager);

                const handler = (mockClient.on as ReturnType<typeof mock>).mock.calls.find(call => call[0] === 'channelCreate')?.[1];

                await handler('not-a-channel');

                expect(mockManager.upsertChannel).not.toHaveBeenCalled();
            });

            it('should ignore a number value (hasGuild type guard — non-object)', async () => {
                setupChannelEventHandlers(mockClient, mockManager);

                const handler = (mockClient.on as ReturnType<typeof mock>).mock.calls.find(call => call[0] === 'channelCreate')?.[1];

                await handler(42);

                expect(mockManager.upsertChannel).not.toHaveBeenCalled();
            });

            it('should ignore undefined (hasGuild type guard — non-object)', async () => {
                setupChannelEventHandlers(mockClient, mockManager);

                const handler = (mockClient.on as ReturnType<typeof mock>).mock.calls.find(call => call[0] === 'channelCreate')?.[1];

                await handler(undefined);

                expect(mockManager.upsertChannel).not.toHaveBeenCalled();
            });
        });

        describe('channelUpdate handler', () => {
            it('should update existing channel name', async () => {
                setupChannelEventHandlers(mockClient, mockManager);

                const handler = (mockClient.on as ReturnType<typeof mock>).mock.calls.find(call => call[0] === 'channelUpdate')?.[1];

                const oldChannel = {
                    id:    'channel-1',
                    name:  'old-name',
                    guild: mockGuild,
                    send:  mock(noop),
                } as unknown as GuildChannel;

                const newChannel = {
                    id:    'channel-1',
                    name:  'new-name',
                    guild: mockGuild,
                    send:  mock(noop),
                } as unknown as GuildChannel;

                const existingMetadata: ChannelMetadata = {
                    channelId:    createChannelId('channel-1'),
                    guildId:      createGuildId('111222333444555666'),
                    channelName:  'old-name',
                    isMuted:      false,
                    discoveredAt: '2025-01-01T00:00:00.000Z',
                    lastSeenAt:   '2025-01-01T00:00:00.000Z',
                    updatedAt:    '2025-01-01T00:00:00.000Z',
                };

                (mockManager.getChannel as ReturnType<typeof mock>).mockResolvedValue(existingMetadata);

                await handler(oldChannel, newChannel);

                expect(mockManager.upsertChannel).toHaveBeenCalledTimes(1);

                const metadata = (mockManager.upsertChannel as ReturnType<typeof mock>).mock.calls[0]?.[0] as ChannelMetadata;
                expect(metadata.channelName).toBe('new-name');
                expect(metadata.updatedAt).not.toBe(existingMetadata.updatedAt);
            });

            it('looks the channel up by its own id and stamps the update with the current full ISO timestamp', async () => {
                jest.useFakeTimers();
                jest.setSystemTime(new Date('2025-06-07T08:09:10.123Z'));
                setupChannelEventHandlers(mockClient, mockManager);

                const handler = (mockClient.on as ReturnType<typeof mock>).mock.calls.find(call => call[0] === 'channelUpdate')?.[1];
                const newChannel = {
                    id:    'channel-1',
                    name:  'new-name',
                    guild: mockGuild,
                    send:  mock(noop),
                } as unknown as GuildChannel;
                (mockManager.getChannel as ReturnType<typeof mock>).mockResolvedValue({
                    channelId:    createChannelId('channel-1'),
                    guildId:      createGuildId('111222333444555666'),
                    channelName:  'old-name',
                    isMuted:      false,
                    discoveredAt: '2025-01-01T00:00:00.000Z',
                    lastSeenAt:   '2025-01-01T00:00:00.000Z',
                    updatedAt:    '2025-01-01T00:00:00.000Z',
                });

                await handler({}, newChannel);

                expect(mockManager.getChannel).toHaveBeenCalledWith(createChannelId('channel-1'));
                expect(mockManager.getChannel).not.toHaveBeenCalledWith(createChannelId('111222333444555666'));
                const metadata = (mockManager.upsertChannel as ReturnType<typeof mock>).mock.calls[0]?.[0] as ChannelMetadata;
                expect(metadata.updatedAt).toBe('2025-06-07T08:09:10.123Z');
            });

            it('should ignore updates to non-existing channels', async () => {
                setupChannelEventHandlers(mockClient, mockManager);

                const handler = (mockClient.on as ReturnType<typeof mock>).mock.calls.find(call => call[0] === 'channelUpdate')?.[1];

                const oldChannel = {
                    id:    'channel-1',
                    name:  'old-name',
                    guild: mockGuild,
                    send:  mock(noop),
                } as unknown as GuildChannel;

                const newChannel = {
                    id:    'channel-1',
                    name:  'new-name',
                    guild: mockGuild,
                    send:  mock(noop),
                } as unknown as GuildChannel;

                (mockManager.getChannel as Mock<() => Promise<ChannelMetadata | null>>).mockResolvedValue(null);

                await handler(oldChannel, newChannel);

                expect(mockManager.upsertChannel).not.toHaveBeenCalled();
            });

            it('should ignore channels without guild', async () => {
                setupChannelEventHandlers(mockClient, mockManager);

                const handler = (mockClient.on as ReturnType<typeof mock>).mock.calls.find(call => call[0] === 'channelUpdate')?.[1];

                const oldChannel = {
                    id:   'channel-1',
                    name: 'old-name',
                } as unknown as GuildChannel;

                const newChannel = {
                    id:   'channel-1',
                    name: 'new-name',
                } as unknown as GuildChannel;

                await handler(oldChannel, newChannel);

                expect(mockManager.getChannel).not.toHaveBeenCalled();
            });

            it('should ignore non-text channels', async () => {
                setupChannelEventHandlers(mockClient, mockManager);

                const handler = (mockClient.on as ReturnType<typeof mock>).mock.calls.find(call => call[0] === 'channelUpdate')?.[1];

                const oldChannel = {
                    id:    'category-1',
                    name:  'old-category',
                    guild: mockGuild,
                    type:  4,
                } as unknown as GuildChannel;

                const newChannel = {
                    id:    'category-1',
                    name:  'new-category',
                    guild: mockGuild,
                    type:  4,
                } as unknown as GuildChannel;

                await handler(oldChannel, newChannel);

                expect(mockManager.getChannel).not.toHaveBeenCalled();
            });

            it('should ignore string newChannel (hasGuild type guard — non-object)', async () => {
                setupChannelEventHandlers(mockClient, mockManager);

                const handler = (mockClient.on as ReturnType<typeof mock>).mock.calls.find(call => call[0] === 'channelUpdate')?.[1];

                await handler({}, 'not-a-channel');

                expect(mockManager.getChannel).not.toHaveBeenCalled();
            });

            it('should ignore undefined newChannel (hasGuild type guard — non-object)', async () => {
                setupChannelEventHandlers(mockClient, mockManager);

                const handler = (mockClient.on as ReturnType<typeof mock>).mock.calls.find(call => call[0] === 'channelUpdate')?.[1];

                await handler({}, undefined);

                expect(mockManager.getChannel).not.toHaveBeenCalled();
            });
        });

        describe('channelDelete handler', () => {
            it('should delete channel from registry', async () => {
                setupChannelEventHandlers(mockClient, mockManager);

                const handler = (mockClient.on as ReturnType<typeof mock>).mock.calls.find(call => call[0] === 'channelDelete')?.[1];

                const mockChannel = {
                    id: 'channel-1',
                } as unknown as GuildChannel;

                await handler(mockChannel);

                expect(mockManager.deleteChannel).toHaveBeenCalledTimes(1);
                expect(mockManager.deleteChannel).toHaveBeenCalledWith(createChannelId('channel-1'));
            });

            it('should ignore channels without id', async () => {
                setupChannelEventHandlers(mockClient, mockManager);

                const handler = (mockClient.on as ReturnType<typeof mock>).mock.calls.find(call => call[0] === 'channelDelete')?.[1];

                const mockChannel = {} as unknown as GuildChannel;

                await handler(mockChannel);

                expect(mockManager.deleteChannel).not.toHaveBeenCalled();
            });
        });

        describe('Fix 2: idempotency — calling twice registers handlers only once', () => {
            it('calling setupChannelEventHandlers twice with the same client does not double-register handlers', () => {
                // Create a fresh client so the WeakSet state does not bleed from other tests
                const freshClient = {
                    guilds: { cache: new Map() },
                    on:     mock(noop),
                } as unknown as Client;

                setupChannelEventHandlers(freshClient, mockManager);
                setupChannelEventHandlers(freshClient, mockManager); // second call — must be no-op

                // client.on must have been called exactly 3 times (channelCreate, channelUpdate, channelDelete)
                // NOT 6 (which would happen if both calls registered handlers)
                expect(freshClient.on).toHaveBeenCalledTimes(3);
                expect(freshClient.on).toHaveBeenCalledWith('channelCreate', expect.any(Function));
                expect(freshClient.on).toHaveBeenCalledWith('channelUpdate', expect.any(Function));
                expect(freshClient.on).toHaveBeenCalledWith('channelDelete', expect.any(Function));
            });

            it('calling setupChannelEventHandlers with two different clients registers handlers on both', () => {
                const client1 = {
                    guilds: { cache: new Map() },
                    on:     mock(noop),
                } as unknown as Client;
                const client2 = {
                    guilds: { cache: new Map() },
                    on:     mock(noop),
                } as unknown as Client;

                setupChannelEventHandlers(client1, mockManager);
                setupChannelEventHandlers(client2, mockManager);

                // Each client gets 3 handlers
                expect(client1.on).toHaveBeenCalledTimes(3);
                expect(client2.on).toHaveBeenCalledTimes(3);
            });
        });
    });

    it('records refreshed channel timestamps as ISO datetimes', async () => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2025-02-03T04:05:06.789Z'));
        try {
            const channel = { id: 'channel-1', name: 'general', send: mock(noop) } as unknown as GuildChannel;
            mockGuild.channels.fetch = mock(async () => new Map([['channel-1', channel]])) as unknown as typeof mockGuild.channels.fetch;
            mockClient.guilds.cache.set('111222333444555666', mockGuild);
            (mockManager.getChannel as Mock<() => Promise<ChannelMetadata | null>>).mockResolvedValue({
                channelId:    createChannelId('channel-1'),
                guildId:      createGuildId('111222333444555666'),
                channelName:  'old-name',
                isMuted:      false,
                discoveredAt: '2025-01-01T00:00:00.000Z',
                lastSeenAt:   '2025-01-01T00:00:00.000Z',
                updatedAt:    '2025-01-01T00:00:00.000Z',
            });

            await discoverAllChannels(mockClient, mockManager);

            const metadata = (mockManager.upsertChannel as ReturnType<typeof mock>).mock.calls[0]?.[0] as ChannelMetadata;
            expect(metadata.lastSeenAt).toBe('2025-02-03T04:05:06.789Z');
            expect(metadata.updatedAt).toBe('2025-02-03T04:05:06.789Z');
        } finally {
            jest.useRealTimers();
        }
    });
});
