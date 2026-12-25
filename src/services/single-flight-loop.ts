import type { ServiceLogger } from './types';

/** Default poll interval for the approved-outbound-action loops. */
export const DEFAULT_POLL_INTERVAL_MS = 30_000;

/** Maximum poll interval after repeated passes that did nothing (5 minutes). */
export const MAX_POLL_INTERVAL_MS = 5 * 60_000;

export interface SingleFlightLoopDeps<T> {
    /**
     * One pass of the loop's work. Never runs concurrently with itself. `signal` is aborted when
     * `stop()` is called during the pass: the pass finishes the item in hand (its outcome write
     * included) and starts no other.
     */
    run:            (signal: AbortSignal) => Promise<T>
    baseIntervalMs: number
    /** Longer waits while there is nothing to do. Omitted: every wait is `baseIntervalMs`. */
    backoff?: {
        /** Whether a pass did work: progress resets the poll interval to base, none doubles it. */
        madeProgress:  (result: T) => boolean
        maxIntervalMs: number
    }
    logger: ServiceLogger
    /** Prefix for the loop's debug log messages, e.g. `'Approved outbound action'`. */
    label:  string
}

export interface SingleFlightLoop<T> {
    /** Arm the poll timer at the base interval. A no-op while already started. */
    start:   () => void
    /**
     * Cancel the poll timer and abort the signal of the pass in flight, which finishes the item
     * in hand but schedules nothing. Resolves once that pass has settled (a failed pass included:
     * its failure goes to whoever started it).
     */
    stop:    () => Promise<void>
    /**
     * Run a pass as soon as possible: on an immediate timer when idle, or straight after the
     * pass in flight. Also resets the poll interval to base. A no-op while stopped. Any number
     * of wakes during one pass coalesce into a single follow-up pass.
     */
    wake:    () => void
    /**
     * Run a pass now and return its result. If a pass is already in flight, returns that pass
     * instead of starting a second one, and (when started) a follow-up pass runs after it.
     */
    runOnce: () => Promise<T>
}

/**
 * A polling loop whose passes never overlap. Every pass — timer, wake or manual `runOnce()` —
 * starts in `beginRun()`, which is only reached after checking that no pass is in flight and
 * which records the new pass in the same synchronous step, so no timer, wake, start/stop or
 * caller can slip a second pass in between. The in-flight marker is cleared only when that pass
 * has settled. Every other trigger that finds a pass in flight only asks for a rerun, and every
 * pass — whoever started it — ends in `settle()`, which turns that request into an immediate
 * timer or, failing that, keeps the poll timer armed. `arm()` clears the previous timer before
 * setting a new one, so at most one timer is ever pending.
 */
export function createSingleFlightLoop<T>(deps: SingleFlightLoopDeps<T>): SingleFlightLoop<T> {
    const { run, baseIntervalMs, backoff, logger, label } = deps;

    let stopped = true;
    let inFlight: Promise<T> | undefined;
    /** The latest pass's controller; aborting a settled pass's controller changes nothing. */
    let passController = new AbortController();
    let rerunRequested = false;
    let currentIntervalMs = baseIntervalMs;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;

    /**
     * Replace the pending timer with one that fires after `delayMs`, or as soon as the runtime
     * allows when `delayMs` is omitted. Omitting the delay is the same as passing `0`: Bun and
     * Node both clamp any delay below 1ms (including `undefined`) to 1ms, so there is no literal
     * zero here to pretend otherwise.
     */
    function arm(delayMs?: number): void {
        clearTimeout(timeoutId);
        timeoutId = setTimeout(() => {
            timeoutId = undefined;
            tick();
        }, delayMs);
    }

    function adjustInterval(result: T): void {
        if(backoff === undefined) {
            return;
        }
        if(backoff.madeProgress(result)) {
            if(currentIntervalMs !== baseIntervalMs) {
                logger.debug({ intervalMs: baseIntervalMs }, `${label} poll interval reset to base`);
            }
            currentIntervalMs = baseIntervalMs;
            return;
        }
        const next = Math.min(currentIntervalMs * 2, backoff.maxIntervalMs);
        if(next !== currentIntervalMs) {
            logger.debug({ intervalMs: next }, `${label} poll interval extended`);
        }
        currentIntervalMs = next;
    }

    function settle(): void {
        inFlight = undefined;
        if(stopped) {
            return;
        }
        if(rerunRequested) {
            rerunRequested = false;
            arm();
            return;
        }
        if(timeoutId === undefined) {
            arm(currentIntervalMs);
        }
    }

    function beginRun(): Promise<T> {
        const controller = new AbortController();
        passController = controller;
        // `run` starts on a microtask, after `inFlight` is recorded below, so even a `run` that
        // throws synchronously settles through `settle()` rather than before `inFlight` is set.
        const current = Promise.resolve()
            .then(async () => run(controller.signal))
            .then((result) => {
                adjustInterval(result);
                return result;
            })
            .finally(settle);
        inFlight = current;
        return current;
    }

    function tick(): void {
        if(inFlight !== undefined) {
            rerunRequested = true;
            return;
        }
        beginRun().catch((err: unknown) => {
            const message = err instanceof Error ? err.message : String(err);
            logger.debug({ error: message }, `${label} poll tick threw unexpectedly; rescheduling`);
        });
    }

    return {
        start: () => {
            if(!stopped) {
                return;
            }
            stopped = false;
            currentIntervalMs = baseIntervalMs;
            // Stryker disable next-line LlmIdentifier: currentIntervalMs was assigned baseIntervalMs on the line above, so arm(currentIntervalMs) passes the same value
            arm(baseIntervalMs);
        },

        stop: async () => {
            stopped = true;
            clearTimeout(timeoutId);
            timeoutId = undefined;
            passController.abort();
            await Promise.allSettled([inFlight]);
        },

        wake: () => {
            if(stopped) {
                return;
            }
            currentIntervalMs = baseIntervalMs;
            if(inFlight !== undefined) {
                rerunRequested = true;
                return;
            }
            arm();
        },

        runOnce: () => {
            if(inFlight !== undefined) {
                rerunRequested = true;
                return inFlight;
            }
            return beginRun();
        },
    };
}
