/**
 * Fetching arbitrary URLs for the Zotero tools under the browser tool's own host policy (#157,
 * design §6.1). There is no second policy: every hop goes through `validateUrl`, and every DNS
 * answer through `checkResolvedAddress`, which applies the same range logic to the canonical form
 * of the address.
 *
 * DNS rebinding is closed by resolving each hop exactly once and pinning the connection, through
 * `node:http(s)`'s `lookup` option (Bun's `fetch` cannot pin), to the validated canonical answers;
 * the transport's connect fallback chooses among them, so an unusable IPv6 answer can fall back to
 * IPv4 while connecting. Nothing is re-sent once a connection is established. TLS still verifies the
 * original hostname. Only the host policy is shared with the browser: Zotero owns the byte caps,
 * truncating HTML at its page cap and refusing PDFs over its configured file-size cap.
 */

import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP, isIPv6 } from 'node:net';
import { checkResolvedAddress, validateUrl, type BrowserHostPolicy } from '../browser';
import { readerText, withCause, withReaderText, ZoteroError, ZoteroFileError, ZoteroUrlFetchError } from '@/errors';
import { createDeadline } from '@/utils';

/** Zotero's fixed HTML read cap; PDF fetches instead use `maxStoredFileBytes`. */
export const ZOTERO_MAX_PAGE_BYTES = 1_048_576;

export interface UrlFetchOptions {
    /** Host policy shared with the browser; the byte caps below belong to Zotero. */
    policy:        BrowserHostPolicy
    /** `pdf`: anything else is `not_pdf`. `html-or-pdf`: a page or a PDF. */
    accept:        'pdf' | 'html-or-pdf'
    /** HTML is read up to this many bytes and then truncated (Zotero's page cap). */
    maxHtmlBytes:  number
    /** A PDF over this many bytes is an error (Zotero's configured file-size cap). */
    maxPdfBytes:   number
    /** Test seam: DNS resolution, called once per hop. */
    resolve?:      (host: string) => Promise<{ address: string, family: number }[]>
    /** Test seam: the transports. */
    request?:      { http: typeof http.request, https: typeof https.request }
    /** Test seam: the per-answer address check. */
    checkAddress?: typeof checkResolvedAddress
    /** Test seam: per-hop DNS/connect/headers limit. */
    timeoutMs?:    number
}

export type FetchedKind = 'pdf' | 'html';

interface Streamed {
    bytes: Buffer
    /** Undefined when the body ended before the PDF magic could be checked. */
    kind:  FetchedKind | undefined
}

export interface UrlFetchResult {
    finalUrl:  string
    kind:      FetchedKind
    bytes:     Uint8Array
    /** True when HTML was cut off at `maxHtmlBytes`. */
    truncated: boolean
}

const MAX_REDIRECTS = 5;
const HEADERS_TIMEOUT_MS = 30_000;
const BODY_IDLE_TIMEOUT_MS = 30_000;
const TOTAL_TIMEOUT_MS = 300_000;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const PDF_MAGIC = '%PDF-';
const HTML_TYPES = new Set(['text/html', 'application/xhtml+xml']);
const USER_AGENT = 'Isambard (+https://github.com/hughescr/isambard)';
const ACCEPT = {
    pdf:           'application/pdf',
    'html-or-pdf': 'text/html,application/xhtml+xml,application/pdf;q=0.9,*/*;q=0.1',
} as const;

interface Pinned {
    address: string
    family:  4 | 6
}

/** A hop's checked canonical answers, in resolver order; never empty. */
type PinnedAnswers = [Pinned, ...Pinned[]];

type LookupCallback = (error: Error | null, address: string | Pinned[], family?: number) => void;

// Stryker disable all: production defaults (real DNS and sockets); tests inject all three.
const realResolve = async (host: string) => dnsLookup(host, { all: true });
const realRequest = { http: http.request, https: https.request };
// Stryker restore all

/**
 * The path and query of a URL can be private, and `detail` can be the text of a server or a library,
 * so only the reader gets them; the log gets the host and `reason`, which are safe.
 */
