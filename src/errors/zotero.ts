/**
 * Zotero Error Classes
 *
 * Hierarchical error classes for the Zotero Web API v3 integration (#157), plus the Crossref and
 * arXiv metadata lookups it uses. All errors extend ZoteroError which extends IsambardError.
 *
 * Messages are written for Izzy to act on. No message or context ever carries the API key or a
 * request header, nor the text of a server's answer: that goes into the text for the reader
 * (`withReaderText`), which Izzy sees and the log does not.
 */

import { IsambardError } from './base';

// ============================================================================
// Base Zotero Error
// ============================================================================

/**
 * Base error class for all Zotero integration errors: a 400/428/other 4xx response, or a
 * response whose shape the client does not recognise.
 */
export class ZoteroError extends IsambardError {}

// ============================================================================
// Zotero Subclass Errors
// ============================================================================

/** 401/403: the key is invalid or lacks access to the group. */
export class ZoteroAuthError extends ZoteroError {}

/** 404: the item, collection or file does not exist. */
export class ZoteroNotFoundError extends ZoteroError {}

/** 412: a version precondition failed. */
export class ZoteroVersionConflictError extends ZoteroError {}

/** 429/503, or a shared Backoff/Retry-After deadline further away than the wait budget. */
export class ZoteroRateLimitError extends ZoteroError {
    declare public readonly context: { retryAfterMs: number, overBudget: boolean };

    // eslint-disable-next-line no-useless-constructor -- It makes the context mandatory and gives it a type; the parent class does neither.
    constructor(message: string, context: { retryAfterMs: number, overBudget: boolean }) {
        super(message, context);
    }

    /** True when the wait exceeds the client's budget, so the call fails fast instead of waiting. */
    get overBudget(): boolean {
        return this.context.overBudget;
    }
}

/** 5xx (other than 503), 409 "library locked", a timeout or a network failure. */
export class ZoteroServerError extends ZoteroError {
    declare public readonly context: { status?: number, timeout?: boolean, idempotent: boolean, path?: string };

    // eslint-disable-next-line no-useless-constructor -- It makes the context mandatory and gives it a type; the parent class does neither.
    constructor(message: string, context: { status?: number, timeout?: boolean, idempotent: boolean, path?: string }) {
        super(message, context);
    }
}

/** 413: Zotero storage is full, or the file exceeds the plan limit. */
export class ZoteroQuotaError extends ZoteroError {}

/** Why a file upload or download failed. */
export type ZoteroFileErrorReason = 'no_file' | 'too_large' | 'not_pdf' | 'md5_mismatch' | 'already_has_file' | 'upload_failed' | 'download_failed' | 'bad_content_type';

/** A file upload or download failed. */
export class ZoteroFileError extends ZoteroError {
    declare public readonly context: { reason: ZoteroFileErrorReason, limit?: number, status?: number, key?: string };

    // eslint-disable-next-line no-useless-constructor -- It makes the context mandatory and gives it a type; the parent class does neither.
    constructor(message: string, context: { reason: ZoteroFileErrorReason, limit?: number, status?: number, key?: string }) {
        super(message, context);
    }
}

/** A URL fetch was blocked by the host policy, resolved to a blocked address, or failed. */
export class ZoteroUrlFetchError extends ZoteroError {
    /** `context` has the host only, because the log shows it and the rest of the URL can be private. */
    // eslint-disable-next-line no-useless-constructor -- It makes the context mandatory and gives it a type; the parent class does neither.
    constructor(message: string, context: { host: string | undefined, reason?: string, status?: number }) {
        super(message, context);
    }
}

/** A Crossref or arXiv lookup failed, or the service rejected the request. */
export class ZoteroMetadataError extends ZoteroError {
    // eslint-disable-next-line no-useless-constructor -- It makes the context mandatory and gives it a type; the parent class does neither.
    constructor(message: string, context: { source: 'crossref' | 'arxiv', status?: number, reason?: string }) {
        super(message, context);
    }
}
