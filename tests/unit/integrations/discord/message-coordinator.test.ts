import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';
import type { Message } from 'discord.js';
import { mockLogger } from '../../../setup';
import type { ContinuationContext } from '@/agent/continuation-prompt-builder';
import type { StreamProgress } from '@/agent/stream-tracker';
import { MessageCoordinator, type MessageProcessor, type ProcessResult, type TypingChannel } from '@/integrations/discord/message-coordinator';
import { type DiscordMessageContext, createChannelId, createGuildId, createUserId } from '@/integrations/discord/types';

/** One call of the processor, in the order of the calls. What is left out happens at once and without an error. */
interface Run {
    /** Milliseconds until the processor settles. An interruption does not shorten them. */
    takes?:         number
    /** Without it, an interrupted run ends as interrupted and any other one with an answer. */
    ends?:          'answered' | 'interrupted' | 'rejected' | 'thrown'
    /** The text of the partial work that the run reports. */
    work?:          string
    /** Milliseconds until the answer is delivered. */
    deliveryTakes?: number
    deliveryFails?: boolean
}

interface Scenario {
    /**
     * What happens at which millisecond: messages arrive (`'a1 b1'`: one in channel a, then one in
     * channel b), or something is done to the coordinator.
     */
    at:          Record<number, string | ((coordinator: MessageCoordinator) => void)>
    runs?:       Run[]
    debounceMs?: number
    /** The messages that bring a typing channel, and what its `sendTyping` does. */
    typing?:     Partial<Record<string, () => Promise<void>>>
}

interface Played {
    /** All that the coordinator did, each line with its millisecond. Its log entries are among them. */
    timeline: string[]
    /** The channels that the coordinator still knows at the end. */
    channels: string[]
}

interface Arrival { context: DiscordMessageContext, message: Message }

let coordinator: MessageCoordinator;

/** Builds the message `a1` of channel `a`, as the handler passes it to the coordinator. */
function arrival(id: string): Arrival {
    return {
        context: {
            guildId:   createGuildId('111222333444555666'),
            channelId: createChannelId(id.charAt(0)),
            userId:    createUserId('user-789'),
            messageId: id,
            content:   `Text of ${id}`,
            timestamp: '2026-01-01T00:00:00.000Z',
            botUserId: createUserId('bot-999'),
        },
        message: { id, channelId: id.charAt(0) } as Message,
    };
}

function send({ context, message }: Arrival, typing?: TypingChannel): void {
    coordinator.handleMessage(context, message, typing);
}

/** The ids `a<first>` to `a<last>`. */
function range(first: number, last: number): string {
    return Array.from({ length: last - first + 1 }, (_, index) => `a${first + index}`).join(' ');
}

function wrote(text: string): StreamProgress {
    return { thinking: '', text, pendingToolUse: null };
}

/** A run that never ends. */
function endless(): Promise<never> {
    return new Promise<never>(() => {});
}

async function passes(ms = 0): Promise<void> {
    if(ms > 0) {
        await new Promise<void>((resolve) => {
            // ast-grep-ignore: no-test-set-timeout, no-test-promise-wrapped-set-timeout -- a fake timer: the scenario moves the clock
            setTimeout(resolve, ms);
        });
    }
}

/**
 * Plays a scenario on a new coordinator, with twenty quiet seconds at the end. Nothing is checked in
 * here: an error that the coordinator catches is a line of the timeline, any other one fails the test.
 */
