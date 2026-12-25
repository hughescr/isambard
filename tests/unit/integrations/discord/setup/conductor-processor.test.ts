/**
 * Behavioural tests for {@link createConductorProcessor} (P9): bridges the long-lived
 * conversation conductor onto Discord's `MessageProcessor` contract. Uses a hand-rolled fake
 * {@link Conductor} (this module's own contract, not P7's) driving the REAL
 * {@link MessageCoordinator} under fake timers, so the coordinator's own debounce/interrupt/
 * requeue behaviour is exercised exactly as production wires it.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import type { Message } from 'discord.js';
import { DateTime } from 'luxon';
import { FakeClock } from '../../../../helpers/fake-clock';
import { makeHealthEntry, makeHealthRegistry } from '../../../../helpers/fake-health-registry';
import { FakeJournal } from '../../../../helpers/fake-journal';
import { fakeQueryFn } from '../../../../helpers/fake-query';
import { FakeResumeStore } from '../../../../helpers/fake-resume-store';
import * as frames from '../../../../helpers/sdk-frames';
import * as agentModule from '@/agent';
import {
    type AgendaEntry, type CalendarDelta, type CalendarService, type Conductor, type ConductorStatus, type ContextBuilder, type ContextPolicy, type DiscordEnvelopeInput, type EventsDelta, type StateTopSetDelta, type StateTopSetRead, type SubmitOptions, type TurnResult, StreamTracker, createContextBuilder, createContextPolicy, formatTimeHeader
} from '@/agent';
import type { Envelope } from '@/agent/session/types';
import { DEFAULT_RETRY_CONFIG } from '@/config/retry-config';
import { sessionConfigSchema } from '@/config/schemas';
import { createLocalDate, createLocalDateTime, formatCalendarContext, type CalendarEvent } from '@/integrations/caldav';
import { MessageCoordinator } from '@/integrations/discord/message-coordinator';
import { createConductorProcessor, type DiscordEnvelopeDeps } from '@/integrations/discord/setup/conductor-processor';
import type { ResolvedDiscordNames } from '@/integrations/discord/setup/discord-envelope-provider';
import { createChannelId, createGuildId, createUserId, type DiscordMessageContext } from '@/integrations/discord/types';
import { serviceNameSchema, type ServiceHealthEntry, type ServiceName } from '@/services/types';
import type { MemoryToolBackend } from '@/storage';
import { formatEnvelopeStamp } from '@/utils';

/** A hand-rolled fake `Conductor`: `submit` never resolves on its own — tests settle it explicitly
 * via `settleOldest`/`settleByEnvelopeId`, or let the caller's own `signal` abort it (mirroring
 * the real conductor's withdraw contract). `subscribeTurn` lets tests push frames by turn id. */
class FakeConductor implements Conductor {
    readonly submitCalls:     { envelope: Envelope, options: SubmitOptions }[] = [];
    private readonly pending: { envelope: Envelope, resolve: (result: TurnResult) => void }[] = [];
    private readonly subscribers = new Set<(turnId: string, frame: unknown) => void>();

    submit = (envelope: Envelope, options: SubmitOptions): Promise<TurnResult> => {
        this.submitCalls.push({ envelope, options });
        return new Promise<TurnResult>((resolve) => {
            const { signal } = options;
            if(signal) {
                if(signal.aborted) {
                    resolve(this.withdrawnResult(envelope));
                    return;
                }
                signal.addEventListener('abort', () => {
                    resolve(this.withdrawnResult(envelope));
                }, { once: true });
            }
            this.pending.push({ envelope, resolve });
        });
    };

    private withdrawnResult(envelope: Envelope): TurnResult {
        return {
            status: 'withdrawn', envelopeId: envelope.id, response: null, sessionId: undefined, contextUsagePercent: 3, cancellationSource: 'caller_signal',
        };
    }

    /** Resolves the oldest still-pending `submit()` call with `overrides` merged onto a plain completed result. */
    settleOldest(overrides: { response?: string, contextUsagePercent?: number } = {}): Envelope {
        return this.settleOldestWith(envelopeId => ({
            status: 'completed', envelopeId, response: 'ok', sessionId: 'sess-1', contextUsagePercent: 42, ...overrides,
        }));
    }

    /** Completes the newest still-pending `submit()` call before the older ones. */
    settleNewest(): Envelope {
        this.pending.unshift(...this.pending.splice(-1));
        return this.settleOldest();
    }

    /** Resolves the oldest still-pending `submit()` call with the result `build` makes for its envelope id. */
    settleOldestWith(build: (envelopeId: string) => TurnResult): Envelope {
        const next = this.pending.shift();
        if(!next) {
            throw new Error('FakeConductor.settleOldest: no pending submit() call');
        }
        next.resolve(build(next.envelope.id));
        return next.envelope;
    }

    emitFrame(turnId: string, frame: unknown): void {
        for(const handler of this.subscribers) {
            handler(turnId, frame);
        }
    }

    subscribeTurn = (handler: (turnId: string, frame: never) => void): (() => void) => {
        this.subscribers.add(handler as (turnId: string, frame: unknown) => void);
        return () => {
            this.subscribers.delete(handler as (turnId: string, frame: unknown) => void);
        };
    };

    open = (): Promise<{ sessionId: string, resumed: boolean }> => Promise.resolve({ sessionId: 'sess-1', resumed: false });
    appendWithoutTurn = (): boolean => { throw new Error('FakeConductor.appendWithoutTurn is unused by conductor-processor.ts'); };
    requestReopen = (): void => { throw new Error('FakeConductor.requestReopen is unused by conductor-processor.ts'); };
    adoptWakeTurn = (): void => { throw new Error('FakeConductor.adoptWakeTurn is unused by conductor-processor.ts'); };

    adoptPeerTurn = (): void => { throw new Error('FakeConductor.adoptPeerTurn is unused by conductor-processor.ts'); };
    deliver = (): Promise<never> => Promise.reject(new Error('FakeConductor.deliver is unused by conductor-processor.ts'));
    interruptCurrent = (): Promise<void> => Promise.resolve();
    status = (): ConductorStatus => ({
        role: 'conversation', sessionId: 'sess-1', lifecycle: 'open', queueLength: this.pending.length, turn: null,
    });

    shutdown = (): Promise<void> => Promise.resolve();

    private thresholdPercent = 60;
    getCompactionThresholdPercent = (): number => this.thresholdPercent;
    setCompactionThresholdPercent = (percent: number): void => { this.thresholdPercent = percent; };
    compactionStarted = (): void => { throw new Error('FakeConductor.compactionStarted is unused by conductor-processor.ts'); };
    compactionCompleted = (): void => { throw new Error('FakeConductor.compactionCompleted is unused by conductor-processor.ts'); };
}

/** When {@link makeContextPolicy}'s `eventsDelta` read the events. */
const EVENTS_READ_AT_MS = 777;

/** What `eventsDelta()` resolves with for `events`. */
function eventsDeltaOf(events: string[]): EventsDelta {
    return { events, readAtMs: EVENTS_READ_AT_MS };
}

/** What `stateTopSetDelta()` resolves with for `delta`. */
function stateReadOf(delta: StateTopSetDelta): StateTopSetRead {
    return { delta, sequence: 1, fingerprints: new Map([['state/a', 'fp-a']]) };
}

function makeContextPolicy(overrides: Partial<ContextPolicy> = {}): ContextPolicy {
    return {
        shouldInjectUserMemory: jest.fn(() => true),
        markInjected:           jest.fn(),
        resetAll:               jest.fn(),
        eventsDelta:            jest.fn(() => Promise.resolve(eventsDeltaOf([]))),
        markEventsSeen:         jest.fn(),
        eventsSinceMs:          jest.fn(() => undefined),
        markEventsSeenAt:       jest.fn(),
        stateTopSetDelta:       jest.fn(() => Promise.resolve(stateReadOf({ added: [], removed: [], changed: [] }))),
        markStateTopSetSeen:    jest.fn(),
        markStateReseeded:      jest.fn(),
        calendarDelta:          jest.fn(() => Promise.resolve({ agenda: [], events: [], added: [], removed: [], changed: [], isFirst: false, polled: false })),
        markCalendarSeen:       jest.fn(),
        healthNote:             jest.fn(() => undefined),
        markHealthSeen:         jest.fn(),
        ...overrides,
    };
}

