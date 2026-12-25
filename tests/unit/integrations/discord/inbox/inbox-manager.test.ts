import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test';
import { flushMicrotasks } from '../../../../helpers/event-loop';
import { mockLogger } from '../../../../setup';
import { ChannelNotAccessibleError } from '@/errors';
import type { ChannelRegistryManager } from '@/integrations/discord/channel-registry';
import type { ChannelMetadata } from '@/integrations/discord/channel-registry/types';
import type { CheckpointManager } from '@/integrations/discord/inbox/checkpoint-manager';
import type { InboxConfig } from '@/integrations/discord/inbox/config';
import { InboxManager } from '@/integrations/discord/inbox/inbox-manager';
import type { DiscordChannelCheckpoint } from '@/integrations/discord/inbox/types';
import type { MessageSearchService } from '@/integrations/discord/message-history/search';
import { timestampToSnowflake } from '@/integrations/discord/message-history/snowflake';
import type { DiscordSearchResult, SearchResponse } from '@/integrations/discord/message-history/types';
import { createChannelId, createGuildId, createUserId, DM_SCOPE, type ChannelId } from '@/integrations/discord/types';

const channelId = createChannelId('123456789');
const secondId = createChannelId('222222222');
const thirdId = createChannelId('333333333');
const guildId = createGuildId('987654321');
const nowIso = '2025-01-25T12:00:00.000Z';
const minuteAgoIso = '2025-01-25T11:59:00.000Z';
const failure = new Error('database is locked');

/** What the store holds for a channel: by default, a last message of a minute ago and nothing answered. */
function checkpointOf(overrides: Partial<DiscordChannelCheckpoint> = {}): DiscordChannelCheckpoint {
    return { service: 'discord', channelId, guildId, lastSeenAt: minuteAgoIso, updatedAt: nowIso, ...overrides };
}

/** A message as the search returns it. It has no guild: the inbox takes that from the channel. */
function message(id: string, overrides: Partial<DiscordSearchResult> = {}): DiscordSearchResult {
    return {
        id,
        channelId,
        guildId:     null,
        author:      { id: createUserId(`user-${id}`), username: `username-${id}`, displayName: `User ${id}` },
        content:     `text of ${id}`,
        timestamp:   nowIso,
        attachments: [],
        embeds:      [],
        reactions:   [],
        ...overrides,
    };
}

function searchResponse(messages: DiscordSearchResult[], metadata: Partial<SearchResponse['metadata']> = {}): SearchResponse {
    return {
        messages,
        metadata: { coverage: 'complete', fetched: messages.length, matchedInFetched: messages.length, timeRange: { start: nowIso, end: nowIso }, ...metadata },
    };
}

function channelMetadata(id: ChannelId, channelName: string): ChannelMetadata {
    return { channelId: id, channelName, guildId, isMuted: false };
}

interface InboxSetup {
    /** The unmuted channels of the registry. */
    registered?: ChannelId[]
    /** The stored checkpoints; without it, each registered channel has one. */
    stored?:     DiscordChannelCheckpoint[]
    /** The messages that a search of their channel finds, whatever its times. A test can add some later. */
    found?:      DiscordSearchResult[]
    config?:     Partial<InboxConfig>
}

/**
 * An inbox over a fake store, search and registry, with the mocks of each. The registry lists a
 * channel under another name (`listed-…`) than its lookup gives (`name-of-…`): the list can hold a
 * placeholder for a channel that Discord did not send yet.
 */
function buildInbox({ registered = [channelId], stored = registered.map(id => checkpointOf({ channelId: id })), found = [], config }: InboxSetup = {}) {
    const checkpoints = {
        initializeIfMissing:  mock<CheckpointManager['initializeIfMissing']>(async id => checkpointOf({ channelId: id })),
        load:                 mock<CheckpointManager['load']>(async id => stored.find(checkpoint => checkpoint.channelId === id)),
        listAll:              mock<CheckpointManager['listAll']>(async () => stored),
        updateLastSeen:       mock<CheckpointManager['updateLastSeen']>(async id => checkpointOf({ channelId: id })),
        updateHandled:        mock<CheckpointManager['updateHandled']>(async id => checkpointOf({ channelId: id })),
        recordRead:           mock<CheckpointManager['recordRead']>(async id => checkpointOf({ channelId: id })),
        recordReplayed:       mock<CheckpointManager['recordReplayed']>(async () => undefined),
        recordUnreadReported: mock<CheckpointManager['recordUnreadReported']>(async () => undefined),
    };
    const searchMessages = mock<MessageSearchService['searchMessages']>(async params => searchResponse(found.filter(result => result.channelId === params.channelId)));
    const getMessageById = mock<MessageSearchService['getMessageById']>(async () => null);
    const registry = {
        getChannelsToSearch:       mock<ChannelRegistryManager['getChannelsToSearch']>(() => registered.map(id => channelMetadata(id, `listed-${id}`))),
        channelName:               mock<ChannelRegistryManager['channelName']>(id => `name-of-${id}`),
        processesOrdinaryMessages: mock<ChannelRegistryManager['processesOrdinaryMessages']>(async () => true),
    };
    const inbox = new InboxManager({
        checkpointManager:    checkpoints as unknown as CheckpointManager,
        messageSearchService: { searchMessages, getMessageById } as unknown as MessageSearchService,
        channelRegistry:      registry as unknown as ChannelRegistryManager,
        config,
    });
    return { inbox, checkpoints, searchMessages, getMessageById, registry };
}

