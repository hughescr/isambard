import type { ServiceHealthRegistry } from '../health-registry';
import type { ServiceLogger } from '../types';
import type { OutboxBackend } from './backend';
import { OUTBOX_FAILURE_FALLBACK, type OutboxFailureClassifier } from './failure-classifier';
import type { DrainerDiscardReason, OutboxDiscardReporter, OutboxItem, OutboxService, OutboxDiscardReason } from './types';

/** Raised when an unknown result could not be verified safely. A failed send is its `cause`. */
export class OutboxVerificationPendingError extends Error {
    constructor(message = 'Discord delivery verification remains indeterminate', options?: ErrorOptions) {
        super(message, options);
        this.name = 'OutboxVerificationPendingError';
    }
}

/**
 * Raised by a delivery function that has settled an item's fate itself (for example after
 * finding that a queued reply's target was deleted): the drainer discards the item with
 * `reason` and never classifies the error, so it cannot be retried or silently abandoned.
 */
export class OutboxDiscardRequestedError extends Error {
    constructor(readonly reason: OutboxDiscardReason, message = `Outbox item discard requested: ${reason}`) {
        super(message);
        this.name = 'OutboxDiscardRequestedError';
    }
}

/** Raised by the `beforeSend` a delivery function is given: the send was not recorded, so it must not start. */
class SendNotRecordedError extends Error {}

/**
 * Raised by the `beforeSend` of a final look: the item has no attempt left, so the delivery function
 * may only find out what became of it. Before it passes this on, it may raise
 * `OutboxDiscardRequestedError` instead if it can tell, without a send, why the item cannot be posted.
 */
export class OutboxSendRefusedError extends Error {
    constructor() {
        super('No delivery attempt is left: this item may be looked for, but not sent');
        this.name = 'OutboxSendRefusedError';
    }
}

/**
 * Delay before the drainer wakes itself for a pending discard, after a drain in which a write to
 * the outbox failed, or after a drain that failed as a whole. A row whose write failed may have no
 * attempt counted and no backoff stored, so this delay is what keeps a lasting fault from
 * repeating its send in a tight loop. For such a row it is a fallback, not a deadline: any earlier
 * drain takes the row too.
 */
export const OUTBOX_DEFERRED_RETRY_DELAY_MS = 30_000;

/**
 * Delivers one item. It must await `beforeSend` once it knows where delivery resumes and before
 * its first request that could post any part of the item, and must not send if that rejects; when
 * it has nothing to send, or fails before then, it does not call it.
 *
 * `beforeSend` records the row as `unknown`, so a crash, or a delete that fails after the post,
 * leaves a row whose next replay checks history first. The item in memory keeps the outcome
 * delivery gave it, so a definitive rejection is still recorded and reported as a known
 * non-delivery.
 *
 * An item whose attempts are spent and whose outcome is still `unknown` is passed once more, with a
 * `beforeSend` that always rejects with `OutboxSendRefusedError`: a final look, which must not
 * resolve unless the whole item is confirmed as posted.
 */
export type OutboxDeliverFn = (item: OutboxItem, beforeSend: () => Promise<void>) => Promise<void>;

export interface OutboxDrainerDeps {
    outboxBackend:      OutboxBackend
    registry:           ServiceHealthRegistry
    deliverFn:          OutboxDeliverFn
    logger:             ServiceLogger
    batchSize?:         number
    drainIntervalMs?:   number
    maxAttempts?:       number
    failureClassifier?: OutboxFailureClassifier
    /** See {@link OutboxDiscardReporter}. Without one, discards are only logged. */
    reportDiscard?:     OutboxDiscardReporter
    /** Injected for deterministic delayed-retry tests. */
    now?:               () => number
}

export interface DrainResult {
    delivered:      number
    failed:         number
    discarded:      number
    unacknowledged: number
}

export interface OutboxDrainer {
    drain(service: OutboxService): Promise<DrainResult>
    /**
     * Stops draining: no new drain, no retry timer, and no further item from the drain in
     * flight. Resolves once that drain has settled, so the item it was delivering has had its
     * outcome written; a failure of that drain goes to its own caller, not to `stop()`. Every
     * call returns the same promise.
     */
    stop(): Promise<void>
}

