import { describe, test, expect, mock, beforeEach, afterEach } from 'bun:test';
import type { Client, TextChannel, Message, Collection, User } from 'discord.js';
import { mockWithDiscordRetry } from '../../../../setup';
import { readerText } from '@/errors';
import { ErrorCode } from '@/errors/codes';
import {
    createMessageFetcher,
    ChannelNotAccessibleError,
    MessageFetchError
} from '@/integrations/discord/message-history/fetcher';
import { timestampToSnowflake } from '@/integrations/discord/message-history/snowflake';
import { createChannelId, createGuildId } from '@/integrations/discord/types';

/**
 * Creates an attachments map from an array of attachment objects.
 */
function buildAttachmentsMap(attachments: { url: string, name: string | null, contentType?: string | null }[]): Map<string, { url: string, name: string | null, contentType: string | null }> {
    const attachmentMap = new Map<string, { url: string, name: string | null, contentType: string | null }>();
    for(const [idx, att] of attachments.entries()) {
        attachmentMap.set(idx.toString(), {
            url:         att.url,
            name:        att.name,
            contentType: att.contentType ?? null,
        });
    }
    return attachmentMap;
}

/**
 * Creates a reactions map from an array of reaction objects.
 */
function buildReactionsMap(reactions: { emoji: string, count: number }[]): Map<string, { emoji: { toString: () => string }, count: number }> {
    const reactionsMap = new Map<string, { emoji: { toString: () => string }, count: number }>();
    for(const [idx, r] of reactions.entries()) {
        reactionsMap.set(idx.toString(), {
            emoji: { toString: () => r.emoji },
            count: r.count,
        });
    }
    return reactionsMap;
}

/**
 * Creates a mock Discord message for testing.
 */
function createMockMessage(overrides: {
    id:                 string
    content?:           string
    cleanContent?:      string
    channelId?:         string
    guildId?:           string | null
    authorId?:          string
    authorUsername?:    string
    authorDisplayName?: string
    createdAt?:         Date
    attachments?:       { url: string, name: string | null, contentType?: string | null }[]
    embeds?:            { title?: string | null, description?: string | null, url?: string | null }[]
    reactions?:         { emoji: string, count: number }[]
    replyToId?:         string | null
}): Message {
    const {
        id,
        content = 'Test message',
        cleanContent = content,
        channelId = '123456789012345678',
        guildId = '987654321098765432',
        authorId = '111111111111111111',
        authorUsername = 'testuser',
        authorDisplayName = 'Test User',
        createdAt = new Date('2025-01-15T12:00:00.000Z'),
        attachments = [],
        embeds = [],
        reactions = [],
        replyToId = null,
    } = overrides;

    // Create embeds array
    const embedsArray = embeds.map(e => ({
        title:       e.title ?? null,
        description: e.description ?? null,
        url:         e.url ?? null,
    }));

    return {
        id,
        content,
        cleanContent,
        channelId,
        guildId,
        author: {
            id:          authorId,
            username:    authorUsername,
            displayName: authorDisplayName,
        } as User,
        createdAt,
        attachments: {
            values: () => buildAttachmentsMap(attachments).values(),
        } as unknown as Collection<string, { url: string, name: string | null, contentType: string | null }>,
        embeds:    embedsArray,
        reactions: {
            cache: {
                values: () => buildReactionsMap(reactions).values(),
            },
        },
        reference: replyToId ? { messageId: replyToId } : null,
    } as unknown as Message;
}

/**
 * Creates a mock Discord client with channel access.
 */
function createMockClient(channels: Map<string, TextChannel | null>): Client {
    return {
        channels: {
            fetch: mock(async (channelId: string) => {
                if(!channels.has(channelId)) {
                    throw new Error(`Channel ${channelId} not found`);
                }
                return channels.get(channelId);
            }),
        },
    } as unknown as Client;
}

/**
 * Creates a mock text channel with message fetching.
 */
function createMockChannel(
    channelId: string,
    messages: Message[],
    fetchBehavior?: (options: { limit?: number, before?: string }) => Message[]
): TextChannel {
    const defaultFetchBehavior = (options: { limit?: number, before?: string }) => {
        const limit = options.limit ?? 100;
        let result = messages;

        if(options.before) {
            const beforeIdx = messages.findIndex(m => m.id === options.before);
            if(beforeIdx > 0) {
                result = messages.slice(0, beforeIdx);
            } else if(beforeIdx === -1) {
                // before snowflake is smaller than all messages, filter by snowflake comparison
                result = messages.filter(m => BigInt(m.id) < BigInt(options.before!));
            }
        }

        // Return messages in descending order (newest first) and limit
        return result.slice(-limit).toReversed();
    };

    const fetch = fetchBehavior ?? defaultFetchBehavior;

    const mockCollection = (msgs: Message[]): Collection<string, Message> => {
        const msgMap = new Map<string, Message>();
        for(const m of msgs) {
            msgMap.set(m.id, m);
        }
        return {
            values:            () => msgMap.values(),
            size:              msgMap.size,
            first:             () => (msgs.length > 0 ? msgs[0] : undefined),
            last:              () => (msgs.length > 0 ? msgs[msgs.length - 1] : undefined),
            [Symbol.iterator]: () => msgMap.values(),
        } as unknown as Collection<string, Message>;
    };

    return {
        id:          channelId,
        isTextBased: () => true,
        messages:    {
            fetch: mock(async (options: { limit?: number, before?: string } | string) => {
                // Handle single message fetch by ID
                if(typeof options === 'string') {
                    const msg = messages.find(m => m.id === options);
                    if(!msg) {
                        throw new Error(`Message ${options} not found`);
                    }
                    return msg;
                }
                const result = fetch(options);
                return mockCollection(result);
            }),
        },
    } as unknown as TextChannel;
}

