/**
 * The write transaction of the SQLite storage (#155, design §4.2): `BEGIN IMMEDIATE`, so a
 * read-modify-write holds the write lock from its first read; `COMMIT`; `ROLLBACK` on a throw.
 * The function is synchronous: no embedding, network call or `await` happens inside a transaction.
 */
import type { Database } from 'bun:sqlite';
import { InvariantViolationError } from '@/errors';

/** `T` unless it is a promise, which makes an async transaction function a type error. */
export type NotPromise<T> = T extends PromiseLike<unknown> ? never : T;

const LOCATION = 'immediateTransaction';

/** Read through a call, so the check before BEGIN does not narrow later reads of the getter. */
function inTransaction(db: Database): boolean {
    return db.inTransaction;
}

/**
 * Runs `fn` in one `BEGIN IMMEDIATE` transaction and commits; on a throw, rolls back and rethrows.
 * Transactions do not nest: a call while one is open fails loudly. A function that returns a promise
 * (possible only past the type check) is rolled back and refused.
 */
export function immediateTransaction<T>(db: Database, fn: () => NotPromise<T>): NotPromise<T> {
    if(inTransaction(db)) {
        throw new InvariantViolationError(LOCATION, 'a transaction is already open on this connection; transactions do not nest');
    }
    db.run('BEGIN IMMEDIATE');
    let result: NotPromise<T>;
    try {
        result = fn();
        if(result instanceof Promise) {
            throw new InvariantViolationError(LOCATION, 'the transaction function returned a promise; it must be synchronous');
        }
    } catch (error) {
        if(inTransaction(db)) {
            db.run('ROLLBACK');
        }
        throw error;
    }
    db.run('COMMIT');
    return result;
}
