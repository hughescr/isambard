/**
 * Host-driven compaction guard (design doc section 6). Watches context-usage percentage after
 * every turn and, once it crosses `thresholdPercent` with the session idle and no compaction
 * already in flight, submits a `/compact` turn and holds until the compaction is observably
 * over — a `compact_boundary` frame, a PostCompact report, the `/compact` turn's own result with
 * no boundary seen (the CLI's "not enough messages to compact" path), the CLI's
 * `error-compacting-conversation` notification, or a clock ceiling. A failed attempt backs off:
 * the guard skips a doubling number of turn ends (capped at 8) before trying again, reset by the
 * next success.
 *
 * This module never reads the SDK stream itself — the conductor (P7's other half) is the one
 * reader loop, and calls {@link CompactionGuard.onFrame} for every raw frame it observes and
 * {@link CompactionGuard.onCompactionFinished} from `Conductor.compactionCompleted` (the PostCompact
 * hook's report, which is not itself a stream frame). The guard never dispatches a compaction
 * ledger event itself: it announces its own `/compact` attempt through `compactionStarted` and a
 * failed attempt through `compactionFailed`, the conductor's lifecycle API, so the conductor stays
 * the sole writer of compaction ledger events. `ledgerStore` is used write-only, purely so
 * `context_usage_polled` is visible on the ledger the same way every other conductor-observed
 * fact is; the guard keeps its own in-flight/backoff state privately.
 *
 * @module agent/session/compaction-guard
 */
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Logger } from '@hughescr/logger';
import type { LedgerStore } from './ledger';
import type { Clock, ContextUsageSummary, SessionQuery, TimerHandle } from './types';

const MAX_BACKOFF_SKIPS = 8;

/** A reason a compaction attempt ended without completing, carried on the `compaction_failed` ledger event. */
export type CompactionFailureReason = 'no-boundary' | 'notification' | 'timeout' | 'submit-rejected' | 'session-replaced';

/** Dependencies {@link createCompactionGuard} needs. */
export interface CreateCompactionGuardParams {
    getContextUsage:   SessionQuery['getContextUsage']
    submitCompact:     () => Promise<void>
    /** The conductor's compaction lifecycle: called as the guard's own `/compact` attempt starts. */
    compactionStarted: (trigger: 'auto') => void
    /** The conductor's compaction lifecycle: called when the guard's attempt ends without completing. */
    compactionFailed:  (reason: CompactionFailureReason) => void
    ledgerStore:       Pick<LedgerStore, 'dispatch'>
    clock:             Clock
    thresholdPercent:  number
    /** How long to hold before giving up on an observable release and failing with `'timeout'`. Default 300000 (5 minutes). */
    ceilingMs?:        number
    logger:            Pick<Logger, 'info' | 'warn' | 'error'>
}

/** Host-driven compaction guard returned by {@link createCompactionGuard}. */
export interface CompactionGuard {
    /**
     * Call after every turn ends (a `result` frame processed). Always polls and logs context
     * usage; may submit a `/compact` turn. Never rejects. The poll can take any time, so both
     * conditions are read only after it resolves:
     * - `isCurrent` says whether the session that was asked is still the live one. An answer about
     *   a replaced session, or one that a newer poll has overtaken, is dropped: it changes nothing.
     * - `isIdle` says whether no turn is running and none is queued. If one is, the compaction
     *   waits for that turn's own end.
     */
    onTurnEnd:            (args: { isCurrent: () => boolean, isIdle: () => boolean }) => Promise<void>
    /**
     * Call for every raw SDK frame observed, in order. Releases a compaction in flight on
     * `compact_boundary` (success), on the `error-compacting-conversation` notification (failure;
     * reported whoever started the compaction), and on any `result` frame — the `/compact` turn's
     * own answer, when nothing else already released the hold (failure, `'no-boundary'`).
     */
    onFrame:              (frame: SDKMessage) => void
    /** Call when the PostCompact hook reports a finished compaction (not itself a stream frame). Releases as success. */
    onCompactionFinished: () => void
    /** Call when the session is replaced: a compaction in flight ended with it (failure, `'session-replaced'`). */
    onSessionReplaced:    () => void
    /** Call at the final shutdown: drops a compaction in flight and its timer, and reports nothing. */
    cancel:               () => void
    /** The percentage {@link onTurnEnd} currently compares context usage against. */
    getThresholdPercent:  () => number
    /**
     * Changes the live threshold going forward. Takes effect on the next {@link onTurnEnd} call —
     * it never touches in-flight/backoff state (`skipRemaining`, `nextBackoffSkips`), so a change
     * mid-backoff only affects the comparison once the armed skip has been consumed.
     */
    setThresholdPercent:  (percent: number) => void
}

