import { afterEach, describe, expect, jest, mock, test } from 'bun:test';
import { z } from 'zod';
import {
    API,
    LIBRARY,
    TEST_API_KEY,
    deferred,
    fakeClock,
    hangingFetch,
    json,
    recordingFetch,
    status,
    type FakeClock,
    type FakeHandler
} from '../../../helpers/zotero-fake';
import {
    InvariantViolationError,
    readerText,
    ZoteroAuthError,
    ZoteroError,
    ZoteroNotFoundError,
    ZoteroQuotaError,
    ZoteroRateLimitError,
    ZoteroServerError,
    ZoteroVersionConflictError
} from '@/errors';
import { ZoteroRequester, intHeader, type ZoteroMethod, type ZoteroTarget } from '@/integrations/zotero/request';

const ITEMS: ZoteroTarget = { scope: 'library', path: '/items' };

function setup(handler: FakeHandler, options: { clock?: FakeClock, maxWaitMs?: number } = {}) {
    const clock = options.clock ?? fakeClock();
    const { fetch, calls } = recordingFetch(handler, clock);
    const requester = new ZoteroRequester({
        apiKey:  TEST_API_KEY,
        groupId: 6_692_257,
        fetch,
        sleep:   clock.sleep,
        now:     clock.now,
        ...options.maxWaitMs === undefined ? {} : { maxWaitMs: options.maxWaitMs },
    });
    return { requester, calls, clock };
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
    try {
        await promise;
    } catch (error) {
        return error;
    }
    throw new Error('expected a rejection');
}

/** Asserts the API key appears nowhere in a thrown error's message or context. */
function expectNoKey(error: unknown): void {
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).not.toContain(TEST_API_KEY);
    expect(JSON.stringify((error as ZoteroError).context ?? {})).not.toContain(TEST_API_KEY);
}

afterEach(() => {
    jest.restoreAllMocks();
});

describe('intHeader', () => {
    test.each([
        ['0', 0],
        ['9', 9],
        ['0099', 99],
        ['1234567', 1_234_567],
        ['abc123', undefined],
        ['12a', undefined],
        ['', undefined],
        [undefined, undefined],
    ])('reads %p as %p: only a whole decimal number counts', (value, expected) => {
        expect(intHeader(new Headers(value === undefined ? {} : { 'X-Count': value }), 'X-Count')).toBe(expected);
    });
});

describe('ZoteroRequester construction and URLs', () => {
    test('sends the key, API version and user agent to a URL under the group', async () => {
        const { requester, calls } = setup(() => json([]));

        await requester.request('GET', { scope: 'library', path: '/items/top' }, { idempotent: true, query: { limit: 25, tag: ['a', 'b'], q: 'deep learning' } });

        expect(calls).toHaveLength(1);
        expect(calls[0].url).toBe(`${LIBRARY}/items/top?limit=25&tag=a&tag=b&q=deep+learning`);
        expect(calls[0].method).toBe('GET');
        expect(calls[0].headers.get('Zotero-API-Key')).toBe(TEST_API_KEY);
        expect(calls[0].headers.get('Zotero-API-Version')).toBe('3');
        expect(calls[0].headers.get('User-Agent')).toBe('Isambard (+https://github.com/hughescr/isambard)');
        expect(calls[0].init.redirect).toBe('follow');
        expect(calls[0].bodyText).toBeUndefined();
        expect(calls[0].headers.get('Content-Type')).toBeNull();
    });

    test('the only global endpoint is the item template', async () => {
        const { requester, calls } = setup(() => json({ itemType: 'book' }));

        await requester.request('GET', { scope: 'schema', path: '/items/new' }, { idempotent: true, query: { itemType: 'book' } });

        expect(calls[0].url).toBe(`${API}/items/new?itemType=book`);
    });

    test.each([
        ['an absent', undefined, 'https://api.zotero.org/groups/5/items'],
        ['an empty', '', 'https://api.zotero.org/groups/5/items'],
        ['a given', 'https://zotero.test', 'https://zotero.test/groups/5/items'],
    ])('with %s base URL the request goes to the right host', async (_label, baseUrl, expected) => {
        const clock = fakeClock();
        const { fetch, calls } = recordingFetch(() => json([]), clock);
        const requester = new ZoteroRequester({ apiKey: TEST_API_KEY, groupId: 5, baseUrl, fetch, sleep: clock.sleep, now: clock.now });

        await requester.request('GET', ITEMS, { idempotent: true });

        expect(calls.map(call => call.url)).toEqual([expected]);
        expect(requester.groupId).toBe(5);
    });

    test.each([0, -1, 1.5, Number.NaN, 2 ** 53, 1e300])('rejects group id %p', (groupId) => {
        expect(() => new ZoteroRequester({ apiKey: TEST_API_KEY, groupId })).toThrow(new InvariantViolationError('ZoteroRequester', `groupId must be a positive integer, got ${groupId}`));
    });

    test.each([
        ['no leading slash', 'items'],
        ['a slash that does not lead', 'a/items'],
        ['a parent segment', '/items/../../users/1/items'],
        ['an embedded URL', '/items?x=https://evil.test/'],
    ])('rejects a library path with %s, sending nothing', async (_label, path) => {
        const { requester, calls } = setup(() => json([]));

        const error = await caught(requester.request('GET', { scope: 'library', path }, { idempotent: true })) as InvariantViolationError;

        expect(error).toBeInstanceOf(InvariantViolationError);
        expect(error.message).toBe(`Invariant violated in ZoteroRequester: invalid library path "${path}"`);
        expect(calls).toHaveLength(0);
    });

    test.each([
        ['a single dot', '/items/ABCD2345.json'],
        ['a colon and one slash', '/items/x:/y'],
    ])('accepts a library path with %s', async (_label, path) => {
        const { requester, calls } = setup(() => json([]));

        await requester.request('GET', { scope: 'library', path }, { idempotent: true });

        expect(calls.map(call => call.url)).toEqual([`${LIBRARY}${path}`]);
    });

    test.each([
        { scope: 'schema', path: '/itemTypes' },
        { scope: 'users', path: '/items' },
        { scope: 'users', path: '/items/new' },
    ])('rejects $scope $path: only the library and /items/new exist', async (target) => {
        const { requester, calls } = setup(() => json([]));

        const error = await caught(requester.request('GET', target as unknown as ZoteroTarget, { idempotent: true })) as InvariantViolationError;

        expect(error).toBeInstanceOf(InvariantViolationError);
        expect(error.message).toBe('Invariant violated in ZoteroRequester: only the group library and /items/new may be requested');
        expect(calls).toHaveLength(0);
    });

    test.each(['DELETE', 'PUT', 'delete'])('has no %s verb, even through a cast', async (method) => {
        const { requester, calls } = setup(() => json([]));

        const error = await caught(requester.request(method as ZoteroMethod, ITEMS, { idempotent: false })) as InvariantViolationError;

        expect(error).toBeInstanceOf(InvariantViolationError);
        expect(error.message).toBe(`Invariant violated in ZoteroRequester: method ${method} is not allowed`);
        expect(calls).toHaveLength(0);
    });

    test('sends a PATCH', async () => {
        const { requester, calls } = setup(() => status(204));

        await requester.request('PATCH', { scope: 'library', path: '/items/ABCD2345' }, { idempotent: false, json: { title: 'x' } });

        expect(calls.map(call => call.method)).toEqual(['PATCH']);
    });
});

