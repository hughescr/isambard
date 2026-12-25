/**
 * Process-lifecycle seams extracted from `src/index.ts` (P10): the launch, OS signal handling and
 * the Discord-reconnect recovery subscriber. Here they are small, injectable, unit-tested
 * functions, and `src/index.ts` is thin composition wiring around them.
 *
 * @module app/lifecycle
 */
import type { Logger } from '@hughescr/logger';
import type { Clock, TimerHandle } from '@/agent';
import type { ServiceHealthChange } from '@/services';

/** How much longer than `deadlineMs` the hard-exit timer waits before forcing `exit(1)` — headroom for `stop()`'s own bounded shutdown sequence to finish reporting `{ forced: true }` and unwind. */
const HARD_EXIT_GRACE_MS = 10_000;

/** Dependencies and configuration for {@link registerSignalHandlers}. */
export interface RegisterSignalHandlersParams {
    /** The process to listen on — injected so tests never touch the real `process`. */
    proc:       Pick<NodeJS.Process, 'on' | 'off'>
    /** The graceful-shutdown entry point (typically `() => app.stop()`). Not required to be idempotent on its own — this module's own `shuttingDown` guard ensures it is only ever invoked once, from the first signal received. */
    stop:       () => Promise<void>
    /** The graceful budget `stop()` is expected to honour on its own (e.g. `config.session.shutdownDeadlineMs`); the hard-exit timer below waits this long plus {@link HARD_EXIT_GRACE_MS} before forcing `exit(1)`. */
    deadlineMs: number
    clock:      Clock
    logger:     Pick<Logger, 'info' | 'warn' | 'error'>
    /** Terminates the process — injected so tests observe the call instead of actually exiting. */
    exit:       (code: number) => void
}

/** Parameters for {@link stopThenExit}; the shared ones are described on {@link RegisterSignalHandlersParams}. */
export interface StopThenExitParams extends Pick<RegisterSignalHandlersParams, 'stop' | 'deadlineMs' | 'clock' | 'exit'> {
    logger:   Pick<Logger, 'error'>
    /** The exit code after a `stop()` that finished in time. */
    exitCode: number
    /** Why the process ends, added to the log entry of a stop that failed or took too long. */
    cause:    Record<string, string>
}

/**
 * Calls `stop()`, racing it against a `deadlineMs + 10s` hard timer, and then ends the process:
 * with `exitCode` when `stop()` settles first, with `1` when the timer fires first or `stop()`
 * rejects.
 * @param params See {@link StopThenExitParams}.
 */
export function stopThenExit({ stop, deadlineMs, clock, logger, exit, exitCode, cause }: StopThenExitParams): void {
    let hardExitTimer: TimerHandle | undefined;
    const hardExitDeadline = new Promise<'timed-out'>((resolve) => {
        hardExitTimer = clock.setTimer(() => resolve('timed-out'), deadlineMs + HARD_EXIT_GRACE_MS);
    });

    // Stryker disable next-line ArrowFunction: the mapper's microtask boundary is required, while returning undefined still takes the same non-timeout exit path as 'stopped'
    Promise.race([stop().then((): 'stopped' => 'stopped'), hardExitDeadline])
        .then((outcome) => {
            if(hardExitTimer !== undefined) {
                clock.clearTimer(hardExitTimer);
            }
            if(outcome === 'timed-out') {
                logger.error({ ...cause, deadlineMs, msg: 'Shutdown exceeded its deadline; forcing exit' });
                exit(1);
            } else {
                exit(exitCode);
            }
            return undefined;
        })
        .catch((error: unknown) => {
            if(hardExitTimer !== undefined) {
                clock.clearTimer(hardExitTimer);
            }
            logger.error({ error: error instanceof Error ? error.message : String(error), ...cause, msg: 'Shutdown failed' });
            exit(1);
        });
}

/**
 * Registers SIGINT/SIGTERM handlers exactly once: the first signal received stops the application
 * and exits `0` through {@link stopThenExit}. Every signal after the first, while a
 * shutdown is already running, is logged and otherwise ignored — `stop()` is never called twice
 * and the process never double-exits.
 * @param params See {@link RegisterSignalHandlersParams}.
 * @returns An `unregister` function that removes both listeners.
 */
