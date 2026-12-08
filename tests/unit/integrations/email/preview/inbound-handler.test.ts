import { describe, test, expect, beforeEach, afterEach, jest, mock, spyOn } from 'bun:test';
import { mockLogger } from '../../../../setup';
import { WildDuckAuthError, WildDuckError } from '@/errors';
import { withInboundPreviewMeta } from '@/integrations/email/inbound-preview-meta';
import { analyzeInboundEmail } from '@/integrations/email/inbound-review';
import { createInboundPreviewHandler, type InboundPreviewHandlerDeps } from '@/integrations/email/preview/inbound-handler';
import * as inboundRender from '@/integrations/email/preview/inbound-render';
import { renderInboundPage } from '@/integrations/email/preview/inbound-render';
import type { AttachmentStream, WildDuckEmailMetadata, WildDuckMessage } from '@/integrations/email/wildduck-client';

const TOKEN = 'A'.repeat(43);
const OTHER_TOKEN = `${'A'.repeat(42)}B`;
const NOW = Date.parse('2026-09-27T12:00:00.000Z');
const TTL_MS = 60 * 60 * 1000;
const PAGE_CSP = 'default-src \'none\'; style-src \'unsafe-inline\'; img-src \'none\'; base-uri \'none\'; form-action \'none\'; frame-ancestors \'none\'';
const RLO = '\u{202E}';

/** The headers every preview response carries, as the response has them. */
const COMMON_HEADERS = {
    'cache-control':          'no-store',
    'referrer-policy':        'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options':        'SAMEORIGIN',
};

function metaFor(folder: string, uid: number, token: string): Record<string, unknown> {
    return withInboundPreviewMeta({ other: 'kept' }, { token, folder, uid });
}

function stored(overrides: Partial<WildDuckMessage> = {}): WildDuckMessage {
    return {
        id:          42,
        subject:     'Hello',
        date:        new Date(NOW - 1000).toISOString(),
        idate:       new Date(NOW - 1000).toISOString(),
        metaData:    metaFor('Review', 42, TOKEN),
        attachments: [{ id: 'ATT00001', filename: 'report.pdf', contentType: 'application/pdf', sizeKb: 1 }],
        ...overrides,
    };
}

function full(overrides: Partial<WildDuckEmailMetadata> = {}): WildDuckEmailMetadata {
    return {
        uid:            42,
        messageId:      '<m@example.com>',
        from:           { name: 'Sam Smith', address: 'sam@example.com' },
        to:             [{ address: 'izzy@example.com' }],
        cc:             [],
        subject:        'Hello',
        date:           new Date('2026-03-04T05:06:07.000Z'),
        bodyText:       'Hello there',
        hasAttachments: false,
        headers:        {},
        attachments:    [],
        attachmentMeta: [{ id: 'ATT00001', filename: 'report.pdf', contentType: 'application/pdf', sizeKb: 1 }],
        ...overrides,
    };
}

interface Harness {
    handle:         (request: Request) => Promise<Response>
    getMessage:     ReturnType<typeof mock<(folder: string, uid: number, signal?: AbortSignal) => Promise<WildDuckMessage | null>>>
    getFullMessage: ReturnType<typeof mock<(folder: string, uid: number, signal?: AbortSignal) => Promise<WildDuckEmailMetadata | null>>>
    openStream:     ReturnType<typeof mock<(folder: string, uid: number, id: string, signal?: AbortSignal) => Promise<AttachmentStream | null>>>
    client:         InboundPreviewHandlerDeps['wildDuckClient']
}

