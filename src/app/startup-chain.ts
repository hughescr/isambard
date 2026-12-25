/**
 * One start that can be cancelled, then one stop. A failed start is not tried again, and a start
 * after a stop is an error. `stop()` aborts at once and waits for a startup that is in flight.
 *
 * `createApp` uses one chain for the whole application. The session startup inside it has its own
 * chain without a shutdown callback, because `stopSessions` orders the teardown of the sessions.
 *
 * @module app/startup-chain
 */

import { InvariantViolationError } from '@/errors';

/** A single-flight startup action with an idempotent abort/join/shutdown operation. */
export interface StartupChain {
    (): Promise<void>
    stop:       () => Promise<void>
    /** True from the moment a stop is requested, also while it waits for the startup to settle. */
    isStopping: () => boolean
}

/** `run` starts, at most once. `shutdown` runs once after startup settles, even on failure, and also without a start. */
export function createStartupChain(run: (signal: AbortSignal) => Promise<void>, shutdown: () => Promise<void> = async () => undefined): StartupChain {
    const controller = new AbortController();
    let cached: Promise<void> | undefined;
    let stopping: Promise<void> | undefined;
    const chain = (): Promise<void> => {
        if(controller.signal.aborted) {
            return Promise.reject(new InvariantViolationError('createStartupChain', 'a start after a stop'));
        }
        cached ??= run(controller.signal);
        return cached;
    };
    chain.stop = (): Promise<void> => {
        controller.abort();
        stopping ??= (async () => {
            await Promise.allSettled([cached]);
            await shutdown();
        })();
        return stopping;
    };
    chain.isStopping = (): boolean => controller.signal.aborted;
    return chain;
}
