import { logger } from '@hughescr/logger';
import { invisibleLabel } from '../inbound-findings';
import { inboundPreviewMatches } from '../inbound-preview-meta';
import { analyzeInboundEmail } from '../inbound-review';
import type { WildDuckClient, WildDuckMessage } from '../wildduck-client';
import { attachmentContentDisposition } from './handler';
import { FRAMELESS_PAGE_CSP, NOT_FOUND, attachmentResponse, refuseRequest, respond, text, withoutMount } from './http';
import { renderInboundPage } from './inbound-render';
import { EmailFolder } from '@/config';
import { WildDuckError } from '@/errors';

/**
 * `/i/<review|quarantine>/<uid>/<token>` (the page) or `…/a/<attachment id>`. The token is exactly
 * 43 base64url characters, so anything else is refused before WildDuck is read.
 */
const INBOUND_PATH = /^\/i\/(review|quarantine)\/(\d{1,10})\/([\w-]{43})(\/a\/(ATT\d{1,6}))?$/u;

/** The only mailboxes an inbound link can name, with the slug each has in the path. */
const MAILBOXES = [
    ['review', EmailFolder.Review],
    ['quarantine', EmailFolder.Quarantine],
] as const;

/** The mailbox a path's slug names; a fixed table, never a mailbox name the caller supplies. */
const FOLDERS: ReadonlyMap<string, EmailFolder> = new Map(MAILBOXES);
const SLUGS: ReadonlyMap<string, string> = new Map(MAILBOXES.map(([slug, folder]) => [folder, slug]));

/** The path segment that starts every inbound preview path. */
export const INBOUND_PATH_PREFIX = '/i/';

/** `folder`'s slug in an inbound preview path, or undefined for a mailbox that has no inbound preview. */
export function inboundSlugFor(folder: string): string | undefined {
    return SLUGS.get(folder);
}

const MAIL_SERVER_ERROR = 'Could not read the message from the mail server.';

export interface InboundPreviewHandlerDeps {
    wildDuckClient: Pick<WildDuckClient, 'getMessage' | 'getFullMessage' | 'openAttachmentStream'>
    /** How long after WildDuck received the message its preview link works. */
    ttlMs:          number
    /** When set, only these `Tailscale-User-Login` values (lower-cased) are admitted. */
    allowedLogins?: readonly string[]
    /**
     * The path the preview is published under on the tailnet: `/izzy-preview-<port>`, or `/` at the
     * root. `tailscale serve` strips it before proxying, but a request that still carries it is
     * served the same, so the handler works either way.
     */
    mountPath:      string
    now:            () => number
}