describe('createMessageFetcher', () => {
    describe('fetchMessages', () => {
        describe('message transformation', () => {
            test('should transform message to DiscordSearchResult format', async () => {
                const message = createMockMessage({
                    id:                '100000000000000000',
                    content:           'Test content',
                    channelId:         '123456789012345678',
                    guildId:           '987654321098765432',
                    authorId:          '111111111111111111',
                    authorUsername:    'testuser',
                    authorDisplayName: 'Test User',
                    createdAt:         new Date('2025-01-15T12:00:00.000Z'),
                });

                const channel = createMockChannel('123456789012345678', [message]);
                const channels = new Map<string, TextChannel>([['123456789012345678', channel]]);
                const client = createMockClient(channels);

                const fetcher = createMessageFetcher(client);
                const result = await fetcher.fetchMessages({ channelId: '123456789012345678' });

                const searchResult = result.messages[0];
                expect(searchResult.id).toBe('100000000000000000');
                expect(searchResult.channelId).toBe(createChannelId('123456789012345678'));
                expect(searchResult.guildId).toBe(createGuildId('987654321098765432'));
                expect(searchResult.author.id).toBe('111111111111111111');
                expect(searchResult.author.username).toBe('testuser');
                expect(searchResult.author.displayName).toBe('Test User');
                expect(searchResult.content).toBe('Test content');
                expect(searchResult.timestamp).toBe('2025-01-15T12:00:00.000Z');
            });

            test.each([
                ['of the bot', '<@999999999999999999> hi', { id: '999999999999999999' }, true],
                ['of the bot, in the older form', '<@!999999999999999999> hi', { id: '999999999999999999' }, true],
                ['of another user', '<@111111111111111111> hi', { id: '999999999999999999' }, undefined],
                ['on a client that is not logged in', '<@999999999999999999> hi', null, undefined],
            ] as const)('gives the text with names in place of ids, and marks only a mention of the bot: a mention %s', async (_name, content, user, mentionsBot) => {
                const message = createMockMessage({ id: '100000000000000000', content, cleanContent: '@Someone hi' });
                const client = Object.assign(createMockClient(new Map([['123456789012345678', createMockChannel('123456789012345678', [message])]])), { user });
                const fetcher = createMessageFetcher(client);

                const { messages } = await fetcher.fetchMessages({ channelId: '123456789012345678' });
                const all = [...messages, await fetcher.fetchById('123456789012345678', message.id), ...await fetcher.fetchByIds('123456789012345678', [message.id])];

                expect(all.map(found => [found?.content, found?.mentionsBot])).toEqual(Array.from({ length: 3 }, () => ['@Someone hi', mentionsBot]));
            });

            test('should handle DM messages with null guildId', async () => {
                const message = createMockMessage({
                    id:      '100000000000000000',
                    guildId: null,
                });

                const channel = createMockChannel('123456789012345678', [message]);
                const channels = new Map<string, TextChannel>([['123456789012345678', channel]]);
                const client = createMockClient(channels);

                const fetcher = createMessageFetcher(client);
                const result = await fetcher.fetchMessages({ channelId: '123456789012345678' });

                expect(result.messages[0].guildId).toBeNull();
            });

            test('should NOT include contentType in attachment when attachment.contentType is null', async () => {
                // This test specifically targets the mutant that changes
                // `if(attachment.contentType)` to `if(true)` at line 92.
                const message = createMockMessage({
                    id:          '100000000000000000',
                    attachments: [
                        { url: 'https://cdn.discord.com/file.bin', name: 'file.bin', contentType: null },
                    ],
                });

                const channel = createMockChannel('123456789012345678', [message]);
                const channels = new Map<string, TextChannel>([['123456789012345678', channel]]);
                const client = createMockClient(channels);

                const fetcher = createMessageFetcher(client);
                const result = await fetcher.fetchMessages({ channelId: '123456789012345678' });

                expect(result.messages[0].attachments).toHaveLength(1);
                expect(result.messages[0].attachments[0]).toEqual({
                    url:      'https://cdn.discord.com/file.bin',
                    filename: 'file.bin',
                });
                expect('contentType' in result.messages[0].attachments[0]).toBe(false);
            });

            test('preserves the attachment filename from Discord', async () => {
                const message = createMockMessage({
                    id:          '100000000000000000',
                    attachments: [
                        { url: 'https://cdn.discord.com/file.bin', name: 'file.bin', contentType: 'application/octet-stream' },
                    ],
                });

                const channel = createMockChannel('123456789012345678', [message]);
                const channels = new Map<string, TextChannel>([['123456789012345678', channel]]);
                const client = createMockClient(channels);

                const fetcher = createMessageFetcher(client);
                const result = await fetcher.fetchMessages({ channelId: '123456789012345678' });

                expect(result.messages[0].attachments).toHaveLength(1);
                expect(result.messages[0].attachments[0].filename).toBe('file.bin');
                expect(result.messages[0].attachments[0].url).toBe('https://cdn.discord.com/file.bin');
                expect(result.messages[0].attachments[0].contentType).toBe('application/octet-stream');
            });

            test('preserves attachment order from Discord', async () => {
                const message = createMockMessage({
                    id:          '100000000000000007',
                    attachments: [
                        { url: 'https://cdn.discord.com/first.txt', name: 'first.txt' },
                        { url: 'https://cdn.discord.com/second.txt', name: 'second.txt' },
                    ],
                });
                const channel = createMockChannel('123456789012345678', [message]);
                const fetcher = createMessageFetcher(createMockClient(new Map<string, TextChannel>([['123456789012345678', channel]])));

                const result = await fetcher.fetchMessages({ channelId: '123456789012345678' });

                expect(result.messages[0]?.attachments.map(attachment => attachment.filename)).toEqual(['first.txt', 'second.txt']);
            });
        });

        test.each([
            { name: 'title only', embed: { title: 'My Embed Title', description: 'Description', url: null }, expected: { title: 'My Embed Title', description: 'Description' } },
            { name: 'URL only', embed: { title: null, description: 'Description', url: 'https://example.com/page' }, expected: { description: 'Description', url: 'https://example.com/page' } },
            { name: 'title and URL', embed: { title: 'Full Embed', description: 'Desc', url: 'https://example.com' }, expected: { title: 'Full Embed', description: 'Desc', url: 'https://example.com' } },
            { name: 'untrimmed description', embed: { description: '  spaced description  ' }, expected: { description: '  spaced description  ' } },
            { name: 'case-sensitive URL', embed: { url: 'https://example.com/Path/To-Page' }, expected: { url: 'https://example.com/Path/To-Page' } },
            { name: 'all fields absent', embed: {}, expected: {} },
        ])('transforms an embed with $name', async ({ embed, expected }) => {
            const channelId = '123456789012345678';
            const message = createMockMessage({ id: '100000000000000000', embeds: [embed] });
            const channel = createMockChannel(channelId, [message]);
            const fetcher = createMessageFetcher(createMockClient(new Map([[channelId, channel]])));

            const { messages } = await fetcher.fetchMessages({ channelId });

            expect(messages[0]?.embeds).toEqual([expected]);
        });

        describe('reaction transformation', () => {
            test('should include reactions when message has reactions', async () => {
                // Kills BlockStatement mutant on the reactions loop body — no test ever executed this code path
                const message = createMockMessage({
                    id:        '100000000000000003',
                    reactions: [
                        { emoji: '👍', count: 3 },
                        { emoji: '❤️', count: 1 },
                    ],
                });

                const channel = createMockChannel('123456789012345678', [message]);
                const channels = new Map<string, TextChannel>([['123456789012345678', channel]]);
                const client = createMockClient(channels);

                const fetcher = createMessageFetcher(client);
                const result = await fetcher.fetchMessages({ channelId: '123456789012345678' });

                expect(result.messages[0].reactions).toHaveLength(2);
                expect(result.messages[0].reactions[0].emoji).toBe('👍');
                expect(result.messages[0].reactions[0].count).toBe(3);
                expect(result.messages[0].reactions[1].emoji).toBe('❤️');
                expect(result.messages[0].reactions[1].count).toBe(1);
            });

            test('should have empty reactions array when no reactions', async () => {
                const message = createMockMessage({
                    id:        '100000000000000004',
                    reactions: [],
                });

                const channel = createMockChannel('123456789012345678', [message]);
                const channels = new Map<string, TextChannel>([['123456789012345678', channel]]);
                const client = createMockClient(channels);

                const fetcher = createMessageFetcher(client);
                const result = await fetcher.fetchMessages({ channelId: '123456789012345678' });

                expect(result.messages[0].reactions).toEqual([]);
            });
        });

        describe('reply reference transformation', () => {
            test('should include replyTo when message is a reply', async () => {
                // Kills BlockStatement mutant on if(message.reference?.messageId) body
                const message = createMockMessage({
                    id:        '100000000000000005',
                    replyToId: '999999999999999999',
                });

                const channel = createMockChannel('123456789012345678', [message]);
                const channels = new Map<string, TextChannel>([['123456789012345678', channel]]);
                const client = createMockClient(channels);

                const fetcher = createMessageFetcher(client);
                const result = await fetcher.fetchMessages({ channelId: '123456789012345678' });

                expect(result.messages[0].replyTo).toBe('999999999999999999');
            });

            test('should not have replyTo when message is not a reply', async () => {
                const message = createMockMessage({
                    id:        '100000000000000006',
                    replyToId: null,
                });

                const channel = createMockChannel('123456789012345678', [message]);
                const channels = new Map<string, TextChannel>([['123456789012345678', channel]]);
                const client = createMockClient(channels);

                const fetcher = createMessageFetcher(client);
                const result = await fetcher.fetchMessages({ channelId: '123456789012345678' });

                expect(result.messages[0].replyTo).toBeUndefined();
            });
        });

        describe('pagination', () => {
            const idAt = (index: number) => (100_000_000_000_000_000n + BigInt(index)).toString();

            test.each([
                { name: 'an empty result with limit zero', available: 0, limit: 0, first: 0, count: 0, capped: false, calls: [{ limit: 1 }] },
                { name: 'a short page', available: 99, limit: undefined, first: 0, count: 99, capped: false, calls: [{ limit: 100 }] },
                { name: 'an exact cap', available: 2, limit: 2, first: 0, count: 2, capped: true, calls: [{ limit: 2 }] },
                { name: 'a cap below messages available', available: 50, limit: 10, first: 40, count: 10, capped: true, calls: [{ limit: 10 }] },
                { name: 'one slot remaining after a full page', available: 105, limit: 101, first: 4, count: 101, capped: true, calls: [{ limit: 100 }, { limit: 1, before: idAt(5) }] },
                { name: '25 slots remaining after a full page', available: 150, limit: 125, first: 25, count: 125, capped: true, calls: [{ limit: 100 }, { limit: 25, before: idAt(50) }] },
                { name: 'a short final page after a full page', available: 150, limit: undefined, first: 0, count: 150, capped: false, calls: [{ limit: 100 }, { limit: 100, before: idAt(50) }] },
                { name: 'an empty page after a full page', available: 100, limit: undefined, first: 0, count: 100, capped: false, calls: [{ limit: 100 }, { limit: 100, before: idAt(0) }] },
            ])('requests and collects $name', async ({ available, limit, first, count, capped, calls }) => {
                const channelId = '123456789012345678';
                const messages = Array.from({ length: available }, (_, index) => createMockMessage({ id: idAt(index), content: `Message ${index}` }));
                const fetchCalls: { limit?: number, before?: string }[] = [];
                const channel = createMockChannel(channelId, messages, (options) => {
                    fetchCalls.push(options);
                    const { before, limit: pageSize = 100 } = options;
                    const candidates = before === undefined ? messages : messages.filter(message => BigInt(message.id) < BigInt(before));
                    return candidates.slice(-pageSize).toReversed();
                });
                const fetcher = createMessageFetcher(createMockClient(new Map([[channelId, channel]])));

                const result = await fetcher.fetchMessages({ channelId, limit });

                expect(fetchCalls).toStrictEqual([...calls]);
                expect(result.messages.map(({ id, content }) => ({ id, content }))).toEqual(
                    Array.from({ length: count }, (_, index) => ({ id: idAt(first + index), content: `Message ${first + index}` }))
                );
                expect(result.limitReached).toBe(capped);
            });
        });

        describe('time range filtering', () => {
            test('uses the endTime snowflake as an exclusive upper bound on the first page', async () => {
                const channelId = '123456789012345678';
                const endTime = new Date('2025-01-15T00:00:00.000Z');
                const endSnowflake = timestampToSnowflake(endTime);
                const olderId = (BigInt(endSnowflake) - 1n).toString();
                const newerId = (BigInt(endSnowflake) + 1n).toString();
                const messages = [olderId, endSnowflake, newerId].map(id => createMockMessage({ id }));
                const channel = createMockChannel(channelId, messages);
                const fetcher = createMessageFetcher(createMockClient(new Map([[channelId, channel]])));

                const result = await fetcher.fetchMessages({ channelId, endTime });

                expect(channel.messages.fetch).toHaveBeenCalledTimes(1);
                expect(channel.messages.fetch).toHaveBeenCalledWith({ limit: 100, before: endSnowflake });
                expect(result.messages.map(message => message.id)).toEqual([olderId]);
                expect(result.limitReached).toBe(false);
            });

            test('should filter by startTime using snowflake conversion', async () => {
                const oldDate = new Date('2020-01-01T00:00:00.000Z');
                const newDate = new Date('2025-01-01T00:00:00.000Z');

                const oldSnowflake = timestampToSnowflake(oldDate);
                const newSnowflake = timestampToSnowflake(newDate);

                const messages = [
                    createMockMessage({ id: oldSnowflake, createdAt: oldDate, content: 'Old message' }),
                    createMockMessage({ id: newSnowflake, createdAt: newDate, content: 'New message' }),
                ];

                const channel = createMockChannel('123456789012345678', messages);
                const channels = new Map<string, TextChannel>([['123456789012345678', channel]]);
                const client = createMockClient(channels);

                const fetcher = createMessageFetcher(client);
                const result = await fetcher.fetchMessages({
                    channelId: '123456789012345678',
                    startTime: new Date('2024-01-01T00:00:00.000Z'),
                });

                expect(result.messages.map(m => m.id)).toEqual([newSnowflake]);
            });

            test('should include message when ID equals afterSnowflake exactly (boundary test)', async () => {
                const boundaryDate = new Date('2025-01-15T00:00:00.000Z');
                const boundarySnowflake = timestampToSnowflake(boundaryDate);

                const olderSnowflake = (BigInt(boundarySnowflake) - 1n).toString();
                const newerSnowflake = (BigInt(boundarySnowflake) + 1n).toString();

                const messages = [
                    createMockMessage({
                        id:        olderSnowflake,
                        content:   'Before boundary',
                        createdAt: new Date(boundaryDate.getTime() - 1000),
                    }),
                    createMockMessage({
                        id:        boundarySnowflake,
                        content:   'At boundary',
                        createdAt: boundaryDate,
                    }),
                    createMockMessage({
                        id:        newerSnowflake,
                        content:   'After boundary',
                        createdAt: new Date(boundaryDate.getTime() + 1000),
                    }),
                ];

                const channel = createMockChannel('123456789012345678', messages, (options) => {
                    let result = [...messages];
                    if(options.before) {
                        result = messages.filter(m => BigInt(m.id) < BigInt(options.before!));
                    }
                    return result.toReversed();
                });

                const channels = new Map<string, TextChannel>([['123456789012345678', channel]]);
                const client = createMockClient(channels);

                const fetcher = createMessageFetcher(client);
                const result = await fetcher.fetchMessages({
                    channelId: '123456789012345678',
                    startTime: boundaryDate,
                });

                expect(result.messages.some(m => m.id === boundarySnowflake)).toBe(true);
                expect(result.messages.some(m => m.id === newerSnowflake)).toBe(true);
                expect(result.messages.some(m => m.id === olderSnowflake)).toBe(false);
            });

            test('should stop pagination loop when shouldStop is set to true by processBatch', async () => {
                // This test specifically targets the mutant that changes `shouldStop = true` to
                // `shouldStop = false` at line 219.
                const boundaryDate = new Date('2025-01-15T00:00:00.000Z');
                const boundarySnowflake = timestampToSnowflake(boundaryDate);

                const messages: Message[] = [];

                for(let i = 0; i < 50; i++) {
                    const snowflake = (BigInt(boundarySnowflake) - BigInt(50 - i)).toString();
                    messages.push(createMockMessage({
                        id:        snowflake,
                        content:   `Before ${i}`,
                        createdAt: new Date(boundaryDate.getTime() - (50 - i) * 1000),
                    }));
                }

                for(let i = 0; i < 50; i++) {
                    const snowflake = (BigInt(boundarySnowflake) + BigInt(i)).toString();
                    messages.push(createMockMessage({
                        id:        snowflake,
                        content:   `After ${i}`,
                        createdAt: new Date(boundaryDate.getTime() + i * 1000),
                    }));
                }

                let fetchCallCount = 0;
                const channel = createMockChannel('123456789012345678', messages, (options) => {
                    fetchCallCount++;
                    const limit = options.limit ?? 100;
                    let result = [...messages];

                    if(options.before) {
                        result = messages.filter(m => BigInt(m.id) < BigInt(options.before!));
                    }

                    return result.slice(-limit).toReversed();
                });

                const channels = new Map<string, TextChannel>([['123456789012345678', channel]]);
                const client = createMockClient(channels);

                const fetcher = createMessageFetcher(client);
                const result = await fetcher.fetchMessages({
                    channelId: '123456789012345678',
                    startTime: boundaryDate,
                });

                expect(result.messages).toHaveLength(50);
                expect(fetchCallCount).toBe(1);
            });
        });

        describe('error handling', () => {
            /** A client whose channel fetch or, for `messages`, whose message fetch rejects with `error`. */
            function rejectingClient(stage: 'channel' | 'messages', error: unknown): Client {
                const reject = mock(async () => {
                    throw error;
                });
                return {
                    channels: {
                        fetch: stage === 'channel' ? reject : mock(async () => ({ isTextBased: () => true, messages: { fetch: reject } })),
                    },
                } as unknown as Client;
            }

            const stages = ['channel', 'messages'] as const;

            test.each(stages.flatMap(stage => [
                [stage, 'unknown channel', 10_003],
                [stage, 'missing access', 50_001],
                [stage, 'missing permissions', 50_013],
            ] as const))('%s fetch: %s means that the channel is not accessible', async (stage, message, code) => {
                const error = Object.assign(new Error(message), { code });
                const fetcher = createMessageFetcher(rejectingClient(stage, error));

                await expect(fetcher.fetchMessages({ channelId: '123456789012345678' })).rejects.toMatchObject({
                    name: 'ChannelNotAccessibleError', context: { channelId: '123456789012345678' }, cause: error,
                });
            });

            test.each(stages.flatMap(stage => [
                [stage, 'network', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }), 'read ECONNRESET'],
                [stage, 'rate limit', Object.assign(new Error('Too Many Requests'), { status: 429 }), 'Too Many Requests'],
                [stage, 'other Discord', Object.assign(new Error('Unknown Message'), { code: 10_008 }), 'Unknown Message'],
                [stage, 'undefined', undefined, 'Unknown error'],
                [stage, 'null', null, 'Unknown error'],
            ] as const))('%s fetch: a %s failure is a MessageFetchError with its cause', async (stage, _name, error, reason) => {
                const fetcher = createMessageFetcher(rejectingClient(stage, error));

                const failure = await fetcher.fetchMessages({ channelId: '123456789012345678' }).catch((error_: unknown) => error_) as Error;

                expect(failure).toBeInstanceOf(MessageFetchError);
                expect(failure.message).toBe('Failed to fetch messages from channel 123456789012345678');
                expect(readerText(failure)).toBe(`Failed to fetch messages from channel 123456789012345678: ${reason}`);
                expect(failure.cause).toBe(error);
            });

            test('a channel that is not text-based is not accessible', async () => {
                const client = { channels: { fetch: mock(async () => ({ isTextBased: () => false })) } } as unknown as Client;

                await expect(createMessageFetcher(client).fetchMessages({ channelId: '123456789012345678' })).rejects.toBeInstanceOf(ChannelNotAccessibleError);
            });

            test.each([
                ['fetchById', (client: Client) => createMessageFetcher(client).fetchById('123456789012345678', '1')],
                ['fetchByIds', (client: Client) => createMessageFetcher(client).fetchByIds('123456789012345678', ['1'])],
            ] as const)('%s reports a failed channel fetch with its cause too', async (_name, fetch) => {
                const error = new Error('socket hang up');

                await expect(fetch(rejectingClient('channel', error))).rejects.toMatchObject({ name: 'MessageFetchError', cause: error });
            });

            test('should throw ChannelNotAccessibleError when channel fetch returns null', async () => {
                const channels = new Map<string, TextChannel | null>([['123456789012345678', null]]);
                const client = createMockClient(channels);

                const fetcher = createMessageFetcher(client);

                await expect(fetcher.fetchMessages({ channelId: '123456789012345678' })).rejects.toBeInstanceOf(ChannelNotAccessibleError);
            });

            test('should preserve the original ChannelNotAccessibleError from channel access', async () => {
                const expected = new ChannelNotAccessibleError('123456789012345678');
                const client = {
                    channels: {
                        fetch: mock(async () => {
                            throw expected;
                        }),
                    },
                } as unknown as Client;
                const fetcher = createMessageFetcher(client);

                await expect(fetcher.fetchMessages({ channelId: '123456789012345678' })).rejects.toBe(expected);
            });

            test('should preserve ChannelNotAccessibleError raised while fetching a message page', async () => {
                const expected = new ChannelNotAccessibleError('123456789012345678');
                const channel = {
                    id:          '123456789012345678',
                    isTextBased: () => true,
                    messages:    { fetch: mock(async () => { throw expected; }) },
                } as unknown as TextChannel;
                const client = createMockClient(new Map<string, TextChannel>([['123456789012345678', channel]]));
                const fetcher = createMessageFetcher(client);

                await expect(fetcher.fetchMessages({ channelId: '123456789012345678' })).rejects.toBe(expected);
            });

            test('should use "Unknown error" as reason when non-Error value is thrown', async () => {
                const channel = {
                    id:          '123456789012345678',
                    isTextBased: () => true,
                    messages:    {
                        fetch: mock(async () => {
                            throw 'network failure';
                        }),
                    },
                } as unknown as TextChannel;

                const channels = new Map<string, TextChannel>([['123456789012345678', channel]]);
                const client = createMockClient(channels);

                const fetcher = createMessageFetcher(client);

                const attempt = fetcher.fetchMessages({ channelId: '123456789012345678' });

                await expect(attempt).rejects.toBeInstanceOf(MessageFetchError);
                expect(readerText(await attempt.catch((error: unknown) => error))).toBe('Failed to fetch messages from channel 123456789012345678: Unknown error');
            });

            test('wraps generic transport errors, whose text only the reader gets', async () => {
                const channel = {
                    id:          '123456789012345678',
                    isTextBased: () => true,
                    messages:    {
                        fetch: mock(async () => {
                            throw new Error('connection reset');
                        }),
                    },
                } as unknown as TextChannel;
                const fetcher = createMessageFetcher(createMockClient(new Map<string, TextChannel>([['123456789012345678', channel]])));

                const failure = await fetcher.fetchMessages({ channelId: '123456789012345678' }).catch((error: unknown) => error);
                expect(failure).toBeInstanceOf(MessageFetchError);
                expect((failure as MessageFetchError).context).toEqual({ channelId: '123456789012345678' });
                expect(readerText(failure)).toBe('Failed to fetch messages from channel 123456789012345678: connection reset');
            });
        });
    });

    describe('fetchById', () => {
        test('should fetch a single message by ID', async () => {
            const message = createMockMessage({
                id:      '100000000000000000',
                content: 'Specific message',
            });

            const channel = createMockChannel('123456789012345678', [message]);
            const channels = new Map<string, TextChannel>([['123456789012345678', channel]]);
            const client = createMockClient(channels);

            const fetcher = createMessageFetcher(client);
            const result = await fetcher.fetchById('123456789012345678', '100000000000000000');

            expect(result).not.toBeNull();
            expect(result!.id).toBe('100000000000000000');
            expect(result!.content).toBe('Specific message');
        });

        test('should return null when message not found', async () => {
            const channel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                messages:    {
                    fetch: mock(async () => {
                        throw Object.assign(new Error('Unknown Message'), { code: 10_008 });
                    }),
                },
            } as unknown as TextChannel;

            const channels = new Map<string, TextChannel>([['123456789012345678', channel]]);
            const client = createMockClient(channels);

            const fetcher = createMessageFetcher(client);
            const result = await fetcher.fetchById('123456789012345678', 'nonexistent');

            expect(result).toBeNull();
        });

        test.each([
            ['a network failure', new Error('socket hang up'), { name: 'MessageFetchError', message: 'Failed to fetch messages from channel 123456789012345678' }],
            ['lost access', Object.assign(new Error('Missing Access'), { code: 50_001 }), { name: 'ChannelNotAccessibleError' }],
            ['undefined', undefined, { name: 'MessageFetchError', message: 'Failed to fetch messages from channel 123456789012345678' }],
            ['null', null, { name: 'MessageFetchError', message: 'Failed to fetch messages from channel 123456789012345678' }],
        ])('reports %s instead of saying that the message does not exist', async (_name, error, expected) => {
            const channel = { isTextBased: () => true, messages: { fetch: mock().mockRejectedValue(error) } } as unknown as TextChannel;
            const fetcher = createMessageFetcher(createMockClient(new Map([['123456789012345678', channel]])));

            await expect(fetcher.fetchById('123456789012345678', '1')).rejects.toMatchObject({ ...expected, cause: error });
        });
    });

    describe('fetchByIds', () => {
        test('should fetch multiple messages in batch', async () => {
            const messages = [
                createMockMessage({ id: '100000000000000001', content: 'First message' }),
                createMockMessage({ id: '100000000000000002', content: 'Second message' }),
                createMockMessage({ id: '100000000000000003', content: 'Third message' }),
            ];

            const channel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                messages:    {
                    fetch: mock(async (messageId: string) => {
                        const msg = messages.find(m => m.id === messageId);
                        if(!msg) {
                            throw new Error('Not found');
                        }
                        return msg;
                    }),
                },
            } as unknown as TextChannel;

            const channels = new Map<string, TextChannel>([['123456789012345678', channel]]);
            const client = createMockClient(channels);

            const fetcher = createMessageFetcher(client);
            const result = await fetcher.fetchByIds('123456789012345678', ['100000000000000001', '100000000000000002', '100000000000000003']);

            expect(result).toHaveLength(3);
            expect(result[0].content).toBe('First message');
            expect(result[1].content).toBe('Second message');
            expect(result[2].content).toBe('Third message');
        });

        test('should return immediately for no IDs without fetching a channel', async () => {
            const client = createMockClient(new Map());
            const fetcher = createMessageFetcher(client);
            await expect(fetcher.fetchByIds('123456789012345678', [])).resolves.toEqual([]);
            expect(client.channels.fetch).not.toHaveBeenCalled();
        });

        test('should filter out messages that fail to fetch (missing IDs)', async () => {
            const messages = [
                createMockMessage({ id: '100000000000000001', content: 'First message' }),
                createMockMessage({ id: '100000000000000002', content: 'Second message' }),
            ];

            const channel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                messages:    {
                    fetch: mock(async (messageId: string) => {
                        const msg = messages.find(m => m.id === messageId);
                        if(!msg) {
                            throw new Error('Not found');
                        }
                        return msg;
                    }),
                },
            } as unknown as TextChannel;

            const channels = new Map<string, TextChannel>([['123456789012345678', channel]]);
            const client = createMockClient(channels);

            const fetcher = createMessageFetcher(client);
            const result = await fetcher.fetchByIds('123456789012345678', ['100000000000000001', '100000000000000002', '100000000000000003']);

            expect(result).toHaveLength(2);
            expect(result[0].content).toBe('First message');
            expect(result[1].content).toBe('Second message');
        });

        test('bounds fetchByIds to exactly 5 concurrent in-flight fetches', async () => {
            // Targets the mapBounded concurrency literal (5) at fetcher.ts:305 — with 6
            // ids requested, the number of fetch calls made before any resolves reveals
            // the concurrency bound: 5 (correct), 6/4 (off-by-one), or 1 (0 collapsed by
            // mapBounded's Math.max(1, concurrency) guard).
            const messageIds = Array.from({ length: 6 }, (_, i) => (100_000_000_000_000_000n + BigInt(i)).toString());
            const messages = messageIds.map(id => createMockMessage({ id }));

            let callCount = 0;
            const resolvers: (() => void)[] = [];
            const channel = {
                id:          '123456789012345678',
                isTextBased: () => true,
                messages:    {
                    fetch: mock((messageId: string) => {
                        callCount++;
                        return new Promise<Message>((resolve) => {
                            resolvers.push(() => resolve(messages.find(m => m.id === messageId)!));
                        });
                    }),
                },
            } as unknown as TextChannel;

            const channels = new Map<string, TextChannel>([['123456789012345678', channel]]);
            const client = createMockClient(channels);
            const fetcher = createMessageFetcher(client);

            const resultPromise = fetcher.fetchByIds('123456789012345678', messageIds);

            // Flush enough microtask turns for the initial batch of workers to issue
            // every synchronously-dispatchable fetch call. Each fetch's promise stays
            // deliberately unresolved, so no further worker can start beyond this
            // point — the count is stable once reached, not a race.
            for(let i = 0; i < 20; i++) {
                // eslint-disable-next-line no-await-in-loop -- sequential microtask flush, not a real await-in-loop
                await Promise.resolve();
            }

            expect(callCount).toBe(5);

            while(resolvers.length > 0) {
                resolvers.shift()!();
                // eslint-disable-next-line no-await-in-loop -- sequential microtask flush drains one worker at a time
                await Promise.resolve();
            }

            const result = await resultPromise;
            expect(result).toHaveLength(6);
        });
    });
});

