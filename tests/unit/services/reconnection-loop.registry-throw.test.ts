/**
 * A health registry that throws while the loop records an event (#236) must never wedge the
 * reconnection loop: the in-flight attempt slot is always released, the throw is logged, and the
 * next scheduled or triggered attempt runs normally.
 */
import { describe, test, expect, mock, jest, beforeEach, afterEach } from 'bun:test';
import { mockLogger } from '../../setup';
import { createReconnectionLoop } from '@/services/reconnection-loop';
import { listRunningReconnectionLoops } from '@/services/running-reconnection-loops';
import type { ServiceName } from '@/services/types';

const SERVICE: ServiceName = 'discord';

const DETERMINISTIC_POLICY = {
    baseDelayMs:       100,
    maxDelayMs:        10_000,
    backoffMultiplier: 2,
    jitterFraction:    0,
};

/** A registry sink that throws `error` for every event whose type is in `throwOn`, and records all calls. */
function makeThrowingSink(throwOn: string[], error: unknown = new Error('registry down')) {
    return mock((_service: ServiceName, event: { type: string }) => {
        if(throwOn.includes(event.type)) {
            throw error;
        }
    });
}

const runningServices = (): ServiceName[] => listRunningReconnectionLoops().map(entry => entry.service);

/** The event types a sink was called with, in order. */
function eventTypes(sink: ReturnType<typeof makeThrowingSink>): string[] {
    return sink.mock.calls.map(call => call[1].type);
}

async function flush(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
}

