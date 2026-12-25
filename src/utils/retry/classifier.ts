// POSIX codes: ETIMEDOUT, ECONNRESET, ECONNREFUSED
// FailedToOpenSocket: Bun's `fetch` (transient socket failure)
// TimeoutError: the abort/DOMException convention (throwOnRequestTimeout)
// NetworkingError: a general network-failure name some HTTP clients use
// NOTE: NetworkingError covers DNS NXDOMAIN and other permanent failures; those exhaust the retry budget before surfacing.
const NETWORK_FAILURES: ReadonlySet<unknown> = new Set(['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'FailedToOpenSocket', 'TimeoutError', 'NetworkingError']);

/** True when the code or the name of `error` (some HTTP clients set only the name) says that the network failed. */
export function isNetworkError(error: unknown): boolean {
    const failure = error as { code?: unknown, name?: unknown } | null | undefined;
    return NETWORK_FAILURES.has(failure?.code) || NETWORK_FAILURES.has(failure?.name);
}

/** True for an HTTP status that can pass by itself: too many requests (429) or a server error (5xx). */
export function isTemporaryHttpStatus(status: number | undefined): boolean {
    return /^(?:429|5\d\d)$/u.test(String(status));
}