export function registerSignalHandlers(params: RegisterSignalHandlersParams): () => void {
    const { proc, stop, deadlineMs, clock, logger, exit } = params;

    let shuttingDown = false;

    function handleSignal(signal: string): void {
        if(shuttingDown) {
            logger.info({ signal, msg: 'Shutdown already in progress; ignoring signal' });
            return;
        }
        shuttingDown = true;
        logger.info({ signal, msg: 'Received shutdown signal, shutting down gracefully...' });
        stopThenExit({ stop, deadlineMs, clock, logger, exit, exitCode: 0, cause: { signal } });
    }

    function sigintHandler(): void {
        handleSignal('SIGINT');
    }
    function sigtermHandler(): void {
        handleSignal('SIGTERM');
    }

    proc.on('SIGINT', sigintHandler);
    proc.on('SIGTERM', sigtermHandler);

    return () => {
        proc.off('SIGINT', sigintHandler);
        proc.off('SIGTERM', sigtermHandler);
    };
}

/** Dependencies for {@link launchApp}. */
export interface LaunchAppParams {
    /** Builds the application without starting it. A failed build releases what it opened itself. */
    create: () => Promise<{ start: () => Promise<void>, stop: () => Promise<void> }>
    logger: { error: (entry: { error: string, stack?: string, msg: string }) => void }
    /** Terminates the process — injected so tests observe the call instead of actually exiting. */
    exit:   (code: number) => void
}

/**
 * Builds and starts the application. A failed start still owns what it opened (the database above
 * all), so it is stopped before the failure is logged and the process ends with exit code 1.
 * Never rejects.
 */
export async function launchApp({ create, logger, exit }: LaunchAppParams): Promise<void> {
    try {
        const app = await create();
        try {
            await app.start();
        } catch (startError) {
            try {
                await app.stop();
            } catch (error) {
                logger.error({ error: error instanceof Error ? error.message : String(error), msg: 'Stop after a failed start failed' });
            }
            throw startError;
        }
    } catch (error) {
        logger.error({
            error: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined,
            msg:   'Fatal: application failed to start',
        });
        exit(1);
    }
}

/** Dependencies for {@link createDiscordRecoveryHandler}. */
export interface CreateDiscordRecoveryHandlerParams {
    /** Re-warms the channel-registry cache after a reconnect. */
    warmCache:     () => Promise<void>
    /** Submits a catch-up envelope through the conductor. */
    submitCatchUp: () => Promise<void>
    logger:        Pick<Logger, 'warn'>
}

/**
 * Builds the health-registry subscriber that runs Isambard's Discord-reconnect recovery phase:
 * re-warm the channel cache, then submit a catch-up envelope through the conductor. P13b: the
 * one-shot branch (recovering a stuck `processing_message` bot-state mode, then
 * `bot.triggerCatchUp()`) is gone — the conductor is the only path, and its ledger is the sole
 * writer of processing-state transitions. Catch-up on the FIRST connection is handled elsewhere
 * (`runConductorInboxInit`, run by `startSessions` in `src/app/runtime.ts` through the bot's
 * recovery adapter); this handler only fires on a later reconnect.
 * @param params See {@link CreateDiscordRecoveryHandlerParams}.
 * @returns A `ServiceHealthChange` listener, ready to pass to `healthRegistry.subscribe`.
 */
export function createDiscordRecoveryHandler(params: CreateDiscordRecoveryHandlerParams): (change: ServiceHealthChange) => void {
    const { warmCache, submitCatchUp, logger } = params;

    return (change: ServiceHealthChange): void => {
        if(change.service !== 'discord' || change.newState !== 'online') {
            return;
        }

        void (async () => {
            try {
                await warmCache();
                await submitCatchUp();
            } catch (error) {
                logger.warn({ error: error instanceof Error ? error.message : String(error), msg: 'Discord recovery phase failed' });
            }
        })();
    };
}
