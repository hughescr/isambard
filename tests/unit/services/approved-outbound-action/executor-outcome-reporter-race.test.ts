import type { Database } from 'bun:sqlite';
import { describe, test, expect, beforeEach, afterEach, jest, mock, spyOn } from 'bun:test';
import type { ButtonInteraction, Channel } from 'discord.js';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { PendingNotices } from '@/app/pending-notices';
import type { ChannelId } from '@/config';
import { ApprovalCardEditGate } from '@/integrations/discord/approvals/card-edit-gate';
import { ApprovedActionEscalationHandler } from '@/integrations/discord/approvals/escalation-interaction-handler';
import { createApprovedActionOutcomeDelivery } from '@/integrations/discord/approvals/outcome-delivery';
import { ApprovedOutboundActionBackend } from '@/services/approved-outbound-action/backend';
import { createApprovedOutboundActionExecutor, STALE_CLAIM_ERROR, type ApprovedOutboundActionExecutorLogger } from '@/services/approved-outbound-action/executor';
import { createApprovedActionOutcomeReporter } from '@/services/approved-outbound-action/outcome-reporter';
import { retryTransientFailures } from '@/services/approved-outbound-action/retry-on-reconnect';
import type { ApprovedOutboundAction, ApprovedOutboundActionType, UnverifiedApprovedOutboundAction } from '@/services/approved-outbound-action/types';
import type { ServiceHealthRegistry } from '@/services/health-registry';

/**
 * Drives the real {@link ApprovedOutboundActionBackend} on an in-memory SQLite database through
 * the real executor, outcome reporter, outcome delivery and escalation handler, so every guard of
 * the store (design §5.9: claim, settle, resolve, reset, escalate, outcome markers) is exercised
 * where production meets it, not assumed. The store's methods are async wrappers over synchronous
 * transactions, so an interleaving of two actors is driven by ordering the awaited calls: a
 * wrapper around one method lets a rival write land between the listing and the guarded write.
 */

const ACTION_ID = 'aaaaaaaa-1111-4222-8333-444444444444';
/** Every write starts at this one frozen instant; a test moves the clock with {@link setNow} where the revision must differ. */
const FROZEN_AT = '2026-09-24T10:00:00.000Z';
const DAY_MS = 24 * 60 * 60 * 1000;

/** The frozen instant plus `offsetMs`, as the wall clock every backend write reads. */
function setNow(offsetMs: number): void {
    jest.setSystemTime(new Date(Date.parse(FROZEN_AT) + offsetMs));
}

function makeLogger(): ApprovedOutboundActionExecutorLogger {
    return {
        debug: mock((): void => undefined),
        warn:  mock((): void => undefined),
        error: mock((): void => undefined),
        info:  mock((): void => undefined),
    };
}

function makeExecutors(): Record<ApprovedOutboundActionType, ReturnType<typeof mock<(params: Record<string, unknown>) => Promise<void>>>> {
    return {
        bsky_reply: mock(async (_params: Record<string, unknown>): Promise<void> => undefined),
        bsky_dm:    mock(async (_params: Record<string, unknown>): Promise<void> => undefined),
        email_send: mock(async (_params: Record<string, unknown>): Promise<void> => undefined),
    };
}

const DELIVERED_VERIFIERS = {
    bsky_reply: { check: async () => ({ verdict: 'delivered' as const }), contentKey: () => undefined },
    bsky_dm:    { check: async () => ({ verdict: 'delivered' as const }), contentKey: () => undefined },
    email_send: { check: async () => ({ verdict: 'delivered' as const }), contentKey: () => undefined },
};

const UNDETERMINED_VERIFIERS = {
    bsky_reply: { check: async () => ({ verdict: 'undetermined' as const, reason: 'n/a' }), contentKey: () => undefined },
    bsky_dm:    { check: async () => ({ verdict: 'undetermined' as const, reason: 'n/a' }), contentKey: () => undefined },
    email_send: { check: async () => ({ verdict: 'undetermined' as const, reason: 'n/a' }), contentKey: () => undefined },
};

async function flush(): Promise<void> {
    for(let turn = 0; turn < 50; turn++) {
        // eslint-disable-next-line no-await-in-loop -- each turn drains one microtask hop of the executor's promise chain.
        await Promise.resolve();
    }
}

/** Resend through the executor's own claim and settle, ending unknown again: a new unknown episode. Returns its revision. */
async function reclaimEndingUnknown(backend: ApprovedOutboundActionBackend): Promise<string> {
    const reset = await backend.get(ACTION_ID);
    const claimed = await backend.claim(reset!);
    await backend.settleClaim(claimed!, { state: 'unverified', lastError: 'fetch failed' });
    return (await backend.get(ACTION_ID))!.updatedAt;
}

