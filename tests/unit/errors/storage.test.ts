import { describe, test, expect, spyOn } from 'bun:test';
import * as errorsBarrel from '@/errors';
import { IsambardError } from '@/errors/base';
import { ErrorCode } from '@/errors/codes';
import { readerText } from '@/errors/reader-text';
import {
    StorageError,
    ItemNotFoundError,
    ValidationError,
    ContactNotFoundError,
    ContactLastIdentifierError,
    ContactNoIdentifiersError,
    DatabaseOpenRefusedError,
    TransactionRollbackFailedError,
    ColumnDecryptionError,
    IdentityUnreadableError
} from '@/errors/storage';
import * as storageErrors from '@/errors/storage';

describe('storage error module surface', () => {
    test('exports exactly the live storage error classes (the DynamoDB-era classes are retired)', () => {
        expect(Object.keys(storageErrors).toSorted((a, b) => a.localeCompare(b))).toEqual([
            'ColumnDecryptionError',
            'ContactLastIdentifierError',
            'ContactNoIdentifiersError',
            'ContactNotFoundError',
            'DatabaseOpenRefusedError',
            'IdentityUnreadableError',
            'ItemNotFoundError',
            'StorageError',
            'TransactionRollbackFailedError',
            'ValidationError',
        ]);
    });
});