function harness(message: WildDuckMessage | null = stored(), email: WildDuckEmailMetadata | null = full(), overrides: Partial<InboundPreviewHandlerDeps> = {}): Harness {
    const getMessage = mock(async (_folder: string, _uid: number, _signal?: AbortSignal): Promise<WildDuckMessage | null> => message);
    const getFullMessage = mock(async (_folder: string, _uid: number, _signal?: AbortSignal): Promise<WildDuckEmailMetadata | null> => email);
    const openStream = mock(async (_folder: string, _uid: number, _id: string, _signal?: AbortSignal): Promise<AttachmentStream | null> => ({ status: 200, body: new Response('PDFBYTES').body, contentLength: 8 }));
    const client = { getMessage, getFullMessage, openAttachmentStream: openStream };
    const handle = createInboundPreviewHandler({
        wildDuckClient: client,
        ttlMs:          TTL_MS,
        mountPath:      '/',
        now:            () => NOW,
        ...overrides,
    });
    return { handle, getMessage, getFullMessage, openStream, client };
}

function get(path: string, headers: Record<string, string> = {}): Request {
    return new Request(`http://127.0.0.1:8791${path}`, { headers });
}

function headersOf(response: Response): Record<string, string> {
    return Object.fromEntries([...response.headers.entries()].toSorted(([a], [b]) => a.localeCompare(b)));
}

interface TextSummary {
    status:  number
    headers: Record<string, string>
    text:    string
}

async function summarise(response: Response): Promise<TextSummary> {
    return { status: response.status, headers: headersOf(response), text: await response.text() };
}

function plain(status: number, text: string, extra: Record<string, string> = {}): TextSummary {
    return { status, headers: { ...COMMON_HEADERS, 'content-type': 'text/plain; charset=utf-8', ...extra }, text };
}

async function statusOf(pending: Promise<Response>): Promise<number> {
    const response = await pending;
    return response.status;
}

async function textOf(pending: Promise<Response>): Promise<string> {
    const response = await pending;
    return response.text();
}

async function dispositionOf(pending: Promise<Response>): Promise<string | null> {
    const response = await pending;
    return response.headers.get('content-disposition');
}

function noneCalled(h: Harness): void {
    expect(h.getMessage).not.toHaveBeenCalled();
    expect(h.getFullMessage).not.toHaveBeenCalled();
    expect(h.openStream).not.toHaveBeenCalled();
}

