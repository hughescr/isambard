/**
 * The write transaction of the SQLite storage (#155, design §4.2): `BEGIN IMMEDIATE`, so a
 * read-modify-write holds the write lock from its first read; `COMMIT`; `ROLLBACK` on any failure,
 * the commit's included. The function is synchronous: no embedding, network call or `await`
 * happens inside a transaction.
 */
import type { Database } from 'bun:sqlite';
import { InvariantViolationError, TransactionRollbackFailedError } from '@/errors';

/** `T` unless it is a promise, which makes an async transaction function a type error. */
export type NotPromise<T> = T extends PromiseLike<unknown> ? never : T;

const LOCATION = 'immediateTransaction';

/**
 * The connections on which this helper has a transaction in progress. `db.inTransaction` alone is
 * not enough: SQLite can end the transaction under the function (an `OR ROLLBACK` conflict), after
 * which a nested call would otherwise start and commit its own.
 */
const openScopes = new WeakSet<Database>();

/** Read through a call, so the check before BEGIN does not narrow later reads of the getter. */
function inTransaction(db: Database): boolean {
    return db.inTransaction;
}

/**
 * Throws when a function that must be synchronous returned a thenable (any object with a `then`
 * method, not only a `Promise`): its work would escape the transaction it was meant to run in.
 */
export function refuseThenable(value: unknown, location: string, what: string): void {
    if(typeof (value as { then?: unknown } | null | undefined)?.then === 'function') {
        throw new InvariantViolationError(location, `${what} returned a promise; it must be synchronous`);
    }
}

/** Rolls back when a transaction is still open, then rethrows `error`; a failed rollback keeps both. */
function rollBackAndThrow(db: Database, error: unknown): never {
    if(inTransaction(db)) {
        try {
            db.run('ROLLBACK');
        } catch (rollbackError) {
            throw new TransactionRollbackFailedError(error, rollbackError);
        }
    }
    throw error;
}

/**
 * Runs `fn` in one `BEGIN IMMEDIATE` transaction and commits; on a throw (or a failed `COMMIT`),
 * rolls back and rethrows. Transactions do not nest: a call while one is open on the connection,
 * by this helper or otherwise, fails loudly. A function that returns a thenable (possible only past
 * the type check), or after which SQLite has already ended the transaction, is refused.
 */
export function immediateTransaction<T>(db: Database, fn: () => NotPromise<T>): NotPromise<T> {
    if(openScopes.has(db) || db.inTransaction) {
        throw new InvariantViolationError(LOCATION, 'a transaction is already open on this connection; transactions do not nest');
    }
    db.run('BEGIN IMMEDIATE');
    openScopes.add(db);
    try {
        const result = fn();
        refuseThenable(result, LOCATION, 'the transaction function');
        if(!inTransaction(db)) {
            throw new InvariantViolationError(LOCATION, 'SQLite ended the transaction while the function ran (a failed statement rolled it back); nothing was committed');
        }
        db.run('COMMIT');
        return result;
    } catch (error) {
        return rollBackAndThrow(db, error);
    } finally {
        openScopes.delete(db);
    }
}
