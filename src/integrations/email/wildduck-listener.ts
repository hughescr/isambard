import { logger } from '@hughescr/logger';
import { EmailFolder } from '@/config';
import { readerText } from '@/errors';
import type { EmailProcessor, EmailStep } from '@/integrations/email/email-processor';
import type { WildDuckClient } from '@/integrations/email/wildduck-client';
import { createSingleFlightLoop, type ServiceHealthRegistry, type SingleFlightLoop } from '@/services';

const POLL_INTERVAL_MS = 5 * 60_000;
/** The most that WildDuck lists on one page. */
const LIST_PAGE_SIZE = 250;
const MAX_EMAILS_PER_POLL = 20;
const MAX_CONCURRENT_EMAILS = 4;
const CONSECUTIVE_POLL_FAILURE_THRESHOLD = 3;
const FAILURES_BEFORE_NOTICE = 3;
const MAX_RETRY_PAUSE_MS = 60 * 60_000;

export interface WildDuckListenerDeps {
    wildDuckClient:  Pick<WildDuckClient, 'listMessagesPage' | 'getFullMessage'>
    processor:       Pick<EmailProcessor, 'processEmail'>
    /**
     * Told the Inbox uids of the mails that have failed three times or more, and the step at which
     * they fail: once for each mail, and not again for a step until a mail got through it. Resolves
     * false when the report could not be delivered; it is then due again when such a mail fails next.
     */
    onStuck:         (step: EmailStep, uids: number[]) => Promise<boolean>
    /** Told when the mail server stays unreachable, and when it is back. */
    healthRegistry?: Pick<ServiceHealthRegistry, 'sendEvent'>
}

/** `start()` arms the five-minute check, `wake()` runs one at once, `stop()` waits for the mails in hand. */
export type WildDuckListener = Pick<SingleFlightLoop<void>, 'start' | 'stop' | 'wake'>;

/** A mail in the Inbox that failed, since this process started. */
interface FailedMail {
    uid:      number
    failures: number
    step:     EmailStep
    retryAt:  number
    reported: boolean
}

/**
 * Checks the Inbox for unread mail every five minutes and hands each mail to the processor, at most
 * 20 in one pass. A pass that cannot list the Inbox is logged and tried again at the next
 * interval, so a mail server that is down at the start only delays the mail.
 *
 * A mail that fails stays unread in the Inbox. It is tried again after a pause that doubles from
 * five minutes to one hour, and only in the places that mail without a failure leaves free, so it
 * cannot hold up newer mail. The next pass follows at once only when more mail waits and this pass
 * moved some out of the Inbox: when every mail fails, the rest would probably fail too.
 */