describe('ChannelNotAccessibleError', () => {
    test('should store channel ID and have correct error code', () => {
        const error = new ChannelNotAccessibleError('123456789012345678');
        expect(error).toBeInstanceOf(Error);
        expect(error.context.channelId).toBe('123456789012345678');
        expect(error.code).toBe(ErrorCode.CHANNEL_NOT_ACCESSIBLE);
    });
});

describe('MessageFetchError', () => {
    test('should store channel ID and reason with correct error code', () => {
        const error = new MessageFetchError('123456789012345678', 'Network timeout');
        expect(error).toBeInstanceOf(Error);
        expect(error.context.channelId).toBe('123456789012345678');
        expect(readerText(error)).toBe('Failed to fetch messages from channel 123456789012345678: Network timeout');
        expect(error.code).toBe(ErrorCode.MESSAGE_FETCH_ERROR);
    });
});

describe('createMessageFetcher retry', () => {
    beforeEach(() => {
        mockWithDiscordRetry.mockReset();
        mockWithDiscordRetry.mockImplementation(async <T>(
            operation: () => Promise<T>,
            _options?: unknown
        ): Promise<T> => {
            try {
                return await operation();
            } catch (error) {
                if((error as { code?: string }).code === 'ECONNRESET') {
                    return operation();
                }
                throw error;
            }
        });
    });

    afterEach(() => {
        mockWithDiscordRetry.mockReset();
        mockWithDiscordRetry.mockImplementation(async <T>(
            operation: () => Promise<T>,
            _options?: unknown
        ): Promise<T> => operation());
    });

    test('retries a transiently failing batch fetch for the requested id', async () => {
        const messages = [createMockMessage({ id: '100000000000000001', content: 'Retried message' })];

        let callCount = 0;
        const channel = {
            id:          '123456789012345678',
            isTextBased: () => true,
            messages:    {
                fetch: mock(async (messageId: string) => {
                    callCount++;
                    if(callCount === 1) {
                        throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
                    }
                    const msg = messages.find(m => m.id === messageId);
                    if(!msg) {
                        throw new Error('Not found');
                    }
                    return msg;
                }),
            },
        } as unknown as TextChannel;

        const channels = new Map<string, TextChannel>([['123456789012345678', channel]]);
        const client = createMockClient(channels);
        const fetcher = createMessageFetcher(client);

        const result = await fetcher.fetchByIds('123456789012345678', ['100000000000000001']);

        expect(callCount).toBe(2);
        expect(result).toHaveLength(1);
        expect(result[0].content).toBe('Retried message');
    });
});