describe('ZoteroRequester bodies and responses', () => {
    test('sends a JSON body with its content type', async () => {
        const { requester, calls } = setup(() => json({ successful: {} }));

        await requester.request('POST', ITEMS, { idempotent: false, json: [{ itemType: 'book' }], headers: { 'Zotero-Write-Token': 'abc' } });

        expect(calls[0].method).toBe('POST');
        expect(calls[0].bodyText).toBe('[{"itemType":"book"}]');
        expect(calls[0].headers.get('Content-Type')).toBe('application/json');
        expect(calls[0].headers.get('Zotero-Write-Token')).toBe('abc');
    });

    test('sends a form body with its content type', async () => {
        const { requester, calls } = setup(() => json({ exists: 1 }));

        await requester.request('POST', { scope: 'library', path: '/items/ABCD2345/file' }, { idempotent: false, form: { md5: 'x y', filename: 'a&b.pdf' } });

        expect(calls[0].bodyText).toBe('md5=x+y&filename=a%26b.pdf');
        expect(calls[0].headers.get('Content-Type')).toBe('application/x-www-form-urlencoded');
    });

    test('parses the body with the schema, dropping unknown keys, plus the library version and total results', async () => {
        const { requester } = setup(() => json([{ a: 1, extra: 2 }], { headers: { 'Last-Modified-Version': '17', 'Total-Results': '240' } }));

        const response = await requester.request('GET', ITEMS, { idempotent: true, schema: z.array(z.object({ a: z.number() })) });

        expect(response.status).toBe(200);
        expect(response.body).toEqual([{ a: 1 }]);
        expect(response.libraryVersion).toBe(17);
        expect(response.totalResults).toBe(240);
        expect(response.headers.get('Total-Results')).toBe('240');
    });

    test('non-numeric or missing version headers leave their keys out; an empty or 204 body is undefined', async () => {
        const responses = [status(204, '', { 'Last-Modified-Version': 'abc' }), status(200, ''), json({ x: 1 }, { headers: { 'Total-Results': '12a' } })];
        const { requester } = setup(() => responses.shift()!);

        const noContent = await requester.request('POST', ITEMS, { idempotent: false });
        expect(noContent.body).toBeUndefined();
        expect(Object.keys(noContent)).toEqual(['status', 'headers', 'body']);
        const empty = await requester.request('GET', ITEMS, { idempotent: true });
        expect(empty.body).toBeUndefined();
        const unparsed = await requester.request('GET', ITEMS, { idempotent: true });
        expect(unparsed.body).toEqual({ x: 1 });
        expect(unparsed.totalResults).toBeUndefined();
    });

    test('an empty body where a schema expects one is a shape error', async () => {
        const { requester } = setup(() => status(200, ''));

        const error = await caught(requester.request('POST', ITEMS, { idempotent: false, schema: z.object({ a: z.number() }) }));

        expect((error as ZoteroError).message).toBe('unexpected Zotero response shape from /items');
    });

    test('an unexpected shape or a non-JSON body is a ZoteroError naming the path', async () => {
        const responses = [json({ a: 'x' }), status(200, '<html>')];
        const { requester } = setup(() => responses.shift()!);

        const shape = await caught(requester.request('GET', ITEMS, { idempotent: true, schema: z.object({ a: z.number() }) }));
        expect(shape).toBeInstanceOf(ZoteroError);
        expect((shape as ZoteroError).message).toBe('unexpected Zotero response shape from /items');
        expect((shape as ZoteroError).context).toEqual({ path: '/items' });

        const notJson = await caught(requester.request('GET', ITEMS, { idempotent: true }));
        expect((notJson as ZoteroError).message).toBe('unexpected Zotero response shape from /items (not JSON)');
        expect((notJson as ZoteroError).context).toEqual({ path: '/items' });
    });

    test('without an injected clock a wait is slept off against Date.now', async () => {
        const start = 1_800_000_000_000;
        let time = start;
        jest.spyOn(Date, 'now').mockImplementation(() => time);
        const sleeps: number[] = [];
        const responses = [status(429, '', { 'Retry-After': '2' }), json([])];
        const { fetch, calls } = recordingFetch(() => responses.shift()!);
        const sleep = async (ms: number) => {
            sleeps.push(ms);
            // A clock that never moves would loop here forever; fail instead.
            if(sleeps.length > 5) {
                throw new Error('the clock is not advancing');
            }
            time += ms;
        };

        const response = await new ZoteroRequester({ apiKey: TEST_API_KEY, groupId: 5, fetch, sleep }).request('GET', ITEMS, { idempotent: true });

        expect(response.status).toBe(200);
        expect(calls).toHaveLength(2);
        expect(sleeps).toHaveLength(2);
        expect(time).toBe(start + 2000);
    });
});

