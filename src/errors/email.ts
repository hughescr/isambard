/**
 * Email Error Classes
 *
 * Hierarchical error classes for email integration and WildDuck HTTP API operations.
 * All errors extend EmailError which extends IsambardError.
 */

import { IsambardError } from './base';
import { ErrorCode } from './codes';

// ============================================================================
// Base Email Error
// ============================================================================

/**
 * Base error class for all email integration errors.
 */
export class EmailError extends IsambardError {
    constructor(message: string, code: ErrorCode = ErrorCode.EMAIL_ERROR, context?: Record<string, unknown>) {
        super(message, code, context);
        this.name = 'EmailError';
    }
}

// ============================================================================
// Email Processing Errors
// ============================================================================

/**
 * Error thrown when email classification fails.
 */
export class ClassifierError extends EmailError {
    constructor(message: string, context?: Record<string, unknown>) {
        super(message, ErrorCode.CLASSIFIER_ERROR, context);
        this.name = 'ClassifierError';
    }
}

/**
 * Error thrown when email processing fails.
 */
export class EmailProcessingError extends EmailError {
    constructor(message: string, context?: Record<string, unknown>) {
        super(message, ErrorCode.EMAIL_PROCESSING_ERROR, context);
        this.name = 'EmailProcessingError';
    }
}

/**
 * Thrown before an approved draft is submitted when the draft no longer matches what the admin
 * approved (its Message-ID, Date or approval marker, it was rejected, or an amend replaced it): it is not sent,
 * and the approved send fails for good rather than being retried.
 */
export class ApprovedDraftChangedError extends EmailError {
    constructor(message: string) {
        super(message, ErrorCode.APPROVED_DRAFT_CHANGED);
        this.name = 'ApprovedDraftChangedError';
    }
}

/**
 * Error thrown when the draft-preview setup (the Tailscale CLI, its status and serve config)
 * cannot publish a preview, or refuses to because publishing would be unsafe.
 */
export class EmailPreviewError extends EmailError {
    constructor(message: string, cause?: unknown) {
        super(message, ErrorCode.EMAIL_PREVIEW_ERROR);
        this.name = 'EmailPreviewError';
        if(cause !== undefined) {
            this.cause = cause;
        }
    }
}

// ============================================================================
// WildDuck Errors
// ============================================================================

/**
 * What a WildDuck failure was, so a caller can classify it without reading its text (WildDuck's
 * answer is only in the text for the reader, `readerText`): `http` (WildDuck answered with a non-2xx status, in
 * `status`), `auth` (the login was refused or failed, with the login's own non-2xx status in
 * `status` when it was not a 401), `invalid_request` (refused before any request: an unknown
 * mailbox or an attachment id WildDuck could not have issued), `bad_response` (a 2xx answer this
 * client cannot use) or `timeout` (no answer in time).
 */
export type WildDuckErrorKind = 'http' | 'auth' | 'invalid_request' | 'bad_response' | 'timeout';

/**
 * A WildDuckError's context: its kind and HTTP status when known, when WildDuck takes requests
 * again (`retryAtMs`, epoch milliseconds) if its answer said so. The log prints it.
 */
export interface WildDuckErrorContext {
    [key: string]: unknown
    status?:       number
    kind?:         WildDuckErrorKind
    retryAtMs?:    number
}

/**
 * Base error class for WildDuck HTTP API errors.
 */
export class WildDuckError extends EmailError {
    declare public readonly context?: WildDuckErrorContext;

    constructor(message: string, code: ErrorCode = ErrorCode.WILDDUCK_ERROR, context?: WildDuckErrorContext) {
        super(message, code, context);
        this.name = 'WildDuckError';
    }
}

/**
 * Error thrown when WildDuck authentication fails.
 */
export class WildDuckAuthError extends WildDuckError {
    constructor(message: string, context?: WildDuckErrorContext) {
        super(message, ErrorCode.WILDDUCK_AUTH_ERROR, context);
        this.name = 'WildDuckAuthError';
    }
}
