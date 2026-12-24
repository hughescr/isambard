import { describe, test, expect, beforeEach, afterEach, mock, jest } from 'bun:test';
import { mockLogger } from '../../../setup';
import { EmailFolder } from '@/config';
import type { EmailProcessor } from '@/integrations/email/email-processor';
import type { EmailMetadata } from '@/integrations/email/types';
import type { WildDuckClient, WildDuckMessageSummary } from '@/integrations/email/wildduck-client';
import { createWildDuckListener, type WildDuckListener } from '@/integrations/email/wildduck-listener';

const FIVE_MINUTES = 300_000;

function makeEmail(uid: number): EmailMetadata {
    return {
        uid,
        messageId:      `<msg-${uid}@example.com>`,
        from:           { address: 'sender@example.com' },
        to:             [{ address: 'recv@rungie.com' }],
        cc:             [],
        subject:        `Test email ${uid}`,
        date:           new Date('2024-01-15T10:00:00Z'),
        bodyText:       'Body text',
        hasAttachments: false,
        headers:        {},
        attachments:    [],
    };
}

/** `count` unread mails, uids from 1. */
function inbox(count: number): WildDuckMessageSummary[] {
    return Array.from({ length: count }, (_, i) => ({
        id:          i + 1,
        from:        { address: 'sender@example.com', name: 'Sender' },
        subject:     `Test email ${i + 1}`,
        date:        '2024-01-15T10:00:00Z',
        intro:       'Body text',
        attachments: [],
    }));
}

/** Enough microtask turns for a pass over a full batch to settle. */
async function flush(): Promise<void> {
    for(let turn = 0; turn < 150; turn++) {
        // eslint-disable-next-line no-await-in-loop -- each turn drains one microtask hop of the pass's promise chain.
        await Promise.resolve();
    }
}