/**
 * @param params See {@link CreateCompactionGuardParams}.
 */
export function createCompactionGuard(params: CreateCompactionGuardParams): CompactionGuard {
    const { getContextUsage, submitCompact, compactionStarted, compactionFailed, ledgerStore, clock, ceilingMs = 300_000, logger } = params;

    let inFlight = false;
    let ceilingTimer: TimerHandle | undefined;
    let nextBackoffSkips = 1;
    // Stryker disable next-line NumberLiteralValue: skipRemaining is only read via `> 0`, where initial 0 and -1 are indistinguishable.
    let skipRemaining = 0;
    let thresholdPercentCell = params.thresholdPercent;
    /** Identifies the newest usage poll; an older one's answer is out of date. */
    let latestPoll: symbol | undefined;

    function cancel(): void {
        inFlight = false;
        if(ceilingTimer !== undefined) {
            clock.clearTimer(ceilingTimer);
            ceilingTimer = undefined;
        }
    }

    function release(reason: 'success' | CompactionFailureReason): void {
        if(!inFlight) {
            // Also ends a compaction that only the PreCompact hook reported; without one the conductor ignores it.
            if(reason === 'notification') {
                compactionFailed(reason);
            }
            return;
        }
        cancel();
        if(reason === 'success') {
            nextBackoffSkips = 1;
            // Stryker disable next-line NumberLiteralValue: skipRemaining is only read via `> 0`, where reset values 0 and -1 are indistinguishable.
            skipRemaining = 0;
            return;
        }
        logger.error({ reason }, 'Compaction guard: compaction failed');
        compactionFailed(reason);
        skipRemaining = nextBackoffSkips;
        nextBackoffSkips = Math.min(MAX_BACKOFF_SKIPS, nextBackoffSkips * 2);
    }

    async function submit(): Promise<void> {
        inFlight = true;
        // Before the announcement: a listener to it can replace the session, which ends this attempt.
        ceilingTimer = clock.setTimer(() => {
            release('timeout');
        }, ceilingMs);
        compactionStarted('auto');
        try {
            await submitCompact();
        } catch (error) {
            logger.warn({ error }, 'Compaction guard: submitCompact rejected');
            release('submit-rejected');
        }
    }

    return {
        async onTurnEnd({ isCurrent, isIdle }: { isCurrent: () => boolean, isIdle: () => boolean }): Promise<void> {
            const poll = Symbol('usage poll');
            latestPoll = poll;
            let usage: ContextUsageSummary;
            try {
                usage = await getContextUsage({ detail: 'summary' });
            } catch (error) {
                logger.warn({ error }, 'Compaction guard: getContextUsage rejected');
                return;
            }
            // Another turn may have ended, or the session been replaced, during the await.
            if(poll !== latestPoll || !isCurrent()) {
                return;
            }
            logger.info({ percentage: usage.percentage }, 'Compaction guard: context usage polled');
            ledgerStore.dispatch({ type: 'context_usage_polled', usage, at: new Date(clock.now()) });

            if(inFlight) {
                return;
            }
            if(skipRemaining > 0) {
                skipRemaining -= 1;
                return;
            }
            // Asked again: whoever heard of the poll just above can have replaced the session.
            if(usage.percentage < thresholdPercentCell || !isIdle() || !isCurrent()) {
                return;
            }
            await submit();
        },

        onFrame(frame: SDKMessage): void {
            if(frame.type === 'system' && frame.subtype === 'compact_boundary') {
                release('success');
                return;
            }
            if(frame.type === 'system' && frame.subtype === 'notification' && frame.key === 'error-compacting-conversation') {
                release('notification');
                return;
            }
            if(frame.type === 'result') {
                release('no-boundary');
            }
        },

        onCompactionFinished(): void {
            release('success');
        },

        onSessionReplaced(): void {
            release('session-replaced');
        },

        cancel,

        getThresholdPercent(): number {
            return thresholdPercentCell;
        },

        setThresholdPercent(percent: number): void {
            thresholdPercentCell = percent;
        },
    };
}