describe('ZoteroRequester error mapping', () => {
    test.each([
        [400, ZoteroError, 'ZoteroError'],
        [428, ZoteroError, 'ZoteroError'],
        [499, ZoteroError, 'ZoteroError'],
        [401, ZoteroAuthError, 'ZoteroAuthError'],
        [403, ZoteroAuthError, 'ZoteroAuthError'],
        [404, ZoteroNotFoundError, 'ZoteroNotFoundError'],
        [412, ZoteroVersionConflictError, 'ZoteroVersionConflictError'],
        [413, ZoteroQuotaError, 'ZoteroQuotaError'],
        [409, ZoteroServerError, 'ZoteroServerError'],
        [500, ZoteroServerError, 'ZoteroServerError'],
    ] as const)('HTTP %d maps to %p', async (code, ErrorClass, name) => {
        const { requester, calls } = setup(() => status(code, 'server says no', { 'Last-Modified-Version': '9' }));

        const error = await caught(requester.request('POST', ITEMS, { idempotent: false }));

        expect(error).toBeInstanceOf(ErrorClass);
        expect((error as Error).name).toBe(name);
        expect(calls).toHaveLength(1);
        expectNoKey(error);
    });

    test('HTTP 399 is an ordinary response', async () => {
        const { requester } = setup(() => status(399));

        const response = await requester.request('GET', ITEMS, { idempotent: true });

        expect(response.status).toBe(399);
    });

    test('messages and contexts carry status, path and body text', async () => {
        const responses = [
            status(400, 'bad field'),
            status(403, 'Forbidden'),
            status(404, 'Not found'),
            status(412, 'Item has been modified', { 'Last-Modified-Version': '15' }),
            status(412, 'no header'),
            status(413, 'quota'),
            status(500, 'boom'),
        ];
        const { requester } = setup(() => responses.shift()!);
        const post = () => caught(requester.request('POST', ITEMS, { idempotent: false }));

        const bad = await post() as ZoteroError;
        expect(readerText(bad)).toBe('Zotero rejected the request to /items (HTTP 400): bad field');
        expect(bad.context).toEqual({ status: 400, path: '/items' });

        const auth = await post() as ZoteroAuthError;
        expect(readerText(auth)).toBe('Zotero refused access to /items (HTTP 403): the API key is invalid or cannot reach group 6692257. Forbidden');
        expect(auth.context).toEqual({ status: 403, path: '/items' });

        const missing = await post() as ZoteroNotFoundError;
        expect(missing.message).toBe('Zotero has no such object: /items');
        expect(missing.context).toEqual({ path: '/items' });

        const conflict = await post() as ZoteroVersionConflictError;
        expect(readerText(conflict)).toBe('Zotero rejected a version precondition on /items (HTTP 412): Item has been modified');
        expect(conflict.context).toEqual({ currentVersion: 15, path: '/items' });
        expect((await post() as ZoteroVersionConflictError).context).toStrictEqual({ path: '/items' });

        const quota = await post() as ZoteroQuotaError;
        expect(quota.message).toBe('Zotero storage is full or the file exceeds the plan limit; Craig owns the storage plan (HTTP 413)');
        expect(quota.context).toEqual({ status: 413, path: '/items' });

        const server = await post() as ZoteroServerError;
        expect(readerText(server)).toBe('Zotero server error on /items (HTTP 500): boom; the write may or may not have been applied, so re-read before retrying');
        expect(server.context).toEqual({ status: 500, idempotent: false, path: '/items' });
    });

    test('an error message carries the first 500 characters of the body', async () => {
        const { requester } = setup(() => status(400, `${'x'.repeat(500)}TAIL`));

        const error = await caught(requester.request('GET', ITEMS, { idempotent: true })) as ZoteroError;

        expect(readerText(error)).toBe(`Zotero rejected the request to /items (HTTP 400): ${'x'.repeat(500)}`);
    });

    test('an unreadable error body leaves the message without body text', async () => {
        const broken = new Response(new ReadableStream({
            start(controller) {
                controller.error(new Error('stream broke'));
            },
        }), { status: 400 });
        const { requester } = setup(() => broken);

        const error = await caught(requester.request('GET', ITEMS, { idempotent: true })) as ZoteroError;

        expect(readerText(error)).toBe('Zotero rejected the request to /items (HTTP 400): ');
    });

    test('5xx is retried for an idempotent GET, up to three attempts', async () => {
        const { requester, calls, clock } = setup(() => status(502, 'bad gateway'));

        const error = await caught(requester.request('GET', ITEMS, { idempotent: true })) as ZoteroServerError;

        expect(error).toBeInstanceOf(ZoteroServerError);
        expect(readerText(error)).toBe('Zotero server error on /items (HTTP 502): bad gateway');
        expect(error.context.idempotent).toBe(true);
        expect(calls).toHaveLength(3);
        expect(clock.sleeps).toHaveLength(2);
        expect(clock.sleeps[0]).toBeGreaterThanOrEqual(900);
        expect(clock.sleeps[0]).toBeLessThanOrEqual(1100);
        expect(clock.sleeps[1]).toBeGreaterThanOrEqual(1800);
        expect(clock.sleeps[1]).toBeLessThanOrEqual(2200);
    });

    test('a GET that recovers after a 5xx returns the good response', async () => {
        const responses = [status(500), json([1])];
        const { requester, calls } = setup(() => responses.shift()!);

        const response = await requester.request('GET', ITEMS, { idempotent: true });

        expect(response.body).toEqual([1]);
        expect(calls).toHaveLength(2);
    });

    test('a network failure is a ZoteroServerError, retried only when idempotent', async () => {
        const { requester, calls } = setup(() => {
            throw new TypeError('fetch failed: ECONNRESET');
        });

        const get = await caught(requester.request('GET', ITEMS, { idempotent: true })) as ZoteroServerError;
        expect(get).toBeInstanceOf(ZoteroServerError);
        expect(readerText(get)).toBe('Zotero request to /items failed: fetch failed: ECONNRESET');
        expect(get.context).toEqual({ idempotent: true, path: '/items' });
        expect(calls).toHaveLength(3);

        const post = await caught(requester.request('POST', ITEMS, { idempotent: false })) as ZoteroServerError;
        expect(readerText(post)).toBe('Zotero request to /items failed: fetch failed: ECONNRESET; the write may or may not have been applied, so re-read before retrying');
        expect(calls).toHaveLength(4);
        expectNoKey(post);
    });

    test('a non-Error rejection is described as a string', async () => {
        const { requester } = setup(() => {
            throw 'socket closed';
        });

        const error = await caught(requester.request('POST', ITEMS, { idempotent: false })) as ZoteroServerError;

        expect(readerText(error)).toContain('failed: socket closed;');
    });

    test('a timeout is a ZoteroServerError flagged as a timeout', async () => {
        const { requester } = setup(() => {
            throw new DOMException('The operation timed out.', 'TimeoutError');
        });

        const error = await caught(requester.request('POST', ITEMS, { idempotent: false })) as ZoteroServerError;

        expect(error).toBeInstanceOf(ZoteroServerError);
        expect(error.message).toBe('Zotero request to /items timed out after 30000 ms; the write may or may not have been applied, so re-read before retrying');
        expect(error.context).toEqual({ timeout: true, idempotent: false, path: '/items' });
    });

    test('a file transfer timeout reports the file timeout', async () => {
        const { requester } = setup(() => {
            throw new DOMException('The operation timed out.', 'TimeoutError');
        });

        const error = await caught(requester.request('GET', ITEMS, { idempotent: true, file: true })) as ZoteroServerError;

        expect(error.message).toBe('Zotero request to /items timed out after 120000 ms');
    });
});

