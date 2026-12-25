import { describe, test, expect, beforeEach, afterEach, mock, jest } from 'bun:test';
import { flushMicrotasks } from '../../../helpers/event-loop';
import { mockLogger } from '../../../setup';
import { EmailFolder } from '@/config';
import { withReaderText } from '@/errors';
import type { EmailProcessor, EmailStep } from '@/integrations/email/email-processor';
import type { EmailMetadata } from '@/integrations/email/types';
import type { WildDuckClient, WildDuckMessageSummary } from '@/integrations/email/wildduck-client';
import { createWildDuckListener, type WildDuckListener } from '@/integrations/email/wildduck-listener';

const FIVE_MINUTES = 300_000;

type Page = Awaited<ReturnType<WildDuckClient['listMessagesPage']>>;

function makeEmail(uid: number): EmailMetadata {
    return {
        uid,
        from:     { address: 'sender@example.com' },
        to:       [{ address: 'recv@rungie.com' }],
        cc:       [],
        subject:  `Test email ${uid}`,
        date:     new Date('2024-01-15T10:00:00Z'),
        bodyText: 'Body text',
        headers:  {},
    };
}

function range(first: number, last: number): number[] {
    return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

/** One page that lists these mails. */
function page(uids: number[], nextCursor?: string): Page {
    const results = uids.map((id): WildDuckMessageSummary => ({
        id,
        from:        { address: 'sender@example.com', name: 'Sender' },
        subject:     `Test email ${id}`,
        date:        '2024-01-15T10:00:00Z',
        intro:       'Body text',
        attachments: [],
    }));
    return { results, nextCursor };
}

/** The whole Inbox on one page: `count` unread mails, uids from 1. */
function inbox(count: number): Page {
    return page(range(1, count));
}

describe('createWildDuckListener', () => {
    let listMessagesPage: ReturnType<typeof mock<(folder: string, options: { unseen?: boolean, limit?: number, next?: string }) => Promise<Page>>>;
    let getFullMessage: ReturnType<typeof mock<(folder: string, uid: number) => Promise<EmailMetadata | null>>>;
    let processEmail: ReturnType<typeof mock<(email: EmailMetadata, onStep: (step: EmailStep) => void) => Promise<void>>>;
    let sendEvent: ReturnType<typeof mock<(service: string, event: unknown) => void>>;
    let onStuck: ReturnType<typeof mock<(step: EmailStep, uids: number[]) => Promise<boolean>>>;
    let listener: WildDuckListener;

    function build(withHealth: boolean): WildDuckListener {
        return createWildDuckListener({
            wildDuckClient: { listMessagesPage, getFullMessage } as unknown as WildDuckClient,
            processor:      { processEmail } as unknown as EmailProcessor,
            onStuck,
            healthRegistry: withHealth ? { sendEvent } : undefined,
        });
    }

    /** Let `ms` pass, and the pass that comes due finish. */
    async function elapse(ms: number): Promise<void> {
        jest.advanceTimersByTime(ms);
        flushMicrotasks();
    }

    /** Start the listener as the application does, and let the first pass finish. */
    async function begin(): Promise<void> {
        listener.start();
        listener.wake();
        await elapse(1);
    }

    beforeEach(() => {
        jest.useFakeTimers();
        listMessagesPage = mock(async () => inbox(0));
        getFullMessage = mock(async (_folder: string, uid: number) => makeEmail(uid));
        processEmail = mock(async () => undefined);
        sendEvent = mock(() => undefined);
        onStuck = mock(async () => true);
        listener = build(true);
    });

    afterEach(async () => {
        await listener.stop();
        jest.useRealTimers();
    });

    test('reads the Inbox at once, then every five minutes', async () => {
        await begin();
        expect(listMessagesPage.mock.calls).toEqual([[EmailFolder.Inbox, { unseen: true, limit: 250 }]]);

        await elapse(FIVE_MINUTES - 1);
        expect(listMessagesPage).toHaveBeenCalledTimes(1);
        await elapse(1);
        expect(listMessagesPage).toHaveBeenCalledTimes(2);
        await elapse(FIVE_MINUTES);
        expect(listMessagesPage).toHaveBeenCalledTimes(3);
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test('a mail server that is down at the start is asked again, and its mail is read once it is back', async () => {
        listMessagesPage.mockRejectedValueOnce(new Error('connection refused')).mockResolvedValueOnce(inbox(1));

        await begin();
        expect(mockLogger.warn.mock.calls).toEqual([[{ error: new Error('connection refused'), msg: 'Poll cycle failed, will retry' }]]);
        expect(processEmail).not.toHaveBeenCalled();
        await elapse(FIVE_MINUTES - 1);
        expect(listMessagesPage).toHaveBeenCalledTimes(1);

        await elapse(1);
        expect(processEmail.mock.calls.map(([email]) => email)).toEqual([makeEmail(1)]);
    });

    test('processes every listed mail in order', async () => {
        listMessagesPage.mockResolvedValueOnce(inbox(6));

        await begin();

        expect(getFullMessage.mock.calls).toEqual([1, 2, 3, 4, 5, 6].map(uid => [EmailFolder.Inbox, uid]));
        expect(processEmail.mock.calls.map(([email]) => email)).toEqual([1, 2, 3, 4, 5, 6].map(uid => makeEmail(uid)));
    });

    test('skips a mail that is gone when it is fetched', async () => {
        listMessagesPage.mockResolvedValueOnce(inbox(2));
        getFullMessage.mockResolvedValueOnce(null);

        await begin();

        expect(processEmail.mock.calls.map(([email]) => email)).toEqual([makeEmail(2)]);
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test('logs a mail that cannot be fetched or processed, and goes on with the others', async () => {
        listMessagesPage.mockResolvedValueOnce(inbox(3));
        getFullMessage.mockRejectedValueOnce(new Error('fetch failed'));
        processEmail.mockRejectedValueOnce('plain failure');

        await begin();

        expect(processEmail.mock.calls.map(([email]) => email)).toEqual([makeEmail(2), makeEmail(3)]);
        expect(mockLogger.warn).toHaveBeenCalledTimes(2);
        expect(mockLogger.warn).toHaveBeenCalledWith({ uid: 1, error: new Error('fetch failed'), msg: 'Failed to process email, continuing' });
        expect(mockLogger.warn).toHaveBeenCalledWith({ uid: 2, error: 'plain failure', msg: 'Failed to process email, continuing' });
        expect(sendEvent).not.toHaveBeenCalled();
    });

    test('a list with a malformed entry fails the pass before any mail is in hand, and is asked for again', async () => {
        // The client passes the server's JSON on unchecked, so the type does not exclude this.
        listMessagesPage.mockResolvedValueOnce({ results: [...inbox(1).results, null as unknown as WildDuckMessageSummary], nextCursor: undefined });

        await begin();
        expect(getFullMessage).not.toHaveBeenCalled();
        expect(mockLogger.warn.mock.calls).toEqual([[{ error: expect.any(TypeError), msg: 'Poll cycle failed, will retry' }]]);

        await elapse(FIVE_MINUTES);
        expect(listMessagesPage).toHaveBeenCalledTimes(2);
    });

    describe('more mail than one pass takes', () => {
        test('processes 20 mails, says that more wait, and goes again at once', async () => {
            listMessagesPage.mockResolvedValueOnce(inbox(21));

            await begin();
            expect(processEmail.mock.calls.map(([email]) => email.uid)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
            expect(mockLogger.warn.mock.calls).toEqual([[{
                total:     21,
                processed: 20,
                msg:       'Email batch cap reached; remaining emails will be processed next poll',
            }]]);
            expect(listMessagesPage).toHaveBeenCalledTimes(1);

            await elapse(1);
            expect(listMessagesPage).toHaveBeenCalledTimes(2);
        });

        test('goes again at once when a single mail left the Inbox', async () => {
            listMessagesPage.mockResolvedValueOnce(inbox(21));
            processEmail.mockImplementation(async (email) => {
                if(email.uid !== 1) {
                    throw new Error('classifier down');
                }
            });

            await begin();
            await elapse(1);

            expect(listMessagesPage).toHaveBeenCalledTimes(2);
        });

        test('waits for the next interval when every mail failed', async () => {
            listMessagesPage.mockResolvedValue(inbox(21));
            processEmail.mockRejectedValue(new Error('classifier down'));

            await begin();
            await elapse(FIVE_MINUTES - 1);
            expect(processEmail).toHaveBeenCalledTimes(20);
            expect(listMessagesPage).toHaveBeenCalledTimes(1);

            await elapse(1);
            expect(listMessagesPage).toHaveBeenCalledTimes(2);
        });

        test('waits for the next interval when no fetched mail was there any more', async () => {
            listMessagesPage.mockResolvedValueOnce(inbox(21));
            getFullMessage.mockResolvedValue(null);

            await begin();
            await elapse(1);

            expect(getFullMessage).toHaveBeenCalledTimes(20);
            expect(listMessagesPage).toHaveBeenCalledTimes(1);
        });

        test('exactly 20 mails are one pass: no warning, and no second pass at once', async () => {
            listMessagesPage.mockResolvedValueOnce(inbox(20));

            await begin();
            await elapse(1);

            expect(processEmail).toHaveBeenCalledTimes(20);
            expect(listMessagesPage).toHaveBeenCalledTimes(1);
            expect(mockLogger.warn).not.toHaveBeenCalled();
        });
    });

    describe('mails that fail', () => {
        /** What the simulated mail server holds as unread in the Inbox. */
        let unread: Set<number>;
        /** How many mails the server lists on one page. */
        let pageSize: number;
        /** The step at which each mail fails; a mail without one leaves the Inbox. */
        let failsAt: (uid: number) => EmailStep | undefined;
        /** The mails whose sender is trusted, so that they skip the safety check. */
        let trusted: Set<number>;

        /** The mails that were tried since the last call. */
        function tried(): number[] {
            const uids = getFullMessage.mock.calls.map(([, uid]) => uid);
            getFullMessage.mockClear();
            return uids;
        }

        /** Run `count` more checks. */
        async function checks(count: number): Promise<void> {
            for(let check = 0; check < count; check++) {
                // eslint-disable-next-line no-await-in-loop -- each check must finish before the next timer fires
                await elapse(FIVE_MINUTES);
            }
        }

        beforeEach(() => {
            unread = new Set();
            trusted = new Set();
            pageSize = 250;
            failsAt = () => 'check';
            listMessagesPage.mockImplementation(async (_folder, { next = '0' }) => {
                const rest = [...unread].toSorted((a, b) => a - b).filter(uid => uid > Number(next));
                return page(rest.slice(0, pageSize), rest.length > pageSize ? String(rest[pageSize - 1]) : undefined);
            });
            getFullMessage.mockImplementation(async (_folder, uid) => {
                if(failsAt(uid) === 'read') {
                    throw new Error('read failed');
                }
                return makeEmail(uid);
            });
            processEmail.mockImplementation(async ({ uid }, onStep) => {
                const failing = failsAt(uid);
                if(failing === 'other') {
                    throw new Error('other failed');
                }
                for(const step of trusted.has(uid) ? ['move'] as const : ['check', 'move'] as const) {
                    onStep(step);
                    if(step === failing) {
                        throw new Error(`${step} failed`);
                    }
                }
                unread.delete(uid);
                onStep('other');
            });
        });

        test('new mail is found on the pages after the failed mails', async () => {
            pageSize = 5;
            unread = new Set(range(1, 21));

            await begin();
            expect(tried()).toEqual(range(1, 20));
            expect(listMessagesPage.mock.calls.map(([, { next }]) => next)).toEqual([undefined, '5', '10', '15', '20']);
            await checks(1);

            expect(tried()).toEqual([21, ...range(1, 19)]);
        });

        test('reads no further page when it has more new mail than one pass takes', async () => {
            pageSize = 21;
            unread = new Set(range(1, 22));

            await begin();

            expect(listMessagesPage).toHaveBeenCalledTimes(1);
            expect(tried()).toEqual(range(1, 20));
        });

        test('a failed mail on a page that was not read keeps its failures', async () => {
            pageSize = 21;
            unread = new Set([30]);
            failsAt = uid => (uid === 30 ? 'check' : undefined);
            await begin();
            await checks(1);
            for(const uid of range(1, 21)) {
                unread.add(uid);
            }
            tried();

            await checks(1);
            expect(tried()).toEqual(range(1, 20));
            await elapse(1);
            expect(tried()).toEqual([21]);
            await checks(1);

            expect(tried()).toEqual([30]);
            expect(onStuck.mock.calls).toEqual([['check', [30]]]);
        });

        test('a page cursor that never ends does not keep the check busy, and each mail is tried once in a check', async () => {
            listMessagesPage.mockImplementation(async () => {
                // Without an end to the reading this loop would hang the test run.
                if(listMessagesPage.mock.calls.length > 10) {
                    throw new Error('read on without end');
                }
                return page([1, 2], 'again');
            });

            await begin();
            expect(tried()).toEqual([1, 2]);
            expect(listMessagesPage.mock.calls.map(([, { next }]) => next)).toEqual([undefined, 'again']);
            expect(mockLogger.warn).toHaveBeenCalledWith({ msg: 'The Inbox list has a next page without other mail; reading no further' });
            await checks(1);

            expect(tried()).toEqual([1, 2]);
            expect(listMessagesPage).toHaveBeenCalledTimes(4);
        });

        test('a failed mail keeps its failures when the list breaks off', async () => {
            unread = new Set([1]);
            await begin();
            await checks(1);
            listMessagesPage.mockImplementationOnce(async () => page([], 'again'));
            await checks(1);
            tried();

            await checks(1);

            expect(tried()).toEqual([1]);
            expect(onStuck.mock.calls).toEqual([['check', [1]]]);
        });

        test('a newer mail comes before the mails that failed', async () => {
            unread = new Set(range(1, 23));

            await begin();
            expect(tried()).toEqual(range(1, 20));
            await checks(1);

            expect(tried()).toEqual([21, 22, 23, ...range(1, 17)]);
            expect(unread).toEqual(new Set(range(1, 23)));
        });

        test('the pass that follows at once leaves out the mails that just failed', async () => {
            unread = new Set(range(1, 22));
            failsAt = uid => (uid === 1 ? undefined : 'check');

            await begin();
            expect(tried()).toEqual(range(1, 20));
            mockLogger.warn.mockClear();
            await elapse(1);

            expect(tried()).toEqual([21, 22]);
            expect(mockLogger.warn).toHaveBeenCalledTimes(2);
            expect(mockLogger.warn).not.toHaveBeenCalledWith(expect.objectContaining({ msg: 'Email batch cap reached; remaining emails will be processed next poll' }));
        });

        test('a failed mail is tried again after 5, 10, 20 and 40 minutes, and then each hour', async () => {
            unread = new Set([1]);
            await begin();
            const attempts = tried().map(() => 0);

            for(let minutes = 5; minutes <= 195; minutes += 5) {
                // eslint-disable-next-line no-await-in-loop -- each check must finish before the next timer fires
                await checks(1);
                attempts.push(...tried().map(() => minutes));
            }

            expect(attempts).toEqual([0, 5, 15, 35, 75, 135, 195]);
        });

        test('a mail that left the Inbox and came back is a new one', async () => {
            unread = new Set([1]);
            await begin();
            await checks(1);
            unread.clear();
            await checks(1);
            unread.add(1);
            tried();

            await checks(1);
            expect(tried()).toEqual([1]);
            await checks(1);
            expect(tried()).toEqual([1]);
            expect(onStuck).not.toHaveBeenCalled();
        });

        test('the third failure of a mail is reported, and no later one, also after other mail got through', async () => {
            unread = new Set([1]);
            await begin();
            await checks(2);
            expect(onStuck).not.toHaveBeenCalled();
            await checks(1);
            expect(onStuck.mock.calls).toEqual([['check', [1]]]);

            unread.add(2);
            failsAt = uid => (uid === 2 ? undefined : 'check');
            await checks(4);

            expect(tried().filter(uid => uid === 1)).toHaveLength(4);
            expect(unread).toEqual(new Set([1]));
            expect(onStuck).toHaveBeenCalledTimes(1);
        });

        test('a cause common to all mails is reported once, also when mail of trusted senders gets through', async () => {
            unread = new Set(range(1, 3));
            trusted = new Set([5]);
            failsAt = uid => (uid === 5 ? undefined : 'check');
            await begin();
            await checks(3);
            expect(onStuck.mock.calls).toEqual([['check', [1, 2, 3]]]);

            unread.add(4).add(5);
            await checks(5);

            expect(unread).toEqual(new Set(range(1, 4)));
            expect(tried().filter(uid => uid === 4)).toHaveLength(3);
            expect(onStuck).toHaveBeenCalledTimes(1);
        });

        test('nothing is reported about a mail that gets through once the common cause is gone', async () => {
            unread = new Set([1]);
            await begin();
            await checks(3);
            unread.add(2);
            await checks(4);
            failsAt = uid => (uid === 2 ? undefined : 'check');
            await checks(4);

            expect(unread).toEqual(new Set([1]));
            expect(onStuck.mock.calls).toEqual([['check', [1]]]);
        });

        test('another mail that fails at a reported step is reported when the step works for other mail', async () => {
            unread = new Set([1]);
            await begin();
            await checks(3);
            unread.add(2);
            await checks(4);
            expect(onStuck).toHaveBeenCalledTimes(1);

            unread.add(3);
            failsAt = uid => (uid === 3 ? undefined : 'check');
            await checks(1);
            expect(unread).toEqual(new Set([1, 2]));
            expect(onStuck).toHaveBeenCalledTimes(1);
            await checks(3);

            expect(onStuck.mock.calls).toEqual([['check', [1]], ['check', [2]]]);
        });

        test('mail of a trusted sender shows that the move works again', async () => {
            unread = new Set([1]);
            trusted = new Set([3]);
            failsAt = uid => (uid === 3 ? undefined : 'move');
            await begin();
            await checks(3);
            unread.add(2).add(3);
            await checks(4);

            expect(onStuck.mock.calls).toEqual([['move', [1]], ['move', [2]]]);
        });

        test.each([
            ['read', 'other'],
            ['other', 'check'],
            ['check', 'move'],
        ] as const)('a mail that gets through the step %s shows that it works again, also when it fails at the step %s', async (step, laterStep) => {
            unread = new Set([1]);
            failsAt = uid => (uid === 2 ? laterStep : step);
            await begin();
            await checks(3);
            unread.add(2).add(3);
            await checks(4);

            expect(onStuck.mock.calls).toEqual([[step, [1]], [laterStep, [2]], [step, [3]]]);
        });

        test('a mail of a trusted sender that cannot be moved does not show that the check works', async () => {
            unread = new Set([1]);
            trusted = new Set([2]);
            failsAt = uid => (uid === 2 ? 'move' : 'check');
            await begin();
            await checks(3);
            unread.add(2).add(3);
            await checks(4);

            expect(onStuck.mock.calls).toEqual([['check', [1]], ['move', [2]]]);
        });

        test('a report that is not delivered is made again when the mail fails next, and then no more', async () => {
            unread = new Set([1]);
            onStuck.mockResolvedValueOnce(false);
            await begin();
            await checks(3);
            expect(onStuck).toHaveBeenCalledTimes(1);

            await checks(3);
            expect(onStuck).toHaveBeenCalledTimes(1);
            await checks(1);
            expect(onStuck.mock.calls).toEqual([['check', [1]], ['check', [1]]]);

            await checks(8);
            expect(tried()).toHaveLength(5);
            expect(onStuck).toHaveBeenCalledTimes(2);
        });

        test('each step is reported by itself', async () => {
            unread = new Set(range(1, 5));
            getFullMessage.mockImplementation(async (_folder, uid) => {
                if(uid === 1) {
                    throw new Error('fetch failed');
                }
                return uid === 2 ? null : makeEmail(uid);
            });
            failsAt = uid => new Map<number, EmailStep>([[3, 'check'], [4, 'move']]).get(uid) ?? 'other';

            await begin();
            await checks(3);

            expect(onStuck.mock.calls).toEqual([['read', [1, 2]], ['check', [3]], ['move', [4]], ['other', [5]]]);
        });

        test('a report that fails is logged, and the other reports and the checks go on', async () => {
            unread = new Set([1, 2]);
            failsAt = uid => (uid === 1 ? 'check' : 'move');
            onStuck.mockRejectedValueOnce(new Error('no channel'));

            await begin();
            await checks(3);

            expect(mockLogger.error.mock.calls).toEqual([[{ step: 'check', error: new Error('no channel'), msg: 'Failed to report the emails that cannot be processed' }]]);
            expect(onStuck.mock.calls).toEqual([['check', [1]], ['move', [2]]]);
            expect(mockLogger.warn).not.toHaveBeenCalledWith(expect.objectContaining({ msg: 'Poll cycle failed, will retry' }));
            tried();
            await checks(4);
            expect(tried()).toEqual([1, 2]);
        });

        test('a pass that ends after stop() reports nothing', async () => {
            unread = new Set([1]);
            await begin();
            await checks(2);
            const processing = Promise.withResolvers<void>();
            processEmail.mockReturnValueOnce(processing.promise);
            await checks(1);

            const stopping = listener.stop();
            processing.reject(new Error('check failed'));
            await stopping;

            expect(processEmail).toHaveBeenCalledTimes(3);
            expect(onStuck).not.toHaveBeenCalled();
        });

        test('stop() waits for a report that is being delivered', async () => {
            const delivery = Promise.withResolvers<boolean>();
            onStuck.mockReturnValueOnce(delivery.promise);
            unread = new Set([1]);
            await begin();
            await checks(3);
            expect(onStuck).toHaveBeenCalledTimes(1);

            const stopped = mock(() => undefined);
            const stopping = listener.stop().then(stopped);
            flushMicrotasks();
            expect(stopped).not.toHaveBeenCalled();

            delivery.resolve(true);
            await stopping;
        });
    });

    describe('stop()', () => {
        test('waits for the four mails in hand and starts no other', async () => {
            const finish: (() => void)[] = [];
            listMessagesPage.mockResolvedValueOnce(inbox(6));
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
            flushMicrotasks();
            expect(stopped).toBe(false);

            finish[3]();
            await stopping;
            expect(getFullMessage).toHaveBeenCalledTimes(4);
            expect(jest.getTimerCount()).toBe(0);
        });

        test('does not process a mail whose fetch ends after it', async () => {
            const fetched = Promise.withResolvers<EmailMetadata>();
            listMessagesPage.mockResolvedValueOnce(inbox(1));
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

            expect(listMessagesPage).toHaveBeenCalledTimes(1);
        });
    });

    describe('health reports', () => {
        const LOST: [string, unknown] = ['email', { type: 'CONNECTION_LOST', error: 'network down' }];
        const BACK: [string, unknown] = ['email', { type: 'CONNECT_SUCCESS' }];

        /** Run one pass per entry: true succeeds, false fails. */
        async function passes(...outcomes: boolean[]): Promise<void> {
            for(const ok of outcomes) {
                listMessagesPage.mockImplementationOnce(async () => {
                    if(!ok) {
                        throw withReaderText(new Error('own words'), 'network down');
                    }
                    return inbox(0);
                });
            }
            await begin();
            for(let pass = 1; pass < outcomes.length; pass++) {
                // eslint-disable-next-line no-await-in-loop -- each pass must finish before the next timer fires
                await elapse(FIVE_MINUTES);
            }
            expect(listMessagesPage).toHaveBeenCalledTimes(outcomes.length);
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
            const listing = Promise.withResolvers<Page>();
            listMessagesPage.mockReturnValueOnce(listing.promise);
            await elapse(FIVE_MINUTES);
            expect(listMessagesPage).toHaveBeenCalledTimes(3);
            expect(mockLogger.warn).toHaveBeenCalledTimes(2);

            const stopping = listener.stop();
            listing.reject(withReaderText(new Error('own words'), 'network down'));
            await stopping;

            expect(sendEvent).not.toHaveBeenCalled();
            expect(mockLogger.warn).toHaveBeenCalledTimes(2);
        });

        test('a check that succeeds after stop() reports no recovery', async () => {
            await passes(false, false, false);
            const listing = Promise.withResolvers<Page>();
            listMessagesPage.mockReturnValueOnce(listing.promise);
            await elapse(FIVE_MINUTES);
            expect(listMessagesPage).toHaveBeenCalledTimes(4);

            const stopping = listener.stop();
            listing.resolve(inbox(0));
            await stopping;

            expect(sendEvent.mock.calls).toEqual([LOST]);
        });

        test('a failure that is not an Error is reported as text and logged', async () => {
            listMessagesPage.mockRejectedValue('plain failure');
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
            expect(mockLogger.debug).toHaveBeenCalledWith({ error: new Error('registry stopped') }, 'Email poll tick threw unexpectedly; rescheduling');
        });

        test('without a health registry an outage and its end are only logged', async () => {
            listener = build(false);
            await passes(false, false, false, true, true);

            expect(mockLogger.warn).toHaveBeenCalledTimes(3);
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });
    });
});
