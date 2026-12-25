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
import type { ChannelRegistryManager, ResponseRouter } from '@/integrations/discord/channel-registry';
import { CheckpointManager } from '@/integrations/discord/inbox/checkpoint-manager';
import { InboxManager } from '@/integrations/discord/inbox/inbox-manager';
import { createIngressGate } from '@/integrations/discord/ingress-gate';
import { createMessageFetcher } from '@/integrations/discord/message-history/fetcher';
import { createMessageSearchService } from '@/integrations/discord/message-history/search';
import { timestampToSnowflake } from '@/integrations/discord/message-history/snowflake';
import type { DiscordRateLimiter } from '@/integrations/discord/rate-limiter';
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
    const { sequence = 1, channelId = general, authorId = CRAIG, content, replyTo } = options;
    const createdAt = new Date(T0 + offsetMs);
    const id = (BigInt(timestampToSnowflake(createdAt)) + BigInt(sequence)).toString();
    const message = {
        id,
        channelId,
        guildId,
        createdAt,
        author:      { id: authorId, username: 'craig', displayName: 'Craig' },
        content:     content ?? `text of ${id}`,
        attachments: new Map(),
        embeds:      [],
        reactions:   { cache: new Map() },
        reference:   replyTo === undefined ? null : { messageId: replyTo },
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
    let channelRequests: string[];

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date(T0 + HOUR_MS));
        store = createFakeOperationalStateStore();
        discord = [];
        inaccessible = new Set();
        messageErrors = new Map();
        hanging = new Set();
        muted = new Set();
        channelRequests = [];
        mockLogger.warn.mockClear();
    });

    afterEach(() => {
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
                summarizer: { summarizeMessageBatch: async () => [] },
            }),
            channelRegistry: {
                getUnmutedChannels:        async () => [{ channelId: general, channelName: '#general', guildId, isMuted: false }],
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
            await inbox.loadUnread({ atStart: true });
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
            await failed.recordUnreadReported();
            await receiveLive(failed, live, second);
            await answer(failed, second);

            messageErrors.clear();
            const next = start();
            expect(await unreadIds(next)).toEqual([missed.id]);
            expect(await replayedIds(next)).toEqual([]);
            await next.recordUnreadReported();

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
            await inbox.recordUnreadReported();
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

        test('leave no gap to search, as a new position does; the smallest gap before the start is searched', async () => {
            expect(await unreadIds()).toEqual([]);
            expect(channelRequests).toEqual([]);

            jest.setSystemTime(new Date(T0 + HOUR_MS + 1));
            await unreadIds();
            expect(channelRequests).toEqual([general]);

            const inbox = start();
            await inbox.recordUnreadReported();
            await receiveLive(inbox, post(HOUR_MS));
            await unreadIds(inbox);
            expect(channelRequests).toEqual([general]);
        });

        test('are where a later catch-up of the same process begins, unless the gap is short; the older unread mail is searched in any case', async () => {
            const [answered, missed, live, dropped] = [post(0), post(5000), post(HOUR_MS), post(HOUR_MS + 5000)];
            await receive(start(), answered);
            discord.push(missed);
            const inbox = start();
            await receiveLive(inbox, live);
            discord.push(dropped);

            jest.setSystemTime(new Date(T0 + HOUR_MS + 9999));
            expect(await inbox.loadUnread()).toBe(1);
            jest.setSystemTime(new Date(T0 + HOUR_MS + 10_000));
            expect(await inbox.loadUnread()).toBe(2);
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

        test('are remembered up to a limit of 1000, the newest ones', async () => {
            await start().loadUnread();
            const [first, second] = [post(HOUR_MS + 1000), post(HOUR_MS + 2000)];
            jest.setSystemTime(new Date(T0 + (2 * HOUR_MS)));
            discord.push(first, second);
            const inbox = start();
            inbox.noteSeen(general, first.id);
            inbox.noteSeen(general, second.id);
            for(let i = 1; i < 1000; i++) {
                inbox.noteSeen(other, String(i));
            }

            expect(await inbox.loadUnread()).toBe(1);
            expect(inbox.getChannelMessages(general).map(message => message.id)).toEqual([first.id]);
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
            const journal = {
                readSince: async () => {
                    await arrive(afterLoad);
                    return [];
                },
                flush: async () => undefined,
            };
            await runConductorInboxInit({
                inboxManager:          inbox,
                readyClient:           fakeClient(),
                perchConfig:           undefined,
                ingressGate:           gate,
                conversationConductor: { submit, appendWithoutTurn: () => undefined } as unknown as Conductor,
                recoveryRuntime:       createBootRecoveryRuntime(journal, systemClock, logger, new Date()),
                responseRouter:        {} as ResponseRouter,
                rateLimiter:           {} as DiscordRateLimiter,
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
