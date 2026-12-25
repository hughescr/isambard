/**
 * The way of a Discord message through `createMessageHandler` and `dispatchAdmittedMessage`.
 *
 * Each case makes a {@link scenario}, says something in it, and ends with `finish`, which passes on
 * the errors of the handler and compares everything that was logged as a warning or an error. The
 * handler catches many failures only to log them, so a broken fake shows up there as well.
 */
import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';
import type { Client, Message } from 'discord.js';
import { mockLogger, mockWithDiscordRetry, originalWithDiscordRetry } from '../../../setup';
import type { QueryEnvelope, SendOutcome, SubmitOptions, TurnResult } from '@/agent';
import { AnswerClassifier } from '@/agent/answer-classifier/classifier';
import type { ClassificationResult, MessageToClassify } from '@/agent/answer-classifier/types';
import type { PendingQuestion } from '@/agent/question-registry/types';
import { ResponseUnavailableError } from '@/errors';
import { ChannelRegistryManager } from '@/integrations/discord/channel-registry';
import { createMessageHandler, dispatchAdmittedMessage } from '@/integrations/discord/handlers';
import type { IngressGateAdmitResult } from '@/integrations/discord/ingress-gate';
import * as responseSender from '@/integrations/discord/response-sender';
import { createChannelId, createGuildId, createUserId, type DiscordMessageContext } from '@/integrations/discord/types';

type HandlerOptions = Parameters<typeof createMessageHandler>[0];

const BOT = createUserId('99');
const SERVER = createGuildId('500');
const NOW = new Date('2026-12-01T17:30:00.000Z');
const SENT_AT = '2026-12-01T17:29:58.123Z';
const SENT: SendOutcome = { kind: 'committed', disposition: 'sent', channelId: createChannelId('perch'), messageIds: ['50'] };
const UNSETTLED = { envelopeId: 'e1', channelId: 'perch', msg: 'Perch-channel response was neither sent nor queued; the next start replays the message' };
const CUT_SHORT_NOTE = '[Note from the host, not from the author: Izzy-perch began to work on this message and was cut short. Check what is already done before you repeat it.]';

const sendTyping = async (): Promise<void> => undefined;
/** A text channel has a parent too, its category, which must not be taken for the parent of a thread. */
const garden = { id: 'garden', name: 'garden-name', parentId: 'category', isThread: () => false, sendTyping };
const direct = { id: 'direct', isThread: () => false, sendTyping };
const thread = { id: 'thread', name: 'thread-name', parentId: 'garden', isThread: () => true, sendTyping };
const perchTime = { ...garden, id: 'perch', name: 'perch-name' };

const ada = { id: '7', username: 'ada', tag: 'ada#1', bot: false };
const inDirect = { channel: direct, guild: null };
const inPerch = { channel: perchTime };

/** A message whose raw text differs from its cleaned text, as with every mention. */
function fakeMessage(overrides: Record<string, unknown> = {}): Message {
    return {
        id:           '1',
        content:      'Ask <@8> about roses',
        cleanContent: 'Ask @Sam about roses',
        author:       ada,
        guild:        { id: SERVER },
        channel:      garden,
        createdAt:    new Date(SENT_AT),
        attachments:  new Map(),
        ...overrides,
    } as unknown as Message;
}

/** A reply to message 40, by the author that `original` resolves to. */
function replyTo(original: string | Promise<string>) {
    const fetchReference = mock(async () => ({ author: { id: await original } }));
    return { reference: { messageId: '40' }, fetchReference };
}

const question = { questionId: 'q1', questionText: 'Which roses?', originMessageId: '30', targetUserId: createUserId('8') } as PendingQuestion;

const fails = (err: Error) => (): never => {
    throw err;
};
const callsOf = (fake: { mock: { calls: unknown[][] } }): unknown[][] => fake.mock.calls;
const logged = (log: { mock: { calls: unknown[][] } }): unknown[] => log.mock.calls.flat();

/** Lets everything run that does not wait for a promise or a timer of the test. */
async function settle(): Promise<void> {
    for(let i = 0; i < 20; i++) {
        // eslint-disable-next-line no-await-in-loop -- sequential: each turn of the queue can start the next step
        await Promise.resolve();
    }
}

interface Setup {
    /** The channels that are muted. */
    muted?:   string[]
    gate?:    IngressGateAdmitResult
    /** Parts of the handler's options to leave out or to replace. */
    options?: Partial<HandlerOptions>
}

/**
 * A message handler with everything that the bot gives it, and fakes behind that. `events` has what
 * the handler did, in order; the fakes have the arguments.
 */