function fetchError(url: string, outcome: 'failed' | 'was refused', reason: string, detail: string, status?: number): ZoteroUrlFetchError {
    // Stryker disable next-line LlmComparison: every caller passes a number (an HTTP status) or omits the argument; none passes null, so `== null` and `=== undefined` agree.
    const context = { host: URL.parse(url)?.host, reason, ...status === undefined ? {} : { status } };
    return withReaderText(new ZoteroUrlFetchError(`Fetching a URL ${outcome}: ${reason}`, context), `Fetching ${url} ${outcome}: ${detail}`);
}

function refused(url: string, reason: string, detail = reason): ZoteroUrlFetchError {
    return fetchError(url, 'was refused', reason, detail);
}

function failed(url: string, reason: string, status?: number): ZoteroUrlFetchError {
    return fetchError(url, 'failed', reason, reason, status);
}

/** Bound operations such as DNS lookup that cannot honour an AbortSignal themselves. */
async function beforeAbort<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    const aborted = Promise.withResolvers<never>();
    const onAbort = (): void => {
        aborted.reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort);
    try {
        return await Promise.race([aborted.promise, operation()]);
    } finally {
        signal.removeEventListener('abort', onAbort);
    }
}

const CONNECTION_FAILED = 'connection failed';
const BLOCKED_ADDRESS = 'resolves to a blocked address';
const UNSUPPORTED_TYPE = 'unsupported content-type';

/**
 * Why a transport `Error` failed: its message, else its string `code` (Bun reports a connect that
 * failed on every pinned answer as `ECONNREFUSED` with an empty message), else a generic reason.
 */
function connectReason(error: Error): string {
    if(error.message !== '') {
        return error.message;
    }
    const { code } = error as { code?: unknown };
    return typeof code === 'string' && code !== '' ? code : CONNECTION_FAILED;
}

/** A socket, timeout or stream failure as a fetch error; our own typed errors pass through. */
function transportFailure(url: string, error: unknown, timeoutReason: string): ZoteroError {
    if(error instanceof ZoteroError) {
        return error;
    }
    if(!(error instanceof Error)) {
        return fetchError(url, 'failed', CONNECTION_FAILED, String(error));
    }
    if(error.name === 'AbortError' || error.name === 'TimeoutError') {
        return failed(url, timeoutReason);
    }
    return withCause(fetchError(url, 'failed', CONNECTION_FAILED, connectReason(error)), error);
}

/**
 * The URL's host without an IPv6 literal's brackets (`new URL()` keeps them in `hostname`). A
 * hostname is a bracketed literal exactly when what lies between its first and last characters is
 * an IPv6 address; any other hostname cannot contain ':' and is returned as written.
 */
function bareHost(url: URL): string {
    const inner = url.hostname.slice(1, -1);
    return isIPv6(inner) ? inner : url.hostname;
}

/**
 * The hop's single resolution with every answer checked. All the checked canonical answers are
 * pinned, in resolver order (duplicates kept); any blocked or malformed answer refuses the whole
 * hop. The result is never empty: a resolver with no answers is refused here.
 */
async function pinHost(url: URL, options: UrlFetchOptions): Promise<PinnedAnswers> {
    const host = bareHost(url);
    let answers: { address: string }[];
    if(isIP(host) === 0) {
        try {
            answers = await (options.resolve ?? realResolve)(host);
        } catch (error) {
            const reason = 'could not resolve the host';
            throw withCause(fetchError(url.href, 'failed', reason, `${reason} (${readerText(error)})`), error);
        }
    } else {
        answers = [{ address: host }];
    }

    const check = options.checkAddress ?? checkResolvedAddress;
    const pin = (answer: { address: string }): Pinned => {
        const result = check(answer.address);
        if(!result.ok) {
            throw result.reason === 'resolver returned a malformed address'
                ? refused(url.href, result.reason)
                : refused(url.href, BLOCKED_ADDRESS, `${BLOCKED_ADDRESS} (${result.reason})`);
        }
        return { address: result.address, family: result.family };
    };
    const [first, ...rest] = answers;
    if(first === undefined) {
        throw refused(url.href, 'host has no addresses');
    }
    return [pin(first), ...rest.map(answer => pin(answer))];
}

