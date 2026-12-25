/**
 * Tests for the task board's Discord manager: the one stateful piece of the package.
 *
 * Everything here runs against a mocked client and fake timers — the manager's
 * only real dependency is the pure renderer, which is exercised on its own in render.test.ts.
 */
import { describe, test, expect, mock, beforeEach, afterEach, jest } from 'bun:test';
import { EmbedBuilder, type Client, type Message, type TextChannel } from 'discord.js';
import { flushMicrotasks } from '../../../../helpers/event-loop';
import { mockWithDiscordRetry, originalWithDiscordRetry } from '../../../../setup';
import { ChannelNotAccessibleError } from '@/errors';
import { TaskBoardManager } from '@/integrations/discord/task-board/manager';
import type { TaskBoardTask, TaskBoardView } from '@/integrations/discord/task-board/types';

const T0 = new Date('2026-09-09T20:36:43.000Z');

function boardTask(overrides: Partial<TaskBoardTask> = {}): TaskBoardTask {
    return {
        id:          'task-1',
        kind:        'subagent',
        description: 'do a thing',
        status:      'running',
        startedAt:   T0,
        elapsedMs:   1000,
        totalTokens: 0,
        toolUses:    0,
        ...overrides,
    };
}

function boardView(overrides: Partial<TaskBoardView> = {}): TaskBoardView {
    return {
        key:       'chan-1:turn-1',
        channelId: 'chan-1',
        turnId:    'turn-1',
        tasks:     [boardTask()],
        state:     'running',
        startedAt: T0,
        ...overrides,
    };
}

/** A running view whose render differs from every other `distinct(...)` view. */
function distinct(description: string): TaskBoardView {
    return boardView({ tasks: [boardTask({ description })] });
}

/** A settled view for the same key, whose render differs from every other `settled(...)` view. */
function settled(description: string, finishedAt: Date): TaskBoardView {
    return boardView({ state: 'done', tasks: [boardTask({ description, status: 'completed' })], finishedAt });
}

/** The embeds payload passed to the Nth call of `sendPayloadToChannel` or `editMessage`. */
function embedOf(calls: unknown[][], index: number): EmbedBuilder {
    const payload = calls[index][1] as { embeds: EmbedBuilder[] };
    return payload.embeds[0];
}

