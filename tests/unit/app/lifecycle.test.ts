/**
 * Tests for src/app/lifecycle.ts (P10): `registerSignalHandlers` (SIGINT/SIGTERM registered
 * once, idempotent on a repeated signal, bounded by a deadline+grace hard-exit timer) and
 * `createDiscordRecoveryHandler` (the Discord-reconnect recovery subscriber — P13b: the conductor
 * is the only path, so the one-shot `mode`/`botStateManager`/`bot` branch is gone).
 */
import { describe, test, expect, mock, jest, beforeEach, afterEach } from 'bun:test';
import { FakeClock } from '../../helpers/fake-clock';
import { registerSignalHandlers, createDiscordRecoveryHandler, launchApp } from '@/app/lifecycle';

/** A fake `process` cast to exactly the shape `registerSignalHandlers` depends on. */
interface FakeProcess extends Pick<NodeJS.Process, 'on' | 'off'> {
    emit(event: string): void
    listenerCount(event: string): number
}

/** A minimal fake `process` — just enough of `on`/`off` for registerSignalHandlers to drive. */
function makeFakeProcess(): FakeProcess {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    return {
        on: mock((event: string, handler: (...args: unknown[]) => void) => {
            const set = listeners.get(event) ?? new Set();
            set.add(handler);
            listeners.set(event, set);
        }),
        off: mock((event: string, handler: (...args: unknown[]) => void) => {
            listeners.get(event)?.delete(handler);
        }),
        emit(event: string): void {
            for(const handler of listeners.get(event) ?? []) {
                handler();
            }
        },
        listenerCount(event: string): number {
            return listeners.get(event)?.size ?? 0;
        },
    } as unknown as FakeProcess;
}

function makeFakeLogger(): { info: ReturnType<typeof mock>, warn: ReturnType<typeof mock>, error: ReturnType<typeof mock> } {
    return { info: mock(), warn: mock(), error: mock() };
}

