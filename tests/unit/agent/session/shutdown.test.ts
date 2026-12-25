/**
 * Tests for the cross-session shutdown orchestrator (P10).
 *
 * @module tests/unit/agent/session/shutdown
 */
import { describe, it, expect, mock } from 'bun:test';
import { FakeClock } from '../../../helpers/fake-clock';
import { createShutdown, type ShutdownSession } from '@/agent/session/shutdown';

/** Flushes enough microtask ticks for `run()`'s internal promise chain (past `await stopIngress()`) to reach its `clock.setTimer` calls. */
async function flush(): Promise<void> {
    for(let i = 0; i < 5; i += 1) {
        // eslint-disable-next-line no-await-in-loop -- deterministic microtask-drain helper used only in tests, not a real async loop
        await Promise.resolve();
    }
}

/** A deferred promise, for scripting a fake session's `shutdown()` resolution from the test body. */
function deferred<T>(): { promise: Promise<T>, resolve: (value: T) => void, reject: (reason: unknown) => void } {
    let resolveFn!: (value: T) => void;
    let rejectFn!: (reason: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
        resolveFn = resolve;
        rejectFn = reject;
    });
    return { promise, resolve: resolveFn, reject: rejectFn };
}

describe('createShutdown', () => {
    function makeLogger(): { info: ReturnType<typeof mock>, warn: ReturnType<typeof mock>, error: ReturnType<typeof mock> } {
        return { info: mock(), warn: mock(), error: mock() };
    }

    it('stops ingress before any session shutdown is called', async () => {
        const clock = new FakeClock();
        const callLog: string[] = [];
        const stopIngress = mock(() => {
            callLog.push('stopIngress');
        });
        const session: ShutdownSession = {
            name:     'conversation',
            shutdown: mock(async () => {
                callLog.push('session:conversation');
            }),
        };

        const shutdown = createShutdown({
            sessions: [session], stopIngress, clock, turnWaitMs: 1000, deadlineMs: 5000, logger: makeLogger(),
        });

        await shutdown.run();

        expect(callLog).toEqual(['stopIngress', 'session:conversation']);
    });

    it('logs exact ingress-stop success payload after stopIngress resolves', async () => {
        const clock = new FakeClock();
        const logger = makeLogger();

        await createShutdown({
            sessions: [], stopIngress: async () => undefined, clock, turnWaitMs: 1000, deadlineMs: 5000, logger,
        }).run();

        expect(logger.info).toHaveBeenNthCalledWith(1, { msg: 'Shutdown: ingress stopped' });
    });

    it('calls every session\'s own shutdown concurrently with the configured turnWaitMs/deadlineMs', async () => {
        const clock = new FakeClock();
        const conversationDeferred = deferred<void>();
        const perchDeferred = deferred<void>();
        const conversationShutdown = mock(() => conversationDeferred.promise);
        const perchShutdown = mock(() => perchDeferred.promise);
        const logger = makeLogger();
        const sessions: ShutdownSession[] = [
            { name: 'conversation', shutdown: conversationShutdown },
            { name: 'perch', shutdown: perchShutdown },
        ];

        const shutdown = createShutdown({
            sessions, stopIngress: () => undefined, clock, turnWaitMs: 1000, deadlineMs: 5000, logger,
        });

        const runPromise = shutdown.run();
        await flush();

        // Both sessions' shutdown() are called before either has resolved — proves concurrency,
        // not a sequential await of one before starting the other.
        expect(conversationShutdown).toHaveBeenCalledWith({ turnWaitMs: 1000, deadlineMs: 5000 });
        expect(perchShutdown).toHaveBeenCalledWith({ turnWaitMs: 1000, deadlineMs: 5000 });

        conversationDeferred.resolve();
        perchDeferred.resolve();
        const result = await runPromise;

        expect(result).toEqual({ forced: false });
        expect(clock.pending()).toBe(0);
        expect(logger.info).toHaveBeenCalledWith({ forced: false, sessionCount: 2, msg: 'Shutdown sequence complete' });
    });

    it('waits for the producers after every session has settled', async () => {
        const clock = new FakeClock();
        const producers = deferred<void>();
        const callLog: string[] = [];
        const session: ShutdownSession = {
            name:     'conversation',
            shutdown: async () => {
                callLog.push('session:shutdown');
            },
        };
        const joinProducers = mock(() => {
            callLog.push('producers:join');
            return producers.promise;
        });
        const shutdown = createShutdown({
            sessions: [session], joinProducers, stopIngress: () => undefined, clock, turnWaitMs: 1000, deadlineMs: 5000, logger: makeLogger(),
        });

        const run = shutdown.run().then(() => callLog.push('done'));
        await flush();
        expect(callLog).toEqual(['session:shutdown', 'producers:join']);

        producers.resolve();
        await run;
        expect(callLog).toEqual(['session:shutdown', 'producers:join', 'done']);
    });

    it('waits for the remaining sessions and then for the producers when one session shutdown rejects', async () => {
        const clock = new FakeClock();
        const joinProducers = mock(async () => undefined);
        const rejected = deferred<void>();
        const pending = deferred<void>();
        const sessions: ShutdownSession[] = [
            { name: 'conversation', shutdown: () => rejected.promise },
            { name: 'perch', shutdown: () => pending.promise },
        ];
        const shutdown = createShutdown({
            sessions, joinProducers, stopIngress: () => undefined, clock, turnWaitMs: 1000, deadlineMs: 5000, logger: makeLogger(),
        });

        const runPromise = shutdown.run();
        await flush();
        rejected.reject(new Error('conversation shutdown failed'));
        await flush();

        expect(joinProducers).not.toHaveBeenCalled();
        pending.resolve();
        await expect(runPromise).resolves.toEqual({ forced: false });
        expect(joinProducers).toHaveBeenCalledTimes(1);
    });

    it('a rejecting joinProducers() is caught and logged, and run() still resolves with forced:false', async () => {
        const clock = new FakeClock();
        const joinError = new Error('a producer failed');
        const session: ShutdownSession = {
            name:     'conversation',
            shutdown: mock(async () => undefined),
        };
        const logger = makeLogger();

        const shutdown = createShutdown({
            sessions: [session], joinProducers: () => Promise.reject(joinError), stopIngress: () => undefined, clock, turnWaitMs: 1000, deadlineMs: 5000, logger,
        });

        await expect(shutdown.run()).resolves.toEqual({ forced: false });

        expect(logger.error).toHaveBeenCalledWith({ error: joinError }, 'Shutdown: waiting for the host\'s work failed');
    });

    it('forces completion when deadlineMs elapses before every session has settled', async () => {
        const clock = new FakeClock();
        const stuck = deferred<void>();
        const session: ShutdownSession = {
            name:     'conversation',
            shutdown: () => stuck.promise,
        };

        const shutdown = createShutdown({
            sessions: [session], stopIngress: () => undefined, clock, turnWaitMs: 1000, deadlineMs: 5000, logger: makeLogger(),
        });

        const runPromise = shutdown.run();
        await flush();
        clock.advance(5000);
        const result = await runPromise;

        expect(result).toEqual({ forced: true });
    });

    it('does not join the producers when the deadline forces completion first', async () => {
        const clock = new FakeClock();
        const joinProducers = mock(async () => undefined);
        const stuck = deferred<void>();
        const session: ShutdownSession = {
            name:     'conversation',
            shutdown: () => stuck.promise,
        };

        const shutdown = createShutdown({
            sessions: [session], joinProducers, stopIngress: () => undefined, clock, turnWaitMs: 1000, deadlineMs: 5000, logger: makeLogger(),
        });

        const runPromise = shutdown.run();
        await flush();
        clock.advance(5000);
        await runPromise;

        expect(joinProducers).not.toHaveBeenCalled();
    });

    it('propagates a rejecting stopIngress() as a rejection of run()', async () => {
        const clock = new FakeClock();
        const stopIngressError = new Error('stopIngress failed');
        const stopIngress = mock(async () => {
            throw stopIngressError;
        });
        const sessionShutdown = mock(async () => undefined);
        const session: ShutdownSession = { name: 'conversation', shutdown: sessionShutdown };

        const shutdown = createShutdown({
            sessions: [session], stopIngress, clock, turnWaitMs: 1000, deadlineMs: 5000, logger: makeLogger(),
        });

        await expect(shutdown.run()).rejects.toThrow(stopIngressError);

        // Without the await, execution would have continued past stopIngress() into the
        // session-shutdown phase; confirm it never got there.
        expect(sessionShutdown).not.toHaveBeenCalled();
    });

    it('second run() returns the same promise and never calls stopIngress or any session shutdown twice', async () => {
        const clock = new FakeClock();
        const stopIngress = mock(() => undefined);
        const sessionShutdown = mock(async () => undefined);
        const session: ShutdownSession = { name: 'conversation', shutdown: sessionShutdown };

        const shutdown = createShutdown({
            sessions: [session], stopIngress, clock, turnWaitMs: 1000, deadlineMs: 5000, logger: makeLogger(),
        });

        const first = shutdown.run();
        const second = shutdown.run();

        expect(second).toBe(first);
        await first;
        await second;

        expect(stopIngress).toHaveBeenCalledTimes(1);
        expect(sessionShutdown).toHaveBeenCalledTimes(1);
    });

    it('calling run() again after completion still returns the original settled promise, not a fresh run', async () => {
        const clock = new FakeClock();
        const sessionShutdown = mock(async () => undefined);
        const session: ShutdownSession = { name: 'conversation', shutdown: sessionShutdown };

        const shutdown = createShutdown({
            sessions: [session], stopIngress: () => undefined, clock, turnWaitMs: 1000, deadlineMs: 5000, logger: makeLogger(),
        });

        await shutdown.run();
        await shutdown.run();

        expect(sessionShutdown).toHaveBeenCalledTimes(1);
    });
});