export function createWildDuckListener(deps: WildDuckListenerDeps): WildDuckListener {
    const { wildDuckClient, processor, onStuck, healthRegistry } = deps;
    let consecutiveFailures = 0;
    const failedMails = new Map<number, FailedMail>();
    /** The steps reported as failing that no mail got through since: a cause common to all mails gives one report. */
    const reportedSteps = new Set<EmailStep>();

    function noteFailure(uid: number, step: EmailStep): void {
        const { failures = 0, reported = false } = failedMails.get(uid) ?? {};
        const pauseMs = Math.min(POLL_INTERVAL_MS * 2 ** failures, MAX_RETRY_PAUSE_MS);
        failedMails.set(uid, { uid, failures: failures + 1, step, retryAt: Date.now() + pauseMs, reported });
    }

    /** Report the mails of this pass that failed often enough, one report for each step. */
    async function reportStuck(batch: number[]): Promise<void> {
        const stuck = batch
            .map(uid => failedMails.get(uid))
            .filter(mail => mail !== undefined)
            .filter(mail => mail.failures >= FAILURES_BEFORE_NOTICE && !mail.reported && !reportedSteps.has(mail.step));
        for(const [step, mails] of Map.groupBy(stuck, mail => mail.step)) {
            try {
                // eslint-disable-next-line no-await-in-loop -- at most one report for each of the four steps
                if(await onStuck(step, mails.map(({ uid }) => uid))) {
                    reportedSteps.add(step);
                    for(const mail of mails) {
                        mail.reported = true;
                    }
                }
            } catch (err) {
                logger.error({ step, error: err, msg: 'Failed to report the emails that cannot be processed' });
            }
        }
    }

    /** Resolves true when the mail left the Inbox. */
    async function processOne(uid: number, signal: AbortSignal): Promise<boolean> {
        let step: EmailStep = 'read';
        /** The mail is at `next`, so the step before it works, also when this mail fails later. */
        const enter = (next: EmailStep): void => {
            reportedSteps.delete(step);
            step = next;
        };
        try {
            const email = await wildDuckClient.getFullMessage(EmailFolder.Inbox, uid);
            if(signal.aborted) {
                // Stryker disable next-line BooleanLiteral: the pass of an aborted signal ends without reading whether a mail moved.
                return false;
            }
            if(email === null) {
                // Somebody moved the mail. If the server goes on listing it, it is one that fails.
                noteFailure(uid, step);
                return false;
            }
            enter('other');
            await processor.processEmail(email, enter);
            failedMails.delete(uid);
            return true;
        } catch (err) {
            logger.warn({
                uid,
                error: err,
                msg:   'Failed to process email, continuing',
            });
            noteFailure(uid, step);
            return false;
        }
    }

    /**
     * The unread mails to try now: first those that have not failed, then the failed ones whose pause
     * is over, each oldest first. Reads on past the failed ones until it has more new mail than one
     * pass takes, or the end of the list. A page without other mail ends the reading too, or a server
     * that repeats a cursor would keep this pass busy for ever.
     */
    async function listReady(): Promise<number[]> {
        const fresh: number[] = [];
        const failed: FailedMail[] = [];
        const listed = new Set<number>();
        let next: string | undefined;
        do {
            const listedBefore = listed.size;
            // eslint-disable-next-line no-await-in-loop -- each page's cursor comes from the one before
            const page = await wildDuckClient.listMessagesPage(EmailFolder.Inbox, { unseen: true, limit: LIST_PAGE_SIZE, next });
            // A malformed entry in the server's list fails the pass here, while no mail is in hand.
            for(const { id } of page.results) {
                if(listed.has(id)) {
                    continue;
                }
                listed.add(id);
                const mail = failedMails.get(id);
                if(mail === undefined) {
                    fresh.push(id);
                } else {
                    failed.push(mail);
                }
            }
            next = page.nextCursor;
            if(next !== undefined && listed.size === listedBefore) {
                logger.warn({ msg: 'The Inbox list has a next page without other mail; reading no further' });
                break;
            }
        } while(next !== undefined && fresh.length <= MAX_EMAILS_PER_POLL);

        // Only the whole list shows which failed mails have left the Inbox.
        if(next === undefined) {
            failedMails.clear();
            for(const mail of failed) {
                failedMails.set(mail.uid, mail);
            }
        }
        const now = Date.now();
        return [...fresh, ...failed.filter(({ retryAt }) => retryAt <= now).map(({ uid }) => uid)];
    }

    /** Process one batch of unread mail. Resolves true when another pass should follow at once. */
    async function processBatch(signal: AbortSignal): Promise<boolean> {
        const ready = await listReady();
        const moreWaiting = ready.length > MAX_EMAILS_PER_POLL;
        if(moreWaiting) {
            logger.warn({
                total:     ready.length,
                processed: MAX_EMAILS_PER_POLL,
                msg:       'Email batch cap reached; remaining emails will be processed next poll',
            });
        }

        // One iterator that all the workers take from.
        const batch = ready.slice(0, MAX_EMAILS_PER_POLL);
        const queue = batch.values();
        const worker = async (): Promise<boolean> => {
            let moved = false;
            for(const id of queue) {
                if(signal.aborted) {
                    break;
                }
                // eslint-disable-next-line no-await-in-loop -- a worker holds one mail at a time; that bounds the concurrency
                moved = await processOne(id, signal) || moved;
            }
            return moved;
        };
        const moved = await Promise.all(Array.from({ length: MAX_CONCURRENT_EMAILS }, worker));
        if(!signal.aborted) {
            await reportStuck(batch);
        }
        return moreWaiting && moved.includes(true);
    }

    function recordSuccess(): void {
        const wasLost = consecutiveFailures >= CONSECUTIVE_POLL_FAILURE_THRESHOLD;
        consecutiveFailures = 0;
        if(wasLost) {
            healthRegistry?.sendEvent('email', { type: 'CONNECT_SUCCESS' });
        }
    }

    function recordFailure(error: string): void {
        consecutiveFailures++;
        if(consecutiveFailures >= CONSECUTIVE_POLL_FAILURE_THRESHOLD) {
            healthRegistry?.sendEvent('email', { type: 'CONNECTION_LOST', error });
        }
    }

    const loop: SingleFlightLoop<void> = createSingleFlightLoop({
        run: async (signal) => {
            try {
                const goAgain = await processBatch(signal);
                // A stopped listener reports nothing about the mail server, here and below.
                if(signal.aborted) {
                    return;
                }
                recordSuccess();
                if(goAgain) {
                    loop.wake();
                }
            } catch (err) {
                if(signal.aborted) {
                    return;
                }
                logger.warn({ error: err, msg: 'Poll cycle failed, will retry' });
                recordFailure(readerText(err));
            }
        },
        baseIntervalMs: POLL_INTERVAL_MS,
        logger,
        label:          'Email',
    });
    return loop;
}
