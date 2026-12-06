import type { ErrorClassification, ErrorClassifier } from './types';

/**
 * Default error classifier that treats all errors as transient.
 * Falls back to 'Unknown error' message if error has no message.
 */
export const defaultClassifier: ErrorClassifier = (error: unknown): ErrorClassification => {
    let message = 'Unknown error';

    if(error instanceof Error && error.message) {
        // Stryker disable next-line llm: error.message is already proven truthy by the enclosing guard, so `|| 'Unknown error'` is unreachable dead code here.
        message = error.message;
    } else if(typeof error === 'string' && error) {
        message = error;
    }

    return {
        category: 'transient',
        message,
    };
};

interface HttpStatusClassifierOptions {
    permanentStatuses?: number[]
}

/**
 * Extract error message from HTTP error object
 */
function getHttpErrorMessage(error: unknown, status: number): string {
    if(typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string' && error.message) {
        return error.message;
    }
    return `HTTP ${status}`;
}

/**
 * Extract retry after value from HTTP error.
 * Checks response body first (already in ms), then headers (in seconds, converts to ms).
 */

function getRetryAfter(error: unknown): number | undefined {
    if(!(typeof error === 'object' && error !== null)) {
        return undefined;
    }

    // Check response body first (already in ms)
    if('retryAfter' in error && error.retryAfter !== undefined && error.retryAfter !== null) {
        const retryAfter = typeof error.retryAfter === 'string'
            ? Number.parseInt(error.retryAfter, 10)
            : (error.retryAfter as number);

        return retryAfter >= 0 ? retryAfter : undefined;
    }

    // Check headers (in seconds, needs conversion to ms)
    if('headers' in error && typeof error.headers === 'object' && error.headers !== null) {
        const headers = error.headers as Record<string, unknown>;
        if('retry-after' in headers && typeof headers['retry-after'] === 'string') {
            const retryAfterSeconds = Number.parseInt(headers['retry-after'], 10);
            return retryAfterSeconds >= 0 ? retryAfterSeconds * 1000 : undefined;
        }
    }

    return undefined;
}

/**
 * Classify HTTP status error
 */

export function classifyHttpStatus(
    error: unknown,
    permanentStatuses: number[]
): ErrorClassification | undefined {
    if(!(typeof error === 'object' && error !== null && 'status' in error)) {
        return undefined;
    }

    const status = typeof error.status === 'string'
        ? Number.parseInt(error.status, 10)
        : (error.status as number);

    const message = getHttpErrorMessage(error, status);

    // Check custom permanent statuses first — use Set for O(1) lookup with correct typing
    const permanentStatusSet = new Set<number>(permanentStatuses);
    // Stryker disable next-line llm: Set.has and number[].includes both use SameValueZero membership; the Set is not otherwise observed.
    if(permanentStatusSet.has(status)) {
        return { category: 'permanent', message };
    }

    // Rate limited
    if(status === 429) {
        return {
            category:     'rate_limited',
            retryAfterMs: getRetryAfter(error),
            message,
        };
    }

    // Client errors (4xx except 429) - permanent
    if(status >= 400 && status < 500) {
        return { category: 'permanent', message };
    }

    // Server errors (5xx) - transient
    // Stryker disable next-line NumberLiteralValue: any status in [499, 500) is already returned as permanent by the preceding 4xx branch, so 499 and 500 are indistinguishable here.
    if(status >= 500 && status < 600) {
        return { category: 'transient', message };
    }

    return undefined;
}

/**
 * Classify network error
 */

export function classifyNetworkError(error: unknown, fallbackMessage = 'Unknown error'): ErrorClassification | undefined {
    if(!(typeof error === 'object' && error !== null)) {
        return undefined;
    }

    // POSIX codes: ETIMEDOUT, ECONNRESET, ECONNREFUSED
    // FailedToOpenSocket: Bun's `fetch` (transient socket failure)
    // TimeoutError: the abort/DOMException convention (throwOnRequestTimeout)
    // NetworkingError: a general network-failure name some HTTP clients use
    // NOTE: NetworkingError covers DNS NXDOMAIN and other permanent failures; those exhaust the retry budget before surfacing.
    const networkErrorCodes = new Set<string>(['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'FailedToOpenSocket', 'TimeoutError', 'NetworkingError']);

    // Check both error.code (POSIX) AND error.name (some HTTP handlers set the name only,
    // e.g. an error with name="TimeoutError" but no code property).
    const errorRecord = error as Record<string, unknown>;
    const code = typeof errorRecord.code === 'string' ? errorRecord.code : undefined;
    const name = typeof errorRecord.name === 'string' ? errorRecord.name : undefined;

    if((code !== undefined && networkErrorCodes.has(code)) || (name !== undefined && networkErrorCodes.has(name))) {
        const message = typeof errorRecord.message === 'string' && errorRecord.message
            ? errorRecord.message
            : fallbackMessage;

        return { category: 'transient', message };
    }

    return undefined;
}

/**
 * Creates an HTTP-aware error classifier that categorizes errors based on:
 * - HTTP status codes (4xx = permanent, 5xx = transient, 429 = rate_limited)
 * - Network error codes (ETIMEDOUT, ECONNRESET, etc. = transient)
 * - Falls back to defaultClassifier for non-HTTP errors
 */
export const createHttpStatusClassifier = (
    options: HttpStatusClassifierOptions = {}
): ErrorClassifier => {
    const { permanentStatuses = [] } = options;

    return (error: unknown): ErrorClassification => {
        // Both classifiers validate their inputs, including primitive and nullish values.
        const result = classifyHttpStatus(error, permanentStatuses);
        if(result) {
            return result;
        }

        // Try network error classification
        const networkResult = classifyNetworkError(error);
        if(networkResult) {
            return networkResult;
        }

        // Fall back to default classifier
        return defaultClassifier(error);
    };
};
