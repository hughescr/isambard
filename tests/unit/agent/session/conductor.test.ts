/**
 * Behavioural tests for {@link createConductor} (design doc section 6): the long-lived session
 * conductor. Every timing assertion runs on {@link FakeClock} — no real timers, no real delays.
 * Uses P3's {@link fakeQueryFn}/{@link FakeQuery} to drive the reader loop deterministically, and
 * the P3/P7 in-memory port doubles ({@link FakeJournal}, {@link FakeResumeStore}).
 */
import { afterEach, describe, expect, it, jest } from 'bun:test';
import type { SDKMessage, SDKNotificationMessage, SDKResultMessage, SDKResultSuccess, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { eventLoopTurn, flushMicrotasks } from '../../../helpers/event-loop';
import { FakeClock } from '../../../helpers/fake-clock';
import { FakeJournal } from '../../../helpers/fake-journal';
import { fakeQueryFn, type FakeQuery, type FakeQueryFnOptions } from '../../../helpers/fake-query';
import { FakeResumeStore } from '../../../helpers/fake-resume-store';
import { printedError, printedLine } from '../../../helpers/printed-log';
import * as frames from '../../../helpers/sdk-frames';
import { createConductor, type BootBundleRequest, type Conductor, type CreateConductorParams, type SendOutcome, type TurnResult } from '@/agent/session/conductor';
import { createCostCeiling } from '@/agent/session/cost-ceiling';
import { buildCompactEnvelope } from '@/agent/session/envelope';
import { createLedgerStore, type LedgerEvent, type LedgerStore } from '@/agent/session/ledger';
import { computeRecovery } from '@/agent/session/recovery';
import { createTaskLaunchRegistry, type TaskLaunch } from '@/agent/session/task-launch-registry';
import type { AccumulationEnvelope, AdoptedPeerEnvelope, DiscordQueryEnvelope, JournalEntry, QueryEnvelope, SessionQueryFn, TaskFinishedOutcome } from '@/agent/session/types';
import { createChannelId, createUserId, type ChannelId } from '@/agent/types';
import { retryConfigSchema } from '@/config/retry-config';
import { sessionConfigSchema, type SessionConfig } from '@/config/schemas';
import { ResponseUnavailableError, SessionError } from '@/errors';
import type { DiscordCapability } from '@/integrations/discord/capability';
import { ResponseRouter } from '@/integrations/discord/channel-registry';
import { createWakeTurnDelivery } from '@/integrations/discord/setup/wake-delivery';
import { composeTaskBoards } from '@/integrations/discord/task-board/compose';
import { renderTaskBoardEmbed } from '@/integrations/discord/task-board/render';
import type { ErrorClassification, RetryPolicy } from '@/utils';

/** As {@link flushMicrotasks}, but also through the end of a shutdown, which leaves a late delivery one turn of the event loop to start. */
async function flushShutdown(): Promise<void> {
    flushMicrotasks();
    await eventLoopTurn();
    flushMicrotasks();
}

function deferred<T>(): { promise: Promise<T>, resolve: (value: T) => void, reject: (error: unknown) => void } {
    return Promise.withResolvers<T>();
}

let idCounter = 0;

function discordEnvelope(overrides: Partial<DiscordQueryEnvelope> = {}): DiscordQueryEnvelope {
    idCounter += 1;
    return {
        id:        `discord-${idCounter}`,
        mode:      'query',
        kind:      'discord',
        text:      `discord text ${idCounter}`,
        channelId: createChannelId('chan-1'),
        authorId:  createUserId('user-1'),
        origin:    { role: 'human', platform: 'discord' },
        createdAt: new Date(0),
        ...overrides,
    };
}

function notificationFrame(key: string): SDKNotificationMessage {
    return {
        type:       'system',
        subtype:    'notification',
        key,
        text:       'compaction trouble',
        priority:   'high',
        uuid:       '00000000-0000-0000-0000-000000000000',
        session_id: 'session-1',
    };
}

function catchupEnvelope(overrides: Partial<Pick<QueryEnvelope, 'id' | 'text' | 'synopsisSeed'>> = {}): QueryEnvelope {
    idCounter += 1;
    return {
        id:        `catchup-${idCounter}`,
        mode:      'query',
        kind:      'catchup',
        text:      `catchup text ${idCounter}`,
        createdAt: new Date(0),
        ...overrides,
    };
}

function peerEnvelope(overrides: Partial<AdoptedPeerEnvelope> = {}): AdoptedPeerEnvelope {
    idCounter += 1;
    return {
        id:        `peer-${idCounter}`,
        mode:      'adopted',
        kind:      'peer',
        text:      `[PEER · Izzy-main]\n\npeer text ${idCounter}`,
        peer:      { from: 'uds:/tmp/cc-socks/94548.sock', fromName: 'Izzy-main' },
        createdAt: new Date(0),
        ...overrides,
    };
}

function notificationEnvelope(overrides: Partial<Pick<AccumulationEnvelope, 'id' | 'text'>> = {}): AccumulationEnvelope {
    idCounter += 1;
    return {
        id:        `notification-${idCounter}`,
        mode:      'append',
        kind:      'notification',
        text:      `notification text ${idCounter}`,
        createdAt: new Date(0),
        ...overrides,
    };
}

interface Harness {
    conductor:        Conductor
    instances:        FakeQuery[]
    clock:            FakeClock
    journal:          FakeJournal
    resumeStore:      FakeResumeStore
    ledgerStore:      LedgerStore
    logger:           { info: ReturnType<typeof jest.fn>, warn: ReturnType<typeof jest.fn>, error: ReturnType<typeof jest.fn>, debug: ReturnType<typeof jest.fn> }
    /** The `buildBootBundle` override, when a test passed a `jest.fn` one — so its calls can be read back. */
    buildBootBundle?: ReturnType<typeof jest.fn>
}

const DEFAULT_CONFIG: SessionConfig = sessionConfigSchema.parse({});
const FAST_RETRY_POLICY: RetryPolicy = { maxAttempts: 2, baseDelayMs: 100, maxDelayMs: 10_000, backoffMultiplier: 2, jitterFraction: 0 };

function build(overrides: Partial<CreateConductorParams> = {}, queryFnOptions: FakeQueryFnOptions = {}): Harness {
    const { queryFn, instances } = fakeQueryFn(queryFnOptions);
    const clock = new FakeClock(0);
    const journal = new FakeJournal();
    const resumeStore = new FakeResumeStore();
    const ledgerStore = createLedgerStore('conversation', { logger: { error: jest.fn() } });
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

    const conductor = createConductor({
        role:         'conversation',
        queryFn,
        // Echoes `resume` back into the Options a test can read off FakeQuery.receivedParams, so
        // a reopen's resume-vs-fresh choice is directly observable.
        buildOptions: (resume?: string) => (resume === undefined ? {} : { resume }),
        clock,
        ledgerStore,
        config:       DEFAULT_CONFIG,
        retryPolicy:  FAST_RETRY_POLICY,
        journal,
        resumeStore,
        logger,
        ...overrides,
    });

    return {
        conductor, instances, clock, journal, resumeStore, ledgerStore, logger,
        buildBootBundle: overrides.buildBootBundle as ReturnType<typeof jest.fn> | undefined,
    };
}

/** The text of the `[BOOT]` handshake an instance consumed first. */
function handshakeOf(instance: FakeQuery): string {
    const content = instance.consumedPrompts[0]?.message.content;
    return Array.isArray(content) ? content.map(block => (block.type === 'text' ? block.text : '')).join('') : String(content);
}

/** Opens `h.conductor` against `h.instances[0]`, emitting the init frame and flushing. */
async function openWith(h: Harness, sessionId = 'sess-1'): ReturnType<Conductor['open']> {
    const openPromise = h.conductor.open();
    flushMicrotasks();
    h.instances[0].emit(frames.init(sessionId));
    const result = await openPromise;
    flushMicrotasks();
    return result;
}

/** The prompts a fake instance consumed AFTER its opening handshake (always its first consumed prompt — see the open() describe block) — i.e. the ones real turns/appends pushed. */
function turnPrompts(instance: FakeQuery): SDKUserMessage[] {
    return instance.consumedPrompts.slice(1);
}

/**
 * A {@link SessionQueryFn} whose query yields `system/init` and then, one microtask later, the
 * bare result acknowledging the handshake (echoing its wire uuid, carrying `totalCostUsd`) — the
 * tightest ordering the real CLI can produce when both lines land in one stdout read, and one
 * {@link FakeQuery}'s async-generator iterator is too slow to reproduce.
 * Only the first query opened behaves this way; later ones go to `later` when given.
 */
function initThenAckQueryFn(sessionId: string, totalCostUsd: number, later?: SessionQueryFn): SessionQueryFn {
    let calls = 0;
    return (params) => {
        calls += 1;
        if(calls > 1 && later !== undefined) {
            return later(params);
        }
        const inbox = params.prompt[Symbol.asyncIterator]();
        let step = 0;
        let handshake: SDKUserMessage | undefined;
        const iterator: AsyncIterator<SDKMessage> = {
            next: () => {
                step += 1;
                if(step === 1) {
                    return inbox.next().then((first) => {
                        handshake = first.value as SDKUserMessage;
                        return { done: false, value: frames.init(sessionId) };
                    });
                }
                if(step === 2 && handshake !== undefined) {
                    return Promise.resolve({ done: false, value: frames.bareResult({ total_cost_usd: totalCostUsd, ...frames.echoOf(handshake) }) });
                }
                // Parks for good: this query simply stays open with nothing more to say.
                return new Promise<IteratorResult<SDKMessage>>(() => {
                    // never settles
                });
            },
        };
        return {
            interrupt:              () => Promise.resolve(undefined),
            close:                  () => undefined,
            stopTask:               () => Promise.resolve(),
            streamInput:            () => Promise.resolve(),
            getContextUsage:        () => Promise.resolve(frames.contextUsage({ percentage: 0 })),
            [Symbol.asyncIterator]: () => iterator,
        };
    };
}

describe('createConductor', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('open()', () => {
        it('with no stored resume id: opens fresh, journals session_opened outcome fresh with cause boot, saves the id', async () => {
            const h = build();

            const result = await openWith(h, 'sess-fresh');

            expect(result).toEqual({ sessionId: 'sess-fresh', resumed: false, lostTasks: [] });
            expect(h.instances).toHaveLength(1);
            expect(h.journal.byKind('session_opened')).toEqual([
                { type: 'session_opened', at: expect.any(Date), role: 'conversation', sessionId: 'sess-fresh', outcome: 'fresh', cause: 'boot' },
            ]);
            expect(h.resumeStore.load('conversation')).toBe('sess-fresh');
        });

        it('with a stored resume id: passes it to buildOptions and journals outcome resumed with cause boot', async () => {
            const h = build();
            h.resumeStore.save('conversation', 'sess-old');
            const buildOptions = jest.fn<CreateConductorParams['buildOptions']>().mockReturnValue({});
            const h2 = build({ buildOptions, resumeStore: h.resumeStore });

            const result = await openWith(h2, 'sess-old');

            expect(result).toEqual({ sessionId: 'sess-old', resumed: true, lostTasks: [] });
            expect(buildOptions).toHaveBeenCalledWith('sess-old');
            expect(h2.journal.byKind('session_opened')).toEqual([
                { type: 'session_opened', at: expect.any(Date), role: 'conversation', sessionId: 'sess-old', outcome: 'resumed', cause: 'boot' },
            ]);
        });

        it('resume attempt failing immediately falls back to a fresh open journaled as outcome resume_fallback with cause boot', async () => {
            const h = build();
            h.resumeStore.save('conversation', 'sess-old');
            const resumeError = new Error('resume rejected by CLI');

            const openPromise = h.conductor.open();
            flushMicrotasks();
            h.instances[0].fail(resumeError);
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-new'));
            const result = await openPromise;

            expect(result).toEqual({ sessionId: 'sess-new', resumed: false, lostTasks: [] });
            expect(h.instances).toHaveLength(2);
            expect(h.journal.byKind('session_opened')).toEqual([
                { type: 'session_opened', at: expect.any(Date), role: 'conversation', sessionId: 'sess-new', outcome: 'resume_fallback', cause: 'boot' },
            ]);
            expect(h.logger.warn).toHaveBeenCalledWith(
                { error: resumeError },
                'Resuming the stored session failed; opening a fresh session'
            );
        });

        it('pushes the built boot bundle as the opening handshake boot envelope, building it once as fresh/boot before the query exists', async () => {
            let instancesWhenBuilt = -1;
            const h = build({
                buildBootBundle: jest.fn(() => {
                    instancesWhenBuilt = h.instances.length;
                    return 'welcome back';
                }),
            });

            await openWith(h);

            expect(h.instances[0].consumedPrompts).toHaveLength(1);
            expect(handshakeOf(h.instances[0])).toBe('welcome back');
            expect(h.buildBootBundle?.mock.calls).toEqual([[{
                kind: 'fresh', cause: 'boot', lostTasks: [], undelivered: [],
            }]]);
            expect(instancesWhenBuilt).toBe(0);
        });

        it('a stored-id open builds the bundle once as restart_resume/boot, before the query exists, and pushes it as the resume handshake', async () => {
            let instancesWhenBuilt = -1;
            const h = build({
                buildBootBundle: jest.fn(() => {
                    instancesWhenBuilt = h.instances.length;
                    return 'while you were away';
                }),
            });
            h.resumeStore.save('conversation', 'sess-old');

            await expect(openWith(h, 'sess-old')).resolves.toEqual({ sessionId: 'sess-old', resumed: true, lostTasks: [] });

            expect(h.buildBootBundle?.mock.calls).toEqual([[{
                kind: 'restart_resume', cause: 'boot', lostTasks: [], undelivered: [],
            }]]);
            expect(instancesWhenBuilt).toBe(0);
            expect(handshakeOf(h.instances[0])).toBe('while you were away');
        });

        it('sends a whitespace-only boot bundle as given rather than replacing it with the bare marker (pins current behaviour)', async () => {
            const h = build({ buildBootBundle: jest.fn(() => '  ') });

            const openPromise = h.conductor.open();
            flushMicrotasks();

            expect(handshakeOf(h.instances[0])).toBe('  ');
            h.instances[0].emit(frames.init('sess-new'));
            await openPromise;
        });

        it('a boot open whose resume fails builds a FRESH bundle for the fallback, and the fallback handshake carries it rather than the restart_resume text', async () => {
            const h = build({ buildBootBundle: jest.fn(({ kind }: { kind: string }) => `bundle for ${kind}`) });
            h.resumeStore.save('conversation', 'sess-old');

            const openPromise = h.conductor.open();
            flushMicrotasks();
            expect(handshakeOf(h.instances[0])).toBe('bundle for restart_resume');
            expect(h.buildBootBundle?.mock.calls).toHaveLength(1);
            h.instances[0].fail(new Error('resume rejected by CLI'));
            flushMicrotasks();

            expect(h.buildBootBundle?.mock.calls).toEqual([
                [{ kind: 'restart_resume', cause: 'boot', lostTasks: [], undelivered: [] }],
                [{ kind: 'fresh', cause: 'boot', lostTasks: [], undelivered: [] }],
            ]);
            expect(h.instances[1].consumedPrompts).toHaveLength(1);
            expect(handshakeOf(h.instances[1])).toBe('bundle for fresh');
            h.instances[1].emit(frames.init('sess-new'));
            await expect(openPromise).resolves.toEqual({ sessionId: 'sess-new', resumed: false, lostTasks: [] });
        });

        it('pushes the opening handshake BEFORE the session id arrives: the SDK only emits system/init after its first user message, so a silent open never opens', async () => {
            const h = build();

            const openPromise = h.conductor.open();
            flushMicrotasks();

            // Nothing has been emitted yet — this push is what makes the CLI emit init at all.
            const [handshake, ...rest] = h.instances[0].consumedPrompts;
            expect(rest).toHaveLength(0);
            expect(handshake.shouldQuery).toBe(false);
            expect(JSON.stringify(handshake.message)).toContain('[BOOT] Session opened at 1970-01-01T00:00:00.000Z. No boot context to report.');

            h.instances[0].emit(frames.init('sess-1'));
            await expect(openPromise).resolves.toEqual({ sessionId: 'sess-1', resumed: false, lostTasks: [] });
        });

        it('an empty built boot bundle falls back to the bare open marker rather than pushing an empty handshake', async () => {
            const h = build({ buildBootBundle: jest.fn(() => '') });

            await openWith(h);

            expect(h.instances[0].consumedPrompts).toHaveLength(1);
            expect(handshakeOf(h.instances[0])).toBe('[BOOT] Session opened at 1970-01-01T00:00:00.000Z. No boot context to report. Host handshake — nothing to do, no reply expected.');
        });

        it('an empty restart_resume bundle falls back to the bare resume marker', async () => {
            const h = build({ buildBootBundle: jest.fn(() => '') });
            h.resumeStore.save('conversation', 'sess-old');

            await openWith(h, 'sess-old');

            expect(handshakeOf(h.instances[0])).toBe('[BOOT] Session resumed at 1970-01-01T00:00:00.000Z. No boot context to report. Host handshake — nothing to do, no reply expected.');
        });

        it('a resumed open with no boot bundle says "Session resumed", and the fresh fallback after a failed resume says "Session opened"', async () => {
            const h = build();
            h.resumeStore.save('conversation', 'sess-old');

            const openPromise = h.conductor.open();
            flushMicrotasks();
            expect(JSON.stringify(h.instances[0].consumedPrompts[0].message)).toContain('[BOOT] Session resumed at 1970-01-01T00:00:00.000Z.');
            h.instances[0].fail(new Error('resume rejected by CLI'));
            flushMicrotasks();

            expect(JSON.stringify(h.instances[1].consumedPrompts[0].message)).toContain('[BOOT] Session opened at 1970-01-01T00:00:00.000Z.');
            h.instances[1].emit(frames.init('sess-new'));
            await expect(openPromise).resolves.toEqual({ sessionId: 'sess-new', resumed: false, lostTasks: [] });
        });

        it('the handshake acknowledgement arriving after a submitted turn\'s prompt was read never settles that turn (real SDK 0.3.280 ordering on a submit right after open)', async () => {
            // Observed on the real CLI: when the host submits in the same tick as init, the CLI
            // reads that user message BEFORE it writes the handshake's bare result. That bare
            // result used to settle the new turn with "" and orphan its real reply.
            const h = build({ buildBootBundle: jest.fn(() => 'welcome back') });
            await openWith(h);

            const submitted = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            const [handshake, turn] = h.instances[0].consumedPrompts;
            expect(turn.shouldQuery).toBe(true);

            h.instances[0].emitAck(handshake);
            flushMicrotasks();
            expect(h.conductor.status().turn?.kind).toBe('discord');
            expect(h.ledgerStore.get().turn?.kind).toBe('discord');
            expect(h.journal.byKind('turn_completed')).toEqual([]);

            h.instances[0].emit(frames.assistantText('the real reply'));
            h.instances[0].emit(frames.resultSuccess({ result: 'the real reply', ...frames.echoOf(turn) }));

            await expect(submitted).resolves.toMatchObject({ response: 'the real reply', status: 'completed' });
            expect(h.journal.byKind('turn_completed')).toEqual([expect.objectContaining({ responseText: 'the real reply' })]);
        });

        it('the handshake result arriving before the first submitted turn leaves that turn to be settled by its own result', async () => {
            const h = build({ buildBootBundle: jest.fn(() => 'welcome back') });
            const openPromise = h.conductor.open();
            flushMicrotasks();
            h.instances[0].emit(frames.init('sess-1'));
            h.instances[0].emit(frames.bareResult());
            await openPromise;
            flushMicrotasks();

            const submitted = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.assistantText('the real reply'));
            h.instances[0].emit(frames.resultSuccess({ result: 'the real reply' }));

            await expect(submitted).resolves.toMatchObject({ response: 'the real reply', status: 'completed' });
        });

        it('a mid-life reopen pushes a reopen handshake so the replacement session emits init', async () => {
            const h = build();
            await openWith(h, 'sess-1');

            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();

            expect(h.instances).toHaveLength(2);
            const [handshake] = h.instances[1].consumedPrompts;
            expect(handshake.shouldQuery).toBe(false);
            expect(JSON.stringify(handshake.message)).toContain('[BOOT] Session reopened');
        });

        it('rejects with the string itself as the message when the query fails with a plain non-empty string before opening', async () => {
            const h = build();

            const openPromise = h.conductor.open();
            flushMicrotasks();
            h.instances[0].fail('boom');

            await expect(openPromise).rejects.toThrow(new Error('boom'));
        });

        it('rejects with the fallback message, not an empty one, when the query fails with an empty string before opening', async () => {
            const h = build();

            const openPromise = h.conductor.open();
            flushMicrotasks();
            h.instances[0].fail('');

            await expect(openPromise).rejects.toThrow(new SessionError('Session closed before it opened'));
        });

        it('rejects with the fallback message when the query fails with a non-Error, non-string value before opening', async () => {
            const h = build();

            const openPromise = h.conductor.open();
            flushMicrotasks();
            h.instances[0].fail({ code: 'ESOMETHING' });

            await expect(openPromise).rejects.toThrow(new SessionError('Session closed before it opened'));
        });

        it('rejects a submit() after the resume and the fresh fallback have both failed', async () => {
            const h = build();
            h.resumeStore.save('conversation', 'sess-old');
            const openPromise = h.conductor.open();
            flushMicrotasks();
            h.instances[0].fail(new Error('resume failed'));
            flushMicrotasks();
            h.instances[1].fail(new Error('fresh fallback failed'));
            await expect(openPromise).rejects.toThrow('fresh fallback failed');

            await expect(h.conductor.submit(discordEnvelope(), { priority: 'urgent' })).rejects.toThrow(new SessionError('Conductor is not open'));
        });

        it('polls no usage when the frame that ends a turn has already replaced the session', async () => {
            const h = build();
            await openWith(h);
            const unsubscribe = h.ledgerStore.subscribe(() => {
                unsubscribe();
                h.conductor.requestReopen('an identity change');
            });

            h.instances[0].emit(frames.resultSuccess({ total_cost_usd: 1 }));
            flushMicrotasks();

            expect(h.instances).toHaveLength(2);
            expect(h.logger.warn).toHaveBeenCalledWith(
                { error: new SessionError('Conductor has no active session') },
                'Compaction guard: getContextUsage rejected'
            );
        });

        it('the compaction guard\'s usage poll asks the live session for the summary detail level', async () => {
            const h = build();
            await openWith(h);
            const usage = jest.fn((_opts?: { detail?: 'summary' | 'full' }) => Promise.resolve(frames.contextUsage({ percentage: 7 })));
            h.instances[0].getContextUsage = usage;
            const result = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.instances[0].emit(frames.resultSuccess());
            await result;
            flushMicrotasks();

            expect(usage.mock.calls).toEqual([[{ detail: 'summary' }]]);
        });

        it('SessionConfig defaults match the design constants', () => {
            expect(DEFAULT_CONFIG.compactThresholdPercent).toBe(60);
            expect(DEFAULT_CONFIG.humanWaitTargetMs).toBe(10_000);
            expect(DEFAULT_CONFIG.humanWaitCeilingMs).toBe(30_000);
            expect(DEFAULT_CONFIG.shutdownTurnWaitMs).toBe(60_000);
            expect(DEFAULT_CONFIG.shutdownDeadlineMs).toBe(120_000);
        });
    });

    describe('shouldQuery:false acknowledgements (SDK 0.3.280 answers every no-query message with its own bare result)', () => {
        it('a quiet acknowledgement alone is not consumption: a later successful turn consumes acknowledged notes', async () => {
            const h = build();
            await openWith(h);
            const consumed: string[] = [];
            for(const text of ['a', 'b', 'c', 'd', 'e']) {
                h.conductor.appendWithoutTurn(notificationEnvelope({ text }), () => consumed.push(text));
            }
            flushMicrotasks();
            const [boot, a, b, c, d, e] = h.instances[0].consumedPrompts;
            h.instances[0].emitAck(boot);
            h.instances[0].emit(frames.resultInterrupted(frames.echoOf(b)));
            h.instances[0].emit(frames.resultInterrupted({ ...frames.echoOf(d), is_error: false }));
            h.instances[0].emit(frames.resultSuccess({ ...frames.echoOf(e), is_error: true }));
            flushMicrotasks();
            expect(consumed).toEqual([]);
            h.instances[0].emit(frames.bareResult({ user_message_uuids: [a.uuid!, c.uuid!] }));
            flushMicrotasks();
            expect(consumed).toEqual([]);
            const turn = h.conductor.submit(catchupEnvelope(), { priority: 'normal' });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            await turn;
            expect(consumed).toEqual(['a', 'c']);
        });

        it('a successful query cannot consume an unacknowledged append', async () => {
            const h = build();
            await openWith(h);
            const consumed: string[] = [];
            h.conductor.appendWithoutTurn(notificationEnvelope(), () => consumed.push('quiet'));
            const turn = h.conductor.submit(catchupEnvelope(), { priority: 'normal' });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            await turn;
            expect(consumed).toEqual([]);
        });

        it.each([false, true])('ignores a late acknowledgement (is_error=%s) from a discarded handle during a requested resume', async (isError) => {
            const h = build();
            await openWith(h, 'sess-1');
            const consumed: string[] = [];
            h.conductor.appendWithoutTurn(notificationEnvelope({ text: 'still unread' }), () => consumed.push('quiet'));
            flushMicrotasks();
            const original = turnPrompts(h.instances[0])[0];
            h.conductor.requestReopen('an identity change');
            flushMicrotasks();
            expect(h.instances[0].closeCalls).toBe(1);
            h.instances[0].emitAck(original, { is_error: isError });
            flushMicrotasks();
            const replacement = h.instances[1];
            replacement.emit(frames.init('sess-1'));
            flushMicrotasks();
            const prompts = turnPrompts(replacement);
            expect(prompts).toHaveLength(1);
            expect(prompts[0].message).toEqual(original.message);
            expect(prompts[0].uuid).not.toBe(original.uuid);
            const first = h.conductor.submit(catchupEnvelope(), { priority: 'normal' });
            flushMicrotasks();
            replacement.emit(frames.resultSuccess());
            await first;
            expect(consumed).toEqual([]);
            replacement.emitAck(prompts[0]);
            flushMicrotasks();
            expect(consumed).toEqual([]);
            const second = h.conductor.submit(catchupEnvelope(), { priority: 'normal' });
            flushMicrotasks();
            replacement.emit(frames.resultSuccess());
            await second;
            expect(consumed).toEqual(['quiet']);
        });

        it('leaves a rejected quiet append pending for startup instead of replaying it on a warm resume', async () => {
            const h = build();
            await openWith(h);
            const consumed = jest.fn();
            h.conductor.appendWithoutTurn(notificationEnvelope({ text: 'rejected notice' }), consumed);
            h.conductor.appendWithoutTurn(notificationEnvelope({ text: 'unacknowledged notice' }), consumed);
            flushMicrotasks();
            const [rejected, unacknowledged] = turnPrompts(h.instances[0]);
            h.instances[0].emitAck(rejected, { is_error: true });
            flushMicrotasks();
            expect(consumed).not.toHaveBeenCalled();

            h.conductor.requestReopen('an identity change');
            flushMicrotasks();
            const replacement = h.instances[1];
            replacement.emit(frames.init('sess-1'));
            flushMicrotasks();
            expect(turnPrompts(replacement).map(prompt => prompt.message)).toEqual([unacknowledged.message]);
            expect(consumed).not.toHaveBeenCalled();
        });

        it('a requested resume keeps acknowledged notices but pushes unacknowledged ones again', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            const consumed: string[] = [];
            for(const text of ['already appended', 'still waiting']) {
                h.conductor.appendWithoutTurn(notificationEnvelope({ text }), () => consumed.push(text));
            }
            flushMicrotasks();
            h.instances[0].emitAck(h.instances[0].consumedPrompts[1]);
            flushMicrotasks();
            h.conductor.requestReopen('an identity change');
            flushMicrotasks();
            const replacement = h.instances[1];
            replacement.emit(frames.init('sess-1'));
            flushMicrotasks();
            expect(replacement.consumedPrompts).toHaveLength(2);
            const replay = replacement.consumedPrompts[1];
            expect(JSON.stringify(replay.message)).toContain('still waiting');
            expect(replay.uuid).not.toBe(h.instances[0].consumedPrompts[2].uuid);
            expect(consumed).toEqual([]);
            const first = h.conductor.submit(catchupEnvelope(), { priority: 'normal' });
            flushMicrotasks();
            replacement.emit(frames.resultSuccess());
            await first;
            expect(consumed).toEqual(['already appended']);
            replacement.emitAck(replay);
            flushMicrotasks();
            const second = h.conductor.submit(catchupEnvelope(), { priority: 'normal' });
            flushMicrotasks();
            replacement.emit(frames.resultSuccess());
            await second;
            expect(consumed).toEqual(['already appended', 'still waiting']);
        });

        it.each(['fresh fallback', 'crash resume', 'changed session id'])('a %s must append an acknowledged notice again and wait for its new acknowledgement', async (scenario) => {
            const h = build();
            await openWith(h, 'sess-1');
            const consumed: string[] = [];
            h.conductor.appendWithoutTurn(notificationEnvelope({ text: 'remember this' }), () => consumed.push('quiet'));
            flushMicrotasks();
            const original = h.instances[0].consumedPrompts[1];
            h.instances[0].emitAck(original);
            flushMicrotasks();
            if(scenario === 'crash resume') {
                h.instances[0].fail(new Error('worker crashed'));
            } else {
                h.conductor.requestReopen('an identity change');
            }
            flushMicrotasks();
            if(scenario === 'fresh fallback') {
                h.instances[1].fail(new Error('resume failed'));
                flushMicrotasks();
            }
            const replacement = h.instances.at(-1)!;
            replacement.emit(frames.init(scenario === 'crash resume' ? 'sess-1' : 'sess-2'));
            flushMicrotasks();
            const first = h.conductor.submit(catchupEnvelope(), { priority: 'normal' });
            flushMicrotasks();
            replacement.emit(frames.resultSuccess());
            await first;
            expect(consumed).toEqual([]);
            const replay = replacement.consumedPrompts[1];
            expect(replay.message).toEqual(original.message);
            expect(replay.uuid).not.toBe(original.uuid);
            replacement.emitAck(replay);
            flushMicrotasks();
            const second = h.conductor.submit(catchupEnvelope(), { priority: 'normal' });
            flushMicrotasks();
            replacement.emit(frames.resultSuccess());
            await second;
            expect(consumed).toEqual(['quiet']);
        });

        it('a quiet append acknowledged during an earlier turn is not consumed by that turn', async () => {
            const h = build();
            await openWith(h);
            const consumed: string[] = [];
            const earlier = h.conductor.submit(catchupEnvelope(), { priority: 'normal' });
            flushMicrotasks();
            h.conductor.appendWithoutTurn(notificationEnvelope(), () => consumed.push('quiet'));
            flushMicrotasks();
            const [, turn, append] = h.instances[0].consumedPrompts;
            h.instances[0].emitAck(append);
            h.instances[0].emit(frames.resultSuccess(frames.echoOf(turn)));
            await earlier;
            expect(consumed).toEqual([]);
            const later = h.conductor.submit(catchupEnvelope(), { priority: 'normal' });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            await later;
            expect(consumed).toEqual(['quiet']);
            const after = h.conductor.submit(catchupEnvelope(), { priority: 'normal' });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            await after;
            expect(consumed).toEqual(['quiet']);
        });

        it('an interrupted query with a late success does not consume a folded quiet notice', async () => {
            const h = build();
            await openWith(h);
            const consumed: string[] = [];
            h.conductor.appendWithoutTurn(notificationEnvelope(), () => consumed.push('quiet'));
            const requestingChannelId = createChannelId('chan-1');
            const submitted = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId });
            flushMicrotasks();
            const interrupt = h.conductor.interruptCurrent({ requestingChannelId });
            flushMicrotasks();
            h.instances[0].resolveInterrupt();
            await interrupt;
            const [, quiet, turn] = h.instances[0].consumedPrompts;
            h.instances[0].emit(frames.resultSuccess({ user_message_uuids: [quiet.uuid!, turn.uuid!] }));
            await expect(submitted).resolves.toMatchObject({ status: 'interrupted' });
            expect(consumed).toEqual([]);
        });

        it('consumes a quiet notice folded into a successful query result', async () => {
            const h = build();
            await openWith(h);
            const consumed: string[] = [];
            h.conductor.appendWithoutTurn(notificationEnvelope(), () => consumed.push('quiet'));
            const submitted = h.conductor.submit(catchupEnvelope(), { priority: 'normal' });
            flushMicrotasks();
            const [, quiet, turn] = h.instances[0].consumedPrompts;
            h.instances[0].emit(frames.resultSuccess({ user_message_uuids: [quiet.uuid!, turn.uuid!] }));
            await expect(submitted).resolves.toMatchObject({ status: 'completed' });
            expect(consumed).toEqual(['quiet']);
        });

        it('an append made just before a submit, acknowledged after the turn prompt was read, does not settle the turn', async () => {
            const h = build();
            await openWith(h);

            expect(h.conductor.appendWithoutTurn(notificationEnvelope({ text: 'quiet note' }))).toBe(true);
            const submitted = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            const [handshake, append, turn] = h.instances[0].consumedPrompts;
            expect([handshake.shouldQuery, append.shouldQuery, turn.shouldQuery]).toEqual([false, false, true]);

            h.instances[0].emitAck(handshake);
            h.instances[0].emitAck(append);
            flushMicrotasks();
            expect(h.conductor.status().turn?.kind).toBe('discord');
            expect(h.journal.byKind('turn_completed')).toEqual([]);

            h.instances[0].emit(frames.resultSuccess({ result: 'answer', ...frames.echoOf(turn) }));
            await expect(submitted).resolves.toMatchObject({ response: 'answer', status: 'completed' });
        });

        it('an append made mid-turn, acknowledged after the next queued turn has begun, settles neither turn early and leaves the ledger turn open', async () => {
            const h = build();
            await openWith(h);
            const first = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            const second = h.conductor.submit(catchupEnvelope({ text: 'second turn' }), { priority: 'normal' });
            flushMicrotasks();
            expect(h.conductor.appendWithoutTurn(notificationEnvelope({ text: 'mid-turn note' }))).toBe(true);
            flushMicrotasks();
            const [, firstTurn, append] = h.instances[0].consumedPrompts;

            h.instances[0].emit(frames.resultSuccess({ result: 'first answer', total_cost_usd: 0.05, ...frames.echoOf(firstTurn) }));
            await expect(first).resolves.toMatchObject({ response: 'first answer' });
            flushMicrotasks();
            expect(h.conductor.status().turn?.kind).toBe('catchup');
            const secondTurn = h.instances[0].consumedPrompts[3];
            expect(JSON.stringify(secondTurn.message)).toContain('second turn');

            h.instances[0].emitAck(append, { total_cost_usd: 0.05 });
            flushMicrotasks();
            expect(h.conductor.status().turn?.kind).toBe('catchup');
            expect(h.ledgerStore.get().turn?.kind).toBe('catchup');
            expect(h.ledgerStore.get().cost).toEqual({ cumulativeUsd: 0.05 });
            expect(h.journal.byKind('turn_completed')).toHaveLength(1);

            h.instances[0].emit(frames.resultSuccess({ result: 'second answer', total_cost_usd: 0.08, ...frames.echoOf(secondTurn) }));
            await expect(second).resolves.toMatchObject({ response: 'second answer' });
        });

        it('a requested reopen that plays a held envelope ignores the replacement handshake\'s and the buffered append\'s acknowledgements', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            const held = h.conductor.submit(catchupEnvelope({ text: 'held behind the reopen' }), { priority: 'normal' });
            flushMicrotasks();
            h.conductor.requestReopen('an identity change');
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
            expect(h.instances).toHaveLength(2);
            let consumed = false;
            expect(h.conductor.appendWithoutTurn(notificationEnvelope({ text: 'buffered during reopen' }), () => {
                consumed = true;
            })).toBe(true);

            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            const [handshake, append, heldTurn] = h.instances[1].consumedPrompts;
            expect([handshake.shouldQuery, append.shouldQuery, heldTurn.shouldQuery]).toEqual([false, false, true]);
            expect(JSON.stringify(heldTurn.message)).toContain('held behind the reopen');

            h.instances[1].emitAck(handshake);
            h.instances[1].emitAck(append);
            flushMicrotasks();
            expect(consumed).toBe(false);
            expect(h.conductor.status().turn?.kind).toBe('catchup');
            expect(h.journal.byKind('turn_completed')).toHaveLength(1);

            h.instances[1].emit(frames.resultSuccess({ result: 'held answer', ...frames.echoOf(heldTurn) }));
            await expect(held).resolves.toMatchObject({ response: 'held answer' });
            expect(consumed).toBe(true);
        });

        it('a crash reopen replays an unread append but not the crashed turn\'s own unread prompt, which the re-queued turn pushes exactly once', async () => {
            const h = build({}, { drainPrompts: index => index > 0 });
            await openWith(h, 'sess-1');
            const crashed = h.conductor.submit(discordEnvelope({ text: 'the crashed turn' }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            const consumed: string[] = [];
            h.conductor.appendWithoutTurn(notificationEnvelope({ text: 'earlier ordinary append' }));
            expect(h.conductor.appendWithoutTurn(notificationEnvelope({ text: 'unread append' }), () => consumed.push('carried'))).toBe(true);

            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();

            // Instance 0 read its own handshake, so instance 1 gets its handshake, the two appends
            // that instance 0 left unread, and the turn that runs again.
            const prompts = h.instances[1].consumedPrompts;
            const texts = prompts.map(prompt => JSON.stringify(prompt.message));
            expect(texts).toHaveLength(4);
            expect(texts.filter(text => text.includes('the crashed turn'))).toHaveLength(1);
            expect(texts.filter(text => text.includes('unread append'))).toHaveLength(1);
            expect(texts[1]).toContain('earlier ordinary append');
            expect(texts[2]).toContain('unread append');
            const carried = prompts[2];
            h.instances[1].emitAck(carried);
            flushMicrotasks();
            expect(consumed).toEqual([]);
            const rerun = prompts.at(-1);
            expect(rerun?.shouldQuery).toBe(true);
            expect(JSON.stringify(rerun?.message)).toContain('the crashed turn');
            expect(new Set(prompts.map(prompt => prompt.uuid)).size).toBe(prompts.length);

            h.instances[1].emit(frames.resultSuccess({ result: 'rerun', ...frames.echoOf(prompts[prompts.length - 1]) }));
            await expect(crashed).resolves.toMatchObject({ response: 'rerun' });
            expect(consumed).toEqual(['carried']);
        });

        it('a stray acknowledgement during /compact neither settles the compact turn nor releases the guard', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 60 }));
            const first = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            const consumed: string[] = [];
            h.conductor.appendWithoutTurn(notificationEnvelope(), () => consumed.push('quiet'));
            flushMicrotasks();
            const [, firstTurn, append] = h.instances[0].consumedPrompts;
            h.instances[0].emit(frames.resultSuccess({ ...frames.echoOf(firstTurn) }));
            await first;
            flushMicrotasks();
            expect(h.ledgerStore.get().turn?.kind).toBe('compact');
            const compactTurn = h.instances[0].consumedPrompts[3];

            h.instances[0].emitAck(append);
            flushMicrotasks();
            expect(h.ledgerStore.get().turn?.kind).toBe('compact');
            expect(h.ledgerStore.get().compaction).toBe('compacting');
            expect(h.journal.byKind('compaction_failed')).toEqual([]);

            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 10 }));
            h.instances[0].emit(frames.compactBoundary());
            flushMicrotasks();
            h.instances[0].emit(frames.bareResult({ duration_ms: 13_000, ...frames.echoOf(compactTurn) }));
            flushMicrotasks();
            expect(h.journal.byKind('compaction_completed')).toHaveLength(1);
            expect(consumed).toEqual([]);
            expect(h.conductor.status().turn).toBeNull();
        });

        it('an acknowledgement arriving during an adopted wake turn does not settle it; the wake\'s own un-echoed result still does', async () => {
            const onWakeTurnSettled = jest.fn();
            const h = build({ onWakeTurnSettled });
            await openWith(h);
            const consumed = jest.fn();
            h.conductor.appendWithoutTurn(notificationEnvelope(), consumed);
            flushMicrotasks();
            const append = h.instances[0].consumedPrompts[1];
            h.conductor.adoptWakeTurn({ taskId: 'task-1', toolUseId: 'tool-1', summary: 'background work finished' });
            h.instances[0].emit(frames.assistantText('working on the wake'));
            flushMicrotasks();
            expect(h.conductor.status().turn?.kind).toBe('task');

            h.instances[0].emitAck(append);
            flushMicrotasks();
            expect(h.conductor.status().turn?.kind).toBe('task');

            h.instances[0].emit(frames.resultSuccess({ result: 'wake done' }));
            flushMicrotasks();
            expect(h.conductor.status().turn).toBeNull();
            expect(h.journal.byKind('turn_completed')).toEqual([expect.objectContaining({ kind: 'task', responseText: 'wake done' })]);
            expect(onWakeTurnSettled).toHaveBeenCalledTimes(1);
            expect(consumed).not.toHaveBeenCalled();
        });

        it('ignores, with a warning, a result that answers a different message than the current turn; the turn\'s own result settles it', async () => {
            const h = build();
            await openWith(h);
            const envelope = discordEnvelope();
            const submitted = h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            const turn = h.instances[0].consumedPrompts[1];

            h.instances[0].emit(frames.resultSuccess({ result: 'not yours', user_message_uuid: 'someone-else', user_message_uuids: ['someone-else'] }));
            flushMicrotasks();
            expect(h.conductor.status().turn?.kind).toBe('discord');
            expect(h.ledgerStore.get().turn?.kind).toBe('discord');
            expect(h.logger.warn).toHaveBeenCalledWith(
                { echoed: ['someone-else'], turnId: envelope.id },
                'Ignoring a result frame that answers a different message than the current turn'
            );

            h.instances[0].emit(frames.resultSuccess({ result: 'yours', user_message_uuid: turn.uuid, user_message_uuids: ['earlier-batched', String(turn.uuid)] }));
            await expect(submitted).resolves.toMatchObject({ response: 'yours' });
        });

        it('a result arriving while no turn is current still reaches the ledger', async () => {
            const h = build();
            await openWith(h);

            h.instances[0].emit(frames.resultSuccess({ total_cost_usd: 0.25, user_message_uuid: 'unclaimed', user_message_uuids: ['unclaimed'] }));
            flushMicrotasks();

            expect(h.ledgerStore.get().cost.cumulativeUsd).toBeCloseTo(0.25, 10);
            expect(h.logger.warn).not.toHaveBeenCalledWith(expect.anything(), 'Ignoring a result frame that answers a different message than the current turn');
        });

        it('an adopted wake turn is settled by a result naming a host message (the CLI may fold one into a turn it started)', async () => {
            const h = build();
            await openWith(h);
            h.conductor.adoptWakeTurn({ taskId: 'task-1', toolUseId: 'tool-1', summary: 'background work finished' });
            h.instances[0].emit(frames.assistantText('working on the wake'));
            flushMicrotasks();
            expect(h.conductor.status().turn?.kind).toBe('task');

            h.instances[0].emit(frames.resultSuccess({ result: 'wake done', user_message_uuid: 'folded-host-message', user_message_uuids: ['folded-host-message'] }));
            flushMicrotasks();

            expect(h.conductor.status().turn).toBeNull();
        });

        it('a result that echoes nothing still settles a host-pushed turn (older producers, delivery-failure results)', async () => {
            const h = build();
            await openWith(h);
            const submitted = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.instances[0].emit(frames.resultSuccess({ result: 'legacy' }));

            await expect(submitted).resolves.toMatchObject({ response: 'legacy' });
            expect(h.logger.warn).not.toHaveBeenCalledWith(expect.anything(), 'Ignoring a result frame that answers a different message than the current turn');
        });

        it('a retry pushes the envelope again under a fresh wire uuid, since the CLI drops a uuid it has already seen', async () => {
            const h = build();
            await openWith(h);
            const submitted = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            const [firstAttempt] = turnPrompts(h.instances[0]);
            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'overloaded', api_error_status: 529, ...frames.echoOf(firstAttempt) }));
            flushMicrotasks();
            h.clock.advance(FAST_RETRY_POLICY.baseDelayMs);
            flushMicrotasks();

            const [, secondAttempt] = turnPrompts(h.instances[0]);
            expect(secondAttempt.message).toEqual(firstAttempt.message);
            expect(secondAttempt.uuid).toBeDefined();
            expect(secondAttempt.uuid).not.toBe(firstAttempt.uuid);

            h.instances[0].emit(frames.resultSuccess({ result: 'second try', ...frames.echoOf(secondAttempt) }));
            await expect(submitted).resolves.toMatchObject({ response: 'second try' });
        });

        it('an undeclared command_lifecycle frame (emitted for every uuid-stamped message) changes nothing', async () => {
            const h = build();
            await openWith(h);
            const lifecycle = { type: 'command_lifecycle', command_uuid: 'cmd-1', state: 'queued', uuid: 'frame-1', session_id: 'sess-1' } as unknown as SDKMessage;
            const idleLedger = h.ledgerStore.get();

            h.instances[0].emit(lifecycle);
            flushMicrotasks();
            expect(h.conductor.status().turn).toBeNull();
            expect(h.ledgerStore.get()).toBe(idleLedger);

            const submitted = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(lifecycle);
            flushMicrotasks();
            expect(h.conductor.status().turn?.kind).toBe('discord');
            h.instances[0].emit(frames.resultSuccess({ result: 'done' }));
            await expect(submitted).resolves.toMatchObject({ response: 'done' });
        });

        describe('a failed resume\'s pre-init error result', () => {
            function failedResumeResult(): SDKMessage {
                return frames.resultInterrupted({
                    subtype: 'error_during_execution', is_error: true, num_turns: 0, total_cost_usd: 0, errors: ['No conversation found with session ID: sess-old'],
                });
            }

            it('is not treated as a turn result: no ledger dispatch, no compaction poll, and the fresh fallback still opens', async () => {
                const h = build();
                h.resumeStore.save('conversation', 'sess-old');
                h.ledgerStore.dispatch({ type: 'cost_baseline', cumulativeUsd: 0.4, at: new Date(0) });
                const dispatch = jest.spyOn(h.ledgerStore, 'dispatch');

                const openPromise = h.conductor.open();
                flushMicrotasks();
                h.instances[0].emit(failedResumeResult());
                flushMicrotasks();

                expect(dispatch).not.toHaveBeenCalled();
                expect(h.ledgerStore.get().cost.cumulativeUsd).toBeCloseTo(0.4, 10);
                expect(h.logger.warn).toHaveBeenCalledWith(
                    { subtype: 'error_during_execution' },
                    'Session emitted a result before system/init; not a turn result'
                );
                expect(h.logger.warn).not.toHaveBeenCalledWith(expect.anything(), 'Compaction guard: getContextUsage rejected');

                h.instances[0].fail(new Error('Claude Code returned an error result: No conversation found with session ID: sess-old'));
                flushMicrotasks();
                h.instances[1].emit(frames.init('sess-new'));
                await expect(openPromise).resolves.toEqual({ sessionId: 'sess-new', resumed: false, lostTasks: [] });
            });

            it('a pre-init success result is dropped too', async () => {
                const h = build();
                const openPromise = h.conductor.open();
                flushMicrotasks();

                h.instances[0].emit(frames.resultSuccess({ result: 'impossible' }));
                flushMicrotasks();
                expect(h.logger.warn).toHaveBeenCalledWith(
                    { subtype: 'success' },
                    'Session emitted a result before system/init; not a turn result'
                );

                h.instances[0].emit(frames.init('sess-1'));
                await expect(openPromise).resolves.toEqual({ sessionId: 'sess-1', resumed: false, lostTasks: [] });
            });
        });

        describe('the acknowledgement\'s running cost total', () => {
            it('restores a resumed session\'s cost baseline before its first turn', async () => {
                const h = build();
                h.resumeStore.save('conversation', 'sess-old');
                await openWith(h, 'sess-old');
                expect(h.ledgerStore.get().cost.cumulativeUsd).toBe(0);

                h.instances[0].emitAck(h.instances[0].consumedPrompts[0], { total_cost_usd: 0.030103 });
                flushMicrotasks();
                expect(h.ledgerStore.get().cost).toEqual({ cumulativeUsd: 0.030103 });

                const submitted = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
                flushMicrotasks();
                h.instances[0].emit(frames.resultSuccess({ total_cost_usd: 0.0320696, ...frames.echoOf(h.instances[0].consumedPrompts[1]) }));
                await submitted;
                expect(h.ledgerStore.get().cost).toEqual({ cumulativeUsd: 0.0320696 });
            });

            it('restores the baseline even when the acknowledgement lands after a turn has begun', async () => {
                const h = build();
                h.resumeStore.save('conversation', 'sess-old');
                await openWith(h, 'sess-old');
                const submitted = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
                flushMicrotasks();
                const [handshake, turn] = h.instances[0].consumedPrompts;

                h.instances[0].emitAck(handshake, { total_cost_usd: 0.030103 });
                flushMicrotasks();
                expect(h.ledgerStore.get().turn?.kind).toBe('discord');
                expect(h.ledgerStore.get().cost).toEqual({ cumulativeUsd: 0.030103 });
                h.instances[0].emit(frames.resultSuccess({ total_cost_usd: 0.0320696, ...frames.echoOf(turn) }));
                await submitted;

                expect(h.ledgerStore.get().cost).toEqual({ cumulativeUsd: 0.0320696 });
            });

            it('an acknowledgement in the same read as system/init is applied after session_opened, not wiped by its reset', async () => {
                const h = build({ queryFn: initThenAckQueryFn('sess-old', 0.030103) });
                h.resumeStore.save('conversation', 'sess-old');
                const events: string[] = [];
                h.ledgerStore.subscribe((_ledger, event) => {
                    events.push(event.type);
                });

                await h.conductor.open();
                flushMicrotasks();

                expect(events.filter(type => type === 'session_opened' || type === 'cost_baseline')).toEqual(['session_opened', 'cost_baseline']);
                expect(h.ledgerStore.get().cost.cumulativeUsd).toBeCloseTo(0.030103, 10);
            });

            it('an acknowledgement from a discarded handle is ignored', async () => {
                const h = build();
                await openWith(h, 'sess-1');
                const oldHandshake = h.instances[0].consumedPrompts[0];
                h.conductor.requestReopen('an identity change');
                flushMicrotasks();
                h.instances[1].emit(frames.init('sess-1'));
                flushMicrotasks();
                h.instances[1].emitAck(h.instances[1].consumedPrompts[0], { total_cost_usd: 0.2 });
                flushMicrotasks();
                expect(h.ledgerStore.get().cost.cumulativeUsd).toBeCloseTo(0.2, 10);

                h.instances[0].emitAck(oldHandshake, { total_cost_usd: 9 });
                flushMicrotasks();
                expect(h.ledgerStore.get().cost.cumulativeUsd).toBeCloseTo(0.2, 10);

                // Not held for a later open either: the next replacement starts from its own reset.
                h.conductor.requestReopen('another identity change');
                flushMicrotasks();
                h.instances[2].emit(frames.init('sess-1'));
                flushMicrotasks();

                expect(h.ledgerStore.get().cost.cumulativeUsd).toBe(0);
            });

            it('only the handshake\'s acknowledgement restores a baseline: a later append\'s is a live cost update the daily ceiling books', async () => {
                const h = build();
                const ceiling = createCostCeiling({ clock: h.clock, timezone: 'UTC', ceilingUsd: 1 });
                h.ledgerStore.subscribe((ledger, event) => {
                    ceiling.record(h.ledgerStore, ledger, event);
                });
                const costEvents: string[] = [];
                h.ledgerStore.subscribe((_ledger, event) => {
                    costEvents.push(event.type);
                });
                h.resumeStore.save('conversation', 'sess-old');
                await openWith(h, 'sess-old');
                h.instances[0].emitAck(h.instances[0].consumedPrompts[0], { total_cost_usd: 0.1 });
                flushMicrotasks();

                const first = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
                flushMicrotasks();
                h.instances[0].emit(frames.resultSuccess({ total_cost_usd: 0.5, ...frames.echoOf(h.instances[0].consumedPrompts[1]) }));
                await first;
                expect(h.conductor.appendWithoutTurn(notificationEnvelope({ text: 'quiet note' }))).toBe(true);
                flushMicrotasks();
                // Background subagent spend lands in the running total between turns.
                h.instances[0].emitAck(h.instances[0].consumedPrompts[2], { total_cost_usd: 1.3 });
                flushMicrotasks();
                expect(h.ledgerStore.get().cost).toEqual({ cumulativeUsd: 1.3 });

                const second = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
                flushMicrotasks();
                h.instances[0].emit(frames.resultSuccess({ total_cost_usd: 1.4, ...frames.echoOf(h.instances[0].consumedPrompts[3]) }));
                await second;

                expect(costEvents.filter(type => type === 'cost_baseline' || type === 'cost_update')).toEqual(['cost_baseline', 'cost_update']);
                expect(ceiling.snapshot().totalUsd).toBeCloseTo(1.3, 10);
                expect(ceiling.isPaused()).toBe(true);
            });

            it('an early acknowledgement is applied once: a later reopen does not re-apply it over the replacement\'s reset', async () => {
                const fake = fakeQueryFn();
                const h = build({ queryFn: initThenAckQueryFn('sess-old', 0.030103, fake.queryFn) });
                h.resumeStore.save('conversation', 'sess-old');
                await h.conductor.open();
                flushMicrotasks();
                expect(h.ledgerStore.get().cost.cumulativeUsd).toBeCloseTo(0.030103, 10);

                h.conductor.requestReopen('an identity change');
                flushMicrotasks();
                fake.instances[0].emit(frames.init('sess-old'));
                flushMicrotasks();

                expect(h.ledgerStore.get().cost.cumulativeUsd).toBe(0);
            });

            describe('the day total after a session is resumed (#263)', () => {
                /** A harness whose ledger feeds the real cost ceiling, as in the application, and the day total. */
                function withDayTotal(stored?: string): { h: Harness, dayTotal: () => number } {
                    const h = build();
                    if(stored !== undefined) {
                        h.resumeStore.save('conversation', stored);
                    }
                    const ceiling = createCostCeiling({ clock: h.clock, timezone: 'UTC', ceilingUsd: 100 });
                    h.ledgerStore.subscribe((ledger, event) => {
                        ceiling.record(h.ledgerStore, ledger, event);
                    });
                    return { h, dayTotal: () => ceiling.snapshot().totalUsd };
                }

                /** One whole turn of a person in the session `instance`. */
                async function humanTurn(h: Harness, instance: FakeQuery, totalCostUsd: number): Promise<void> {
                    const reply = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
                    flushMicrotasks();
                    instance.emit(frames.resultSuccess({ ...frames.echoOf(turnPrompts(instance).at(-1)!), total_cost_usd: totalCostUsd }));
                    await reply;
                }

                function emitLostTask(h: Harness, instance: FakeQuery): void {
                    for(const frame of frames.resumeOverLostTask('sess-1', 'task-a', 0.5)) {
                        instance.emit(frame);
                    }
                    flushMicrotasks();
                    expect(h.ledgerStore.get().cost.cumulativeUsd).toBe(0.5);
                }

                it('a start: what the lost task\'s empty result says was spent is not booked again, and the next turn is booked', async () => {
                    const { h, dayTotal } = withDayTotal('sess-1');
                    const opening = h.conductor.open();
                    flushMicrotasks();
                    emitLostTask(h, h.instances[0]);
                    await opening;
                    expect(dayTotal()).toBe(0);
                    h.instances[0].emitAck(h.instances[0].consumedPrompts[0], { total_cost_usd: 0.5 });
                    flushMicrotasks();
                    expect(dayTotal()).toBe(0);

                    await humanTurn(h, h.instances[0], 0.75);
                    expect(dayTotal()).toBe(0.25);
                });

                it.each([
                    ['a crash', (h: Harness): void => { h.instances[0].fail(new Error('worker crashed')); }],
                    ['a requested reopen', (h: Harness): void => { h.conductor.requestReopen('an identity change'); }],
                ])('%s: the same inside one process', async (_name, takeAway) => {
                    const { h, dayTotal } = withDayTotal();
                    await openWith(h);
                    await humanTurn(h, h.instances[0], 0.5);
                    expect(dayTotal()).toBe(0.5);
                    takeAway(h);
                    flushMicrotasks();
                    emitLostTask(h, h.instances[1]);
                    expect(dayTotal()).toBe(0.5);

                    h.instances[1].emitAck(h.instances[1].consumedPrompts[0], { total_cost_usd: 0.5 });
                    await humanTurn(h, h.instances[1], 0.75);
                    expect(dayTotal()).toBe(0.75);
                });

                it('the acknowledgement of another quiet message, which comes first, books nothing', async () => {
                    const { h, dayTotal } = withDayTotal('sess-1');
                    await openWith(h);
                    h.conductor.appendWithoutTurn(notificationEnvelope());
                    flushMicrotasks();
                    h.instances[0].emitAck(turnPrompts(h.instances[0])[0], { total_cost_usd: 0.5 });
                    flushMicrotasks();

                    expect(dayTotal()).toBe(0);
                    expect(h.ledgerStore.get().cost.cumulativeUsd).toBe(0.5);
                });

                it('a turn\'s result that comes first sets the baseline, because it does not say what of its total is older', async () => {
                    const { h, dayTotal } = withDayTotal('sess-1');
                    await openWith(h);
                    await humanTurn(h, h.instances[0], 0.5);
                    expect(dayTotal()).toBe(0);

                    await humanTurn(h, h.instances[0], 0.75);
                    expect(dayTotal()).toBe(0.25);
                });

                it.each([
                    ['a start', undefined],
                    ['a crash', (h: Harness): void => { h.instances[0].fail(new Error('worker crashed')); }],
                    ['a requested reopen', (h: Harness): void => { h.conductor.requestReopen('an identity change'); }],
                ])('%s: a real turn that finishes before the handshake is acknowledged is booked, and only once', async (_name, takeAway) => {
                    const { h, dayTotal } = withDayTotal('sess-1');
                    await openWith(h);
                    if(takeAway !== undefined) {
                        takeAway(h);
                        flushMicrotasks();
                    }
                    const instance = h.instances.at(-1)!;
                    emitLostTask(h, instance);
                    await humanTurn(h, instance, 0.625);
                    expect(dayTotal()).toBe(0.125);
                    instance.emitAck(instance.consumedPrompts[0], { total_cost_usd: 0.625 });
                    flushMicrotasks();
                    expect(dayTotal()).toBe(0.125);

                    await humanTurn(h, instance, 0.75);
                    expect(dayTotal()).toBe(0.25);
                });

                it('a new session has no earlier cost: its first turn is booked, also before the acknowledgement', async () => {
                    const { h, dayTotal } = withDayTotal();
                    await openWith(h);
                    await humanTurn(h, h.instances[0], 0.5);
                    expect(dayTotal()).toBe(0.5);
                });

                it('a new session after a resume that failed has none either', async () => {
                    const { h, dayTotal } = withDayTotal('sess-1');
                    const opening = h.conductor.open();
                    flushMicrotasks();
                    h.instances[0].fail(new Error('no resume'));
                    flushMicrotasks();
                    h.instances[1].emit(frames.init('sess-2'));
                    await opening;
                    await humanTurn(h, h.instances[1], 0.5);
                    expect(dayTotal()).toBe(0.5);
                });

                it('a new session that takes the place of a resumed one that ended without a result has none either', async () => {
                    const { h, dayTotal } = withDayTotal('sess-1');
                    await openWith(h);
                    h.instances[0].fail(new Error('worker crashed'));
                    flushMicrotasks();
                    h.instances[1].fail(new Error('no resume'));
                    flushMicrotasks();
                    h.instances[2].emit(frames.init('sess-2'));
                    flushMicrotasks();
                    await humanTurn(h, h.instances[2], 0.5);
                    expect(dayTotal()).toBe(0.5);
                });
            });
        });
    });

    describe('submit()', () => {
        it('rejects when the conductor has not been opened yet', async () => {
            const h = build();

            await expect(h.conductor.submit(discordEnvelope(), { priority: 'urgent' })).rejects.toThrow('not open');
        });

        it('an idle submit begins the turn immediately: envelope_submitted journaled, turn_submitted on the ledger', async () => {
            const h = build();
            await openWith(h);

            const envelope = discordEnvelope();
            const resultPromise = h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            expect(h.journal.byKind('envelope_submitted')).toEqual([
                {
                    type: 'envelope_submitted', at: expect.any(Date), envelopeId: envelope.id, kind: 'discord', channelId: createChannelId('chan-1'),
                },
            ]);
            expect(h.ledgerStore.get().turn).toMatchObject({ kind: 'discord', channelId: createChannelId('chan-1') });

            h.instances[0].emit(frames.resultSuccess());
            const result = await resultPromise;

            expect(result).toEqual({
                status: 'completed', envelopeId: envelope.id, response: 'LAUNCHED', sessionId: 'sess-1', contextUsagePercent: 0,
            });
            expect(h.journal.byKind('turn_completed')).toEqual([
                {
                    type: 'turn_completed', at: expect.any(Date), envelopeId: envelope.id, kind: 'discord', responseText: 'LAUNCHED',
                },
            ]);
        });

        it('an idle channel-less submit omits channelId from the journal entry', async () => {
            const h = build();
            await openWith(h);
            const envelope = catchupEnvelope();

            const resultPromise = h.conductor.submit(envelope, { priority: 'normal' });
            flushMicrotasks();

            expect(h.journal.byKind('envelope_submitted')).toEqual([
                { type: 'envelope_submitted', at: expect.any(Date), envelopeId: envelope.id, kind: 'catchup' },
            ]);
            expect(h.journal.byKind('envelope_submitted')[0]).not.toHaveProperty('channelId');

            h.instances[0].emit(frames.resultSuccess());
            await resultPromise;
        });

        it('turn_completed carries a response exactly at the 200_000-char cap in full, with no truncated flag', async () => {
            const h = build();
            await openWith(h);
            const exactCapText = 'x'.repeat(200_000);

            const resultPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess({ result: exactCapText }));
            await resultPromise;

            const [entry] = h.journal.byKind('turn_completed');
            expect(entry.responseText).toBe(exactCapText);
            expect(entry.responseText).toHaveLength(200_000);
            expect(entry.truncated).toBeUndefined();
        });

        it('turn_completed truncates a response one character past the 200_000-char cap and sets truncated: true', async () => {
            const h = build();
            await openWith(h);
            const overCapText = `${'x'.repeat(200_000)}y`;

            const resultPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess({ result: overCapText }));
            await resultPromise;

            const [entry] = h.journal.byKind('turn_completed');
            expect(entry.responseText).toHaveLength(200_000);
            expect(entry.responseText).toBe('x'.repeat(200_000));
            expect(entry.truncated).toBe(true);
            expect(computeRecovery(h.journal.entries()).undelivered).toMatchObject([{ responseText: 'x'.repeat(200_000) }]);
        });

        it.each([
            ['after', 200_000],
            ['across', 199_990],
        ])('a reply that asks not to be sent %s the cap is stored as that mark alone, so a restart does not send its beginning (#304)', async (_name, length) => {
            const h = build();
            await openWith(h);

            const resultPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess({ result: `${'x'.repeat(length)}@@NO_RESPONSE@@` }));
            await resultPromise;

            expect(h.journal.byKind('turn_completed')).toMatchObject([{ responseText: '@@NO_RESPONSE@@', truncated: true }]);
            expect(computeRecovery(h.journal.entries()).undelivered).toEqual([]);
        });

        it('a reply that asks not to be sent and fits under the cap is stored in full (#304)', async () => {
            const h = build();
            await openWith(h);

            const resultPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess({ result: 'Nothing to add. @@NO_RESPONSE@@' }));
            await resultPromise;

            const [entry] = h.journal.byKind('turn_completed');
            expect(entry.responseText).toBe('Nothing to add. @@NO_RESPONSE@@');
            expect(entry).not.toHaveProperty('truncated');
        });

        it('an interrupted turn journals turn_completed with no responseText', async () => {
            const h = build();
            await openWith(h);

            const resultPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            const interruptPromise = h.conductor.interruptCurrent({ requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].resolveInterrupt();
            await interruptPromise;
            h.instances[0].emit(frames.resultInterrupted());
            await resultPromise;

            const [entry] = h.journal.byKind('turn_completed');
            expect(entry.responseText).toBeUndefined();
            expect(entry.truncated).toBeUndefined();
        });

        it('an interrupted turn whose result still arrives as a success journals turn_completed without that late reply', async () => {
            const h = build();
            await openWith(h);
            const envelope = discordEnvelope();

            const resultPromise = h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            const interruptPromise = h.conductor.interruptCurrent({ requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].resolveInterrupt();
            await interruptPromise;
            h.instances[0].emit(frames.resultSuccess({ result: 'late reply' }));
            const result = await resultPromise;

            expect(result.status).toBe('interrupted');
            expect(result.response).toBeNull();
            expect(h.journal.byKind('turn_completed')).toEqual([
                { type: 'turn_completed', at: expect.any(Date), envelopeId: envelope.id, kind: 'discord' },
            ]);
        });

        it('a human envelope submitted for a different channel while a discord turn runs is queued, not interrupted, and runs after — human still ordered ahead of an already-queued other-priority envelope', async () => {
            const h = build();
            await openWith(h);
            const firstResult = h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-A') }), { priority: 'urgent', requestingChannelId: createChannelId('chan-A') });
            flushMicrotasks();

            const otherEnvelope = catchupEnvelope();
            const otherResult = h.conductor.submit(otherEnvelope, { priority: 'normal' });
            const humanEnvelopeB = discordEnvelope({ channelId: createChannelId('chan-B') });
            const humanResultB = h.conductor.submit(humanEnvelopeB, { priority: 'urgent', requestingChannelId: createChannelId('chan-B') });
            flushMicrotasks();

            expect(h.instances[0].interruptCalls).toBe(0);

            h.instances[0].emit(frames.resultSuccess());
            await firstResult;
            flushMicrotasks();

            // The human envelope for chan-B must be promoted ahead of the earlier-queued 'normal' envelope.
            expect(h.ledgerStore.get().turn).toMatchObject({ channelId: createChannelId('chan-B') });

            h.instances[0].emit(frames.resultSuccess());
            const resultB = await humanResultB;
            expect(resultB.envelopeId).toBe(humanEnvelopeB.id);

            h.instances[0].emit(frames.resultSuccess());
            const resultOther = await otherResult;
            expect(resultOther.envelopeId).toBe(otherEnvelope.id);
        });

        it('a human envelope for a different channel while a discord turn runs never arms the human-wait escalation (isBackgroundKind boundary: discord is not a background kind)', async () => {
            const h = build();
            await openWith(h);
            const firstResult = h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-A') }), { priority: 'urgent', requestingChannelId: createChannelId('chan-A') });
            flushMicrotasks();

            void h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-B') }), { priority: 'urgent', requestingChannelId: createChannelId('chan-B') });
            flushMicrotasks();

            expect(h.clock.pending()).toBe(1); // only the turn's silence limit
            h.clock.advance(30_000);
            expect(h.instances[0].interruptCalls).toBe(0);

            h.instances[0].emit(frames.resultSuccess());
            await firstResult;
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
        });

        it('a human envelope for the SAME channel as the running discord turn interrupts it exactly once', async () => {
            const h = build();
            await openWith(h);
            const firstResult = h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-1') }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            expect(h.journal.byKind('envelope_submitted')[0]).toEqual({
                type: 'envelope_submitted', at: expect.any(Date), envelopeId: expect.any(String), kind: 'discord', channelId: createChannelId('chan-1'),
            });

            const secondPromise = h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-1') }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            expect(h.instances[0].interruptCalls).toBe(1);
            expect(h.logger.debug).toHaveBeenCalledWith(
                { reason: 'human envelope for the running channel', source: 'human_preempt' },
                'Conductor requesting interrupt'
            );

            // A second same-channel human arrival must not call interrupt() again.
            const thirdPromise = h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-1') }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            expect(h.instances[0].interruptCalls).toBe(1);

            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());
            const firstOutcome = await firstResult;
            expect(firstOutcome).toMatchObject({ status: 'interrupted', cancellationSource: 'human_preempt' });

            h.instances[0].emit(frames.resultSuccess());
            await secondPromise;
            h.instances[0].emit(frames.resultSuccess());
            await thirdPromise;
        });

        it('does not pre-empt on kind alone: a discord-kind turn with no human origin is not pre-empted', async () => {
            const h = build();
            await openWith(h);
            // A discord-kind envelope with no human origin is unrepresentable since #45 (origin is
            // required on DiscordQueryEnvelope); the Partial override slips it past the compiler,
            // same precedent as 'does not pre-empt an unscoped discord turn...' below. This is the
            // one black-box-observable proof that routeIncoming reads origin.role, not kind.
            const first = h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-1'), origin: undefined }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            const second = h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-1') }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            expect(h.instances[0].interruptCalls).toBe(0);
            h.instances[0].emit(frames.resultSuccess());
            await first;
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            await second;
        });

        it('does not pre-empt a discord turn for other priority or for a human without a requesting channel', async () => {
            const h = build();
            await openWith(h);
            const first = h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-1') }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            const other = h.conductor.submit(catchupEnvelope(), { priority: 'normal', requestingChannelId: createChannelId('chan-1') });
            const unscopedHuman = h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-1') }), { priority: 'urgent' });
            flushMicrotasks();

            expect(h.instances[0].interruptCalls).toBe(0);
            h.instances[0].emit(frames.resultSuccess());
            await first;
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            await unscopedHuman;
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            await other;
        });

        it('does not pre-empt a channel-tagged non-discord turn when a same-channel human arrives', async () => {
            const h = build();
            await openWith(h);
            // A `task` envelope is the one non-discord contract that can carry a channel.
            const first = h.conductor.submit({
                id: 'task-chan-1', mode: 'query', kind: 'task', text: 'task text', channelId: createChannelId('chan-1'), createdAt: new Date(0),
            }, { priority: 'normal' });
            flushMicrotasks();

            const second = h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-1') }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            expect(h.instances[0].interruptCalls).toBe(0);
            h.instances[0].emit(frames.resultSuccess());
            await first;
            flushMicrotasks();
            expect(h.conductor.status().turn?.kind).toBe('discord');
            h.instances[0].emit(frames.resultSuccess());
            await second;
        });

        it('does not pre-empt an unscoped discord turn for an unscoped human arrival', async () => {
            const h = build();
            await openWith(h);
            // A channel-less discord envelope is unrepresentable since #60 (the `Partial` override
            // slips it past the compiler); kept because it is the one state that tells
            // routeIncoming's `requestingChannelId !== undefined` guard from its removal.
            const first = h.conductor.submit(discordEnvelope({ channelId: undefined }), { priority: 'urgent' });
            flushMicrotasks();

            const second = h.conductor.submit(discordEnvelope({ channelId: undefined }), { priority: 'urgent' });
            flushMicrotasks();

            expect(h.instances[0].interruptCalls).toBe(0);
            h.instances[0].emit(frames.resultSuccess());
            await first;
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            await second;
        });

        it('keeps FIFO order between two other-priority envelopes', async () => {
            const h = build();
            await openWith(h);
            const first = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            const otherA = catchupEnvelope({ text: 'other A' });
            const otherB = catchupEnvelope({ text: 'other B' });
            const resultA = h.conductor.submit(otherA, { priority: 'normal' });
            const resultB = h.conductor.submit(otherB, { priority: 'normal' });

            h.instances[0].emit(frames.resultSuccess());
            await first;
            flushMicrotasks();
            expect(h.conductor.status().turn?.envelopeId).toBe(otherA.id);
            h.instances[0].emit(frames.resultSuccess());
            await resultA;
            flushMicrotasks();
            expect(h.conductor.status().turn?.envelopeId).toBe(otherB.id);
            h.instances[0].emit(frames.resultSuccess());
            await resultB;
        });

        it('interrupting never calls stopTask', async () => {
            const h = build();
            await openWith(h);
            const firstResult = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());
            await firstResult;

            expect(h.instances[0].stopTaskCalls).toEqual([]);
        });
    });

    describe('appendWithoutTurn()', () => {
        it('pushes the envelope onto the live queue without opening a turn, and a Discord submit afterward still runs to completion', async () => {
            const h = build();
            await openWith(h);

            h.conductor.appendWithoutTurn(notificationEnvelope({ text: 'accumulate me' }));
            flushMicrotasks();

            expect(turnPrompts(h.instances[0])).toHaveLength(1);
            expect(JSON.stringify(turnPrompts(h.instances[0])[0].message)).toContain('accumulate me');
            expect(h.conductor.status().turn).toBeNull();

            const resultPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            expect(h.conductor.status().turn).toMatchObject({ kind: 'discord', channelId: createChannelId('chan-1') });

            h.instances[0].emit(frames.resultSuccess());
            const result = await resultPromise;

            expect(result.status).toBe('completed');
        });

        it('is a no-op before open() has assigned a live queue: does not throw and pushes nothing', () => {
            const h = build();

            expect(() => {
                h.conductor.appendWithoutTurn(notificationEnvelope());
            }).not.toThrow();
            expect(h.instances).toHaveLength(0);
        });

        // The former runtime guards (submit() of a no-query envelope, appendWithoutTurn() of a
        // query one, adoptPeerTurn() of a non-peer one) are compile errors since #60: see the
        // `envelope contracts` checks in types.test.ts.
    });

    describe('task lifecycle journaling', () => {
        it('a task_started frame journals task_started, and its task_notification journals exactly one task_finished even if repeated', async () => {
            const h = build();
            await openWith(h);
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.instances[0].emit(frames.taskStarted({ task_id: 'task-1', description: 'run a thing' }));
            flushMicrotasks();

            expect(h.journal.byKind('task_started')).toEqual([
                { type: 'task_started', at: expect.any(Date), taskId: 'task-1', description: 'run a thing' },
            ]);
            expect(h.journal.byKind('task_finished')).toEqual([]);
            expect(h.journal.byKind('task_lost')).toEqual([]);

            h.instances[0].emit(frames.taskStarted({ task_id: 'task-1', description: 'run a thing' }));
            flushMicrotasks();
            expect(h.journal.byKind('task_started')).toHaveLength(1);

            h.instances[0].emit(frames.taskStarted({ task_id: 'task-2', description: 'run another thing' }));
            flushMicrotasks();
            expect(h.journal.byKind('task_started')).toEqual([
                { type: 'task_started', at: expect.any(Date), taskId: 'task-1', description: 'run a thing' },
                { type: 'task_started', at: expect.any(Date), taskId: 'task-2', description: 'run another thing' },
            ]);
            expect(h.journal.byKind('task_finished')).toEqual([]);
            expect(h.journal.byKind('task_lost')).toEqual([]);

            h.instances[0].emit(frames.taskNotification('completed', { task_id: 'task-1' }));
            flushMicrotasks();
            // A duplicate notification for the same (already-removed) task is a ledger no-op and
            // must not journal a second completion.
            h.instances[0].emit(frames.taskNotification('completed', { task_id: 'task-1' }));
            flushMicrotasks();

            expect(h.journal.byKind('task_finished')).toEqual([
                { type: 'task_finished', at: expect.any(Date), taskId: 'task-1', description: 'run a thing', outcome: 'completed' },
            ]);
            expect(h.journal.byKind('task_lost')).toEqual([]);
        });

        it.each(['completed', 'failed', 'stopped'] as const)('a %s task_notification journals task_finished with that outcome', async (status) => {
            const h = build();
            await openWith(h);
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.taskStarted({ task_id: 'task-1', description: 'run a thing' }));
            h.instances[0].emit(frames.taskStarted({ task_id: 'task-2', description: 'run another thing' }));
            flushMicrotasks();

            h.instances[0].emit(frames.taskNotification(status, { task_id: 'task-2' }));
            flushMicrotasks();

            expect(h.journal.byKind('task_finished')).toEqual([
                { type: 'task_finished', at: expect.any(Date), taskId: 'task-2', description: 'run another thing', outcome: status },
            ]);
        });

        it('a foreground task stopped when its turn ends journals task_finished with outcome stopped', async () => {
            const h = build();
            await openWith(h);
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.taskStarted({ task_id: 'task-1', description: 'run a thing', is_backgrounded: false }));
            flushMicrotasks();

            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();

            expect(h.journal.byKind('task_finished')).toEqual([
                { type: 'task_finished', at: expect.any(Date), taskId: 'task-1', description: 'run a thing', outcome: 'stopped' },
            ]);
        });

        it('more tasks than the ledger keeps, all stopped by one turn end, are all journaled as stopped', async () => {
            const h = build();
            await openWith(h);
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            // One more foreground task than the ledger's finishedTasks cap (20): all of them stop
            // in the same turn-end event, so the ledger keeps no record of the first.
            for(let i = 0; i < 21; i += 1) {
                h.instances[0].emit(frames.taskStarted({ task_id: `task-${i}`, description: `task ${i}`, is_backgrounded: false }));
                flushMicrotasks();
            }

            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();

            expect(h.journal.byKind('task_finished')).toEqual(Array.from({ length: 21 }, (_unused, i) => (
                { type: 'task_finished', at: expect.any(Date), taskId: `task-${i}`, description: `task ${i}`, outcome: 'stopped' }
            )));
        });

        it.each([
            ['failed', ['stopped', 'failed']],
            ['completed', ['stopped', 'completed']],
            ['stopped', ['stopped']],
        ] as const)('a %s task_notification arriving after background_tasks_changed dropped the task journals its corrected outcome once', async (status, outcomes) => {
            const h = build();
            await openWith(h);
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.taskStarted({ task_id: 'task-1', description: 'run a thing' }));
            flushMicrotasks();

            // The payload drops the task a tick before its notification: the ledger finishes it
            // as 'stopped', then corrects that finished record to the notification's status.
            h.instances[0].emit(frames.backgroundTasksChanged([]));
            flushMicrotasks();
            h.instances[0].emit(frames.taskNotification(status, { task_id: 'task-1' }));
            flushMicrotasks();
            // A repeated identical notification changes nothing durable.
            h.instances[0].emit(frames.taskNotification(status, { task_id: 'task-1' }));
            flushMicrotasks();

            // Only the second row is a correction: recovery must not read it as the end of a later run.
            expect(h.journal.byKind('task_finished')).toEqual(outcomes.map((outcome, index) => (
                { type: 'task_finished', at: expect.any(Date), taskId: 'task-1', description: 'run a thing', outcome, ...(index === 1 ? { correction: true } : {}) }
            )));
            expect(h.journal.byKind('task_lost')).toEqual([]);
        });

        it('a reused task id that finishes again journals only its own task_finished, not a correction of the earlier run', async () => {
            const h = build();
            await openWith(h);
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.taskStarted({ task_id: 'task-1', description: 'first run' }));
            flushMicrotasks();
            h.instances[0].emit(frames.taskNotification('completed', { task_id: 'task-1' }));
            flushMicrotasks();

            h.instances[0].emit(frames.taskStarted({ task_id: 'task-1', description: 'second run' }));
            flushMicrotasks();
            h.instances[0].emit(frames.taskNotification('failed', { task_id: 'task-1' }));
            flushMicrotasks();

            expect(h.journal.byKind('task_finished')).toEqual([
                { type: 'task_finished', at: expect.any(Date), taskId: 'task-1', description: 'first run', outcome: 'completed' },
                { type: 'task_finished', at: expect.any(Date), taskId: 'task-1', description: 'second run', outcome: 'failed' },
            ]);
        });

        it('a late stopped notification for a twice-finished reused id journals the latest run\'s own record, corrected, under its own description', async () => {
            const h = build();
            await openWith(h);
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.taskStarted({ task_id: 'task-1', description: 'first run' }));
            flushMicrotasks();
            h.instances[0].emit(frames.taskNotification('completed', { task_id: 'task-1' }));
            flushMicrotasks();
            h.instances[0].emit(frames.taskStarted({ task_id: 'task-1', description: 'second run' }));
            flushMicrotasks();
            h.instances[0].emit(frames.taskNotification('failed', { task_id: 'task-1' }));
            flushMicrotasks();

            // The ledger corrects only the MOST RECENT finished record with this id, so the journal
            // entry carries the second run's own description, and the first run's record is left alone.
            h.instances[0].emit(frames.taskNotification('stopped', { task_id: 'task-1' }));
            flushMicrotasks();

            expect(h.journal.byKind('task_finished')).toHaveLength(3);
            expect(h.journal.byKind('task_finished').at(-1)).toEqual(
                { type: 'task_finished', at: expect.any(Date), taskId: 'task-1', description: 'second run', outcome: 'stopped', correction: true }
            );
        });

        describe('task run ids (#240)', () => {
            /** Opens the conductor with a turn submitted, so task frames reach the ledger like in a live session. */
            async function openedHarness(): Promise<ReturnType<typeof build>> {
                const h = build();
                await openWith(h);
                void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
                flushMicrotasks();
                return h;
            }

            function emitAll(h: ReturnType<typeof build>, ...emitted: Parameters<typeof h.instances[0]['emit']>[0][]): void {
                for(const frame of emitted) {
                    h.instances[0].emit(frame);
                    flushMicrotasks();
                }
            }

            /** A `user` frame carrying one `tool_result` block: the SDK's end-of-foreground-task signal. */
            const toolResultFrame = (toolUseId: string): SDKUserMessage => ({
                type:               'user',
                message:            { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'done' }] },
                parent_tool_use_id: null,
            });

            const finished = (description: string, outcome: TaskFinishedOutcome, taskId = 'task-1'): Extract<JournalEntry, { type: 'task_finished' }> => (
                { type: 'task_finished', at: expect.any(Date), taskId, description, outcome }
            );
            const corrected = (...args: Parameters<typeof finished>): Extract<JournalEntry, { type: 'task_finished' }> => ({ ...finished(...args), correction: true });
            const started = (description: string, taskId = 'task-1'): Extract<JournalEntry, { type: 'task_started' }> => (
                { type: 'task_started', at: expect.any(Date), taskId, description }
            );

            it('a late notification for an older run journals that run\'s own record, not the newer finished run\'s', async () => {
                const h = await openedHarness();

                emitAll(h,
                    frames.taskStarted({ task_id: 'task-1', run_id: 'run-a', description: 'run A' }),
                    frames.backgroundTasksChanged([]),
                    frames.taskStarted({ task_id: 'task-1', run_id: 'run-b', description: 'run B' }),
                    frames.taskNotification('completed', { task_id: 'task-1', run_id: 'run-b' }),
                    // Run A's notice arrives late: it corrects A's 'stopped' record, never B's 'completed' one.
                    frames.taskNotification('failed', { task_id: 'task-1', run_id: 'run-a' }));

                expect(h.journal.byKind('task_finished')).toEqual([
                    finished('run A', 'stopped'),
                    finished('run B', 'completed'),
                    corrected('run A', 'failed'),
                ]);
                expect(h.journal.byKind('task_started')).toEqual([started('run A'), started('run B')]);
            });

            it('a late notification for a finished run journals that run\'s correction while a record without a run id keeps running', async () => {
                const h = await openedHarness();

                emitAll(h,
                    frames.taskStarted({ task_id: 'task-1', run_id: 'run-a', tool_use_id: 'toolu-a', is_backgrounded: false, description: 'run A' }),
                    toolResultFrame('toolu-a'),
                    frames.taskStarted({ task_id: 'task-1', description: 'run B' }),
                    frames.taskNotification('failed', { task_id: 'task-1', run_id: 'run-a' }));

                expect(h.journal.byKind('task_finished')).toEqual([finished('run A', 'completed'), corrected('run A', 'failed')]);
                expect(h.journal.byKind('task_started')).toEqual([started('run A'), started('run B')]);
                expect(h.journal.byKind('task_lost')).toEqual([]);
            });

            it('a late notification for an older run while the newer run is still running journals only the older run\'s correction', async () => {
                const h = await openedHarness();

                emitAll(h,
                    frames.taskStarted({ task_id: 'task-1', run_id: 'run-a', description: 'run A' }),
                    frames.backgroundTasksChanged([]),
                    frames.taskStarted({ task_id: 'task-1', run_id: 'run-b', description: 'run B' }),
                    frames.taskNotification('completed', { task_id: 'task-1', run_id: 'run-a' }));

                expect(h.journal.byKind('task_finished')).toEqual([finished('run A', 'stopped'), corrected('run A', 'completed')]);
                expect(h.journal.byKind('task_started')).toEqual([started('run A'), started('run B')]);
                expect(h.journal.byKind('task_lost')).toEqual([]);
            });

            it('a stale notification that changes nothing (the newer run running, no record of the older one) journals nothing', async () => {
                const h = await openedHarness();

                emitAll(h,
                    frames.taskStarted({ task_id: 'task-1', run_id: 'run-b', description: 'run B' }),
                    frames.taskNotification('failed', { task_id: 'task-1', run_id: 'run-a' }));

                expect(h.journal.byKind('task_finished')).toEqual([]);
                expect(h.journal.byKind('task_started')).toEqual([started('run B')]);
            });

            it('a repeated late notification for an older run journals its correction once', async () => {
                const h = await openedHarness();

                emitAll(h,
                    frames.taskStarted({ task_id: 'task-1', run_id: 'run-a', description: 'run A' }),
                    frames.backgroundTasksChanged([]),
                    frames.taskStarted({ task_id: 'task-1', run_id: 'run-b', description: 'run B' }),
                    frames.taskNotification('completed', { task_id: 'task-1', run_id: 'run-a' }),
                    frames.taskNotification('completed', { task_id: 'task-1', run_id: 'run-a' }));

                expect(h.journal.byKind('task_finished')).toEqual([finished('run A', 'stopped'), corrected('run A', 'completed')]);
            });

            it('a correction that gives a run-less finished record its run id is journaled', async () => {
                const h = await openedHarness();

                emitAll(h,
                    frames.taskStarted({ task_id: 'task-1', run_id: undefined, description: 'run A' }),
                    frames.backgroundTasksChanged([]),
                    frames.taskNotification('completed', { task_id: 'task-1', run_id: 'run-a' }));

                expect(h.journal.byKind('task_finished')).toEqual([finished('run A', 'stopped'), corrected('run A', 'completed')]);
            });

            it('a correction that gives a run-less finished record its run id journals that record\'s outcome, not the latest record of the id', async () => {
                const h = await openedHarness();

                emitAll(h,
                    frames.taskStarted({ task_id: 'task-1', run_id: undefined, description: 'run A' }),
                    frames.backgroundTasksChanged([]),
                    frames.taskStarted({ task_id: 'task-1', run_id: 'run-b', description: 'run B' }),
                    frames.taskNotification('completed', { task_id: 'task-1', run_id: 'run-b' }),
                    // The late notice adopts into run A's run-less record; the newest record of the id is run B's, 'completed'.
                    frames.taskNotification('failed', { task_id: 'task-1', run_id: 'run-a' }));

                expect(h.journal.byKind('task_finished')).toEqual([
                    finished('run A', 'stopped'),
                    finished('run B', 'completed'),
                    corrected('run A', 'failed'),
                ]);
            });

            it('corrects each of two tasks stopped by the same payload separately', async () => {
                const h = await openedHarness();

                emitAll(h,
                    frames.taskStarted({ task_id: 'task-1', description: 'one' }),
                    frames.taskStarted({ task_id: 'task-2', description: 'two' }),
                    frames.backgroundTasksChanged([]),
                    frames.taskNotification('completed', { task_id: 'task-1' }),
                    frames.taskNotification('completed', { task_id: 'task-2' }));

                expect(h.journal.byKind('task_finished')).toEqual([
                    finished('one', 'stopped', 'task-1'),
                    finished('two', 'stopped', 'task-2'),
                    corrected('one', 'completed', 'task-1'),
                    corrected('two', 'completed', 'task-2'),
                ]);
            });

            it('a payload naming a newer run of a running task id journals the old run finished as stopped and the new run started', async () => {
                const h = await openedHarness();

                emitAll(h,
                    frames.taskStarted({ task_id: 'task-1', run_id: 'run-a', description: 'run A' }),
                    frames.backgroundTasksChanged([{ task_id: 'task-1', run_id: 'run-b', task_type: 'local_agent', description: 'run B' }]));

                expect(h.journal.byKind('task_finished')).toEqual([finished('run A', 'stopped')]);
                expect(h.journal.byKind('task_started')).toEqual([started('run A'), started('run B')]);
            });

            it('one payload swapping more tasks to a newer run than the finished cap holds journals every old run as stopped', async () => {
                const h = await openedHarness();
                const ids = Array.from({ length: 21 }, (_unused, index) => `task-${index}`);

                emitAll(h,
                    ...ids.map(id => frames.taskStarted({ task_id: id, run_id: 'run-a', description: `${id} A` })),
                    frames.backgroundTasksChanged(ids.map(id => ({ task_id: id, run_id: 'run-b', task_type: 'local_agent', description: `${id} B` }))));

                expect(h.journal.byKind('task_finished')).toEqual(ids.map(id => finished(`${id} A`, 'stopped', id)));
                expect(h.journal.byKind('task_started')).toEqual([...ids.map(id => started(`${id} A`, id)), ...ids.map(id => started(`${id} B`, id))]);
            });

            it('a task_started naming a newer run of a running task id journals the swap the same way', async () => {
                const h = await openedHarness();

                emitAll(h,
                    frames.taskStarted({ task_id: 'task-1', run_id: 'run-a', description: 'run A' }),
                    frames.taskStarted({ task_id: 'task-1', run_id: 'run-b', description: 'run B' }));

                expect(h.journal.byKind('task_finished')).toEqual([finished('run A', 'stopped')]);
                expect(h.journal.byKind('task_started')).toEqual([started('run A'), started('run B')]);
            });

            it.each([
                ['the same run id', 'run-a'],
                ['no run id', undefined],
            ])('progress frames carrying %s journal no swap', async (_label, runId) => {
                const h = await openedHarness();

                emitAll(h,
                    frames.taskStarted({ task_id: 'task-1', run_id: 'run-a', description: 'run A' }),
                    frames.taskProgress({ task_id: 'task-1', run_id: runId }));

                expect(h.journal.byKind('task_finished')).toEqual([]);
                expect(h.journal.byKind('task_started')).toEqual([started('run A')]);
            });

            it('a record adopting its first run id journals no swap', async () => {
                const h = await openedHarness();

                emitAll(h,
                    frames.taskStarted({ task_id: 'task-1', description: 'run A' }),
                    frames.taskProgress({ task_id: 'task-1', run_id: 'run-a' }));

                expect(h.journal.byKind('task_finished')).toEqual([]);
                expect(h.journal.byKind('task_started')).toEqual([started('run A')]);
            });
        });

        it('a finished task whose record the ledger later evicts journals nothing more for it', async () => {
            const h = build();
            await openWith(h);
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.taskStarted({ task_id: 'task-0', description: 'task 0' }));
            flushMicrotasks();
            h.instances[0].emit(frames.taskNotification('completed', { task_id: 'task-0' }));
            flushMicrotasks();
            // The ledger's finishedTasks cap (20) foreground tasks stop at the turn end, evicting
            // task-0's finished record in that same event.
            for(let i = 1; i <= 20; i += 1) {
                h.instances[0].emit(frames.taskStarted({ task_id: `task-${i}`, description: `task ${i}`, is_backgrounded: false }));
                flushMicrotasks();
            }

            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();

            expect(h.journal.byKind('task_finished').filter(entry => entry.taskId === 'task-0')).toEqual([
                { type: 'task_finished', at: expect.any(Date), taskId: 'task-0', description: 'task 0', outcome: 'completed' },
            ]);
            expect(h.journal.byKind('task_finished')).toHaveLength(21);
        });

        it('tasks still in flight when a mid-life reopen wipes the ledger\'s task list are journaled task_lost, not task_finished', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.instances[0].emit(frames.taskStarted({ task_id: 'task-1', description: 'abandoned task' }));
            flushMicrotasks();
            expect(h.journal.byKind('task_started')).toHaveLength(1);

            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();

            expect(h.journal.byKind('task_lost')).toEqual([
                { type: 'task_lost', at: expect.any(Date), taskId: 'task-1', description: 'abandoned task' },
            ]);
            expect(h.journal.byKind('task_finished')).toEqual([]);
        });
    });

    describe('the human-wait escalation during a spontaneous notification turn', () => {
        function beginSpontaneousNotificationTurn(h: Harness): void {
            h.instances[0].emit(frames.assistantText('thinking out loud'));
            flushMicrotasks();
        }

        it('does not interrupt at 9999ms and interrupts at exactly 10000ms when no tool is pending', async () => {
            const h = build();
            await openWith(h);
            beginSpontaneousNotificationTurn(h);

            const humanPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            const secondHumanPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-2') });
            flushMicrotasks();
            expect(h.clock.pending()).toBe(2); // one escalation, and the turn's silence limit

            h.clock.advance(9999);
            expect(h.instances[0].interruptCalls).toBe(0);

            h.clock.advance(1);
            expect(h.instances[0].interruptCalls).toBe(1);
            expect(h.logger.debug).toHaveBeenCalledWith(
                { reason: 'human wait target elapsed', source: 'human_wait' },
                'Conductor requesting interrupt'
            );

            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess()); // closes the injected continuation turn
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess()); // closes the human's discord turn
            await humanPromise;
            h.instances[0].emit(frames.resultSuccess());
            await secondHumanPromise;
        });

        it('extends to the 30s ceiling while a tool_use is unresolved: no interrupt at 29999ms, interrupt at 30000ms, exactly once', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].emit(frames.assistantToolUse('Read', { file_path: '/tmp/x' }, 'tool-1'));
            flushMicrotasks();

            const humanPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.clock.advance(10_000);
            expect(h.instances[0].interruptCalls).toBe(0);

            h.clock.advance(19_999);
            expect(h.instances[0].interruptCalls).toBe(0);

            h.clock.advance(1);
            expect(h.instances[0].interruptCalls).toBe(1);
            expect(h.logger.debug).toHaveBeenCalledWith(
                { reason: 'human wait ceiling elapsed', source: 'human_wait' },
                'Conductor requesting interrupt'
            );

            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess()); // closes the injected continuation turn
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess()); // closes the human's discord turn
            await humanPromise;
        });

        it('a continuation envelope precedes the queued human envelope after an escalation interrupt', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].emit(frames.assistantText('composing a reply'));
            flushMicrotasks();

            const humanEnvelope = discordEnvelope();
            const humanPromise = h.conductor.submit(humanEnvelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.clock.advance(10_000);
            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());
            flushMicrotasks();

            expect(h.journal.byKind('envelope_submitted').map(e => e.kind)).toEqual(['continuation']);

            h.instances[0].emit(frames.resultSuccess()); // closes the continuation turn
            flushMicrotasks();

            expect(h.journal.byKind('envelope_submitted').map(e => e.kind)).toEqual(['continuation', 'discord']);

            h.instances[0].emit(frames.resultSuccess()); // closes the human's discord turn
            const result = await humanPromise;
            expect(result.envelopeId).toBe(humanEnvelope.id);
        });

        it('the continuation note starts as soon as the interrupted turn ends, ahead of the human envelopes and without waiting for the compaction check', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].emit(frames.assistantText('composing a reply'));
            flushMicrotasks();
            const first = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.clock.advance(10_000);
            h.instances[0].resolveInterrupt();
            const usage = h.instances[0].deferContextUsage();
            h.instances[0].emit(frames.resultInterrupted());
            flushMicrotasks();
            expect(h.journal.byKind('envelope_submitted').map(entry => entry.kind)).toEqual(['continuation']);

            const second = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-2') });
            flushMicrotasks();

            expect(h.journal.byKind('envelope_submitted').map(entry => entry.kind)).toEqual(['continuation']);

            usage.resolve(frames.contextUsage({ percentage: 0 }));
            h.instances[0].emit(frames.resultSuccess()); // closes the continuation turn
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess()); // closes the first human's turn
            await first;
            h.instances[0].emit(frames.resultSuccess());
            await second;
        });

        it('if the turn ends naturally before 10s, no interrupt ever fires', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].emit(frames.assistantText('short answer'));
            flushMicrotasks();

            const humanPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
            h.clock.advance(60_000);

            expect(h.instances[0].interruptCalls).toBe(0);
            h.instances[0].emit(frames.resultSuccess());
            await humanPromise;
        });

        it('an interrupted discord turn is not a "background" kind: no continuation note is injected even with partial work — only notification/task turns get one (isBackgroundKind boundary)', async () => {
            const h = build();
            await openWith(h);
            const firstEnvelope = discordEnvelope({ channelId: createChannelId('chan-1') });
            const firstResult = h.conductor.submit(firstEnvelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.assistantText('partial work in progress'));
            flushMicrotasks();

            void h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-1') }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            expect(h.instances[0].interruptCalls).toBe(1);

            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());
            await firstResult;
            flushMicrotasks();

            expect(h.journal.byKind('envelope_submitted').map(e => e.kind)).not.toContain('continuation');

            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
        });
    });

    describe('the compaction guard integration', () => {
        it('does not start /compact at threshold while another envelope is queued', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 60 }));
            const first = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            const queued = h.conductor.submit(catchupEnvelope(), { priority: 'normal' });
            flushMicrotasks();

            h.instances[0].emit(frames.resultSuccess());
            await first;
            flushMicrotasks();

            expect(h.conductor.status().turn).toMatchObject({ kind: 'catchup' });
            expect(h.journal.byKind('compaction_started')).toEqual([]);
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 10 }));
            h.instances[0].emit(frames.resultSuccess());
            await queued;
        });

        it('submits /compact as a tracked turn at threshold with an empty queue, releases on compact_boundary, and drains a held envelope afterwards', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 60 }));

            const firstResult = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            await firstResult;
            flushMicrotasks();

            expect(h.ledgerStore.get().turn).toMatchObject({ kind: 'compact' });
            expect(h.journal.byKind('compaction_started')).toHaveLength(1);

            // A human envelope arriving mid-compaction is held (queued), not interrupted.
            const heldEnvelope = discordEnvelope();
            const heldResult = h.conductor.submit(heldEnvelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-2') });
            flushMicrotasks();
            expect(h.instances[0].interruptCalls).toBe(0);

            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 10 }));
            h.instances[0].emit(frames.compactBoundary());
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();

            expect(h.journal.byKind('compaction_completed')).toHaveLength(1);
            expect(h.ledgerStore.get().turn).toMatchObject({ kind: 'discord' });

            h.instances[0].emit(frames.resultSuccess());
            const result = await heldResult;
            expect(result.envelopeId).toBe(heldEnvelope.id);
        });

        it('a timeout failure only interrupts the /compact turn that timed out, never an unrelated discord turn', async () => {
            const h = build();
            await openWith(h);
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.ledgerStore.dispatch({ type: 'compaction_started', trigger: 'manual', at: new Date(h.clock.now()) });
            h.ledgerStore.dispatch({ type: 'compaction_failed', reason: 'timeout', at: new Date(h.clock.now()) });
            flushMicrotasks();

            expect(h.instances[0].interruptCalls).toBe(0);
        });

        it('a non-timeout compaction failure releases a running /compact turn without interrupting it', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 60 }));
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
            expect(h.conductor.status().turn).toMatchObject({ kind: 'compact' });

            h.ledgerStore.dispatch({ type: 'compaction_failed', reason: 'notification', at: new Date(h.clock.now()) });
            flushMicrotasks();

            expect(h.instances[0].interruptCalls).toBe(0);
        });

        it('the /compact turn\'s own result with no boundary seen releases and journals compaction_failed', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 60 }));

            const firstResult = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            await firstResult;
            flushMicrotasks();

            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 10 }));
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();

            expect(h.journal.byKind('compaction_failed')).toEqual([
                { type: 'compaction_failed', at: expect.any(Date), error: expect.any(String) },
            ]);
        });

        it('the compaction_failed journal entry carries the guard\'s actual failure reason, not a generic message', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 60 }));

            const firstResult = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            await firstResult;
            flushMicrotasks();

            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 10 }));
            h.instances[0].emit(frames.resultSuccess()); // the /compact turn's own result, no boundary seen
            flushMicrotasks();

            expect(h.journal.byKind('compaction_failed')).toEqual([
                { type: 'compaction_failed', at: expect.any(Date), error: 'no-boundary' },
            ]);
        });

        it('the error-compacting-conversation notification releases the hold, journals compaction_failed, and drains a held envelope afterwards', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 60 }));

            const firstResult = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            await firstResult;
            flushMicrotasks();

            expect(h.ledgerStore.get().turn).toMatchObject({ kind: 'compact' });

            const heldEnvelope = discordEnvelope();
            const heldResult = h.conductor.submit(heldEnvelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-2') });
            flushMicrotasks();
            expect(h.instances[0].interruptCalls).toBe(0);

            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 10 }));
            h.instances[0].emit(notificationFrame('error-compacting-conversation'));
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess()); // the /compact turn's own result, ending the turn
            flushMicrotasks();

            expect(h.journal.byKind('compaction_failed')).toEqual([
                { type: 'compaction_failed', at: expect.any(Date), error: 'notification' },
            ]);
            expect(h.ledgerStore.get().turn).toMatchObject({ kind: 'discord' });

            h.instances[0].emit(frames.resultSuccess());
            const result = await heldResult;
            expect(result.envelopeId).toBe(heldEnvelope.id);
        });

        it('the 5-minute clock ceiling interrupts the stuck /compact turn, journals compaction_failed reason timeout, and drains a held envelope afterwards', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 60 }));

            const firstResult = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            await firstResult;
            flushMicrotasks();

            expect(h.ledgerStore.get().turn).toMatchObject({ kind: 'compact' });

            const heldEnvelope = discordEnvelope();
            const heldResult = h.conductor.submit(heldEnvelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-2') });
            flushMicrotasks();

            // The CLI's /compact turn hangs forever: no boundary, no notification, no result.
            h.clock.advance(299_999);
            expect(h.journal.byKind('compaction_failed')).toHaveLength(0);
            expect(h.instances[0].interruptCalls).toBe(0);

            h.clock.advance(1);
            expect(h.journal.byKind('compaction_failed')).toEqual([
                { type: 'compaction_failed', at: expect.any(Date), error: 'timeout' },
            ]);
            expect(h.journal.byKind('compaction_completed')).toEqual([]);
            // Releasing the guard's own bookkeeping is not enough — the stuck turn itself must be
            // interrupted, or processQueue() stays blocked on currentTurn !== null forever.
            expect(h.instances[0].interruptCalls).toBe(1);
            expect(h.logger.debug).toHaveBeenCalledWith(
                { reason: 'compaction ceiling exceeded', source: 'compaction_ceiling' },
                'Conductor requesting interrupt'
            );

            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());
            flushMicrotasks();

            expect(h.ledgerStore.get().turn).toMatchObject({ kind: 'discord' });

            h.instances[0].emit(frames.resultSuccess());
            const result = await heldResult;
            expect(result.envelopeId).toBe(heldEnvelope.id);
        });

        it('a compaction_failed ledger event with no reason journals the generic fallback message, not "undefined"', async () => {
            const h = build();
            await openWith(h);

            // Dispatched directly (bypassing the guard) to exercise the reducer's `reason?: string`
            // optionality — the guard itself always supplies a reason, so this shape only arises
            // from some other future or manual dispatcher.
            h.ledgerStore.dispatch({ type: 'compaction_started', trigger: 'manual', at: new Date(h.clock.now()) });
            h.ledgerStore.dispatch({ type: 'compaction_failed', at: new Date(h.clock.now()) });
            flushMicrotasks();

            expect(h.journal.byKind('compaction_failed')).toEqual([
                { type: 'compaction_failed', at: expect.any(Date), error: 'compaction attempt did not complete' },
            ]);
        });

        it('preserves an explicitly empty compaction failure reason rather than treating it as absent', async () => {
            const h = build();
            await openWith(h);

            h.ledgerStore.dispatch({ type: 'compaction_started', trigger: 'manual', at: new Date(h.clock.now()) });
            h.ledgerStore.dispatch({ type: 'compaction_failed', reason: '', at: new Date(h.clock.now()) });
            flushMicrotasks();

            expect(h.journal.byKind('compaction_failed')).toEqual([
                { type: 'compaction_failed', at: expect.any(Date), error: '' },
            ]);
        });

        it('submitCompact() rejects "Conductor is shutting down" once shutdown has begun, surfaced via the guard\'s submitCompact-rejected log', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 60 }));
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            const shutdownPromise = h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });
            flushMicrotasks();

            // The running turn ends naturally (queue-empty, threshold met) after shuttingDown is
            // already true, driving guard.onTurnEnd() -> submit() -> submitCompact() into its
            // shuttingDown guard.
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();

            expect(h.logger.warn).toHaveBeenCalledWith(
                { error: expect.objectContaining({ message: 'Conductor is shutting down' }) },
                expect.any(String)
            );

            await shutdownPromise;
        });

        it('submitCompact() falls back to "submitCompact failed" when a non-Error is thrown while starting the /compact turn', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 60 }));
            jest.spyOn(h.journal, 'append').mockImplementation((entry) => {
                if(entry.type === 'compaction_started') {
                    throw { nonError: true };
                }
            });

            const resultPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();

            expect(h.logger.warn).toHaveBeenCalledWith(
                { error: expect.objectContaining({ message: 'submitCompact failed' }) },
                expect.any(String)
            );

            await resultPromise;
        });

        it('a submit held by a PreCompact-started compaction with no turn running starts once PostCompact completes it, journaling compaction_completed exactly once', async () => {
            const h = build();
            await openWith(h);

            // The PreCompact hook reports a compaction with no active turn — the branch
            // processQueue() guards for even though the conductor's own auto-compaction flow
            // never leaves currentTurn null and ledger.compaction 'compacting' at the same time.
            h.conductor.compactionStarted('manual');

            const envelope = discordEnvelope();
            const resultPromise = h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            expect(turnPrompts(h.instances[0])).toHaveLength(0);
            expect(h.ledgerStore.get().turn).toBeNull();

            // Completing releases the held submit, whose beginTurn dispatches turn_submitted
            // re-entrantly from inside the completion's own ledger notification: that nested
            // notification must not journal the same compacting -> none transition again.
            h.conductor.compactionCompleted();
            flushMicrotasks();

            expect(h.journal.byKind('compaction_completed')).toHaveLength(1);
            expect(turnPrompts(h.instances[0])).toHaveLength(1);
            expect(h.ledgerStore.get().turn).toMatchObject({ kind: 'discord' });

            // The compact_boundary frame arriving afterwards observes the same completion again.
            h.instances[0].emit(frames.compactBoundary());
            flushMicrotasks();

            expect(h.journal.byKind('compaction_completed')).toHaveLength(1);
            expect(turnPrompts(h.instances[0])).toHaveLength(1);

            h.instances[0].emit(frames.resultSuccess());
            const result = await resultPromise;
            expect(result.envelopeId).toBe(envelope.id);
        });

        it('a submit held by a PreCompact-started compaction with no turn running starts once the compact_boundary frame completes it, journaling compaction_completed exactly once', async () => {
            const h = build();
            await openWith(h);
            h.conductor.compactionStarted('manual');

            const envelope = discordEnvelope();
            const resultPromise = h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            expect(turnPrompts(h.instances[0])).toHaveLength(0);

            h.instances[0].emit(frames.compactBoundary());
            flushMicrotasks();

            expect(h.journal.byKind('compaction_completed')).toHaveLength(1);
            expect(turnPrompts(h.instances[0])).toHaveLength(1);
            expect(h.ledgerStore.get().turn).toMatchObject({ kind: 'discord' });

            h.conductor.compactionCompleted();
            flushMicrotasks();

            expect(h.journal.byKind('compaction_completed')).toHaveLength(1);
            expect(turnPrompts(h.instances[0])).toHaveLength(1);

            h.instances[0].emit(frames.resultSuccess());
            const result = await resultPromise;
            expect(result.envelopeId).toBe(envelope.id);
        });

        it('a message that a compaction held starts as soon as the compact_boundary frame ends it, before one that a listener to that end submits', async () => {
            const h = build();
            await openWith(h);
            h.conductor.compactionStarted('manual');
            const held = catchupEnvelope();
            void h.conductor.submit(held, { priority: 'normal' });
            h.ledgerStore.subscribe((_ledger, event) => {
                if(event.type === 'compaction_completed') {
                    void h.conductor.submit(discordEnvelope(), { priority: 'urgent' });
                }
            });

            h.instances[0].emit(frames.compactBoundary());
            flushMicrotasks();

            expect(h.conductor.status()).toMatchObject({ turn: { envelopeId: held.id }, queueLength: 1 });
        });

        it('compactionStarted and compactionCompleted dispatch the lifecycle ledger events stamped with the conductor clock', async () => {
            const h = build();
            await openWith(h);
            const events: unknown[] = [];
            h.ledgerStore.subscribe((_ledger, event) => {
                events.push(event);
            });
            h.clock.advance(1234);

            h.conductor.compactionStarted('manual');
            h.conductor.compactionCompleted();

            expect(events).toEqual([
                { type: 'compaction_started', trigger: 'manual', at: new Date(1234) },
                { type: 'compaction_completed', at: new Date(1234) },
            ]);
        });

        it('a guard failure dispatches compaction_failed with its reason, stamped with the conductor clock', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 60 }));
            const failed: unknown[] = [];
            h.ledgerStore.subscribe((_ledger, event) => {
                if(event.type === 'compaction_failed') {
                    failed.push(event);
                }
            });
            const firstResult = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            await firstResult;
            flushMicrotasks();
            h.clock.advance(4321);

            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 10 }));
            h.instances[0].emit(frames.resultSuccess()); // the /compact turn's own result, no boundary seen
            flushMicrotasks();

            expect(failed).toEqual([{ type: 'compaction_failed', reason: 'no-boundary', at: new Date(4321) }]);
        });

        it('the guard\'s own /compact dispatches compaction_started with trigger auto', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 60 }));
            const started: unknown[] = [];
            h.ledgerStore.subscribe((_ledger, event) => {
                if(event.type === 'compaction_started') {
                    started.push(event);
                }
            });
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();

            expect(started).toEqual([{ type: 'compaction_started', trigger: 'auto', at: new Date(h.clock.now()) }]);
        });

        it('a PreCompact report during the guard\'s /compact neither re-journals nor changes the ledger, and PostCompact then completes it exactly once', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 60 }));
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
            expect(h.journal.byKind('compaction_started')).toHaveLength(1);
            const compacting = h.ledgerStore.get();

            h.conductor.compactionStarted('manual');

            expect(h.ledgerStore.get()).toBe(compacting);
            expect(h.journal.byKind('compaction_started')).toHaveLength(1);

            h.conductor.compactionCompleted();
            flushMicrotasks();

            expect(h.journal.byKind('compaction_completed')).toHaveLength(1);
            expect(h.ledgerStore.get().compaction).toBe('none');

            h.instances[0].emit(frames.compactBoundary());
            flushMicrotasks();

            expect(h.journal.byKind('compaction_completed')).toHaveLength(1);
        });

        it('the compact_boundary frame then a PostCompact report during the guard\'s /compact journal compaction_completed exactly once', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 60 }));
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();

            h.instances[0].emit(frames.compactBoundary());
            flushMicrotasks();
            expect(h.journal.byKind('compaction_completed')).toHaveLength(1);

            h.conductor.compactionCompleted();
            flushMicrotasks();

            expect(h.journal.byKind('compaction_completed')).toHaveLength(1);
        });

        it('a PostCompact report with no boundary frame releases the guard as a success, so the next threshold turn end compacts again with no backoff', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 60 }));
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
            expect(h.conductor.status().turn).toMatchObject({ kind: 'compact' });

            h.conductor.compactionCompleted();
            // The /compact turn's own result, with no boundary frame ever seen.
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();

            expect(h.journal.byKind('compaction_failed')).toEqual([]);
            expect(h.journal.byKind('compaction_started')).toHaveLength(2);
        });

        it('a compact_boundary frame while no compaction is in progress journals nothing and leaves the ledger as it was', async () => {
            const h = build();
            await openWith(h);
            const before = h.ledgerStore.get();

            h.instances[0].emit(frames.compactBoundary());
            flushMicrotasks();

            expect(h.journal.byKind('compaction_completed')).toEqual([]);
            expect(h.ledgerStore.get()).toBe(before);
        });

        it('a system frame other than compact_boundary does not complete an in-progress compaction', async () => {
            const h = build();
            await openWith(h);
            h.conductor.compactionStarted('manual');

            h.instances[0].emit(notificationFrame('some-other-key'));
            flushMicrotasks();

            expect(h.ledgerStore.get().compaction).toBe('compacting');
            expect(h.journal.byKind('compaction_completed')).toEqual([]);
        });

        it('a spontaneous turn that starts while the turn-end usage poll is in flight keeps running, and the skipped compaction starts at its end (one-turn invariant)', async () => {
            const h = build();
            await openWith(h);
            const deferredUsage = h.instances[0].deferContextUsage();
            const firstResult = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.instances[0].emit(frames.resultSuccess());
            await firstResult;

            h.instances[0].emit(frames.assistantText('stray frame racing the compaction decision'));
            flushMicrotasks();
            expect(h.conductor.status().turn).toMatchObject({ kind: 'notification' });

            deferredUsage.resolve(frames.contextUsage({ percentage: 60 }));
            flushMicrotasks();
            expect(h.conductor.status().turn).toMatchObject({ kind: 'notification' });

            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
            expect(h.conductor.status().turn).toMatchObject({ kind: 'compact' });

            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
        });

        it('a turn submitted while the turn-end usage poll is in flight keeps running, and the skipped compaction starts at that turn\'s end', async () => {
            const h = build();
            await openWith(h);
            const usage = h.instances[0].deferContextUsage();
            const first = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess(frames.echoOf(turnPrompts(h.instances[0])[0])));
            await first;

            const followUp = discordEnvelope();
            const second = h.conductor.submit(followUp, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            usage.resolve(frames.contextUsage({ percentage: 60 }));
            flushMicrotasks();

            expect(h.conductor.status().turn).toMatchObject({ kind: 'discord', envelopeId: followUp.id });
            expect(h.journal.byKind('compaction_started')).toEqual([]);

            h.instances[0].emit(frames.resultSuccess({ result: 'second answer', ...frames.echoOf(turnPrompts(h.instances[0])[1]) }));
            await expect(second).resolves.toMatchObject({ status: 'completed', envelopeId: followUp.id, response: 'second answer' });
            flushMicrotasks();

            expect(h.conductor.status().turn).toMatchObject({ kind: 'compact' });
            expect(h.journal.byKind('compaction_started')).toHaveLength(1);
        });

        it('a reopen requested during the turn-end usage poll starts at once and holds new envelopes, and the late usage answer starts no compaction', async () => {
            const h = build();
            await openWith(h);
            const usage = h.instances[0].deferContextUsage();
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
            h.conductor.requestReopen('an identity change');
            void h.conductor.submit(discordEnvelope(), { priority: 'normal' });

            usage.resolve(frames.contextUsage({ percentage: 60 }));
            flushMicrotasks();

            expect(h.journal.byKind('compaction_started')).toEqual([]);
            expect(h.conductor.status()).toMatchObject({ lifecycle: 'reopening', queueLength: 1 });
        });

        it('starts no /compact ahead of a message that waits for a requested reopen', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 60 }));
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.taskStarted({ is_backgrounded: true }));
            h.conductor.requestReopen('an identity change');
            void h.conductor.submit(discordEnvelope(), { priority: 'normal' });
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();

            expect(h.conductor.status()).toMatchObject({ lifecycle: 'open', turn: null, queueLength: 1 });
            expect(h.journal.byKind('compaction_started')).toEqual([]);
        });

        it('a turn resubmitted at once after a retryable error is not overwritten by the turn-end compaction', async () => {
            const h = build({ classifyError: () => ({ category: 'transient', retryAfterMs: 0, message: 'retry at once' }) });
            await openWith(h);
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 60 }));
            const envelope = discordEnvelope();
            const outcome = h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'overloaded' }));
            flushMicrotasks();

            expect(h.conductor.status().turn).toMatchObject({ kind: 'discord', envelopeId: envelope.id });
            h.instances[0].emit(frames.resultSuccess({ result: 'recovered' }));
            await expect(outcome).resolves.toMatchObject({ status: 'completed', response: 'recovered' });
        });
    });

    it.each([
        { percentage: 41, compactions: 0 },
        { percentage: 42, compactions: 1 },
    ])('with config.compactThresholdPercent 42, a turn that ends at $percentage percent starts $compactions compaction(s)', async ({ percentage, compactions }) => {
        const h = build({ config: sessionConfigSchema.parse({ compactThresholdPercent: 42 }) });
        await openWith(h);
        h.instances[0].scriptContextUsage(frames.contextUsage({ percentage }));

        const result = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
        flushMicrotasks();
        h.instances[0].emit(frames.resultSuccess());
        await result;
        flushMicrotasks();

        expect(h.journal.byKind('compaction_started')).toHaveLength(compactions);
    });

    describe('is_error retry via retryPolicy', () => {
        it('uses exponential backoff for the third attempt when no retryAfterMs override is supplied', async () => {
            const retryPolicy: RetryPolicy = { ...FAST_RETRY_POLICY, maxAttempts: 3 };
            const h = build({ retryPolicy });
            await openWith(h);
            const resultPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'first overload', api_error_status: 529 }));
            flushMicrotasks();
            h.clock.advance(100);
            flushMicrotasks();
            expect(turnPrompts(h.instances[0])).toHaveLength(2);

            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'second overload', api_error_status: 529 }));
            flushMicrotasks();
            h.clock.advance(199);
            flushMicrotasks();
            expect(turnPrompts(h.instances[0])).toHaveLength(2);
            h.clock.advance(1);
            flushMicrotasks();
            expect(turnPrompts(h.instances[0])).toHaveLength(3);

            h.instances[0].emit(frames.resultSuccess());
            await expect(resultPromise).resolves.toMatchObject({ status: 'completed' });
        });

        it('caps the exponential backoff at exactly maxDelayMs', async () => {
            const retryPolicy: RetryPolicy = { ...FAST_RETRY_POLICY, maxAttempts: 3, maxDelayMs: 150 };
            const h = build({ retryPolicy });
            await openWith(h);
            const resultPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'first overload', api_error_status: 529 }));
            flushMicrotasks();
            h.clock.advance(100);
            flushMicrotasks();
            expect(turnPrompts(h.instances[0])).toHaveLength(2);

            // The second retry's uncapped delay is 200 ms; the cap is 150 ms.
            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'second overload', api_error_status: 529 }));
            flushMicrotasks();
            h.clock.advance(149);
            flushMicrotasks();
            expect(turnPrompts(h.instances[0])).toHaveLength(2);
            h.clock.advance(1);
            flushMicrotasks();
            expect(turnPrompts(h.instances[0])).toHaveLength(3);

            h.instances[0].emit(frames.resultSuccess());
            await expect(resultPromise).resolves.toMatchObject({ status: 'completed' });
        });

        it('a transient error is resubmitted, and exhausting retryPolicy.maxAttempts journals turn_failed', async () => {
            const h = build();
            await openWith(h);
            const envelope = discordEnvelope();
            const resultPromise = h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'overloaded', api_error_status: 529 }));
            flushMicrotasks();
            expect(turnPrompts(h.instances[0])).toHaveLength(1); // not yet resubmitted — waiting on the backoff timer

            h.clock.advance(FAST_RETRY_POLICY.baseDelayMs);
            flushMicrotasks();
            expect(turnPrompts(h.instances[0])).toHaveLength(2); // resubmitted (attempt 2 of 2)

            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'still overloaded', api_error_status: 529 }));
            const result = await resultPromise;

            expect(result).toEqual({
                status: 'failed', envelopeId: envelope.id, response: null, sessionId: 'sess-1', contextUsagePercent: 0, error: expect.objectContaining({ message: 'still overloaded' }),
            });
            expect(h.journal.byKind('turn_failed')).toEqual([
                { type: 'turn_failed', at: expect.any(Date), envelopeId: envelope.id, kind: 'discord', error: 'still overloaded' },
            ]);
        });

        it('a rate_limited error waits exactly retryAfterMs on the clock before resubmitting', async () => {
            const h = build();
            await openWith(h);
            const resultPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'slow down', api_error_status: 429 }));
            flushMicrotasks();

            h.clock.advance(4999);
            expect(turnPrompts(h.instances[0])).toHaveLength(1);
            h.clock.advance(1);
            flushMicrotasks();
            expect(turnPrompts(h.instances[0])).toHaveLength(2);

            h.instances[0].emit(frames.resultSuccess());
            const result = await resultPromise;
            expect(result.status).toBe('completed');
        });

        it('a permanent error journals turn_failed immediately with no resubmission, and clears the submit()\'s AbortSignal listener', async () => {
            const h = build();
            await openWith(h);
            const envelope = discordEnvelope();
            const controller = new AbortController();
            const removeSpy = jest.spyOn(controller.signal, 'removeEventListener');
            const resultPromise = h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1'), signal: controller.signal });
            flushMicrotasks();

            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'bad request', api_error_status: 400 }));
            const result = await resultPromise;

            expect(result).toMatchObject({ status: 'failed', response: null, error: expect.objectContaining({ message: 'bad request' }) });
            expect(turnPrompts(h.instances[0])).toHaveLength(1);
            expect(h.journal.byKind('turn_completed')).toEqual([]);
            expect(h.journal.byKind('turn_failed')).toEqual([
                { type: 'turn_failed', at: expect.any(Date), envelopeId: envelope.id, kind: 'discord', error: 'bad request' },
            ]);
            // failTurn clears the abort listener — a long-lived signal must not keep retaining a
            // settled turn's callback.
            expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
        });

        it('a non-success result the SDK did not flag is_error, on a turn nobody interrupted, resolves status failed and journals a reply-less turn_completed', async () => {
            const h = build();
            await openWith(h);
            const envelope = discordEnvelope();
            const resultPromise = h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.instances[0].emit(frames.resultInterrupted({ is_error: false, errors: ['tool loop aborted'] }));
            const result = await resultPromise;

            expect(result).toEqual({
                status: 'failed', envelopeId: envelope.id, response: null, sessionId: 'sess-1', contextUsagePercent: 0, error: expect.objectContaining({ message: 'tool loop aborted' }),
            });
            expect(turnPrompts(h.instances[0])).toHaveLength(1);
            expect(h.journal.byKind('turn_completed')).toEqual([
                {
                    type: 'turn_completed', at: expect.any(Date), envelopeId: envelope.id, kind: 'discord',
                },
            ]);
            expect(h.journal.byKind('turn_failed')).toEqual([]);
        });

        it('a retryable classification with retryAfterMs 0 resubmits immediately, with no clock advance needed', async () => {
            const classifyError = (): ErrorClassification => ({ category: 'rate_limited', retryAfterMs: 0, message: 'immediate retry' });
            const h = build({ classifyError });
            await openWith(h);
            const resultPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'retry me', api_error_status: 429 }));
            flushMicrotasks();

            expect(turnPrompts(h.instances[0])).toHaveLength(2); // resubmitted with no clock.advance() call

            h.instances[0].emit(frames.resultSuccess());
            const result = await resultPromise;
            expect(result.status).toBe('completed');
        });

        it('an abort that fires during the retry backoff window withdraws the item instead of letting the stale retry run', async () => {
            const h = build();
            await openWith(h);
            const controller = new AbortController();
            const envelope = discordEnvelope();
            const resultPromise = h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1'), signal: controller.signal });
            flushMicrotasks();

            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'overloaded', api_error_status: 529 }));
            flushMicrotasks();
            // Waiting out the backoff timer: not the current turn (currentTurn is null between
            // turns) and not in pendingQueue (scheduleRetry holds it on clock.setTimer instead).
            expect(turnPrompts(h.instances[0])).toHaveLength(1);

            controller.abort();
            flushMicrotasks();

            const result = await resultPromise;
            expect(result).toMatchObject({ status: 'withdrawn', response: null, cancellationSource: 'caller_signal' });

            // The stale retry timer still fires, but must not resubmit the withdrawn envelope.
            h.clock.advance(FAST_RETRY_POLICY.baseDelayMs);
            flushMicrotasks();
            expect(turnPrompts(h.instances[0])).toHaveLength(1);
        });

        /** Submits an envelope and ends its turn with a retryable error, leaving it waiting out its backoff. `outcome` is its result, or the error it was rejected with. */
        function submitIntoBackoff(h: Harness, signal?: AbortSignal): { outcome: Promise<unknown> } {
            const outcome = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1'), signal })
                .catch((error: unknown) => error);
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'overloaded', api_error_status: 529 }));
            flushMicrotasks();
            return { outcome };
        }

        it('shutdown rejects every turn waiting out its retry backoff in order, clears its abort listener and leaves no retry timer', async () => {
            const h = build();
            await openWith(h);
            const controller = new AbortController();
            const removeSpy = jest.spyOn(controller.signal, 'removeEventListener');
            const settled: string[] = [];
            const first = submitIntoBackoff(h, controller.signal);
            const second = submitIntoBackoff(h);
            void second.outcome.then(() => settled.push('second'));
            void first.outcome.then(() => settled.push('first'));
            expect(h.clock.pending()).toBe(2);

            await h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });

            expect(await first.outcome).toEqual(new SessionError('Conductor is shutting down'));
            expect(await second.outcome).toEqual(new SessionError('Conductor is shutting down'));
            expect(settled).toEqual(['first', 'second']);
            expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
            expect(h.clock.pending()).toBe(0);
            expect(turnPrompts(h.instances[0])).toHaveLength(2);
        });

        it('an abandoned reopen rejects a turn waiting out its retry backoff and cancels the timer, which would otherwise throw with no session to run on', async () => {
            const h = build();
            await openWith(h);
            const { outcome } = submitIntoBackoff(h);

            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.instances[1].fail(new Error('resume also failed'));
            flushMicrotasks();
            h.instances[2].fail(new Error('fresh open also failed'));
            flushMicrotasks();

            expect(await outcome).toEqual(new Error('fresh open also failed'));
            expect(h.clock.pending()).toBe(0);
            expect(() => {
                h.clock.advance(FAST_RETRY_POLICY.baseDelayMs);
            }).not.toThrow();
            // Nothing of the abandoned retry is left for a later shutdown to settle.
            await h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });
            expect(h.conductor.status()).toMatchObject({ lifecycle: 'closed', queueLength: 0 });
        });

        it('a retryable error that arrives during the shutdown grace period fails the turn with that error instead of scheduling a retry', async () => {
            const h = build();
            await openWith(h);
            const envelope = discordEnvelope();
            const outcome = h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            const shutdown = h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });
            flushMicrotasks();

            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'overloaded', api_error_status: 529 }));
            await shutdown;

            await expect(outcome).resolves.toMatchObject({
                status: 'failed', envelopeId: envelope.id, response: null, error: expect.objectContaining({ message: 'overloaded' }),
            });
            expect(h.journal.byKind('turn_failed')).toEqual([
                { type: 'turn_failed', at: expect.any(Date), envelopeId: envelope.id, kind: 'discord', error: 'overloaded' },
            ]);
            expect(h.clock.pending()).toBe(0);
        });

        it('a retry already running when shutdown begins still settles with its own reply, while one still in backoff is rejected', async () => {
            const h = build();
            await openWith(h);
            const running = submitIntoBackoff(h);
            h.clock.advance(FAST_RETRY_POLICY.baseDelayMs - 1);
            // Submitted behind it, so its own backoff ends later than the first one's.
            const waiting = submitIntoBackoff(h);
            h.clock.advance(1);
            flushMicrotasks();
            expect(turnPrompts(h.instances[0])).toHaveLength(3);

            const shutdown = h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess({ result: 'recovered' }));
            await shutdown;

            expect(await running.outcome).toMatchObject({ status: 'completed', response: 'recovered' });
            expect(await waiting.outcome).toEqual(new SessionError('Conductor is shutting down'));
            expect(h.clock.pending()).toBe(0);
        });

        it('a retry whose backoff ends while the session is being reopened runs on the replacement', async () => {
            const h = build();
            await openWith(h);
            const { outcome } = submitIntoBackoff(h);

            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.clock.advance(FAST_RETRY_POLICY.baseDelayMs);
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            expect(turnPrompts(h.instances[1])).toHaveLength(1);

            h.instances[1].emit(frames.resultSuccess({ result: 'recovered' }));
            expect(await outcome).toMatchObject({ status: 'completed', response: 'recovered' });
        });
    });

    describe('one attempt to open a session (#303)', () => {
        const LIMIT_MS = 30_000;
        const TIMED_OUT = 'The session did not start within 30000 ms';

        /** Settles into the outcome of `promise`, readable without waiting for it. */
        function track(promise: Promise<unknown>): { outcome: unknown } {
            const tracked: { outcome: unknown } = { outcome: 'pending' };
            void (async () => {
                try {
                    tracked.outcome = await promise;
                } catch (error) {
                    tracked.outcome = error;
                }
            })();
            return tracked;
        }

        function submitText(h: Harness, text = 'hello'): { outcome: unknown } {
            return track(h.conductor.submit(discordEnvelope({ text }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') }));
        }

        function promptTexts(instance: FakeQuery): unknown[] {
            return turnPrompts(instance).map(prompt => prompt.message.content);
        }

        it('ends its child process and fails when the session does not start within 30 seconds', () => {
            const h = build();
            const opening = track(h.conductor.open());
            flushMicrotasks();
            h.clock.advance(LIMIT_MS - 1);
            flushMicrotasks();
            expect([opening.outcome, h.instances[0].closeCalls]).toEqual(['pending', 0]);

            h.clock.advance(1);
            flushMicrotasks();

            expect(opening.outcome).toEqual(new SessionError(TIMED_OUT));
            expect(h.instances.map(instance => instance.closeCalls)).toEqual([1]);
            expect(h.conductor.status().lifecycle).toBe('failed');
            expect(h.clock.pending()).toBe(0);
        });

        it('stops the time limit once the session has started', async () => {
            const h = build();
            await openWith(h);
            expect(h.clock.pending()).toBe(0);
            h.clock.advance(LIMIT_MS);
            flushMicrotasks();

            expect(h.instances.map(instance => instance.closeCalls)).toEqual([0]);
            expect(h.conductor.status().lifecycle).toBe('open');
        });

        it('opens a fresh session after a resume that never starts, and ignores the late start of the resumed one', () => {
            const h = build();
            h.resumeStore.save('conversation', 'sess-old');
            const opening = track(h.conductor.open());
            flushMicrotasks();
            h.clock.advance(LIMIT_MS);
            flushMicrotasks();
            expect(h.instances.map(instance => instance.closeCalls)).toEqual([1, 0]);

            h.instances[0].emit(frames.init('sess-old'));
            flushMicrotasks();
            expect(opening.outcome).toBe('pending');
            // The fresh attempt has 30 seconds of its own.
            h.clock.advance(LIMIT_MS - 1);
            h.instances[1].emit(frames.init('sess-new'));
            flushMicrotasks();

            expect(opening.outcome).toEqual({ sessionId: 'sess-new', resumed: false, lostTasks: [] });
            expect(h.journal.byKind('session_opened')).toEqual([
                { type: 'session_opened', at: expect.any(Date), role: 'conversation', sessionId: 'sess-new', outcome: 'resume_fallback', cause: 'boot' },
            ]);
            expect(h.resumeStore.load('conversation')).toBe('sess-new');
            expect(h.clock.pending()).toBe(0);
        });

        it('ends the child of an attempt whose stream stops before the session starts', () => {
            const h = build();
            const opening = track(h.conductor.open());
            flushMicrotasks();
            h.instances[0].end();
            flushMicrotasks();

            expect(opening.outcome).toEqual(new SessionError('Session closed before it opened'));
            expect(h.instances[0].closeCalls).toBe(1);
            expect(h.clock.pending()).toBe(0);
        });

        it.each([
            ['a crash', (h: Harness): void => { h.instances[0].fail(new Error('worker crashed')); }],
            ['a requested reopen', (h: Harness): void => { h.conductor.requestReopen('an identity change'); }],
        ])('gives up after %s when neither replacement starts, and rejects the work that waited', async (_name, takeAway) => {
            const onSessionLost = jest.fn();
            const h = build({ onSessionLost });
            await openWith(h);
            takeAway(h);
            flushMicrotasks();
            const waiting = submitText(h);
            h.clock.advance(LIMIT_MS);
            flushMicrotasks();
            expect(waiting.outcome).toBe('pending');
            h.clock.advance(LIMIT_MS);
            flushMicrotasks();

            expect(waiting.outcome).toEqual(new SessionError(TIMED_OUT));
            expect(h.instances.map(instance => instance.closeCalls)).toEqual([1, 1, 1]);
            expect(onSessionLost).toHaveBeenCalledTimes(1);
            expect(h.clock.pending()).toBe(0);
        });

        it('rejects the turn that a crash interrupted when neither replacement starts', async () => {
            const h = build();
            await openWith(h);
            const running = submitText(h);
            flushMicrotasks();
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.clock.advance(LIMIT_MS);
            flushMicrotasks();
            h.clock.advance(LIMIT_MS);
            flushMicrotasks();

            expect(running.outcome).toEqual(new SessionError(TIMED_OUT));
        });

        it('starts no reopen after giving up, although one is requested', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.instances[1].fail(new Error('resume failed'));
            flushMicrotasks();
            h.instances[2].fail(new Error('fresh open failed'));
            flushMicrotasks();
            h.conductor.requestReopen('an identity change');
            flushMicrotasks();

            expect(h.instances).toHaveLength(3);
            expect(h.conductor.status().lifecycle).toBe('failed');
        });

        it('keeps the session, and only logs, when its id cannot be saved at the start', async () => {
            const h = build();
            const failure = new Error('database is locked');
            h.resumeStore.scriptSaveFailure(failure);

            await expect(openWith(h, 'sess-1')).resolves.toEqual({ sessionId: 'sess-1', resumed: false, lostTasks: [] });
            const turn = submitText(h);
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess({ result: 'answer' }));
            flushMicrotasks();

            expect(turn.outcome).toMatchObject({ status: 'completed', response: 'answer' });
            expect(h.instances.map(instance => instance.closeCalls)).toEqual([0]);
            expect(h.logger.error.mock.calls).toEqual([[{ error: failure }, 'Could not save the session id; the next start may resume an older session']]);
        });

        it('keeps the replacement when its id cannot be saved, and runs the turn that waited for it', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            h.resumeStore.scriptSaveFailure(new Error('database is locked'));
            const turn = submitText(h);
            flushMicrotasks();
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            h.instances[1].emit(frames.resultSuccess({ result: 'answer' }));
            flushMicrotasks();

            expect(turn.outcome).toMatchObject({ status: 'completed', response: 'answer' });
            expect(h.instances.map(instance => instance.closeCalls)).toEqual([1, 0]);
        });

        it('starts one replacement for a session that dies as it starts, and keeps what waited for it', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            const turn = submitText(h, 'the interrupted turn');
            flushMicrotasks();
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            const noticeRead = jest.fn();
            h.conductor.appendWithoutTurn(notificationEnvelope({ text: 'the notice' }), noticeRead);
            h.instances[1].emit(frames.init('sess-1'));
            h.instances[1].fail(new Error('the replacement died at once'));
            flushMicrotasks();
            expect(h.instances).toHaveLength(3);
            expect(h.conductor.status().lifecycle).toBe('reopening');

            h.instances[2].emit(frames.init('sess-1'));
            flushMicrotasks();
            expect(promptTexts(h.instances[2])).toEqual([[{ type: 'text', text: 'the notice' }], [{ type: 'text', text: 'the interrupted turn' }]]);
            h.instances[2].emit(frames.resultSuccess({ result: 'answer' }));
            flushMicrotasks();
            expect(turn.outcome).toMatchObject({ status: 'completed', response: 'answer' });
        });

        it('drops what a session still sends after it was replaced', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            h.conductor.requestReopen('an identity change');
            flushMicrotasks();
            h.instances[0].emit(frames.assistantText('too late'));
            flushMicrotasks();
            expect(h.conductor.status().turn).toBeNull();

            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            h.instances[0].emit(frames.assistantText('later still'));
            flushMicrotasks();
            expect(h.conductor.status().turn).toBeNull();
            expect(h.ledgerStore.get().turn).toBeNull();
        });

        it.each([
            ['a wake', (h: Harness): void => { h.conductor.adoptWakeTurn({ taskId: 'task-1', toolUseId: 'tool-1', summary: 'photos done' }); }],
            ['a peer message', (h: Harness): void => { h.conductor.adoptPeerTurn(peerEnvelope()); }],
        ])('forgets %s that the replaced session announced and never started', async (_name, announce) => {
            const h = build();
            await openWith(h, 'sess-1');
            announce(h);
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            h.instances[1].emit(frames.assistantText('something else'));
            flushMicrotasks();

            expect(h.conductor.status().turn).toMatchObject({ kind: 'notification', envelopeId: undefined });
        });

        it('starts a queued turn, and a requested reopen, while a usage query is unanswered', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            h.instances[0].deferContextUsage();
            const first = submitText(h, 'one');
            const second = track(h.conductor.submit(catchupEnvelope({ text: 'two' }), { priority: 'normal' }));
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess({ result: 'answer one' }));
            flushMicrotasks();
            expect(first.outcome).toMatchObject({ status: 'completed', response: 'answer one' });
            expect(promptTexts(h.instances[0])).toEqual([[{ type: 'text', text: 'one' }], [{ type: 'text', text: 'two' }]]);

            h.conductor.requestReopen('an identity change');
            h.instances[0].emit(frames.resultSuccess({ result: 'answer two' }));
            flushMicrotasks();
            expect(second.outcome).toMatchObject({ status: 'completed', response: 'answer two' });
            expect(h.instances).toHaveLength(2);
        });

        it('ignores a usage answer that arrives after its session was replaced', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            const usage = h.instances[0].deferContextUsage();
            submitText(h);
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess({ result: 'answer' }));
            flushMicrotasks();
            h.conductor.requestReopen('an identity change');
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            usage.resolve(frames.contextUsage({ percentage: 95 }));
            flushMicrotasks();

            expect(h.ledgerStore.get().context.percentage).toBe(0);
            expect(promptTexts(h.instances[1])).toEqual([]);
        });

        it.each([
            ['the usage answer', 'context_usage_polled', []],
            ['the start of a compaction', 'compaction_started', ['session-replaced']],
        ] as const)('starts no /compact turn when a listener to %s requests a reopen, and runs the next turn on the replacement', async (_name, eventType, failures) => {
            const h = build();
            await openWith(h, 'sess-1');
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 95 }));
            h.ledgerStore.subscribe((_ledger, event) => {
                if(event.type === eventType) {
                    h.conductor.requestReopen('an identity change');
                }
            });
            submitText(h, 'one');
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess({ result: 'answer' }));
            flushMicrotasks();
            expect(h.instances).toHaveLength(2);
            expect(h.conductor.status().turn).toBeNull();
            expect(h.journal.byKind('compaction_started')).toEqual([]);
            expect(h.journal.byKind('compaction_failed').map(entry => entry.error)).toEqual([...failures]);
            expect(h.logger.warn.mock.calls.map(([fields]) => (fields as { error: Error }).error.message)).toEqual(failures.map(() => 'Conductor has no active session'));

            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            expect(h.clock.pending()).toBe(0); // no time limit of the compaction that never ran
            const next = submitText(h, 'two');
            flushMicrotasks();
            h.instances[1].emit(frames.resultSuccess({ result: 'answer two' }));
            flushMicrotasks();
            expect(promptTexts(h.instances[1])).toEqual([[{ type: 'text', text: 'two' }]]);
            expect(next.outcome).toMatchObject({ status: 'completed', response: 'answer two' });
        });

        it('ignores a usage answer, a frame and an acknowledgement that arrive after shutdown', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            const usage = h.instances[0].deferContextUsage();
            submitText(h);
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess({ result: 'answer' }));
            flushMicrotasks();
            await h.conductor.shutdown({ turnWaitMs: 1000, deadlineMs: 5000 });
            const ledger = h.ledgerStore.get();
            const entries = [...h.journal.entries()];
            expect(entries.at(-1)?.type).toBe('shutdown');

            usage.resolve(frames.contextUsage({ percentage: 95 }));
            h.instances[0].emit(frames.assistantText('too late'));
            h.instances[0].emitAck(h.instances[0].consumedPrompts[0], { total_cost_usd: 7 });
            flushMicrotasks();

            expect(h.ledgerStore.get()).toBe(ledger);
            expect(h.journal.entries()).toEqual(entries);
            expect(h.instances[0].closeCalls).toBe(1);
        });

        it('ends the silent child of a crash reopen and rejects the interrupted turn as soon as shutdown begins', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            const running = submitText(h);
            flushMicrotasks();
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            expect(running.outcome).toBe('pending');

            await h.conductor.shutdown({ turnWaitMs: 1000, deadlineMs: 5000 });

            expect(running.outcome).toEqual(new SessionError('Conductor is shutting down'));
            expect(h.instances.map(instance => instance.closeCalls)).toEqual([1, 1]);
            expect(h.clock.pending()).toBe(0);
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            expect(h.instances.map(instance => instance.closeCalls)).toEqual([1, 1]);
            expect(h.journal.byKind('session_opened')).toHaveLength(1);
        });

        it('lets a turn that a crash interrupted finish when it runs on the replacement as shutdown begins', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            const running = submitText(h);
            flushMicrotasks();
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            const stopping = h.conductor.shutdown({ turnWaitMs: 1000, deadlineMs: 5000 });
            flushMicrotasks();
            expect(h.instances[1].closeCalls).toBe(0);
            h.instances[1].emit(frames.resultSuccess({ result: 'answer' }));
            await stopping;

            expect(running.outcome).toMatchObject({ status: 'completed', response: 'answer' });
            expect(h.instances[1].closeCalls).toBe(1);
        });

        it('records no session when a listener to its first frame begins the shutdown', async () => {
            const h = build();
            h.conductor.subscribeTurn(() => {
                void h.conductor.shutdown({ turnWaitMs: 1000, deadlineMs: 5000 });
            });
            const opening = track(h.conductor.open());
            flushMicrotasks();
            h.instances[0].emit(frames.init('sess-1'));
            await flushShutdown();

            expect(opening.outcome).toEqual(new SessionError('Conductor is shutting down; the session was not opened'));
            expect(h.instances[0].closeCalls).toBe(1);
            expect(h.journal.entries().map(entry => entry.type)).toEqual(['shutdown']);
            expect(h.resumeStore.load('conversation')).toBeUndefined();
        });
    });

    describe('what the log shows of the conductor\'s own failures (#276)', () => {
        const shown = (...errors: unknown[]): unknown[] => errors.map(error => (printedError(error) as { message?: string }).message);

        async function failureOf(promise: Promise<unknown>): Promise<unknown> {
            try {
                return await promise;
            } catch (error) {
                return error;
            }
        }

        async function submitted(h: Harness): Promise<{ outcome: Promise<unknown> }> {
            await openWith(h);
            const outcome = failureOf(h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') }));
            flushMicrotasks();
            return { outcome };
        }

        it('shows why a message was refused before the open and during the shutdown', async () => {
            const h = build();
            const early = await failureOf(h.conductor.submit(discordEnvelope(), { priority: 'urgent' }));
            const { outcome } = await submitted(h);
            const queued = failureOf(h.conductor.submit(catchupEnvelope(), { priority: 'normal' }));
            const shutdown = h.conductor.shutdown({ turnWaitMs: 1000, deadlineMs: 2000 });
            const late = await failureOf(h.conductor.submit(discordEnvelope(), { priority: 'urgent' }));

            expect(shown(early, await queued, late)).toEqual(['Conductor is not open', 'Conductor is shutting down', 'Conductor is shutting down']);
            h.instances[0].emit(frames.resultSuccess());
            await outcome;
            await shutdown;
        });

        it('shows why an open failed: the shutdown, an end without a reason, or the time limit', async () => {
            const [stopped, ended, slow] = [build(), build(), build()];
            const failures = [stopped, ended, slow].map(h => failureOf(h.conductor.open()));
            flushMicrotasks();
            const shutdown = stopped.conductor.shutdown({ turnWaitMs: 1, deadlineMs: 2 });
            ended.instances[0].fail(undefined);
            slow.clock.advance(30_000);

            expect(shown(...await Promise.all(failures))).toEqual([
                'Conductor is shutting down; the session was not opened', 'Session closed before it opened', 'The session did not start within 30000 ms',
            ]);
            await shutdown;
        });

        it('shows that a boot bundle took too long', async () => {
            const h = build({ buildBootBundle: jest.fn(() => deferred<string>().promise) });
            const opening = h.conductor.open();
            flushMicrotasks();
            h.clock.advance(10_000);
            flushMicrotasks();
            h.instances[0].emit(frames.init('sess-1'));
            await opening;

            expect(h.logger.warn.mock.calls.map(args => printedLine('warn', ...args))).toEqual([expect.stringContaining('Boot bundle build did not finish within 10000 ms')]);
        });

        it('shows that a turn failed because its session sent nothing', async () => {
            const h = build();
            const { outcome } = await submitted(h);
            h.clock.advance(30 * 60 * 1000);

            const { error } = await outcome as { error: Error };
            expect(shown(error)).toEqual(['The session sent nothing for this turn for 30 minutes']);
        });

        it('never shows a reason that the SDK gave as a string', async () => {
            const h = build();
            const failure = failureOf(h.conductor.open());
            flushMicrotasks();
            h.instances[0].fail('PRIVATE');

            const error = await failure;
            expect(error).toEqual(new Error('PRIVATE'));
            expect(JSON.stringify(printedError(error))).not.toContain('PRIVATE');
        });
    });

    describe('mid-life generator throw', () => {
        it('a mid-life close observed after shutdown has begun is a no-op — no reopen attempt', async () => {
            const h = build();
            await openWith(h);

            await h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });

            h.instances[0].fail(new Error('crash after shutdown'));
            flushMicrotasks();

            expect(h.instances).toHaveLength(1);
            expect(h.logger.error).not.toHaveBeenCalledWith(expect.objectContaining({ error: expect.any(Error) }), expect.stringContaining('reopening'));
        });

        it('a crash while shutdown waits for the running turn: the shutdown settles that turn, and nothing is reopened', async () => {
            const h = build();
            await openWith(h);
            const reply = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            const stopping = h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });
            h.instances[0].fail(new Error('killed together with the host'));
            flushMicrotasks();
            h.clock.advance(120_000);
            await stopping;

            await expect(Promise.race([reply, 'never settled'])).resolves.toMatchObject({ status: 'interrupted', cancellationSource: 'shutdown' });
            expect(h.logger.error).not.toHaveBeenCalled();
            expect(h.instances).toHaveLength(1);
        });

        it('a mid-life crash while a human-wait escalation timer is armed clears the timer, not leaving it dangling', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].emit(frames.assistantText('thinking out loud'));
            flushMicrotasks();

            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            // The escalation timer (10s target) is now armed but has not fired; so is the turn's silence limit.
            expect(h.clock.pending()).toBe(2);

            h.instances[0].fail(new Error('worker crashed mid-notification'));
            flushMicrotasks();
            expect(h.clock.pending()).toBe(1); // only the replacement's time limit

            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            expect(h.clock.pending()).toBe(1); // only the silence limit of the queued message's own turn
            h.instances[1].emit(frames.resultSuccess());
        });

        it('reopens with resume, and resubmits the in-flight envelope', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            const envelope = discordEnvelope();
            const resultPromise = h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            const crash = new Error('worker crashed');
            h.instances[0].fail(crash);
            flushMicrotasks();

            expect(h.instances).toHaveLength(2);
            expect(h.logger.error).toHaveBeenCalledWith({ error: crash }, 'Session ended unexpectedly; reopening');
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();

            expect(h.journal.byKind('session_opened')).toEqual([
                { type: 'session_opened', at: expect.any(Date), role: 'conversation', sessionId: 'sess-1', outcome: 'fresh', cause: 'boot' },
                { type: 'session_opened', at: expect.any(Date), role: 'conversation', sessionId: 'sess-1', outcome: 'resumed', cause: 'crash_reopen' },
            ]);
            expect(turnPrompts(h.instances[1])).toHaveLength(1);

            h.instances[1].emit(frames.resultSuccess());
            const result = await resultPromise;
            expect(result.envelopeId).toBe(envelope.id);
        });

        it('a second consecutive throw during reopen falls back to a fresh session', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.instances[1].fail(new Error('resume also failed'));
            flushMicrotasks();

            expect(h.instances).toHaveLength(3);
            h.instances[2].emit(frames.init('sess-2'));
            flushMicrotasks();

            expect(h.journal.byKind('session_opened').at(-1)).toEqual(
                { type: 'session_opened', at: expect.any(Date), role: 'conversation', sessionId: 'sess-2', outcome: 'resume_fallback', cause: 'crash_reopen' }
            );
        });

        it('an envelope submitted while a reopen is in flight is held, not routed into the orphaned queue', async () => {
            const h = build();
            await openWith(h, 'sess-1');

            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            expect(h.instances).toHaveLength(2);

            const pendingSubmit = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            // Neither the dead instance nor the not-yet-open replacement should have received it —
            // it must wait, held, for the reopen to actually finish.
            expect(turnPrompts(h.instances[0])).toHaveLength(0);
            expect(turnPrompts(h.instances[1])).toHaveLength(0);

            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();

            expect(turnPrompts(h.instances[1])).toHaveLength(1);

            h.instances[1].emit(frames.resultSuccess());
            const result = await pendingSubmit;
            expect(result.status).toBe('completed');
        });

        it('when both the resume and the fresh-open fallback fail, the in-flight and queued submits are rejected rather than hanging forever, with both AbortSignal listeners cleared', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            const inFlightController = new AbortController();
            const inFlightRemoveSpy = jest.spyOn(inFlightController.signal, 'removeEventListener');
            const inFlight = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1'), signal: inFlightController.signal });
            flushMicrotasks();
            const queuedController = new AbortController();
            const queuedRemoveSpy = jest.spyOn(queuedController.signal, 'removeEventListener');
            const queued = h.conductor.submit(discordEnvelope(), { priority: 'normal', signal: queuedController.signal });
            flushMicrotasks();

            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            expect(h.conductor.appendWithoutTurn(notificationEnvelope({ text: 'buffered first' }))).toBe(true);
            expect(h.conductor.appendWithoutTurn(notificationEnvelope({ text: 'buffered second' }))).toBe(true);
            h.instances[1].fail(new Error('resume also failed'));
            flushMicrotasks();
            h.instances[2].fail(new Error('fresh open also failed'));
            flushMicrotasks();

            await expect(inFlight).rejects.toThrow();
            await expect(queued).rejects.toThrow();
            expect(h.logger.error).toHaveBeenCalledWith(expect.objectContaining({ error: expect.any(Error) }), expect.stringContaining('giving up'));
            expect(h.logger.warn).toHaveBeenCalledWith(
                { dropped: 2 },
                'Giving up on a reopen; dropping input the dead session never delivered'
            );
            // rejectAllHeld/the in-flight-item rejection path both clear their AbortSignal
            // listener — a long-lived signal must not keep retaining a settled item's callback.
            expect(inFlightRemoveSpy).toHaveBeenCalledWith('abort', expect.any(Function));
            expect(queuedRemoveSpy).toHaveBeenCalledWith('abort', expect.any(Function));

            // The conductor must not silently accept further work once it has given up.
            await expect(h.conductor.submit(discordEnvelope(), { priority: 'urgent' })).rejects.toThrow('not open');
        });

        it('rejects every queued submit with an Error and clears the AbortSignal listener of each, not only the first', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            const inFlight = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            const controllers = [new AbortController(), new AbortController()];
            const removeSpies = controllers.map(controller => jest.spyOn(controller.signal, 'removeEventListener'));
            const queued = controllers.map(controller => h.conductor.submit(discordEnvelope(), { priority: 'normal', signal: controller.signal }));
            flushMicrotasks();

            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.instances[1].fail(new Error('resume also failed'));
            flushMicrotasks();
            h.instances[2].fail(new Error('fresh open also failed'));
            flushMicrotasks();

            const failures = await Promise.all(queued.map(promise => promise.catch((error: unknown) => error)));
            await inFlight.catch(() => undefined);
            expect(failures).toEqual([expect.any(Error), expect.any(Error)]);
            expect(failures.map(failure => (failure as Error).message)).toEqual(['fresh open also failed', 'fresh open also failed']);
            for(const removeSpy of removeSpies) {
                expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
            }
        });

        /** A conductor whose options builder throws `thrown` for the second and third query: both attempts of the first reopen. */
        function buildWithFailingReopens(thrown: unknown): Harness {
            let builds = 0;
            return build({ buildOptions: () => {
                builds += 1;
                if(builds === 2 || builds === 3) {
                    throw thrown;
                }
                return {};
            } });
        }

        it('normalises a non-Error final reopen failure and can be opened and used again after giving up', async () => {
            const h = buildWithFailingReopens(undefined);
            await openWith(h, 'sess-1');
            const inFlight = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.instances[0].fail(new Error('worker crashed'));
            await expect(inFlight).rejects.toThrow('Conductor failed to reopen the session');
            expect(h.logger.error).toHaveBeenCalledWith(
                { error: expect.objectContaining({ message: 'Conductor failed to reopen the session' }) },
                'Conductor could not reopen the session after it closed unexpectedly; giving up'
            );

            const reopened = h.conductor.open();
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-1'));
            await expect(reopened).resolves.toEqual({ sessionId: 'sess-1', resumed: true, lostTasks: [] });
            const resultPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[1].emit(frames.resultSuccess());
            await expect(resultPromise).resolves.toMatchObject({ status: 'completed', sessionId: 'sess-1' });
        });

        it.each([
            ['undefined', undefined, new SessionError('Conductor failed to reopen the session')],
            ['an empty string', '', new SessionError('Conductor failed to reopen the session')],
            ['a whitespace-only string', '   ', new Error('   ')],
            ['a non-empty string', 'store exploded', new Error('store exploded')],
        ])('turns a non-Error final reopen failure of %s into the right Error: a plain one when the text is foreign', async (_name, rejection, expected) => {
            const h = buildWithFailingReopens(rejection);
            await openWith(h, 'sess-1');
            const inFlight = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.instances[0].fail(new Error('worker crashed'));
            const failure = await inFlight.catch((error: unknown) => error);

            expect(Object.getPrototypeOf(failure)).toBe(Object.getPrototypeOf(expected));
            expect(failure).toHaveProperty('message', expected.message);
        });
    });

    describe('a session that cannot be replaced (#282)', () => {
        const crash = (h: Harness): void => {
            h.instances[0].fail(new Error('worker crashed'));
        };
        const requestReopen = (h: Harness): void => {
            h.conductor.requestReopen('an identity change');
        };

        /** Opens a session, lets `start` take it away, and fails both attempts to replace it. */
        async function loseSession(h: Harness, start: (h: Harness) => void): Promise<void> {
            await openWith(h, 'sess-1');
            start(h);
            flushMicrotasks();
            h.instances[1].fail(new Error('resume failed'));
            flushMicrotasks();
            h.instances[2].fail(new Error('fresh open failed'));
            flushMicrotasks();
        }

        it.each([
            ['a crash', crash],
            ['a requested reopen', requestReopen],
        ])('reports the loss once after %s, when submits are already refused', async (_name, start) => {
            const lifecycles: string[] = [];
            const h = build({ onSessionLost: () => {
                lifecycles.push(h.conductor.status().lifecycle);
            } });
            await loseSession(h, start);

            expect(lifecycles).toEqual(['failed']);
        });

        it('lets the report shut the conductor down without waiting for a deadline', async () => {
            let shutDown = false;
            const h = build({ onSessionLost: () => {
                void h.conductor.shutdown({ turnWaitMs: 1000, deadlineMs: 5000 }).then(() => {
                    shutDown = true;
                    return undefined;
                });
            } });
            await loseSession(h, crash);
            await flushShutdown();

            expect(shutDown).toBe(true);
            expect(h.conductor.status().lifecycle).toBe('closed');
        });

        it('gives up quietly when nobody listens', async () => {
            const h = build();
            await loseSession(h, crash);

            expect(h.conductor.status().lifecycle).toBe('failed');
        });

        it('reports nothing when the session is replaced', async () => {
            const onSessionLost = jest.fn();
            const h = build({ onSessionLost });
            await openWith(h, 'sess-1');
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.instances[1].fail(new Error('resume failed'));
            flushMicrotasks();
            h.instances[2].emit(frames.init('sess-2'));
            flushMicrotasks();

            expect(h.conductor.status().lifecycle).toBe('open');
            expect(onSessionLost).not.toHaveBeenCalled();
        });

        it('reports nothing when a shutdown has begun', async () => {
            const onSessionLost = jest.fn();
            const h = build({ onSessionLost });
            await openWith(h, 'sess-1');
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            const stopping = h.conductor.shutdown({ turnWaitMs: 1000, deadlineMs: 5000 });
            h.instances[1].fail(new Error('resume failed'));
            await stopping;
            flushMicrotasks();

            expect(h.conductor.status().lifecycle).toBe('closed');
            expect(onSessionLost).not.toHaveBeenCalled();
        });

        it('reports once when a replacement dies as it starts, and its own replacement then fails', async () => {
            const onSessionLost = jest.fn();
            const h = build({ onSessionLost });
            await openWith(h, 'sess-1');
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-1'));
            h.instances[1].fail(new Error('the replacement crashed too'));
            flushMicrotasks();
            h.instances[2].fail(new Error('the resume of the second reopen failed'));
            flushMicrotasks();
            h.instances[3].fail(new Error('the fresh open of the second reopen failed'));
            flushMicrotasks();
            expect(h.instances).toHaveLength(4);

            expect(h.conductor.status().lifecycle).toBe('failed');
            expect(onSessionLost).toHaveBeenCalledTimes(1);
        });
    });

    describe('submit() with canStart (#318)', () => {
        it('is asked when the envelope leaves the queue, not while it waits; a refusal withdraws it and the next one runs', async () => {
            const h = build();
            await openWith(h);
            void h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-A') }), { priority: 'normal' });
            const controller = new AbortController();
            const removeSpy = jest.spyOn(controller.signal, 'removeEventListener');
            const canStart = jest.fn(() => false);
            const refusedEnvelope = discordEnvelope({ channelId: createChannelId('chan-B') });
            const refused = h.conductor.submit(refusedEnvelope, { priority: 'normal', signal: controller.signal, canStart });
            void h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-C') }), { priority: 'normal' });
            flushMicrotasks();
            expect(canStart).not.toHaveBeenCalled();

            h.instances[0].emit(frames.resultSuccess());
            expect(await refused).toEqual({
                status: 'withdrawn', envelopeId: refusedEnvelope.id, response: null, sessionId: 'sess-1', contextUsagePercent: 0, cancellationSource: 'caller_signal',
            });
            flushMicrotasks();

            expect(canStart).toHaveBeenCalledTimes(1);
            expect(removeSpy).toHaveBeenCalledTimes(1);
            expect(turnPrompts(h.instances[0])).toHaveLength(2);
            expect(h.ledgerStore.get().turn).toMatchObject({ channelId: createChannelId('chan-C') });
        });

        it('is asked again before a retry', async () => {
            const h = build();
            await openWith(h);
            const canStart = jest.fn(() => true);
            const resultPromise = h.conductor.submit(discordEnvelope(), { priority: 'normal', canStart });
            flushMicrotasks();
            expect(turnPrompts(h.instances[0])).toHaveLength(1);

            canStart.mockReturnValue(false);
            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'overloaded', api_error_status: 529 }));
            flushMicrotasks();
            h.clock.advance(FAST_RETRY_POLICY.baseDelayMs);

            await expect(resultPromise).resolves.toMatchObject({ status: 'withdrawn' });
            expect(canStart).toHaveBeenCalledTimes(2);
            expect(turnPrompts(h.instances[0])).toHaveLength(1);
        });
    });

    describe('the record of what an interrupted envelope had done (#312)', () => {
        const FIRST_WORK = { thinking: '', text: 'half an answer', pendingToolUse: null };

        /** Submits an envelope whose first attempt wrote `half an answer` and failed, so that it waits out its backoff. */
        async function failedFirstAttempt(options: { canStart?: () => boolean } = {}): Promise<{ h: Harness, controller: AbortController, result: Promise<TurnResult> }> {
            const h = build({ retryPolicy: { ...FAST_RETRY_POLICY, maxAttempts: 3 } });
            await openWith(h);
            const controller = new AbortController();
            const result = h.conductor.submit(discordEnvelope(), { priority: 'urgent', signal: controller.signal, ...options });
            flushMicrotasks();
            h.instances[0].emit(frames.assistantText('half an answer'));
            failAttempt(h);
            return { h, controller, result };
        }

        function failAttempt(h: Harness): void {
            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'overloaded', api_error_status: 529 }));
            flushMicrotasks();
        }

        function interrupt(h: Harness, controller: AbortController): void {
            controller.abort();
            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());
            flushMicrotasks();
        }

        it('comes back when the envelope is withdrawn while it waits for its retry', async () => {
            const { controller, result } = await failedFirstAttempt();

            controller.abort();

            await expect(result).resolves.toMatchObject({ status: 'withdrawn', partialWork: FIRST_WORK });
        });

        it('comes back when canStart refuses the retry', async () => {
            const canStart = jest.fn(() => true);
            const { h, result } = await failedFirstAttempt({ canStart });

            canStart.mockReturnValue(false);
            h.clock.advance(100);

            await expect(result).resolves.toMatchObject({ status: 'withdrawn', partialWork: FIRST_WORK });
        });

        it('outlives a retry that wrote nothing', async () => {
            const { h, controller, result } = await failedFirstAttempt();
            h.clock.advance(100);
            flushMicrotasks();
            failAttempt(h);

            controller.abort();

            expect(turnPrompts(h.instances[0])).toHaveLength(2);
            await expect(result).resolves.toMatchObject({ status: 'withdrawn', partialWork: FIRST_WORK });
        });

        it('comes back when a retry is interrupted before its first word', async () => {
            const { h, controller, result } = await failedFirstAttempt();
            h.clock.advance(100);
            flushMicrotasks();

            interrupt(h, controller);

            await expect(result).resolves.toMatchObject({ status: 'interrupted', partialWork: FIRST_WORK });
        });

        it('is replaced by what the retry wrote', async () => {
            const { h, controller, result } = await failedFirstAttempt();
            h.clock.advance(100);
            flushMicrotasks();
            h.instances[0].emit(frames.assistantToolUse('Bash', {}, 'tool-1'));

            interrupt(h, controller);

            await expect(result).resolves.toMatchObject({
                status: 'interrupted', partialWork: { thinking: '', text: '', pendingToolUse: { name: 'Bash', id: 'tool-1' } },
            });
        });

        it('comes back when the envelope is withdrawn while its crashed session is being replaced', async () => {
            const h = build();
            await openWith(h);
            const controller = new AbortController();
            const result = h.conductor.submit(discordEnvelope(), { priority: 'urgent', signal: controller.signal });
            flushMicrotasks();
            h.instances[0].emit(frames.assistantText('half an answer'));
            flushMicrotasks();
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();

            controller.abort();

            await expect(result).resolves.toMatchObject({ status: 'withdrawn', partialWork: FIRST_WORK });
        });

        it('is absent when no attempt wrote anything', async () => {
            const h = build();
            await openWith(h);
            const controller = new AbortController();
            const result = h.conductor.submit(discordEnvelope(), { priority: 'urgent', signal: controller.signal });
            flushMicrotasks();

            interrupt(h, controller);

            await expect(result).resolves.toMatchObject({ status: 'interrupted', partialWork: undefined });
        });

        it.each([
            ['makes way for the waiting envelope when it wrote nothing', [''], 'discord'],
            ['is first told to Izzy in a note when it wrote something', ['half a thought'], 'continuation'],
            ['is first told to Izzy in a note when an empty message followed what it wrote', ['half a thought', ''], 'continuation'],
        ] as const)('an interrupted turn that nobody submitted %s', async (_name, texts, nextTurn) => {
            const h = build();
            await openWith(h);
            for(const text of texts) {
                h.instances[0].emit(frames.assistantText(text));
            }
            flushMicrotasks();
            expect(h.conductor.status().turn?.kind).toBe('notification');
            void h.conductor.submit(discordEnvelope(), { priority: 'normal' });

            void h.conductor.interruptCurrent();
            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());
            flushMicrotasks();

            expect(h.conductor.status().turn?.kind).toBe(nextTurn);
        });
    });

    describe('submit() with an AbortSignal', () => {
        it('a signal already aborted before submit() is called resolves withdrawn immediately, without ever reaching the SDK', async () => {
            const h = build();
            await openWith(h);
            const controller = new AbortController();
            controller.abort();

            const result = await h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1'), signal: controller.signal });

            expect(result).toMatchObject({ status: 'withdrawn', response: null, cancellationSource: 'caller_signal' });
            expect(turnPrompts(h.instances[0])).toHaveLength(0);
            expect(h.instances[0].interruptCalls).toBe(0);
        });

        it('aborting while the envelope is queued behind a spontaneous notification turn withdraws it without ever arming the human-wait escalation interrupt', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].emit(frames.assistantText('thinking out loud'));
            flushMicrotasks();

            const controller = new AbortController();
            const heldEnvelope = discordEnvelope({ channelId: createChannelId('chan-1') });
            const heldResult = h.conductor.submit(heldEnvelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1'), signal: controller.signal });
            flushMicrotasks();

            controller.abort();
            const result = await heldResult;

            // Withdrawn the instant the signal aborts — no need to wait out the human-wait target
            // that would otherwise (still, independently of this envelope) eventually interrupt
            // the running notification turn.
            // No partialWork: this envelope never reached the SDK.
            expect(result).toEqual({
                status: 'withdrawn', envelopeId: heldEnvelope.id, response: null, sessionId: 'sess-1', contextUsagePercent: 0, cancellationSource: 'caller_signal',
            });
            expect(h.conductor.status().queueLength).toBe(0);

            h.clock.advance(30_000);
            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted()); // closes the spontaneous notification turn
            flushMicrotasks();
        });

        it('aborting while a DIFFERENT channel\'s turn is running withdraws the held envelope and never interrupts that other turn', async () => {
            const h = build();
            await openWith(h);
            const firstResult = h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-A') }), { priority: 'urgent', requestingChannelId: createChannelId('chan-A') });
            flushMicrotasks();

            const controller = new AbortController();
            const heldEnvelope = discordEnvelope({ channelId: createChannelId('chan-B') });
            const heldResult = h.conductor.submit(heldEnvelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-B'), signal: controller.signal });
            flushMicrotasks();

            controller.abort();
            const result = await heldResult;

            expect(result.status).toBe('withdrawn');
            expect(h.instances[0].interruptCalls).toBe(0);

            h.instances[0].emit(frames.resultSuccess());
            await firstResult;
        });

        it('aborting while this envelope\'s own turn is already running interrupts it and resolves status interrupted with cancellationSource caller_signal', async () => {
            const h = build();
            await openWith(h);
            const controller = new AbortController();
            const addSpy = jest.spyOn(controller.signal, 'addEventListener');
            const removeSpy = jest.spyOn(controller.signal, 'removeEventListener');
            const envelope = discordEnvelope({ channelId: createChannelId('chan-1') });
            const resultPromise = h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1'), signal: controller.signal });
            flushMicrotasks();
            expect(h.instances[0].interruptCalls).toBe(0);
            expect(addSpy).toHaveBeenCalledWith('abort', expect.any(Function), { once: true });

            controller.abort();
            flushMicrotasks();
            expect(h.instances[0].interruptCalls).toBe(1);
            expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
            expect(h.logger.debug).toHaveBeenCalledWith(
                { reason: 'submit() signal aborted', source: 'caller_signal' },
                'Conductor requesting interrupt'
            );

            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());
            const result = await resultPromise;

            expect(result).toEqual({
                status: 'interrupted', envelopeId: envelope.id, response: null, partialWork: undefined, sessionId: 'sess-1', contextUsagePercent: 0, cancellationSource: 'caller_signal',
            });
        });

        it('an interrupt caused by another human envelope for the same channel (no signal involved) resolves status interrupted with cancellationSource human_preempt', async () => {
            const h = build();
            await openWith(h);
            const envelope = discordEnvelope({ channelId: createChannelId('chan-1') });
            const firstResult = h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            void h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-1') }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            expect(h.instances[0].interruptCalls).toBe(1);

            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());
            const result = await firstResult;

            expect(result).toEqual({
                status: 'interrupted', envelopeId: envelope.id, response: null, partialWork: undefined, sessionId: 'sess-1', contextUsagePercent: 0, cancellationSource: 'human_preempt',
            });
        });

        it('a signal abort after a human preempt already interrupted the turn keeps human_preempt as the cancellationSource (the first source wins)', async () => {
            const h = build();
            await openWith(h);
            const controller = new AbortController();
            const firstResult = h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-1') }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1'), signal: controller.signal });
            flushMicrotasks();
            void h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-1') }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            controller.abort();
            flushMicrotasks();
            expect(h.instances[0].interruptCalls).toBe(1);

            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());

            await expect(firstResult).resolves.toMatchObject({ status: 'interrupted', cancellationSource: 'human_preempt' });
        });

        it('aborting after the turn has already resolved is a no-op (the listener was already removed)', async () => {
            const h = build();
            await openWith(h);
            const controller = new AbortController();
            const removeSpy = jest.spyOn(controller.signal, 'removeEventListener');
            const resultPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1'), signal: controller.signal });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            const result = await resultPromise;
            expect(result.status).toBe('completed');
            expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));

            expect(() => {
                controller.abort();
            }).not.toThrow();
            expect(h.instances[0].interruptCalls).toBe(0);
        });

        it('contextUsagePercent on a TurnResult reflects the previous turn\'s polled usage, 0 before any poll has ever happened', async () => {
            const h = build();
            await openWith(h);

            const firstPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            const firstOutcome = await firstPromise;
            expect(firstOutcome.contextUsagePercent).toBe(0);
            flushMicrotasks(); // let guard.onTurnEnd()'s poll land on the ledger before the next turn

            h.instances[0].scriptContextUsage({ percentage: 42, totalTokens: 420, maxTokens: 1000 });
            const secondPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            const secondOutcome = await secondPromise;
            expect(secondOutcome.contextUsagePercent).toBe(0); // still the pre-this-turn value; the fresh 42 hasn't been polled yet

            flushMicrotasks();
            const thirdPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            const thirdOutcome = await thirdPromise;
            expect(thirdOutcome.contextUsagePercent).toBe(42);
        });

        it('aborting an envelope queued BEHIND another withdraws exactly that one: the envelope ahead of it still runs next, and the withdrawn envelope never reaches the SDK', async () => {
            const h = build();
            await openWith(h);
            const runningResult = h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-A') }), { priority: 'urgent', requestingChannelId: createChannelId('chan-A') });
            flushMicrotasks();

            // Both queue up behind chan-A's turn: `ahead` lands at index 0, the signal-bearing
            // `behind` at index 1 — the case where "the item's own index" and "the head" differ.
            const aheadEnvelope = discordEnvelope({ channelId: createChannelId('chan-B') });
            const aheadResult = h.conductor.submit(aheadEnvelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-B') });
            flushMicrotasks();

            const controller = new AbortController();
            const behindEnvelope = discordEnvelope({ channelId: createChannelId('chan-C') });
            const behindResult = h.conductor.submit(behindEnvelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-C'), signal: controller.signal });
            flushMicrotasks();
            expect(h.conductor.status().queueLength).toBe(2);

            controller.abort();
            const withdrawn = await behindResult;
            expect(withdrawn).toMatchObject({ status: 'withdrawn', envelopeId: behindEnvelope.id, response: null });
            // Exactly one envelope left the queue — the aborted one. Withdrawing by removing the
            // head instead of the aborted envelope's own index would have dropped `ahead` and left
            // this already-settled envelope queued to run a turn of its own.
            expect(h.conductor.status().queueLength).toBe(1);

            h.instances[0].emit(frames.resultSuccess());
            await runningResult;
            flushMicrotasks();

            expect(h.ledgerStore.get().turn).toMatchObject({ channelId: createChannelId('chan-B') });

            h.instances[0].emit(frames.resultSuccess());
            const aheadOutcome = await aheadResult;
            expect(aheadOutcome.envelopeId).toBe(aheadEnvelope.id);
        });
    });

    describe('interruptCurrent()', () => {
        it('is a no-op when nothing is running', async () => {
            const h = build();
            await openWith(h);

            await h.conductor.interruptCurrent();

            expect(h.instances[0].interruptCalls).toBe(0);
        });

        it('ignored when requestingChannelId does not own the running discord turn', async () => {
            const h = build();
            await openWith(h);
            void h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-1') }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            await h.conductor.interruptCurrent({ requestingChannelId: createChannelId('chan-other') });

            expect(h.instances[0].interruptCalls).toBe(0);
            expect(h.logger.warn).toHaveBeenCalledWith(
                { requestingChannelId: createChannelId('chan-other'), turnChannelId: 'chan-1' },
                'interruptCurrent ignored: requesting channel does not own the running turn'
            );
        });

        it('allows an unscoped interrupt of a channel-owned turn, which settles with cancellationSource interrupt_current', async () => {
            const h = build();
            await openWith(h);
            const submitted = h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-1') }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            const interruptPromise = h.conductor.interruptCurrent({ reason: 'operator requested' });
            flushMicrotasks();

            expect(h.instances[0].interruptCalls).toBe(1);
            expect(h.logger.debug).toHaveBeenCalledWith({ reason: 'operator requested', source: 'interrupt_current' }, 'Conductor requesting interrupt');
            h.instances[0].resolveInterrupt();
            await interruptPromise;
            h.instances[0].emit(frames.resultInterrupted());
            await expect(submitted).resolves.toMatchObject({ status: 'interrupted', cancellationSource: 'interrupt_current' });
        });

        it('allows a channel-scoped interrupt when the running turn itself has no channel', async () => {
            const h = build();
            await openWith(h);
            void h.conductor.submit(catchupEnvelope(), { priority: 'normal' });
            flushMicrotasks();

            const interruptPromise = h.conductor.interruptCurrent({ requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            expect(h.instances[0].interruptCalls).toBe(1);
            h.instances[0].resolveInterrupt();
            await interruptPromise;
        });

        it('interrupts the running turn when the channel matches', async () => {
            const h = build();
            await openWith(h);
            void h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-1') }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            const interruptPromise = h.conductor.interruptCurrent({ requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            expect(h.instances[0].interruptCalls).toBe(1);

            h.instances[0].resolveInterrupt();
            await interruptPromise;
        });

        it('a rejecting handle.interrupt() is logged and does not throw out of interruptCurrent()', async () => {
            const h = build();
            await openWith(h);
            void h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-1') }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            const interruptPromise = h.conductor.interruptCurrent({ requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            const interruptError = new Error('SDK refused the interrupt');
            h.instances[0].rejectInterrupt(interruptError);

            await interruptPromise; // must resolve, not reject, even though the underlying call failed

            expect(h.logger.error).toHaveBeenCalledWith(
                { error: interruptError },
                'Conductor interrupt failed'
            );
        });
    });

    describe('status()', () => {
        it('reports role, sessionId, queue length and the running turn', async () => {
            const h = build();
            expect(h.conductor.status()).toMatchObject({ role: 'conversation', lifecycle: 'new', turn: null });

            await openWith(h, 'sess-status');
            const envelope = discordEnvelope({ authorId: createUserId('user-status') });
            void h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            expect(h.conductor.status()).toMatchObject({
                role: 'conversation', sessionId: 'sess-status', lifecycle: 'open', turn: { kind: 'discord', channelId: createChannelId('chan-1'), envelopeId: envelope.id, authorId: createUserId('user-status') },
            });
        });
    });

    describe('status().lifecycle', () => {
        it('lifecycle: a freshly built conductor is new', () => {
            const h = build();

            expect(h.conductor.status()).toMatchObject({ lifecycle: 'new' });
        });

        it('lifecycle: open() in flight before init is opening, then open once it resolves', async () => {
            const h = build();
            const openPromise = h.conductor.open();
            flushMicrotasks();

            expect(h.conductor.status()).toMatchObject({ lifecycle: 'opening' });

            h.instances[0].emit(frames.init('sess-1'));
            await openPromise;

            expect(h.conductor.status()).toMatchObject({ lifecycle: 'open' });
        });

        it('lifecycle: between system/init and open() finishing it stays opening while submit still rejects as not open', async () => {
            const h = build();
            const openPromise = h.conductor.open();
            flushMicrotasks();
            // An already-aborted signal makes submit a side-effect-free readiness probe: it
            // rejects 'Conductor is not open' before the open finishes, and resolves 'withdrawn'
            // (never queuing anything) once it has.
            const aborted = AbortSignal.abort();
            const samples: Promise<string>[] = [];
            const sample = (): void => {
                const { lifecycle } = h.conductor.status();
                samples.push(h.conductor.submit(discordEnvelope(), { priority: 'normal', signal: aborted })
                    .then(result => `${lifecycle}:${result.status}`)
                    .catch((error: unknown) => `${lifecycle}:${(error as Error).message}`));
            };

            h.instances[0].emit(frames.init('sess-1'));
            sample();
            // ast-grep-ignore: no-test-counted-wait -- takes a sample after each step, so it cannot run them all at once
            for(let i = 0; i < 10; i += 1) {
                // eslint-disable-next-line no-await-in-loop -- samples the projection at every microtask tick of the open's continuations, which is the window under test
                await Promise.resolve();
                sample();
            }
            await openPromise;

            expect(new Set(await Promise.all(samples))).toEqual(new Set(['opening:Conductor is not open', 'open:withdrawn']));
        });

        it('lifecycle: a mid-life crash is reopening until the replacement opens, then open again', async () => {
            const h = build();
            await openWith(h, 'sess-1');

            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            expect(h.conductor.status()).toMatchObject({ lifecycle: 'reopening' });

            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            expect(h.conductor.status()).toMatchObject({ lifecycle: 'open' });
        });

        it('lifecycle: an exhausted reopen is failed, and a later open() moves it back through opening to open', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.instances[1].fail(new Error('resume also failed'));
            flushMicrotasks();
            h.instances[2].fail(new Error('fresh open also failed'));
            flushMicrotasks();

            expect(h.conductor.status()).toMatchObject({ lifecycle: 'failed' });

            const reopened = h.conductor.open();
            flushMicrotasks();
            expect(h.conductor.status()).toMatchObject({ lifecycle: 'opening' });

            h.instances[3].emit(frames.init('sess-1'));
            await reopened;
            expect(h.conductor.status()).toMatchObject({ lifecycle: 'open' });
        });

        it('lifecycle: open() rejecting before its session ever initialised is failed', async () => {
            const h = build();
            const openPromise = h.conductor.open();
            flushMicrotasks();
            h.instances[0].fail(new Error('boom'));
            await expect(openPromise).rejects.toThrow('boom');

            expect(h.conductor.status()).toMatchObject({ lifecycle: 'failed' });
        });

        it('lifecycle: a failed resume is opening (not open) while the fresh fallback is in flight, and failed once that fallback fails too', async () => {
            const h = build();
            h.resumeStore.save('conversation', 'sess-old');
            const openPromise = h.conductor.open();
            flushMicrotasks();
            h.instances[0].fail(new Error('No conversation found'));
            flushMicrotasks();

            expect(h.instances[0].closeCalls).toBe(1);
            expect(h.conductor.status()).toMatchObject({ lifecycle: 'opening' });

            h.instances[1].fail(new Error('fresh fallback failed'));
            await expect(openPromise).rejects.toThrow('fresh fallback failed');

            expect(h.conductor.status()).toMatchObject({ lifecycle: 'failed' });
        });

        it('lifecycle: shutdown() after open is closing at once and closed after it resolves', async () => {
            const h = build();
            await openWith(h);

            const shutdownPromise = h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });
            expect(h.conductor.status()).toMatchObject({ lifecycle: 'closing' });

            await shutdownPromise;
            expect(h.conductor.status()).toMatchObject({ lifecycle: 'closed' });
        });

        it('lifecycle: shutdown() during a crash reopen is closing at once, then closed', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();

            const shutdownPromise = h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });
            expect(h.conductor.status()).toMatchObject({ lifecycle: 'closing' });

            await shutdownPromise;
            expect(h.conductor.status()).toMatchObject({ lifecycle: 'closed' });
        });

        it('lifecycle: shutdown() before any open goes closing then closed', async () => {
            const h = build();

            const shutdownPromise = h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });
            expect(h.conductor.status().lifecycle).toBe('closing');

            await shutdownPromise;
            expect(h.conductor.status().lifecycle).toBe('closed');
        });
    });

    describe('shutdown()', () => {
        /** Records what `promise` settles with, without awaiting it — so a turn that never settles fails its assertion as `undefined` instead of hanging the test (#120). */
        function settledValueOf(promise: Promise<TurnResult>): { value: TurnResult | undefined } {
            const box: { value: TurnResult | undefined } = { value: undefined };
            void promise.then((result) => {
                box.value = result;
                return undefined;
            });
            return box;
        }

        /** Opens a session whose ledger holds a 42% context usage (polled after one completed turn), then starts discord envelope E on chan-1 and streams part of an answer — the turn shutdown will cut off. */
        async function openWithTurnInFlight(h: Harness, signal?: AbortSignal): Promise<{ envelope: DiscordQueryEnvelope, outcome: { value: TurnResult | undefined } }> {
            await openWith(h, 'sess-1');
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 42 }));
            const first = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            await first;
            flushMicrotasks();
            const envelope = discordEnvelope({ channelId: createChannelId('chan-1') });
            const outcome = settledValueOf(h.conductor.submit(envelope, {
                priority: 'urgent', requestingChannelId: createChannelId('chan-1'), ...(signal === undefined ? {} : { signal }),
            }));
            flushMicrotasks();
            h.instances[0].emit(frames.assistantText('half an answer'));
            flushMicrotasks();
            return { envelope, outcome };
        }

        /** The #41 A6 sequence: shutdown's turn wait elapses, its interrupt is acknowledged, and no result frame ever arrives before the close. */
        async function shutdownWithAcknowledgedInterruptAndNoResult(h: Harness): Promise<void> {
            const shutdownPromise = h.conductor.shutdown({ turnWaitMs: 1000, deadlineMs: 5000 });
            flushMicrotasks();
            h.clock.advance(1000);
            flushMicrotasks();
            expect(h.instances[0].interruptCalls).toBe(1);
            h.instances[0].resolveInterrupt();
            await shutdownPromise;
            flushMicrotasks();
        }

        it('with no running turn: journals the shutdown and closes immediately', async () => {
            const h = build();
            await openWith(h);

            await h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });

            expect(h.journal.byKind('shutdown')).toHaveLength(1);
            expect(h.instances[0].closeCalls).toBe(1);
            expect(h.clock.pending()).toBe(0);
        });

        it('with a running turn: waits turnWaitMs, then interrupts, then journals the shutdown and closes', async () => {
            const h = build();
            await openWith(h);
            const submitted = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            const shutdownPromise = h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });
            flushMicrotasks();

            h.clock.advance(59_999);
            expect(h.instances[0].interruptCalls).toBe(0);

            h.clock.advance(1);
            flushMicrotasks();
            expect(h.instances[0].interruptCalls).toBe(1);
            expect(h.logger.debug).toHaveBeenCalledWith(
                { reason: 'shutdown turn-wait elapsed', source: 'shutdown' },
                'Conductor requesting interrupt'
            );

            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());
            await shutdownPromise;
            await expect(submitted).resolves.toMatchObject({ status: 'interrupted', cancellationSource: 'shutdown' });
            flushMicrotasks();

            expect(h.journal.byKind('shutdown')).toHaveLength(1);
            expect(h.instances[0].closeCalls).toBe(1);
            // Whichever settles the turn first — its in-time result frame or shutdown's close (#120) — exactly one row.
            expect(h.journal.byKind('turn_completed')).toHaveLength(1);
        });

        it('honors the caller-supplied turnWaitMs, not a hardcoded or dropped wait — no interrupt until it elapses', async () => {
            const h = build();
            await openWith(h);
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            const shutdownPromise = h.conductor.shutdown({ turnWaitMs: 5000, deadlineMs: 120_000 });
            flushMicrotasks();

            // Flush right after each advance (unlike the test above) so a wait shorter than
            // requested — e.g. a dropped turnWaitMs firing at 0ms — would already show up here.
            h.clock.advance(4999);
            flushMicrotasks();
            expect(h.instances[0].interruptCalls).toBe(0);

            h.clock.advance(1);
            flushMicrotasks();
            expect(h.instances[0].interruptCalls).toBe(1);

            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());
            await shutdownPromise;
        });

        it('clears both shutdown timers when the running turn ends naturally before turnWaitMs', async () => {
            const h = build();
            await openWith(h);
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            const shutdownPromise = h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });
            flushMicrotasks();
            expect(h.clock.pending()).toBe(3); // both, and the turn's silence limit

            h.instances[0].emit(frames.resultSuccess());
            await shutdownPromise;

            expect(h.instances[0].interruptCalls).toBe(0);
            expect(h.clock.pending()).toBe(0);
        });

        it('rejects submit() once shutdown has begun', async () => {
            const h = build();
            await openWith(h);

            const shutdownPromise = h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });
            flushMicrotasks();

            await expect(h.conductor.submit(discordEnvelope(), { priority: 'urgent' })).rejects.toThrow('shutting down');

            await shutdownPromise;
        });

        it('accepts deliveries that start many promise steps after a turn that ended during the shutdown, and after a slow send (#281)', async () => {
            const h = build();
            await openWith(h);
            const deliverLate = async (envelopeId: string): Promise<unknown> => {
                // ast-grep-ignore: no-test-counted-wait -- a fake delivery that takes many steps to start
                for(let step = 0; step < 200; step += 1) {
                    // eslint-disable-next-line no-await-in-loop -- the delivery takes this many steps to start, while the shutdown goes on
                    await Promise.resolve();
                }
                return h.conductor.deliver(envelopeId, async () => {
                    await eventLoopTurn();
                    return { kind: 'committed', disposition: 'sent', channelId: createChannelId('chan-1'), messageIds: ['one'] };
                });
            };
            const answer = async (): Promise<unknown> => {
                const { envelopeId } = await h.conductor.submit(discordEnvelope(), { priority: 'normal' });
                return [await deliverLate(envelopeId), await deliverLate('next')];
            };
            const answered = answer();
            flushMicrotasks();
            const stopping = h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            await stopping;

            await expect(answered).resolves.toEqual([{ outcome: 'committed', disposition: 'sent' }, { outcome: 'committed', disposition: 'sent' }]);
            expect(h.journal.entries().slice(-5).map(entry => entry.type)).toEqual(['turn_completed', 'response_delivered', 'response_delivered', 'session_ended', 'shutdown']);
        });

        it('joins deliveries that register while draining, then refuses new sends after the terminal cut', async () => {
            const h = build();
            await openWith(h);
            const gate = deferred<void>();
            const send = jest.fn(async () => {
                await gate.promise;
                return { kind: 'committed' as const, disposition: 'sent' as const, channelId: createChannelId('chan-1'), messageIds: ['one'] };
            });
            const failure = deferred<never>();
            const rejected = h.conductor.deliver('failed', () => failure.promise);
            const accepted = h.conductor.deliver('first', send);
            const drains = jest.spyOn(Promise, 'allSettled');
            const stopping = h.conductor.shutdown({ turnWaitMs: 1, deadlineMs: 5000 });
            failure.reject(new Error('Discord offline'));
            await expect(rejected).rejects.toThrow('Discord offline');
            flushMicrotasks();
            // The live set passed to the drain now holds only the pending delivery.
            expect([...drains.mock.calls[0][0]]).toHaveLength(1);
            expect(h.instances[0].closeCalls).toBe(0);
            expect(h.journal.byKind('shutdown')).toHaveLength(0);
            const secondGate = deferred<void>();
            const second = h.conductor.deliver('second', async () => {
                await secondGate.promise;
                return { kind: 'committed', disposition: 'sent', channelId: createChannelId('chan-1'), messageIds: ['two'] };
            });
            gate.resolve();
            await expect(accepted).resolves.toEqual({ outcome: 'committed', disposition: 'sent' });
            flushMicrotasks();
            expect(h.journal.byKind('shutdown')).toHaveLength(0);
            secondGate.resolve();
            await stopping;
            await expect(second).resolves.toEqual({ outcome: 'committed', disposition: 'sent' });
            expect(h.journal.entries().slice(-4).map(entry => entry.type)).toEqual(['response_delivered', 'response_delivered', 'session_ended', 'shutdown']);
            await expect(h.conductor.deliver('late', send)).resolves.toEqual({ outcome: 'skipped' });
            expect(send).toHaveBeenCalledTimes(1);
            expect(h.logger.warn).toHaveBeenCalledWith({ envelopeId: 'late' }, 'Conductor.deliver: shutdown closed delivery; no marker recorded');
        });

        it('accepts a delivery that starts one turn of the event loop after the end of a slow one', async () => {
            const h = build();
            await openWith(h);
            const gate = deferred<void>();
            const deliver = (id: string): Promise<unknown> => h.conductor.deliver(id, async () => {
                await gate.promise;
                return { kind: 'committed', disposition: 'sent', channelId: createChannelId('chan-1'), messageIds: [id] };
            });
            const slow = deliver('slow');
            const stopping = h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });
            flushMicrotasks();

            gate.resolve();
            const next = eventLoopTurn().then(() => deliver('next'));

            await expect(Promise.all([slow, next])).resolves.toEqual([{ outcome: 'committed', disposition: 'sent' }, { outcome: 'committed', disposition: 'sent' }]);
            await stopping;
            expect(h.journal.entries().slice(-4).map(entry => entry.type)).toEqual(['response_delivered', 'response_delivered', 'session_ended', 'shutdown']);
        });

        it('a delivery that outlives the deadline cannot append after the terminal entries', async () => {
            const h = build();
            await openWith(h);
            const gate = deferred<void>();
            const delivery = h.conductor.deliver('stuck', async () => {
                await gate.promise;
                return { kind: 'committed', disposition: 'sent', channelId: createChannelId('chan-1'), messageIds: ['one'] };
            });
            const stopping = h.conductor.shutdown({ turnWaitMs: 1, deadlineMs: 5000 });
            flushMicrotasks();
            expect(h.journal.byKind('shutdown')).toHaveLength(0);
            h.clock.advance(5000);
            await stopping;
            expect(h.journal.byKind('session_ended')).toHaveLength(1);
            expect(h.journal.byKind('shutdown')).toHaveLength(1);
            gate.resolve();
            await expect(delivery).resolves.toEqual({ outcome: 'skipped' });
            expect(h.logger.warn).toHaveBeenCalledWith({ envelopeId: 'stuck' }, 'Conductor.deliver: shutdown closed delivery; no marker recorded');
            await flushShutdown();
            expect(h.journal.byKind('response_delivered')).toHaveLength(0);
            expect(h.journal.byKind('shutdown')).toHaveLength(1);
        });

        it('a delivery that starts just before the deadline does not open the shutdown to later ones again', async () => {
            const h = build();
            await openWith(h);
            const stopping = h.conductor.shutdown({ turnWaitMs: 1, deadlineMs: 5000 });
            flushMicrotasks();
            const gate = deferred<SendOutcome>();
            const slow = h.conductor.deliver('slow', () => gate.promise);
            h.clock.advance(5000);
            await stopping;
            await flushShutdown();

            const send = jest.fn();
            await expect(h.conductor.deliver('late', send)).resolves.toEqual({ outcome: 'skipped' });
            expect(send).not.toHaveBeenCalled();
            gate.resolve({ kind: 'skipped', reason: 'no-response' });
            await expect(slow).resolves.toEqual({ outcome: 'skipped' });
            await flushShutdown();
        });

        it('a hard deadline forces close even if the turn never ends and interrupt never resolves', async () => {
            const h = build();
            await openWith(h);
            const submitted = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            const shutdownPromise = h.conductor.shutdown({ turnWaitMs: 1000, deadlineMs: 5000 });
            flushMicrotasks();
            h.clock.advance(1000);
            flushMicrotasks();
            expect(h.instances[0].interruptCalls).toBe(1);
            // interrupt() never resolves and the turn never ends — only the deadline can save us.

            const outcome = settledValueOf(submitted);
            h.clock.advance(4000);
            await shutdownPromise;
            flushMicrotasks();

            expect(h.instances[0].closeCalls).toBe(1);
            expect(h.journal.byKind('session_ended')).toHaveLength(1);
            expect(h.journal.byKind('shutdown')).toHaveLength(1);
            h.instances[0].resolveInterrupt();
            flushMicrotasks();
            expect(h.journal.byKind('shutdown')).toHaveLength(1);
            expect(outcome.value).toMatchObject({ status: 'interrupted', cancellationSource: 'shutdown' });
        });

        it('rejects everything still waiting in pendingQueue, not just later submits, once shutdown begins', async () => {
            const h = build();
            await openWith(h);
            void h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-1') }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            const queuedPromise = h.conductor.submit(discordEnvelope({ channelId: createChannelId('chan-2') }), { priority: 'urgent', requestingChannelId: createChannelId('chan-2') });
            flushMicrotasks();

            const shutdownPromise = h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });
            flushMicrotasks();

            await expect(queuedPromise).rejects.toThrow('shutting down');

            h.clock.advance(60_000);
            flushMicrotasks();
            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());
            await shutdownPromise;
        });

        it('calling shutdown() a second time while already shutting down is a no-op — exactly one shutdown entry, one close', async () => {
            const h = build();
            await openWith(h);
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            const firstShutdown = h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });
            flushMicrotasks();
            const secondShutdown = h.conductor.shutdown({ turnWaitMs: 1000, deadlineMs: 2000 });
            await secondShutdown; // the second call must resolve immediately, without its own entry or close

            expect(h.journal.byKind('shutdown')).toHaveLength(0); // first shutdown is still waiting on the running turn

            h.clock.advance(60_000);
            flushMicrotasks();
            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());
            await firstShutdown;

            expect(h.journal.byKind('shutdown')).toHaveLength(1);
            expect(h.instances[0].closeCalls).toBe(1);
        });

        it('journals session_ended then shutdown', async () => {
            const h = build();
            await openWith(h, 'sess-1');

            await h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });

            const kinds = h.journal.entries().map(entry => entry.type);
            expect(kinds.indexOf('session_ended')).toBeGreaterThanOrEqual(0);
            expect(kinds.indexOf('session_ended')).toBeLessThan(kinds.indexOf('shutdown'));
            expect(h.journal.byKind('session_ended')).toEqual([{ type: 'session_ended', at: expect.any(Date), sessionId: 'sess-1' }]);
            expect(h.journal.byKind('shutdown')).toEqual([{ type: 'shutdown', at: expect.any(Date) }]);
        });

        it('does not journal session_ended when shutdown() is called before the session ever opened', async () => {
            const h = build();

            await h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });

            expect(h.journal.byKind('session_ended')).toEqual([]);
            expect(h.journal.byKind('shutdown')).toEqual([{ type: 'shutdown', at: expect.any(Date) }]);
        });

        describe('a turn still in flight when shutdown closes the session (#120)', () => {
            it('a turn whose interrupt is acknowledged but whose result frame never arrives settles as interrupted when shutdown closes the session', async () => {
                const h = build();
                const { envelope, outcome } = await openWithTurnInFlight(h);

                await shutdownWithAcknowledgedInterruptAndNoResult(h);

                expect(outcome.value).toEqual({
                    status:              'interrupted',
                    envelopeId:          envelope.id,
                    response:            null,
                    sessionId:           'sess-1',
                    contextUsagePercent: 42,
                    partialWork:         { thinking: '', text: 'half an answer', pendingToolUse: null },
                    cancellationSource:  'shutdown',
                });
                expect(h.journal.byKind('turn_completed').filter(entry => entry.envelopeId === envelope.id)).toEqual([
                    { type: 'turn_completed', at: expect.any(Date), envelopeId: envelope.id, kind: 'discord' },
                ]);
                expect(h.logger.info).toHaveBeenCalledWith(
                    { turnId: envelope.id, kind: 'discord', cancellationSource: 'shutdown' },
                    'Conductor shutdown settled the turn still running as interrupted'
                );
                expect(h.conductor.status().turn).toBeNull();
                expect(h.conductor.status().lifecycle).toBe('closed');
                expect(h.instances[0].closeCalls).toBe(1);
                expect(h.clock.pending()).toBe(0);
            });

            it('the hard deadline settles a turn shutdown never got to interrupt, and leaves no turn-wait timer behind', async () => {
                const h = build();
                const { envelope, outcome } = await openWithTurnInFlight(h);

                const shutdownPromise = h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 5000 });
                flushMicrotasks();
                h.clock.advance(5000);
                await shutdownPromise;
                flushMicrotasks();

                expect(outcome.value).toMatchObject({ status: 'interrupted', envelopeId: envelope.id, cancellationSource: 'shutdown' });
                expect(h.instances[0].interruptCalls).toBe(0);
                expect(h.clock.pending()).toBe(0);
                expect(h.journal.byKind('session_ended')).toHaveLength(1);
                expect(h.journal.byKind('shutdown')).toHaveLength(1);
                expect(h.journal.byKind('turn_completed').filter(entry => entry.envelopeId === envelope.id)).toHaveLength(1);
            });

            it('a turn another source already interrupted keeps that source when shutdown settles it', async () => {
                const h = build();
                const { outcome } = await openWithTurnInFlight(h);
                void h.conductor.interruptCurrent();
                flushMicrotasks();

                await shutdownWithAcknowledgedInterruptAndNoResult(h);

                expect(outcome.value).toMatchObject({ status: 'interrupted', cancellationSource: 'interrupt_current' });
                expect(h.instances[0].interruptCalls).toBe(1);
                expect(h.logger.info).toHaveBeenCalledWith(
                    expect.objectContaining({ cancellationSource: 'interrupt_current' }),
                    'Conductor shutdown settled the turn still running as interrupted'
                );
            });

            it('a bare spontaneous turn in flight at shutdown is dropped without a journal row and its human-wait escalation timer is cleared', async () => {
                const h = build();
                await openWith(h);
                h.instances[0].emit(frames.assistantText('thinking out loud'));
                flushMicrotasks();
                const queued = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
                flushMicrotasks();
                expect(h.clock.pending()).toBe(2); // the escalation, and the turn's silence limit

                const shutdownPromise = h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 1000 });
                await expect(queued).rejects.toThrow('shutting down');
                h.clock.advance(1000);
                await shutdownPromise;
                flushMicrotasks();

                expect(h.conductor.status().lifecycle).toBe('closed');
                expect(h.clock.pending()).toBe(0);
                expect(h.journal.byKind('turn_completed')).toEqual([]);
                expect(h.logger.info).toHaveBeenCalledWith(
                    { turnId: 'notification-0', kind: 'notification', cancellationSource: 'shutdown' },
                    'Conductor shutdown settled the turn still running as interrupted'
                );
            });

            it('shutdown settlement removes the caller\'s abort listener, so a later abort does nothing', async () => {
                const h = build();
                const controller = new AbortController();
                const removeSpy = jest.spyOn(controller.signal, 'removeEventListener');
                const { outcome } = await openWithTurnInFlight(h, controller.signal);

                const shutdownPromise = h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 5000 });
                flushMicrotasks();
                expect(removeSpy).not.toHaveBeenCalled();
                h.clock.advance(5000);
                await shutdownPromise;
                flushMicrotasks();

                expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
                const settled = outcome.value;
                controller.abort();
                flushMicrotasks();
                expect(h.instances[0].interruptCalls).toBe(0);
                expect(outcome.value).toBe(settled);
                expect(settled).toMatchObject({ status: 'interrupted', cancellationSource: 'shutdown' });
            });

            it('an adopted wake turn in flight at shutdown reaches onWakeTurnSettled as interrupted', async () => {
                const onWakeTurnSettled = jest.fn();
                const h = build({ onWakeTurnSettled });
                await openWith(h);
                h.conductor.adoptWakeTurn({ taskId: 'agent-X', toolUseId: 'tool-T', summary: 'done' });
                h.instances[0].emit(frames.assistantText('root wake reply, cut off'));
                flushMicrotasks();
                expect(h.conductor.status().turn).toMatchObject({ kind: 'task' });

                const shutdownPromise = h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 5000 });
                flushMicrotasks();
                h.clock.advance(5000);
                await shutdownPromise;
                flushMicrotasks();

                expect(onWakeTurnSettled).toHaveBeenCalledTimes(1);
                expect(onWakeTurnSettled).toHaveBeenCalledWith(
                    expect.objectContaining({ kind: 'task', text: 'done' }),
                    expect.objectContaining({ status: 'interrupted', response: null, cancellationSource: 'shutdown' })
                );
            });

            it('a result frame arriving after shutdown settled the turn is ignored', async () => {
                const h = build();
                const { envelope, outcome } = await openWithTurnInFlight(h);
                await shutdownWithAcknowledgedInterruptAndNoResult(h);
                const settled = outcome.value;

                h.instances[0].emit(frames.resultInterrupted());
                flushMicrotasks();

                expect(outcome.value).toBe(settled);
                expect(h.journal.byKind('turn_completed').filter(entry => entry.envelopeId === envelope.id)).toHaveLength(1);
            });

            it('a late root assistant frame and result after shutdown open no new turn and journal nothing', async () => {
                const h = build();
                const { outcome } = await openWithTurnInFlight(h);
                await shutdownWithAcknowledgedInterruptAndNoResult(h);
                const settled = outcome.value;
                const rowsAtClose = h.journal.entries().length;

                h.instances[0].emit(frames.assistantText('buffered behind the close'));
                flushMicrotasks();
                expect(h.conductor.status().turn).toBeNull();
                h.instances[0].emit(frames.resultSuccess({ result: 'buffered behind the close' }));
                flushMicrotasks();

                expect(h.conductor.status().turn).toBeNull();
                expect(h.journal.entries()).toHaveLength(rowsAtClose);
                expect(outcome.value).toBe(settled);
            });

            it('a pending wake adoption is not consumed by frames arriving after shutdown settled the running turn', async () => {
                const onWakeTurnSettled = jest.fn();
                const h = build({ onWakeTurnSettled });
                const { outcome } = await openWithTurnInFlight(h);
                h.conductor.adoptWakeTurn({ taskId: 'agent-X', toolUseId: 'tool-T', summary: 'done' });
                await shutdownWithAcknowledgedInterruptAndNoResult(h);
                const rowsAtClose = h.journal.entries().length;

                h.instances[0].emit(frames.assistantText('root wake reply, after the close'));
                flushMicrotasks();
                h.instances[0].emit(frames.resultSuccess({ result: 'root wake reply, after the close' }));
                flushMicrotasks();

                expect(h.conductor.status().turn).toBeNull();
                expect(h.journal.entries()).toHaveLength(rowsAtClose);
                expect(h.journal.byKind('envelope_submitted').filter(entry => entry.kind === 'task')).toEqual([]);
                expect(onWakeTurnSettled).not.toHaveBeenCalled();
                expect(outcome.value).toMatchObject({ status: 'interrupted', cancellationSource: 'shutdown' });
            });
        });
    });

    describe('deliver()', () => {
        it('throws an InvariantViolationError when called before open() has run its boot recovery', async () => {
            const h = build();

            await expect(h.conductor.deliver('env-1', () => Promise.resolve({ kind: 'committed' as const, disposition: 'sent' as const, channelId: createChannelId('chan-1'), messageIds: ['msg-1'] })))
                .rejects.toThrow('Invariant violated in conductor.deliver: called before open() completed its boot recovery, which initialises the delivery guard');
        });

        it('sends, then journals response_delivered, then resolves', async () => {
            const h = build();
            await openWith(h);
            const deliveredAtSend: number[] = [];
            const send = jest.fn(async () => {
                deliveredAtSend.push(h.journal.byKind('response_delivered').length);
                return { kind: 'committed' as const, disposition: 'sent' as const, channelId: createChannelId('chan-1'), messageIds: ['msg-1'] };
            });

            const result = await h.conductor.deliver('env-1', send);

            expect(deliveredAtSend).toEqual([0]);
            expect(result).toEqual({ outcome: 'committed', disposition: 'sent' });
            expect(h.journal.byKind('response_delivered')).toEqual([
                { type: 'response_delivered', at: expect.any(Date), envelopeId: 'env-1', channelId: createChannelId('chan-1'), messageIds: ['msg-1'], disposition: 'sent' },
            ]);
        });

        it('journals queued commitments with queued disposition and no message ids', async () => {
            const h = build();
            await openWith(h);

            const result = await h.conductor.deliver('env-queued', () => Promise.resolve({
                kind: 'committed' as const, disposition: 'queued' as const, channelId: createChannelId('chan-1'), outboxIds: ['outbox-1'],
            }));

            expect(result).toEqual({ outcome: 'committed', disposition: 'queued' });
            expect(h.journal.byKind('response_delivered')).toEqual([
                { type: 'response_delivered', at: expect.any(Date), envelopeId: 'env-queued', channelId: createChannelId('chan-1'), messageIds: [], disposition: 'queued' },
            ]);
        });

        it('returns skipped without journaling or marking the delivery guard', async () => {
            const h = build();
            await openWith(h);
            const send = jest.fn(() => Promise.resolve({ kind: 'skipped' as const, reason: 'no-response' }));

            const result = await h.conductor.deliver('env-skipped', send);

            expect(result).toEqual({ outcome: 'skipped' });
            expect(h.journal.byKind('response_delivered')).toHaveLength(0);
            expect(h.logger.info).toHaveBeenCalledWith(
                { envelopeId: 'env-skipped', reason: 'no-response' },
                'Conductor.deliver: response skipped; not committing delivery'
            );

            const retried = await h.conductor.deliver('env-skipped', send);
            expect(retried).toEqual({ outcome: 'skipped' });
            expect(send).toHaveBeenCalledTimes(2);
        });

        it('a thrown ResponseUnavailableError does not journal or mark delivery', async () => {
            const h = build();
            await openWith(h);
            const send = jest.fn(() => Promise.reject(new ResponseUnavailableError()));

            await expect(h.conductor.deliver('env-unavailable', send)).rejects.toThrow(ResponseUnavailableError);

            expect(h.journal.byKind('response_delivered')).toHaveLength(0);
            const retried = await h.conductor.deliver('env-unavailable', () => Promise.resolve({
                kind: 'committed' as const, disposition: 'sent' as const, channelId: createChannelId('chan-1'), messageIds: ['msg-1'],
            }));
            expect(retried).toEqual({ outcome: 'committed', disposition: 'sent' });
        });

        it('a second deliver() call for the same envelope id skips the send and does not journal again', async () => {
            const h = build();
            await openWith(h);
            const send = jest.fn(() => Promise.resolve({ kind: 'committed' as const, disposition: 'sent' as const, channelId: createChannelId('chan-1'), messageIds: ['msg-1'] }));

            await h.conductor.deliver('env-1', send);
            const second = await h.conductor.deliver('env-1', send);

            expect(send).toHaveBeenCalledTimes(1);
            expect(second).toEqual({ outcome: 'already-committed' });
            expect(h.journal.byKind('response_delivered')).toHaveLength(1);
            expect(h.logger.info).toHaveBeenCalledWith(
                { envelopeId: 'env-1' },
                'Conductor.deliver: envelope already delivered; skipping send'
            );
        });
    });

    describe('boot recovery', () => {
        it('reads a bounded window (24h, not the 30-day journal TTL) so boot recovery cannot scan the whole free-tier-provisioned partition', async () => {
            const h = build();
            const readSinceSpy = jest.spyOn(h.journal, 'readSince');

            await openWith(h);

            expect(readSinceSpy).toHaveBeenCalledWith(0 - 24 * 60 * 60 * 1000);
        });

        it('a readSince() rejection is logged and degrades to an empty-seeded delivery guard rather than rejecting open()', async () => {
            const h = build();
            const recoveryError = new Error('database throttled');
            h.journal.scriptReadSinceFailure(recoveryError);

            await expect(openWith(h)).resolves.toEqual({ sessionId: 'sess-1', resumed: false, lostTasks: [] });

            expect(h.logger.error).toHaveBeenCalledWith(
                { error: recoveryError },
                'Conductor boot recovery failed; opening with an empty-seeded delivery guard'
            );
            const send = jest.fn(() => Promise.resolve({ kind: 'committed' as const, disposition: 'sent' as const, channelId: createChannelId('chan-1'), messageIds: ['msg-1'] }));
            const result = await h.conductor.deliver('Stryker was here', send);
            expect(result).toEqual({ outcome: 'committed', disposition: 'sent' });
        });

        it('a readSince() rejection hands the bundle builder empty recovery lists', async () => {
            const buildBootBundle = jest.fn((_request: BootBundleRequest) => '');
            const h = build({ buildBootBundle });
            h.journal.scriptReadSinceFailure(new Error('database throttled'));

            await openWith(h);

            expect(buildBootBundle.mock.calls).toEqual([[{
                kind: 'fresh', cause: 'boot', lostTasks: [], undelivered: [],
            }]]);
        });

        it('journals task_lost at boot for a task_started with no resolution in the journal window', async () => {
            const h = build();
            h.journal.scriptReadSince([
                { type: 'task_started', at: new Date(0), taskId: 'task-1', description: 'abandoned before restart' },
            ]);

            await openWith(h);

            expect(h.journal.byKind('task_lost')).toEqual([
                { type: 'task_lost', at: expect.any(Date), taskId: 'task-1', description: 'abandoned before restart' },
            ]);
        });

        it('seeds the delivery guard from deliveredEnvelopeIds so deliver() refuses to redeliver', async () => {
            const h = build();
            h.journal.scriptReadSince([
                {
                    type: 'response_delivered', at: new Date(0), envelopeId: 'env-1', channelId: createChannelId('chan-1'), messageIds: ['msg-1'],
                },
            ]);

            await openWith(h);
            const send = jest.fn(() => Promise.resolve({ kind: 'committed' as const, disposition: 'sent' as const, channelId: createChannelId('chan-1'), messageIds: ['msg-2'] }));

            const result = await h.conductor.deliver('env-1', send);

            expect(result).toEqual({ outcome: 'already-committed' });
            expect(send).not.toHaveBeenCalled();
        });

        it('feeds recovery-derived lost task and undelivered-envelope descriptions to buildBootBundle', async () => {
            const buildBootBundle = jest.fn((input: BootBundleRequest) => `lost:${input.lostTasks.join(',')}|undelivered:${input.undelivered.join(',')}`);
            const h = build({
                buildBootBundle,
            });
            h.journal.scriptReadSince([
                { type: 'task_started', at: new Date(0), taskId: 'task-1', description: 'abandoned task' },
                { type: 'envelope_submitted', at: new Date(0), envelopeId: 'env-1', kind: 'discord' },
                { type: 'turn_completed', at: new Date(0), envelopeId: 'env-1', kind: 'discord', responseText: 'an unsent reply' },
            ]);

            await openWith(h);

            expect(buildBootBundle.mock.calls).toEqual([[{
                kind:        'fresh',
                cause:       'boot',
                lostTasks:   ['abandoned task'],
                undelivered: ['an unsent reply'],
            }]]);
            expect(h.instances[0].consumedPrompts).toHaveLength(1);
            expect(handshakeOf(h.instances[0])).toBe('lost:abandoned task|undelivered:an unsent reply');
        });

        it('leaves a reply-less completed turn out of the boot bundle undelivered list while still listing lost tasks', async () => {
            const buildBootBundle = jest.fn((input: BootBundleRequest) => `lost:${input.lostTasks.join(',')}|undelivered:${input.undelivered.join(',')}`);
            const h = build({
                buildBootBundle,
            });
            h.journal.scriptReadSince([
                { type: 'task_started', at: new Date(0), taskId: 'task-1', description: 'abandoned task' },
                { type: 'envelope_submitted', at: new Date(0), envelopeId: 'env-1', kind: 'discord' },
                { type: 'turn_completed', at: new Date(0), envelopeId: 'env-1', kind: 'discord' },
            ]);

            await openWith(h);

            expect(buildBootBundle.mock.calls).toEqual([[{
                kind:        'fresh',
                cause:       'boot',
                lostTasks:   ['abandoned task'],
                undelivered: [],
            }]]);
            expect(handshakeOf(h.instances[0])).toBe('lost:abandoned task|undelivered:');
        });

        it('names a recovered task by its id when its description is empty, in the boot bundle and in the result of open()', async () => {
            const buildBootBundle = jest.fn(() => '');
            const h = build({ buildBootBundle });
            h.journal.scriptReadSince([
                { type: 'task_started', at: new Date(0), taskId: 'task-1', description: 'abandoned task' },
                { type: 'task_started', at: new Date(0), taskId: 'task-empty-description', description: '' },
            ]);

            const opened = await openWith(h);

            expect(buildBootBundle).toHaveBeenCalledWith({
                kind:        'fresh',
                cause:       'boot',
                lostTasks:   ['abandoned task', 'task-empty-description'],
                undelivered: [],
            });
            // The caller cannot find these itself any more: open() has already journaled them as lost.
            expect(opened).toEqual({ sessionId: 'sess-1', resumed: false, lostTasks: ['abandoned task', 'task-empty-description'] });
        });

        it('names the lost tasks also when it falls back from a failed resume to a fresh session', async () => {
            const h = build();
            h.resumeStore.save('conversation', 'sess-old');
            h.journal.scriptReadSince([{ type: 'task_started', at: new Date(0), taskId: 'task-1', description: 'abandoned task' }]);

            const openPromise = h.conductor.open();
            flushMicrotasks();
            h.instances[0].fail(new Error('no conversation found'));
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-new'));

            await expect(openPromise).resolves.toEqual({ sessionId: 'sess-new', resumed: false, lostTasks: ['abandoned task'] });
        });

        it('fills the launch registry from the same journal read, so that a wake for a launch of the previous process keeps its channel', async () => {
            const registry = createTaskLaunchRegistry();
            const h = build({ taskLaunches: registry });
            const readSince = jest.spyOn(h.journal, 'readSince');
            h.journal.scriptReadSince([
                { type: 'task_launched', at: new Date(0), taskId: 'task-1', toolUseId: 'tool-1', toolName: 'Agent', envelopeId: 'env-old', kind: 'discord', channelId: 'chan-old' },
            ]);

            await openWith(h);

            expect(registry.lookup({ taskId: 'task-1', toolUseId: 'tool-1' })?.channelId).toBe(createChannelId('chan-old'));
            expect(readSince).toHaveBeenCalledTimes(1);
        });

        it('a builder that rejects leaves the recovery-seeded delivery guard in place: deliver() still refuses to resend what a prior process sent', async () => {
            const h = build({ buildBootBundle: jest.fn(() => Promise.reject(new Error('task list unavailable'))) });
            h.journal.scriptReadSince([
                {
                    type: 'response_delivered', at: new Date(0), envelopeId: 'env-1', channelId: createChannelId('chan-1'), messageIds: ['msg-1'],
                },
            ]);

            await expect(openWith(h)).resolves.toEqual({ sessionId: 'sess-1', resumed: false, lostTasks: [] });
            expect(handshakeOf(h.instances[0])).toBe('[BOOT] Session opened at 1970-01-01T00:00:00.000Z. No boot context to report. Host handshake — nothing to do, no reply expected.');
            expect(h.logger.error).not.toHaveBeenCalled();

            const send = jest.fn(() => Promise.resolve({ kind: 'committed' as const, disposition: 'sent' as const, channelId: createChannelId('chan-1'), messageIds: ['msg-2'] }));
            await expect(h.conductor.deliver('env-1', send)).resolves.toEqual({ outcome: 'already-committed' });
            expect(send).not.toHaveBeenCalled();
        });
    });

    describe('boot bundle build bound and fallback (#98)', () => {
        const BARE_OPENED_AT_ZERO = '[BOOT] Session opened at 1970-01-01T00:00:00.000Z. No boot context to report. Host handshake — nothing to do, no reply expected.';

        it('a builder that rejects is logged and the open goes ahead with the bare marker', async () => {
            const failure = new Error('task list unavailable');
            const h = build({ buildBootBundle: jest.fn(() => Promise.reject(failure)) });

            await openWith(h);

            expect(handshakeOf(h.instances[0])).toBe(BARE_OPENED_AT_ZERO);
            expect(h.logger.warn).toHaveBeenCalledWith(
                { error: failure, kind: 'fresh', cause: 'boot' },
                'Boot bundle build failed or timed out; opening with the recovery-only fallback'
            );
        });

        it('a builder that throws synchronously is treated like a rejection', async () => {
            const failure = new Error('sync throw');
            const h = build({
                buildBootBundle: jest.fn(() => {
                    throw failure;
                }),
            });

            await openWith(h);

            expect(handshakeOf(h.instances[0])).toBe(BARE_OPENED_AT_ZERO);
            expect(h.logger.warn).toHaveBeenCalledWith(
                { error: failure, kind: 'fresh', cause: 'boot' },
                'Boot bundle build failed or timed out; opening with the recovery-only fallback'
            );
        });

        it('a builder that never settles holds the open until exactly 10 000 ms on the injected clock, then opens with the bare marker and ignores the late result', async () => {
            const late = deferred<string>();
            const h = build({ buildBootBundle: jest.fn(() => late.promise) });

            const openPromise = h.conductor.open();
            flushMicrotasks();
            h.clock.advance(9999);
            flushMicrotasks();
            expect(h.instances).toHaveLength(0);

            h.clock.advance(1);
            flushMicrotasks();
            expect(h.instances).toHaveLength(1);
            expect(handshakeOf(h.instances[0])).toBe('[BOOT] Session opened at 1970-01-01T00:00:10.000Z. No boot context to report. Host handshake — nothing to do, no reply expected.');
            expect(h.logger.warn).toHaveBeenCalledWith(
                { error: new SessionError('Boot bundle build did not finish within 10000 ms'), kind: 'fresh', cause: 'boot' },
                'Boot bundle build failed or timed out; opening with the recovery-only fallback'
            );

            h.instances[0].emit(frames.init('sess-1'));
            await expect(openPromise).resolves.toEqual({ sessionId: 'sess-1', resumed: false, lostTasks: [] });
            late.resolve('too late');
            flushMicrotasks();
            expect(h.instances[0].consumedPrompts).toHaveLength(1);
            expect(h.instances).toHaveLength(1);
        });

        it('a builder that settles in time clears its timeout timer', async () => {
            const h = build({ buildBootBundle: jest.fn(async () => 'in time') });

            const openPromise = h.conductor.open();
            flushMicrotasks();
            expect(h.instances).toHaveLength(1);
            h.instances[0].emit(frames.init('sess-1'));
            await openPromise;
            expect(h.clock.pending()).toBe(0);
        });

        it('a builder that rejects clears its timeout timer too', async () => {
            const h = build({ buildBootBundle: jest.fn(() => Promise.reject(new Error('nope'))) });

            const openPromise = h.conductor.open();
            flushMicrotasks();
            expect(h.instances).toHaveLength(1);
            h.instances[0].emit(frames.init('sess-1'));
            await openPromise;
            expect(h.clock.pending()).toBe(0);
        });

        it('on a rejection the recovery-only fallback renderer gets the same request, and its text becomes the handshake', async () => {
            const renderBootBundleFallback = jest.fn(({ lostTasks }: BootBundleRequest) => `recovery only: ${lostTasks.join(',')}`);
            const h = build({ buildBootBundle: jest.fn(() => Promise.reject(new Error('perch context failed'))), renderBootBundleFallback });
            h.journal.scriptReadSince([
                { type: 'task_started', at: new Date(0), taskId: 'task-1', description: 'abandoned task' },
            ]);

            await openWith(h);

            expect(renderBootBundleFallback.mock.calls).toEqual([[{
                kind: 'fresh', cause: 'boot', lostTasks: ['abandoned task'], undelivered: [],
            }]]);
            expect(handshakeOf(h.instances[0])).toBe('recovery only: abandoned task');
        });

        it('on a timeout the recovery-only fallback renderer supplies the handshake as well', async () => {
            const renderBootBundleFallback = jest.fn((_request: BootBundleRequest) => 'recovery only');
            const h = build({ buildBootBundle: jest.fn(() => deferred<string>().promise), renderBootBundleFallback });
            h.resumeStore.save('conversation', 'sess-old');

            const openPromise = h.conductor.open();
            flushMicrotasks();
            h.clock.advance(10_000);
            flushMicrotasks();

            expect(renderBootBundleFallback.mock.calls).toEqual([[{
                kind: 'restart_resume', cause: 'boot', lostTasks: [], undelivered: [],
            }]]);
            expect(handshakeOf(h.instances[0])).toBe('recovery only');
            h.instances[0].emit(frames.init('sess-old'));
            await openPromise;
        });

        it('the fallback renderer is never consulted when the build succeeds', async () => {
            const renderBootBundleFallback = jest.fn(() => 'recovery only');
            const h = build({ buildBootBundle: jest.fn(() => 'full bundle'), renderBootBundleFallback });

            await openWith(h);

            expect(renderBootBundleFallback).not.toHaveBeenCalled();
            expect(handshakeOf(h.instances[0])).toBe('full bundle');
        });

        it('an empty fallback text falls back to the bare marker', async () => {
            const h = build({ buildBootBundle: jest.fn(() => Promise.reject(new Error('nope'))), renderBootBundleFallback: jest.fn(() => '') });

            await openWith(h);

            expect(handshakeOf(h.instances[0])).toBe(BARE_OPENED_AT_ZERO);
        });

        it('with no builder at all nothing is built and the open pushes the bare marker', async () => {
            const renderBootBundleFallback = jest.fn(() => 'recovery only');
            const h = build({ renderBootBundleFallback });

            await openWith(h);

            expect(renderBootBundleFallback).not.toHaveBeenCalled();
            expect(handshakeOf(h.instances[0])).toBe(BARE_OPENED_AT_ZERO);
        });

        it('crash-and-restart: a conductor rebuilt over the same journal refuses to redeliver what the crashed one already sent, and reports its unfinished task as lost', async () => {
            const sharedJournal = new FakeJournal();
            const a = build({ journal: sharedJournal });
            await openWith(a, 'sess-a');
            a.instances[0].emit(frames.taskStarted({ task_id: 'task-1', description: 'started by A' }));
            flushMicrotasks();
            const sendFromA = jest.fn(() => Promise.resolve({ kind: 'committed' as const, disposition: 'sent' as const, channelId: createChannelId('chan-1'), messageIds: ['msg-1'] }));
            await a.conductor.deliver('env-E', sendFromA);

            // A crashes here: discarded without ever calling shutdown()/flush(). FakeJournal.append
            // is synchronous, so everything A wrote is already in `sharedJournal` regardless.
            sharedJournal.scriptReadSince(sharedJournal.entries());

            const b = build({ journal: sharedJournal });
            await openWith(b, 'sess-b');

            expect(sharedJournal.byKind('task_lost')).toEqual([
                { type: 'task_lost', at: expect.any(Date), taskId: 'task-1', description: 'started by A' },
            ]);

            const sendFromB = jest.fn(() => Promise.resolve({ kind: 'committed' as const, disposition: 'sent' as const, channelId: createChannelId('chan-1'), messageIds: ['msg-2'] }));
            const result = await b.conductor.deliver('env-E', sendFromB);

            expect(result).toEqual({ outcome: 'already-committed' });
            expect(sendFromB).not.toHaveBeenCalled();
        });
    });

    describe('subscribeTurn()', () => {
        it('receives every frame observed while subscribed, and stops after unsubscribing', async () => {
            const h = build();
            await openWith(h);
            const received: string[] = [];
            const unsubscribe = h.conductor.subscribeTurn((turnId) => {
                received.push(turnId);
            });

            void h.conductor.submit(discordEnvelope({ id: 'env-sub' }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();

            expect(received).toContain('env-sub');

            unsubscribe();
            received.length = 0;
            h.instances[0].emit(frames.assistantText('after unsubscribe'));
            flushMicrotasks();
            expect(received).toEqual([]);
        });

        it('reports \'none\' for a frame observed while no turn is open at all', async () => {
            const h = build();
            await openWith(h);
            const received: string[] = [];
            h.conductor.subscribeTurn((turnId) => {
                received.push(turnId);
            });

            // A non-assistant frame opens no turn, so subscribers see the no-turn sentinel.
            h.instances[0].emit(frames.hookStarted());
            flushMicrotasks();

            expect(received).toEqual(['none']);
        });

        it('keeps a child assistant frame observable on an already-open root turn', async () => {
            const h = build();
            await openWith(h);
            const received: string[] = [];
            h.conductor.subscribeTurn(turnId => received.push(turnId));
            const result = h.conductor.submit(discordEnvelope({ id: 'env-root' }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.instances[0].emit(frames.assistantText('child progress', { parent_tool_use_id: 'toolu-parent' }));
            flushMicrotasks();

            expect(received).toEqual(['env-root']);
            expect(h.conductor.status().turn).toMatchObject({ kind: 'discord', envelopeId: 'env-root' });
            expect(h.ledgerStore.get().turn).toMatchObject({ id: 'env-root', kind: 'discord', phase: { type: 'responding' } });

            h.instances[0].emit(frames.resultSuccess());
            await result;
            flushMicrotasks();
        });

        it('a bare spontaneous turn reports the ledger turn\'s own minted id, never the literal kind', async () => {
            const h = build();
            await openWith(h);
            const observed: { turnId: string, ledgerTurnId: string }[] = [];
            h.conductor.subscribeTurn((turnId) => {
                // Read from INSIDE the callback: this is simultaneously the proof that the ledger
                // turn already exists by the time subscribers are notified of the first frame.
                observed.push({ turnId, ledgerTurnId: h.ledgerStore.get().turn?.id ?? 'no ledger turn open' });
            });

            h.instances[0].emit(frames.assistantText('an unsolicited musing'));
            flushMicrotasks();

            const first = observed[0];
            expect(first.turnId).toMatch(/^notification-\d+$/);
            expect(first.turnId).not.toBe('notification');
            expect(first.turnId).toBe(first.ledgerTurnId);
        });
    });

    describe('synopsis seeds reach the ledger turn', () => {
        it('a submitted envelope carries its synopsisSeed onto the ledger turn', async () => {
            const h = build();
            await openWith(h);

            void h.conductor.submit(discordEnvelope({ synopsisSeed: 'fix the presence bug' }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            expect(h.ledgerStore.get().turn?.seed).toBe('fix the presence bug');
        });

        it('an adopted wake turn seeds from the wake summary, capped', async () => {
            const h = build();
            await openWith(h);

            h.conductor.adoptWakeTurn({ taskId: 'task-1', toolUseId: 'tool-1', summary: 'z'.repeat(250) });
            h.instances[0].emit(frames.assistantText('woken'));
            flushMicrotasks();

            expect(h.ledgerStore.get().turn?.seed).toBe('z'.repeat(200));
        });

        it('an adopted peer turn seeds from the peer envelope\'s own synopsisSeed', async () => {
            const h = build();
            await openWith(h);

            h.conductor.adoptPeerTurn(peerEnvelope({ synopsisSeed: 'Izzy-main: take a look' }));
            h.instances[0].emit(frames.assistantText('sure'));
            flushMicrotasks();

            expect(h.ledgerStore.get().turn?.seed).toBe('Izzy-main: take a look');
        });

        it('dispatches spontaneous_turn_opened with the SAME captured `at` used to mint the turn id — not a second, independent clock read', async () => {
            const h = build();
            await openWith(h);

            // If the dispatched `at` were a fresh `now()` call instead of the one captured for
            // the turn id, a clock that returns a different value on the second read would
            // produce a ledger turn whose startedAt disagrees with its own id's timestamp.
            let call = 0;
            jest.spyOn(h.clock, 'now').mockImplementation(() => {
                call += 1;
                return call === 1 ? 1000 : 2000;
            });

            h.instances[0].emit(frames.assistantText('an unsolicited musing'));
            flushMicrotasks();

            expect(h.ledgerStore.get().turn?.id).toBe('notification-1000');
            expect(h.ledgerStore.get().turn?.startedAt.getTime()).toBe(1000);
        });
    });

    it('is_error retry uses classifyClaudeError by default (no classifyError override needed)', async () => {
        // Sanity check that the default parameter is wired: the default retry policy is accepted as-is.
        const h = build({ retryPolicy: retryConfigSchema.parse({}).claude });
        await openWith(h);
        const resultPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
        flushMicrotasks();

        h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'bad request', api_error_status: 400 }));
        const result = await resultPromise;

        expect(result.status).toBe('failed');
    });

    describe('adoptWakeTurn() (R2: background-work wake turns adopt the launching envelope)', () => {
        it('does not let an idle child assistant frame steal the following adopted root wake turn', async () => {
            const journal = new FakeJournal();
            const registry = createTaskLaunchRegistry({ journal });
            const onWakeTurnSettled = jest.fn();
            const h = build({ journal, taskLaunches: registry, onWakeTurnSettled });
            const observed: { turnId: string, frame: SDKMessage }[] = [];
            h.conductor.subscribeTurn((turnId, frame) => observed.push({ turnId, frame }));
            await openWith(h);

            const launchEnvelope = discordEnvelope({ channelId: createChannelId('chan-C'), authorId: createUserId('user-U') });
            const launchResult = h.conductor.submit(launchEnvelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-C') });
            flushMicrotasks();
            registry.record({
                taskId: 'agent-X', toolUseId: 'tool-T', toolName: 'Agent', envelopeId: launchEnvelope.id, kind: 'discord', channelId: createChannelId('chan-C'), authorId: createUserId('user-U'), launchedAt: new Date(h.clock.now()),
            });
            h.instances[0].emit(frames.resultSuccess({ result: 'LAUNCHED' }));
            await launchResult;
            flushMicrotasks();

            const childFrame = frames.assistantText('child final emitted before the wake prompt', { parent_tool_use_id: 'tool-T' });
            h.instances[0].emit(childFrame);
            flushMicrotasks();

            expect(h.conductor.status().turn).toBeNull();
            expect(h.ledgerStore.get().turn).toBeNull();
            expect(observed.at(-1)).toEqual({ turnId: 'none', frame: childFrame });
            expect(journal.byKind('envelope_submitted').filter(entry => entry.kind === 'task')).toEqual([]);

            h.conductor.adoptWakeTurn({ taskId: 'agent-X', toolUseId: 'tool-T', summary: 'done' });
            const childAfterWake = frames.assistantText('another child frame after the wake hook', { parent_tool_use_id: 'tool-T' });
            h.instances[0].emit(childAfterWake);
            flushMicrotasks();

            expect(h.conductor.status().turn).toBeNull();
            expect(h.ledgerStore.get().turn).toBeNull();
            expect(observed.at(-1)).toEqual({ turnId: 'none', frame: childAfterWake });
            expect(registry.lookup({ taskId: 'agent-X', toolUseId: 'tool-T' })).toBeDefined();
            expect(journal.byKind('envelope_submitted').filter(entry => entry.kind === 'task')).toEqual([]);

            h.instances[0].emit(frames.assistantText('root wake reply', { parent_tool_use_id: null }));
            flushMicrotasks();

            expect(h.conductor.status().turn).toMatchObject({ kind: 'task', channelId: createChannelId('chan-C'), authorId: createUserId('user-U') });
            expect(h.ledgerStore.get().turn).toMatchObject({ kind: 'task', channelId: createChannelId('chan-C') });

            h.instances[0].emit(frames.resultSuccess({ result: 'root wake reply' }));
            flushMicrotasks();

            const submitted = journal.byKind('envelope_submitted').filter(entry => entry.kind === 'task');
            expect(submitted).toEqual([
                { type: 'envelope_submitted', at: expect.any(Date), envelopeId: expect.any(String), kind: 'task', channelId: createChannelId('chan-C') },
            ]);
            expect(journal.byKind('turn_completed').at(-1)).toEqual({
                type: 'turn_completed', at: expect.any(Date), envelopeId: submitted[0]?.envelopeId, kind: 'task', responseText: 'root wake reply',
            });
            expect(onWakeTurnSettled).toHaveBeenCalledTimes(1);
            expect(onWakeTurnSettled).toHaveBeenCalledWith(
                expect.objectContaining({ id: submitted[0]?.envelopeId, kind: 'task', channelId: createChannelId('chan-C'), authorId: createUserId('user-U') }),
                expect.objectContaining({ response: 'root wake reply', status: 'completed' })
            );
        });

        it('unit-level end-to-end: a launch recorded from a discord turn is adopted by its wake, opening a task turn delivered back to the launching channel/author, with no SDK push', async () => {
            const journal = new FakeJournal();
            const registry = createTaskLaunchRegistry({ journal });
            const onWakeTurnSettled = jest.fn();
            const h = build({ journal, taskLaunches: registry, onWakeTurnSettled });
            await openWith(h);

            const launchEnvelope = discordEnvelope({ channelId: createChannelId('chan-C'), authorId: createUserId('user-U') });
            const discordResult = h.conductor.submit(launchEnvelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-C') });
            flushMicrotasks();

            // PostToolUse, mid-turn: an Agent launch (agentId 'agent-X', tool_use_id 'tool-T'),
            // recorded from the launching turn's own status().turn context.
            const launchingTurn = h.conductor.status().turn;
            expect(launchingTurn).toMatchObject({ kind: 'discord', channelId: createChannelId('chan-C'), authorId: createUserId('user-U') });
            registry.record({
                taskId: 'agent-X', toolUseId: 'tool-T', toolName: 'Agent', envelopeId: launchEnvelope.id, kind: 'discord', channelId: createChannelId('chan-C'), authorId: createUserId('user-U'), launchedAt: new Date(h.clock.now()),
            });

            h.instances[0].emit(frames.resultSuccess({ result: 'LAUNCHED' }));
            await discordResult;
            flushMicrotasks();

            expect(journal.byKind('task_launched')).toEqual([
                {
                    type: 'task_launched', at: expect.any(Date), taskId: 'agent-X', toolUseId: 'tool-T', toolName: 'Agent', envelopeId: launchEnvelope.id, kind: 'discord', channelId: createChannelId('chan-C'), authorId: createUserId('user-U'),
                },
            ]);

            // UserPromptSubmit: the SDK wakes the session with the task-notification prompt.
            h.conductor.adoptWakeTurn({ taskId: 'agent-X', toolUseId: 'tool-T', summary: 'done' });
            h.instances[0].emit(frames.assistantText('done'));
            flushMicrotasks();

            const submittedTaskEnvelope = journal.byKind('envelope_submitted').at(-1);
            expect(submittedTaskEnvelope).toEqual({
                type: 'envelope_submitted', at: expect.any(Date), envelopeId: expect.any(String), kind: 'task', channelId: createChannelId('chan-C'),
            });
            expect(h.ledgerStore.get().turn).toMatchObject({ kind: 'task', channelId: createChannelId('chan-C') });
            expect(h.conductor.status().turn).toMatchObject({ kind: 'task', channelId: createChannelId('chan-C'), authorId: createUserId('user-U') });
            // Nothing was pushed to the SDK queue for the adopted turn — only the original discord submission's own prompt.
            expect(turnPrompts(h.instances[0])).toHaveLength(1);

            h.instances[0].emit(frames.resultSuccess({ result: 'done' }));
            flushMicrotasks();

            const taskEnvelopeId = submittedTaskEnvelope?.envelopeId ?? '';
            expect(journal.byKind('turn_completed').at(-1)).toEqual({
                type: 'turn_completed', at: expect.any(Date), envelopeId: taskEnvelopeId, kind: 'task', responseText: 'done',
            });
            expect(onWakeTurnSettled).toHaveBeenCalledWith(
                expect.objectContaining({
                    id: taskEnvelopeId, mode: 'query', kind: 'task', channelId: createChannelId('chan-C'), authorId: createUserId('user-U'), text: 'done',
                }),
                expect.objectContaining({ response: 'done', status: 'completed' })
            );
        });

        it('with no matching launch record, the adopted envelope carries no channelId/authorId', async () => {
            const h = build();
            await openWith(h);

            h.conductor.adoptWakeTurn({ taskId: 'unknown-task', toolUseId: 'unknown-tool', summary: 'no record for this one' });
            h.instances[0].emit(frames.assistantText('no record for this one'));
            flushMicrotasks();

            expect(h.conductor.status().turn).toMatchObject({ kind: 'task', channelId: undefined, authorId: undefined });
            const [entry] = h.journal.byKind('envelope_submitted');
            expect(entry).not.toHaveProperty('channelId');

            h.instances[0].emit(frames.resultSuccess({ result: 'no record for this one' }));
            flushMicrotasks();
        });

        it('with no pendingWake, a spontaneous assistant frame still opens the bare notification turn unchanged', async () => {
            const h = build();
            await openWith(h);

            h.instances[0].emit(frames.assistantText('musing, unprompted'));
            flushMicrotasks();

            expect(h.conductor.status().turn).toMatchObject({ kind: 'notification' });

            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
        });

        it('a single, fresh adoptWakeTurn() call (no prior pending wake) logs nothing', async () => {
            const h = build();
            await openWith(h);

            h.conductor.adoptWakeTurn({ taskId: 'task-only', toolUseId: 'tool-only', summary: 'only one' });

            expect(h.logger.warn).not.toHaveBeenCalled();
            expect(h.logger.debug).not.toHaveBeenCalled();

            h.instances[0].emit(frames.assistantText('only one'));
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess({ result: 'only one' }));
            flushMicrotasks();
        });

        it('a second adoptWakeTurn() call before the first is consumed takes its place and logs both wakes for debugging', async () => {
            const h = build();
            await openWith(h);

            h.conductor.adoptWakeTurn({ taskId: 'task-first', toolUseId: 'tool-first', summary: 'first' });
            h.conductor.adoptWakeTurn({ taskId: 'task-second', toolUseId: 'tool-second', summary: 'second' });

            expect(h.logger.debug).toHaveBeenCalledWith(
                {
                    previous: expect.objectContaining({ taskId: 'task-first', toolUseId: 'tool-first' }),
                    next:     { taskId: 'task-second', toolUseId: 'tool-second', summary: 'second' },
                },
                'Another task ended before the turn of the previous one began; the next turn that the SDK starts is opened for the later one'
            );
            expect(h.logger.warn).not.toHaveBeenCalled();

            h.instances[0].emit(frames.assistantText('second'));
            flushMicrotasks();

            expect(h.conductor.status().turn).toMatchObject({ kind: 'task' });
            h.instances[0].emit(frames.resultSuccess({ result: 'second' }));
            flushMicrotasks();

            expect(h.journal.byKind('turn_completed').at(-1)?.responseText).toBe('second');
        });

        it('the overwritten wake is really gone: the replacement is the one adopted, and the next spontaneous turn afterwards is a bare notification turn rather than a second task turn', async () => {
            const settled = jest.fn();
            const h = build({ onWakeTurnSettled: settled });
            await openWith(h);

            h.conductor.adoptWakeTurn({ taskId: 'task-first', toolUseId: 'tool-first', summary: 'first' });
            h.conductor.adoptWakeTurn({ taskId: 'task-second', toolUseId: 'tool-second', summary: 'second' });

            h.instances[0].emit(frames.assistantText('second'));
            h.instances[0].emit(frames.resultSuccess({ result: 'second' }));
            flushMicrotasks();
            expect(settled).toHaveBeenCalledTimes(1);
            expect(settled).toHaveBeenCalledWith(expect.objectContaining({ text: 'second' }), expect.objectContaining({ response: 'second' }));

            h.instances[0].emit(frames.assistantText('an unrelated musing'));
            flushMicrotasks();
            expect(h.conductor.status().turn).toMatchObject({ kind: 'notification' });
            expect(h.journal.byKind('envelope_submitted').map(e => e.kind)).toEqual(['task']);

            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
        });

        it('replacing a pending wake removes only that wake: a peer message already queued ahead of it still takes the first turn', async () => {
            const h = build();
            await openWith(h);

            const envelope = peerEnvelope();
            h.conductor.adoptPeerTurn(envelope);
            h.conductor.adoptWakeTurn({ taskId: 'task-first', toolUseId: 'tool-first', summary: 'first' });
            h.conductor.adoptWakeTurn({ taskId: 'task-second', toolUseId: 'tool-second', summary: 'second' });

            h.instances[0].emit(frames.assistantText('answering the peer'));
            flushMicrotasks();
            expect(h.conductor.status().turn).toMatchObject({ kind: 'peer' });
            expect(h.journal.byKind('envelope_submitted').at(-1)).toMatchObject({ kind: 'peer', envelopeId: envelope.id });
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();

            h.instances[0].emit(frames.assistantText('the background result'));
            flushMicrotasks();
            expect(h.conductor.status().turn).toMatchObject({ kind: 'task' });
            expect(h.journal.byKind('envelope_submitted').map(e => e.kind)).toEqual(['peer', 'task']);

            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
        });

        it('a rejecting onWakeTurnSettled is caught and logged, never surfacing as an unhandled rejection', async () => {
            const onWakeTurnSettled = jest.fn(() => Promise.reject(new Error('delivery failed')));
            const h = build({ onWakeTurnSettled });
            await openWith(h);

            h.conductor.adoptWakeTurn({ taskId: 'task-1', toolUseId: 'tool-1', summary: 'done' });
            h.instances[0].emit(frames.assistantText('done'));
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess({ result: 'done' }));
            flushMicrotasks();

            expect(onWakeTurnSettled).toHaveBeenCalled();
            expect(h.logger.error).toHaveBeenCalledWith(
                { error: expect.any(Error) },
                'onWakeTurnSettled failed for an adopted wake turn'
            );
        });

        it('a later run of a resumed task keeps the channel and author of its launch, also when its notice names another tool use', async () => {
            const registry = createTaskLaunchRegistry();
            registry.record({
                taskId: 'task-1', toolUseId: 'tool-1', toolName: 'Agent', envelopeId: 'env-1', kind: 'discord', channelId: createChannelId('chan-launch'), authorId: createUserId('user-launch'), launchedAt: new Date(0),
            });
            const settled = jest.fn();
            const h = build({ taskLaunches: registry, onWakeTurnSettled: settled });
            await openWith(h);

            for(const [toolUseId, text] of [['tool-1', 'first run'], ['tool-resume', 'second run']] as const) {
                h.conductor.adoptWakeTurn({ taskId: 'task-1', toolUseId, summary: text });
                h.instances[0].emit(frames.assistantText(text));
                h.instances[0].emit(frames.resultSuccess({ result: text }));
                flushMicrotasks();
            }

            expect(settled.mock.calls.map(([envelope]: { channelId?: string, authorId?: string, text: string }[]) => [envelope.text, envelope.channelId, envelope.authorId])).toEqual([
                ['first run', 'chan-launch', 'user-launch'],
                ['second run', 'chan-launch', 'user-launch'],
            ]);
        });

        it('a human envelope arriving during an adopted task turn is enqueued and arms the human-wait escalation, rather than interrupting immediately like a same-channel discord turn', async () => {
            const h = build();
            await openWith(h);
            h.conductor.adoptWakeTurn({ taskId: 'task-1', toolUseId: 'tool-1', summary: 'working' });
            h.instances[0].emit(frames.assistantText('working'));
            flushMicrotasks();

            const humanPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            expect(h.instances[0].interruptCalls).toBe(0);

            h.clock.advance(10_000);
            expect(h.instances[0].interruptCalls).toBe(1);

            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess()); // closes the injected continuation turn
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess()); // closes the human's discord turn
            await humanPromise;
        });

        it('a transient is_error on an adopted wake turn fails the turn immediately rather than retrying — retrying would re-push the synthesized envelope\'s text into the SDK queue as a fresh, unframed user message, which beginAdoptedWakeTurn deliberately never does', async () => {
            const h = build();
            await openWith(h);

            h.conductor.adoptWakeTurn({ taskId: 'task-1', toolUseId: 'tool-1', summary: 'partial result' });
            h.instances[0].emit(frames.assistantText('partial result'));
            flushMicrotasks();

            const submittedTaskEnvelope = h.journal.byKind('envelope_submitted').at(-1);
            expect(submittedTaskEnvelope).toBeDefined();
            const taskEnvelopeId = submittedTaskEnvelope?.envelopeId ?? '';
            expect(turnPrompts(h.instances[0])).toHaveLength(0);

            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'overloaded', api_error_status: 529 }));
            flushMicrotasks();
            h.clock.advance(FAST_RETRY_POLICY.baseDelayMs);
            flushMicrotasks();

            // No retry was scheduled — nothing was ever pushed to the SDK queue for this turn,
            // and it failed immediately rather than waiting on a backoff timer.
            expect(turnPrompts(h.instances[0])).toHaveLength(0);
            expect(h.journal.byKind('turn_failed')).toEqual([
                {
                    type: 'turn_failed', at: expect.any(Date), envelopeId: taskEnvelopeId, kind: 'task', error: 'overloaded',
                },
            ]);
        });

        it('adopts the wake whose first frame arrives while the previous turn\'s usage check is still running', async () => {
            const h = build();
            await openWith(h);
            const usage = h.instances[0].deferContextUsage();
            const prior = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            await prior;

            h.conductor.adoptWakeTurn({ taskId: 'task-1', toolUseId: 'tool-1', summary: 'from the launch' });
            h.instances[0].emit(frames.assistantText('the wake\'s own first frame'));
            flushMicrotasks();
            expect(h.conductor.status().turn).toMatchObject({ kind: 'task' });

            usage.resolve(frames.contextUsage({ percentage: 60 }));
            flushMicrotasks();
            expect(h.conductor.status().turn).toMatchObject({ kind: 'task' });
            expect(h.journal.byKind('compaction_started')).toEqual([]);
        });

        it('a pendingWake that misses its own woken turn expires after PENDING_WAKE_TTL_MS — a much LATER, unrelated spontaneous turn is not misattributed to it', async () => {
            const h = build();
            await openWith(h);
            h.conductor.adoptWakeTurn({ taskId: 'task-1', toolUseId: 'tool-1', summary: 'from the launch' });

            // Long afterward (well past PENDING_WAKE_TTL_MS), an entirely unrelated spontaneous
            // notification turn opens.
            h.clock.advance(60 * 60 * 1000);
            h.instances[0].emit(frames.assistantText('an unrelated later musing, hours afterward'));
            flushMicrotasks();

            // Must NOT be adopted as the stale task wake (which would misdeliver this turn's
            // reply to the original launch's channel/author) — it opens an ordinary bare
            // notification turn instead, exactly as if no wake had ever been signalled.
            expect(h.conductor.status().turn).toMatchObject({ kind: 'notification' });
            expect(h.journal.byKind('envelope_submitted').some(e => e.kind === 'task')).toBe(false);
            expect(h.logger.warn).toHaveBeenCalledWith(
                { pendingWake: expect.objectContaining({ taskId: 'task-1', toolUseId: 'tool-1' }) },
                'a pending wake turn expired (PENDING_WAKE_TTL_MS) before it could be adopted; a later spontaneous turn will not be misattributed to it'
            );

            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
        });

        it('pins PENDING_WAKE_TTL_MS at exactly 5 minutes (a strict ">", not ">="): a frame arriving exactly AT the TTL, or 1ms before it, still adopts the pending wake; one arriving 1ms past it does not', async () => {
            const FIVE_MINUTES_MS = 5 * 60 * 1000;

            // Just under the TTL: still adopted as the task wake.
            const h1 = build();
            await openWith(h1);
            h1.conductor.adoptWakeTurn({ taskId: 'task-1', toolUseId: 'tool-1', summary: 'still fresh' });
            h1.clock.advance(FIVE_MINUTES_MS - 1);
            h1.instances[0].emit(frames.assistantText('still fresh'));
            flushMicrotasks();
            expect(h1.conductor.status().turn).toMatchObject({ kind: 'task' });
            h1.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();

            // Exactly AT the TTL (elapsed === PENDING_WAKE_TTL_MS): the check is a strict `>`, so
            // this must NOT yet be treated as expired.
            const hExact = build();
            await openWith(hExact);
            hExact.conductor.adoptWakeTurn({ taskId: 'task-exact', toolUseId: 'tool-exact', summary: 'right at the wire' });
            hExact.clock.advance(FIVE_MINUTES_MS);
            hExact.instances[0].emit(frames.assistantText('right at the wire'));
            flushMicrotasks();
            expect(hExact.conductor.status().turn).toMatchObject({ kind: 'task' });
            expect(hExact.logger.warn).not.toHaveBeenCalled();
            hExact.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();

            // Just past the TTL: expired, falls back to a bare notification turn.
            const h2 = build();
            await openWith(h2);
            h2.conductor.adoptWakeTurn({ taskId: 'task-2', toolUseId: 'tool-2', summary: 'gone stale' });
            h2.clock.advance(FIVE_MINUTES_MS + 1);
            h2.instances[0].emit(frames.assistantText('gone stale'));
            flushMicrotasks();
            expect(h2.conductor.status().turn).toMatchObject({ kind: 'notification' });
            h2.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
        });

        it('the pending-wake expiry check is ELAPSED time (clock.now() - setAt), not a raw sum of the two: a wake set only recently, but on a clock that has already run far ahead, is NOT treated as expired', async () => {
            const h = build();
            await openWith(h);

            // The clock is already far along (e.g. a long-lived session) BEFORE this wake is
            // ever set — with `+` in place of `-`, `clock.now() + pendingWake.setAt` would be
            // roughly double the current clock value here and blow past PENDING_WAKE_TTL_MS
            // even though barely any time has elapsed since the wake was set.
            h.clock.advance(1_000_000);
            h.conductor.adoptWakeTurn({ taskId: 'task-1', toolUseId: 'tool-1', summary: 'fresh despite a high absolute clock value' });
            h.clock.advance(1000); // well under PENDING_WAKE_TTL_MS
            h.instances[0].emit(frames.assistantText('fresh despite a high absolute clock value'));
            flushMicrotasks();

            expect(h.conductor.status().turn).toMatchObject({ kind: 'task' });
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
        });

        it('an "other"-priority envelope arriving during a spontaneous notification turn never arms the human-wait escalation — only "human" priority does (isBackgroundKind\'s sibling condition on item.priority)', async () => {
            const h = build();
            await openWith(h);
            h.instances[0].emit(frames.assistantText('musing'));
            flushMicrotasks();

            const otherEnvelope = catchupEnvelope();
            const otherPromise = h.conductor.submit(otherEnvelope, { priority: 'normal' });
            flushMicrotasks();

            h.clock.advance(60_000);
            expect(h.instances[0].interruptCalls).toBe(0);

            h.instances[0].emit(frames.resultSuccess()); // closes the notification turn
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess()); // closes the queued 'normal' turn
            const otherResult = await otherPromise;
            expect(otherResult.envelopeId).toBe(otherEnvelope.id);
        });

        it('a directly-submitted (non-adopted) task-kind turn starts with its human-wait escalation NOT yet armed: a human envelope during it still waits out humanWaitTargetMs rather than interrupting immediately', async () => {
            const h = build();
            await openWith(h);
            const directTaskEnvelope: QueryEnvelope = {
                id: 'direct-task-1', mode: 'query', kind: 'task', text: 'direct task text', createdAt: new Date(0),
            };
            void h.conductor.submit(directTaskEnvelope, { priority: 'normal' });
            flushMicrotasks();

            const humanEnvelope = discordEnvelope();
            const humanPromise = h.conductor.submit(humanEnvelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            expect(h.instances[0].interruptCalls).toBe(0);
            h.clock.advance(DEFAULT_CONFIG.humanWaitTargetMs - 1);
            expect(h.instances[0].interruptCalls).toBe(0);
            h.clock.advance(1);
            expect(h.instances[0].interruptCalls).toBe(1);

            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());
            flushMicrotasks();
            // No continuation note is injected here (no partial work was ever streamed for this bare,
            // frameless task turn before it was interrupted), so the very next result frame
            // closes the human's own discord turn directly.
            h.instances[0].emit(frames.resultSuccess());
            const result = await humanPromise;
            expect(result.envelopeId).toBe(humanEnvelope.id);
        });

        it('an interrupted task turn injects a continuation note ahead of the queued human envelope, exactly like an interrupted notification turn', async () => {
            const h = build();
            await openWith(h);
            h.conductor.adoptWakeTurn({ taskId: 'task-1', toolUseId: 'tool-1', summary: 'composing' });
            h.instances[0].emit(frames.assistantText('composing a reply'));
            flushMicrotasks();

            const humanEnvelope = discordEnvelope();
            const humanPromise = h.conductor.submit(humanEnvelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.clock.advance(10_000);
            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());
            flushMicrotasks();

            expect(h.journal.byKind('envelope_submitted').map(e => e.kind)).toEqual(['task', 'continuation']);

            h.instances[0].emit(frames.resultSuccess()); // closes the continuation turn
            flushMicrotasks();

            expect(h.journal.byKind('envelope_submitted').map(e => e.kind)).toEqual(['task', 'continuation', 'discord']);

            h.instances[0].emit(frames.resultSuccess()); // closes the human's discord turn
            const result = await humanPromise;
            expect(result.envelopeId).toBe(humanEnvelope.id);
        });
    });

    describe('adoptPeerTurn() (session-peers block 2: a peer session\'s cross-session message opens its own turn)', () => {
        it('unit-level end-to-end: the peer envelope opens a peer-kind turn on the next spontaneous assistant frame, journalled and ledgered, with no SDK push', async () => {
            const h = build();
            await openWith(h);

            const envelope = peerEnvelope();
            h.conductor.adoptPeerTurn(envelope);
            h.instances[0].emit(frames.assistantText('on it'));
            flushMicrotasks();

            expect(h.journal.byKind('envelope_submitted')).toEqual([
                { type: 'envelope_submitted', at: expect.any(Date), envelopeId: envelope.id, kind: 'peer' },
            ]);
            expect(h.journal.byKind('envelope_submitted')[0]).not.toHaveProperty('channelId');
            expect(h.ledgerStore.get().turn).toMatchObject({ kind: 'peer' });
            expect(h.conductor.status().turn).toMatchObject({ kind: 'peer', channelId: undefined, authorId: undefined });
            // The SDK already started this turn from the raw <cross-session-message> prompt, so
            // the host must never push the envelope's own text on top of it.
            expect(turnPrompts(h.instances[0])).toHaveLength(0);

            h.instances[0].emit(frames.resultSuccess({ result: 'replied' }));
            flushMicrotasks();

            expect(h.journal.byKind('turn_completed')).toEqual([
                { type: 'turn_completed', at: expect.any(Date), envelopeId: envelope.id, kind: 'peer', responseText: 'replied' },
            ]);
            expect(h.conductor.status().turn).toBeNull();
        });

        it('a single, fresh adoptPeerTurn() call (no prior pending peer) never logs the overwrite warning', async () => {
            const h = build();
            await openWith(h);

            h.conductor.adoptPeerTurn(peerEnvelope());

            expect(h.logger.warn).not.toHaveBeenCalled();

            h.instances[0].emit(frames.assistantText('ok'));
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
        });

        it('a second adoptPeerTurn() before the first is consumed QUEUES it rather than overwriting: each message opens its own turn, oldest first, with no warning', async () => {
            const h = build();
            await openWith(h);

            const first = peerEnvelope();
            const second = peerEnvelope();
            h.conductor.adoptPeerTurn(first);
            h.conductor.adoptPeerTurn(second);

            expect(h.logger.warn).not.toHaveBeenCalled();

            h.instances[0].emit(frames.assistantText('answering the first'));
            flushMicrotasks();
            expect(h.journal.byKind('envelope_submitted').map(e => e.envelopeId)).toEqual([first.id]);
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();

            h.instances[0].emit(frames.assistantText('answering the second'));
            flushMicrotasks();
            expect(h.journal.byKind('envelope_submitted').map(e => e.envelopeId)).toEqual([first.id, second.id]);

            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
        });

        it('caps the pending peer queue, dropping the OLDEST unconsumed message with exactly one warning; only peers count against the cap, and the survivors keep their arrival order behind the earlier wake', async () => {
            const h = build();
            await openWith(h);

            // A pending wake shares the one ordered queue but is not a peer message, so it must
            // not count against the peer cap.
            h.conductor.adoptWakeTurn({ taskId: 'task-1', toolUseId: 'tool-1', summary: 'background work finished' });
            // One more than the cap, so exactly one message is dropped.
            const envelopes = Array.from({ length: 9 }, () => peerEnvelope());
            for(const envelope of envelopes) {
                h.conductor.adoptPeerTurn(envelope);
            }

            expect(h.logger.warn).toHaveBeenCalledTimes(1);
            expect(h.logger.warn).toHaveBeenCalledWith(
                { dropped: envelopes[0]?.id, next: envelopes[8]?.id, max: 8 },
                'the pending peer queue is full; dropping the oldest peer message that never got a turn of its own'
            );

            // One more: the queue is still exactly at the cap, so the next-oldest goes this time.
            const tenth = peerEnvelope();
            h.conductor.adoptPeerTurn(tenth);

            expect(h.logger.warn).toHaveBeenCalledTimes(2);
            expect(h.logger.warn).toHaveBeenLastCalledWith(
                { dropped: envelopes[1]?.id, next: tenth.id, max: 8 },
                'the pending peer queue is full; dropping the oldest peer message that never got a turn of its own'
            );

            // The wake arrived before every peer, so it still takes the first spontaneous turn.
            h.instances[0].emit(frames.assistantText('the background result'));
            flushMicrotasks();
            expect(h.conductor.status().turn).toMatchObject({ kind: 'task' });
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();

            // Then the survivors, in arrival order, starting from the oldest one still queued.
            h.instances[0].emit(frames.assistantText('answering the oldest survivor'));
            flushMicrotasks();
            expect(h.journal.byKind('envelope_submitted').at(-1)).toMatchObject({ kind: 'peer', envelopeId: envelopes[2]?.id });
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();

            h.instances[0].emit(frames.assistantText('answering the next one'));
            flushMicrotasks();
            expect(h.journal.byKind('envelope_submitted').at(-1)).toMatchObject({ kind: 'peer', envelopeId: envelopes[3]?.id });

            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
        });

        it('serves pending adoptions strictly FIFO: a task wake adopted BEFORE a peer message keeps the first spontaneous turn — and its own deferred is the one that settles, so the background work is still delivered', async () => {
            const onWakeTurnSettled = jest.fn();
            const h = build({ onWakeTurnSettled });
            await openWith(h);

            const envelope = peerEnvelope();
            h.conductor.adoptWakeTurn({ taskId: 'task-1', toolUseId: 'tool-1', summary: 'background work finished' });
            h.conductor.adoptPeerTurn(envelope);

            h.instances[0].emit(frames.assistantText('reporting the background result'));
            flushMicrotasks();
            expect(h.conductor.status().turn).toMatchObject({ kind: 'task' });
            h.instances[0].emit(frames.resultSuccess({ result: 'reported' }));
            flushMicrotasks();

            // The wake's buildWakeSettledDeferred ran: a peer-labelled turn here would have used
            // internalDeferred() instead and lost the background work's result entirely.
            expect(onWakeTurnSettled).toHaveBeenCalledTimes(1);
            expect(onWakeTurnSettled).toHaveBeenCalledWith(
                expect.objectContaining({ kind: 'task', text: 'background work finished' }),
                expect.objectContaining({ response: 'reported', status: 'completed' })
            );

            h.instances[0].emit(frames.assistantText('now answering the peer'));
            flushMicrotasks();
            expect(h.conductor.status().turn).toMatchObject({ kind: 'peer' });
            expect(h.journal.byKind('envelope_submitted').map(e => e.kind)).toEqual(['task', 'peer']);

            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
        });

        it('serves pending adoptions strictly FIFO the other way round too: a peer message adopted BEFORE a task wake keeps the first turn, and the wake takes the next one with its own deferred', async () => {
            const onWakeTurnSettled = jest.fn();
            const h = build({ onWakeTurnSettled });
            await openWith(h);

            const envelope = peerEnvelope();
            h.conductor.adoptPeerTurn(envelope);
            h.conductor.adoptWakeTurn({ taskId: 'task-1', toolUseId: 'tool-1', summary: 'background work finished' });

            h.instances[0].emit(frames.assistantText('answering the peer'));
            flushMicrotasks();
            expect(h.conductor.status().turn).toMatchObject({ kind: 'peer' });
            expect(h.journal.byKind('envelope_submitted').map(e => e.envelopeId)).toEqual([envelope.id]);
            expect(onWakeTurnSettled).not.toHaveBeenCalled();
            h.instances[0].emit(frames.resultSuccess({ result: 'answered' }));
            flushMicrotasks();

            h.instances[0].emit(frames.assistantText('now the background result'));
            flushMicrotasks();
            expect(h.conductor.status().turn).toMatchObject({ kind: 'task' });
            expect(h.journal.byKind('envelope_submitted').map(e => e.kind)).toEqual(['peer', 'task']);

            h.instances[0].emit(frames.resultSuccess({ result: 'reported' }));
            flushMicrotasks();

            expect(onWakeTurnSettled).toHaveBeenCalledWith(
                expect.objectContaining({ kind: 'task', text: 'background work finished' }),
                expect.objectContaining({ response: 'reported', status: 'completed' })
            );
        });

        it('a pendingPeer that misses its own turn expires after PENDING_WAKE_TTL_MS — a much LATER, unrelated spontaneous turn is not misattributed to it', async () => {
            const h = build();
            await openWith(h);

            const envelope = peerEnvelope();
            h.conductor.adoptPeerTurn(envelope);
            h.clock.advance(5 * 60 * 1000 + 1);
            h.instances[0].emit(frames.assistantText('an unrelated later musing'));
            flushMicrotasks();

            expect(h.conductor.status().turn).toMatchObject({ kind: 'notification' });
            expect(h.journal.byKind('envelope_submitted')).toEqual([]);
            expect(h.logger.warn).toHaveBeenCalledWith(
                { envelopeId: envelope.id },
                'a pending peer message expired (PENDING_WAKE_TTL_MS) before it could be adopted; a later spontaneous turn will not be misattributed to it'
            );

            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
        });

        it('the pending-peer expiry shares the wake TTL\'s strict ">" boundary: a frame arriving exactly AT 5 minutes still adopts the peer message', async () => {
            const h = build();
            await openWith(h);

            h.conductor.adoptPeerTurn(peerEnvelope());
            h.clock.advance(5 * 60 * 1000);
            h.instances[0].emit(frames.assistantText('right at the wire'));
            flushMicrotasks();

            expect(h.conductor.status().turn).toMatchObject({ kind: 'peer' });
            expect(h.logger.warn).not.toHaveBeenCalled();

            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
        });

        it('a human envelope arriving during an adopted peer turn is enqueued and arms the human-wait escalation, rather than interrupting immediately like a same-channel discord turn', async () => {
            const h = build();
            await openWith(h);
            h.conductor.adoptPeerTurn(peerEnvelope());
            h.instances[0].emit(frames.assistantText('answering the peer'));
            flushMicrotasks();

            const humanPromise = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            expect(h.instances[0].interruptCalls).toBe(0);

            h.clock.advance(10_000);
            expect(h.instances[0].interruptCalls).toBe(1);

            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess()); // closes the injected continuation turn
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess()); // closes the human's discord turn
            await humanPromise;
        });

        it('an interrupted peer turn injects a continuation note ahead of the queued human envelope, exactly like an interrupted task turn', async () => {
            const h = build();
            await openWith(h);
            h.conductor.adoptPeerTurn(peerEnvelope());
            h.instances[0].emit(frames.assistantText('composing a reply to the peer'));
            flushMicrotasks();

            const humanEnvelope = discordEnvelope();
            const humanPromise = h.conductor.submit(humanEnvelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.clock.advance(10_000);
            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());
            flushMicrotasks();

            expect(h.journal.byKind('envelope_submitted').map(e => e.kind)).toEqual(['peer', 'continuation']);

            h.instances[0].emit(frames.resultSuccess()); // closes the continuation turn
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess()); // closes the human's discord turn
            const result = await humanPromise;
            expect(result.envelopeId).toBe(humanEnvelope.id);
        });

        it('a transient is_error on an adopted peer turn fails the turn immediately rather than retrying — a retry would push the envelope\'s own rendered text into the SDK queue as a second, unframed user message', async () => {
            const h = build();
            await openWith(h);

            const envelope = peerEnvelope();
            h.conductor.adoptPeerTurn(envelope);
            h.instances[0].emit(frames.assistantText('partial'));
            flushMicrotasks();

            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'overloaded', api_error_status: 529 }));
            flushMicrotasks();
            h.clock.advance(FAST_RETRY_POLICY.baseDelayMs);
            flushMicrotasks();

            expect(turnPrompts(h.instances[0])).toHaveLength(0);
            expect(h.journal.byKind('turn_failed')).toEqual([
                { type: 'turn_failed', at: expect.any(Date), envelopeId: envelope.id, kind: 'peer', error: 'overloaded' },
            ]);
        });
    });

    /*
     * The order and the shape of the frames below were recorded from SDK 0.3.354; every id is made up.
     * The SDK starts a turn by itself when a background task ends. The host can push a message before
     * the first frame of that turn, so the conductor's turn is then the message's, while the SDK
     * still works on the task's.
     */
    describe('which turn a result ends (#263)', () => {
        const human = createChannelId('chan-1');
        const launchChannel = createChannelId('chan-launch');
        const launchAuthor = createUserId('user-launch');
        const task = { taskId: 'task-a', toolUseId: 'tool-a', summary: 'task a finished' };

        interface TaskHarness {
            h:       Harness
            settled: ReturnType<typeof jest.fn>
        }

        /** The frames of a task's start and end, as the SDK sends them before it starts a turn for the task. */
        function endTask(h: Harness, id: string): void {
            const ids = { task_id: `task-${id}`, run_id: `run-${id}`, tool_use_id: `tool-${id}` };
            h.instances[0].emit(frames.taskStarted(ids));
            h.instances[0].emit(frames.taskNotification('completed', ids));
        }

        /** For a test in which no question for the task's report may follow: the channel of the task is not known. */
        function channelUnknown(): Partial<CreateConductorParams> {
            return { taskLaunches: createTaskLaunchRegistry() };
        }

        async function openWithEndedTask(overrides: Partial<CreateConductorParams> = {}): Promise<TaskHarness> {
            const registry = createTaskLaunchRegistry();
            registry.record({
                taskId: 'task-a', toolUseId: 'tool-a', toolName: 'Bash', envelopeId: 'launch-1', kind: 'discord', channelId: launchChannel, authorId: launchAuthor, launchedAt: new Date(0),
            });
            const settled = jest.fn();
            const h = build({ taskLaunches: registry, onWakeTurnSettled: settled, ...overrides });
            await openWith(h);
            endTask(h, 'a');
            flushMicrotasks();
            return { h, settled };
        }

        interface WaitingHuman extends TaskHarness {
            envelope: DiscordQueryEnvelope
            reply:    Promise<TurnResult>
            /** The person's message as the SDK received it. */
            message:  SDKUserMessage
        }

        /** A person's message pushed after the task's end and before the first frame of the task's turn; then that frame. */
        async function humanBehindTask(overrides: Partial<CreateConductorParams> = {}): Promise<WaitingHuman> {
            const { h, settled } = await openWithEndedTask(overrides);
            const envelope = discordEnvelope();
            const reply = h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: human });
            flushMicrotasks();
            h.conductor.adoptWakeTurn(task);
            h.instances[0].emit(frames.init('sess-1'));
            h.instances[0].emit(frames.assistantText('about the task'));
            flushMicrotasks();
            return { h, settled, envelope, reply, message: turnPrompts(h.instances[0])[0] };
        }

        /** The frame that opens the SDK's turn for `message`; the echo is on the wire but not declared. */
        function initFor(message: SDKUserMessage): SDKMessage {
            return { ...frames.init('sess-1'), ...frames.echoOf(message) };
        }

        it('a person\'s reply: the task\'s result ends only the task\'s turn, and the message gets its own result', async () => {
            const { h, settled, envelope, reply, message } = await humanBehindTask();
            const seen: SDKMessage[] = [];
            h.conductor.subscribeTurn((_turnId, frame) => seen.push(frame));
            const taskResult = frames.resultSuccess({ result: 'the task is done', total_cost_usd: 0.1, ...frames.taskOrigin('run-a') });

            h.instances[0].emit(taskResult);
            flushMicrotasks();

            expect(h.conductor.status().turn).toMatchObject({ kind: 'discord', envelopeId: envelope.id });
            expect(h.ledgerStore.get().turn).toMatchObject({ id: envelope.id, kind: 'discord', channelId: human });
            expect(h.ledgerStore.get().cost.cumulativeUsd).toBe(0.1);
            expect(seen).toEqual([]);
            expect(settled).toHaveBeenCalledTimes(1);
            const [taskEnvelope, taskTurn] = settled.mock.calls[0] as [QueryEnvelope, TurnResult];
            expect(taskEnvelope).toMatchObject({ kind: 'task', text: 'task a finished', channelId: launchChannel, authorId: launchAuthor });
            expect(taskTurn).toEqual({ status: 'completed', envelopeId: taskEnvelope.id, response: 'the task is done', sessionId: 'sess-1', contextUsagePercent: 0 });
            expect(h.journal.byKind('envelope_submitted').at(-1)).toEqual({ type: 'envelope_submitted', at: expect.any(Date), envelopeId: taskEnvelope.id, kind: 'task', channelId: launchChannel });
            expect(h.journal.byKind('turn_completed')).toEqual([{ type: 'turn_completed', at: expect.any(Date), envelopeId: taskEnvelope.id, kind: 'task', responseText: 'the task is done' }]);

            h.instances[0].emit(initFor(message));
            h.instances[0].emit(frames.assistantText('hello', frames.echoOf(message)));
            h.instances[0].emit(frames.resultSuccess({ result: 'hello', total_cost_usd: 0.25, origin: { kind: 'human' }, ...frames.echoOf(message) }));

            await expect(reply).resolves.toMatchObject({ status: 'completed', envelopeId: envelope.id, response: 'hello' });
            flushMicrotasks();
            expect(h.ledgerStore.get().turn).toBeNull();
            expect(h.ledgerStore.get().cost.cumulativeUsd).toBe(0.25);
            expect(h.conductor.status().turn).toBeNull();
            expect(settled).toHaveBeenCalledTimes(1);
            expect(turnPrompts(h.instances[0])).toHaveLength(1);
        });

        it('status() names the task\'s turn while it runs ahead of the message, under the id that it is settled with (#304)', async () => {
            const { h, settled, envelope } = await humanBehindTask();

            const { turn, turnAhead } = h.conductor.status();
            expect(turn).toEqual({ kind: 'discord', channelId: human, envelopeId: envelope.id, authorId: envelope.authorId });
            expect(turnAhead).toEqual({ kind: 'task', channelId: launchChannel, envelopeId: expect.any(String), authorId: launchAuthor });

            h.instances[0].emit(frames.resultSuccess({ result: 'the task is done', ...frames.taskOrigin('run-a') }));
            flushMicrotasks();

            const [taskEnvelope] = settled.mock.calls[0] as [QueryEnvelope];
            expect(turnAhead?.envelopeId).toBe(taskEnvelope.id);
            expect(h.conductor.status().turnAhead).toBeNull();
        });

        it('status() names no turn ahead while none runs, and none once the SDK works on the message (#304)', async () => {
            const { h, settled } = await openWithEndedTask();
            expect(h.conductor.status().turnAhead).toBeNull();
            h.conductor.adoptWakeTurn(task);
            expect(h.conductor.status().turnAhead).toBeNull();
            h.instances[0].emit(frames.assistantText('about the task'));
            h.instances[0].emit(frames.resultSuccess(frames.taskOrigin('run-a')));
            flushMicrotasks();
            expect(settled).toHaveBeenCalledTimes(1);

            const waiting = await humanBehindTask();
            waiting.h.instances[0].emit(frames.assistantText('both', frames.echoOf(waiting.message)));
            flushMicrotasks();
            expect(waiting.h.conductor.status().turnAhead).toBeNull();
        });

        it('a crash settles the task\'s turn as failed and names it, and sends the message again (#304)', async () => {
            const { h, settled, envelope, reply } = await humanBehindTask();
            const taskId = h.conductor.status().turnAhead?.envelopeId ?? 'no turn runs ahead';

            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();

            expect(settled).toHaveBeenCalledTimes(1);
            const [taskEnvelope, taskTurn] = settled.mock.calls[0] as [QueryEnvelope, TurnResult];
            expect(taskEnvelope).toMatchObject({ id: taskId, kind: 'task', text: 'task a finished', channelId: launchChannel });
            expect(taskTurn).toMatchObject({ status: 'failed', envelopeId: taskId, response: null });
            expect(h.journal.byKind('envelope_submitted').at(-1)).toEqual({ type: 'envelope_submitted', at: expect.any(Date), envelopeId: taskId, kind: 'task', channelId: launchChannel });
            expect(h.journal.byKind('turn_failed')).toEqual([{
                type: 'turn_failed', at: expect.any(Date), envelopeId: taskId, kind: 'task', error: 'The session process ended during this SDK-started turn; it is not re-sent to the replacement session',
            }]);
            expect(handshakeOf(h.instances[1])).toContain('Your turn answering a background-task notification was cut off when the previous session process ended.');

            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            expect(h.conductor.status()).toMatchObject({ turn: { envelopeId: envelope.id }, turnAhead: null });
            const [message, ...others] = turnPrompts(h.instances[1]);
            expect(others).toEqual([]);
            h.instances[1].emit(frames.resultSuccess({ result: 'hello', ...frames.echoOf(message) }));
            await expect(reply).resolves.toMatchObject({ status: 'completed', envelopeId: envelope.id, response: 'hello' });
            expect(settled).toHaveBeenCalledTimes(1);
        });

        it('a crash while a notice waits, and no turn runs for it yet, settles no task\'s turn (#304)', async () => {
            const { h, settled } = await openWithEndedTask();
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: human });
            flushMicrotasks();
            h.conductor.adoptWakeTurn(task);

            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();

            expect(settled).not.toHaveBeenCalled();
            expect(h.journal.byKind('turn_failed')).toEqual([]);
            expect(handshakeOf(h.instances[1])).not.toContain('was cut off');
        });

        describe('on whose task board a task appears that starts while a message waits (#304)', () => {
            const started = { task_id: 'task-new', run_id: 'run-new', tool_use_id: 'tool-new', description: 'private' };

            /** Each board that shows the new task: its channel, its turn and what a reader sees of the task. */
            function boardsWithNewTask(h: Harness): { channelId: string, turnId: string, rows: string[] }[] {
                const at = new Date(h.clock.now());
                return composeTaskBoards([h.ledgerStore.get()], at, { fallbackChannelIds: { conversation: 'chan-fallback' } })
                    .map(view => ({ channelId: view.channelId, turnId: view.turnId, rows: renderTaskBoardEmbed(view, at).fields.map(field => field.name).filter(name => name.includes('private')) }))
                    .filter(({ rows }) => rows.length > 0);
            }

            /** The running turn starts a background task, with the frames in their recorded order. */
            function startTask(h: Harness): void {
                h.instances[0].emit(frames.assistantToolUse('Bash', {}, 'tool-new'));
                h.instances[0].emit(frames.backgroundTasksChanged([{ ...started, task_type: 'local_bash' }]));
                h.instances[0].emit(frames.taskStarted({ ...started, is_backgrounded: true }));
                flushMicrotasks();
            }

            it('of an announced turn: the board of that turn, also when the task ends in the turn of the message', async () => {
                const { h, settled, envelope, message } = await humanBehindTask();
                startTask(h);

                const turnId = h.conductor.status().turnAhead?.envelopeId ?? 'no turn runs ahead';
                expect(boardsWithNewTask(h)).toEqual([{ channelId: launchChannel, turnId, rows: [expect.stringContaining('private')] }]);
                expect(h.ledgerStore.get().turn).toMatchObject({ id: envelope.id, channelId: human });

                h.instances[0].emit(frames.resultSuccess(frames.taskOrigin('run-a')));
                h.instances[0].emit(initFor(message));
                h.instances[0].emit(frames.taskNotification('completed', started));
                flushMicrotasks();
                expect(settled.mock.calls[0]?.[0]).toMatchObject({ id: turnId });
                expect(h.ledgerStore.get().tasks).toEqual([]);
                expect(boardsWithNewTask(h)).toEqual([{ channelId: launchChannel, turnId, rows: [expect.stringContaining('private')] }]);
            });

            it('of an announced turn without a channel: the fallback board', async () => {
                const { h } = await humanBehindTask({ taskLaunches: createTaskLaunchRegistry() });
                startTask(h);

                expect(boardsWithNewTask(h)).toEqual([{ channelId: 'chan-fallback', turnId: h.conductor.status().turnAhead?.envelopeId ?? 'no turn runs ahead', rows: [expect.stringContaining('private')] }]);
            });

            it('of a turn that nobody announced: none', async () => {
                const h = build();
                await openWith(h);
                void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: human });
                flushMicrotasks();
                h.instances[0].emit(frames.init('sess-1'));
                startTask(h);

                expect(h.ledgerStore.get().tasks).toMatchObject([{ id: 'task-new' }]);
                expect(boardsWithNewTask(h)).toEqual([]);
            });

            it('of a background agent, before the SDK begins the message: none', async () => {
                const h = build();
                await openWith(h);
                void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: human });
                flushMicrotasks();
                h.instances[0].emit(frames.taskStarted({ ...started, is_backgrounded: true }));
                flushMicrotasks();

                expect(h.ledgerStore.get().tasks).toMatchObject([{ id: 'task-new' }]);
                expect(boardsWithNewTask(h)).toEqual([]);
            });

            it('of the message\'s own turn: the board of the message', async () => {
                const { h, envelope, message } = await humanBehindTask();
                h.instances[0].emit(frames.resultSuccess(frames.taskOrigin('run-a')));
                h.instances[0].emit(initFor(message));
                flushMicrotasks();
                startTask(h);

                expect(boardsWithNewTask(h)).toEqual([{ channelId: human, turnId: envelope.id, rows: [expect.stringContaining('private')] }]);
            });
        });

        describe('what a result does to a compaction that the PreCompact hook reported (#304)', () => {
            const taskB = { taskId: 'task-b', toolUseId: 'tool-b', summary: 'task b finished' };
            const handedOn = frames.resultSuccess({ result: '', num_turns: 0, total_cost_usd: 0.1, ...frames.taskOrigin('run-a') });

            /** Tasks a and b have ended together, and both are announced. */
            async function twoEndedTasks(): Promise<TaskHarness> {
                const both = await openWithEndedTask();
                endTask(both.h, 'b');
                flushMicrotasks();
                both.h.conductor.adoptWakeTurn(task);
                both.h.conductor.adoptWakeTurn(taskB);
                return both;
            }

            it('the empty result of a notice that was handed on: the compaction runs on, and holds the message', async () => {
                const { h, settled } = await twoEndedTasks();
                h.conductor.compactionStarted('auto');
                void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: human });

                h.instances[0].emit(handedOn);
                flushMicrotasks();
                expect(h.ledgerStore.get()).toMatchObject({ compaction: 'compacting', cost: { cumulativeUsd: 0.1 } });
                expect(turnPrompts(h.instances[0])).toEqual([]);

                h.instances[0].emit(frames.compactBoundary());
                flushMicrotasks();
                expect(h.journal.byKind('compaction_failed')).toEqual([]);
                expect(turnPrompts(h.instances[0])).toHaveLength(1);
                expect(settled).not.toHaveBeenCalled();
            });

            it('the empty result of a notice that was handed on does not end the turn of the other notice', async () => {
                const { h, settled } = await twoEndedTasks();
                h.instances[0].emit(frames.assistantText('about both'));
                flushMicrotasks();
                const { turn } = h.conductor.status();
                expect(turn).toMatchObject({ kind: 'task' });

                h.instances[0].emit(handedOn);
                flushMicrotasks();
                expect(h.conductor.status().turn).toEqual(turn);
                expect(h.ledgerStore.get()).toMatchObject({ turn: { id: turn?.envelopeId }, cost: { cumulativeUsd: 0.1 } });

                h.instances[0].emit(frames.resultSuccess({ result: 'about both', ...frames.taskOrigin('run-b') }));
                flushMicrotasks();
                expect(settled.mock.calls).toEqual([[expect.objectContaining({ id: turn?.envelopeId, text: 'task b finished' }), expect.objectContaining({ response: 'about both' })]]);
                expect(h.logger.warn).not.toHaveBeenCalled();
            });

            it.each([
                ['an announced', 'run-a'],
                ['an unannounced', 'run-unknown'],
            ])('the result of %s turn that ran ahead of a message ends the compaction, and the message still waits for its own', async (_name, runId) => {
                const { h, envelope, reply, message } = await humanBehindTask();
                h.conductor.compactionStarted('auto');

                h.instances[0].emit(frames.resultSuccess(frames.taskOrigin(runId)));
                flushMicrotasks();

                expect(h.ledgerStore.get()).toMatchObject({ compaction: 'none', turn: { id: envelope.id } });
                expect(h.journal.byKind('compaction_failed')).toEqual([{ type: 'compaction_failed', at: expect.any(Date), error: 'no-boundary' }]);
                h.instances[0].emit(frames.resultSuccess({ result: 'hello', ...frames.echoOf(message) }));
                await expect(reply).resolves.toMatchObject({ status: 'completed', response: 'hello' });
            });

            it('an empty result that names the message ends its turn and the compaction, also with the origin of a task', async () => {
                const { h, reply, message } = await humanBehindTask(channelUnknown());
                h.conductor.compactionStarted('auto');

                h.instances[0].emit({ ...handedOn, ...frames.echoOf(message) });

                await expect(reply).resolves.toMatchObject({ status: 'completed', response: '' });
                expect(h.ledgerStore.get()).toMatchObject({ compaction: 'none', turn: null });
            });

            it('the empty result of a notice that was handed on ahead of a message: the compaction runs on', async () => {
                const { h } = await openWithEndedTask();
                void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: human });
                flushMicrotasks();
                h.conductor.adoptWakeTurn(task);
                h.conductor.compactionStarted('auto');

                h.instances[0].emit(handedOn);
                flushMicrotasks();

                expect(h.ledgerStore.get().compaction).toBe('compacting');
            });
        });

        describe('the turn that runs ahead is that of an earlier notice than the one assumed (#304)', () => {
            const taskB = { taskId: 'task-b', toolUseId: 'tool-b', summary: 'task b finished' };

            /** A message waits, and tasks a and b are announced before the first text of the turn of a, which is taken for that of b. */
            async function humanBehindTwoTasks(): Promise<TaskHarness & { message: SDKUserMessage }> {
                const { h, settled } = await openWithEndedTask();
                endTask(h, 'b');
                void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: human });
                flushMicrotasks();
                h.conductor.adoptWakeTurn(task);
                h.conductor.adoptWakeTurn(taskB);
                h.instances[0].emit(frames.assistantText('about a'));
                flushMicrotasks();
                return { h, settled, message: turnPrompts(h.instances[0])[0] };
            }

            it('a crash after its result does not report the later task\'s turn, which has not begun', async () => {
                const { h, settled } = await humanBehindTwoTasks();
                h.instances[0].emit(frames.resultSuccess({ result: 'a is done', ...frames.taskOrigin('run-a') }));
                flushMicrotasks();
                expect(h.conductor.status().turnAhead).toBeNull();

                h.instances[0].fail(new Error('worker crashed'));
                flushMicrotasks();

                expect(settled).toHaveBeenCalledTimes(1);
                expect(settled).toHaveBeenCalledWith(expect.objectContaining({ text: 'task a finished' }), expect.objectContaining({ status: 'completed', response: 'a is done' }));
                expect(h.journal.byKind('turn_failed')).toEqual([]);
                expect(handshakeOf(h.instances[1])).not.toContain('was cut off');
            });

            it('each turn gets its own result and its own partial work, however long the first one took', async () => {
                const { h, settled, message } = await humanBehindTwoTasks();
                h.clock.advance(6 * 60 * 1000);
                void h.conductor.interruptCurrent({ requestingChannelId: human });
                flushMicrotasks();
                h.instances[0].emit(frames.resultInterrupted(frames.taskOrigin('run-a')));
                h.instances[0].emit(frames.assistantText('about b'));
                flushMicrotasks();

                expect(settled).toHaveBeenCalledTimes(1);
                expect(settled).toHaveBeenCalledWith(expect.objectContaining({ text: 'task a finished' }), expect.objectContaining({
                    status: 'interrupted', partialWork: expect.objectContaining({ text: 'about a' }),
                }));
                const envelopeId = h.conductor.status().turnAhead?.envelopeId;
                expect(envelopeId).toEqual(expect.any(String));

                h.instances[0].emit(frames.resultInterrupted(frames.taskOrigin('run-b')));
                flushMicrotasks();
                expect(settled).toHaveBeenCalledTimes(2);
                expect(settled).toHaveBeenLastCalledWith(expect.objectContaining({ id: envelopeId, text: 'task b finished' }), expect.objectContaining({
                    status: 'interrupted', partialWork: expect.objectContaining({ text: 'about b' }),
                }));
                expect(turnPrompts(h.instances[0])).toEqual([message]);
                // Also not that b waited for too long.
                expect(h.logger.warn).not.toHaveBeenCalled();
            });

            it('the empty result of a notice that was handed on ends no turn, so the later task\'s turn still runs', async () => {
                const { h, settled } = await humanBehindTwoTasks();
                const before = h.conductor.status().turnAhead;
                expect(before).toMatchObject({ kind: 'task' });

                h.instances[0].emit(frames.resultSuccess({ result: '', num_turns: 0, ...frames.taskOrigin('run-a') }));
                flushMicrotasks();

                expect(h.conductor.status().turnAhead).toEqual(before);
                expect(settled).not.toHaveBeenCalled();
            });

            it('the result of a run that nobody announced shows it as well', async () => {
                const { h, settled } = await humanBehindTask();

                h.instances[0].emit(frames.resultSuccess(frames.taskOrigin('run-unknown')));
                flushMicrotasks();

                expect(h.conductor.status().turnAhead).toBeNull();
                expect(settled).not.toHaveBeenCalled();
            });
        });

        it('the cost of the task\'s turn is booked as spending', async () => {
            const { h } = await humanBehindTask();
            const events: LedgerEvent[] = [];
            h.ledgerStore.subscribe((_ledger, event) => events.push(event));
            h.clock.advance(5);

            h.instances[0].emit(frames.resultSuccess({ total_cost_usd: 0.1, ...frames.taskOrigin('run-a') }));
            flushMicrotasks();

            expect(events).toEqual([{ type: 'cost_update', cumulativeUsd: 0.1, at: new Date(5) }]);
        });

        it('a durable notice: the task\'s result does not consume it before the turn that reads it', async () => {
            const { h } = await openWithEndedTask();
            const consumed = jest.fn();
            h.conductor.appendWithoutTurn(notificationEnvelope(), consumed);
            flushMicrotasks();
            h.instances[0].emitAck(turnPrompts(h.instances[0])[0]);
            flushMicrotasks();
            const reply = h.conductor.submit(catchupEnvelope(), { priority: 'normal' });
            flushMicrotasks();
            h.conductor.adoptWakeTurn(task);
            h.instances[0].emit(frames.assistantText('about the task'));
            h.instances[0].emit(frames.resultSuccess(frames.taskOrigin('run-a')));
            flushMicrotasks();
            expect(consumed).not.toHaveBeenCalled();

            h.instances[0].emit(frames.resultSuccess(frames.echoOf(turnPrompts(h.instances[0])[1])));
            await reply;
            expect(consumed).toHaveBeenCalledTimes(1);
        });

        it('a retryable error of the task\'s turn fails that turn and does not send the person\'s message again', async () => {
            const { h, settled, reply, message } = await humanBehindTask();

            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'overloaded', api_error_status: 529, ...frames.taskOrigin('run-a') }));
            flushMicrotasks();
            h.clock.advance(FAST_RETRY_POLICY.maxDelayMs);
            flushMicrotasks();

            expect(turnPrompts(h.instances[0])).toEqual([message]);
            expect(settled).toHaveBeenCalledTimes(1);
            expect(settled).toHaveBeenCalledWith(expect.objectContaining({ kind: 'task' }), expect.objectContaining({ status: 'failed', response: null }));
            h.instances[0].emit(frames.resultSuccess({ result: 'hello', ...frames.echoOf(message) }));
            await expect(reply).resolves.toMatchObject({ status: 'completed', response: 'hello' });
        });

        describe('an interrupt while the task\'s turn runs', () => {
            async function interrupted(): Promise<WaitingHuman & { interrupting: Promise<void> }> {
                const waiting = await humanBehindTask();
                const interrupting = waiting.h.conductor.interruptCurrent({ requestingChannelId: human });
                flushMicrotasks();
                expect(waiting.h.instances[0].interruptCalls).toBe(1);
                return { ...waiting, interrupting };
            }

            it('stops the task\'s turn, and stops the waiting message as soon as it starts', async () => {
                const { h, settled, envelope, reply, message, interrupting } = await interrupted();

                h.instances[0].resolveInterrupt({ still_queued: [message.uuid!, 'a-quiet-notice'] });
                await interrupting;
                h.instances[0].emit(frames.resultInterrupted({ total_cost_usd: 0.1, ...frames.taskOrigin('run-a') }));
                flushMicrotasks();
                expect(settled).toHaveBeenCalledTimes(1);
                expect(settled).toHaveBeenCalledWith(expect.objectContaining({ kind: 'task' }), expect.objectContaining({
                    status: 'interrupted', cancellationSource: 'interrupt_current', partialWork: expect.objectContaining({ text: 'about the task' }),
                }));
                expect(h.conductor.status().turn).toMatchObject({ kind: 'discord', envelopeId: envelope.id });
                expect(h.instances[0].interruptCalls).toBe(1);

                h.instances[0].emit(initFor(message));
                flushMicrotasks();
                expect(h.instances[0].interruptCalls).toBe(2);
                h.instances[0].resolveInterrupt({ still_queued: [message.uuid!] });
                h.instances[0].emit(frames.assistantText('hel', frames.echoOf(message)));
                flushMicrotasks();
                expect(h.instances[0].interruptCalls).toBe(2);

                h.instances[0].emit(frames.resultInterrupted({ origin: { kind: 'human' }, ...frames.echoOf(message) }));
                await expect(reply).resolves.toMatchObject({ status: 'interrupted', cancellationSource: 'interrupt_current', partialWork: { text: 'hel' } });
                flushMicrotasks();
                // The work of the task's turn was cut off, so Izzy is told about it.
                expect(h.conductor.status().turn).toMatchObject({ kind: 'continuation' });
            });

            it('stops a message that started before the answer to the interrupt was read', async () => {
                const { h, message, interrupting } = await interrupted();
                h.instances[0].emit(frames.resultInterrupted(frames.taskOrigin('run-a')));
                h.instances[0].emit(initFor(message));
                flushMicrotasks();
                expect(h.instances[0].interruptCalls).toBe(1);

                h.instances[0].resolveInterrupt({ still_queued: [message.uuid!] });
                flushMicrotasks();
                expect(h.instances[0].interruptCalls).toBe(2);
                h.instances[0].resolveInterrupt();
                await interrupting;
            });

            it.each([
                ['the SDK no longer holds the message', { still_queued: ['another-message'] }],
                ['the SDK names no messages', undefined],
            ])('sends no second interrupt when %s', async (_name, receipt) => {
                const { h, message, interrupting } = await interrupted();
                h.instances[0].answerInterrupt(receipt);
                await interrupting;

                h.instances[0].emit(initFor(message));
                flushMicrotasks();

                expect(h.instances[0].interruptCalls).toBe(1);
            });

            it('sends no second interrupt for a message whose turn has ended by then', async () => {
                const { h, message, interrupting } = await interrupted();
                h.instances[0].emit(initFor(message));
                h.instances[0].emit(frames.resultInterrupted(frames.echoOf(message)));
                flushMicrotasks();
                h.instances[0].resolveInterrupt({ still_queued: [message.uuid!] });
                await interrupting;

                expect(h.instances[0].interruptCalls).toBe(1);
            });

            it('a second interrupt that fails is logged', async () => {
                const { h, message, interrupting } = await interrupted();
                h.instances[0].resolveInterrupt({ still_queued: [message.uuid!] });
                await interrupting;
                h.instances[0].emit(initFor(message));
                flushMicrotasks();
                const error = new Error('the process is gone');
                h.instances[0].rejectInterrupt(error);
                flushMicrotasks();

                expect(h.logger.error).toHaveBeenCalledWith({ error }, 'Conductor interrupt failed');
            });

            it('a task\'s turn that had already succeeded keeps its reply', async () => {
                const { h, settled } = await interrupted();

                h.instances[0].emit(frames.resultSuccess({ result: 'the task is done', ...frames.taskOrigin('run-a') }));
                flushMicrotasks();

                expect(settled).toHaveBeenCalledWith(expect.objectContaining({ kind: 'task' }), expect.objectContaining({ status: 'completed', response: 'the task is done' }));
            });
        });

        it('the partial work of the waiting message does not contain the work of the task\'s turn', async () => {
            const { h, reply, message } = await humanBehindTask();
            h.instances[0].emit(frames.resultSuccess(frames.taskOrigin('run-a')));
            void h.conductor.interruptCurrent({ requestingChannelId: human });
            flushMicrotasks();
            h.instances[0].emit(frames.resultInterrupted(frames.echoOf(message)));

            await expect(reply).resolves.toMatchObject({ status: 'interrupted', partialWork: undefined });
        });

        describe('what the subscribers hear while another turn runs ahead of the message', () => {
            /** The turn id and the text, or else the type, of each frame that a subscriber heard. */
            function listen(h: Harness): string[] {
                const heard: string[] = [];
                h.conductor.subscribeTurn((turnId, frame) => {
                    const block = frame.type === 'assistant' ? frame.message.content[0] : undefined;
                    heard.push(`${turnId}: ${block?.type === 'text' ? block.text : frame.type}`);
                });
                return heard;
            }

            it('nothing of an announced turn, also when no frame showed its start', async () => {
                const { h } = await openWithEndedTask();
                const heard = listen(h);
                const envelope = discordEnvelope();
                void h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: human });
                flushMicrotasks();
                h.conductor.adoptWakeTurn(task);

                h.instances[0].emit(frames.assistantText('about the task'));
                h.instances[0].emit(frames.assistantToolUse('Bash', {}, 'tool-of-task'));
                h.instances[0].emit(frames.resultSuccess(frames.taskOrigin('run-a')));
                flushMicrotasks();
                const [message] = turnPrompts(h.instances[0]);
                h.instances[0].emit(initFor(message));
                h.instances[0].emit(frames.assistantText('hello', frames.echoOf(message)));
                flushMicrotasks();

                expect(heard).toEqual([`${envelope.id}: system`, `${envelope.id}: hello`]);
            });

            it.each([
                ['before', true],
                ['after', false],
            ])('nothing of a turn that nobody announced, when the message is pushed %s its start', async (_name, pushedFirst) => {
                const h = build();
                await openWith(h);
                const heard = listen(h);
                if(!pushedFirst) {
                    h.instances[0].emit(frames.init('sess-1'));
                    flushMicrotasks();
                }
                heard.length = 0;
                const envelope = discordEnvelope();
                const reply = h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: human });
                flushMicrotasks();
                if(pushedFirst) {
                    h.instances[0].emit(frames.init('sess-1'));
                }
                h.instances[0].emit(frames.assistantText('about something else'));
                h.instances[0].emit(frames.resultSuccess(frames.taskOrigin('run-x')));
                flushMicrotasks();
                expect(heard).toEqual([]);

                const [message] = turnPrompts(h.instances[0]);
                void h.conductor.interruptCurrent({ requestingChannelId: human });
                h.instances[0].emit(initFor(message));
                h.instances[0].emit(frames.resultInterrupted(frames.echoOf(message)));
                await expect(reply).resolves.toMatchObject({ status: 'interrupted', partialWork: undefined });
                expect(heard).toEqual([`${envelope.id}: system`, `${envelope.id}: result`]);
            });
        });

        it('a message answered inside the task\'s turn: the one result ends both, and the task\'s announcement is forgotten', async () => {
            const { h, settled, envelope, reply, message } = await humanBehindTask(channelUnknown());
            h.instances[0].emit(frames.assistantText('both', frames.echoOf(message)));

            h.instances[0].emit(frames.resultSuccess({
                result: 'both', total_cost_usd: 0.1, ...frames.taskOrigin('run-a'), user_message_uuid: 'another', user_message_uuids: [message.uuid!, 'another'],
            }));

            await expect(reply).resolves.toMatchObject({ status: 'completed', envelopeId: envelope.id, response: 'both' });
            flushMicrotasks();
            expect(settled).not.toHaveBeenCalled();
            expect(h.journal.byKind('envelope_submitted').map(entry => entry.kind)).toEqual(['discord']);
            expect(h.ledgerStore.get().cost.cumulativeUsd).toBe(0.1);
            expect(h.ledgerStore.get().turn).toBeNull();
            // The next turn that the SDK starts is not taken for the task's.
            h.instances[0].emit(frames.assistantText('something else'));
            flushMicrotasks();
            expect(h.conductor.status().turn).toMatchObject({ kind: 'notification' });
        });

        it('a message whose result names no task still ends the announcement that ran ahead of it', async () => {
            const { h, reply, message } = await humanBehindTask(channelUnknown());
            h.instances[0].emit(frames.resultSuccess(frames.echoOf(message)));
            await reply;
            expect(h.conductor.status()).toMatchObject({ turn: null, turnAhead: null });

            h.instances[0].emit(frames.assistantText('something else'));
            flushMicrotasks();
            expect(h.conductor.status().turn).toMatchObject({ kind: 'notification' });
        });

        it('a task\'s turn is matched by its run and not by its age', async () => {
            const { h, settled } = await humanBehindTask();
            h.clock.advance(20 * 60 * 1000);
            h.instances[0].emit(frames.assistantText('still about the task'));
            flushMicrotasks();

            h.instances[0].emit(frames.resultSuccess({ result: 'the task is done', ...frames.taskOrigin('run-a') }));
            flushMicrotasks();

            expect(settled).toHaveBeenCalledWith(expect.objectContaining({ kind: 'task', channelId: launchChannel }), expect.objectContaining({ response: 'the task is done' }));
            expect(h.logger.warn).not.toHaveBeenCalled();
        });

        describe('when the first text of the task\'s turn comes later than five minutes', () => {
            const LATE_MS = 6 * 60 * 1000;
            const lateResult = frames.resultSuccess({ result: 'the task is done', ...frames.taskOrigin('run-a') });

            it('its result still settles it while a message waits, and says once that the notice expired', async () => {
                const { h, settled } = await openWithEndedTask();
                const envelope = discordEnvelope();
                void h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: human });
                flushMicrotasks();
                h.conductor.adoptWakeTurn(task);
                h.clock.advance(LATE_MS);
                h.instances[0].emit(frames.assistantText('about the task'));
                h.instances[0].emit(frames.assistantText('more about the task'));
                h.instances[0].emit(lateResult);
                flushMicrotasks();

                expect(settled).toHaveBeenCalledTimes(1);
                expect(settled).toHaveBeenCalledWith(expect.objectContaining({ kind: 'task', channelId: launchChannel }), expect.objectContaining({ response: 'the task is done' }));
                expect(h.conductor.status().turn).toMatchObject({ envelopeId: envelope.id });
                expect(h.logger.warn).toHaveBeenCalledTimes(1);
            });

            it('its result still settles it while no message waits', async () => {
                const { h, settled } = await openWithEndedTask();
                h.conductor.adoptWakeTurn(task);
                h.clock.advance(LATE_MS);
                h.instances[0].emit(frames.assistantText('about the task'));
                flushMicrotasks();
                expect(h.conductor.status().turn).toMatchObject({ kind: 'notification' });

                h.instances[0].emit(lateResult);
                flushMicrotasks();

                expect(settled).toHaveBeenCalledTimes(1);
                expect(settled).toHaveBeenCalledWith(expect.objectContaining({ kind: 'task', channelId: launchChannel }), expect.objectContaining({ response: 'the task is done' }));
            });

            it('a result that does not name its run does not settle it', async () => {
                const { h, settled } = await openWithEndedTask();
                h.conductor.adoptWakeTurn(task);
                h.clock.advance(LATE_MS);
                h.instances[0].emit(frames.assistantText('something else'));
                h.instances[0].emit(frames.resultSuccess({ origin: { kind: 'task-notification' } }));
                flushMicrotasks();

                expect(settled).not.toHaveBeenCalled();
            });
        });

        it('a result of a run that nobody announced counts only its cost', async () => {
            const { h, settled, envelope, message, reply } = await humanBehindTask();

            h.instances[0].emit(frames.resultSuccess({ result: 'a stranger', total_cost_usd: 0.1, ...frames.taskOrigin('run-unknown') }));
            flushMicrotasks();
            expect(settled).not.toHaveBeenCalled();
            expect(h.conductor.status().turn).toMatchObject({ envelopeId: envelope.id });
            expect(h.ledgerStore.get().cost.cumulativeUsd).toBe(0.1);

            h.instances[0].emit(frames.resultSuccess({ result: 'the task is done', ...frames.taskOrigin('run-a') }));
            flushMicrotasks();
            expect(settled).toHaveBeenCalledTimes(1);
            h.instances[0].emit(frames.resultSuccess(frames.echoOf(message)));
            await reply;
        });

        it('a result of a task that names only other messages ends the task\'s turn', async () => {
            const { h, settled, envelope } = await humanBehindTask();

            h.instances[0].emit(frames.resultSuccess({ ...frames.taskOrigin('run-a'), user_message_uuids: ['an older message'] }));
            flushMicrotasks();

            expect(settled).toHaveBeenCalledTimes(1);
            expect(h.conductor.status().turn).toMatchObject({ envelopeId: envelope.id });
            expect(h.logger.warn).not.toHaveBeenCalled();
        });

        it('a result with the origin of a person and only other ids is ignored', async () => {
            const { h, settled, envelope } = await humanBehindTask();

            h.instances[0].emit(frames.resultSuccess({ total_cost_usd: 0.1, origin: { kind: 'human' }, user_message_uuids: ['an older message'] }));
            flushMicrotasks();

            expect(settled).not.toHaveBeenCalled();
            expect(h.conductor.status().turn).toMatchObject({ envelopeId: envelope.id });
            expect(h.ledgerStore.get().cost.cumulativeUsd).toBe(0);
        });

        it('a result with neither an id nor the origin of a task or an agent ends the current turn', async () => {
            const { h, reply } = await humanBehindTask(channelUnknown());

            h.instances[0].emit(frames.resultInterrupted({ origin: { kind: 'human' } }));

            await expect(reply).resolves.toMatchObject({ status: 'failed' });
            expect(h.conductor.status().turn).toBeNull();
        });

        it('a task\'s result does not end a running compaction', async () => {
            const { h } = await openWithEndedTask();
            const first = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: human });
            flushMicrotasks();
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 60 }));
            h.instances[0].emit(frames.resultSuccess());
            await first;
            flushMicrotasks();
            expect(h.conductor.status().turn).toMatchObject({ kind: 'compact' });
            h.conductor.adoptWakeTurn(task);

            h.instances[0].emit(frames.resultSuccess(frames.taskOrigin('run-a')));
            flushMicrotasks();

            expect(h.conductor.status().turn).toMatchObject({ kind: 'compact' });
            expect(h.ledgerStore.get().compaction).toBe('compacting');
            expect(h.journal.byKind('compaction_failed')).toEqual([]);
        });

        it('another agent\'s result ends only the peer\'s turn', async () => {
            const h = build();
            await openWith(h);
            const envelope = discordEnvelope();
            void h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: human });
            flushMicrotasks();
            const peer = peerEnvelope();
            h.conductor.adoptPeerTurn(peer);
            h.instances[0].emit(frames.assistantText('to'));
            flushMicrotasks();
            h.conductor.adoptWakeTurn(task);
            h.instances[0].emit(frames.assistantText('to the peer'));

            h.instances[0].emit(frames.resultSuccess({ result: 'to the peer', origin: { kind: 'peer', from: 'uds:/tmp/peer.sock' } }));
            flushMicrotasks();

            expect(h.conductor.status().turn).toMatchObject({ envelopeId: envelope.id });
            expect(h.journal.byKind('turn_completed')).toEqual([{ type: 'turn_completed', at: expect.any(Date), envelopeId: peer.id, kind: 'peer', responseText: 'to the peer' }]);
        });

        describe('while no message waits', () => {
            it('a task\'s turn that ended without any text is settled with its error', async () => {
                const { h, settled } = await openWithEndedTask();
                h.conductor.adoptWakeTurn(task);

                h.instances[0].emit(frames.resultInterrupted({ subtype: 'error_max_turns', total_cost_usd: 0.1, ...frames.taskOrigin('run-a') }));
                flushMicrotasks();

                expect(settled).toHaveBeenCalledTimes(1);
                expect(settled).toHaveBeenCalledWith(expect.objectContaining({ kind: 'task', channelId: launchChannel }), expect.objectContaining({ status: 'failed' }));
                expect(h.conductor.status().turn).toBeNull();
                expect(h.ledgerStore.get()).toMatchObject({ turn: null, cost: { cumulativeUsd: 0.1 } });
                expect(h.ledgerStore.get().lastTurnEndedAt).toEqual(new Date(0));
                h.instances[0].emit(frames.assistantText('something else'));
                flushMicrotasks();
                expect(h.conductor.status().turn).toMatchObject({ kind: 'notification' });
            });

            // Two tasks that end together: the SDK answers the first notice with an empty result and
            // handles both in the turn of the second.
            it('an empty result of no model call only ends the announcement', async () => {
                const { h, settled } = await openWithEndedTask();
                h.conductor.adoptWakeTurn(task);

                h.instances[0].emit(frames.resultSuccess({ result: '', num_turns: 0, ...frames.taskOrigin('run-a') }));
                flushMicrotasks();

                expect(settled).not.toHaveBeenCalled();
                expect(h.journal.byKind('envelope_submitted')).toEqual([]);
                h.conductor.adoptWakeTurn({ taskId: 'task-b', toolUseId: 'tool-b', summary: 'task b finished' });
                expect(h.logger.warn).not.toHaveBeenCalled();
                h.instances[0].emit(frames.assistantText('about both'));
                h.instances[0].emit(frames.resultSuccess({ result: 'about both', ...frames.taskOrigin('run-b') }));
                flushMicrotasks();
                expect(settled).toHaveBeenCalledTimes(1);
                expect(settled).toHaveBeenCalledWith(expect.objectContaining({ text: 'task b finished' }), expect.objectContaining({ response: 'about both' }));
            });

            it.each([
                ['no model call and an error subtype', frames.resultInterrupted({ num_turns: 0 }), 'failed'],
                ['no model call and the error flag', frames.resultSuccess({ num_turns: 0, is_error: true, result: 'refused' }), 'failed'],
                ['one model call without text', frames.resultSuccess({ num_turns: 1, result: '' }), 'completed'],
            ])('a result of %s settles the task\'s turn', async (_name, result, status) => {
                const { h, settled } = await openWithEndedTask();
                h.conductor.adoptWakeTurn(task);

                h.instances[0].emit({ ...result, ...frames.taskOrigin('run-a') });
                flushMicrotasks();

                expect(settled).toHaveBeenCalledTimes(1);
                expect(settled).toHaveBeenCalledWith(expect.objectContaining({ kind: 'task' }), expect.objectContaining({ status }));
            });

            it('the result of a named task does not go to a notice whose run is not known', async () => {
                const { h, settled } = await openWithEndedTask();
                h.conductor.adoptWakeTurn(task);
                h.instances[0].emit(frames.assistantText('about a'));
                flushMicrotasks();
                h.conductor.adoptWakeTurn({ taskId: 'task-unknown', toolUseId: 'tool-unknown', summary: 'unknown finished' });

                h.instances[0].emit(frames.resultSuccess({ result: 'about a', ...frames.taskOrigin('run-a') }));
                flushMicrotasks();

                expect(settled).toHaveBeenCalledTimes(1);
                expect(settled).toHaveBeenCalledWith(expect.objectContaining({ text: 'task a finished' }), expect.objectContaining({ response: 'about a' }));
                h.instances[0].emit(frames.assistantText('about the other'));
                flushMicrotasks();
                expect(h.conductor.status().turn).toMatchObject({ kind: 'task' });
            });

            it('a notice that overtook the last text of a task\'s turn still gets its own turn\'s result', async () => {
                const { h, settled } = await openWithEndedTask();
                endTask(h, 'b');
                flushMicrotasks();
                h.conductor.adoptWakeTurn(task);
                h.instances[0].emit(frames.assistantText('about a'));
                flushMicrotasks();
                h.conductor.adoptWakeTurn({ taskId: 'task-b', toolUseId: 'tool-b', summary: 'task b finished' });
                h.instances[0].emit(frames.assistantText('more about a'));
                h.instances[0].emit(frames.resultSuccess({ result: 'more about a', ...frames.taskOrigin('run-a') }));
                flushMicrotasks();
                h.instances[0].emit(frames.assistantText('about b'));
                h.instances[0].emit(frames.resultSuccess({ result: 'about b', ...frames.taskOrigin('run-b') }));
                flushMicrotasks();

                expect(settled.mock.calls.map(([envelope, result]) => [(envelope as QueryEnvelope).text, (result as TurnResult).response])).toEqual([
                    ['task a finished', 'more about a'], ['task b finished', 'about b'],
                ]);
            });

            describe('the result names another turn than the notice that the turn was opened for', () => {
                const CONFLICT = 'The result of a turn that the SDK started names another cause than the notice that the turn was opened for';
                const taskB = { taskId: 'task-b', toolUseId: 'tool-b', summary: 'task b finished' };

                /** Two tasks have ended, and the notice of the second came before the first text of the first one's turn. */
                async function bothAnnounced(): Promise<TaskHarness> {
                    const both = await openWithEndedTask();
                    endTask(both.h, 'b');
                    flushMicrotasks();
                    both.h.conductor.adoptWakeTurn(task);
                    both.h.conductor.adoptWakeTurn(taskB);
                    both.h.instances[0].emit(frames.assistantText('about a'));
                    flushMicrotasks();
                    return both;
                }

                it('an older run of the same task: its reply does not go to the newer notice, which its own result settles', async () => {
                    const { h, settled } = await openWithEndedTask();
                    const again = { task_id: 'task-a', run_id: 'run-a2', tool_use_id: 'tool-a' };
                    h.instances[0].emit(frames.taskStarted(again));
                    h.instances[0].emit(frames.taskNotification('completed', again));
                    flushMicrotasks();
                    h.conductor.adoptWakeTurn(task);
                    h.instances[0].emit(frames.assistantText('about the first run'));
                    h.instances[0].emit(frames.resultSuccess({ result: 'the first run', total_cost_usd: 0.1, ...frames.taskOrigin('run-a') }));
                    flushMicrotasks();

                    expect(settled).not.toHaveBeenCalled();
                    expect(h.journal.byKind('turn_completed')).toEqual([]);
                    expect(h.conductor.status().turn).toBeNull();
                    expect(h.ledgerStore.get()).toMatchObject({ turn: null, cost: { cumulativeUsd: 0.1 } });
                    expect(h.logger.warn).toHaveBeenCalledTimes(1);
                    expect(h.logger.warn).toHaveBeenCalledWith({ origin: frames.taskOrigin('run-a').origin, announced: false }, CONFLICT);

                    h.instances[0].emit(frames.assistantText('about the second run'));
                    h.instances[0].emit(frames.resultSuccess({ result: 'the second run', ...frames.taskOrigin('run-a2') }));
                    flushMicrotasks();
                    expect(settled).toHaveBeenCalledTimes(1);
                    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ kind: 'task', channelId: launchChannel }), expect.objectContaining({ response: 'the second run' }));
                    expect(h.logger.warn).toHaveBeenCalledTimes(1);
                });

                it('another task: each reply goes to its own launch, and the warning says that the notice was known', async () => {
                    const { h, settled } = await bothAnnounced();
                    h.instances[0].emit(frames.resultSuccess({ result: 'a is done', ...frames.taskOrigin('run-a') }));
                    flushMicrotasks();

                    expect(settled.mock.calls).toEqual([[
                        expect.objectContaining({ text: 'task a finished', channelId: launchChannel, authorId: launchAuthor }), expect.objectContaining({ status: 'completed', response: 'a is done' }),
                    ]]);
                    const [envelope] = settled.mock.calls[0] as [QueryEnvelope];
                    expect(h.journal.byKind('envelope_submitted').at(-1)).toMatchObject({ envelopeId: envelope.id, channelId: launchChannel });
                    expect(h.journal.byKind('turn_completed')).toEqual([{ type: 'turn_completed', at: expect.any(Date), envelopeId: envelope.id, kind: 'task', responseText: 'a is done' }]);
                    expect(h.logger.warn).toHaveBeenCalledWith({ origin: frames.taskOrigin('run-a').origin, announced: true }, CONFLICT);

                    h.instances[0].emit(frames.assistantText('about b'));
                    h.instances[0].emit(frames.resultSuccess({ result: 'b is done', ...frames.taskOrigin('run-b') }));
                    flushMicrotasks();
                    expect(settled).toHaveBeenCalledTimes(2);
                    expect(settled).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'task b finished', channelId: undefined }), expect.objectContaining({ response: 'b is done' }));
                });

                it('two announced runs of one task: both replies go to the channel that launched it', async () => {
                    const { h, settled } = await openWithEndedTask();
                    h.conductor.adoptWakeTurn(task);
                    const again = { task_id: 'task-a', run_id: 'run-a2', tool_use_id: 'tool-a' };
                    h.instances[0].emit(frames.taskStarted(again));
                    h.instances[0].emit(frames.taskNotification('completed', again));
                    flushMicrotasks();
                    h.conductor.adoptWakeTurn({ ...task, summary: 'task a finished again' });
                    h.instances[0].emit(frames.assistantText('about the first run'));
                    h.instances[0].emit(frames.resultSuccess({ result: 'the first run', ...frames.taskOrigin('run-a') }));
                    h.instances[0].emit(frames.resultSuccess({ result: 'the second run', ...frames.taskOrigin('run-a2') }));
                    flushMicrotasks();

                    expect(settled.mock.calls).toEqual([
                        [expect.objectContaining({ text: 'task a finished', channelId: launchChannel }), expect.objectContaining({ response: 'the first run' })],
                        [expect.objectContaining({ text: 'task a finished again', channelId: launchChannel }), expect.objectContaining({ response: 'the second run' })],
                    ]);
                });

                // The SDK can have put the second notice into the first one's turn, and then no turn of its own comes.
                it('the queue does not wait for a turn of the notice, and neither does a later turn of the SDK take it', async () => {
                    const { h, settled } = await bothAnnounced();
                    const envelope = discordEnvelope();
                    const reply = h.conductor.submit(envelope, { priority: 'normal' });
                    h.instances[0].emit(frames.resultSuccess({ result: 'about both', ...frames.taskOrigin('run-a') }));
                    flushMicrotasks();
                    expect(h.conductor.status().turn).toMatchObject({ envelopeId: envelope.id });
                    h.instances[0].emit(frames.resultSuccess(frames.echoOf(turnPrompts(h.instances[0])[0])));
                    await reply;

                    h.instances[0].emit(frames.assistantText('something else'));
                    flushMicrotasks();
                    expect(h.conductor.status().turn).toMatchObject({ kind: 'notification' });
                    expect(settled).toHaveBeenCalledTimes(1);
                });

                it('a task, for a turn opened for a peer\'s message: the message still waits for its own turn', async () => {
                    const { h, settled } = await openWithEndedTask();
                    const peer = peerEnvelope();
                    h.conductor.adoptPeerTurn(peer);
                    h.conductor.adoptWakeTurn(task);
                    h.instances[0].emit(frames.assistantText('about the task'));
                    h.instances[0].emit(frames.resultSuccess({ result: 'the task is done', ...frames.taskOrigin('run-a') }));
                    flushMicrotasks();
                    expect(settled).toHaveBeenCalledTimes(1);
                    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ kind: 'task', channelId: launchChannel }), expect.objectContaining({ response: 'the task is done' }));

                    h.instances[0].emit(frames.assistantText('to the peer'));
                    flushMicrotasks();
                    expect(h.conductor.status().turn).toMatchObject({ kind: 'peer', envelopeId: peer.id });
                });

                it('a peer, for a turn opened for a task', async () => {
                    const { h, settled } = await openWithEndedTask();
                    h.conductor.adoptWakeTurn(task);
                    h.instances[0].emit(frames.assistantText('to the peer'));
                    h.instances[0].emit(frames.resultSuccess({ result: 'to the peer', origin: { kind: 'peer', from: 'uds:/tmp/peer.sock' } }));
                    flushMicrotasks();
                    expect(settled).not.toHaveBeenCalled();

                    h.instances[0].emit(frames.resultSuccess({ result: 'the task is done', ...frames.taskOrigin('run-a') }));
                    flushMicrotasks();
                    expect(settled).toHaveBeenCalledTimes(1);
                });

                it('an interrupted turn whose cause nobody announced still leaves a note of its work', async () => {
                    const { h, settled } = await openWithEndedTask();
                    h.conductor.adoptWakeTurn(task);
                    h.instances[0].emit(frames.assistantText('half of the work'));
                    flushMicrotasks();
                    void h.conductor.interruptCurrent();
                    h.instances[0].emit(frames.resultInterrupted(frames.taskOrigin('run-unknown')));
                    flushMicrotasks();

                    expect(settled).not.toHaveBeenCalled();
                    expect(h.conductor.status().turn).toMatchObject({ kind: 'continuation' });
                });
            });

            it.each([
                ['the result does not name a run', task, { origin: { kind: 'task-notification' } } as const],
                ['the host does not know the run', { ...task, taskId: 'task-unknown' }, frames.taskOrigin('run-a')],
            ])('a turn opened for a notice is settled by its result when %s', async (_name, notice, origin) => {
                const lookup = jest.fn(() => undefined);
                const { h, settled } = await openWithEndedTask({ taskLaunches: { lookup, seed: jest.fn() } });
                h.conductor.adoptWakeTurn(notice);
                h.instances[0].emit(frames.assistantText('about the task'));
                h.instances[0].emit(frames.resultSuccess({ result: 'the task is done', ...origin }));
                flushMicrotasks();

                expect(settled).toHaveBeenCalledTimes(1);
                expect(settled).toHaveBeenCalledWith(expect.objectContaining({ text: 'task a finished' }), expect.objectContaining({ response: 'the task is done' }));
                expect(h.logger.warn).not.toHaveBeenCalled();
                expect(lookup).toHaveBeenCalledTimes(1);
                // Dealt with: the next turn that the SDK starts is not taken for the task's.
                h.instances[0].emit(frames.assistantText('something else'));
                flushMicrotasks();
                expect(h.conductor.status().turn).toMatchObject({ kind: 'notification' });
            });

            it('a peer\'s result settles the turn of that peer\'s message, not a message that came later', async () => {
                const h = build();
                await openWith(h);
                const [first, second] = [peerEnvelope(), peerEnvelope()];
                h.conductor.adoptPeerTurn(first);
                h.instances[0].emit(frames.assistantText('to the first'));
                flushMicrotasks();
                h.conductor.adoptPeerTurn(second);
                h.instances[0].emit(frames.resultSuccess({ result: 'to the first', origin: { kind: 'peer', from: 'uds:/tmp/peer.sock' } }));
                flushMicrotasks();

                expect(h.journal.byKind('turn_completed')).toEqual([{ type: 'turn_completed', at: expect.any(Date), envelopeId: first.id, kind: 'peer', responseText: 'to the first' }]);
                expect(h.logger.warn).not.toHaveBeenCalled();
                h.instances[0].emit(frames.assistantText('to the second'));
                flushMicrotasks();
                expect(h.conductor.status().turn).toMatchObject({ envelopeId: second.id });
            });

            it('a quiet notice read inside a task\'s turn does not hide the result of that turn', async () => {
                const { h, settled } = await openWithEndedTask();
                const consumed = jest.fn();
                h.conductor.adoptWakeTurn(task);
                h.instances[0].emit(frames.assistantText('about the task'));
                flushMicrotasks();
                h.conductor.appendWithoutTurn(notificationEnvelope(), consumed);
                flushMicrotasks();

                h.instances[0].emit(frames.resultSuccess({ result: 'the task is done', ...frames.taskOrigin('run-a'), ...frames.echoOf(turnPrompts(h.instances[0])[0]) }));
                flushMicrotasks();

                expect(settled).toHaveBeenCalledWith(expect.objectContaining({ kind: 'task' }), expect.objectContaining({ response: 'the task is done' }));
                expect(h.conductor.status().turn).toBeNull();
                expect(consumed).toHaveBeenCalledTimes(1);
            });

            describe('a quiet notice that the result of a turn names, when nobody announced that turn', () => {
                async function quietNotice(): Promise<{ h: Harness, consumed: ReturnType<typeof jest.fn>, notice: SDKUserMessage }> {
                    const h = build();
                    await openWith(h);
                    const consumed = jest.fn();
                    h.conductor.appendWithoutTurn(notificationEnvelope({ text: 'remember this' }), consumed);
                    flushMicrotasks();
                    return { h, consumed, notice: turnPrompts(h.instances[0])[0] };
                }

                it('is consumed, and a requested resume does not send it again', async () => {
                    const { h, consumed, notice } = await quietNotice();
                    endTask(h, 'b');
                    flushMicrotasks();
                    h.conductor.adoptWakeTurn({ taskId: 'task-b', toolUseId: 'tool-b', summary: 'task b finished' });
                    h.instances[0].emit(frames.assistantToolUse('Bash', {}, 'tool-of-task'));
                    h.instances[0].emit(frames.assistantText('noted', frames.echoOf(notice)));
                    h.instances[0].emit(frames.resultSuccess({ ...frames.taskOrigin('run-unknown'), ...frames.echoOf(notice) }));
                    flushMicrotasks();
                    expect(consumed).toHaveBeenCalledTimes(1);

                    h.conductor.requestReopen('an identity change');
                    h.clock.advance(DEFAULT_CONFIG.reopenTaskWaitMs);
                    flushMicrotasks();
                    h.instances[1].emit(frames.init('sess-1'));
                    flushMicrotasks();
                    expect(turnPrompts(h.instances[1])).toEqual([]);
                    expect(consumed).toHaveBeenCalledTimes(1);
                });

                it('is consumed while a person\'s message waits, also when that message was interrupted', async () => {
                    const { h, consumed, notice } = await quietNotice();
                    void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: human });
                    flushMicrotasks();
                    void h.conductor.interruptCurrent({ requestingChannelId: human });
                    h.instances[0].emit(frames.resultSuccess({ ...frames.taskOrigin('run-unknown'), ...frames.echoOf(notice) }));
                    flushMicrotasks();

                    expect(consumed).toHaveBeenCalledTimes(1);
                });

                it.each([
                    ['an error', frames.resultInterrupted()],
                    ['an error that the SDK does not flag', frames.resultInterrupted({ is_error: false })],
                    ['an error with the subtype of a success', frames.resultSuccess({ is_error: true })],
                    ['no model call', frames.resultSuccess({ num_turns: 0 })],
                ])('is not consumed by a result of %s', async (_name, result) => {
                    const { h, consumed, notice } = await quietNotice();

                    h.instances[0].emit({ ...result, ...frames.taskOrigin('run-unknown'), ...frames.echoOf(notice) });
                    flushMicrotasks();

                    expect(consumed).not.toHaveBeenCalled();
                });
            });
        });

        describe('a notice answered inside a person\'s turn', () => {
            /** A person's turn that runs a tool; the task's notice is put into it, and then the turn goes on. */
            async function noticeInsideTurn(h: Harness, goesOn = true, notice = task): Promise<{ reply: Promise<TurnResult>, message: SDKUserMessage }> {
                const reply = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: human });
                flushMicrotasks();
                const [message] = turnPrompts(h.instances[0]);
                h.instances[0].emit(frames.assistantToolUse('Bash', {}, 'tool-host', frames.echoOf(message)));
                flushMicrotasks();
                h.conductor.adoptWakeTurn(notice);
                if(goesOn) {
                    h.instances[0].emit(frames.assistantText('both'));
                }
                h.instances[0].emit(frames.resultSuccess({ result: 'both', origin: { kind: 'human' }, ...frames.echoOf(message) }));
                await reply;
                flushMicrotasks();
                return { reply, message };
            }

            it('is not taken for the next turn that the SDK starts, and holds no requested reopen', async () => {
                const { h, settled } = await openWithEndedTask(channelUnknown());
                await noticeInsideTurn(h);

                h.instances[0].emit(frames.assistantText('something else'));
                flushMicrotasks();
                expect(h.conductor.status().turn).toMatchObject({ kind: 'notification' });
                h.instances[0].emit(frames.resultSuccess());
                flushMicrotasks();
                expect(settled).not.toHaveBeenCalled();

                h.clock.advance(5000);
                h.conductor.requestReopen('an identity change');
                flushMicrotasks();
                expect(h.instances).toHaveLength(2);
            });

            it('is forgotten once the SDK has ended a later turn of its own', async () => {
                const { h, settled } = await openWithEndedTask();
                await noticeInsideTurn(h);
                h.instances[0].emit(frames.assistantText('something else'));
                h.instances[0].emit(frames.resultSuccess());

                h.instances[0].emit(frames.resultSuccess(frames.taskOrigin('run-a')));
                flushMicrotasks();

                expect(settled).not.toHaveBeenCalled();
            });

            /** A person's whole turn, with no notice in it. */
            async function plainTurn(h: Harness): Promise<void> {
                const reply = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: human });
                flushMicrotasks();
                const message = turnPrompts(h.instances[0]).at(-1)!;
                h.instances[0].emit(frames.assistantText('hello', frames.echoOf(message)));
                h.instances[0].emit(frames.resultSuccess(frames.echoOf(message)));
                await reply;
            }

            it('is forgotten once a later turn of a person has ended', async () => {
                const { h, settled } = await openWithEndedTask();
                await noticeInsideTurn(h);
                await plainTurn(h);

                h.instances[0].emit(frames.resultSuccess(frames.taskOrigin('run-a')));
                flushMicrotasks();

                expect(settled).not.toHaveBeenCalled();
            });

            it('the end of a later turn does not forget the notice of that turn', async () => {
                const { h, settled } = await openWithEndedTask();
                endTask(h, 'b');
                flushMicrotasks();
                await noticeInsideTurn(h);
                const reply = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: human });
                flushMicrotasks();
                const message = turnPrompts(h.instances[0]).at(-1)!;
                h.instances[0].emit(frames.assistantText('hello', frames.echoOf(message)));
                flushMicrotasks();
                h.conductor.adoptWakeTurn({ taskId: 'task-b', toolUseId: 'tool-b', summary: 'task b finished' });
                h.instances[0].emit(frames.assistantText('and b'));
                h.instances[0].emit(frames.resultSuccess(frames.echoOf(message)));
                await reply;

                h.instances[0].emit(frames.resultSuccess({ result: 'b is done', ...frames.taskOrigin('run-b') }));
                flushMicrotasks();
                expect(settled).toHaveBeenCalledTimes(1);
                expect(settled).toHaveBeenCalledWith(expect.objectContaining({ text: 'task b finished' }), expect.objectContaining({ response: 'b is done' }));
            });

            it('of two that ended together, the second gets its reply after the empty result of the first', async () => {
                const { h, settled } = await openWithEndedTask();
                endTask(h, 'b');
                const reply = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: human });
                flushMicrotasks();
                const [message] = turnPrompts(h.instances[0]);
                h.instances[0].emit(frames.assistantText('hel', frames.echoOf(message)));
                flushMicrotasks();
                // Both hook calls overtake the last text of the person's turn.
                h.conductor.adoptWakeTurn(task);
                h.conductor.adoptWakeTurn({ taskId: 'task-b', toolUseId: 'tool-b', summary: 'task b finished' });
                h.instances[0].emit(frames.assistantText('hello'));
                h.instances[0].emit(frames.resultSuccess(frames.echoOf(message)));
                await reply;

                h.instances[0].emit(frames.resultSuccess({ result: '', num_turns: 0, ...frames.taskOrigin('run-a') }));
                h.instances[0].emit(frames.resultSuccess({ result: 'about both', ...frames.taskOrigin('run-b') }));
                flushMicrotasks();

                expect(settled).toHaveBeenCalledTimes(1);
                expect(settled).toHaveBeenCalledWith(expect.objectContaining({ text: 'task b finished' }), expect.objectContaining({ response: 'about both' }));
            });

            it.each([
                ['', task],
                [', also when the host does not know the run either', { ...task, taskId: 'task-unknown' }],
            ])('is not taken for a result that does not name its run%s', async (_name, notice) => {
                const { h, settled } = await openWithEndedTask();
                await noticeInsideTurn(h, true, notice);

                h.instances[0].emit(frames.resultSuccess({ origin: { kind: 'task-notification' } }));
                flushMicrotasks();

                expect(settled).not.toHaveBeenCalled();
            });

            it('a peer\'s message is not taken for the next turn that the SDK starts either', async () => {
                const h = build();
                await openWith(h);
                const reply = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: human });
                flushMicrotasks();
                const [message] = turnPrompts(h.instances[0]);
                h.instances[0].emit(frames.assistantText('hello', frames.echoOf(message)));
                flushMicrotasks();
                h.conductor.adoptPeerTurn(peerEnvelope());
                h.instances[0].emit(frames.assistantText('both'));
                h.instances[0].emit(frames.resultSuccess(frames.echoOf(message)));
                await reply;

                h.instances[0].emit(frames.assistantText('something else'));
                flushMicrotasks();
                expect(h.conductor.status().turn).toMatchObject({ kind: 'notification' });
                // A peer's result names no message, so it does not bring the old one back.
                h.instances[0].emit(frames.resultSuccess({ origin: { kind: 'peer', from: 'uds:/tmp/peer.sock' } }));
                flushMicrotasks();
                expect(h.journal.byKind('envelope_submitted').map(entry => entry.kind)).toEqual(['discord']);
            });

            it('makes room for the next task\'s notice', async () => {
                const { h } = await openWithEndedTask();
                await noticeInsideTurn(h);

                h.conductor.adoptWakeTurn({ taskId: 'task-b', toolUseId: 'tool-b', summary: 'task b finished' });
                h.instances[0].emit(frames.assistantText('about b'));
                flushMicrotasks();

                expect(h.conductor.status().turn).toMatchObject({ kind: 'task', channelId: undefined });
                expect(h.logger.debug).not.toHaveBeenCalled();
            });

            it('without any frame of that turn after the notice, the notice still belongs to the next turn', async () => {
                const { h } = await openWithEndedTask();
                await noticeInsideTurn(h, false);

                h.instances[0].emit(frames.assistantText('about the task'));
                flushMicrotasks();

                expect(h.conductor.status().turn).toMatchObject({ kind: 'task', channelId: launchChannel });
            });

            // The hook call can overtake frames that the host has not read yet, so the last text of
            // the person's turn can seem to follow the notice.
            it('gets its reply after all when a result with its run comes later', async () => {
                const { h, settled } = await openWithEndedTask();
                await noticeInsideTurn(h);
                h.instances[0].emit(frames.init('sess-1'));
                flushMicrotasks();
                h.clock.advance(20 * 60 * 1000);
                h.instances[0].emit(frames.assistantText('about the task'));
                flushMicrotasks();
                expect(h.conductor.status().turn).toMatchObject({ kind: 'notification' });
                const seen: unknown[] = [];
                h.conductor.subscribeTurn(turnId => seen.push([turnId, h.conductor.status().turn]));

                h.instances[0].emit(frames.resultSuccess({ result: 'the task is done', ...frames.taskOrigin('run-a') }));
                flushMicrotasks();

                expect(seen).toEqual([[`notification-${20 * 60 * 1000}`, { kind: 'task', channelId: launchChannel, authorId: launchAuthor, envelopeId: expect.any(String) }]]);
                expect(h.journal.byKind('envelope_submitted').at(-1)).toMatchObject({ kind: 'task', channelId: launchChannel });
                expect(h.journal.byKind('turn_completed').at(-1)).toMatchObject({ kind: 'task', responseText: 'the task is done' });
                expect(settled).toHaveBeenCalledTimes(1);
                expect(settled).toHaveBeenCalledWith(expect.objectContaining({ kind: 'task', channelId: launchChannel }), expect.objectContaining({ status: 'completed', response: 'the task is done' }));
                expect(h.conductor.status().turn).toBeNull();
                expect(h.ledgerStore.get().turn).toBeNull();
            });

            it('a notice that comes while a task\'s turn runs ahead of a message belongs to that turn', async () => {
                const { h, settled, reply, message } = await humanBehindTask();
                h.conductor.adoptWakeTurn({ taskId: 'task-b', toolUseId: 'tool-b', summary: 'task b finished' });
                expect(h.logger.warn).not.toHaveBeenCalled();
                h.instances[0].emit(frames.assistantText('about both'));
                h.instances[0].emit(frames.resultSuccess({ result: 'about both', ...frames.taskOrigin('run-a') }));
                flushMicrotasks();

                expect(settled).toHaveBeenCalledTimes(1);
                expect(settled).toHaveBeenCalledWith(expect.objectContaining({ text: 'task a finished' }), expect.objectContaining({ response: 'about both' }));
                h.instances[0].emit(frames.resultSuccess(frames.echoOf(message)));
                await reply;
                h.instances[0].emit(frames.assistantText('something else'));
                flushMicrotasks();
                expect(h.conductor.status().turn).toMatchObject({ kind: 'notification' });
            });
        });

        it.each([
            ['a notice', 'run-a'],
            ['a notice that nobody announced', 'run-unknown'],
        ])('%s that the SDK handed on to the next turn, with a message waiting, only counts its cost', async (_name, runId) => {
            const { h, settled } = await openWithEndedTask();
            const envelope = discordEnvelope();
            void h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: human });
            flushMicrotasks();
            h.conductor.adoptWakeTurn(task);

            h.instances[0].emit(frames.resultSuccess({ result: '', num_turns: 0, total_cost_usd: 0.1, ...frames.taskOrigin(runId) }));
            flushMicrotasks();

            expect(settled).not.toHaveBeenCalled();
            expect(h.journal.byKind('envelope_submitted').map(entry => entry.envelopeId)).toEqual([envelope.id]);
            expect(h.ledgerStore.get().cost.cumulativeUsd).toBe(0.1);
        });

        it.each([
            ['the host does not know the run', { ...task, taskId: 'task-unknown' }, 'run-a'],
            ['the result does not name it', task, undefined],
        ])('settles the only task that ended when %s', async (_name, notice, runId) => {
            const { h, settled } = await openWithEndedTask();
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: human });
            flushMicrotasks();
            h.conductor.adoptWakeTurn(notice);
            h.clock.advance(6 * 60 * 1000);

            h.instances[0].emit(frames.resultSuccess({ origin: { kind: 'task-notification', runId } }));
            flushMicrotasks();

            expect(settled).toHaveBeenCalledTimes(1);
        });

        it('takes the last run of a task that has ended twice', async () => {
            const { h, settled } = await openWithEndedTask();
            h.instances[0].emit(frames.taskStarted({ task_id: 'task-a', run_id: 'run-a2', tool_use_id: 'tool-a' }));
            h.instances[0].emit(frames.taskNotification('completed', { task_id: 'task-a', run_id: 'run-a2', tool_use_id: 'tool-a' }));
            flushMicrotasks();
            h.conductor.adoptWakeTurn(task);
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: human });
            flushMicrotasks();

            h.instances[0].emit(frames.resultSuccess(frames.taskOrigin('run-a')));
            flushMicrotasks();
            expect(settled).not.toHaveBeenCalled();
            h.instances[0].emit(frames.resultSuccess(frames.taskOrigin('run-a2')));
            flushMicrotasks();
            expect(settled).toHaveBeenCalledTimes(1);
        });

        it('takes the run of a resumed task whose end the host has not read yet', async () => {
            const { h, settled } = await openWithEndedTask();
            h.instances[0].emit(frames.taskStarted({ task_id: 'task-a', run_id: 'run-a2', tool_use_id: 'tool-a' }));
            flushMicrotasks();
            h.conductor.adoptWakeTurn(task);
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: human });
            flushMicrotasks();

            h.instances[0].emit(frames.resultSuccess(frames.taskOrigin('run-a')));
            flushMicrotasks();
            expect(settled).not.toHaveBeenCalled();
            h.instances[0].emit(frames.resultSuccess(frames.taskOrigin('run-a2')));
            flushMicrotasks();
            expect(settled).toHaveBeenCalledTimes(1);
        });
    });

    describe('a task whose notice was put into a turn that was not for its channel (#263)', () => {
        const other = createChannelId('chan-1');
        const channelOf = { a: createChannelId('chan-a'), b: createChannelId('chan-b') };
        const author = createUserId('user-launch');
        /** How long the host still waits for the task's own turn when nothing happens. */
        const SETTLE_MS = 5000;

        interface ReportHarness {
            h:    Harness
            /** What went out to Discord: the channel and the text. */
            sent: [string, string][]
        }

        /** An open session in which task a and task b, each of its own channel, are running; its reports go out through the real delivery. */
        async function openWithTasks(launch: Partial<TaskLaunch> = {}): Promise<ReportHarness> {
            const registry = createTaskLaunchRegistry();
            for(const id of ['a', 'b'] as const) {
                registry.record({
                    taskId: `task-${id}`, toolUseId: `tool-${id}`, toolName: 'Bash', envelopeId: `launch-${id}`, kind: 'discord', channelId: channelOf[id], authorId: author, description: `Index the photos of ${id}`, launchedAt: new Date(0), ...launch,
                });
            }
            const sent: [string, string][] = [];
            const settled = jest.fn<NonNullable<CreateConductorParams['onWakeTurnSettled']>>();
            const h = build({ taskLaunches: registry, onWakeTurnSettled: settled });
            settled.mockImplementation(createWakeTurnDelivery({
                conductor:         h.conductor,
                responseRouter:    new ResponseRouter({ manager: { wellKnownChannelId: () => createChannelId('chan-fallback') } as never }),
                discordCapability: {
                    sendText: async (channelId: string, text: string) => {
                        sent.push([channelId, text]);
                        return { status: 'sent', messageIds: ['m1'], chunkCount: 1 };
                    },
                } as unknown as DiscordCapability,
                logger: h.logger,
            }));
            await openWith(h);
            for(const id of ['a', 'b']) {
                h.instances[0].emit(frames.taskStarted({ task_id: `task-${id}`, run_id: `run-${id}`, tool_use_id: `tool-${id}` }));
            }
            flushMicrotasks();
            return { h, sent };
        }

        /** The task ends: the SDK's frame. The hook for its notice comes later, see {@link announce}. */
        function endTask(h: Harness, id: 'a' | 'b'): void {
            h.instances.at(-1)!.emit(frames.taskNotification('completed', { task_id: `task-${id}`, run_id: `run-${id}`, tool_use_id: `tool-${id}` }));
        }

        function announce(h: Harness, id: 'a' | 'b'): void {
            h.conductor.adoptWakeTurn({ taskId: `task-${id}`, toolUseId: `tool-${id}`, summary: `<status>completed</status>\nphotos of ${id}`, outputFile: `/tmp/${id}.output` });
        }

        function say(h: Harness, channelId = other): Promise<TurnResult> {
            return h.conductor.submit(discordEnvelope({ channelId }), { priority: 'urgent', requestingChannelId: channelId });
        }

        function prompts(h: Harness): SDKUserMessage[] {
            return turnPrompts(h.instances.at(-1)!);
        }

        function texts(h: Harness): string[] {
            return prompts(h).map(({ message }) => (message.content as { text: string }[])[0].text);
        }

        /** The prompts that ask for a report. */
        function questions(h: Harness): string[] {
            return texts(h).filter(text => text.startsWith('[TASK REPORT'));
        }

        /** The SDK runs a whole turn for the latest prompt of the host. */
        function answer(h: Harness, text: string): void {
            const message = prompts(h).at(-1)!;
            const session = h.instances.at(-1)!;
            session.emit({ ...frames.init('sess-1'), ...frames.echoOf(message) });
            session.emit(frames.assistantText(text, frames.echoOf(message)));
            session.emit(frames.resultSuccess({ result: text, origin: { kind: 'human' }, ...frames.echoOf(message) }));
            flushMicrotasks();
        }

        /** The time runs out in which the task's own turn could still come. */
        function waitOut(h: Harness): void {
            h.clock.advance(SETTLE_MS);
            flushMicrotasks();
        }

        /** The order of the frames when a task ends while a turn is in a tool call: the notice comes with the end of the call, and the turn's own result is the only one. */
        async function noticeInTurnOf(h: Harness, channelId = other): Promise<void> {
            const reply = say(h, channelId);
            flushMicrotasks();
            const message = prompts(h).at(-1)!;
            h.instances[0].emit({ ...frames.init('sess-1'), ...frames.echoOf(message) });
            h.instances[0].emit(frames.assistantToolUse('Bash', {}, 'tool-host', frames.echoOf(message)));
            endTask(h, 'a');
            flushMicrotasks();
            announce(h, 'a');
            h.instances[0].emit(frames.assistantText('for the other channel'));
            h.instances[0].emit(frames.resultSuccess({ result: 'for the other channel', origin: { kind: 'human' }, ...frames.echoOf(message) }));
            flushMicrotasks();
            await expect(reply).resolves.toMatchObject({ status: 'completed', response: 'for the other channel' });
        }

        it('asks once for the report, in a turn of the channel that started the task, and delivers the answer there', async () => {
            const { h, sent } = await openWithTasks();
            await noticeInTurnOf(h);
            h.clock.advance(SETTLE_MS - 1);
            flushMicrotasks();
            expect(questions(h)).toEqual([]);

            h.clock.advance(1);
            flushMicrotasks();
            expect(prompts(h)).toHaveLength(2);
            expect(prompts(h)[1].shouldQuery).toBe(true);
            expect(texts(h)[1]).toBe([
                '[TASK REPORT · channelId=chan-a · taskId=task-a]',
                'Background work that you started from this channel has ended, but its notice came during a turn that was not for this channel, so the host has delivered no report of it here.',
                '[Task]\nIndex the photos of a\nOutput file: /tmp/a.output\n<status>completed</status>\nphotos of a',
                'Your reply to this message goes to this channel. Report only what this channel does not know yet. If there is nothing new to report, reply with exactly @@NO_RESPONSE@@.',
            ].join('\n\n'));
            const { turn } = h.conductor.status();
            expect(turn).toEqual({ kind: 'task', channelId: channelOf.a, authorId: author, envelopeId: expect.any(String) });

            answer(h, 'The photos are indexed.');
            expect(sent).toEqual([[channelOf.a, 'The photos are indexed.']]);
            const rows = h.journal.entries().filter(entry => 'envelopeId' in entry && entry.envelopeId === turn?.envelopeId);
            expect(rows.map(({ type }) => type)).toEqual(['envelope_submitted', 'turn_completed', 'response_delivered']);
            expect(rows[0]).toMatchObject({ kind: 'task', channelId: channelOf.a });
            expect(computeRecovery(rows.slice(0, 2)).undelivered).toEqual([
                { envelopeId: turn!.envelopeId!, envelopeKind: 'task', channelId: channelOf.a, responseText: 'The photos are indexed.' },
            ]);

            h.clock.advance(SETTLE_MS * 10);
            answer(h, 'nobody asked');
            expect(questions(h)).toHaveLength(1);
        });

        it('sends nothing when the answer is the no-response marker', async () => {
            const { h, sent } = await openWithTasks();
            await noticeInTurnOf(h);
            h.clock.advance(SETTLE_MS);
            flushMicrotasks();

            answer(h, '@@NO_RESPONSE@@');

            expect(questions(h)).toHaveLength(1);
            expect(sent).toEqual([]);
        });

        it('leaves out what it does not know of the task', async () => {
            const { h } = await openWithTasks({ description: undefined, authorId: undefined });
            const reply = say(h);
            flushMicrotasks();
            const message = prompts(h).at(-1)!;
            h.instances[0].emit(frames.assistantToolUse('Bash', {}, 'tool-host', frames.echoOf(message)));
            flushMicrotasks();
            h.conductor.adoptWakeTurn({ taskId: 'task-a', toolUseId: 'tool-a', summary: 'photos of a' });
            h.instances[0].emit(frames.assistantText('hello'));
            h.instances[0].emit(frames.resultSuccess(frames.echoOf(message)));
            await reply;
            h.clock.advance(SETTLE_MS);
            flushMicrotasks();

            expect(texts(h)[1]).toContain('\n\n[Task]\nphotos of a\n\n');
        });

        it('asks only once when more turns end meanwhile', async () => {
            const { h, sent } = await openWithTasks();
            await noticeInTurnOf(h);
            for(const text of ['hello', 'hello again']) {
                void say(h);
                flushMicrotasks();
                answer(h, text);
            }
            expect(questions(h)).toEqual([]);

            h.clock.advance(SETTLE_MS);
            flushMicrotasks();
            answer(h, 'The photos are indexed.');
            h.clock.advance(SETTLE_MS * 10);
            flushMicrotasks();
            expect(questions(h)).toHaveLength(1);
            expect(sent).toEqual([[channelOf.a, 'The photos are indexed.']]);
        });

        it.each([
            ['before', false],
            ['after', true],
        ])('waits behind the people who already wait, when the wait runs out %s the SDK has begun the running turn', async (_name, begun) => {
            const { h, sent } = await openWithTasks();
            await noticeInTurnOf(h);
            void say(h);
            void h.conductor.submit(catchupEnvelope({ text: 'waits already' }), { priority: 'normal' });
            flushMicrotasks();
            if(begun) {
                h.instances[0].emit({ ...frames.init('sess-1'), ...frames.echoOf(prompts(h).at(-1)!) });
                flushMicrotasks();
            }
            h.clock.advance(SETTLE_MS);
            flushMicrotasks();
            void h.conductor.submit(discordEnvelope({ channelId: channelOf.b, text: 'a person' }), { priority: 'urgent', requestingChannelId: channelOf.b });
            flushMicrotasks();
            answer(h, 'first');
            expect(texts(h).at(-1)).toBe('a person');
            answer(h, 'second');
            expect(texts(h).at(-1)).toBe('waits already');
            answer(h, 'third');
            expect(questions(h)).toHaveLength(1);
            answer(h, 'The photos are indexed.');
            expect(sent).toEqual([[channelOf.a, 'The photos are indexed.']]);
        });

        /** Lets every wait run out and a further turn end, so that a question would have been asked. */
        function expectNoQuestion(h: Harness): void {
            h.clock.advance(SETTLE_MS);
            flushMicrotasks();
            expect(questions(h)).toEqual([]);
            void say(h);
            flushMicrotasks();
            answer(h, 'hello');
            h.clock.advance(SETTLE_MS);
            flushMicrotasks();
            expect(questions(h)).toEqual([]);
        }

        it('asks nothing when the turn that took the notice was for the same channel', async () => {
            const { h, sent } = await openWithTasks();
            await noticeInTurnOf(h, channelOf.a);

            expectNoQuestion(h);
            expect(sent).toEqual([]);
        });

        it.each([
            ['the task was started without a channel', { channelId: undefined }],
            ['a perch slot started the task', { kind: 'perch', channelId: undefined, authorId: undefined }],
            ['nobody recorded the start of the task', { taskId: 'task-x', toolUseId: 'tool-x' }],
        ] satisfies [string, Partial<TaskLaunch>][])('asks nothing when %s', async (_name, launch) => {
            const { h, sent } = await openWithTasks(launch);
            await noticeInTurnOf(h);

            expectNoQuestion(h);
            expect(sent).toEqual([]);
        });

        it.each([
            ['before', false],
            ['after', true],
        ])('delivers only the report of the task\'s own turn when that turn comes after all, its first text %s the wait has run out', async (_name, late) => {
            const { h, sent } = await openWithTasks();
            await noticeInTurnOf(h);
            h.instances[0].emit(frames.init('sess-1'));
            if(!late) {
                h.instances[0].emit(frames.assistantText('indexed'));
            }
            flushMicrotasks();
            h.clock.advance(SETTLE_MS);
            flushMicrotasks();
            h.instances[0].emit(frames.assistantText('indexed'));
            h.instances[0].emit(frames.resultSuccess({ result: 'The photos are indexed.', ...frames.taskOrigin('run-a') }));
            flushMicrotasks();

            expect(sent).toEqual([[channelOf.a, 'The photos are indexed.']]);
            expectNoQuestion(h);
            expect(sent).toHaveLength(1);
        });

        it('waits again when the SDK has begun a turn as the wait runs out, and asks when that was the turn of another task', async () => {
            const { h, sent } = await openWithTasks();
            await noticeInTurnOf(h);
            endTask(h, 'b');
            flushMicrotasks();
            announce(h, 'b');
            h.instances[0].emit(frames.init('sess-1'));
            flushMicrotasks();
            waitOut(h);
            expect(questions(h)).toEqual([]);
            h.instances[0].emit(frames.assistantText('b'));
            h.instances[0].emit(frames.resultSuccess({ result: 'b is indexed.', ...frames.taskOrigin('run-b') }));
            flushMicrotasks();

            waitOut(h);
            answer(h, 'The photos are indexed.');
            expect(questions(h)).toHaveLength(1);
            expect(sent).toEqual([[channelOf.b, 'b is indexed.'], [channelOf.a, 'The photos are indexed.']]);
        });

        /** The SDK has started the turn of task a; it takes in the message that `say` pushed, at its first tool call, and ends with one result for both. */
        function messageIntoTaskTurn(h: Harness): void {
            const message = prompts(h).at(-1)!;
            announce(h, 'a');
            h.instances[0].emit(frames.init('sess-1'));
            h.instances[0].emit(frames.assistantToolUse('Read', {}, 'tool-read'));
            flushMicrotasks();
            h.instances[0].emit(frames.assistantText('both', frames.echoOf(message)));
            h.instances[0].emit(frames.resultSuccess({ result: 'both', ...frames.taskOrigin('run-a'), ...frames.echoOf(message) }));
            flushMicrotasks();
            expect(h.conductor.status()).toMatchObject({ turn: null, turnAhead: null });
        }

        it('asks when a message for another channel, sent as the task ended, was put into the task\'s turn', async () => {
            const { h, sent } = await openWithTasks();
            endTask(h, 'a');
            flushMicrotasks();
            const reply = say(h);
            flushMicrotasks();
            messageIntoTaskTurn(h);

            await expect(reply).resolves.toMatchObject({ status: 'completed', response: 'both' });
            waitOut(h);
            expect(questions(h)).toHaveLength(1);
            answer(h, 'The photos are indexed.');
            expect(sent).toEqual([[channelOf.a, 'The photos are indexed.']]);
        });

        it('asks when a message that waited while the task ended was put into the task\'s turn', async () => {
            const { h, sent } = await openWithTasks();
            void say(h, channelOf.b);
            flushMicrotasks();
            const [first] = prompts(h);
            h.instances[0].emit(frames.assistantText('first', frames.echoOf(first)));
            endTask(h, 'a');
            flushMicrotasks();
            const reply = say(h);
            h.instances[0].emit(frames.resultSuccess({ result: 'first', ...frames.echoOf(first) }));
            flushMicrotasks();
            messageIntoTaskTurn(h);

            await expect(reply).resolves.toMatchObject({ status: 'completed', response: 'both' });
            waitOut(h);
            expect(questions(h)).toHaveLength(1);
            answer(h, 'The photos are indexed.');
            expect(sent).toEqual([[channelOf.a, 'The photos are indexed.']]);
        });

        /** The task's own turn comes after all: it takes in the latest prompt of the host at its first tool call. Its result is still to come. */
        function ownTurnTakesIn(h: Harness): Pick<SDKResultSuccess, 'origin' | 'user_message_uuid' | 'user_message_uuids'> {
            const message = prompts(h).at(-1)!;
            h.instances[0].emit(frames.init('sess-1'));
            h.instances[0].emit(frames.assistantToolUse('Read', {}, 'tool-read'));
            h.instances[0].emit(frames.assistantText('both', frames.echoOf(message)));
            flushMicrotasks();
            return { ...frames.taskOrigin('run-a'), ...frames.echoOf(message) };
        }

        describe('a notice seemed to go into a person\'s turn, but the task\'s own turn came and took in the next message', () => {
            it.each([
                ['the answer went to that channel', frames.resultSuccess({ result: 'both' }), 'both'],
                ['Izzy chose to say nothing', frames.resultSuccess({ result: '@@NO_RESPONSE@@' }), '@@NO_RESPONSE@@'],
            ])('of the task\'s channel: the question is withdrawn when %s', async (_name, result, response) => {
                const { h, sent } = await openWithTasks();
                await noticeInTurnOf(h);
                const reply = say(h, channelOf.a);
                flushMicrotasks();
                h.instances[0].emit({ ...result, ...ownTurnTakesIn(h) });

                await expect(reply).resolves.toMatchObject({ status: 'completed', response });
                expectNoQuestion(h);
                expect(sent).toEqual([]);
            });

            it.each([
                ['the message was for another channel', other, false, frames.resultSuccess({ result: 'both' }), { status: 'completed', response: 'both' }],
                ['the turn failed', channelOf.a, false, frames.resultInterrupted({ is_error: false }), { status: 'failed', response: null }],
                ['the turn failed with the subtype of a success', channelOf.a, false, frames.resultSuccess({ result: 'refused', is_error: true }), { status: 'failed', response: null }],
                ['the turn was interrupted', channelOf.a, true, frames.resultInterrupted(), { status: 'interrupted', response: null }],
                ['the turn was interrupted too late to stop it', channelOf.a, true, frames.resultSuccess({ result: 'both' }), { status: 'interrupted', response: null }],
                ['the answer is empty', channelOf.a, false, frames.resultSuccess({ result: '' }), { status: 'completed', response: '' }],
                ['the answer is blank', channelOf.a, false, frames.resultSuccess({ result: ' \n' }), { status: 'completed', response: ' \n' }],
            ])('the report is still asked for, once, when %s', async (_name, channelId, interrupted, result, settled) => {
                const { h, sent } = await openWithTasks();
                await noticeInTurnOf(h);
                const reply = say(h, channelId);
                flushMicrotasks();
                const names = ownTurnTakesIn(h);
                if(interrupted) {
                    void h.conductor.interruptCurrent({ requestingChannelId: channelId });
                }
                h.instances[0].emit({ ...result, ...names });

                await expect(reply).resolves.toMatchObject(settled);
                waitOut(h);
                expect(questions(h)).toHaveLength(1);
                answer(h, 'The photos are indexed.');
                waitOut(h);
                expect(questions(h)).toHaveLength(1);
                expect(sent).toEqual([[channelOf.a, 'The photos are indexed.']]);
            });

            it('the question itself, and failed with an error that can pass: the question is sent again', async () => {
                const { h, sent } = await openWithTasks();
                await noticeInTurnOf(h);
                waitOut(h);
                expect(questions(h)).toHaveLength(1);
                h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'overloaded', api_error_status: 529, ...ownTurnTakesIn(h) }));
                flushMicrotasks();

                h.clock.advance(FAST_RETRY_POLICY.baseDelayMs);
                flushMicrotasks();
                expect(questions(h)).toHaveLength(2);
                answer(h, 'The photos are indexed.');
                expect(sent).toEqual([[channelOf.a, 'The photos are indexed.']]);
            });
        });

        /** The question for the report of a has been due since the turn of another channel: it comes once, and only its answer goes out. */
        function expectOneReport(h: Harness, sent: [string, string][]): void {
            waitOut(h);
            expect(questions(h)).toHaveLength(1);
            expect(questions(h)[0]).toContain('channelId=chan-a · taskId=task-a');
            answer(h, 'The photos are indexed.');
            waitOut(h);
            expect(questions(h)).toHaveLength(1);
            expect(sent).toEqual([[channelOf.a, 'The photos are indexed.']]);
        }

        describe.each([
            ['alone', false],
            ['ahead of a person\'s message', true],
        ])('a notice seemed to go into a person\'s turn, but the task\'s own turn came, %s', (_name, messageWaits) => {
            async function ownTurnEndsWith(result: SDKResultMessage): Promise<ReportHarness> {
                const { h, sent } = await openWithTasks();
                await noticeInTurnOf(h);
                if(messageWaits) {
                    void say(h);
                    flushMicrotasks();
                }
                h.instances[0].emit(frames.init('sess-1'));
                h.instances[0].emit(frames.assistantText('I have looked at half'));
                h.instances[0].emit({ ...result, ...frames.taskOrigin('run-a') });
                flushMicrotasks();
                if(messageWaits) {
                    answer(h, 'hello');
                }
                return { h, sent };
            }

            it('and failed: the report is still asked for, once', async () => {
                const { h, sent } = await ownTurnEndsWith(frames.resultInterrupted());

                expect(sent).toEqual([]);
                expectOneReport(h, sent);
            });

            it('and gave its report: the question is withdrawn', async () => {
                const { h, sent } = await ownTurnEndsWith(frames.resultSuccess({ result: 'All are indexed.' }));

                expectNoQuestion(h);
                expect(sent).toEqual([[channelOf.a, 'All are indexed.']]);
            });
        });

        it('still asks for the report, once, when the notice was handed on to a turn of the same channel that failed', async () => {
            const { h, sent } = await openWithTasks({ channelId: channelOf.a });
            await noticeInTurnOf(h);
            endTask(h, 'b');
            flushMicrotasks();
            announce(h, 'b');
            h.instances[0].emit(frames.resultSuccess({ result: '', num_turns: 0, ...frames.taskOrigin('run-a') }));
            h.instances[0].emit(frames.resultInterrupted(frames.taskOrigin('run-b')));
            flushMicrotasks();

            expect(sent).toEqual([]);
            expectOneReport(h, sent);
        });

        it('still asks for the report, once, when a subscriber interrupts the turn on its very result, so that its reply reaches nobody', async () => {
            const { h, sent } = await openWithTasks();
            await noticeInTurnOf(h);
            const reply = say(h, channelOf.a);
            flushMicrotasks();
            const names = ownTurnTakesIn(h);
            const unsubscribe = h.conductor.subscribeTurn(() => void h.conductor.interruptCurrent({ requestingChannelId: channelOf.a }));
            h.instances[0].emit(frames.resultSuccess({ result: 'both', ...names }));

            await expect(reply).resolves.toMatchObject({ status: 'interrupted', response: null });
            unsubscribe();
            expectOneReport(h, sent);
        });

        it('asks nothing when nobody recorded the start of the task whose turn took in a message', async () => {
            const { h, sent } = await openWithTasks({ taskId: 'task-x', toolUseId: 'tool-x' });
            endTask(h, 'a');
            flushMicrotasks();
            const reply = say(h);
            flushMicrotasks();
            messageIntoTaskTurn(h);

            await expect(reply).resolves.toMatchObject({ status: 'completed', response: 'both' });
            expectNoQuestion(h);
            expect(sent).toEqual([]);
        });

        it('asks nothing when the message that was put into the task\'s turn was for the same channel', async () => {
            const { h, sent } = await openWithTasks();
            endTask(h, 'a');
            flushMicrotasks();
            void say(h, channelOf.a);
            flushMicrotasks();
            messageIntoTaskTurn(h);

            expectNoQuestion(h);
            expect(sent).toEqual([]);
        });

        /** Two tasks that end together: the notice of b comes after the first tool call in the turn of a, which ends for both. */
        async function secondNoticeInFirstTurn(launch: Partial<TaskLaunch> = {}): Promise<ReportHarness> {
            const { h, sent } = await openWithTasks(launch);
            endTask(h, 'a');
            endTask(h, 'b');
            flushMicrotasks();
            announce(h, 'a');
            h.instances[0].emit(frames.init('sess-1'));
            h.instances[0].emit(frames.assistantToolUse('Read', {}, 'tool-read'));
            flushMicrotasks();
            announce(h, 'b');
            h.instances[0].emit(frames.assistantText('both'));
            h.instances[0].emit(frames.resultSuccess({ result: 'Both are indexed.', ...frames.taskOrigin('run-a') }));
            flushMicrotasks();
            return { h, sent };
        }

        it('asks for the report of a second task whose notice was put into the turn of a first one of another channel', async () => {
            const { h, sent } = await secondNoticeInFirstTurn();
            expect(sent).toEqual([[channelOf.a, 'Both are indexed.']]);

            h.clock.advance(SETTLE_MS);
            flushMicrotasks();
            expect(questions(h)).toHaveLength(1);
            expect(questions(h)[0]).toContain('channelId=chan-b · taskId=task-b');
            answer(h, 'The photos of b are indexed.');
            expect(sent).toEqual([[channelOf.a, 'Both are indexed.'], [channelOf.b, 'The photos of b are indexed.']]);
        });

        it('asks nothing when both tasks are of the same channel', async () => {
            const { h, sent } = await secondNoticeInFirstTurn({ channelId: channelOf.a });

            expectNoQuestion(h);
            expect(sent).toEqual([[channelOf.a, 'Both are indexed.']]);
        });

        it.each([
            ['asks for it when the second is of another channel', {}, 1],
            ['asks nothing when the second is of the same channel', { channelId: channelOf.a }, 0],
        ] satisfies [string, Partial<TaskLaunch>, number][])('of two tasks that ended together, the SDK handed the notice of the first on to the turn of the second: %s', async (_name: string, launch: Partial<TaskLaunch>, asked: number) => {
            const { h, sent } = await openWithTasks(launch);
            endTask(h, 'a');
            endTask(h, 'b');
            flushMicrotasks();
            announce(h, 'a');
            h.instances[0].emit(frames.resultSuccess({ result: '', num_turns: 0, ...frames.taskOrigin('run-a') }));
            flushMicrotasks();
            announce(h, 'b');
            h.instances[0].emit(frames.assistantText('both'));
            h.instances[0].emit(frames.resultSuccess({ result: 'Both are indexed.', ...frames.taskOrigin('run-b') }));
            flushMicrotasks();
            expect(sent).toEqual([[launch.channelId ?? channelOf.b, 'Both are indexed.']]);

            h.clock.advance(SETTLE_MS);
            flushMicrotasks();
            expect(questions(h)).toHaveLength(asked);
        });

        it.each([
            ['asks when that turn is of another channel', {}, 1],
            ['asks nothing when that turn is of the same channel', { channelId: channelOf.a }, 0],
        ] satisfies [string, Partial<TaskLaunch>, number][])('a notice was put into a task\'s turn that runs ahead of a message: %s', async (_name, launch, asked) => {
            const { h } = await openWithTasks(launch);
            endTask(h, 'a');
            flushMicrotasks();
            const reply = say(h);
            flushMicrotasks();
            announce(h, 'a');
            h.instances[0].emit(frames.init('sess-1'));
            h.instances[0].emit(frames.assistantToolUse('Read', {}, 'tool-read'));
            endTask(h, 'b');
            flushMicrotasks();
            announce(h, 'b');
            h.instances[0].emit(frames.assistantText('both'));
            h.instances[0].emit(frames.resultSuccess({ result: 'Both are indexed.', ...frames.taskOrigin('run-a') }));
            flushMicrotasks();
            answer(h, 'hello');
            await expect(reply).resolves.toMatchObject({ response: 'hello' });

            waitOut(h);
            expect(questions(h)).toHaveLength(asked);
        });

        it('asks for nothing on behalf of a peer\'s message that was put into a person\'s turn', async () => {
            const { h, sent } = await openWithTasks();
            void say(h);
            flushMicrotasks();
            h.conductor.adoptPeerTurn(peerEnvelope());
            h.instances[0].emit(frames.assistantText('for the peer'));
            flushMicrotasks();
            answer(h, 'hello');

            expectNoQuestion(h);
            expect(sent).toEqual([]);
        });

        it('asks nothing once the shutdown has begun, and leaves no timer behind', async () => {
            const { h, sent } = await openWithTasks();
            await noticeInTurnOf(h);
            const stopped = h.conductor.shutdown({ turnWaitMs: 1000, deadlineMs: 60_000 });
            await flushShutdown();
            await stopped;

            expect(h.clock.pending()).toBe(0);
            expect(questions(h)).toEqual([]);
            expect(sent).toEqual([]);
        });

        it('leaves no timer behind when the turn that took the notice ends during the shutdown', async () => {
            const { h } = await openWithTasks();
            void say(h);
            flushMicrotasks();
            const [message] = prompts(h);
            h.instances[0].emit(frames.assistantText('hel', frames.echoOf(message)));
            flushMicrotasks();
            announce(h, 'a');
            const stopped = h.conductor.shutdown({ turnWaitMs: 1000, deadlineMs: 60_000 });
            h.instances[0].emit(frames.assistantText('hello'));
            h.instances[0].emit(frames.resultSuccess(frames.echoOf(message)));
            await flushShutdown();
            await stopped;

            expect(h.clock.pending()).toBe(0);
            expect(questions(h)).toEqual([]);
        });

        it('a question that still waits when the shutdown begins is given up', async () => {
            const { h, sent } = await openWithTasks();
            await noticeInTurnOf(h);
            void h.conductor.submit(catchupEnvelope(), { priority: 'normal' });
            waitOut(h);
            const stopped = h.conductor.shutdown({ turnWaitMs: 1000, deadlineMs: 60_000 });
            answer(h, 'caught up');
            await flushShutdown();
            await stopped;

            expect(questions(h)).toEqual([]);
            expect(sent).toEqual([]);
        });

        it.each([
            ['before the question is asked', false, false],
            ['while the question waits', true, true],
            ['before the question is answered', false, true],
        ])('a crash %s: the replacement session gets the question, and its answer is delivered once', async (_name, behindOther, late) => {
            const { h, sent } = await openWithTasks();
            await noticeInTurnOf(h);
            if(behindOther) {
                void h.conductor.submit(catchupEnvelope(), { priority: 'normal' });
            }
            if(late) {
                waitOut(h);
            }
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            if(behindOther) {
                expect(questions(h)).toEqual([]);
                answer(h, 'caught up');
            }
            waitOut(h);

            expect(questions(h)).toHaveLength(1);
            answer(h, 'The photos are indexed.');
            expect(sent).toEqual([[channelOf.a, 'The photos are indexed.']]);
        });

        it('asks once for a notice that seemed to go into a person\'s turn, but was handed on to the turn of a second task', async () => {
            const { h, sent } = await openWithTasks();
            endTask(h, 'a');
            endTask(h, 'b');
            const reply = say(h);
            flushMicrotasks();
            const [message] = prompts(h);
            h.instances[0].emit(frames.assistantText('hel', frames.echoOf(message)));
            flushMicrotasks();
            // Both hook calls overtake the last text of the person's turn.
            announce(h, 'a');
            announce(h, 'b');
            h.instances[0].emit(frames.assistantText('hello'));
            h.instances[0].emit(frames.resultSuccess(frames.echoOf(message)));
            await reply;
            h.instances[0].emit(frames.resultSuccess({ result: '', num_turns: 0, ...frames.taskOrigin('run-a') }));
            h.instances[0].emit(frames.resultSuccess({ result: 'Both are indexed.', ...frames.taskOrigin('run-b') }));
            flushMicrotasks();
            expect(sent).toEqual([[channelOf.b, 'Both are indexed.']]);

            waitOut(h);
            answer(h, 'The photos of a are indexed.');
            waitOut(h);
            expect(questions(h)).toHaveLength(1);
            expect(sent.slice(1)).toEqual([[channelOf.a, 'The photos of a are indexed.']]);
        });

        /** Interrupts the running turn of a task for a person who has waited long enough. */
        function interruptForPerson(h: Harness): void {
            void say(h);
            flushMicrotasks();
            h.clock.advance(DEFAULT_CONFIG.humanWaitTargetMs);
            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());
            flushMicrotasks();
        }

        it('asks again after a task\'s turn that was interrupted for a person who waited, and after that person', async () => {
            const { h, sent } = await openWithTasks();
            endTask(h, 'a');
            announce(h, 'a');
            h.instances[0].emit(frames.assistantText('I have looked at half'));
            flushMicrotasks();
            interruptForPerson(h);
            expect(prompts(h)).toHaveLength(1);
            expect(questions(h)).toEqual([]);
            answer(h, 'hello');

            waitOut(h);
            const [question] = questions(h);
            expect(question).toContain('has ended, but your turn about it was interrupted because a person was waiting, so the host has delivered no report of it here.');
            expect(question).toContain('\n\n[RESUME NOTE]\n\n[You were composing this response:]\nI have looked at half\n\nYour reply');
            const message = prompts(h).at(-1)!;
            h.instances[0].emit(frames.assistantText('now three quarters', frames.echoOf(message)));
            flushMicrotasks();
            interruptForPerson(h);
            answer(h, 'hello again');
            waitOut(h);
            expect(questions(h)).toHaveLength(2);
            answer(h, 'The photos are indexed.');
            expect(sent).toEqual([[channelOf.a, 'The photos are indexed.']]);
            expect(h.logger.warn).not.toHaveBeenCalled();
        });

        it('repeats an interrupted question only once, and then says that it gives up', async () => {
            const { h, sent } = await openWithTasks();
            await noticeInTurnOf(h);
            waitOut(h);
            for(const text of ['once', 'twice']) {
                h.instances[0].emit(frames.assistantText(text, frames.echoOf(prompts(h).at(-1)!)));
                flushMicrotasks();
                interruptForPerson(h);
                answer(h, 'hello');
                waitOut(h);
            }

            expect(questions(h)).toHaveLength(2);
            expect(h.logger.warn.mock.calls).toEqual([[{ taskId: 'task-a', channelId: channelOf.a }, 'The question for the report of a task was interrupted twice; it is not asked again']]);
            expect(h.conductor.status().turn).toBeNull();
            expect(h.journal.byKind('envelope_submitted').map(({ kind }) => kind)).not.toContain('continuation');
            expect(sent).toEqual([]);
        });

        /** The hooks of a and then b overtake the last text of a person's turn; the SDK hands the notice of a on to the turn of b, which answers for both. */
        async function handedOnAfterPersonIn(channelId: ChannelId, launch: Partial<TaskLaunch> = {}): Promise<ReportHarness> {
            const { h, sent } = await openWithTasks(launch);
            endTask(h, 'a');
            endTask(h, 'b');
            const reply = say(h, channelId);
            flushMicrotasks();
            const [message] = prompts(h);
            h.instances[0].emit(frames.assistantText('hel', frames.echoOf(message)));
            flushMicrotasks();
            announce(h, 'a');
            announce(h, 'b');
            h.instances[0].emit(frames.assistantText('hello'));
            h.instances[0].emit(frames.resultSuccess(frames.echoOf(message)));
            await reply;
            h.instances[0].emit(frames.resultSuccess({ result: '', num_turns: 0, ...frames.taskOrigin('run-a') }));
            h.instances[0].emit(frames.resultSuccess({ result: 'Both are indexed.', ...frames.taskOrigin('run-b') }));
            flushMicrotasks();
            waitOut(h);
            return { h, sent };
        }

        it('asks for a handed-on notice that had seemed to go into a person\'s turn of the same channel', async () => {
            const { h, sent } = await handedOnAfterPersonIn(channelOf.a);

            expect(questions(h)).toHaveLength(1);
            answer(h, 'The photos are indexed.');
            waitOut(h);
            expect(questions(h)).toHaveLength(1);
            expect(sent).toEqual([[channelOf.b, 'Both are indexed.'], [channelOf.a, 'The photos are indexed.']]);
        });

        it('withdraws the question when the notice was handed on to a turn of the same channel after all', async () => {
            const { h, sent } = await handedOnAfterPersonIn(other, { channelId: channelOf.a });

            expect(questions(h)).toEqual([]);
            expect(sent).toEqual([[channelOf.a, 'Both are indexed.']]);
        });

        /** A person's message for the channel of b waits; the first text of the turn of a comes after both notices, so it is taken for that of b until its result names a. */
        async function displaced(): Promise<ReportHarness> {
            const { h, sent } = await openWithTasks();
            endTask(h, 'a');
            endTask(h, 'b');
            void say(h, channelOf.b);
            flushMicrotasks();
            announce(h, 'a');
            announce(h, 'b');
            h.instances[0].emit(frames.init('sess-1'));
            h.instances[0].emit(frames.assistantText('both'));
            h.instances[0].emit(frames.resultSuccess({ result: 'Both are indexed.', ...frames.taskOrigin('run-a') }));
            flushMicrotasks();
            expect(sent).toEqual([[channelOf.a, 'Both are indexed.']]);
            return { h, sent };
        }

        it('asks for the second of two tasks when the turn ahead of a message was taken for its own, but was that of the first', async () => {
            const { h, sent } = await displaced();
            answer(h, 'hello');

            waitOut(h);
            expect(questions(h)).toHaveLength(1);
            answer(h, 'The photos of b are indexed.');
            waitOut(h);
            expect(questions(h)).toHaveLength(1);
            expect(sent.slice(1)).toEqual([[channelOf.b, 'The photos of b are indexed.']]);
        });

        it('asks nothing when that second task gets its own turn', async () => {
            const { h, sent } = await displaced();
            h.instances[0].emit(frames.init('sess-1'));
            h.instances[0].emit(frames.assistantText('b'));
            h.instances[0].emit(frames.resultSuccess({ result: 'b is indexed.', ...frames.taskOrigin('run-b') }));
            flushMicrotasks();
            answer(h, 'hello');

            expectNoQuestion(h);
            expect(sent.slice(1)).toEqual([[channelOf.b, 'b is indexed.']]);
        });

        it('asks for a handed-on notice after the turn of a run that nobody announced, before a person\'s turn of the same channel', async () => {
            const { h, sent } = await openWithTasks();
            endTask(h, 'a');
            void say(h, channelOf.a);
            flushMicrotasks();
            announce(h, 'a');
            h.instances[0].emit(frames.resultSuccess({ result: '', num_turns: 0, ...frames.taskOrigin('run-a') }));
            h.instances[0].emit(frames.assistantText('about both'));
            h.instances[0].emit(frames.resultSuccess(frames.taskOrigin('run-unknown')));
            flushMicrotasks();
            answer(h, 'hello');

            waitOut(h);
            expect(questions(h)).toHaveLength(1);
            answer(h, 'The photos are indexed.');
            expect(sent).toEqual([[channelOf.a, 'The photos are indexed.']]);
        });

        it('a result that is ignored, because it answers another message, decides nothing about a notice', async () => {
            const { h, sent } = await openWithTasks();
            void say(h, channelOf.a);
            flushMicrotasks();
            const [message] = prompts(h);
            h.instances[0].emit(frames.assistantText('hel', frames.echoOf(message)));
            flushMicrotasks();
            announce(h, 'a');
            h.instances[0].emit(frames.assistantText('both'));
            h.instances[0].emit(frames.resultSuccess({ user_message_uuids: ['an older message'] }));
            flushMicrotasks();
            answer(h, 'both');

            expectNoQuestion(h);
            expect(sent).toEqual([]);
        });
    });

    describe('a turn whose session goes silent (#273)', () => {
        const LIMIT_MS = 30 * 60 * 1000;

        async function silentTurn(overrides: Partial<CreateConductorParams> = {}): Promise<{ h: Harness, reply: Promise<TurnResult>, envelope: DiscordQueryEnvelope }> {
            const h = build(overrides);
            await openWith(h, 'sess-1');
            const envelope = discordEnvelope();
            const reply = h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            return { h, reply, envelope };
        }

        it('after 30 minutes the turn fails, the session is replaced, and the message is not sent again', async () => {
            const { h, reply, envelope } = await silentTurn();
            const next = h.conductor.submit(catchupEnvelope({ text: 'the next message' }), { priority: 'normal' });
            h.clock.advance(LIMIT_MS - 1);
            expect(h.instances[0].closeCalls).toBe(0);

            h.clock.advance(1);

            await expect(reply).resolves.toEqual({
                status: 'failed', envelopeId: envelope.id, response: null, sessionId: 'sess-1', contextUsagePercent: 0, error: new SessionError('The session sent nothing for this turn for 30 minutes'),
            });
            expect(h.journal.byKind('turn_failed')).toEqual([
                { type: 'turn_failed', at: new Date(LIMIT_MS), envelopeId: envelope.id, kind: 'discord', error: 'The session sent nothing for this turn for 30 minutes' },
            ]);
            expect(h.logger.error).toHaveBeenCalledWith({ turnId: envelope.id }, 'The session sent nothing for the running turn for too long; ending the turn and reopening');
            flushMicrotasks();
            expect(h.instances[0].closeCalls).toBe(1);
            expect(h.instances).toHaveLength(2);
            expect(h.conductor.status().lifecycle).toBe('reopening');
            expect(handshakeOf(h.instances[1])).toContain('because the previous session process stopped answering and the host closed it.');
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            expect(h.journal.byKind('session_opened').at(-1)).toMatchObject({ outcome: 'resumed', cause: 'crash_reopen' });
            const prompts = turnPrompts(h.instances[1]);
            expect(prompts).toHaveLength(1);
            expect(JSON.stringify(prompts[0].message)).toContain('the next message');
            h.instances[1].emit(frames.resultSuccess(frames.echoOf(prompts[0])));
            await expect(next).resolves.toMatchObject({ status: 'completed' });
        });

        it('a turn with regular frames runs longer than 30 minutes', async () => {
            const { h, reply } = await silentTurn();
            h.instances[0].emit(frames.assistantToolUse('Bash', {}, 'tool-1'));
            for(let i = 0; i < 4; i += 1) {
                h.clock.advance(LIMIT_MS - 1);
                h.instances[0].emit(frames.toolHeartbeat('tool-1'));
                flushMicrotasks();
            }
            expect(h.instances).toHaveLength(1);
            h.instances[0].emit(frames.resultSuccess({ result: 'done' }));

            await expect(reply).resolves.toMatchObject({ status: 'completed', response: 'done' });
            expect(h.clock.pending()).toBe(0);
        });

        it('a turn that the SDK starts with a tool call lives as long as the tool sends heartbeats', async () => {
            const settled = jest.fn();
            const h = build({ onWakeTurnSettled: settled });
            await openWith(h);
            h.conductor.adoptWakeTurn({ taskId: 'task-1', toolUseId: 'tool-1', summary: 'done' });
            h.instances[0].emit(frames.assistantToolUse('Bash', {}, 'tool-first'));
            flushMicrotasks();
            h.clock.advance(LIMIT_MS - 1);
            h.instances[0].emit(frames.toolHeartbeat('tool-first'));
            flushMicrotasks();
            h.clock.advance(LIMIT_MS - 1);
            flushMicrotasks();
            expect(settled).not.toHaveBeenCalled();
            expect(h.instances).toHaveLength(1);

            h.clock.advance(1);
            flushMicrotasks();
            expect(settled).toHaveBeenCalledWith(expect.objectContaining({ kind: 'task' }), expect.objectContaining({ status: 'failed' }));
        });

        it('frames of background work do not keep a silent turn alive', async () => {
            const { h, reply } = await silentTurn();
            h.clock.advance(LIMIT_MS - 1);
            h.instances[0].emit(frames.taskProgress());
            h.instances[0].emit(frames.assistantText('child', { parent_tool_use_id: 'tool-background' }));
            flushMicrotasks();

            h.clock.advance(1);

            await expect(reply).resolves.toMatchObject({ status: 'failed' });
        });

        it('a task\'s turn that runs ahead of a message is not silence', async () => {
            const { h } = await silentTurn();
            h.clock.advance(LIMIT_MS - 1);
            h.instances[0].emit(frames.assistantText('about a task'));
            flushMicrotasks();
            h.clock.advance(LIMIT_MS - 1);

            expect(h.instances).toHaveLength(1);
        });

        it('an idle session has no timer', async () => {
            const h = build();
            await openWith(h);

            expect(h.clock.pending()).toBe(0);
        });

        it('an ignored result does not leave the turn open for ever', async () => {
            const { h, reply } = await silentTurn();
            h.instances[0].emit(frames.resultSuccess({ user_message_uuids: ['another-message'] }));
            flushMicrotasks();
            h.clock.advance(LIMIT_MS);

            await expect(reply).resolves.toMatchObject({ status: 'failed' });
        });

        it('a silent turn that the SDK started fails and is named in the handshake', async () => {
            const settled = jest.fn();
            const h = build({ onWakeTurnSettled: settled });
            await openWith(h, 'sess-1');
            h.conductor.adoptWakeTurn({ taskId: 'task-1', toolUseId: 'tool-1', summary: 'done' });
            h.instances[0].emit(frames.assistantText('working'));
            flushMicrotasks();
            h.clock.advance(LIMIT_MS);
            flushMicrotasks();

            expect(settled).toHaveBeenCalledWith(expect.objectContaining({ kind: 'task' }), expect.objectContaining({ status: 'failed' }));
            expect(h.journal.byKind('turn_failed')).toHaveLength(1);
            expect(handshakeOf(h.instances[1])).toContain('Your turn answering a background-task notification was cut off');
        });

        it('a silent turn that nobody submitted only replaces the session', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            h.instances[0].emit(frames.assistantText('musing'));
            flushMicrotasks();
            h.clock.advance(LIMIT_MS);
            flushMicrotasks();

            expect(h.journal.byKind('turn_failed')).toEqual([]);
            expect(h.conductor.status().turn).toBeNull();
            expect(h.instances).toHaveLength(2);
        });

        it('a silent turn whose caller had aborted it ends as interrupted', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            const controller = new AbortController();
            const reply = h.conductor.submit(discordEnvelope(), { priority: 'urgent', signal: controller.signal });
            flushMicrotasks();
            controller.abort();
            h.clock.advance(LIMIT_MS);

            await expect(reply).resolves.toMatchObject({ status: 'interrupted', cancellationSource: 'caller_signal' });
            expect(h.journal.byKind('turn_failed')).toEqual([]);
        });

        it('a shutdown clears the timer', async () => {
            const { h, reply } = await silentTurn();
            const shutdown = h.conductor.shutdown({ turnWaitMs: 1000, deadlineMs: 2000 });
            flushMicrotasks();
            h.clock.advance(2000);
            await shutdown;

            await expect(reply).resolves.toMatchObject({ status: 'interrupted', cancellationSource: 'shutdown' });
            expect(h.clock.pending()).toBe(0);
        });

        it('a turn that goes silent during a shutdown is left to the shutdown', async () => {
            const { h, reply } = await silentTurn();
            h.clock.advance(LIMIT_MS - 1);
            const shutdown = h.conductor.shutdown({ turnWaitMs: 1000, deadlineMs: 2000 });
            flushMicrotasks();
            h.clock.advance(1);
            flushMicrotasks();
            expect(h.instances).toHaveLength(1);
            expect(h.instances[0].closeCalls).toBe(0);
            h.instances[0].emit(frames.resultSuccess({ result: 'just in time' }));

            await expect(reply).resolves.toMatchObject({ status: 'completed', response: 'just in time' });
            await shutdown;
        });
    });

    describe('a compaction that runs when its session is replaced', () => {
        it.each([
            ['a crash', (h: Harness) => { h.instances[0].fail(new Error('worker crashed')); }],
            ['a requested reopen', (h: Harness) => { h.conductor.requestReopen('an identity change'); }],
        ])('%s ends a compaction that only the PreCompact hook reported, and queued work starts again', async (_name, replace) => {
            const h = build();
            await openWith(h, 'sess-1');
            h.conductor.compactionStarted('manual');
            const held = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            expect(turnPrompts(h.instances[0])).toHaveLength(0);

            replace(h);
            flushMicrotasks();
            expect(h.journal.byKind('compaction_failed')).toEqual([{ type: 'compaction_failed', at: expect.any(Date), error: 'session-replaced' }]);
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();

            expect(turnPrompts(h.instances[1])).toHaveLength(1);
            h.instances[1].emit(frames.resultSuccess());
            await expect(held).resolves.toMatchObject({ status: 'completed' });
        });

        it('a crash during the host\'s own /compact releases the guard, and does not send /compact again', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 60 }));
            const first = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            await first;
            flushMicrotasks();
            expect(h.conductor.status().turn).toMatchObject({ kind: 'compact' });

            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();

            expect(h.journal.byKind('compaction_failed')).toEqual([{ type: 'compaction_failed', at: expect.any(Date), error: 'session-replaced' }]);
            expect(turnPrompts(h.instances[1])).toEqual([]);
            expect(h.conductor.status().turn).toBeNull();
            expect(h.clock.pending()).toBe(0);
        });

        it.each([
            ['a crash', (h: Harness) => { h.instances[0].fail(new Error('worker crashed')); }, 'The session process ended during /compact; it is not sent again'],
            ['30 silent minutes', (h: Harness) => { h.clock.advance(30 * 60 * 1000); }, 'The session sent nothing for this turn for 30 minutes'],
        ])('%s settles a /compact that a caller submitted as failed, and does not send it again', async (_name, lose, message) => {
            const h = build();
            await openWith(h, 'sess-1');
            const envelope = buildCompactEnvelope(new Date(0));
            const compact = h.conductor.submit(envelope, { priority: 'normal' });
            flushMicrotasks();

            lose(h);

            await expect(compact).resolves.toEqual({
                status: 'failed', envelopeId: envelope.id, response: null, sessionId: 'sess-1', contextUsagePercent: 0, error: new SessionError(message),
            });
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            expect(turnPrompts(h.instances[1])).toEqual([]);
        });

        it('an error report ends a compaction that only the PreCompact hook reported, and queued work starts again', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            const first = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.conductor.compactionStarted('auto');
            const held = h.conductor.submit(catchupEnvelope(), { priority: 'normal' });

            h.instances[0].emit(notificationFrame('error-compacting-conversation'));
            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'prompt is too long', api_error_status: 400 }));

            await expect(first).resolves.toMatchObject({ status: 'failed' });
            flushMicrotasks();
            expect(h.journal.byKind('compaction_failed')).toEqual([{ type: 'compaction_failed', at: expect.any(Date), error: 'notification' }]);
            expect(turnPrompts(h.instances[0])).toHaveLength(2);
            h.instances[0].emit(frames.resultSuccess());
            await expect(held).resolves.toMatchObject({ status: 'completed' });
        });

        it.each<[string, string, (h: Harness) => void]>([
            ['a failed status frame', 'status', (h) => {
                h.instances[0].emit({ type: 'system', subtype: 'status', status: null, compact_result: 'failed', uuid: '00000000-0000-0000-0000-000000000000', session_id: 'sess-1' });
            }],
            ['five minutes without news', 'timeout', (h) => { h.clock.advance(300_000); }],
        ])('%s ends a compaction that the PreCompact hook reported while no turn runs, and queued work starts (#304)', async (_name, error, end) => {
            const h = build();
            await openWith(h, 'sess-1');
            h.conductor.compactionStarted('auto');
            const held = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            expect(turnPrompts(h.instances[0])).toHaveLength(0);

            end(h);
            flushMicrotasks();

            expect(h.journal.byKind('compaction_failed')).toEqual([{ type: 'compaction_failed', at: expect.any(Date), error }]);
            expect(turnPrompts(h.instances[0])).toHaveLength(1);
            h.instances[0].emit(frames.resultSuccess());
            await expect(held).resolves.toMatchObject({ status: 'completed' });
        });

        it('the end of a turn ends a compaction that the PreCompact hook reported in it, and queued work starts (#304)', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            const first = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.conductor.compactionStarted('auto');
            const held = h.conductor.submit(catchupEnvelope(), { priority: 'normal' });

            h.instances[0].emit(frames.resultSuccess());
            await first;
            flushMicrotasks();

            expect(h.journal.byKind('compaction_failed')).toEqual([{ type: 'compaction_failed', at: expect.any(Date), error: 'no-boundary' }]);
            expect(turnPrompts(h.instances[0])).toHaveLength(2);
            h.instances[0].emit(frames.resultSuccess());
            await expect(held).resolves.toMatchObject({ status: 'completed' });
        });

        it('a result that ends a reported compaction while no turn runs does not answer the message that the compaction held (#304)', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            h.conductor.compactionStarted('auto');
            const envelope = discordEnvelope();
            const held = h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.instances[0].emit(frames.resultSuccess({ result: 'not for the person', ...frames.taskOrigin('run-a') }));
            flushMicrotasks();

            expect(h.journal.byKind('compaction_failed')).toEqual([{ type: 'compaction_failed', at: expect.any(Date), error: 'no-boundary' }]);
            expect(h.journal.byKind('turn_completed')).toEqual([]);
            expect(h.ledgerStore.get().turn).toMatchObject({ id: envelope.id });
            const [message, ...others] = turnPrompts(h.instances[0]);
            expect(others).toEqual([]);
            h.instances[0].emit(frames.resultSuccess({ result: 'for the person', ...frames.echoOf(message) }));
            await expect(held).resolves.toMatchObject({ status: 'completed', envelopeId: envelope.id, response: 'for the person' });
        });

        it('a message that a listener submits while a result ends the compaction does not start before that result is dealt with (#304)', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            h.conductor.compactionStarted('auto');
            const envelope = discordEnvelope();
            const held = h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            const later = discordEnvelope();
            let submitted: Promise<TurnResult> | undefined;
            h.ledgerStore.subscribe((_ledger, event) => {
                if(event.type === 'compaction_failed') {
                    submitted = h.conductor.submit(later, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
                }
            });

            h.instances[0].emit(frames.resultSuccess({ result: 'not for the person', ...frames.taskOrigin('run-a') }));
            flushMicrotasks();

            expect(h.journal.byKind('turn_completed')).toEqual([]);
            expect(turnPrompts(h.instances[0])).toHaveLength(1);
            h.instances[0].emit(frames.resultSuccess({ result: 'the first', ...frames.echoOf(turnPrompts(h.instances[0])[0]) }));
            await expect(held).resolves.toMatchObject({ envelopeId: envelope.id, response: 'the first' });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess({ result: 'the second', ...frames.echoOf(turnPrompts(h.instances[0])[1]) }));
            await expect(submitted).resolves.toMatchObject({ envelopeId: later.id, response: 'the second' });
        });

        it('a result that the conductor fails to deal with does not stop the queue (#304)', async () => {
            const maxAttempts = jest.fn((): number => {
                throw new Error('no retry policy');
            });
            const h = build({ retryPolicy: Object.defineProperty({ ...FAST_RETRY_POLICY }, 'maxAttempts', { get: maxAttempts }) });
            await openWith(h, 'sess-1');
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            void h.conductor.submit(catchupEnvelope(), { priority: 'normal' });
            flushMicrotasks();

            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'overloaded', api_error_status: 529 }));
            flushMicrotasks();

            expect(maxAttempts).toHaveBeenCalled();
            expect(turnPrompts(h.instances[0])).toHaveLength(2);
        });

        it('the ceiling of a reported compaction does not interrupt the turn that it is part of (#304)', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            const reply = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.conductor.compactionStarted('auto');

            h.clock.advance(300_000);
            flushMicrotasks();

            expect(h.instances[0].interruptCalls).toBe(0);
            expect(h.ledgerStore.get().compaction).toBe('none');
            h.instances[0].emit(frames.resultSuccess({ result: 'finished' }));
            await expect(reply).resolves.toMatchObject({ status: 'completed', response: 'finished' });
        });

        it('a listener that hears of a reported compaction and replaces the session ends it (#304)', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            h.ledgerStore.subscribe((_ledger, event) => {
                if(event.type === 'compaction_started') {
                    h.conductor.requestReopen('an identity change');
                }
            });

            h.conductor.compactionStarted('auto');
            flushMicrotasks();

            expect(h.journal.byKind('compaction_failed')).toEqual([{ type: 'compaction_failed', at: expect.any(Date), error: 'session-replaced' }]);
            expect(h.ledgerStore.get().compaction).toBe('none');
        });

        it('a PreCompact report that comes after the shutdown leaves no timer and changes nothing (#304)', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            await h.conductor.shutdown({ turnWaitMs: 1000, deadlineMs: 2000 });

            h.conductor.compactionStarted('auto');

            expect(h.clock.pending()).toBe(0);
            expect(h.ledgerStore.get().compaction).toBe('none');
        });

        it('a shutdown during the host\'s own /compact leaves no timer and writes nothing after its own entry', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 60 }));
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
            expect(h.conductor.status().turn).toMatchObject({ kind: 'compact' });

            const shutdown = h.conductor.shutdown({ turnWaitMs: 1000, deadlineMs: 2000 });
            flushMicrotasks();
            h.clock.advance(2000);
            await shutdown;

            expect(h.clock.pending()).toBe(0);
            h.clock.advance(300_000);
            expect(h.journal.byKind('compaction_failed')).toEqual([]);
        });

        it('a shutdown that a listener to the end of the compaction starts rejects the message that the crash cut off', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            const reply = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.conductor.compactionStarted('auto');
            let shutdown: Promise<void> | undefined;
            h.ledgerStore.subscribe((_ledger, event) => {
                if(event.type === 'compaction_failed') {
                    shutdown = h.conductor.shutdown({ turnWaitMs: 1000, deadlineMs: 2000 });
                }
            });

            h.instances[0].fail(new Error('worker crashed'));

            await expect(reply).rejects.toThrow('Conductor is shutting down');
            await shutdown;
            expect(h.instances).toHaveLength(1);
            expect(h.conductor.status().lifecycle).toBe('closed');
            expect(h.clock.pending()).toBe(0);
        });

        it('a crash without a compaction reports none', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();

            expect(h.journal.byKind('compaction_failed')).toEqual([]);
        });
    });

    describe('requestReopen()', () => {
        it('late frames and closure from a discarded handle cannot steal or reopen the replacement session', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            h.conductor.requestReopen('rotate identity');
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-2'));
            flushMicrotasks();

            h.instances[0].emit(frames.init('stale-session-id'));
            flushMicrotasks();
            h.instances[0].fail(new Error('discarded reader finally stopped'));
            flushMicrotasks();

            expect(h.instances).toHaveLength(2);
            expect(h.conductor.status().sessionId).toBe('sess-2');
            await h.conductor.shutdown({ turnWaitMs: 1000, deadlineMs: 2000 });
            expect(h.instances[1].closeCalls).toBe(1);
        });

        it('closes and resumes the live session as soon as the conductor is idle', async () => {
            const h = build();
            await openWith(h, 'sess-1');

            h.conductor.requestReopen('an identity change');
            flushMicrotasks();

            expect(h.instances).toHaveLength(2);
            expect(h.instances[0].closeCalls).toBe(1);
            expect(h.instances[1].receivedParams?.options.resume).toBe('sess-1');
        });

        it('journals the resumed replacement as outcome resumed with cause requested_reopen', async () => {
            const h = build();
            await openWith(h, 'sess-1');

            h.conductor.requestReopen('an identity change');
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();

            expect(h.journal.byKind('session_opened').at(-1)).toEqual(
                { type: 'session_opened', at: expect.any(Date), role: 'conversation', sessionId: 'sess-1', outcome: 'resumed', cause: 'requested_reopen' }
            );
        });

        it('pushes a boot handshake naming the reason, before any frame is awaited', async () => {
            const h = build();
            await openWith(h, 'sess-1');

            h.conductor.requestReopen('an identity change');
            flushMicrotasks();

            const [handshake] = h.instances[1].consumedPrompts;
            expect(JSON.stringify(handshake.message)).toContain('[BOOT] Session reopened');
            expect(JSON.stringify(handshake.message)).toContain('an identity change');
        });

        it('journals session_reopen_requested with the role and reason, at request time', async () => {
            const h = build();
            await openWith(h, 'sess-1');

            h.conductor.requestReopen('an identity change');

            // Journaled synchronously, before the reopen has begun: a request deferred behind a
            // running turn must still be visible if the process dies before the idle point.
            expect(h.journal.byKind('session_reopen_requested')).toEqual([
                { type: 'session_reopen_requested', at: expect.any(Date), role: 'conversation', reason: 'an identity change' },
            ]);
        });

        it('logs the reason at info when the reopen actually starts', async () => {
            const h = build();
            await openWith(h, 'sess-1');

            h.conductor.requestReopen('an identity change');
            flushMicrotasks();

            expect(h.logger.info).toHaveBeenCalledWith({ reason: 'an identity change' }, 'Reopening the session on request');
        });

        it('is a no-op once shutdown has begun — neither journaled nor acted on', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            await h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });

            h.conductor.requestReopen('an identity change');
            flushMicrotasks();

            expect(h.journal.byKind('session_reopen_requested')).toEqual([]);
            expect(h.instances).toHaveLength(1);
        });

        it('a request made before open() is satisfied by the open itself, not by a second session', async () => {
            const h = build();

            h.conductor.requestReopen('an identity change');
            await openWith(h, 'sess-1');
            flushMicrotasks();

            // The request is recorded (it may outlive the process) but the open that followed it
            // already built its options from the current prompt, so nothing is reopened.
            expect(h.journal.byKind('session_reopen_requested')).toHaveLength(1);
            expect(h.instances).toHaveLength(1);
            expect(h.logger.debug).toHaveBeenCalledWith(
                { reason: 'an identity change' }, 'Dropping a requested reopen an intervening open already satisfied'
            );
        });

        it('a request made while open() is in flight, after its options were built, reopens once the open completes', async () => {
            const h = build();
            const openPromise = h.conductor.open();
            flushMicrotasks();
            // buildOptions has already run for instance 0 — this request cannot be satisfied by it.
            h.conductor.requestReopen('an identity change');

            h.instances[0].emit(frames.init('sess-1'));
            await openPromise;
            flushMicrotasks();

            expect(h.instances).toHaveLength(2);
            expect(h.instances[1].receivedParams?.options.resume).toBe('sess-1');
        });

        it('a request made while a RESUME open() is in flight, after its options were built, reopens once that resume completes', async () => {
            const h = build();
            h.resumeStore.save('conversation', 'sess-old');
            const openPromise = h.conductor.open();
            flushMicrotasks();
            // buildOptions has already run for instance 0 (the resume attempt) — this request
            // cannot be satisfied by it.
            h.conductor.requestReopen('an identity change');

            h.instances[0].emit(frames.init('sess-old'));
            await openPromise;
            flushMicrotasks();

            expect(h.instances).toHaveLength(2);
            expect(h.instances[1].receivedParams?.options.resume).toBe('sess-old');
        });

        it('a request made while a crash reopen is in flight is applied after it', async () => {
            const h = build();
            await openWith(h, 'sess-1');

            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            expect(h.instances).toHaveLength(2);

            // instances[1] exists, so its options were built BEFORE this request.
            h.conductor.requestReopen('an identity change');
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();

            expect(h.instances).toHaveLength(3);
            expect(h.instances[1].closeCalls).toBe(1);
        });

        it('a request made before a crash reopen is dropped by it — the replacement already carries the new prompt', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.conductor.requestReopen('an identity change');
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();

            expect(h.instances).toHaveLength(2);
        });

        it('the turn a crash re-queued still runs once the crash has dropped the pending request', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            const envelope = discordEnvelope();
            const resultPromise = h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.conductor.requestReopen('an identity change');
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();

            // Dropping the now-redundant request must not also abandon the queue the crash
            // reopen just refilled: the interrupted turn is re-queued and has to be started.
            expect(turnPrompts(h.instances[1])).toHaveLength(1);

            h.instances[1].emit(frames.resultSuccess());
            await expect(resultPromise).resolves.toEqual(expect.objectContaining({ envelopeId: envelope.id, status: 'completed' }));
        });

        it('waits for a running turn to end before reopening', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();

            h.conductor.requestReopen('an identity change');
            flushMicrotasks();
            expect(h.instances).toHaveLength(1);

            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();

            expect(h.instances).toHaveLength(2);
        });

        it('does not start a queued turn while a reopen is owed; the queued envelope plays on the replacement', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            const queued = h.conductor.submit(discordEnvelope(), { priority: 'normal' });
            flushMicrotasks();

            h.conductor.requestReopen('an identity change');
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();

            // The queued envelope must NOT have been started on the dying session.
            expect(turnPrompts(h.instances[0])).toHaveLength(1);
            expect(h.instances).toHaveLength(2);

            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            expect(turnPrompts(h.instances[1])).toHaveLength(1);

            h.instances[1].emit(frames.resultSuccess());
            await expect(queued).resolves.toEqual(expect.objectContaining({ status: 'completed' }));
        });

        it('an envelope submitted while the requested reopen is in flight is held, not routed into the orphaned queue', async () => {
            const h = build();
            await openWith(h, 'sess-1');

            h.conductor.requestReopen('an identity change');
            flushMicrotasks();
            expect(h.instances).toHaveLength(2);

            const pendingSubmit = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            expect(turnPrompts(h.instances[0])).toHaveLength(0);
            expect(turnPrompts(h.instances[1])).toHaveLength(0);

            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            expect(turnPrompts(h.instances[1])).toHaveLength(1);

            h.instances[1].emit(frames.resultSuccess());
            await expect(pendingSubmit).resolves.toEqual(expect.objectContaining({ status: 'completed' }));
        });

        it('falls back to a fresh session when the resume attempt fails', async () => {
            const h = build();
            await openWith(h, 'sess-1');

            h.conductor.requestReopen('an identity change');
            flushMicrotasks();
            h.instances[1].fail(new Error('resume rejected by CLI'));
            flushMicrotasks();

            expect(h.instances).toHaveLength(3);
            h.instances[2].emit(frames.init('sess-2'));
            flushMicrotasks();

            expect(h.journal.byKind('session_opened').at(-1)).toEqual(
                { type: 'session_opened', at: expect.any(Date), role: 'conversation', sessionId: 'sess-2', outcome: 'resume_fallback', cause: 'requested_reopen' }
            );
        });

        it('does not reopen a second time once the requested reopen has completed', async () => {
            const h = build();
            await openWith(h, 'sess-1');

            h.conductor.requestReopen('an identity change');
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();

            expect(h.instances).toHaveLength(2);
        });

        it('wipes the ledger task list on the replacement session, exactly as a crash reopen does', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            h.instances[0].emit(frames.taskStarted({ task_id: 'task-1', description: 'background work' }));
            flushMicrotasks();
            expect(h.ledgerStore.get().tasks).toHaveLength(1);

            h.conductor.requestReopen('an identity change');
            // The fixture's task is backgrounded, so the reopen first waits it out (#97).
            h.clock.advance(DEFAULT_CONFIG.reopenTaskWaitMs);
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();

            expect(h.ledgerStore.get().tasks).toHaveLength(0);
        });

        it('replays an accumulate-only envelope the dying session never read onto the replacement', async () => {
            // Instance 0 reads only its handshake, modelling an SDK that has not yet drained
            // what the host queued after it; instance 1 reads normally so the replay is visible.
            const h = build({}, { drainPrompts: index => index > 0 });
            await openWith(h, 'sess-1');

            expect(h.conductor.appendWithoutTurn(notificationEnvelope({ text: 'carry me over' }))).toBe(true);
            h.conductor.requestReopen('an identity change');
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();

            expect(JSON.stringify(h.instances[1].consumedPrompts)).toContain('carry me over');
        });

        it('buffers an append made during the reopen and delivers it to the replacement', async () => {
            const h = build();
            await openWith(h, 'sess-1');

            h.conductor.requestReopen('an identity change');
            flushMicrotasks();
            expect(h.instances).toHaveLength(2);

            expect(h.conductor.appendWithoutTurn(notificationEnvelope({ text: 'buffered during reopen' }))).toBe(true);
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();

            expect(JSON.stringify(h.instances[1].consumedPrompts)).toContain('buffered during reopen');
        });

        it('a crash reopen also carries over what the dead queue never delivered', async () => {
            const h = build({}, { drainPrompts: index => index > 0 });
            await openWith(h, 'sess-1');
            h.conductor.appendWithoutTurn(notificationEnvelope({ text: 'crash carry-over' }));

            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();

            expect(JSON.stringify(h.instances[1].consumedPrompts)).toContain('crash carry-over');
        });

        it('shutdown ends the child of the reopen that a completing reopen started', async () => {
            const h = build();
            await openWith(h, 'sess-1');

            // Crash reopen A. instances[1]'s options were built as part of starting it, so the
            // request below cannot be satisfied by it and becomes reopen B the moment A finishes.
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            expect(h.instances).toHaveLength(2);

            h.conductor.requestReopen('an identity change');
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            // B is in flight: its handle exists but has emitted no init frame yet.
            expect(h.instances).toHaveLength(3);
            expect(h.instances[2].closeCalls).toBe(0);

            await h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });

            expect(h.instances.map(instance => instance.closeCalls)).toEqual([1, 1, 1]);
        });

        it('shutdown ends the silent child of a requested reopen, and drops the input that waited for it', async () => {
            const h = build();
            await openWith(h, 'sess-1');

            h.conductor.requestReopen('an identity change');
            flushMicrotasks();
            expect(h.instances).toHaveLength(2);

            // Buffered while the reopen is in flight: the replacement it was destined for is
            // about to be thrown away, so it must never be pushed into a session nobody reads.
            expect(h.conductor.appendWithoutTurn(notificationEnvelope({ text: 'buffered during reopen' }))).toBe(true);

            // The child never answers, and the clock does not move.
            await h.conductor.shutdown({ turnWaitMs: 1000, deadlineMs: 5000 });
            expect(h.instances[1].closeCalls).toBe(1);

            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();

            expect(h.instances[1].closeCalls).toBe(1);
            expect(h.instances).toHaveLength(2);
            expect(turnPrompts(h.instances[1])).toHaveLength(0);
            expect(JSON.stringify(h.instances[1].consumedPrompts)).not.toContain('buffered during reopen');
        });
    });

    describe('appendWithoutTurn() acceptance', () => {
        it('returns true when the envelope reached the live queue', async () => {
            const h = build();
            await openWith(h, 'sess-1');

            expect(h.conductor.appendWithoutTurn(notificationEnvelope())).toBe(true);
        });

        it('returns false before open() has assigned a queue', () => {
            const h = build();

            expect(h.conductor.appendWithoutTurn(notificationEnvelope())).toBe(false);
        });

        it('returns false once shutting down', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            await h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });

            expect(h.conductor.appendWithoutTurn(notificationEnvelope())).toBe(false);
        });

        it('returns false once shutting down even while a reopen is still in flight', async () => {
            const h = build();
            await openWith(h, 'sess-1');

            h.conductor.requestReopen('an identity change');
            flushMicrotasks();
            // The replacement has emitted no init frame, so the reopen — and the append buffer it
            // owns — is still live when shutdown begins.
            expect(h.instances).toHaveLength(2);

            const shutdownPromise = h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });
            flushMicrotasks();

            // Buffering here would report the envelope as accepted (burning the caller's dedupe
            // key) and then discard it with the rest of the buffer as the reopen unwinds.
            expect(h.conductor.appendWithoutTurn(notificationEnvelope())).toBe(false);

            h.instances[1].emit(frames.init('sess-1'));
            await shutdownPromise;

            expect(turnPrompts(h.instances[1])).toHaveLength(0);
        });
    });

    describe('mutation regression behavior contracts', () => {
        it('tracks an empty SDK task id through completion and session-loss lifecycle events', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            h.instances[0].emit(frames.taskStarted({ task_id: '', description: 'empty id task' }));
            flushMicrotasks();
            expect(h.journal.byKind('task_started')).toEqual([
                { type: 'task_started', at: expect.any(Date), taskId: '', description: 'empty id task' },
            ]);

            h.instances[0].emit(frames.taskStarted({ task_id: 'other-task', description: 'another task' }));
            flushMicrotasks();
            expect(h.journal.byKind('task_finished')).toEqual([]);

            h.instances[0].emit(frames.taskNotification('completed', { task_id: '' }));
            flushMicrotasks();
            expect(h.journal.byKind('task_finished')).toEqual([
                { type: 'task_finished', at: expect.any(Date), taskId: '', description: 'empty id task', outcome: 'completed' },
            ]);

            h.instances[0].emit(frames.taskStarted({ task_id: '', description: 'crash-lost empty id task' }));
            flushMicrotasks();
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            expect(h.journal.byKind('task_lost')).toEqual([
                { type: 'task_lost', at: expect.any(Date), taskId: 'other-task', description: 'another task' },
                { type: 'task_lost', at: expect.any(Date), taskId: '', description: 'crash-lost empty id task' },
            ]);
        });

        it('gives a compact turn exactly two attempts when maxAttempts is two', async () => {
            const classifyError = (): ErrorClassification => ({ category: 'transient', retryAfterMs: 0, message: 'retry compact' });
            const h = build({ classifyError });
            await openWith(h);
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 60 }));
            const initial = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess());
            await initial;
            flushMicrotasks();
            expect(h.conductor.status().turn?.kind).toBe('compact');
            h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 10 }));

            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'compact overloaded', api_error_status: 529 }));
            flushMicrotasks();
            expect(turnPrompts(h.instances[0])).toHaveLength(3);
            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'compact still overloaded', api_error_status: 529 }));
            flushMicrotasks();
            expect(turnPrompts(h.instances[0])).toHaveLength(3);
        });

        it('gives an injected background continuation turn exactly two attempts', async () => {
            const classifyError = (): ErrorClassification => ({ category: 'transient', retryAfterMs: 0, message: 'retry continuation' });
            const h = build({ classifyError });
            await openWith(h);
            h.instances[0].emit(frames.assistantText('meaningful partial work'));
            flushMicrotasks();
            void h.conductor.interruptCurrent({ reason: 'test background interruption' });
            flushMicrotasks();
            h.instances[0].resolveInterrupt();
            h.instances[0].emit(frames.resultInterrupted());
            flushMicrotasks();
            expect(h.conductor.status().turn?.kind).toBe('continuation');

            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'continuation overloaded', api_error_status: 529 }));
            flushMicrotasks();
            expect(h.journal.byKind('envelope_submitted').map(entry => entry.kind)).toEqual(['continuation', 'continuation']);
            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'continuation still overloaded', api_error_status: 529 }));
            flushMicrotasks();
            expect(h.journal.byKind('envelope_submitted').map(entry => entry.kind)).toEqual(['continuation', 'continuation']);
        });

        it('honors a one millisecond retryAfter delay', async () => {
            const classifyError = (): ErrorClassification => ({ category: 'rate_limited', retryAfterMs: 1, message: 'brief limit' });
            const h = build({ classifyError });
            await openWith(h);
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.resultSuccess({ is_error: true, result: 'limited', api_error_status: 429 }));
            flushMicrotasks();
            expect(turnPrompts(h.instances[0])).toHaveLength(1);
            h.clock.advance(1);
            flushMicrotasks();
            expect(turnPrompts(h.instances[0])).toHaveLength(2);
        });

        it('timestamps a newly adopted peer at the current clock time', async () => {
            const h = build();
            await openWith(h);
            h.clock.advance(10 * 60_000);
            const peer = peerEnvelope();
            h.conductor.adoptPeerTurn(peer);
            h.instances[0].emit(frames.assistantText('peer response'));
            flushMicrotasks();
            expect(h.conductor.status().turn).toMatchObject({ kind: 'peer', envelopeId: peer.id });
        });

        it('preserves FIFO order for two appends buffered during reopen', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            h.conductor.requestReopen('new identity');
            flushMicrotasks();
            h.conductor.appendWithoutTurn(notificationEnvelope({ text: 'buffered first' }));
            h.conductor.appendWithoutTurn(notificationEnvelope({ text: 'buffered second' }));
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            const prompts = turnPrompts(h.instances[1]);
            expect(prompts).toHaveLength(2);
            expect(JSON.stringify(prompts[0].message)).toContain('buffered first');
            expect(JSON.stringify(prompts[1].message)).toContain('buffered second');

            h.conductor.requestReopen('another identity change');
            flushMicrotasks();
            h.instances[2].emit(frames.init('sess-1'));
            flushMicrotasks();
            expect(turnPrompts(h.instances[2])).toEqual([]);
        });

        it('rejects every queued submit when shutdown begins', async () => {
            const h = build();
            await openWith(h);
            void h.conductor.submit(discordEnvelope({ channelId: createChannelId('active') }), { priority: 'urgent', requestingChannelId: createChannelId('active') });
            flushMicrotasks();
            const queuedB = h.conductor.submit(discordEnvelope({ channelId: createChannelId('B') }), { priority: 'normal' });
            const queuedC = h.conductor.submit(discordEnvelope({ channelId: createChannelId('C') }), { priority: 'normal' });
            flushMicrotasks();
            void h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });
            await expect(Promise.all([queuedB, queuedC])).rejects.toThrow('shutting down');
            expect(h.conductor.status().queueLength).toBe(0);
        });

        it('requeues a crashed active turn ahead of an already queued turn', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            const active = discordEnvelope({ text: 'active A' });
            const queued = discordEnvelope({ text: 'queued B' });
            const activeResult = h.conductor.submit(active, { priority: 'urgent', requestingChannelId: createChannelId('A') });
            flushMicrotasks();
            const queuedResult = h.conductor.submit(queued, { priority: 'normal' });
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            expect(JSON.stringify(turnPrompts(h.instances[1])[0])).toContain('active A');
            h.instances[1].emit(frames.resultSuccess());
            await activeResult;
            flushMicrotasks();
            expect(JSON.stringify(turnPrompts(h.instances[1])[1])).toContain('queued B');
            h.instances[1].emit(frames.resultSuccess());
            await queuedResult;
        });

        it('does not re-send a crashed turn its caller withdrew while the session was being reopened', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            const controller = new AbortController();
            const original = h.conductor.submit(discordEnvelope({ text: 'message A' }), { priority: 'urgent', requestingChannelId: createChannelId('A'), signal: controller.signal });
            flushMicrotasks();
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();

            controller.abort();
            await expect(original).resolves.toMatchObject({ status: 'withdrawn', response: null, cancellationSource: 'caller_signal' });
            const followUp = h.conductor.submit(discordEnvelope({ text: 'both messages' }), { priority: 'urgent', requestingChannelId: createChannelId('A') });
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();

            expect(turnPrompts(h.instances[1]).map(prompt => prompt.message.content)).toEqual([[{ type: 'text', text: 'both messages' }]]);
            h.instances[1].emit(frames.resultSuccess({ result: 'one answer' }));
            await expect(followUp).resolves.toMatchObject({ status: 'completed', response: 'one answer' });
        });

        it('settles a turn its caller had already aborted when the session crashed as interrupted, and does not re-send it', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            const controller = new AbortController();
            const envelope = discordEnvelope({ text: 'message A' });
            const original = h.conductor.submit(envelope, { priority: 'urgent', requestingChannelId: createChannelId('chan-1'), signal: controller.signal });
            flushMicrotasks();
            h.instances[0].emit(frames.assistantText('half an answer'));
            flushMicrotasks();
            controller.abort();
            h.instances[0].fail(new Error('worker crashed'));

            // Settled at the crash, before the replacement has opened.
            await expect(original).resolves.toEqual({
                status:              'interrupted',
                envelopeId:          envelope.id,
                response:            null,
                sessionId:           'sess-1',
                contextUsagePercent: 0,
                partialWork:         expect.objectContaining({ text: 'half an answer' }),
                cancellationSource:  'caller_signal',
            });
            expect(h.journal.byKind('turn_completed')).toEqual([
                { type: 'turn_completed', at: expect.any(Date), envelopeId: envelope.id, kind: 'discord' },
            ]);
            expect(h.logger.info).toHaveBeenCalledWith(
                { envelopeId: envelope.id, kind: 'discord', cancellationSource: 'caller_signal' },
                'A session crash cut off a turn its caller had already aborted; settling it as interrupted instead of re-sending it'
            );

            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            expect(turnPrompts(h.instances[1])).toEqual([]);
            expect(h.conductor.status()).toMatchObject({ lifecycle: 'open', turn: null, queueLength: 0 });
        });

        it('a crashed turn that was pre-empted before its caller aborted is not re-sent either, and still reports the pre-emption', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            const controller = new AbortController();
            const original = h.conductor.submit(discordEnvelope({ text: 'message A' }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1'), signal: controller.signal });
            flushMicrotasks();
            void h.conductor.submit(discordEnvelope({ text: 'message B' }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            controller.abort();
            h.instances[0].fail(new Error('worker crashed'));

            await expect(original).resolves.toMatchObject({ status: 'interrupted', cancellationSource: 'human_preempt' });
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            expect(turnPrompts(h.instances[1]).map(prompt => prompt.message.content)).toEqual([[{ type: 'text', text: 'message B' }]]);
        });

        it('a crashed turn that was pre-empted but never aborted by its caller is still re-sent', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            void h.conductor.submit(discordEnvelope({ text: 'message A' }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            void h.conductor.submit(discordEnvelope({ text: 'message B' }), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();

            expect(turnPrompts(h.instances[1]).map(prompt => prompt.message.content)).toEqual([[{ type: 'text', text: 'message A' }]]);
        });

        it('withdrawing one queued submit leaves the following submit runnable', async () => {
            const h = build();
            await openWith(h);
            const active = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('A') });
            flushMicrotasks();
            const controller = new AbortController();
            const withdrawn = h.conductor.submit(discordEnvelope({ text: 'withdraw B' }), { priority: 'normal', signal: controller.signal });
            const following = h.conductor.submit(discordEnvelope({ text: 'run C' }), { priority: 'normal' });
            controller.abort();
            await expect(withdrawn).resolves.toMatchObject({ status: 'withdrawn' });
            h.instances[0].emit(frames.resultSuccess());
            await active;
            flushMicrotasks();
            expect(JSON.stringify(turnPrompts(h.instances[0]).at(-1))).toContain('run C');
            h.instances[0].emit(frames.resultSuccess());
            await following;
        });

        it('waits for the real interrupt call after shutdown turn-wait elapses', async () => {
            const h = build();
            await openWith(h);
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            let settled = false;
            const shutdown = h.conductor.shutdown({ turnWaitMs: 1, deadlineMs: 120_000 }).finally(() => {
                settled = true;
            });
            flushMicrotasks();
            h.clock.advance(1);
            flushMicrotasks();
            expect(h.instances[0].interruptCalls).toBe(1);
            expect(h.journal.byKind('shutdown')).toHaveLength(0);
            expect(h.instances[0].closeCalls).toBe(0);
            expect(settled).toBe(false);
            h.instances[0].resolveInterrupt();
            await shutdown;
            expect(h.journal.byKind('shutdown')).toHaveLength(1);
        });
    });

    describe('reopen cause and handshake (#62)', () => {
        /** The text of the `[BOOT]` handshake an instance consumed first. */
        function handshakeTextOf(instance: FakeQuery): string {
            const content = instance.consumedPrompts[0]?.message.content;
            return Array.isArray(content) ? content.map(block => (block.type === 'text' ? block.text : '')).join('') : String(content);
        }

        /** Builds a harness whose buildOptions is a spy echoing `resume` like the default one. */
        function buildWithOptionsSpy(): Harness & { buildOptions: ReturnType<typeof jest.fn<CreateConductorParams['buildOptions']>> } {
            const buildOptions = jest.fn<CreateConductorParams['buildOptions']>(resume => (resume === undefined ? {} : { resume }));
            return { ...build({ buildOptions }), buildOptions };
        }

        const RESUMED_CONTINUITY = 'This same conversation was resumed, so this was not an offline gap: messages waiting for you were kept and will still be delivered, and no conversation was lost.';
        const FALLBACK_CONTINUITY = 'The previous conversation could not be resumed, so this is a new session transcript, and earlier context from it is not available to you. It was still not an offline gap: messages waiting for you were kept and will still be delivered.';
        const FALLBACK_CONTINUITY_RESEEDED = 'The previous conversation could not be resumed, so this is a new session transcript. Your working memory is re-seeded below. It was still not an offline gap: messages waiting for you were kept and will still be delivered.';
        const TASKS_INTRO = 'Background tasks you had started in the previous session process were still running when it ended. They may have been stopped, or may still be running with no way to report back to you — either way, do not wait for a result from them:';
        const TASKS_ADVICE = 'If you still need a result from one of them, check whether it finished and re-run it if needed. If one finished just before the reopen, its result may already be in the transcript.';
        const HANDSHAKE_SUFFIX = 'Host handshake — no reply expected.';
        const CRASH_OPENING = 'because the previous session process ended unexpectedly (it crashed or was killed). The host process kept running throughout; only the session process was replaced.';
        const REQUESTED_OPENING = 'because the host deliberately closed the previous session process to apply an identity change. The host process kept running throughout; only the session process was replaced.';

        /** Starts two background tasks and one foreground task inside a running turn on instance 0. */
        function startTasksInTurn(h: Harness): void {
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.taskStarted({ task_id: 'task-bg-1', tool_use_id: 'tool-bg-1', description: 'index the archive', is_backgrounded: true }));
            h.instances[0].emit(frames.taskStarted({ task_id: 'task-fg', tool_use_id: 'tool-fg', description: 'foreground helper', is_backgrounded: false }));
            h.instances[0].emit(frames.taskStarted({ task_id: 'task-bg-2', tool_use_id: 'tool-bg-2', description: 'summarise the inbox', is_backgrounded: true }));
            flushMicrotasks();
        }

        /** Starts exactly one background task inside a running turn on instance 0. */
        function startOneTaskInTurn(h: Harness): void {
            void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
            flushMicrotasks();
            h.instances[0].emit(frames.taskStarted({ task_id: 'task-bg-1', tool_use_id: 'tool-bg-1', description: 'index the archive', is_backgrounded: true }));
            flushMicrotasks();
        }

        it('a boot open with no stored id builds its options without an id', async () => {
            const h = buildWithOptionsSpy();

            await openWith(h, 'sess-1');

            expect(h.buildOptions.mock.calls).toEqual([[undefined]]);
        });

        it('a boot open whose resume fails builds the options of the fresh attempt without an id', async () => {
            const h = buildWithOptionsSpy();
            h.resumeStore.save('conversation', 'sess-old');

            const openPromise = h.conductor.open();
            flushMicrotasks();
            h.instances[0].fail(new Error('resume rejected by CLI'));
            flushMicrotasks();
            h.instances[1].emit(frames.init('sess-new'));
            await openPromise;

            expect(h.buildOptions.mock.calls).toEqual([['sess-old'], [undefined]]);
        });

        it('a crash reopen builds the options of the resume attempt with the id, and of its fresh fallback without', async () => {
            const h = buildWithOptionsSpy();
            await openWith(h, 'sess-1');

            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.instances[1].fail(new Error('resume also failed'));
            flushMicrotasks();

            expect(h.buildOptions.mock.calls).toEqual([[undefined], ['sess-1'], [undefined]]);
        });

        it('a requested reopen builds the options of the resume attempt with the id, and of its fresh fallback without', async () => {
            const h = buildWithOptionsSpy();
            await openWith(h, 'sess-1');

            h.conductor.requestReopen('an identity change');
            flushMicrotasks();
            h.instances[1].fail(new Error('resume rejected by CLI'));
            flushMicrotasks();

            expect(h.buildOptions.mock.calls).toEqual([[undefined], ['sess-1'], [undefined]]);
        });

        it('a crash reopen with no background task running pushes the exact handshake with no tasks paragraph', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            h.clock.advance(5000);

            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();

            expect(handshakeTextOf(h.instances[1])).toBe([
                `[BOOT] Session reopened at 1970-01-01T00:00:05.000Z ${CRASH_OPENING}`,
                RESUMED_CONTINUITY,
                HANDSHAKE_SUFFIX,
            ].join('\n\n'));
        });

        it('a crash reopen with exactly one background task running pushes the tasks paragraph with a single task line', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            startOneTaskInTurn(h);
            h.clock.advance(5000);

            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();

            expect(handshakeTextOf(h.instances[1])).toBe([
                `[BOOT] Session reopened at 1970-01-01T00:00:05.000Z ${CRASH_OPENING}`,
                RESUMED_CONTINUITY,
                `${TASKS_INTRO}\n- index the archive\n${TASKS_ADVICE}`,
                HANDSHAKE_SUFFIX,
            ].join('\n\n'));
        });

        it('a crash reopen names each background task running at the crash, in start order, and leaves out the interrupted turn\'s foreground task', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            startTasksInTurn(h);
            h.clock.advance(5000);

            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();

            expect(handshakeTextOf(h.instances[1])).toBe([
                `[BOOT] Session reopened at 1970-01-01T00:00:05.000Z ${CRASH_OPENING}`,
                RESUMED_CONTINUITY,
                `${TASKS_INTRO}\n- index the archive\n- summarise the inbox\n${TASKS_ADVICE}`,
                HANDSHAKE_SUFFIX,
            ].join('\n\n'));

            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            // The foreground task belonged to the interrupted turn, which is re-queued and re-run,
            // so the handshake leaves it out; the ledger reset still journals all three as lost.
            expect(h.journal.byKind('task_lost').map(entry => entry.taskId).toSorted((a, b) => a.localeCompare(b))).toEqual(['task-bg-1', 'task-bg-2', 'task-fg']);
        });

        it('a requested reopen names the reason and each background task still running, and its journal loses exactly those tasks', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            startTasksInTurn(h);
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
            h.clock.advance(7000);

            h.conductor.requestReopen('an identity change');
            flushMicrotasks();
            // #97: the reopen waits out reopenTaskWaitMs for the still-running tasks first.
            h.clock.advance(DEFAULT_CONFIG.reopenTaskWaitMs);
            flushMicrotasks();

            expect(handshakeTextOf(h.instances[1])).toBe([
                `[BOOT] Session reopened at 1970-01-01T00:02:07.000Z ${REQUESTED_OPENING}`,
                RESUMED_CONTINUITY,
                `${TASKS_INTRO}\n- index the archive\n- summarise the inbox\n${TASKS_ADVICE}`,
                HANDSHAKE_SUFFIX,
            ].join('\n\n'));

            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            expect(h.journal.byKind('task_lost').map(entry => entry.taskId).toSorted((a, b) => a.localeCompare(b))).toEqual(['task-bg-1', 'task-bg-2']);
        });

        it('a requested reopen that falls back to a fresh session says the conversation could not be resumed, still naming the tasks', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            startTasksInTurn(h);
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();
            h.clock.advance(7000);

            h.conductor.requestReopen('an identity change');
            flushMicrotasks();
            h.clock.advance(DEFAULT_CONFIG.reopenTaskWaitMs);
            flushMicrotasks();
            h.clock.advance(1000);
            h.instances[1].fail(new Error('resume rejected by CLI'));
            flushMicrotasks();

            expect(handshakeTextOf(h.instances[2])).toBe([
                `[BOOT] Session reopened at 1970-01-01T00:02:08.000Z ${REQUESTED_OPENING}`,
                FALLBACK_CONTINUITY,
                `${TASKS_INTRO}\n- index the archive\n- summarise the inbox\n${TASKS_ADVICE}`,
                HANDSHAKE_SUFFIX,
            ].join('\n\n'));
        });

        it('a task that finishes between the snapshot and the replacement open is journaled lost, as the handshake lists it', async () => {
            const h = build();
            await openWith(h, 'sess-1');
            startTasksInTurn(h);
            h.instances[0].emit(frames.resultSuccess());
            flushMicrotasks();

            h.conductor.requestReopen('an identity change');
            flushMicrotasks();
            // #97: neither task finishes within reopenTaskWaitMs, so the reopen goes ahead at it.
            h.clock.advance(DEFAULT_CONFIG.reopenTaskWaitMs);
            flushMicrotasks();
            expect(h.instances).toHaveLength(2);
            // A notification the discarded reader had already buffered lands after the snapshot.
            h.instances[0].emit(frames.taskNotification('completed', { task_id: 'task-bg-1', tool_use_id: 'tool-bg-1' }));
            flushMicrotasks();
            // The late finish of a session that is no longer current arms no recheck.
            expect(h.clock.pending()).toBe(1); // only the replacement's time limit
            h.instances[1].emit(frames.init('sess-1'));
            flushMicrotasks();
            expect(h.clock.pending()).toBe(0);

            expect(handshakeTextOf(h.instances[1])).toContain(`${TASKS_INTRO}\n- index the archive\n- summarise the inbox\n${TASKS_ADVICE}`);
            expect(h.journal.byKind('task_lost').map(entry => entry.taskId)).toEqual(['task-bg-1', 'task-bg-2']);
            expect(h.journal.byKind('task_finished').filter(entry => entry.taskId === 'task-bg-1')).toEqual([]);
        });

        describe('a requested reopen waits, bounded, for background work (#97)', () => {
            const WAIT_MS = 120_000;
            const SETTLE_MS = 5000;
            const PENDING_WAKE_TTL_MS = 300_000;
            const DEFER_MESSAGE = 'Deferring a requested reopen until the old session\'s background work has finished and its result has had a chance to reach the model (bounded by reopenTaskWaitMs)';
            const CUT_OFF_MESSAGE = 'Reopening the session with background tasks still running: the wait for them (reopenTaskWaitMs) ran out, so the reopen handshake lists them as cut off';
            const UNDELIVERED_MESSAGE = 'Reopening the session although a result may not have reached the model yet: the wait (reopenTaskWaitMs) ran out while a background task\'s wake or a peer message was still pending adoption, or within REOPEN_WAKE_SETTLE_MS of a task finishing; the reopen handshake does not mention it';
            const TASK_PARAGRAPH = `${TASKS_INTRO}\n- index the archive\n${TASKS_ADVICE}`;

            /** Opens, runs one turn that starts background task `task-bg-1` ("index the archive"), and ends that turn, all at t=0. */
            async function openWithBackgroundTask(h: Harness): Promise<void> {
                await openWith(h, 'sess-1');
                startOneTaskInTurn(h);
                h.instances[0].emit(frames.resultSuccess());
                flushMicrotasks();
            }

            function emitTaskCompleted(h: Harness): void {
                h.instances[0].emit(frames.taskNotification('completed', { task_id: 'task-bg-1', tool_use_id: 'tool-bg-1' }));
            }

            function advance(h: Harness, ms: number): void {
                h.clock.advance(ms);
                flushMicrotasks();
            }

            function callsWithMessage(fn: ReturnType<typeof jest.fn>, message: string): unknown[][] {
                return fn.mock.calls.filter(call => call[1] === message);
            }

            it('holds the reopen while a background task runs, and reopens exactly at reopenTaskWaitMs naming it as cut off', async () => {
                const h = build();
                await openWithBackgroundTask(h);

                h.conductor.requestReopen('an identity change');
                flushMicrotasks();
                expect(h.instances).toHaveLength(1);
                expect(h.instances[0].closeCalls).toBe(0);
                expect(h.clock.pending()).toBe(1);
                expect(callsWithMessage(h.logger.info, DEFER_MESSAGE)).toEqual([
                    [{ reason: 'an identity change', tasks: ['index the archive'], waitAtMostMs: WAIT_MS }, DEFER_MESSAGE],
                ]);

                advance(h, WAIT_MS - 1000);
                // Progress from a task that is still running is not a finish: it neither opens a
                // settle window (which would log an undelivered result below) nor re-arms.
                h.instances[0].emit(frames.taskProgress({ task_id: 'task-bg-1', tool_use_id: 'tool-bg-1' }));
                flushMicrotasks();
                advance(h, 999);
                expect(h.instances).toHaveLength(1);
                advance(h, 1);

                expect(h.instances).toHaveLength(2);
                expect(h.instances[0].closeCalls).toBe(1);
                expect(handshakeTextOf(h.instances[1])).toBe([
                    `[BOOT] Session reopened at 1970-01-01T00:02:00.000Z ${REQUESTED_OPENING}`,
                    RESUMED_CONTINUITY,
                    TASK_PARAGRAPH,
                    HANDSHAKE_SUFFIX,
                ].join('\n\n'));
                expect(callsWithMessage(h.logger.warn, CUT_OFF_MESSAGE)).toEqual([
                    [{ reason: 'an identity change', tasks: ['index the archive'], waitedMs: WAIT_MS }, CUT_OFF_MESSAGE],
                ]);
                expect(callsWithMessage(h.logger.warn, UNDELIVERED_MESSAGE)).toEqual([]);
                expect(callsWithMessage(h.logger.info, DEFER_MESSAGE)).toHaveLength(1);

                h.instances[1].emit(frames.init('sess-1'));
                flushMicrotasks();
                expect(h.clock.pending()).toBe(0);
                expect(h.journal.byKind('task_lost').map(entry => entry.taskId)).toEqual(['task-bg-1']);
            });

            it('the reopen that cut a task off leaves no settle behind: a later request made during a turn reopens at that turn\'s end', async () => {
                const h = build();
                await openWithBackgroundTask(h);
                h.conductor.requestReopen('an identity change');
                advance(h, WAIT_MS);
                h.instances[1].emit(frames.init('sess-1'));
                flushMicrotasks();

                void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
                flushMicrotasks();
                h.conductor.requestReopen('a second change');
                h.instances[1].emit(frames.resultSuccess());
                flushMicrotasks();

                expect(h.instances).toHaveLength(3);
            });

            it('a task finishing during the wait: reopens exactly REOPEN_WAKE_SETTLE_MS after its task_notification, with no tasks paragraph and nothing lost', async () => {
                const h = build();
                await openWithBackgroundTask(h);
                h.conductor.requestReopen('an identity change');
                advance(h, 10_000);

                emitTaskCompleted(h);
                flushMicrotasks();
                expect(h.instances).toHaveLength(1);
                expect(h.clock.pending()).toBe(1);

                advance(h, SETTLE_MS - 1);
                expect(h.instances).toHaveLength(1);
                expect(h.clock.pending()).toBe(1);
                advance(h, 1);

                expect(h.instances).toHaveLength(2);
                expect(handshakeTextOf(h.instances[1])).toBe([
                    `[BOOT] Session reopened at 1970-01-01T00:00:15.000Z ${REQUESTED_OPENING}`,
                    RESUMED_CONTINUITY,
                    HANDSHAKE_SUFFIX,
                ].join('\n\n'));
                expect(callsWithMessage(h.logger.warn, CUT_OFF_MESSAGE)).toEqual([]);
                expect(callsWithMessage(h.logger.warn, UNDELIVERED_MESSAGE)).toEqual([]);
                expect(callsWithMessage(h.logger.info, DEFER_MESSAGE)).toHaveLength(1);

                h.instances[1].emit(frames.init('sess-1'));
                flushMicrotasks();
                expect(h.clock.pending()).toBe(0);
                expect(h.journal.byKind('task_lost')).toEqual([]);
                expect(h.journal.byKind('task_finished').filter(entry => entry.taskId === 'task-bg-1')).toEqual([
                    { type: 'task_finished', at: expect.any(Date), taskId: 'task-bg-1', description: 'index the archive', outcome: 'completed' },
                ]);
            });

            it('one of two background tasks dropped near the deadline: still held for the other, which is cut off, and the fresh finish is logged as settling', async () => {
                const h = build();
                await openWith(h, 'sess-1');
                startTasksInTurn(h);
                h.instances[0].emit(frames.resultSuccess());
                flushMicrotasks();
                h.conductor.requestReopen('an identity change');
                advance(h, WAIT_MS - 1000);

                // No task_notification: only the running-set diff can see task-bg-1 finish here.
                h.instances[0].emit(frames.backgroundTasksChanged([{ task_id: 'task-bg-2', task_type: 'local_agent', description: 'summarise the inbox' }]));
                flushMicrotasks();
                advance(h, 999);
                expect(h.instances).toHaveLength(1);
                expect(h.clock.pending()).toBe(1);
                advance(h, 1);

                expect(h.instances).toHaveLength(2);
                expect(handshakeTextOf(h.instances[1])).toBe([
                    `[BOOT] Session reopened at 1970-01-01T00:02:00.000Z ${REQUESTED_OPENING}`,
                    RESUMED_CONTINUITY,
                    `${TASKS_INTRO}\n- summarise the inbox\n${TASKS_ADVICE}`,
                    HANDSHAKE_SUFFIX,
                ].join('\n\n'));
                expect(callsWithMessage(h.logger.warn, CUT_OFF_MESSAGE)).toEqual([
                    [{ reason: 'an identity change', tasks: ['summarise the inbox'], waitedMs: WAIT_MS }, CUT_OFF_MESSAGE],
                ]);
                expect(callsWithMessage(h.logger.warn, UNDELIVERED_MESSAGE)).toEqual([
                    [{ reason: 'an identity change', waitedMs: WAIT_MS, pendingAdoptions: [], settling: true }, UNDELIVERED_MESSAGE],
                ]);
            });

            it('a pending wake holds the reopen past the settle window until its wake turn has run, then settles again from that turn\'s end', async () => {
                const h = build();
                await openWithBackgroundTask(h);
                h.conductor.requestReopen('an identity change');
                advance(h, 10_000);
                emitTaskCompleted(h);
                h.conductor.adoptWakeTurn({ taskId: 'task-bg-1', toolUseId: 'tool-bg-1', summary: 'archive indexed' });
                flushMicrotasks();

                advance(h, 60_000);
                expect(h.instances).toHaveLength(1);

                h.instances[0].emit(frames.assistantText('the archive is indexed', { parent_tool_use_id: null }));
                flushMicrotasks();
                expect(h.conductor.status().turn).toMatchObject({ kind: 'task' });
                h.instances[0].emit(frames.resultSuccess({ result: 'the archive is indexed' }));
                flushMicrotasks();
                expect(h.instances).toHaveLength(1);
                expect(h.journal.byKind('turn_completed').at(-1)).toMatchObject({ kind: 'task', responseText: 'the archive is indexed' });

                advance(h, SETTLE_MS - 1);
                expect(h.instances).toHaveLength(1);
                advance(h, 1);
                expect(h.instances).toHaveLength(2);
                expect(h.instances[0].closeCalls).toBe(1);
            });

            describe('the SDK works on a turn that has no assistant message yet', () => {
                const taskA = { task_id: 'task-a', run_id: 'run-a', tool_use_id: 'tool-a' };
                const taskB = { task_id: 'task-b', run_id: 'run-b', tool_use_id: 'tool-b' };

                /** Two tasks end together; the turn of the first runs under the notice of the second, and ends; the second one's turn begins. */
                async function secondTurnBegins(settled = jest.fn()): Promise<Harness> {
                    const h = build({ onWakeTurnSettled: settled });
                    await openWith(h, 'sess-1');
                    for(const ids of [taskA, taskB]) {
                        h.instances[0].emit(frames.taskStarted(ids));
                        h.instances[0].emit(frames.taskNotification('completed', ids));
                    }
                    flushMicrotasks();
                    h.conductor.adoptWakeTurn({ taskId: 'task-a', toolUseId: 'tool-a', summary: 'task a finished' });
                    h.conductor.adoptWakeTurn({ taskId: 'task-b', toolUseId: 'tool-b', summary: 'task b finished' });
                    h.instances[0].emit(frames.assistantText('about a'));
                    h.instances[0].emit(frames.resultSuccess({ result: 'about a', ...frames.taskOrigin('run-a') }));
                    h.instances[0].emit(frames.init('sess-1'));
                    flushMicrotasks();
                    h.conductor.requestReopen('an identity change');
                    return h;
                }

                it('holds the reopen until that turn has ended, and its reply arrives', async () => {
                    const settled = jest.fn();
                    const h = await secondTurnBegins(settled);
                    h.instances[0].emit(frames.thinkingTokens());
                    advance(h, SETTLE_MS + 1000);
                    expect(h.instances).toHaveLength(1);

                    h.instances[0].emit(frames.assistantText('about b'));
                    h.instances[0].emit(frames.resultSuccess({ result: 'about b', ...frames.taskOrigin('run-b') }));
                    flushMicrotasks();
                    expect(settled).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'task b finished' }), expect.objectContaining({ response: 'about b' }));
                    advance(h, SETTLE_MS);
                    expect(h.instances).toHaveLength(2);
                });

                it('holds it no longer than reopenTaskWaitMs, and the log says that a result may be lost', async () => {
                    const h = await secondTurnBegins();
                    advance(h, WAIT_MS - 1);
                    expect(h.instances).toHaveLength(1);
                    advance(h, 1);

                    expect(h.instances).toHaveLength(2);
                    expect(callsWithMessage(h.logger.warn, UNDELIVERED_MESSAGE)).toEqual([
                        [{ reason: 'an identity change', waitedMs: WAIT_MS, pendingAdoptions: [], settling: true }, UNDELIVERED_MESSAGE],
                    ]);
                });

                it('thinking alone holds it too', async () => {
                    const h = build();
                    await openWith(h, 'sess-1');
                    h.instances[0].emit(frames.thinkingTokens());
                    flushMicrotasks();
                    h.conductor.requestReopen('an identity change');
                    flushMicrotasks();

                    expect(h.instances).toHaveLength(1);
                });

                it('the acknowledgement of a quiet notice releases the hold at once', async () => {
                    const h = build();
                    await openWith(h, 'sess-1');
                    h.conductor.appendWithoutTurn(notificationEnvelope());
                    flushMicrotasks();
                    const [notice] = turnPrompts(h.instances[0]);
                    h.instances[0].emit({ ...frames.init('sess-1'), ...frames.echoOf(notice) });
                    flushMicrotasks();
                    h.conductor.requestReopen('an identity change');
                    flushMicrotasks();
                    expect(h.instances).toHaveLength(1);

                    h.instances[0].emitAck(notice);
                    flushMicrotasks();
                    expect(h.instances).toHaveLength(2);
                });
            });

            it('a pending wake stops holding at its PENDING_WAKE_TTL_MS staleness boundary, well before a longer reopenTaskWaitMs', async () => {
                const h = build({ config: sessionConfigSchema.parse({ reopenTaskWaitMs: 600_000 }) });
                await openWithBackgroundTask(h);
                h.conductor.requestReopen('an identity change');
                advance(h, 1000);
                emitTaskCompleted(h);
                h.conductor.adoptWakeTurn({ taskId: 'task-bg-1', toolUseId: 'tool-bg-1', summary: 'archive indexed' });
                flushMicrotasks();

                // Stale once more than PENDING_WAKE_TTL_MS has elapsed since it was set at t=1000.
                advance(h, PENDING_WAKE_TTL_MS);
                expect(h.instances).toHaveLength(1);
                expect(h.clock.pending()).toBe(1);
                advance(h, 1);

                expect(h.instances).toHaveLength(2);
                expect(callsWithMessage(h.logger.warn, UNDELIVERED_MESSAGE)).toEqual([]);
            });

            it('a task finishing mid-turn: the settle window restarts at that turn\'s end, where a deferred wake is delivered', async () => {
                const h = build();
                await openWith(h, 'sess-1');
                startOneTaskInTurn(h);
                h.conductor.requestReopen('an identity change');
                advance(h, 1000);
                // Mid-turn, the request is not evaluated, so nothing is armed; a frame that finishes
                // no background task does not arm anything either.
                h.instances[0].emit(frames.taskProgress({ task_id: 'task-bg-1', tool_use_id: 'tool-bg-1' }));
                flushMicrotasks();
                expect(h.clock.pending()).toBe(1); // only the turn's silence limit
                emitTaskCompleted(h);
                flushMicrotasks();
                advance(h, 19_000);
                expect(h.instances).toHaveLength(1);

                h.instances[0].emit(frames.resultSuccess());
                flushMicrotasks();
                expect(h.instances).toHaveLength(1);
                advance(h, SETTLE_MS - 1);
                expect(h.instances).toHaveLength(1);
                advance(h, 1);

                expect(h.instances).toHaveLength(2);
            });

            it('a foreground task stopped at the turn end neither holds nor settles the reopen', async () => {
                const h = build();
                await openWith(h, 'sess-1');
                void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
                flushMicrotasks();
                h.instances[0].emit(frames.taskStarted({ task_id: 'task-fg', tool_use_id: 'tool-fg', description: 'foreground helper', is_backgrounded: false }));
                flushMicrotasks();

                h.conductor.requestReopen('an identity change');
                h.instances[0].emit(frames.resultSuccess());
                flushMicrotasks();

                expect(h.instances).toHaveLength(2);
                expect(callsWithMessage(h.logger.info, DEFER_MESSAGE)).toEqual([]);
            });

            it('background_tasks_changed dropping the task starts the settle window, and a late task_notification for it restarts it', async () => {
                const h = build();
                await openWithBackgroundTask(h);
                h.conductor.requestReopen('an identity change');
                advance(h, 10_000);

                h.instances[0].emit(frames.backgroundTasksChanged([]));
                flushMicrotasks();
                advance(h, SETTLE_MS - 1);
                expect(h.instances).toHaveLength(1);

                // t=14,999: the notification for the already-dropped task restarts the window.
                emitTaskCompleted(h);
                flushMicrotasks();
                advance(h, 1);
                expect(h.instances).toHaveLength(1);
                advance(h, SETTLE_MS - 2);
                expect(h.instances).toHaveLength(1);
                advance(h, 1);

                expect(h.instances).toHaveLength(2);
                expect(handshakeTextOf(h.instances[1])).toBe([
                    `[BOOT] Session reopened at 1970-01-01T00:00:19.999Z ${REQUESTED_OPENING}`,
                    RESUMED_CONTINUITY,
                    HANDSHAKE_SUFFIX,
                ].join('\n\n'));
            });

            it('a late task_notification the ledger ignores (its finished record already evicted) still restarts the settle window', async () => {
                const h = build();
                await openWithBackgroundTask(h);
                h.conductor.requestReopen('an identity change');
                advance(h, 10_000);

                h.instances[0].emit(frames.backgroundTasksChanged([]));
                flushMicrotasks();
                advance(h, SETTLE_MS - 1);
                expect(h.instances).toHaveLength(1);

                // t=14,999: an id in neither `tasks` nor `finishedTasks` — as for a record evicted
                // past the finished-tasks cap — leaves the ledger unchanged by reference, so no
                // ledger subscriber sees this frame; the window must restart all the same.
                const ledgerBefore = h.ledgerStore.get();
                h.instances[0].emit(frames.taskNotification('completed', { task_id: 'task-evicted', tool_use_id: 'tool-evicted' }));
                flushMicrotasks();
                expect(h.ledgerStore.get()).toBe(ledgerBefore);
                advance(h, 1);
                expect(h.instances).toHaveLength(1);
                advance(h, SETTLE_MS - 2);
                expect(h.instances).toHaveLength(1);
                advance(h, 1);

                expect(h.instances).toHaveLength(2);
                expect(handshakeTextOf(h.instances[1])).toContain('[BOOT] Session reopened at 1970-01-01T00:00:19.999Z ');
            });

            it('a repeated task_notification with an unchanged status still restarts the settle window', async () => {
                const h = build();
                await openWithBackgroundTask(h);
                h.conductor.requestReopen('an identity change');
                advance(h, 10_000);
                emitTaskCompleted(h);
                flushMicrotasks();
                advance(h, 4000);

                emitTaskCompleted(h);
                flushMicrotasks();
                advance(h, SETTLE_MS - 1);
                expect(h.instances).toHaveLength(1);
                advance(h, 1);

                expect(h.instances).toHaveLength(2);
                expect(handshakeTextOf(h.instances[1])).toContain('[BOOT] Session reopened at 1970-01-01T00:00:19.000Z ');
            });

            it('a second request during the wait keeps the ORIGINAL deadline and applies the later reason', async () => {
                const h = build();
                await openWithBackgroundTask(h);
                h.conductor.requestReopen('an identity change');
                advance(h, 30_000);

                h.conductor.requestReopen('a second change');
                flushMicrotasks();
                expect(h.clock.pending()).toBe(1);
                advance(h, WAIT_MS - 30_000 - 1);
                expect(h.instances).toHaveLength(1);
                advance(h, 1);

                expect(h.instances).toHaveLength(2);
                expect(h.journal.byKind('session_reopen_requested').map(entry => entry.reason)).toEqual(['an identity change', 'a second change']);
                expect(handshakeTextOf(h.instances[1])).toContain('[BOOT] Session reopened at 1970-01-01T00:02:00.000Z because the host deliberately closed the previous session process to apply a second change.');
                expect(callsWithMessage(h.logger.warn, CUT_OFF_MESSAGE)).toEqual([
                    [{ reason: 'a second change', tasks: ['index the archive'], waitedMs: WAIT_MS }, CUT_OFF_MESSAGE],
                ]);
                expect(callsWithMessage(h.logger.info, DEFER_MESSAGE)).toEqual([
                    [{ reason: 'an identity change', tasks: ['index the archive'], waitAtMostMs: WAIT_MS }, DEFER_MESSAGE],
                    [{ reason: 'a second change', tasks: ['index the archive'], waitAtMostMs: WAIT_MS - 30_000 }, DEFER_MESSAGE],
                ]);
            });

            it('the cut-off warning\'s waitedMs counts from the first request, not from t=0', async () => {
                const h = build();
                await openWithBackgroundTask(h);
                advance(h, 50_000);
                h.conductor.requestReopen('an identity change');
                advance(h, WAIT_MS - 1);
                expect(h.instances).toHaveLength(1);
                advance(h, 1);

                expect(h.instances).toHaveLength(2);
                expect(callsWithMessage(h.logger.warn, CUT_OFF_MESSAGE)).toEqual([
                    [{ reason: 'an identity change', tasks: ['index the archive'], waitedMs: WAIT_MS }, CUT_OFF_MESSAGE],
                ]);
            });

            it('a request after a completed reopen starts a fresh deadline of its own', async () => {
                const h = build();
                await openWith(h, 'sess-1');
                h.clock.advance(50_000);
                h.conductor.requestReopen('an identity change');
                flushMicrotasks();
                h.instances[1].emit(frames.init('sess-1'));
                flushMicrotasks();

                void h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
                flushMicrotasks();
                h.instances[1].emit(frames.taskStarted({ task_id: 'task-bg-9', tool_use_id: 'tool-bg-9', description: 'crawl the feed', is_backgrounded: true }));
                h.instances[1].emit(frames.resultSuccess());
                flushMicrotasks();
                h.conductor.requestReopen('a second change');
                advance(h, WAIT_MS - 1);
                expect(h.instances).toHaveLength(2);
                advance(h, 1);

                expect(h.instances).toHaveLength(3);
            });

            it('crash during the wait: the crash reopen lists the task, drops the satisfied request and clears its recheck', async () => {
                const h = build();
                await openWithBackgroundTask(h);
                h.conductor.requestReopen('an identity change');
                advance(h, 10_000);

                h.instances[0].fail(new Error('worker crashed'));
                flushMicrotasks();
                expect(h.instances).toHaveLength(2);
                expect(handshakeTextOf(h.instances[1])).toBe([
                    `[BOOT] Session reopened at 1970-01-01T00:00:10.000Z ${CRASH_OPENING}`,
                    RESUMED_CONTINUITY,
                    TASK_PARAGRAPH,
                    HANDSHAKE_SUFFIX,
                ].join('\n\n'));
                h.instances[1].emit(frames.init('sess-1'));
                flushMicrotasks();

                expect(h.logger.debug).toHaveBeenCalledWith({ reason: 'an identity change' }, 'Dropping a requested reopen an intervening open already satisfied');
                expect(h.clock.pending()).toBe(0);
                advance(h, WAIT_MS);
                expect(h.instances).toHaveLength(2);
                expect(h.journal.byKind('session_opened').at(-1)).toMatchObject({ cause: 'crash_reopen' });
            });

            it('shutdown during the wait cancels it: no recheck timer is left and no reopen ever starts', async () => {
                const h = build();
                await openWithBackgroundTask(h);
                h.conductor.requestReopen('an identity change');
                flushMicrotasks();
                expect(h.clock.pending()).toBe(1);

                await h.conductor.shutdown({ turnWaitMs: 1000, deadlineMs: 2000 });

                expect(h.clock.pending()).toBe(0);
                advance(h, WAIT_MS);
                expect(h.instances).toHaveLength(1);
                expect(h.instances[0].closeCalls).toBe(1);
            });

            it('a background task finishing during shutdown\'s grace period arms no recheck', async () => {
                const h = build();
                await openWith(h, 'sess-1');
                startOneTaskInTurn(h);
                h.conductor.requestReopen('an identity change');
                const shutdownPromise = h.conductor.shutdown({ turnWaitMs: 60_000, deadlineMs: 120_000 });
                flushMicrotasks();
                const before = h.clock.pending();

                emitTaskCompleted(h);
                flushMicrotasks();

                expect(h.clock.pending()).toBe(before);
                h.instances[0].emit(frames.resultSuccess());
                await shutdownPromise;
                h.clock.runAll();
                flushMicrotasks();
                expect(h.instances).toHaveLength(1);
            });

            it('compaction: a deadline that passes during a /compact turn reopens once that turn ends', async () => {
                const h = build();
                await openWithBackgroundTask(h);
                h.conductor.requestReopen('an identity change');
                advance(h, WAIT_MS - 1000);

                h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 60 }));
                h.instances[0].emit(frames.assistantText('a spontaneous note', { parent_tool_use_id: null }));
                h.instances[0].emit(frames.resultSuccess());
                flushMicrotasks();
                expect(h.ledgerStore.get().turn).toMatchObject({ kind: 'compact' });

                advance(h, 2000);
                expect(h.instances).toHaveLength(1);

                h.instances[0].scriptContextUsage(frames.contextUsage({ percentage: 10 }));
                h.instances[0].emit(frames.compactBoundary());
                flushMicrotasks();
                expect(h.instances).toHaveLength(1);
                h.instances[0].emit(frames.resultSuccess());
                flushMicrotasks();

                expect(h.instances).toHaveLength(2);
                expect(handshakeTextOf(h.instances[1])).toBe([
                    `[BOOT] Session reopened at 1970-01-01T00:02:01.000Z ${REQUESTED_OPENING}`,
                    RESUMED_CONTINUITY,
                    TASK_PARAGRAPH,
                    HANDSHAKE_SUFFIX,
                ].join('\n\n'));
                // The task still runs, so no result of it is on its way.
                expect(callsWithMessage(h.logger.warn, UNDELIVERED_MESSAGE)).toEqual([]);
            });

            it('a settle window that would run past the deadline is clamped to it, and the possibly undelivered result is logged', async () => {
                const h = build();
                await openWithBackgroundTask(h);
                h.conductor.requestReopen('an identity change');
                advance(h, WAIT_MS - 1000);
                emitTaskCompleted(h);
                flushMicrotasks();

                advance(h, 999);
                expect(h.instances).toHaveLength(1);
                advance(h, 1);

                expect(h.instances).toHaveLength(2);
                expect(handshakeTextOf(h.instances[1])).toContain('[BOOT] Session reopened at 1970-01-01T00:02:00.000Z ');
                expect(callsWithMessage(h.logger.warn, CUT_OFF_MESSAGE)).toEqual([]);
                expect(callsWithMessage(h.logger.warn, UNDELIVERED_MESSAGE)).toEqual([
                    [{ reason: 'an identity change', waitedMs: WAIT_MS, pendingAdoptions: [], settling: true }, UNDELIVERED_MESSAGE],
                ]);
            });

            it('a task that finishes at the very end of the wait does not extend it', async () => {
                const h = build();
                await openWithBackgroundTask(h);
                // Due at the same time as the end of the wait, and set first.
                h.clock.setTimer(() => {
                    emitTaskCompleted(h);
                    flushMicrotasks();
                }, WAIT_MS);
                h.conductor.requestReopen('an identity change');

                advance(h, WAIT_MS);

                expect(h.instances).toHaveLength(2);
            });

            it('a task\'s turn whose first frames were read before the overdue timer of the wait keeps the session until it has ended', async () => {
                const timers = new FakeClock(0);
                let overdue = 0;
                const settled = jest.fn();
                const h = build({ clock: { now: () => timers.now() + overdue, setTimer: timers.setTimer, clearTimer: timers.clearTimer }, onWakeTurnSettled: settled });
                await openWithBackgroundTask(h);
                h.conductor.requestReopen('an identity change');
                timers.advance(WAIT_MS - 1);
                emitTaskCompleted(h);
                h.conductor.adoptWakeTurn({ taskId: 'task-bg-1', toolUseId: 'tool-bg-1', summary: 'archive indexed' });
                flushMicrotasks();

                overdue = 1;
                h.instances[0].emit(frames.init('sess-1'));
                h.instances[0].emit(frames.assistantText('indexed'));
                flushMicrotasks();
                timers.advance(1);
                expect(h.instances[0].closeCalls).toBe(0);
                h.instances[0].emit(frames.resultSuccess({ result: 'The archive is indexed.' }));
                flushMicrotasks();

                expect(settled).toHaveBeenCalledWith(expect.objectContaining({ text: 'archive indexed' }), expect.objectContaining({ response: 'The archive is indexed.' }));
                expect(h.instances).toHaveLength(2);
            });

            it('reopens at once when the process was paused past the end of the wait while it worked out the time that is left', async () => {
                const timers = new FakeClock(0);
                let late = 0;
                let pausesAfterNextRead = false;
                const now = (): number => {
                    const at = timers.now() + late;
                    if(pausesAfterNextRead) {
                        late = 2;
                    }
                    return at;
                };
                const h = build({ clock: { now, setTimer: timers.setTimer, clearTimer: timers.clearTimer } });
                await openWithBackgroundTask(h);
                h.conductor.requestReopen('an identity change');
                timers.advance(WAIT_MS - 1);
                // Its end makes the conductor work out the wait again, on a timer that is due now.
                emitTaskCompleted(h);
                flushMicrotasks();
                expect(h.instances).toHaveLength(1);

                pausesAfterNextRead = true;
                timers.advance(0);
                flushMicrotasks();

                expect(h.instances).toHaveLength(2);
                expect(callsWithMessage(h.logger.warn, UNDELIVERED_MESSAGE)).toHaveLength(1);
            });

            it('a pending wake that would run past the deadline is clamped to it, and logged as undelivered', async () => {
                const h = build();
                await openWithBackgroundTask(h);
                h.conductor.requestReopen('an identity change');
                advance(h, 10_000);
                emitTaskCompleted(h);
                h.conductor.adoptWakeTurn({ taskId: 'task-bg-1', toolUseId: 'tool-bg-1', summary: 'archive indexed' });
                flushMicrotasks();

                advance(h, WAIT_MS - 10_000 - 1);
                expect(h.instances).toHaveLength(1);
                advance(h, 1);

                expect(h.instances).toHaveLength(2);
                expect(callsWithMessage(h.logger.warn, UNDELIVERED_MESSAGE)).toEqual([
                    [{
                        reason: 'an identity change', waitedMs: WAIT_MS, pendingAdoptions: [{ kind: 'wake', taskId: 'task-bg-1', toolUseId: 'tool-bg-1', summary: 'archive indexed', setAt: 10_000 }], settling: false,
                    }, UNDELIVERED_MESSAGE],
                ]);
            });

            it('a pending peer message holds the reopen too, up to the deadline, and is logged as undelivered there', async () => {
                const h = build();
                await openWith(h, 'sess-1');
                const peer = peerEnvelope();
                h.conductor.adoptPeerTurn(peer);
                h.conductor.requestReopen('an identity change');
                flushMicrotasks();
                expect(callsWithMessage(h.logger.info, DEFER_MESSAGE)).toEqual([
                    [{ reason: 'an identity change', tasks: [], waitAtMostMs: WAIT_MS }, DEFER_MESSAGE],
                ]);

                advance(h, WAIT_MS - 1);
                expect(h.instances).toHaveLength(1);
                advance(h, 1);

                expect(h.instances).toHaveLength(2);
                expect(callsWithMessage(h.logger.warn, UNDELIVERED_MESSAGE)).toEqual([
                    [{
                        reason: 'an identity change', waitedMs: WAIT_MS, pendingAdoptions: [{ kind: 'peer', envelopeId: peer.id, setAt: 0 }], settling: false,
                    }, UNDELIVERED_MESSAGE],
                ]);
            });

            it('a reopen started at a turn end clears the recheck timer it no longer needs', async () => {
                const h = build();
                await openWith(h, 'sess-1');
                h.conductor.adoptPeerTurn(peerEnvelope());
                h.conductor.requestReopen('an identity change');
                flushMicrotasks();
                expect(h.clock.pending()).toBe(1);
                advance(h, 1000);

                h.instances[0].emit(frames.assistantText('peer reply', { parent_tool_use_id: null }));
                flushMicrotasks();
                expect(h.conductor.status().turn).toMatchObject({ kind: 'peer' });
                h.instances[0].emit(frames.resultSuccess());
                flushMicrotasks();

                expect(h.instances).toHaveLength(2);
                h.instances[1].emit(frames.init('sess-1'));
                flushMicrotasks();
                expect(h.clock.pending()).toBe(0);
            });

            it('no queued envelope starts on the old session during the wait; it plays on the replacement', async () => {
                const h = build();
                await openWithBackgroundTask(h);
                h.conductor.requestReopen('an identity change');
                flushMicrotasks();

                const queued = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
                flushMicrotasks();
                expect(turnPrompts(h.instances[0])).toHaveLength(1);

                advance(h, WAIT_MS);
                h.instances[1].emit(frames.init('sess-1'));
                flushMicrotasks();
                expect(turnPrompts(h.instances[1])).toHaveLength(1);
                h.instances[1].emit(frames.resultSuccess());
                await expect(queued).resolves.toEqual(expect.objectContaining({ status: 'completed' }));
            });
        });

        describe('the boot bundle on a reopen (#98)', () => {
            it('a requested reopen that resumes builds no bundle and pushes exactly the #62 reopen text', async () => {
                const buildBootBundle = jest.fn(() => 'BUNDLE');
                const h = build({ buildBootBundle });
                await openWith(h, 'sess-1');
                h.clock.advance(7000);

                h.conductor.requestReopen('an identity change');
                flushMicrotasks();

                expect(buildBootBundle).toHaveBeenCalledTimes(1);
                expect(handshakeTextOf(h.instances[1])).toBe([
                    `[BOOT] Session reopened at 1970-01-01T00:00:07.000Z ${REQUESTED_OPENING}`,
                    RESUMED_CONTINUITY,
                    HANDSHAKE_SUFFIX,
                ].join('\n\n'));
            });

            it('a crash reopen that resumes builds no bundle either', async () => {
                const buildBootBundle = jest.fn(() => 'BUNDLE');
                const h = build({ buildBootBundle });
                await openWith(h, 'sess-1');
                h.clock.advance(5000);

                h.instances[0].fail(new Error('worker crashed'));
                flushMicrotasks();

                expect(buildBootBundle).toHaveBeenCalledTimes(1);
                expect(handshakeTextOf(h.instances[1])).toBe([
                    `[BOOT] Session reopened at 1970-01-01T00:00:05.000Z ${CRASH_OPENING}`,
                    RESUMED_CONTINUITY,
                    HANDSHAKE_SUFFIX,
                ].join('\n\n'));
            });

            it('a requested reopen that falls back to fresh builds a fresh bundle for its cause only after the resume failed, and appends it as the last paragraph', async () => {
                const buildBootBundle = jest.fn((_request: BootBundleRequest) => 'FRESH BUNDLE');
                const h = build({ buildBootBundle });
                await openWith(h, 'sess-1');
                startTasksInTurn(h);
                h.instances[0].emit(frames.resultSuccess());
                flushMicrotasks();
                h.clock.advance(7000);

                h.conductor.requestReopen('an identity change');
                flushMicrotasks();
                h.clock.advance(DEFAULT_CONFIG.reopenTaskWaitMs);
                flushMicrotasks();
                expect(buildBootBundle).toHaveBeenCalledTimes(1);
                h.clock.advance(1000);
                h.instances[1].fail(new Error('resume rejected by CLI'));
                flushMicrotasks();

                expect(buildBootBundle.mock.calls).toEqual([
                    [{ kind: 'fresh', cause: 'boot', lostTasks: [], undelivered: [] }],
                    [{ kind: 'fresh', cause: 'requested_reopen', lostTasks: [], undelivered: [] }],
                ]);
                expect(handshakeTextOf(h.instances[2])).toBe([
                    `[BOOT] Session reopened at 1970-01-01T00:02:08.000Z ${REQUESTED_OPENING}`,
                    FALLBACK_CONTINUITY_RESEEDED,
                    `${TASKS_INTRO}\n- index the archive\n- summarise the inbox\n${TASKS_ADVICE}`,
                    HANDSHAKE_SUFFIX,
                    'FRESH BUNDLE',
                ].join('\n\n'));
            });

            it('a crash reopen that falls back to fresh builds its fresh bundle with cause crash_reopen', async () => {
                const buildBootBundle = jest.fn((_request: BootBundleRequest) => 'FRESH BUNDLE');
                const h = build({ buildBootBundle });
                await openWith(h, 'sess-1');
                h.clock.advance(5000);

                h.instances[0].fail(new Error('worker crashed'));
                flushMicrotasks();
                h.instances[1].fail(new Error('resume also failed'));
                flushMicrotasks();

                expect(buildBootBundle.mock.calls).toEqual([
                    [{ kind: 'fresh', cause: 'boot', lostTasks: [], undelivered: [] }],
                    [{ kind: 'fresh', cause: 'crash_reopen', lostTasks: [], undelivered: [] }],
                ]);
                expect(handshakeTextOf(h.instances[2])).toBe([
                    `[BOOT] Session reopened at 1970-01-01T00:00:05.000Z ${CRASH_OPENING}`,
                    FALLBACK_CONTINUITY_RESEEDED,
                    HANDSHAKE_SUFFIX,
                    'FRESH BUNDLE',
                ].join('\n\n'));
            });

            it('an empty fallback bundle claims no re-seed and appends nothing', async () => {
                const h = build({ buildBootBundle: jest.fn(() => '') });
                await openWith(h, 'sess-1');
                h.clock.advance(5000);

                h.instances[0].fail(new Error('worker crashed'));
                flushMicrotasks();
                h.instances[1].fail(new Error('resume also failed'));
                flushMicrotasks();

                expect(handshakeTextOf(h.instances[2])).toBe([
                    `[BOOT] Session reopened at 1970-01-01T00:00:05.000Z ${CRASH_OPENING}`,
                    FALLBACK_CONTINUITY,
                    HANDSHAKE_SUFFIX,
                ].join('\n\n'));
            });

            it('a fallback bundle whose build rejects claims no re-seed either', async () => {
                const buildBootBundle = jest.fn()
                    .mockImplementationOnce(() => 'BOOT BUNDLE')
                    .mockImplementationOnce(() => Promise.reject(new Error('task list unavailable')));
                const h = build({ buildBootBundle });
                await openWith(h, 'sess-1');
                h.clock.advance(5000);

                h.instances[0].fail(new Error('worker crashed'));
                flushMicrotasks();
                h.instances[1].fail(new Error('resume also failed'));
                flushMicrotasks();

                expect(handshakeTextOf(h.instances[2])).toBe([
                    `[BOOT] Session reopened at 1970-01-01T00:00:05.000Z ${CRASH_OPENING}`,
                    FALLBACK_CONTINUITY,
                    HANDSHAKE_SUFFIX,
                ].join('\n\n'));
            });
        });

        describe('a crash during an SDK-started (adopted) turn (#99)', () => {
            const CUT_OFF_ERROR = 'The session process ended during this SDK-started turn; it is not re-sent to the replacement session';
            const CUT_OFF_WARNING = 'A session crash cut off an SDK-started turn; settling it as failed and naming it in the reopen handshake instead of re-sending it';
            const WAKE_CUT_OFF_RESUMED = 'Your turn answering a background-task notification was cut off when the previous session process ended. It will not be sent to you again: that input is already in the transcript above. If it still needs a response, pick it up at your next turn.';
            const PEER_CUT_OFF_RESUMED = 'Your turn answering a message from peer session Izzy-main was cut off when the previous session process ended. It will not be sent to you again: that input is already in the transcript above. If it still needs a response, pick it up at your next turn.';
            const GIVE_UP_LOG = 'Conductor could not reopen the session after it closed unexpectedly; giving up';

            /** Adopts a wake with `summary` and opens its turn on instance 0 with one assistant frame; returns the synthesized envelope id. */
            function runAdoptedWake(h: Harness, summary: string): string {
                h.conductor.adoptWakeTurn({ taskId: 'task-1', toolUseId: 'tool-1', summary });
                h.instances[0].emit(frames.assistantText('reporting on the background work'));
                flushMicrotasks();
                expect(h.conductor.status().turn).toMatchObject({ kind: 'task' });
                return h.journal.byKind('envelope_submitted').at(-1)?.envelopeId ?? '';
            }

            it('an adopted wake cut off by a crash settles failed once, is named in the resumed handshake and is never re-sent', async () => {
                const onWakeTurnSettled = jest.fn();
                const h = build({ onWakeTurnSettled });
                await openWith(h, 'sess-1');
                const wakeId = runAdoptedWake(h, 'the archive is indexed');
                h.clock.advance(5000);

                h.instances[0].fail(new Error('worker crashed'));
                flushMicrotasks();

                expect(handshakeTextOf(h.instances[1])).toBe([
                    `[BOOT] Session reopened at 1970-01-01T00:00:05.000Z ${CRASH_OPENING}`,
                    RESUMED_CONTINUITY,
                    WAKE_CUT_OFF_RESUMED,
                    HANDSHAKE_SUFFIX,
                ].join('\n\n'));
                expect(h.journal.byKind('turn_failed')).toEqual([
                    { type: 'turn_failed', at: expect.any(Date), envelopeId: wakeId, kind: 'task', error: CUT_OFF_ERROR },
                ]);
                expect(onWakeTurnSettled).toHaveBeenCalledTimes(1);
                const [settledEnvelope, settledResult] = onWakeTurnSettled.mock.calls[0] as [QueryEnvelope, Record<string, unknown>];
                expect(settledEnvelope).toMatchObject({ id: wakeId, kind: 'task', text: 'the archive is indexed' });
                expect(settledResult).toEqual({
                    status: 'failed', envelopeId: wakeId, response: null, sessionId: 'sess-1', contextUsagePercent: 0, error: expect.any(Error),
                });
                expect(settledResult.error).toMatchObject({ message: CUT_OFF_ERROR });
                expect(h.logger.warn).toHaveBeenCalledWith({ envelopeId: wakeId, kind: 'task' }, CUT_OFF_WARNING);

                h.instances[1].emit(frames.init('sess-1'));
                flushMicrotasks();
                expect(turnPrompts(h.instances[1])).toEqual([]);
                expect(h.ledgerStore.get().turn).toBeNull();

                const next = discordEnvelope({ text: 'are you still there?' });
                const nextResult = h.conductor.submit(next, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
                flushMicrotasks();
                expect(turnPrompts(h.instances[1]).map(prompt => prompt.message.content)).toEqual([[{ type: 'text', text: 'are you still there?' }]]);
                h.instances[1].emit(frames.resultSuccess({ result: 'yes' }));
                expect(await nextResult).toMatchObject({ status: 'completed', envelopeId: next.id, response: 'yes' });
            });

            it('an adopted peer turn cut off by a crash settles failed, names the peer in the resumed handshake and is never re-sent', async () => {
                const h = build();
                await openWith(h, 'sess-1');
                const envelope = peerEnvelope();
                h.conductor.adoptPeerTurn(envelope);
                h.instances[0].emit(frames.assistantText('answering the peer'));
                flushMicrotasks();
                expect(h.conductor.status().turn).toMatchObject({ kind: 'peer' });
                h.clock.advance(5000);

                h.instances[0].fail(new Error('worker crashed'));
                flushMicrotasks();

                expect(handshakeTextOf(h.instances[1])).toBe([
                    `[BOOT] Session reopened at 1970-01-01T00:00:05.000Z ${CRASH_OPENING}`,
                    RESUMED_CONTINUITY,
                    PEER_CUT_OFF_RESUMED,
                    HANDSHAKE_SUFFIX,
                ].join('\n\n'));
                expect(h.journal.byKind('turn_failed')).toEqual([
                    { type: 'turn_failed', at: expect.any(Date), envelopeId: envelope.id, kind: 'peer', error: CUT_OFF_ERROR },
                ]);
                expect(h.logger.warn).toHaveBeenCalledWith({ envelopeId: envelope.id, kind: 'peer' }, CUT_OFF_WARNING);

                h.instances[1].emit(frames.init('sess-1'));
                flushMicrotasks();
                expect(turnPrompts(h.instances[1])).toEqual([]);
                expect(h.ledgerStore.get().turn).toBeNull();
            });

            it('an adopted peer turn with no fromName is named in the handshake by its uds reply address', async () => {
                const h = build();
                await openWith(h, 'sess-1');
                h.conductor.adoptPeerTurn(peerEnvelope({ peer: { from: 'uds:/tmp/cc-socks/94548.sock' } }));
                h.instances[0].emit(frames.assistantText('answering the peer'));
                flushMicrotasks();

                h.instances[0].fail(new Error('worker crashed'));
                flushMicrotasks();

                expect(handshakeTextOf(h.instances[1])).toContain('\n\nYour turn answering a message from peer session uds:/tmp/cc-socks/94548.sock was cut off when the previous session process ended. It will not be sent to you again');
            });

            it('an adopted peer turn whose fromName is the empty string is named in the handshake by that empty name, not its reply address', async () => {
                // buildPeerEnvelope never produces an empty name, but adoptPeerTurn accepts any
                // structurally valid envelope: the handshake prints the name as given (a possible
                // defect of the original, which does not fall back to the address here).
                const h = build();
                await openWith(h, 'sess-1');
                h.conductor.adoptPeerTurn(peerEnvelope({ peer: { from: 'uds:/tmp/cc-socks/94548.sock', fromName: '' } }));
                h.instances[0].emit(frames.assistantText('answering the peer'));
                flushMicrotasks();

                h.instances[0].fail(new Error('worker crashed'));
                flushMicrotasks();

                const handshake = handshakeTextOf(h.instances[1]);
                expect(handshake).toContain('\n\nYour turn answering a message from peer session  was cut off when the previous session process ended.');
                expect(handshake).not.toContain('uds:/tmp/cc-socks/94548.sock');
            });

            it('an adopted wake cut off by a crash whose resume fails: the fresh fallback handshake quotes it, and it settled once before either reopen attempt', async () => {
                const onWakeTurnSettled = jest.fn();
                const h = build({ onWakeTurnSettled });
                await openWith(h, 'sess-1');
                const wakeId = runAdoptedWake(h, 'the archive is indexed\n\n3 files skipped');
                h.clock.advance(5000);

                h.instances[0].fail(new Error('worker crashed'));
                flushMicrotasks();
                // Settled already, while the resume attempt is still waiting for its init frame.
                expect(onWakeTurnSettled).toHaveBeenCalledTimes(1);
                expect(h.instances).toHaveLength(2);
                expect(h.journal.byKind('session_opened')).toHaveLength(1);
                h.instances[1].fail(new Error('resume also failed'));
                flushMicrotasks();

                expect(handshakeTextOf(h.instances[2])).toBe([
                    `[BOOT] Session reopened at 1970-01-01T00:00:05.000Z ${CRASH_OPENING}`,
                    FALLBACK_CONTINUITY,
                    'Your turn answering a background-task notification was cut off when the previous session process ended, and this new transcript does not contain it. It will not be sent to you again as a new message; here is what it said:\n> the archive is indexed\n> \n> 3 files skipped\nIf it still needs a response, pick it up at your next turn.',
                    HANDSHAKE_SUFFIX,
                ].join('\n\n'));
                h.instances[2].emit(frames.init('sess-2'));
                flushMicrotasks();
                expect(turnPrompts(h.instances[2])).toEqual([]);
                expect(onWakeTurnSettled).toHaveBeenCalledTimes(1);
                expect(h.journal.byKind('turn_failed').map(entry => entry.envelopeId)).toEqual([wakeId]);
                expect(h.ledgerStore.get().turn).toBeNull();
            });

            it('the fresh fallback handshake quotes a wake summary line by line, keeping a trailing blank line', async () => {
                const h = build();
                await openWith(h, 'sess-1');
                runAdoptedWake(h, 'the archive is indexed\n');

                h.instances[0].fail(new Error('worker crashed'));
                flushMicrotasks();
                h.instances[1].fail(new Error('resume also failed'));
                flushMicrotasks();

                expect(handshakeTextOf(h.instances[2])).toContain('here is what it said:\n> the archive is indexed\n> \nIf it still needs a response');
            });

            it('an adopted wake cut off by a crash whose resume and fresh fallback both fail settles failed exactly once, and the give-up is still logged', async () => {
                const onWakeTurnSettled = jest.fn();
                const h = build({ onWakeTurnSettled });
                await openWith(h, 'sess-1');
                const wakeId = runAdoptedWake(h, 'in flight when it crashed');

                h.instances[0].fail(new Error('worker crashed'));
                flushMicrotasks();
                h.instances[1].fail(new Error('resume also failed'));
                flushMicrotasks();
                h.instances[2].fail(new Error('fresh open also failed'));
                flushMicrotasks();

                expect(onWakeTurnSettled).toHaveBeenCalledTimes(1);
                expect(onWakeTurnSettled.mock.calls[0]?.[1]).toMatchObject({ status: 'failed', envelopeId: wakeId, response: null });
                expect(h.journal.byKind('turn_failed').map(entry => entry.envelopeId)).toEqual([wakeId]);
                expect(h.logger.error).toHaveBeenCalledWith({ error: expect.any(Error) }, GIVE_UP_LOG);
                expect(h.logger.error).not.toHaveBeenCalledWith(expect.anything(), 'An adopted wake turn was rejected before it could settle');
            });

            it('a crash during a directly-submitted task-kind query turn still re-sends it: the discriminant is who pushed the turn, not its mode or kind', async () => {
                const h = build();
                await openWith(h, 'sess-1');
                const direct: QueryEnvelope = {
                    id: 'direct-task-1', mode: 'query', kind: 'task', text: 'direct task text', createdAt: new Date(0),
                };
                const resultPromise = h.conductor.submit(direct, { priority: 'normal' });
                flushMicrotasks();
                h.clock.advance(5000);

                h.instances[0].fail(new Error('worker crashed'));
                flushMicrotasks();

                expect(handshakeTextOf(h.instances[1])).toBe([
                    `[BOOT] Session reopened at 1970-01-01T00:00:05.000Z ${CRASH_OPENING}`,
                    RESUMED_CONTINUITY,
                    HANDSHAKE_SUFFIX,
                ].join('\n\n'));
                h.instances[1].emit(frames.init('sess-1'));
                flushMicrotasks();
                expect(turnPrompts(h.instances[1]).map(prompt => prompt.message.content)).toEqual([[{ type: 'text', text: 'direct task text' }]]);
                expect(h.journal.byKind('turn_failed')).toEqual([]);
                expect(h.ledgerStore.get().turn).toMatchObject({ id: 'direct-task-1', kind: 'task' });

                h.instances[1].emit(frames.resultSuccess({ result: 'done' }));
                expect(await resultPromise).toMatchObject({ status: 'completed', envelopeId: 'direct-task-1', response: 'done' });
            });

            it('a crash during a bare spontaneous notification turn settles nothing, names nothing and leaves no ledger turn behind', async () => {
                const h = build();
                await openWith(h, 'sess-1');
                h.instances[0].emit(frames.assistantText('an unprompted musing'));
                flushMicrotasks();
                expect(h.ledgerStore.get().turn).toMatchObject({ kind: 'notification' });
                h.clock.advance(5000);

                h.instances[0].fail(new Error('worker crashed'));
                flushMicrotasks();

                expect(handshakeTextOf(h.instances[1])).toBe([
                    `[BOOT] Session reopened at 1970-01-01T00:00:05.000Z ${CRASH_OPENING}`,
                    RESUMED_CONTINUITY,
                    HANDSHAKE_SUFFIX,
                ].join('\n\n'));
                expect(h.journal.byKind('turn_failed')).toEqual([]);
                expect(h.logger.warn).not.toHaveBeenCalledWith(expect.anything(), CUT_OFF_WARNING);
                h.instances[1].emit(frames.init('sess-1'));
                flushMicrotasks();
                expect(turnPrompts(h.instances[1])).toEqual([]);
                expect(h.ledgerStore.get().turn).toBeNull();
            });

            it('the cut-off paragraph sits between the continuity paragraph and the background-tasks paragraph', async () => {
                const h = build();
                await openWith(h, 'sess-1');
                startOneTaskInTurn(h);
                h.instances[0].emit(frames.resultSuccess());
                flushMicrotasks();
                runAdoptedWake(h, 'the inbox is summarised');
                h.clock.advance(5000);

                h.instances[0].fail(new Error('worker crashed'));
                flushMicrotasks();

                expect(handshakeTextOf(h.instances[1])).toBe([
                    `[BOOT] Session reopened at 1970-01-01T00:00:05.000Z ${CRASH_OPENING}`,
                    RESUMED_CONTINUITY,
                    WAKE_CUT_OFF_RESUMED,
                    `${TASKS_INTRO}\n- index the archive\n${TASKS_ADVICE}`,
                    HANDSHAKE_SUFFIX,
                ].join('\n\n'));
            });

            it('an onWakeTurnSettled that throws synchronously while a crash settles the wake is logged, and the replacement session still opens and runs queued work', async () => {
                const thrown = new Error('delivery failed');
                const onWakeTurnSettled = jest.fn(() => {
                    throw thrown;
                });
                const h = build({ onWakeTurnSettled });
                await openWith(h, 'sess-1');
                runAdoptedWake(h, 'the archive is indexed');

                h.instances[0].fail(new Error('worker crashed'));
                flushMicrotasks();

                expect(h.journal.byKind('turn_failed')).toHaveLength(1);
                expect(h.logger.error).toHaveBeenCalledWith({ error: thrown }, 'onWakeTurnSettled failed for an adopted wake turn');
                expect(h.instances).toHaveLength(2);
                h.instances[1].emit(frames.init('sess-1'));
                flushMicrotasks();
                expect(h.conductor.status().lifecycle).toBe('open');

                const next = discordEnvelope({ text: 'after the crash' });
                const nextResult = h.conductor.submit(next, { priority: 'urgent', requestingChannelId: createChannelId('chan-1') });
                flushMicrotasks();
                expect(turnPrompts(h.instances[1]).map(prompt => prompt.message.content)).toEqual([[{ type: 'text', text: 'after the crash' }]]);
                h.instances[1].emit(frames.resultSuccess({ result: 'ok' }));
                expect(await nextResult).toMatchObject({ status: 'completed', envelopeId: next.id });
            });
        });
    });

    describe('shutdown during a boot bundle build (#98)', () => {
        const SHUTDOWN_OPTIONS = { turnWaitMs: 0, deadlineMs: 1000 };

        it('shutdown while the initial fresh bundle is building: no query is spawned and open() rejects', async () => {
            const bundle = deferred<string>();
            const h = build({ buildBootBundle: jest.fn(() => bundle.promise) });

            const openPromise = h.conductor.open();
            const openOutcome = openPromise.catch((error: unknown) => error);
            flushMicrotasks();
            await h.conductor.shutdown(SHUTDOWN_OPTIONS);
            bundle.resolve('late bundle');
            flushMicrotasks();

            expect(h.instances).toHaveLength(0);
            expect(await openOutcome).toEqual(new SessionError('Conductor is shutting down; the session was not opened'));
        });

        it('shutdown while the restart_resume bundle is building: no query is spawned, and no fresh fallback is attempted', async () => {
            const bundle = deferred<string>();
            const h = build({ buildBootBundle: jest.fn(() => bundle.promise) });
            h.resumeStore.save('conversation', 'sess-old');

            const openOutcome = h.conductor.open().catch((error: unknown) => error);
            flushMicrotasks();
            await h.conductor.shutdown(SHUTDOWN_OPTIONS);
            bundle.resolve('late bundle');
            flushMicrotasks();

            expect(h.instances).toHaveLength(0);
            expect(h.buildBootBundle).toHaveBeenCalledTimes(1);
            expect(await openOutcome).toEqual(new SessionError('Conductor is shutting down; the session was not opened'));
            expect(h.logger.warn).not.toHaveBeenCalled();
        });

        it('shutdown while the boot fallback bundle is building: no fallback query is spawned', async () => {
            const fallbackBundle = deferred<string>();
            const h = build({
                buildBootBundle: jest.fn()
                    .mockImplementationOnce(() => 'resume bundle')
                    .mockImplementationOnce(() => fallbackBundle.promise),
            });
            h.resumeStore.save('conversation', 'sess-old');

            const openOutcome = h.conductor.open().catch((error: unknown) => error);
            flushMicrotasks();
            h.instances[0].fail(new Error('resume rejected by CLI'));
            flushMicrotasks();
            expect(h.buildBootBundle).toHaveBeenCalledTimes(2);
            await h.conductor.shutdown(SHUTDOWN_OPTIONS);
            fallbackBundle.resolve('late bundle');
            flushMicrotasks();

            expect(h.instances).toHaveLength(1);
            expect(await openOutcome).toEqual(new SessionError('Conductor is shutting down; the session was not opened'));
        });

        it('shutdown ends a boot child that is still starting, ignores its late start, and open() rejects', async () => {
            const h = build({ buildBootBundle: jest.fn(() => 'bundle') });

            const openOutcome = h.conductor.open().catch((error: unknown) => error);
            flushMicrotasks();
            expect(h.instances).toHaveLength(1);
            await h.conductor.shutdown(SHUTDOWN_OPTIONS);
            expect(h.instances[0].closeCalls).toBe(1);

            h.instances[0].emit(frames.init('sess-late'));
            flushMicrotasks();

            expect(h.instances[0].closeCalls).toBe(1);
            expect(h.conductor.status()).toMatchObject({ lifecycle: 'closed' });
            expect(h.journal.byKind('session_opened')).toEqual([]);
            expect(await openOutcome).toEqual(new SessionError('Conductor is shutting down; the session was not opened'));
        });

        it('shutdown ends a resume that is still starting without falling back to a fresh open', async () => {
            const h = build({ buildBootBundle: jest.fn(() => 'bundle') });
            h.resumeStore.save('conversation', 'sess-old');

            const openOutcome = h.conductor.open().catch((error: unknown) => error);
            flushMicrotasks();
            await h.conductor.shutdown(SHUTDOWN_OPTIONS);
            flushMicrotasks();

            expect(h.instances).toHaveLength(1);
            expect(h.logger.warn).not.toHaveBeenCalled();
            expect(h.instances[0].closeCalls).toBe(1);
            expect(await openOutcome).toEqual(new SessionError('Conductor is shutting down; the session was not opened'));
        });

        it.each([
            ['crash', (h: Harness): void => { h.instances[0].fail(new Error('worker crashed')); }],
            ['requested', (h: Harness): void => { h.conductor.requestReopen('an identity change'); }],
        ])('shutdown while the fallback bundle of a %s reopen is building waits for the build and spawns no replacement query', async (_name, takeAway) => {
            const fallbackBundle = deferred<string>();
            const h = build({
                buildBootBundle: jest.fn()
                    .mockImplementationOnce(() => 'boot bundle')
                    .mockImplementationOnce(() => fallbackBundle.promise),
            });
            await openWith(h, 'sess-1');
            takeAway(h);
            flushMicrotasks();
            h.instances[1].fail(new Error('resume also failed'));
            flushMicrotasks();
            expect(h.buildBootBundle).toHaveBeenCalledTimes(2);

            const shutdownPromise = h.conductor.shutdown(SHUTDOWN_OPTIONS);
            await flushShutdown();
            expect(h.conductor.status().lifecycle).toBe('closing');
            fallbackBundle.resolve('late bundle');
            await shutdownPromise;
            flushMicrotasks();

            expect(h.instances).toHaveLength(2);
            expect(h.logger.error).not.toHaveBeenCalledWith(expect.anything(), 'Conductor could not reopen the session after it closed unexpectedly; giving up');
        });

        it('shutdown while a reopen\'s fallback bundle is building rejects the turn the crash interrupted, clearing its abort listener', async () => {
            const fallbackBundle = deferred<string>();
            const h = build({
                buildBootBundle: jest.fn()
                    .mockImplementationOnce(() => 'boot bundle')
                    .mockImplementationOnce(() => fallbackBundle.promise),
            });
            await openWith(h, 'sess-1');
            const controller = new AbortController();
            const removeSpy = jest.spyOn(controller.signal, 'removeEventListener');
            const inFlight = h.conductor.submit(discordEnvelope(), { priority: 'urgent', requestingChannelId: createChannelId('chan-1'), signal: controller.signal });
            const inFlightOutcome = inFlight.catch((error: unknown) => error);
            flushMicrotasks();
            h.instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            h.instances[1].fail(new Error('resume also failed'));
            flushMicrotasks();

            const shutdownPromise = h.conductor.shutdown(SHUTDOWN_OPTIONS);
            // Before the build has ended: the deadline can come first.
            expect(await inFlightOutcome).toEqual(new SessionError('Conductor is shutting down'));
            fallbackBundle.resolve('late bundle');
            await shutdownPromise;
            flushMicrotasks();

            expect(h.instances).toHaveLength(2);
            expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
        });
    });
});
