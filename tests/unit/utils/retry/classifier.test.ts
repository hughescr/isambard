import { describe, expect, it } from 'bun:test';
import { defaultClassifier, classifyNetworkError } from '../../../../src/utils/retry/classifier';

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

        it.each(['', { toString: () => 'ETIMEDOUT' }])('does not coerce unrecognized codes (case %#)', (code) => {
            expect(classifyNetworkError({ code, message: 'Not a network error' })).toBeUndefined();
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
    });
});
