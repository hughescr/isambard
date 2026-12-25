import { describe, test, expect } from 'bun:test';
import {
    discordChannelCheckpointSchema,
    unreadMessageSchema,

    unreadOverviewSchema
} from '@/integrations/discord/inbox/types';
import { createChannelId, createGuildId } from '@/integrations/discord/types';

describe('discordChannelCheckpointSchema', () => {
    const validCheckpoint = {
        service:           'discord' as const,
        channelId:         createChannelId('123456789'),
        guildId:           createGuildId('987654321'),
        lastSeenAt:        '2025-01-24T10:00:00.000Z',
        lastSeenMessageId: '111222333',
        updatedAt:         '2025-01-24T10:00:00.000Z',
    };

    test('should accept valid checkpoint with all fields', () => {
        const result = discordChannelCheckpointSchema.safeParse(validCheckpoint);
        expect(result.success).toBe(true);
    });

    test('should accept checkpoint without optional lastSeenMessageId', () => {
        const { lastSeenMessageId: _lastSeenMessageId, ...checkpointWithoutMessage } = validCheckpoint;
        const result = discordChannelCheckpointSchema.safeParse(checkpointWithoutMessage);
        expect(result.success).toBe(true);
    });

    test('should accept DM as guildId', () => {
        const dmCheckpoint = { ...validCheckpoint, guildId: 'DM' };
        const result = discordChannelCheckpointSchema.safeParse(dmCheckpoint);
        expect(result.success).toBe(true);
    });

    test('should reject invalid service literal', () => {
        const invalid = { ...validCheckpoint, service: 'slack' };
        const result = discordChannelCheckpointSchema.safeParse(invalid);
        expect(result.success).toBe(false);
    });

    test('should reject invalid datetime format for lastSeenAt', () => {
        const invalid = { ...validCheckpoint, lastSeenAt: 'not-a-datetime' };
        const result = discordChannelCheckpointSchema.safeParse(invalid);
        expect(result.success).toBe(false);
    });

    test('should reject invalid datetime format for updatedAt', () => {
        const invalid = { ...validCheckpoint, updatedAt: 'invalid-date' };
        const result = discordChannelCheckpointSchema.safeParse(invalid);
        expect(result.success).toBe(false);
    });

    test('should reject missing required field', () => {
        const { channelId: _channelId, ...missingChannelId } = validCheckpoint;
        const result = discordChannelCheckpointSchema.safeParse(missingChannelId);
        expect(result.success).toBe(false);
    });

    test('should accept checkpoint without handled (old items load unchanged)', () => {
        const result = discordChannelCheckpointSchema.safeParse(validCheckpoint);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.handled).toBeUndefined();
        }
    });

    test('should accept checkpoint with handled watermark', () => {
        const withHandled = {
            ...validCheckpoint,
            handled: {
                messageId: '222333444',
                at:        '2025-01-24T10:05:00.000Z',
            },
        };
        const result = discordChannelCheckpointSchema.safeParse(withHandled);
        expect(result.success).toBe(true);
        if(result.success) {
            expect(result.data.handled).toEqual(withHandled.handled);
        }
    });

    test('should reject handled with invalid messageId snowflake', () => {
        const invalid = {
            ...validCheckpoint,
            handled: { messageId: 'not-a-snowflake', at: '2025-01-24T10:05:00.000Z' },
        };
        const result = discordChannelCheckpointSchema.safeParse(invalid);
        expect(result.success).toBe(false);
    });

    test('should reject handled with invalid at datetime', () => {
        const invalid = {
            ...validCheckpoint,
            handled: { messageId: '222333444', at: 'not-a-datetime' },
        };
        const result = discordChannelCheckpointSchema.safeParse(invalid);
        expect(result.success).toBe(false);
    });
});

describe('inbox schema metadata', () => {
    test.each([
        [discordChannelCheckpointSchema, 'Last-seen checkpoint for a Discord channel'],
        [unreadMessageSchema, 'Single unread message from a Discord channel'],

        [unreadOverviewSchema, 'Overview of unread messages across all channels'],
    ])('preserves the public description %s', (schema, description) => {
        expect(schema.description).toBe(description);
    });
});