describe('approved outbound action executor and outcome reporter, driven against the real backend', () => {
    let db: Database;
    let backend: ApprovedOutboundActionBackend;
    let registry: ServiceHealthRegistry;

    beforeEach(() => {
        jest.useFakeTimers();
        setNow(0);
        db = createTestDatabase();
        backend = new ApprovedOutboundActionBackend(db);
        registry = { isAvailable: mock((): boolean => true) } as unknown as ServiceHealthRegistry;
    });

    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
        db.close();
    });

    async function createApproved(type: ApprovedOutboundActionType = 'bsky_reply'): Promise<void> {
        await backend.create({
            id:           ACTION_ID,
            state:        'approved',
            type,
            params:       { text: 'hello' },
            approvalCard: { channelId: '111', messageId: '222' },
            createdAt:    FROZEN_AT,
            updatedAt:    FROZEN_AT,
        });
    }

    /** The row exactly as stored, bypassing the backend's schema parse. */
    function storedRow(): { state: string, claim_id: string | null, updated_at: string, last_error: string | null, ambiguous_sends: number | null } {
        return db.query<{ state: string, claim_id: string | null, updated_at: string, last_error: string | null, ambiguous_sends: number | null }, [string]>('SELECT state, claim_id, updated_at, last_error, ambiguous_sends FROM approved_actions WHERE id = ?').get(ACTION_ID)!;
    }

    test('a lost settle response, a reporter notification, and the executor\'s retry never double-count or clobber the outcome-notification marker', async () => {
        await createApproved();

        const executors = makeExecutors();
        const activityLogger = { log: mock(async (): Promise<void> => undefined) };
        const onOutcomeRecorded = mock((): void => undefined);
        const executor = createApprovedOutboundActionExecutor({
            backend,
            registry,
            executors,
            verifiers: DELIVERED_VERIFIERS,
            activityLogger,
            onOutcomeRecorded,
            logger:    makeLogger(),
            now:       () => Date.now(),
        });

        // Step 1: the executor's settle write lands, but its response is lost.
        const realSettle = backend.settleClaim.bind(backend);
        spyOn(backend, 'settleClaim').mockImplementationOnce(async (claimed, outcome) => {
            await realSettle(claimed, outcome);
            throw new Error('socket hang up');
        });
        await expect(executor.executeOnce()).rejects.toThrow('socket hang up');

        const afterLostResponse = await backend.get(ACTION_ID);
        expect(afterLostResponse).toMatchObject({ state: 'executed', outcomeReportPending: true });
        expect(afterLostResponse?.outcomeNotified).toBeUndefined();
        expect(afterLostResponse?.claimId).toBeUndefined();
        expect(executors.bsky_reply).toHaveBeenCalledTimes(1);
        expect(activityLogger.log).not.toHaveBeenCalled();
        expect(onOutcomeRecorded).not.toHaveBeenCalled();

        // Step 2: the outcome reporter's delivery notifies Izzy and persists the marker, frozen
        // mid-report (the card edit and `markOutcomeReported` have not happened yet).
        const notify = mock((): boolean => true);
        const pending = new PendingNotices(db, notify, makeLogger());
        pending.start();
        async function deliver(action: ApprovedOutboundAction): Promise<boolean> {
            return action.outcomeNotified === true || pending.queueOutcome(action, { source: 'test', key: action.id, text: 'sent', wake: true }) === true;
        }

        expect(await deliver(afterLostResponse!)).toBe(true);
        expect(notify).toHaveBeenCalledTimes(1);

        const afterNotified = await backend.get(ACTION_ID);
        expect(afterNotified).toMatchObject({ state: 'executed', outcomeReportPending: true, outcomeNotified: true });

        // Step 3: the executor retries the lost settle. The retry's guard (`state = sending AND
        // claim_id = <the resolved claim>`) no longer matches the now-`executed` row, so it is a
        // no-op: no double result count, no second activity event, no clobbered marker, no resend.
        expect(await executor.executeOnce()).toEqual({ executed: 0, failed: 0, unverified: 0 });

        const afterRetry = await backend.get(ACTION_ID);
        expect(afterRetry).toEqual(afterNotified);
        expect(executors.bsky_reply).toHaveBeenCalledTimes(1);
        expect(activityLogger.log).not.toHaveBeenCalled();
        expect(onOutcomeRecorded).not.toHaveBeenCalled();
        expect(notify).toHaveBeenCalledTimes(1);

        // Step 4: finish the report cycle for completeness — the marker survived, so the reporter
        // can now clear it durably.
        const reporter = createApprovedActionOutcomeReporter({ backend, deliver, logger: makeLogger() });
        expect(await reporter.reportOnce()).toEqual({ delivered: 1, pending: 0 });
        expect(notify).toHaveBeenCalledTimes(1);

        const afterReport = await backend.get(ACTION_ID);
        expect(afterReport?.outcomeNotified).toBeUndefined();
        expect(afterReport?.outcomeReportPending).toBeUndefined();
    });

    test('a destination-check resolution wins over a late timeout success without duplicate sent side effects', async () => {
        await createApproved();
        const send = Promise.withResolvers<undefined>();
        const executors = makeExecutors();
        executors.bsky_reply.mockImplementation(async () => send.promise);
        const logger = makeLogger();
        const activityLogger = { log: mock(async (): Promise<void> => undefined) };
        const onOutcomeRecorded = mock((): void => undefined);
        const executor = createApprovedOutboundActionExecutor({
            backend,
            registry,
            executors,
            verifiers:     DELIVERED_VERIFIERS,
            activityLogger,
            onOutcomeRecorded,
            logger,
            sendTimeoutMs: 1000,
            claimLeaseMs:  1001,
        });
        const pass = executor.executeOnce();
        await flush();
        jest.advanceTimersByTime(1000);
        await pass;

        const unverified = await backend.get(ACTION_ID);
        expect(unverified).toMatchObject({ state: 'unverified', outcomeReportPending: true });
        const resolved = await backend.resolveUnverified(unverified! as UnverifiedApprovedOutboundAction, 'executed');
        expect(resolved).toMatchObject({ state: 'executed', outcomeReportPending: true });

        send.resolve(undefined);
        await flush();

        expect(await backend.get(ACTION_ID)).toEqual(resolved);
        expect(activityLogger.log).not.toHaveBeenCalled();
        expect(onOutcomeRecorded).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
            { actionId: ACTION_ID, outcome: { state: 'executed' } },
            'Approved outbound action late success not recorded: its unverified row was already resolved elsewhere'
        );
    });

    test('a late timeout success from an earlier unknown episode cannot resolve a later episode of the same row (the revision guard)', async () => {
        await createApproved();
        const send = Promise.withResolvers<undefined>();
        const executors = makeExecutors();
        executors.bsky_reply.mockImplementation(async () => send.promise);
        const logger = makeLogger();
        const activityLogger = { log: mock(async (): Promise<void> => undefined) };
        const onOutcomeRecorded = mock((): void => undefined);
        const executor = createApprovedOutboundActionExecutor({
            backend,
            registry,
            executors,
            verifiers:     UNDETERMINED_VERIFIERS,
            activityLogger,
            onOutcomeRecorded,
            logger,
            sendTimeoutMs: 1000,
            claimLeaseMs:  1001,
        });
        const pass = executor.executeOnce();
        await flush();
        jest.advanceTimersByTime(1000);
        await pass;
        expect(await backend.get(ACTION_ID)).toMatchObject({ state: 'unverified' });
        expect(onOutcomeRecorded).toHaveBeenCalledTimes(1);

        // A destination check later finds the first send absent and the row is sent again, ending
        // unknown a second time: the row is `unverified` again, at a newer revision.
        setNow(60_000);
        const firstEpisode = await backend.get(ACTION_ID) as UnverifiedApprovedOutboundAction;
        await backend.resolveUnverified(firstEpisode, 'approved');
        setNow(120_000);
        const secondEpisode = await reclaimEndingUnknown(backend);
        expect(secondEpisode).not.toBe(firstEpisode.updatedAt);

        // The first send now reports success: its own revision is gone, so nothing is recorded.
        send.resolve(undefined);
        await flush();

        expect(await backend.get(ACTION_ID)).toMatchObject({ state: 'unverified', updatedAt: secondEpisode, ambiguousSends: 2 });
        expect(activityLogger.log).not.toHaveBeenCalled();
        expect(onOutcomeRecorded).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
            { actionId: ACTION_ID, outcome: { state: 'executed' } },
            'Approved outbound action late success not recorded: its unverified row was already resolved elsewhere'
        );
    });

    test('when two executors list the same approved row, only the one whose claim lands sends it', async () => {
        await createApproved();
        const executorsA = makeExecutors();
        const executorsB = makeExecutors();
        const make = (executors: ReturnType<typeof makeExecutors>) => createApprovedOutboundActionExecutor({
            backend,
            registry,
            executors,
            verifiers:         DELIVERED_VERIFIERS,
            onOutcomeRecorded: () => undefined,
            logger:            makeLogger(),
            now:               () => Date.now(),
        });

        const [resultA, resultB] = await Promise.all([make(executorsA).executeOnce(), make(executorsB).executeOnce()]);

        expect(executorsA.bsky_reply.mock.calls.length + executorsB.bsky_reply.mock.calls.length).toBe(1);
        expect(resultA.executed + resultB.executed).toBe(1);
        expect(await backend.get(ACTION_ID)).toMatchObject({ state: 'executed', outcomeReportPending: true });
    });

    test('an executor whose claim loses to a rival that claimed after the listing sends nothing and leaves the rival\'s claim standing', async () => {
        await createApproved();
        const executors = makeExecutors();
        const logger = makeLogger();
        let rivalClaim: string | undefined;
        const racingBackend = {
            listOpen:          backend.listOpen.bind(backend),
            listAll:           backend.listAll.bind(backend),
            settleClaim:       backend.settleClaim.bind(backend),
            resolveUnverified: backend.resolveUnverified.bind(backend),
            // The rival process's claim lands after this executor listed the row and before its own claim.
            claim:             async (listed: ApprovedOutboundAction) => {
                const rival = await backend.claim(listed);
                rivalClaim = rival?.claimId;
                return backend.claim(listed);
            },
        };
        const executor = createApprovedOutboundActionExecutor({
            backend:           racingBackend,
            registry,
            executors,
            verifiers:         DELIVERED_VERIFIERS,
            onOutcomeRecorded: () => undefined,
            logger,
            now:               () => Date.now(),
        });

        expect(await executor.executeOnce()).toEqual({ executed: 0, failed: 0, unverified: 0 });

        expect(rivalClaim).toBeDefined();
        expect(executors.bsky_reply).not.toHaveBeenCalled();
        expect(logger.info).toHaveBeenCalledWith({ actionId: ACTION_ID, type: 'bsky_reply' }, 'Skipping approved outbound action — already claimed elsewhere');
        expect(await backend.get(ACTION_ID)).toMatchObject({ state: 'sending', claimId: rivalClaim });
    });

    test('a send that finishes after another executor swept its stale claim records nothing, and the swept row stays unverified', async () => {
        await createApproved();
        const send = Promise.withResolvers<undefined>();
        const executorsA = makeExecutors();
        executorsA.bsky_reply.mockImplementation(async () => send.promise);
        const loggerA = makeLogger();
        const onRecordedA = mock((): void => undefined);
        const activityLogger = { log: mock(async (): Promise<void> => undefined) };
        const executorA = createApprovedOutboundActionExecutor({
            backend,
            registry,
            executors:         executorsA,
            verifiers:         DELIVERED_VERIFIERS,
            activityLogger,
            onOutcomeRecorded: onRecordedA,
            logger:            loggerA,
            now:               () => Date.now(),
        });
        const passA = executorA.executeOnce();
        await flush();
        expect(storedRow().state).toBe('sending');

        // Another process finds the claim older than the lease, so it settles it as unknown.
        setNow(16 * 60_000);
        const executorsB = makeExecutors();
        const onRecordedB = mock((): void => undefined);
        const executorB = createApprovedOutboundActionExecutor({
            backend,
            registry,
            executors:         executorsB,
            verifiers:         DELIVERED_VERIFIERS,
            onOutcomeRecorded: onRecordedB,
            logger:            makeLogger(),
            now:               () => Date.now(),
        });
        expect(await executorB.executeOnce()).toEqual({ executed: 0, failed: 0, unverified: 1 });
        expect(executorsB.bsky_reply).not.toHaveBeenCalled();
        expect(storedRow()).toMatchObject({ state: 'unverified', claim_id: null, last_error: STALE_CLAIM_ERROR, ambiguous_sends: 1 });
        const swept = await backend.get(ACTION_ID);

        // The first executor's send finally succeeds; its claim was resolved elsewhere, so its outcome is dropped.
        send.resolve(undefined);
        expect(await passA).toEqual({ executed: 0, failed: 0, unverified: 0 });

        expect(await backend.get(ACTION_ID)).toEqual(swept);
        expect(loggerA.warn).toHaveBeenCalledWith(
            { actionId: ACTION_ID, outcome: { state: 'executed' } },
            'Approved outbound action outcome not recorded: its claim was already resolved elsewhere'
        );
        expect(activityLogger.log).not.toHaveBeenCalled();
        expect(onRecordedA).not.toHaveBeenCalled();
        expect(onRecordedB).toHaveBeenCalledTimes(1);
    });

    test('two reconnect passes over one transiently failed row reset it once; the second is refused and logged', async () => {
        // A transaction reads the row and rewrites it under its guard in one step, so the revision
        // guard cannot be lost inside the store; the serialised outcome is that the pass that
        // reads the row second finds it already `approved` and its reset is an illegal transition.
        await backend.create({
            id:             ACTION_ID,
            state:          'failed',
            type:           'bsky_reply',
            params:         { text: 'hello' },
            lastError:      'rate limited',
            failureKind:    'transient',
            firstClaimedAt: FROZEN_AT,
            approvalCard:   { channelId: '111', messageId: '222' },
            createdAt:      FROZEN_AT,
            updatedAt:      FROZEN_AT,
        });
        const logger = makeLogger();

        await Promise.all([
            retryTransientFailures({ backend, logger }, 'bsky'),
            retryTransientFailures({ backend, logger }, 'bsky'),
        ]);

        expect(logger.info).toHaveBeenCalledTimes(1);
        expect(logger.info).toHaveBeenCalledWith({ service: 'bsky', reset: 1, skipped: 0 }, 'Reset transient approved outbound action failures on reconnect');
        expect(logger.warn).toHaveBeenCalledTimes(1);
        expect(logger.warn).toHaveBeenCalledWith(
            { service: 'bsky', error: expect.stringContaining('illegal transition approved -> approved') as string },
            'Failed to reset approved outbound actions on reconnect'
        );
        const reset = await backend.get(ACTION_ID);
        expect(reset).toMatchObject({ state: 'approved', firstClaimedAt: FROZEN_AT, lastError: 'rate limited' });
        expect(reset).not.toHaveProperty('failureKind');
    });

    test('settleClaim\'s claimId guard alone rejects a stale claim once the row is reclaimed under a new claimId while still sending', async () => {
        await createApproved();

        const approved = await backend.get(ACTION_ID);
        const staleClaim = await backend.claim(approved!);
        expect(staleClaim).toBeDefined();

        // A stale-claim sweep resets the row to `approved` without going through the backend (no
        // public `sending -> approved` reset path exists), so a second claim can take it under a
        // fresh claimId while the row is `sending` again — the shape settleClaim's claimId clause
        // (not its state clause, which still reads `sending`) must reject the first claim against.
        db.query('UPDATE approved_actions SET state = ?, claim_id = NULL WHERE id = ?').run('approved', ACTION_ID);

        const reclaimed = await backend.claim((await backend.get(ACTION_ID))!);
        expect(reclaimed).toBeDefined();
        expect(reclaimed!.claimId).not.toBe(staleClaim!.claimId);

        expect(await backend.settleClaim(staleClaim!, { state: 'executed' })).toBeUndefined();

        expect(await backend.get(ACTION_ID)).toMatchObject({ state: 'sending', claimId: reclaimed!.claimId });
    });

    test('settleClaim\'s state guard alone rejects a settle whose stale claimId matches a row that has moved off sending', async () => {
        await createApproved();

        const approved = await backend.get(ACTION_ID);
        const claimed = await backend.claim(approved!);
        expect(claimed).toBeDefined();

        // Contrived: force the row back to `approved` while leaving the claim's id in place, so
        // only settleClaim's state clause (not its claimId clause, which still matches) can reject
        // a settle bearing that claimId. Production code never produces this row shape on its own
        // — claimId is stripped on every transition but `claim` — but the guard must not depend on
        // that invariant holding to do its job.
        db.query('UPDATE approved_actions SET state = ? WHERE id = ?').run('approved', ACTION_ID);

        expect(await backend.settleClaim(claimed!, { state: 'executed' })).toBeUndefined();

        expect(await backend.get(ACTION_ID)).toMatchObject({ state: 'approved', claimId: claimed!.claimId });
    });

    describe('stop() joins the pass in flight', () => {
        /** Sorts after ACTION_ID, so every listing puts it second. */
        const SECOND_ID = 'aaaaaaaa-1111-4222-8333-555555555555';

        async function createApprovedRow(id: string): Promise<void> {
            await backend.create({
                id,
                state:        'approved',
                type:         'bsky_reply',
                params:       { text: 'hello' },
                approvalCard: { channelId: '111', messageId: '222' },
                createdAt:    FROZEN_AT,
                updatedAt:    FROZEN_AT,
            });
        }

        function rows(): { id: string, state: string, claim_id: string | null, outcome_report_pending: number | null }[] {
            return db.query<{ id: string, state: string, claim_id: string | null, outcome_report_pending: number | null }, []>('SELECT id, state, claim_id, outcome_report_pending FROM approved_actions ORDER BY id').all();
        }

        test('the executor\'s stop() waits for the send in flight and its settled claim, and claims no later row', async () => {
            await createApprovedRow(ACTION_ID);
            await createApprovedRow(SECOND_ID);
            const executors = makeExecutors();
            const sending = Promise.withResolvers<undefined>();
            const sent = Promise.withResolvers<undefined>();
            executors.bsky_reply.mockImplementationOnce(async (): Promise<void> => {
                sending.resolve(undefined);
                await sent.promise;
            });
            const executor = createApprovedOutboundActionExecutor({ backend, registry, executors, verifiers: DELIVERED_VERIFIERS, logger: makeLogger(), onOutcomeRecorded: mock((): void => undefined), pollIntervalMs: 1000 });
            executor.start();
            jest.advanceTimersByTime(1000);
            await sending.promise;

            let rowsAtStop: ReturnType<typeof rows> | undefined;
            const stopping = executor.stop().then(() => {
                rowsAtStop = rows();
                return undefined;
            });
            await flush();
            expect(rowsAtStop).toBeUndefined();

            sent.resolve(undefined);
            await stopping;

            expect(rowsAtStop).toEqual([
                { id: ACTION_ID, state: 'executed', claim_id: null, outcome_report_pending: 1 },
                { id: SECOND_ID, state: 'approved', claim_id: null, outcome_report_pending: null },
            ]);
            expect(executors.bsky_reply).toHaveBeenCalledTimes(1);
            expect(jest.getTimerCount()).toBe(0);
        });

        test('the outcome reporter\'s stop() waits for the report in flight and its cleared marker, and delivers no later report', async () => {
            for(const id of [ACTION_ID, SECOND_ID]) {
                // eslint-disable-next-line no-await-in-loop -- rows are set up one at a time.
                await createApprovedRow(id);
                // eslint-disable-next-line no-await-in-loop -- rows are set up one at a time.
                const claimed = await backend.claim((await backend.get(id))!);
                // eslint-disable-next-line no-await-in-loop -- rows are set up one at a time.
                await backend.settleClaim(claimed!, { state: 'executed' });
            }
            const delivering = Promise.withResolvers<undefined>();
            const delivered = Promise.withResolvers<boolean>();
            const deliver = mock(async (_action: ApprovedOutboundAction): Promise<boolean> => true);
            deliver.mockImplementationOnce(async (): Promise<boolean> => {
                delivering.resolve(undefined);
                return delivered.promise;
            });
            const reporter = createApprovedActionOutcomeReporter({ backend, deliver, logger: makeLogger(), pollIntervalMs: 1000 });
            reporter.start();
            jest.advanceTimersByTime(1000);
            await delivering.promise;

            let rowsAtStop: ReturnType<typeof rows> | undefined;
            const stopping = reporter.stop().then(() => {
                rowsAtStop = rows();
                return undefined;
            });
            await flush();
            expect(rowsAtStop).toBeUndefined();

            delivered.resolve(true);
            await stopping;

            expect(rowsAtStop).toEqual([
                { id: ACTION_ID, state: 'executed', claim_id: null, outcome_report_pending: null },
                { id: SECOND_ID, state: 'executed', claim_id: null, outcome_report_pending: 1 },
            ]);
            expect(deliver).toHaveBeenCalledTimes(1);
            expect(jest.getTimerCount()).toBe(0);
        });
    });

    describe('stop() and a send that finishes after its timeout', () => {
        interface Setup {
            executor: ReturnType<typeof createApprovedOutboundActionExecutor>
            send:     PromiseWithResolvers<undefined>
            activity: { log: ReturnType<typeof mock<() => Promise<void>>> }
            recorded: ReturnType<typeof mock<() => void>>
            timedOut: UnverifiedApprovedOutboundAction
        }

        /** A send that never answers within its timeout: the row is `unverified` and its send still pending. */
        async function timedOutSend(): Promise<Setup> {
            await createApproved();
            const send = Promise.withResolvers<undefined>();
            const executors = makeExecutors();
            executors.bsky_reply.mockImplementation(async () => send.promise);
            const activity = { log: mock(async (): Promise<void> => undefined) };
            const recorded = mock((): void => undefined);
            const executor = createApprovedOutboundActionExecutor({
                backend,
                registry,
                executors,
                verifiers:         UNDETERMINED_VERIFIERS,
                activityLogger:    activity,
                onOutcomeRecorded: recorded,
                logger:            makeLogger(),
                sendTimeoutMs:     1000,
                claimLeaseMs:      1001,
            });
            const pass = executor.executeOnce();
            await flush();
            jest.advanceTimersByTime(1000);
            await pass;
            const timedOut = await backend.get(ACTION_ID) as UnverifiedApprovedOutboundAction;
            expect(timedOut).toMatchObject({ state: 'unverified' });
            expect(recorded).toHaveBeenCalledTimes(1);
            return { executor, send, activity, recorded, timedOut };
        }

        test('stop() resolves while the send is still pending, and a send that then succeeds touches no storage', async () => {
            const { executor, send, activity, recorded, timedOut } = await timedOutSend();
            const resolve = spyOn(backend, 'resolveUnverified');

            await executor.stop();
            send.resolve(undefined);
            await flush();

            expect(resolve).not.toHaveBeenCalled();
            expect(activity.log).not.toHaveBeenCalled();
            expect(recorded).toHaveBeenCalledTimes(1);
            expect(await backend.get(ACTION_ID)).toEqual(timedOut);
        });

        test('a send that succeeds before stop() is recorded, and stop() waits for that write', async () => {
            const { executor, send, activity, recorded } = await timedOutSend();
            const realResolve = backend.resolveUnverified.bind(backend);
            const writing = Promise.withResolvers<undefined>();
            const written = Promise.withResolvers<undefined>();
            spyOn(backend, 'resolveUnverified').mockImplementation(async (row, to) => {
                writing.resolve(undefined);
                await written.promise;
                return realResolve(row, to);
            });
            send.resolve(undefined);
            await writing.promise;

            let stopped = false;
            const stopping = executor.stop().then(() => {
                stopped = true;
                return undefined;
            });
            await flush();
            expect(stopped).toBe(false);

            written.resolve(undefined);
            await stopping;

            expect(await backend.get(ACTION_ID)).toMatchObject({ state: 'executed' });
            expect(activity.log).toHaveBeenCalledTimes(1);
            expect(recorded).toHaveBeenCalledTimes(2);
        });

        test('a send that succeeds after a stop() and a start() is recorded again', async () => {
            const { executor, send, activity, recorded } = await timedOutSend();

            await executor.stop();
            executor.start();
            send.resolve(undefined);
            await flush();
            await executor.stop();

            expect(await backend.get(ACTION_ID)).toMatchObject({ state: 'executed' });
            expect(activity.log).toHaveBeenCalledTimes(1);
            expect(recorded).toHaveBeenCalledTimes(2);
        });
    });

    describe('stop() between destination checks', () => {
        const SECOND_ID = 'aaaaaaaa-1111-4222-8333-555555555555';

        /** Two unknown rows, both due for a destination check. */
        async function twoDueRows(): Promise<void> {
            for(const id of [ACTION_ID, SECOND_ID]) {
                // eslint-disable-next-line no-await-in-loop -- rows are set up one at a time.
                await backend.create({
                    id,
                    state:        'approved',
                    type:         'bsky_reply',
                    params:       { text: 'hello' },
                    approvalCard: { channelId: '111', messageId: '222' },
                    createdAt:    FROZEN_AT,
                    updatedAt:    FROZEN_AT,
                });
                // eslint-disable-next-line no-await-in-loop -- rows are set up one at a time.
                const claimed = await backend.claim((await backend.get(id))!);
                // eslint-disable-next-line no-await-in-loop -- rows are set up one at a time.
                await backend.settleClaim(claimed!, { state: 'unverified', lastError: 'fetch failed' });
            }
            setNow(2000);
        }

        function states(): string[] {
            return db.query<{ state: string }, []>('SELECT state FROM approved_actions ORDER BY id').all().map(row => row.state);
        }

        function build(check: ReturnType<typeof mock<() => Promise<{ verdict: 'delivered' }>>>) {
            return createApprovedOutboundActionExecutor({
                backend,
                registry,
                executors:         makeExecutors(),
                verifiers:         { ...DELIVERED_VERIFIERS, bsky_reply: { check, contentKey: () => undefined } },
                onOutcomeRecorded: mock((): void => undefined),
                logger:            makeLogger(),
                pollIntervalMs:    1000,
                verifyDelayMs:     1000,
            });
        }

        test('a stop() during the first check records its outcome, starts no second check and resolves', async () => {
            await twoDueRows();
            const checking = Promise.withResolvers<undefined>();
            const answer = Promise.withResolvers<{ verdict: 'delivered' }>();
            const check = mock(async (): Promise<{ verdict: 'delivered' }> => {
                checking.resolve(undefined);
                return answer.promise;
            });
            const executor = build(check);
            executor.start();
            jest.advanceTimersByTime(1000);
            await checking.promise;

            let stopped = false;
            const stopping = executor.stop().then(() => {
                stopped = true;
                return undefined;
            });
            await flush();
            expect(stopped).toBe(false);

            answer.resolve({ verdict: 'delivered' });
            await stopping;

            expect(check).toHaveBeenCalledTimes(1);
            expect(states()).toEqual(['executed', 'unverified']);
        });

        test('without a stop(), both due rows are checked', async () => {
            await twoDueRows();
            const check = mock(async (): Promise<{ verdict: 'delivered' }> => ({ verdict: 'delivered' }));

            expect(await build(check).executeOnce()).toEqual({ executed: 2, failed: 0, unverified: 0 });

            expect(check).toHaveBeenCalledTimes(2);
            expect(states()).toEqual(['executed', 'executed']);
        });
    });
});

