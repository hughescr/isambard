import { describe, test, expect, beforeEach, spyOn } from 'bun:test';
import type { Client } from 'discord.js';
import type { ChannelRegistryBackend } from '../../../../../src/integrations/discord/channel-registry/backend';
import { ChannelRegistryManager } from '../../../../../src/integrations/discord/channel-registry/manager';
import type { ChannelMetadata } from '../../../../../src/integrations/discord/channel-registry/types';
import { createChannelId, createGuildId } from '../../../../../src/integrations/discord/types';
import { ChannelNotFoundByNameError } from '@/errors';

/** A registry that knows `channels`, and that never asks its backend or Discord. */
function registryWith(channels: ChannelMetadata[]): ChannelRegistryManager {
    const registry = new ChannelRegistryManager({ backend: {} as ChannelRegistryBackend, homeGuildId: createGuildId('123'), client: {} as Client });
    spyOn(registry, 'getAllChannels').mockReturnValue(channels);
    return registry;
}

describe('ChannelRegistryManager.resolveChannelId', () => {
    let mockRegistry: ChannelRegistryManager;
    const testChannelId = createChannelId('1451694737026449581');
    const testChannelId2 = createChannelId('9876543210987654321');

    beforeEach(() => {
        // Create mock registry with test channels
        const now = new Date().toISOString();
        const testGuildId = createGuildId('123');
        const channels: ChannelMetadata[] = [
            {
                channelId:    testChannelId,
                channelName:  'general',
                guildId:      testGuildId,
                isMuted:      false,
                isWellKnown:  'general' as const,
                discoveredAt: now,
                lastSeenAt:   now,
                updatedAt:    now,
            },
            {
                channelId:    testChannelId2,
                channelName:  'off-topic',
                guildId:      testGuildId,
                isMuted:      false,
                discoveredAt: now,
                lastSeenAt:   now,
                updatedAt:    now,
            },
        ];

        mockRegistry = registryWith(channels);
    });

    describe('channel name resolution (#channel-name format)', () => {
        test('should resolve #general to channel ID', () => {
            const result = mockRegistry.resolveChannelId('#general');
            expect(result).toBe(testChannelId);
        });

        test('should resolve #off-topic to channel ID', () => {
            const result = mockRegistry.resolveChannelId('#off-topic');
            expect(result).toBe(testChannelId2);
        });

        test('should throw ChannelNotFoundByNameError for non-existent channel name', () => {
            expect(() => {
                mockRegistry.resolveChannelId('#nonexistent');
            }).toThrow(ChannelNotFoundByNameError);
            expect(() => {
                mockRegistry.resolveChannelId('#nonexistent');
            }).toThrow('Channel not found: nonexistent');
        });

        test('should throw ChannelNotFoundByNameError for empty channel name after #', () => {
            expect(() => {
                mockRegistry.resolveChannelId('#');
            }).toThrow(ChannelNotFoundByNameError);
            expect(() => {
                mockRegistry.resolveChannelId('#');
            }).toThrow('Channel not found: ');
        });

        test('should handle channel names with dashes', () => {
            const result = mockRegistry.resolveChannelId('#off-topic');
            expect(result).toBe(testChannelId2);
        });
    });

    describe('numeric ID pass-through', () => {
        test('should pass through numeric channel ID unchanged', () => {
            const numericId = '1451694737026449581';
            const result = mockRegistry.resolveChannelId(numericId);
            expect(result).toBe(createChannelId(numericId));
        });

        test('should pass through numeric ID even if it does not exist in registry', () => {
            const unknownId = '9999999999999999999';
            const result = mockRegistry.resolveChannelId(unknownId);
            expect(result).toBe(createChannelId(unknownId));
        });

        test('should reject empty string with validation error', () => {
            // resolveChannelId now validates at creation time via createChannelId
            // Empty strings are rejected with a ZodError
            expect(() => mockRegistry.resolveChannelId('')).toThrow('Channel ID cannot be empty');
        });

        test('should handle string starting with number but not pure numeric', () => {
            // This would be treated as a numeric ID (no # prefix)
            const result = mockRegistry.resolveChannelId('123abc');
            expect(result).toBe(createChannelId('123abc'));
        });

        test('passes through an accepted channel ID containing an interior hash', () => {
            expect(mockRegistry.resolveChannelId('123#abc')).toBe(createChannelId('123#abc'));
        });
    });

    describe('edge cases', () => {
        test('should not match partial channel name', () => {
            expect(() => {
                mockRegistry.resolveChannelId('#gen');
            }).toThrow(ChannelNotFoundByNameError);
            expect(() => {
                mockRegistry.resolveChannelId('#gen');
            }).toThrow('Channel not found: gen');
        });

        test('should be case-sensitive for channel names', () => {
            expect(() => {
                mockRegistry.resolveChannelId('#General');
            }).toThrow(ChannelNotFoundByNameError);
            expect(() => {
                mockRegistry.resolveChannelId('#General');
            }).toThrow('Channel not found: General');
        });

        test('should handle registry with no channels', () => {
            const emptyRegistry = registryWith([]);

            expect(() => {
                emptyRegistry.resolveChannelId('#general');
            }).toThrow(ChannelNotFoundByNameError);
            expect(() => {
                emptyRegistry.resolveChannelId('#general');
            }).toThrow('Channel not found: general');
        });

        test('should handle registry with duplicate channel names (returns first match)', () => {
            const now = new Date().toISOString();
            const duplicateChannels: ChannelMetadata[] = [
                {
                    channelId:    testChannelId,
                    channelName:  'duplicate',
                    guildId:      createGuildId('123'),
                    isMuted:      false,
                    discoveredAt: now,
                    lastSeenAt:   now,
                    updatedAt:    now,
                },
                {
                    channelId:    testChannelId2,
                    channelName:  'duplicate',
                    guildId:      createGuildId('456'),
                    isMuted:      false,
                    discoveredAt: now,
                    lastSeenAt:   now,
                    updatedAt:    now,
                },
            ];

            const duplicateRegistry = registryWith(duplicateChannels);

            // Should return first match
            const result = duplicateRegistry.resolveChannelId('#duplicate');
            expect(result).toBe(testChannelId);
        });
    });
});