describe('TaskBoardManager', () => {
    let clockMs: number;
    let sentMessage: Message;
    let channel: TextChannel;
    let fetchChannel: ReturnType<typeof mock>;
    /** Every `channel.send`, called with the channel and the payload. */
    let sendPayloadToChannel: ReturnType<typeof mock>;
    /** Every `message.edit`, called with the message and the payload. */
    let editMessage: ReturnType<typeof mock>;
    let logger: { debug: ReturnType<typeof mock>, warn: ReturnType<typeof mock> };

    /** Advances the fake clock and the fake timers together. */
    function advance(ms: number): void {
        clockMs += ms;
        jest.advanceTimersByTime(ms);
    }

    function makeManager(editIntervalMs = 3000, timeZone = 'UTC'): TaskBoardManager {
        return new TaskBoardManager({
            client: { channels: { fetch: fetchChannel } } as unknown as Client,
            logger,
            now:    () => new Date(clockMs),
            editIntervalMs,
            timeZone,
        });
    }

    beforeEach(() => {
        jest.useFakeTimers();
        clockMs = T0.getTime();
        sentMessage = { id: 'msg-1', channelId: 'chan-1', edit: (payload: unknown) => editMessage(sentMessage, payload) } as unknown as Message;
        channel = { id: 'chan-1', isTextBased: () => true, send: (payload: unknown) => sendPayloadToChannel(channel, payload) } as unknown as TextChannel;
        fetchChannel = mock(async () => channel);
        sendPayloadToChannel = mock(async () => sentMessage);
        editMessage = mock(async () => sentMessage);
        logger = { debug: mock(), warn: mock() };
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    describe('first sight', () => {
        test('fetches the channel and sends one embed built from the rendered board', async () => {
            const manager = makeManager();

            manager.applyViews([boardView()]);
            flushMicrotasks();

            expect(fetchChannel).toHaveBeenCalledWith('chan-1');
            expect(sendPayloadToChannel).toHaveBeenCalledTimes(1);
            expect(sendPayloadToChannel.mock.calls[0][0]).toBe(channel);

            const embed = embedOf(sendPayloadToChannel.mock.calls, 0);
            expect(embed).toBeInstanceOf(EmbedBuilder);
            expect(embed.data.title).toBe('⏳ Working in the background · 1 running');
            expect(embed.data.color).toBe(0x4E_8F_E6);
            expect(embed.data.footer?.text).toBe('Updates every few seconds · Last update 8:36:43 PM');
            expect(embed.data.fields).toHaveLength(1);
            expect(embed.data.fields?.[0].name).toContain('do a thing');
            expect((sendPayloadToChannel.mock.calls[0][1] as { embeds: EmbedBuilder[] }).embeds).toHaveLength(1);
            expect(editMessage).not.toHaveBeenCalled();
        });

        test('renders in the configured time zone', async () => {
            const manager = makeManager(3000, 'America/Los_Angeles');

            manager.applyViews([boardView()]);
            flushMicrotasks();

            expect(embedOf(sendPayloadToChannel.mock.calls, 0).data.footer?.text).toBe('Updates every few seconds · Last update 1:36:43 PM');
        });

        test('sends one message per board key', async () => {
            const manager = makeManager();

            manager.applyViews([
                boardView(),
                boardView({ key: 'chan-2:turn-9', channelId: 'chan-2', turnId: 'turn-9' }),
            ]);
            flushMicrotasks();

            expect(sendPayloadToChannel).toHaveBeenCalledTimes(2);
        });

        test('logs the posted board', async () => {
            const manager = makeManager();

            manager.applyViews([boardView()]);
            flushMicrotasks();

            const debugCalls = logger.debug.mock.calls as [Record<string, unknown>][];
            const posted = debugCalls.filter(call => call[0].msg === 'Task board posted');
            expect(posted).toHaveLength(1);
            expect(posted[0][0].boardKey).toBe('chan-1:turn-1');
            expect(posted[0][0].messageId).toBe('msg-1');
        });

        test('does not send again while the first send is still in flight', async () => {
            const manager = makeManager();

            manager.applyViews([boardView()]);
            manager.applyViews([boardView()]);
            flushMicrotasks();

            expect(sendPayloadToChannel).toHaveBeenCalledTimes(1);
        });

        test('applies a view that arrived during the send once the send resolves', async () => {
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            manager.applyViews([distinct('second')]);
            flushMicrotasks();

            expect(sendPayloadToChannel).toHaveBeenCalledTimes(1);
            expect(editMessage).toHaveBeenCalledTimes(1);
            // Exact match, not toContain: the board was 'sending' when the second view arrived, so
            // this pins that onSent applies the newest recorded view once the send lands, rather
            // than the view that was actually in flight.
            expect(embedOf(editMessage.mock.calls, 0).data.fields?.[0].name).toBe('🔬 second');
        });
    });

    describe('the configured time zone', () => {
        test('is used for the dedupe comparison, so an unchanged board is still skipped', async () => {
            const manager = makeManager(3000, 'America/Los_Angeles');

            manager.applyViews([boardView()]);
            flushMicrotasks();
            manager.applyViews([boardView()]);
            flushMicrotasks();

            expect(editMessage).not.toHaveBeenCalled();
        });

        test('is used for a trailing edit that fires from the timer', async () => {
            const manager = makeManager(3000, 'America/Los_Angeles');

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([distinct('second')]);
            flushMicrotasks();
            advance(100);
            manager.applyViews([distinct('third')]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);

            advance(2900);
            flushMicrotasks();

            expect(editMessage).toHaveBeenCalledTimes(2);
            expect(embedOf(editMessage.mock.calls, 1).data.footer?.text).toBe('Updates every few seconds · Last update 1:36:46 PM');
        });

        test('is used for the throttled edit, not only the first send', async () => {
            const manager = makeManager(3000, 'America/Los_Angeles');

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([distinct('second')]);
            flushMicrotasks();

            expect(embedOf(editMessage.mock.calls, 0).data.footer?.text).toBe('Updates every few seconds · Last update 1:36:43 PM');
        });
    });

    describe('dedupe', () => {
        test('never edits straight after a send when no newer view arrived, even though the clock moved', async () => {
            sendPayloadToChannel = mock(async () => {
                clockMs += 1000;
                return sentMessage;
            });
            const manager = makeManager();

            manager.applyViews([boardView()]);
            flushMicrotasks();

            expect(sendPayloadToChannel).toHaveBeenCalledTimes(1);
            expect(editMessage).not.toHaveBeenCalled();
        });

        test('skips the edit when the rendered embed is unchanged', async () => {
            const manager = makeManager();

            manager.applyViews([boardView()]);
            flushMicrotasks();
            manager.applyViews([boardView()]);
            flushMicrotasks();

            expect(editMessage).not.toHaveBeenCalled();
        });

        test('edits when the rendered embed changes, from the live phase, without re-sending or re-fetching the channel', async () => {
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([distinct('second')]);
            flushMicrotasks();

            expect(sendPayloadToChannel).toHaveBeenCalledTimes(1);
            expect(fetchChannel).toHaveBeenCalledTimes(1);
            expect(editMessage).toHaveBeenCalledTimes(1);
            expect(editMessage.mock.calls[0][0]).toBe(sentMessage);
            expect(embedOf(editMessage.mock.calls, 0).data.fields?.[0].name).toBe('🔬 second');
        });

        test('an ordinary edit carries exactly one embed', async () => {
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([distinct('second')]);
            flushMicrotasks();

            expect((editMessage.mock.calls[0][1] as { embeds: EmbedBuilder[] }).embeds).toHaveLength(1);
        });
    });

    describe('trailing-edge throttle', () => {
        test('three rapid views produce one immediate edit and one trailing edit carrying the last', async () => {
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();

            manager.applyViews([distinct('second')]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);
            expect(embedOf(editMessage.mock.calls, 0).data.fields?.[0].name).toContain('second');

            advance(100);
            manager.applyViews([distinct('third')]);
            advance(100);
            manager.applyViews([distinct('fourth')]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);

            advance(2799);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);

            advance(1);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(2);
            expect(embedOf(editMessage.mock.calls, 1).data.fields?.[0].name).toContain('fourth');
        });

        test('edits immediately once exactly one interval has passed since the last edit', async () => {
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([distinct('second')]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);

            advance(3000);
            manager.applyViews([distinct('third')]);
            flushMicrotasks();

            expect(editMessage).toHaveBeenCalledTimes(2);
            expect(embedOf(editMessage.mock.calls, 1).data.fields?.[0].name).toContain('third');
        });

        test('honours a custom edit interval', async () => {
            const manager = makeManager(500);

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([distinct('second')]);
            flushMicrotasks();

            advance(100);
            manager.applyViews([distinct('third')]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);

            advance(400);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(2);
        });

        test('defers an edit when exactly one millisecond remains in the throttle window', async () => {
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([distinct('second')]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);

            advance(2999);
            manager.applyViews([distinct('third')]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);

            advance(1);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(2);
        });
    });

    describe('terminal boards', () => {
        test('edits once with the final view and then ignores the key', async () => {
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();

            const done = boardView({ state: 'done', tasks: [boardTask({ status: 'completed' })], finishedAt: new Date(clockMs) });
            manager.applyViews([done]);
            flushMicrotasks();

            expect(editMessage).toHaveBeenCalledTimes(1);
            expect(embedOf(editMessage.mock.calls, 0).data.color).toBe(0x3B_A5_5C);
            expect((editMessage.mock.calls[0][1] as { embeds: EmbedBuilder[] }).embeds).toHaveLength(1);

            manager.applyViews([done]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);
            expect(sendPayloadToChannel).toHaveBeenCalledTimes(1);
        });

        test('a failed board edits with the failed stripe', async () => {
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();

            manager.applyViews([boardView({ state: 'failed', tasks: [boardTask({ status: 'failed' })], finishedAt: new Date(clockMs) })]);
            flushMicrotasks();

            expect(embedOf(editMessage.mock.calls, 0).data.color).toBe(0xDA_37_3C);
        });

        test('cancels a pending trailing edit and bypasses the throttle', async () => {
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([distinct('second')]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);

            advance(100);
            manager.applyViews([distinct('third')]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);

            manager.applyViews([boardView({ state: 'done', tasks: [boardTask({ status: 'completed' })], finishedAt: new Date(clockMs) })]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(2);

            advance(10_000);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(2);
        });

        // Two sub-agents launched back to back in one turn share a board key: the first one's
        // finish must not close the board for good, or the second launch has nowhere to appear.
        test('resumes throttled edits on the same message when the key runs again', async () => {
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([settled('first', new Date(clockMs))]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);

            manager.applyViews([distinct('second')]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);

            advance(3000);
            flushMicrotasks();

            expect(sendPayloadToChannel).toHaveBeenCalledTimes(1);
            expect(editMessage).toHaveBeenCalledTimes(2);
            expect(editMessage.mock.calls[1][0]).toBe(sentMessage);
            expect(embedOf(editMessage.mock.calls, 1).data.fields?.[0].name).toContain('second');
            expect(embedOf(editMessage.mock.calls, 1).data.color).toBe(0x4E_8F_E6);
        });

        test('settles again after resuming, and ignores the key from there', async () => {
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([settled('first', new Date(clockMs))]);
            flushMicrotasks();
            manager.applyViews([distinct('second')]);
            advance(3000);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(2);

            manager.applyViews([settled('second', new Date(clockMs))]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(3);
            expect(embedOf(editMessage.mock.calls, 2).data.color).toBe(0x3B_A5_5C);

            manager.applyViews([settled('third', new Date(clockMs))]);
            advance(10_000);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(3);
        });

        test('forgets a closed key once it leaves the views, so a later board posts fresh', async () => {
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([boardView({ state: 'done', tasks: [boardTask({ status: 'completed' })], finishedAt: new Date(clockMs) })]);
            flushMicrotasks();

            manager.applyViews([]);
            flushMicrotasks();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            expect(sendPayloadToChannel).toHaveBeenCalledTimes(2);
        });

        test('does not forget a board whose key has uppercase letters, when the same view (same key) is reapplied', async () => {
            const manager = makeManager();
            const view = boardView({ key: 'Chan-1:Turn-1', channelId: 'Chan-1' });

            manager.applyViews([view]);
            flushMicrotasks();
            expect(sendPayloadToChannel).toHaveBeenCalledTimes(1);

            // If the live-key set were lowercased before checking `this.boards.keys()` (which
            // keeps the view's original-case key), this key would wrongly look absent from
            // `live`, the board would be forgotten, and this second apply would post it again
            // as brand new instead of leaving it alone.
            manager.applyViews([view]);
            flushMicrotasks();
            expect(sendPayloadToChannel).toHaveBeenCalledTimes(1);
        });
    });

    describe('send failures', () => {
        test('retries on the next apply, then abandons the key with a warn', async () => {
            sendPayloadToChannel = mock(async () => {
                throw new Error('discord is sad');
            });
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            expect(sendPayloadToChannel).toHaveBeenCalledTimes(1);

            const firstWarns = (logger.warn.mock.calls as [Record<string, unknown>][]).filter(call => call[0].msg === 'Task board send failed; will retry on the next update');
            expect(firstWarns).toHaveLength(1);
            expect(firstWarns[0][0].boardKey).toBe('chan-1:turn-1');

            manager.applyViews([distinct('second')]);
            flushMicrotasks();
            expect(sendPayloadToChannel).toHaveBeenCalledTimes(2);

            const abandonWarns = (logger.warn.mock.calls as [Record<string, unknown>][]).filter(call => call[0].msg === 'Task board send failed twice; abandoning this board');
            expect(abandonWarns).toHaveLength(1);
            expect(abandonWarns[0][0].boardKey).toBe('chan-1:turn-1');

            manager.applyViews([distinct('third')]);
            flushMicrotasks();
            expect(sendPayloadToChannel).toHaveBeenCalledTimes(2);
            expect(editMessage).not.toHaveBeenCalled();
        });

        test('a transient send failure is retried inside the same attempt, without counting as a failed attempt', async () => {
            mockWithDiscordRetry.mockImplementationOnce(async <T>(operation: () => Promise<T>, options?: unknown): Promise<T> => originalWithDiscordRetry(operation, { ...(options as object), deps: { sleep: async () => undefined } }));
            let attempts = 0;
            sendPayloadToChannel = mock(async () => {
                attempts += 1;
                if(attempts === 1) {
                    throw Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' });
                }
                return sentMessage;
            });
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();

            expect(sendPayloadToChannel).toHaveBeenCalledTimes(2);
            expect(logger.warn).not.toHaveBeenCalled();
            expect(logger.debug).toHaveBeenCalledWith(expect.objectContaining({ boardKey: 'chan-1:turn-1', messageId: 'msg-1', msg: 'Task board posted' }));
        });

        test('an abandoned key never retries even if a later running view arrives', async () => {
            sendPayloadToChannel = mock(async () => {
                throw new Error('send failed');
            });
            const manager = makeManager();
            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([distinct('second')]);
            flushMicrotasks();
            manager.applyViews([distinct('third')]);
            manager.applyViews([settled('fourth', new Date(clockMs))]);
            advance(10_000);
            flushMicrotasks();
            expect(sendPayloadToChannel).toHaveBeenCalledTimes(2);
            expect(editMessage).not.toHaveBeenCalled();
        });

        test('does not start a second retry while the first retry is still in flight', async () => {
            sendPayloadToChannel = mock(async () => {
                throw new Error('discord is sad');
            });
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            expect(sendPayloadToChannel).toHaveBeenCalledTimes(1);

            manager.applyViews([distinct('second')]);
            manager.applyViews([distinct('third')]);
            flushMicrotasks();

            expect(sendPayloadToChannel).toHaveBeenCalledTimes(2);
        });

        test('a retry that succeeds posts the board and clears the failure', async () => {
            let attempts = 0;
            sendPayloadToChannel = mock(async () => {
                attempts += 1;
                if(attempts === 1) {
                    throw new Error('transient');
                }
                return sentMessage;
            });
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([distinct('second')]);
            flushMicrotasks();

            expect(sendPayloadToChannel).toHaveBeenCalledTimes(2);
            expect(embedOf(sendPayloadToChannel.mock.calls, 1).data.fields?.[0].name).toContain('second');
        });

        describe('when Discord may have posted the board', () => {
            const LOST_RESPONSE = Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' });

            /** Makes successive sends fail with `failures`, then succeed. */
            function failSendsWith(...failures: Error[]): void {
                const remaining = [...failures];
                sendPayloadToChannel = mock(async () => {
                    const failure = remaining.shift();
                    if(failure !== undefined) {
                        throw failure;
                    }
                    return sentMessage;
                });
            }

            /** Lets the next `withDiscordRetry` really retry, without waiting. */
            function retryNextSendForReal(): void {
                mockWithDiscordRetry.mockImplementationOnce(async operation => originalWithDiscordRetry(operation, { deps: { sleep: async () => undefined } }));
            }

            function payloads(): { embeds: EmbedBuilder[], nonce: string, enforceNonce: boolean }[] {
                return sendPayloadToChannel.mock.calls.map(call => (call as unknown[])[1] as { embeds: EmbedBuilder[], nonce: string, enforceNonce: boolean });
            }

            test('every try of one board carries the same enforced nonce', async () => {
                retryNextSendForReal();
                failSendsWith(LOST_RESPONSE);
                const manager = makeManager();

                manager.applyViews([distinct('first')]);
                flushMicrotasks();

                const [first, second] = payloads();
                expect(first.nonce).toMatch(/^iz[0-9a-f]{17}000000$/);
                expect(first.enforceNonce).toBe(true);
                expect(second).toEqual(first);
            });

            test('two boards carry different nonces', async () => {
                const manager = makeManager();

                manager.applyViews([boardView(), boardView({ key: 'chan-2:turn-9', channelId: 'chan-2', turnId: 'turn-9' })]);
                flushMicrotasks();

                const [first, second] = payloads();
                expect(second.nonce).not.toBe(first.nonce);
            });

            test('the next update repeats the same message, then edits it to the newest view', async () => {
                failSendsWith(LOST_RESPONSE);
                const manager = makeManager();

                manager.applyViews([distinct('first')]);
                flushMicrotasks();
                expect(logger.warn.mock.calls).toEqual([[{
                    boardKey:  'chan-1:turn-1',
                    channelId: 'chan-1',
                    error:     LOST_RESPONSE,
                    msg:       'Task board send failed but may have been posted; will repeat the same message on the next update',
                }]]);

                clockMs += 5000;
                manager.applyViews([distinct('second')]);
                flushMicrotasks();

                const [first, second] = payloads();
                expect(second).toEqual(first);
                expect(editMessage).toHaveBeenCalledTimes(1);
                expect(editMessage.mock.calls[0][0]).toBe(sentMessage);
                const edited = embedOf(editMessage.mock.calls, 0).data;
                expect(edited.fields?.[0].name).toBe('🔬 second');
                expect(edited.footer?.text).toBe('Updates every few seconds · Last update 8:36:48 PM');
            });

            test('a try with an unclear result counts even when a later try is refused', async () => {
                retryNextSendForReal();
                const refusal = new Error('Missing Permissions');
                failSendsWith(LOST_RESPONSE, refusal);
                const manager = makeManager();

                manager.applyViews([distinct('first')]);
                flushMicrotasks();

                expect(sendPayloadToChannel).toHaveBeenCalledTimes(2);
                expect(logger.warn.mock.calls).toEqual([[{
                    boardKey:  'chan-1:turn-1',
                    channelId: 'chan-1',
                    error:     refusal,
                    msg:       'Task board send failed but may have been posted; will repeat the same message on the next update',
                }]]);
            });

            test('abandoning the board says that it may be on screen, even when the last try was refused', async () => {
                const refusal = new Error('Missing Permissions');
                failSendsWith(LOST_RESPONSE, refusal);
                const manager = makeManager();

                manager.applyViews([distinct('first')]);
                flushMicrotasks();
                manager.applyViews([distinct('second')]);
                flushMicrotasks();
                manager.applyViews([distinct('third')]);
                flushMicrotasks();

                expect(sendPayloadToChannel).toHaveBeenCalledTimes(2);
                expect(logger.warn).toHaveBeenCalledTimes(2);
                expect(logger.warn.mock.calls[1]).toEqual([{
                    boardKey:  'chan-1:turn-1',
                    channelId: 'chan-1',
                    error:     refusal,
                    msg:       'Task board send failed twice but may have been posted; abandoning this board, which would then stay on screen without updates',
                }]);
            });
        });

        describe('when a newer view arrives while the first send is in flight', () => {
            /** Applies a running view, then a finished one before the first send rejects with `failure`. */
            async function finishDuringFailedSend(failure: Error, secondSend: () => Promise<Message>): Promise<void> {
                const first = Promise.withResolvers<Message>();
                let sends = 0;
                sendPayloadToChannel = mock(async () => {
                    sends += 1;
                    return sends === 1 ? first.promise : secondSend();
                });
                const manager = makeManager();
                manager.applyViews([distinct('first')]);
                flushMicrotasks();
                manager.applyViews([settled('finished', new Date(clockMs))]);
                expect(sendPayloadToChannel).toHaveBeenCalledTimes(1);
                first.reject(failure);
                flushMicrotasks();
            }

            test('an unclear failure repeats the first message at once and edits in the newer view', async () => {
                await finishDuringFailedSend(Object.assign(new Error('Service Unavailable'), { status: 503 }), async () => sentMessage);

                expect(sendPayloadToChannel).toHaveBeenCalledTimes(2);
                expect(sendPayloadToChannel.mock.calls[1]).toEqual(sendPayloadToChannel.mock.calls[0]);
                expect(editMessage).toHaveBeenCalledTimes(1);
                expect(embedOf(editMessage.mock.calls, 0).data.fields?.[0].name).toContain('finished');
            });

            test('a refusal sends the newer view at once', async () => {
                await finishDuringFailedSend(new Error('refused'), async () => sentMessage);

                expect(sendPayloadToChannel).toHaveBeenCalledTimes(2);
                expect(embedOf(sendPayloadToChannel.mock.calls, 1).data.fields?.[0].name).toContain('finished');
                expect(editMessage).not.toHaveBeenCalled();
            });

            test('the immediate retry is the only one', async () => {
                await finishDuringFailedSend(new Error('refused'), async () => {
                    throw new Error('refused again');
                });

                expect(sendPayloadToChannel).toHaveBeenCalledTimes(2);
                expect((logger.warn.mock.calls as [Record<string, unknown>][]).map(call => call[0].msg)).toEqual([
                    'Task board send failed; will retry on the next update',
                    'Task board send failed twice; abandoning this board',
                ]);
            });
        });

        test('a non-text channel never sends and warns instead', async () => {
            fetchChannel = mock(async () => ({ id: 'chan-1', isTextBased: () => false }));
            const manager = makeManager();

            manager.applyViews([boardView()]);
            flushMicrotasks();

            expect(sendPayloadToChannel).not.toHaveBeenCalled();
            expect(logger.warn.mock.calls).toEqual([[expect.objectContaining({ error: new ChannelNotAccessibleError('chan-1'), msg: 'Task board send failed; will retry on the next update' })]]);
        });

        test('a missing channel never sends and warns instead', async () => {
            fetchChannel = mock(async () => null);
            const manager = makeManager();

            manager.applyViews([boardView()]);
            flushMicrotasks();

            expect(sendPayloadToChannel).not.toHaveBeenCalled();
            expect(logger.warn).toHaveBeenCalledTimes(1);
        });
    });

    describe('final edit failures', () => {
        /** Every warn logged with `msg`. */
        function warnsWith(msg: string): [Record<string, unknown>][] {
            return (logger.warn.mock.calls as [Record<string, unknown>][]).filter(call => call[0].msg === msg);
        }

        test('retries once after an interval, then warns and stops trying', async () => {
            editMessage = mock(async () => {
                throw new Error('edit exploded');
            });
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([settled('first', new Date(clockMs))]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);
            expect(warnsWith('Task board final edit failed; retrying once')).toHaveLength(1);
            expect(warnsWith('Task board final edit failed; retrying once')[0][0].boardKey).toBe('chan-1:turn-1');

            advance(2999);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);

            advance(1);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(2);
            expect(warnsWith('Task board final edit failed twice; leaving the board as it stands')).toHaveLength(1);

            advance(10_000);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(2);

            // The board was never finalised, so a genuinely new terminal view is still edited.
            manager.applyViews([settled('second', new Date(clockMs))]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(3);
        });

        test('a running view applied from the failure warning posts once and leaves the retry timer nothing to edit', async () => {
            let editCalls = 0;
            editMessage = mock(async () => {
                editCalls++;
                if(editCalls === 1) {
                    throw new Error('edit exploded');
                }
                return sentMessage;
            });
            const manager = makeManager();
            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            // The warning is logged before the retry timer is armed; a view applied from inside it
            // arms its own trailing timer first, which then edits and leaves the board `live`.
            logger.warn = mock((entry: Record<string, unknown>) => {
                if(entry.msg === 'Task board final edit failed; retrying once') {
                    clockMs += 1000;
                    manager.applyViews([distinct('running again')]);
                }
            });

            manager.applyViews([settled('first', new Date(clockMs))]);
            flushMicrotasks();
            advance(2000);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(2);
            expect(embedOf(editMessage.mock.calls, 1).data.fields?.[0].name).toBe('🔬 running again');

            // The retry timer fires into a board with no timer-holding phase, so it edits nothing.
            advance(1000);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(2);
        });

        test('ignores a stale finished update after another task has started on the same board', async () => {
            const manager = makeManager();
            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([settled('first', new Date(clockMs))]);
            flushMicrotasks();
            manager.applyViews([distinct('second')]);
            manager.applyViews([settled('first', new Date(clockMs))]);
            flushMicrotasks();
            advance(3000);
            flushMicrotasks();
            expect(embedOf(editMessage.mock.calls, editMessage.mock.calls.length - 1).data.fields?.[0].name).toContain('second');
            expect(embedOf(editMessage.mock.calls, editMessage.mock.calls.length - 1).data.color).toBe(0x4E_8F_E6);
        });

        test('a superseded final edit failure is not logged as a dropped board', async () => {
            let rejectFinal: ((error: Error) => void) | undefined;
            editMessage = mock(async () => {
                if(!rejectFinal) {
                    return new Promise<Message>((_resolve, reject) => {
                        rejectFinal = reject;
                    });
                }
                return sentMessage;
            });
            const manager = makeManager();
            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([settled('first', new Date(clockMs))]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);
            manager.applyViews([distinct('second')]);
            rejectFinal?.(new Error('superseded failure'));
            flushMicrotasks();

            expect((logger.debug.mock.calls as [Record<string, unknown>][]).filter(call => call[0].msg === 'Task board update resolved after the board was dropped; discarding')).toHaveLength(0);
            expect(logger.warn).not.toHaveBeenCalled();
            advance(3000);
            flushMicrotasks();
            expect(embedOf(editMessage.mock.calls, 1).data.fields?.[0].name).toContain('second');
        });

        test('a final edit finishing after new work starts does not freeze the next completion', async () => {
            let resolveFinal: ((message: Message) => void) | undefined;
            editMessage = mock(async () => {
                if(!resolveFinal) {
                    return new Promise<Message>((resolve) => {
                        resolveFinal = resolve;
                    });
                }
                return sentMessage;
            });
            const manager = makeManager();
            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([settled('first', new Date(clockMs))]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);
            manager.applyViews([distinct('second')]);
            manager.applyViews([settled('first', new Date(clockMs))]);
            resolveFinal?.(sentMessage);
            flushMicrotasks();
            advance(3000);
            flushMicrotasks();
            expect(embedOf(editMessage.mock.calls, 1).data.fields?.[0].name).toContain('second');
            expect(embedOf(editMessage.mock.calls, 1).data.color).toBe(0x4E_8F_E6);
            manager.applyViews([settled('second', new Date(clockMs))]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(3);
            expect(embedOf(editMessage.mock.calls, 2).data.fields?.[0].name).toContain('second');
        });

        test('finalises the board once the retry lands, so a later terminal view is ignored', async () => {
            let attempts = 0;
            editMessage = mock(async () => {
                attempts += 1;
                if(attempts === 1) {
                    throw new Error('transient');
                }
                return sentMessage;
            });
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([settled('first', new Date(clockMs))]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);

            advance(3000);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(2);

            manager.applyViews([settled('second', new Date(clockMs))]);
            advance(10_000);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(2);
        });

        test('the retry renders whatever the latest view is by then, running again included', async () => {
            let attempts = 0;
            editMessage = mock(async () => {
                attempts += 1;
                if(attempts === 1) {
                    throw new Error('transient');
                }
                return sentMessage;
            });
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([settled('first', new Date(clockMs))]);
            flushMicrotasks();
            manager.applyViews([distinct('second')]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);

            advance(3000);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(2);
            expect(embedOf(editMessage.mock.calls, 1).data.fields?.[0].name).toContain('second');
            expect(embedOf(editMessage.mock.calls, 1).data.color).toBe(0x4E_8F_E6);

            advance(3000);
            manager.applyViews([distinct('third')]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(3);
        });

        // The terminal view must cancel the armed trailing timer: left armed, it would fire at the
        // trailing edit's due time and spend the final edit's one retry early.
        test('a terminal view cancels the armed trailing edit, so a failed final edit retries a full interval later', async () => {
            let attempts = 0;
            editMessage = mock(async () => {
                attempts += 1;
                if(attempts === 2) {
                    throw new Error('final edit exploded');
                }
                return sentMessage;
            });
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([distinct('second')]);
            flushMicrotasks();
            advance(100);
            manager.applyViews([distinct('third')]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);

            manager.applyViews([settled('third', new Date(clockMs))]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(2);
            expect(warnsWith('Task board final edit failed; retrying once')).toHaveLength(1);

            // T0 + 3000: when the cancelled trailing edit would have fired.
            advance(2900);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(2);

            advance(99);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(2);

            // T0 + 3100: one full interval after the failed final edit.
            advance(1);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(3);
            expect(editMessage.mock.calls[2][0]).toBe(sentMessage);
            const retried = embedOf(editMessage.mock.calls, 2);
            expect(retried.data.color).toBe(0x3B_A5_5C);
            expect(retried.data.fields?.[0].name).toContain('third');
            expect(retried.data.footer?.text).toBe('Finished 8:36:43 PM');
            expect(warnsWith('Task board final edit failed twice; leaving the board as it stands')).toHaveLength(0);
        });

        // A newer terminal view during the retry wait gets its own fresh final edit, and a failure
        // of that one re-arms the retry from its own time — the superseded retry timer is cancelled.
        test('a newer terminal view during the retry wait cancels the old retry and restarts the interval', async () => {
            let attempts = 0;
            editMessage = mock(async () => {
                attempts += 1;
                if(attempts <= 2) {
                    throw new Error('final edit exploded');
                }
                return sentMessage;
            });
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([settled('first', new Date(clockMs))]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);

            advance(1000);
            manager.applyViews([settled('second', new Date(clockMs))]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(2);
            expect(embedOf(editMessage.mock.calls, 1).data.fields?.[0].name).toContain('second');
            expect(warnsWith('Task board final edit failed; retrying once')).toHaveLength(2);

            // T0 + 3000: when the superseded retry would have fired.
            advance(2000);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(2);

            advance(999);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(2);

            // T0 + 4000: one full interval after the second failed final edit.
            advance(1);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(3);
            const retried = embedOf(editMessage.mock.calls, 2);
            expect(retried.data.color).toBe(0x3B_A5_5C);
            expect(retried.data.fields?.[0].name).toContain('second');
            expect(retried.data.footer?.text).toBe('Finished 8:36:44 PM');
            expect(warnsWith('Task board final edit failed twice; leaving the board as it stands')).toHaveLength(0);
        });

        // Running work during the retry wait replaces the retry with an ordinary trailing edit; the
        // retry timer must go, or it would still fire after the board is dropped.
        test('a running view during the retry wait cancels the retry, so dropping the board edits nothing more', async () => {
            let attempts = 0;
            editMessage = mock(async () => {
                attempts += 1;
                if(attempts === 1) {
                    throw new Error('final edit exploded');
                }
                return sentMessage;
            });
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([settled('first', new Date(clockMs))]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);
            expect(warnsWith('Task board final edit failed; retrying once')).toHaveLength(1);

            advance(1000);
            manager.applyViews([distinct('second')]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);

            manager.applyViews([]);
            advance(10_000);
            flushMicrotasks();

            expect(editMessage).toHaveBeenCalledTimes(1);
            expect(sendPayloadToChannel).toHaveBeenCalledTimes(1);
        });
    });

    describe('completions for a board that is no longer live', () => {
        /** Every discard logged at debug level. */
        function discards(): [Record<string, unknown>][] {
            return (logger.debug.mock.calls as [Record<string, unknown>][])
                .filter(call => call[0].msg === 'Task board update resolved after the board was dropped; discarding');
        }

        test('a send that lands after the board left the views applies nothing', async () => {
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            manager.applyViews([distinct('second')]);
            manager.applyViews([]);
            flushMicrotasks();

            expect(sendPayloadToChannel).toHaveBeenCalledTimes(1);
            expect(editMessage).not.toHaveBeenCalled();
            expect(discards()).toHaveLength(1);
            expect(discards()[0][0].stage).toBe('send');
            expect(discards()[0][0].boardKey).toBe('chan-1:turn-1');
            expect((logger.debug.mock.calls as [Record<string, unknown>][]).filter(call => call[0].msg === 'Task board posted')).toHaveLength(0);
        });

        test('a send that lands after stop() applies nothing', async () => {
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            manager.applyViews([distinct('second')]);
            manager.stop();
            flushMicrotasks();

            expect(editMessage).not.toHaveBeenCalled();
            expect(discards()).toHaveLength(1);
        });

        test('a failed final edit for a dropped board arms no retry', async () => {
            editMessage = mock(async () => {
                throw new Error('edit exploded');
            });
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([settled('first', new Date(clockMs))]);
            manager.applyViews([]);
            flushMicrotasks();

            expect(editMessage).toHaveBeenCalledTimes(1);
            expect(discards()).toHaveLength(1);
            expect(discards()[0][0].stage).toBe('final-edit');
            expect((logger.warn.mock.calls as [Record<string, unknown>][]).filter(call => call[0].msg === 'Task board final edit failed; retrying once')).toHaveLength(0);

            advance(10_000);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);
        });

        test('a failed send for a dropped board arms no retry', async () => {
            sendPayloadToChannel = mock(async () => {
                throw new Error('discord is sad');
            });
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            manager.applyViews([]);
            flushMicrotasks();

            expect(discards()).toHaveLength(1);
            expect(discards()[0][0].stage).toBe('send');
            expect(discards()[0][0].boardKey).toBe('chan-1:turn-1');
            expect((logger.warn.mock.calls as [Record<string, unknown>][]).filter(call => call[0].msg === 'Task board send failed; will retry on the next update')).toHaveLength(0);
            expect((logger.warn.mock.calls as [Record<string, unknown>][]).filter(call => call[0].msg === 'Task board send failed twice; abandoning this board')).toHaveLength(0);
        });
    });

    describe('edit order', () => {
        test('a delayed edit of a running board cannot land after the final one', async () => {
            const landed: string[] = [];
            const running = Promise.withResolvers<undefined>();
            editMessage = mock(async (_message: Message, payload: { embeds: EmbedBuilder[] }) => {
                if(editMessage.mock.calls.length === 1) {
                    await running.promise;
                }
                landed.push(payload.embeds[0].data.title ?? '');
                return sentMessage;
            });
            const manager = makeManager();
            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([distinct('second')]);
            manager.applyViews([settled('second', new Date(clockMs))]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);
            expect(landed).toEqual([]);

            running.resolve(undefined);
            flushMicrotasks();

            expect(landed).toHaveLength(2);
            expect(landed[0]).toBe('⏳ Working in the background · 1 running');
            expect(embedOf(editMessage.mock.calls, 1).data.color).toBe(0x3B_A5_5C);
        });

        test('the final edit waits for the retries of a running edit that failed', async () => {
            const backoff = Promise.withResolvers<undefined>();
            mockWithDiscordRetry.mockImplementationOnce(operation => operation()); // the post
            mockWithDiscordRetry.mockImplementationOnce(async (operation) => {
                await operation().catch(() => backoff.promise);
                return operation();
            });
            editMessage = mock(async () => {
                if(editMessage.mock.calls.length === 1) {
                    throw new Error('ECONNRESET');
                }
                return sentMessage;
            });
            const manager = makeManager();
            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([distinct('second')]);
            manager.applyViews([settled('second', new Date(clockMs))]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);

            backoff.resolve(undefined);
            flushMicrotasks();

            expect(editMessage.mock.calls.map((_call, index) => embedOf(editMessage.mock.calls, index).data.color)).toEqual([0x4E_8F_E6, 0x4E_8F_E6, 0x3B_A5_5C]);
        });

        test('a running edit that fails does not hold back the final one', async () => {
            editMessage = mock(async () => {
                if(editMessage.mock.calls.length === 1) {
                    throw new Error('edit exploded');
                }
                return sentMessage;
            });
            const manager = makeManager();
            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([distinct('second')]);
            manager.applyViews([settled('second', new Date(clockMs))]);
            flushMicrotasks();

            expect(editMessage).toHaveBeenCalledTimes(2);
            expect(embedOf(editMessage.mock.calls, 1).data.color).toBe(0x3B_A5_5C);
            expect((logger.warn.mock.calls as [Record<string, unknown>][]).map(call => call[0].msg)).toEqual(['Task board edit failed']);
        });

        test('one board does not wait for the edits of another', async () => {
            editMessage = mock(() => Promise.withResolvers<Message>().promise);
            const manager = makeManager();
            const other = (description: string) => boardView({ key: 'chan-2:turn-9', turnId: 'turn-9', tasks: [boardTask({ description })] });
            manager.applyViews([distinct('first'), other('one')]);
            flushMicrotasks();

            manager.applyViews([distinct('second'), other('two')]);
            flushMicrotasks();

            expect(editMessage).toHaveBeenCalledTimes(2);
        });
    });

    describe('edit failures', () => {
        test('warns and keeps the key, so the next change still edits', async () => {
            editMessage = mock(async () => {
                throw new Error('edit exploded');
            });
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([distinct('second')]);
            flushMicrotasks();

            const warns = (logger.warn.mock.calls as [Record<string, unknown>][]).filter(call => call[0].msg === 'Task board edit failed');
            expect(warns).toHaveLength(1);
            expect(warns[0][0].boardKey).toBe('chan-1:turn-1');
            expect(warns[0][0].messageId).toBe('msg-1');

            advance(3000);
            manager.applyViews([distinct('third')]);
            flushMicrotasks();

            expect(editMessage).toHaveBeenCalledTimes(2);
            expect(sendPayloadToChannel).toHaveBeenCalledTimes(1);
        });
    });

    describe('disappearing keys', () => {
        test('forgets a non-terminal board that leaves the views, without editing', async () => {
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();

            manager.applyViews([]);
            flushMicrotasks();

            expect(editMessage).not.toHaveBeenCalled();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            expect(sendPayloadToChannel).toHaveBeenCalledTimes(2);
        });

        test('cancels a pending trailing edit when the board disappears', async () => {
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([distinct('second')]);
            flushMicrotasks();
            advance(100);
            manager.applyViews([distinct('third')]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);

            manager.applyViews([]);
            advance(10_000);
            flushMicrotasks();

            expect(editMessage).toHaveBeenCalledTimes(1);
        });

        test('cancels the final-edit retry timer when the board disappears during the retry wait', async () => {
            editMessage = mock(async () => {
                throw new Error('final edit exploded');
            });
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([settled('first', new Date(clockMs))]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);

            manager.applyViews([]);
            advance(10_000);
            flushMicrotasks();

            expect(editMessage).toHaveBeenCalledTimes(1);
        });

        // Further views while a trailing edit is armed only update what it will render; arming a
        // second timer would orphan the first, which the drop could then no longer cancel.
        test('keeps one trailing timer however many views arrive, so dropping the board cancels every owed edit', async () => {
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([distinct('second')]);
            flushMicrotasks();
            advance(100);
            manager.applyViews([distinct('third')]);
            flushMicrotasks();
            advance(100);
            manager.applyViews([distinct('fourth')]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);

            manager.applyViews([]);
            advance(10_000);
            flushMicrotasks();

            expect(editMessage).toHaveBeenCalledTimes(1);
            expect(embedOf(editMessage.mock.calls, 0).data.fields?.[0].name).toContain('second');
            expect(sendPayloadToChannel).toHaveBeenCalledTimes(1);
        });

        test('keeps a board that is still present alongside one that left', async () => {
            const manager = makeManager();
            const other = boardView({ key: 'chan-2:turn-9', channelId: 'chan-2', turnId: 'turn-9' });

            manager.applyViews([distinct('first'), other]);
            flushMicrotasks();
            expect(sendPayloadToChannel).toHaveBeenCalledTimes(2);

            manager.applyViews([distinct('second')]);
            flushMicrotasks();

            expect(sendPayloadToChannel).toHaveBeenCalledTimes(2);
            expect(editMessage).toHaveBeenCalledTimes(1);
        });
    });

    describe('stop', () => {
        test('clears a pending trailing edit', async () => {
            const manager = makeManager();

            manager.applyViews([distinct('first')]);
            flushMicrotasks();
            manager.applyViews([distinct('second')]);
            flushMicrotasks();
            advance(100);
            manager.applyViews([distinct('third')]);
            flushMicrotasks();
            expect(editMessage).toHaveBeenCalledTimes(1);

            manager.stop();
            advance(10_000);
            flushMicrotasks();

            expect(editMessage).toHaveBeenCalledTimes(1);
        });

        test('is safe with no boards at all', () => {
            const manager = makeManager();

            expect(() => {
                manager.stop();
            }).not.toThrow();
        });
    });
});