async function play({ at, runs = [], debounceMs, typing = {} }: Scenario): Promise<Played> {
    const timeline: string[] = [];
    const note = (what: string): void => {
        timeline.push(`${Date.now()} ${what}`);
    };
    const noteLogged = (entry: unknown): typeof mockLogger => {
        const { err, msg, ...details } = entry as { err: Error, msg: string };
        note(`${msg}: ${err.message} ${JSON.stringify(details)}`);
        return mockLogger;
    };
    mockLogger.warn.mockImplementation(noteLogged);
    mockLogger.error.mockImplementation(noteLogged);

    // Only the very objects that were sent have a name: a copy, which may lack a part, is unknown.
    const names = new Map<DiscordMessageContext | Message, string>();
    const nameOf = (sent: DiscordMessageContext | Message): string => names.get(sent) ?? 'unknown';

    let started = 0;
    const runOf = new Map<ProcessResult, Run>();
    const settle = async (run: Run, signal: AbortSignal): Promise<ProcessResult> => {
        await passes(run.takes);
        if(run.ends === 'rejected') {
            throw new Error('no answer');
        }
        const wasInterrupted = run.ends ? run.ends === 'interrupted' : signal.aborted;
        const result = { response: wasInterrupted ? null : 'Answer', wasInterrupted, ...(run.work && { partialWork: wrote(run.work) }) };
        runOf.set(result, run);
        return result;
    };
    coordinator = new MessageCoordinator({
        debounceMs,
        processor: (contexts, continuation, signal) => {
            const ids = contexts.map(context => nameOf(context)).join(' ');
            const run = runs[started] ?? {};
            started++;
            note(`run ${ids}${continuation ? ` after "${continuation.partialWork.text}"` : ''}`);
            signal.addEventListener('abort', () => note(`interrupt ${ids}`));
            if(run.ends === 'thrown') {
                throw new Error('no answer');
            }
            // A coordinator that starts one run after the other for ever must not block the test.
            return started > 20 ? endless() : settle(run, signal);
        },
        onResponse: async (result, first, batch) => {
            const run = runOf.get(result);
            // The answer goes to the first message of the batch. Anything else shows in the timeline.
            note(`answer ${batch.map(message => nameOf(message)).join(' ')}${first === batch[0] ? '' : ` to ${nameOf(first)}`}${run ? '' : ' with an unknown result'}`);
            await passes(run?.deliveryTakes);
            if(run?.deliveryFails) {
                throw new Error('not delivered');
            }
        },
    });

    for(const [time, step] of Object.entries(at)) {
        // eslint-disable-next-line no-await-in-loop -- one step after the other
        await jest.advanceTimersByTimeAsync(Number(time) - Date.now());
        if(typeof step === 'function') {
            step(coordinator);
            note(`timers left: ${jest.getTimerCount()}`);
        } else {
            for(const id of step.split(' ')) {
                const sendTyping = typing[id];
                const sent = arrival(id);
                names.set(sent.context, id).set(sent.message, id);
                send(sent, sendTyping && {
                    sendTyping: () => {
                        note(`typing ${id}`);
                        return sendTyping();
                    },
                });
            }
        }
    }
    await jest.advanceTimersByTimeAsync(20_000);
    // eslint-disable-next-line @typescript-eslint/dot-notation -- a channel that stays behind after its removal shows nowhere else
    return { timeline, channels: [...coordinator['channelStates'].keys()] };
}

beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(0);
    mockLogger.debug.mockClear();
});

afterEach(() => {
    coordinator.stop();
    mockLogger.warn.mockImplementation(() => mockLogger);
    mockLogger.error.mockImplementation(() => mockLogger);
    jest.useRealTimers();
});