describe('unreadMessageSchema', () => {
    const validMessage = {
        id:          '123456789',
        channelId:   createChannelId('987654321'),
        channelName: 'general',
        guildId:     createGuildId('111222333'),
        author:      'TestUser',
        content:     'Hello, world!',
        timestamp:   '2025-01-24T10:00:00.000Z',
        isRead:      false,
    };

    test('should accept valid unread message', () => {
        const result = unreadMessageSchema.safeParse(validMessage);
        expect(result.success).toBe(true);
    });

    test('should accept DM as guildId', () => {
        const dmMessage = { ...validMessage, guildId: 'DM' };
        const result = unreadMessageSchema.safeParse(dmMessage);
        expect(result.success).toBe(true);
    });

    test('should accept empty content string', () => {
        const emptyContent = { ...validMessage, content: '' };
        const result = unreadMessageSchema.safeParse(emptyContent);
        expect(result.success).toBe(true);
    });

    test('should reject empty channelName', () => {
        const invalid = { ...validMessage, channelName: '' };
        const result = unreadMessageSchema.safeParse(invalid);
        expect(result.success).toBe(false);
        if(!result.success) {
            expect(result.error.issues[0]?.message).toBe('Channel name cannot be empty');
        }
    });

    test('should reject empty author', () => {
        const invalid = { ...validMessage, author: '' };
        const result = unreadMessageSchema.safeParse(invalid);
        expect(result.success).toBe(false);
        if(!result.success) {
            expect(result.error.issues[0]?.message).toContain('Author cannot be empty');
        }
    });

    test('should reject invalid timestamp format', () => {
        const invalid = { ...validMessage, timestamp: 'not-a-date' };
        const result = unreadMessageSchema.safeParse(invalid);
        expect(result.success).toBe(false);
    });

    test('should reject non-boolean isRead', () => {
        const invalid = { ...validMessage, isRead: 'true' };
        const result = unreadMessageSchema.safeParse(invalid);
        expect(result.success).toBe(false);
    });
});

describe('unreadOverviewSchema', () => {
    const validOverview = {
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

    test('should accept valid unread overview', () => {
        const result = unreadOverviewSchema.safeParse(validOverview);
        expect(result.success).toBe(true);
    });

    test('should accept zero total unread', () => {
        const zeroUnread = { totalUnread: 0, channels: [] };
        const result = unreadOverviewSchema.safeParse(zeroUnread);
        expect(result.success).toBe(true);
    });

    test('should reject negative total unread', () => {
        const invalid = { ...validOverview, totalUnread: -1 };
        const result = unreadOverviewSchema.safeParse(invalid);
        expect(result.success).toBe(false);
        if(!result.success) {
            expect(result.error.issues[0]?.message).toContain('Total unread cannot be negative');
        }
    });

    test('should accept empty channels array', () => {
        const emptyChannels = { totalUnread: 0, channels: [] };
        const result = unreadOverviewSchema.safeParse(emptyChannels);
        expect(result.success).toBe(true);
    });

    test('should reject channel with empty name', () => {
        const invalid = {
            totalUnread: 5,
            channels:    [
                {
                    channelId:    createChannelId('123456789'),
                    channelName:  '',
                    messageCount: 5,
                },
            ],
        };
        const result = unreadOverviewSchema.safeParse(invalid);
        expect(result.success).toBe(false);
        if(!result.success) {
            expect(result.error.issues[0]?.message).toContain('Channel name cannot be empty');
        }
    });

    test('should reject channel with negative message count', () => {
        const invalid = {
            totalUnread: 5,
            channels:    [
                {
                    channelId:    createChannelId('123456789'),
                    channelName:  'general',
                    messageCount: -1,
                },
            ],
        };
        const result = unreadOverviewSchema.safeParse(invalid);
        expect(result.success).toBe(false);
        if(!result.success) {
            expect(result.error.issues[0]?.message).toContain('Message count cannot be negative');
        }
    });
});

describe('inbox schema boundaries', () => {
    const unread = {
        id:          '123456789', channelId:   createChannelId('987654321'), channelName: 'general', guildId:     createGuildId('111222333'),
        author:      'TestUser', authorId:    '222333444', content:     'Hello', timestamp:   '2025-01-24T10:00:00.000Z', isRead:      false,
    };
    const overview = { totalUnread: 1, channels: [{ channelId: createChannelId('123456789'), channelName: 'general', messageCount: 1 }] };

    test.each([
        ['unread.channelName', unreadMessageSchema, unread, { channelName: 'x' }],
        ['unread.author', unreadMessageSchema, unread, { author: 'x' }],
    ])('accepts %s boundary value', (_name, schema, parent, override) => {
        expect(schema.safeParse({ ...parent, ...override }).success).toBe(true);
    });

    test.each([
        ['overview.channels[0].channelName', { channels: [{ ...overview.channels[0], channelName: 'x' }] }],
        ['overview.channels[0].messageCount zero', { channels: [{ ...overview.channels[0], messageCount: 0 }] }],
    ])('accepts %s boundary value', (_name, override) => {
        expect(unreadOverviewSchema.safeParse({ ...overview, ...override }).success).toBe(true);
    });
});
