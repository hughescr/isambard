import { describe, test, expect } from 'bun:test';
import { readerText } from '@/errors/reader-text';
import { DatabaseOpenRefusedError, TransactionRollbackFailedError, IdentityUnreadableError, StorageError } from '@/errors/storage';

describe('DatabaseOpenRefusedError', () => {
    test.each([
        ['unsafe-permissions', 'Correct the permissions as described in docs/storage-operations.md.'],
        ['empty-database', 'See "When Izzy refuses to start" in docs/storage-operations.md.'],
        ['wal-unavailable', 'See "When Izzy refuses to start" in docs/storage-operations.md.'],
        ['schema-too-new', 'Use a build that supports this schema version; see docs/storage-operations.md.'],
        ['foreign-key-check-failed', 'Follow the restore procedure in docs/storage-operations.md.'],
        ['quick-check-failed', 'See "When Izzy refuses to start" in docs/storage-operations.md.'],
    ] as const)('gives reason-specific guidance for %s', (reason, guidance) => {
        const error = new DatabaseOpenRefusedError('/db/isambard.sqlite', reason, 'detail');
        expect(error.message).toBe(`Refusing to open the database /db/isambard.sqlite (${reason}): detail. ${guidance}`);
        expect(readerText(error)).toBe(error.message);
        expect(error.context).toEqual({ path: '/db/isambard.sqlite', reason, detail: 'detail' });
        expect(Object.hasOwn(error, 'cause')).toBe(false);
    });

    test('gives the initialization instructions instead of restore guidance for a missing file', () => {
        const detail = 'the file does not exist; for a new or reset instance run: bun tools/storage-init.ts';
        const error = new DatabaseOpenRefusedError('/db/isambard.sqlite', 'missing-file', detail);
        expect(error.message).toBe(`Refusing to open the database /db/isambard.sqlite (missing-file): ${detail}.`);
        expect(error.context).toEqual({ path: '/db/isambard.sqlite', reason: 'missing-file', detail });
    });

    test('carries the error that caused the refusal', () => {
        const cause = new RangeError('foreign key mismatch');
        const error = new DatabaseOpenRefusedError('/db/isambard.sqlite', 'foreign-key-check-failed', 'PRAGMA foreign_key_check failed', cause);
        expect(error.cause).toBe(cause);
        const refusal = 'Refusing to open the database /db/isambard.sqlite (foreign-key-check-failed): PRAGMA foreign_key_check failed';
        const guidance = '. Follow the restore procedure in docs/storage-operations.md.';
        expect(error.message).toBe(`${refusal}${guidance}`);
        expect(readerText(error)).toBe(`${refusal}: RangeError: foreign key mismatch${guidance}`);
        expect(error.context).toEqual({ path: '/db/isambard.sqlite', reason: 'foreign-key-check-failed', detail: 'PRAGMA foreign_key_check failed' });
    });

    test('keeps a null cause, since only an undefined cause means there is none', () => {
        const error = new DatabaseOpenRefusedError('/db/isambard.sqlite', 'foreign-key-check-failed', 'PRAGMA foreign_key_check failed', null);
        expect(Object.hasOwn(error, 'cause')).toBe(true);
        expect(error.cause).toBeNull();
        expect(readerText(error)).toContain('PRAGMA foreign_key_check failed: null.');
    });

    test('keeps the damage report of SQLite for the reader only', () => {
        const error = new DatabaseOpenRefusedError('/db/isambard.sqlite', 'quick-check-failed', 'PRAGMA quick_check reported damage', undefined, 'row 3 missing from index x');
        const guidance = '. See "When Izzy refuses to start" in docs/storage-operations.md.';
        expect(error.message).toBe(`Refusing to open the database /db/isambard.sqlite (quick-check-failed): PRAGMA quick_check reported damage${guidance}`);
        expect(readerText(error)).toBe(`Refusing to open the database /db/isambard.sqlite (quick-check-failed): PRAGMA quick_check reported damage: row 3 missing from index x${guidance}`);
        expect(error.context).toEqual({ path: '/db/isambard.sqlite', reason: 'quick-check-failed', detail: 'PRAGMA quick_check reported damage' });
        expect(Object.hasOwn(error, 'cause')).toBe(false);
    });
});

describe('TransactionRollbackFailedError', () => {
    test('keeps the transaction failure as its cause and the rollback failure in its context', () => {
        const failure = new RangeError('UNIQUE constraint failed');
        const rollbackFailure = new TypeError('disk I/O error');
        const error = new TransactionRollbackFailedError(failure, rollbackFailure);
        expect(readerText(error)).toBe(
            'A write transaction failed (RangeError: UNIQUE constraint failed) and rolling it back failed too (TypeError: disk I/O error); '
            + 'the cause is the transaction failure'
        );
        expect(error.cause).toBe(failure);
        expect(error.context.rollbackError).toBe(rollbackFailure);
    });

    test('holds only the type of a rollback failure that is not an error, since the log shows the context', () => {
        const error = new TransactionRollbackFailedError(new RangeError('full'), 'private text');
        expect(error.context).toEqual({ rollbackError: '[non-Error string]' });
        expect(readerText(error)).toContain('rolling it back failed too (private text)');
    });
});

describe('IdentityUnreadableError', () => {
    test('keeps the failed read as its cause', () => {
        const failure = new RangeError('PRIVATE identity text');
        expect(new IdentityUnreadableError(failure).cause).toBe(failure);
    });

    // The message is logged as plain text, so it must hold none of the text of a foreign error.
    test.each<[string, unknown, string]>([
        ['name of an error without a code', new RangeError('PRIVATE identity text'), 'RangeError'],
        ['name of an error of Isambard\'s own, which has no code', new StorageError('own words'), 'StorageError'],
        ['name and text code', Object.assign(new RangeError('PRIVATE identity text'), { code: 'SQLITE_IOERR' }), 'RangeError (SQLITE_IOERR)'],
        ['name and numeric code', Object.assign(new RangeError('PRIVATE identity text'), { code: 0 }), 'RangeError (0)'],
        ['name alone when the code is neither text nor a number', Object.assign(new RangeError('PRIVATE identity text'), { code: ['PRIVATE'] }), 'RangeError'],
        ['type of a thrown value that is not an error', 'PRIVATE identity text', 'string'],
        ['type of a thrown null', null, 'object'],
    ])('gives only the %s, never the text of the failure', (_what, failure, reason) => {
        expect(new IdentityUnreadableError(failure).message).toBe(`Izzy's identity could not be read in two attempts, so no session can open with it: ${reason}`);
    });
});
