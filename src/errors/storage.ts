/**
 * Storage Error Classes
 *
 * Hierarchical error classes for storage operations.
 * All errors extend StorageError which extends IsambardError.
 */

import { IsambardError } from './base';
import { ErrorCode } from './codes';

// ============================================================================
// Base Storage Errors
// ============================================================================

/**
 * Base error class for all storage-related errors.
 */
export class StorageError extends IsambardError {
    constructor(
        message: string,
        code: ErrorCode = ErrorCode.STORAGE_ERROR,
        context?: Record<string, unknown>
    ) {
        super(message, code, context);
        this.name = 'StorageError';
    }
}

/**
 * Error thrown when an item is not found in storage.
 */
export class ItemNotFoundError extends StorageError {
    declare public readonly context: { itemId: string };

    constructor(itemId: string) {
        super(`Item not found: ${itemId}`, ErrorCode.ITEM_NOT_FOUND, { itemId });
        this.name = 'ItemNotFoundError';
    }
}

/**
 * Error thrown when validation fails.
 */
export class ValidationError extends StorageError {
    declare public readonly context: { issues: unknown[] };

    constructor(issues: unknown[]) {
        super(`Validation failed: ${JSON.stringify(issues)}`, ErrorCode.VALIDATION_ERROR, { issues });
        this.name = 'ValidationError';
    }
}

/**
 * Error thrown when a DynamoDB operation exceeds its timeout.
 * The AWS SDK may still be retrying internally when this is thrown.
 */
export class DynamoTimeoutError extends StorageError {
    declare public readonly context: { operation: string, timeoutMs: number };

    constructor(operation: string, timeoutMs: number) {
        super(
            `DynamoDB operation '${operation}' timed out after ${timeoutMs}ms`,
            ErrorCode.DYNAMO_TIMEOUT,
            { operation, timeoutMs }
        );
        this.name = 'DynamoTimeoutError';
    }
}

/**
 * Error thrown when DynamoDB omits ConsumedCapacity from a paced read. Pacing cannot continue
 * without the figure, so the caller fails closed instead of issuing an unpaced follow-up.
 */
export class ConsumedCapacityMissingError extends StorageError {
    declare public readonly context: { label: string };

    constructor(label: string) {
        super(
            `${label} reported no ConsumedCapacity; refusing to continue without RCU pacing`,
            ErrorCode.CONSUMED_CAPACITY_MISSING,
            { label }
        );
        this.name = 'ConsumedCapacityMissingError';
    }
}

/**
 * Error thrown when recording a memory access keeps losing conditional-write races
 * on the access-count repair, so the bounded retries are spent.
 */
export class MemoryAccessRepairConflictError extends StorageError {
    declare public readonly context: { path: string };

    constructor(path: string) {
        super(`Memory access repair conflicts exceeded for ${path}`, ErrorCode.MEMORY_ACCESS_REPAIR_CONFLICT, { path });
        this.name = 'MemoryAccessRepairConflictError';
    }
}

/** Why the SQLite database was refused at open (#155, design §4.2). */
export type DatabaseOpenRefusalReason = 'wal-unavailable' | 'quick-check-failed' | 'foreign-key-check-failed' | 'schema-too-new' | 'unsafe-permissions';

/**
 * Error thrown when the SQLite database fails a startup check: its directory, file or side files
 * are open to other users, WAL cannot be set, `quick_check` or `foreign_key_check` reports a
 * problem or fails to run (the SQLite error is the `cause`), or the file's schema version is newer
 * than the code knows. The store fails closed; the message names the restore procedure.
 */
export class DatabaseOpenRefusedError extends StorageError {
    declare public readonly context: { path: string, reason: DatabaseOpenRefusalReason, detail: string };

    constructor(path: string, reason: DatabaseOpenRefusalReason, detail: string, cause?: unknown) {
        super(
            `Refusing to open the database ${path} (${reason}): ${detail}. Follow the restore procedure in docs/storage-operations.md.`,
            ErrorCode.DATABASE_OPEN_REFUSED,
            { path, reason, detail }
        );
        this.name = 'DatabaseOpenRefusedError';
        if(cause !== undefined) {
            this.cause = cause;
        }
    }
}

/**
 * Error thrown when a write transaction failed and the `ROLLBACK` after it failed too. The
 * transaction's own failure is the `cause` (the primary error); the rollback failure is in the context.
 */
export class TransactionRollbackFailedError extends StorageError {
    declare public readonly context: { rollbackError: unknown };

    constructor(error: unknown, rollbackError: unknown) {
        super(
            `A write transaction failed (${String(error)}) and rolling it back failed too (${String(rollbackError)}); the cause is the transaction failure`,
            ErrorCode.TRANSACTION_ROLLBACK_FAILED,
            { rollbackError }
        );
        this.name = 'TransactionRollbackFailedError';
        this.cause = error;
    }
}

/**
 * Error thrown when a schema change would write its pre-change copy (`VACUUM INTO`) to a path
 * that already exists. The copy is never overwritten, so the change does not start.
 */
export class SchemaCopyExistsError extends StorageError {
    declare public readonly context: { path: string, copyPath: string };

    constructor(path: string, copyPath: string) {
        super(
            `Refusing to change the schema of ${path}: the pre-change copy ${copyPath} already exists. Move it aside and start again; see docs/storage-operations.md.`,
            ErrorCode.SCHEMA_COPY_EXISTS,
            { path, copyPath }
        );
        this.name = 'SchemaCopyExistsError';
    }
}

// ============================================================================
// Contact Errors
// ============================================================================

/**
 * Base error class for all contact-related errors.
 */
// REMOVED: ContactError intermediate base class — ContactNotFoundError and ContactLastIdentifierError now extend StorageError directly

/**
 * Error thrown when a contact is not found.
 */
export class ContactNotFoundError extends StorageError {
    declare public readonly context: { personId: string };

    constructor(personId: string) {
        super(`Contact not found: ${personId}`, ErrorCode.CONTACT_NOT_FOUND, { personId });
        this.name = 'ContactNotFoundError';
    }
}

/**
 * Error thrown when trying to remove the last identifier from a contact.
 */
export class ContactLastIdentifierError extends StorageError {
    declare public readonly context: { personId: string };

    constructor(personId: string) {
        super(
            `Cannot remove last identifier from contact: ${personId}`,
            ErrorCode.CONTACT_LAST_IDENTIFIER,
            { personId }
        );
        this.name = 'ContactLastIdentifierError';
    }
}

/**
 * Error thrown when attempting to put a contact with no identifiers.
 * A contact must have at least one identifier to be reachable via resolveIdentifier.
 */
export class ContactNoIdentifiersError extends StorageError {
    declare public readonly context: { personId: string };

    constructor(personId: string) {
        super(
            `Contact "${personId}" must have at least one identifier`,
            ErrorCode.CONTACT_NO_IDENTIFIERS,
            { personId }
        );
        this.name = 'ContactNoIdentifiersError';
    }
}

/**
 * Error thrown when a DynamoDB BatchWrite operation exhausts all retries with
 * items still unprocessed. Indicates persistent DynamoDB pressure or capacity issues.
 */
export class BatchWriteExhaustedError extends StorageError {
    declare public readonly context: { remainingCount: number, maxRetries: number, operation: string };

    constructor(operation: string, remainingCount: number, maxRetries: number) {
        super(
            `${operation}: ${remainingCount} items remain unprocessed after ${maxRetries} attempts`,
            ErrorCode.BATCH_WRITE_EXHAUSTED,
            { remainingCount, maxRetries, operation }
        );
        this.name = 'BatchWriteExhaustedError';
    }
}
