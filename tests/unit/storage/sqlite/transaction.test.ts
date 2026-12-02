import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { InvariantViolationError, TransactionRollbackFailedError } from '@/errors';
import { immediateTransaction } from '@/storage/sqlite/transaction';

class Boom extends TypeError {}

describe('immediateTransaction', () => {
    let db: Database;

    beforeEach(() => {
        db = new Database(':memory:');
        db.run('CREATE TABLE t (x INTEGER)');
    });

    afterEach(() => {
        jest.restoreAllMocks();
        db.close();
    });

    function rows(): number[] {
        return db.query<{ x: number }, []>('SELECT x FROM t ORDER BY x').all().map(row => row.x);
    }

    test('commits and returns the function result', () => {
        const result = immediateTransaction(db, () => {
            db.run('INSERT INTO t VALUES (1)');
            return 'done';
        });
        expect(result).toBe('done');
        expect(db.inTransaction).toBe(false);
        expect(rows()).toEqual([1]);
    });

    test('opens with BEGIN IMMEDIATE and closes with COMMIT', () => {
        // An in-memory database cannot show the lock itself; the real-file suite proves it with a second connection.
        const run = spyOn(db, 'run');
        immediateTransaction(db, () => undefined);
        expect(run.mock.calls).toEqual([['BEGIN IMMEDIATE'], ['COMMIT']]);
    });

    test('rolls back and rethrows when the function throws', () => {
        const failure = new Boom('no');
        expect(() => immediateTransaction(db, () => {
            db.run('INSERT INTO t VALUES (1)');
            throw failure;
        })).toThrow(failure);
        expect(db.inTransaction).toBe(false);
        expect(rows()).toEqual([]);
    });

    test('rethrows the original error when the function already ended the transaction', () => {
        const failure = new Boom('ended early');
        expect(() => immediateTransaction(db, () => {
            db.run('ROLLBACK');
            throw failure;
        })).toThrow(failure);
        expect(db.inTransaction).toBe(false);
    });

    test('a nested call fails loudly and the outer transaction rolls back', () => {
        let nestedError: unknown;
        expect(() => immediateTransaction(db, () => {
            db.run('INSERT INTO t VALUES (1)');
            try {
                immediateTransaction(db, () => undefined);
            } catch (error) {
                nestedError = error;
                throw error;
            }
        })).toThrow(InvariantViolationError);
        expect(nestedError).toBeInstanceOf(InvariantViolationError);
        expect((nestedError as InvariantViolationError).message).toBe(
            'Invariant violated in immediateTransaction: a transaction is already open on this connection; transactions do not nest'
        );
        expect(rows()).toEqual([]);
        expect(db.inTransaction).toBe(false);
    });

    test('a function that returns a promise is rolled back and refused', () => {
        const asyncFn = async () => {
            await Promise.resolve();
        };
        const asyncWork = (): Promise<void> => {
            db.run('INSERT INTO t VALUES (1)');
            return asyncFn();
        };
        // A promise-returning function is assignable to `() => void`, which is how one gets past the type check.
        // eslint-disable-next-line @typescript-eslint/no-misused-promises -- deliberately smuggles an async function past the type check to test the runtime refusal
        const looksSynchronous: () => void = asyncWork;
        expect(() => immediateTransaction(db, looksSynchronous)).toThrow(
            'Invariant violated in immediateTransaction: the transaction function returned a promise; it must be synchronous'
        );
        expect(rows()).toEqual([]);
        expect(db.inTransaction).toBe(false);
    });

    test('rejects a promise-returning function at the type level', () => {
        // @ts-expect-error -- fn must be synchronous; an async function is a type error.
        expect(() => immediateTransaction(db, async () => 1)).toThrow(InvariantViolationError);
    });

    test('refuses a thenable that is not a Promise, and rolls it back', () => {
        // eslint-disable-next-line unicorn/no-thenable -- deliberately a bare thenable: the refusal must not depend on instanceof Promise
        const thenable = { then: () => undefined };
        expect(() => immediateTransaction(db, () => {
            db.run('INSERT INTO t VALUES (1)');
            return thenable;
        })).toThrow('Invariant violated in immediateTransaction: the transaction function returned a promise; it must be synchronous');
        expect(rows()).toEqual([]);
        expect(db.inTransaction).toBe(false);
    });

    test('a value with a non-function then is not a thenable', () => {
        // eslint-disable-next-line unicorn/no-thenable -- deliberately an object whose then is not a function
        const notThenable = { then: 1 };
        expect(immediateTransaction(db, () => notThenable)).toBe(notThenable);
        expect(immediateTransaction(db, () => null)).toBeNull();
    });

    test('a failed COMMIT rolls back, rethrows, and leaves the connection usable', () => {
        db.run('PRAGMA foreign_keys = ON');
        db.run('CREATE TABLE p (id INTEGER PRIMARY KEY)');
        db.run('CREATE TABLE c (pid INTEGER REFERENCES p(id) DEFERRABLE INITIALLY DEFERRED)');
        // The deferred foreign key is only checked at COMMIT, which therefore throws.
        expect(() => immediateTransaction(db, () => {
            db.run('INSERT INTO t VALUES (1)');
            db.run('INSERT INTO c VALUES (5)');
        })).toThrow('FOREIGN KEY constraint failed');
        expect(db.inTransaction).toBe(false);
        expect(rows()).toEqual([]);
        immediateTransaction(db, () => {
            db.run('INSERT INTO t VALUES (2)');
        });
        expect(rows()).toEqual([2]);
    });

    test('a failed ROLLBACK surfaces the original error as the cause, with the rollback failure', () => {
        const failure = new Boom('the work failed');
        const rollbackFailure = new RangeError('disk I/O error');
        const run = db.run.bind(db);
        spyOn(db, 'run').mockImplementation((sql: string) => {
            if(sql === 'ROLLBACK') {
                throw rollbackFailure;
            }
            return run(sql);
        });
        let caught: unknown;
        try {
            immediateTransaction(db, () => {
                throw failure;
            });
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(TransactionRollbackFailedError);
        expect((caught as TransactionRollbackFailedError).cause).toBe(failure);
        expect((caught as TransactionRollbackFailedError).context).toEqual({ rollbackError: rollbackFailure });
    });

    test('a transaction opened elsewhere on the connection blocks the helper', () => {
        db.run('BEGIN');
        expect(() => immediateTransaction(db, () => undefined)).toThrow(
            'Invariant violated in immediateTransaction: a transaction is already open on this connection; transactions do not nest'
        );
        db.run('ROLLBACK');
    });

    test('after SQLite rolls the transaction back under the function, a nested call still fails and nothing commits', () => {
        db.run('CREATE TABLE u (x INTEGER UNIQUE)');
        db.run('INSERT INTO u VALUES (1)');
        let nestedError: unknown;
        expect(() => immediateTransaction(db, () => {
            db.run('INSERT INTO t VALUES (1)');
            // OR ROLLBACK ends the whole transaction; the function swallows the error and carries on.
            expect(() => db.run('INSERT OR ROLLBACK INTO u VALUES (1)')).toThrow('UNIQUE constraint failed: u.x');
            expect(db.inTransaction).toBe(false);
            try {
                immediateTransaction(db, () => {
                    db.run('INSERT INTO t VALUES (2)');
                });
            } catch (error) {
                nestedError = error;
            }
        })).toThrow(
            'Invariant violated in immediateTransaction: SQLite ended the transaction while the function ran (a failed statement rolled it back); nothing was committed'
        );
        expect(nestedError).toBeInstanceOf(InvariantViolationError);
        expect((nestedError as InvariantViolationError).context.invariant).toBe('a transaction is already open on this connection; transactions do not nest');
        expect(rows()).toEqual([]);
        expect(db.inTransaction).toBe(false);
    });
});
