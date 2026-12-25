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
import { InboxManager, type ConnectionLoss } from '@/integrations/discord/inbox/inbox-manager';
import { createIngressGate } from '@/integrations/discord/ingress-gate';
import { createMessageFetcher } from '@/integrations/discord/message-history/fetcher';
import { createMessageSearchService } from '@/integrations/discord/message-history/search';
import { timestampToSnowflake } from '@/integrations/discord/message-history/snowflake';
import type { DiscordRateLimiter } from '@/integrations/discord/rate-limiter';
import { runConductorInboxInit } from '@/integrations/discord/setup/catchup-setup';
import { createChannelId, createGuildId, type ChannelId } from '@/integrations/discord/types';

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
function post(offsetMs: number, options: { sequence?: number, channelId?: ChannelId, authorId?: string } = {}): PostedMessage {
    const { sequence = 1, channelId = general, authorId = CRAIG } = options;
    const createdAt = new Date(T0 + offsetMs);
    const id = (BigInt(timestampToSnowflake(createdAt)) + BigInt(sequence)).toString();
    const message = {
        id,
        channelId,
        guildId,
        createdAt,
        author:      { id: authorId, username: 'craig', displayName: 'Craig' },
        content:     `text of ${id}`,
        attachments: new Map(),
        embeds:      [],
        reactions:   { cache: new Map() },
        reference:   null,
    } as unknown as Message;
    return { id, channelId, createdAt, message };
}

