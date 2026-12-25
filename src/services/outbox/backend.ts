import type { Database } from 'bun:sqlite';
import { logger as defaultLogger } from '@hughescr/logger';
import { z } from 'zod';
import type { ServiceLogger } from '../types';
import { outboxItemSchema, type DrainerDiscardReason, type OutboxDiscardReason, type OutboxDiscardReporter, type OutboxItem, type OutboxService } from './types';
import { expiresAt, immediateTransaction, type DeleteExpiredOutbox } from '@/storage';

const TTL_HOURS = 24;

interface StoredItem {
    seq:        number
    service:    string
    dedupe_key: string
    item:       string
}

interface QueuedItem extends StoredItem {
    next_attempt_at: string | null
}

// Expiry logs whatever identity fields survived a malformed row, without logging the payload.
const expiryIdentitySchema = z.object({ id: z.unknown().optional(), type: z.unknown().optional() });

/** The values of the `priority` column. Every new row is `high`; older rows can have the others. */
const PRIORITY = { high: 0, medium: 1, low: 2 };

/**
 * An item as its row holds it. Only this file knows of the priority: it is part of the row's key,
 * so an item that was read keeps it until its row is rewritten or deleted.
 */
const storedItemSchema = outboxItemSchema.extend({ priority: z.enum(['high', 'medium', 'low']).default('high') });
type KeyedItem = OutboxItem & { priority?: z.infer<typeof storedItemSchema>['priority'] };

function itemKey(item: KeyedItem): { service: OutboxService, priority: number, dedupeKey: string } {
    return { service: item.service, priority: PRIORITY[item.priority ?? 'high'], dedupeKey: item.dedupeKey };
}

function decodeItem(item: string): { success: true, data: unknown } | { success: false, error: unknown } {
    try {
        const data: unknown = JSON.parse(item);
        return { success: true, data };
    } catch (error: unknown) {
        return { success: false, error };
    }
}

function parseItem(item: string) {
    const decoded = decodeItem(item);
    return decoded.success ? storedItemSchema.safeParse(decoded.data) : decoded;
}

/**
 * Outbox persistence in insertion order; successful dequeues leave items queued. Every new row has
 * the same priority. A row written before that keeps its own and is still read in that order.
 */
export class OutboxBackend {
    /** The shared expiry utility, as a static for callers that compute an outbox row's expiry. */
    static readonly expiresAt = expiresAt;

    /** Ids of dequeued items whose batch has not ended: being sent, or about to be. */
    private readonly inBatch = new Set<string>();
    private reportExpired: OutboxDiscardReporter | undefined;

    constructor(
        private readonly db: Database,
        private readonly logger: Pick<ServiceLogger, 'warn' | 'error'> = defaultLogger,
        private readonly now: () => number = Date.now
    ) {}

    /** Insert or overwrite the same logical item without changing its queue position. */
    async enqueue(item: OutboxItem): Promise<void> {
        this.persist(item);
    }

    private persist(item: OutboxItem): void {
        immediateTransaction(this.db, () => {
            this.upsert(item);
        });
    }

    /** Used inside a transaction, including for retries of items whose row no longer exists. */
    private upsert(item: OutboxItem): void {
        const validated = storedItemSchema.parse(item);
        this.db.query(`
            INSERT INTO outbox(service, priority, dedupe_key, next_attempt_at, item, expires_at)
            VALUES ($service, $priority, $dedupeKey, $nextAttemptAt, $item, $expiresAt)
            ON CONFLICT(service, priority, dedupe_key) DO UPDATE SET
                next_attempt_at = excluded.next_attempt_at,
                item = excluded.item,
                expires_at = excluded.expires_at
        `).run({
            ...itemKey(validated),
            nextAttemptAt: validated.progress.nextAttemptAt ?? null,
            // The previous build deletes a row without a priority and an epoch as malformed. With both,
            // a rollback while Discord is down loses no queued message.
            item:          JSON.stringify({ ...validated, epoch: 0 }),
            expiresAt:     expiresAt(this.now(), { hours: TTL_HOURS }),
        });
    }

