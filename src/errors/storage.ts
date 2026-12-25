/**
 * Storage Error Classes
 *
 * Hierarchical error classes for storage operations.
 * All errors extend StorageError which extends IsambardError.
 */

import { IsambardError } from './base';
import { ErrorCode } from './codes';
import { caughtForLog } from './error-log';
import { readerString, withReaderText } from './reader-text';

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

/** Why the SQLite database was refused at open (#155, design §4.2). */
export type DatabaseOpenRefusalReason = 'missing-file' | 'wal-unavailable' | 'quick-check-failed' | 'foreign-key-check-failed' | 'schema-too-new' | 'unsafe-permissions';

const DATABASE_OPEN_GUIDANCE = {
    'missing-file':             '',
    'wal-unavailable':          ' See "When Izzy refuses to start" in docs/storage-operations.md.',
    'quick-check-failed':       ' See "When Izzy refuses to start" in docs/storage-operations.md.',
    'foreign-key-check-failed': ' Follow the restore procedure in docs/storage-operations.md.',
    'schema-too-new':           ' Use a build that supports this schema version; see docs/storage-operations.md.',
    'unsafe-permissions':       ' Correct the permissions as described in docs/storage-operations.md.',
} satisfies Record<DatabaseOpenRefusalReason, string>;

/**
 * Error thrown when the SQLite database fails a startup check: its directory, file or side files
 * are open to other users, WAL cannot be set, `quick_check` or `foreign_key_check` reports a
 * problem or fails to run (the SQLite error is the `cause`), or the file's schema version is newer
 * than the code knows, or the existing-only opener was given a missing file. The store fails
 * closed; the message gives guidance for the particular reason. What SQLite says (the text of the
 * `cause`, or the damage `report` of a check) is only in the text for the reader
 * ({@link withReaderText}), because the log must not hold it.
 */
export class DatabaseOpenRefusedError extends StorageError {
    declare public readonly context: { path: string, reason: DatabaseOpenRefusalReason, detail: string };

    constructor(path: string, reason: DatabaseOpenRefusalReason, detail: string, cause?: unknown, report = cause === undefined ? undefined : readerString(cause)) {
        const messageWith = (details: string): string => `Refusing to open the database ${path} (${reason}): ${details}.${DATABASE_OPEN_GUIDANCE[reason]}`;
        super(messageWith(detail), ErrorCode.DATABASE_OPEN_REFUSED, { path, reason, detail });
        this.name = 'DatabaseOpenRefusedError';
        if(cause !== undefined) {
            this.cause = cause;
        }
        if(report !== undefined) {
            withReaderText(this, messageWith(`${detail}: ${report}`));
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
            'A write transaction failed and rolling it back failed too; the cause is the transaction failure',
            ErrorCode.TRANSACTION_ROLLBACK_FAILED,
            { rollbackError: caughtForLog(rollbackError) }
        );
        this.name = 'TransactionRollbackFailedError';
        this.cause = error;
        withReaderText(this, `A write transaction failed (${String(error)}) and rolling it back failed too (${String(rollbackError)}); the cause is the transaction failure`);
    }
}

/** Names a failure by its name and code only: the text of a foreign error can hold private data. */
function failureNameAndCode(failure: unknown): string {
    if(!(failure instanceof Error)) {
        return typeof failure;
    }
    const { code } = failure as { code?: unknown };
    return typeof code === 'string' || typeof code === 'number' ? `${failure.name} (${code})` : failure.name;
}

/**
 * Error thrown when Izzy's identity cannot be read, after a second attempt. No session may open
 * then: it would not know who it is. The failure of the last read is the `cause`; the message,
 * which is logged, gives only its name and code.
 */
export class IdentityUnreadableError extends StorageError {
    constructor(cause: unknown) {
        super(`Izzy's identity could not be read in two attempts, so no session can open with it: ${failureNameAndCode(cause)}`);
        this.name = 'IdentityUnreadableError';
        this.cause = cause;
    }
}

/**
 * Error thrown when an encrypted column value does not decrypt: the key is not the one that
 * encrypted it, the value is damaged or was moved from another cell, or it is not encrypted. The
 * error names the cell only; it never holds the value, the key or the underlying error.
 */
export class ColumnDecryptionError extends StorageError {
    declare public readonly context: { table: string, column: string, row: readonly string[] };

    constructor({ table, column, row }: { readonly table: string, readonly column: string, readonly row: readonly string[] }) {
        super(
            `The value stored in ${table}.${column} cannot be decrypted with the configured key`,
            ErrorCode.COLUMN_DECRYPTION_FAILED,
            { table, column, row }
        );
        this.name = 'ColumnDecryptionError';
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
