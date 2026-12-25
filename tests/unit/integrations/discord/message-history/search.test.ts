import { describe, test, expect, mock, beforeEach, afterEach, jest } from 'bun:test';
import { mockLogger } from '../../../../setup';
import type { MessageFetcher } from '@/integrations/discord/message-history/fetcher';
import {
    createMessageSearchService,
    type MessageSearchService
} from '@/integrations/discord/message-history/search';
import type { MessageSummarizer } from '@/integrations/discord/message-history/summarizer';
import type { DiscordSearchResult } from '@/integrations/discord/message-history/types';
import { createChannelId, createGuildId } from '@/integrations/discord/types';

/**
 * Creates a mock Discord search result for testing.
 */
function createMockSearchResult(overrides: Partial<{
    id:                string
    channelId:         string
    guildId:           string | null
    authorId:          string
    authorUsername:    string
    authorDisplayName: string
    content:           string
    timestamp:         string
}> = {}): DiscordSearchResult {
    // Handle guildId: null if explicitly set, otherwise null
    let guildId = null;
    if(overrides.guildId !== null && overrides.guildId !== undefined) {
        guildId = createGuildId(overrides.guildId);
    }

    return {
        id:        overrides.id ?? '100000000000000000',
        channelId: createChannelId(overrides.channelId ?? '123456789012345678'),
        guildId,
        author:    {
            id:          overrides.authorId ?? '111111111111111111',
            username:    overrides.authorUsername ?? 'testuser',
            displayName: overrides.authorDisplayName ?? 'Test User',
        },
        content:     overrides.content ?? 'Test message content',
        timestamp:   overrides.timestamp ?? '2025-01-15T12:00:00.000Z',
        attachments: [],
        embeds:      [],
        reactions:   [],
    };
}