describe('createInboundPreviewHandler', () => {
    beforeEach(() => {
        mockLogger.info.mockClear();
        mockLogger.warn.mockClear();
        mockLogger.error.mockClear();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('method and access checks', () => {
        test.each(['POST', 'HEAD', 'PUT', 'DELETE'])('refuses %s with 405 before reading anything', async (method) => {
            const h = harness();

            const response = await h.handle(new Request(`http://127.0.0.1:8791/i/review/42/${TOKEN}`, { method }));

            expect(await summarise(response)).toEqual(plain(405, 'Method not allowed.', { allow: 'GET' }));
            noneCalled(h);
        });

        test('refuses a non-GET before checking the login', async () => {
            const h = harness(stored(), full(), { allowedLogins: ['craig@example.com'] });

            expect(await statusOf(h.handle(new Request(`http://127.0.0.1:8791/i/review/42/${TOKEN}`, { method: 'POST' })))).toBe(405);
        });

        test.each([
            ['no login header', {}],
            ['a login not on the list', { 'Tailscale-User-Login': 'mallory@example.com' }],
        ])('refuses %s with 403 before reading anything, even for a bad path', async (_label, headers) => {
            const h = harness(stored(), full(), { allowedLogins: ['craig@example.com'] });

            expect(await summarise(await h.handle(get(`/i/review/42/${TOKEN}`, headers)))).toEqual(plain(403, 'Forbidden.'));
            expect(await summarise(await h.handle(get('/nonsense', headers)))).toEqual(plain(403, 'Forbidden.'));
            noneCalled(h);
        });

        test('admits an allowlisted login in any case', async () => {
            const h = harness(stored(), full(), { allowedLogins: ['craig@example.com'] });

            expect(await statusOf(h.handle(get(`/i/review/42/${TOKEN}`, { 'Tailscale-User-Login': 'Craig@Example.com' })))).toBe(200);
        });

        test('needs no login header without an allowlist', async () => {
            expect(await statusOf(harness().handle(get(`/i/review/42/${TOKEN}`)))).toBe(200);
        });
    });

    describe('paths', () => {
        test.each([
            '/',
            '/i',
            '/i/review',
            '/i/review/42',
            `/i/CleanInbox/42/${TOKEN}`,
            `/i/Review/42/${TOKEN}`,
            `/i/QUARANTINE/42/${TOKEN}`,
            `/i/inbox/42/${TOKEN}`,
            `/i/review/../${TOKEN}`,
            `/i/review/../42/${TOKEN}`,
            `/i/review/42/../${TOKEN}`,
            `/i/review/abc/${TOKEN}`,
            `/i/review/-1/${TOKEN}`,
            `/i/review/42/${TOKEN.slice(1)}`,
            `/i/review/42/${TOKEN}A`,
            `/i/review/42/${TOKEN.slice(1)}=`,
            `/i/review/42/${TOKEN}/`,
            `/i/review/42/${TOKEN}/x`,
            `/i/review/42/${TOKEN}/body`,
            `/i/review/12345678901/${TOKEN}`,
            `/i/review/42/${TOKEN}/a/att00001`,
            `/i/review/42/${TOKEN}/a/ATT`,
            `/i/review/42/${TOKEN}/a/ATT1234567`,
            `/i/review/42/${TOKEN}/a/ATT00001/`,
            `/d/42/${TOKEN}`,
            `/x/i/review/42/${TOKEN}`,
        ])('refuses %s with 404 without reading WildDuck', async (path) => {
            const h = harness();

            expect(await summarise(await h.handle(get(path)))).toEqual(plain(404, 'Not found.'));
            noneCalled(h);
        });

        test.each([
            ['review', 'Review'],
            ['quarantine', 'Quarantine'],
        ])('reads the %s mailbox by its fixed name with the request\'s signal', async (slug, folder) => {
            const h = harness(stored({ metaData: metaFor(folder, 42, TOKEN) }));
            const request = get(`/i/${slug}/42/${TOKEN}`);

            expect(await statusOf(h.handle(request))).toBe(200);

            expect(h.getMessage.mock.calls).toEqual([[folder, 42, request.signal]]);
            expect(h.getFullMessage.mock.calls).toEqual([[folder, 42, request.signal]]);
        });

        test('accepts a ten-digit uid and the base64url alphabet', async () => {
            const token = `${'a'.repeat(20)}-_09${'Z'.repeat(19)}`;
            const h = harness(stored({ id: 1_234_567_890, metaData: metaFor('Review', 1_234_567_890, token) }));

            expect(await statusOf(h.handle(get(`/i/review/1234567890/${token}`)))).toBe(200);
            expect(h.getMessage.mock.calls[0][1]).toBe(1_234_567_890);
        });

        describe('under a mount path', () => {
            test.each([
                ['the page', `/i/review/42/${TOKEN}`, 'text/html; charset=utf-8'],
                ['an attachment', `/i/review/42/${TOKEN}/a/ATT00001`, 'application/octet-stream'],
            ])('serves %s whether or not the proxy stripped the mount', async (_label, path, contentType) => {
                const h = harness(stored(), full(), { mountPath: '/izzy-preview-8787' });

                const responses = await Promise.all([path, `/izzy-preview-8787${path}`].map(async requested => h.handle(get(requested))));

                expect(responses.map(response => [response.status, response.headers.get('content-type')])).toEqual([[200, contentType], [200, contentType]]);
            });

            test('resolves the page\'s relative attachment link under the mount', async () => {
                const h = harness(stored(), full(), { mountPath: '/izzy-preview-8787' });
                const pageUrl = `https://mac.tailnet.ts.net/izzy-preview-8787/i/review/42/${TOKEN}`;
                const page = await textOf(h.handle(get(`/i/review/42/${TOKEN}`)));
                const links = [...page.matchAll(/href="([^"#][^"]*)"/gu)].map(([, link]) => new URL(link, pageUrl).pathname);

                expect(links).toEqual([`/izzy-preview-8787/i/review/42/${TOKEN}/a/ATT00001`]);
                expect(await statusOf(h.handle(get(links[0])))).toBe(200);
            });

            test.each([
                '/izzy-preview-8787',
                `/izzy-preview-8788/i/review/42/${TOKEN}`,
                `/other/i/review/42/${TOKEN}`,
                `/izzy-preview-8787/izzy-preview-8787/i/review/42/${TOKEN}`,
            ])('refuses %s with 404', async (path) => {
                const h = harness(stored(), full(), { mountPath: '/izzy-preview-8787' });

                expect(await summarise(await h.handle(get(path)))).toEqual(plain(404, 'Not found.'));
                noneCalled(h);
            });
        });
    });

    describe('message checks', () => {
        test('answers 502 when WildDuck fails, logging the folder and uid but never the token', async () => {
            const h = harness();
            h.getMessage.mockImplementation(async () => {
                throw new Error('WildDuck down');
            });

            expect(await summarise(await h.handle(get(`/i/review/42/${TOKEN}`)))).toEqual(plain(502, 'Could not read the message from the mail server.'));
            expect(mockLogger.warn.mock.calls).toStrictEqual([[{ folder: 'Review', uid: 42, status: 502, error: 'Error', msg: 'Inbound preview could not read the message' }]]);
            expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain(TOKEN);
            expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain('WildDuck down');
            expect(h.getFullMessage).not.toHaveBeenCalled();
        });

        test('logs a non-Error failure as its type, never its text', async () => {
            const h = harness();
            h.getMessage.mockImplementation(async () => {
                throw 'socket closed';
            });

            expect(await statusOf(h.handle(get(`/i/quarantine/42/${TOKEN}`)))).toBe(502);
            expect(mockLogger.warn.mock.calls).toStrictEqual([[{ folder: 'Quarantine', uid: 42, status: 502, error: 'string', msg: 'Inbound preview could not read the message' }]]);
        });

        test('logs a WildDuck failure as its class and upstream status, never the response body its message carries', async () => {
            const h = harness();
            h.getMessage.mockImplementation(async () => {
                throw new WildDuckError('WildDuck API error: 500 Server Error: secret-upstream-body', undefined, { status: 500, kind: 'http' });
            });

            expect(await statusOf(h.handle(get(`/i/review/42/${TOKEN}`)))).toBe(502);
            expect(mockLogger.warn.mock.calls).toStrictEqual([[{ folder: 'Review', uid: 42, status: 502, error: 'WildDuckError', upstreamStatus: 500, msg: 'Inbound preview could not read the message' }]]);
            expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain('secret-upstream-body');
        });

        test('logs a WildDuck subclass by its own name, with no upstream status when it has none', async () => {
            const h = harness();
            h.getMessage.mockImplementation(async () => {
                throw new WildDuckAuthError('WildDuck: login refused: secret-upstream-body');
            });

            expect(await statusOf(h.handle(get(`/i/review/42/${TOKEN}`)))).toBe(502);
            expect(mockLogger.warn.mock.calls).toStrictEqual([[{ folder: 'Review', uid: 42, status: 502, error: 'WildDuckAuthError', msg: 'Inbound preview could not read the message' }]]);
        });

        test.each([
            ['an Error that is not a WildDuckError', Object.assign(new TypeError('x'), { context: { status: 418 } }), 'TypeError'],
            ['an object that is not an Error', { context: { status: 418 } }, 'object'],
        ])('logs no upstream status for %s, whatever it carries', async (_label, thrown, expected) => {
            const h = harness();
            h.getMessage.mockImplementation(async () => {
                throw thrown;
            });

            expect(await statusOf(h.handle(get(`/i/review/42/${TOKEN}`)))).toBe(502);
            expect(mockLogger.warn.mock.calls).toStrictEqual([[{ folder: 'Review', uid: 42, status: 502, error: expected, msg: 'Inbound preview could not read the message' }]]);
        });

        test.each([
            ['gone (moved away)', null],
            ['without metaData', stored({ metaData: undefined })],
            ['with unrelated metaData', stored({ metaData: { other: 'x' } })],
            ['with a malformed preview record', stored({ metaData: { inboundPreview: 'nope' } })],
            ['with metaData copied from another uid', stored({ metaData: metaFor('Review', 41, TOKEN) })],
            ['with metaData copied from the other folder', stored({ metaData: metaFor('Quarantine', 42, TOKEN) })],
            ['with a token of its own', stored({ metaData: metaFor('Review', 42, OTHER_TOKEN) })],
        ])('answers a message %s with the same 404 as a wrong token', async (_label, message) => {
            const refused = await summarise(await harness(message).handle(get(`/i/review/42/${TOKEN}`)));
            const wrongToken = await summarise(await harness().handle(get(`/i/review/42/${OTHER_TOKEN}`)));

            expect(refused).toEqual(plain(404, 'Not found.'));
            expect(wrongToken).toEqual(refused);
        });

        test('does not read the full message or attachments when the token does not match', async () => {
            const h = harness();

            await h.handle(get(`/i/review/42/${OTHER_TOKEN}`));
            await h.handle(get(`/i/review/42/${OTHER_TOKEN}/a/ATT00001`));

            expect(h.getFullMessage).not.toHaveBeenCalled();
            expect(h.openStream).not.toHaveBeenCalled();
        });

        test('answers with the same 404 for the other folder\'s link to a message', async () => {
            const h = harness(stored({ metaData: metaFor('Review', 42, TOKEN) }));

            expect(await summarise(await h.handle(get(`/i/quarantine/42/${TOKEN}`)))).toEqual(plain(404, 'Not found.'));
        });
    });

    describe('expiry', () => {
        const iso = (at: number): string => new Date(at).toISOString();

        test('works up to the TTL after WildDuck received the message', async () => {
            expect(await statusOf(harness(stored({ idate: iso(NOW - TTL_MS) })).handle(get(`/i/review/42/${TOKEN}`)))).toBe(200);
        });

        test('expires a millisecond past the TTL, before reading the body', async () => {
            const h = harness(stored({ idate: iso(NOW - TTL_MS - 1) }));

            expect(await summarise(await h.handle(get(`/i/review/42/${TOKEN}`)))).toEqual(plain(410, 'Preview link expired.'));
            expect(h.getFullMessage).not.toHaveBeenCalled();
        });

        test.each([
            ['far in the future', '2999-01-01T00:00:00.000Z'],
            ['far in the past', '1999-01-01T00:00:00.000Z'],
            ['unreadable', 'not a date'],
            ['missing', undefined],
        ])('ignores a Date header that is %s', async (_label, date) => {
            expect(await statusOf(harness(stored({ date })).handle(get(`/i/review/42/${TOKEN}`)))).toBe(200);
            expect(await statusOf(harness(stored({ date, idate: iso(NOW - TTL_MS - 1) })).handle(get(`/i/review/42/${TOKEN}`)))).toBe(410);
        });

        test.each([
            ['missing', undefined],
            ['unreadable', 'not a date'],
            ['empty', ''],
        ])('treats a received time that is %s as expired, whatever the Date header says', async (_label, idate) => {
            const h = harness(stored({ idate, date: iso(NOW) }));

            expect(await summarise(await h.handle(get(`/i/review/42/${TOKEN}`)))).toEqual(plain(410, 'Preview link expired.'));
            expect(await statusOf(h.handle(get(`/i/review/42/${TOKEN}/a/ATT00001`)))).toBe(410);
            expect(h.getFullMessage).not.toHaveBeenCalled();
            expect(h.openStream).not.toHaveBeenCalled();
        });

        test('decides by the injected clock', async () => {
            const message = stored({ idate: iso(NOW) });

            expect(await statusOf(harness(message, full(), { now: () => NOW + TTL_MS }).handle(get(`/i/review/42/${TOKEN}`)))).toBe(200);
            expect(await statusOf(harness(message, full(), { now: () => NOW + TTL_MS + 1 }).handle(get(`/i/review/42/${TOKEN}`)))).toBe(410);
        });
    });

    describe('the page', () => {
        test('renders what Izzy would read, under the frameless page CSP and the common headers', async () => {
            const email = full({ bodyText: 'Hello there', subject: 'Hello' });
            const response = await harness(stored(), email).handle(get(`/i/review/42/${TOKEN}`));

            expect(response.status).toBe(200);
            expect(headersOf(response)).toEqual({ ...COMMON_HEADERS, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': PAGE_CSP });
            expect(await response.text()).toBe(renderInboundPage(email, analyzeInboundEmail(email), TOKEN));
        });

        test('answers 404, like any other missing message, when the full message is gone', async () => {
            expect(await summarise(await harness(stored(), null).handle(get(`/i/review/42/${TOKEN}`)))).toEqual(plain(404, 'Not found.'));
        });

        test('only reads: it fetches the message and the full message once, and touches nothing else', async () => {
            const h = harness();

            await h.handle(get(`/i/review/42/${TOKEN}`));

            expect(Object.keys(h.client).toSorted((a, b) => a.localeCompare(b))).toEqual(['getFullMessage', 'getMessage', 'openAttachmentStream']);
            expect(h.getMessage).toHaveBeenCalledTimes(1);
            expect(h.getFullMessage).toHaveBeenCalledTimes(1);
            expect(h.openStream).not.toHaveBeenCalled();
        });

        test('logs each answered request with its folder, uid and status only', async () => {
            await harness().handle(get(`/i/review/42/${TOKEN}`));
            await harness(null).handle(get(`/i/quarantine/7/${TOKEN}`));
            await harness().handle(get('/nonsense'));

            expect(mockLogger.info.mock.calls).toEqual([
                [{ folder: 'Review', uid: 42, status: 200, msg: 'Inbound preview request' }],
                [{ folder: 'Quarantine', uid: 7, status: 404, msg: 'Inbound preview request' }],
            ]);
        });
    });

    describe('a failure while building the page', () => {
        const failure = plain(500, 'Could not build the preview.');

        test.each([
            ['an Error', new Error('boom'), 'Error'],
            ['a non-Error', 'plain failure', 'string'],
        ])('answers 500 with the plain sentence and one error line when the full message read throws %s', async (_label, thrown, text) => {
            const h = harness();
            h.getFullMessage.mockImplementation(async () => {
                throw thrown;
            });

            expect(await summarise(await h.handle(get(`/i/review/42/${TOKEN}`)))).toEqual(failure);
            expect(mockLogger.error.mock.calls).toEqual([[{ folder: 'Review', uid: 42, error: text, msg: 'Inbound preview could not be built' }]]);
            expect(JSON.stringify(mockLogger.error.mock.calls)).not.toContain(TOKEN);
            expect(mockLogger.info.mock.calls).toEqual([[{ folder: 'Review', uid: 42, status: 500, msg: 'Inbound preview request' }]]);
        });

        test('logs a WildDuck failure while reading the full message as its class and upstream status only', async () => {
            const h = harness();
            h.getFullMessage.mockImplementation(async () => {
                throw new WildDuckError('WildDuck API error: 502 secret-upstream-body', undefined, { status: 502, kind: 'http' });
            });

            expect(await summarise(await h.handle(get(`/i/review/42/${TOKEN}`)))).toEqual(failure);
            expect(mockLogger.error.mock.calls).toStrictEqual([[{ folder: 'Review', uid: 42, error: 'WildDuckError', upstreamStatus: 502, msg: 'Inbound preview could not be built' }]]);
        });

        test('answers 500, never a partial page, when the renderer throws', async () => {
            spyOn(inboundRender, 'renderInboundPage').mockImplementation(() => {
                throw new Error('render failed');
            });
            const response = await harness().handle(get(`/i/review/42/${TOKEN}`));

            expect(await summarise(response)).toEqual(failure);
            expect(mockLogger.error.mock.calls).toEqual([[{ folder: 'Review', uid: 42, error: 'Error', msg: 'Inbound preview could not be built' }]]);
        });

        test('answers 500 when the analysis cannot read a malformed message', async () => {
            const malformed = { ...full(), attachmentMeta: undefined } as unknown as WildDuckEmailMetadata;

            expect(await summarise(await harness(stored(), malformed).handle(get(`/i/review/42/${TOKEN}`)))).toEqual(failure);
            expect(mockLogger.error).toHaveBeenCalledTimes(1);
        });
    });

    describe('/a/:id', () => {
        test('streams the attachment as an opaque download with the sandbox CSP and its length', async () => {
            const h = harness();
            const request = get(`/i/review/42/${TOKEN}/a/ATT00001`);

            const response = await h.handle(request);

            expect(response.status).toBe(200);
            expect(h.openStream.mock.calls).toEqual([['Review', 42, 'ATT00001', request.signal]]);
            expect(headersOf(response)).toEqual({
                ...COMMON_HEADERS,
                'content-type':            'application/octet-stream',
                'content-disposition':     'attachment; filename="report.pdf"; filename*=UTF-8\'\'report.pdf',
                'content-security-policy': 'sandbox',
                'content-length':          '8',
            });
            expect(await response.text()).toBe('PDFBYTES');
            expect(h.getFullMessage).not.toHaveBeenCalled();
        });

        test('reads the quarantine mailbox for a quarantine link', async () => {
            const h = harness(stored({ metaData: metaFor('Quarantine', 42, TOKEN) }));

            expect(await statusOf(h.handle(get(`/i/quarantine/42/${TOKEN}/a/ATT00001`)))).toBe(200);
            expect(h.openStream.mock.calls[0].slice(0, 3)).toEqual(['Quarantine', 42, 'ATT00001']);
        });

        test('omits the length when WildDuck gave none', async () => {
            const h = harness();
            h.openStream.mockImplementation(async () => ({ status: 200, body: new Response('xyz').body }));

            const response = await h.handle(get(`/i/review/42/${TOKEN}/a/ATT00001`));

            expect(response.headers.has('content-length')).toBe(false);
            expect(await response.text()).toBe('xyz');
        });

        test.each([
            ['text/html', 'text/html'],
            ['text/html with a charset', 'text/html; charset=utf-8'],
            ['image/svg+xml', 'image/svg+xml'],
            ['application/pdf', 'application/pdf'],
            ['a vendor type', 'application/vnd.ms-excel+xml'],
            ['a header-injection attempt', 'text/html\r\nX-Evil: 1'],
            ['nothing', ''],
        ])('serves a declared type of %s as application/octet-stream', async (_label, contentType) => {
            const h = harness(stored({ attachments: [{ id: 'ATT00001', filename: 'f', contentType, sizeKb: 1 }] }));

            const response = await h.handle(get(`/i/review/42/${TOKEN}/a/ATT00001`));

            expect(response.headers.get('content-type')).toBe('application/octet-stream');
            expect(response.headers.get('content-security-policy')).toBe('sandbox');
        });

        test.each([
            ['a right-to-left override', `invoice${RLO}fdp.exe`, 'invoice_fdp.exe'],
            ['a zero-width space', 'a\u{200B}b.pdf', 'a_b.pdf'],
            ['a tag character', 'a\u{E0041}b.pdf', 'a_b.pdf'],
            ['a bell', 'a\u{0007}b.pdf', 'a_b.pdf'],
            ['a bidi isolate', 'a\u{2066}b\u{2069}.pdf', 'a_b_.pdf'],
            ['a quote', 'note.t"xt', 'note.t_xt'],
            ['a backslash', String.raw`a\b.pdf`, 'a_b.pdf'],
            ['a carriage return and a line feed', 'a\r\nb.pdf', 'a__b.pdf'],
            ['a lone high surrogate', 'a\u{D800}b.pdf', 'a_b.pdf'],
            ['a lone low surrogate', 'a\u{DC00}b.pdf', 'a_b.pdf'],
            ['a high surrogate at the end', 'ab.pdf\u{D83D}', 'ab.pdf_'],
            ['a reversed surrogate pair', '\u{DE00}\u{D83D}.pdf', '__.pdf'],
        ])('replaces %s in the file name with an underscore, so no neighbours join into a new extension', async (_label, filename, cleaned) => {
            const h = harness(stored({ attachments: [{ id: 'ATT00001', filename, contentType: 'application/pdf', sizeKb: 1 }] }));

            const response = await h.handle(get(`/i/review/42/${TOKEN}/a/ATT00001`));

            expect(response.status).toBe(200);
            expect(response.headers.get('content-disposition')).toBe(`attachment; filename="${cleaned}"; filename*=UTF-8''${cleaned}`);
        });

        test('keeps an ordinary non-ASCII name, emoji included', async () => {
            const named = harness(stored({ attachments: [{ id: 'ATT00001', filename: 'café 😀.pdf', contentType: 'application/pdf', sizeKb: 1 }] }));

            expect(await dispositionOf(named.handle(get(`/i/review/42/${TOKEN}/a/ATT00001`)))).toBe('attachment; filename="caf_ _.pdf"; filename*=UTF-8\'\'caf%C3%A9%20%F0%9F%98%80.pdf');
        });

        test('shows a name that is all invisible as underscores, and an empty name as "attachment"', async () => {
            const invisible = harness(stored({ attachments: [{ id: 'ATT00001', filename: `${RLO}\u{200B}`, contentType: 'application/pdf', sizeKb: 1 }] }));
            const empty = harness(stored({ attachments: [{ id: 'ATT00001', filename: '', contentType: 'application/pdf', sizeKb: 1 }] }));

            expect(await dispositionOf(invisible.handle(get(`/i/review/42/${TOKEN}/a/ATT00001`)))).toBe('attachment; filename="__"; filename*=UTF-8\'\'__');
            expect(await dispositionOf(empty.handle(get(`/i/review/42/${TOKEN}/a/ATT00001`)))).toBe('attachment; filename="attachment"; filename*=UTF-8\'\'attachment');
        });

        test.each([
            ['not among the declared attachments', stored()],
            ['asked of a message with no attachments', stored({ attachments: undefined })],
        ])('is 404 for an attachment %s, without opening a stream', async (_label, message) => {
            const h = harness(message);

            expect(await summarise(await h.handle(get(`/i/review/42/${TOKEN}/a/ATT00009`)))).toEqual(plain(404, 'Not found.'));
            expect(h.openStream).not.toHaveBeenCalled();
        });

        test('is 404 when WildDuck has no such attachment', async () => {
            const h = harness();
            h.openStream.mockImplementation(async () => null);

            expect(await summarise(await h.handle(get(`/i/review/42/${TOKEN}/a/ATT00001`)))).toEqual(plain(404, 'Not found.'));
        });

        test('is 502 with one warn line, never the token, when the stream cannot be opened', async () => {
            const h = harness();
            h.openStream.mockImplementation(async () => {
                throw new Error('stream failed');
            });

            expect(await summarise(await h.handle(get(`/i/review/42/${TOKEN}/a/ATT00001`)))).toEqual(plain(502, 'Could not read the message from the mail server.'));
            expect(mockLogger.warn.mock.calls).toStrictEqual([[{ folder: 'Review', uid: 42, status: 502, error: 'Error', msg: 'Inbound preview could not read the attachment' }]]);
            expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain(TOKEN);
            expect(JSON.stringify(mockLogger.warn.mock.calls)).not.toContain('stream failed');
        });

        test('logs a WildDuck stream failure as its class and upstream status, never its message', async () => {
            const h = harness();
            h.openStream.mockImplementation(async () => {
                throw new WildDuckError('WildDuck API error: 503 secret-upstream-body', undefined, { status: 503, kind: 'http' });
            });

            expect(await statusOf(h.handle(get(`/i/review/42/${TOKEN}/a/ATT00001`)))).toBe(502);
            expect(mockLogger.warn.mock.calls).toStrictEqual([[{ folder: 'Review', uid: 42, status: 502, error: 'WildDuckError', upstreamStatus: 503, msg: 'Inbound preview could not read the attachment' }]]);
        });
    });
});
