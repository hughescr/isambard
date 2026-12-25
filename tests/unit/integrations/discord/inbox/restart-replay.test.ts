/**
 * What a restart finds again: the real `InboxManager`, `CheckpointManager`, search service and
 * message fetcher over one in-memory store and a fake Discord channel that applies Discord's own
 * paging rule (`before` is EXCLUSIVE, newest first). A mocked `searchMessages` cannot see an
 * off-by-one between a checkpoint time and the snowflake that the fetcher derives from it.
 */
import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test';
import { logger } from '@hughescr/logger';
import type { Client, Message } from 'discord.js';
import { createFakeOperationalStateStore, type FakeOperationalStateStore } from '../../../../helpers/fake-operational-state-store';
import { mockLogger } from '../../../../setup';
import { systemClock, type Conductor } from '@/agent';
import { createBootRecoveryRuntime } from '@/app/runtime';
import type { DiscordCapability } from '@/integrations/discord/capability';
import type { ChannelRegistryManager, ResponseRouter } from '@/integrations/discord/channel-registry';
import { CheckpointManager } from '@/integrations/discord/inbox/checkpoint-manager';
import { InboxManager } from '@/integrations/discord/inbox/inbox-manager';
import { createIngressGate } from '@/integrations/discord/ingress-gate';
import { createMessageFetcher } from '@/integrations/discord/message-history/fetcher';
import { createMessageSearchService } from '@/integrations/discord/message-history/search';
import { timestampToSnowflake } from '@/integrations/discord/message-history/snowflake';
import { runConductorInboxInit } from '@/integrations/discord/setup/catchup-setup';
import { createChannelId, createGuildId, DM_SCOPE, type ChannelId } from '@/integrations/discord/types';

const IZZY = '900000000000000001';
const CRAIG = '100000000000000001';
const guildId = createGuildId('800000000000000001');
const general = createChannelId('200000000000000001');
const other = createChannelId('200000000000000002');
const T0 = Date.parse('2026-01-10T12:00:00.000Z');
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

interface PostedMessage {
    id:        string
    channelId: ChannelId
    createdAt: Date
    message:   Message
}

/** A message created `offsetMs` after {@link T0}; `sequence` orders messages within one millisecond. */
function post(offsetMs: number, options: { sequence?: number, channelId?: ChannelId, authorId?: string, content?: string, replyTo?: string } = {}): PostedMessage {
    const createdAt = new Date(T0 + offsetMs);
    const { sequence = 1, channelId = general, authorId = CRAIG, replyTo } = options;
    const id = (BigInt(timestampToSnowflake(createdAt)) + BigInt(sequence)).toString();
    const { content = `text of ${id}` } = options;
    const message = {
        id,
        channelId,
        guildId,
        createdAt,
        author:       { id: authorId, username: 'craig', displayName: 'Craig' },
        content,
        cleanContent: content.replace(/<@!?\d+>/, '@Izzy'),
        attachments:  new Map(),
        embeds:       [],
        reactions:    { cache: new Map() },
        reference:    replyTo === undefined ? null : { messageId: replyTo },
    } as unknown as Message;
    return { id, channelId, createdAt, message };
}

