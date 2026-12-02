/**
 * The expiry job (#155, design §4.5): deletes rows with `expires_at <= now` (epoch seconds) from a
 * fixed list of tables, at start and then hourly.
 *
 * Three optional hooks let other modules take part without storage importing them:
 * - `deleteExpiredOutbox(nowSeconds)` replaces the job's own outbox delete: the outbox backend
 *   lives in another module and logs each expired item. It returns the number of rows deleted.
 * - `deleteMemoryVectors(db, memoryIds)` runs inside the transaction that deletes expired
 *   memories, before the delete, with the ids about to go: the vector table is virtual, so no
 *   foreign key reaches it. Without the hook no vector statement runs.
 * - `afterPass()` runs after every completed pass (it wakes the embedding worker).
 * A table whose delete fails is logged and the pass goes on with the other tables.
 */
import type { Database } from 'bun:sqlite';
import { createEpochSeconds, type EpochSeconds } from '../expiry';
import { immediateTransaction } from './transaction';

/** Every table with an `expires_at` column, in the order a pass visits them. */
export const EXPIRING_TABLES = [
    'session_journal',
    'outbox',
    'allowlist_sagas',
    'approved_actions',
    'approved_action_admin_pings',
    'bsky_rejections',
    'memories',
] as const;

export type ExpiringTable = typeof EXPIRING_TABLES[number];

/** One hour, the interval between passes. */
export const EXPIRY_INTERVAL_MS = 3_600_000;

/** Deletes the expired outbox rows (logging each) in place of the job's own delete; returns how many went. */
export type DeleteExpiredOutbox = (nowSeconds: EpochSeconds) => number;

/** Deletes the vector rows of the memories about to be deleted, inside the job's transaction. */
export type DeleteMemoryVectors = (db: Database, memoryIds: readonly number[]) => void;

/** Called after each completed pass. */
export type AfterExpiryPass = () => void;

export interface ExpiryJobHooks {
    readonly deleteExpiredOutbox?: DeleteExpiredOutbox
    readonly deleteMemoryVectors?: DeleteMemoryVectors
    readonly afterPass?:           AfterExpiryPass
}

export interface ExpiryJobLogger {
    info:  (obj: Record<string, unknown>) => void
    error: (obj: Record<string, unknown>) => void
}

export interface ExpiryJobOptions {
    readonly db:          Database
    /** The current time in epoch milliseconds. */
    readonly now:         () => number
    /** Milliseconds between passes; hourly when absent. */
    readonly intervalMs?: number
    /** The tables a pass visits; every expiring table when absent. */
    readonly tables?:     readonly ExpiringTable[]
    readonly hooks?:      ExpiryJobHooks
    readonly logger:      ExpiryJobLogger
}

/** What one pass did: rows deleted per table that succeeded, and the tables whose delete failed. */
export interface ExpiryPassResult {
    readonly deleted: Partial<Record<ExpiringTable, number>>
    readonly failed:  readonly ExpiringTable[]
}

export interface ExpiryJob {
    /** Runs one pass now. */
    runOnce: () => ExpiryPassResult
    /** Runs one pass now, then one every interval. A second call while started does nothing. */
    start:   () => void
    /** Stops the timer. Idempotent. */
    stop:    () => void
}

export function createExpiryJob(options: ExpiryJobOptions): ExpiryJob {
    const { db, now, intervalMs = EXPIRY_INTERVAL_MS, tables = EXPIRING_TABLES, hooks = {}, logger } = options;
    let timer: ReturnType<typeof setInterval> | undefined;

    function deleteExpiredMemories(nowSeconds: EpochSeconds): number {
        const { deleteMemoryVectors } = hooks;
        return immediateTransaction(db, () => {
            if(deleteMemoryVectors) {
                const ids = db.query<{ id: number }, [number]>('SELECT id FROM memories WHERE expires_at <= ? ORDER BY id').all(nowSeconds).map(row => row.id);
                if(ids.length > 0) {
                    deleteMemoryVectors(db, ids);
                }
            }
            return db.run('DELETE FROM memories WHERE expires_at <= ?', [nowSeconds]).changes;
        });
    }

    function deleteExpired(table: ExpiringTable, nowSeconds: EpochSeconds): number {
        if(table === 'memories') {
            return deleteExpiredMemories(nowSeconds);
        }
        if(table === 'outbox' && hooks.deleteExpiredOutbox) {
            return hooks.deleteExpiredOutbox(nowSeconds);
        }
        return db.run(`DELETE FROM ${table} WHERE expires_at <= ?`, [nowSeconds]).changes;
    }

    function runOnce(): ExpiryPassResult {
        const nowSeconds = createEpochSeconds(Math.floor(now() / 1000));
        const deleted: Partial<Record<ExpiringTable, number>> = {};
        const failed: ExpiringTable[] = [];
        for(const table of tables) {
            try {
                deleted[table] = deleteExpired(table, nowSeconds);
            } catch (error) {
                failed.push(table);
                logger.error({ error, table, msg: 'Expiry job could not delete expired rows; continuing with the other tables' });
            }
        }
        logger.info({ deleted, failed, nowSeconds, msg: 'Expiry pass complete' });
        try {
            hooks.afterPass?.();
        } catch (error) {
            logger.error({ error, msg: 'Expiry job afterPass hook failed' });
        }
        return { deleted, failed };
    }

    return {
        runOnce,
        start() {
            if(timer !== undefined) {
                return;
            }
            timer = setInterval(runOnce, intervalMs);
            runOnce();
        },
        stop() {
            clearInterval(timer);
            timer = undefined;
        },
    };
}
