/**
 * Tests for DiscordHistoryProvider
 *
 * Verifies that:
 * - Finds what the person wrote, not what mentions them (with the real search)
 * - Fetches from the existing DM channel with the person, and never from another DM channel
 * - Fetches from unmuted server channels
 * - Caps at 3 channels, marking the result truncated when more are unmuted
 * - Deduplicates messages by ID across channels
 * - Converts messages to HistoryEntry format correctly
 * - Truncates long message content
 * - Reports per-channel failures: partial when some channels fail, unavailable when all do
 * - Isolates DM lookup and channel listing failures so the other source still contributes
 * - Reports complete coverage with no entries when no channels found or no messages match
 * - Reports truncation when a channel search hit its fetch cap or overflowed
 * - Passes startTime/endTime to search
 */

import { describe, expect, test, mock, beforeEach } from 'bun:test';
import { mockLogger } from '../../../setup';
import type { MCPMessageSearchService, ChannelId, HistoryFetchParams } from '@/agent';
import { DiscordError } from '@/errors';
import type { ChannelRegistryManager } from '@/integrations/discord/channel-registry';
import { DiscordHistoryProvider } from '@/integrations/discord/history-provider';
import { createMessageSearchService } from '@/integrations/discord/message-history/search';
import { createChannelId, createGuildId, DM_SCOPE, type ChannelScope } from '@/integrations/discord/types';

async function drainMicrotasks(ticks = 10): Promise<void> {
    for(let i = 0; i < ticks; i++) {
        // eslint-disable-next-line no-await-in-loop -- intentional sequential microtask flushing
        await Promise.resolve();
    }
}

// ---------------------------------------------------------------------------
// Test constants
// ---------------------------------------------------------------------------

const CHANNEL_1_ID = createChannelId('1001');
const CHANNEL_2_ID = createChannelId('1002');
const CHANNEL_3_ID = createChannelId('1003');
const CHANNEL_4_ID = createChannelId('1004');
const DM_CHANNEL_ID = createChannelId('2001');

type RegisteredChannel = Awaited<ReturnType<ChannelRegistryManager['getUnmutedChannels']>>[number];

function channel(channelId: ChannelId, channelName: string, guildId: ChannelScope = createGuildId('3001')): RegisteredChannel {
    const at = '2026-01-01T00:00:00.000Z';
    return { channelId, channelName, guildId, isMuted: false, discoveredAt: at, lastSeenAt: at, updatedAt: at };
}

const UNMUTED_CHANNELS: RegisteredChannel[] = [
    channel(CHANNEL_1_ID, 'general'),
    channel(CHANNEL_2_ID, 'random'),
    channel(CHANNEL_3_ID, 'projects'),
    channel(CHANNEL_4_ID, 'fourth'),
];

const ALICE_DM = { ...channel(DM_CHANNEL_ID, '@alice', DM_SCOPE), recipientId: 'user-123' };
const BOB_DM = channel(createChannelId('2002'), '@bob', DM_SCOPE);

const DISCORD_SCOPE: HistoryFetchParams['scope'] = { platform: 'discord', discordUserId: 'user-123' };
const BOT_USER_ID = 'bot-123';

function makeMessage(id: string, authorId: string, authorName: string, content: string, timestamp: string) {
    return {
        id,
        author: { id: authorId, displayName: authorName, username: authorName },
        content,
        timestamp,
    };
}

/** A search-service response page with complete coverage and no overflow unless overridden. */
function page(messages: unknown[], overrides: Record<string, unknown> = {}) {
    return {
        messages,
        metadata: { coverage: 'complete' as const, fetched: messages.length, matchedInFetched: messages.length },
        ...overrides,
    };
}

// ---------------------------------------------------------------------------
// Mock factories
// ---------------------------------------------------------------------------

function createMockSearchService(): {
    searchMessages:    ReturnType<typeof mock>
    getRecentMessages: ReturnType<typeof mock>
    getMessageById:    ReturnType<typeof mock>
    getMessagesById:   ReturnType<typeof mock>
} & MCPMessageSearchService {
    return {
        searchMessages:    mock(async () => ({ messages: [], metadata: { coverage: 'complete' as const, fetched: 0, matchedInFetched: 0 } })),
        getRecentMessages: mock(async () => ({ messages: [], metadata: { coverage: 'complete' as const, fetched: 0, matchedInFetched: 0 } })),
        getMessageById:    mock(async () => null),
        getMessagesById:   mock(async () => []),
    };
}