const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_DRAIN_INTERVAL = 1000;
const DEFAULT_MAX_ATTEMPTS = 10;

const ignore = (): void => undefined;

export function createOutboxDrainer(deps: OutboxDrainerDeps): OutboxDrainer {
    const { outboxBackend, registry, deliverFn, logger } = deps;
    const batchSize = deps.batchSize ?? DEFAULT_BATCH_SIZE;
    const drainIntervalMs = deps.drainIntervalMs ?? DEFAULT_DRAIN_INTERVAL;
    const maxAttempts = deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const now = deps.now ?? Date.now;
    const failureClassifier = deps.failureClassifier;
    let stopped = false;
    let draining = false;
    let drainRequested = false;
    /** The drain in flight could not write a row's progress, or failed as a whole. */
    let recoveryNeeded = false;
    let pendingTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingAt: number | undefined;
    /** The drain in flight, or the last one; `stop()` waits for it to settle. */
    let activeDrain: Promise<unknown> = Promise.resolve();
    let stopping: Promise<void> | undefined;

    function retryAt(item: OutboxItem): string {
        const delay = Math.min(drainIntervalMs * 2 ** item.progress.attemptCount, 60_000);
        return new Date(now() + delay).toISOString();
    }

    function schedule(service: OutboxService, delay: number): void {
        // A disposition that finishes after stop() (a deferral, a retry) must not re-arm a timer.
        if(stopped) {
            return;
        }
        const scheduledAt = now() + delay;
        if(pendingAt === undefined || scheduledAt < pendingAt) {
            clearTimeout(pendingTimer);
            pendingAt = scheduledAt;
            pendingTimer = setTimeout(() => {
                pendingTimer = undefined;
                pendingAt = undefined;
                drain(service).catch((error: unknown) => {
                    logger.error({ service, error }, 'Scheduled outbox drain failed');
                });
            }, delay);
        }
    }

    function scheduleAt(service: OutboxService, nextAttemptAt: string): void {
        schedule(service, Math.max(0, new Date(nextAttemptAt).getTime() - now()));
    }

    function deferredRetryAt(): string {
        return new Date(now() + OUTBOX_DEFERRED_RETRY_DELAY_MS).toISOString();
    }

    function attemptsSpent(item: OutboxItem): boolean {
        return item.progress.attemptCount >= maxAttempts;
    }

    /**
     * A discard already decided on (a stale epoch, spent attempts, or one recorded earlier). Spent
     * attempts with an unknown outcome decide nothing yet: such a row gets its final look first.
     */
    function terminalReason(item: OutboxItem, currentEpoch: number): DrainerDiscardReason | undefined {
        if(item.progress.pendingDiscard !== undefined) {
            return item.progress.pendingDiscard;
        }
        if(item.epoch > currentEpoch) {
            return 'stale_epoch';
        }
        if(attemptsSpent(item) && item.progress.outcome !== 'unknown') {
            return 'permanent_error';
        }
        return undefined;
    }

    async function keepPendingDiscard(service: OutboxService, item: OutboxItem, reason: DrainerDiscardReason): Promise<void> {
        const until = deferredRetryAt();
        await outboxBackend.markPendingDiscard(item, reason, until);
        scheduleAt(service, until);
    }

    /**
     * After a failed delete the loss has already been reported, so the row must not stay eligible
     * to resend: a stale-epoch row would otherwise be delivered once the epoch caught up (a failed
     * terminal markFailed delete keeps an exhausted marker for the same reason).
     */
    async function keepDecidedDiscard(service: OutboxService, item: OutboxItem, reason: DrainerDiscardReason): Promise<void> {
        try {
            await keepPendingDiscard(service, item, reason);
        } catch (error: unknown) {
            logger.error({ service, itemId: item.id, reason, error }, 'Failed to keep discarded outbox item from being resent');
        }
    }

    /**
     * Reports a discard, then deletes the row. Returns false, keeping the row as
     * a pending discard, while the loss cannot be reported yet. A failed delete rethrows after
     * marking the row as a pending discard.
     */
    async function reportThenDiscard(service: OutboxService, item: OutboxItem, reason: OutboxDiscardReason): Promise<boolean> {
        if(reason === 'card_target_gone') {
            await outboxBackend.discard(item, reason);
            return true;
        }
        const reported = deps.reportDiscard?.(item, reason);
        if(reported === 'discarded') {
            return true;
        }
        if(reported === false) {
            logger.info({ service, itemId: item.id, reason }, 'Outbox discard waits until Izzy can be told');
            await keepPendingDiscard(service, item, reason);
            return false;
        }
        try {
            await outboxBackend.discard(item, reason);
        } catch (error: unknown) {
            await keepDecidedDiscard(service, item, reason);
            throw error;
        }
        return true;
    }

    async function recordSend(item: OutboxItem): Promise<void> {
        try {
            await outboxBackend.markSending(item);
        } catch (error: unknown) {
            throw new SendNotRecordedError(undefined, { cause: error });
        }
    }

    /**
     * Looks once, without sending, for an item that has no attempt left and an unknown outcome.
     * Resolves when the whole item was posted; otherwise it always requests a discard, so the row
     * leaves the queue or becomes a pending discard, and neither is looked for again. Only a crash,
     * or a failed write of that result, leaves the row for another look.
     *
     * A miss proves nothing, because history covers only the newest 100 messages and Discord never
     * rejected the send. So the outcome stays unknown, `lastError` says what the look found, and a
     * reply whose target is gone is not reported as `reply_target_deleted`, which claims a non-delivery.
     */
    async function finalLook(service: OutboxService, item: OutboxItem): Promise<void> {
        try {
            await deliverFn(item, async () => {
                throw new OutboxSendRefusedError();
            });
        } catch (error: unknown) {
            const targetGone = error instanceof OutboxDiscardRequestedError && error.reason === 'reply_target_deleted';
            if(error instanceof OutboxDiscardRequestedError && !targetGone) {
                throw error;
            }
            logger.warn({ service, itemId: item.id, error }, 'Final look did not confirm the outbox item as delivered');
            // Still unknown when the look could not read the history: then `lastError` stays what the
            // last attempt recorded, which is a failed check, not a send's error, if that attempt
            // could not read the history either.
            if(item.progress.outcome !== 'unknown') {
                item.progress.outcome = 'unknown';
                item.progress.lastError = `a last look did not find ${item.progress.deliveredParts ? 'the rest of it' : 'it'} among the newest 100 messages of its channel, but an earlier post would not show there${targetGone ? '; the message it replied to no longer exists' : ''}`;
            }
            throw new OutboxDiscardRequestedError('permanent_error');
        }
    }

    async function drain(service: OutboxService): Promise<DrainResult> {
        if(stopped) {
            return { delivered: 0, failed: 0, discarded: 0, unacknowledged: 0 };
        }
        if(draining) {
            // A request that arrives mid-drain (a retry timer firing, an enqueue wakeup) may concern
            // a row the active scan already passed over, so it runs once that drain settles, or with
            // its recovery if that drain could not write.
            drainRequested = true;
            return { delivered: 0, failed: 0, discarded: 0, unacknowledged: 0 };
        }
        draining = true;
        const run = drainThenRearm(service);
        activeDrain = run;
        return run;
    }

    async function drainThenRearm(service: OutboxService): Promise<DrainResult> {
        try {
            return await drainBatch(service);
        } catch (error: unknown) {
            recoveryNeeded = true;
            throw error;
        } finally {
            draining = false;
            // A recovery is armed only now, so that a slow batch cannot use up its delay, and it
            // also serves any request that arrived meanwhile.
            if(recoveryNeeded) {
                schedule(service, OUTBOX_DEFERRED_RETRY_DELAY_MS);
            } else if(drainRequested) {
                schedule(service, drainIntervalMs);
            }
            recoveryNeeded = false;
            drainRequested = false;
        }
    }

    async function drainBatch(service: OutboxService): Promise<DrainResult> {
        if(!registry.isAvailable(service)) {
            return { delivered: 0, failed: 0, discarded: 0, unacknowledged: 0 };
        }
        const currentEpoch = registry.getEntry(service).epoch;
        // schedule() keeps only its earliest timer, so a shorter continuation can displace a
        // retry deadline; every scan re-arms the deadlines of the rows it skipped as not yet due.
        const items = await outboxBackend.dequeue(service, batchSize, (nextAttemptAt) => {
            scheduleAt(service, nextAttemptAt);
        });
        try {
            return await deliverBatch(service, items, currentEpoch);
        } finally {
            // Whatever happened, a row that is still queued may expire again.
            outboxBackend.endBatch(items);
        }
    }

    // eslint-disable-next-line complexity -- sequential send, retry, discard and acknowledgement have distinct failure contracts
    async function deliverBatch(service: OutboxService, items: OutboxItem[], currentEpoch: number): Promise<DrainResult> {
        const result: DrainResult = { delivered: 0, failed: 0, discarded: 0, unacknowledged: 0 };
        for(const item of items) {
            // stop() waits for this drain: finish the item in hand, start no other.
            if(stopped) {
                break;
            }
            if(!registry.isAvailable(service)) {
                logger.info({ service }, 'Service went offline mid-drain, stopping');
                break;
            }
            const reason = terminalReason(item, currentEpoch);
            if(reason !== undefined) {
                try {
                    // eslint-disable-next-line no-await-in-loop -- sequential outbox processing preserves order
                    if(await reportThenDiscard(service, item, reason)) {
                        result.discarded += 1;
                    }
                } catch (error: unknown) {
                    recoveryNeeded = true;
                    logger.error({ service, itemId: item.id, reason, attemptCount: item.progress.attemptCount, error }, 'Failed to discard outbox item');
                }
                continue;
            }
            try {
                // eslint-disable-next-line no-await-in-loop -- sequential outbox processing preserves order
                await (attemptsSpent(item) ? finalLook(service, item) : deliverFn(item, async () => recordSend(item)));
            } catch (err: unknown) {
                if(err instanceof SendNotRecordedError) {
                    // Nothing was sent, so no attempt is counted and the row stays as it was: still
                    // ready, so any earlier wake tries it again. The recovery is for when none comes.
                    logger.error({ service, itemId: item.id, error: err.cause }, 'Outbox item not sent: could not record that it was about to be');
                    recoveryNeeded = true;
                    result.failed += 1;
                    continue;
                }
                // Behind an unclear send is the Discord error that says what went wrong.
                const failure = err instanceof OutboxVerificationPendingError ? err.cause ?? err : err;
                const message = failure instanceof Error ? failure.message : String(failure);
                if(err instanceof OutboxDiscardRequestedError) {
                    try {
                        // eslint-disable-next-line no-await-in-loop -- record the discard and any notice before later work
                        if(await reportThenDiscard(service, item, err.reason)) {
                            result.discarded += 1;
                        }
                    } catch (error: unknown) {
                        recoveryNeeded = true;
                        logger.error({ service, itemId: item.id, reason: err.reason, error }, 'Failed to discard outbox item');
                    }
                    continue;
                }
                const nextAttemptAt = retryAt(item);
                if(err instanceof OutboxVerificationPendingError) {
                    try {
                        // eslint-disable-next-line no-await-in-loop -- persist the safe verification state before processing later work
                        await outboxBackend.markUnknown(item, message, nextAttemptAt);
                        scheduleAt(service, nextAttemptAt);
                    } catch (error: unknown) {
                        recoveryNeeded = true;
                        logger.error({ service, itemId: item.id, error }, 'Failed to persist indeterminate outbox verification');
                    }
                    continue;
                }
                const details = typeof err === 'object' && err !== null ? err as { status?: unknown, code?: unknown } : {};
                const knownRejection = typeof details.status === 'number' || typeof details.code === 'number';
                const classification = knownRejection && failureClassifier !== undefined
                    // eslint-disable-next-line no-await-in-loop -- a classification belongs to this item and must precede its disposition
                    ? await failureClassifier.classify({ message, ...(typeof details.status === 'number' ? { status: details.status } : {}), ...(typeof details.code === 'number' ? { code: details.code } : {}) })
                    : OUTBOX_FAILURE_FALLBACK;
                // What a discard report says about this failure. The outcome is left as delivery
                // left it: the replay settles an unknown outcome only once it has checked history,
                // so a failure before that (a channel lookup) is still reported as unconfirmed.
                const rejected: OutboxItem = { ...item, progress: { ...item.progress, lastError: message } };
                if(classification.disposition === 'abandon') {
                    try {
                        // eslint-disable-next-line no-await-in-loop -- discard must complete before continuing with later work
                        if(await reportThenDiscard(service, rejected, 'classified_abandon')) {
                            logger.warn({ service, itemId: item.id, decision: classification.disposition, confidence: classification.confidence }, 'Discarded classified outbox delivery failure');
                            result.discarded += 1;
                        }
                    } catch (error: unknown) {
                        recoveryNeeded = true;
                        logger.error({ service, itemId: item.id, reason: 'classified_abandon', error }, 'Failed to discard classified outbox item');
                    }
                    result.failed += 1;
                    continue;
                }
                // A final failure that left the outcome unknown is kept, exhausted, for its final look.
                const retryable = item.progress.attemptCount + 1 < maxAttempts || item.progress.outcome === 'unknown';
                logger.error({ service, itemId: item.id, error: message }, 'Failed to deliver outbox item');
                // The loss is reported before a final failure is discarded. While it cannot be,
                // the row is kept as an exhausted marker that a later pass reports and discards.
                const reported = retryable ? undefined : deps.reportDiscard?.(rejected, 'permanent_error');
                if(reported === 'discarded') {
                    result.discarded += 1;
                    result.failed += 1;
                    continue;
                }
                const unreported = reported === false;
                const keep = retryable || unreported;
                const keepUntil = unreported ? deferredRetryAt() : nextAttemptAt;
                try {
                    // eslint-disable-next-line no-await-in-loop -- sequential outbox processing preserves order
                    await outboxBackend.markFailed(item, message, { retryable: keep, ...(keep ? { nextAttemptAt: keepUntil } : {}) });
                    if(keep) {
                        scheduleAt(service, keepUntil);
                    } else {
                        result.discarded += 1;
                    }
                } catch (error: unknown) {
                    recoveryNeeded = true;
                    logger.error({ service, itemId: item.id, reason: retryable ? 'retry' : 'permanent_error', attemptCount: item.progress.attemptCount + 1, error }, 'Failed to record outbox delivery failure');
                }
                result.failed += 1;
                continue;
            }
            try {
                // eslint-disable-next-line no-await-in-loop -- sequential outbox processing preserves order
                await outboxBackend.acknowledgeDelivered(item);
                result.delivered += 1;
            } catch (error: unknown) {
                // The row still says `unknown` from before the send, so the next drain looks for the
                // message in history before it would post again. History is limited, so that drain
                // must not wait for an unrelated wake; it also reaches ready rows beyond a full batch.
                logger.error({ service, itemId: item.id, attemptCount: item.progress.attemptCount, error }, 'Outbox item delivered but unacknowledged');
                recoveryNeeded = true;
                result.unacknowledged += 1;
            }
        }
        // Dequeue caps the batch at batchSize; a full batch may have more work queued.
        const batchFull = items.length >= batchSize;
        // Not after a failure that left its row queued, or a failed write: a full batch of them would
        // exhaust attempts, or repeat history checks and failing writes, every interval. Their own
        // timers reach the rows behind them. A failure that ended in a discard has no such timer.
        const settled = result.delivered + result.discarded === items.length;
        if(batchFull && !recoveryNeeded && (result.failed === 0 || settled) && registry.isAvailable(service)) {
            schedule(service, drainIntervalMs);
        }
        return result;
    }

    return {
        drain,
        stop(): Promise<void> {
            if(stopping === undefined) {
                stopped = true;
                clearTimeout(pendingTimer);
                // The drain's own caller handles its failure; stop() only waits for it to settle.
                stopping = Promise.allSettled([activeDrain]).then(ignore);
            }
            return stopping;
        },
    };
}
