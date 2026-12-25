/**
 * The expiry job (#155): deletes rows with `expires_at <= now` (epoch seconds) from a
 * fixed list of tables, at start and then hourly. Every delete the job runs itself is one
 * `BEGIN IMMEDIATE` transaction per table.
 *
 * Hooks let other modules take part without storage importing them; each is synchronous, and one
 * that returns a promise is refused at run time as well as by its type:
 * - `deleteExpiredOutbox(nowSeconds)` deletes the expired outbox rows: the outbox backend lives in
 *   another module and logs each expired item, so the job never deletes outbox rows itself. It is
 *   required whenever the tables include `outbox`. It returns the number of rows deleted.
 * - `deleteExpiredApprovedActions(nowSeconds)` deletes the expired approved actions that are
 *   finished: their backend keeps one that still has to be closed or reported. An admin ping stays
 *   as long as its action. Without the hook every expired action goes.
 * - `deleteMemoryVectors(db, memoryIds)` runs inside the transaction that deletes expired
 *   memories, before the delete, with the ids about to go: the vector table is virtual, so no
 *   foreign key reaches it. Without the hook no vector statement runs.
 * - `afterPass()` runs after every completed pass (it wakes the embedding worker).
 * A table whose delete fails is logged and the pass goes on with the other tables. The hourly
 * timer does not keep an otherwise idle process alive.
 */
import type { Database } from 'bun:sqlite';
import { createEpochSeconds, type EpochSeconds } from '../expiry';
import { immediateTransaction, refuseThenable } from './transaction';
import { ConfigValidationError } from '@/errors';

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

const LOCATION = 'expiry job';

/** Deletes the expired outbox rows (logging each), synchronously; returns how many went. */
export type DeleteExpiredOutbox = (nowSeconds: EpochSeconds) => number;

/** Deletes the expired approved actions that are finished, synchronously; returns how many went. */
export type DeleteExpiredApprovedActions = (nowSeconds: EpochSeconds) => number;

/** Deletes the vector rows of the memories about to be deleted, synchronously, inside the job's transaction. */
export type DeleteMemoryVectors = (db: Database, memoryIds: readonly number[]) => undefined;

/** Called after each completed pass. */
export type AfterExpiryPass = () => void;

export interface ExpiryJobHooks {
    /** Required when the job's tables include `outbox`. */
    readonly deleteExpiredOutbox?:          DeleteExpiredOutbox
    readonly deleteExpiredApprovedActions?: DeleteExpiredApprovedActions
    readonly deleteMemoryVectors?:          DeleteMemoryVectors
    readonly afterPass?:                    AfterExpiryPass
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

type DeleteExpired = (nowSeconds: EpochSeconds) => number;

/** The delete of a table whose rows its own backend deletes, through the hook called `name`. */
function throughHook(hook: DeleteExpired, name: string): DeleteExpired {
    return (nowSeconds) => {
        const deleted = hook(nowSeconds);
        refuseThenable(deleted, LOCATION, name);
        return deleted;
    };
}

/**
 * Creates the job. Throws a `ConfigValidationError` when the tables include `outbox` but no
 * `deleteExpiredOutbox` hook is given (pass a table list without `outbox` to skip outbox expiry).
 */
export function createExpiryJob(options: ExpiryJobOptions): ExpiryJob {
    const { db, now, intervalMs = EXPIRY_INTERVAL_MS, tables = EXPIRING_TABLES, hooks = {}, logger } = options;
    let timer: ReturnType<typeof setInterval> | undefined;

    function deleteExpiredMemories(nowSeconds: EpochSeconds): number {
        const { deleteMemoryVectors } = hooks;
        return immediateTransaction(db, () => {
            if(deleteMemoryVectors) {
                const ids = db.query<{ id: number }, [number]>('SELECT id FROM memories WHERE expires_at <= ? ORDER BY id').all(nowSeconds).map(row => row.id);
                if(ids.length > 0) {
                    // eslint-disable-next-line typescript/no-confusing-void-expression -- typed undefined, but a promise can still arrive past the type (a cast), so the value is checked at run time
                    refuseThenable(deleteMemoryVectors(db, ids), LOCATION, 'deleteMemoryVectors');
                }
            }
            return db.run('DELETE FROM memories WHERE expires_at <= ?', [nowSeconds]).changes;
        });
    }

    /** The delete a pass runs for `table`. */
    function deleterFor(table: ExpiringTable): DeleteExpired {
        if(table === 'memories') {
            return deleteExpiredMemories;
        }
        if(table === 'outbox') {
            const { deleteExpiredOutbox } = hooks;
            if(deleteExpiredOutbox === undefined) {
                throw new ConfigValidationError('Expiry job options', [{
                    path:    'hooks.deleteExpiredOutbox',
                    message: 'required when the tables include outbox: expired outbox items are deleted through the outbox backend, which logs each one',
                }]);
            }
            return throughHook(deleteExpiredOutbox, 'deleteExpiredOutbox');
        }
        if(table === 'approved_actions' && hooks.deleteExpiredApprovedActions !== undefined) {
            return throughHook(hooks.deleteExpiredApprovedActions, 'deleteExpiredApprovedActions');
        }
        // A ping can stand in for its action's card, so it stays while that action is kept.
        const kept = table === 'approved_action_admin_pings' ? ' AND action_id NOT IN (SELECT id FROM approved_actions)' : '';
        return nowSeconds => immediateTransaction(db, () => db.run(`DELETE FROM ${table} WHERE expires_at <= ?${kept}`, [nowSeconds]).changes);
    }

    const deleters = tables.map(table => [table, deleterFor(table)] as const);

    function runOnce(): ExpiryPassResult {
        const nowSeconds = createEpochSeconds(Math.floor(now() / 1000));
        const deleted: Partial<Record<ExpiringTable, number>> = {};
        const failed: ExpiringTable[] = [];
        for(const [table, deleteExpired] of deleters) {
            try {
                deleted[table] = deleteExpired(nowSeconds);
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
            timer.unref();
            runOnce();
        },
        stop() {
            clearInterval(timer);
            timer = undefined;
        },
    };
}