async function send(url: URL, pinned: PinnedAnswers, options: UrlFetchOptions, signal: AbortSignal): Promise<http.IncomingMessage> {
    const transports = options.request ?? realRequest;
    const transport = url.protocol === 'https:' ? transports.https : transports.http;
    // Every lookup the transport makes gets only the validated answers; nothing resolves the host
    // again. An all-addresses lookup gets all of them, so the runtime's connect-phase fallback (for
    // example from an unusable IPv6 answer to IPv4) chooses among them; a single lookup gets the first.
    const [first] = pinned;
    const lookup = (_host: string, lookupOptions: { all?: boolean } | undefined, callback: LookupCallback): void => {
        const answer: Parameters<LookupCallback> = lookupOptions?.all === true ? [null, pinned] : [null, first.address, first.family];
        callback(...answer);
    };
    const host = bareHost(url);
    const requestOptions: https.RequestOptions = {
        method:  'GET',
        agent:   false,
        lookup,
        signal,
        headers: { Accept: ACCEPT[options.accept], 'Accept-Encoding': 'identity', 'User-Agent': USER_AGENT },
        ...url.protocol === 'https:' && isIP(host) === 0 ? { servername: host } : {},
    };
    return beforeAbort(signal, async () => new Promise((resolve, reject) => {
        const request = transport(url, requestOptions, (response) => {
            if(signal.aborted) {
                response.destroy();
            } else {
                resolve(response);
            }
        });
        request.on('error', reject);
        request.end();
    }));
}

function mediaType(header: string | undefined): string | undefined {
    if(header === undefined) {
        return undefined;
    }
    // Stryker disable next-line StringLiteral: String.split(';') on a defined string always returns a non-empty array, so index 0 is never undefined; the ?? '' only satisfies noUncheckedIndexedAccess and can never itself execute
    const value = (header.split(';')[0] ?? '').trim().toLowerCase();
    return value === '' ? undefined : value;
}

/** Magic first, then the content type. */
function decideKind(head: Uint8Array, contentType: string | undefined, url: string, accept: UrlFetchOptions['accept']): FetchedKind {
    if(new TextDecoder().decode(head.subarray(0, PDF_MAGIC.length)) === PDF_MAGIC) {
        return 'pdf';
    }
    if(accept === 'pdf') {
        throw withReaderText(new ZoteroFileError('The fetched file is not a PDF', { reason: 'not_pdf' }), `${url} is not a PDF (${contentType ?? 'no content type'})`);
    }
    if(contentType !== undefined && HTML_TYPES.has(contentType)) {
        return 'html';
    }
    throw fetchError(url, 'failed', UNSUPPORTED_TYPE, `${UNSUPPORTED_TYPE} ${contentType ?? '(none)'}`);
}

function tooLarge(url: string, limit: number): ZoteroFileError {
    const excess = `is larger than the ${limit}-byte limit (ZOTERO_MAX_STORED_FILE_BYTES)`;
    return withReaderText(new ZoteroFileError(`The fetched PDF ${excess}`, { reason: 'too_large', limit }), `The PDF at ${url} ${excess}`);
}

async function readBody(response: http.IncomingMessage, url: string, options: UrlFetchOptions, overall: AbortSignal): Promise<UrlFetchResult> {
    const contentType = mediaType(response.headers['content-type']);
    const declared = Number(response.headers['content-length']);
    if(contentType === 'application/pdf' && declared > options.maxPdfBytes) {
        throw tooLarge(url, options.maxPdfBytes);
    }

    const idle = new AbortController();
    const signal = AbortSignal.any([overall, idle.signal]);
    const timer = setTimeout(() => {
        idle.abort(failed(url, `stalled: no data for ${BODY_IDLE_TIMEOUT_MS / 1000} s`));
    }, BODY_IDLE_TIMEOUT_MS);
    // An IncomingMessage iterator yields nonempty chunks; destroying it stops further reads.
    const progress = (): void => {
        timer.refresh();
    };
    let streamed: Streamed;
    try {
        streamed = await beforeAbort(signal, async () => streamCapped(response, url, contentType, options, progress));
    } catch (error) {
        throw transportFailure(url, error, `still downloading after ${TOTAL_TIMEOUT_MS / 60_000} minutes`);
    } finally {
        clearTimeout(timer);
    }

    const { bytes } = streamed;
    // Stryker disable next-line LlmNullish: decideKind reads only the first PDF_MAGIC.length bytes, contentType and accept. The bytes and contentType are locals; `options.accept` is the fetch's own options object, which production callers build as a literal and never touch again, so calling decideKind first returns (or throws) exactly what streamed.kind already holds. Only a caller that mutates its options object from inside an injected transport (for example in the response's destroy) could tell the two apart.
    const kind = streamed.kind ?? decideKind(bytes, contentType, url, options.accept);
    if(kind === 'html' && bytes.length > options.maxHtmlBytes) {
        return { finalUrl: url, kind, bytes: bytes.subarray(0, options.maxHtmlBytes), truncated: true };
    }
    return { finalUrl: url, kind, bytes, truncated: false };
}