describe('createMessageSearchService', () => {
    let mockFetcher: MessageFetcher;
    let mockSummarizer: MessageSummarizer;
    let service: MessageSearchService;

    const testChannelId = '123456789012345678';

    beforeEach(() => {
        // Use fake timers to prevent timing-related race conditions
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2025-01-20T12:00:00.000Z'));

        mockFetcher = {
            fetchMessages: mock(() => Promise.resolve({ messages: [], limitReached: false })),
            fetchById:     mock(() => Promise.resolve(null)),
            fetchByIds:    mock(() => Promise.resolve([])),
        };

        mockSummarizer = {
            summarizeMessageBatch: mock(() => Promise.resolve([])),
        };

        service = createMessageSearchService({
            fetcher:    mockFetcher,
            summarizer: mockSummarizer,
        });
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    describe('searchMessages', () => {
        describe('fetcher integration', () => {
            test('should fetch messages from Discord API', async () => {
                const fetchedMessage = createMockSearchResult({
                    id:        '100000000000000001',
                    content:   'Fetched content',
                    timestamp: '2025-01-15T12:00:00.000Z',
                });

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages:     [fetchedMessage],
                        limitReached: false,
                    })
                );

                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                });

                expect(mockFetcher.fetchMessages).toHaveBeenCalled();
                expect(result.messages).toHaveLength(1);
                expect(result.messages[0].content).toBe('Fetched content');
            });

            test('should pass correct time range parameters to fetcher', async () => {
                const startTime = new Date('2025-01-10T00:00:00.000Z');
                const endTime = new Date('2025-01-15T00:00:00.000Z');

                const fetchedMessage = createMockSearchResult({
                    id:        '100000000000000001',
                    content:   'Fetched content',
                    timestamp: startTime.toISOString(),
                });

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages:     [fetchedMessage],
                        limitReached: false,
                    })
                );

                await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                    startTime,
                    endTime,
                });

                expect(mockFetcher.fetchMessages).toHaveBeenCalled();
                expect(mockFetcher.fetchMessages).toHaveBeenCalledWith({
                    channelId: createChannelId(testChannelId),
                    startTime,
                    endTime,
                });
            });

            test('should handle multiple fetched messages', async () => {
                const now = new Date('2025-01-20T12:00:00.000Z');
                const olderTime = new Date('2025-01-15T00:00:00.000Z');
                const oldestTime = new Date('2025-01-10T00:00:00.000Z');

                const messages = [
                    createMockSearchResult({
                        id:        '100000000000000001',
                        content:   'Oldest message',
                        timestamp: oldestTime.toISOString(),
                    }),
                    createMockSearchResult({
                        id:        '100000000000000002',
                        content:   'Older message',
                        timestamp: olderTime.toISOString(),
                    }),
                ];

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages,
                        limitReached: false,
                    })
                );

                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                    startTime: oldestTime,
                    endTime:   now,
                });

                expect(result.messages).toHaveLength(2);
                expect(result.messages[0].content).toBe('Oldest message');
                expect(result.messages[1].content).toBe('Older message');
            });
        });

        describe('coverage metadata', () => {
            test('reports fetched count, filtered matches, and a reached fetch cap', async () => {
                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages: [
                            createMockSearchResult({ id: '100000000000000001', content: 'match one' }),
                            createMockSearchResult({ id: '100000000000000002', content: 'other' }),
                        ],
                        limitReached: true,
                    })
                );

                const result = await service.searchMessages({ channelId: createChannelId(testChannelId), query: 'match' });

                expect(result.metadata).toMatchObject({ coverage: 'limitReached', fetched: 2, matchedInFetched: 1 });
            });

            test('reports complete coverage when the fetch cap was not reached', async () => {
                const result = await service.searchMessages({ channelId: createChannelId(testChannelId) });

                expect(result.metadata.coverage).toBe('complete');
                expect(result.metadata.fetched).toBe(0);
                expect(result.metadata.matchedInFetched).toBe(0);
            });
        });

        describe('time range handling', () => {
            test('should use default time range of 7 days when not specified', async () => {
                await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                });

                const fetcherCall = (mockFetcher.fetchMessages as ReturnType<typeof mock>).mock.calls[0][0];
                const startTime = fetcherCall.startTime as Date;
                const endTime = fetcherCall.endTime as Date;

                const now = new Date('2025-01-20T12:00:00.000Z');
                const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

                // Allow 1 second tolerance for test execution time
                expect(Math.abs(endTime.getTime() - now.getTime())).toBeLessThan(1000);
                expect(Math.abs(startTime.getTime() - sevenDaysAgo.getTime())).toBeLessThan(1000);
            });

            test('should use provided startTime and endTime', async () => {
                const startTime = new Date('2025-01-01T00:00:00.000Z');
                const endTime = new Date('2025-01-10T00:00:00.000Z');

                await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                    startTime,
                    endTime,
                });

                const fetcherCall = (mockFetcher.fetchMessages as ReturnType<typeof mock>).mock.calls[0][0];

                expect(fetcherCall.startTime).toBe(startTime);
                expect(fetcherCall.endTime).toBe(endTime);
            });

            test('should include time range in response metadata', async () => {
                const startTime = new Date('2025-01-01T00:00:00.000Z');
                const endTime = new Date('2025-01-10T00:00:00.000Z');

                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                    startTime,
                    endTime,
                });

                expect(result.metadata.timeRange.start).toBe(startTime.toISOString());
                expect(result.metadata.timeRange.end).toBe(endTime.toISOString());
            });

            test('should allow custom default time range via options', async () => {
                const customService = createMessageSearchService({
                    fetcher:              mockFetcher,
                    summarizer:           mockSummarizer,
                    defaultTimeRangeDays: 3,
                });

                await customService.searchMessages({
                    channelId: createChannelId(testChannelId),
                });

                const fetcherCall = (mockFetcher.fetchMessages as ReturnType<typeof mock>).mock.calls[0][0];
                const startTime = fetcherCall.startTime as Date;
                const endTime = fetcherCall.endTime as Date;

                const diffDays = (endTime.getTime() - startTime.getTime()) / (24 * 60 * 60 * 1000);
                expect(Math.abs(diffDays - 3)).toBeLessThan(0.01);
            });
        });

        describe('text query filtering', () => {
            test('should filter messages by text query (case-insensitive)', async () => {
                const messages = [
                    createMockSearchResult({ id: '100000000000000001', content: 'Hello World' }),
                    createMockSearchResult({ id: '100000000000000002', content: 'Goodbye World' }),
                    createMockSearchResult({ id: '100000000000000003', content: 'HELLO again' }),
                ];

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages,
                        limitReached: false,
                    })
                );

                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                    query:     'hello',
                });

                expect(result.messages).toHaveLength(2);
                expect(result.messages.some(m => m.content === 'Hello World')).toBe(true);
                expect(result.messages.some(m => m.content === 'HELLO again')).toBe(true);
            });

            test('should match query occurring anywhere within content, not only at the start', async () => {
                const messages = [
                    createMockSearchResult({ id: '100000000000000001', content: 'Please say hello to the team' }),
                    createMockSearchResult({ id: '100000000000000002', content: 'Goodbye for now' }),
                ];

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages,
                        limitReached: false,
                    })
                );

                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                    query:     'hello',
                });

                expect(result.messages).toHaveLength(1);
                expect(result.messages[0].content).toBe('Please say hello to the team');
            });

            test('should include query in response metadata', async () => {
                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                    query:     'test query',
                });

                expect(result.metadata.query).toBe('test query');
            });

            test('should return all messages when no query provided', async () => {
                const messages = [
                    createMockSearchResult({ id: '100000000000000001', content: 'First' }),
                    createMockSearchResult({ id: '100000000000000002', content: 'Second' }),
                ];

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages,
                        limitReached: false,
                    })
                );

                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                });

                expect(result.messages).toHaveLength(2);
                expect(result.metadata.query).toBeUndefined();
            });

            test.each([
                {
                    description: 'when query is undefined',
                    query:       undefined,
                    messages:    [
                        { id: '100000000000000001', content: 'apple' },
                        { id: '100000000000000002', content: 'banana' },
                        { id: '100000000000000003', content: 'cherry' },
                        { id: '100000000000000004', content: 'date' },
                    ],
                },
                {
                    description: 'when query is empty string',
                    query:       '',
                    messages:    [
                        { id: '100000000000000001', content: 'alpha' },
                        { id: '100000000000000002', content: 'beta' },
                        { id: '100000000000000003', content: 'gamma' },
                    ],
                },
            ])('should NOT filter messages $description - all messages returned unfiltered', async ({ query, messages }) => {
                const fetchedMessages = messages.map(m => createMockSearchResult(m));

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages:     fetchedMessages,
                        limitReached: false,
                    })
                );

                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                    query,
                    limit:     100,
                });

                expect(result.messages).toHaveLength(messages.length);

                for(const [idx, msg] of messages.entries()) {
                    expect(result.messages[idx].content).toBe(msg.content);
                }
                if(query === '') {
                    expect(result.metadata.query).toBe('');
                }
            });
        });

        describe('author filtering', () => {
            const aliceId = '555555555555555555';

            function fetched(...messages: DiscordSearchResult[]): void {
                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockResolvedValue({ messages, limitReached: false });
            }

            test('keeps what the author wrote, not what mentions them', async () => {
                fetched(
                    createMockSearchResult({ id: '100000000000000001', authorUsername: 'bob', content: 'alice is late' }),
                    createMockSearchResult({ id: '100000000000000002', authorUsername: 'alice', content: 'on my way' }),
                    createMockSearchResult({ id: '100000000000000003', authorUsername: 'alice2', authorDisplayName: 'alice', content: 'someone else' })
                );

                const result = await service.searchMessages({ channelId: createChannelId(testChannelId), author: { username: 'alice' } });

                expect(result.messages.map(message => message.content)).toEqual(['on my way']);
                expect(result.metadata).toMatchObject({ fetched: 3, matchedInFetched: 1 });
            });

            test('ignores case and outer spaces in the user name, on both sides', async () => {
                fetched(
                    createMockSearchResult({ id: '100000000000000001', authorUsername: 'Alice' }),
                    createMockSearchResult({ id: '100000000000000002', authorUsername: 'bob' })
                );

                const result = await service.searchMessages({ channelId: createChannelId(testChannelId), author: { username: ' ALICE ' } });

                expect(result.messages.map(message => message.id)).toEqual(['100000000000000001']);
            });

            test('keeps a message without text or a file unless the caller skips those', async () => {
                fetched(createMockSearchResult({ id: '100000000000000001', content: '' }));

                const result = await service.searchMessages({ channelId: createChannelId(testChannelId) });

                expect(result.messages).toHaveLength(1);
            });

            test('goes by the id alone when it has one: finds a renamed author, not the new owner of the old name', async () => {
                fetched(
                    createMockSearchResult({ id: '100000000000000001', authorId: aliceId, authorUsername: 'alice.new', content: 'renamed' }),
                    createMockSearchResult({ id: '100000000000000002', authorUsername: 'alice', content: 'other account' })
                );

                const result = await service.searchMessages({ channelId: createChannelId(testChannelId), author: { username: 'alice', id: aliceId } });

                expect(result.messages.map(message => message.content)).toEqual(['renamed']);
            });

            test('applies before the limit, so other people\'s messages do not fill the page', async () => {
                fetched(
                    createMockSearchResult({ id: '100000000000000001', authorUsername: 'bob', content: 'first' }),
                    createMockSearchResult({ id: '100000000000000002', authorUsername: 'alice', content: 'second' })
                );

                const result = await service.searchMessages({ channelId: createChannelId(testChannelId), author: { username: 'alice' }, limit: 1 });

                expect(result.messages.map(message => message.content)).toEqual(['second']);
                expect(result.overflow).toBeUndefined();
            });

            test.each([
                ['newest', ['100000000000000003'], 'Older fetched messages were not returned; use searchMessages with startTime/endTime for summaries'],
                ['oldest', ['100000000000000001'], undefined],
            ] as const)('returns the %s page of the author\'s messages', async (keep, expectedIds, hint) => {
                fetched(
                    createMockSearchResult({ id: '100000000000000001', authorUsername: 'alice' }),
                    createMockSearchResult({ id: '100000000000000002', authorUsername: 'alice' }),
                    createMockSearchResult({ id: '100000000000000003', authorUsername: 'alice' }),
                    createMockSearchResult({ id: '100000000000000004', authorUsername: 'bob' })
                );

                const result = await service.searchMessages({ channelId: createChannelId(testChannelId), author: { username: 'alice' }, limit: 1, keep });

                expect(result.messages.map(message => message.id)).toEqual([...expectedIds]);
                expect(result.overflow).toMatchObject({ mode: keep === 'newest' ? 'count-only' : 'summarized', count: 2 });
                expect(result.overflow?.hint).toBe(hint);
                expect(mockSummarizer.summarizeMessageBatch).toHaveBeenCalledTimes(keep === 'newest' ? 0 : 1);
            });

            test('combines with a text query', async () => {
                fetched(
                    createMockSearchResult({ id: '100000000000000001', authorUsername: 'alice', content: 'lunch' }),
                    createMockSearchResult({ id: '100000000000000002', authorUsername: 'alice', content: 'dinner' }),
                    createMockSearchResult({ id: '100000000000000003', authorUsername: 'bob', content: 'lunch' })
                );

                const result = await service.searchMessages({ channelId: createChannelId(testChannelId), author: { username: 'alice' }, query: 'lunch' });

                expect(result.messages.map(message => message.id)).toEqual(['100000000000000001']);
            });
        });

        describe('limit and overflow handling', () => {
            test('should respect limit parameter', async () => {
                const messages = Array.from({ length: 15 }, (_, i) =>
                    createMockSearchResult({
                        id:      `10000000000000000${i}`,
                        content: `Message ${i}`,
                    }));

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages,
                        limitReached: false,
                    })
                );

                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                    limit:     5,
                });

                expect(result.messages).toHaveLength(5);
            });

            test('should keep the oldest page by default for inbox catch-up', async () => {
                const messages = Array.from({ length: 20 }, (_, i) =>
                    createMockSearchResult({
                        id:      `1000000000000000${String(i).padStart(4, '0')}`,
                        content: `Message ${i}`,
                    }));

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages,
                        limitReached: false,
                    })
                );

                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                    limit:     5,
                });

                expect(result.messages.map(message => message.id)).toEqual([
                    '10000000000000000000',
                    '10000000000000000001',
                    '10000000000000000002',
                    '10000000000000000003',
                    '10000000000000000004',
                ]);
            });

            test('should keep every message when newest page limit exceeds the fetched set', async () => {
                const messages = [
                    createMockSearchResult({ id: '100000000000000003', content: 'Third' }),
                    createMockSearchResult({ id: '100000000000000001', content: 'First' }),
                    createMockSearchResult({ id: '100000000000000002', content: 'Second' }),
                ];

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({ messages, limitReached: false })
                );

                const result = await service.getRecentMessages(testChannelId, 5);

                expect(result.messages.map(message => message.id)).toEqual([
                    '100000000000000001',
                    '100000000000000002',
                    '100000000000000003',
                ]);
                expect(result.overflow).toBeUndefined();
                expect(mockSummarizer.summarizeMessageBatch).not.toHaveBeenCalled();
            });

            test('should use default limit of 10 when not specified', async () => {
                const messages = Array.from({ length: 15 }, (_, i) =>
                    createMockSearchResult({
                        id:      `10000000000000000${i}`,
                        content: `Message ${i}`,
                    }));

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages,
                        limitReached: false,
                    })
                );

                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                });

                expect(result.messages).toHaveLength(10);
            });

            test('should allow custom default limit via options', async () => {
                const customService = createMessageSearchService({
                    fetcher:      mockFetcher,
                    summarizer:   mockSummarizer,
                    defaultLimit: 5,
                });

                const messages = Array.from({ length: 15 }, (_, i) =>
                    createMockSearchResult({
                        id:      `10000000000000000${i}`,
                        content: `Message ${i}`,
                    }));

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages,
                        limitReached: false,
                    })
                );

                const result = await customService.searchMessages({
                    channelId: createChannelId(testChannelId),
                });

                expect(result.messages).toHaveLength(5);
            });

            test('should generate overflow batch summaries for messages beyond limit', async () => {
                const messages = Array.from({ length: 15 }, (_, i) =>
                    createMockSearchResult({
                        id:      `10000000000000000${i}`,
                        content: `Message ${i}`,
                    }));

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages,
                        limitReached: false,
                    })
                );

                (mockSummarizer.summarizeMessageBatch as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve([{
                        startTimestamp: '2025-01-15T12:00:00.000Z',
                        endTimestamp:   '2025-01-15T12:05:00.000Z',
                        messageCount:   5,
                        authors:        ['testuser'],
                        synopsis:       'Batch summary',
                    }])
                );

                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                    limit:     10,
                });

                expect(result.overflow).toBeDefined();
                expect(result.overflow!.count).toBe(5);
                expect(('batchSummaries' in result.overflow! ? result.overflow.batchSummaries : undefined)).toEqual([{
                    startTimestamp: '2025-01-15T12:00:00.000Z',
                    endTimestamp:   '2025-01-15T12:05:00.000Z',
                    messageCount:   5,
                    authors:        ['testuser'],
                    synopsis:       'Batch summary',
                }]);
                expect(mockSummarizer.summarizeMessageBatch).toHaveBeenCalled();
            });

            test('should include matchedInFetched in metadata', async () => {
                const messages = Array.from({ length: 15 }, (_, i) =>
                    createMockSearchResult({
                        id:      `10000000000000000${i}`,
                        content: `Message ${i}`,
                    }));

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages,
                        limitReached: false,
                    })
                );

                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                    limit:     5,
                });

                expect(result.metadata.matchedInFetched).toBe(15);
            });

            test('should not have overflow when messages are within limit', async () => {
                const messages = Array.from({ length: 5 }, (_, i) =>
                    createMockSearchResult({
                        id:      `10000000000000000${i}`,
                        content: `Message ${i}`,
                    }));

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages,
                        limitReached: false,
                    })
                );

                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                    limit:     10,
                });

                expect(result.overflow).toBeUndefined();
            });

            test.each([
                {
                    description:    'when message count equals limit exactly',
                    messageCount:   10,
                    limit:          10,
                    expectOverflow: false,
                },
                {
                    description:           'when message count is one more than limit',
                    messageCount:          11,
                    limit:                 10,
                    expectOverflow:        true,
                    expectedOverflowCount: 1,
                },
            ])('should handle overflow boundary $description', async ({ messageCount, limit, expectOverflow, expectedOverflowCount }) => {
                const messages = Array.from({ length: messageCount }, (_, i) =>
                    createMockSearchResult({
                        id:      `10000000000000000${i}`,
                        content: `Message ${i}`,
                    }));

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages,
                        limitReached: false,
                    })
                );

                if(expectOverflow) {
                    (mockSummarizer.summarizeMessageBatch as ReturnType<typeof mock>).mockImplementation(() =>
                        Promise.resolve([{
                            startTimestamp: '2025-01-15T12:00:00.000Z',
                            endTimestamp:   '2025-01-15T12:05:00.000Z',
                            messageCount:   1,
                            authors:        ['testuser'],
                            synopsis:       'Batch summary',
                        }])
                    );
                }

                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                    limit,
                });

                expect(result.messages).toHaveLength(limit);
                if(expectOverflow) {
                    expect(result.overflow).toBeDefined();
                    expect(result.overflow!.count).toBe(expectedOverflowCount);
                    expect(mockSummarizer.summarizeMessageBatch).toHaveBeenCalled();
                } else {
                    expect(result.overflow).toBeUndefined();
                    expect(mockSummarizer.summarizeMessageBatch).not.toHaveBeenCalled();
                }
            });
        });

        describe('batch overflow summarization', () => {
            test('should return batch overflow summaries for search', async () => {
                const messages = Array.from({ length: 15 }, (_, i) =>
                    createMockSearchResult({
                        id:      `10000000000000000${i}`,
                        content: `Message ${i}`,
                    }));

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages,
                        limitReached: false,
                    })
                );

                (mockSummarizer.summarizeMessageBatch as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve([{
                        startTimestamp: '2025-01-15T12:00:00.000Z',
                        endTimestamp:   '2025-01-15T12:05:00.000Z',
                        messageCount:   5,
                        authors:        ['testuser'],
                        synopsis:       'Batch summary',
                    }])
                );

                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                    limit:     10,
                });

                expect(result.overflow?.count).toBe(5);
                expect((result.overflow && 'batchSummaries' in result.overflow ? result.overflow.batchSummaries : undefined)).toEqual([{
                    startTimestamp: '2025-01-15T12:00:00.000Z',
                    endTimestamp:   '2025-01-15T12:05:00.000Z',
                    messageCount:   5,
                    authors:        ['testuser'],
                    synopsis:       'Batch summary',
                }]);
                expect(mockSummarizer.summarizeMessageBatch).toHaveBeenCalled();
            });

            test('should cap overflow at 100 messages for batch summarization', async () => {
                const messages = Array.from({ length: 150 }, (_, i) =>
                    createMockSearchResult({
                        id:      `10000000000000000${i}`,
                        content: `Message ${i}`,
                    }));

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages,
                        limitReached: false,
                    })
                );

                (mockSummarizer.summarizeMessageBatch as ReturnType<typeof mock>).mockImplementation((msgs: DiscordSearchResult[]) =>
                    Promise.resolve([{
                        startTimestamp: '2025-01-15T12:00:00.000Z',
                        endTimestamp:   '2025-01-15T12:05:00.000Z',
                        messageCount:   msgs.length,
                        authors:        ['testuser'],
                        synopsis:       'Batch summary',
                    }])
                );

                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                    limit:     10,
                });

                expect(result.overflow).toBeDefined();
                expect(result.overflow!.count).toBe(140); // 150 - 10
                expect(('summarizedCount' in result.overflow! ? result.overflow.summarizedCount : undefined)).toBe(100);
                expect(result.overflow!.hint).toBe('Newer fetched matches beyond the summaries are not represented; narrow the time range to inspect them');

                // Summarizer should receive at most 100 messages
                const batchCall = (mockSummarizer.summarizeMessageBatch as ReturnType<typeof mock>).mock.calls[0];
                expect(batchCall[0]).toHaveLength(100);
            });

            test('should not set limitReached when overflow is within cap', async () => {
                const messages = Array.from({ length: 50 }, (_, i) =>
                    createMockSearchResult({
                        id:      `10000000000000000${i}`,
                        content: `Message ${i}`,
                    }));

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages,
                        limitReached: false,
                    })
                );

                (mockSummarizer.summarizeMessageBatch as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve([{
                        startTimestamp: '2025-01-15T12:00:00.000Z',
                        endTimestamp:   '2025-01-15T12:05:00.000Z',
                        messageCount:   40,
                        authors:        ['testuser'],
                        synopsis:       'Batch summary',
                    }])
                );

                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                    limit:     10,
                });

                expect(result.overflow).toBeDefined();
                expect(('summarizedCount' in result.overflow! ? result.overflow.summarizedCount : undefined)).toBe(40);
                expect(result.overflow!.hint).toBeUndefined();
            });

            test('should not set limitReached when overflow is exactly MAX_OVERFLOW_FOR_SUMMARY (100)', async () => {
                // 110 messages with limit 10 = exactly 100 overflow
                const messages = Array.from({ length: 110 }, (_, i) =>
                    createMockSearchResult({
                        id:      `10000000000000000${i}`,
                        content: `Message ${i}`,
                    }));

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages,
                        limitReached: false,
                    })
                );

                (mockSummarizer.summarizeMessageBatch as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve([{
                        startTimestamp: '2025-01-15T12:00:00.000Z',
                        endTimestamp:   '2025-01-15T12:05:00.000Z',
                        messageCount:   100,
                        authors:        ['testuser'],
                        synopsis:       'Batch summary',
                    }])
                );

                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                    limit:     10,
                });

                expect(result.overflow).toBeDefined();
                expect(result.overflow!.count).toBe(100);
                expect(('summarizedCount' in result.overflow! ? result.overflow.summarizedCount : undefined)).toBe(100);
                expect(result.overflow!.hint).toBeUndefined();
                expect(('batchSummaries' in result.overflow! ? result.overflow.batchSummaries : undefined)).toEqual([{
                    startTimestamp: '2025-01-15T12:00:00.000Z',
                    endTimestamp:   '2025-01-15T12:05:00.000Z',
                    messageCount:   100,
                    authors:        ['testuser'],
                    synopsis:       'Batch summary',
                }]);
            });

            test('should set limitReached when overflow is exactly one more than cap (101)', async () => {
                // 111 messages with limit 10 = 101 overflow (just over cap)
                const messages = Array.from({ length: 111 }, (_, i) =>
                    createMockSearchResult({
                        id:      `10000000000000000${i}`,
                        content: `Message ${i}`,
                    }));

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages,
                        limitReached: false,
                    })
                );

                (mockSummarizer.summarizeMessageBatch as ReturnType<typeof mock>).mockImplementation((msgs: DiscordSearchResult[]) =>
                    Promise.resolve([{
                        startTimestamp: '2025-01-15T12:00:00.000Z',
                        endTimestamp:   '2025-01-15T12:05:00.000Z',
                        messageCount:   msgs.length,
                        authors:        ['testuser'],
                        synopsis:       'Batch summary',
                    }])
                );

                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                    limit:     10,
                });

                expect(result.overflow).toBeDefined();
                expect(result.overflow!.count).toBe(101);
                expect(('summarizedCount' in result.overflow! ? result.overflow.summarizedCount : undefined)).toBe(100);
                expect(result.overflow!.hint).toBe('Newer fetched matches beyond the summaries are not represented; narrow the time range to inspect them');

                // Should cap at 100 messages sent to summarizer
                const batchCall = (mockSummarizer.summarizeMessageBatch as ReturnType<typeof mock>).mock.calls[0];
                expect(batchCall[0]).toHaveLength(100);
            });
        });

        describe('message ordering', () => {
            test('should return messages sorted chronologically (oldest first)', async () => {
                // Create messages in random order
                const messages = [
                    createMockSearchResult({ id: '100000000000000003', content: 'Third' }),
                    createMockSearchResult({ id: '100000000000000001', content: 'First' }),
                    createMockSearchResult({ id: '100000000000000002', content: 'Second' }),
                ];

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages,
                        limitReached: false,
                    })
                );

                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                });

                expect(result.messages[0].content).toBe('First');
                expect(result.messages[1].content).toBe('Second');
                expect(result.messages[2].content).toBe('Third');
            });

            test('should not mutate the fetched message array while sorting', async () => {
                const messages = [
                    createMockSearchResult({ id: '100000000000000003', content: 'Third' }),
                    createMockSearchResult({ id: '100000000000000001', content: 'First' }),
                    createMockSearchResult({ id: '100000000000000002', content: 'Second' }),
                ];
                const originalOrder = messages.map(message => message.id);

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({ messages, limitReached: false })
                );

                await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                });

                expect(messages.map(message => message.id)).toEqual(originalOrder);
            });
        });

        describe('empty results', () => {
            test('should return empty array when no messages found', async () => {
                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                });

                expect(result.messages).toHaveLength(0);
                expect(result.overflow).toBeUndefined();
                expect(result.metadata.matchedInFetched).toBe(0);
            });

            test('should return empty array when query matches nothing', async () => {
                const messages = [
                    createMockSearchResult({ id: '100000000000000001', content: 'Hello World' }),
                ];

                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.resolve({
                        messages,
                        limitReached: false,
                    })
                );

                const result = await service.searchMessages({
                    channelId: createChannelId(testChannelId),
                    query:     'nonexistent',
                });

                expect(result.messages).toHaveLength(0);
                expect(result.metadata.matchedInFetched).toBe(0);
            });
        });

        describe('error propagation', () => {
            test('should propagate fetcher errors', async () => {
                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                    Promise.reject(new Error('Fetcher error'))
                );

                await expect(
                    service.searchMessages({ channelId: createChannelId(testChannelId) })
                ).rejects.toThrow('Fetcher error');
            });
        });

        describe('newer matches without summaries', () => {
            const countOnly = {
                mode:  'count-only' as const,
                count: 2,
                hint:  'Newer fetched matches were not returned; narrow the time range to inspect them',
            };

            beforeEach(() => {
                (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockResolvedValue({
                    messages:     ['1', '2', '3'].map(digit => createMockSearchResult({ id: `10000000000000000${digit}` })),
                    limitReached: false,
                });
                mockLogger.warn.mockClear();
            });

            test('a failed summary leaves the messages and the count', async () => {
                const error = new Error('Summarizer error');
                (mockSummarizer.summarizeMessageBatch as ReturnType<typeof mock>).mockRejectedValue(error);

                const result = await service.searchMessages({ channelId: createChannelId(testChannelId), limit: 1 });

                expect(result.messages.map(message => message.id)).toEqual(['100000000000000001']);
                expect(result.overflow).toEqual(countOnly);
                expect(mockLogger.warn).toHaveBeenCalledTimes(1);
                expect(mockLogger.warn).toHaveBeenCalledWith(
                    { err: error, channelId: createChannelId(testChannelId), count: 2 },
                    'Discord search could not summarize the messages it left out'
                );
            });

            test('a caller that does not use the summaries causes none', async () => {
                const result = await service.searchMessages({ channelId: createChannelId(testChannelId), limit: 1, summarizeOverflow: false });

                expect(result.messages.map(message => message.id)).toEqual(['100000000000000001']);
                expect(result.overflow).toEqual(countOnly);
                expect(mockSummarizer.summarizeMessageBatch).not.toHaveBeenCalled();
                expect(mockLogger.warn).not.toHaveBeenCalled();
            });

            test('a caller that asks for the summaries gets them', async () => {
                const result = await service.searchMessages({ channelId: createChannelId(testChannelId), limit: 1, summarizeOverflow: true });

                expect(result.overflow).toEqual({ mode: 'summarized', count: 2, batchSummaries: [], summarizedCount: 2 });
            });
        });
    });

    describe('getRecentMessages', () => {
        test.each([
            {
                description: 'with limit parameter',
                limit:       5,
                expectedIds: [
                    '10000000000000000015',
                    '10000000000000000016',
                    '10000000000000000017',
                    '10000000000000000018',
                    '10000000000000000019',
                ],
            },
            {
                description: 'with default limit',
                limit:       undefined,
                expectedIds: [
                    '10000000000000000010',
                    '10000000000000000011',
                    '10000000000000000012',
                    '10000000000000000013',
                    '10000000000000000014',
                    '10000000000000000015',
                    '10000000000000000016',
                    '10000000000000000017',
                    '10000000000000000018',
                    '10000000000000000019',
                ],
            },
        ])('should return the newest messages $description', async ({ limit, expectedIds }) => {
            const messages = Array.from({ length: 20 }, (_, i) =>
                createMockSearchResult({
                    id:      `1000000000000000${String(i).padStart(4, '0')}`,
                    content: `Message ${i}`,
                }));

            (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                Promise.resolve({
                    messages,
                    limitReached: false,
                })
            );

            const result = limit === undefined
                ? await service.getRecentMessages(testChannelId)
                : await service.getRecentMessages(testChannelId, limit);

            expect(result.messages.map(message => message.id)).toEqual([...expectedIds]);
        });

        test('should return no messages and report every fetched message as overflow when limit is zero', async () => {
            const messages = Array.from({ length: 20 }, (_, i) =>
                createMockSearchResult({
                    id:      `1000000000000000${String(i).padStart(4, '0')}`,
                    content: `Message ${i}`,
                }));

            (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                Promise.resolve({ messages, limitReached: false })
            );

            const result = await service.getRecentMessages(testChannelId, 0);

            expect(result.messages).toEqual([]);
            expect(result.overflow?.count).toBe(20);
            expect(mockSummarizer.summarizeMessageBatch).not.toHaveBeenCalled();
        });

        test('should return the newest messages without summarizing older overflow', async () => {
            const messages = Array.from({ length: 20 }, (_, i) =>
                createMockSearchResult({
                    id:      `1000000000000000${String(i).padStart(4, '0')}`,
                    content: `Message ${i}`,
                }));

            (mockFetcher.fetchMessages as ReturnType<typeof mock>).mockImplementation(() =>
                Promise.resolve({
                    messages,
                    limitReached: false,
                })
            );

            const result = await service.getRecentMessages(testChannelId, 5);

            expect(result.messages.map(message => message.id)).toEqual([
                '10000000000000000015',
                '10000000000000000016',
                '10000000000000000017',
                '10000000000000000018',
                '10000000000000000019',
            ]);
            expect(result.overflow).toBeDefined();
            expect(result.overflow!.count).toBe(15);
            expect(('batchSummaries' in result.overflow! ? result.overflow.batchSummaries : undefined)).toBeUndefined();
            expect(result.overflow!.hint).toBe('Older fetched messages were not returned; use searchMessages with startTime/endTime for summaries');
            expect(mockSummarizer.summarizeMessageBatch).not.toHaveBeenCalled();
        });

        test('should pass fetchLimit to fetcher', async () => {
            await service.getRecentMessages(testChannelId, 5);

            const fetcherCall = (mockFetcher.fetchMessages as ReturnType<typeof mock>).mock.calls[0][0];
            expect(fetcherCall.limit).toBe(55); // 5 + 50
        });

        test('should use default limit for fetchLimit calculation', async () => {
            await service.getRecentMessages(testChannelId);

            const fetcherCall = (mockFetcher.fetchMessages as ReturnType<typeof mock>).mock.calls[0][0];
            expect(fetcherCall.limit).toBe(60); // 10 (default) + 50
        });
    });

    describe('getMessageById', () => {
        test('should propagate fetcher errors', async () => {
            (mockFetcher.fetchById as ReturnType<typeof mock>).mockImplementation(() =>
                Promise.reject(new Error('Fetch error'))
            );

            await expect(
                service.getMessageById(testChannelId, '100000000000000000')
            ).rejects.toThrow('Fetch error');
        });
    });

    describe('getMessagesById', () => {
        test('should propagate fetcher errors', async () => {
            (mockFetcher.fetchByIds as ReturnType<typeof mock>).mockImplementation(() =>
                Promise.reject(new Error('Batch fetch error'))
            );

            await expect(
                service.getMessagesById(testChannelId, ['100000000000000001'])
            ).rejects.toThrow('Batch fetch error');
        });
    });
});