describe('DatabaseOpenRefusedError', () => {
    test.each([
        ['unsafe-permissions', 'Correct the permissions as described in docs/storage-operations.md.'],
        ['wal-unavailable', 'See "When Izzy refuses to start" in docs/storage-operations.md.'],
        ['schema-too-new', 'Use a build that supports this schema version; see docs/storage-operations.md.'],
        ['foreign-key-check-failed', 'Follow the restore procedure in docs/storage-operations.md.'],
    ] as const)('gives reason-specific guidance for %s', (reason, guidance) => {
        const error = new DatabaseOpenRefusedError('/db/isambard.sqlite', reason, 'detail');
        expect(error.message).toBe(`Refusing to open the database /db/isambard.sqlite (${reason}): detail. ${guidance}`);
    });

    test('names the file, the reason and the integrity-check guidance, and carries its own code', () => {
        const error = new DatabaseOpenRefusedError('/db/isambard.sqlite', 'quick-check-failed', 'row 3 missing from index x');
        expect(error).toBeInstanceOf(StorageError);
        expect(error.name).toBe('DatabaseOpenRefusedError');
        expect(error.code).toBe(ErrorCode.DATABASE_OPEN_REFUSED);
        expect(error.message).toBe(
            'Refusing to open the database /db/isambard.sqlite (quick-check-failed): row 3 missing from index x. '
            + 'See "When Izzy refuses to start" in docs/storage-operations.md.'
        );
        expect(error.context).toEqual({ path: '/db/isambard.sqlite', reason: 'quick-check-failed', detail: 'row 3 missing from index x' });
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

    test('is exported from the errors barrel', () => {
        expect(errorsBarrel.DatabaseOpenRefusedError).toBe(DatabaseOpenRefusedError);
        expect(errorsBarrel.TransactionRollbackFailedError).toBe(TransactionRollbackFailedError);
    });
});

describe('TransactionRollbackFailedError', () => {
    test('keeps the transaction failure as its cause and the rollback failure in its context', () => {
        const failure = new RangeError('UNIQUE constraint failed');
        const rollbackFailure = new TypeError('disk I/O error');
        const error = new TransactionRollbackFailedError(failure, rollbackFailure);
        expect(error).toBeInstanceOf(StorageError);
        expect(error.name).toBe('TransactionRollbackFailedError');
        expect(error.code).toBe(ErrorCode.TRANSACTION_ROLLBACK_FAILED);
        expect(error.message).toBe('A write transaction failed and rolling it back failed too; the cause is the transaction failure');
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
    test('says what follows, and keeps the failed read as its cause', () => {
        const failure = new RangeError('PRIVATE identity text');
        const error = new IdentityUnreadableError(failure);
        expect(error).toBeInstanceOf(StorageError);
        expect(error.name).toBe('IdentityUnreadableError');
        expect(error.code).toBe(ErrorCode.STORAGE_ERROR);
        expect(error.cause).toBe(failure);
        expect(errorsBarrel.IdentityUnreadableError).toBe(IdentityUnreadableError);
    });

    // The message is logged as plain text, so it must hold none of the text of a foreign error.
    test.each<[string, unknown, string]>([
        ['name of an error without a code', new RangeError('PRIVATE identity text'), 'RangeError'],
        ['name and text code', Object.assign(new RangeError('PRIVATE identity text'), { code: 'SQLITE_IOERR' }), 'RangeError (SQLITE_IOERR)'],
        ['name and numeric code', Object.assign(new RangeError('PRIVATE identity text'), { code: 0 }), 'RangeError (0)'],
        ['name alone when the code is neither text nor a number', Object.assign(new RangeError('PRIVATE identity text'), { code: ['PRIVATE'] }), 'RangeError'],
        ['type of a thrown value that is not an error', 'PRIVATE identity text', 'string'],
        ['type of a thrown null', null, 'object'],
    ])('gives only the %s, never the text of the failure', (_what, failure, reason) => {
        expect(new IdentityUnreadableError(failure).message).toBe(`Izzy's identity could not be read in two attempts, so no session can open with it: ${reason}`);
    });
});

describe('ColumnDecryptionError', () => {
    test('names the cell and carries its own code', () => {
        const error = new ColumnDecryptionError({ table: 'accounts', column: 'token', row: ['alice', '1'] });
        expect(error).toBeInstanceOf(StorageError);
        expect(error.name).toBe('ColumnDecryptionError');
        expect(error.code).toBe(ErrorCode.COLUMN_DECRYPTION_FAILED);
        expect(error.message).toBe('The value stored in accounts.token cannot be decrypted with the configured key');
        expect(error.context).toEqual({ table: 'accounts', column: 'token', row: ['alice', '1'] });
        expect(errorsBarrel.ColumnDecryptionError).toBe(ColumnDecryptionError);
    });
});

describe('StorageError', () => {
    test('should extend IsambardError and Error', () => {
        const error = new StorageError('test error');
        expect(error).toBeInstanceOf(IsambardError);
        expect(error).toBeInstanceOf(Error);
    });

    test('should have correct name', () => {
        const error = new StorageError('test error');
        expect(error.name).toBe('StorageError');
    });

    test('should have correct message', () => {
        const error = new StorageError('something went wrong');
        expect(error.message).toBe('something went wrong');
    });

    test('should have default code', () => {
        const error = new StorageError('test');
        expect(error.code).toBe(ErrorCode.STORAGE_ERROR);
    });

    test('should preserve stack trace', () => {
        const error = new StorageError('test');
        expect(error.stack?.split('\n')[0]).toBe('StorageError: test');
    });
});

describe('ItemNotFoundError', () => {
    test('should have correct inheritance chain', () => {
        const error = new ItemNotFoundError('item-123');
        expect(error).toBeInstanceOf(StorageError);
        expect(error).toBeInstanceOf(IsambardError);
        expect(error).toBeInstanceOf(Error);
    });

    test('should have correct name', () => {
        const error = new ItemNotFoundError('item-123');
        expect(error.name).toBe('ItemNotFoundError');
    });

    test('should include item ID in message', () => {
        const error = new ItemNotFoundError('item-123');
        expect(error.message).toContain('item-123');
    });

    test('should store itemId in context', () => {
        const error = new ItemNotFoundError('item-456');
        expect(error.context.itemId).toBe('item-456');
    });

    test('should have correct code', () => {
        const error = new ItemNotFoundError('item-123');
        expect(error.code).toBe(ErrorCode.ITEM_NOT_FOUND);
    });
});

describe('ValidationError', () => {
    test('should have correct inheritance chain', () => {
        const error = new ValidationError([{ path: 'content', message: 'required' }]);
        expect(error).toBeInstanceOf(StorageError);
        expect(error).toBeInstanceOf(IsambardError);
        expect(error).toBeInstanceOf(Error);
    });

    test('should have correct name', () => {
        const error = new ValidationError([]);
        expect(error.name).toBe('ValidationError');
    });

    test('should store issues in context', () => {
        const issues = [{ path: 'content', message: 'required' }];
        const error = new ValidationError(issues);
        expect(error.context.issues).toEqual(issues);
    });

    test('should include issues in message', () => {
        const error = new ValidationError([{ path: 'id', message: 'invalid' }]);
        expect(error.message).toContain('id');
    });

    test('should have correct code', () => {
        const error = new ValidationError([]);
        expect(error.code).toBe(ErrorCode.VALIDATION_ERROR);
    });
});

describe('ContactNotFoundError', () => {
    test('should have correct inheritance chain', () => {
        const error = new ContactNotFoundError('alice-smith');
        expect(error).toBeInstanceOf(StorageError);
        expect(error).toBeInstanceOf(IsambardError);
        expect(error).toBeInstanceOf(Error);
    });

    test('should have correct name', () => {
        const error = new ContactNotFoundError('alice-smith');
        expect(error.name).toBe('ContactNotFoundError');
    });

    test('should include personId in message', () => {
        const error = new ContactNotFoundError('alice-smith');
        expect(error.message).toContain('alice-smith');
    });

    test('should store personId in context', () => {
        const error = new ContactNotFoundError('alice-smith');
        expect(error.context.personId).toBe('alice-smith');
    });

    test('should have correct code', () => {
        const error = new ContactNotFoundError('alice-smith');
        expect(error.code).toBe(ErrorCode.CONTACT_NOT_FOUND);
    });
});

describe('ContactLastIdentifierError', () => {
    test('should have correct inheritance chain', () => {
        const error = new ContactLastIdentifierError('alice-smith');
        expect(error).toBeInstanceOf(StorageError);
        expect(error).toBeInstanceOf(IsambardError);
        expect(error).toBeInstanceOf(Error);
    });

    test('should have correct name', () => {
        const error = new ContactLastIdentifierError('alice-smith');
        expect(error.name).toBe('ContactLastIdentifierError');
    });

    test('should include personId in message', () => {
        const error = new ContactLastIdentifierError('alice-smith');
        expect(error.message).toContain('alice-smith');
    });

    test('should store personId in context', () => {
        const error = new ContactLastIdentifierError('alice-smith');
        expect(error.context.personId).toBe('alice-smith');
    });

    test('should have correct code', () => {
        const error = new ContactLastIdentifierError('alice-smith');
        expect(error.code).toBe(ErrorCode.CONTACT_LAST_IDENTIFIER);
    });
});

describe('ContactNoIdentifiersError', () => {
    test('should have correct inheritance chain', () => {
        const error = new ContactNoIdentifiersError('alice-smith');
        expect(error).toBeInstanceOf(StorageError);
        expect(error).toBeInstanceOf(IsambardError);
        expect(error).toBeInstanceOf(Error);
    });

    test('should have correct name', () => {
        const error = new ContactNoIdentifiersError('alice-smith');
        expect(error.name).toBe('ContactNoIdentifiersError');
    });

    test('should include personId in message', () => {
        const error = new ContactNoIdentifiersError('alice-smith');
        expect(error.message).toContain('alice-smith');
    });

    test('should store personId in context', () => {
        const error = new ContactNoIdentifiersError('alice-smith');
        expect(error.context.personId).toBe('alice-smith');
    });

    test('should have correct code', () => {
        const error = new ContactNoIdentifiersError('alice-smith');
        expect(error.code).toBe(ErrorCode.CONTACT_NO_IDENTIFIERS);
    });
});

describe('Error.captureStackTrace handling', () => {
    test('should use captureStackTrace when available', () => {
        const spy = spyOn(Error, 'captureStackTrace');
        const error = new StorageError('test');
        expect(spy).toHaveBeenCalledWith(error, StorageError);
        spy.mockRestore();
    });

    test('should handle missing captureStackTrace gracefully', () => {
        const descriptor = Object.getOwnPropertyDescriptor(Error, 'captureStackTrace');
        Object.defineProperty(Error, 'captureStackTrace', {
            value:        undefined,
            writable:     true,
            configurable: true,
        });

        try {
            const error = new StorageError('test without capture');
            expect(error.message).toBe('test without capture');
            expect(error.name).toBe('StorageError');
        } finally {
            if(descriptor) {
                Object.defineProperty(Error, 'captureStackTrace', descriptor);
            }
        }
    });
});