describe('createReconnectionLoop when the registry throws', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(0);
        mockLogger.error.mockClear();
    });

    afterEach(() => {
        jest.useRealTimers();
        mockLogger.error.mockImplementation((..._args: unknown[]) => mockLogger);
    });

    describe('while recording CONNECT_FAIL', () => {
        test('triggerNow() resolves false, logs the registry error, and a later triggerNow() starts a fresh attempt', async () => {
            const registryError = new Error('registry refused CONNECT_FAIL');
            const sendEvent = makeThrowingSink(['CONNECT_FAIL'], registryError);
            let attempts = 0;
            const connectFn = mock(async () => {
                attempts++;
                if(attempts === 1) {
                    throw new Error('offline');
                }
            });
            const loop = createReconnectionLoop({ service: SERVICE, registry: { sendEvent }, connectFn, policy: DETERMINISTIC_POLICY });

            expect(await loop.triggerNow()).toBe(false);

            expect(mockLogger.error).toHaveBeenCalledTimes(1);
            expect(mockLogger.error).toHaveBeenCalledWith(
                { err: registryError, service: SERVICE, eventType: 'CONNECT_FAIL' },
                'Failed to record reconnection event in the health registry'
            );

            expect(await loop.triggerNow()).toBe(true);
            expect(connectFn).toHaveBeenCalledTimes(2);
            expect(eventTypes(sendEvent)).toEqual(['RECONNECT_ATTEMPT', 'CONNECT_FAIL', 'RECONNECT_ATTEMPT', 'CONNECT_SUCCESS']);
        });

        test('a started loop still arms its retry timer and the retry runs', async () => {
            const sendEvent = makeThrowingSink(['CONNECT_FAIL']);
            let attempts = 0;
            const connectFn = mock(async () => {
                attempts++;
                if(attempts === 1) {
                    throw new Error('offline');
                }
            });
            const loop = createReconnectionLoop({ service: SERVICE, registry: { sendEvent }, connectFn, policy: DETERMINISTIC_POLICY });

            loop.start();
            await flush();

            expect(connectFn).toHaveBeenCalledTimes(1);
            expect(loop.isRunning()).toBe(true);
            expect(jest.getTimerCount()).toBe(1);

            jest.advanceTimersByTime(99);
            expect(connectFn).toHaveBeenCalledTimes(1);
            jest.advanceTimersByTime(1);
            await flush();

            expect(connectFn).toHaveBeenCalledTimes(2);
            expect(eventTypes(sendEvent)).toEqual(['RECONNECT_ATTEMPT', 'CONNECT_FAIL', 'RECONNECT_ATTEMPT', 'CONNECT_SUCCESS']);
            expect(loop.isRunning()).toBe(false);
        });

        test('a stopped loop whose failure cannot be recorded schedules no retry', async () => {
            const sendEvent = makeThrowingSink(['CONNECT_FAIL']);
            const connectFn = mock(async () => {
                throw new Error('offline');
            });
            const loop = createReconnectionLoop({ service: SERVICE, registry: { sendEvent }, connectFn, policy: DETERMINISTIC_POLICY });

            expect(await loop.triggerNow()).toBe(false);

            expect(jest.getTimerCount()).toBe(0);
        });

        test('restart() engages after a started loop\'s failed attempt could not be recorded', async () => {
            const sendEvent = makeThrowingSink(['CONNECT_FAIL']);
            let attempts = 0;
            const connectFn = mock(async () => {
                attempts++;
                if(attempts === 1) {
                    throw new Error('offline');
                }
            });
            const loop = createReconnectionLoop({ service: SERVICE, registry: { sendEvent }, connectFn, policy: DETERMINISTIC_POLICY });

            loop.start();
            await flush();
            // The failed attempt released its slot, so restart() (which no-ops while an attempt is in flight) engages.
            loop.restart();
            await flush();

            expect(connectFn).toHaveBeenCalledTimes(2);
            expect(loop.isRunning()).toBe(false);
        });

        test('a non-Error value thrown by the registry is logged as given', async () => {
            const sendEvent = makeThrowingSink(['CONNECT_FAIL'], 'plain string refusal');
            const connectFn = mock(async () => {
                throw new Error('offline');
            });
            const loop = createReconnectionLoop({ service: SERVICE, registry: { sendEvent }, connectFn, policy: DETERMINISTIC_POLICY });

            expect(await loop.triggerNow()).toBe(false);

            expect(mockLogger.error).toHaveBeenCalledWith(
                { err: 'plain string refusal', service: SERVICE, eventType: 'CONNECT_FAIL' },
                'Failed to record reconnection event in the health registry'
            );
        });
    });

    describe('while recording CONNECT_SUCCESS', () => {
        test('the connect still counts as a success: resolves true, no retry, no CONNECT_FAIL, error logged', async () => {
            const registryError = new Error('registry refused CONNECT_SUCCESS');
            const sendEvent = makeThrowingSink(['CONNECT_SUCCESS'], registryError);
            const connectFn = mock(async () => undefined);
            const loop = createReconnectionLoop({ service: SERVICE, registry: { sendEvent }, connectFn, policy: DETERMINISTIC_POLICY });

            loop.start();
            expect(runningServices()).toEqual([SERVICE]);
            await flush();

            expect(connectFn).toHaveBeenCalledTimes(1);
            expect(eventTypes(sendEvent)).toEqual(['RECONNECT_ATTEMPT', 'CONNECT_SUCCESS']);
            expect(loop.isRunning()).toBe(false);
            expect(runningServices()).toEqual([]);
            expect(jest.getTimerCount()).toBe(0);
            expect(mockLogger.error).toHaveBeenCalledTimes(1);
            expect(mockLogger.error).toHaveBeenCalledWith(
                { err: registryError, service: SERVICE, eventType: 'CONNECT_SUCCESS' },
                'Failed to record reconnection event in the health registry'
            );
        });

        test('triggerNow() resolves true and a later restart() starts a fresh attempt', async () => {
            const sendEvent = makeThrowingSink(['CONNECT_SUCCESS']);
            const connectFn = mock(async () => undefined);
            const loop = createReconnectionLoop({ service: SERVICE, registry: { sendEvent }, connectFn, policy: DETERMINISTIC_POLICY });

            loop.start();
            await flush();
            loop.restart();
            await flush();

            expect(connectFn).toHaveBeenCalledTimes(2);
            expect(await loop.triggerNow()).toBe(true);
            expect(connectFn).toHaveBeenCalledTimes(3);
        });
    });

    describe('while recording RECONNECT_ATTEMPT', () => {
        test('start() does not throw and still attempts the connect', async () => {
            const registryError = new Error('registry refused RECONNECT_ATTEMPT');
            const sendEvent = makeThrowingSink(['RECONNECT_ATTEMPT'], registryError);
            const connectFn = mock(async () => undefined);
            const loop = createReconnectionLoop({ service: SERVICE, registry: { sendEvent }, connectFn, policy: DETERMINISTIC_POLICY });

            expect(() => {
                loop.start();
            }).not.toThrow();
            await flush();

            expect(connectFn).toHaveBeenCalledTimes(1);
            expect(mockLogger.error).toHaveBeenCalledWith(
                { err: registryError, service: SERVICE, eventType: 'RECONNECT_ATTEMPT' },
                'Failed to record reconnection event in the health registry'
            );
        });

        test('triggerNow() still attempts the connect and resolves with its result', async () => {
            const sendEvent = makeThrowingSink(['RECONNECT_ATTEMPT']);
            const connectFn = mock(async () => undefined);
            const loop = createReconnectionLoop({ service: SERVICE, registry: { sendEvent }, connectFn, policy: DETERMINISTIC_POLICY });

            expect(await loop.triggerNow()).toBe(true);

            expect(connectFn).toHaveBeenCalledTimes(1);
            expect(mockLogger.error).toHaveBeenCalledTimes(1);
        });

        test('restart() does not throw and still attempts the connect', async () => {
            const sendEvent = makeThrowingSink([]);
            const connectFn = mock(async () => undefined);
            const loop = createReconnectionLoop({ service: SERVICE, registry: { sendEvent }, connectFn, policy: DETERMINISTIC_POLICY });
            loop.start();
            await flush();
            sendEvent.mockImplementation((_service, event) => {
                if(event.type === 'RECONNECT_ATTEMPT') {
                    throw new Error('registry refused RECONNECT_ATTEMPT');
                }
            });

            expect(() => {
                loop.restart();
            }).not.toThrow();
            await flush();

            expect(connectFn).toHaveBeenCalledTimes(2);
            expect(mockLogger.error).toHaveBeenCalledTimes(1);
        });

        test('the retry timer callback does not throw out of the timer and still attempts the connect', async () => {
            const sendEvent = makeThrowingSink([]);
            let attempts = 0;
            const connectFn = mock(async () => {
                attempts++;
                if(attempts === 1) {
                    throw new Error('offline');
                }
            });
            const loop = createReconnectionLoop({ service: SERVICE, registry: { sendEvent }, connectFn, policy: DETERMINISTIC_POLICY });
            loop.start();
            await flush();
            sendEvent.mockImplementation((_service, event) => {
                if(event.type === 'RECONNECT_ATTEMPT') {
                    throw new Error('registry refused RECONNECT_ATTEMPT');
                }
            });

            expect(() => {
                jest.advanceTimersByTime(100);
            }).not.toThrow();
            await flush();

            expect(connectFn).toHaveBeenCalledTimes(2);
            expect(mockLogger.error).toHaveBeenCalledTimes(1);
            expect(loop.isRunning()).toBe(false);
        });
    });

    describe('when the logger throws while reporting a registry failure', () => {
        const LOG_MESSAGE = 'Failed to record reconnection event in the health registry';

        function breakLogger(): void {
            mockLogger.error.mockImplementation((..._args: unknown[]) => {
                throw new Error('logger down');
            });
        }

        test('start() does not throw and still attempts the connect', async () => {
            const registryError = new Error('registry refused RECONNECT_ATTEMPT');
            const sendEvent = makeThrowingSink(['RECONNECT_ATTEMPT'], registryError);
            const connectFn = mock(async () => undefined);
            const loop = createReconnectionLoop({ service: SERVICE, registry: { sendEvent }, connectFn, policy: DETERMINISTIC_POLICY });
            breakLogger();

            expect(() => {
                loop.start();
            }).not.toThrow();
            await flush();

            expect(connectFn).toHaveBeenCalledTimes(1);
            expect(eventTypes(sendEvent)).toEqual(['RECONNECT_ATTEMPT', 'CONNECT_SUCCESS']);
            expect(mockLogger.error).toHaveBeenCalledTimes(1);
            expect(mockLogger.error).toHaveBeenCalledWith(
                { err: registryError, service: SERVICE, eventType: 'RECONNECT_ATTEMPT' },
                LOG_MESSAGE
            );
        });

        test('the retry timer callback does not throw out of the timer and still attempts the connect', async () => {
            const sendEvent = makeThrowingSink([]);
            let attempts = 0;
            const connectFn = mock(async () => {
                attempts++;
                if(attempts === 1) {
                    throw new Error('offline');
                }
            });
            const loop = createReconnectionLoop({ service: SERVICE, registry: { sendEvent }, connectFn, policy: DETERMINISTIC_POLICY });
            loop.start();
            await flush();
            const registryError = new Error('registry refused RECONNECT_ATTEMPT');
            sendEvent.mockImplementation((_service, event) => {
                if(event.type === 'RECONNECT_ATTEMPT') {
                    throw registryError;
                }
            });
            breakLogger();

            expect(() => {
                jest.advanceTimersByTime(100);
            }).not.toThrow();
            await flush();

            expect(connectFn).toHaveBeenCalledTimes(2);
            expect(loop.isRunning()).toBe(false);
            expect(mockLogger.error).toHaveBeenCalledTimes(1);
            expect(mockLogger.error).toHaveBeenCalledWith(
                { err: registryError, service: SERVICE, eventType: 'RECONNECT_ATTEMPT' },
                LOG_MESSAGE
            );
        });

        test('a success that cannot be recorded or logged still counts: the loop auto-stops and a later restart() reconnects', async () => {
            const registryError = new Error('registry refused CONNECT_SUCCESS');
            const sendEvent = makeThrowingSink(['CONNECT_SUCCESS'], registryError);
            const connectFn = mock(async () => undefined);
            const loop = createReconnectionLoop({ service: SERVICE, registry: { sendEvent }, connectFn, policy: DETERMINISTIC_POLICY });
            breakLogger();

            loop.start();
            await flush();

            expect(loop.isRunning()).toBe(false);
            expect(runningServices()).toEqual([]);
            expect(mockLogger.error).toHaveBeenCalledTimes(1);
            expect(mockLogger.error).toHaveBeenCalledWith(
                { err: registryError, service: SERVICE, eventType: 'CONNECT_SUCCESS' },
                LOG_MESSAGE
            );

            loop.restart();
            await flush();
            expect(connectFn).toHaveBeenCalledTimes(2);
        });

        test('a failure that cannot be recorded or logged resolves false, and a later triggerNow() starts a fresh attempt', async () => {
            const registryError = new Error('registry refused CONNECT_FAIL');
            const sendEvent = makeThrowingSink(['CONNECT_FAIL'], registryError);
            const connectFn = mock(async () => {
                throw new Error('offline');
            });
            const loop = createReconnectionLoop({ service: SERVICE, registry: { sendEvent }, connectFn, policy: DETERMINISTIC_POLICY });
            breakLogger();

            expect(await loop.triggerNow()).toBe(false);
            expect(mockLogger.error).toHaveBeenCalledTimes(1);
            expect(mockLogger.error).toHaveBeenCalledWith(
                { err: registryError, service: SERVICE, eventType: 'CONNECT_FAIL' },
                LOG_MESSAGE
            );

            expect(await loop.triggerNow()).toBe(false);
            expect(connectFn).toHaveBeenCalledTimes(2);
        });

        test('a started loop whose failure cannot be recorded or logged still arms its retry timer and retries', async () => {
            const sendEvent = makeThrowingSink(['CONNECT_FAIL']);
            let attempts = 0;
            const connectFn = mock(async () => {
                attempts++;
                if(attempts === 1) {
                    throw new Error('offline');
                }
            });
            const loop = createReconnectionLoop({ service: SERVICE, registry: { sendEvent }, connectFn, policy: DETERMINISTIC_POLICY });
            breakLogger();

            loop.start();
            await flush();

            expect(loop.isRunning()).toBe(true);
            expect(jest.getTimerCount()).toBe(1);

            jest.advanceTimersByTime(100);
            await flush();

            expect(connectFn).toHaveBeenCalledTimes(2);
            expect(loop.isRunning()).toBe(false);
        });
    });
});
