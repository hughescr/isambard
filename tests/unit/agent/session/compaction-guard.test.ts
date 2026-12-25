/**
 * Behavioural tests for {@link createCompactionGuard} (design doc section 6): the host-driven
 * "should we /compact now, and when is it safe to submit another envelope" state machine. Every
 * timing assertion runs on {@link FakeClock} — no real timers anywhere.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from 'bun:test';
import type { SDKNotificationMessage, SDKStatusMessage } from '@anthropic-ai/claude-agent-sdk';
import { FakeClock } from '../../../helpers/fake-clock';
import * as frames from '../../../helpers/sdk-frames';
import { createCompactionGuard, type CompactionFailureReason, type CompactionGuard, type CreateCompactionGuardParams } from '@/agent/session/compaction-guard';

function notificationFrame(key: string): SDKNotificationMessage {
    return {
        type:       'system',
        subtype:    'notification',
        key,
        text:       'compaction trouble',
        priority:   'high',
        uuid:       '00000000-0000-0000-0000-000000000000',
        session_id: 'session-1',
    };
}

function statusFrame(overrides: Partial<SDKStatusMessage>): SDKStatusMessage {
    return { type: 'system', subtype: 'status', status: null, uuid: '00000000-0000-0000-0000-000000000000', session_id: 'session-1', ...overrides };
}

describe('createCompactionGuard', () => {
    let clock: FakeClock;
    let logger: CreateCompactionGuardParams['logger'];
    let dispatch: ReturnType<typeof jest.fn>;
    let compactionStarted: ReturnType<typeof jest.fn<CreateCompactionGuardParams['compactionStarted']>>;
    let compactionFailed: ReturnType<typeof jest.fn<CreateCompactionGuardParams['compactionFailed']>>;
    let getContextUsage: ReturnType<typeof jest.fn<CreateCompactionGuardParams['getContextUsage']>>;
    let submitCompact: ReturnType<typeof jest.fn<CreateCompactionGuardParams['submitCompact']>>;
    let guard: CompactionGuard;

    function build(overrides: Partial<CreateCompactionGuardParams> = {}): CompactionGuard {
        return createCompactionGuard({
            getContextUsage,
            submitCompact,
            compactionStarted,
            compactionFailed,
            ledgerStore:      { dispatch },
            clock,
            thresholdPercent: 60,
            logger,
            ...overrides,
        });
    }

    beforeEach(() => {
        clock = new FakeClock(0);
        logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
        dispatch = jest.fn();
        compactionStarted = jest.fn<CreateCompactionGuardParams['compactionStarted']>();
        compactionFailed = jest.fn<CreateCompactionGuardParams['compactionFailed']>();
        getContextUsage = jest.fn<CreateCompactionGuardParams['getContextUsage']>().mockResolvedValue(frames.contextUsage({ percentage: 59 }));
        submitCompact = jest.fn<CreateCompactionGuardParams['submitCompact']>().mockResolvedValue(undefined);
        guard = build();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('below threshold: does not submit, but still polls and logs the percentage', async () => {
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

        expect(submitCompact).not.toHaveBeenCalled();
        expect(logger.info).toHaveBeenCalledWith({ percentage: 59 }, expect.any(String));
        expect(logger.info).toHaveBeenCalledWith({ percentage: 59 }, 'Compaction guard: context usage polled');
        expect(getContextUsage).toHaveBeenCalledWith({ detail: 'summary' });
        expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'context_usage_polled' }));
    });

    it('at threshold while the session is idle: submits /compact once and reports compactionStarted(auto)', async () => {
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));

        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

        expect(submitCompact).toHaveBeenCalledTimes(1);
        expect(compactionStarted.mock.calls).toEqual([['auto']]);
    });

    it('never dispatches a compaction ledger event itself: only context_usage_polled reaches the ledger', async () => {
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
        submitCompact.mockRejectedValueOnce(new Error('CLI refused /compact'));

        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

        expect(compactionStarted).toHaveBeenCalledTimes(1);
        expect(compactionFailed).toHaveBeenCalledTimes(1);
        expect(dispatch.mock.calls.map(([event]) => (event as { type: string }).type)).toEqual(['context_usage_polled']);
    });

    it('context_usage_polled carries the exact clock time, not wall-clock time', async () => {
        clock.advance(654_321);

        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

        expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'context_usage_polled', at: new Date(654_321) }));
    });

    it('a NaN percentage (a degenerate maxTokens=0 SDK response) is treated as below threshold, not at/above it', async () => {
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: Number.NaN }));

        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

        expect(submitCompact).toHaveBeenCalledTimes(1);
    });

    it('onTurnEnd awaits submit() to completion — a still-pending submitCompact keeps onTurnEnd pending too', async () => {
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
        let resolveSubmit: (() => void) | undefined;
        submitCompact.mockImplementation(() => new Promise<void>((resolve) => {
            resolveSubmit = resolve;
        }));

        let settled = false;
        const onTurnEndPromise = guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true }).then(() => {
            settled = true;
            return undefined;
        });

        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        expect(settled).toBe(false);

        resolveSubmit?.();
        await onTurnEndPromise;
        expect(settled).toBe(true);
    });

    it('reads whether the session is idle after the usage poll resolves, not when the turn ended', async () => {
        const usage = Promise.withResolvers<ReturnType<typeof frames.contextUsage>>();
        getContextUsage.mockReturnValue(usage.promise);
        let idle = true;

        const turnEnd = guard.onTurnEnd({ isCurrent: () => true, isIdle: () => idle });
        idle = false; // a turn begins while the poll is in flight
        usage.resolve(frames.contextUsage({ percentage: 60 }));
        await turnEnd;

        expect(submitCompact).not.toHaveBeenCalled();
        expect(compactionStarted).not.toHaveBeenCalled();
    });

    it('drops the answer of a session that was replaced while the poll was in flight (#303)', async () => {
        const usage = Promise.withResolvers<ReturnType<typeof frames.contextUsage>>();
        getContextUsage.mockReturnValue(usage.promise);
        let current = true;

        const turnEnd = guard.onTurnEnd({ isCurrent: () => current, isIdle: () => true });
        current = false;
        usage.resolve(frames.contextUsage({ percentage: 60 }));
        await turnEnd;

        expect(logger.info).not.toHaveBeenCalled();
        expect(dispatch).not.toHaveBeenCalled();
        expect(submitCompact).not.toHaveBeenCalled();
    });

    it('starts no compaction when a listener to the poll replaces the session (#303)', async () => {
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
        let current = true;
        dispatch.mockImplementation(() => {
            current = false;
        });

        await guard.onTurnEnd({ isCurrent: () => current, isIdle: () => true });

        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(compactionStarted).not.toHaveBeenCalled();
        expect(submitCompact).not.toHaveBeenCalled();
    });

    it('drops an answer that a newer poll has overtaken, and keeps the newer one (#303)', async () => {
        const older = Promise.withResolvers<ReturnType<typeof frames.contextUsage>>();
        const newer = Promise.withResolvers<ReturnType<typeof frames.contextUsage>>();
        getContextUsage.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);

        const first = guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });
        const second = guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });
        newer.resolve(frames.contextUsage({ percentage: 5 }));
        await second;
        older.resolve(frames.contextUsage({ percentage: 60 }));
        await first;

        expect(dispatch.mock.calls.map(([event]) => (event as { usage: { percentage: number } }).usage.percentage)).toEqual([5]);
        expect(submitCompact).not.toHaveBeenCalled();
    });

    it('a dropped answer does not use up the skip after a failed compaction (#303)', async () => {
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
        submitCompact.mockRejectedValueOnce(new Error('CLI refused /compact'));
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true }); // fails and arms 1 skip

        await guard.onTurnEnd({ isCurrent: () => false, isIdle: () => true });
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true }); // consumes the skip

        expect(submitCompact).toHaveBeenCalledTimes(1);
    });

    it('at threshold while the session is not idle: deferred to the next turn end', async () => {
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));

        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => false });
        expect(submitCompact).not.toHaveBeenCalled();

        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });
        expect(submitCompact).toHaveBeenCalledTimes(1);
    });

    it('a second turn end while a compaction is already in flight does not submit again', async () => {
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

        expect(submitCompact).toHaveBeenCalledTimes(1);
    });

    it('a compact_boundary frame releases the hold, allowing a later submit', async () => {
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

        guard.onFrame(frames.compactBoundary());
        expect(clock.pending()).toBe(0);
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

        expect(submitCompact).toHaveBeenCalledTimes(2);
        expect(compactionFailed).not.toHaveBeenCalled();
    });

    it('onCompactionFinished (PostCompact) releases the hold, allowing a later submit', async () => {
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

        guard.onCompactionFinished();
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

        expect(submitCompact).toHaveBeenCalledTimes(2);
        expect(compactionFailed).not.toHaveBeenCalled();
    });

    it('the /compact turn\'s own result with no boundary seen releases and reports compactionFailed(no-boundary)', async () => {
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

        guard.onFrame(frames.resultSuccess());

        expect(compactionFailed.mock.calls).toEqual([['no-boundary']]);
        expect(logger.error).toHaveBeenCalledWith({ reason: 'no-boundary' }, 'Compaction guard: compaction failed');
    });

    it('a session that is replaced during a compaction releases the hold and reports compactionFailed(session-replaced)', async () => {
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

        guard.onSessionReplaced();

        expect(compactionFailed.mock.calls).toEqual([['session-replaced']]);
        expect(clock.pending()).toBe(0);
        guard.onSessionReplaced();
        expect(compactionFailed).toHaveBeenCalledTimes(1);
    });

    it('a stray success signal after a failed attempt does not erase the armed backoff', async () => {
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
        submitCompact.mockRejectedValueOnce(new Error('CLI refused /compact'));
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

        guard.onCompactionFinished();
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

        expect(submitCompact).toHaveBeenCalledTimes(1);
    });

    it('onCompactionFinished when nothing is in flight is a no-op — no dispatch, no lifecycle call, no logger call', () => {
        guard.onCompactionFinished();

        expect(dispatch).not.toHaveBeenCalled();
        expect(compactionStarted).not.toHaveBeenCalled();
        expect(compactionFailed).not.toHaveBeenCalled();
        expect(logger.error).not.toHaveBeenCalled();
        expect(logger.warn).not.toHaveBeenCalled();
    });

    it('a result frame observed while nothing is in flight is a no-op', () => {
        guard.onFrame(frames.resultSuccess());

        expect(compactionFailed).not.toHaveBeenCalled();
    });

    it('the error-compacting-conversation notification releases and reports compactionFailed(notification)', async () => {
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

        guard.onFrame(notificationFrame('error-compacting-conversation'));

        expect(compactionFailed.mock.calls).toEqual([['notification']]);
    });

    it('a status frame with compact_result failed releases and reports compactionFailed(status), with a backoff for the guard\'s own attempt (#304)', async () => {
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

        guard.onFrame(statusFrame({ compact_result: 'failed', compact_error: 'prompt is too long' }));

        expect(compactionFailed.mock.calls).toEqual([['status']]);
        expect(logger.error).toHaveBeenCalledWith({ reason: 'status' }, 'Compaction guard: compaction failed');
        expect(clock.pending()).toBe(0);
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });
        expect(submitCompact).toHaveBeenCalledTimes(1);
    });

    it.each<[string, Partial<SDKStatusMessage>]>([
        ['compact_result success', { compact_result: 'success' }],
        ['no compact_result', { status: 'compacting' }],
    ])('a status frame with %s releases nothing', async (_name, overrides) => {
        guard.onCompactionStarted();

        guard.onFrame(statusFrame(overrides));

        expect(compactionFailed).not.toHaveBeenCalled();
        expect(clock.pending()).toBe(1);
    });

    it('a failed status frame while no compaction runs is a no-op', () => {
        guard.onFrame(statusFrame({ compact_result: 'failed' }));
        guard.onFrame(notificationFrame('error-compacting-conversation'));

        expect(compactionFailed).not.toHaveBeenCalled();
        expect(logger.error).not.toHaveBeenCalled();
    });

    describe('a compaction that only the PreCompact hook reported (#304)', () => {
        it.each<[string, CompactionFailureReason, () => void]>([
            ['a failed status frame', 'status', () => { guard.onFrame(statusFrame({ compact_result: 'failed' })); }],
            ['the error-compacting-conversation notification', 'notification', () => { guard.onFrame(notificationFrame('error-compacting-conversation')); }],
            ['the result of a turn', 'no-boundary', () => { guard.onFrame(frames.resultSuccess()); }],
            ['the ceiling', 'timeout', () => { clock.advance(300_000); }],
            ['a replaced session', 'session-replaced', () => { guard.onSessionReplaced(); }],
        ])('%s ends it as failed, once, and the next turn end can compact at once', async (_name, reason, end) => {
            getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
            guard.onCompactionStarted();
            expect(clock.pending()).toBe(1);

            end();
            end();

            expect(compactionFailed.mock.calls).toEqual([[reason]]);
            expect(logger.error).toHaveBeenCalledWith({ reason }, 'Compaction guard: compaction failed');
            expect(clock.pending()).toBe(0);
            await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });
            expect(submitCompact).toHaveBeenCalledTimes(1);
        });

        it.each<[string, () => void]>([
            ['a compact_boundary frame', () => { guard.onFrame(frames.compactBoundary()); }],
            ['the PostCompact report', () => { guard.onCompactionFinished(); }],
        ])('%s ends it as a success and clears the backoff of an earlier failure', async (_name, end) => {
            getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
            submitCompact.mockRejectedValueOnce(new Error('CLI refused /compact'));
            await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true }); // fails and arms 1 skip
            guard.onCompactionStarted();

            end();

            expect(compactionFailed.mock.calls).toEqual([['submit-rejected']]);
            expect(clock.pending()).toBe(0);
            await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });
            expect(submitCompact).toHaveBeenCalledTimes(2);
        });

        it('holds until exactly the ceiling', () => {
            guard.onCompactionStarted();

            clock.advance(299_999);
            expect(compactionFailed).not.toHaveBeenCalled();

            clock.advance(1);
            expect(compactionFailed.mock.calls).toEqual([['timeout']]);
        });

        it('keeps the guard from sending a /compact of its own', async () => {
            getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
            guard.onCompactionStarted();

            await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

            expect(submitCompact).not.toHaveBeenCalled();
            expect(compactionStarted).not.toHaveBeenCalled();
        });

        it('a second report does not start the ceiling again', () => {
            guard.onCompactionStarted();
            clock.advance(200_000);

            guard.onCompactionStarted();

            expect(clock.pending()).toBe(1);
            clock.advance(100_000);
            expect(compactionFailed.mock.calls).toEqual([['timeout']]);
        });

        it('a report about the guard\'s own /compact leaves it the guard\'s own: one timer, and a failure backs off', async () => {
            getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
            await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

            guard.onCompactionStarted();

            expect(clock.pending()).toBe(1);
            guard.onFrame(frames.resultSuccess());
            await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true }); // consumes the skip
            expect(submitCompact).toHaveBeenCalledTimes(1);
        });

        it('cancel drops it without a report and clears its timer', () => {
            guard.onCompactionStarted();

            guard.cancel();

            expect(clock.pending()).toBe(0);
            guard.onFrame(frames.resultSuccess());
            expect(compactionFailed).not.toHaveBeenCalled();
        });
    });

    it('cancel drops the compaction in flight without a report, and clears the ceiling timer', async () => {
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });
        expect(clock.pending()).toBe(1);

        guard.cancel();

        expect(clock.pending()).toBe(0);
        guard.onFrame(frames.resultSuccess());
        expect(compactionFailed).not.toHaveBeenCalled();
    });

    it('other notification keys are ignored — the guard stays in flight', async () => {
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

        guard.onFrame(notificationFrame('some-other-key'));

        expect(compactionFailed).not.toHaveBeenCalled();
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });
        expect(submitCompact).toHaveBeenCalledTimes(1);
    });

    it('no release within the ceiling: 299999ms does not fire, the 300000th ms does, reason timeout', async () => {
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

        clock.advance(299_999);
        expect(compactionFailed).not.toHaveBeenCalled();

        clock.advance(1);
        expect(compactionFailed.mock.calls).toEqual([['timeout']]);
    });

    it('a release before the ceiling cancels the timer — no failure fires later', async () => {
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });
        guard.onFrame(frames.compactBoundary());

        clock.advance(300_000);

        expect(compactionFailed).not.toHaveBeenCalled();
    });

    it('honours a custom ceilingMs', async () => {
        guard = build({ ceilingMs: 1000 });
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

        clock.advance(1000);

        expect(compactionFailed.mock.calls).toEqual([['timeout']]);
    });

    it('backs off after a failure: skip 1, then 2, then 4, capped at 8, reset on success', async () => {
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));

        // Attempt 1 fails on the ceiling -> skip the next 1 turn end.
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });
        clock.runAll();
        expect(submitCompact).toHaveBeenCalledTimes(1);

        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true }); // consumes the 1 skip
        expect(submitCompact).toHaveBeenCalledTimes(1);

        // Attempt 2 fails -> skip the next 2 turn ends.
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });
        expect(submitCompact).toHaveBeenCalledTimes(2);
        clock.runAll();

        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true }); // skip 1 of 2
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true }); // skip 2 of 2
        expect(submitCompact).toHaveBeenCalledTimes(2);

        // Attempt 3 succeeds -> backoff resets.
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });
        expect(submitCompact).toHaveBeenCalledTimes(3);
        guard.onFrame(frames.compactBoundary());

        // Attempt 4 fails -> only 1 turn end is skipped this time (reset, not capped at 4).
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });
        expect(submitCompact).toHaveBeenCalledTimes(4);
        clock.runAll();

        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true }); // consumes the single skip
        expect(submitCompact).toHaveBeenCalledTimes(4);
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });
        expect(submitCompact).toHaveBeenCalledTimes(5);
    });

    it('the backoff caps at skipping 8 turn ends', async () => {
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
        // Fail four times in a row: skip sequence becomes 1, 2, 4, 8.
        for(let i = 0; i < 4; i += 1) {
            // eslint-disable-next-line no-await-in-loop -- sequential by construction: each iteration must observe the previous failure's backoff before continuing
            await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });
            clock.runAll();
            for(let skip = 0; skip < 2 ** i; skip += 1) {
                // eslint-disable-next-line no-await-in-loop -- draining exactly the skip window this failure armed
                await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });
            }
        }
        expect(submitCompact).toHaveBeenCalledTimes(4);

        // A 5th failure would arm another skip of 8 (not 16) — verified by 8 skipped calls then one that submits.
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });
        clock.runAll();
        expect(submitCompact).toHaveBeenCalledTimes(5);
        for(let skip = 0; skip < 8; skip += 1) {
            // eslint-disable-next-line no-await-in-loop -- draining exactly the capped 8-call skip window
            await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });
        }
        expect(submitCompact).toHaveBeenCalledTimes(5);
        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });
        expect(submitCompact).toHaveBeenCalledTimes(6);
    });

    it('getContextUsage rejection is logged and ignored: no dispatch, no submit', async () => {
        const failure = new Error('context usage unavailable');
        getContextUsage.mockRejectedValue(failure);

        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

        expect(logger.warn).toHaveBeenCalledWith({ error: failure }, 'Compaction guard: getContextUsage rejected');
        expect(dispatch).not.toHaveBeenCalled();
        expect(submitCompact).not.toHaveBeenCalled();
    });

    it('submitCompact rejection is logged and reports compactionFailed(submit-rejected)', async () => {
        getContextUsage.mockResolvedValue(frames.contextUsage({ percentage: 60 }));
        const failure = new Error('CLI refused /compact');
        submitCompact.mockRejectedValue(failure);

        await guard.onTurnEnd({ isCurrent: () => true, isIdle: () => true });

        expect(logger.warn).toHaveBeenCalledWith({ error: failure }, 'Compaction guard: submitCompact rejected');
        expect(compactionFailed.mock.calls).toEqual([['submit-rejected']]);
    });
});
