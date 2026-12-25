/**
 * Process-wide polling lifecycle of the gateway's provider report. The report's wire format lives in
 * `src/integrations/utraque`; the Claude quota itself comes from SDK frames, never from here.
 */
import type { Logger } from '@hughescr/logger';
import type { Clock, TimerHandle, VendorSnapshot } from '@/agent';
import { DEFAULT_VENDOR_REPORT_URL, fetchVendorSnapshot } from '@/integrations/utraque';
import type { QuotaFetch } from '@/utils';

export const DEFAULT_QUOTA_POLL_INTERVAL_MS = 300_000;
export const DEFAULT_QUOTA_RESULT_DEBOUNCE_MS = 30_000;
export const DEFAULT_QUOTA_REQUEST_TIMEOUT_MS = 100_000;
export interface CreateQuotaPollerParams {
    clock:               Clock
    fetch:               QuotaFetch
    logger:              Pick<Logger, 'debug'>
    url?:                string
    headers?:            () => Record<string, string>
    /** False when the gateway is off: no report is fetched. */
    preferVendorReport?: boolean
    pollIntervalMs?:     number
    resultDebounceMs?:   number
    requestTimeoutMs?:   number
}
export interface QuotaPoller {
    start:        () => void
    stop:         () => void
    noteResult:   () => void
    poll:         () => Promise<void>
    getSnapshot?: () => VendorSnapshot | undefined
}

export function createQuotaPoller(params: CreateQuotaPollerParams): QuotaPoller {
    const { clock, fetch, logger, url = DEFAULT_VENDOR_REPORT_URL,
        headers = () => ({}), pollIntervalMs = DEFAULT_QUOTA_POLL_INTERVAL_MS,
        preferVendorReport = true, resultDebounceMs = DEFAULT_QUOTA_RESULT_DEBOUNCE_MS,
        requestTimeoutMs = DEFAULT_QUOTA_REQUEST_TIMEOUT_MS } = params;
    let timer: TimerHandle | undefined;
    // The in-flight attempt's request-timeout timer; stop() must clear it, since the attempt's own
    // finally only runs once the (aborted) fetch settles
    let requestTimer: TimerHandle | undefined;
    let running = false;
    let inFlight: Promise<void> | undefined;
    let abortController: AbortController | undefined;
    // Stryker disable next-line NumberLiteralValue: generation is an opaque equality token; its initial numeric offset is never observed.
    let generation = 0;
    let snapshot: VendorSnapshot | undefined;
    let lastPollStartedAt = Number.NEGATIVE_INFINITY;

    function markSnapshotStale(at: number, attemptGeneration: number): void {
        if(!running || generation !== attemptGeneration || snapshot === undefined) {
            return;
        }
        const elapsed = Math.max(0, (at - snapshot.generatedAt.getTime()) / 1000);
        snapshot = {
            ...snapshot,
            generatedAt: new Date(at),
            expiresAt:   new Date(at),
            providers:   snapshot.providers.map(provider => ({
                ...provider,
                freshness: { ...provider.freshness, stale: true, ageSeconds: provider.freshness.ageSeconds + elapsed },
            })),
        };
    }
    async function pollOnce(): Promise<void> {
        if(!preferVendorReport) {
            return;
        }
        lastPollStartedAt = clock.now();
        const controller = new AbortController();
        abortController = controller;
        const attemptGeneration = generation;
        const timeout = clock.setTimer(() => controller.abort(), requestTimeoutMs);
        requestTimer = timeout;
        try {
            const outcome = await fetchVendorSnapshot(fetch, url, controller.signal, headers());
            if(outcome.kind === 'invalid-schema') {
                markSnapshotStale(clock.now(), attemptGeneration);
                logger.debug('Quota poll: utraque provider report was not valid schema version 2');
            } else if(outcome.kind === 'valid') {
                if(running && generation === attemptGeneration) {
                    const currentSnapshot = snapshot;
                    const previous = currentSnapshot === undefined
                        ? undefined
                        : { generatedAt: currentSnapshot.generatedAt, providers: currentSnapshot.providers, expiresAt: currentSnapshot.expiresAt };
                    snapshot = { ...outcome.snapshot, expiresAt: new Date(clock.now() + pollIntervalMs * 2), previous };
                }
            } else {
                logger.debug({ status: outcome.status }, 'Quota poll: utraque provider report returned a non-OK status');
                markSnapshotStale(clock.now(), attemptGeneration);
            }
        } catch (error) {
            markSnapshotStale(clock.now(), attemptGeneration);
            logger.debug(
                { errorName: error instanceof Error ? error.name : 'unknown' },
                controller.signal.aborted
                    ? 'Quota poll failed; keeping the last known readings'
                    : 'Quota poll: utraque provider report failed'
            );
        } finally {
            clock.clearTimer(timeout);
            requestTimer = undefined;
            abortController = undefined;
        }
    }
    function poll(): Promise<void> {
        if(inFlight !== undefined) {
            return inFlight;
        }
        const run = pollOnce().finally(() => {
            inFlight = undefined;
        });
        inFlight = run;
        return run;
    }
    function scheduleNext(): void {
        timer = clock.setTimer(() => {
            timer = undefined;
            scheduleNext();
            void poll();
        }, pollIntervalMs);
    }
    return {
        start: () => {
            if(!running) {
                // Stryker disable next-line NumberLiteralValue: stop's increment invalidates any prior attempt even if this start-side delta is zero or two.
                generation += 1;
                running = true;
                scheduleNext();
                if(inFlight === undefined) {
                    void poll();
                } else {
                    void inFlight.finally(() => {
                        if(running) {
                            void poll();
                        }
                    });
                }
            }
        },
        stop: () => {
            // Stryker disable next-line NumberLiteralValue: running=false blocks stopped publication, and the next start increment invalidates the old token.
            generation += 1;
            running = false;
            abortController?.abort();
            abortController = undefined;
            if(requestTimer !== undefined) {
                clock.clearTimer(requestTimer);
                requestTimer = undefined;
            }
            if(timer !== undefined) {
                clock.clearTimer(timer);
                timer = undefined;
            }
        },
        noteResult: () => {
            if(running && clock.now() - lastPollStartedAt >= resultDebounceMs) {
                void poll();
            }
        },
        poll,
        getSnapshot: () => snapshot,
    };
}
