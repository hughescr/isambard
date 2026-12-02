import { describe, test, expect, spyOn } from 'bun:test';
import * as errorsBarrel from '@/errors';
import { IsambardError } from '@/errors/base';
import { ErrorCode } from '@/errors/codes';
import {
    StorageError,
    ItemNotFoundError,
    ValidationError,
    DynamoTimeoutError,
    ContactNotFoundError,
    ContactLastIdentifierError,
    ContactNoIdentifiersError,
    BatchWriteExhaustedError,
    ConsumedCapacityMissingError,
    MemoryAccessRepairConflictError,
    DatabaseOpenRefusedError,
    SchemaCopyExistsError,
    TransactionRollbackFailedError
} from '@/errors/storage';

describe('DatabaseOpenRefusedError', () => {
    test('names the file, the reason and the restore procedure, and carries its own code', () => {
        const error = new DatabaseOpenRefusedError('/db/isambard.sqlite', 'quick-check-failed', 'row 3 missing from index x');
        expect(error).toBeInstanceOf(DatabaseOpenRefusedError);
        expect(error).toBeInstanceOf(StorageError);
        expect(error.name).toBe('DatabaseOpenRefusedError');
        expect(error.code).toBe(ErrorCode.DATABASE_OPEN_REFUSED);
        expect(error.message).toBe(
            'Refusing to open the database /db/isambard.sqlite (quick-check-failed): row 3 missing from index x. '
            + 'Follow the restore procedure in docs/storage-operations.md.'
        );
        expect(error.context).toEqual({ path: '/db/isambard.sqlite', reason: 'quick-check-failed', detail: 'row 3 missing from index x' });
        expect(Object.hasOwn(error, 'cause')).toBe(false);
    });

    test('carries the error that caused the refusal', () => {
        const cause = new RangeError('foreign key mismatch');
        const error = new DatabaseOpenRefusedError('/db/isambard.sqlite', 'foreign-key-check-failed', 'PRAGMA foreign_key_check failed', cause);
        expect(error.cause).toBe(cause);
    });

    test('is exported from the errors barrel', () => {
        expect(errorsBarrel.DatabaseOpenRefusedError).toBe(DatabaseOpenRefusedError);
        expect(errorsBarrel.SchemaCopyExistsError).toBe(SchemaCopyExistsError);
        expect(errorsBarrel.TransactionRollbackFailedError).toBe(TransactionRollbackFailedError);
    });
});

describe('TransactionRollbackFailedError', () => {
    test('keeps the transaction failure as its cause and the rollback failure in its context', () => {
        const failure = new RangeError('UNIQUE constraint failed');
        const rollbackFailure = new TypeError('disk I/O error');
        const error = new TransactionRollbackFailedError(failure, rollbackFailure);
        expect(error).toBeInstanceOf(TransactionRollbackFailedError);
        expect(error).toBeInstanceOf(StorageError);
        expect(error.name).toBe('TransactionRollbackFailedError');
        expect(error.code).toBe(ErrorCode.TRANSACTION_ROLLBACK_FAILED);
        expect(error.message).toBe(
            'A write transaction failed (RangeError: UNIQUE constraint failed) and rolling it back failed too (TypeError: disk I/O error); '
            + 'the cause is the transaction failure'
        );
        expect(error.cause).toBe(failure);
        expect(error.context).toEqual({ rollbackError: rollbackFailure });
    });
});

describe('SchemaCopyExistsError', () => {
    test('names the database, the existing copy and the operations document, and carries its own code', () => {
        const error = new SchemaCopyExistsError('/db/isambard.sqlite', '/db/isambard.pre-v2.sqlite');
        expect(error).toBeInstanceOf(SchemaCopyExistsError);
        expect(error).toBeInstanceOf(StorageError);
        expect(error.name).toBe('SchemaCopyExistsError');
        expect(error.code).toBe(ErrorCode.SCHEMA_COPY_EXISTS);
        expect(error.message).toBe(
            'Refusing to change the schema of /db/isambard.sqlite: the pre-change copy /db/isambard.pre-v2.sqlite already exists. '
            + 'Move it aside and start again; see docs/storage-operations.md.'
        );
        expect(error.context).toEqual({ path: '/db/isambard.sqlite', copyPath: '/db/isambard.pre-v2.sqlite' });
    });
});

describe('ConsumedCapacityMissingError', () => {
    test('names the request and carries its own code', () => {
        const error = new ConsumedCapacityMissingError('GSI1 query for events');
        expect(error).toBeInstanceOf(ConsumedCapacityMissingError);
        expect(error).toBeInstanceOf(StorageError);
        expect(error.name).toBe('ConsumedCapacityMissingError');
        expect(error.code).toBe(ErrorCode.CONSUMED_CAPACITY_MISSING);
        expect(error.message).toBe('GSI1 query for events reported no ConsumedCapacity; refusing to continue without RCU pacing');
        expect(error.context).toEqual({ label: 'GSI1 query for events' });
    });
});