function scenario({ muted = [], gate = 'pass', options: replaced = {} }: Setup = {}) {
    const events: string[] = [];
    const happens = (event: string) => (): void => void events.push(event);

    const backend = {
        isChannelMuted:     mock((channelId: string) => muted.includes(channelId)),
        wellKnownChannelId: mock((type: string) => (type === 'perch-time' ? createChannelId('perch') : undefined)),
    };
    const channelRegistry = new ChannelRegistryManager({
        backend:     backend as unknown as ConstructorParameters<typeof ChannelRegistryManager>[0]['backend'],
        homeGuildId: SERVER,
        client:      { ws: { on: happens('listens') } } as unknown as Client,
    });
    events.length = 0;
    const shouldProcess = spyOn(channelRegistry, 'shouldProcess');

    const handleMessage = mock((context: DiscordMessageContext, _message: Message, _channel: unknown) => happens(`coordinator ${context.messageId}`)());
    const inbox = {
        noteSeen:       mock((_channelId: string, id: string): boolean | undefined => void events.push(`seen ${id}`)),
        recordActivity: mock(async (_channelId: string, _scope: string, id: string, _at: string) => happens(`receipt ${id}`)()),
        recordHandled:  mock(async (_channelId: string, id: string, _at: string) => happens(`handled ${id}`)()),
    };
    const questions = {
        findPendingQuestion: mock((_channelId: string, _threadId?: string): PendingQuestion | undefined => undefined),
        resolveWithAnswer:   mock(happens('question answered')),
        cancel:              mock(happens('question cancelled')),
    };
    const classify = mock(async (_question: PendingQuestion, _message: MessageToClassify): Promise<ClassificationResult> => 'answer');
    const trackFromMessage = mock(happens('tracked'));
    const addRecentMessage = mock(happens('recent'));
    const admit = mock((message: Message) => {
        events.push(`gate ${message.id}`);
        return gate;
    });

    const completed = (response = 'Nothing new'): TurnResult => ({ envelopeId: 'e1', sessionId: 's1', contextUsagePercent: 0, status: 'completed', response });
    const submit = mock(async (envelope: QueryEnvelope, _options: SubmitOptions): Promise<TurnResult> => {
        events.push(`perch ${/messageIds=\[(\w+)\]/.exec(envelope.text)![1]}`);
        return completed();
    });
    const deliver = mock(async (_envelopeId: string, send: () => Promise<SendOutcome>): Promise<{ outcome: 'committed' | 'skipped' }> => {
        const result = await send();
        events.push(`delivered ${result.kind === 'committed' ? result.disposition : result.kind}`);
        return { outcome: 'committed' };
    });
    const send = spyOn(responseSender, 'sendEnvelopeResponse').mockResolvedValue(SENT);
    const loadUserTimezone = mock(async (_userId: string): Promise<string | undefined> => 'Europe/London');
    const perch = {
        conductor:         { submit, deliver },
        responseRouter:    { is: 'the router' },
        discordCapability: { is: 'the capability' },
        contextBuilder:    { loadUserTimezone },
        timeHeader:        (timezone: string) => `[clock of ${timezone}]`,
    } as unknown as NonNullable<HandlerOptions['perch']>;

    const options = {
        botUserId:        BOT,
        coordinator:      { handleMessage },
        inboxManager:     inbox,
        questionRegistry: questions,
        answerClassifier: { classify },
        dmTracker:        { trackFromMessage },
        ingressGate:      { admit },
        channelRegistry, addRecentMessage, perch,
        ...replaced,
    } as unknown as HandlerOptions;
    const handle = createMessageHandler(options);
    const handled: Promise<void>[] = [];

    return {
        events, options, backend, shouldProcess, handleMessage, inbox, questions, classify, trackFromMessage, addRecentMessage, admit,
        completed, submit, deliver, send, loadUserTimezone,
        /** A live message. */
        say(overrides?: Record<string, unknown>): Message {
            const message = fakeMessage(overrides);
            handled.push(handle(message));
            return message;
        },
        /** A message that the ingress gate held back. The bot makes the perch routing anew for each message. */
        drain(overrides?: Record<string, unknown>): void {
            handled.push(dispatchAdmittedMessage(fakeMessage(overrides), BOT, options.coordinator, { ...options, perch: { ...perch } }));
        },
        /** Waits for all messages, and passes on what the handler threw. The logged warnings and errors must be the expected ones, by default none. */
        async finish(expected: { warn?: unknown[], error?: unknown[] } = {}): Promise<void> {
            await Promise.all(handled);
            expect(logged(mockLogger.warn)).toEqual(expected.warn ?? []);
            expect(logged(mockLogger.error)).toEqual(expected.error ?? []);
        },
        /** The messages that the coordinator got, as pairs of id and text. */
        toCoordinator: () => handleMessage.mock.calls.map(([{ messageId, content }]) => [messageId, content]),
        dispatchedIds: () => handleMessage.mock.calls.map(([{ messageId }]) => messageId),
    };
}

/** What happens to a message that is not for Izzy. */
const IGNORED = ['seen 1'];
/** What happens to an ordinary message that goes to the coordinator. */
const toChat = (id = '1') => [`seen ${id}`, `receipt ${id}`, 'recent', `gate ${id}`, `coordinator ${id}`];

