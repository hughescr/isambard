/**
 * Mutation-kill tests for the LLM-proposed survivors in `src/agent/zotero/url-fetch.ts` (#157):
 * how a non-Error resolver failure is worded, the TLS server name for a URL with a port, which
 * byte cap the declared PDF length is checked against, which URL a mid-chain transport failure and
 * a relative redirect are reported/resolved against, and a zero timeout. A separate file from
 * `url-fetch.test.ts`/`url-fetch.kill.test.ts` so parallel mutant-killing work does not conflict.
 */
import { afterEach, describe, expect, jest, test } from 'bun:test';
import type http from 'node:http';
import type https from 'node:https';
import { fetchUnderHostPolicy, type UrlFetchOptions } from '../../../../src/agent/zotero/url-fetch';
import { ZoteroFileError, ZoteroUrlFetchError } from '../../../../src/errors';

interface FakeReply {
    status:   number
    headers?: Record<string, string>
    chunks?:  string[]
    error?:   Error
}

interface CapturedRequest {
    url:     URL
    options: Omit<https.RequestOptions, 'lookup'>
}

function makeResponse(reply: FakeReply): http.IncomingMessage {
    const chunks = (reply.chunks ?? []).map(chunk => Buffer.from(chunk));
    async function* body(): AsyncGenerator<Buffer> {
        for(const chunk of chunks) {
            yield chunk;
        }
    }
    const iterator = body();
    const headers = Object.fromEntries(Object.entries(reply.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
    return {
        statusCode:             reply.status,
        headers,
        destroy:                () => undefined,
        [Symbol.asyncIterator]: () => iterator,
    } as unknown as http.IncomingMessage;
}

/** A transport whose request answers (or errors) when `end()` is called. */
function fakeTransport(reply: (url: URL) => FakeReply): { request: NonNullable<UrlFetchOptions['request']>, calls: CapturedRequest[] } {
    const calls: CapturedRequest[] = [];
    const request = ((url: URL, options: CapturedRequest['options'], onResponse: (response: http.IncomingMessage) => void) => {
        calls.push({ url, options });
        let onError: ((error: Error) => void) | undefined;
        return {
            on: (event: string, listener: (error: Error) => void) => {
                if(event === 'error') {
                    onError = listener;
                }
            },
            end: () => {
                const answer = reply(url);
                if(answer.error) {
                    onError?.(answer.error);
                } else {
                    onResponse(makeResponse(answer));
                }
            },
            destroy: () => undefined,
        };
    }) as unknown as typeof http.request;
    return { request: { http: request, https: request }, calls };
}

const PDF = '%PDF-1.7 body';
const PDF_HEADERS = { 'Content-Type': 'application/pdf' };

const resolve: NonNullable<UrlFetchOptions['resolve']> = async host => [{ address: host === 'b.test' ? '8.8.4.4' : '8.8.8.8', family: 4 }];

function baseOptions(overrides: Partial<UrlFetchOptions> = {}): UrlFetchOptions {
    return {
        policy:       {},
        accept:       'html-or-pdf',
        maxHtmlBytes: 100,
        maxPdfBytes:  1000,
        resolve,
        ...overrides,
    };
}

async function fetchError(url: string, options: UrlFetchOptions): Promise<unknown> {
    try {
        await fetchUnderHostPolicy(url, options);
    } catch (error) {
        return error;
    }
    throw new Error('expected the fetch to fail');
}

afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
});

describe('a resolver that rejects with something that is not an Error', () => {
    test('is worded by the thrown value itself', async () => {
        const failing: NonNullable<UrlFetchOptions['resolve']> = async () => {
            throw 'dns boom';
        };

        const error = await fetchError('http://a.test/x', baseOptions({ resolve: failing }));

        expect(error).toBeInstanceOf(ZoteroUrlFetchError);
        expect((error as Error).message).toBe('Fetching http://a.test/x failed: could not resolve the host (dns boom)');
    });
});

describe('a resolver that rejects with an empty or unusual value', () => {
    test.each([
        // eslint-disable-next-line unicorn/error-message -- the point of the case: an Error whose message is empty
        ['an Error with an empty message', new Error(''), ''],
        ['undefined', undefined, 'undefined'],
        ['null', null, 'null'],
        ['a symbol', Symbol('boom'), 'Symbol(boom)'],
    ])('%s is worded by the thrown value', async (_label, thrown, expected) => {
        const failing: NonNullable<UrlFetchOptions['resolve']> = async () => {
            throw thrown;
        };

        const error = await fetchError('http://a.test/x', baseOptions({ resolve: failing }));

        expect(error).toBeInstanceOf(ZoteroUrlFetchError);
        expect((error as Error).message).toBe(`Fetching http://a.test/x failed: could not resolve the host (${expected})`);
    });
});

