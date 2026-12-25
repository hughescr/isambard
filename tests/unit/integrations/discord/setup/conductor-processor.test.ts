/**
 * Behavioural tests for {@link createConductorProcessor} (P9): bridges the long-lived
 * conversation conductor onto Discord's `MessageProcessor` contract. Uses a hand-rolled fake
 * {@link Conductor} (this module's own contract, not P7's) driving the REAL
 * {@link MessageCoordinator} under fake timers, so the coordinator's own debounce/interrupt/
 * requeue behaviour is exercised exactly as production wires it.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Message } from 'discord.js';
import { flushMicrotasks } from '../../../../helpers/event-loop';
import { FakeClock } from '../../../../helpers/fake-clock';
import { makeHealthEntry, makeHealthRegistry } from '../../../../helpers/fake-health-registry';
import { FakeJournal } from '../../../../helpers/fake-journal';
import { fakeQueryFn, type FakeQuery } from '../../../../helpers/fake-query';
import { FakeResumeStore } from '../../../../helpers/fake-resume-store';
import * as frames from '../../../../helpers/sdk-frames';
import * as agentModule from '@/agent';
import {
    type CalendarService, type Conductor, type ConductorStatus, type ContextBuilder, type ContextPolicy, type EventsDelta, type StateTopSetDelta, type StateTopSetRead, type StreamProgress, type SubmitOptions, type TurnResult, createContextBuilder, createContextPolicy, formatTimeHeader
} from '@/agent';
import type { Envelope } from '@/agent/session/types';
import { retryConfigSchema } from '@/config/retry-config';
import { sessionConfigSchema } from '@/config/schemas';
import type { CalendarEvent } from '@/integrations/caldav';
import { MessageCoordinator, type ProcessResult } from '@/integrations/discord/message-coordinator';
import * as attachmentProcessingModule from '@/integrations/discord/setup/attachment-processing';
import { createConductorProcessor, type DiscordEnvelopeDeps } from '@/integrations/discord/setup/conductor-processor';
import type { ResolvedDiscordNames } from '@/integrations/discord/setup/discord-envelope-provider';
import { createChannelId, createGuildId, createUserId, type DiscordMessageContext } from '@/integrations/discord/types';
import { serviceNameSchema, type ServiceHealthEntry, type ServiceName } from '@/services/types';
import type { MemoryToolBackend } from '@/storage';
import { formatEnvelopeStamp, type FetchedImage } from '@/utils';

/** A hand-rolled fake `Conductor`: `submit` never resolves on its own — tests settle it explicitly
 * via `settleOldest`/`settleByEnvelopeId`, or let the caller's own `signal` abort it (mirroring
 * the real conductor's withdraw contract). */
class FakeConductor implements Conductor {
    readonly submitCalls:     { envelope: Envelope, options: SubmitOptions }[] = [];
    private readonly pending: { envelope: Envelope, resolve: (result: TurnResult) => void }[] = [];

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

    subscribeTurn = (): (() => void) => { throw new Error('FakeConductor.subscribeTurn is unused by conductor-processor.ts'); };
    open = (): ReturnType<Conductor['open']> => Promise.resolve({ sessionId: 'sess-1', resumed: false, lostTasks: [] });
    appendWithoutTurn = (): boolean => { throw new Error('FakeConductor.appendWithoutTurn is unused by conductor-processor.ts'); };
    requestReopen = (): void => { throw new Error('FakeConductor.requestReopen is unused by conductor-processor.ts'); };
    adoptWakeTurn = (): void => { throw new Error('FakeConductor.adoptWakeTurn is unused by conductor-processor.ts'); };

    adoptPeerTurn = (): void => { throw new Error('FakeConductor.adoptPeerTurn is unused by conductor-processor.ts'); };
    deliver = (): Promise<never> => Promise.reject(new Error('FakeConductor.deliver is unused by conductor-processor.ts'));
    interruptCurrent = (): Promise<void> => Promise.resolve();
    status = (): ConductorStatus => ({
        role: 'conversation', sessionId: 'sess-1', lifecycle: 'open', queueLength: this.pending.length, turn: null, turnAhead: null,
    });

    shutdown = (): Promise<void> => Promise.resolve();

    compactionStarted = (): void => { throw new Error('FakeConductor.compactionStarted is unused by conductor-processor.ts'); };
    compactionCompleted = (): void => { throw new Error('FakeConductor.compactionCompleted is unused by conductor-processor.ts'); };
}

