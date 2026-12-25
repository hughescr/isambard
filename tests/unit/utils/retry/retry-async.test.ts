import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import { retryAsync } from '../../../../src/utils/retry/retry-async';
import type { ErrorClassifier, RetryDeps, RetryPolicy } from '../../../../src/utils/retry/types';

describe.sequential('retryAsync', () => {
    let sleepMock: ReturnType<typeof mock>;
    let deps: Partial<RetryDeps>;

    const defaultPolicy: RetryPolicy = {
        maxAttempts:       3,
        baseDelayMs:       1000,
        maxDelayMs:        30_000,
        backoffMultiplier: 2,
        jitterFraction:    0.1,
    };

    beforeEach(() => {
        jest.useFakeTimers();
        sleepMock = mock((ms: number) => {
            jest.advanceTimersByTime(ms);
            return Promise.resolve();
        });
        deps = { sleep: sleepMock };
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    describe('Successful operations', () => {
        it('should return result immediately on first successful attempt', async () => {
            const operation = mock(() => Promise.resolve('success'));
            const classifier = mock<ErrorClassifier>(() => ({ category: 'transient', message: 'Error' }));

            const result = await retryAsync(operation, { policy: defaultPolicy, classifier, deps });

            expect(result).toBe('success');
            expect(operation).toHaveBeenCalledTimes(1);
            expect(classifier).not.toHaveBeenCalled();
            expect(sleepMock).not.toHaveBeenCalled();
        });

        it('should return result on second attempt after transient error', async () => {
            let callCount = 0;
            const operation = mock(() => {
                callCount++;
                if(callCount === 1) {
                    return Promise.reject(new Error('Transient error'));
                }
                return Promise.resolve('success');
            });

            const classifier = mock<ErrorClassifier>(() => ({ category: 'transient', message: 'Transient error' }));

            const result = await retryAsync(operation, { policy: defaultPolicy, classifier, deps });

            expect(result).toBe('success');
            expect(operation).toHaveBeenCalledTimes(2);
            expect(classifier).toHaveBeenCalledTimes(1);
            expect(sleepMock).toHaveBeenCalledTimes(1);
        });

        it('should return result on third attempt after multiple transient errors', async () => {
            let callCount = 0;
            const operation = mock(() => {
                callCount++;
                if(callCount < 3) {
                    return Promise.reject(new Error('Transient error'));
                }
                return Promise.resolve('success');
            });

            const classifier = mock<ErrorClassifier>(() => ({ category: 'transient', message: 'Transient error' }));

            const result = await retryAsync(operation, { policy: defaultPolicy, classifier, deps });

            expect(result).toBe('success');
            expect(operation).toHaveBeenCalledTimes(3);
            expect(classifier).toHaveBeenCalledTimes(2);
            expect(sleepMock).toHaveBeenCalledTimes(2);
        });
    });

    describe('Permanent errors', () => {
        it('propagates the original error without reading the diagnostic message', async () => {
            const error = new Error('Permanent error');
            const readMessage = mock(() => error.message);
            const classifier: ErrorClassifier = () => ({
                category: 'permanent',
                get message() { return readMessage(); },
            });

            await expect(retryAsync(() => Promise.reject(error), { classifier, deps })).rejects.toBe(error);
            expect(readMessage).not.toHaveBeenCalled();
        });

        it('should throw immediately on permanent error without retrying', async () => {
            const error = new Error('Permanent error');
            const operation = mock(() => Promise.reject(error));
            const classifier = mock<ErrorClassifier>(() => ({ category: 'permanent', message: 'Permanent error' }));

            await expect(retryAsync(operation, { policy: defaultPolicy, classifier, deps })).rejects.toThrow('Permanent error');

            expect(operation).toHaveBeenCalledTimes(1);
            expect(classifier).toHaveBeenCalledTimes(1);
            expect(sleepMock).not.toHaveBeenCalled();
        });

        it('should throw permanent error after initial transient errors', async () => {
            let callCount = 0;
            const transientError = new Error('Transient error');
            const permanentError = new Error('Permanent error');

            const operation = mock(() => {
                callCount++;
                if(callCount === 1) {
                    return Promise.reject(transientError);
                }
                return Promise.reject(permanentError);
            });

            const classifier = mock<ErrorClassifier>((error: unknown) => {
                if(error === transientError) {
                    return { category: 'transient', message: 'Transient error' };
                }
                return { category: 'permanent', message: 'Permanent error' };
            });

            await expect(retryAsync(operation, { policy: defaultPolicy, classifier, deps })).rejects.toThrow('Permanent error');

            expect(operation).toHaveBeenCalledTimes(2);
            expect(classifier).toHaveBeenCalledTimes(2);
            expect(sleepMock).toHaveBeenCalledTimes(1);
        });
    });

    describe('Rate limiting', () => {
        it('should respect retryAfterMs when it exceeds exponential backoff', async () => {
            let callCount = 0;
            const operation = mock(() => {
                callCount++;
                if(callCount === 1) {
                    return Promise.reject(new Error('Rate limited'));
                }
                return Promise.resolve('success');
            });

            // retryAfterMs=5000 > backoff for attempt 1 (base 1000ms * 1 = ~1000ms), so server hint wins
            const classifier = mock<ErrorClassifier>(() => ({
                category:     'rate_limited',
                message:      'Rate limited',
                retryAfterMs: 5000,
            }));

            const result = await retryAsync(operation, { policy: defaultPolicy, classifier, deps });

            expect(result).toBe('success');
            expect(sleepMock).toHaveBeenCalledWith(5000); // Server hint (5000) > backoff (~1000) → use server hint
        });

        it('should use exponential backoff when retryAfterMs is absent', async () => {
            let callCount = 0;
            const operation = mock(() => {
                callCount++;
                if(callCount === 1) {
                    return Promise.reject(new Error('Rate limited'));
                }
                return Promise.resolve('success');
            });

            const classifier = mock<ErrorClassifier>(() => ({
                category: 'rate_limited',
                message:  'Rate limited',
            }));

            const result = await retryAsync(operation, { policy: defaultPolicy, classifier, deps });

            expect(result).toBe('success');
            // Should use exponential backoff (1000ms base, attempt 1)
            expect(sleepMock).toHaveBeenCalled();
            const sleepDuration = sleepMock.mock.calls[0][0];
            expect(sleepDuration).toBeGreaterThanOrEqual(900); // Min with jitter
            expect(sleepDuration).toBeLessThanOrEqual(1100); // Max with jitter
        });

        it('should use exponential backoff when retryAfterMs is less than computed backoff', async () => {
            let callCount = 0;
            const operation = mock(() => {
                callCount++;
                if(callCount === 1) {
                    return Promise.reject(new Error('Rate limited'));
                }
                return Promise.resolve('success');
            });

            // retryAfterMs=10ms < backoff for attempt 1 (base 1000ms), so backoff wins
            const classifier = mock<ErrorClassifier>(() => ({
                category:     'rate_limited',
                message:      'Rate limited',
                retryAfterMs: 10,
            }));

            const result = await retryAsync(operation, { policy: defaultPolicy, classifier, deps });

            expect(result).toBe('success');
            // Must use the exponential backoff (~1000ms), not the server hint (10ms)
            const sleepDuration = sleepMock.mock.calls[0][0];
            expect(sleepDuration).toBeGreaterThanOrEqual(900); // Exponential backoff floor with jitter
            expect(sleepDuration).toBeLessThanOrEqual(1100); // Exponential backoff ceiling with jitter
        });

        it('should use exponential backoff when retryAfterMs is zero (clock-skew / rolled-over window)', async () => {
            let callCount = 0;
            const operation = mock(() => {
                callCount++;
                if(callCount === 1) {
                    return Promise.reject(new Error('Rate limited'));
                }
                return Promise.resolve('success');
            });

            // retryAfterMs=0 — server hint is useless; backoff must take over
            const classifier = mock<ErrorClassifier>(() => ({
                category:     'rate_limited',
                message:      'Rate limited',
                retryAfterMs: 0,
            }));

            const result = await retryAsync(operation, { policy: defaultPolicy, classifier, deps });

            expect(result).toBe('success');
            // With max(0, backoff), the sleep must be the exponential value, not 0
            const sleepDuration = sleepMock.mock.calls[0][0];
            expect(sleepDuration).toBeGreaterThanOrEqual(900);
            expect(sleepDuration).toBeLessThanOrEqual(1100);
        });
    });

    describe('Max attempts exhausted', () => {
        it('should throw after maxAttempts transient errors', async () => {
            const error = new Error('Transient error');
            const operation = mock(() => Promise.reject(error));
            const classifier = mock<ErrorClassifier>(() => ({ category: 'transient', message: 'Transient error' }));

            await expect(retryAsync(operation, { policy: defaultPolicy, classifier, deps })).rejects.toThrow('Transient error');

            expect(operation).toHaveBeenCalledTimes(3); // maxAttempts
            expect(classifier).toHaveBeenCalledTimes(3);
            expect(sleepMock).toHaveBeenCalledTimes(2); // Between attempts
        });

        it('should throw original error on final attempt', async () => {
            const originalError = new Error('Original error message');
            const operation = mock(() => Promise.reject(originalError));
            const classifier = mock<ErrorClassifier>(() => ({ category: 'transient', message: 'Transient error' }));

            await expect(retryAsync(operation, { policy: defaultPolicy, classifier, deps })).rejects.toThrow('Original error message');
        });
    });

    describe('Delay calculation', () => {
        it('should apply exponential backoff between retries', async () => {
            let callCount = 0;
            const operation = mock(() => {
                callCount++;
                if(callCount < 3) {
                    return Promise.reject(new Error('Transient error'));
                }
                return Promise.resolve('success');
            });

            const classifier = mock<ErrorClassifier>(() => ({ category: 'transient', message: 'Transient error' }));

            await retryAsync(operation, { policy: defaultPolicy, classifier, deps });

            expect(sleepMock).toHaveBeenCalledTimes(2);

            // First retry delay (attempt 1): base 1000ms with jitter
            const firstDelay = sleepMock.mock.calls[0][0];
            expect(firstDelay).toBeGreaterThanOrEqual(900);
            expect(firstDelay).toBeLessThanOrEqual(1100);

            // Second retry delay (attempt 2): base 2000ms with jitter
            const secondDelay = sleepMock.mock.calls[1][0];
            expect(secondDelay).toBeGreaterThanOrEqual(1800);
            expect(secondDelay).toBeLessThanOrEqual(2200);
        });

        it('should cap delay at maxDelayMs', async () => {
            const policy: RetryPolicy = {
                ...defaultPolicy,
                maxAttempts: 10,
                maxDelayMs:  5000,
            };

            let callCount = 0;
            const operation = mock(() => {
                callCount++;
                if(callCount < 5) {
                    return Promise.reject(new Error('Transient error'));
                }
                return Promise.resolve('success');
            });

            const classifier = mock<ErrorClassifier>(() => ({ category: 'transient', message: 'Transient error' }));

            await retryAsync(operation, { policy, classifier, deps });

            // Four failures before the success means four sleeps, and every one of them is capped
            expect(sleepMock.mock.calls).toHaveLength(4);
            for(const call of sleepMock.mock.calls) {
                const delay = call[0];
                expect(delay).toBeLessThanOrEqual(5000);
            }
        });
    });

    describe('Edge cases', () => {
        it('should handle operation returning undefined', async () => {
            const operation = mock(() => Promise.resolve(undefined));
            const classifier = mock<ErrorClassifier>(() => ({ category: 'transient', message: 'Error' }));

            await retryAsync(operation, { policy: defaultPolicy, classifier, deps });

            expect(operation).toHaveBeenCalledTimes(1);
        });

        it('should handle operation returning null', async () => {
            const operation = mock(() => Promise.resolve(null));
            const classifier = mock<ErrorClassifier>(() => ({ category: 'transient', message: 'Error' }));

            const result = await retryAsync(operation, { policy: defaultPolicy, classifier, deps });

            expect(result).toBeNull();
            expect(operation).toHaveBeenCalledTimes(1);
        });

        it('should handle maxAttempts of 1', async () => {
            const policy: RetryPolicy = { ...defaultPolicy, maxAttempts: 1 };
            const operation = mock(() => Promise.reject(new Error('Error')));
            const classifier = mock<ErrorClassifier>(() => ({ category: 'transient', message: 'Error' }));

            await expect(retryAsync(operation, { policy, classifier, deps })).rejects.toThrow();

            expect(operation).toHaveBeenCalledTimes(1);
            expect(sleepMock).not.toHaveBeenCalled(); // No retries
        });
    });

    describe('Mutation testing: attempt counting', () => {
        it('should make exactly maxAttempts attempts with different maxAttempts value', async () => {
            const operation = mock(() => Promise.reject(new Error('always fails')));
            const classifier = mock<ErrorClassifier>(() => ({ category: 'transient', message: 'always fails' }));

            await expect(retryAsync(operation, {
                policy: { ...defaultPolicy, maxAttempts: 5 },
                classifier,
                deps,
            })).rejects.toThrow();

            // Exactly 5 attempts (verifies loop boundary)
            expect(operation).toHaveBeenCalledTimes(5);
        });
    });

    describe('Mutation testing: loop boundary conditions', () => {
        it('should respect loop boundary exactly at maxAttempts', async () => {
            const operation = mock(() => Promise.reject(new Error('always fails')));
            const classifier = mock<ErrorClassifier>(() => ({ category: 'transient', message: 'always fails' }));

            // Test with maxAttempts = 1 (boundary case)
            await expect(retryAsync(operation, {
                policy: { ...defaultPolicy, maxAttempts: 1 },
                classifier,
                deps,
            })).rejects.toThrow();

            expect(operation).toHaveBeenCalledTimes(1);

            // Reset for next test
            operation.mockClear();

            // Test with maxAttempts = 2 (verifies <= vs < boundary)
            await expect(retryAsync(operation, {
                policy: { ...defaultPolicy, maxAttempts: 2 },
                classifier,
                deps,
            })).rejects.toThrow();

            expect(operation).toHaveBeenCalledTimes(2);
        });

        it('should stop exactly at maxAttempts and not continue', async () => {
            let callCount = 0;
            const operation = mock(() => {
                callCount++;
                return Promise.reject(new Error('always fails'));
            });

            const classifier = mock<ErrorClassifier>(() => ({ category: 'transient', message: 'always fails' }));

            await expect(retryAsync(operation, {
                policy: { ...defaultPolicy, maxAttempts: 4 },
                classifier,
                deps,
            })).rejects.toThrow();

            // Exactly 4, not 3 or 5 (kills <= vs < mutations)
            expect(operation).toHaveBeenCalledTimes(4);
            expect(callCount).toBe(4);
        });
    });

    describe('Mutation testing: awaited backoff sleep', () => {
        it('should propagate a rejection from the sleep dep instead of retrying immediately', async () => {
            const sleepError = new Error('sleep failed');
            const operation = mock(() => Promise.reject(new Error('transient failure')));
            const classifier = mock<ErrorClassifier>(() => ({ category: 'transient', message: 'transient failure' }));
            const failingSleep = mock(() => Promise.reject(sleepError));

            await expect(retryAsync(operation, {
                policy: defaultPolicy,
                classifier,
                deps:   { ...deps, sleep: failingSleep },
            })).rejects.toThrow('sleep failed');

            // A dropped `await` would swallow the sleep failure and start the next attempt immediately.
            expect(operation).toHaveBeenCalledTimes(1);
            expect(failingSleep).toHaveBeenCalledTimes(1);
        });
    });

    describe('Default behavior', () => {
        it('should use default policy when not provided', async () => {
            const operation = mock(() => Promise.resolve('success'));
            const classifier = mock<ErrorClassifier>(() => ({ category: 'transient', message: 'Error' }));

            const result = await retryAsync(operation, { classifier, deps });

            expect(result).toBe('success');
        });

        it('should use default classifier when not provided', async () => {
            const operation = mock(() => Promise.resolve('success'));

            const result = await retryAsync(operation, { deps });

            expect(result).toBe('success');
        });
    });
});

// Separate test suite for real timers (no beforeEach/afterEach conflicts)
describe('retryAsync with real timers', () => {
    it('should use default deps when not provided', async () => {
        const operation = mock(() => Promise.resolve('success'));
        const classifier = mock<ErrorClassifier>(() => ({ category: 'transient', message: 'Error' }));

        const result = await retryAsync(operation, { classifier });

        expect(result).toBe('success');
    });
});
