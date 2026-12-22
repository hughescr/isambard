import { afterEach, beforeEach, describe, expect, jest, mock, test } from 'bun:test';
import type { Message, TextChannel } from 'discord.js';
import { createVerifiedSender, type VerifiedSender } from '../../../../src/integrations/discord/direct-send';
import { appendDeliveryCode } from '../../../../src/utils/delivery-code';
import { mockLogger, mockWithDiscordRetry, originalWithDiscordRetry } from '../../../setup';

const BOT_ID = 'bot-user-1';
const TOKEN = 'izabc000000';
const LOST_RESPONSE = Object.assign(new Error('Connection reset'), { code: 'ECONNRESET' });
const REFUSED = Object.assign(new Error('Missing Permissions'), { code: 50_013, status: 403 });

function historyMessage(id: string, token: string, authorId = BOT_ID): Message {
    return { id, content: appendDeliveryCode('hello', token), author: { id: authorId } } as unknown as Message;
}

function historyOf(...messages: Message[]): Map<string, Message> {
    return new Map(messages.map(message => [message.id, message]));
}

function makeChannel(fetch: () => Promise<unknown>, botId: string | null = BOT_ID): { channel: TextChannel, fetch: ReturnType<typeof mock> } {
    const fetchMock = mock(fetch);
    return { channel: { id: 'ch-1', client: { user: botId === null ? null : { id: botId } }, messages: { fetch: fetchMock } } as unknown as TextChannel, fetch: fetchMock };
}

function failing(error: unknown): ReturnType<typeof mock<() => Promise<Message>>> {
    return mock(async (): Promise<Message> => {
        throw error;
    });
}

/** Lets every promise that is already able to settle do so. */
async function flush(): Promise<void> {
    for(let i = 0; i < 20; i++) {
        // eslint-disable-next-line no-await-in-loop -- each turn of the microtask queue may enable the next
        await Promise.resolve();
    }
}

/** Runs the next `operation` handed to withDiscordRetry with the real retry policy, minus its waits. */
function useRealRetryOnce(): void {
    mockWithDiscordRetry.mockImplementationOnce(async <T>(operation: () => Promise<T>): Promise<T> => originalWithDiscordRetry(operation, { deps: { sleep: async () => undefined } }));
}

/** Observes how `work` settles without awaiting it. */
function observe<T>(work: Promise<T>): { value?: T, error?: unknown } {
    const outcome: { value?: T, error?: unknown } = {};
    void (async () => {
        try {
            outcome.value = await work;
        } catch (error: unknown) {
            outcome.error = error;
        }
    })();
    return outcome;
}

let sender: VerifiedSender;

beforeEach(() => {
    sender = createVerifiedSender();
    jest.useFakeTimers();
    mockLogger.warn.mockClear();
});

afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    mock.restore();
});

