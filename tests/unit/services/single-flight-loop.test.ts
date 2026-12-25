import { describe, test, expect, beforeEach, afterEach, jest, mock } from 'bun:test';
import { createSingleFlightLoop, type SingleFlightLoop } from '@/services/single-flight-loop';
import type { ServiceLogger } from '@/services/types';

const BASE = 1000;
const MAX = 8000;

/** Enough microtask turns for a settled pass to reach its `.finally(settle)`. */
async function flush(): Promise<void> {
    for(let turn = 0; turn < 10; turn++) {
        // eslint-disable-next-line no-await-in-loop -- each turn drains one microtask hop of the pass's promise chain.
        await Promise.resolve();
    }
}

describe('createSingleFlightLoop', () => {
    let passes: PromiseWithResolvers<number>[];
    let run: ReturnType<typeof mock<(signal: AbortSignal) => Promise<number>>>;
    let logger: ServiceLogger;
    let loop: SingleFlightLoop<number>;

    /** Resolve the pass at `index` with `value` (0 = no progress) and let it settle. */
    async function finish(index: number, value = 0): Promise<void> {
        passes[index].resolve(value);
        await flush();
    }

    beforeEach(() => {
        jest.useFakeTimers();
        passes = [];
        run = mock((_signal: AbortSignal) => {
            const pass = Promise.withResolvers<number>();
            passes.push(pass);
            return pass.promise;
        });
        logger = {
            debug: mock((): void => undefined),
            info:  mock((): void => undefined),
            warn:  mock((): void => undefined),
            error: mock((): void => undefined),
        };
        loop = createSingleFlightLoop({
            run,
            baseIntervalMs: BASE,
            backoff:        { madeProgress: result => result > 0, maxIntervalMs: MAX },
            logger,
            label:          'Test loop',
        });
    });

    afterEach(async () => {
        const stopping = loop.stop();
        for(const pass of passes) {
            pass.resolve(0);
        }
        await stopping;
        await flush();
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    test('wake() before start() arms no timer and runs nothing', async () => {
        loop.wake();
        await jest.advanceTimersByTimeAsync(BASE * 10);
        await flush();

        expect(jest.getTimerCount()).toBe(0);
        expect(run).not.toHaveBeenCalled();
    });

    test('start() runs the first pass at the base interval, not before', async () => {
        loop.start();
        await jest.advanceTimersByTimeAsync(BASE - 1);
        await flush();
        expect(run).not.toHaveBeenCalled();

        await jest.advanceTimersByTimeAsync(1);
        await flush();
        expect(run).toHaveBeenCalledTimes(1);
    });

    test('start() while started leaves exactly one pending timer', () => {
        loop.start();
        loop.start();

        expect(jest.getTimerCount()).toBe(1);
    });

    test('start() while started keeps the first poll deadline instead of re-arming it', async () => {
        loop.start();
        await jest.advanceTimersByTimeAsync(BASE / 2);
        loop.start();
        await jest.advanceTimersByTimeAsync(BASE / 2);
        await flush();

        expect(run).toHaveBeenCalledTimes(1);
    });

    test('wake() during a manual runOnce() keeps the pending poll timer and arms no immediate one', async () => {
        loop.start();
        void loop.runOnce();
        await flush();

        loop.wake();
        await jest.advanceTimersByTimeAsync(1);
        await flush();
        expect(run).toHaveBeenCalledTimes(1);
        expect(jest.getTimerCount()).toBe(1);

        await finish(0);
        await jest.advanceTimersByTimeAsync(1);
        await flush();
        expect(run).toHaveBeenCalledTimes(2);
    });

    test('wake() while idle runs the pass on an immediate timer', async () => {
        loop.start();
        loop.wake();
        await jest.advanceTimersByTimeAsync(0);
        await flush();

        expect(run).toHaveBeenCalledTimes(1);
    });

    test('wake() replaces the pending poll timer instead of adding one', () => {
        loop.start();
        loop.wake();

        expect(jest.getTimerCount()).toBe(1);
    });

    test('wake() during an in-flight pass never starts a concurrent pass and coalesces into one rerun', async () => {
        loop.start();
        await jest.advanceTimersByTimeAsync(BASE);
        await flush();
        expect(run).toHaveBeenCalledTimes(1);

        loop.wake();
        loop.wake();
        await jest.advanceTimersByTimeAsync(0);
        await flush();
        expect(run).toHaveBeenCalledTimes(1);
        expect(jest.getTimerCount()).toBe(0);

        await finish(0);
        expect(jest.getTimerCount()).toBe(1);
        await jest.advanceTimersByTimeAsync(0);
        await flush();
        expect(run).toHaveBeenCalledTimes(2);
        expect(jest.getTimerCount()).toBe(0);
    });

    test('coalesced rerun is followed by the backoff interval, not another immediate pass', async () => {
        loop.start();
        await jest.advanceTimersByTimeAsync(BASE);
        await flush();
        loop.wake();
        await finish(0);
        await jest.advanceTimersByTimeAsync(0);
        await flush();
        expect(run).toHaveBeenCalledTimes(2);

        await finish(1);
        await jest.advanceTimersByTimeAsync(0);
        await flush();
        expect(run).toHaveBeenCalledTimes(2);
        // wake() reset the interval to base; each of the two empty passes doubled it. (The
        // immediate timer is clamped to 1ms, so the boundaries are checked a step either side.)
        await jest.advanceTimersByTimeAsync(BASE * 3);
        await flush();
        expect(run).toHaveBeenCalledTimes(2);
        await jest.advanceTimersByTimeAsync(BASE);
        await flush();
        expect(run).toHaveBeenCalledTimes(3);
    });

    test('wake() resets backoff to the base interval', async () => {
        loop.start();
        await jest.advanceTimersByTimeAsync(BASE);
        await finish(0);
        await jest.advanceTimersByTimeAsync(BASE * 2);
        await finish(1);
        expect(run).toHaveBeenCalledTimes(2);

        // Interval is now 4x base. A wake runs at once and resets it, so the empty wake pass
        // doubles it to 2x base rather than 8x.
        loop.wake();
        await jest.advanceTimersByTimeAsync(0);
        await finish(2);
        expect(run).toHaveBeenCalledTimes(3);

        await jest.advanceTimersByTimeAsync(BASE * 1.5);
        await flush();
        expect(run).toHaveBeenCalledTimes(3);
        await jest.advanceTimersByTimeAsync(BASE);
        await flush();
        expect(run).toHaveBeenCalledTimes(4);
    });

    test('wake() after stop() arms no timer', () => {
        loop.start();
        void loop.stop();
        loop.wake();

        expect(jest.getTimerCount()).toBe(0);
    });

    test('runOnce() during an in-flight timer pass returns the same pass without running again', async () => {
        loop.start();
        await jest.advanceTimersByTimeAsync(BASE);
        await flush();

        const joined = loop.runOnce();
        await flush();
        expect(run).toHaveBeenCalledTimes(1);

        passes[0].resolve(7);
        expect(await joined).toBe(7);
    });

    test('runOnce() during an in-flight pass asks for a rerun once that pass settles', async () => {
        loop.start();
        await jest.advanceTimersByTimeAsync(BASE);
        await flush();

        void loop.runOnce();
        await finish(0);
        await jest.advanceTimersByTimeAsync(0);
        await flush();

        expect(run).toHaveBeenCalledTimes(2);
    });

    test('a timer firing during a manual runOnce() reruns once the manual pass resolves', async () => {
        loop.start();
        const manual = loop.runOnce();
        await flush();
        expect(run).toHaveBeenCalledTimes(1);

        await jest.advanceTimersByTimeAsync(BASE);
        await flush();
        expect(run).toHaveBeenCalledTimes(1);
        expect(jest.getTimerCount()).toBe(0);

        await finish(0);
        expect(await manual).toBe(0);
        expect(jest.getTimerCount()).toBe(1);
        await jest.advanceTimersByTimeAsync(0);
        await flush();
        expect(run).toHaveBeenCalledTimes(2);
    });

    test('a timer firing during a manual runOnce() reruns once the manual pass rejects', async () => {
        loop.start();
        const manual = loop.runOnce();
        await flush();
        await jest.advanceTimersByTimeAsync(BASE);
        await flush();

        passes[0].reject(new Error('list failed'));
        await expect(manual).rejects.toThrow('list failed');
        await flush();
        expect(jest.getTimerCount()).toBe(1);
        await jest.advanceTimersByTimeAsync(0);
        await flush();
        expect(run).toHaveBeenCalledTimes(2);
    });

    test('wake() during a manual runOnce() reruns after it settles', async () => {
        loop.start();
        void loop.runOnce();
        await flush();

        loop.wake();
        await finish(0);
        await jest.advanceTimersByTimeAsync(0);
        await flush();

        expect(run).toHaveBeenCalledTimes(2);
    });

    test('a manual runOnce() on an idle started loop keeps the single pending poll timer', async () => {
        loop.start();
        void loop.runOnce();
        await flush();
        await finish(0);

        expect(jest.getTimerCount()).toBe(1);
        await jest.advanceTimersByTimeAsync(BASE - 1);
        await flush();
        expect(run).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(1);
        await flush();
        expect(run).toHaveBeenCalledTimes(2);
    });

    test('runOnce() on a loop that was never started arms no timer after it settles', async () => {
        const result = loop.runOnce();
        await flush();
        await finish(0, 3);

        expect(await result).toBe(3);
        expect(jest.getTimerCount()).toBe(0);
    });

    test('stop() during a pass leaves no timer after it settles, even with a rerun requested', async () => {
        loop.start();
        await jest.advanceTimersByTimeAsync(BASE);
        await flush();
        loop.wake();
        void loop.stop();

        await finish(0);

        expect(jest.getTimerCount()).toBe(0);
    });

    test('stop() resolves only once the pass in flight has settled', async () => {
        loop.start();
        await jest.advanceTimersByTimeAsync(BASE);
        await flush();
        let stopped = false;
        const stopping = loop.stop().then(() => {
            stopped = true;
            return undefined;
        });
        await flush();
        expect(stopped).toBe(false);

        passes[0].resolve(0);
        await stopping;
        expect(stopped).toBe(true);
    });

    test('stop() resolves, without rejecting, once a failing pass in flight has failed', async () => {
        loop.start();
        await jest.advanceTimersByTimeAsync(BASE);
        await flush();
        const stopping = loop.stop();

        passes[0].reject(new Error('list failed'));

        await expect(stopping).resolves.toBeUndefined();
    });

    test('stop() on an idle loop resolves without waiting for a pass', async () => {
        loop.start();

        await expect(loop.stop()).resolves.toBeUndefined();
        expect(run).not.toHaveBeenCalled();
    });

    test('stop() aborts the signal of the pass in flight, and a later pass gets a fresh one', async () => {
        loop.start();
        await jest.advanceTimersByTimeAsync(BASE);
        await flush();
        const [firstSignal] = run.mock.calls[0];
        expect(firstSignal.aborted).toBe(false);

        const stopping = loop.stop();
        expect(firstSignal.aborted).toBe(true);
        await finish(0);
        await stopping;

        void loop.runOnce();
        await flush();
        expect(run).toHaveBeenCalledTimes(2);
        expect(run.mock.calls[1][0].aborted).toBe(false);
    });

    test('timer firing during a pass left over from stop/start defers to a rerun instead of overlapping', async () => {
        loop.start();
        await jest.advanceTimersByTimeAsync(BASE); // pass 1 in flight
        await flush();
        void loop.stop();
        loop.start();
        expect(jest.getTimerCount()).toBe(1);

        await jest.advanceTimersByTimeAsync(BASE); // the new timer finds pass 1 still in flight
        await flush();
        expect(run).toHaveBeenCalledTimes(1);
        void loop.stop();
        loop.start();
        expect(jest.getTimerCount()).toBe(1);

        await finish(0); // pass 1 settles and replaces the armed timer with the rerun
        expect(jest.getTimerCount()).toBe(1);
        await jest.advanceTimersByTimeAsync(0);
        await flush();
        expect(run).toHaveBeenCalledTimes(2);
        expect(jest.getTimerCount()).toBe(0);

        await finish(1);
        expect(jest.getTimerCount()).toBe(1);
    });

    test('a pass that makes progress resets the interval to base and logs the reset once', async () => {
        loop.start();
        await jest.advanceTimersByTimeAsync(BASE);
        await finish(0);
        (logger.debug as ReturnType<typeof mock>).mockClear();

        await jest.advanceTimersByTimeAsync(BASE * 2);
        await finish(1, 5);

        expect(logger.debug).toHaveBeenCalledTimes(1);
        expect(logger.debug).toHaveBeenCalledWith({ intervalMs: BASE }, 'Test loop poll interval reset to base');
        await jest.advanceTimersByTimeAsync(BASE);
        await flush();
        expect(run).toHaveBeenCalledTimes(3);
    });

    test('an empty pass doubles the interval up to the cap and logs only real changes', async () => {
        loop.start();
        let elapsed = BASE;
        for(const [index, interval] of [BASE * 2, BASE * 4, MAX, MAX].entries()) {
            // eslint-disable-next-line no-await-in-loop -- each interval is armed only after the previous one has fired.
            await jest.advanceTimersByTimeAsync(elapsed);
            // eslint-disable-next-line no-await-in-loop -- each pass must settle before the next timer is armed.
            await finish(index);
            elapsed = interval;
        }

        expect((logger.debug as ReturnType<typeof mock>).mock.calls).toEqual([
            [{ intervalMs: BASE * 2 }, 'Test loop poll interval extended'],
            [{ intervalMs: BASE * 4 }, 'Test loop poll interval extended'],
            [{ intervalMs: MAX }, 'Test loop poll interval extended'],
        ]);
    });

    test('without a backoff every pass is followed by the base interval', async () => {
        loop = createSingleFlightLoop({ run, baseIntervalMs: BASE, logger, label: 'Test loop' });
        loop.start();
        for(const index of [0, 1, 2]) {
            // eslint-disable-next-line no-await-in-loop -- each interval is armed only after the previous pass has settled.
            await jest.advanceTimersByTimeAsync(BASE);
            // eslint-disable-next-line no-await-in-loop -- each pass must settle before the next timer is armed.
            await finish(index);
            expect(run).toHaveBeenCalledTimes(index + 1);
        }

        expect(logger.debug).not.toHaveBeenCalled();
    });

    test('a rejected timer pass is logged and polling continues at the same interval', async () => {
        loop.start();
        await jest.advanceTimersByTimeAsync(BASE);
        await flush();
        passes[0].reject(new Error('boom'));
        await flush();

        expect(logger.debug).toHaveBeenCalledWith({ error: new Error('boom') }, 'Test loop poll tick threw unexpectedly; rescheduling');
        await jest.advanceTimersByTimeAsync(BASE);
        await flush();
        expect(run).toHaveBeenCalledTimes(2);
    });

    test('a rejected timer pass with a non-Error value logs that value', async () => {
        loop.start();
        await jest.advanceTimersByTimeAsync(BASE);
        await flush();
        passes[0].reject('plain failure');
        await flush();

        expect(logger.debug).toHaveBeenCalledWith({ error: 'plain failure' }, 'Test loop poll tick threw unexpectedly; rescheduling');
    });

    test('a synchronously throwing run still settles and keeps polling', async () => {
        run.mockImplementationOnce(() => {
            throw new Error('sync boom');
        });
        loop.start();
        await jest.advanceTimersByTimeAsync(BASE);
        await flush();

        expect(logger.debug).toHaveBeenCalledWith({ error: new Error('sync boom') }, 'Test loop poll tick threw unexpectedly; rescheduling');
        expect(jest.getTimerCount()).toBe(1);
        await jest.advanceTimersByTimeAsync(BASE);
        await flush();
        expect(run).toHaveBeenCalledTimes(2);
    });

    test('start() after stop() discards the extended interval, so the next empty pass doubles from base', async () => {
        loop.start();
        await jest.advanceTimersByTimeAsync(BASE);
        await finish(0);
        void loop.stop();
        loop.start();
        await jest.advanceTimersByTimeAsync(BASE);
        await finish(1);
        expect(run).toHaveBeenCalledTimes(2);

        // The first pass doubled the interval to 2x base, the restart reset it, and the second
        // empty pass doubled it again to 2x base (not 4x).
        await jest.advanceTimersByTimeAsync(BASE * 2 - 1);
        await flush();
        expect(run).toHaveBeenCalledTimes(2);
        await jest.advanceTimersByTimeAsync(1);
        await flush();
        expect(run).toHaveBeenCalledTimes(3);
    });

    test('runOnce() during a pass keeps a rerun that a wake() already requested', async () => {
        loop.start();
        await jest.advanceTimersByTimeAsync(BASE);
        await flush();

        loop.wake();
        void loop.runOnce();
        await finish(0);
        await jest.advanceTimersByTimeAsync(0);
        await flush();

        expect(run).toHaveBeenCalledTimes(2);
    });

    test('start() after stop() resumes at the base interval', async () => {
        loop.start();
        await jest.advanceTimersByTimeAsync(BASE);
        await finish(0);
        void loop.stop();
        loop.start();

        await jest.advanceTimersByTimeAsync(BASE - 1);
        await flush();
        expect(run).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(1);
        await flush();
        expect(run).toHaveBeenCalledTimes(2);
    });
});
