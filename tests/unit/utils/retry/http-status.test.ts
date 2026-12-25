import { describe, expect, it } from 'bun:test';
import { classifyHttpStatus } from '@/utils/retry/classifier';
import type { ErrorCategory } from '@/utils/retry/types';

const rateLimited = { category: 'rate_limited', message: 'HTTP 429' } as const;

describe('classifyHttpStatus', () => {
    it.each<[number | string, ErrorCategory]>([
        [400, 'permanent'],
        [428, 'permanent'],
        [430, 'permanent'],
        [499, 'permanent'],
        [500, 'transient'],
        ['500', 'transient'],
        [599, 'transient'],
    ])('classifies status %s as %s', (status, category) => {
        expect(classifyHttpStatus({ status })).toEqual({ category, message: `HTTP ${status}` });
    });

    it.each([200, 301, 399, 600, '0x1f4', null, undefined])('ignores status %s outside the HTTP error range', (status) => {
        expect(classifyHttpStatus({ status })).toBeUndefined();
    });

    it.each([null, undefined, 'request failed', 503, {}])('ignores an error without a status: %s', (error) => {
        expect(classifyHttpStatus(error)).toBeUndefined();
    });

    it.each<[number, string, ErrorCategory]>([
        [404, 'Resource not found', 'permanent'],
        [500, 'Internal server error', 'transient'],
    ])('keeps the custom message for status %s', (status, message, category) => {
        expect(classifyHttpStatus({ status, message })).toEqual({ category, message });
    });

    it.each([123, null, undefined, true, false, 0, ''])('uses the HTTP default when the message is %s', (message) => {
        expect(classifyHttpStatus({ status: 500, message })).toEqual({ category: 'transient', message: 'HTTP 500' });
    });

    it('keeps a custom rate limit message without a retry delay', () => {
        expect(classifyHttpStatus({ status: 429, message: 'Rate limit exceeded' })).toStrictEqual({
            category: 'rate_limited', message: 'Rate limit exceeded', retryAfterMs: undefined,
        });
    });

    it.each([
        [5000, 5000],
        ['5000', 5000],
        ['1.5', 1],
        ['0x10', 0],
        [1.5, 1.5],
        [0, 0],
        [-1, undefined],
        [-100, undefined],
        [undefined, 7000],
        [null, 7000],
    ])('uses body retryAfter %s before the header unless nullish', (retryAfter, retryAfterMs) => {
        expect(classifyHttpStatus({ status: 429, retryAfter, headers: { 'retry-after': '7' } })).toStrictEqual({ ...rateLimited, retryAfterMs });
    });

    it.each([{}, { retryAfter: undefined }, { retryAfter: null }, { headers: null }, { headers: 'retry-after: 3' }, { headers: { 'retry-after': 3 } }])(
        'does not invent a retry delay (case %#)', (fields) => {
            expect(classifyHttpStatus({ status: 429, ...fields })).toStrictEqual({ ...rateLimited, retryAfterMs: undefined });
        }
    );

    it.each([
        ['3', 3000],
        ['1.5', 1000],
        ['a', undefined],
        ['9', 9000],
        ['0x10', 0],
        ['-1', undefined],
    ])('reads retry-after header %s as seconds in base 10', (header, retryAfterMs) => {
        expect(classifyHttpStatus({ status: 429, headers: { 'retry-after': header } })).toStrictEqual({ ...rateLimited, retryAfterMs });
    });
});