describe('messages found again after a restart', () => {
    let store: FakeOperationalStateStore;
    let discord: PostedMessage[];
    let inaccessible: Set<string>;
    /** What a channel's message fetch rejects with. */
    let messageErrors: Map<string, Error>;
    /** The channels whose message fetch gets no answer. */
    let hanging: Set<string>;
    let muted: Set<string>;
    /** The channels that the registry knows. One whose lookup failed is not among them. */
    let registered: ChannelId[];
    let channelRequests: string[];
    let maxCatchUpMessages: number;
    const summarizeMessageBatch = mock(async () => []);

    beforeEach(() => {
        maxCatchUpMessages = 100;
        summarizeMessageBatch.mockClear();
        jest.useFakeTimers();
        jest.setSystemTime(new Date(T0 + HOUR_MS));
        store = createFakeOperationalStateStore();
        discord = [];
        inaccessible = new Set();
        messageErrors = new Map();
        hanging = new Set();
        muted = new Set();
        registered = [general];
        channelRequests = [];
        mockLogger.warn.mockClear();
    });

    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    function fakeClient(): Client {
        return {
            user:     { id: IZZY },
            channels: {
                fetch: async (channelId: string) => {
                    channelRequests.push(channelId);
                    return inaccessible.has(channelId)
                        ? null
                        : {
                            isTextBased: () => true,
                            messages:    {
                                fetch: async (request: string | { before: string, limit: number }) => {
                                    const error = messageErrors.get(channelId);
                                    if(error) {
                                        throw error;
                                    }
                                    if(hanging.has(channelId)) {
                                        return Promise.withResolvers<never>().promise;
                                    }
                                    if(typeof request === 'string') {
                                        const found = discord.find(posted => posted.channelId === channelId && posted.id === request);
                                        if(!found) {
                                            throw new Error('Unknown Message');
                                        }
                                        return found.message;
                                    }
                                    const { before, limit } = request;
                                    return new Map(
                                        discord
                                            .filter(posted => posted.channelId === channelId && BigInt(posted.id) < BigInt(before))
                                            .toSorted((a, b) => Number(BigInt(b.id) - BigInt(a.id)))
                                            .slice(0, limit)
                                            .map(posted => [posted.id, posted.message])
                                    );
                                },
                            },
                        };
                },
            },
        } as unknown as Client;
    }

    /** One process's inbox over the shared store and Discord; a second call is the next start. */
    function start(): InboxManager {
        const inbox = new InboxManager({
            checkpointManager:    new CheckpointManager({ store }),
            messageSearchService: createMessageSearchService({
                fetcher:    createMessageFetcher(fakeClient()),
                summarizer: { summarizeMessageBatch },
            }),
            config:          { maxCatchUpMessages },
            channelRegistry: {
                getUnmutedChannels:        async () => registered.map(channelId => ({ channelId, channelName: `#${channelId}`, guildId, isMuted: false })),
                processesOrdinaryMessages: async (channelId: ChannelId, isDM: boolean) => isDM || !muted.has(channelId),
            } as unknown as ChannelRegistryManager,
        });
        inbox.setBotUserId(IZZY);
        return inbox;
    }

    /** Discord delivers `messages` live: each is stored there and its receipt is checkpointed. */
    async function receive(inbox: InboxManager, ...messages: PostedMessage[]): Promise<void> {
        for(const posted of messages) {
            discord.push(posted);
            // eslint-disable-next-line no-await-in-loop -- receipts are recorded in arrival order
            await inbox.recordActivity(posted.channelId, guildId, posted.id, posted.createdAt.toISOString());
        }
    }

    async function answer(inbox: InboxManager, posted: PostedMessage): Promise<void> {
        await inbox.recordHandled(posted.channelId, posted.id, posted.createdAt.toISOString());
    }

    async function replayedIds(inbox: InboxManager = start()): Promise<string[]> {
        const replayed = await inbox.replayUnhandled();
        return replayed.map(message => message.id);
    }

    async function settle(): Promise<void> {
        for(let i = 0; i < 50; i++) {
            // eslint-disable-next-line no-await-in-loop -- sequential: each turn of the queue can start the next step
            await Promise.resolve();
        }
    }

    test('the newest received message is found in a channel with history', async () => {
        const inbox = start();
        const [answered, interrupted] = [post(0), post(5000)];
        await receive(inbox, answered);
        await answer(inbox, answered);
        await receive(inbox, interrupted);

        expect(await replayedIds()).toEqual([interrupted.id]);
    });

    test('no summary is made of the missed messages beyond the limit, by the replay or by the unread load', async () => {
        const inbox = start();
        const [answered, first, second] = [post(0), post(5000), post(6000)];
        await receive(inbox, answered);
        await answer(inbox, answered);
        await receive(inbox, first, second);
        discord.push(post(7000), post(8000));
        // Each search also finds the message at which it starts, and that one counts.
        maxCatchUpMessages = 2;

        const restarted = start();
        await restarted.replayUnhandled();
        await restarted.loadUnread();

        expect(restarted.getChannelMessages(general).map(message => message.timestamp)).toEqual(['2026-01-10T12:00:07.000Z']);
        expect(summarizeMessageBatch).not.toHaveBeenCalled();
    });

    test('every unanswered message is found, oldest first, and nothing newer than the last receipt', async () => {
        const inbox = start();
        const [answered, first, second, unreceived] = [post(0), post(5000), post(6000), post(6001)];
        await receive(inbox, answered);
        await answer(inbox, answered);
        await receive(inbox, first, second);
        discord.push(unreceived);

        expect(await replayedIds()).toEqual([first.id, second.id]);
    });

    test('a first message is found in a channel without history, without the messages before it', async () => {
        const [older, sameMillisecond, first] = [post(-1), post(0, { sequence: 1 }), post(0, { sequence: 2 })];
        discord.push(older, sameMillisecond);
        await receive(start(), first);

        expect(await replayedIds()).toEqual([first.id]);
    });

    test('nothing is found once every message was answered', async () => {
        const inbox = start();
        const [first, second] = [post(0), post(5000)];
        await receive(inbox, first, second);
        await answer(inbox, second);

        expect(await replayedIds()).toEqual([]);
    });

    test('an unanswered message is found when it shares its millisecond with the answered one', async () => {
        const inbox = start();
        const [answered, unanswered] = [post(0, { sequence: 1 }), post(0, { sequence: 2 })];
        await receive(inbox, answered, unanswered);
        await answer(inbox, answered);

        expect(await replayedIds()).toEqual([unanswered.id]);
    });

    test('two unanswered messages of one millisecond are both found', async () => {
        const inbox = start();
        const [answered, first, second] = [post(0), post(5000, { sequence: 1 }), post(5000, { sequence: 2 })];
        await receive(inbox, answered);
        await answer(inbox, answered);
        await receive(inbox, first, second);

        expect(await replayedIds()).toEqual([first.id, second.id]);
    });

    test('a receipt recorded out of order does not hide the newer message', async () => {
        const inbox = start();
        const [answered, older, newer] = [post(0), post(5000), post(5001)];
        await receive(inbox, answered);
        await answer(inbox, answered);
        await receive(inbox, newer, older);

        expect(await replayedIds()).toEqual([older.id, newer.id]);
    });

    test('Izzy\'s own messages are left out', async () => {
        const inbox = start();
        const [answered, own, interrupted] = [post(0), post(4000, { authorId: IZZY }), post(5000)];
        await receive(inbox, answered);
        await answer(inbox, answered);
        discord.push(own);
        await receive(inbox, interrupted);

        expect(await replayedIds()).toEqual([interrupted.id]);
    });

    test('an excluded channel (perch-time) is not replayed', async () => {
        const inbox = start();
        const [perch, interrupted] = [post(0, { channelId: other }), post(0)];
        await receive(inbox, perch, interrupted);

        const replayed = await start().replayUnhandled({ excludeChannelIds: new Set([other]) });

        expect(replayed.map(message => message.id)).toEqual([interrupted.id]);
    });

    test('a channel that is no longer accessible is skipped, and stays unhandled', async () => {
        const [gone, interrupted] = [post(0), post(0, { channelId: other })];
        await receive(start(), gone, interrupted);
        inaccessible.add(general);

        expect(await replayedIds()).toEqual([interrupted.id]);
        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        expect(mockLogger.warn).toHaveBeenCalledWith({
            channelId: general, msg: 'Cannot replay unanswered messages: Discord channel is not accessible',
        });

        inaccessible.clear();
        expect(await replayedIds()).toEqual([gone.id, interrupted.id]);
    });

    test('a channel that still opens but refuses its messages is skipped too', async () => {
        const [refused, interrupted] = [post(0), post(0, { channelId: other })];
        await receive(start(), refused, interrupted);
        messageErrors.set(general, Object.assign(new Error('Missing Access'), { code: 50_001 }));

        expect(await replayedIds()).toEqual([interrupted.id]);
    });

    test('a channel whose search gets no answer is skipped after 15 seconds, and stays unhandled', async () => {
        const [stuck, interrupted] = [post(0), post(0, { channelId: other })];
        await receive(start(), stuck, interrupted);
        hanging.add(general);
        let result: string[] | undefined;
        const replay = replayedIds().then((ids) => {
            result = ids;
            return undefined;
        });

        await settle();
        jest.advanceTimersByTime(14_999);
        await settle();
        expect(result).toBeUndefined();
        expect(mockLogger.warn).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        await replay;

        expect(result).toEqual([interrupted.id]);
        expect(mockLogger.warn.mock.calls).toEqual([
            [{ channelId: general, msg: expect.stringMatching(/^Cannot replay unanswered messages: .*no answer within 15 seconds$/) }],
        ]);

        hanging.clear();
        expect(await replayedIds()).toEqual([stuck.id, interrupted.id]);
    });

    describe('in a muted channel', () => {
        beforeEach(() => {
            muted.add(general);
        });

        test('only mentions of Izzy and replies to Izzy are replayed', async () => {
            const [own, craigs] = [post(0, { authorId: IZZY }), post(1000)];
            const ordinary = post(2000);
            const mention = post(3000, { content: `<@${IZZY}> hello` });
            const reply = post(4000, { replyTo: own.id });
            const replyToOther = post(5000, { replyTo: craigs.id });
            const replyToDeleted = post(6000, { replyTo: '123' });
            const last = post(7000, { content: `<@!${IZZY}> hello again` });
            discord.push(own);
            await receive(start(), craigs);
            await answer(start(), craigs);
            discord.push(ordinary);
            await receive(start(), mention, reply);
            discord.push(replyToOther, replyToDeleted);
            await receive(start(), last);

            expect(await replayedIds()).toEqual([mention.id, reply.id, last.id]);
        });

        test('direct messages are replayed', async () => {
            const message = post(0);
            discord.push(message);
            await start().recordActivity(general, DM_SCOPE, message.id, message.createdAt.toISOString());

            expect(await replayedIds()).toEqual([message.id]);
        });
    });

    describe('messages that arrive live during a start', () => {
        /** What a start lists as unread mail of the channel. */
        async function unreadIds(inbox: InboxManager = start()): Promise<string[]> {
            await inbox.loadUnread();
            return inbox.getChannelMessages(general).map(message => message.id);
        }

        /** Notes and records messages, as the message handler does. */
        async function receiveLive(inbox: InboxManager, ...messages: PostedMessage[]): Promise<void> {
            for(const posted of messages) {
                inbox.noteSeen(posted.channelId, posted.id);
            }
            await receive(inbox, ...messages);
        }

        test('do not move the start of the unread mail', async () => {
            await start().loadUnread();
            const [missed, live] = [post(HOUR_MS + 1000), post(HOUR_MS + 2000)];
            jest.setSystemTime(live.createdAt);
            discord.push(missed);
            const inbox = start();
            await receiveLive(inbox, live);

            expect(await unreadIds(inbox)).toEqual([missed.id]);
        });

        test('do not lose the unread mail when its search failed: the next start lists it, but not the live ones', async () => {
            const [answered, missed, live, second] = [post(0), post(5000), post(9000), post(9500)];
            await receive(start(), answered);
            await answer(start(), answered);
            discord.push(missed);
            messageErrors.set(general, new Error('read ECONNRESET'));
            const failed = start();
            expect(await unreadIds(failed)).toEqual([]);
            await failed.recordUnreadReported(failed.listUnread());
            await receiveLive(failed, live, second);
            await answer(failed, second);

            messageErrors.clear();
            const next = start();
            expect(await unreadIds(next)).toEqual([missed.id]);
            expect(await replayedIds(next)).toEqual([]);
            await next.recordUnreadReported(next.listUnread());

            expect(await unreadIds()).toEqual([]);
        });

        test('do not lose the unread mail when the process stops before Izzy knows of it', async () => {
            const [answered, missed, live] = [post(0), post(5000), post(9000)];
            await receive(start(), answered);
            await answer(start(), answered);
            discord.push(missed);
            const stopped = start();
            await receiveLive(stopped, live);
            await answer(stopped, live);
            expect(await unreadIds(stopped)).toEqual([missed.id]);

            expect(await unreadIds()).toEqual([missed.id]);
        });

        test('keep the unread mail of two failed starts', async () => {
            const [answered, first, firstLive, second, secondLive] = [post(0), post(5000), post(9000), post(12_000), post(15_000)];
            await receive(start(), answered);
            discord.push(first);
            await receiveLive(start(), firstLive);
            discord.push(second);
            await receiveLive(start(), secondLive);

            expect(await unreadIds()).toEqual([first.id, second.id]);
        });

        test('are not listed as unread mail when they come after Izzy knows of it', async () => {
            const [answered, live] = [post(0), post(9000)];
            await receive(start(), answered);
            await answer(start(), answered);
            const inbox = start();
            expect(await unreadIds(inbox)).toEqual([]);
            await inbox.recordUnreadReported(inbox.listUnread());
            await receiveLive(inbox, live);

            expect(await unreadIds()).toEqual([]);
            expect(await replayedIds()).toEqual([live.id]);
        });

        test('do not hide a missed message that shares its millisecond with the last one before the stop', async () => {
            const [answered, missed, missedToo, live] = [post(0, { sequence: 1 }), post(0, { sequence: 2 }), post(9000, { sequence: 1 }), post(9000, { sequence: 2 })];
            await receive(start(), answered);
            await answer(start(), answered);
            discord.push(missed, missedToo);

            expect(await unreadIds()).toEqual([missed.id, missedToo.id]);

            const inbox = start();
            await receiveLive(inbox, live);
            expect(await unreadIds(inbox)).toEqual([missed.id, missedToo.id]);
        });

        test('a new position leaves no gap to search; the smallest gap before the start is searched', async () => {
            expect(await unreadIds()).toEqual([]);
            expect(channelRequests).toEqual([]);

            jest.setSystemTime(new Date(T0 + HOUR_MS + 1));
            await unreadIds();
            expect(channelRequests).toEqual([general]);
        });

        test('are where the catch-up after a lost connection begins; the older unread mail is searched in any case', async () => {
            const [answered, missed, live, dropped] = [post(0), post(5000), post(HOUR_MS), post(HOUR_MS + 5000)];
            await receive(start(), answered);
            discord.push(missed);
            const inbox = start();
            await receiveLive(inbox, live);
            jest.setSystemTime(new Date(T0 + HOUR_MS + 9999));
            expect(await inbox.loadUnread()).toBe(1);

            inbox.noteConnectionLost();
            discord.push(dropped);
            inbox.noteConnectionReplaced();
            expect(await inbox.loadUnread()).toBe(1);
            expect(inbox.getChannelMessages(general).map(message => message.id)).toEqual([missed.id, dropped.id]);
        });

        test('leave a position without a message id after the whole of its millisecond', async () => {
            await start().loadUnread();
            const [before, missed] = [post(HOUR_MS), post(HOUR_MS + 1)];
            jest.setSystemTime(new Date(T0 + (2 * HOUR_MS)));
            discord.push(before, missed);

            expect(await unreadIds()).toEqual([missed.id]);
        });

        test('do not end the repetition of a replay whose search got no answer, and are not repeated by it', async () => {
            const [answered, unanswered, live] = [post(0), post(5000), post(9000)];
            await receive(start(), answered);
            await answer(start(), answered);
            await receive(start(), unanswered);
            hanging.add(general);
            const inbox = start();
            const replay = replayedIds(inbox);
            await settle();
            jest.advanceTimersByTime(15_000);
            expect(await replay).toEqual([]);
            await receiveLive(inbox, live);
            await answer(inbox, live);
            hanging.clear();

            const next = start();
            expect(await replayedIds(next)).toEqual([unanswered.id]);
            await next.recordReplayed(general, unanswered.id, unanswered.createdAt.toISOString());

            expect(await replayedIds()).toEqual([]);
        });

        test('are left to the ingress gate: only older messages are replayed', async () => {
            const [unanswered, live] = [post(0), post(5000)];
            await receive(start(), unanswered);
            const inbox = start();
            await receiveLive(inbox, live);

            expect(await replayedIds(inbox)).toEqual([unanswered.id]);
            // This process stopped before it answered either.
            expect(await replayedIds()).toEqual([unanswered.id, live.id]);
        });

        test('do not bring back what is older than the 7 days of maxCatchUpAgeDays', async () => {
            const [answered, unanswered, live] = [post(0), post(5000), post(9000)];
            await receive(start(), answered);
            await answer(start(), answered);
            await receive(start(), unanswered);
            await receiveLive(start(), live);
            jest.setSystemTime(new Date(unanswered.createdAt.getTime() + (7 * DAY_MS)));
            expect(await replayedIds()).toEqual([unanswered.id, live.id]);

            jest.setSystemTime(new Date(unanswered.createdAt.getTime() + (7 * DAY_MS) + 1));
            expect(await replayedIds()).toEqual([live.id]);
        });

        test('leave the unread mail when they are noted after its load', async () => {
            await start().loadUnread();
            const [first, second] = [post(HOUR_MS + 1000), post(HOUR_MS + 2000)];
            jest.setSystemTime(new Date(T0 + (2 * HOUR_MS)));
            discord.push(first, second);
            const inbox = start();
            expect(await inbox.loadUnread()).toBe(2);

            inbox.noteSeen(general, first.id);
            inbox.noteSeen(other, second.id);

            expect(inbox.getChannelMessages(general).map(message => message.id)).toEqual([second.id]);
        });
    });

    test('a network failure ends the replay and is not taken for a channel without access', async () => {
        await receive(start(), post(0), post(0, { channelId: other }));
        const reset = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
        messageErrors.set(general, reset);

        await expect(start().replayUnhandled()).rejects.toMatchObject({ name: 'MessageFetchError', cause: reset });
    });

    describe('older than the 7 days of maxCatchUpAgeDays', () => {
        const now = T0 + HOUR_MS;

        test('a channel whose last message is older is skipped without a Discord request', async () => {
            await receive(start(), post(now - (7 * DAY_MS) - 1 - T0));

            expect(await replayedIds()).toEqual([]);
            expect(channelRequests).toEqual([]);
        });

        test('a last message of exactly that age is still replayed', async () => {
            const oldest = post(now - (7 * DAY_MS) - T0);
            await receive(start(), oldest);

            expect(await replayedIds()).toEqual([oldest.id]);
        });

        test('only the older messages of a channel are left out', async () => {
            const [tooOld, recent] = [post(now - (7 * DAY_MS) - 1 - T0), post(0)];
            await receive(start(), tooOld, recent);

            expect(await replayedIds()).toEqual([recent.id]);
        });
    });

    describe('messages that Izzy marked as read', () => {
        /** An answered message, then two of one millisecond that arrived while Izzy was stopped. */
        async function offlineMail(): Promise<{ inbox: InboxManager, first: PostedMessage, second: PostedMessage }> {
            const [answered, first, second] = [post(0), post(5000, { sequence: 1 }), post(5000, { sequence: 2 })];
            await receive(start(), answered);
            await answer(start(), answered);
            discord.push(first, second);
            const inbox = start();
            expect(await inbox.loadUnread()).toBe(2);
            return { inbox, first, second };
        }

        test('are not replayed after markChannelRead', async () => {
            const { inbox } = await offlineMail();
            await inbox.markChannelRead(general);

            expect(await replayedIds()).toEqual([]);
        });

        test('are not replayed after markAsRead, even when a later message is unanswered', async () => {
            const { inbox, first, second } = await offlineMail();
            await inbox.markAsRead(general, [first.id, second.id]);
            const interrupted = post(9000);
            await receive(inbox, interrupted);

            expect(await replayedIds()).toEqual([interrupted.id]);
        });

        test('do not hide a live message that arrived before Izzy marked them, and do not come back with it', async () => {
            const { inbox, second } = await offlineMail();
            const interrupted = post(9000);
            await receive(inbox, interrupted);
            await inbox.markAsRead(general, [second.id]);

            expect(await replayedIds()).toEqual([interrupted.id]);
        });

        test.each([
            ['markAsRead', (inbox: InboxManager, id: string) => inbox.markAsRead(general, [id])],
            ['markChannelRead', (inbox: InboxManager) => inbox.markChannelRead(general)],
        ] as const)('do not hide an older message that is still unanswered (%s)', async (_name, markRead) => {
            const [answered, unanswered, offline] = [post(0), post(5000), post(9000)];
            await receive(start(), answered);
            await answer(start(), answered);
            await receive(start(), unanswered);
            discord.push(offline);
            const inbox = start();
            await inbox.loadUnread();

            await markRead(inbox, offline.id);

            // The message that was read is replayed as well, but it is not listed as unread mail again.
            expect(await replayedIds()).toEqual([unanswered.id, offline.id]);
            expect(await start().loadUnread()).toBe(0);
        });

        test('keep the guild of the channel when no live message has named it in this process', async () => {
            const { inbox } = await offlineMail();
            await inbox.markChannelRead(general);

            expect(await new CheckpointManager({ store }).load(general)).toMatchObject({ guildId });
        });
    });

    describe('messages missed while the connection to Discord was lost', () => {
        /** A message `secondsAgo` seconds before now. */
        const ago = (secondsAgo: number, channelId = general): PostedMessage => post(HOUR_MS - (secondsAgo * 1000), { channelId });

        const unreadIds = (inbox: InboxManager): string[] => inbox.getChannelMessages(general).map(message => message.id);

        /** `message` arrives live, through the message handler. */
        async function receiveLive(inbox: InboxManager, message: PostedMessage): Promise<void> {
            inbox.noteSeen(message.channelId, message.id);
            await receive(inbox, message);
        }

        /** A process that has received one message `secondsAgo` seconds before now, and in which Izzy knows of all the unread mail. */
        async function connected(secondsAgo = 60): Promise<InboxManager> {
            const inbox = start();
            await inbox.loadUnread();
            await inbox.recordUnreadReported(inbox.listUnread());
            await receiveLive(inbox, ago(secondsAgo));
            channelRequests = [];
            return inbox;
        }

        /** The connection is lost `secondsAgo` seconds before now. */
        function lose(inbox: InboxManager, secondsAgo: number): void {
            jest.setSystemTime(ago(secondsAgo).createdAt);
            inbox.noteConnectionLost();
            jest.setSystemTime(new Date(T0 + HOUR_MS));
        }

        /** There is a new connection, and its catch-up searches. Returns how many messages it added. */
        async function catchUp(inbox: InboxManager): Promise<number> {
            inbox.noteConnectionReplaced();
            return inbox.loadUnread();
        }

        /** What the next start lists as unread mail. */
        async function nextStart(): Promise<string[]> {
            const inbox = start();
            await inbox.loadUnread();
            return unreadIds(inbox);
        }

        test('are found in a short gap, although a live message has moved the position past them; that message is not listed', async () => {
            const inbox = await connected(6);
            const missed = ago(5);
            // The loss was noticed only after the message was sent.
            lose(inbox, 4);
            discord.push(missed);
            await receiveLive(inbox, ago(3));

            expect(await catchUp(inbox)).toBe(1);
            expect(unreadIds(inbox)).toEqual([missed.id]);
        });

        test('are found from the last-seen message on when no live message came since', async () => {
            const inbox = await connected(6);
            const missed = ago(5);
            lose(inbox, 4);
            discord.push(missed);

            expect(await catchUp(inbox)).toBe(1);
            expect(unreadIds(inbox)).toEqual([missed.id]);
        });

        test.each([['no message came', false], ['a live message came', true]])('are found from the loss on in a channel that had no position then, when %s since; also at the next start', async (_name, isLive) => {
            const inbox = start();
            lose(inbox, 5);
            const missed = ago(4);
            discord.push(ago(6), missed);
            if(isLive) {
                await receiveLive(inbox, ago(3));
            }

            expect(await catchUp(inbox)).toBe(1);
            expect(unreadIds(inbox)).toEqual([missed.id]);
            expect(await nextStart()).toEqual([missed.id]);
        });

        test('are found from the first loss on in a channel without a position; a report does not change that for a channel that was not searched', async () => {
            const inbox = start();
            const missed = ago(45);
            lose(inbox, 50);
            discord.push(missed);
            inbox.noteConnectionReplaced();
            lose(inbox, 40);
            expect(await catchUp(inbox)).toBe(1);
            expect(unreadIds(inbox)).toEqual([missed.id]);
            await inbox.recordUnreadReported(inbox.listUnread());

            lose(inbox, 10);
            const live = ago(4, other);
            await receiveLive(inbox, live);
            expect((await new CheckpointManager({ store }).load(other))!.unrecovered).toEqual([
                { kind: 'unread', after: { at: ago(50).createdAt.toISOString() }, through: { messageId: (BigInt(live.id) - 1n).toString(), at: live.createdAt.toISOString() } },
            ]);
        });

        test.each([['no message came', false], ['a live message came', true]])('are found when the connection was replaced without a loss event, and %s before the search', async (_name, isLive) => {
            const inbox = await connected();
            const missed = ago(5);
            discord.push(missed);
            inbox.noteConnectionReplaced();
            if(isLive) {
                await receiveLive(inbox, ago(4));
            }

            expect(await inbox.loadUnread()).toBe(1);
            expect(unreadIds(inbox)).toEqual([missed.id]);
            expect(await nextStart()).toEqual([missed.id]);
        });

        test('are found by the next start when a live message came first and the search then failed', async () => {
            const inbox = await connected();
            const missed = ago(50);
            lose(inbox, 55);
            discord.push(missed);
            await receiveLive(inbox, ago(40));
            messageErrors.set(general, new Error('no network'));
            expect(await catchUp(inbox)).toBe(0);
            await inbox.recordUnreadReported(inbox.listUnread());
            messageErrors.clear();

            expect(await nextStart()).toEqual([missed.id]);
        });

        test.each([['is stored already', true], ['is only made by a live message', false]])('are found when their channel is in the registry again, although a report came meanwhile and the gap %s', async (_name, isStored) => {
            const inbox = await connected();
            const [missed, live] = [ago(50), ago(40)];
            lose(inbox, 55);
            discord.push(missed);
            inbox.noteConnectionReplaced();
            if(isStored) {
                await receiveLive(inbox, live);
            }
            // The lookup of the channel failed.
            registered = [];
            await inbox.loadUnread();
            await inbox.recordUnreadReported(inbox.listUnread());
            if(!isStored) {
                await receiveLive(inbox, live);
            }
            // The next start cannot look it up either.
            const second = start();
            await second.loadUnread();
            await second.recordUnreadReported(second.listUnread());

            registered = [general];
            expect(await nextStart()).toEqual([missed.id]);
        });

        test('are found after a second loss, before the search, on which the new connection resumed', async () => {
            const inbox = await connected();
            const missed = ago(50);
            lose(inbox, 55);
            discord.push(missed);
            inbox.noteConnectionReplaced();
            await receiveLive(inbox, ago(40));
            lose(inbox, 35);
            await inbox.noteConnectionResumed();

            expect(await nextStart()).toEqual([missed.id]);
            expect(await inbox.loadUnread()).toBe(1);
            expect(unreadIds(inbox)).toEqual([missed.id]);
        });

        test('are found after a message that arrived before the loss, but whose receipt was recorded after it', async () => {
            const inbox = await connected();
            const [slow, missed, live] = [ago(50), ago(40), ago(30)];
            inbox.noteSeen(general, slow.id);
            lose(inbox, 45);
            await receive(inbox, slow);
            discord.push(missed);
            await receiveLive(inbox, live);

            expect(await catchUp(inbox)).toBe(1);
            expect(unreadIds(inbox)).toEqual([missed.id]);
        });

        test('are found when a new connection delivers a message and then fails before it is ready', async () => {
            const inbox = await connected();
            const [first, live, second, liveToo] = [ago(45), ago(40), ago(30), ago(20)];
            lose(inbox, 50);
            discord.push(first);
            await receiveLive(inbox, live);
            lose(inbox, 35);
            discord.push(second);
            await receiveLive(inbox, liveToo);

            expect(await catchUp(inbox)).toBe(2);
            expect(unreadIds(inbox)).toEqual([first.id, second.id]);
        });

        test('are found by the next start when the catch-up failed, although a live message was answered since', async () => {
            const inbox = await connected();
            const [missed, live] = [ago(50), ago(40)];
            lose(inbox, 55);
            discord.push(missed);
            messageErrors.set(general, new Error('no network'));
            expect(await catchUp(inbox)).toBe(0);
            await inbox.recordUnreadReported(inbox.listUnread());
            await receiveLive(inbox, live);
            await answer(inbox, live);
            messageErrors.clear();

            expect(await nextStart()).toEqual([missed.id]);
            expect(await replayedIds()).toEqual([]);
        });

        test('are found by the next start when the process stops before Izzy knows of them, and not once Izzy does', async () => {
            const inbox = await connected();
            const [missed, live] = [ago(50), ago(40)];
            lose(inbox, 55);
            discord.push(missed);
            await receiveLive(inbox, live);
            await answer(inbox, live);
            expect(await catchUp(inbox)).toBe(1);
            expect(await nextStart()).toEqual([missed.id]);

            await inbox.recordUnreadReported(inbox.listUnread());
            expect(await nextStart()).toEqual([]);
        });

        describe('while Izzy hears of the mail that an earlier search found', () => {
            /** The search of a start has found one message; the connection is then lost, another message is missed, and a live one arrives. */
            async function searchedBeforeLoss(): Promise<{ inbox: InboxManager, found: PostedMessage, missed: PostedMessage }> {
                await connected();
                const [found, missed] = [ago(50), ago(30)];
                discord.push(found);
                const inbox = start();
                expect(await inbox.loadUnread()).toBe(1);
                lose(inbox, 40);
                discord.push(missed);
                await receiveLive(inbox, ago(20));
                return { inbox, found, missed };
            }

            test.each([['before', true], ['after', false]])('stay to be found when the new connection comes %s the end of that report', async (_name, isBefore) => {
                const { inbox, found, missed } = await searchedBeforeLoss();
                expect(inbox.hasUnreported).toBe(true);
                if(isBefore) {
                    inbox.noteConnectionReplaced();
                }
                await inbox.recordUnreadReported(inbox.listUnread());
                expect(inbox.hasUnreported).toBe(false);
                expect(await nextStart()).toEqual([found.id, missed.id]);
                if(!isBefore) {
                    inbox.noteConnectionReplaced();
                }

                expect(await inbox.loadUnread()).toBe(1);
                expect(inbox.hasUnreported).toBe(true);
                expect(unreadIds(inbox)).toEqual([found.id, missed.id]);
                await inbox.recordUnreadReported(inbox.listUnread());
                expect(inbox.hasUnreported).toBe(false);
                expect(await nextStart()).toEqual([]);
            });

            test('are not missing after all when the connection resumes', async () => {
                const { inbox } = await searchedBeforeLoss();
                await inbox.recordUnreadReported(inbox.listUnread());
                expect(await nextStart()).toHaveLength(2);

                await inbox.noteConnectionResumed();
                expect(await nextStart()).toEqual([]);
            });

            test('are kept by a resume when Izzy does not know of the found mail yet', async () => {
                const { inbox, found, missed } = await searchedBeforeLoss();
                await inbox.noteConnectionResumed();
                expect(await nextStart()).toEqual([found.id, missed.id]);

                await inbox.recordUnreadReported(inbox.listUnread());
                expect(await nextStart()).toEqual([]);
            });
        });

        test('a resume that cannot be recorded rejects, and hides nothing of a later loss', async () => {
            const inbox = await connected();
            lose(inbox, 55);
            const failure = new Error('database is locked');
            jest.spyOn(CheckpointManager.prototype, 'listAll').mockRejectedValueOnce(failure);
            await expect(inbox.noteConnectionResumed()).rejects.toBe(failure);

            const missed = ago(40);
            lose(inbox, 45);
            discord.push(missed);
            await receiveLive(inbox, ago(30));
            expect(await catchUp(inbox)).toBe(1);
            expect(unreadIds(inbox)).toEqual([missed.id]);
        });

        test('are found after a resume on which live messages arrived', async () => {
            const inbox = await connected();
            lose(inbox, 55);
            await receiveLive(inbox, ago(50));
            await inbox.noteConnectionResumed();
            const missed = ago(40);
            lose(inbox, 45);
            discord.push(missed);
            await receiveLive(inbox, ago(30));

            expect(await catchUp(inbox)).toBe(1);
            expect(unreadIds(inbox)).toEqual([missed.id]);
        });

        test('are not searched at a start in a channel without a position: its reading starts now', async () => {
            const inbox = start();
            discord.push(ago(4));

            expect(await inbox.loadUnread()).toBe(0);
            expect(channelRequests).toEqual([]);
        });

        test('a message that arrives live after the search found it leaves the unread mail', async () => {
            const inbox = await connected();
            const [missed, late] = [ago(50), ago(1)];
            lose(inbox, 55);
            discord.push(missed, late);
            expect(await catchUp(inbox)).toBe(2);
            inbox.noteSeen(general, late.id);

            expect(unreadIds(inbox)).toEqual([missed.id]);
        });

        test('are added to the mail that is still unread, and what is listed or read already is not added again', async () => {
            const inbox = await connected();
            const [read, unread, missed] = [ago(50), ago(40), ago(30)];
            lose(inbox, 55);
            discord.push(read, unread);
            await catchUp(inbox);
            await inbox.markAsRead(general, [read.id]);
            lose(inbox, 35);
            discord.push(missed);

            expect(await catchUp(inbox)).toBe(1);
            expect(unreadIds(inbox)).toEqual([unread.id, missed.id]);
        });

        test('are not listed when the replay already gave them to Izzy', async () => {
            const inbox = await connected();
            const [replayed, missed] = [ago(50), ago(40)];
            lose(inbox, 55);
            discord.push(replayed, missed);
            inbox.markReplayed(general, new Set([replayed.id]));
            expect(await catchUp(inbox)).toBe(1);

            expect(unreadIds(inbox)).toEqual([missed.id]);
        });

        test('a search that failed starts at the same place the next time, and only then', async () => {
            const inbox = await connected();
            const missed = ago(50);
            lose(inbox, 55);
            discord.push(missed);
            messageErrors.set(general, new Error('no network'));
            expect(await catchUp(inbox)).toBe(0);
            await inbox.recordUnreadReported(inbox.listUnread());
            await receiveLive(inbox, ago(2));
            messageErrors.clear();
            channelRequests = [];

            // The later position at the second loss does not hide the message.
            lose(inbox, 1);
            expect(await catchUp(inbox)).toBe(1);
            expect(unreadIds(inbox)).toEqual([missed.id]);
            // The stretch before the live message, and what is after it.
            expect(channelRequests).toEqual([general, general]);
            await inbox.recordUnreadReported(inbox.listUnread());

            expect(await catchUp(inbox)).toBe(0);
            expect(channelRequests).toEqual([general, general, general]);
        });

        test('a live message is not listed after any number of messages in another channel', async () => {
            const inbox = await connected();
            lose(inbox, 55);
            await receiveLive(inbox, ago(50));
            for(let id = 0; id < 1001; id += 1) {
                inbox.noteSeen(other, String(id));
            }

            expect(await catchUp(inbox)).toBe(0);
        });

        test('a live message is not listed for as long as a search can find it', async () => {
            const inbox = start();
            lose(inbox, 60);
            const live = ago(0);
            inbox.noteSeen(general, live.id);
            discord.push(live);
            // A search goes back seven days (`maxCatchUpAgeDays`).
            jest.setSystemTime(live.createdAt.getTime() + (7 * DAY_MS) - 2);
            inbox.noteSeen(other, '1');

            expect(await catchUp(inbox)).toBe(0);
            expect(channelRequests).toEqual([general]);
        });

        test.each(['before', 'after'])('a live message whose receipt fails %s the search found it is unread mail', async (when) => {
            const inbox = start();
            lose(inbox, 5);
            const [live, failing] = [ago(4), ago(3)];
            await receiveLive(inbox, live);
            discord.push(failing);
            inbox.noteSeen(general, failing.id);
            if(when === 'before') {
                await inbox.forgetSeen(general, guildId, failing.id);
            }
            expect(await catchUp(inbox)).toBe(when === 'before' ? 1 : 0);
            if(when === 'after') {
                expect(unreadIds(inbox)).toEqual([]);
                expect(inbox.hasUnreported).toBe(false);
                await inbox.forgetSeen(general, guildId, failing.id);
            }

            expect(unreadIds(inbox)).toEqual([failing.id]);
            expect(inbox.hasUnreported).toBe(true);
        });

        test.each([['the next catch-up', true], ['the next start', false]])('a live message whose receipt fails without any loss is found by %s, although a later message was answered', async (_name, isCatchUp) => {
            const inbox = await connected();
            const [failing, live] = [ago(50), ago(40)];
            discord.push(failing);
            inbox.noteSeen(general, failing.id);
            await inbox.forgetSeen(general, guildId, failing.id);
            await receiveLive(inbox, live);
            await answer(inbox, live);

            if(isCatchUp) {
                expect(await catchUp(inbox)).toBe(1);
                expect(unreadIds(inbox)).toEqual([failing.id]);
                await inbox.recordUnreadReported(inbox.listUnread());
            }
            expect(await nextStart()).toEqual(isCatchUp ? [] : [failing.id]);
        });

        test.each([
            ['the next start', false, false], ['the next start, after an answered message', false, true],
            ['the next catch-up', true, false], ['the next catch-up, after an answered message', true, true],
        ])('the first message ever of a channel is found by %s when its receipt fails, but nothing before it', async (_name, isCatchUp, isFollowed) => {
            const inbox = start();
            const failing = ago(50);
            discord.push(ago(51), failing);
            inbox.noteSeen(general, failing.id);
            await inbox.forgetSeen(general, guildId, failing.id);
            if(isFollowed) {
                const live = ago(40);
                await receiveLive(inbox, live);
                await answer(inbox, live);
            }

            if(isCatchUp) {
                expect(await catchUp(inbox)).toBe(1);
                expect(unreadIds(inbox)).toEqual([failing.id]);
            } else {
                expect(await nextStart()).toEqual([failing.id]);
            }
        });

        test('a receipt that fails while the catch-up searches is kept for the next one', async () => {
            const inbox = await connected();
            const failing = ago(50);
            lose(inbox, 55);
            const searching = catchUp(inbox);
            while(channelRequests.length === 0) {
                // eslint-disable-next-line no-await-in-loop -- drains one promise step at a time until the search has begun
                await Promise.resolve();
            }
            inbox.noteSeen(general, failing.id);
            await inbox.forgetSeen(general, guildId, failing.id);
            expect(await searching).toBe(0);
            discord.push(failing);
            await inbox.recordUnreadReported(inbox.listUnread());
            await receiveLive(inbox, ago(40));

            expect(await nextStart()).toEqual([failing.id]);
        });
    });

    describe('through the boot sequence', () => {
        /** How a replay turn ends: with one of the conductor's statuses, or `submit` rejects. */
        type TurnEnd = 'completed' | 'failed' | 'interrupted' | 'withdrawn' | 'rejected';

        /** Live messages that arrive at one point of the start: they are gated and their receipt is recorded. */
        interface Arrivals {
            beforeLoad?:   PostedMessage[]
            afterLoad?:    PostedMessage[]
            duringReplay?: PostedMessage[]
        }

        /** Runs one start's recovery; every replay turn ends with `end` and the report of the unread mail with `reportEnd`, both without a reply. */
        async function boot(end: TurnEnd, { beforeLoad = [], afterLoad = [], duringReplay = [] }: Arrivals = {}, reportEnd: TurnEnd = 'completed') {
            const inbox = start();
            const live: string[] = [];
            const gate = createIngressGate<Message>({ onDrain: message => live.push(message.id) });
            const arrive = async (messages: PostedMessage[]): Promise<void> => {
                for(const posted of messages) {
                    inbox.noteSeen(posted.channelId, posted.id);
                }
                await receive(inbox, ...messages);
                for(const posted of messages) {
                    gate.admit(posted.message);
                }
            };
            await arrive(beforeLoad);
            const prompts: string[] = [];
            const submit = mock(async (envelope: { id: string, kind: string, text: string }) => {
                if(envelope.kind !== 'discord') {
                    return { status: reportEnd, envelopeId: envelope.id, response: '' };
                }
                prompts.push(envelope.text);
                await arrive(duringReplay);
                if(end === 'rejected') {
                    throw new Error('the conductor is closed');
                }
                return { status: end, envelopeId: envelope.id, response: end === 'completed' ? '' : null };
            });
            const recovery = createBootRecoveryRuntime({ readSince: () => [] }, systemClock, logger, new Date());
            await runConductorInboxInit({
                inboxManager:          inbox,
                readyClient:           fakeClient(),
                perchConfig:           undefined,
                ingressGate:           gate,
                conversationConductor: { submit, appendWithoutTurn: () => undefined } as unknown as Conductor,
                recoveryRuntime:       {
                    ...recovery,
                    loadRecovery: async () => {
                        await arrive(afterLoad);
                        return recovery.loadRecovery();
                    },
                },
                responseRouter:    {} as ResponseRouter,
                discordCapability: {} as DiscordCapability,
            });
            return { live, prompts, unread: inbox.getChannelMessages(general).map(message => message.id) };
        }

        test('an unanswered message is replayed once: a completed turn ends the repetition, even with no reply', async () => {
            const interrupted = post(0);
            await receive(start(), interrupted);

            const firstStart = await boot('completed');
            const secondStart = await boot('completed');

            expect(firstStart.prompts).toEqual([expect.stringContaining(`messageIds=[${interrupted.id}]`)]);
            expect(secondStart.prompts).toEqual([]);
        });

        test.each(['failed', 'interrupted', 'withdrawn'] as const)('a %s replay is tried once more at each next start', async (status) => {
            await receive(start(), post(0));

            const starts = [await boot(status), await boot(status), await boot('completed'), await boot('completed')];

            expect(starts.map(({ prompts }) => prompts.length)).toEqual([1, 1, 1, 0]);
        });

        test.each([
            ['completed', 0], ['failed', 1], ['interrupted', 1], ['withdrawn', 1], ['rejected', 1],
        ] as const)('messages that arrive before and during a %s replay are only answered live, and do not end its repetition', async (end, nextPrompts) => {
            const [unanswered, early, late] = [post(0), post(5000), post(9000)];
            await receive(start(), unanswered);

            const { live, prompts } = await boot(end, { beforeLoad: [early], duringReplay: [late] });

            expect(prompts).toEqual([expect.stringContaining(`messageIds=[${unanswered.id}]`)]);
            expect(live).toEqual([early.id, late.id]);

            await answer(start(), late);
            const next = await boot('completed');
            expect(next.prompts).toEqual(Array.from({ length: nextPrompts }, () => expect.stringContaining(`messageIds=[${unanswered.id}]`)));
        });

        /** An answered message, then two that arrived while Izzy was stopped. */
        async function offlineMail(): Promise<[PostedMessage, PostedMessage]> {
            const [answered, first, second] = [post(0), post(5000), post(9000)];
            await receive(start(), answered);
            await answer(start(), answered);
            discord.push(first, second);
            return [first, second];
        }

        test('a message that the load finds and that then arrives live is answered live, and is not unread mail as well', async () => {
            const [first, second] = await offlineMail();

            const { live, prompts, unread } = await boot('completed', { afterLoad: [first] });

            expect(prompts).toEqual([]);
            expect(live).toEqual([first.id]);
            expect(unread).toEqual([second.id]);
        });

        test('unread mail is listed again, also after a live message, until the turn that reports it completes', async () => {
            const [first, second] = await offlineMail();
            const live = post(12_000);

            const starts = [
                await boot('completed', { beforeLoad: [live] }, 'failed'),
                await boot('completed', {}, 'failed'),
                await boot('completed'),
                await boot('completed'),
            ];

            expect(starts.map(({ unread }) => unread)).toEqual([[first.id, second.id], [first.id, second.id], [first.id, second.id], []]);
        });

        test('a message that was missed before the first live one of a channel becomes unread mail', async () => {
            // The channel has a reading position, but nothing in it was ever answered.
            await start().loadUnread();
            const [missed, live] = [post(HOUR_MS + 5000), post(HOUR_MS + 9000)];
            jest.setSystemTime(new Date(T0 + (2 * HOUR_MS)));
            discord.push(missed);

            const { live: answeredLive, prompts, unread } = await boot('completed', { beforeLoad: [live] });

            expect(prompts).toEqual([]);
            expect(answeredLive).toEqual([live.id]);
            expect(unread).toEqual([missed.id]);
        });
    });
});