function createMockChannelRegistry() {
    return {
        getUnmutedChannels: mock(async (): Promise<RegisteredChannel[]> => []),
        getChannelsByScope: mock(async (_scope: ChannelScope): Promise<RegisteredChannel[]> => []),
    };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('DiscordHistoryProvider', () => {
    let searchService: ReturnType<typeof createMockSearchService>;
    let channelRegistry: ReturnType<typeof createMockChannelRegistry>;
    let provider: DiscordHistoryProvider;

    beforeEach(() => {
        searchService   = createMockSearchService();
        channelRegistry = createMockChannelRegistry();
        provider        = new DiscordHistoryProvider(searchService, channelRegistry, () => BOT_USER_ID);
        mockLogger.warn.mockReset();
    });

    test('has platform = "discord"', () => {
        expect(provider.platform).toBe('discord');
    });

    describe('fetchHistory', () => {
        test('reports complete coverage with no entries when no channels found', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue([]);

            const result = await provider.fetchHistory({ identifier: 'Alice' });

            expect(result).toEqual({ platform: 'discord', entries: [], coverage: 'complete', truncated: false, failures: [] });
        });

        test('reports complete coverage with no entries when no messages match', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 1));
            searchService.searchMessages.mockResolvedValue(page([]));

            const result = await provider.fetchHistory({ identifier: 'Alice' });

            expect(result).toEqual({ platform: 'discord', entries: [], coverage: 'complete', truncated: false, failures: [] });
        });

        test('reads both DM participants by id and only the person in server channels', async () => {
            const written = {
                [DM_CHANNEL_ID]: [
                    makeMessage('4', 'other-bot', 'Izzy', 'not this bot', '2026-01-01T10:03:00.000Z'),
                    makeMessage('3', 'other-user', 'alice', 'not the recipient', '2026-01-01T10:02:00.000Z'),
                    makeMessage('2', BOT_USER_ID, 'Izzy', 'hello Alice', '2026-01-01T10:01:00.000Z'),
                    makeMessage('1', 'user-123', 'alice.new', 'hello Izzy', '2026-01-01T10:00:00.000Z'),
                ],
                [CHANNEL_1_ID]: [
                    makeMessage('5', 'user-456', 'bob', 'where is alice?', '2026-01-01T11:00:00.000Z'),
                    makeMessage('6', BOT_USER_ID, 'Izzy', 'welcome', '2026-01-01T11:01:00.000Z'),
                    makeMessage('7', 'user-123', 'alice', 'on my way', '2026-01-01T12:00:00.000Z'),
                ],
            } as Record<string, unknown[]>;
            const summarizeMessageBatch = mock(async () => []);
            const realSearch = createMessageSearchService({
                fetcher:    { fetchMessages: async ({ channelId }: { channelId: string }) => ({ messages: written[channelId], limitReached: false }) },
                summarizer: { summarizeMessageBatch },
            } as unknown as Parameters<typeof createMessageSearchService>[0]);
            channelRegistry.getChannelsByScope.mockResolvedValue([ALICE_DM]);
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 1));

            const result = await new DiscordHistoryProvider(realSearch, channelRegistry, () => BOT_USER_ID).fetchHistory({ identifier: 'Alice' });

            expect(result.entries.map(entry => entry.summary)).toEqual(['alice.new: hello Izzy', 'Izzy: hello Alice', 'alice: on my way']);
        });

        test('keeps the newest bot-only DM replies in time order when the recipient did not write', async () => {
            const written = [
                makeMessage('4', 'other-bot', 'Izzy', 'not this bot', '2026-01-01T10:03:00.000Z'),
                makeMessage('3', BOT_USER_ID, 'Izzy', 'newest', '2026-01-01T10:02:00.000Z'),
                makeMessage('2', BOT_USER_ID, 'Izzy', 'next', '2026-01-01T10:01:00.000Z'),
                makeMessage('1', BOT_USER_ID, 'Izzy', 'oldest', '2026-01-01T10:00:00.000Z'),
            ];
            const summarizeMessageBatch = mock(async () => []);
            const realSearch = createMessageSearchService({
                fetcher:    { fetchMessages: async () => ({ messages: written, limitReached: false }) },
                summarizer: { summarizeMessageBatch },
            } as unknown as Parameters<typeof createMessageSearchService>[0]);
            channelRegistry.getChannelsByScope.mockResolvedValue([ALICE_DM]);

            const result = await new DiscordHistoryProvider(realSearch, channelRegistry, () => BOT_USER_ID)
                .fetchHistory({ identifier: 'alice', scope: DISCORD_SCOPE, maxMessages: 2 });

            expect(result).toEqual({
                platform: 'discord',
                entries:  [
                    { platform: 'discord', timestamp: '2026-01-01T10:01:00.000Z', summary: 'Izzy: next' },
                    { platform: 'discord', timestamp: '2026-01-01T10:02:00.000Z', summary: 'Izzy: newest' },
                ],
                coverage:  'complete',
                truncated: true,
                failures:  [],
            });
            expect(summarizeMessageBatch).not.toHaveBeenCalled();
        });

        test('leaves direct messages without text or a file out before the limit, and keeps the person\'s bare attachment', async () => {
            const at = '2026-01-01T10:00:00.000Z';
            const embedOnly = { attachments: [], embeds: [{ title: 'Background tasks' }] };
            const written = [
                { ...makeMessage('1', 'user-123', 'alice', 'hello Izzy', at), attachments: [] },
                { ...makeMessage('2', 'user-123', 'alice', '', at), attachments: [{ url: 'https://example.com/cat.png', filename: 'cat.png' }] },
                { ...makeMessage('3', BOT_USER_ID, 'Izzy', '', at), ...embedOnly },
                { ...makeMessage('4', BOT_USER_ID, 'Izzy', '', at), ...embedOnly },
            ];
            const realSearch = createMessageSearchService({
                fetcher:    { fetchMessages: async () => ({ messages: written, limitReached: false }) },
                summarizer: { summarizeMessageBatch: async () => [] },
            } as unknown as Parameters<typeof createMessageSearchService>[0]);
            channelRegistry.getChannelsByScope.mockResolvedValue([ALICE_DM]);

            const result = await new DiscordHistoryProvider(realSearch, channelRegistry, () => BOT_USER_ID)
                .fetchHistory({ identifier: 'alice', scope: DISCORD_SCOPE, maxMessages: 2 });

            expect(result.entries.map(entry => entry.summary)).toEqual(['alice: hello Izzy', 'alice: ']);
            expect(result.truncated).toBe(false);
        });

        test('keeps the newest messages of the person when a channel has more than the limit', async () => {
            const written = Array.from({ length: 21 }, (_, i) => makeMessage(String(101 + i), 'user-123', 'alice', `message ${i + 1}`, '2026-01-01T10:00:00.000Z'));
            const summarizeMessageBatch = mock(async () => []);
            const realSearch = createMessageSearchService({
                fetcher:    { fetchMessages: async () => ({ messages: written, limitReached: false }) },
                summarizer: { summarizeMessageBatch },
            } as unknown as Parameters<typeof createMessageSearchService>[0]);
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 1));

            const result = await new DiscordHistoryProvider(realSearch, channelRegistry, () => BOT_USER_ID)
                .fetchHistory({ identifier: 'alice', maxMessages: 20 });

            expect(result.entries.map(entry => entry.summary)).toEqual(Array.from({ length: 20 }, (_, i) => `alice: message ${i + 2}`));
            expect(result.truncated).toBe(true);
            expect(summarizeMessageBatch).not.toHaveBeenCalled();
        });

        test('with a user id, reads the direct channel of that user, not of the new owner of the old name', async () => {
            const renamedDM = { ...channel(createChannelId('2003'), '@alice.new', DM_SCOPE), recipientId: 'user-123' };
            channelRegistry.getChannelsByScope.mockResolvedValue([{ ...ALICE_DM, recipientId: 'user-999' }, BOB_DM, renamedDM]);

            await provider.fetchHistory({ identifier: 'alice', scope: DISCORD_SCOPE });

            expect(searchService.searchMessages.mock.calls.map(([params]) => params.channelId)).toEqual([renamedDM.channelId]);
        });

        test('with a user id, reads no direct channel when only the name matches', async () => {
            channelRegistry.getChannelsByScope.mockResolvedValue([{ ...ALICE_DM, recipientId: 'user-999' }, { ...ALICE_DM, recipientId: undefined }]);

            await provider.fetchHistory({ identifier: 'alice', scope: DISCORD_SCOPE });

            expect(searchService.searchMessages).not.toHaveBeenCalled();
        });

        test('searches the direct channel by participant ids, then server channels by username when the person is known only by name', async () => {
            channelRegistry.getChannelsByScope.mockResolvedValue([BOB_DM, { ...ALICE_DM, channelName: '@ALICE', isMuted: true }]);
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 1));

            await provider.fetchHistory({ identifier: ' Alice', maxMessages: 7 });

            const common = { startTime: undefined, endTime: undefined, limit: 7, keep: 'newest' };
            expect(channelRegistry.getChannelsByScope.mock.calls).toEqual([[DM_SCOPE]]);
            expect(searchService.searchMessages.mock.calls).toEqual([
                [{ channelId: DM_CHANNEL_ID, author: { ids: ['user-123', BOT_USER_ID] }, skipEmpty: true, ...common }],
                [{ channelId: CHANNEL_1_ID, author: { username: ' Alice' }, ...common }],
            ]);
        });

        test.each([
            { missing: 'recipient', recipientId: undefined, botUserId: BOT_USER_ID, hasGuild: true, coverage: 'partial' },
            { missing: 'bot', recipientId: 'user-123', botUserId: undefined, hasGuild: false, coverage: 'unavailable' },
        ])('reports $coverage coverage without reading the DM when the $missing id is unknown', async ({ recipientId, botUserId, hasGuild, coverage }) => {
            channelRegistry.getChannelsByScope.mockResolvedValue([{ ...ALICE_DM, recipientId }]);
            channelRegistry.getUnmutedChannels.mockResolvedValue(hasGuild ? UNMUTED_CHANNELS.slice(0, 1) : []);
            const withIdentity = new DiscordHistoryProvider(searchService, channelRegistry, () => botUserId);

            const result = await withIdentity.fetchHistory({ identifier: 'alice' });

            expect(searchService.searchMessages.mock.calls.map(([params]) => params.channelId)).toEqual(hasGuild ? [CHANNEL_1_ID] : []);
            expect(result).toEqual({
                platform:  'discord',
                entries:   [],
                coverage,
                truncated: false,
                failures:  [{ source: 'dm', category: 'transient', error: new DiscordError('Discord DM participant ID is unavailable') }],
            });
            expect(mockLogger.warn.mock.calls).toEqual([[{ channelId: DM_CHANNEL_ID }, 'DiscordHistoryProvider: DM participant ID is unavailable']]);
        });

        test('adds the Discord user id to the author when the scope has it', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 1));

            await provider.fetchHistory({ identifier: 'alice', scope: DISCORD_SCOPE });

            expect(searchService.searchMessages.mock.calls[0]?.[0].author).toEqual({ username: 'alice', id: 'user-123' });
        });

        test('takes no user id from the scope of another platform', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 1));

            await provider.fetchHistory({ identifier: 'alice', scope: { platform: 'bsky', kind: 'author-feed' } });

            expect(Object.keys(searchService.searchMessages.mock.calls[0]?.[0].author)).toEqual(['username']);
        });

        test('leaves out the direct channels of other people, also when it counts the server channels', async () => {
            channelRegistry.getChannelsByScope.mockResolvedValue([BOB_DM]);
            channelRegistry.getUnmutedChannels.mockResolvedValue([BOB_DM, ...UNMUTED_CHANNELS.slice(0, 3)]);

            const result = await provider.fetchHistory({ identifier: 'alice' });

            expect(searchService.searchMessages.mock.calls.map(([params]) => params.channelId)).toEqual([CHANNEL_1_ID, CHANNEL_2_ID, CHANNEL_3_ID]);
            expect(result.truncated).toBe(false);
        });

        test('caps channel search at 3 channels and marks the result truncated when more unmuted channels exist', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS); // 4 channels
            searchService.searchMessages.mockResolvedValue(page([]));

            const result = await provider.fetchHistory({ identifier: 'Alice' });

            expect(searchService.searchMessages).toHaveBeenCalledTimes(3);
            expect(searchService.searchMessages).not.toHaveBeenCalledWith(expect.objectContaining({ channelId: CHANNEL_4_ID }));
            expect(result).toEqual({ platform: 'discord', entries: [], coverage: 'complete', truncated: true, failures: [] });
        });

        test('does not mark the result truncated when exactly 3 unmuted channels exist', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 3));
            searchService.searchMessages.mockResolvedValue(page([]));

            const result = await provider.fetchHistory({ identifier: 'Alice' });

            expect(searchService.searchMessages).toHaveBeenCalledTimes(3);
            expect(result).toEqual({ platform: 'discord', entries: [], coverage: 'complete', truncated: false, failures: [] });
        });

        test('keeps guild channel results and reports a dm failure when the DM channel lookup throws', async () => {
            const error = new Error('dm lookup down');
            channelRegistry.getChannelsByScope.mockRejectedValue(error);
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 1));
            searchService.searchMessages.mockResolvedValue(page([makeMessage('g-1', 'user-1', 'Alice', 'guild hi', '2026-01-01T10:00:00.000Z')]));

            const result = await provider.fetchHistory({ identifier: 'alice', scope: DISCORD_SCOPE });

            expect(searchService.searchMessages).toHaveBeenCalledTimes(1);
            expect(result).toEqual({
                platform:  'discord',
                entries:   [{ platform: 'discord', timestamp: '2026-01-01T10:00:00.000Z', summary: 'Alice: guild hi' }],
                coverage:  'partial',
                truncated: false,
                failures:  [{ source: 'dm', category: 'transient', error }],
            });
            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
            expect(mockLogger.warn).toHaveBeenCalledWith({ err: error }, 'DiscordHistoryProvider: DM channel lookup failed');
        });

        test('keeps DM results and reports a guild-channels failure when the unmuted channel listing throws', async () => {
            const error = new Error('registry down');
            channelRegistry.getChannelsByScope.mockResolvedValue([ALICE_DM]);
            channelRegistry.getUnmutedChannels.mockRejectedValue(error);
            searchService.searchMessages.mockResolvedValue(page([makeMessage('dm-1', 'user-1', 'Alice', 'dm hi', '2026-01-01T10:00:00.000Z')]));

            const result = await provider.fetchHistory({ identifier: 'alice', scope: DISCORD_SCOPE });

            expect(searchService.searchMessages).toHaveBeenCalledTimes(1);
            expect(result).toEqual({
                platform:  'discord',
                entries:   [{ platform: 'discord', timestamp: '2026-01-01T10:00:00.000Z', summary: 'Alice: dm hi' }],
                coverage:  'partial',
                truncated: false,
                failures:  [{ source: 'guild-channels', category: 'transient', error }],
            });
            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
            expect(mockLogger.warn).toHaveBeenCalledWith({ err: error }, 'DiscordHistoryProvider: unmuted channel listing failed');
        });

        test('reports unavailable coverage when the unmuted channel listing throws and no DM is searched', async () => {
            const error = new Error('registry down');
            channelRegistry.getUnmutedChannels.mockRejectedValue(error);

            const result = await provider.fetchHistory({ identifier: 'alice' });

            expect(searchService.searchMessages).not.toHaveBeenCalled();
            expect(result).toEqual({
                platform:  'discord',
                entries:   [],
                coverage:  'unavailable',
                truncated: false,
                failures:  [{ source: 'guild-channels', category: 'transient', error }],
            });
        });

        test('reports unavailable coverage with both failures when the DM lookup and channel listing both throw', async () => {
            const dmError = new Error('dm lookup down');
            const listError = new Error('registry down');
            channelRegistry.getChannelsByScope.mockRejectedValue(dmError);
            channelRegistry.getUnmutedChannels.mockRejectedValue(listError);

            const result = await provider.fetchHistory({ identifier: 'alice', scope: DISCORD_SCOPE });

            expect(result.coverage).toBe('unavailable');
            expect(result.failures).toEqual([
                { source: 'dm', category: 'transient', error: dmError },
                { source: 'guild-channels', category: 'transient', error: listError },
            ]);
        });

        test('converts messages to HistoryEntry format', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 1));
            const msg = makeMessage('msg-1', 'user-123', 'Alice', 'Hello there', '2026-01-01T10:00:00.000Z');
            searchService.searchMessages.mockResolvedValue(page([msg]));

            const { entries: result } = await provider.fetchHistory({ identifier: 'Alice' });

            expect(result).toEqual([{ platform: 'discord', timestamp: '2026-01-01T10:00:00.000Z', summary: 'Alice: Hello there' }]);
        });

        test('truncates long message content to ~200 chars', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 1));
            const longContent = 'A'.repeat(300);
            const msg = makeMessage('msg-1', 'user-123', 'Alice', longContent, '2026-01-01T10:00:00.000Z');
            searchService.searchMessages.mockResolvedValue(page([msg]));

            const { entries: result } = await provider.fetchHistory({ identifier: 'Alice' });

            expect(result[0]?.summary.length).toBeLessThanOrEqual(215); // "Alice: " + 200 chars
            expect(result[0]?.summary).toContain('Alice: ');
        });

        test('deduplicates messages by ID across channels', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 2));
            const msg = makeMessage('msg-1', 'user-123', 'Alice', 'Hello', '2026-01-01T10:00:00.000Z');
            searchService.searchMessages.mockResolvedValue(page([msg]));

            const { entries: result } = await provider.fetchHistory({ identifier: 'Alice' });

            // Same message returned from 2 channels — should appear only once
            expect(result).toHaveLength(1);
        });

        test('searches guild channels concurrently but merges out-of-order replies in channel order', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 3));
            const first  = Promise.withResolvers<ReturnType<typeof page>>();
            const second = Promise.withResolvers<ReturnType<typeof page>>();
            const third  = Promise.withResolvers<ReturnType<typeof page>>();
            searchService.searchMessages.mockImplementation(({ channelId }: { channelId: string }) => {
                if(channelId === CHANNEL_1_ID) {
                    return first.promise;
                }
                if(channelId === CHANNEL_2_ID) {
                    return second.promise;
                }
                return third.promise;
            });

            const historyPromise = provider.fetchHistory({ identifier: 'Alice' });
            await drainMicrotasks();
            const admittedSearches = searchService.searchMessages.mock.calls.length;

            // Resolve in reverse order; the channel-1 copy must still win the duplicate ID.
            third.resolve(page([makeMessage('third', 'user-3', 'C', 'last', '2026-01-01T12:00:00.000Z')]));
            second.resolve(page([
                makeMessage('shared', 'user-2', 'B', 'wrong copy', '2026-01-01T11:00:00.000Z'),
                makeMessage('second', 'user-2', 'B', 'middle', '2026-01-01T11:01:00.000Z'),
            ]));
            first.resolve(page([makeMessage('shared', 'user-1', 'A', 'winning copy', '2026-01-01T10:00:00.000Z')]));

            const { entries: result } = await historyPromise;
            expect(admittedSearches).toBe(3);
            expect(result.map(entry => entry.summary)).toEqual([
                'A: winning copy',
                'B: middle',
                'C: last',
            ]);
        });

        test('reports partial coverage with one failure when one of three channels throws', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 3));
            const msg = makeMessage('msg-ok', 'user-123', 'Alice', 'Hi', '2026-01-01T10:00:00.000Z');
            const error = new Error('timeout');
            searchService.searchMessages
                .mockResolvedValueOnce(page([msg]))     // channel 1 OK
                .mockRejectedValueOnce(error)           // channel 2 fails
                .mockResolvedValueOnce(page([]));       // channel 3 OK

            const result = await provider.fetchHistory({ identifier: 'Alice' });

            expect(result.entries).toHaveLength(1);
            expect(result.coverage).toBe('partial');
            expect(result.failures).toEqual([{ source: `channel:${CHANNEL_2_ID}`, category: 'transient', error }]);
            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
            expect(mockLogger.warn).toHaveBeenCalledWith(
                { err: error, channelId: CHANNEL_2_ID },
                'DiscordHistoryProvider: channel search failed'
            );
        });

        test('reports unavailable coverage when every attempted channel search throws', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 2));
            searchService.searchMessages.mockRejectedValue(new Error('offline'));

            const result = await provider.fetchHistory({ identifier: 'Alice' });

            expect(result.entries).toEqual([]);
            expect(result.coverage).toBe('unavailable');
            expect(result.truncated).toBe(false);
            expect(result.failures.map(failure => failure.source)).toEqual([`channel:${CHANNEL_1_ID}`, `channel:${CHANNEL_2_ID}`]);
        });

        test('labels a failed DM search with the dm source rather than its channel ID', async () => {
            channelRegistry.getChannelsByScope.mockResolvedValue([ALICE_DM]);
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 1));
            searchService.searchMessages
                .mockRejectedValueOnce(new Error('dm closed'))
                .mockResolvedValueOnce(page([]));

            const result = await provider.fetchHistory({ identifier: 'Alice', scope: DISCORD_SCOPE });

            expect(result.coverage).toBe('partial');
            expect(result.failures.map(failure => failure.source)).toEqual(['dm']);
        });

        test('keeps DM precedence and good guild results when another guild search fails', async () => {
            channelRegistry.getChannelsByScope.mockResolvedValue([ALICE_DM]);
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 3));
            searchService.searchMessages.mockImplementation(async ({ channelId }: { channelId: string }) => {
                if(channelId === DM_CHANNEL_ID) {
                    return page([makeMessage('shared', 'user-1', 'DM', 'wins', '2026-01-01T10:00:00.000Z')]);
                }
                if(channelId === CHANNEL_1_ID) {
                    return page([
                        makeMessage('shared', 'user-1', 'Guild', 'loses', '2026-01-01T11:00:00.000Z'),
                        makeMessage('guild-1', 'user-1', 'Guild', 'good', '2026-01-01T11:01:00.000Z'),
                    ]);
                }
                if(channelId === CHANNEL_2_ID) {
                    throw new Error('timeout');
                }
                return page([makeMessage('guild-3', 'user-3', 'Third', 'good', '2026-01-01T12:00:00.000Z')]);
            });

            const result = await provider.fetchHistory({ identifier: 'Alice', scope: DISCORD_SCOPE });

            expect(result.entries.map(entry => entry.summary)).toEqual(['DM: wins', 'Guild: good', 'Third: good']);
            expect(result.coverage).toBe('partial');
            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
            expect(mockLogger.warn).toHaveBeenCalledWith(expect.objectContaining({ channelId: CHANNEL_2_ID }), expect.any(String));
        });

        test('keeps messages collected before a malformed response entry fails', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 2));
            const first = makeMessage('first', 'user-1', 'A', 'kept', '2026-01-01T10:00:00.000Z');
            const second = makeMessage('second', 'user-2', 'B', 'also kept', '2026-01-01T11:00:00.000Z');
            searchService.searchMessages
                .mockResolvedValueOnce(page([first, null]))
                .mockResolvedValueOnce(page([second]));

            const result = await provider.fetchHistory({ identifier: 'Alice' });

            expect(result.entries.map(entry => entry.summary)).toEqual(['A: kept', 'B: also kept']);
            expect(result.coverage).toBe('partial');
            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
            expect(mockLogger.warn).toHaveBeenCalledWith(expect.objectContaining({ channelId: CHANNEL_1_ID }), expect.any(String));
        });

        test('marks the result truncated when a channel search reached its fetch limit', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 2));
            searchService.searchMessages
                .mockResolvedValueOnce(page([]))
                .mockResolvedValueOnce(page([], { metadata: { coverage: 'limitReached', fetched: 500, matchedInFetched: 0 } }));

            const result = await provider.fetchHistory({ identifier: 'Alice' });

            expect(result.truncated).toBe(true);
            expect(result.coverage).toBe('complete');
        });

        test('marks the result truncated when a channel search returned only a page of its matches', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 1));
            searchService.searchMessages.mockResolvedValueOnce(page([], { overflow: { mode: 'count-only', count: 4 } }));

            const result = await provider.fetchHistory({ identifier: 'Alice' });

            expect(result.truncated).toBe(true);
        });

        test('passes startTime and endTime to search', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 1));
            searchService.searchMessages.mockResolvedValue(page([]));
            const startTime = new Date('2026-01-01T00:00:00.000Z');
            const endTime   = new Date('2026-01-02T00:00:00.000Z');

            await provider.fetchHistory({ identifier: 'Alice', startTime, endTime });

            expect(searchService.searchMessages).toHaveBeenCalledWith(
                expect.objectContaining({ startTime, endTime })
            );
        });

        test('passes maxMessages limit to search', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 1));
            searchService.searchMessages.mockResolvedValue(page([]));

            await provider.fetchHistory({ identifier: 'Alice', maxMessages: 5 });

            expect(searchService.searchMessages).toHaveBeenCalledWith(
                expect.objectContaining({ limit: 5 })
            );
        });

        test('places DM results before guild results so first source order remains observable', async () => {
            channelRegistry.getChannelsByScope.mockResolvedValue([ALICE_DM]);
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 1));
            const dmMsg = makeMessage('dm-1', 'user-123', 'Alice', 'DM message', '2026-01-01T10:00:00.000Z');
            const guildMsg = makeMessage('guild-1', 'user-123', 'Alice', 'guild message', '2026-01-01T09:00:00.000Z');
            searchService.searchMessages
                .mockResolvedValueOnce(page([dmMsg]))
                .mockResolvedValueOnce(page([guildMsg]));

            const { entries } = await provider.fetchHistory({ identifier: 'alice', scope: DISCORD_SCOPE });

            expect(entries.map(entry => entry.summary)).toEqual(['Alice: DM message', 'Alice: guild message']);
        });

        test('merges results from multiple channels', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 2));
            const msg1 = makeMessage('msg-1', 'user-123', 'Alice', 'Hello ch1', '2026-01-01T10:00:00.000Z');
            const msg2 = makeMessage('msg-2', 'user-456', 'Bob',   'Hello ch2', '2026-01-01T11:00:00.000Z');
            searchService.searchMessages
                .mockResolvedValueOnce(page([msg1]))
                .mockResolvedValueOnce(page([msg2]));

            const { entries: result } = await provider.fetchHistory({ identifier: 'Alice' });

            expect(result).toHaveLength(2);
        });

        test('uses displayName from author when available', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 1));
            const msg = {
                id:        'msg-1',
                author:    { id: 'user-123', displayName: 'Alice Wonderland', username: 'alice_w' },
                content:   'Hello',
                timestamp: '2026-01-01T10:00:00.000Z',
            };
            searchService.searchMessages.mockResolvedValue(page([msg]));

            const { entries: result } = await provider.fetchHistory({ identifier: 'Alice' });

            expect(result[0]?.summary).toBe('Alice Wonderland: Hello');
        });

        test('falls back to username when displayName not available', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 1));
            const msg = {
                id:        'msg-1',
                author:    { id: 'user-123', username: 'alice_w' },
                content:   'Hello',
                timestamp: '2026-01-01T10:00:00.000Z',
            };
            searchService.searchMessages.mockResolvedValue(page([msg]));

            const { entries: result } = await provider.fetchHistory({ identifier: 'Alice' });

            expect(result[0]?.summary).toBe('alice_w: Hello');
        });

        test('uses "unknown" when author is undefined', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 1));
            const msg = {
                id:        'msg-1',
                content:   'Hello',
                timestamp: '2026-01-01T10:00:00.000Z',
            };
            searchService.searchMessages.mockResolvedValue(page([msg]));

            const { entries: result } = await provider.fetchHistory({ identifier: 'Alice' });

            expect(result[0]?.summary).toBe('unknown: Hello');
        });

        test('handles missing content gracefully', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 1));
            const msg = {
                id:        'msg-1',
                author:    { id: 'user-123', username: 'alice_w' },
                timestamp: '2026-01-01T10:00:00.000Z',
            };
            searchService.searchMessages.mockResolvedValue(page([msg]));

            const { entries: result } = await provider.fetchHistory({ identifier: 'Alice' });

            expect(result[0]?.summary).toBe('alice_w: ');
        });

        test('does not truncate content at exactly MAX_CONTENT_LENGTH chars', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 1));
            const exactContent = 'B'.repeat(200);
            const msg = makeMessage('msg-1', 'user-123', 'Alice', exactContent, '2026-01-01T10:00:00.000Z');
            searchService.searchMessages.mockResolvedValue(page([msg]));

            const { entries: result } = await provider.fetchHistory({ identifier: 'Alice' });

            // 200 chars should not be truncated (only > 200 triggers truncation)
            expect(result[0]?.summary).toBe(`Alice: ${exactContent}`);
        });

        test('truncates content longer than MAX_CONTENT_LENGTH down to exactly 200 chars', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 1));
            const overContent = 'C'.repeat(201);
            const msg = makeMessage('msg-1', 'user-123', 'Alice', overContent, '2026-01-01T10:00:00.000Z');
            searchService.searchMessages.mockResolvedValue(page([msg]));

            const { entries: result } = await provider.fetchHistory({ identifier: 'Alice' });

            // 201-char content must be cut to exactly 200 chars, not 201.
            expect(result[0]?.summary).toBe(`Alice: ${'C'.repeat(200)}`);
        });

        test('preserves within-channel message order (push, not unshift)', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 1));
            const msg1 = makeMessage('order-1', 'user-1', 'A', 'first', '2026-01-01T10:00:00.000Z');
            const msg2 = makeMessage('order-2', 'user-2', 'B', 'second', '2026-01-01T11:00:00.000Z');
            const msg3 = makeMessage('order-3', 'user-3', 'C', 'third', '2026-01-01T12:00:00.000Z');
            searchService.searchMessages.mockResolvedValue(page([msg1, msg2, msg3]));

            const { entries: result } = await provider.fetchHistory({ identifier: 'Alice' });

            // A single channel returning multiple messages must keep the service's own
            // order; unshift would reverse it to [C, B, A].
            expect(result.map(entry => entry.summary)).toEqual(['A: first', 'B: second', 'C: third']);
        });

        test('passes startTime and endTime to the DM channel search without swapping them', async () => {
            channelRegistry.getChannelsByScope.mockResolvedValue([ALICE_DM]);
            channelRegistry.getUnmutedChannels.mockResolvedValue([]);
            searchService.searchMessages.mockResolvedValue(page([]));
            const startTime = new Date('2026-01-01T00:00:00.000Z');
            const endTime   = new Date('2026-01-02T00:00:00.000Z');

            await provider.fetchHistory({
                identifier: 'alice',
                scope:      DISCORD_SCOPE,
                startTime,
                endTime,
            });

            expect(searchService.searchMessages).toHaveBeenCalledWith(
                expect.objectContaining({ channelId: DM_CHANNEL_ID, startTime, endTime })
            );
        });

        test('omits limit rather than defaulting it to 0 when maxMessages is not provided', async () => {
            channelRegistry.getUnmutedChannels.mockResolvedValue(UNMUTED_CHANNELS.slice(0, 1));
            searchService.searchMessages.mockResolvedValue(page([]));

            await provider.fetchHistory({ identifier: 'Alice' });

            const call = searchService.searchMessages.mock.calls[0]?.[0] as { limit?: number };
            expect(call.limit).toBeUndefined();
        });
    });
});
