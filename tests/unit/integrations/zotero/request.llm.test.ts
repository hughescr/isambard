/**
 * Mutation-kill tests for `src/integrations/zotero/request.ts` against the LLM mutants (#157):
 * the largest safe group id, an empty base URL, the wall-clock default, path characters that look
 * like but are not traversal, a rounding case in the rate-limit message, schema output, an empty
 * header, the head of a long error body and a storage host with a port. Fake fetch, fake clock; no
 * network and no real timers.
 */
import { afterEach, describe, expect, jest, test } from 'bun:test';
import { z } from 'zod';
import {
    LIBRARY,
    TEST_API_KEY,
    fakeClock,
    json,
    recordingFetch,
    status,
    type FakeHandler
} from '../../../helpers/zotero-fake';
import { readerText, InvariantViolationError, ZoteroRateLimitError, ZoteroServerError } from '@/errors';
import { intHeader, ZoteroRequester } from '@/integrations/zotero/request';

const ITEMS = { scope: 'library', path: '/items' } as const;

function setup(handler: FakeHandler) {
    const clock = fakeClock();
    const { fetch, calls } = recordingFetch(handler, clock);
    const requester = new ZoteroRequester({
        apiKey:        TEST_API_KEY,
        groupId:       6_692_257,
        fetch,
        sleep:         clock.sleep,
        now:           clock.now,
        timeoutSignal: () => new AbortController().signal,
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

afterEach(() => {
    jest.restoreAllMocks();
});

describe('ZoteroRequester LLM mutants', () => {
    test.each([2 ** 53, 2 ** 53 + 2, 1e300])('rejects the unsafe integer group id %p', (groupId) => {
        expect(() => new ZoteroRequester({ apiKey: TEST_API_KEY, groupId })).toThrow(InvariantViolationError);
    });

    test.each([
        ['an absent base URL', undefined, 'https://api.zotero.org/groups/5/items'],
        ['an empty base URL', '', 'https://api.zotero.org/groups/5/items'],
        ['a given base URL', 'https://zotero.test', 'https://zotero.test/groups/5/items'],
    ])('%s: the request goes to the right host', async (_label, baseUrl, expected) => {
        const clock = fakeClock();
        const { fetch, calls } = recordingFetch(() => json([]), clock);
        const requester = new ZoteroRequester({ apiKey: TEST_API_KEY, groupId: 5, baseUrl, fetch, sleep: clock.sleep, now: clock.now });

        await requester.request('GET', ITEMS, { idempotent: true });

        expect(calls.map(call => call.url)).toEqual([expected]);
    });

    test('the default clock is Date.now: a Retry-After wait is slept off against it', async () => {
        const start = 1_800_000_000_000;
        let time = start;
        jest.spyOn(Date, 'now').mockImplementation(() => time);
        const sleeps: number[] = [];
        let hits = 0;
        const { fetch, calls } = recordingFetch(() => {
            hits += 1;
            return hits === 1 ? status(429, '', { 'Retry-After': '2' }) : json([]);
        });
        // A clock that never moves would loop here forever; fail instead.
        const sleep = async (ms: number) => {
            sleeps.push(ms);
            if(sleeps.length > 5) {
                throw new Error('the clock is not advancing');
            }
            time += ms;
        };
        const requester = new ZoteroRequester({
            apiKey:        TEST_API_KEY,
            groupId:       5,
            fetch,
            sleep,
            timeoutSignal: () => new AbortController().signal,
        });

        const response = await requester.request('GET', ITEMS, { idempotent: true });

        expect(response.status).toBe(200);
        expect(calls).toHaveLength(2);
        expect(sleeps).toHaveLength(2);
        expect(time).toBe(start + 2000);
    });

    test.each([
        ['a single dot', '/items/ABCD2345.json'],
        ['a colon and one slash', '/items/x:/y'],
    ])('accepts a library path with %s', async (_label, path) => {
        const { requester, calls } = setup(() => json([]));

        await requester.request('GET', { scope: 'library', path }, { idempotent: true });

        expect(calls.map(call => call.url)).toEqual([`${LIBRARY}${path}`]);
    });

    test('the over-budget message rounds the wait up to a whole second even when float division is inexact', async () => {
        const { requester } = setup(() => status(429, '', { 'Retry-After': '691255716708088' }));

        const error = await caught(requester.request('GET', ITEMS, { idempotent: true })) as ZoteroRateLimitError;

        expect(error).toBeInstanceOf(ZoteroRateLimitError);
        expect(error.message).toBe('Zotero rate-limited /items (HTTP 429); retry after ~691255716708089s');
    });

    test('the body is the schema output (unknown keys stripped), not the raw parse', async () => {
        const { requester } = setup(() => json({ a: 1, extra: 2 }));

        const response = await requester.request('GET', ITEMS, { idempotent: true, schema: z.object({ a: z.number() }) });

        expect(response.body).toEqual({ a: 1 });
        expect(Object.keys(response.body)).toEqual(['a']);
    });

    test('an empty header value is not a number', () => {
        expect(intHeader(new Headers({ 'X-Empty': '' }), 'X-Empty')).toBeUndefined();
    });

    test('an error carries the first 500 characters of a longer body, not the last 500', async () => {
        const { requester } = setup(() => status(400, `${'a'.repeat(500)}TAIL`));

        const error = await caught(requester.request('GET', ITEMS, { idempotent: true }));

        expect(readerText(error)).toBe(`Zotero rejected the request to /items (HTTP 400): ${'a'.repeat(500)}`);
    });

    test('a storage host keeps its port in the error label and context', async () => {
        const { requester } = setup(() => status(500, 'down'));

        const error = await caught(requester.external('GET', 'https://storage.test:8443/file', { idempotent: false })) as ZoteroServerError;

        expect(error).toBeInstanceOf(ZoteroServerError);
        expect(readerText(error)).toStartWith('Zotero server error on storage.test:8443 (HTTP 500): down');
        expect(error.context).toMatchObject({ path: 'storage.test:8443' });
    });
});