function makeEnvelopeProvider(overrides: Partial<DiscordEnvelopeDeps> = {}): DiscordEnvelopeDeps {
    const resolveNames = jest.fn((context: DiscordMessageContext): Promise<ResolvedDiscordNames> => Promise.resolve({
        channelName: 'general', guildName: 'My Guild', authorName: context.username ?? context.userId, isDM: false,
    }));
    const toEnvelopeInput = jest.fn((contexts: DiscordMessageContext[], names: ResolvedDiscordNames, images, channelList: string[]): DiscordEnvelopeInput => {
        const first = contexts[0];
        return {
            messageId:   first.messageId,
            channelId:   first.channelId,
            channelName: names.channelName,
            guildName:   names.guildName,
            authorId:    first.userId,
            authorName:  names.authorName,
            content:     contexts.map(c => c.content).join('\n\n'),
            images:      images.length > 0 ? images : undefined,
            isDM:        names.isDM,
            channelList,
        };
    });
    const channelList = jest.fn(() => Promise.resolve(['general', 'random']));
    return { resolveNames, toEnvelopeInput, channelList, ...overrides };
}

function makeContextBuilder(overrides: { loadUserTimezone?: ReturnType<typeof jest.fn>, loadUserMemories?: ReturnType<typeof jest.fn> } = {}) {
    return {
        loadUserTimezone: jest.fn(() => Promise.resolve(undefined)),
        loadUserMemories: jest.fn(() => Promise.resolve('')),
        ...overrides,
    };
}