describe('registerSignalHandlers', () => {
    // Every test here injects its own `exit` param, so registerSignalHandlers should never reach
    // the real `process.exit`. If a bug (or a surviving mutant) routes through it instead, this
    // stub turns that into a named test failure instead of silently killing the whole test run.
    beforeEach(() => {
        jest.spyOn(process, 'exit').mockImplementation(() => {
            throw new Error('real process.exit called');
        });
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('SIGINT calls stop once and exits 0 once stop resolves', async () => {
        const proc = makeFakeProcess();
        const clock = new FakeClock();
        const stop = mock(async () => undefined);
        const exit = mock(() => undefined);
        const logger = makeFakeLogger();

        registerSignalHandlers({ proc, stop, deadlineMs: 120_000, clock, logger, exit });

        proc.emit('SIGINT');
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        expect(stop).toHaveBeenCalledTimes(1);
        expect(exit).toHaveBeenCalledWith(0);
        expect(logger.info).toHaveBeenCalledWith({
            signal: 'SIGINT',
            msg:    'Received shutdown signal, shutting down gracefully...',
        });
    });

    test('SIGTERM calls stop once and exits 0 once stop resolves', async () => {
        const proc = makeFakeProcess();
        const clock = new FakeClock();
        const stop = mock(async () => undefined);
        const exit = mock(() => undefined);
        const logger = makeFakeLogger();

        registerSignalHandlers({ proc, stop, deadlineMs: 120_000, clock, logger, exit });

        proc.emit('SIGTERM');
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        expect(stop).toHaveBeenCalledTimes(1);
        expect(exit).toHaveBeenCalledWith(0);
        expect(logger.info).toHaveBeenCalledWith({
            signal: 'SIGTERM',
            msg:    'Received shutdown signal, shutting down gracefully...',
        });
    });

    test('a second signal received while shutdown is already in progress does not call stop again', async () => {
        const proc = makeFakeProcess();
        const clock = new FakeClock();
        let resolveStop: (() => void) | undefined;
        const stop = mock(() => new Promise<void>((resolve) => {
            resolveStop = resolve;
        }));
        const exit = mock(() => undefined);
        const logger = makeFakeLogger();

        registerSignalHandlers({ proc, stop, deadlineMs: 120_000, clock, logger, exit });

        proc.emit('SIGINT');
        await Promise.resolve();
        proc.emit('SIGTERM');
        await Promise.resolve();

        expect(stop).toHaveBeenCalledTimes(1);
        expect(exit).not.toHaveBeenCalled();
        expect(logger.info).toHaveBeenCalledWith({
            signal: 'SIGTERM',
            msg:    'Shutdown already in progress; ignoring signal',
        });

        resolveStop?.();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        expect(exit).toHaveBeenCalledTimes(1);
        expect(exit).toHaveBeenCalledWith(0);
    });

    test('exceeding deadlineMs + 10s while stop() is still pending forces exit(1)', async () => {
        const proc = makeFakeProcess();
        const clock = new FakeClock();
        const setTimer = mock(clock.setTimer);
        clock.setTimer = setTimer;
        const stop = mock(() => new Promise<void>(() => {
            // Never resolves — simulates a hung shutdown.
        }));
        const exit = mock(() => undefined);
        const logger = makeFakeLogger();

        registerSignalHandlers({ proc, stop, deadlineMs: 5000, clock, logger, exit });

        proc.emit('SIGINT');
        await Promise.resolve();

        expect(setTimer).toHaveBeenCalledWith(expect.any(Function), 15_000);

        clock.advance(14_999);
        await Promise.resolve();
        expect(exit).not.toHaveBeenCalled();

        clock.advance(1);
        await Promise.resolve();
        await Promise.resolve();

        expect(exit).toHaveBeenCalledWith(1);
        expect(logger.error).toHaveBeenCalledWith({
            signal:     'SIGINT',
            deadlineMs: 5000,
            msg:        'Shutdown exceeded its deadline; forcing exit',
        });
    });

    test('a rejecting stop() forces exit(1)', async () => {
        const proc = makeFakeProcess();
        const clock = new FakeClock();
        const stop = mock(() => Promise.reject(new Error('stop failed')));
        const exit = mock(() => undefined);
        const logger = makeFakeLogger();

        registerSignalHandlers({ proc, stop, deadlineMs: 120_000, clock, logger, exit });

        proc.emit('SIGINT');
        for(let i = 0; i < 10; i += 1) {
            // eslint-disable-next-line no-await-in-loop -- deterministic microtask-drain, not a real async loop
            await Promise.resolve();
        }

        expect(exit).toHaveBeenCalledWith(1);
        expect(clock.pending()).toBe(0);
        expect(logger.error).toHaveBeenCalledWith({
            error:  'stop failed',
            signal: 'SIGINT',
            msg:    'Shutdown failed',
        });
    });

    test('unregister removes both SIGINT and SIGTERM listeners', () => {
        const proc = makeFakeProcess();
        const clock = new FakeClock();
        const stop = mock(async () => undefined);
        const exit = mock(() => undefined);
        const logger = makeFakeLogger();

        const unregister = registerSignalHandlers({ proc, stop, deadlineMs: 120_000, clock, logger, exit });

        expect(proc.listenerCount('SIGINT')).toBe(1);
        expect(proc.listenerCount('SIGTERM')).toBe(1);

        unregister();

        expect(proc.listenerCount('SIGINT')).toBe(0);
        expect(proc.listenerCount('SIGTERM')).toBe(0);
    });

    test('a hard-exit timer that never fires (stop() settles first) is cleared, not left pending', async () => {
        const proc = makeFakeProcess();
        const clock = new FakeClock();
        const stop = mock(async () => undefined);
        const exit = mock(() => undefined);
        const logger = makeFakeLogger();

        registerSignalHandlers({ proc, stop, deadlineMs: 120_000, clock, logger, exit });

        proc.emit('SIGINT');
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        expect(exit).toHaveBeenCalledWith(0);
        expect(clock.pending()).toBe(0);
    });
});

describe('createDiscordRecoveryHandler', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('ignores a change for a service other than discord', async () => {
        const warmCache = mock(async () => undefined);
        const submitCatchUp = mock(async () => undefined);
        const handler = createDiscordRecoveryHandler({ warmCache, submitCatchUp, logger: makeFakeLogger() });

        handler({ service: 'email', newState: 'online' } as never);
        await Promise.resolve();

        expect(warmCache).not.toHaveBeenCalled();
    });

    test('ignores a discord change that is not "online"', async () => {
        const warmCache = mock(async () => undefined);
        const submitCatchUp = mock(async () => undefined);
        const handler = createDiscordRecoveryHandler({ warmCache, submitCatchUp, logger: makeFakeLogger() });

        handler({ service: 'discord', newState: 'offline' } as never);
        await Promise.resolve();

        expect(warmCache).not.toHaveBeenCalled();
    });

    test('warms the cache then submits a catch-up envelope through the conductor', async () => {
        const warmCache = mock(async () => undefined);
        const submitCatchUp = mock(async () => undefined);
        const handler = createDiscordRecoveryHandler({ warmCache, submitCatchUp, logger: makeFakeLogger() });

        handler({ service: 'discord', newState: 'online' } as never);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        expect(warmCache).toHaveBeenCalledTimes(1);
        expect(submitCatchUp).toHaveBeenCalledTimes(1);
        const warmOrder = warmCache.mock.invocationCallOrder[0];
        const submitOrder = submitCatchUp.mock.invocationCallOrder[0];
        expect(warmOrder).toBeLessThan(submitOrder);
    });

    test('a failure during recovery is caught and logged, never thrown', async () => {
        const warmCache = mock(async () => {
            throw new Error('cache warm failed');
        });
        const submitCatchUp = mock(async () => undefined);
        const logger = makeFakeLogger();
        const handler = createDiscordRecoveryHandler({ warmCache, submitCatchUp, logger });

        expect(() => {
            handler({ service: 'discord', newState: 'online' } as never);
        }).not.toThrow();
        await Promise.resolve();
        await Promise.resolve();

        expect(logger.warn).toHaveBeenCalledWith({
            error: 'cache warm failed',
            msg:   'Discord recovery phase failed',
        });
        expect(submitCatchUp).not.toHaveBeenCalled();
    });

    test('logs the string form of a non-Error failure', async () => {
        const warmCache = mock(async () => {
            throw 503;
        });
        const submitCatchUp = mock(async () => undefined);
        const logger = makeFakeLogger();
        const handler = createDiscordRecoveryHandler({ warmCache, submitCatchUp, logger });

        handler({ service: 'discord', newState: 'online' } as never);
        await Promise.resolve();
        await Promise.resolve();

        expect(logger.warn).toHaveBeenCalledWith({
            error: '503',
            msg:   'Discord recovery phase failed',
        });
    });

    test('catches and logs a catch-up submission failure', async () => {
        const warmCache = mock(async () => undefined);
        const submitCatchUp = mock(async () => {
            throw new Error('catch-up failed');
        });
        const logger = makeFakeLogger();
        const handler = createDiscordRecoveryHandler({ warmCache, submitCatchUp, logger });

        handler({ service: 'discord', newState: 'online' } as never);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();

        expect(logger.warn).toHaveBeenCalledWith({
            error: 'catch-up failed',
            msg:   'Discord recovery phase failed',
        });
    });
});

describe('launchApp', () => {
    const FATAL = 'Fatal: application failed to start';

    /** An application, with the logger and the exit of its launch, that records each step in `order`. */
    function makeLaunch() {
        const order: string[] = [];
        const step = (name: string) => mock(async () => {
            order.push(name);
        });
        const app = { start: step('start'), stop: step('stop') };
        const logger = { error: mock((entry: { error: string, stack?: string, msg: string }) => {
            order.push(entry.msg);
        }) };
        const exit = mock((code: number) => {
            order.push(`exit ${code}`);
        });
        return { order, app, logger, exit };
    }

    test('starts the application that it built, and leaves it running', async () => {
        const { order, app, logger, exit } = makeLaunch();

        await launchApp({ create: async () => app, logger, exit });

        expect(order).toEqual(['start']);
    });

    test.each([
        ['an Error', new Error('create failed'), 'create failed'],
        ['a reason that is not an Error', 'create refused', 'create refused'],
    ])('a build that fails with %s is logged and exits 1; there is nothing to stop', async (_name, failure, error) => {
        const { order, logger, exit } = makeLaunch();

        const create = mock().mockRejectedValue(failure);
        await launchApp({ create, logger, exit });

        expect(order).toEqual([FATAL, 'exit 1']);
        expect(logger.error).toHaveBeenCalledWith({ error, stack: failure instanceof Error ? failure.stack : undefined, msg: FATAL });
    });

    test('a failed start is stopped, and only then logged with its own reason and ended with exit code 1', async () => {
        const { order, app, logger, exit } = makeLaunch();
        const failure = new Error('start failed');
        const stopping = Promise.withResolvers<void>();
        app.start.mockRejectedValueOnce(failure);
        app.stop.mockImplementationOnce(() => stopping.promise);

        const launching = launchApp({ create: async () => app, logger, exit });
        for(let turn = 0; turn < 20; turn++) {
            // eslint-disable-next-line no-await-in-loop -- lets the launch run until it waits for the stop
            await Promise.resolve();
        }
        expect(app.stop).toHaveBeenCalledTimes(1);
        expect(order).toEqual([]);

        stopping.resolve();
        await launching;
        expect(order).toEqual([FATAL, 'exit 1']);
        expect(logger.error).toHaveBeenCalledWith({ error: 'start failed', stack: failure.stack, msg: FATAL });
    });

    test.each([
        ['an Error', new Error('close failed'), 'close failed'],
        ['a reason that is not an Error', 'close refused', 'close refused'],
    ])('a stop after a failed start that fails with %s is logged on its own, before the failure of the start', async (_name, stopFailure, error) => {
        const { app, logger, exit } = makeLaunch();
        const failure = new Error('start failed');
        app.start.mockRejectedValueOnce(failure);
        app.stop.mockRejectedValueOnce(stopFailure);

        await launchApp({ create: async () => app, logger, exit });

        expect(logger.error.mock.calls).toEqual([
            [{ error, msg: 'Stop after a failed start failed' }],
            [{ error: 'start failed', stack: failure.stack, msg: FATAL }],
        ]);
        expect(exit.mock.calls).toEqual([[1]]);
    });
});