describe('messages found again after a restart', () => {
    let store: FakeOperationalStateStore;
    let discord: PostedMessage[];
    let inaccessible: Set<string>;
    /** What a channel's message fetch rejects with. */
    let messageErrors: Map<string, Error>;
    let channelRequests: string[];

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date(T0 + HOUR_MS));
        store = createFakeOperationalStateStore();
        discord = [];
        inaccessible = new Set();
        messageErrors = new Map();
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
                                fetch: async ({ before, limit }: { before: string, limit: number }) => {
                                    const error = messageErrors.get(channelId);
                                    if(error) {
                                        throw error;
                                    }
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
                getUnmutedChannels: async () => [{ channelId: general, channelName: '#general', guildId, isMuted: false }],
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

        test('do not hide a live message that arrived before Izzy marked them; they come back with it', async () => {
            const { inbox, first, second } = await offlineMail();
            const interrupted = post(9000);
            await receive(inbox, interrupted);
            await inbox.markAsRead(general, [second.id]);

            expect(await replayedIds()).toEqual([first.id, second.id, interrupted.id]);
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
        /** A message `secondsAgo` seconds before now; a gap below 10 seconds is short (`minGapDurationMs`). */
        const ago = (secondsAgo: number, channelId = general): PostedMessage => post(HOUR_MS - (secondsAgo * 1000), { channelId });

        const unreadIds = (inbox: InboxManager): string[] => inbox.getChannelMessages(general).map(message => message.id);

        /** `message` arrives live, through the message handler. */
        async function receiveLive(inbox: InboxManager, message: PostedMessage): Promise<void> {
            inbox.noteSeen(message.channelId, message.id);
            await receive(inbox, message);
        }

        /** The connection is lost `secondsAgo` seconds before now. */
        async function lose(inbox: InboxManager, secondsAgo: number): Promise<ConnectionLoss> {
            return { at: ago(secondsAgo).createdAt, positions: await inbox.readPositions() };
        }

        test('are found in a short gap, although a live message has moved the position past them; that message is not listed', async () => {
            const inbox = start();
            const [answered, missed, live] = [ago(6), ago(5), ago(3)];
            await receiveLive(inbox, answered);
            // The loss was noticed only after the message was sent.
            const loss = await lose(inbox, 4);
            discord.push(missed);
            await receiveLive(inbox, live);

            expect(await inbox.loadUnread(loss)).toBe(1);
            expect(unreadIds(inbox)).toEqual([missed.id]);
        });

        test('the positions are the last-seen times of all channels', async () => {
            const inbox = start();
            const [first, second] = [ago(5), ago(4, other)];
            await receive(inbox, first, second);

            expect(await inbox.readPositions()).toEqual(new Map([[general, first.createdAt.toISOString()], [other, second.createdAt.toISOString()]]));
        });

        test('are found from the loss on in a channel that had no position then, also when a live message created one since', async () => {
            const inbox = start();
            const loss = await lose(inbox, 5);
            const missed = ago(4);
            discord.push(ago(6), missed);
            await receiveLive(inbox, ago(3));

            expect(await inbox.loadUnread(loss)).toBe(1);
            expect(unreadIds(inbox)).toEqual([missed.id]);
        });

        test('are found from the saved position on when it is older than the loss and could not be read then', async () => {
            const inbox = start();
            const [answered, missed] = [ago(6), ago(5)];
            await receiveLive(inbox, answered);
            discord.push(missed);

            expect(await inbox.loadUnread({ at: ago(4).createdAt, positions: new Map() })).toBe(1);
            expect(unreadIds(inbox)).toEqual([missed.id]);
        });

        test('are not searched at a start in a channel without a position: its reading starts now', async () => {
            const inbox = start();
            discord.push(ago(4));

            expect(await inbox.loadUnread()).toBe(0);
            expect(channelRequests).toEqual([]);
        });

        test('a message that arrives live after the search found it leaves the unread mail', async () => {
            const inbox = start();
            await receiveLive(inbox, ago(60));
            const [missed, late] = [ago(50), ago(1)];
            discord.push(missed, late);
            await inbox.loadUnread();
            inbox.noteSeen(general, late.id);

            expect(unreadIds(inbox)).toEqual([missed.id]);
        });

        test('are added to the mail that is still unread, and what is listed or read already is not added again', async () => {
            const inbox = start();
            await receiveLive(inbox, ago(60));
            const [read, unread, missed] = [ago(50), ago(40), ago(30)];
            discord.push(read, unread);
            const loss = await lose(inbox, 55);
            await inbox.loadUnread(loss);
            await inbox.markAsRead(general, [read.id]);
            discord.push(missed);

            expect(await inbox.loadUnread(loss)).toBe(1);
            expect(unreadIds(inbox)).toEqual([unread.id, missed.id]);
        });

        test('are not listed when the replay already gave them to Izzy', async () => {
            const inbox = start();
            await receiveLive(inbox, ago(60));
            const [replayed, missed] = [ago(50), ago(40)];
            discord.push(replayed, missed);
            inbox.markReplayed(general, new Set([replayed.id]));
            await inbox.loadUnread();

            expect(unreadIds(inbox)).toEqual([missed.id]);
        });

        test('a search that failed starts at the same place the next time, and only then', async () => {
            const inbox = start();
            await receiveLive(inbox, ago(60));
            const missed = ago(50);
            discord.push(missed);
            messageErrors.set(general, new Error('no network'));
            expect(await inbox.loadUnread()).toBe(0);
            await receiveLive(inbox, ago(2));
            messageErrors.clear();
            channelRequests = [];

            // The later position at the second loss does not hide the message.
            expect(await inbox.loadUnread(await lose(inbox, 1))).toBe(1);
            expect(unreadIds(inbox)).toEqual([missed.id]);
            expect(channelRequests).toEqual([general]);

            await inbox.loadUnread();
            expect(channelRequests).toEqual([general]);
        });

        test('a live message is not listed after any number of messages in another channel', async () => {
            const inbox = start();
            await receiveLive(inbox, ago(60));
            const loss = await lose(inbox, 55);
            await receiveLive(inbox, ago(50));
            for(let id = 0; id < 1001; id += 1) {
                inbox.noteSeen(other, String(id));
            }

            expect(await inbox.loadUnread(loss)).toBe(0);
        });

        test('a live message is not listed for as long as a search can find it', async () => {
            const inbox = start();
            const loss = await lose(inbox, 60);
            await receiveLive(inbox, ago(0));
            // A search goes back seven days (`maxCatchUpAgeDays`).
            jest.setSystemTime(ago(0).createdAt.getTime() + (7 * DAY_MS) - 2);
            inbox.noteSeen(other, '1');

            expect(await inbox.loadUnread(loss)).toBe(0);
            expect(channelRequests).toEqual([general]);
        });

        test.each(['before', 'after'])('a live message whose receipt fails %s the search found it is unread mail', async (when) => {
            const inbox = start();
            const loss = await lose(inbox, 5);
            const [live, failing] = [ago(4), ago(3)];
            await receiveLive(inbox, live);
            discord.push(failing);
            inbox.noteSeen(general, failing.id);
            if(when === 'before') {
                inbox.forgetSeen(general, failing.id);
            }
            expect(await inbox.loadUnread(loss)).toBe(when === 'before' ? 1 : 0);
            if(when === 'after') {
                expect(unreadIds(inbox)).toEqual([]);
                inbox.forgetSeen(general, failing.id);
            }

            expect(unreadIds(inbox)).toEqual([failing.id]);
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

        /** Runs one start's recovery; every replay turn ends with `end` and no reply. */
        async function boot(end: TurnEnd, { beforeLoad = [], afterLoad = [], duringReplay = [] }: Arrivals = {}) {
            const inbox = start();
            const live: string[] = [];
            const gate = createIngressGate<Message>({ onDrain: message => live.push(message.id) });
            const arrive = async (messages: PostedMessage[]): Promise<void> => {
                await receive(inbox, ...messages);
                for(const posted of messages) {
                    gate.admit(posted.message);
                }
            };
            await arrive(beforeLoad);
            const prompts: string[] = [];
            const submit = mock(async (envelope: { id: string, kind: string, text: string }) => {
                if(envelope.kind !== 'discord') {
                    return { status: 'completed', envelopeId: envelope.id, response: '' };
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

        test('messages that arrive during start-up are answered once, by the replay or by the gate', async () => {
            const [early, late] = [post(0), post(5000)];

            const { live, prompts } = await boot('completed', { beforeLoad: [early], duringReplay: [late] });

            expect(prompts).toEqual([expect.stringContaining(`messageIds=[${early.id}]`)]);
            expect(live).toEqual([late.id]);
        });

        test.each(['failed', 'interrupted', 'withdrawn', 'rejected'] as const)('a message that arrived before a %s replay is answered live', async (end) => {
            const [early, late] = [post(0), post(5000)];

            const { live, prompts } = await boot(end, { beforeLoad: [early], duringReplay: [late] });

            expect(prompts).toEqual([expect.stringContaining(`messageIds=[${early.id}]`)]);
            expect(live).toEqual([early.id, late.id]);
        });

        /** An answered message, then two that arrived while Izzy was stopped. */
        async function offlineMail(): Promise<[PostedMessage, PostedMessage]> {
            const [answered, first, second] = [post(0), post(5000), post(9000)];
            await receive(start(), answered);
            await answer(start(), answered);
            discord.push(first, second);
            return [first, second];
        }

        test('a replayed message is not reported as unread mail as well; other mail of the channel is', async () => {
            const [first, second] = await offlineMail();

            // loadUnread lists both; only the first one's receipt lands before the replay.
            const { prompts, unread } = await boot('completed', { afterLoad: [first] });

            expect(prompts).toEqual([expect.stringContaining(`messageIds=[${first.id}]`)]);
            expect(unread).toEqual([second.id]);
        });

        test('a message whose replay failed stays unread mail', async () => {
            const [first, second] = await offlineMail();

            const { unread } = await boot('failed', { afterLoad: [first] });

            expect(unread).toEqual([first.id, second.id]);
        });
    });
});
