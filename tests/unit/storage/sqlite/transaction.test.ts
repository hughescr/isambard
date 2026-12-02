import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { InvariantViolationError } from '@/errors';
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
});
