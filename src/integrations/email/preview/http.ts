import { logger } from '@hughescr/logger';
import type { WildDuckClient } from '../wildduck-client';
import type { EmailFolder } from '@/config';

/** The start and end of the page CSP, either side of the one directive the two pages differ in. */
const PAGE_CSP_START = 'default-src \'none\'; style-src \'unsafe-inline\'';
const PAGE_CSP_END = 'img-src \'none\'; base-uri \'none\'; form-action \'none\'; frame-ancestors \'none\'';

/** The CSP of the draft page, which frames its own sandboxed HTML body. */
export const PAGE_CSP = `${PAGE_CSP_START}; frame-src 'self'; ${PAGE_CSP_END}`;
/** The CSP of a page with no frame. */
export const FRAMELESS_PAGE_CSP = `${PAGE_CSP_START}; ${PAGE_CSP_END}`;

export const NOT_FOUND = 'Not found.';
export const MAIL_SERVER_ERROR = 'Could not read the draft from the mail server.';

/** Headers on every preview response. */
const COMMON_HEADERS: Readonly<Record<string, string>> = {
    'Cache-Control':          'no-store',
    'Referrer-Policy':        'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options':        'SAMEORIGIN',
};

/** `pathname` without a leading `mountPath` segment, when it has one. */
export function withoutMount(pathname: string, mountPath: string): string {
    const prefix = mountPath.replace(/\/?$/u, '/');
    return pathname.startsWith(prefix) ? pathname.slice(prefix.length - 1) : pathname;
}

/** A response carrying the common headers, then `headers`. */
export function respond(status: number, body: BodyInit | null, headers: Record<string, string>): Response {
    return new Response(body, { status, headers: { ...COMMON_HEADERS, ...headers } });
}

/** A plain-text response. */
export function text(status: number, message: string, headers: Record<string, string> = {}): Response {
    return respond(status, message, { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
}

export function errorText(err: unknown): string {
    // Stryker disable next-line LlmLogical: an added `&& err.message !== undefined` differs only for an Error whose own message was forced to undefined (Object.defineProperty), never for one built by the engine or this code, whose message is always a string (Error.prototype.message is '').
    return err instanceof Error ? err.message : String(err);
}

/**
 * The checks every preview request starts with: GET only (405), then the optional Tailscale login
 * allowlist (403). Undefined when the request passes both.
 */
export function refuseRequest(request: Request, allowedLogins: readonly string[] | undefined): Response | undefined {
    if(request.method !== 'GET') {
        return text(405, 'Method not allowed.', { Allow: 'GET' });
    }
    const login = request.headers.get('Tailscale-User-Login');
    if(allowedLogins !== undefined && (login === null || !allowedLogins.includes(login.toLowerCase()))) {
        return text(403, 'Forbidden.');
    }
    return undefined;
}

/** The log fields that describe a failure: its message, which is what the draft preview logs. */
function failureFields(err: unknown): Record<string, unknown> {
    return { error: errorText(err) };
}

export interface AttachmentResponseOptions {
    wildDuckClient:     Pick<WildDuckClient, 'openAttachmentStream'>
    folder:             EmailFolder
    uid:                number
    attachmentId:       string
    signal:             AbortSignal
    /** The `Content-Type` to serve the bytes as. */
    contentType:        string
    /** The `Content-Disposition` to serve the bytes with. */
    contentDisposition: string
    /** Fields the warn line carries besides the status and the error. */
    logFields:          Record<string, unknown>
    /** The warn line's message when WildDuck cannot be read. */
    logMessage:         string
    /** The log fields that describe the failure; by default its message as `error`. */
    describeFailure?:   (err: unknown) => Record<string, unknown>
    /** The body of the 502 when WildDuck cannot be read. */
    failureText:        string
}

/**
 * Streams one attachment from `folder`: 502 (one warn line) when WildDuck fails, 404 when it has
 * no such attachment, else the bytes as a sandboxed download of the given type and disposition.
 */
export async function attachmentResponse(options: AttachmentResponseOptions): Promise<Response> {
    const { wildDuckClient, folder, uid, attachmentId, signal, contentType, contentDisposition, logFields, logMessage, failureText, describeFailure = failureFields } = options;
    let stream: Awaited<ReturnType<typeof wildDuckClient.openAttachmentStream>>;
    try {
        stream = await wildDuckClient.openAttachmentStream(folder, uid, attachmentId, signal);
    } catch (err: unknown) {
        logger.warn({ ...logFields, status: 502, ...describeFailure(err), msg: logMessage });
        return text(502, failureText);
    }
    if(stream === null) {
        return text(404, NOT_FOUND);
    }
    return respond(200, stream.body, {
        'Content-Type':            contentType,
        'Content-Disposition':     contentDisposition,
        'Content-Security-Policy': 'sandbox',
        ...(stream.contentLength === undefined ? {} : { 'Content-Length': String(stream.contentLength) }),
    });
}
