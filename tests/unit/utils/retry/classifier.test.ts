import { describe, expect, it } from 'bun:test';
import { isNetworkError } from '@/utils/retry/classifier';

describe('isNetworkError', () => {
    it.each(['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'FailedToOpenSocket', 'TimeoutError', 'NetworkingError'])('knows %s as a code and as a name', (word) => {
        expect(isNetworkError(Object.assign(new Error('failed'), { code: word }))).toBe(true);
        expect(isNetworkError(Object.assign(new Error('failed'), { name: word }))).toBe(true);
        expect(isNetworkError({ code: word })).toBe(true);
        expect(isNetworkError({ name: word })).toBe(true);
    });

    it.each([
        ['another code', { code: 'ENOTFOUND' }],
        ['another name', new RangeError('out of range')],
        ['a word in the message only', new Error('ECONNRESET')],
        ['a code that only prints as a known one', { code: { toString: () => 'ETIMEDOUT' } }],
        ['an empty code', { code: '' }],
        ['a number', { code: 429 }],
        ['a string', 'ECONNRESET'],
        ['null', null],
        ['undefined', undefined],
    ])('says no to %s', (_label, error) => {
        expect(isNetworkError(error)).toBe(false);
    });
});