describe('ZoteroRequester rate limits and the shared deadline', () => {
    test.each(['GET', 'POST'] as const)('a 429 on %s honours Retry-After and retries', async (method) => {
        const responses = [status(429, '', { 'Retry-After': '10' }), json({ ok: true })];
        const { requester, calls, clock } = setup(() => responses.shift()!);

        const response = await requester.request(method, ITEMS, { idempotent: method === 'GET' });

        expect(response.body).toEqual({ ok: true });
        expect(calls).toHaveLength(2);
        expect(calls[1].at).toBeGreaterThanOrEqual(10_000);
        for(const ms of clock.sleeps) {
            expect(ms).toBeLessThanOrEqual(60_000);
        }
    });

    test('a rate limit is waited out although discarding its answer fails', async () => {
        const cancel = mock(() => Promise.reject(new Error('cancel exploded')));
        const responses = [new Response(new ReadableStream({ cancel }), { status: 429, headers: { 'Retry-After': '1' } }), json({ ok: true })];
        const { requester, calls } = setup(() => responses.shift()!);

        const response = await requester.request('GET', ITEMS, { idempotent: true });

        expect(response.body).toEqual({ ok: true });
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(calls).toHaveLength(2);
    });

    test('a 503 is a rate limit too, and a missing Retry-After waits one second', async () => {
        const responses = [status(503), json({ ok: true })];
        const { requester, calls } = setup(() => responses.shift()!);

        await requester.request('POST', ITEMS, { idempotent: false });

        expect(calls).toHaveLength(2);
        expect(calls[1].at).toBeGreaterThanOrEqual(900);
    });

    test('a persistent 503 without Retry-After reports the one-second default', async () => {
        const { requester, calls } = setup(() => status(503));

        const error = await caught(requester.request('GET', ITEMS, { idempotent: true })) as ZoteroRateLimitError;

        expect(error.context).toEqual({ retryAfterMs: 1000, overBudget: false });
        expect(error.message).toBe('Zotero rate-limited /items (HTTP 503); retry after ~1s');
        expect(calls).toHaveLength(3);
    });

    test('the first request is free only from time 0 on', async () => {
        const { requester, clock } = setup(() => json([]));
        clock.advance(-0.5);

        await requester.request('GET', ITEMS, { idempotent: true });

        expect(clock.sleeps).toEqual([0.5]);
    });

    test('a last millisecond of Backoff is still waited out', async () => {
        const responses = [json([], { headers: { Backoff: '1' } }), json([])];
        const { requester, clock } = setup(() => responses.shift()!);

        await requester.request('GET', ITEMS, { idempotent: true });
        clock.advance(999);
        await requester.request('GET', ITEMS, { idempotent: true });

        expect(clock.sleeps).toEqual([1]);
    });

    test('one millisecond over the default 60-second budget is refused', async () => {
        const { requester, calls, clock } = setup(() => json([], { headers: { Backoff: '61' } }));

        await requester.request('GET', ITEMS, { idempotent: true });
        clock.advance(999);
        const error = await caught(requester.request('GET', ITEMS, { idempotent: true })) as ZoteroRateLimitError;

        expect(error).toBeInstanceOf(ZoteroRateLimitError);
        expect(error.context).toEqual({ retryAfterMs: 60_001, overBudget: true });
        expect(calls).toHaveLength(1);
    });

    test.each([
        ['9', 0, 9],
        ['10', 991, 10],
    ])('after a Backoff of %s s and %d ms the refusal asks for ~%d s, rounded up', async (backoff, elapsed, seconds) => {
        const { requester, clock } = setup(() => json([], { headers: { Backoff: backoff } }), { maxWaitMs: 5000 });

        await requester.request('GET', ITEMS, { idempotent: true });
        clock.advance(elapsed);
        const error = await caught(requester.request('GET', ITEMS, { idempotent: true })) as ZoteroRateLimitError;

        expect(error.message).toBe(`Zotero asked us to wait ~${seconds}s before the next request to /items; try again later`);
    });

    test('the rate-limit message rounds up even when float division is inexact', async () => {
        const { requester } = setup(() => status(429, '', { 'Retry-After': '691255716708088' }));

        const error = await caught(requester.request('GET', ITEMS, { idempotent: true })) as ZoteroRateLimitError;

        expect(error).toBeInstanceOf(ZoteroRateLimitError);
        expect(error.message).toBe('Zotero rate-limited /items (HTTP 429); retry after ~691255716708089s');
    });

    test('a Backoff exactly at the budget still waits', async () => {
        const responses = [json([], { headers: { Backoff: '60' } }), json([])];
        const { requester, calls, clock } = setup(() => responses.shift()!);

        await requester.request('GET', ITEMS, { idempotent: true });
        await requester.request('GET', ITEMS, { idempotent: true });

        expect(clock.sleeps).toEqual([60_000]);
        expect(calls).toHaveLength(2);
    });

    test('rate limits that never clear give up after three attempts with a typed error', async () => {
        const { requester, calls } = setup(() => status(429, '', { 'Retry-After': '2' }));

        const error = await caught(requester.request('GET', ITEMS, { idempotent: true })) as ZoteroRateLimitError;

        expect(error).toBeInstanceOf(ZoteroRateLimitError);
        expect(error.message).toBe('Zotero rate-limited /items (HTTP 429); retry after ~2s');
        expect(error.context).toEqual({ retryAfterMs: 2000, overBudget: false });
        expect(calls).toHaveLength(3);
    });

    test('a Retry-After beyond the wait budget fails fast after one fetch, and so do later calls', async () => {
        const { requester, calls, clock } = setup(() => status(429, '', { 'Retry-After': '120' }));

        const error = await caught(requester.request('GET', ITEMS, { idempotent: true })) as ZoteroRateLimitError;

        expect(error.overBudget).toBe(true);
        expect(error.context.retryAfterMs).toBe(120_000);
        expect(calls).toHaveLength(1);
        expect(clock.sleeps).toEqual([]);

        clock.advance(1500);
        const again = await caught(requester.request('GET', ITEMS, { idempotent: true })) as ZoteroRateLimitError;
        expect(again).toBeInstanceOf(ZoteroRateLimitError);
        expect(again.overBudget).toBe(true);
        expect(again.context.retryAfterMs).toBe(118_500);
        expect(again.message).toBe('Zotero asked us to wait ~119s before the next request to /items; try again later');
        expect(calls).toHaveLength(1);
    });

    test('a Retry-After exactly at the budget still waits', async () => {
        const responses = [status(429, '', { 'Retry-After': '5' }), json({})];
        const { requester, calls } = setup(() => responses.shift()!, { maxWaitMs: 5000 });

        await requester.request('GET', ITEMS, { idempotent: true });

        expect(calls).toHaveLength(2);
    });

    test('Backoff on a success delays the next request', async () => {
        const responses = [json([], { headers: { Backoff: '5' } }), json([])];
        const { requester, calls, clock } = setup(() => responses.shift()!);

        await requester.request('GET', ITEMS, { idempotent: true });
        await requester.request('GET', ITEMS, { idempotent: true });

        expect(clock.sleeps).toEqual([5000]);
        expect(calls[1].at).toBe(5000);
    });

    test('Backoff on an error response is honoured too', async () => {
        const responses = [status(404, '', { Backoff: '3' }), json([])];
        const { requester, calls } = setup(() => responses.shift()!);

        await caught(requester.request('GET', ITEMS, { idempotent: true }));
        await requester.request('GET', ITEMS, { idempotent: true });

        expect(calls[1].at).toBe(3000);
    });

    test('a Backoff beyond the budget makes the next call fail fast without sending', async () => {
        const responses = [json([], { headers: { Backoff: '90' } })];
        const { requester, calls } = setup(() => responses.shift()!);

        await requester.request('GET', ITEMS, { idempotent: true });
        const error = await caught(requester.request('POST', ITEMS, { idempotent: false })) as ZoteroRateLimitError;

        expect(error.overBudget).toBe(true);
        expect(calls).toHaveLength(1);
    });

    test('a shorter Backoff or Retry-After arriving later never shortens the deadline', async () => {
        const slowBackoff = deferred<Response>();
        const slow429 = deferred<Response>();
        let slow429Calls = 0;
        const { requester, calls } = setup((call) => {
            if(call.url.endsWith('/slow-backoff')) {
                return slowBackoff.promise;
            }
            if(call.url.endsWith('/slow-429')) {
                slow429Calls++;
                return slow429Calls === 1 ? slow429.promise : json([]);
            }
            return json([], { headers: { Backoff: '30' } });
        });

        const backoffInFlight = requester.request('GET', { scope: 'library', path: '/slow-backoff' }, { idempotent: true });
        const limitedInFlight = requester.request('POST', { scope: 'library', path: '/slow-429' }, { idempotent: false });
        await requester.request('GET', ITEMS, { idempotent: true });
        slowBackoff.resolve(json([], { headers: { Backoff: '2' } }));
        await backoffInFlight;
        slow429.resolve(status(429, '', { 'Retry-After': '1' }));
        await limitedInFlight;

        const retried = calls.filter(call => call.url.endsWith('/slow-429'));
        expect(retried).toHaveLength(2);
        expect(retried[1].at).toBe(30_000);
    });

    test('non-numeric Backoff and Retry-After headers are ignored or defaulted', async () => {
        const responses = [json([], { headers: { Backoff: 'soon' } }), status(429, '', { 'Retry-After': 'Wed, 21 Oct 2015 07:28:00 GMT' }), json([])];
        const { requester, calls } = setup(() => responses.shift()!);

        await requester.request('GET', ITEMS, { idempotent: true });
        expect(calls).toHaveLength(1);
        await requester.request('GET', ITEMS, { idempotent: true });

        expect(calls[1].at).toBe(0);
        expect(calls[2].at).toBeGreaterThanOrEqual(1000);
    });

    test('a concurrent request issued during a 429 wait sleeps until the shared deadline', async () => {
        let startB: (() => void) | undefined;
        const clock = fakeClock(() => {
            const start = startB;
            startB = undefined;
            start?.();
        });
        const responses = [status(429, '', { 'Retry-After': '10' }), json(['a']), json(['b'])];
        const { requester, calls } = setup(() => responses.shift()!, { clock });
        let requestB: Promise<unknown> | undefined;
        startB = () => {
            requestB = requester.request('GET', { scope: 'library', path: '/collections' }, { idempotent: true });
        };

        await requester.request('GET', ITEMS, { idempotent: true });
        await requestB;

        const bCall = calls.find(call => call.url.endsWith('/collections'));
        expect(bCall?.at).toBeGreaterThanOrEqual(10_000);
        expect(calls).toHaveLength(3);
    });

    test('the gate re-checks after sleeping when the deadline moved during the sleep', async () => {
        const slow = deferred<Response>();
        let onFirstSleep: (() => Promise<void>) | undefined;
        const clock = fakeClock(async () => {
            const hook = onFirstSleep;
            onFirstSleep = undefined;
            await hook?.();
        });
        const { requester, calls } = setup((call) => {
            if(call.url.endsWith('/slow')) {
                return slow.promise;
            }
            return calls.length === 2 ? json([], { headers: { Backoff: '5' } }) : json([]);
        }, { clock });

        const inFlight = requester.request('GET', { scope: 'library', path: '/slow' }, { idempotent: true });
        await requester.request('GET', ITEMS, { idempotent: true });
        onFirstSleep = async () => {
            slow.resolve(json([], { headers: { Backoff: '20' } }));
            await inFlight;
        };
        await requester.request('GET', ITEMS, { idempotent: true });

        expect(clock.sleeps).toHaveLength(2);
        expect(clock.sleeps[0]).toBe(5000);
        expect(clock.sleeps[1]).toBe(20_000);
        expect(calls.at(-1)!.at).toBe(25_000);
    });
});