function makeLogger() {
    return { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
}

function makeContext(overrides: Partial<DiscordMessageContext> = {}): DiscordMessageContext {
    return {
        guildId:   createGuildId('111222333444555666'),
        channelId: createChannelId('chan-1'),
        userId:    createUserId('user-1'),
        username:  'craig',
        messageId: 'msg-1',
        content:   'hello',
        timestamp: new Date(0).toISOString(),
        botUserId: createUserId('bot-1'),
        ...overrides,
    };
}

/** Flushes enough microtask ticks for the processor's own promise chain (attachments, Promise.all, envelope build, submit) to settle. */
async function flush(): Promise<void> {
    for(let i = 0; i < 10; i += 1) {
        // eslint-disable-next-line no-await-in-loop -- deterministic microtask-drain helper used only in tests, not a real async loop
        await Promise.resolve();
    }
}

function makeDiscordMessage(channelId: string, id: string, content: string): Message {
    return {
        id, content, channelId, channel: { id: channelId, isDMBased: () => false },
    } as unknown as Message;
}

describe('createConductorProcessor', () => {
    let conductor: FakeConductor;
    let contextPolicy: ContextPolicy;
    let envelopeProvider: DiscordEnvelopeDeps;
    let contextBuilder: ReturnType<typeof makeContextBuilder>;
    let logger: ReturnType<typeof makeLogger>;
    let resolveTimezone: ReturnType<typeof jest.fn>;
    let coordinator: MessageCoordinator;
    let processor: ReturnType<typeof createConductorProcessor>;

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(1000);
        conductor = new FakeConductor();
        contextPolicy = makeContextPolicy();
        envelopeProvider = makeEnvelopeProvider();
        contextBuilder = makeContextBuilder();
        logger = makeLogger();
        resolveTimezone = jest.fn((tz?: string) => tz ?? 'America/Los_Angeles');

        processor = createConductorProcessor({
            conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        coordinator = new MessageCoordinator({ debounceMs: 100 });
        coordinator.setProcessor(processor);
    });

    afterEach(() => {
        jest.restoreAllMocks();
        coordinator.stop();
        jest.useRealTimers();
    });

    it('submits one envelope naming the resolved channel/author, and injects the user memory block on first contact', async () => {
        coordinator.handleMessage(makeContext(), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();

        expect(conductor.submitCalls).toHaveLength(1);
        const { envelope, options } = conductor.submitCalls[0];
        expect(envelope.kind).toBe('discord');
        expect(envelope.channelId).toBe(createChannelId('chan-1'));
        expect(envelope.authorId).toBe(createUserId('user-1'));
        expect(envelope.text).toContain('general');
        expect(options).toMatchObject({ priority: 'urgent', requestingChannelId: 'chan-1' });
        expect(contextPolicy.shouldInjectUserMemory).toHaveBeenCalledWith('user-1', '');
        expect(contextBuilder.loadUserMemories).toHaveBeenCalledWith('user-1');
    });

    it('builds the envelope with the current time and exactly the source ID and text', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        const now = new Date('2026-04-05T06:07:08.901Z');
        jest.setSystemTime(now);

        coordinator.handleMessage(
            makeContext({ messageId: 'source-msg', content: 'source text' }),
            makeDiscordMessage('chan-1', 'msg-1', 'hello')
        );
        await flush();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({
            now,
            messages: [{ messageId: 'source-msg', content: 'source text' }],
        }));
    });

    it('debounce-interrupts a held envelope into exactly one merged resubmission — no duplicate submit', async () => {
        coordinator.handleMessage(makeContext({ messageId: 'msg-A1', content: 'first' }), makeDiscordMessage('chan-1', 'msg-A1', 'first'));
        await flush();
        expect(conductor.submitCalls).toHaveLength(1);

        // A2 arrives while A1 is still held by the fake conductor (never settled) — queued, not
        // interrupted yet (debounce has not expired).
        coordinator.handleMessage(makeContext({ messageId: 'msg-A2', content: 'second' }), makeDiscordMessage('chan-1', 'msg-A2', 'second'));
        expect(conductor.submitCalls).toHaveLength(1);

        // Debounce expires: the coordinator aborts A1's signal, which the fake conductor resolves
        // as withdrawn, and the coordinator immediately resubmits A1+A2 merged into one call.
        jest.advanceTimersByTime(100);
        await flush();

        expect(conductor.submitCalls).toHaveLength(2);
        expect(conductor.submitCalls[1].envelope.text).toContain('first');
        expect(conductor.submitCalls[1].envelope.text).toContain('second');

        conductor.settleOldest();
        await flush();

        expect(conductor.submitCalls).toHaveLength(2);
    });

    it('preserves an interrupted turn\'s real stream progress for the next submit\'s continuation context', async () => {
        coordinator.handleMessage(makeContext({ messageId: 'msg-A1' }), makeDiscordMessage('chan-1', 'msg-A1', 'first'));
        await flush();
        const firstEnvelope = conductor.submitCalls[0].envelope;

        coordinator.handleMessage(makeContext({ messageId: 'msg-A2', content: 'second' }), makeDiscordMessage('chan-1', 'msg-A2', 'second'));

        // The turn produces real partial progress before the debounce interrupts it.
        conductor.emitFrame(firstEnvelope.id, {
            type: 'assistant', message: { content: [{ type: 'text', text: 'partial reply' }] },
        });

        jest.advanceTimersByTime(100);
        await flush();

        // message-coordinator.ts forwards partialWork into the NEXT processor call's
        // continuationContext only when hasMeaningfulProgress() was true (its own, already-covered
        // contract — message-coordinator.test.ts, untouched by this package); this processor's
        // own job, asserted directly here, is turning that continuationContext into a [RESUME NOTE]
        // block on the resubmitted envelope so the partial work actually reaches Claude.
        expect(conductor.submitCalls).toHaveLength(2);
        const continuedEnvelope = conductor.submitCalls[1].envelope;
        expect(continuedEnvelope.text).toContain('[RESUME NOTE]');
        expect(continuedEnvelope.text).toContain('partial reply');
    });

    describe('with the real conductor, when a message is interrupted behind the turn of a background task', () => {
        /** The next prompt of the channel, after a follow-up aborted the first message, whose turn had written `ownText`. */
        async function promptAfterInterrupt(announced: boolean, ownText?: string): Promise<string> {
            const { queryFn, instances } = fakeQueryFn();
            const real = agentModule.createConductor({
                role:         'conversation',
                queryFn,
                buildOptions: () => ({}),
                clock:        new FakeClock(0),
                ledgerStore:  agentModule.createLedgerStore('conversation', { logger }),
                config:       sessionConfigSchema.parse({}),
                retryPolicy:  DEFAULT_RETRY_CONFIG.claude,
                journal:      new FakeJournal(),
                resumeStore:  new FakeResumeStore(),
                logger,
            });
            const opened = real.open();
            await flush();
            const [sdk] = instances;
            sdk.emit(frames.init('sess-1'));
            await opened;
            coordinator.setProcessor(createConductorProcessor({ conductor: real, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger }));

            coordinator.handleMessage(makeContext({ messageId: 'msg-H' }), makeDiscordMessage('chan-1', 'msg-H', 'first'));
            await flush();
            if(announced) {
                real.adoptWakeTurn({ taskId: 'task-a', toolUseId: 'tool-a', summary: 'task a finished' });
            }
            sdk.emit(frames.init('sess-1'));
            sdk.emit(frames.assistantText('private reply for A'));
            sdk.emit(frames.resultSuccess({ result: 'private reply for A', ...frames.taskOrigin('run-a') }));
            await flush();
            const echo = frames.echoOf(sdk.consumedPrompts[1]);
            sdk.emit({ ...frames.init('sess-1'), ...echo });
            if(ownText !== undefined) {
                sdk.emit(frames.assistantText(ownText, echo));
            }
            await flush();
            coordinator.handleMessage(makeContext({ messageId: 'msg-F', content: 'second' }), makeDiscordMessage('chan-1', 'msg-F', 'second'));
            jest.advanceTimersByTime(100);
            await flush();
            sdk.emit(frames.resultInterrupted(echo));
            await flush();
            await flush();

            expect(sdk.consumedPrompts).toHaveLength(3);
            return JSON.stringify(sdk.consumedPrompts[2].message);
        }

        it.each([
            ['announced', true],
            ['not announced', false],
        ])('the next prompt contains nothing of a task\'s turn that was %s', async (_name, announced) => {
            const prompt = await promptAfterInterrupt(announced);

            expect(prompt).toContain('second');
            expect(prompt).not.toContain('private reply for A');
            expect(prompt).not.toContain('[RESUME NOTE]');
        });

        it('the next prompt contains what the message\'s own turn had written', async () => {
            const prompt = await promptAfterInterrupt(true, 'hello, I was');

            expect(prompt).toContain('hello, I was');
            expect(prompt).not.toContain('private reply for A');
        });
    });

    it('submits no [RESUME NOTE] section on a fresh (non-continuation) turn', async () => {
        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();

        expect(conductor.submitCalls[0].envelope.text).not.toContain('[RESUME NOTE]');
    });

    it('ignores a frame emitted for a different turn\'s id (subscribeTurn\'s per-turn filter)', async () => {
        // Two independent channels run concurrently against the fake conductor (channel
        // independence — message-coordinator.ts's own contract).
        coordinator.handleMessage(makeContext({ channelId: createChannelId('chan-A'), messageId: 'msg-A1' }), makeDiscordMessage('chan-A', 'msg-A1', 'first'));
        await flush();
        const envelopeA = conductor.submitCalls[0].envelope;

        coordinator.handleMessage(makeContext({ channelId: createChannelId('chan-B'), messageId: 'msg-B1' }), makeDiscordMessage('chan-B', 'msg-B1', 'other channel'));
        await flush();
        const envelopeB = conductor.submitCalls[1].envelope;

        // A's own turn produces real progress...
        conductor.emitFrame(envelopeA.id, {
            type: 'assistant', message: { content: [{ type: 'text', text: 'own progress on A' }] },
        });
        // ...but a frame tagged with B's turn id must never reach A's StreamTracker.
        conductor.emitFrame(envelopeB.id, {
            type: 'assistant', message: { content: [{ type: 'text', text: 'unrelated to A' }] },
        });

        // Interrupt A via the debounce path so its captured progress surfaces in its own continuation note.
        coordinator.handleMessage(makeContext({ channelId: createChannelId('chan-A'), messageId: 'msg-A2', content: 'second' }), makeDiscordMessage('chan-A', 'msg-A2', 'second'));
        jest.advanceTimersByTime(100);
        await flush();

        const continuedA = conductor.submitCalls.find(call => call.envelope.text.includes('[RESUME NOTE]'));
        expect(continuedA).toBeDefined();
        expect(continuedA!.envelope.text).toContain('own progress on A');
        expect(continuedA!.envelope.text).not.toContain('unrelated to A');
    });

    it('processing an empty context batch directly returns a null response with no submit, and warns', async () => {
        const result = await processor([], null, new AbortController().signal);

        expect(result).toEqual({ response: null, wasInterrupted: false, streamTracker: expect.any(StreamTracker) });
        expect(conductor.submitCalls).toHaveLength(0);
        expect(logger.warn).toHaveBeenCalledWith('createConductorProcessor: processor called with an empty context batch');
    });

    it.each<[TurnResult['status'], (envelopeId: string) => TurnResult, boolean]>([
        ['completed', envelopeId => ({
            status: 'completed', envelopeId, response: 'ok', sessionId: 'sess-1', contextUsagePercent: 0,
        }), false],
        ['failed', envelopeId => ({
            status: 'failed', envelopeId, response: null, sessionId: 'sess-1', contextUsagePercent: 0, error: new Error('turn failed'),
        }), false],
        ['interrupted', envelopeId => ({
            status: 'interrupted', envelopeId, response: null, sessionId: 'sess-1', contextUsagePercent: 0, partialWork: new StreamTracker().getProgress(), cancellationSource: 'human_preempt',
        }), true],
        ['withdrawn', envelopeId => ({
            status: 'withdrawn', envelopeId, response: null, sessionId: 'sess-1', contextUsagePercent: 0, cancellationSource: 'caller_signal',
        }), true],
    ])('maps a %s TurnResult onto ProcessResult.wasInterrupted', async (_status, build, wasInterrupted) => {
        const resultPromise = processor([makeContext({ messageId: 'msg-1' })], null, new AbortController().signal);
        await flush();
        conductor.settleOldestWith(build);

        await expect(resultPromise).resolves.toMatchObject({ wasInterrupted, sessionId: 'sess-1' });
    });

    it.each<[string, (envelopeId: string) => TurnResult]>([
        ['failed', envelopeId => ({
            status: 'failed', envelopeId, response: null, sessionId: 'sess-1', contextUsagePercent: 0, error: new Error('turn failed'),
        })],
        ['interrupted', envelopeId => ({
            status: 'interrupted', envelopeId, response: null, sessionId: 'sess-1', contextUsagePercent: 0, partialWork: new StreamTracker().getProgress(), cancellationSource: 'human_preempt',
        })],
    ])('still marks events seen and the memory block injected for a %s turn (only a withdrawn one never reached the SDK)', async (_status, build) => {
        const resultPromise = processor([makeContext({ messageId: 'msg-1' })], null, new AbortController().signal);
        await flush();
        conductor.settleOldestWith(build);
        await resultPromise;

        expect(contextPolicy.markEventsSeen).toHaveBeenCalledTimes(1);
        expect(contextPolicy.markInjected).toHaveBeenCalledTimes(1);
    });

    it('logs contextUsagePercent on every settled result, including a withdrawn one', async () => {
        coordinator.handleMessage(makeContext({ messageId: 'msg-A1' }), makeDiscordMessage('chan-1', 'msg-A1', 'first'));
        await flush();
        conductor.settleOldest({ contextUsagePercent: 17 });
        await flush();

        expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ contextUsagePercent: 17, status: 'completed' }), 'Conductor turn settled');

        logger.info.mockClear();

        coordinator.handleMessage(makeContext({ messageId: 'msg-B1' }), makeDiscordMessage('chan-1', 'msg-B1', 'held'));
        await flush();
        coordinator.handleMessage(makeContext({ messageId: 'msg-B2', content: 'second' }), makeDiscordMessage('chan-1', 'msg-B2', 'second'));
        jest.advanceTimersByTime(100);
        await flush();

        expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ contextUsagePercent: 3, status: 'withdrawn' }), 'Conductor turn settled');
    });

    it('marks the memory block injected (with the loaded block, R1 fingerprint contract), and still marks events seen for a completed turn', async () => {
        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();
        expect(contextBuilder.loadUserMemories).toHaveBeenCalledWith('user-1');

        conductor.settleOldest();
        await flush();
        expect(contextPolicy.markInjected).toHaveBeenCalledTimes(1);
        expect(contextPolicy.markInjected).toHaveBeenCalledWith('user-1', '');
        expect(contextPolicy.markEventsSeen).toHaveBeenCalledTimes(1);
    });

    it('still loads the memory block and marks it injected (with the loaded block) even when shouldInjectUserMemory returned false — R1 loads the block on every message regardless of the injection decision', async () => {
        contextPolicy = makeContextPolicy({ shouldInjectUserMemory: jest.fn(() => false) });
        const noInjectProcessor = createConductorProcessor({
            conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        coordinator.setProcessor(noInjectProcessor);

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();
        expect(contextBuilder.loadUserMemories).toHaveBeenCalledWith('user-1');

        conductor.settleOldest();
        await flush();
        expect(contextPolicy.markInjected).toHaveBeenCalledWith('user-1', '');
        expect(contextPolicy.markEventsSeen).toHaveBeenCalledTimes(1);
    });

    it('injects on first contact, skips re-injection while the block is unchanged, and re-injects once the block changes (R1 fingerprint lifecycle)', async () => {
        const injectedBlocks = new Map<string, string>();
        const shouldInjectUserMemory = jest.fn((userId: string, block: string) => injectedBlocks.get(userId) !== block);
        const markInjectedStateful = jest.fn((userId: string, block: string) => {
            injectedBlocks.set(userId, block);
        });
        contextPolicy = makeContextPolicy({ shouldInjectUserMemory, markInjected: markInjectedStateful });
        const firstBlock = 'Craig likes TypeScript.';
        const changedBlock = 'Craig also likes Rust.';
        const loadUserMemories = jest.fn(() => Promise.resolve(firstBlock));
        contextBuilder = makeContextBuilder({ loadUserMemories });
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        const statefulProcessor = createConductorProcessor({
            conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        coordinator.setProcessor(statefulProcessor);

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();
        conductor.settleOldest();
        await flush();
        expect(buildDiscordEnvelopeSpy).toHaveBeenNthCalledWith(1, expect.objectContaining({ userMemoryBlock: firstBlock }));

        coordinator.handleMessage(makeContext({ messageId: 'msg-2' }), makeDiscordMessage('chan-1', 'msg-2', 'hello again'));
        await flush();
        conductor.settleOldest();
        await flush();
        expect(buildDiscordEnvelopeSpy).toHaveBeenNthCalledWith(2, expect.objectContaining({ userMemoryBlock: undefined }));

        loadUserMemories.mockImplementation(() => Promise.resolve(changedBlock));
        coordinator.handleMessage(makeContext({ messageId: 'msg-3' }), makeDiscordMessage('chan-1', 'msg-3', 'hello once more'));
        await flush();
        conductor.settleOldest();
        await flush();
        expect(buildDiscordEnvelopeSpy).toHaveBeenNthCalledWith(3, expect.objectContaining({ userMemoryBlock: changedBlock }));
    });

    it('skips both context-policy marks for a withdrawn turn', async () => {
        coordinator.handleMessage(makeContext({ messageId: 'msg-2' }), makeDiscordMessage('chan-1', 'msg-2', 'held'));
        await flush();
        coordinator.handleMessage(makeContext({ messageId: 'msg-3', content: 'third' }), makeDiscordMessage('chan-1', 'msg-3', 'third'));
        jest.advanceTimersByTime(100);
        await flush();

        expect(contextPolicy.markInjected).not.toHaveBeenCalled();
        expect(contextPolicy.markEventsSeen).not.toHaveBeenCalled();
    });

    it('passes newEvents as undefined to buildDiscordEnvelope when eventsDelta() resolves an empty array', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        // makeContextPolicy's default eventsDelta already resolves [].

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ newEvents: undefined }));
    });

    it('passes newEvents through to buildDiscordEnvelope verbatim when eventsDelta() resolves a non-empty array', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        const events = ['- event one', '- event two'];
        contextPolicy = makeContextPolicy({ eventsDelta: jest.fn(() => Promise.resolve(eventsDeltaOf(events))) });
        const eventsProcessor = createConductorProcessor({
            conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        coordinator.setProcessor(eventsProcessor);

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ newEvents: events }));
    });

    it('passes a singleton event delta through to the envelope', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        const events = ['- one new event'];
        contextPolicy = makeContextPolicy({ eventsDelta: jest.fn(() => Promise.resolve(eventsDeltaOf(events))) });
        coordinator.setProcessor(createConductorProcessor({
            conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
        }));

        coordinator.handleMessage(makeContext(), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ newEvents: events }));
    });

    it('passes channelList as undefined to buildDiscordEnvelope when the resolved channel list is empty', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        envelopeProvider = makeEnvelopeProvider({ channelList: jest.fn(() => Promise.resolve([])) });
        const emptyChannelsProcessor = createConductorProcessor({
            conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        coordinator.setProcessor(emptyChannelsProcessor);

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ channelList: undefined }));
    });

    it('joins a non-empty channel list with a newline before passing it to buildDiscordEnvelope', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        // makeEnvelopeProvider's default channelList() already resolves ['general', 'random'].

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ channelList: 'general\nrandom' }));
    });

    it('includes a singleton resolved channel list in the envelope', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        envelopeProvider = makeEnvelopeProvider({ channelList: jest.fn(() => Promise.resolve(['general'])) });
        coordinator.setProcessor(createConductorProcessor({
            conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
        }));

        coordinator.handleMessage(makeContext(), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ channelList: 'general' }));
    });

    it('fetches stateTopSetDelta() alongside eventsDelta() and passes its resolved value through to buildDiscordEnvelope\'s stateChanged param', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        const delta = { added: ['state/one'], removed: ['state/two'], changed: ['state/three'] };
        contextPolicy = makeContextPolicy({ stateTopSetDelta: jest.fn(() => Promise.resolve(stateReadOf(delta))) });
        const stateChangedProcessor = createConductorProcessor({
            conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        coordinator.setProcessor(stateChangedProcessor);

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();

        expect(contextPolicy.stateTopSetDelta).toHaveBeenCalledTimes(1);
        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ stateChanged: delta }));
    });

    it('passes stateChanged as undefined to buildDiscordEnvelope when all three delta lists are empty', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ stateChanged: undefined }));
    });

    it('marks exactly what the envelope\'s reads covered as seen for a completed (non-withdrawn) turn', async () => {
        const stateRead = stateReadOf({ added: [], removed: [], changed: [] });
        contextPolicy = makeContextPolicy({ stateTopSetDelta: jest.fn(() => Promise.resolve(stateRead)) });
        coordinator.setProcessor(createConductorProcessor({
            conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
        }));

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();
        expect(contextPolicy.markStateTopSetSeen).not.toHaveBeenCalled();
        conductor.settleOldest();
        await flush();

        expect(contextPolicy.markEventsSeen).toHaveBeenCalledWith(EVENTS_READ_AT_MS);
        expect(contextPolicy.markStateTopSetSeen).toHaveBeenCalledTimes(1);
        expect((contextPolicy.markStateTopSetSeen as ReturnType<typeof jest.fn>).mock.calls[0][0]).toBe(stateRead);
    });

    describe('notes that the other session writes during a turn (#270)', () => {
        let events: { path: string, content: string, updatedAt: string }[];
        let state: { path: string, contentFingerprint: string }[];

        function writeEvent(path: string): void {
            events.push({ path, content: `content of ${path}`, updatedAt: new Date(Date.now()).toISOString() });
        }

        /** Starts a turn for `messageId` and returns the text of its envelope with the promise that settles with the turn. */
        async function startTurn(messageId: string, signal: AbortSignal = new AbortController().signal) {
            const settled = processor([makeContext({ messageId })], null, signal);
            await flush();
            return { settled, text: conductor.submitCalls.at(-1)!.envelope.text };
        }

        beforeEach(async () => {
            events = [];
            state = [{ path: '/state/plan', contentFingerprint: 'v1' }];
            const policy = createContextPolicy({
                now:            () => Date.now(),
                contextBuilder: {
                    loadRecentEventsSince: (windowMs, _limit, now) => Promise.resolve(
                        events.filter(event => Date.parse(event.updatedAt) >= now!.getTime() - windowMs) as never
                    ),
                    loadStateTopSet:    () => Promise.resolve([...state] as never),
                    loadCalendarAgenda: () => Promise.resolve({ events: [], failed: [], unread: [] }),
                },
            });
            processor = createConductorProcessor({
                conductor, contextPolicy: policy, envelopeProvider, contextBuilder, resolveTimezone, logger,
            });
            // A first turn, so that both marks exist.
            const { settled } = await startTurn('msg-first');
            conductor.settleOldest();
            await settled;
            jest.setSystemTime(2000);
        });

        it('shows an event and a state change that were written during a turn in the next turn, once', async () => {
            const during = await startTurn('msg-1');
            jest.setSystemTime(3000);
            writeEvent('/events/perch-note');
            state = [{ path: '/state/plan', contentFingerprint: 'v2' }];
            jest.setSystemTime(4000);
            conductor.settleOldest();
            await during.settled;

            const next = await startTurn('msg-2');
            conductor.settleOldest();
            await next.settled;
            jest.setSystemTime(5000);
            const last = await startTurn('msg-3');

            expect(during.text).not.toContain('/events/perch-note');
            expect(next.text).toContain('content of /events/perch-note');
            expect(next.text).toContain('/state/plan');
            expect(last.text).not.toContain('/events/perch-note');
            expect(last.text).not.toContain('/state/plan');
        });

        it('shows them again after a withdrawn turn', async () => {
            writeEvent('/events/perch-note');
            state = [{ path: '/state/plan', contentFingerprint: 'v2' }];
            const abort = new AbortController();
            const withdrawn = await startTurn('msg-1', abort.signal);
            jest.setSystemTime(3000);
            abort.abort();
            await withdrawn.settled;

            const next = await startTurn('msg-2');

            expect(withdrawn.text).toContain('/events/perch-note');
            expect(next.text).toContain('/events/perch-note');
            expect(next.text).toContain('/state/plan');
        });

        it('keeps the marks of the newer turn when an older one ends after it', async () => {
            const older = await startTurn('msg-1');
            jest.setSystemTime(3000);
            writeEvent('/events/perch-note');
            state = [{ path: '/state/plan', contentFingerprint: 'v2' }];
            jest.setSystemTime(4000);
            const newer = await startTurn('msg-2');
            conductor.settleNewest();
            await newer.settled;
            conductor.settleOldest();
            await older.settled;
            jest.setSystemTime(5000);

            const next = await startTurn('msg-3');

            expect(newer.text).toContain('/events/perch-note');
            expect(newer.text).toContain('/state/plan');
            expect(next.text).not.toContain('/events/perch-note');
            expect(next.text).not.toContain('/state/plan');
        });
    });

    it('passes stateChanged through to buildDiscordEnvelope when only added is non-empty', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        const delta = { added: ['state/x'], removed: [], changed: [] };
        contextPolicy = makeContextPolicy({ stateTopSetDelta: jest.fn(() => Promise.resolve(stateReadOf(delta))) });
        const addedOnlyProcessor = createConductorProcessor({
            conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        coordinator.setProcessor(addedOnlyProcessor);

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ stateChanged: delta }));
    });

    it('passes stateChanged through to buildDiscordEnvelope when only removed is non-empty', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        const delta = { added: [], removed: ['state/y'], changed: [] };
        contextPolicy = makeContextPolicy({ stateTopSetDelta: jest.fn(() => Promise.resolve(stateReadOf(delta))) });
        const removedOnlyProcessor = createConductorProcessor({
            conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        coordinator.setProcessor(removedOnlyProcessor);

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ stateChanged: delta }));
    });

    it('does not mark the state top set seen for a withdrawn turn', async () => {
        coordinator.handleMessage(makeContext({ messageId: 'msg-2' }), makeDiscordMessage('chan-1', 'msg-2', 'held'));
        await flush();
        coordinator.handleMessage(makeContext({ messageId: 'msg-3', content: 'third' }), makeDiscordMessage('chan-1', 'msg-3', 'third'));
        jest.advanceTimersByTime(100);
        await flush();

        expect(contextPolicy.markStateTopSetSeen).not.toHaveBeenCalled();
    });

    it('passes stateChanged through to buildDiscordEnvelope when only one of the three delta lists is non-empty', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        const delta = { added: [], removed: [], changed: ['state/x'] };
        contextPolicy = makeContextPolicy({ stateTopSetDelta: jest.fn(() => Promise.resolve(stateReadOf(delta))) });
        const singleChangeProcessor = createConductorProcessor({
            conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        coordinator.setProcessor(singleChangeProcessor);

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ stateChanged: delta }));
    });

    describe('Q12: calendar delta and health note wiring', () => {
        function makeAgendaEntry(overrides: Partial<AgendaEntry> & { isAllDay?: boolean } = {}): AgendaEntry {
            const { isAllDay, ...fields } = overrides;
            return {
                uid:     'evt-1',
                summary: 'Team sync',
                time:    isAllDay
                    ? { kind: 'all_day', start: createLocalDate('2026-09-04'), endExclusive: createLocalDate('2026-09-05') }
                    : { kind: 'timed', start: new Date('2026-09-04T16:00:00.000Z'), end: new Date('2026-09-04T17:00:00.000Z') },
                ...fields,
            };
        }

        function expectedAgendaLine(entry: AgendaEntry): string {
            switch(entry.time.kind) {
                case 'all_day': {
                    return `All day: ${entry.summary}`;
                }
                case 'floating': {
                    return `${entry.time.start.slice(11, 16)}–${entry.time.end.slice(11, 16)} ${entry.summary}`;
                }
                case 'timed': {
                    const start = DateTime.fromJSDate(entry.time.start, { zone: 'America/Los_Angeles' }).toFormat('HH:mm');
                    const end = DateTime.fromJSDate(entry.time.end, { zone: 'America/Los_Angeles' }).toFormat('HH:mm');
                    return `${start}–${end} ${entry.summary}`;
                }
            }
        }

        function makeCalendarEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
            return {
                uid:           'evt-1',
                summary:       'Team sync',
                time:          { kind: 'timed', start: new Date('2026-09-04T16:00:00.000Z'), end: new Date('2026-09-04T17:00:00.000Z') },
                calendarLabel: 'Work',
                ...overrides,
            };
        }

        it('resolves the author\'s own timezone before calling calendarDelta, not the server fallback', async () => {
            contextBuilder = makeContextBuilder({ loadUserTimezone: jest.fn(() => Promise.resolve('Europe/London')) });
            const calendarDeltaSpy = jest.fn(() => Promise.resolve({
                agenda: [], events: [], added: [], removed: [], changed: [], isFirst: false, polled: false,
            }));
            contextPolicy = makeContextPolicy({ calendarDelta: calendarDeltaSpy });
            const londonCalendarProcessor = createConductorProcessor({
                conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
            });
            coordinator.setProcessor(londonCalendarProcessor);

            coordinator.handleMessage(makeContext({ userId: createUserId('user-42') }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
            await flush();

            expect(calendarDeltaSpy).toHaveBeenCalledWith('user-42', 'Europe/London');
        });

        it('passes calendarChanged (agenda text via formatCalendarContext, +/-/~ lines from the AgendaEntry lists) and healthNote through to buildDiscordEnvelope', async () => {
            const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
            const event = makeCalendarEvent();
            const addedEntry = makeAgendaEntry();
            const removedEntry = makeAgendaEntry({ uid: 'evt-2', summary: 'Old meeting' });
            const changedEntry = makeAgendaEntry({ uid: 'evt-3', summary: 'Moved lunch', isAllDay: true });
            const floatingEntry = makeAgendaEntry({ uid: 'evt-4', summary: 'Floating meeting', time: { kind: 'floating', start: createLocalDateTime('2026-09-04T09:00:00'), end: createLocalDateTime('2026-09-04T09:30:00') } });
            const delta = {
                agenda: [addedEntry, floatingEntry], events: [event], added: [addedEntry, floatingEntry], removed: [removedEntry], changed: [changedEntry], isFirst: false, polled: true,
            };
            contextPolicy = makeContextPolicy({
                calendarDelta: jest.fn(() => Promise.resolve(delta)),
                healthNote:    jest.fn(() => ({ text: 'Email is offline.', stateKey: 'email:offline:', sequence: 1 })),
            });
            const calendarProcessor = createConductorProcessor({
                conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
            });
            coordinator.setProcessor(calendarProcessor);

            coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
            await flush();

            const expectedAgendaText = formatCalendarContext([event], new Date(1000), 'America/Los_Angeles');
            expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({
                calendarChanged: {
                    agenda:  expectedAgendaText,
                    added:   ['09:00–10:00 Team sync', '09:00–09:30 Floating meeting'],
                    removed: ['09:00–10:00 Old meeting'],
                    changed: ['All day: Moved lunch'],
                    isFirst: false,
                },
                healthNote: 'Email is offline.',
            }));
        });

        it('renders afternoon change-list times on a 24-hour clock', async () => {
            const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
            const afternoon = makeAgendaEntry({
                summary: 'Afternoon review',
                time:    { kind: 'timed', start: new Date('2026-09-04T21:00:00.000Z'), end: new Date('2026-09-04T22:30:00.000Z') },
            });
            contextPolicy = makeContextPolicy({
                calendarDelta: jest.fn(() => Promise.resolve({
                    agenda: [afternoon], events: [makeCalendarEvent()], added: [afternoon], removed: [], changed: [], isFirst: false, polled: true,
                })),
            });
            coordinator.setProcessor(createConductorProcessor({
                conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
            }));

            coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
            await flush();

            expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({
                calendarChanged: expect.objectContaining({ added: ['14:00–15:30 Afternoon review'] }) as unknown,
            }));
        });

        it('passes calendarChanged and healthNote as undefined with no calendar service and an all-online registry (byte-identical to Q9 output)', async () => {
            const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
            // makeContextPolicy's defaults already model "no calendar service, all-online
            // registry": calendarDelta resolves an empty, non-first delta and healthNote()
            // resolves undefined.

            coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
            await flush();

            expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ calendarChanged: undefined, healthNote: undefined }));
        });

        it('passes calendarChanged as undefined when isFirst is false, nothing changed, and the agenda is non-empty (must not re-inject an unchanged agenda every turn)', async () => {
            const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
            const event = makeCalendarEvent();
            const entry = makeAgendaEntry();
            contextPolicy = makeContextPolicy({
                calendarDelta: jest.fn(() => Promise.resolve({
                    agenda: [entry], events: [event], added: [], removed: [], changed: [], isFirst: false, polled: true,
                })),
            });
            const unchangedNonFirstProcessor = createConductorProcessor({
                conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
            });
            coordinator.setProcessor(unchangedNonFirstProcessor);

            coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
            await flush();

            expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ calendarChanged: undefined }));
        });

        it('passes calendarChanged through when only added is non-empty', async () => {
            const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
            const event = makeCalendarEvent();
            const addedEntry = makeAgendaEntry();
            contextPolicy = makeContextPolicy({
                calendarDelta: jest.fn(() => Promise.resolve({
                    agenda: [addedEntry], events: [event], added: [addedEntry], removed: [], changed: [], isFirst: false, polled: true,
                })),
            });
            const onlyAddedProcessor = createConductorProcessor({
                conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
            });
            coordinator.setProcessor(onlyAddedProcessor);

            coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
            await flush();

            expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({
                calendarChanged: expect.objectContaining({ added: [expectedAgendaLine(addedEntry)], removed: [], changed: [] }),
            }));
        });

        it('passes calendarChanged through when only removed is non-empty', async () => {
            const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
            const removedEntry = makeAgendaEntry({ uid: 'evt-2', summary: 'Old meeting' });
            contextPolicy = makeContextPolicy({
                calendarDelta: jest.fn(() => Promise.resolve({
                    agenda: [], events: [], added: [], removed: [removedEntry], changed: [], isFirst: false, polled: true,
                })),
            });
            const onlyRemovedProcessor = createConductorProcessor({
                conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
            });
            coordinator.setProcessor(onlyRemovedProcessor);

            coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
            await flush();

            expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({
                calendarChanged: expect.objectContaining({ added: [], removed: [expectedAgendaLine(removedEntry)], changed: [] }),
            }));
        });

        it('passes calendarChanged through when only changed is non-empty', async () => {
            const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
            const changedEntry = makeAgendaEntry({ uid: 'evt-3', summary: 'Moved lunch', isAllDay: true });
            contextPolicy = makeContextPolicy({
                calendarDelta: jest.fn(() => Promise.resolve({
                    agenda: [], events: [], added: [], removed: [], changed: [changedEntry], isFirst: false, polled: true,
                })),
            });
            const onlyChangedProcessor = createConductorProcessor({
                conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
            });
            coordinator.setProcessor(onlyChangedProcessor);

            coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
            await flush();

            expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({
                calendarChanged: expect.objectContaining({ added: [], removed: [], changed: [expectedAgendaLine(changedEntry)] }),
            }));
        });

        it('passes calendarChanged as undefined on a genuine first poll with an empty agenda (nothing worth showing)', async () => {
            const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
            contextPolicy = makeContextPolicy({
                calendarDelta: jest.fn(() => Promise.resolve({
                    agenda: [], events: [], added: [], removed: [], changed: [], isFirst: true, polled: true,
                })),
            });
            const firstPollProcessor = createConductorProcessor({
                conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
            });
            coordinator.setProcessor(firstPollProcessor);

            coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
            await flush();

            expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ calendarChanged: undefined }));
        });

        it('passes calendarChanged through on a genuine first poll with a non-empty agenda', async () => {
            const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
            const event = makeCalendarEvent();
            const entry = makeAgendaEntry();
            contextPolicy = makeContextPolicy({
                calendarDelta: jest.fn(() => Promise.resolve({
                    agenda: [entry], events: [event], added: [], removed: [], changed: [], isFirst: true, polled: true,
                })),
            });
            const firstPollProcessor = createConductorProcessor({
                conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
            });
            coordinator.setProcessor(firstPollProcessor);

            coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
            await flush();

            const expectedAgendaText = formatCalendarContext([event], new Date(1000), 'America/Los_Angeles');
            expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({
                calendarChanged: {
                    agenda: expectedAgendaText, added: [], removed: [], changed: [], isFirst: true,
                },
            }));
        });

        const HOME_NOTE = '⚠️ Some calendars could not be read, so their events are missing from this list, not cancelled: Home (iCloud).';

        /** Sends one message with `delta` as the calendar delta and returns the submitted envelope's text. */
        async function envelopeTextFor(delta: Partial<CalendarDelta>): Promise<string> {
            contextPolicy = makeContextPolicy({
                calendarDelta: jest.fn(() => Promise.resolve({ agenda: [], events: [], added: [], removed: [], changed: [], isFirst: false, polled: true, ...delta })),
            });
            coordinator.setProcessor(createConductorProcessor({ conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger }));
            coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
            await flush();
            return conductor.submitCalls[0].envelope.text;
        }

        it('shows a new unread-calendars note by itself when there are no events and no changes', async () => {
            expect(await envelopeTextFor({ unread: { note: HOME_NOTE, isNew: true } })).toContain(`[Calendar]\n${HOME_NOTE}\n\n`);
        });

        it('shows a new unread-calendars note by itself on a first poll that read no events', async () => {
            expect(await envelopeTextFor({ isFirst: true, unread: { note: HOME_NOTE, isNew: true } })).toContain(`[Calendar]\n${HOME_NOTE}\n\n`);
        });

        it('does not repeat an unread-calendars note that was already shown when nothing else changed', async () => {
            expect(await envelopeTextFor({ events: [makeCalendarEvent()], unread: { note: HOME_NOTE, isNew: false } })).not.toContain('[Calendar]');
        });

        it('repeats an already shown unread-calendars note when the section is rendered for a change', async () => {
            const event = makeCalendarEvent();
            const agendaText = formatCalendarContext([event], new Date(1000), 'America/Los_Angeles');
            expect(await envelopeTextFor({ events: [event], added: [makeAgendaEntry()], unread: { note: HOME_NOTE, isNew: false } }))
                .toContain(`[Calendar]\n+09:00–10:00 Team sync\n${agendaText}\n\n${HOME_NOTE}\n\n`);
        });

        const UNPARSED_NOTE = "⚠️ 1 event couldn't be parsed and may be missing from this list, not cancelled.";

        it('shows a new unparsed-events note, before the note of the unread calendars', async () => {
            expect(await envelopeTextFor({ unparsed: { note: UNPARSED_NOTE, isNew: true, keys: ['a|'] }, unread: { note: HOME_NOTE, isNew: false } }))
                .toContain(`[Calendar]\n${UNPARSED_NOTE}\n\n${HOME_NOTE}\n\n`);
        });

        it('does not repeat an unparsed-events note that was already shown when nothing else changed', async () => {
            expect(await envelopeTextFor({ events: [makeCalendarEvent()], unparsed: { note: UNPARSED_NOTE, isNew: false, keys: ['a|'] } })).not.toContain('[Calendar]');
        });

        it('shows the events of the server that was read and names the calendars of the server that failed (#243)', async () => {
            const event = makeCalendarEvent({ time: { kind: 'timed', start: new Date(0), end: new Date(3_600_000) } });
            const calendarService = {
                registry: { getAllCalendars: jest.fn(() => Promise.resolve([{}, {}])) },
                client:   { getContextEvents: jest.fn(() => Promise.resolve({ events: [event], failed: [], unavailable: [{ server: 'iCloud', calendar: 'Home', reason: 'timed out' }] })) },
            } as unknown as CalendarService;
            const calendarBuilder = createContextBuilder({ backend: {} as MemoryToolBackend, calendarService });
            const realPolicy = createContextPolicy({
                now: () => Date.now(), contextBuilder: calendarBuilder,
            });
            contextPolicy = makeContextPolicy({ calendarDelta: realPolicy.calendarDelta, markCalendarSeen: realPolicy.markCalendarSeen });
            coordinator.setProcessor(createConductorProcessor({ conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger }));

            coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
            // The real calendar path takes more microtask turns than one flush() drains.
            await flush();
            await flush();
            conductor.settleOldest();
            await flush();
            coordinator.handleMessage(makeContext({ messageId: 'msg-2' }), makeDiscordMessage('chan-1', 'msg-2', 'again'));
            await flush();
            await flush();

            const [firstText, secondText] = conductor.submitCalls.map(call => call.envelope.text);
            expect(firstText).toMatch(/\[Calendar\]\n## Calendar\n[^⚠]*Team sync/);
            expect(firstText).toContain(HOME_NOTE);
            // Same outage, nothing new: no section on the next message.
            expect(secondText).not.toContain('[Calendar]');
        });

        it('logs a warning and still sends the envelope without a calendar section when calendarDelta rejects', async () => {
            const calendarDeltaError = new Error('CalDAV timeout');
            contextPolicy = makeContextPolicy({ calendarDelta: jest.fn(() => Promise.reject(calendarDeltaError)) });
            const flakyCalendarProcessor = createConductorProcessor({
                conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
            });
            const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
            coordinator.setProcessor(flakyCalendarProcessor);

            coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
            await flush();

            expect(conductor.submitCalls).toHaveLength(1);
            expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ calendarChanged: undefined }));
            expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ err: calendarDeltaError }), expect.stringContaining('calendarDelta'));
        });

        describe('with the real calendar gate', () => {
            const event = (uid: string): CalendarEvent => makeCalendarEvent({ uid, summary: uid, time: { kind: 'timed', start: new Date(0), end: new Date(3_600_000) } });
            const complete = (...uids: string[]) => ({ events: uids.map(uid => event(uid)), failed: [], unread: [] });
            const incomplete = (...uids: string[]) => ({ events: uids.map(uid => event(uid)), failed: [], unread: [{ server: 'iCloud', calendar: 'Home', reason: 'timed out' }] });

            /** Installs a processor whose successive calendar polls run `reads`. */
            function installCalendar(...reads: ContextBuilder['loadCalendarAgenda'][]): void {
                const loadCalendarAgenda = jest.fn<ContextBuilder['loadCalendarAgenda']>();
                for(const read of reads) {
                    loadCalendarAgenda.mockImplementationOnce(read);
                }
                const { calendarDelta, markCalendarSeen } = createContextPolicy({
                    now: () => Date.now(), contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda },
                });
                contextPolicy = makeContextPolicy({ calendarDelta, markCalendarSeen });
                coordinator.setProcessor(createConductorProcessor({ conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger }));
            }

            /** Sends one message from the same user in `channel` and returns the text of the envelope it submits. */
            async function send(channel: string): Promise<string> {
                const messageId = `msg-${channel}`;
                coordinator.handleMessage(makeContext({ messageId, channelId: createChannelId(channel) }), makeDiscordMessage(channel, messageId, 'hello'));
                await flush();
                await flush();
                return conductor.submitCalls.at(-1)!.envelope.text;
            }

            async function withdrawOldest(): Promise<void> {
                conductor.settleOldestWith(envelopeId => ({
                    status: 'withdrawn', envelopeId, response: null, sessionId: undefined, contextUsagePercent: 3, cancellationSource: 'caller_signal',
                }));
                await flush();
            }

            async function settleOldest(): Promise<void> {
                conductor.settleOldest();
                await flush();
            }

            it('settling a turn does not mark an incomplete poll that only a withdrawn turn in another channel carried', async () => {
                installCalendar(async () => complete('work'), async () => incomplete('work', 'new'));
                await send('chan-a');
                jest.advanceTimersByTime(3_600_000);
                expect(await send('chan-b')).toContain(HOME_NOTE);
                await settleOldest();
                await withdrawOldest();

                const next = await send('chan-c');

                expect(next).toContain('+16:00–17:00 new');
                expect(next).toContain(HOME_NOTE);
            });

            it('settling an incomplete turn does not replace the baseline with a complete poll that only a withdrawn turn in another channel carried', async () => {
                installCalendar(async () => complete('work', 'home'), async () => incomplete('work'), async () => complete('work'));
                await send('chan-a');
                await settleOldest();
                jest.advanceTimersByTime(3_600_000);
                await send('chan-a');
                jest.advanceTimersByTime(300_000);
                expect(await send('chan-b')).toContain('-16:00–17:00 home');
                await settleOldest();
                await withdrawOldest();

                expect(await send('chan-c')).toContain('-16:00–17:00 home');
            });

            it('mentions an event that stops parsing once, without reporting it as removed, or as added when it parses again (#245)', async () => {
                const failing = { ...complete('home'), failed: [{ uid: 'work', reason: 'bad time' }] };
                installCalendar(async () => complete('work', 'home'), async () => failing, async () => failing, async () => complete('work', 'home'));
                const sendAndSettle = async (): Promise<string> => {
                    const text = await send('chan-a');
                    await settleOldest();
                    jest.advanceTimersByTime(3_600_000);
                    return text;
                };
                await sendAndSettle();

                const whenItFails = await sendAndSettle();
                expect(whenItFails).toContain('[Calendar]\n## Calendar\n');
                expect(whenItFails).toContain(`home [Work]\n\n${UNPARSED_NOTE}\n\n`);
                expect(await sendAndSettle()).not.toContain('[Calendar]');
                expect(await sendAndSettle()).not.toContain('[Calendar]');
            });

            it('does not mark the empty fallback of a failed calendarDelta, so the next poll is still the first', async () => {
                installCalendar(() => Promise.reject(new Error('unexpected')), async () => complete('work'));
                expect(await send('chan-a')).not.toContain('[Calendar]');
                await settleOldest();

                expect(await send('chan-a')).toContain('[Calendar]\n## Calendar\n');
            });
        });

        it('marks the calendar and health seen for a completed (non-withdrawn) turn', async () => {
            const delta: CalendarDelta = { agenda: [], events: [], added: [], removed: [], changed: [], isFirst: false, polled: false };
            const note = { text: 'Email is offline.', stateKey: 'email:offline:', sequence: 1 };
            contextPolicy = makeContextPolicy({ calendarDelta: jest.fn(() => Promise.resolve(delta)), healthNote: jest.fn(() => note) });
            coordinator.setProcessor(createConductorProcessor({ conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger }));
            coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
            await flush();
            conductor.settleOldest();
            await flush();

            expect(contextPolicy.markCalendarSeen).toHaveBeenCalledWith('user-1', delta);
            expect(contextPolicy.healthNote).toHaveBeenCalledTimes(1);
            expect(contextPolicy.markHealthSeen).toHaveBeenCalledTimes(1);
            expect(contextPolicy.markHealthSeen).toHaveBeenCalledWith(note);
        });

        it('does not mark the calendar or health seen for a withdrawn turn', async () => {
            coordinator.handleMessage(makeContext({ messageId: 'msg-2' }), makeDiscordMessage('chan-1', 'msg-2', 'held'));
            await flush();
            coordinator.handleMessage(makeContext({ messageId: 'msg-3', content: 'third' }), makeDiscordMessage('chan-1', 'msg-3', 'third'));
            jest.advanceTimersByTime(100);
            await flush();

            expect(contextPolicy.markCalendarSeen).not.toHaveBeenCalled();
            expect(contextPolicy.markHealthSeen).not.toHaveBeenCalled();
        });

        it('shows a service change again when the only turn that carried it was withdrawn while a turn in another channel settled (#244)', async () => {
            const healthRegistry = makeHealthRegistry();
            const setEmail = (state: 'online' | 'offline'): void => {
                jest.spyOn(healthRegistry, 'getAll').mockReturnValue(Object.fromEntries(serviceNameSchema.options.map(name => [
                    name, makeHealthEntry({ state: name === 'email' ? state : 'online' }),
                ])) as Record<ServiceName, ServiceHealthEntry>);
                jest.spyOn(healthRegistry, 'buildStatusSummary').mockReturnValue(state === 'offline' ? 'Email is offline.' : undefined);
            };
            const { healthNote, markHealthSeen } = createContextPolicy({
                now: () => Date.now(), contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda: jest.fn() }, healthRegistry,
            });
            contextPolicy = makeContextPolicy({ healthNote, markHealthSeen });
            coordinator.setProcessor(createConductorProcessor({ conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger }));
            const send = async (channel: string): Promise<string> => {
                const messageId = `msg-${channel}`;
                coordinator.handleMessage(makeContext({ messageId, channelId: createChannelId(channel) }), makeDiscordMessage(channel, messageId, 'hello'));
                await flush();
                return conductor.submitCalls.at(-1)!.envelope.text;
            };

            setEmail('online');
            expect(await send('chan-a')).not.toContain('[Service health]');
            setEmail('offline');
            expect(await send('chan-b')).toContain('[Service health]\nEmail is offline.');
            conductor.settleOldest();
            await flush();
            conductor.settleOldestWith(envelopeId => ({
                status: 'withdrawn', envelopeId, response: null, sessionId: undefined, contextUsagePercent: 3, cancellationSource: 'caller_signal',
            }));
            await flush();

            expect(await send('chan-c')).toContain('[Service health]\nEmail is offline.');
        });
    });

    it('resolves the author\'s stored timezone through resolveTimezone\'s fallback for the envelope stamp', async () => {
        contextBuilder = makeContextBuilder({ loadUserTimezone: jest.fn(() => Promise.resolve('Europe/London')) });
        const londonProcessor = createConductorProcessor({
            conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        coordinator.setProcessor(londonProcessor);

        coordinator.handleMessage(makeContext({ userId: createUserId('user-42') }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();

        expect(contextBuilder.loadUserTimezone).toHaveBeenCalledWith('user-42');
        expect(resolveTimezone).toHaveBeenCalledWith('Europe/London');
    });

    it('renders the envelope stamp and time header in the author\'s stored zone, not the server zone (folded gap 1)', async () => {
        contextBuilder = makeContextBuilder({ loadUserTimezone: jest.fn(() => Promise.resolve('Europe/London')) });
        const londonProcessor = createConductorProcessor({
            conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        coordinator.setProcessor(londonProcessor);

        coordinator.handleMessage(makeContext({ userId: createUserId('user-42') }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();

        const expectedStamp = formatEnvelopeStamp(new Date(1000), 'Europe/London');
        const expectedTimeHeader = formatTimeHeader('Europe/London');
        const text = conductor.submitCalls[0].envelope.text;
        expect(text).toContain(expectedStamp);
        expect(text).toContain(expectedTimeHeader);
        // Distinguishing check: the server-zone fallback resolveTimezone(undefined) would resolve
        // is asserted NOT to have been passed to resolveTimezone at all in this scenario.
        expect(resolveTimezone).not.toHaveBeenCalledWith(undefined);
    });

    it('takes the envelope\'s time header from an injected provider, called with the resolved zone (session-peers block 4)', async () => {
        contextBuilder = makeContextBuilder({ loadUserTimezone: jest.fn(() => Promise.resolve('Europe/London')) });
        const timeHeader = jest.fn((_userTimezone?: string) => '## Current Time\n- Perch: idle');
        const ambientProcessor = createConductorProcessor({
            conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger, timeHeader,
        });
        coordinator.setProcessor(ambientProcessor);

        coordinator.handleMessage(makeContext({ userId: createUserId('user-42') }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();

        expect(timeHeader).toHaveBeenCalledWith('Europe/London');
        expect(conductor.submitCalls[0].envelope.text).toContain('- Perch: idle');
    });

    it('passes a non-empty user memory block through to buildDiscordEnvelope verbatim', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        contextBuilder = makeContextBuilder({ loadUserMemories: jest.fn(() => Promise.resolve('Craig likes TypeScript.')) });
        const processorWithMemories = createConductorProcessor({
            conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        coordinator.setProcessor(processorWithMemories);

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ userMemoryBlock: 'Craig likes TypeScript.' }));
    });

    it('passes userMemoryBlock as undefined — never the empty string itself — when loadUserMemories resolves ""', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        // makeContextBuilder's default loadUserMemories already resolves ''.
        const processorEmptyMemory = createConductorProcessor({
            conductor, contextPolicy, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        coordinator.setProcessor(processorEmptyMemory);

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ userMemoryBlock: undefined }));
    });

    it('unsubscribes from the turn stream once submit resolves', async () => {
        const unsubscribeSpies: ReturnType<typeof jest.fn>[] = [];
        const originalSubscribeTurn = conductor.subscribeTurn.bind(conductor);
        jest.spyOn(conductor, 'subscribeTurn').mockImplementation((handler) => {
            const realUnsubscribe = originalSubscribeTurn(handler);
            const wrapped = jest.fn(realUnsubscribe);
            unsubscribeSpies.push(wrapped);
            return wrapped;
        });

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        await flush();

        expect(unsubscribeSpies).toHaveLength(1);
        expect(unsubscribeSpies[0]).not.toHaveBeenCalled();

        conductor.settleOldest();
        await flush();

        expect(unsubscribeSpies[0]).toHaveBeenCalledTimes(1);
    });

    it('unsubscribes from the turn stream even when submit rejects', async () => {
        const unsubscribeSpies: ReturnType<typeof jest.fn>[] = [];
        const originalSubscribeTurn = conductor.subscribeTurn.bind(conductor);
        jest.spyOn(conductor, 'subscribeTurn').mockImplementation((handler) => {
            const realUnsubscribe = originalSubscribeTurn(handler);
            const wrapped = jest.fn(realUnsubscribe);
            unsubscribeSpies.push(wrapped);
            return wrapped;
        });

        const submitError = new Error('conductor exploded');
        jest.spyOn(conductor, 'submit').mockImplementation(() => Promise.reject(submitError));

        const resultPromise = processor([makeContext({ messageId: 'msg-1' })], null, new AbortController().signal);

        await expect(resultPromise).rejects.toThrow('conductor exploded');

        expect(unsubscribeSpies).toHaveLength(1);
        expect(unsubscribeSpies[0]).toHaveBeenCalledTimes(1);
    });
});