const idsOf = (messages: readonly { id: string }[]): string[] => messages.map(({ id }) => id);

describe('InboxManager', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date(nowIso));
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    describe('loadUnread', () => {
        test('finds nothing without unmuted channels', async () => {
            const { inbox, searchMessages } = buildInbox({ registered: [] });

            expect(await inbox.loadUnread()).toBe(0);
            expect(searchMessages).not.toHaveBeenCalled();
        });

        test('lists a found message under the guild of its channel and the name that the registry has after the search', async () => {
            const { inbox, searchMessages, registry } = buildInbox({ found: [message('111', { timestamp: minuteAgoIso })] });

            expect(await inbox.loadUnread()).toBe(1);

            expect(inbox.getChannelMessages(channelId)).toEqual([{
                id: '111', channelId, channelName: `name-of-${channelId}`, guildId, author: 'User 111', content: 'text of 111', timestamp: minuteAgoIso, isRead: false,
            }]);
            expect(registry.channelName.mock.calls).toEqual([[channelId]]);
            expect(registry.channelName.mock.invocationCallOrder[0]).toBeGreaterThan(searchMessages.mock.invocationCallOrder[0]);
            expect(mockLogger.info).toHaveBeenCalledWith({ channelId, channelName: `name-of-${channelId}`, messageCount: 1, msg: 'Loaded 1 unread messages for channel' });
            expect(mockLogger.info).toHaveBeenCalledWith({ totalLoaded: 1, channelCount: 1, msg: 'Inbox loaded: 1 unread messages across 1 channels' });
        });

        test.each([
            ['1 ms after a position without a message', {}, undefined, '2025-01-25T11:59:00.001Z', 100],
            ['the millisecond of the last-seen message', { lastSeenMessageId: '100' }, undefined, minuteAgoIso, 100],
            ['7 days ago at the earliest', { lastSeenAt: '2024-12-26T12:00:00.000Z' }, undefined, '2025-01-18T12:00:00.000Z', 100],
            ['the configured age, with the configured limit', { lastSeenAt: '2024-12-26T12:00:00.000Z' }, { maxCatchUpAgeDays: 1, maxCatchUpMessages: 7 }, '2025-01-24T12:00:00.000Z', 7],
        ])('searches from %s to now', async (_name, position, config, startTime, limit) => {
            const { inbox, searchMessages } = buildInbox({ stored: [checkpointOf(position)], config });

            await inbox.loadUnread();

            expect(searchMessages.mock.calls).toEqual([[{ channelId, startTime: new Date(startTime), endTime: new Date(nowIso), limit, summarizeOverflow: false }]]);
        });

        test.each([
            ['no message', []],
            ['only messages of the bot', [message('111')]],
        ])('neither lists nor names a channel in which it finds %s', async (_name, found) => {
            const { inbox, registry } = buildInbox({ found });
            inbox.setBotUserId(createUserId('user-111'));

            expect(await inbox.loadUnread()).toBe(0);

            expect(inbox.getUnreadOverview()).toEqual({ totalUnread: 0, channels: [] });
            expect(registry.channelName).not.toHaveBeenCalled();
            expect(mockLogger.info.mock.calls.map(([entry]) => entry)).toEqual([
                { channelCount: 1, msg: 'Loading unread messages...' },
                { successCount: 1, failCount: 0, elapsedMs: 0, msg: 'Loaded unread messages summary' },
                { totalLoaded: 0, channelCount: 0, msg: 'Inbox loaded: 0 unread messages across 0 channels' },
            ]);
        });

        test('leaves out the messages of the bot once its ID is set, and none before', async () => {
            const botUserId = createUserId('user-222');
            const { inbox, searchMessages } = buildInbox({ found: [message('111'), message('222'), message('333')] });
            inbox.setBotUserId(botUserId);
            expect(mockLogger.debug.mock.calls).toEqual([[{ botUserId, msg: 'Bot user ID set for inbox filtering' }]]);
            expect(await inbox.loadUnread()).toBe(2);
            expect(idsOf(inbox.getChannelMessages(channelId))).toEqual(['111', '333']);
            expect(searchMessages).toHaveBeenCalledTimes(1);

            const { inbox: withoutBotId } = buildInbox({ found: [message('111'), message('222')] });
            expect(await withoutBotId.loadUnread()).toBe(2);
        });

        test('lists what was missed before the last-seen message first, then what came after it', async () => {
            const unrecovered: DiscordChannelCheckpoint['unrecovered'] = [{ kind: 'unread', after: { messageId: '100', at: minuteAgoIso }, through: { messageId: '150', at: minuteAgoIso } }];
            const { inbox } = buildInbox({ stored: [checkpointOf({ lastSeenMessageId: '200', unrecovered })], found: [message('120'), message('180'), message('300')] });

            await inbox.loadUnread();

            expect(idsOf(inbox.getChannelMessages(channelId))).toEqual(['120', '300']);
        });

        test('does not list a message that came live days ago, with others since', async () => {
            const { inbox } = buildInbox({ found: [message('111')] });
            inbox.noteSeen(channelId, '111');
            jest.setSystemTime(new Date('2025-02-01T12:00:00.000Z'));
            inbox.noteSeen(secondId, '222');

            expect(await inbox.loadUnread()).toBe(0);
        });

        test('shows the ID of a channel that the registry does not know', async () => {
            const { inbox, registry } = buildInbox({ found: [message('100')] });
            registry.channelName.mockReturnValue(undefined);

            await inbox.loadUnread();

            expect(inbox.getChannelMessages(channelId).map(({ channelName }) => channelName)).toEqual([channelId]);
            expect(mockLogger.warn).not.toHaveBeenCalled();
        });

        test.each(['initializeIfMissing', 'load', 'searchMessages'] as const)('loads the other channels when %s fails for one', async (step) => {
            const { inbox, checkpoints, searchMessages } = buildInbox({ registered: [channelId, secondId], found: [message('100'), message('333', { channelId: secondId })] });
            const steps = { ...checkpoints, searchMessages };
            steps[step].mockRejectedValueOnce(failure);

            expect(await inbox.loadUnread()).toBe(1);

            expect(idsOf(inbox.listUnread())).toEqual(['333']);
            expect(mockLogger.warn.mock.calls).toEqual([[{ channelId, error: failure, msg: 'Failed to load unread messages for channel' }]]);
            // A channel goes no further than its failed step.
            const calls = { initializeIfMissing: [2, 1, 1], load: [2, 2, 1], searchMessages: [2, 2, 2] }[step];
            expect([checkpoints.initializeIfMissing, checkpoints.load, searchMessages].map(called => called.mock.calls.length)).toEqual(calls);
        });

        test.each([
            [14_999, false],
            [15_000, true],
        ])('waits for the search of one channel for at most 15 seconds (after %i ms: over %p), and keeps the mail of the others', async (ms, over) => {
            const { inbox, searchMessages } = buildInbox({ registered: [secondId, channelId], found: [message('100')] });
            searchMessages.mockImplementationOnce(() => Promise.withResolvers<never>().promise);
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

            expect(idsOf(inbox.getChannelMessages(channelId))).toEqual(['100']);
            expect(mockLogger.warn.mock.calls).toEqual([[{
                channelId: secondId,
                error:     expect.objectContaining({ name: 'SearchLimitError', message: 'Failed to fetch messages from channel 222222222: no answer within 15 seconds' }),
                msg:       'Failed to load unread messages for channel',
            }]]);
        });

        test('searches at most five channels at a time, and all in the end', async () => {
            const registered = ['1', '2', '3', '4', '5', '6'].map(id => createChannelId(id));
            const { inbox, checkpoints, searchMessages } = buildInbox({ registered });
            const gate = Promise.withResolvers<void>();
            searchMessages.mockImplementation(async () => {
                await gate.promise;
                return searchResponse([]);
            });

            const loading = inbox.loadUnread();
            await jest.advanceTimersByTimeAsync(1);
            expect(searchMessages.mock.calls.map(([params]) => params.channelId)).toEqual(registered.slice(0, 5));

            gate.resolve();
            await loading;
            expect(searchMessages.mock.calls.map(([params]) => params.channelId)).toEqual(registered);
            expect(checkpoints.initializeIfMissing.mock.calls).toEqual(registered.map(id => [id, guildId, nowIso]));
        });

        test('begins to read a new channel at its creation, but at the start of the process if that is more than 7 days ago', async () => {
            const [old, limit, young] = ['2025-01-18T12:00:59.999Z', '2025-01-18T12:01:00.000Z', '2025-01-25T12:00:30.000Z'].map(at => ({ at, id: createChannelId(timestampToSnowflake(new Date(at))) }));
            const { inbox, checkpoints } = buildInbox({ registered: [old.id, limit.id, young.id] });
            jest.setSystemTime(new Date('2025-01-25T12:01:00.000Z'));

            await inbox.loadUnread();
            await inbox.recordActivity(young.id, guildId, '111', nowIso);

            expect(checkpoints.initializeIfMissing.mock.calls.map(([id, _guildId, missingSince]) => [id, missingSince])).toEqual([[old.id, nowIso], [limit.id, limit.at], [young.id, young.at]]);
            expect(checkpoints.updateLastSeen.mock.calls[0][4]).toMatchObject({ missingSince: young.at });
        });

        test('logs its start, each channel, and a summary in which a channel without a checkpoint is neither a success nor a failure', async () => {
            const { inbox, searchMessages } = buildInbox({
                registered: [channelId, secondId, thirdId],
                stored:     [checkpointOf(), checkpointOf({ channelId: secondId })],
            });
            searchMessages.mockImplementationOnce(async () => {
                jest.advanceTimersByTime(25);
                return searchResponse([message('111'), message('112')]);
            });
            searchMessages.mockRejectedValueOnce(failure);

            expect(await inbox.loadUnread()).toBe(2);

            expect(mockLogger.info.mock.calls).toEqual([
                [{ channelCount: 3, msg: 'Loading unread messages...' }],
                [{ channelId, channelName: `name-of-${channelId}`, messageCount: 2, msg: 'Loaded 2 unread messages for channel' }],
                [{ successCount: 1, failCount: 1, elapsedMs: 25, msg: 'Loaded unread messages summary' }],
                [{ totalLoaded: 2, channelCount: 1, msg: 'Inbox loaded: 2 unread messages across 1 channels' }],
            ]);
            expect(mockLogger.debug.mock.calls).toEqual([channelId, secondId, thirdId].map((id, index) => [{ index: index + 1, total: 3, channelName: `listed-${id}`, msg: 'Loading channel...' }]));
            expect(mockLogger.warn).toHaveBeenCalledTimes(2);
            expect(mockLogger.warn).toHaveBeenCalledWith({ channelId: thirdId, msg: 'Checkpoint missing after initialization' });
            expect(searchMessages.mock.calls.map(([params]) => params.channelId)).toEqual([channelId, secondId]);
            expect(inbox.listUnsearched()).toEqual([`name-of-${secondId} (${secondId})`, `name-of-${thirdId} (${thirdId})`]);
        });
    });

    test('names the channels that could not be searched since the last load began, each once', async () => {
        const handled = { messageId: '100', at: '2025-01-25T10:00:00.000Z' };
        const { inbox, searchMessages, registry } = buildInbox({ registered: [channelId, secondId], stored: [channelId, secondId].map(id => checkpointOf({ channelId: id, handled })) });
        registry.channelName.mockImplementation(id => (id === secondId ? undefined : `name-of-${id}`));
        expect(inbox.listUnsearched()).toEqual([]);

        searchMessages.mockRejectedValueOnce(failure);
        await inbox.loadUnread();
        expect(inbox.listUnsearched()).toEqual([`name-of-${channelId} (${channelId})`]);

        searchMessages.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure);
        await inbox.replayUnhandled();
        expect(inbox.listUnsearched()).toEqual([`name-of-${channelId} (${channelId})`, `Unknown (${secondId})`]);

        // A replay that can search says nothing about the search for unread mail.
        await inbox.replayUnhandled();
        expect(inbox.listUnsearched()).toHaveLength(2);
        await inbox.loadUnread();
        expect(inbox.listUnsearched()).toEqual([]);
    });

    test('does not name a channel that is deleted or that the bot cannot see, whichever search finds that out', async () => {
        const handled = { messageId: '100', at: '2025-01-25T10:00:00.000Z' };
        const { inbox, searchMessages } = buildInbox({ registered: [channelId, secondId], stored: [channelId, secondId].map(id => checkpointOf({ channelId: id, handled })) });

        searchMessages.mockRejectedValueOnce(new ChannelNotAccessibleError(channelId)).mockRejectedValueOnce(failure);
        await inbox.loadUnread();
        expect(inbox.listUnsearched()).toEqual([`name-of-${secondId} (${secondId})`]);
        expect(mockLogger.warn).toHaveBeenCalledWith({ channelId, error: new ChannelNotAccessibleError(channelId), msg: 'Failed to load unread messages for channel' });

        searchMessages.mockRejectedValueOnce(new ChannelNotAccessibleError(channelId)).mockRejectedValueOnce(new ChannelNotAccessibleError(secondId));
        await inbox.replayUnhandled();
        expect(inbox.listUnsearched()).toEqual([]);
    });

    describe('getUnreadOverview', () => {
        test('counts the unread messages of each channel in load order, without the channels that were read', async () => {
            const { inbox } = buildInbox({
                registered: [thirdId, secondId, channelId],
                found:      [message('100'), message('200', { channelId: secondId }), message('300', { channelId: thirdId }), message('301', { channelId: thirdId }), message('302', { channelId: thirdId })],
            });
            await inbox.loadUnread();
            await inbox.markChannelRead(secondId);
            await inbox.markAsRead(thirdId, ['300']);

            expect(inbox.getUnreadOverview()).toEqual({
                totalUnread: 3,
                channels:    [
                    { channelId: thirdId, channelName: `name-of-${thirdId}`, messageCount: 2 },
                    { channelId, channelName: `name-of-${channelId}`, messageCount: 1 },
                ],
            });
        });

        test('shows the latest name of a channel that was renamed between two searches', async () => {
            const found = [message('100')];
            const { inbox, registry } = buildInbox({ found });
            await inbox.loadUnread();
            registry.channelName.mockReturnValue('renamed');
            found.push(message('200'));
            await inbox.loadUnread();

            expect(inbox.getUnreadOverview()).toEqual({ totalUnread: 2, channels: [{ channelId, channelName: 'renamed', messageCount: 2 }] });
        });
    });

    test('gives the messages of one channel, or one message by its ID, and nothing for an unknown channel or ID', async () => {
        const { inbox } = buildInbox({ found: [message('111'), message('222')] });
        await inbox.loadUnread();

        expect(idsOf(inbox.getChannelMessages(channelId))).toEqual(['111', '222']);
        expect(inbox.getMessage(channelId, '222')).toMatchObject({ id: '222', author: 'User 222' });
        expect(inbox.getMessage(channelId, '999')).toBeUndefined();
        expect(inbox.getChannelMessages(secondId)).toEqual([]);
        expect(inbox.getMessage(secondId, '111')).toBeUndefined();
    });

    describe.each([
        ['markAsRead', (inbox: InboxManager, ids: string[]) => inbox.markAsRead(channelId, ids), 'debug', 'Marked 2 messages as read'],
        ['markChannelRead', (inbox: InboxManager) => inbox.markChannelRead(channelId), 'info', 'Channel marked as read'],
    ] as const)('%s', (_tool, markRead, level, msg) => {
        const older = message('99', { timestamp: '2025-01-24T10:00:00.000Z' });
        const newer = message('100', { timestamp: '2025-01-24T10:05:00.000Z' });

        test.each([
            ['the last one found', [older, newer]],
            ['the first one found', [newer, older]],
            ['the first one found, of the same millisecond', [newer, { ...older, timestamp: newer.timestamp }]],
        ])('takes the messages out of the unread mail and records only the newest as read: %s', async (_name, found) => {
            const { inbox, checkpoints } = buildInbox({ found });
            await inbox.loadUnread();
            mockLogger[level].mockClear();

            await markRead(inbox, ['99', '100']);

            expect(inbox.getChannelMessages(channelId)).toEqual([]);
            expect(checkpoints.recordRead.mock.calls).toEqual([[channelId, guildId, '100', newer.timestamp]]);
            expect(checkpoints.updateLastSeen).not.toHaveBeenCalled();
            expect(checkpoints.updateHandled).not.toHaveBeenCalled();
            expect(mockLogger[level].mock.calls).toEqual([[{ channelId, messageCount: 2, latestTimestamp: newer.timestamp, msg }]]);
        });

        test('records nothing for a channel without unread mail', async () => {
            const { inbox, checkpoints } = buildInbox();
            await markRead(inbox, ['111']);
            await inbox.loadUnread();
            await markRead(inbox, ['111']);

            expect(checkpoints.recordRead).not.toHaveBeenCalled();
        });

        test('keeps a message that it read from being processed live, and one that came live before stays so', async () => {
            const { inbox } = buildInbox({ found: [message('1'), message('2')] });
            await inbox.loadUnread();
            expect(idsOf(inbox.listUnread())).toEqual(['1', '2']);
            expect(inbox.noteSeen(channelId, '2')).toBe(true);
            expect(idsOf(inbox.listUnread())).toEqual(['1']);
            await markRead(inbox, ['1']);

            expect(inbox.noteSeen(channelId, '1')).toBe(false);
            expect(inbox.noteSeen(channelId, '2')).toBe(false);
            expect(inbox.noteSeen(channelId, '3')).toBe(true);
            expect(inbox.listUnread()).toEqual([]);
        });
    });

    test('markAsRead leaves the other messages unread and out of the checkpoint, and neither marks nor counts an unknown ID', async () => {
        const { inbox, checkpoints } = buildInbox({ found: [message('111'), message('112')] });
        await inbox.loadUnread();
        mockLogger.debug.mockClear();

        await inbox.markAsRead(channelId, ['999']);
        expect(checkpoints.recordRead).not.toHaveBeenCalled();
        expect(mockLogger.debug).not.toHaveBeenCalled();
        expect(idsOf(inbox.getChannelMessages(channelId))).toEqual(['111', '112']);

        await inbox.markAsRead(channelId, ['111', '999']);
        expect(checkpoints.recordRead.mock.calls).toEqual([[channelId, guildId, '111', nowIso]]);
        expect(mockLogger.debug.mock.calls).toEqual([[{ channelId, messageCount: 1, latestTimestamp: nowIso, msg: 'Marked 1 messages as read' }]]);
        expect(idsOf(inbox.getChannelMessages(channelId))).toEqual(['112']);
    });

    test('markReplayed takes only the given messages out of the unread mail, without a checkpoint write', async () => {
        const { inbox, checkpoints } = buildInbox({ found: [message('111'), message('112'), message('114')] });
        await inbox.loadUnread();

        inbox.markReplayed(createChannelId('999'), new Set(['112']));
        inbox.markReplayed(channelId, new Set(['111', '113', '114']));

        expect(idsOf(inbox.getChannelMessages(channelId))).toEqual(['112']);
        expect(checkpoints.recordRead).not.toHaveBeenCalled();
        expect(checkpoints.updateHandled).not.toHaveBeenCalled();
    });

    test.each([
        ['markAsRead', 'recordRead', (inbox: InboxManager) => inbox.markAsRead(channelId, ['111'])],
        ['markChannelRead', 'recordRead', (inbox: InboxManager) => inbox.markChannelRead(channelId)],
        ['recordActivity', 'updateLastSeen', (inbox: InboxManager) => inbox.recordActivity(channelId, guildId, '111', nowIso)],
        ['recordHandled', 'updateHandled', (inbox: InboxManager) => inbox.recordHandled(channelId, '111', nowIso)],
        ['recordReplayed', 'recordReplayed', (inbox: InboxManager) => inbox.recordReplayed(channelId, '111', nowIso)],
    ] as const)('%s rejects, and logs no success, when the checkpoint cannot be stored', async (_name, write, run) => {
        const { inbox, checkpoints } = buildInbox({ found: [message('111')] });
        await inbox.loadUnread();
        mockLogger.info.mockClear();
        mockLogger.debug.mockClear();
        checkpoints[write].mockRejectedValueOnce(failure);

        await expect(run(inbox)).rejects.toBe(failure);

        expect(checkpoints[write]).toHaveBeenCalledTimes(1);
        expect(mockLogger.info).not.toHaveBeenCalled();
        expect(mockLogger.debug).not.toHaveBeenCalled();
    });

    describe('recordActivity', () => {
        const receipt = {
            justBefore:    { messageId: '110', at: '2025-01-25T11:59:59.999Z' },
            unreadPending: true,
            missingSince:  nowIso,
            oldestAt:      '2025-01-18T12:00:00.000Z',
        };

        test.each([
            ['a guild', guildId],
            ['direct messages', DM_SCOPE],
        ])('stores the message of %s as last seen, with the place just before it', async (_name, scope) => {
            const { inbox, checkpoints } = buildInbox();
            await inbox.recordActivity(channelId, scope, '111', nowIso);

            expect(checkpoints.updateLastSeen.mock.calls).toEqual([[channelId, scope, nowIso, '111', receipt]]);
            expect(mockLogger.debug.mock.calls).toEqual([[{ channelId, messageId: '111', timestamp: nowIso, msg: 'Channel activity recorded' }]]);
        });

        test('still says that messages can be missing after a receipt that could not be stored', async () => {
            const { inbox, checkpoints } = buildInbox();
            checkpoints.updateLastSeen.mockRejectedValueOnce(failure);
            await expect(inbox.recordActivity(channelId, guildId, '111', nowIso)).rejects.toBe(failure);

            await inbox.recordActivity(channelId, guildId, '111', nowIso);

            expect(checkpoints.updateLastSeen.mock.calls.at(-1)).toEqual([channelId, guildId, nowIso, '111', receipt]);
        });

        test('says that Izzy knows of the unread mail once it is reported, also when the note of that fails', async () => {
            const { inbox, checkpoints } = buildInbox();
            checkpoints.listAll.mockRejectedValue(failure);
            await inbox.loadUnread();
            await expect(inbox.recordUnreadReported([])).rejects.toBe(failure);

            await inbox.recordActivity(channelId, guildId, '111', nowIso);

            expect(checkpoints.updateLastSeen).toHaveBeenCalledWith(channelId, guildId, nowIso, '111', { ...receipt, unreadPending: false });
        });

        /** Records a live message; returns whether messages can be missing before it. */
        async function isUnreadPending({ inbox, checkpoints }: ReturnType<typeof buildInbox>, messageId: string, id = channelId): Promise<boolean | undefined> {
            await inbox.recordActivity(id, guildId, messageId, nowIso);
            return checkpoints.updateLastSeen.mock.calls.at(-1)?.[4]?.unreadPending;
        }

        test('says whether messages can be missing before each message', async () => {
            const built = buildInbox();
            const { inbox } = built;
            const receipts = (messageId: string) => isUnreadPending(built, messageId);
            await receipts('110');
            expect(await receipts('111')).toBe(false);
            inbox.noteConnectionLost();
            await inbox.noteConnectionResumed();
            expect(await receipts('112')).toBe(true);

            inbox.noteConnectionLost();
            expect(await receipts('113')).toBe(true);
            expect(await receipts('114')).toBe(false);
            inbox.noteConnectionLost();
            expect(await receipts('115')).toBe(true);
            inbox.noteConnectionReplaced();
            expect(await receipts('116')).toBe(false);
            inbox.noteConnectionLost();
            inbox.noteConnectionReplaced();
            expect(await receipts('117')).toBe(true);

            inbox.noteConnectionReplaced();
            await inbox.loadUnread();
            await inbox.recordUnreadReported([]);
            expect(await receipts('118')).toBe(false);
            inbox.noteConnectionLost();
            expect(await receipts('119')).toBe(true);
            inbox.noteConnectionLost();
            await inbox.noteConnectionResumed();
            expect(await receipts('120')).toBe(false);
        });

        test('says that messages can be missing in a server that becomes available, until a later search is reported, and nothing new of the other channels', async () => {
            const built = buildInbox({ registered: [channelId, secondId] });
            const { inbox } = built;
            await inbox.loadUnread();
            await inbox.recordUnreadReported([]);
            await isUnreadPending(built, '110');
            // One that arrived before, but is recorded after it.
            inbox.noteSeen(channelId, '111');
            inbox.noteServerAvailable([channelId]);
            expect(await isUnreadPending(built, '111')).toBe(false);
            // The report of the earlier search.
            await inbox.recordUnreadReported([]);
            expect(await isUnreadPending(built, '112')).toBe(true);
            expect(await isUnreadPending(built, '211', secondId)).toBe(false);

            inbox.noteServerAvailable([channelId]);
            await inbox.loadUnread();
            await inbox.recordUnreadReported([]);
            expect(await isUnreadPending(built, '113')).toBe(false);
        });

        test('says that messages can be missing in a server that became available during the search', async () => {
            const built = buildInbox();
            const { inbox, searchMessages } = built;
            searchMessages.mockImplementationOnce(async () => {
                inbox.noteServerAvailable([channelId]);
                return searchResponse([]);
            });
            await inbox.loadUnread();
            await inbox.recordUnreadReported([]);

            expect(await isUnreadPending(built, '111')).toBe(true);
        });
    });

    describe('recordUnreadReported', () => {
        test('takes the unread mail out of every checkpoint of a searched channel that holds some, and rejects when that fails', async () => {
            const [plain, failing, reported, unregistered, uninitialized] = ['1', '2', '3', '4', '5'].map(id => createChannelId(id));
            const unrecovered: DiscordChannelCheckpoint['unrecovered'] = [{ kind: 'unread', after: { at: nowIso }, through: { at: nowIso } }];
            const stored = [checkpointOf({ channelId: plain }), ...[failing, reported, unregistered, uninitialized].map(id => checkpointOf({ channelId: id, unrecovered }))];
            const { inbox, checkpoints } = buildInbox({ registered: [plain, failing, reported, uninitialized], stored });
            checkpoints.load.mockImplementation(async id => (id === uninitialized ? undefined : stored.find(checkpoint => checkpoint.channelId === id)));
            checkpoints.recordUnreadReported.mockRejectedValueOnce(failure);
            await inbox.recordUnreadReported([]);
            // Nothing was searched yet, so Izzy cannot know of it.
            expect(checkpoints.recordUnreadReported).not.toHaveBeenCalled();
            await inbox.loadUnread();

            await expect(inbox.recordUnreadReported([])).rejects.toBe(failure);
            expect(checkpoints.recordUnreadReported.mock.calls).toEqual([[failing], [reported]]);
        });

        test('makes the mail that Izzy was told of known, but not what became unread since', async () => {
            const found = [message('1')];
            const { inbox } = buildInbox({ found });
            await inbox.loadUnread();
            const told = inbox.listUnread();
            found.push(message('2'));
            await inbox.loadUnread();
            await inbox.recordUnreadReported(told);
            expect(inbox.hasUnreported).toBe(true);

            await inbox.recordUnreadReported(inbox.listUnread());
            expect(inbox.hasUnreported).toBe(false);
        });
    });

    test('recordHandled and recordReplayed each store the message in their own way', async () => {
        const { inbox, checkpoints } = buildInbox();

        await inbox.recordHandled(channelId, '555', nowIso);
        expect(checkpoints.updateHandled.mock.calls).toEqual([[channelId, '555', nowIso]]);
        expect(checkpoints.recordReplayed).not.toHaveBeenCalled();
        expect(mockLogger.debug.mock.calls).toEqual([[{ channelId, messageId: '555', at: nowIso, msg: 'Channel handled watermark recorded' }]]);

        await inbox.recordReplayed(channelId, '666', minuteAgoIso);
        expect(checkpoints.recordReplayed.mock.calls).toEqual([[channelId, '666', minuteAgoIso]]);
        expect(checkpoints.updateHandled).toHaveBeenCalledTimes(1);
    });

    describe('replayUnhandled', () => {
        const handled = { messageId: '100', at: '2025-01-25T10:00:00.000Z' };
        const lastSeenAt = '2025-01-25T11:00:00.000Z';
        /** Checkpoints of channels that received messages after the last answered one. */
        const unanswered = (...ids: ChannelId[]): DiscordChannelCheckpoint[] => ids.map(id => checkpointOf({ channelId: id, lastSeenAt, handled }));

        test('searches from the last answered message to 1 ms after the last received one, because the search excludes its end', async () => {
            const { inbox, searchMessages } = buildInbox({ stored: unanswered(channelId) });

            expect(await inbox.replayUnhandled()).toEqual([]);

            expect(searchMessages.mock.calls).toEqual([[{
                channelId, startTime: new Date(handled.at), endTime: new Date('2025-01-25T11:00:00.001Z'), limit: 100, summarizeOverflow: false,
            }]]);
        });

        test('returns only messages after the last answered one that are not the bot\'s own', async () => {
            const { inbox } = buildInbox({ stored: unanswered(channelId), found: ['99', '100', '101', '102'].map(id => message(id)) });
            inbox.setBotUserId(createUserId('user-101'));

            expect(idsOf(await inbox.replayUnhandled())).toEqual(['102']);
        });

        test('returns a message with the Discord ID of its author beside the display name, and does not make it unread mail', async () => {
            const { inbox } = buildInbox({ stored: unanswered(channelId), found: [message('300', { timestamp: minuteAgoIso })] });

            expect(await inbox.replayUnhandled()).toEqual([{
                id: '300', channelId, channelName: `name-of-${channelId}`, guildId, author: 'User 300', authorId: 'user-300', content: 'text of 300', timestamp: minuteAgoIso, isRead: false,
            }]);
            expect(inbox.getUnreadOverview()).toEqual({ totalUnread: 0, channels: [] });
            expect(inbox.getChannelMessages(channelId)).toEqual([]);
        });

        test.each([
            ['skips a channel in which nothing was answered yet', { handled: undefined }, 0],
            ['skips a channel whose last message was answered', { lastSeenAt: handled.at, handled }, 0],
            ['searches for a newer message of the same time', { lastSeenAt: handled.at, lastSeenMessageId: '101', handled }, 1],
            ['skips a channel whose last message was answered, whatever its time', { lastSeenAt, lastSeenMessageId: '100', handled }, 0],
        ])('%s', async (_name, position, searches) => {
            const { inbox, searchMessages, registry } = buildInbox({ stored: [checkpointOf(position)] });

            expect(await inbox.replayUnhandled()).toEqual([]);
            expect(searchMessages).toHaveBeenCalledTimes(searches);
            expect(registry.channelName).toHaveBeenCalledTimes(searches);
        });

        test('returns the messages channel by channel, each in the order of their IDs', async () => {
            const { inbox } = buildInbox({
                stored: unanswered(secondId, channelId),
                found:  [message('200'), message('1000', { channelId: secondId }), message('301', { channelId: secondId }), message('150', { channelId: secondId })],
            });

            expect(idsOf(await inbox.replayUnhandled())).toEqual(['150', '301', '1000', '200']);
        });

        test('replays the other channels when the search of one fails, and records nothing for that one', async () => {
            const { inbox, checkpoints, searchMessages } = buildInbox({ stored: unanswered(channelId, secondId), found: [message('200'), message('300', { channelId: secondId })] });
            searchMessages.mockRejectedValueOnce(failure);

            expect(idsOf(await inbox.replayUnhandled())).toEqual(['300']);

            expect(mockLogger.warn.mock.calls).toEqual([[{ channelId, error: failure, msg: 'Cannot replay unanswered messages: the search failed' }]]);
            expect(checkpoints.updateHandled).not.toHaveBeenCalled();
            expect(checkpoints.recordReplayed).not.toHaveBeenCalled();
        });

        test('in a muted channel, fetches the original messages of at most five replies at a time, and returns every reply to the bot', async () => {
            const replies = ['101', '102', '103', '104', '105', '106'];
            const { inbox, getMessageById, registry } = buildInbox({ stored: unanswered(channelId), found: replies.map(id => message(id, { replyTo: '50' })) });
            inbox.setBotUserId(createUserId('user-50'));
            registry.processesOrdinaryMessages.mockResolvedValue(false);
            const original = Promise.withResolvers<DiscordSearchResult>();
            getMessageById.mockReturnValue(original.promise);

            const replay = inbox.replayUnhandled();
            flushMicrotasks();
            expect(getMessageById).toHaveBeenCalledTimes(5);

            original.resolve(message('50'));
            expect(idsOf(await replay)).toEqual(replies);
        });

        test('returns an ordinary message of a muted channel too while the ID of the bot is not known', async () => {
            const { inbox, registry } = buildInbox({ stored: unanswered(channelId), found: [message('101')] });
            registry.processesOrdinaryMessages.mockResolvedValue(false);

            expect(idsOf(await inbox.replayUnhandled())).toEqual(['101']);
        });

        test('rejects when the checkpoints cannot be read', async () => {
            const { inbox, checkpoints } = buildInbox();
            checkpoints.listAll.mockRejectedValue(failure);

            await expect(inbox.replayUnhandled()).rejects.toBe(failure);
        });

        test('replays every channel when the registry does not know one, and shows the ID of that one', async () => {
            const ids = [channelId, secondId, thirdId];
            const { inbox, registry } = buildInbox({ stored: unanswered(...ids), found: ids.map(id => message('200', { channelId: id })) });
            registry.channelName.mockImplementation(id => (id === secondId ? undefined : `name-of-${id}`));

            const replayed = await inbox.replayUnhandled();

            expect(replayed.map(entry => [entry.channelId, entry.id, entry.channelName])).toEqual([
                [channelId, '200', `name-of-${channelId}`],
                [secondId, '200', secondId],
                [thirdId, '200', `name-of-${thirdId}`],
            ]);
        });
    });

    describe.each([
        ['catch-up', (inbox: InboxManager): Promise<unknown> => inbox.loadUnread()],
        ['replay', (inbox: InboxManager): Promise<unknown> => inbox.replayUnhandled()],
    ])('a %s search', (purpose, search) => {
        const stored = [checkpointOf({ handled: { messageId: '100', at: '2025-01-25T10:00:00.000Z' } })];

        test('that reached the fetch limit is logged', async () => {
            const { inbox, searchMessages } = buildInbox({ stored });
            searchMessages.mockResolvedValue(searchResponse([], { coverage: 'limitReached', fetched: 100, matchedInFetched: 98 }));

            await search(inbox);

            expect(mockLogger.warn.mock.calls).toEqual([[
                { channelId, coverage: 'limitReached', fetched: 100, matchedInFetched: 98 },
                `Discord inbox ${purpose} reached message fetch limit`,
            ]]);
        });

        test('that is complete gives no warning', async () => {
            const { inbox, searchMessages } = buildInbox({ stored });

            await search(inbox);

            expect(searchMessages).toHaveBeenCalledTimes(1);
            expect(mockLogger.warn).not.toHaveBeenCalled();
        });
    });
});