/** The characters `attachmentContentDisposition` would drop, which could join their neighbours into a new extension, and a lone surrogate, which `encodeURIComponent` rejects. */
const UNSAFE_IN_NAME = /[\r\n"\\\p{Surrogate}]/u;

/**
 * `filename` with each control, bidi, format or other invisible character, CR, LF, quote,
 * backslash and lone surrogate replaced by `_`, so the saved name shows what a person sees and
 * removing a character can never join the two sides into a new extension (`note.t"xt` is not
 * `note.txt`). Every character is kept as a position, so `attachmentContentDisposition` has
 * nothing left to strip.
 */
function downloadFilename(filename: string): string {
    return filename.replaceAll(/./gsu, character => (UNSAFE_IN_NAME.test(character) || invisibleLabel(character.codePointAt(0)!) !== undefined ? '_' : character));
}

/**
 * The log fields that describe a failure without its message, which for a WildDuck error can carry
 * the upstream response body: the error's class name, and the HTTP status of a WildDuck error that has one.
 */
function failureFields(err: unknown): { errorName: string, upstreamStatus?: number } {
    const errorName = err instanceof Error ? err.name : typeof err;
    const upstreamStatus = err instanceof WildDuckError ? err.context?.status : undefined;
    return upstreamStatus === undefined ? { errorName } : { errorName, upstreamStatus };
}

/**
 * Whether the link has outlived the TTL, counted from when WildDuck received the message: the
 * sender controls the Date header but not this. An unreadable or missing time counts as expired.
 */
function expired(message: WildDuckMessage, ttlMs: number, now: number): boolean {
    const received = Date.parse(String(message.idate));
    return Number.isNaN(received) || received + ttlMs < now;
}

/**
 * The inbound preview request handler: what Izzy would read for a message in Review or Quarantine,
 * and its attachments. It only reads: every request fetches the message live from WildDuck, and
 * nothing is flagged, saved or written. Checks, in order: GET only (405); the optional Tailscale
 * login allowlist (403); the path (404); the message read (502 when WildDuck fails); a missing
 * message or a token that is not bound to this folder and uid (one identical 404); the TTL (410).
 * Then the page, or an attachment. A failure building the page is a plain 500 and one error line.
 * Logs carry the folder, uid and status, never the token.
 */
export function createInboundPreviewHandler(deps: InboundPreviewHandlerDeps): (request: Request) => Promise<Response> {
    const { wildDuckClient, ttlMs, allowedLogins, mountPath, now } = deps;

    async function page(request: Request, folder: EmailFolder, uid: number, token: string): Promise<Response> {
        try {
            const email = await wildDuckClient.getFullMessage(folder, uid, request.signal);
            if(email === null) {
                return text(404, NOT_FOUND);
            }
            return respond(200, renderInboundPage(email, analyzeInboundEmail(email), token), { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': FRAMELESS_PAGE_CSP });
        } catch (err: unknown) {
            logger.error({ folder, uid, ...failureFields(err), msg: 'Inbound preview could not be built' });
            return text(500, 'Could not build the preview.');
        }
    }

    async function attachment(request: Request, folder: EmailFolder, uid: number, message: WildDuckMessage, attachmentId: string): Promise<Response> {
        const declared = (message.attachments ?? []).find(candidate => candidate.id === attachmentId);
        if(declared === undefined) {
            return text(404, NOT_FOUND);
        }
        return attachmentResponse({
            wildDuckClient,
            folder,
            uid,
            attachmentId,
            signal:             request.signal,
            // Whatever type the sender declared, the bytes are an opaque download.
            contentType:        'application/octet-stream',
            contentDisposition: attachmentContentDisposition(downloadFilename(declared.filename)),
            logFields:          { folder, uid },
            logMessage:         'Inbound preview could not read the attachment',
            describeFailure:    failureFields,
            failureText:        MAIL_SERVER_ERROR,
        });
    }

    async function route(request: Request, folder: EmailFolder, uid: number, token: string, attachmentId: string | undefined): Promise<Response> {
        let message: WildDuckMessage | null;
        try {
            message = await wildDuckClient.getMessage(folder, uid, request.signal);
        } catch (err: unknown) {
            logger.warn({ folder, uid, status: 502, ...failureFields(err), msg: 'Inbound preview could not read the message' });
            return text(502, MAIL_SERVER_ERROR);
        }
        if(message === null || !inboundPreviewMatches(message.metaData, folder, uid, token)) {
            return text(404, NOT_FOUND);
        }
        if(expired(message, ttlMs, now())) {
            return text(410, 'Preview link expired.');
        }
        return attachmentId === undefined ? page(request, folder, uid, token) : attachment(request, folder, uid, message, attachmentId);
    }

    return async (request: Request): Promise<Response> => {
        const refused = refuseRequest(request, allowedLogins);
        if(refused !== undefined) {
            return refused;
        }
        const match = INBOUND_PATH.exec(withoutMount(new URL(request.url).pathname, mountPath));
        if(match === null) {
            return text(404, NOT_FOUND);
        }
        const [, slug, uidText, token, , attachmentId] = match;
        const uid = Number(uidText);
        // The pattern admits only the two slugs in the table, and its token group is not optional, so both are always present on a match.
        const folder = FOLDERS.get(slug!)!;
        const response = await route(request, folder, uid, token!, attachmentId);
        logger.info({ folder, uid, status: response.status, msg: 'Inbound preview request' });
        return response;
    };
}