    /**
     * Report each scanned future deadline after commit so the drainer can rearm its timer. The
     * returned items cannot expire until the caller passes them to {@link endBatch}.
     */
    async dequeue(service: OutboxService, limit = 10, onDeferred?: (nextAttemptAt: string) => void): Promise<OutboxItem[]> {
        const valid: OutboxItem[] = [];
        const deferred: string[] = [];
        const malformed: { row: QueuedItem, error: unknown }[] = [];
        const now = this.now();
        const cleanups = immediateTransaction(this.db, () => {
            if(limit < 1) {
                return [];
            }
            const rows = this.db.query<QueuedItem, { service: OutboxService }>(`
                SELECT seq, service, dedupe_key, next_attempt_at, item
                FROM outbox WHERE service = $service ORDER BY priority, seq
            `);
            for(const row of rows.iterate({ service })) {
                const parsed = parseItem(row.item);
                if(!parsed.success) {
                    malformed.push({ row, error: parsed.error });
                    continue;
                }
                if(row.next_attempt_at !== null && Date.parse(row.next_attempt_at) > now) {
                    deferred.push(row.next_attempt_at);
                    continue;
                }
                valid.push(parsed.data);
                if(valid.length >= limit) {
                    break;
                }
            }
            // SQLite does not guarantee how a live cursor sees writes to the table it is reading.
            // Release it before deleting any malformed rows, still under the same write lock.
            return malformed.map(({ row, error }) => this.cleanupMalformed(row, error));
        });
        for(const cleanup of cleanups) {
            if(cleanup.deleted) {
                this.logger.warn(cleanup.details, 'Deleted malformed outbox item');
            } else {
                this.logger.error(cleanup.details, 'Failed to delete malformed outbox item');
            }
        }
        for(const nextAttemptAt of deferred) {
            onDeferred?.(nextAttemptAt);
        }
        // Last, so a throw above holds nothing back; still in the same turn as the read, so no
        // expiry pass can run in between.
        for(const { id } of valid) {
            this.inBatch.add(id);
        }
        return valid;
    }

    /** The batch from {@link dequeue} is over, however it ended; rows still queued may expire again. */
    endBatch(items: readonly OutboxItem[]): void {
        for(const { id } of items) {
            this.inBatch.delete(id);
        }
    }

    private cleanupMalformed(row: QueuedItem, parseError: unknown) {
        const key = { service: row.service, dedupeKey: row.dedupe_key };
        try {
            this.db.query('DELETE FROM outbox WHERE seq = $seq').run({ seq: row.seq });
            return { deleted: true, details: { ...key, error: parseError } };
        } catch (error: unknown) {
            // Some SQLite errors roll back the whole transaction rather than just this statement.
            if(!this.db.inTransaction) {
                throw error;
            }
            return { deleted: false, details: { ...key, error } };
        }
    }

    private remove(item: OutboxItem): void {
        this.db.query(`
            DELETE FROM outbox WHERE service = $service AND priority = $priority AND dedupe_key = $dedupeKey
        `).run(itemKey(item));
    }

    /** Delete only after delivery succeeds. A failed delete leaves the row as {@link markSending} wrote it. */
    async acknowledgeDelivered(item: OutboxItem): Promise<void> {
        immediateTransaction(this.db, () => {
            this.remove(item);
        });
    }

    private logDiscard(item: OutboxItem, reason: OutboxDiscardReason): void {
        this.logger.warn({ itemId: item.id, service: item.service, reason, attemptCount: item.progress.attemptCount }, 'Discarded outbox item');
    }

    /** Delete without sending, logging only after commit. */
    async discard(item: OutboxItem, reason: OutboxDiscardReason): Promise<void> {
        await this.acknowledgeDelivered(item);
        this.logDiscard(item, reason);
    }

    async markFailed(item: OutboxItem, error: string, options: { retryable: boolean, nextAttemptAt?: string }): Promise<void> {
        const updated: OutboxItem = {
            ...item,
            progress: {
                attemptCount:   item.progress.attemptCount + 1,
                lastError:      error,
                lastAttemptAt:  new Date(this.now()).toISOString(),
                // If replay failed before checking history, verification is still required.
                outcome:        item.progress.outcome ?? 'retryable',
                nextAttemptAt:  options.nextAttemptAt,
                deliveryToken:  item.progress.deliveryToken,
                deliveredParts: item.progress.deliveredParts,
            },
        };
        if(options.retryable) {
            this.persist(updated);
            return;
        }
        // The queue position of the row this call is about to delete, read under the write lock.
        const queued: { seq: number | undefined } = { seq: undefined };
        let failedDelete: { error: unknown } | undefined;
        try {
            failedDelete = immediateTransaction(this.db, () => {
                queued.seq = this.db.query<{ seq: number }, ReturnType<typeof itemKey>>(`
                    SELECT seq FROM outbox WHERE service = $service AND priority = $priority AND dedupe_key = $dedupeKey
                `).get(itemKey(updated))?.seq;
                try {
                    this.remove(updated);
                } catch (deleteError: unknown) {
                    if(!this.db.inTransaction) {
                        throw deleteError;
                    }
                    // Commit the exhausted marker before rethrowing the original delete failure.
                    this.upsert(updated);
                    return { error: deleteError };
                }
            });
        } catch (transactionError: unknown) {
            // The whole transaction was rolled back, so the exhausted marker was not written: try once more.
            this.recordExhaustedMarker(updated, queued.seq);
            throw transactionError;
        }
        if(failedDelete !== undefined) {
            throw failedDelete.error;
        }
        this.logDiscard(updated, 'permanent_error');
    }

