import { describe, expect, it } from 'bun:test';
import { defaultClassifier, classifyHttpStatus, classifyNetworkError } from '../../../../src/utils/retry/classifier';
import type { ErrorCategory } from '../../../../src/utils/retry/types';

describe('defaultClassifier', () => {
    describe('Error instances', () => {
        it('should classify Error with message as transient', () => {
            const error = new Error('Network timeout');
            const result = defaultClassifier(error);

            expect(result.category).toBe('transient');
            expect(result.message).toBe('Network timeout');
            expect(result.retryAfterMs).toBeUndefined();
        });

        it('should classify Error without message as transient with default message', () => {
            // eslint-disable-next-line unicorn/error-message -- intentionally testing no-message Error behavior
            const error = new Error();
            const result = defaultClassifier(error);

            expect(result.category).toBe('transient');
            expect(result.message).toBe('Unknown error');
            expect(result.retryAfterMs).toBeUndefined();
        });

        it('should classify Error with empty message as transient with default message', () => {
            // eslint-disable-next-line unicorn/error-message -- intentionally testing empty-message Error behavior
            const error = new Error('');
            const result = defaultClassifier(error);

            expect(result.category).toBe('transient');
            expect(result.message).toBe('Unknown error');
            expect(result.retryAfterMs).toBeUndefined();
        });
    });

    describe('Non-Error values', () => {
        it('should classify string as transient', () => {
            const result = defaultClassifier('Something went wrong');

            expect(result.category).toBe('transient');
            expect(result.message).toBe('Something went wrong');
            expect(result.retryAfterMs).toBeUndefined();
        });

        it('should classify empty string as transient with default message', () => {
            const result = defaultClassifier('');

            expect(result.category).toBe('transient');
            expect(result.message).toBe('Unknown error');
            expect(result.retryAfterMs).toBeUndefined();
        });

        it('should classify number as transient with default message', () => {
            const result = defaultClassifier(404);

            expect(result.category).toBe('transient');
            expect(result.message).toBe('Unknown error');
            expect(result.retryAfterMs).toBeUndefined();
        });

        it('should classify null as transient with default message', () => {
            const result = defaultClassifier(null);

            expect(result.category).toBe('transient');
            expect(result.message).toBe('Unknown error');
            expect(result.retryAfterMs).toBeUndefined();
        });

        it('should classify undefined as transient with default message', () => {
            const result = defaultClassifier(undefined);

            expect(result.category).toBe('transient');
            expect(result.message).toBe('Unknown error');
            expect(result.retryAfterMs).toBeUndefined();
        });

        it('should classify object without message as transient with default message', () => {
            const result = defaultClassifier({ code: 'TIMEOUT' });

            expect(result.category).toBe('transient');
            expect(result.message).toBe('Unknown error');
            expect(result.retryAfterMs).toBeUndefined();
        });
    });
});