describe('message handler', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(NOW);
        for(const log of [mockLogger.debug, mockLogger.info, mockLogger.warn, mockLogger.error]) {
            log.mockClear();
        }
        mockWithDiscordRetry.mockReset();
        mockWithDiscordRetry.mockImplementation(async operation => operation());
    });

    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    describe('an ordinary message', () => {
        it('is noted, checkpointed and put into the recent messages before the gate decides, and then goes to the coordinator with its cleaned text', async () => {
            const s = scenario();
            const message = s.say();
            await s.finish();

            expect(s.events).toEqual(toChat());
            expect(s.inbox.noteSeen.mock.calls).toEqual([['garden', '1']]);
            expect(s.inbox.recordActivity.mock.calls).toEqual([['garden', SERVER, '1', SENT_AT]]);
            expect(callsOf(s.addRecentMessage)).toEqual([['Ask @Sam about roses', 'user']]);
            expect(s.admit.mock.calls).toEqual([[message]]);
            expect(callsOf(s.handleMessage)[0]).toEqual([{
                guildId: SERVER, channelId: 'garden', userId: '7', username: 'ada', messageId: '1', content: 'Ask @Sam about roses', timestamp: SENT_AT, botUserId: BOT, attachments: undefined,
            }, message, garden]);
            // The objects themselves: a copy of one of discord.js has no methods.
            expect(s.admit.mock.calls[0][0]).toBe(message);
            expect(s.handleMessage.mock.calls[0][1]).toBe(message);
            expect(s.handleMessage.mock.calls[0][2]).toBe(garden);
        });

        it('goes to the coordinator in a direct message too, which is tracked by author and channel', async () => {
            const s = scenario();
            s.say(inDirect);
            await s.finish();

            expect(s.events).toEqual(['seen 1', 'tracked', 'receipt 1', 'recent', 'gate 1', 'coordinator 1']);
            expect(callsOf(s.trackFromMessage)).toEqual([['7', 'direct']]);
            expect(s.inbox.recordActivity.mock.calls).toEqual([['direct', 'DM', '1', SENT_AT]]);
            expect(s.handleMessage.mock.calls[0][0]).toMatchObject({ guildId: 'DM', channelId: 'direct' });
        });

        it('carries its attachments to the coordinator', async () => {
            const s = scenario();
            s.say({ attachments: new Map([['60', { name: 'rose.heic', contentType: null, url: 'https://cdn/rose', size: 12, width: 3, height: null }]]) });
            await s.finish();

            expect(s.handleMessage.mock.calls[0][0].attachments).toEqual([{ url: 'https://cdn/rose', filename: 'rose.heic', contentType: 'image/heic', size: 12, width: 3, height: undefined }]);
        });

        it('goes to the coordinator without a channel when its channel cannot show typing', async () => {
            const s = scenario();
            s.say({ channel: { id: 'garden', isThread: () => false } });
            await s.finish();

            expect(s.events).toEqual(toChat());
            expect(s.handleMessage.mock.calls[0][2]).toBeUndefined();
        });

        it('needs only the registry, the coordinator and the gate', async () => {
            const s = scenario({ options: { inboxManager: undefined, questionRegistry: undefined, answerClassifier: undefined, dmTracker: undefined, addRecentMessage: undefined, perch: undefined } });
            s.say(inDirect);
            await s.finish();
            s.say({ ...inPerch, id: '2' });
            await s.finish();

            expect(s.events).toEqual(['gate 1', 'coordinator 1', 'gate 2', 'coordinator 2']);
        });

        it('finds a coordinator that came later than the handler, and a perch routing that came later than the first message', async () => {
            const s = scenario({ options: { coordinator: undefined, perch: undefined } });
            const later = scenario();
            s.options.coordinator = later.options.coordinator;
            s.say(inPerch);
            await s.finish();
            expect(later.events).toEqual(['coordinator 1']);

            s.options.perch = later.options.perch;
            s.say({ ...inPerch, id: '2' });
            await s.finish();
            expect(later.events).toEqual(['coordinator 1', 'perch 2', 'delivered sent']);
        });

        it.each([
            ['in a server', {}, false, false],
            ['in a direct message', inDirect, true, false],
            ['with a mention', { content: 'Hi <@99>' }, false, true],
        ])('leaves a trace of the decision %s', async (_where, overrides, isDM, isMention) => {
            const s = scenario();
            const { channel } = s.say(overrides);
            await s.finish();

            expect(logged(mockLogger.debug)).toEqual([
                { authorId: '7', channelId: channel.id, isDM, msg: 'Message received from ada#1' },
                { isDM, isMention, isReplyToBot: false, shouldRespond: true, msg: `Filtering: isDM=${isDM}, isMention=${isMention}, isReplyToBot=false → shouldRespond=true` },
            ]);
        });
    });

    describe('who and what is ignored', () => {
        it.each([
            ['another bot', { ...ada, bot: true }],
            ['Izzy', { ...ada, id: BOT }],
        ])('a message by %s is only noted as seen, although it mentions Izzy', async (_who, author) => {
            const s = scenario();
            s.say({ author, content: 'Hi <@99>' });
            await s.finish();

            expect(s.events).toEqual(IGNORED);
            expect(s.questions.findPendingQuestion).not.toHaveBeenCalled();
        });

        it.each(['9', '999'])('a message by user %s, whose id is only like that of Izzy, is not ignored', async (id) => {
            const s = scenario();
            s.say({ author: { ...ada, id } });
            await s.finish();

            expect(s.events).toEqual(toChat());
        });

        it('a message that Izzy already got is dropped', async () => {
            const s = scenario();
            s.inbox.noteSeen.mockReturnValue(false);
            s.say();
            await s.finish();

            expect(s.events).toEqual([]);
            expect(s.shouldProcess).not.toHaveBeenCalled();
            expect(logged(mockLogger.info)).toEqual([{ channelId: 'garden', messageId: '1', msg: 'Izzy already got this message: not processing it again' }]);
        });

        it('a message that the inbox calls new is processed', async () => {
            const s = scenario();
            s.inbox.noteSeen.mockReturnValue(true);
            s.say();
            await s.finish();

            expect(s.toCoordinator()).toEqual([['1', 'Ask @Sam about roses']]);
            expect(mockLogger.info).not.toHaveBeenCalled();
        });

        it.each([['a message', {}], ['one that it ignores', { author: { ...ada, bot: true } }]])('%s is noted as seen before the handler first waits', async (_which, overrides) => {
            const s = scenario();
            s.say(overrides);

            expect(s.events).toEqual(['seen 1']);
            await s.finish();
        });
    });

    describe('in a muted channel', () => {
        it.each([
            ['ignores an ordinary message', {}, IGNORED],
            ['processes a mention', { content: 'Hi <@99>, are you there?' }, toChat()],
            ['processes a mention in the older form', { content: 'Hi <@!99>, are you there?' }, toChat()],
            ['ignores a mention that is not closed', { content: 'Hi <@99 and <@!99' }, IGNORED],
            ['processes a direct message', inDirect, ['seen 1', 'tracked', ...toChat().slice(1)]],
            ['processes a reply to Izzy', replyTo(BOT), toChat()],
            ['ignores a reply to someone else', replyTo('8'), IGNORED],
        ])('%s', async (_what, overrides, events) => {
            const s = scenario({ muted: ['garden', 'direct'] });
            s.say(overrides);
            await s.finish();

            expect(s.events).toEqual(events);
        });

        it('takes a reply as one to Izzy when its original message cannot be fetched', async () => {
            const err = Object.assign(new Error('Missing Access'), { code: 50_001 });
            const s = scenario({ muted: ['garden'] });
            s.say(replyTo(Promise.reject(err)));
            await s.finish({ warn: [{ err, channelId: 'garden', messageId: '1', msg: 'Cannot fetch the original message of a reply: taking it as a reply to the bot' }] });

            expect(s.events).toEqual(toChat());
        });

        it('takes a reply as none to Izzy when its original message was deleted', async () => {
            const s = scenario({ muted: ['garden'] });
            s.say(replyTo(Promise.reject(Object.assign(new Error('Unknown Message'), { code: 10_008 }))));
            await s.finish();

            expect(s.events).toEqual(IGNORED);
        });

        it.each([
            ['processes a reply when the channel is not muted', [], {}, toChat()],
            ['processes a reply that mentions Izzy', ['garden'], { content: 'Hi <@99>' }, toChat()],
            ['ignores a reference that names no message', ['garden'], { reference: {} }, IGNORED],
            ['ignores a message that is no reply', ['garden'], { reference: null }, IGNORED],
        ])('%s, without a lookup of an original message', async (_what, muted, overrides, events) => {
            const reply = replyTo(BOT);
            const s = scenario({ muted });
            s.say({ ...reply, ...overrides });
            await s.finish();

            expect(reply.fetchReference).not.toHaveBeenCalled();
            expect(s.events).toEqual(events);
        });

        it('processes the message when the mute setting cannot be read', async () => {
            const err = new Error('database is locked');
            const s = scenario({ muted: ['garden'] });
            s.backend.isChannelMuted.mockImplementation(fails(err));
            s.say();
            await s.finish({ error: [{ err, channelId: 'garden', msg: 'Cannot read the mute setting: processing the message as in a channel that is not muted' }] });

            expect(s.events).toEqual(toChat());
        });

        it.each([['with an inbox', {}], ['without an inbox', { inboxManager: undefined }]])('passes on a failure of the registry itself, %s', async (_which, options) => {
            const s = scenario({ options });
            s.shouldProcess.mockRejectedValue(new Error('registry unavailable'));
            s.say();

            await expect(s.finish()).rejects.toThrow('registry unavailable');
        });
    });

    describe('in a thread', () => {
        it.each([
            ['processes a message when neither the thread nor its channel is muted', [], {}, toChat()],
            ['ignores a message when the channel is muted', ['garden'], {}, IGNORED],
            ['ignores a message when the thread is muted', ['thread'], {}, IGNORED],
            ['processes a mention although the channel is muted', ['garden'], { content: 'Hi <@99>' }, toChat()],
            ['processes a reply to Izzy although the channel is muted', ['garden'], replyTo(BOT), toChat()],
            ['does not take the muted channel for a direct message when the thread has no server', ['garden'], { guild: null }, IGNORED],
            ['processes a message when the channel is unknown', ['garden'], { channel: { ...thread, parentId: null } }, toChat()],
        ])('%s', async (_what, muted, overrides, events) => {
            const s = scenario({ muted });
            s.say({ channel: thread, ...overrides });
            await s.finish();

            expect(s.events).toEqual(events);
        });

        it.each([
            ['a mention', { content: 'Hi <@99>' }, true, false],
            ['a reply to Izzy', replyTo(BOT), false, true],
        ])('asks for the thread and then for its channel, with the marks of %s', async (_what, overrides, isMention, isReplyToBot) => {
            const s = scenario({ muted: ['thread'] });
            s.say({ channel: thread, ...overrides });
            await s.finish();

            expect(s.shouldProcess.mock.calls.slice(-2)).toEqual([
                [createChannelId('thread'), false, isMention, isReplyToBot],
                [createChannelId('garden'), false, isMention, isReplyToBot],
            ]);
        });

        it('does not take the category of an ordinary channel for its parent', async () => {
            const s = scenario({ muted: ['category'] });
            s.say();
            await s.finish();

            expect(s.events).toEqual(toChat());
            expect(s.shouldProcess).toHaveBeenCalledTimes(1);
        });
    });

    describe('while a question waits', () => {
        /** A scenario with a waiting question, and what the classifier says to the next message. */
        function asked(verdict: ClassificationResult, setup?: Setup) {
            const s = scenario(setup);
            s.questions.findPendingQuestion.mockReturnValue(question);
            s.classify.mockResolvedValue(verdict);
            return s;
        }
        const classified = (classification: ClassificationResult) => ({ questionId: 'q1', channelId: 'garden', threadId: undefined, classification, msg: `Message classified as ${classification}` });

        it.each([['', []], [', also in a muted channel', ['garden']]])('an answer resolves the question and goes nowhere else%s', async (_where, muted) => {
            const s = asked('answer', { muted });
            s.say();
            await s.finish();

            expect(s.events).toEqual(['seen 1', 'question answered']);
            expect(s.questions.findPendingQuestion.mock.calls).toEqual([['garden', undefined]]);
            expect(s.classify.mock.calls).toEqual([[question, {
                content: 'Ask @Sam about roses', authorId: '7', channelId: 'garden', threadId: undefined, referencedMessageId: undefined, isBotMentioned: false, targetUserId: '8',
            }]]);
            expect(callsOf(s.questions.resolveWithAnswer)).toEqual([['q1', { content: 'Ask @Sam about roses', responderId: '7', messageId: '1', channelId: 'garden', threadId: undefined }]]);
            expect(logged(mockLogger.debug)).toContainEqual(classified('answer'));
            expect(logged(mockLogger.info)).toEqual([{ questionId: 'q1', responderId: '7', messageId: '1', msg: 'Question resolved with text answer' }]);
        });

        it.each([['its channel', 'garden', 'garden'], ['the thread, if the channel is unknown', null, 'thread']])('a question in a thread is found and answered by the thread and %s', async (_by, parentId, channelId) => {
            const s = asked('answer');
            s.say({ channel: { ...thread, parentId } });
            await s.finish();

            expect(s.questions.findPendingQuestion.mock.calls).toEqual([[channelId, 'thread']]);
            expect(s.classify.mock.calls[0][1]).toMatchObject({ channelId: 'thread', threadId: 'thread' });
            expect(callsOf(s.questions.resolveWithAnswer)).toMatchObject([['q1', { channelId, threadId: 'thread' }]]);
        });

        it('the classifier hears of a mention and of the message that is replied to', async () => {
            const s = asked('answer');
            s.say({ ...replyTo('8'), content: 'Hi <@99>' });
            await s.finish();

            expect(s.classify.mock.calls[0][1]).toMatchObject({ isBotMentioned: true, referencedMessageId: '40' });
        });

        it('an interruption cancels the question and goes to the coordinator', async () => {
            const s = asked('interruption');
            s.say();
            await s.finish();

            expect(s.events).toEqual(['seen 1', 'question cancelled', ...toChat().slice(1)]);
            expect(callsOf(s.questions.cancel)).toEqual([['q1']]);
            expect(logged(mockLogger.debug)).toContainEqual(classified('interruption'));
            expect(logged(mockLogger.info)).toEqual([{ questionId: 'q1', msg: 'Question cancelled due to interruption' }]);
        });

        it.each([
            ['now, what about the weather?', ['question cancelled', ...toChat().slice(1)]],
            ['no thanks', ['question answered']],
        ])('the real classifier reads "%s" as a whole', async (cleanContent, events) => {
            const s = scenario({ options: { answerClassifier: new AnswerClassifier({ classifyWithLLM: async () => 'interruption' }) } });
            s.questions.findPendingQuestion.mockReturnValue(question);
            s.say({ cleanContent });
            await s.finish();

            expect(s.events).toEqual(['seen 1', ...events]);
        });

        it('an unrelated message gets a polite reply, under one nonce for each try, and the question goes on waiting', async () => {
            mockWithDiscordRetry.mockImplementationOnce(async operation => originalWithDiscordRetry(operation, { deps: { sleep: async () => undefined } }));
            const reply = mock(async (_reply: unknown) => undefined).mockRejectedValueOnce(Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' }));
            const s = asked('unrelated');
            s.say({ reply });
            await s.finish();

            expect(s.events).toEqual(['seen 1']);
            expect(reply.mock.calls[0]).toEqual([{
                content: "I'm not sure if this message is for me. If you'd like my help, please @mention me!", nonce: expect.stringMatching(/^iz[0-9a-f]{17}000000$/), enforceNonce: true,
            }]);
            expect(reply.mock.calls.slice(1)).toEqual([reply.mock.calls[0]]);
            expect(logged(mockLogger.debug).slice(-2)).toEqual([classified('unrelated'), { questionId: 'q1', msg: 'Message classified as unrelated, question still pending' }]);
        });

        it.each([
            ['the question cannot be looked up', 'find', []],
            ['the classifier fails', 'classify', []],
            ['the classifier fails, in a muted channel', 'classify', ['garden']],
            ['the polite reply cannot be sent', 'reply', []],
        ])('the message goes to the coordinator, and the question goes on waiting, when %s', async (_why, failing, muted) => {
            const err = new Error('unavailable');
            const s = asked('unrelated', { muted });
            if(failing === 'find') {
                s.questions.findPendingQuestion.mockImplementation(fails(err));
            } else if(failing === 'classify') {
                s.classify.mockRejectedValue(err);
            }
            s.say({ reply: () => Promise.reject(err) });
            await s.finish({ error: [{ err, channelId: 'garden', messageId: '1', msg: 'Cannot tell whether a message answers a question; Izzy gets it as an ordinary message' }] });

            expect(s.events).toEqual(toChat());
        });

        it.each([['registry', 'questionRegistry'], ['classifier', 'answerClassifier']])('a message is an ordinary one when there is no %s', async (_part, part) => {
            const s = asked('answer', { options: { [part]: undefined } });
            s.say();
            await s.finish();

            expect(s.events).toEqual(toChat());
        });

        it('without a question, the classifier is not asked', async () => {
            const s = scenario();
            s.say();
            await s.finish();

            expect(s.questions.findPendingQuestion).toHaveBeenCalledTimes(1);
            expect(s.classify).not.toHaveBeenCalled();
        });
    });

    describe('when a step fails', () => {
        it('gives a message to Izzy although its receipt cannot be saved', async () => {
            const err = new Error('database is locked');
            const s = scenario();
            s.inbox.recordActivity.mockRejectedValue(err);
            s.say();
            await s.finish({ error: [{ err, channelId: 'garden', messageId: '1', msg: 'Cannot save the receipt of a message; Izzy gets it anyway' }] });

            expect(s.events).toEqual(toChat().filter(event => event !== 'receipt 1'));
        });

        it('processes a direct message that cannot be tracked', async () => {
            const error = new Error('database is locked');
            const s = scenario();
            s.trackFromMessage.mockImplementation(fails(error));
            s.say(inDirect);
            await s.finish({ warn: [{ error, userId: '7', channelId: 'direct', msg: 'Failed to track DM channel, continuing message processing' }] });

            expect(s.events).toEqual(toChat());
        });

        it('passes on a failure of the coordinator', async () => {
            const s = scenario();
            s.handleMessage.mockImplementation(fails(new Error('dispatch failed')));
            s.say();

            await expect(s.finish()).rejects.toThrow('dispatch failed');
        });
    });

    describe('order of arrival', () => {
        it.each([
            ['saved', (receipt: PromiseWithResolvers<void>) => receipt.resolve(), []],
            ['refused', (receipt: PromiseWithResolvers<void>) => receipt.reject(new Error('late')), [expect.objectContaining({ err: new Error('late') })]],
        ])('a message waits for the one before it in its channel, whose receipt is %s late, but not for another channel', async (_how, end, error) => {
            const receipt = Promise.withResolvers<void>();
            const s = scenario();
            s.inbox.recordActivity.mockReturnValueOnce(receipt.promise);
            s.say();
            s.say({ id: '2', content: 'Hi <@99>' });
            s.say({ id: '3', ...inDirect });
            await settle();
            expect(s.dispatchedIds()).toEqual(['3']);
            expect(s.inbox.recordActivity.mock.calls.map(call => call[2])).toEqual(['1', '3']);

            end(receipt);
            await s.finish({ error });
            expect(s.dispatchedIds()).toEqual(['3', '1', '2']);
        });

        describe('after a reply whose original message is slow, in a muted channel', () => {
            /** The reply, and then a mention. */
            function replyThenMention() {
                const original = Promise.withResolvers<string>();
                const s = scenario({ muted: ['garden'] });
                s.say(replyTo(original.promise));
                s.say({ id: '2', content: 'Hi <@99>' });
                return { s, original };
            }

            it('a mention waits for up to 15 seconds', async () => {
                const { s, original } = replyThenMention();
                await settle();
                jest.advanceTimersByTime(14_999);
                await settle();
                expect(s.toCoordinator()).toEqual([]);

                original.resolve(BOT);
                await s.finish();
                expect(s.dispatchedIds()).toEqual(['1', '2']);
                expect(jest.getTimerCount()).toBe(0);
            });

            it.each([
                ['comes', (original: PromiseWithResolvers<string>) => original.resolve('8')],
                ['fails', (original: PromiseWithResolvers<string>) => original.reject(new Error('Unknown Message'))],
            ])('the reply counts as one to Izzy after 15 seconds, and nothing changes when the original message %s later', async (_how, end) => {
                const { s, original } = replyThenMention();
                await settle();
                jest.advanceTimersByTime(15_000);
                await settle();
                expect(s.dispatchedIds()).toEqual(['1', '2']);

                end(original);
                await settle();
                await s.finish({ warn: [{ channelId: 'garden', messageId: '1', msg: 'No original message for a reply after 15 seconds: taking it as a reply to the bot' }] });
                expect(s.toCoordinator()).toHaveLength(2);
            });
        });
    });

    describe('at the ingress gate', () => {
        it.each([
            ['held back in the garden', 'buffered', garden],
            ['held back in the perch channel', 'buffered', perchTime],
            ['dropped', 'dropped', garden],
        ] as const)('a message that is %s is checkpointed and recent, but goes to nobody', async (_how, gate, channel) => {
            const s = scenario({ gate });
            s.say({ channel });
            await s.finish();

            expect(s.events).toEqual(['seen 1', 'receipt 1', 'recent', 'gate 1']);
        });

        it('a message that was held back goes to the coordinator at once, before a later one can, and without a second receipt', async () => {
            const s = scenario();
            s.drain();
            expect(s.events).toEqual(['coordinator 1']);

            await s.finish();
            expect(s.events).toEqual(['coordinator 1']);
        });
    });

    describe('in the perch channel', () => {
        it('a message goes to the perch session, and is handled once its response is delivered', async () => {
            const s = scenario();
            s.say({ ...inPerch, content: 'Ask <@99> about roses', cleanContent: 'Ask @Izzy about roses' });
            await s.finish();

            expect(s.events).toEqual(['seen 1', 'receipt 1', 'recent', 'gate 1', 'perch 1', 'delivered sent', 'handled 1']);
            expect(callsOf(s.addRecentMessage)).toEqual([['Ask @Izzy about roses', 'user']]);
            const [envelope, options] = s.submit.mock.calls[0];
            expect(options).toEqual({ priority: 'normal', requestingChannelId: createChannelId('perch') });
            expect(envelope).toMatchObject({ kind: 'discord', channelId: 'perch', authorId: '7', createdAt: NOW });
            expect(envelope.text).toBe([
                '[DISCORD #perch-name · 2026-12-01 17:30 GMT+0 · @ada · channelId=perch · authorId=7 · messageIds=[1]]',
                '[clock of Europe/London]',
                'ada: Ask @Izzy about roses',
            ].join('\n\n'));
            expect(s.loadUserTimezone.mock.calls).toEqual([['7']]);

            expect(s.deliver.mock.calls[0][0]).toBe('e1');
            const { responseRouter, discordCapability } = s.options.perch!;
            expect(s.send.mock.calls).toEqual([[{ envelopeId: 'e1', kind: 'discord', channelId: createChannelId('perch'), text: 'Nothing new', responseRouter, discordCapability }]]);
            expect(s.send.mock.calls[0][0].responseRouter).toBe(responseRouter);
            expect(s.send.mock.calls[0][0].discordCapability).toBe(discordCapability);
            expect(s.inbox.recordHandled.mock.calls).toEqual([['perch', '1', SENT_AT]]);
        });

        it.each([
            ['has none stored', (s: ReturnType<typeof scenario>) => s.loadUserTimezone.mockResolvedValue(undefined)],
            ['cannot be asked for it', (s: ReturnType<typeof scenario>) => Object.assign(s.options.perch!, { contextBuilder: undefined })],
        ])('the envelope has the time zone of the server when the author %s', async (_why, change) => {
            const s = scenario();
            change(s);
            s.say(inPerch);
            await s.finish();

            expect(s.submit.mock.calls[0][0].text).toContain(`[clock of ${Intl.DateTimeFormat().resolvedOptions().timeZone}]`);
        });

        it('a message from the ingress gate goes to the perch session too', async () => {
            const s = scenario();
            s.drain(inPerch);
            await s.finish();

            expect(s.events).toEqual(['perch 1', 'delivered sent', 'handled 1']);
        });

        it.each([
            ['Izzy chose not to reply', (s: ReturnType<typeof scenario>) => s.submit.mockResolvedValue(s.completed('')), ['handled 1']],
            ['the response is only queued', (s: ReturnType<typeof scenario>) => s.send.mockResolvedValue({ kind: 'committed', disposition: 'queued', channelId: createChannelId('perch'), outboxIds: ['o1'] }), ['perch 1', 'delivered queued', 'handled 1']],
            ['the response is skipped', (s: ReturnType<typeof scenario>) => s.send.mockResolvedValue({ kind: 'skipped', reason: 'no-response' }), ['perch 1', 'delivered skipped', 'handled 1']],
        ])('a completed turn handles the message, also when %s', async (_when, change, events) => {
            const s = scenario();
            change(s);
            s.say(inPerch);
            await s.finish();

            expect(s.events.slice(4)).toEqual(events);
        });

        it('a completed turn needs no inbox', async () => {
            const s = scenario({ options: { inboxManager: undefined } });
            s.say(inPerch);
            await s.finish();

            expect(s.events).toEqual(['recent', 'gate 1', 'perch 1', 'delivered sent']);
        });

        it('a response whose send fails halfway still handles the message: a part of it can be posted', async () => {
            const err = new Error('Discord API down');
            const s = scenario();
            s.send.mockRejectedValue(err);
            s.say(inPerch);
            await s.finish({ error: [{ err, channelId: 'perch', msg: 'Perch-channel response delivery failed' }] });

            expect(s.events.slice(4)).toEqual(['perch 1', 'handled 1']);
        });

        it('a response that was sent handles the message, also when the session closed before it could record the delivery', async () => {
            const s = scenario();
            s.deliver.mockImplementation(async (_envelopeId, send) => {
                await send();
                return { outcome: 'skipped' };
            });
            s.say(inPerch);
            await s.finish();

            expect(s.send).toHaveBeenCalledTimes(1);
            expect(s.events.slice(4)).toEqual(['perch 1', 'handled 1']);
        });

        it('a response that was sent handles the message, also when the delivery cannot be recorded', async () => {
            const err = new Error('disk I/O error');
            const s = scenario();
            s.deliver.mockImplementation(async (_envelopeId, send) => {
                await send();
                throw err;
            });
            s.say(inPerch);
            await s.finish({ error: [{ err, channelId: 'perch', msg: 'Perch-channel response delivery failed' }] });

            expect(s.send).toHaveBeenCalledTimes(1);
            expect(s.events.slice(4)).toEqual(['perch 1', 'handled 1']);
        });

        it('a response that the closing session refuses leaves the message unhandled for the next start', async () => {
            const s = scenario();
            s.deliver.mockResolvedValue({ outcome: 'skipped' });
            s.say(inPerch);
            await s.finish({ warn: [UNSETTLED] });

            expect(s.send).not.toHaveBeenCalled();
            expect(s.events.slice(4)).toEqual(['perch 1']);
        });

        it.each(['unavailable', 'failed'])('a response that was neither posted nor queued leaves the message unhandled for the next start: %s', async (status) => {
            const s = scenario();
            s.send.mockRestore(); // the real function decides which error a send ends with
            Object.assign(s.options.perch!, {
                responseRouter:    { resolveEnvelopeTarget: async () => ({ targetChannelId: 'perch', shouldSend: true, content: 'Nothing new' }) },
                discordCapability: { sendText: async () => ({ status, sentMessageIds: [], chunkCount: 1 }) },
            });
            s.say(inPerch);
            await s.finish({ warn: [UNSETTLED], error: [{ err: new ResponseUnavailableError(), channelId: 'perch', msg: 'Perch-channel response delivery failed' }] });

            expect(s.events.slice(4)).toEqual(['perch 1']);
        });

        it('a message that cannot be recorded as handled does not go to the coordinator as well', async () => {
            const err = new Error('database is locked');
            const s = scenario();
            s.inbox.recordHandled.mockRejectedValue(err);
            s.say(inPerch);
            await s.finish({ warn: [{ err, channelId: 'perch', msg: 'Failed to record handled watermark for perch-channel message' }] });

            expect(s.events.slice(4)).toEqual(['perch 1', 'delivered sent']);
        });

        it.each([
            { status: 'failed', response: null, error: new Error('API error') },
            { status: 'interrupted', response: null, cancellationSource: 'shutdown' },
            { status: 'withdrawn', response: null, cancellationSource: 'caller_signal' },
        ] as const)('a $status turn leaves the message to the coordinator, with a note that it was begun', async (end) => {
            const s = scenario();
            s.submit.mockResolvedValue({ envelopeId: 'e1', sessionId: 's1', contextUsagePercent: 0, ...end });
            s.say(inPerch);
            await s.finish();

            expect(s.toCoordinator()).toEqual([['1', `${CUT_SHORT_NOTE}\nAsk @Sam about roses`]]);
            expect(s.events.slice(4)).toEqual(['coordinator 1']);
        });

        it.each([
            ['the perch session refuses it', 'submit'],
            ['the time zone of the author cannot be read', 'loadUserTimezone'],
        ] as const)('a message goes to the coordinator as it is when %s', async (_why, failing) => {
            const err = new Error('unavailable');
            const s = scenario();
            s[failing].mockRejectedValue(err);
            s.say(inPerch);
            await s.finish({ error: [{ err, channelId: 'perch', msg: 'Perch-channel envelope submission failed; the conversation gets the message' }] });

            expect(s.toCoordinator()).toEqual([['1', 'Ask @Sam about roses']]);
            expect(s.events.slice(4)).toEqual(['coordinator 1']);
        });

        it('a message in another channel goes to the coordinator', async () => {
            const s = scenario();
            s.say();
            await s.finish();

            expect(s.backend.wellKnownChannelId.mock.calls).toEqual([['perch-time']]);
            expect(s.submit).not.toHaveBeenCalled();
            expect(s.dispatchedIds()).toEqual(['1']);
        });

        it('a message goes to the coordinator when the perch channel cannot be read from the database', async () => {
            const err = new Error('database is locked');
            const s = scenario();
            s.backend.wellKnownChannelId.mockImplementation(fails(err));
            s.say(inPerch);
            await s.finish({ error: [{ err, channelId: 'perch', msg: 'Failed to resolve the well-known perch-time channel; routing to the coordinator instead' }] });

            expect(s.events).toEqual(toChat());
        });

        it('a message goes to the coordinator when no channel is the perch channel', async () => {
            const s = scenario();
            s.backend.wellKnownChannelId.mockReturnValue(undefined);
            s.say(inPerch);
            await s.finish();

            expect(s.events).toEqual(toChat());
        });

        it('a turn holds back no later message, but the outcomes wait for each other', async () => {
            const turns = [Promise.withResolvers<TurnResult>(), Promise.withResolvers<TurnResult>()];
            const s = scenario();
            s.submit.mockReturnValueOnce(turns[0].promise).mockReturnValueOnce(turns[1].promise);
            s.say(inPerch);
            s.say({ ...inPerch, id: '2' });
            await settle();
            expect(s.submit).toHaveBeenCalledTimes(2);

            turns[1].reject(new Error('Conductor is not open'));
            await settle();
            expect(s.toCoordinator()).toEqual([]);

            turns[0].reject(new Error('Conductor is not open'));
            const refused = expect.objectContaining({ err: new Error('Conductor is not open') });
            await s.finish({ error: [refused, refused] });
            expect(s.dispatchedIds()).toEqual(['1', '2']);
        });

        it('messages from the gate and live ones are submitted in order, although the first time zone is slow, and one that fails holds back nothing', async () => {
            const timezones = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
            const err = new Error('database is locked');
            const s = scenario();
            s.loadUserTimezone.mockReturnValueOnce(timezones[0].promise).mockReturnValueOnce(timezones[1].promise);
            s.drain(inPerch);
            s.drain({ ...inPerch, id: '2' });
            s.say({ ...inPerch, id: '3' });
            await settle();
            expect(s.submit).not.toHaveBeenCalled();

            timezones[1].reject(err);
            timezones[0].resolve('Europe/London');
            await s.finish({ error: [expect.objectContaining({ err })] });
            expect(s.events.filter(event => event.startsWith('perch'))).toEqual(['perch 1', 'perch 3']);
            expect(s.dispatchedIds()).toEqual(['2']);
        });

        it('the messages of a lost perch session go to the coordinator in order, although the first time zone is slow', async () => {
            const timezone = Promise.withResolvers<string>();
            const err = new Error('Conductor is not open');
            const s = scenario();
            s.loadUserTimezone.mockReturnValueOnce(timezone.promise);
            s.submit.mockRejectedValue(err);
            s.say(inPerch);
            s.say({ ...inPerch, id: '2' });
            await settle();
            expect(s.toCoordinator()).toEqual([]);

            timezone.resolve('Europe/London');
            await s.finish({ error: [expect.objectContaining({ err }), expect.objectContaining({ err })] });
            expect(s.dispatchedIds()).toEqual(['1', '2']);
        });
    });
});
