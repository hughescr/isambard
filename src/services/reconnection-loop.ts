import { logger } from '@hughescr/logger';
import type { ServiceHealthRegistry } from './health-registry';
import type { ServiceLifecycleEvent } from './lifecycle-orchestrator';
import { markLoopRunning, markLoopStopped } from './running-reconnection-loops';
import type { ServiceName } from './types';
import { readerText } from '@/errors';
import { setupRetryContext, calculateDelay, type RetryDeps, type RetryPolicy } from '@/utils';

interface ReconnectionLoopOptions {
    service:   ServiceName
    registry:  Pick<ServiceHealthRegistry, 'sendEvent'>
    connectFn: () => Promise<void>
    policy?:   Partial<RetryPolicy>
    deps?:     Partial<RetryDeps>
}

export interface ReconnectionLoop {
    start():         void
    restart():       void
    stop():          void
    triggerNow():    Promise<boolean>
    isRunning():     boolean
}

const DEFAULT_POLICY: Partial<RetryPolicy> = {
    // Stryker disable next-line NumberLiteralValue: maxAttempts is inert here — the policy only feeds calculateDelay, which reads baseDelayMs/backoffMultiplier/jitterFraction/maxDelayMs, and 9 and 10 both pass retryPolicySchema
    maxAttempts:       10,
    baseDelayMs:       1000,
    maxDelayMs:        300_000,
    backoffMultiplier: 2,
    jitterFraction:    0.1,
};

export function createReconnectionLoop(options: ReconnectionLoopOptions): ReconnectionLoop {
    const { service, registry, connectFn } = options;
    const { policy, deps } = setupRetryContext(
        { ...DEFAULT_POLICY, ...options.policy },
        options.deps ?? {}
    );

    // Identity under which the running-loop registry knows this loop (see running-reconnection-loops.ts)
    const registryId = {};
    let running = false;
    let stopped = true;
    let pendingTimer: ReturnType<typeof setTimeout> | undefined;
    let attemptCount = 0;
    let currentAttemptPromise: Promise<boolean> | undefined;

    function stopLoop(): void {
        stopped = true;
        running = false;
        markLoopStopped(registryId);
        clearTimeout(pendingTimer);
        pendingTimer = undefined;
    }

    /**
     * Records a lifecycle event with the health registry. A registry that throws must never
     * wedge the loop (a stuck attempt promise, a dead retry timer, a throw out of a timer
     * callback), so the failure is logged and swallowed here — the loop's own state is the
     * source of truth for what to do next. A logger that throws while reporting it is swallowed
     * too, for the same reason.
     */
    function recordEvent(event: ServiceLifecycleEvent): void {
        try {
            registry.sendEvent(service, event);
        } catch (err: unknown) {
            try {
                logger.error({ err, service, eventType: event.type }, 'Failed to record reconnection event in the health registry');
            } catch{
                // The logger itself failed: there is no remaining channel to report through, and
                // letting it throw would change the loop's control flow.
            }
        }
    }

    function handleConnectFailure(err: unknown): boolean {
        const errorMessage = readerText(err);

        attemptCount += 1;
        const delayMs = calculateDelay(attemptCount, policy);
        const nextRetryAt = new Date(deps.now() + delayMs);

        recordEvent({ type: 'CONNECT_FAIL', error: errorMessage, nextRetryAt });

        if(running) {
            pendingTimer = setTimeout(() => {
                recordEvent({ type: 'RECONNECT_ATTEMPT' });
                void attemptConnect();
            }, delayMs);
        }

        return false;
    }

    function handleConnectSuccess(): boolean {
        recordEvent({ type: 'CONNECT_SUCCESS' });
        running = false;
        markLoopStopped(registryId);
        return true;
    }

    function attemptConnect(): Promise<boolean> {
        if(currentAttemptPromise !== undefined) {
            return currentAttemptPromise;
        }

        // Install the in-flight promise BEFORE connectFn runs: connectFn can throw (or re-enter
        // triggerNow()/restart()) synchronously, and the attempt below then runs its `finally`
        // before this function returns. Assigning the attempt's own promise afterwards would
        // leave the slot holding a settled promise forever, and re-entrant calls would find it
        // empty and start a second concurrent attempt.
        const inFlight = Promise.withResolvers<boolean>();
        currentAttemptPromise = inFlight.promise;

        const run = async (): Promise<boolean> => {
            try {
                try {
                    await connectFn();
                } catch (err: unknown) {
                    return handleConnectFailure(err);
                }
                return handleConnectSuccess();
            } finally {
                // Always release the in-flight slot, so a later triggerNow()/restart() starts a
                // fresh attempt instead of joining a dead promise.
                currentAttemptPromise = undefined;
            }
        };
        run().then(inFlight.resolve).catch(inFlight.reject);

        return inFlight.promise;
    }

    return {
        start(): void {
            clearTimeout(pendingTimer);
            // Stryker disable next-line LlmStatement: pendingTimer is only ever read as clearTimeout's argument (stopLoop, start, restart, triggerNow) and clearing an already-cleared or fired handle is a no-op, so a stale handle is indistinguishable from undefined.
            pendingTimer = undefined;
            stopped = false;
            running = true;
            markLoopRunning(registryId, service, stopLoop);
            attemptCount = 0;
            recordEvent({ type: 'RECONNECT_ATTEMPT' });
            void attemptConnect();
        },

        restart(): void {
            // No-op when the loop has been explicitly stopped (via stop()) or never started.
            // No-op when a connect attempt is already in-flight (no parallel attempt needed).
            // The `stopped` flag distinguishes "explicitly stopped / never started" from
            // "auto-stopped after a successful connect" — the latter is the primary use case
            // for restart(): SSE connection resolved then dropped.
            if(stopped || currentAttemptPromise !== undefined) {
                return;
            }
            // Re-engage the loop, preserving attemptCount so backoff continues to grow.
            running = true;
            markLoopRunning(registryId, service, stopLoop);
            clearTimeout(pendingTimer);
            // Stryker disable next-line LlmConstant: pendingTimer is only ever read as clearTimeout's argument (stopLoop, start, restart, triggerNow) and clearing an already-cleared or fired handle is a no-op, so a stale handle is indistinguishable from undefined.
            pendingTimer = undefined;
            recordEvent({ type: 'RECONNECT_ATTEMPT' });
            void attemptConnect();
        },

        stop: stopLoop,

        async triggerNow(): Promise<boolean> {
            if(currentAttemptPromise !== undefined) {
                return currentAttemptPromise;
            }

            clearTimeout(pendingTimer);
            pendingTimer = undefined;

            recordEvent({ type: 'RECONNECT_ATTEMPT' });
            return attemptConnect();
        },

        isRunning(): boolean {
            return running;
        },
    };
}