/**
 * Reads the body, deciding its kind as soon as the magic bytes are in: HTML stops one byte past
 * its cap (so truncation is known), and a PDF past its cap is an error.
 */
async function streamCapped(response: http.IncomingMessage, url: string, contentType: string | undefined, options: UrlFetchOptions, progress: () => void): Promise<Streamed> {
    const chunks: Buffer[] = [];
    let total = 0;
    let kind: FetchedKind | undefined;
    for await (const chunk of response as AsyncIterable<Buffer>) {
        progress();
        chunks.push(chunk);
        total += chunk.length;
        if(total >= PDF_MAGIC.length) {
            // decideKind only ever looks at the fixed-size magic prefix plus contentType/accept, all of
            // which are invariant once total reaches PDF_MAGIC.length, so recomputing on every later chunk
            // would always reassign the same kind; ??= keeps the one call the original explicit
            // `kind === undefined` guard made, without a redundant second boolean condition.
            kind ??= decideKind(Buffer.concat(chunks), contentType, url, options.accept);
        }
        if(kind === 'html' && total > options.maxHtmlBytes) {
            break;
        }
        if(kind === 'pdf' && total > options.maxPdfBytes) {
            throw tooLarge(url, options.maxPdfBytes);
        }
    }
    return { bytes: Buffer.concat(chunks), kind };
}

async function requestHeaders(url: URL, current: string, options: UrlFetchOptions): Promise<http.IncomingMessage> {
    const timeoutMs = options.timeoutMs ?? HEADERS_TIMEOUT_MS;
    const deadline = createDeadline(timeoutMs);
    const { signal } = deadline;
    try {
        const pinned = await beforeAbort(signal, async () => pinHost(url, options));
        return await send(url, pinned, options, signal);
    } catch (error) {
        throw transportFailure(current, error, `no response within ${timeoutMs / 1000} s`);
    } finally {
        deadline.clear();
    }
}

async function followRedirects(url: string, options: UrlFetchOptions, overall: AbortSignal): Promise<UrlFetchResult> {
    let current = url;
    for(let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const validated = validateUrl(current, options.policy);
        if(!validated.ok) {
            throw refused(current, 'the host policy does not allow it', validated.reason);
        }
        // eslint-disable-next-line no-await-in-loop -- sequential: each hop depends on the previous redirect
        const response = await requestHeaders(validated.url, current, options);
        try {
            const status = response.statusCode ?? 0;
            if(REDIRECTS.has(status)) {
                const location = response.headers.location;
                if(location === undefined) {
                    throw failed(current, 'redirect without a Location', status);
                }
                current = new URL(location, current).href;
                continue;
            }
            if(status < 200 || status > 299 || status === 206) {
                throw failed(current, `HTTP ${status}`, status);
            }
            // eslint-disable-next-line no-await-in-loop -- final hop: the body must finish before the finally destroys it
            return await readBody(response, current, options, overall);
        } finally {
            response.destroy();
        }
    }
    throw failed(url, 'too many redirects');
}

/**
 * Fetches `url` under the browser host policy, following at most five redirects, each validated,
 * resolved once and pinned. Throws `ZoteroUrlFetchError` (refused or failed) or `ZoteroFileError`
 * (`too_large`, `not_pdf`). The overall deadline includes DNS, redirects and body.
 */
export async function fetchUnderHostPolicy(url: string, options: UrlFetchOptions): Promise<UrlFetchResult> {
    // Even if every hop uses its entire header budget, production reaches the body before this deadline.
    const overall = createDeadline(TOTAL_TIMEOUT_MS);
    try {
        return await followRedirects(url, options, overall.signal);
    } finally {
        overall.clear();
    }
}