describe('MemoryAccessRepairConflictError', () => {
    test('names the memory path and carries its own code', () => {
        const error = new MemoryAccessRepairConflictError('/state/a.md');
        expect(error).toBeInstanceOf(MemoryAccessRepairConflictError);
        expect(error).toBeInstanceOf(StorageError);
        expect(error.name).toBe('MemoryAccessRepairConflictError');
        expect(error.code).toBe(ErrorCode.MEMORY_ACCESS_REPAIR_CONFLICT);
        expect(error.message).toBe('Memory access repair conflicts exceeded for /state/a.md');
        expect(error.context).toEqual({ path: '/state/a.md' });
    });
});

describe('StorageError', () => {
    test('should be an instance of StorageError, IsambardError, and Error', () => {
        const error = new StorageError('test error');
        expect(error).toBeInstanceOf(StorageError);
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
        expect(error.stack).toBeDefined();
    });
});

describe('ItemNotFoundError', () => {
    test('should have correct inheritance chain', () => {
        const error = new ItemNotFoundError('item-123');
        expect(error).toBeInstanceOf(ItemNotFoundError);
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
        expect(error).toBeInstanceOf(ValidationError);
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

describe('DynamoTimeoutError', () => {
    test('should have correct inheritance chain', () => {
        const error = new DynamoTimeoutError('GetItem', 5000);
        expect(error).toBeInstanceOf(DynamoTimeoutError);
        expect(error).toBeInstanceOf(StorageError);
        expect(error).toBeInstanceOf(IsambardError);
        expect(error).toBeInstanceOf(Error);
    });

    test('should have correct name', () => {
        const error = new DynamoTimeoutError('GetItem', 5000);
        expect(error.name).toBe('DynamoTimeoutError');
    });

    test('should have correct message', () => {
        const error = new DynamoTimeoutError('GetItem', 5000);
        expect(error.message).toBe("DynamoDB operation 'GetItem' timed out after 5000ms");
    });

    test('should store operation and timeoutMs in context', () => {
        const error = new DynamoTimeoutError('PutItem', 3000);
        expect(error.context.operation).toBe('PutItem');
        expect(error.context.timeoutMs).toBe(3000);
    });

    test('should have correct code', () => {
        const error = new DynamoTimeoutError('GetItem', 5000);
        expect(error.code).toBe(ErrorCode.DYNAMO_TIMEOUT);
    });
});

describe('ContactNotFoundError', () => {
    test('should have correct inheritance chain', () => {
        const error = new ContactNotFoundError('alice-smith');
        expect(error).toBeInstanceOf(ContactNotFoundError);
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
        expect(error).toBeInstanceOf(ContactLastIdentifierError);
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
        expect(error).toBeInstanceOf(ContactNoIdentifiersError);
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

describe('BatchWriteExhaustedError', () => {
    test('should have correct inheritance chain', () => {
        const error = new BatchWriteExhaustedError('batchWriteItem', 3, 5);
        expect(error).toBeInstanceOf(BatchWriteExhaustedError);
        expect(error).toBeInstanceOf(StorageError);
        expect(error).toBeInstanceOf(IsambardError);
        expect(error).toBeInstanceOf(Error);
    });

    test('should have correct name', () => {
        const error = new BatchWriteExhaustedError('batchWriteItem', 3, 5);
        expect(error.name).toBe('BatchWriteExhaustedError');
    });

    test('should have correct code', () => {
        const error = new BatchWriteExhaustedError('batchWriteItem', 3, 5);
        expect(error.code).toBe(ErrorCode.BATCH_WRITE_EXHAUSTED);
    });

    test.each([
        { field: 'operation', expected: 'myOperation' },
        { field: 'remainingCount', expected: '7' },
        { field: 'maxRetries', expected: '10' }
    ])('should include $field in message', ({ expected }) => {
        const error = new BatchWriteExhaustedError('myOperation', 7, 10);
        expect(error.message).toContain(expected);
    });

    test('should have correct message format', () => {
        const error = new BatchWriteExhaustedError('putTagIndex', 4, 8);
        expect(error.message).toBe('putTagIndex: 4 items remain unprocessed after 8 attempts');
    });

    test('should store operation in context', () => {
        const error = new BatchWriteExhaustedError('deleteTagIndex', 2, 5);
        expect(error.context.operation).toBe('deleteTagIndex');
    });

    test('should store remainingCount in context', () => {
        const error = new BatchWriteExhaustedError('putTagIndex', 11, 5);
        expect(error.context.remainingCount).toBe(11);
    });

    test('should store maxRetries in context', () => {
        const error = new BatchWriteExhaustedError('putTagIndex', 2, 13);
        expect(error.context.maxRetries).toBe(13);
    });

    test('should store all context fields with distinct values', () => {
        const error = new BatchWriteExhaustedError('distinctOperation', 17, 23);
        expect(error.context.operation).toBe('distinctOperation');
        expect(error.context.remainingCount).toBe(17);
        expect(error.context.maxRetries).toBe(23);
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