describe('outcome reporting, escalation and the admin\'s controls (#125), driven against the real backend', () => {
    const ADMIN = '1234567890';
    let db: Database;
    let backend: ApprovedOutboundActionBackend;

    beforeEach(() => {
        jest.useFakeTimers();
        setNow(0);
        db = createTestDatabase();
        backend = new ApprovedOutboundActionBackend(db);
    });

    afterEach(() => {
        jest.restoreAllMocks();
        jest.useRealTimers();
        db.close();
    });

    async function createUnknown(overrides: Partial<ApprovedOutboundAction> = {}): Promise<void> {
        await backend.create({
            id:             ACTION_ID,
            state:          'unverified',
            type:           'email_send',
            params:         { uid: 42 },
            lastError:      'fetch failed',
            firstClaimedAt: FROZEN_AT,
            approvalCard:   { channelId: '111', messageId: '222' },
            createdAt:      FROZEN_AT,
            updatedAt:      FROZEN_AT,
            ...overrides,
        });
    }

    /** The admin channel's ping message, as Discord answers a send. */
    const PING = { channelId: '333', messageId: '444' };

    function makeDiscord(cardEdits = new ApprovalCardEditGate()) {
        const edit = mock(async (messageId: string, options: { components: unknown[] }): Promise<unknown> => ({ url: `https://discord.com/channels/g/c/${messageId}`, options }));
        const send = mock(async (_options: unknown): Promise<unknown> => ({ channelId: PING.channelId, id: PING.messageId }));
        const channel = { isTextBased: () => true, isSendable: () => true, messages: { edit }, send } as unknown as Channel;
        const notify = mock((): boolean => true);
        const pending = new PendingNotices(db, () => true, makeLogger());
        const deliver = createApprovedActionOutcomeDelivery({
            fetchChannel:   async () => channel,
            isDiscordReady: () => true,
            queueOutcome:   (action, notice) => {
                notify();
                return pending.queueOutcome(action, notice);
            },
            backend,
            cardEdits,
            adminChannelId: 'admin-review' as ChannelId,
            adminUserId:    ADMIN,
        });
        return { edit, send, notify, deliver };
    }

    function makeHandler(cardEdits = new ApprovalCardEditGate()) {
        const wakeExecutor = mock((): void => undefined);
        const handler = new ApprovedActionEscalationHandler({ backend, adminUserId: ADMIN, wakeReporter: () => undefined, wakeExecutor, cardEdits });
        return { handler, wakeExecutor };
    }

    function click(prefix: string, revision: string, messageId = '222') {
        const reply = mock(async (_options: unknown): Promise<unknown> => ({}));
        const update = mock(async (_options: unknown): Promise<unknown> => ({}));
        const interaction = { customId: `${prefix}:${ACTION_ID}:${revision}`, user: { id: ADMIN }, message: { id: messageId }, reply, update } as unknown as ButtonInteraction;
        return { interaction, reply, update };
    }

    function controlsShown(edit: ReturnType<typeof mock<(messageId: string, options: { components: unknown[] }) => Promise<unknown>>>): boolean[] {
        return edit.mock.calls.map(([, options]) => options.components.length > 0);
    }

    const resendEndingUnknown = async (): Promise<string> => reclaimEndingUnknown(backend);

    test('escalates at exactly 24 h, pings once across a restart, and a later unknown episode regains only the controls', async () => {
        await createUnknown();
        const discord = makeDiscord();
        const reporterAt = (at: number) => createApprovedActionOutcomeReporter({ backend, deliver: discord.deliver, logger: makeLogger(), now: () => at });

        expect(await reporterAt(Date.parse(FROZEN_AT) + DAY_MS - 1).reportOnce()).toEqual({ delivered: 0, pending: 0 });
        expect(discord.edit).not.toHaveBeenCalled();

        expect(await reporterAt(Date.parse(FROZEN_AT) + DAY_MS).reportOnce()).toEqual({ delivered: 1, pending: 0 });
        expect(discord.send).toHaveBeenCalledTimes(1);
        expect(discord.notify).not.toHaveBeenCalled();
        expect(await backend.get(ACTION_ID)).toMatchObject({ state: 'unverified', updatedAt: FROZEN_AT, escalated: true });
        expect(await backend.getAdminPing(ACTION_ID)).toStrictEqual({});

        // A restarted reporter finds nothing to do: the episode is escalated and its report cleared.
        expect(await reporterAt(Date.parse(FROZEN_AT) + (2 * DAY_MS)).reportOnce()).toEqual({ delivered: 0, pending: 0 });
        expect(discord.send).toHaveBeenCalledTimes(1);

        // The admin authorises a resend; the resend's own send ends unknown again.
        setNow(2 * DAY_MS);
        const { handler, wakeExecutor } = makeHandler();
        await handler.handleButton(click('approved-action-resend', FROZEN_AT).interaction);
        expect(wakeExecutor).toHaveBeenCalledTimes(1);
        const reset = await backend.get(ACTION_ID);
        expect(reset).toMatchObject({ state: 'approved' });
        expect(reset).not.toHaveProperty('escalated');
        const secondEpisode = await resendEndingUnknown();

        // Its interim report goes out as usual, then 24 h later the controls return without a second ping.
        expect(await reporterAt(Date.parse(secondEpisode)).reportOnce()).toEqual({ delivered: 1, pending: 0 });
        expect(await reporterAt(Date.parse(secondEpisode) + DAY_MS).reportOnce()).toEqual({ delivered: 1, pending: 0 });
        expect(controlsShown(discord.edit)).toEqual([true, false, true]);
        expect(discord.send).toHaveBeenCalledTimes(1);
    });

    test('a destination check that decides first wins; the admin click changes nothing', async () => {
        await createUnknown({ escalated: true });
        const listed = (await backend.get(ACTION_ID)) as UnverifiedApprovedOutboundAction;
        expect(await backend.resolveUnverified(listed, 'executed')).toBeDefined();

        const { handler, wakeExecutor } = makeHandler();
        const fakeClick = click('approved-action-resend', FROZEN_AT);
        await handler.handleButton(fakeClick.interaction);

        expect(fakeClick.reply).toHaveBeenCalledTimes(1);
        expect(wakeExecutor).not.toHaveBeenCalled();
        expect(await backend.get(ACTION_ID)).toMatchObject({ state: 'executed' });
    });

    test('a double Resend resets once, and only the executor\'s claim sends it, once', async () => {
        await createUnknown({ escalated: true });
        const { handler } = makeHandler();
        const first = click('approved-action-resend', FROZEN_AT);
        const second = click('approved-action-resend', FROZEN_AT);
        await Promise.all([handler.handleButton(first.interaction), handler.handleButton(second.interaction)]);
        expect(first.update.mock.calls.length + second.update.mock.calls.length).toBe(1);

        const executors = makeExecutors();
        const executor = createApprovedOutboundActionExecutor({
            backend,
            registry:          { isAvailable: () => true } as unknown as ServiceHealthRegistry,
            executors,
            verifiers:         UNDETERMINED_VERIFIERS,
            onOutcomeRecorded: () => undefined,
            logger:            makeLogger(),
        });
        await executor.executeOnce();
        await executor.executeOnce();

        expect(executors.email_send).toHaveBeenCalledTimes(1);
        expect(await backend.get(ACTION_ID)).toMatchObject({ state: 'executed' });
    });

    test('a timed-out send that succeeds after its row was escalated and the admin pinged still resolves the row (#126)', async () => {
        await createUnknown({ state: 'approved', lastError: undefined, firstClaimedAt: undefined });
        const send = Promise.withResolvers<undefined>();
        const executors = makeExecutors();
        executors.email_send.mockImplementation(async () => send.promise);
        const executor = createApprovedOutboundActionExecutor({
            backend,
            registry:          { isAvailable: () => true } as unknown as ServiceHealthRegistry,
            executors,
            verifiers:         UNDETERMINED_VERIFIERS,
            onOutcomeRecorded: () => undefined,
            logger:            makeLogger(),
            sendTimeoutMs:     1000,
            claimLeaseMs:      1001,
        });
        const pass = executor.executeOnce();
        await flush();
        jest.advanceTimersByTime(1000);
        await pass;
        const episode = (await backend.get(ACTION_ID))!.updatedAt;

        // The interim report, then the escalation a day later with its admin ping.
        const discord = makeDiscord();
        expect(await createApprovedActionOutcomeReporter({ backend, deliver: discord.deliver, logger: makeLogger(), now: () => Date.parse(episode) }).reportOnce()).toEqual({ delivered: 1, pending: 0 });
        expect(await createApprovedActionOutcomeReporter({ backend, deliver: discord.deliver, logger: makeLogger(), now: () => Date.parse(episode) + DAY_MS }).reportOnce()).toEqual({ delivered: 1, pending: 0 });
        expect(discord.send).toHaveBeenCalledTimes(1);

        send.resolve(undefined);
        await flush();

        expect(await backend.get(ACTION_ID)).toMatchObject({ state: 'executed', outcomeReportPending: true });
        expect(await backend.getAdminPing(ACTION_ID)).toStrictEqual({});
    });

    test('a ping Discord accepted while a check moved the row on is still recorded, so a later episode never pings again', async () => {
        await createUnknown();
        const discord = makeDiscord();
        discord.send.mockImplementation(async () => {
            // The destination check decides "definitely absent" while Discord is taking the ping.
            await backend.resolveUnverified((await backend.get(ACTION_ID)) as UnverifiedApprovedOutboundAction, 'approved');
            return { channelId: PING.channelId, id: PING.messageId };
        });
        const reporterAt = (at: number) => createApprovedActionOutcomeReporter({ backend, deliver: discord.deliver, logger: makeLogger(), now: () => at });

        await reporterAt(Date.parse(FROZEN_AT) + DAY_MS).reportOnce();
        expect(await backend.get(ACTION_ID)).toMatchObject({ state: 'approved' });
        expect(await backend.getAdminPing(ACTION_ID)).toStrictEqual({});

        const secondEpisode = await resendEndingUnknown();
        await reporterAt(Date.parse(secondEpisode) + DAY_MS).reportOnce();
        expect(await backend.get(ACTION_ID)).toMatchObject({ state: 'unverified', escalated: true });
        expect(discord.send).toHaveBeenCalledTimes(1);
    });

    test('a row whose card can never be edited keeps working controls on its one ping across unknown episodes', async () => {
        await createUnknown();
        const discord = makeDiscord();
        const cardEdit = discord.edit.getMockImplementation()!;
        discord.edit.mockImplementation(async (messageId, options) => {
            if(messageId === '222') {
                throw Object.assign(new Error('Unknown Message'), { status: 404, code: 10_008 });
            }
            return cardEdit(messageId, options);
        });
        const reporterAt = (at: number) => createApprovedActionOutcomeReporter({ backend, deliver: discord.deliver, logger: makeLogger(), now: () => at });

        await reporterAt(Date.parse(FROZEN_AT) + DAY_MS).reportOnce();
        expect(discord.send).toHaveBeenCalledTimes(1);
        expect(await backend.getAdminPing(ACTION_ID)).toStrictEqual({ message: PING });

        // The admin resends from the ping; the resend ends unknown again.
        setNow(2 * DAY_MS);
        await makeHandler().handler.handleButton(click('approved-action-resend', FROZEN_AT, PING.messageId).interaction);
        const secondEpisode = await resendEndingUnknown();

        // 24 h into the new episode the ping regains controls for it, without a second ping.
        await reporterAt(Date.parse(secondEpisode)).reportOnce();
        discord.edit.mockClear();
        await reporterAt(Date.parse(secondEpisode) + DAY_MS).reportOnce();
        expect(discord.edit.mock.calls.map(([messageId]) => messageId)).toEqual([PING.messageId]);
        expect(controlsShown(discord.edit)).toEqual([true]);
        const [controls] = (discord.edit.mock.calls[0][1] as unknown as { components: { toJSON: () => { components: { custom_id: string }[] } }[] }).components.map(row => row.toJSON());
        expect(controls.components.map(button => button.custom_id)).toEqual([`approved-action-mark-sent:${ACTION_ID}:${secondEpisode}`, `approved-action-resend:${ACTION_ID}:${secondEpisode}`]);
        expect(discord.send).toHaveBeenCalledTimes(1);
    });

    test('a check that decides a row whose ping carries the controls shows the outcome on that ping without them, and a late click changes nothing', async () => {
        await createUnknown();
        const discord = makeDiscord();
        const cardEdit = discord.edit.getMockImplementation()!;
        discord.edit.mockImplementation(async (messageId, options) => {
            if(messageId === '222') {
                throw Object.assign(new Error('Unknown Message'), { status: 404, code: 10_008 });
            }
            return cardEdit(messageId, options);
        });
        const reporter = createApprovedActionOutcomeReporter({ backend, deliver: discord.deliver, logger: makeLogger(), now: () => Date.parse(FROZEN_AT) + DAY_MS });
        await reporter.reportOnce();
        const escalated = await backend.get(ACTION_ID);
        setNow(DAY_MS + 1);
        const resolved = await backend.resolveUnverified(escalated! as UnverifiedApprovedOutboundAction, 'executed');
        discord.edit.mockClear();

        expect(await reporter.reportOnce()).toEqual({ delivered: 1, pending: 0 });

        expect(discord.edit.mock.calls.map(([messageId]) => messageId)).toEqual([PING.messageId]);
        expect(controlsShown(discord.edit)).toEqual([false]);
        const decided = await backend.get(ACTION_ID);
        expect(decided).toMatchObject({ state: 'executed', updatedAt: resolved!.updatedAt });
        const late = click('approved-action-resend', FROZEN_AT, PING.messageId);
        const { handler, wakeExecutor } = makeHandler();
        await handler.handleButton(late.interaction);
        expect(late.reply).toHaveBeenCalledTimes(1);
        expect(late.update).not.toHaveBeenCalled();
        expect(wakeExecutor).not.toHaveBeenCalled();
        expect(await backend.get(ACTION_ID)).toEqual(decided);
    });

    test('a queued but unconsumed interim notice does not hold back escalation', async () => {
        await createUnknown({ outcomeReportPending: true });
        const discord = makeDiscord();

        const pass = await createApprovedActionOutcomeReporter({ backend, deliver: discord.deliver, logger: makeLogger(), now: () => Date.parse(FROZEN_AT) + (2 * DAY_MS) }).reportOnce();

        expect(pass).toEqual({ delivered: 1, pending: 0 });
        expect(controlsShown(discord.edit)).toEqual([true]);
        expect(discord.send).toHaveBeenCalledTimes(1);
        expect(await backend.get(ACTION_ID)).toMatchObject({ state: 'unverified', escalated: true });
        expect(await backend.get(ACTION_ID)).not.toHaveProperty('outcomeReportPending');
        expect(await backend.getAdminPing(ACTION_ID)).toStrictEqual({});
        expect(db.query('SELECT COUNT(*) AS count FROM pending_notices').get()).toEqual({ count: 1 });
    });

    test('an escalation still waiting on the card when the admin resends never paints stale controls over the resend', async () => {
        await createUnknown({ escalated: true, outcomeReportPending: true, outcomeNotified: true });
        const cardEdits = new ApprovalCardEditGate();
        const discord = makeDiscord(cardEdits);
        const escalatedSnapshot = await backend.get(ACTION_ID);
        const resend = click('approved-action-resend', FROZEN_AT);
        // The admin's click holds the card first; the escalation's delivery queues behind it.
        const clicked = makeHandler(cardEdits).handler.handleButton(resend.interaction);
        const delivered = discord.deliver(escalatedSnapshot!);

        await clicked;
        expect(await delivered).toBe(false);
        expect(resend.update).toHaveBeenCalledTimes(1);
        expect(discord.edit).not.toHaveBeenCalled();
        expect(await backend.get(ACTION_ID)).toMatchObject({ state: 'approved' });
    });

    test('the notified-marker guard: an interim report whose row a check resolved mid-delivery is not marked, and the new outcome is reported afresh', async () => {
        await createUnknown({ outcomeReportPending: true });
        const discord = makeDiscord();
        const interim = (await backend.get(ACTION_ID)) as UnverifiedApprovedOutboundAction;
        // Izzy accepts the interim notification; while it is being accepted a destination check finds the message.
        // The backend's write runs synchronously inside the call, so it has landed when notify returns.
        discord.notify.mockImplementationOnce(() => {
            setNow(1000);
            void backend.resolveUnverified(interim, 'executed');
            return true;
        });
        const reporter = createApprovedActionOutcomeReporter({ backend, deliver: discord.deliver, logger: makeLogger(), now: () => Date.parse(FROZEN_AT) });

        expect(await reporter.reportOnce()).toEqual({ delivered: 0, pending: 1 });
        expect(discord.edit).not.toHaveBeenCalled();
        const resolved = await backend.get(ACTION_ID);
        expect(resolved).toMatchObject({ state: 'executed', outcomeReportPending: true });
        expect(resolved).not.toHaveProperty('outcomeNotified');

        expect(await reporter.reportOnce()).toEqual({ delivered: 1, pending: 0 });
        expect(discord.notify).toHaveBeenCalledTimes(2);
        expect(controlsShown(discord.edit)).toEqual([false]);
        const reported = await backend.get(ACTION_ID);
        expect(reported).toMatchObject({ state: 'executed' });
        expect(reported).not.toHaveProperty('outcomeReportPending');
        expect(reported).not.toHaveProperty('outcomeNotified');
    });

    test('the reported-marker guard: a row that moved on while its report was delivered keeps the new outcome\'s marker', async () => {
        await createUnknown({ outcomeReportPending: true });
        const discord = makeDiscord();
        const reporter = createApprovedActionOutcomeReporter({
            backend,
            logger:  makeLogger(),
            now:     () => Date.parse(FROZEN_AT),
            deliver: async (action) => {
                const delivered = await discord.deliver(action);
                // A destination check decides after the report went out but before its marker is cleared.
                setNow(1000);
                await backend.resolveUnverified(action as UnverifiedApprovedOutboundAction, 'executed');
                return delivered;
            },
        });

        expect(await reporter.reportOnce()).toEqual({ delivered: 1, pending: 0 });

        const moved = await backend.get(ACTION_ID);
        expect(moved).toMatchObject({ state: 'executed', outcomeReportPending: true });
        expect(moved).not.toHaveProperty('outcomeNotified');

        const plain = createApprovedActionOutcomeReporter({ backend, deliver: discord.deliver, logger: makeLogger(), now: () => Date.parse(FROZEN_AT) });
        expect(await plain.reportOnce()).toEqual({ delivered: 1, pending: 0 });
        expect(await backend.get(ACTION_ID)).not.toHaveProperty('outcomeReportPending');
    });

    test('the escalate guard: a row another process escalated after this reporter listed it is skipped, then reported once on the next pass', async () => {
        await createUnknown();
        const discord = makeDiscord();
        const racing = {
            escalate:              backend.escalate.bind(backend),
            markOutcomeReported:   backend.markOutcomeReported.bind(backend),
            listOutcomeReportWork: async (before: string) => {
                const listed = await backend.listOutcomeReportWork(before);
                await backend.escalate(listed[0]);
                return listed;
            },
        };
        const logger = makeLogger();
        const reporter = createApprovedActionOutcomeReporter({ backend: racing, deliver: discord.deliver, logger, now: () => Date.parse(FROZEN_AT) + DAY_MS });

        expect(await reporter.reportOnce()).toEqual({ delivered: 0, pending: 0 });
        expect(logger.warn).not.toHaveBeenCalled();
        expect(discord.send).not.toHaveBeenCalled();
        expect(discord.edit).not.toHaveBeenCalled();
        expect(await backend.get(ACTION_ID)).toMatchObject({ state: 'unverified', escalated: true, outcomeReportPending: true, outcomeNotified: true });

        expect(await reporter.reportOnce()).toEqual({ delivered: 1, pending: 0 });
        expect(discord.send).toHaveBeenCalledTimes(1);
        expect(controlsShown(discord.edit)).toEqual([true]);
    });

    test('the escalate guard: a row a destination check resolved after this reporter listed it is not escalated or pinged', async () => {
        await createUnknown();
        const discord = makeDiscord();
        const racing = {
            escalate:              backend.escalate.bind(backend),
            markOutcomeReported:   backend.markOutcomeReported.bind(backend),
            listOutcomeReportWork: async (before: string) => {
                const listed = await backend.listOutcomeReportWork(before);
                setNow(DAY_MS);
                await backend.resolveUnverified(listed[0] as UnverifiedApprovedOutboundAction, 'executed');
                return listed;
            },
        };
        const logger = makeLogger();
        const reporter = createApprovedActionOutcomeReporter({ backend: racing, deliver: discord.deliver, logger, now: () => Date.parse(FROZEN_AT) + DAY_MS });

        expect(await reporter.reportOnce()).toEqual({ delivered: 0, pending: 0 });
        expect(logger.warn).not.toHaveBeenCalled();
        expect(discord.send).not.toHaveBeenCalled();
        const resolved = await backend.get(ACTION_ID);
        expect(resolved).toMatchObject({ state: 'executed', outcomeReportPending: true });
        expect(resolved).not.toHaveProperty('escalated');
        expect(await backend.getAdminPing(ACTION_ID)).toBeUndefined();
    });
});