describe('classifyNetworkError', () => {
    describe('POSIX network error codes', () => {
        it.each([
            ['ETIMEDOUT', 'Connection timed out'],
            ['ECONNRESET', 'Connection reset'],
            ['ECONNREFUSED', 'Connection refused'],
        ])('should classify %s as transient', (code, message) => {
            const result = classifyNetworkError({ code, message });

            expect(result).toBeDefined();
            expect(result?.category).toBe('transient');
            expect(result?.message).toBe(message);
        });
    });

    describe('Synthetic network-error codes', () => {
        it.each([
            ['FailedToOpenSocket', 'Failed to open socket'],
            ['TimeoutError', 'Request timed out'],
            ['NetworkingError', 'Networking error'],
        ])('should classify %s as transient (synthetic error code)', (code, message) => {
            const result = classifyNetworkError({ code, message });

            expect(result).toBeDefined();
            expect(result?.category).toBe('transient');
            expect(result?.message).toBe(message);
        });

        it('should classify FailedToOpenSocket without message using fallback', () => {
            const result = classifyNetworkError({ code: 'FailedToOpenSocket' });

            expect(result).toBeDefined();
            expect(result?.category).toBe('transient');
            expect(result?.message).toBe('Unknown error');
        });

        it('should use the fallback when the error message is an empty string', () => {
            const result = classifyNetworkError({ code: 'ECONNRESET', message: '' }, 'custom fallback');

            expect(result).toEqual({ category: 'transient', message: 'custom fallback' });
        });

        it('should classify NetworkingError with custom fallback message when no message property', () => {
            const result = classifyNetworkError({ code: 'NetworkingError' }, 'custom fallback');

            expect(result).toBeDefined();
            expect(result?.category).toBe('transient');
            expect(result?.message).toBe('custom fallback');
        });
    });

    describe('Synthetic network-error shapes (Object.assign onto an Error)', () => {
        // These build the shape some HTTP clients produce:
        //   Object.assign(new Error(msg), { name: 'TimeoutError' })
        // They use real Error instances, so a change in how the classifier reads
        // name/code on an Error breaks them rather than passing silently with plain objects.
        it('should classify synthetic TimeoutError (connection timeout shape) as transient', () => {
            // Shape:
            //   Object.assign(new Error('did not establish a connection...'), { name: 'TimeoutError' })
            const err = Object.assign(
                new Error('the request socket did not establish a connection with the server within the configured timeout of 3000 ms.'),
                { name: 'TimeoutError' }
            );
            const result = classifyNetworkError(err);
            expect(result).toBeDefined();
            expect(result?.category).toBe('transient');
            expect(result?.message).toContain('did not establish a connection');
        });

        it('should classify synthetic TimeoutError (socket timeout shape) as transient', () => {
            // Shape:
            //   Object.assign(new Error('...timed out after N ms...'), { name: 'TimeoutError' })
            const err = Object.assign(
                new Error('the request socket timed out after 5000 ms of inactivity (configured by client requestHandler).'),
                { name: 'TimeoutError' }
            );
            const result = classifyNetworkError(err);
            expect(result).toBeDefined();
            expect(result?.category).toBe('transient');
            expect(result?.message).toContain('timed out after 5000 ms');
        });

        it('should classify synthetic TimeoutError (request timeout shape) as transient', () => {
            // Shape of a request timeout that throws:
            //   Object.assign(new Error(msg), { name: 'TimeoutError', code: 'ETIMEDOUT' })
            const err = Object.assign(
                new Error('[ERROR] a request has exceeded the configured 10000 ms requestTimeout.'),
                { name: 'TimeoutError', code: 'ETIMEDOUT' }
            );
            const result = classifyNetworkError(err);
            expect(result).toBeDefined();
            expect(result?.category).toBe('transient');
            expect(result?.message).toContain('exceeded the configured 10000 ms requestTimeout');
        });

        it('should classify a synthetic socket timeout (name via Object.assign) as transient', () => {
            // Shape of a socket-error timeout branch:
            //   reject(Object.assign(err, { name: 'TimeoutError' })) where err is a Node.js socket error
            const socketErr = new Error('socket hang up');
            Object.assign(socketErr, { name: 'TimeoutError', code: 'ECONNRESET' });
            const result = classifyNetworkError(socketErr);
            expect(result).toBeDefined();
            expect(result?.category).toBe('transient');
            expect(result?.message).toBe('socket hang up');
        });

        // Synthetic safety net — keep at least one plain-object test so if a future code change
        // removes the plain-object code path, this test catches the regression.
        it('synthetic safety net: plain-object { name: TimeoutError } still classified as transient', () => {
            const result = classifyNetworkError({ name: 'TimeoutError', message: 'Timed out' });
            expect(result).toBeDefined();
            expect(result?.category).toBe('transient');
        });
    });

    describe('Name-only network errors (no code property)', () => {
        it('should classify TimeoutError by name when no code property', () => {
            // Some fetch-based HTTP clients set only name="TimeoutError", no code
            const error = new Error('Request did not complete within 15000 ms');
            (error as Error & { name: string }).name = 'TimeoutError';
            const result = classifyNetworkError(error);

            expect(result).toBeDefined();
            expect(result?.category).toBe('transient');
            expect(result?.message).toBe('Request did not complete within 15000 ms');
        });

        it.each([
            ['TimeoutError', 'Timed out'],
            ['NetworkingError', 'Network error'],
            ['FailedToOpenSocket', 'Failed to open socket'],
        ])('should classify %s by name from plain object (no code)', (name, message) => {
            const result = classifyNetworkError({ name, message });

            expect(result).toBeDefined();
            expect(result?.category).toBe('transient');
            expect(result?.message).toBe(message);
        });

        it('should use fallback message when name-only error has no message', () => {
            const result = classifyNetworkError({ name: 'TimeoutError' }, 'custom fallback');

            expect(result).toBeDefined();
            expect(result?.category).toBe('transient');
            expect(result?.message).toBe('custom fallback');
        });
    });

    describe('Non-network error codes', () => {
        it.each([null, undefined])('does not inspect a nullish network error %s', (error) => {
            expect(classifyNetworkError(error)).toBeUndefined();
        });

        it('should return undefined for unknown code', () => {
            const result = classifyNetworkError({ code: 'ENOTFOUND' });

            expect(result).toBeUndefined();
        });

        it('should return undefined when no code or name matches', () => {
            const result = classifyNetworkError({ message: 'Some error' });

            expect(result).toBeUndefined();
        });

        it('should return undefined for non-object error', () => {
            const result = classifyNetworkError('string error');

            expect(result).toBeUndefined();
        });

        it('should return undefined when name is non-network string', () => {
            const result = classifyNetworkError({ name: 'SomeOtherError', message: 'Some error' });

            expect(result).toBeUndefined();
        });

        it.each([
            ['an empty string', ''],
            ['an object', { toString: () => 'ETIMEDOUT' }],
        ])('should return undefined when the code is %s', (_label, code) => {
            expect(classifyNetworkError({ code, message: 'Fake timeout' })).toBeUndefined();
        });
    });
});

