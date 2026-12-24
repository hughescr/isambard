import { logger } from '@hughescr/logger';
import { EmailFolder } from '@/config';
import type { EmailProcessor } from '@/integrations/email/email-processor';
import type { WildDuckClient } from '@/integrations/email/wildduck-client';
import { createSingleFlightLoop, type ServiceHealthRegistry, type SingleFlightLoop } from '@/services';

const POLL_INTERVAL_MS = 5 * 60_000;
const MAX_EMAILS_PER_POLL = 20;
const MAX_CONCURRENT_EMAILS = 4;
const CONSECUTIVE_POLL_FAILURE_THRESHOLD = 3;

export interface WildDuckListenerDeps {
    wildDuckClient:  Pick<WildDuckClient, 'listMessages' | 'getFullMessage'>
    processor:       Pick<EmailProcessor, 'processEmail'>
    /** Told when the mail server stays unreachable, and when it is back. */
    healthRegistry?: Pick<ServiceHealthRegistry, 'sendEvent'>
}

/** `start()` arms the five-minute check, `wake()` runs one at once, `stop()` waits for the mails in hand. */
export type WildDuckListener = Pick<SingleFlightLoop<void>, 'start' | 'stop' | 'wake'>;

/**
 * Checks the Inbox for unread mail every five minutes and hands each mail to the processor, at most
 * 20 in one pass. A pass that cannot list the Inbox is logged and tried again at the next
 * interval, so a mail server that is down at the start only delays the mail. The next pass follows
 * at once only when more mail waits and this pass moved some out of the Inbox: the mails that
 * failed are listed again, so without progress a new pass would meet the same ones.
 */
export function createWildDuckListener(deps: WildDuckListenerDeps): WildDuckListener {
    const { wildDuckClient, processor, healthRegistry } = deps;
    let consecutiveFailures = 0;

    /** Resolves true when the mail left the Inbox. */
    async function processOne(uid: number, signal: AbortSignal): Promise<boolean> {
        try {
            const email = await wildDuckClient.getFullMessage(EmailFolder.Inbox, uid);
            if(email === null || signal.aborted) {
                return false;
            }
            await processor.processEmail(email);
            return true;
        } catch (err) {
            logger.warn({
                uid,
                error: err instanceof Error ? err.message : String(err),
                msg:   'Failed to process email, continuing',
            });
            return false;
        }
    }

    /** Process one batch of unread mail. Resolves true when another pass should follow at once. */
    async function processBatch(signal: AbortSignal): Promise<boolean> {
        const summaries = await wildDuckClient.listMessages(EmailFolder.Inbox, { unseen: true, limit: MAX_EMAILS_PER_POLL + 1 });
        const moreWaiting = summaries.length > MAX_EMAILS_PER_POLL;
        if(moreWaiting) {
            logger.warn({
                total:     summaries.length,
                processed: MAX_EMAILS_PER_POLL,
                msg:       'Email batch cap reached; remaining emails will be processed next poll',
            });
        }

        // One iterator that all the workers take from. The ids are read before any worker starts: a
        // malformed entry in the server's list then fails the pass while no mail is in hand, so the
        // pass never ends before its mails do.
        const queue = summaries.slice(0, MAX_EMAILS_PER_POLL).map(({ id }) => id).values();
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
                const error = err instanceof Error ? err.message : String(err);
                logger.warn({ error, msg: 'Poll cycle failed, will retry' });
                recordFailure(error);
            }
        },
        baseIntervalMs: POLL_INTERVAL_MS,
        logger,
        label:          'Email',
    });
    return loop;
}