describe('MessageCoordinator', () => {
    describe('Runs and interruptions', () => {
        it.each<[string, Scenario, string[]]>([
            [
                'runs a message at once',
                { at: { '0': 'a1' } },
                ['0 run a1', '0 answer a1'],
            ],
            [
                'interrupts a run two seconds after a newer message, and gives both to the next run',
                { at: { '0': 'a1', '500': 'a2' }, runs: [{ takes: 3000 }] },
                ['0 run a1', '2500 interrupt a1', '3000 run a1 a2', '3000 answer a1 a2'],
            ],
            [
                'interrupts a run after the configured time',
                { at: { '0': 'a1', '500': 'a2' }, runs: [{ takes: 3000 }], debounceMs: 700 },
                ['0 run a1', '1200 interrupt a1', '3000 run a1 a2', '3000 answer a1 a2'],
            ],
            [
                'counts the time from the newest message',
                { at: { '0': 'a1', '500': 'a2', '1500': 'a3' }, runs: [{ takes: 4000 }] },
                ['0 run a1', '3500 interrupt a1', '4000 run a1 a2 a3', '4000 answer a1 a2 a3'],
            ],
            [
                'lets a run finish that ends before the time is up, and waits for the rest of it',
                { at: { '0': 'a1', '500': 'a2' }, runs: [{ takes: 1000 }] },
                ['0 run a1', '1000 answer a1', '2500 run a2', '2500 answer a2'],
            ],
            [
                'counts the time from the newest message also after the run has ended',
                { at: { '0': 'a1', '500': 'a2', '1500': 'a3' }, runs: [{ takes: 1000 }] },
                ['0 run a1', '1000 answer a1', '3500 run a2 a3', '3500 answer a2 a3'],
            ],
            [
                'waits for messages that come shortly before and after the end of the interrupted run',
                { at: { '0': 'a1', '500': 'a2', '2800': 'a3', '3500': 'a4' }, runs: [{ takes: 3000, work: 'half' }] },
                ['0 run a1', '2500 interrupt a1', '5500 run a1 a2 a3 a4 after "half"', '5500 answer a1 a2 a3 a4'],
            ],
            [
                'starts one run only when the time is up twice before the interrupted run ends',
                { at: { '0': 'a1', '500': 'a2', '3000': 'a3' }, runs: [{ takes: 6000 }] },
                ['0 run a1', '2500 interrupt a1', '6000 run a1 a2 a3', '6000 answer a1 a2 a3'],
            ],
            [
                'interrupts the next run too, and then runs everything',
                { at: { '0': 'a1', '500': 'a2', '3500': 'a3' }, runs: [{ takes: 3000 }, { takes: 3000 }] },
                ['0 run a1', '2500 interrupt a1', '3000 run a1 a2', '5500 interrupt a1 a2', '6000 run a1 a2 a3', '6000 answer a1 a2 a3'],
            ],
            [
                'does not repeat a run that gives its answer in spite of the interruption',
                { at: { '0': 'a1', '500': 'a2' }, runs: [{ takes: 3000, ends: 'answered' }] },
                ['0 run a1', '2500 interrupt a1', '3000 answer a1', '3000 run a2', '3000 answer a2'],
            ],
            [
                'neither interrupts nor overtakes the delivery of an answer',
                { at: { '0': 'a1', '500': 'a2' }, runs: [{ deliveryTakes: 5000 }] },
                ['0 run a1', '0 answer a1', '5000 run a2', '5000 answer a2'],
            ],
            [
                'keeps the channels apart',
                { at: { '0': 'a1', '500': 'b1', '700': 'a2' }, runs: [{ takes: 3000 }, { takes: 4000 }] },
                ['0 run a1', '500 run b1', '2700 interrupt a1', '3000 run a1 a2', '3000 answer a1 a2', '4500 answer b1'],
            ],
        ])('%s', async (_title, scenario, expected) => {
            const { timeline } = await play(scenario);
            expect(timeline).toEqual(expected);
        });

        it('starts the next run in the step in which the interrupted one ends, so that no new message can come between', async () => {
            const first = Promise.withResolvers<ProcessResult>();
            const processor = mock<MessageProcessor>(endless).mockImplementationOnce(() => first.promise);
            coordinator = new MessageCoordinator({ processor });
            send(arrival('a1'));
            send(arrival('a2'));
            jest.advanceTimersByTime(2000);
            const runsAtTheEnd = first.promise.then(() => processor.mock.calls.length);
            first.resolve({ response: null, wasInterrupted: true });

            expect(await runsAtTheEnd).toBe(2);
        });

        it.each<[string, () => Promise<ProcessResult>]>([
            ['is interrupted', async () => ({ response: null, wasInterrupted: true })],
            ['answers', async () => ({ response: 'Answer', wasInterrupted: false })],
            ['fails', async () => {
                throw new Error('no answer');
            }],
        ])('runs a message at once that comes in the step in which the only run %s', async (_title, end) => {
            const ended = Promise.withResolvers<void>();
            const firstRun = ended.promise.then(end);
            const processor = mock<MessageProcessor>(endless).mockImplementationOnce(() => firstRun);
            coordinator = new MessageCoordinator({ processor });
            send(arrival('a1'));
            const sendAtTheEnd = async (): Promise<number> => {
                try {
                    await firstRun;
                } catch{
                    // The failure is the coordinator's to log. Here only its moment matters.
                }
                send(arrival('a2'));
                return processor.mock.calls.length;
            };
            const runsAfterSending = sendAtTheEnd();
            ended.resolve();

            expect(await runsAfterSending).toBe(2);
        });

        it('runs a message at once that comes in the step in which the delivery ends', async () => {
            const delivery = Promise.withResolvers<void>();
            const processor = mock<MessageProcessor>(endless).mockImplementationOnce(async () => ({ response: 'Answer', wasInterrupted: false }));
            const onResponse = mock(() => delivery.promise);
            coordinator = new MessageCoordinator({ processor, onResponse });
            send(arrival('a1'));
            await jest.advanceTimersByTimeAsync(0);
            expect(onResponse).toHaveBeenCalledTimes(1);
            const runsAfterSending = delivery.promise.then(() => {
                send(arrival('a2'));
                return processor.mock.calls.length;
            });
            delivery.resolve();

            expect(await runsAfterSending).toBe(2);
        });
    });

    describe('Many waiting messages', () => {
        it.each<[string, Scenario, string[]]>([
            [
                'gives sixty waiting messages to the next runs in order, fifty at a time',
                { at: { '0': 'a1', '500': range(2, 61) }, runs: [{ takes: 3000 }] },
                ['0 run a1', '2500 interrupt a1', `3000 run ${range(1, 50)}`, `3000 answer ${range(1, 50)}`, `3000 run ${range(51, 61)}`, `3000 answer ${range(51, 61)}`],
            ],
            [
                'keeps the messages behind a full batch when a newer one interrupts it',
                { at: { '0': 'a1', '500': range(2, 55), '3500': 'a56' }, runs: [{ takes: 3000 }, { takes: 3000 }] },
                [
                    '0 run a1', '2500 interrupt a1', `3000 run ${range(1, 50)}`, `5500 interrupt ${range(1, 50)}`,
                    `6000 run ${range(1, 50)}`, `6000 answer ${range(1, 50)}`, `6000 run ${range(51, 56)}`, `6000 answer ${range(51, 56)}`,
                ],
            ],
            [
                'keeps every message that comes after a run has ended and before the time is up',
                { at: { '0': 'a1', '500': 'a2', '1500': range(3, 62) }, runs: [{ takes: 1000 }] },
                ['0 run a1', '1000 answer a1', `3500 run ${range(2, 51)}`, `3500 answer ${range(2, 51)}`, `3500 run ${range(52, 62)}`, `3500 answer ${range(52, 62)}`],
            ],
        ])('%s', async (_title, scenario, expected) => {
            const { timeline } = await play(scenario);
            expect(timeline).toEqual(expected);
        });
    });

    describe('Partial work', () => {
        it.each<[string, Scenario, string[]]>([
            [
                'gives the work of an interrupted run to the next run, and to that one only',
                { at: { '0': 'a1', '500': 'a2', '3200': 'a3' }, runs: [{ takes: 3000, work: 'half' }, { takes: 500 }] },
                ['0 run a1', '2500 interrupt a1', '3000 run a1 a2 after "half"', '3500 answer a1 a2', '5200 run a3', '5200 answer a3'],
            ],
            [
                'replaces the work of the first interrupted run by that of the second',
                { at: { '0': 'a1', '500': 'a2', '3500': 'a3' }, runs: [{ takes: 3000, work: 'first' }, { takes: 3000, work: 'second' }] },
                ['0 run a1', '2500 interrupt a1', '3000 run a1 a2 after "first"', '5500 interrupt a1 a2', '6000 run a1 a2 a3 after "second"', '6000 answer a1 a2 a3'],
            ],
            [
                'gives no work on when the second interrupted run reports none',
                { at: { '0': 'a1', '500': 'a2', '3500': 'a3' }, runs: [{ takes: 3000, work: 'first' }, { takes: 3000 }] },
                ['0 run a1', '2500 interrupt a1', '3000 run a1 a2 after "first"', '5500 interrupt a1 a2', '6000 run a1 a2 a3', '6000 answer a1 a2 a3'],
            ],
            [
                'gives no work on from a run that ended with an answer',
                { at: { '0': 'a1', '500': 'a2' }, runs: [{ takes: 3000, ends: 'answered', work: 'all' }] },
                ['0 run a1', '2500 interrupt a1', '3000 answer a1', '3000 run a2', '3000 answer a2'],
            ],
            [
                'gives the work of a run that something else interrupted to a message that waits',
                { at: { '0': 'a1', '500': 'a2' }, runs: [{ takes: 1000, ends: 'interrupted', work: 'half' }] },
                ['0 run a1', '2500 run a2 after "half"', '2500 answer a2'],
            ],
            [
                'forgets the work of a run that something else interrupted when no message waits',
                { at: { '0': 'a1', '1500': 'a2' }, runs: [{ takes: 1000, ends: 'interrupted', work: 'half' }] },
                ['0 run a1', '1500 run a2', '1500 answer a2'],
            ],
        ])('%s', async (_title, scenario, expected) => {
            const { timeline } = await play(scenario);
            expect(timeline).toEqual(expected);
        });
    });

    describe('What the processor and the callback get', () => {
        it('passes on the contexts, the work, the result and the Discord messages unchanged', async () => {
            const [first, second] = [arrival('a1'), arrival('a2')];
            const work = { ...wrote('half'), thinking: 'thoughts', pendingToolUse: { type: 'tool_use' as const, id: 'tool-1', name: 'Read', input: {} } };
            const answer: ProcessResult = { response: null, sessionId: 'session-123', wasInterrupted: false, envelopeId: 'envelope-1' };
            const processor = mock(async (_contexts: DiscordMessageContext[], _continuation: ContinuationContext | null, signal: AbortSignal): Promise<ProcessResult> => {
                if(processor.mock.calls.length === 2) {
                    return answer;
                }
                await passes(3000);
                return { response: null, sessionId: 'session-123', wasInterrupted: signal.aborted, partialWork: work };
            });
            const onResponse = mock(async (_result: ProcessResult, _first: Message, _batch: Message[]): Promise<void> => undefined);
            coordinator = new MessageCoordinator({ processor, onResponse });
            send(first);
            send(second);
            await jest.advanceTimersByTimeAsync(3000);

            expect(processor.mock.calls).toEqual([
                [[first.context], null, expect.any(AbortSignal)],
                [[first.context, second.context], { partialWork: work }, expect.any(AbortSignal)],
            ]);
            expect(onResponse).toHaveBeenCalledTimes(1);
            const [result, message, batch] = onResponse.mock.calls[0];
            expect(result).toBe(answer);
            expect(message).toBe(first.message);
            expect(batch).toEqual([first.message, second.message]);
        });

        it('runs one message after the other without a callback', async () => {
            mockLogger.error.mockClear();
            const processor = mock(async (_contexts: DiscordMessageContext[]): Promise<ProcessResult> => ({ response: 'Answer', wasInterrupted: false }));
            coordinator = new MessageCoordinator({ processor });
            send(arrival('a1'));
            await jest.advanceTimersByTimeAsync(1);
            send(arrival('a2'));
            await jest.advanceTimersByTimeAsync(1);

            expect(processor.mock.calls.map(([contexts]) => contexts.map(({ messageId }) => messageId))).toEqual([['a1'], ['a2']]);
            expect(mockLogger.error).not.toHaveBeenCalled();
        });
    });

    describe('Failures', () => {
        const failed = (time: number, error: string, phase: string, ids: string): string =>
            `${time} MessageCoordinator: processing failed: ${error} ${JSON.stringify({ channelId: 'a', messageIds: ids.split(' '), phase })}`;

        it.each<[string, Scenario, string[]]>([
            [
                'logs a run that fails, does not repeat it, and goes on with the next message',
                { at: { '0': 'a1', '500': 'a2' }, runs: [{ takes: 1000, ends: 'rejected' }] },
                ['0 run a1', failed(1000, 'no answer', 'processor', 'a1'), '2500 run a2', '2500 answer a2'],
            ],
            [
                'gives the messages of an interrupted run that fails to the next run',
                { at: { '0': 'a1', '500': 'a2' }, runs: [{ takes: 3000, ends: 'rejected' }] },
                ['0 run a1', '2500 interrupt a1', failed(3000, 'no answer', 'processor', 'a1'), '3000 run a1 a2', '3000 answer a1 a2'],
            ],
            [
                'is free for the next message after a processor that throws at once',
                { at: { '0': 'a1', '500': 'a2' }, runs: [{ ends: 'thrown' }] },
                ['0 run a1', failed(0, 'no answer', 'processor', 'a1'), '500 run a2', '500 answer a2'],
            ],
            [
                'goes on with the messages behind a full batch that fails',
                { at: { '0': 'a1', '500': range(2, 52) }, runs: [{ takes: 3000 }, { ends: 'thrown' }] },
                [
                    '0 run a1', '2500 interrupt a1', `3000 run ${range(1, 50)}`, failed(3000, 'no answer', 'processor', range(1, 50)),
                    '3000 run a51 a52', '3000 answer a51 a52',
                ],
            ],
            [
                'logs a delivery that fails, and does not repeat it',
                { at: { '0': 'a1', '500': 'a2' }, runs: [{ deliveryFails: true }] },
                ['0 run a1', '0 answer a1', failed(0, 'not delivered', 'onResponse', 'a1'), '500 run a2', '500 answer a2'],
            ],
            [
                'does not repeat a delivery that fails after an interruption that came too late',
                { at: { '0': 'a1', '500': 'a2' }, runs: [{ takes: 3000, ends: 'answered', deliveryFails: true }] },
                [
                    '0 run a1', '2500 interrupt a1', '3000 answer a1', failed(3000, 'not delivered', 'onResponse', 'a1'),
                    '3000 run a2', '3000 answer a2',
                ],
            ],
        ])('%s', async (_title, scenario, expected) => {
            const { timeline } = await play(scenario);
            expect(timeline).toEqual(expected);
        });
    });

    describe('Typing indicator', () => {
        const works = async (): Promise<void> => undefined;
        const rejects = async (): Promise<void> => {
            throw new Error('rate limited');
        };
        const throws = (): Promise<void> => {
            throw new Error('rate limited');
        };

        it.each<[string, Scenario, string[]]>([
            [
                'shows typing at once and every eight seconds until the run ends',
                { at: { '0': 'a1' }, runs: [{ takes: 17_000 }], typing: { a1: works } },
                ['0 typing a1', '0 run a1', '8000 typing a1', '16000 typing a1', '17000 answer a1'],
            ],
            [
                'shows typing until the answer is delivered',
                { at: { '0': 'a1' }, runs: [{ deliveryTakes: 9000 }], typing: { a1: works } },
                ['0 typing a1', '0 run a1', '0 answer a1', '8000 typing a1'],
            ],
            [
                'shows typing on until the interrupted run ends, and again from the start of the next one',
                { at: { '0': 'a1', '500': 'a2' }, runs: [{ takes: 9000 }, { takes: 9000 }], typing: { a1: works } },
                ['0 typing a1', '0 run a1', '2500 interrupt a1', '8000 typing a1', '9000 typing a1', '9000 run a1 a2', '17000 typing a1', '18000 answer a1 a2'],
            ],
            [
                'uses the typing channel of the newest message that brings one',
                { at: { '0': 'a1', '500': 'a2' }, runs: [{ takes: 9000 }], typing: { a1: works, a2: works } },
                ['0 typing a1', '0 run a1', '2500 interrupt a1', '8000 typing a2', '9000 typing a2', '9000 run a1 a2', '9000 answer a1 a2'],
            ],
            [
                'logs a typing indicator that is refused, and the run goes on',
                { at: { '0': 'a1' }, runs: [{ takes: 9000 }], typing: { a1: rejects } },
                [
                    '0 typing a1', '0 run a1', '0 MessageCoordinator: initial typing indicator failed: rate limited {}',
                    '8000 typing a1', '8000 MessageCoordinator: typing indicator refresh failed: rate limited {}', '9000 answer a1',
                ],
            ],
            [
                'logs a typing indicator that throws at once, and the run goes on',
                { at: { '0': 'a1' }, runs: [{ takes: 9000 }], typing: { a1: throws } },
                [
                    '0 typing a1', '0 MessageCoordinator: initial typing indicator failed: rate limited {}', '0 run a1',
                    '8000 typing a1', '8000 MessageCoordinator: typing indicator refresh failed: rate limited {}', '9000 answer a1',
                ],
            ],
        ])('%s', async (_title, scenario, expected) => {
            const { timeline } = await play(scenario);
            expect(timeline).toEqual(expected);
        });

        it('logs the start of the indicator', async () => {
            await play({ at: { '0': 'a1' }, typing: { a1: works } });
            expect(mockLogger.debug.mock.calls).toEqual([[{ hasExisting: false, channelId: 'present', msg: 'startTypingIndicator called' }]]);
        });

        it('neither starts nor stops an indicator without a typing channel', async () => {
            using clear = spyOn(globalThis, 'clearInterval');
            const { timeline } = await play({ at: { '0': 'a1' } });
            expect(timeline).toEqual(['0 run a1', '0 answer a1']);
            expect(mockLogger.debug).not.toHaveBeenCalled();
            expect(clear).not.toHaveBeenCalled();
        });

        it('keeps one refresh when the indicator is started twice', async () => {
            const sendTyping = mock(works);
            coordinator = new MessageCoordinator({ processor: endless });
            const { context, message } = arrival('a1');
            coordinator.handleMessage(context, message, { sendTyping });
            // eslint-disable-next-line @typescript-eslint/dot-notation -- no message can start it twice: the end of a run stops it first
            coordinator['startTypingIndicator'](coordinator['getOrCreateState'](context.channelId));
            expect(sendTyping).toHaveBeenCalledTimes(1);
            await jest.advanceTimersByTimeAsync(8000);
            expect(sendTyping).toHaveBeenCalledTimes(2);
        });
    });

    describe('Removal and stop', () => {
        const ever = { takes: 1_000_000 };
        const works = async (): Promise<void> => undefined;
        const a = createChannelId('a');
        const b = createChannelId('b');
        const unknown = createChannelId('x');

        it.each<[string, Scenario, string[], string[]]>([
            [
                'interrupts the run of a removed channel, and drops its timers and waiting messages',
                { at: { '0': 'a1', '500': 'a2', '1000': subject => subject.removeChannel(a) }, runs: [{ takes: 9000 }], typing: { a1: works } },
                // The one timer is that of the processor, which takes its time to end.
                ['0 typing a1', '0 run a1', '1000 interrupt a1', '1000 timers left: 1'], [],
            ],
            [
                'drops the waiting messages of a removed channel that has no run',
                { at: { '0': 'a1', '500': 'a2', '1000': subject => subject.removeChannel(a) }, runs: [{ takes: 700 }] },
                ['0 run a1', '700 answer a1', '1000 timers left: 0'], [],
            ],
            [
                'does not make a removed channel again when its run ends with an answer',
                { at: { '0': 'a1', '1000': subject => subject.removeChannel(a) }, runs: [{ takes: 3000, ends: 'answered' }] },
                ['0 run a1', '1000 interrupt a1', '1000 timers left: 1', '3000 answer a1'], [],
            ],
            [
                'keeps the late end of a removed run away from a channel that is in use again',
                { at: { '0': 'a1', '1000': subject => subject.removeChannel(a), '1500': 'a2', '2800': 'a3' }, runs: [{ takes: 3000 }, { takes: 3000 }] },
                ['0 run a1', '1000 interrupt a1', '1000 timers left: 1', '1500 run a2', '4500 answer a2', '4800 run a3', '4800 answer a3'], ['a'],
            ],
            [
                'leaves the other channels alone when it removes one that it does not know',
                { at: { '0': 'a1', '1000': subject => subject.removeChannel(unknown) }, runs: [{ takes: 3000 }] },
                ['0 run a1', '1000 timers left: 1', '3000 answer a1'], ['a'],
            ],
            [
                'removes the channels of a guild and no other',
                { at: { '0': 'a1 b1 c1', '1000': subject => subject.removeGuildChannels([a, unknown, b]) }, runs: [ever, ever, ever] },
                ['0 run a1', '0 run b1', '0 run c1', '1000 interrupt a1', '1000 interrupt b1', '1000 timers left: 3'], ['c'],
            ],
            [
                'stops every channel',
                { at: { '0': 'a1 b1 c1', '500': 'a2 b2 c2', '1000': subject => subject.stop() }, runs: [ever, ever, ever], typing: { a1: works } },
                ['0 typing a1', '0 run a1', '0 run b1', '0 run c1', '1000 interrupt a1', '1000 interrupt b1', '1000 interrupt c1', '1000 timers left: 3'], [],
            ],
        ])('%s', async (_title, scenario, expected, channels) => {
            const played = await play(scenario);
            expect(played.timeline).toEqual(expected);
            expect(played.channels).toEqual(channels);
        });
    });
});