describe('classifyHttpStatus', () => {
    it.each<[number | string, ErrorCategory]>([
        [400, 'permanent'],
        [404, 'permanent'],
        [428, 'permanent'],
        [430, 'permanent'],
        [499, 'permanent'],
        [500, 'transient'],
        [599, 'transient'],
        ['500', 'transient'],
    ])('classifies status %p as %s, with the message of the error or else the status', (status, category) => {
        expect(classifyHttpStatus({ status, message: 'From the server' })).toEqual({ category, message: 'From the server' });
        expect(classifyHttpStatus({ status })).toEqual({ category, message: `HTTP ${status}` });
    });

    it.each([200, 301, 399, 600, null, undefined, '0x1f4', 'none'])('does not classify status %p', (status) => {
        expect(classifyHttpStatus({ status, message: 'From the server' })).toBeUndefined();
    });

    it.each([null, undefined, 'request failed', 503, { someProperty: 'value' }])('does not classify %p, which has no status', (error) => {
        expect(classifyHttpStatus(error)).toBeUndefined();
    });

    it.each([123, null, undefined, true, false, 0, ''])('gives the status when the message is %p', (message) => {
        expect(classifyHttpStatus({ status: 500, message })).toEqual({ category: 'transient', message: 'HTTP 500' });
    });

    describe('a rate limit (429)', () => {
        it.each<[string, object, number | undefined]>([
            ['no delay', {}, undefined],
            ['a delay in ms', { retryAfter: 5000 }, 5000],
            ['a decimal delay', { retryAfter: 1.5 }, 1.5],
            ['a zero delay', { retryAfter: 0 }, 0],
            ['a negative delay', { retryAfter: -1 }, undefined],
            ['a delay as text', { retryAfter: '5000' }, 5000],
            ['a decimal delay as text', { retryAfter: '1.5' }, 1],
            ['a hexadecimal delay as text', { retryAfter: '0x10' }, 0],
            ['a header in seconds', { headers: { 'retry-after': '3' } }, 3000],
            ['a zero header', { headers: { 'retry-after': '0' } }, 0],
            ['a decimal header', { headers: { 'retry-after': '1.5' } }, 1000],
            ['a hexadecimal header', { headers: { 'retry-after': '0x10' } }, 0],
            ['a negative header', { headers: { 'retry-after': '-1' } }, undefined],
            ['a header that is no number', { headers: { 'retry-after': 'a' } }, undefined],
            ['a header that is no text', { headers: { 'retry-after': 3 } }, undefined],
            ['other headers only', { headers: { date: '3' } }, undefined],
            ['null headers', { headers: null }, undefined],
            ['headers as text', { headers: 'retry-after: 3' }, undefined],
            ['a zero delay and a header', { retryAfter: 0, headers: { 'retry-after': '7' } }, 0],
            ['a negative delay and a header', { retryAfter: -100, headers: { 'retry-after': '7' } }, undefined],
            ['an undefined delay and a header', { retryAfter: undefined, headers: { 'retry-after': '7' } }, 7000],
            ['a null delay and a header', { retryAfter: null, headers: { 'retry-after': '7' } }, 7000],
            ['a null delay', { retryAfter: null }, undefined],
        ])('reads %s', (_label, fields, retryAfterMs) => {
            expect(classifyHttpStatus({ status: 429, message: 'Slow down', ...fields })).toEqual({ category: 'rate_limited', retryAfterMs, message: 'Slow down' });
        });
    });
});