describe('sendMessage', () => {
    test('returns the sent message without reading history when the send succeeds', async () => {
        const sent = { id: 'sent' } as Message;
        const { channel, fetch } = makeChannel(async () => historyOf());

        await expect(sender.sendMessage(channel, TOKEN, async () => sent)).resolves.toBe(sent);
        expect(fetch).not.toHaveBeenCalled();
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test.each([
        ['a lost connection', LOST_RESPONSE],
        ['a server error', Object.assign(new Error('Bad Gateway'), { status: 502 })],
        ['a request timeout', Object.assign(new Error('aborted'), { name: 'AbortError' })],
    ])('after %s, returns the message that carries the delivery code and sends nothing more', async (_label, error) => {
        const posted = historyMessage('posted', TOKEN);
        const { channel, fetch } = makeChannel(async () => historyOf(historyMessage('other', 'izother000000'), posted));
        const send = failing(error);

        await expect(sender.sendMessage(channel, TOKEN, send)).resolves.toBe(posted);
        expect(send).toHaveBeenCalledTimes(1);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch).toHaveBeenCalledWith({ limit: 100 });
        expect(mockLogger.warn.mock.calls).toEqual([[{ err: error, found: true, msg: 'A direct Discord send had an ambiguous result; looked for it on Discord' }]]);
        expect(jest.getTimerCount()).toBe(0);
    });

    test('rethrows a definite refusal without reading history', async () => {
        const { channel, fetch } = makeChannel(async () => historyOf(historyMessage('posted', TOKEN)));

        await expect(sender.sendMessage(channel, TOKEN, failing(REFUSED))).rejects.toBe(REFUSED);
        expect(fetch).not.toHaveBeenCalled();
    });

    test('checks history when a refusal follows an attempt whose response was lost', async () => {
        useRealRetryOnce();
        const posted = historyMessage('posted', TOKEN);
        const { channel } = makeChannel(async () => historyOf(posted));
        const send = failing(REFUSED).mockImplementationOnce(async () => {
            throw LOST_RESPONSE;
        });

        await expect(sender.sendMessage(channel, TOKEN, send)).resolves.toBe(posted);
        expect(send).toHaveBeenCalledTimes(2);
    });

    test('looks again after one second, then three, for a history that lags, and then gives up with the send\'s error', async () => {
        const { channel, fetch } = makeChannel(async () => historyOf(historyMessage('copy', TOKEN, 'someone-else')));
        const outcome = observe(sender.sendMessage(channel, TOKEN, failing(LOST_RESPONSE)));

        await flush();
        expect(fetch).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(999);
        await flush();
        expect(fetch).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(1);
        await flush();
        expect(fetch).toHaveBeenCalledTimes(2);
        jest.advanceTimersByTime(2999);
        await flush();
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(outcome).toEqual({});
        jest.advanceTimersByTime(1);
        await flush();

        expect(fetch).toHaveBeenCalledTimes(3);
        expect(outcome.error).toBe(LOST_RESPONSE);
        expect(mockLogger.warn.mock.calls).toEqual([[{ err: LOST_RESPONSE, found: false, msg: 'A direct Discord send had an ambiguous result; looked for it on Discord' }]]);
        expect(jest.getTimerCount()).toBe(0);
    });

    test('a read that fails is logged and followed by the next look', async () => {
        const posted = historyMessage('posted', TOKEN);
        const unreadable = new Error('history is down');
        const { channel, fetch } = makeChannel(async () => historyOf(posted));
        fetch.mockImplementationOnce(async () => {
            throw unreadable;
        });
        const outcome = observe(sender.sendMessage(channel, TOKEN, failing(LOST_RESPONSE)));

        await flush();
        expect(mockLogger.warn.mock.calls).toEqual([[{ err: unreadable, msg: 'Could not look for an unconfirmed Discord send' }]]);
        jest.advanceTimersByTime(1000);
        await flush();

        expect(outcome.value).toBe(posted);
    });

    test('proves nothing for a client that does not know its own user id', async () => {
        const anonymous = { ...historyMessage('posted', TOKEN), author: {} } as unknown as Message;
        const { channel } = makeChannel(async () => historyOf(anonymous), null);
        const outcome = observe(sender.sendMessage(channel, TOKEN, failing(LOST_RESPONSE)));

        await flush();
        jest.advanceTimersByTime(1000);
        await flush();
        jest.advanceTimersByTime(3000);
        await flush();

        expect(outcome.error).toBe(LOST_RESPONSE);
    });

    test('returns the message when only the third look finds it', async () => {
        const posted = historyMessage('posted', TOKEN);
        const { channel, fetch } = makeChannel(async () => historyOf(posted));
        fetch.mockImplementationOnce(async () => historyOf()).mockImplementationOnce(async () => historyOf());
        const outcome = observe(sender.sendMessage(channel, TOKEN, failing(LOST_RESPONSE)));

        await flush();
        jest.advanceTimersByTime(1000);
        await flush();
        expect(outcome).toEqual({});
        jest.advanceTimersByTime(3000);
        await flush();

        expect(outcome.value).toBe(posted);
        expect(fetch).toHaveBeenCalledTimes(3);
    });

    test.each([
        ['answers', async () => historyOf()],
        ['fails', async (): Promise<Map<string, Message>> => {
            throw new Error('too late');
        }],
    ])('gives up after ten seconds when a read hangs, and does nothing more once it %s', async (_label, settle) => {
        const gate = Promise.withResolvers<void>();
        const { channel, fetch } = makeChannel(async () => {
            await gate.promise;
            return settle();
        });
        const outcome = observe(sender.sendMessage(channel, TOKEN, failing(LOST_RESPONSE)));

        await flush();
        jest.advanceTimersByTime(9999);
        await flush();
        expect(outcome).toEqual({});
        jest.advanceTimersByTime(1);
        await flush();
        expect(outcome.error).toBe(LOST_RESPONSE);
        expect(jest.getTimerCount()).toBe(0);

        gate.resolve();
        await flush();
        expect(jest.getTimerCount()).toBe(0);
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    test.each([
        ['first', 1, 9500],
        ['second', 2, 6500],
    ])('gives up at ten seconds during the pause after the %s look, leaving no timer and no further read', async (_label, reads, slowReadMs) => {
        const { channel, fetch } = makeChannel(async () => historyOf());
        if(reads === 2) {
            fetch.mockImplementationOnce(async () => historyOf());
        }
        fetch.mockImplementationOnce(async () => {
            const { promise, resolve } = Promise.withResolvers<Map<string, Message>>();
            // ast-grep-ignore: no-test-set-timeout -- runs on fake timers; it only orders the slow answer before the limit
            setTimeout(() => {
                resolve(historyOf());
            }, slowReadMs);
            return promise;
        });
        const outcome = observe(sender.sendMessage(channel, TOKEN, failing(LOST_RESPONSE)));
        await flush();
        if(reads === 2) {
            jest.advanceTimersByTime(1000);
            await flush();
        }
        jest.advanceTimersByTime(slowReadMs);
        await flush();
        expect(outcome).toEqual({});

        jest.advanceTimersByTime(reads === 2 ? 2500 : 500);
        expect(jest.getTimerCount()).toBe(0);
        await flush();

        expect(outcome.error).toBe(LOST_RESPONSE);
        expect(fetch).toHaveBeenCalledTimes(reads);
        expect(jest.getTimerCount()).toBe(0);
    });
});

describe('startThread', () => {
    function makeMessage(startThread: () => Promise<unknown>, fetchThread: () => Promise<unknown>): { message: Message, startThread: ReturnType<typeof mock>, fetchThread: ReturnType<typeof mock> } {
        const start = mock(startThread);
        const fetch = mock(fetchThread);
        return { message: { id: 'msg-1', startThread: start, client: { channels: { fetch } } } as unknown as Message, startThread: start, fetchThread: fetch };
    }

    test('starts the thread under its name without looking for one', async () => {
        const { message, startThread, fetchThread } = makeMessage(async () => ({ id: 'thread-1' }), async () => null);

        await expect(sender.startThread(message, 'Plans')).resolves.toEqual({ id: 'thread-1' });
        expect(startThread).toHaveBeenCalledWith({ name: 'Plans' });
        expect(fetchThread).not.toHaveBeenCalled();
    });

    test('returns the message\'s thread when the first response was lost and the retry is told it already exists', async () => {
        useRealRetryOnce();
        const alreadyCreated = Object.assign(new Error('A thread has already been created for this message'), { code: 160_004, status: 400 });
        const { message, startThread, fetchThread } = makeMessage(async () => {
            throw alreadyCreated;
        }, async () => ({ id: 'msg-1' }));
        startThread.mockImplementationOnce(async () => {
            throw LOST_RESPONSE;
        });

        await expect(sender.startThread(message, 'Plans')).resolves.toEqual({ id: 'msg-1' });
        // A thread started from a message has that message's id.
        expect(fetchThread).toHaveBeenCalledWith('msg-1');
    });

    test('returns the message\'s thread when even the first attempt is told that it already exists', async () => {
        const { message, startThread } = makeMessage(async () => {
            throw Object.assign(new Error('A thread has already been created for this message'), { code: 160_004, status: 400 });
        }, async () => ({ id: 'msg-1' }));

        await expect(sender.startThread(message, 'Plans')).resolves.toEqual({ id: 'msg-1' });
        expect(startThread).toHaveBeenCalledTimes(1);
    });

    test('rethrows the failure when no thread turns up', async () => {
        const { message, fetchThread } = makeMessage(async () => {
            throw LOST_RESPONSE;
        }, async () => null);
        const outcome = observe(sender.startThread(message, 'Plans'));

        await flush();
        jest.advanceTimersByTime(1000);
        await flush();
        jest.advanceTimersByTime(3000);
        await flush();

        expect(outcome.error).toBe(LOST_RESPONSE);
        expect(fetchThread).toHaveBeenCalledTimes(3);
    });

    test.each([
        ['another refusal', REFUSED],
        ['null', null],
        ['undefined', undefined],
    ])('rethrows %s without looking for a thread', async (_label, error) => {
        const { message, fetchThread } = makeMessage(async () => {
            throw error;
        }, async () => ({ id: 'msg-1' }));

        await expect(sender.startThread(message, 'Plans')).rejects.toBe(error);
        expect(fetchThread).not.toHaveBeenCalled();
    });
});

describe('stop', () => {
    const STOPPED = { name: 'DirectSendsStoppedError', message: 'Discord sends have stopped because Isambard is shutting down' };

    test('refuses later sends and thread starts without a request', async () => {
        const { channel } = makeChannel(async () => historyOf());
        const send = mock(async () => ({ id: 'sent' } as Message));
        const startThread = mock(async () => ({ id: 'thread-1' }));
        sender.stop();

        await expect(sender.sendMessage(channel, TOKEN, send)).rejects.toMatchObject(STOPPED);
        await expect(sender.startThread({ startThread } as unknown as Message, 'Plans')).rejects.toMatchObject(STOPPED);
        expect(send).not.toHaveBeenCalled();
        expect(startThread).not.toHaveBeenCalled();
    });

    test('rejects a send that finishes afterwards, so its caller does not go on', async () => {
        const answer = Promise.withResolvers<Message>();
        const { channel, fetch } = makeChannel(async () => historyOf());
        const outcome = observe(sender.sendMessage(channel, TOKEN, () => answer.promise));
        await flush();
        sender.stop();
        answer.resolve({ id: 'sent' } as Message);
        await flush();

        expect(outcome.error).toMatchObject(STOPPED);
        expect(fetch).not.toHaveBeenCalled();
    });

    test('does not begin to look for a send whose response is lost afterwards', async () => {
        const answer = Promise.withResolvers<Message>();
        const { channel, fetch } = makeChannel(async () => historyOf());
        const outcome = observe(sender.sendMessage(channel, TOKEN, () => answer.promise));
        await flush();
        sender.stop();
        answer.reject(LOST_RESPONSE);
        await flush();

        expect(outcome.error).toBe(LOST_RESPONSE);
        expect(fetch).not.toHaveBeenCalled();
        expect(jest.getTimerCount()).toBe(0);
    });

    test.each([
        ['while a read hangs', async () => Promise.withResolvers<Map<string, Message>>().promise],
        ['during a pause', async () => historyOf()],
    ])('ends a running look at once %s, with the send\'s own error', async (_label, read) => {
        const { channel, fetch } = makeChannel(read);
        const outcome = observe(sender.sendMessage(channel, TOKEN, failing(LOST_RESPONSE)));
        await flush();
        expect(outcome).toEqual({});
        sender.stop();
        await flush();

        expect(outcome.error).toBe(LOST_RESPONSE);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(jest.getTimerCount()).toBe(0);
    });
});