/** What an interrupted turn had done. */
const PARTIAL_WORK: StreamProgress = { thinking: '', text: 'partial reply', pendingToolUse: null };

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
        calendarAgenda:         jest.fn(() => Promise.resolve(undefined)),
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
    const channelList = jest.fn(() => Promise.resolve(['general', 'random']));
    return { resolveNames, channelList, ...overrides };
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
            conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        coordinator = new MessageCoordinator({ debounceMs: 100, processor: (...args) => processor(...args) });
    });

    afterEach(() => {
        jest.restoreAllMocks();
        coordinator.stop();
        jest.useRealTimers();
    });

    it('submits one envelope naming the resolved channel/author, and injects the user memory block on first contact', async () => {
        coordinator.handleMessage(makeContext(), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        flushMicrotasks();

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
        flushMicrotasks();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({
            now,
            messages: [{ messageId: 'source-msg', content: 'source text' }],
        }));
    });

    const image = (filename: string): FetchedImage => ({ filename, mediaType: 'image/png', base64Data: 'AA==', originalSize: 2, width: 3, height: 4 });

    it.each<{ name: string, isDM: boolean, attached: attachmentProcessingModule.ProcessedAttachments[], where: string, additions: string[] }>([
        { name: 'in a server, without images', isDM: false, attached: [{ images: [], contentAdditions: [] }, { images: [], contentAdditions: [] }], where: '#general (My Guild)', additions: ['', ''] },
        {
            name:      'in a direct message, with images and files, each noted after its own message',
            isDM:      true,
            where:     'DM',
            attached:  [{ images: [image('a.png')], contentAdditions: ['[Attached file: a.txt]'] }, { images: [image('b.png'), image('c.png')], contentAdditions: ['[Image fetch failed: big.png - timeout]', '[Attached file: b.txt]'] }],
            additions: ['\n\n[Attached file: a.txt]', '\n\n[Image fetch failed: big.png - timeout]\n[Attached file: b.txt]'],
        },
    ])('puts a whole batch $name into one envelope that belongs to the first message', async ({ isDM, attached, where, additions }) => {
        const processSpy = jest.spyOn(attachmentProcessingModule, 'processAttachments').mockResolvedValueOnce(attached[0]).mockResolvedValueOnce(attached[1]);
        const batch = [
            makeContext({ messageId: 'msg-1', userId: createUserId('user-first'), username: 'ann', content: '  padded first \n' }),
            makeContext({ messageId: 'msg-2', userId: createUserId('user-second'), username: 'bob', content: ' second  ' }),
        ];
        processor = createConductorProcessor({
            conductor, contextPolicy, timeHeader:       zone => `the time in ${zone}`, contextBuilder, resolveTimezone, logger,
            envelopeProvider: makeEnvelopeProvider({ resolveNames: context => Promise.resolve({ channelName: 'general', guildName: isDM ? undefined : 'My Guild', authorName: context.username!, isDM }) }),
        });

        void processor(batch, null, new AbortController().signal);
        flushMicrotasks();

        expect(processSpy.mock.calls).toEqual(batch.map(context => [context]));
        expect(conductor.submitCalls.map(({ envelope }) => envelope)).toEqual([{
            id:   expect.any(String) as string,
            mode: 'query',
            kind: 'discord',
            text: `[DISCORD ${where} · ${formatEnvelopeStamp(new Date(1000), 'America/Los_Angeles')} · @ann · channelId=chan-1 · authorId=user-first · messageIds=[msg-1]]`
              + `\n\nthe time in America/Los_Angeles\n\n[Channels]\ngeneral\nrandom\n\n  padded first \n${additions[0]}\n\n second  ${additions[1]}`,
            images:       attached.flatMap(message => message.images),
            channelId:    createChannelId('chan-1'),
            authorId:     createUserId('user-first'),
            origin:       { role: 'human', platform: 'discord' },
            createdAt:    new Date(1000),
            synopsisSeed: `  padded first \n${additions[0]}\n\n second  ${additions[1]}`,
        }]);
        expect(conductor.submitCalls[0].options.requestingChannelId).toBe(createChannelId('chan-1'));
    });

    it('debounce-interrupts a held envelope into exactly one merged resubmission — no duplicate submit', async () => {
        coordinator.handleMessage(makeContext({ messageId: 'msg-A1', content: 'first' }), makeDiscordMessage('chan-1', 'msg-A1', 'first'));
        flushMicrotasks();
        expect(conductor.submitCalls).toHaveLength(1);

        // A2 arrives while A1 is still held by the fake conductor (never settled) — queued, not
        // interrupted yet (debounce has not expired).
        coordinator.handleMessage(makeContext({ messageId: 'msg-A2', content: 'second' }), makeDiscordMessage('chan-1', 'msg-A2', 'second'));
        expect(conductor.submitCalls).toHaveLength(1);

        // Debounce expires: the coordinator aborts A1's signal, which the fake conductor resolves
        // as withdrawn, and the coordinator immediately resubmits A1+A2 merged into one call.
        jest.advanceTimersByTime(100);
        flushMicrotasks();

        expect(conductor.submitCalls).toHaveLength(2);
        expect(conductor.submitCalls[1].envelope.text).toContain('first');
        expect(conductor.submitCalls[1].envelope.text).toContain('second');

        conductor.settleOldest();
        flushMicrotasks();

        expect(conductor.submitCalls).toHaveLength(2);
    });

    /** Runs the processor on the real conductor, whose session is open. `instances` are the sessions of the fake SDK, oldest first. */
    async function openRealConductor(): Promise<{ real: Conductor, clock: FakeClock, instances: FakeQuery[] }> {
        const { queryFn, instances } = fakeQueryFn();
        const clock = new FakeClock(0);
        const real = agentModule.createConductor({
            role:         'conversation',
            queryFn,
            buildOptions: () => ({}),
            clock,
            ledgerStore:  agentModule.createLedgerStore('conversation', { logger }),
            config:       sessionConfigSchema.parse({}),
            retryPolicy:  retryConfigSchema.parse({}).claude,
            journal:      new FakeJournal(),
            resumeStore:  new FakeResumeStore(),
            logger,
        });
        const opened = real.open();
        flushMicrotasks();
        instances[0].emit(frames.init('sess-1'));
        await opened;
        processor = createConductorProcessor({ conductor: real, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger });
        return { real, clock, instances };
    }

    describe('with the real conductor, what the next prompt says about an interrupted message', () => {
        const COMPOSING = '[You were composing this response:]';

        let clock: FakeClock;
        let instances: FakeQuery[];

        beforeEach(async () => {
            ({ clock, instances } = await openRealConductor());
        });

        async function say(content: string, channelId = 'chan-1'): Promise<void> {
            coordinator.handleMessage(makeContext({ channelId: createChannelId(channelId), messageId: `msg-${content}`, content }), makeDiscordMessage(channelId, `msg-${content}`, content));
            flushMicrotasks();
        }

        /** A newer message that interrupts the one that runs or waits, once the debounce has expired. */
        async function interruptWith(content: string): Promise<void> {
            await say(content);
            jest.advanceTimersByTime(100);
            flushMicrotasks();
        }

        /** Sends `frame` from the newest session. */
        async function emit(frame: SDKMessage): Promise<void> {
            instances.at(-1)!.emit(frame);
            flushMicrotasks();
        }

        /** Ends the running attempt with an error that the conductor tries again after a wait. */
        async function failAttempt(): Promise<void> {
            await emit(frames.resultSuccess({ is_error: true, result: 'overloaded', api_error_status: 529 }));
        }

        /** The text of each prompt that the newest session was sent, without the opening one. */
        function prompts(): string[] {
            return instances.at(-1)!.consumedPrompts.slice(1).map(({ message }) => (message.content as { text: string }[])[0].text);
        }

        it('nothing, after an interrupt before the first word', async () => {
            await say('first');
            await interruptWith('second');
            await emit(frames.resultInterrupted());

            expect(prompts()).toHaveLength(2);
            expect(prompts()[1]).toContain('first\n\nsecond');
            expect(prompts()[1]).not.toContain('[RESUME NOTE]');
        });

        it('the tool, after an interrupt that follows a tool call', async () => {
            await say('first');
            await emit(frames.assistantToolUse('Bash', {}, 'tool-1'));
            await interruptWith('second');
            await emit(frames.resultInterrupted());

            expect(prompts()).toHaveLength(2);
            expect(prompts()[1]).toContain('[RESUME NOTE]\n\n[You were about to use tool "Bash"');
            expect(prompts()[1]).not.toContain(COMPOSING);
        });

        it('the work of the first attempt, when its retry is withdrawn before it starts', async () => {
            await say('first');
            await emit(frames.assistantText('hello, I was'));
            await failAttempt();
            await interruptWith('second');

            expect(prompts()).toHaveLength(2);
            expect(prompts()[1]).toContain('first\n\nsecond');
            expect(prompts()[1]).toContain(`${COMPOSING}\nhello, I was`);
        });

        it('the work of the first attempt, when its retry is interrupted before it wrote anything', async () => {
            await say('first');
            await emit(frames.assistantText('hello, I was'));
            await failAttempt();
            clock.advance(60_000);
            flushMicrotasks();
            await interruptWith('second');
            await emit(frames.resultInterrupted());

            expect(prompts()).toHaveLength(3);
            expect(prompts()[2]).toContain('first\n\nsecond');
            expect(prompts()[2]).toContain(`${COMPOSING}\nhello, I was`);
        });

        it('the work, when an empty message followed it', async () => {
            await say('first');
            await emit(frames.assistantText('all done'));
            await emit(frames.assistantText(''));
            await interruptWith('second');
            await emit(frames.resultInterrupted());

            expect(prompts()).toHaveLength(2);
            expect(prompts()[1]).toContain(`${COMPOSING}\nall done`);
        });

        it('the work of the retry and not that of the first attempt, when an empty message followed it', async () => {
            await say('first');
            await emit(frames.assistantToolUse('Bash', {}, 'tool-1'));
            await failAttempt();
            clock.advance(60_000);
            flushMicrotasks();
            await emit(frames.assistantText('all done'));
            await emit(frames.assistantText(''));
            await interruptWith('second');
            await emit(frames.resultInterrupted());

            expect(prompts()).toHaveLength(3);
            expect(prompts()[2]).toContain(`${COMPOSING}\nall done`);
            expect(prompts()[2]).not.toContain('You were about to use tool');
        });

        it('only the newest work, after two interrupts in a row', async () => {
            await say('first');
            await emit(frames.assistantText('answer one'));
            await interruptWith('second');
            await emit(frames.resultInterrupted());
            await emit(frames.assistantText('answer two'));
            await interruptWith('third');
            await emit(frames.resultInterrupted());

            expect(prompts()).toHaveLength(3);
            expect(prompts()[1]).toContain(`${COMPOSING}\nanswer one`);
            expect(prompts()[2]).toContain('first\n\nsecond\n\nthird');
            expect(prompts()[2]).toContain(`${COMPOSING}\nanswer two`);
            expect(prompts()[2]).not.toContain('answer one');
        });

        it('the work in the lost session, when the message is withdrawn while the session is replaced', async () => {
            await say('first');
            await emit(frames.assistantText('hello, I was'));
            instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            await interruptWith('second');
            await emit(frames.init('sess-1'));

            expect(instances).toHaveLength(2);
            expect(prompts()).toHaveLength(1);
            expect(prompts()[0]).toContain('first\n\nsecond');
            expect(prompts()[0]).toContain(`${COMPOSING}\nhello, I was`);
        });

        it('the work in the lost session, when the message is interrupted on the replacement before it wrote anything', async () => {
            await say('first');
            await emit(frames.assistantText('hello, I was'));
            instances[0].fail(new Error('worker crashed'));
            flushMicrotasks();
            await emit(frames.init('sess-1'));
            await interruptWith('second');
            await emit(frames.resultInterrupted());

            expect(instances).toHaveLength(2);
            expect(prompts()).toHaveLength(2);
            expect(prompts()[1]).toContain('first\n\nsecond');
            expect(prompts()[1]).toContain(`${COMPOSING}\nhello, I was`);
        });

        it('the work of the first run, when the second run is withdrawn behind the turn of another channel', async () => {
            await say('first');
            await emit(frames.assistantText('hello, I was'));
            await say('other', 'chan-B');
            await interruptWith('second');
            await emit(frames.resultInterrupted());
            await interruptWith('third');
            await emit(frames.resultSuccess({ result: 'reply for B' }));

            expect(prompts()).toHaveLength(3);
            expect(prompts()[1]).toContain('other');
            expect(prompts()[2]).toContain('first\n\nsecond\n\nthird');
            expect(prompts()[2]).toContain(`${COMPOSING}\nhello, I was`);
        });

        it('nothing that a subagent wrote', async () => {
            await say('first');
            await emit(frames.assistantText('I will ask a helper'));
            await emit(frames.assistantText('the words of the helper', { parent_tool_use_id: 'tool-1' }));
            await emit(frames.init('sess-1'));
            await interruptWith('second');
            await emit(frames.resultInterrupted());

            expect(prompts()).toHaveLength(2);
            expect(prompts()[1]).toContain(`${COMPOSING}\nI will ask a helper`);
            expect(prompts()[1]).not.toContain('the words of the helper');
        });

        it('nothing of the reply for another channel, behind which the message waited', async () => {
            await say('other', 'chan-B');
            await emit(frames.assistantText('private reply for B'));
            await say('first');
            await interruptWith('second');
            await emit(frames.resultSuccess({ result: 'private reply for B' }));

            expect(prompts()).toHaveLength(2);
            expect(prompts()[1]).toContain('first\n\nsecond');
            expect(prompts()[1]).not.toContain('private reply for B');
            expect(prompts()[1]).not.toContain('[RESUME NOTE]');
        });
    });

    describe('with the real conductor, when a message is interrupted behind the turn of a background task', () => {
        /** The next prompt of the channel, after a follow-up aborted the first message, whose turn had written `ownText`. */
        async function promptAfterInterrupt(announced: boolean, ownText?: string): Promise<string> {
            const { real, instances: [sdk] } = await openRealConductor();

            coordinator.handleMessage(makeContext({ messageId: 'msg-H' }), makeDiscordMessage('chan-1', 'msg-H', 'first'));
            flushMicrotasks();
            if(announced) {
                real.adoptWakeTurn({ taskId: 'task-a', toolUseId: 'tool-a', summary: 'task a finished' });
            }
            sdk.emit(frames.init('sess-1'));
            sdk.emit(frames.assistantText('private reply for A'));
            sdk.emit(frames.resultSuccess({ result: 'private reply for A', ...frames.taskOrigin('run-a') }));
            flushMicrotasks();
            const echo = frames.echoOf(sdk.consumedPrompts[1]);
            sdk.emit({ ...frames.init('sess-1'), ...echo });
            if(ownText !== undefined) {
                sdk.emit(frames.assistantText(ownText, echo));
            }
            flushMicrotasks();
            coordinator.handleMessage(makeContext({ messageId: 'msg-F', content: 'second' }), makeDiscordMessage('chan-1', 'msg-F', 'second'));
            jest.advanceTimersByTime(100);
            flushMicrotasks();
            sdk.emit(frames.resultInterrupted(echo));
            flushMicrotasks();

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
        flushMicrotasks();

        expect(conductor.submitCalls[0].envelope.text).not.toContain('[RESUME NOTE]');
    });

    it('processing an empty context batch directly returns a null response with no submit, and warns', async () => {
        const result = await processor([], null, new AbortController().signal);

        expect(result).toEqual({ response: null, wasInterrupted: false });
        expect(conductor.submitCalls).toHaveLength(0);
        expect(logger.warn).toHaveBeenCalledWith('createConductorProcessor: processor called with an empty context batch');
    });

    it.each<[TurnResult['status'], (envelopeId: string) => TurnResult, ProcessResult]>([
        ['completed', envelopeId => ({
            status: 'completed', envelopeId, response: 'ok', sessionId: 'sess-1', contextUsagePercent: 0,
        }), { response: 'ok', wasInterrupted: false, partialWork: undefined }],
        ['failed', envelopeId => ({
            status: 'failed', envelopeId, response: null, sessionId: 'sess-1', contextUsagePercent: 0, error: new Error('turn failed'),
        }), { response: null, wasInterrupted: false, partialWork: undefined }],
        ['interrupted', envelopeId => ({
            status: 'interrupted', envelopeId, response: null, sessionId: 'sess-1', contextUsagePercent: 0, partialWork: PARTIAL_WORK, cancellationSource: 'human_preempt',
        }), { response: null, wasInterrupted: true, partialWork: PARTIAL_WORK }],
        ['interrupted', envelopeId => ({
            status: 'interrupted', envelopeId, response: null, sessionId: 'sess-1', contextUsagePercent: 0, partialWork: undefined, cancellationSource: 'human_preempt',
        }), { response: null, wasInterrupted: true, partialWork: undefined }],
        ['withdrawn', envelopeId => ({
            status: 'withdrawn', envelopeId, response: null, sessionId: 'sess-1', contextUsagePercent: 0, partialWork: PARTIAL_WORK, cancellationSource: 'caller_signal',
        }), { response: null, wasInterrupted: true, partialWork: PARTIAL_WORK }],
    ])('maps a %s TurnResult onto the ProcessResult, without the earlier work that its prompt told of', async (_status, build, expected) => {
        const earlier = { partialWork: { ...PARTIAL_WORK, text: 'from an earlier run' } };
        const resultPromise = processor([makeContext({ messageId: 'msg-1' })], earlier, new AbortController().signal);
        flushMicrotasks();
        const envelope = conductor.settleOldestWith(build);

        await expect(resultPromise).resolves.toEqual({ ...expected, envelopeId: envelope.id });
    });

    it.each<[string, (envelopeId: string) => TurnResult]>([
        ['failed', envelopeId => ({
            status: 'failed', envelopeId, response: null, sessionId: 'sess-1', contextUsagePercent: 0, error: new Error('turn failed'),
        })],
        ['interrupted', envelopeId => ({
            status: 'interrupted', envelopeId, response: null, sessionId: 'sess-1', contextUsagePercent: 0, partialWork: PARTIAL_WORK, cancellationSource: 'human_preempt',
        })],
    ])('still marks events seen and the memory block injected for a %s turn (only a withdrawn one never reached the SDK)', async (_status, build) => {
        const resultPromise = processor([makeContext({ messageId: 'msg-1' })], null, new AbortController().signal);
        flushMicrotasks();
        conductor.settleOldestWith(build);
        await resultPromise;

        expect(contextPolicy.markEventsSeen).toHaveBeenCalledTimes(1);
        expect(contextPolicy.markInjected).toHaveBeenCalledTimes(1);
    });

    it('logs contextUsagePercent on every settled result, including a withdrawn one', async () => {
        coordinator.handleMessage(makeContext({ messageId: 'msg-A1' }), makeDiscordMessage('chan-1', 'msg-A1', 'first'));
        flushMicrotasks();
        conductor.settleOldest({ contextUsagePercent: 17 });
        flushMicrotasks();

        expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ contextUsagePercent: 17, status: 'completed' }), 'Conductor turn settled');

        logger.info.mockClear();

        coordinator.handleMessage(makeContext({ messageId: 'msg-B1' }), makeDiscordMessage('chan-1', 'msg-B1', 'held'));
        flushMicrotasks();
        coordinator.handleMessage(makeContext({ messageId: 'msg-B2', content: 'second' }), makeDiscordMessage('chan-1', 'msg-B2', 'second'));
        jest.advanceTimersByTime(100);
        flushMicrotasks();

        expect(logger.info).toHaveBeenCalledWith(expect.objectContaining({ contextUsagePercent: 3, status: 'withdrawn' }), 'Conductor turn settled');
    });

    it('marks the memory block injected (with the loaded block, R1 fingerprint contract), and still marks events seen for a completed turn', async () => {
        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        flushMicrotasks();
        expect(contextBuilder.loadUserMemories).toHaveBeenCalledWith('user-1');

        conductor.settleOldest();
        flushMicrotasks();
        expect(contextPolicy.markInjected).toHaveBeenCalledTimes(1);
        expect(contextPolicy.markInjected).toHaveBeenCalledWith('user-1', '');
        expect(contextPolicy.markEventsSeen).toHaveBeenCalledTimes(1);
    });

    it('still loads the memory block and marks it injected (with the loaded block) even when shouldInjectUserMemory returned false — R1 loads the block on every message regardless of the injection decision', async () => {
        contextPolicy = makeContextPolicy({ shouldInjectUserMemory: jest.fn(() => false) });
        const noInjectProcessor = createConductorProcessor({
            conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        processor = noInjectProcessor;

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        flushMicrotasks();
        expect(contextBuilder.loadUserMemories).toHaveBeenCalledWith('user-1');

        conductor.settleOldest();
        flushMicrotasks();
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
            conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        processor = statefulProcessor;

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        flushMicrotasks();
        conductor.settleOldest();
        flushMicrotasks();
        expect(buildDiscordEnvelopeSpy).toHaveBeenNthCalledWith(1, expect.objectContaining({ userMemoryBlock: firstBlock }));

        coordinator.handleMessage(makeContext({ messageId: 'msg-2' }), makeDiscordMessage('chan-1', 'msg-2', 'hello again'));
        flushMicrotasks();
        conductor.settleOldest();
        flushMicrotasks();
        expect(buildDiscordEnvelopeSpy).toHaveBeenNthCalledWith(2, expect.objectContaining({ userMemoryBlock: undefined }));

        loadUserMemories.mockImplementation(() => Promise.resolve(changedBlock));
        coordinator.handleMessage(makeContext({ messageId: 'msg-3' }), makeDiscordMessage('chan-1', 'msg-3', 'hello once more'));
        flushMicrotasks();
        conductor.settleOldest();
        flushMicrotasks();
        expect(buildDiscordEnvelopeSpy).toHaveBeenNthCalledWith(3, expect.objectContaining({ userMemoryBlock: changedBlock }));
    });

    it('skips both context-policy marks for a withdrawn turn', async () => {
        coordinator.handleMessage(makeContext({ messageId: 'msg-2' }), makeDiscordMessage('chan-1', 'msg-2', 'held'));
        flushMicrotasks();
        coordinator.handleMessage(makeContext({ messageId: 'msg-3', content: 'third' }), makeDiscordMessage('chan-1', 'msg-3', 'third'));
        jest.advanceTimersByTime(100);
        flushMicrotasks();

        expect(contextPolicy.markInjected).not.toHaveBeenCalled();
        expect(contextPolicy.markEventsSeen).not.toHaveBeenCalled();
    });

    it('passes newEvents as undefined to buildDiscordEnvelope when eventsDelta() resolves an empty array', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        // makeContextPolicy's default eventsDelta already resolves [].

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        flushMicrotasks();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ newEvents: undefined }));
    });

    it('passes newEvents through to buildDiscordEnvelope verbatim when eventsDelta() resolves a non-empty array', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        const events = ['- event one', '- event two'];
        contextPolicy = makeContextPolicy({ eventsDelta: jest.fn(() => Promise.resolve(eventsDeltaOf(events))) });
        const eventsProcessor = createConductorProcessor({
            conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        processor = eventsProcessor;

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        flushMicrotasks();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ newEvents: events }));
    });

    it('passes a singleton event delta through to the envelope', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        const events = ['- one new event'];
        contextPolicy = makeContextPolicy({ eventsDelta: jest.fn(() => Promise.resolve(eventsDeltaOf(events))) });
        processor = createConductorProcessor({
            conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });

        coordinator.handleMessage(makeContext(), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        flushMicrotasks();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ newEvents: events }));
    });

    it('passes channelList as undefined to buildDiscordEnvelope when the resolved channel list is empty', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        envelopeProvider = makeEnvelopeProvider({ channelList: jest.fn(() => Promise.resolve([])) });
        const emptyChannelsProcessor = createConductorProcessor({
            conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        processor = emptyChannelsProcessor;

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        flushMicrotasks();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ channelList: undefined }));
    });

    it('joins a non-empty channel list with a newline before passing it to buildDiscordEnvelope', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        // makeEnvelopeProvider's default channelList() already resolves ['general', 'random'].

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        flushMicrotasks();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ channelList: 'general\nrandom' }));
    });

    it('includes a singleton resolved channel list in the envelope', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        envelopeProvider = makeEnvelopeProvider({ channelList: jest.fn(() => Promise.resolve(['general'])) });
        processor = createConductorProcessor({
            conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });

        coordinator.handleMessage(makeContext(), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        flushMicrotasks();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ channelList: 'general' }));
    });

    it('fetches stateTopSetDelta() alongside eventsDelta() and passes its resolved value through to buildDiscordEnvelope\'s stateChanged param', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        const delta = { added: ['state/one'], removed: ['state/two'], changed: ['state/three'] };
        contextPolicy = makeContextPolicy({ stateTopSetDelta: jest.fn(() => Promise.resolve(stateReadOf(delta))) });
        const stateChangedProcessor = createConductorProcessor({
            conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        processor = stateChangedProcessor;

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        flushMicrotasks();

        expect(contextPolicy.stateTopSetDelta).toHaveBeenCalledTimes(1);
        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ stateChanged: delta }));
    });

    it('passes stateChanged as undefined to buildDiscordEnvelope when all three delta lists are empty', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        flushMicrotasks();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ stateChanged: undefined }));
    });

    it('marks exactly what the envelope\'s reads covered as seen for a completed (non-withdrawn) turn', async () => {
        const stateRead = stateReadOf({ added: [], removed: [], changed: [] });
        contextPolicy = makeContextPolicy({ stateTopSetDelta: jest.fn(() => Promise.resolve(stateRead)) });
        processor = createConductorProcessor({
            conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        flushMicrotasks();
        expect(contextPolicy.markStateTopSetSeen).not.toHaveBeenCalled();
        conductor.settleOldest();
        flushMicrotasks();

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
            flushMicrotasks();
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
                conductor, contextPolicy: policy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger,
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
            conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        processor = addedOnlyProcessor;

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        flushMicrotasks();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ stateChanged: delta }));
    });

    it('passes stateChanged through to buildDiscordEnvelope when only removed is non-empty', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        const delta = { added: [], removed: ['state/y'], changed: [] };
        contextPolicy = makeContextPolicy({ stateTopSetDelta: jest.fn(() => Promise.resolve(stateReadOf(delta))) });
        const removedOnlyProcessor = createConductorProcessor({
            conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        processor = removedOnlyProcessor;

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        flushMicrotasks();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ stateChanged: delta }));
    });

    it('does not mark the state top set seen for a withdrawn turn', async () => {
        coordinator.handleMessage(makeContext({ messageId: 'msg-2' }), makeDiscordMessage('chan-1', 'msg-2', 'held'));
        flushMicrotasks();
        coordinator.handleMessage(makeContext({ messageId: 'msg-3', content: 'third' }), makeDiscordMessage('chan-1', 'msg-3', 'third'));
        jest.advanceTimersByTime(100);
        flushMicrotasks();

        expect(contextPolicy.markStateTopSetSeen).not.toHaveBeenCalled();
    });

    it('passes stateChanged through to buildDiscordEnvelope when only one of the three delta lists is non-empty', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        const delta = { added: [], removed: [], changed: ['state/x'] };
        contextPolicy = makeContextPolicy({ stateTopSetDelta: jest.fn(() => Promise.resolve(stateReadOf(delta))) });
        const singleChangeProcessor = createConductorProcessor({
            conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        processor = singleChangeProcessor;

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        flushMicrotasks();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ stateChanged: delta }));
    });

    describe('Q12: calendar agenda and health note wiring', () => {
        function makeCalendarEvent(overrides: Partial<CalendarEvent> = {}): CalendarEvent {
            return {
                uid:           'evt-1',
                summary:       'Team sync',
                time:          { kind: 'timed', start: new Date('2026-09-04T16:00:00.000Z'), end: new Date('2026-09-04T17:00:00.000Z') },
                calendarLabel: 'Work',
                ...overrides,
            };
        }

        it('resolves the author\'s own timezone before calling calendarAgenda, not the server fallback', async () => {
            contextBuilder = makeContextBuilder({ loadUserTimezone: jest.fn(() => Promise.resolve('Europe/London')) });
            const calendarAgendaSpy = jest.fn(() => Promise.resolve(undefined));
            contextPolicy = makeContextPolicy({ calendarAgenda: calendarAgendaSpy });
            const londonCalendarProcessor = createConductorProcessor({
                conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger,
            });
            processor = londonCalendarProcessor;

            coordinator.handleMessage(makeContext({ userId: createUserId('user-42') }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
            flushMicrotasks();

            expect(calendarAgendaSpy).toHaveBeenCalledWith('user-42', 'Europe/London');
        });

        it('passes the agenda text and the health note through to buildDiscordEnvelope, or undefined when there are none', async () => {
            const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
            coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
            flushMicrotasks();
            expect(buildDiscordEnvelopeSpy).toHaveBeenLastCalledWith(expect.objectContaining({ calendarAgenda: undefined, healthNote: undefined }));
            conductor.settleOldest();
            flushMicrotasks();

            contextPolicy = makeContextPolicy({
                calendarAgenda: jest.fn(() => Promise.resolve({ text: 'the whole agenda', shownAgendas: new Map<string, string>() })),
                healthNote:     jest.fn(() => ({ text: 'Email is offline.', stateKey: 'email:offline:', sequence: 1 })),
            });
            processor = createConductorProcessor({ conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger });
            coordinator.handleMessage(makeContext({ messageId: 'msg-2' }), makeDiscordMessage('chan-1', 'msg-2', 'hello'));
            flushMicrotasks();
            expect(buildDiscordEnvelopeSpy).toHaveBeenLastCalledWith(expect.objectContaining({ calendarAgenda: 'the whole agenda', healthNote: 'Email is offline.' }));
        });

        const HOME_NOTE = '⚠️ Some calendars could not be read, so their events are missing from this list, not cancelled: Home (iCloud).';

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
            contextPolicy = makeContextPolicy({ calendarAgenda: realPolicy.calendarAgenda, markCalendarSeen: realPolicy.markCalendarSeen });
            processor = createConductorProcessor({ conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger });

            coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));

            flushMicrotasks();
            conductor.settleOldest();
            flushMicrotasks();
            coordinator.handleMessage(makeContext({ messageId: 'msg-2' }), makeDiscordMessage('chan-1', 'msg-2', 'again'));
            flushMicrotasks();

            const [firstText, secondText] = conductor.submitCalls.map(call => call.envelope.text);
            expect(firstText).toMatch(/\[Calendar\]\n## Calendar\n[^⚠]*Team sync/);
            expect(firstText).toContain(HOME_NOTE);
            // Same outage, nothing new: no section on the next message.
            expect(secondText).not.toContain('[Calendar]');
        });

        it('logs a warning and still sends the envelope without a calendar section when calendarAgenda rejects', async () => {
            const calendarAgendaError = new Error('CalDAV timeout');
            contextPolicy = makeContextPolicy({ calendarAgenda: jest.fn(() => Promise.reject(calendarAgendaError)) });
            const flakyCalendarProcessor = createConductorProcessor({
                conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger,
            });
            const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
            processor = flakyCalendarProcessor;

            coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
            flushMicrotasks();

            expect(conductor.submitCalls).toHaveLength(1);
            expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ calendarAgenda: undefined }));
            expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ err: calendarAgendaError }), expect.stringContaining('calendarAgenda'));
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
                const { calendarAgenda, markCalendarSeen } = createContextPolicy({
                    now: () => Date.now(), contextBuilder: { loadRecentEventsSince: jest.fn(), loadStateTopSet: jest.fn(), loadCalendarAgenda },
                });
                contextPolicy = makeContextPolicy({ calendarAgenda, markCalendarSeen });
                processor = createConductorProcessor({ conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger });
            }

            /** Sends one message from the same user in `channel` and returns the text of the envelope it submits. */
            async function send(channel: string): Promise<string> {
                const messageId = `msg-${channel}`;
                coordinator.handleMessage(makeContext({ messageId, channelId: createChannelId(channel) }), makeDiscordMessage(channel, messageId, 'hello'));
                flushMicrotasks();
                return conductor.submitCalls.at(-1)!.envelope.text;
            }

            async function withdrawOldest(): Promise<void> {
                conductor.settleOldestWith(envelopeId => ({
                    status: 'withdrawn', envelopeId, response: null, sessionId: undefined, contextUsagePercent: 3, cancellationSource: 'caller_signal',
                }));
                flushMicrotasks();
            }

            async function settleOldest(): Promise<void> {
                conductor.settleOldest();
                flushMicrotasks();
            }

            it('settling a turn does not mark an agenda that only a withdrawn turn in another channel carried', async () => {
                installCalendar(async () => complete('work'), async () => incomplete('work', 'new'));
                await send('chan-a');
                jest.advanceTimersByTime(3_600_000);
                const withNew = await send('chan-b');
                expect(withNew).toContain('new [Work]');
                expect(withNew).toContain(HOME_NOTE);
                await settleOldest();
                await withdrawOldest();

                const next = await send('chan-c');
                expect(next).toContain('new [Work]');
                expect(next).toContain(HOME_NOTE);
            });

            it('shows the whole new agenda once after a change, also when the day has become empty', async () => {
                installCalendar(async () => complete('work', 'home'), async () => complete('work'), async () => complete());
                const sendAndSettle = async (): Promise<string> => {
                    const text = await send('chan-a');
                    await settleOldest();
                    return text;
                };
                expect(await sendAndSettle()).toContain('home [Work]');
                expect(await sendAndSettle()).not.toContain('[Calendar]');

                jest.advanceTimersByTime(3_600_000);
                const afterChange = await sendAndSettle();
                expect(afterChange).toMatch(/\[Calendar\]\n## Calendar\n### [^\n]+\n- [^\n]+: work \[Work\]\n\n/);
                expect(afterChange).not.toContain('home');

                jest.advanceTimersByTime(3_600_000);
                expect(await sendAndSettle()).toContain('[Calendar]\nNo calendar events today.\n\n');
            });

            it('sends no calendar section after a failed calendarAgenda, and the whole agenda on the next turn', async () => {
                installCalendar(() => Promise.reject(new Error('unexpected')), async () => complete('work'));
                expect(await send('chan-a')).not.toContain('[Calendar]');
                await settleOldest();

                expect(await send('chan-a')).toContain('[Calendar]\n## Calendar\n');
            });
        });

        it('marks the calendar and health seen for a completed (non-withdrawn) turn', async () => {
            const agenda = { text: 'the whole agenda', shownAgendas: new Map<string, string>() };
            const note = { text: 'Email is offline.', stateKey: 'email:offline:', sequence: 1 };
            contextPolicy = makeContextPolicy({ calendarAgenda: jest.fn(() => Promise.resolve(agenda)), healthNote: jest.fn(() => note) });
            processor = createConductorProcessor({ conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger });
            coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
            flushMicrotasks();
            conductor.settleOldest();
            flushMicrotasks();

            expect(contextPolicy.markCalendarSeen).toHaveBeenCalledWith('user-1', agenda);
            expect(contextPolicy.healthNote).toHaveBeenCalledTimes(1);
            expect(contextPolicy.markHealthSeen).toHaveBeenCalledTimes(1);
            expect(contextPolicy.markHealthSeen).toHaveBeenCalledWith(note);
        });

        it('does not mark the calendar or health seen for a withdrawn turn', async () => {
            coordinator.handleMessage(makeContext({ messageId: 'msg-2' }), makeDiscordMessage('chan-1', 'msg-2', 'held'));
            flushMicrotasks();
            coordinator.handleMessage(makeContext({ messageId: 'msg-3', content: 'third' }), makeDiscordMessage('chan-1', 'msg-3', 'third'));
            jest.advanceTimersByTime(100);
            flushMicrotasks();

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
            processor = createConductorProcessor({ conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger });
            const send = async (channel: string): Promise<string> => {
                const messageId = `msg-${channel}`;
                coordinator.handleMessage(makeContext({ messageId, channelId: createChannelId(channel) }), makeDiscordMessage(channel, messageId, 'hello'));
                flushMicrotasks();
                return conductor.submitCalls.at(-1)!.envelope.text;
            };

            setEmail('online');
            expect(await send('chan-a')).not.toContain('[Service health]');
            setEmail('offline');
            expect(await send('chan-b')).toContain('[Service health]\nEmail is offline.');
            conductor.settleOldest();
            flushMicrotasks();
            conductor.settleOldestWith(envelopeId => ({
                status: 'withdrawn', envelopeId, response: null, sessionId: undefined, contextUsagePercent: 3, cancellationSource: 'caller_signal',
            }));
            flushMicrotasks();

            expect(await send('chan-c')).toContain('[Service health]\nEmail is offline.');
        });
    });

    it('resolves the author\'s stored timezone through resolveTimezone\'s fallback for the envelope stamp', async () => {
        contextBuilder = makeContextBuilder({ loadUserTimezone: jest.fn(() => Promise.resolve('Europe/London')) });
        const londonProcessor = createConductorProcessor({
            conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        processor = londonProcessor;

        coordinator.handleMessage(makeContext({ userId: createUserId('user-42') }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        flushMicrotasks();

        expect(contextBuilder.loadUserTimezone).toHaveBeenCalledWith('user-42');
        expect(resolveTimezone).toHaveBeenCalledWith('Europe/London');
    });

    it('renders the envelope stamp and time header in the author\'s stored zone, not the server zone (folded gap 1)', async () => {
        contextBuilder = makeContextBuilder({ loadUserTimezone: jest.fn(() => Promise.resolve('Europe/London')) });
        const londonProcessor = createConductorProcessor({
            conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        processor = londonProcessor;

        coordinator.handleMessage(makeContext({ userId: createUserId('user-42') }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        flushMicrotasks();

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
        processor = ambientProcessor;

        coordinator.handleMessage(makeContext({ userId: createUserId('user-42') }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        flushMicrotasks();

        expect(timeHeader).toHaveBeenCalledWith('Europe/London');
        expect(conductor.submitCalls[0].envelope.text).toContain('- Perch: idle');
    });

    it('passes a non-empty user memory block through to buildDiscordEnvelope verbatim', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        contextBuilder = makeContextBuilder({ loadUserMemories: jest.fn(() => Promise.resolve('Craig likes TypeScript.')) });
        const processorWithMemories = createConductorProcessor({
            conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        processor = processorWithMemories;

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        flushMicrotasks();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ userMemoryBlock: 'Craig likes TypeScript.' }));
    });

    it('passes userMemoryBlock as undefined — never the empty string itself — when loadUserMemories resolves ""', async () => {
        const buildDiscordEnvelopeSpy = jest.spyOn(agentModule, 'buildDiscordEnvelope');
        // makeContextBuilder's default loadUserMemories already resolves ''.
        const processorEmptyMemory = createConductorProcessor({
            conductor, contextPolicy, timeHeader: formatTimeHeader, envelopeProvider, contextBuilder, resolveTimezone, logger,
        });
        processor = processorEmptyMemory;

        coordinator.handleMessage(makeContext({ messageId: 'msg-1' }), makeDiscordMessage('chan-1', 'msg-1', 'hello'));
        flushMicrotasks();

        expect(buildDiscordEnvelopeSpy).toHaveBeenCalledWith(expect.objectContaining({ userMemoryBlock: undefined }));
    });

    it('rejects when submit rejects, and marks nothing as seen', async () => {
        const submitError = new Error('conductor exploded');
        jest.spyOn(conductor, 'submit').mockImplementation(() => Promise.reject(submitError));

        const resultPromise = processor([makeContext({ messageId: 'msg-1' })], null, new AbortController().signal);

        await expect(resultPromise).rejects.toBe(submitError);
        expect(contextPolicy.markEventsSeen).not.toHaveBeenCalled();
    });
});