describe('ZoteroRequester raw and external requests', () => {
    test('requestRaw returns the response unparsed, passing the redirect mode', async () => {
        const { requester, calls } = setup(() => status(302, '', { Location: 'https://storage.test/f' }));

        const response = await requester.requestRaw('GET', { scope: 'library', path: '/items/ABCD2345/file' }, { idempotent: true, file: true, redirect: 'manual' });

        expect(response.status).toBe(302);
        expect(calls[0].init.redirect).toBe('manual');
        expect(calls[0].headers.get('Zotero-API-Key')).toBe(TEST_API_KEY);
    });

    test('requestRaw still maps error statuses', async () => {
        const { requester } = setup(() => status(404));

        expect(await caught(requester.requestRaw('GET', { scope: 'library', path: '/items/ABCD2345/file' }, { idempotent: true }))).toBeInstanceOf(ZoteroNotFoundError);
    });

    test('external requests carry no Zotero headers and follow redirects', async () => {
        const { requester, calls } = setup(() => status(201, 'stored'));

        const body = new Uint8Array([1, 2, 3]);
        const response = await requester.external('POST', 'https://storage.test/upload', { idempotent: true, headers: { 'Content-Type': 'application/pdf' }, body });

        expect(response.status).toBe(201);
        expect(await response.text()).toBe('stored');
        expect(calls[0].url).toBe('https://storage.test/upload');
        expect(calls[0].headers.get('Zotero-API-Key')).toBeNull();
        expect(calls[0].headers.get('Zotero-API-Version')).toBeNull();
        expect(calls[0].headers.get('Content-Type')).toBe('application/pdf');
        expect(calls[0].bodyBytes).toEqual(body);
        expect(calls[0].init.redirect).toBe('follow');
    });

    test.each([400, 499])('external requests return the client error %d to the caller unmapped', async (code) => {
        const { requester } = setup(() => status(code, 'bad policy'));

        const response = await requester.external('POST', 'https://storage.test/upload', { idempotent: true });

        expect(response.status).toBe(code);
        expect(await response.text()).toBe('bad policy');
    });

    test('external 5xx is retried when idempotent and 429 is a rate limit', async () => {
        const responses = [status(500), status(429, '', { 'Retry-After': '1' }), status(201)];
        const { requester, calls } = setup(() => responses.shift()!);

        const response = await requester.external('POST', 'https://storage.test/upload', { idempotent: true });

        expect(response.status).toBe(201);
        expect(calls).toHaveLength(3);
    });

    test('an external 5xx that persists is a ZoteroServerError naming the storage host and port', async () => {
        const { requester } = setup(() => status(502, 'upstream'));

        const error = await caught(requester.external('GET', 'https://storage.test:8443/f?sig=secret', { idempotent: true })) as ZoteroServerError;

        expect(error).toBeInstanceOf(ZoteroServerError);
        expect(readerText(error)).toBe('Zotero server error on storage.test:8443 (HTTP 502): upstream');
        expect(error.context).toEqual({ status: 502, idempotent: true, path: 'storage.test:8443' });
    });

    test.each(['http://storage.test/f', 'not a url'])('external requests refuse %p: only https is allowed', async (url) => {
        const { requester, calls } = setup(() => status(201));

        const error = await caught(requester.external('GET', url, { idempotent: true })) as InvariantViolationError;

        expect(error).toBeInstanceOf(InvariantViolationError);
        expect(error.message).toBe('Invariant violated in ZoteroRequester.external: storage URLs must be absolute https URLs');
        expect(calls).toHaveLength(0);
    });
});