describe('createWildDuckListener', () => {
    let listMessages: ReturnType<typeof mock<(folder: string, options: unknown) => Promise<WildDuckMessageSummary[]>>>;
    let getFullMessage: ReturnType<typeof mock<(folder: string, uid: number) => Promise<EmailMetadata | null>>>;
    let processEmail: ReturnType<typeof mock<(email: EmailMetadata) => Promise<void>>>;
    let sendEvent: ReturnType<typeof mock<(service: string, event: unknown) => void>>;
    let listener: WildDuckListener;

    function build(withHealth: boolean): WildDuckListener {
        return createWildDuckListener({
            wildDuckClient: { listMessages, getFullMessage } as unknown as WildDuckClient,
            processor:      { processEmail } as unknown as EmailProcessor,
            healthRegistry: withHealth ? { sendEvent } : undefined,
        });
    }

    /** Let `ms` pass, and the pass that comes due finish. */
    async function elapse(ms: number): Promise<void> {
        jest.advanceTimersByTime(ms);
        await flush();
    }

    /** Start the listener as the application does, and let the first pass finish. */
    async function begin(): Promise<void> {
        listener.start();
        listener.wake();
        await elapse(1);
    }

    beforeEach(() => {
        jest.useFakeTimers();
        mockLogger.warn.mockClear();
        mockLogger.debug.mockClear();
        listMessages = mock(async () => []);
        getFullMessage = mock(async (_folder: string, uid: number) => makeEmail(uid));
        processEmail = mock(async () => undefined);
        sendEvent = mock(() => undefined);
        listener = build(true);
    });

    afterEach(async () => {
        await listener.stop();
        jest.useRealTimers();
    });

    test('reads the Inbox at once, then every five minutes', async () => {
        await begin();
        expect(listMessages.mock.calls).toEqual([[EmailFolder.Inbox, { unseen: true, limit: 21 }]]);

        await elapse(FIVE_MINUTES - 1);
        expect(listMessages).toHaveBeenCalledTimes(1);
        await elapse(1);
        expect(listMessages).toHaveBeenCalledTimes(2);
        await elapse(FIVE_MINUTES);
        expect(listMessages).toHaveBeenCalledTimes(3);
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test('a mail server that is down at the start is asked again, and its mail is read once it is back', async () => {
        listMessages.mockRejectedValueOnce(new Error('connection refused')).mockResolvedValueOnce(inbox(1));

        await begin();
        expect(mockLogger.warn.mock.calls).toEqual([[{ error: 'connection refused', msg: 'Poll cycle failed, will retry' }]]);
        expect(processEmail).not.toHaveBeenCalled();
        await elapse(FIVE_MINUTES - 1);
        expect(listMessages).toHaveBeenCalledTimes(1);

        await elapse(1);
        expect(processEmail.mock.calls).toEqual([[makeEmail(1)]]);
    });

    test('processes every listed mail in order', async () => {
        listMessages.mockResolvedValueOnce(inbox(6));

        await begin();

        expect(getFullMessage.mock.calls).toEqual([1, 2, 3, 4, 5, 6].map(uid => [EmailFolder.Inbox, uid]));
        expect(processEmail.mock.calls).toEqual([1, 2, 3, 4, 5, 6].map(uid => [makeEmail(uid)]));
    });

    test('skips a mail that is gone when it is fetched', async () => {
        listMessages.mockResolvedValueOnce(inbox(2));
        getFullMessage.mockResolvedValueOnce(null);

        await begin();

        expect(processEmail.mock.calls).toEqual([[makeEmail(2)]]);
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test('logs a mail that cannot be fetched or processed, and goes on with the others', async () => {
        listMessages.mockResolvedValueOnce(inbox(3));
        getFullMessage.mockRejectedValueOnce(new Error('fetch failed'));
        processEmail.mockRejectedValueOnce('plain failure');

        await begin();

        expect(processEmail.mock.calls).toEqual([[makeEmail(2)], [makeEmail(3)]]);
        expect(mockLogger.warn).toHaveBeenCalledTimes(2);
        expect(mockLogger.warn).toHaveBeenCalledWith({ uid: 1, error: 'fetch failed', msg: 'Failed to process email, continuing' });
        expect(mockLogger.warn).toHaveBeenCalledWith({ uid: 2, error: 'plain failure', msg: 'Failed to process email, continuing' });
        expect(sendEvent).not.toHaveBeenCalled();
    });

    test('a list with a malformed entry fails the pass before any mail is in hand, and is asked for again', async () => {
        // The client passes the server's JSON on unchecked, so the type does not exclude this.
        listMessages.mockResolvedValueOnce([...inbox(1), null as unknown as WildDuckMessageSummary]);

        await begin();
        expect(getFullMessage).not.toHaveBeenCalled();
        expect(mockLogger.warn.mock.calls).toEqual([[{ error: expect.any(String), msg: 'Poll cycle failed, will retry' }]]);

        await elapse(FIVE_MINUTES);
        expect(listMessages).toHaveBeenCalledTimes(2);
    });

    describe('more mail than one pass takes', () => {
        test('processes 20 mails, says that more wait, and goes again at once', async () => {
            listMessages.mockResolvedValueOnce(inbox(21));

            await begin();
            expect(processEmail.mock.calls.map(([email]) => email.uid)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
            expect(mockLogger.warn.mock.calls).toEqual([[{
                total:     21,
                processed: 20,
                msg:       'Email batch cap reached; remaining emails will be processed next poll',
            }]]);
            expect(listMessages).toHaveBeenCalledTimes(1);

            await elapse(1);
            expect(listMessages).toHaveBeenCalledTimes(2);
        });

        test('goes again at once when a single mail left the Inbox', async () => {
            listMessages.mockResolvedValueOnce(inbox(21));
            processEmail.mockImplementation(async (email) => {
                if(email.uid !== 1) {
                    throw new Error('classifier down');
                }
            });

            await begin();
            await elapse(1);

            expect(listMessages).toHaveBeenCalledTimes(2);
        });

        test('waits for the next interval when every mail failed', async () => {
            listMessages.mockResolvedValue(inbox(21));
            processEmail.mockRejectedValue(new Error('classifier down'));

            await begin();
            await elapse(FIVE_MINUTES - 1);
            expect(processEmail).toHaveBeenCalledTimes(20);
            expect(listMessages).toHaveBeenCalledTimes(1);

            await elapse(1);
            expect(listMessages).toHaveBeenCalledTimes(2);
        });

        test('waits for the next interval when no fetched mail was there any more', async () => {
            listMessages.mockResolvedValueOnce(inbox(21));
            getFullMessage.mockResolvedValue(null);

            await begin();
            await elapse(1);

            expect(getFullMessage).toHaveBeenCalledTimes(20);
            expect(listMessages).toHaveBeenCalledTimes(1);
        });

        test('exactly 20 mails are one pass: no warning, and no second pass at once', async () => {
            listMessages.mockResolvedValueOnce(inbox(20));

            await begin();
            await elapse(1);

            expect(processEmail).toHaveBeenCalledTimes(20);
            expect(listMessages).toHaveBeenCalledTimes(1);
            expect(mockLogger.warn).not.toHaveBeenCalled();
        });
    });

    describe('stop()', () => {
        test('waits for the four mails in hand and starts no other', async () => {
            const finish: (() => void)[] = [];
            listMessages.mockResolvedValueOnce(inbox(6));
            processEmail.mockImplementation(async () => new Promise<void>((resolve) => {
                finish.push(resolve);
            }));
            await begin();
            expect(getFullMessage).toHaveBeenCalledTimes(4);

            let stopped = false;
            const stopping = listener.stop().then(() => {
                stopped = true;
                return undefined;
            });
            for(const resolve of finish.slice(0, 3)) {
                resolve();
            }
            await flush();
            expect(stopped).toBe(false);

            finish[3]();
            await stopping;
            expect(getFullMessage).toHaveBeenCalledTimes(4);
            expect(jest.getTimerCount()).toBe(0);
        });

        test('does not process a mail whose fetch ends after it', async () => {
            const fetched = Promise.withResolvers<EmailMetadata>();
            listMessages.mockResolvedValueOnce(inbox(1));
            getFullMessage.mockReturnValueOnce(fetched.promise);
            await begin();

            const stopping = listener.stop();
            fetched.resolve(makeEmail(1));
            await stopping;

            expect(getFullMessage).toHaveBeenCalledTimes(1);
            expect(processEmail).not.toHaveBeenCalled();
        });

        test('ends the passes', async () => {
            await begin();
            await listener.stop();
            await elapse(FIVE_MINUTES * 2);

            expect(listMessages).toHaveBeenCalledTimes(1);
        });
    });

    describe('health reports', () => {
        const LOST: [string, unknown] = ['email', { type: 'CONNECTION_LOST', error: 'network down' }];
        const BACK: [string, unknown] = ['email', { type: 'CONNECT_SUCCESS' }];

        /** Run one pass per entry: true succeeds, false fails. */
        async function passes(...outcomes: boolean[]): Promise<void> {
            for(const ok of outcomes) {
                listMessages.mockImplementationOnce(async () => {
                    if(!ok) {
                        throw new Error('network down');
                    }
                    return [];
                });
            }
            await begin();
            for(let pass = 1; pass < outcomes.length; pass++) {
                // eslint-disable-next-line no-await-in-loop -- each pass must finish before the next timer fires
                await elapse(FIVE_MINUTES);
            }
            expect(listMessages).toHaveBeenCalledTimes(outcomes.length);
        }

        test('two failures in a row report nothing, and neither does the success after them', async () => {
            await passes(false, false, true);
            expect(sendEvent).not.toHaveBeenCalled();
        });

        test('the third failure in a row and every later one report the lost connection', async () => {
            await passes(false, false, false, false);
            expect(sendEvent.mock.calls).toEqual([LOST, LOST]);
        });

        test('the first success after a reported loss reports the recovery, once', async () => {
            await passes(false, false, false, true, true);
            expect(sendEvent.mock.calls).toEqual([LOST, BACK]);
        });

        test('a success starts the count of failures again', async () => {
            await passes(false, false, true, false, false, true, false, false, false);
            expect(sendEvent.mock.calls).toEqual([LOST]);
        });

        test('a check that fails after stop() is neither logged nor counted', async () => {
            await passes(false, false);
            const listing = Promise.withResolvers<WildDuckMessageSummary[]>();
            listMessages.mockReturnValueOnce(listing.promise);
            await elapse(FIVE_MINUTES);
            expect(listMessages).toHaveBeenCalledTimes(3);
            expect(mockLogger.warn).toHaveBeenCalledTimes(2);

            const stopping = listener.stop();
            listing.reject(new Error('network down'));
            await stopping;

            expect(sendEvent).not.toHaveBeenCalled();
            expect(mockLogger.warn).toHaveBeenCalledTimes(2);
        });

        test('a check that succeeds after stop() reports no recovery', async () => {
            await passes(false, false, false);
            const listing = Promise.withResolvers<WildDuckMessageSummary[]>();
            listMessages.mockReturnValueOnce(listing.promise);
            await elapse(FIVE_MINUTES);
            expect(listMessages).toHaveBeenCalledTimes(4);

            const stopping = listener.stop();
            listing.resolve([]);
            await stopping;

            expect(sendEvent.mock.calls).toEqual([LOST]);
        });

        test('a failure that is not an Error is reported and logged as text', async () => {
            listMessages.mockRejectedValue('plain failure');
            await begin();
            await elapse(FIVE_MINUTES);
            await elapse(FIVE_MINUTES);

            expect(sendEvent.mock.calls).toEqual([['email', { type: 'CONNECTION_LOST', error: 'plain failure' }]]);
            expect(mockLogger.warn).toHaveBeenLastCalledWith({ error: 'plain failure', msg: 'Poll cycle failed, will retry' });
        });

        test('a report that throws is logged, and the checks go on', async () => {
            sendEvent.mockImplementationOnce(() => {
                throw new Error('registry stopped');
            });
            await passes(false, false, false, false);

            expect(sendEvent.mock.calls).toEqual([LOST, LOST]);
            expect(mockLogger.debug).toHaveBeenCalledWith({ error: 'registry stopped' }, 'Email poll tick threw unexpectedly; rescheduling');
        });

        test('without a health registry an outage and its end are only logged', async () => {
            listener = build(false);
            await passes(false, false, false, true, true);

            expect(mockLogger.warn).toHaveBeenCalledTimes(3);
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });
    });
});