describe('the TLS server name', () => {
    test('is the bare host name, without the port', async () => {
        const { request, calls } = fakeTransport(() => ({ status: 200, headers: PDF_HEADERS, chunks: [PDF] }));

        await fetchUnderHostPolicy('https://papers.test:8443/a.pdf', baseOptions({ request }));

        expect(calls[0].options.servername).toBe('papers.test');
    });
});

describe('the declared Content-Length of a PDF is checked against the PDF cap, not the HTML cap', () => {
    test('refuses a declared length over the PDF cap even when the HTML cap is larger and the body is short', async () => {
        const { request } = fakeTransport(() => ({ status: 200, headers: { ...PDF_HEADERS, 'Content-Length': '600' }, chunks: [PDF] }));

        const error = await fetchError('http://a.test/x', baseOptions({ request, maxPdfBytes: 500, maxHtmlBytes: 1000 }));

        expect(error).toBeInstanceOf(ZoteroFileError);
        expect((error as ZoteroFileError).message).toBe('The PDF at http://a.test/x is larger than the 500-byte limit (ZOTERO_MAX_STORED_FILE_BYTES)');
    });

    test('accepts a declared length over the HTML cap when it is within the PDF cap', async () => {
        const { request } = fakeTransport(() => ({ status: 200, headers: { ...PDF_HEADERS, 'Content-Length': '600' }, chunks: [PDF] }));

        const result = await fetchUnderHostPolicy('http://a.test/x', baseOptions({ request, maxPdfBytes: 1000, maxHtmlBytes: 100 }));

        expect(result.kind).toBe('pdf');
    });
});

describe('a redirect chain', () => {
    function chain(url: URL): FakeReply {
        switch(url.href) {
            case 'http://a.test/dir/start': {
                return { status: 302, headers: { Location: 'http://b.test/base/' } };
            }
            case 'http://b.test/base/': {
                return { status: 302, headers: { Location: 'next' } };
            }
            case 'http://b.test/base/next': {
                return { status: 200, headers: PDF_HEADERS, chunks: [PDF] };
            }
            default: {
                return { status: 404 };
            }
        }
    }

    test('resolves a relative Location against the hop that sent it, not the first URL', async () => {
        const { request, calls } = fakeTransport(chain);

        const result = await fetchUnderHostPolicy('http://a.test/dir/start', baseOptions({ request }));

        expect(calls.map(call => call.url.href)).toEqual(['http://a.test/dir/start', 'http://b.test/base/', 'http://b.test/base/next']);
        expect(result.finalUrl).toBe('http://b.test/base/next');
    });

    test('reports a transport failure on a later hop against that hop\'s URL', async () => {
        const { request } = fakeTransport(url => (url.href === 'http://a.test/dir/start'
            ? { status: 302, headers: { Location: 'http://b.test/moved' } }
            : { status: 0, error: new Error('socket closed') }));

        const error = await fetchError('http://a.test/dir/start', baseOptions({ request }));

        expect(error).toBeInstanceOf(ZoteroUrlFetchError);
        expect((error as Error).message).toBe('Fetching http://b.test/moved failed: socket closed');
    });
});

describe('timeoutMs', () => {
    test('a timeout of 0 aborts the request at once instead of falling back to the 30 second default', async () => {
        jest.useFakeTimers();
        const sent = Promise.withResolvers<AbortSignal>();
        const hold = ((_url: URL, options: CapturedRequest['options']) => {
            sent.resolve(options.signal);
            return { on: () => undefined, end: () => undefined, destroy: () => undefined };
        }) as unknown as typeof http.request;
        const pending = fetchUnderHostPolicy('http://a.test/x', baseOptions({ request: { http: hold, https: hold }, timeoutMs: 0 }));
        pending.catch(() => undefined);
        const signal = await sent.promise;

        jest.advanceTimersByTime(1);

        expect(signal.aborted).toBe(true);
        await expect(pending).rejects.toThrow('no response within 0 s');
        expect(jest.getTimerCount()).toBe(0);
    });
});