describe('ZoteroRequester default deadline', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    /** A requester using the default (real, cancellable) deadline over `handler`, on the fake clock. */
    function withDefaultDeadline(handler: FakeHandler, extra: { requestTimeoutMs?: number, fileTimeoutMs?: number } = {}): ZoteroRequester {
        const clock = fakeClock();
        const { fetch } = recordingFetch(handler, clock);
        return new ZoteroRequester({ apiKey: TEST_API_KEY, groupId: 6_692_257, fetch, sleep: clock.sleep, now: clock.now, ...extra });
    }

    /** A requester whose fetch hangs until its signal aborts; resolves with that signal once the request is in flight. */
    async function startHungRequest(extra: { requestTimeoutMs?: number, fileTimeoutMs?: number }, run: (requester: ZoteroRequester) => Promise<unknown>): Promise<{ signal: AbortSignal, settled: Promise<unknown> }> {
        const clock = fakeClock();
        const { fetch, inFlight } = hangingFetch();
        const requester = new ZoteroRequester({ apiKey: TEST_API_KEY, groupId: 6_692_257, fetch, sleep: clock.sleep, now: clock.now, ...extra });
        const settled = run(requester).catch((error: unknown) => error);
        return { signal: await inFlight, settled };
    }

    test.each<[string, number, { requestTimeoutMs?: number, fileTimeoutMs?: number }, (requester: ZoteroRequester) => Promise<unknown>]>([
        ['an API call, by default', 30_000, {}, async requester => requester.request('GET', ITEMS, { idempotent: false })],
        ['a file, by default', 120_000, {}, async requester => requester.requestRaw('GET', ITEMS, { idempotent: false, file: true })],
        ['a storage request, by default', 120_000, {}, async requester => requester.external('GET', 'https://storage.test/f', { idempotent: false })],
        ['an API call, as configured', 700, { requestTimeoutMs: 700, fileTimeoutMs: 800 }, async requester => requester.request('GET', ITEMS, { idempotent: false })],
        ['a file, as configured', 800, { requestTimeoutMs: 700, fileTimeoutMs: 800 }, async requester => requester.requestRaw('GET', ITEMS, { idempotent: false, file: true })],
    ])('aborts %s, after exactly %d ms', async (_label, timeoutMs, configured, run) => {
        jest.useFakeTimers();
        const { signal, settled } = await startHungRequest(configured, run);

        jest.advanceTimersByTime(timeoutMs - 1);
        expect(signal.aborted).toBe(false);
        jest.advanceTimersByTime(1);

        expect(signal.aborted).toBe(true);
        expect(await settled).toBeInstanceOf(ZoteroServerError);
    });

    test('leaves no deadline timer armed after a parsed request', async () => {
        jest.useFakeTimers();

        await withDefaultDeadline(() => json([])).request('GET', ITEMS, { idempotent: true });

        expect(jest.getTimerCount()).toBe(0);
    });

    test('keeps guarding a raw response body until the caller has read it', async () => {
        jest.useFakeTimers();
        const response = await withDefaultDeadline(() => new Response('file bytes')).requestRaw('GET', ITEMS, { idempotent: true, file: true });
        expect(jest.getTimerCount()).toBe(1);

        expect(await response.text()).toBe('file bytes');

        expect(jest.getTimerCount()).toBe(0);
    });

    test('leaves no deadline timer armed after a rate-limit, a server error, a client error or a transport failure', async () => {
        jest.useFakeTimers();
        const failures: FakeHandler[] = [
            () => status(429, 'slow down', { 'Retry-After': '1' }),
            () => status(500, 'boom'),
            () => status(404, 'missing'),
            () => {
                throw new Error('network down');
            },
        ];

        for(const handler of failures) {
            // eslint-disable-next-line no-await-in-loop -- sequential: each failure must be fully settled before the timer count is read
            await caught(withDefaultDeadline(handler).requestRaw('GET', ITEMS, { idempotent: false }));
        }

        expect(jest.getTimerCount()).toBe(0);
    });
});