    /**
     * After a rolled-back terminal delete, keeps the item from staying eligible as it was: writes its
     * exhausted progress in a new transaction, only while a row still holds the queue position `seq`
     * (a deleted or replaced row is left alone). A failure here is logged, never thrown, so the
     * caller's original error is the one that surfaces.
     */
    private recordExhaustedMarker(updated: OutboxItem, seq: number | undefined): void {
        if(seq === undefined) {
            return;
        }
        try {
            immediateTransaction(this.db, () => {
                if(this.db.query<{ seq: number }, { seq: number }>('SELECT seq FROM outbox WHERE seq = $seq').get({ seq }) !== null) {
                    this.upsert(updated);
                }
            });
        } catch (markerError: unknown) {
            this.logger.error({ service: updated.service, itemId: updated.id, error: markerError }, 'Failed to record the exhausted outbox marker after a failed delete');
        }
    }

    /** Keep a decided discard for a later pass without overwriting the delivery error. */
    async markPendingDiscard(item: OutboxItem, reason: DrainerDiscardReason, nextAttemptAt: string): Promise<void> {
        this.persist({ ...item, progress: { ...item.progress, pendingDiscard: reason, nextAttemptAt } });
    }

    /**
     * Records that a send is about to start, so the item may be posted from now on: until the row
     * is deleted or a failure is recorded, a replay must check history first. Not an attempt, so
     * the count is unchanged, and `item` itself keeps the outcome delivery gave it.
     */
    async markSending(item: OutboxItem): Promise<void> {
        this.persist({ ...item, progress: { ...item.progress, lastAttemptAt: new Date(this.now()).toISOString(), outcome: 'unknown' } });
    }

    /** Keep an ambiguous send for verification rather than blind replay. */
    async markUnknown(item: OutboxItem, error: string, nextAttemptAt: string): Promise<void> {
        this.persist({
            ...item,
            progress: {
                ...item.progress,
                attemptCount:  item.progress.attemptCount + 1,
                lastError:     error,
                lastAttemptAt: new Date(this.now()).toISOString(),
                nextAttemptAt,
                outcome:       'unknown',
            },
        });
    }

    /** Sets who is told about each expired item. Without a reporter, expiry is only logged. */
    reportExpiredTo(report: OutboxDiscardReporter): void {
        this.reportExpired = report;
    }

    /**
     * Hourly expiry hook. Expired items remain visible until this deletes them. An item in the
     * drainer's current batch is left for a later pass: it may be on its way to Discord, and a
     * retry would write its row back. The reporter deletes each item it reports, one transaction
     * per item, and keeps one it cannot report yet. The rest, malformed rows included, go together
     * in a last transaction with only a log line; if that fails, this throws with the reported
     * items already gone.
     */
    deleteExpired(nowSeconds: Parameters<DeleteExpiredOutbox>[0]): ReturnType<DeleteExpiredOutbox> {
        const expired = this.db.query<StoredItem, { nowSeconds: number }>(`
            SELECT seq, service, dedupe_key, item FROM outbox WHERE expires_at <= $nowSeconds ORDER BY seq
        `).all({ nowSeconds });
        const unreported: StoredItem[] = [];
        let reported = 0;
        for(const row of expired) {
            const parsed = parseItem(row.item);
            if(parsed.success) {
                if(this.inBatch.has(parsed.data.id)) {
                    continue;
                }
                const outcome = this.reportExpiry(parsed.data);
                if(outcome === false) {
                    continue;
                }
                if(outcome === 'discarded') {
                    reported += 1;
                    continue;
                }
            }
            unreported.push(row);
        }
        immediateTransaction(this.db, () => {
            this.db.query('DELETE FROM outbox WHERE seq IN (SELECT value FROM json_each($seqs))').run({ seqs: JSON.stringify(unreported.map(row => row.seq)) });
        });
        for(const row of unreported) {
            this.logExpired(row);
        }
        return reported + unreported.length;
    }

    /** Reports a discard the drainer had already decided on with its own reason. A reporter that throws has not reported. */
    private reportExpiry(item: OutboxItem): ReturnType<OutboxDiscardReporter> | undefined {
        try {
            return this.reportExpired?.(item, item.progress.pendingDiscard ?? 'expired');
        } catch (error: unknown) {
            this.logger.error({ service: item.service, itemId: item.id, error }, 'Failed to report expired outbox item; keeping it for the next pass');
            return false;
        }
    }

    private logExpired(row: StoredItem): void {
        const decoded = decodeItem(row.item);
        const identity = expiryIdentitySchema.safeParse(decoded.success ? decoded.data : undefined).data;
        const itemId = outboxItemSchema.shape.id.safeParse(identity?.id).data;
        const itemType = outboxItemSchema.shape.type.safeParse(identity?.type).data;
        this.logger.warn({
            service:   row.service,
            dedupeKey: row.dedupe_key,
            itemId,
            itemType,
            reason:    'expired',
        }, 'Expired outbox item');
    }
}
