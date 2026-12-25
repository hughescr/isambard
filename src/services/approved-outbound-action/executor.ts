import { truncate } from 'lodash-es';
import { ZodError } from 'zod';
import type { ServiceHealthRegistry } from '../health-registry';
import { DEFAULT_POLL_INTERVAL_MS, MAX_POLL_INTERVAL_MS, createSingleFlightLoop, type SingleFlightLoop } from '../single-flight-loop';
import type { ServiceLogger, ServiceName } from '../types';
import type { ApprovedOutboundActionBackend } from './backend';
import { DEFAULT_VERIFY_DELAY_MS, createDeliveryVerification } from './delivery-verification';
import { raceSendTimeout } from './send-timeout';
import {
    approvedOutboundActionTypeSchema,
    deliveryWindowStart,
    isClaimed,
    isPastSendWindow,
    isUnverified,
    type ApprovedOutboundAction,
    type ApprovedOutboundActionType,
    type ClaimedApprovedOutboundAction,
    type ClaimOutcome,
    type DeliveryVerifier,
    type SendAttempt,
    type SendFailureKind,
    type UnverifiedApprovedOutboundAction
} from './types';
import { ApprovedDraftChangedError, BskyAuthError, BskyError, BskyRateLimitError, BskyValidationError, InvariantViolationError, readerText, WildDuckError } from '@/errors';
import type { ActivityLogEntry, ActivityLogger } from '@/storage';

/** Logger interface for the approved-outbound-action executor. Alias for {@link ServiceLogger}. */
export type ApprovedOutboundActionExecutorLogger = ServiceLogger;

type SentActivityType = 'email-sent' | 'bsky-post-sent' | 'bsky-dm-sent';

function sentActivityFor(type: ApprovedOutboundActionType): ActivityLogEntry<SentActivityType> {
    switch(type) {
        case 'email_send': {
            return { type: 'email-sent', summary: 'Email sent' };
        }
        case 'bsky_reply': {
            return { type: 'bsky-post-sent', summary: 'Bluesky reply posted' };
        }
        case 'bsky_dm': {
            return { type: 'bsky-dm-sent', summary: 'Bluesky DM sent' };
        }
    }
}

/**
 * How long one external send may take before its outcome is recorded as unknown (2 minutes).
 * It must exceed the clients' own worst case — WildDuck's 30 s per-request timeout, plus one
 * re-auth and one retry, is about 90 s — so a send that would still have answered is not cut off.
 */
export const DEFAULT_SEND_TIMEOUT_MS = 120_000;

/**
 * How old a `sending` row's claim must be before any executor treats it as abandoned (15
 * minutes): a process died, or restarted after its outcome write failed, between claim and
 * settle. Far above the send timeout, so a live claim is never swept.
 */
export const DEFAULT_CLAIM_LEASE_MS = 15 * 60_000;

/** The shortest wait before a refused send is tried again while its service stays online (15 minutes). */
export const MIN_RETRY_DELAY_MS = 15 * 60_000;

/** The lastError recorded for a send that timed out: it may or may not have been delivered. */
export function sendTimedOutError(timeoutMs: number): string {
    return `No response within ${timeoutMs / 1000}s, so it may or may not have been delivered.`;
}

/**
 * The longest lastError a failed send records (500 characters, a longer message cut to fit with
 * an ellipsis): it is stored in the row and shown to the admin and Izzy, so no send's error
 * message — a gateway's whole error page, say — can swell the row.
 */
export const LAST_ERROR_MAX_LENGTH = 500;

/** The lastError recorded for a claim abandoned between claim and settle. */
export const STALE_CLAIM_ERROR = 'The send was interrupted before its outcome was recorded, so it may or may not have been delivered.';

interface ApprovedOutboundActionExecutorDeps {
    backend:           Pick<ApprovedOutboundActionBackend, 'listOpen' | 'claim' | 'settleClaim' | 'resolveUnverified' | 'expire' | 'listAll'>
    registry:          ServiceHealthRegistry
    /** Each action type's send; `attempt` names the row and says whether it was ever claimed before this send. */
    executors:         Record<ApprovedOutboundActionType, (params: Record<string, unknown>, signal: AbortSignal, attempt: SendAttempt) => Promise<void>>
    /** How each action type's destination is checked when a send's outcome is unknown (#108). */
    verifiers:         Record<ApprovedOutboundActionType, DeliveryVerifier>
    logger:            ServiceLogger
    /** Best-effort event sink for sends that have already settled durably as executed. */
    activityLogger?:   ActivityLogger<SentActivityType>
    /**
     * Called after each durable outcome write (`executed`, `failed` or `unverified`), so the
     * outcome reporter can report it straight away. The write itself carries the report's outbox
     * marker (`outcomeReportPending`), so a lost signal only delays the report until its next poll.
     */
    onOutcomeRecorded: () => void
    pollIntervalMs?:   number
    /** Per-send timeout, which also bounds each destination check; defaults to {@link DEFAULT_SEND_TIMEOUT_MS}. */
    sendTimeoutMs?:    number
    /** Claim lease; defaults to {@link DEFAULT_CLAIM_LEASE_MS}. Must exceed the send timeout. */
    claimLeaseMs?:     number
    /** First destination-check delay; defaults to {@link DEFAULT_VERIFY_DELAY_MS}. */
    verifyDelayMs?:    number
    /** Clock for the claim lease, the send window and the check and retry schedules, in epoch milliseconds; defaults to `Date.now`. */
    now?:              () => number
}

interface ExecuteOnceResult {
    executed:   number
    /** Refused sends, and rows closed because their send window had passed. */
    failed:     number
    /** Sends whose outcome is unknown, now waiting for a destination check. */
    unverified: number
}

export interface ApprovedOutboundActionExecutor {
    start(): void
    /**
     * Stops every lane: each finishes the send in hand (its outcome write included), claims
     * no further row, and schedules nothing. Resolves once every lane's pass has settled.
     */
    stop(): Promise<void>
    /**
     * Run as soon as possible instead of waiting for the next poll — called when an approved
     * row is created or its service comes back online. Never starts a second concurrent run of
     * any one service's lane.
     */
    wake(): void
    /** Run every service's lane once and sum their results; rejects with the first lane's failure. */
    executeOnce(): Promise<ExecuteOnceResult>
}

/** The service that must be available before an action of this type can execute. */
export function requiredServiceFor(type: ApprovedOutboundActionType): ServiceName {
    switch(type) {
        case 'bsky_reply':
        case 'bsky_dm': {
            return 'bsky';
        }
        case 'email_send': {
            return 'email';
        }
    }
}

/** Every service some action type needs, in first-seen order: one executor lane each. */
const LANE_SERVICES: readonly ServiceName[] = [...new Set(approvedOutboundActionTypeSchema.options.map(type => requiredServiceFor(type)))];

/**
 * How a send failed: `permanent` or `transient` (see {@link SendFailureKind}) when the error proves
 * the message was not delivered, or `ambiguous` when it may have been.
 */
export type SendFailureClass = SendFailureKind | 'ambiguous';

function numericStatus(err: BskyError | WildDuckError): number | undefined {
    const status = err.context?.status;
    return typeof status === 'number' ? status : undefined;
}

function classifyWildDuckFailure(err: WildDuckError): SendFailureClass {
    const kind = err.context?.kind;
    if(kind === 'auth' || kind === 'invalid_request') {
        return 'transient';
    }
    const status = numericStatus(err);
    return status !== undefined && status < 500 && status !== 404 ? 'transient' : 'ambiguous';
}

/**
 * Label a send failure (#108).
 *
 * `permanent` — retrying the same stored action cannot succeed: its params do not parse
 * (ZodError), Bluesky rejected the content (BskyValidationError), Bluesky answered with any
 * other 4xx status, or the send's own pre-send check found the approved email draft no longer
 * matching what was approved (ApprovedDraftChangedError), so nothing was submitted.
 *
 * `transient` — the request was refused or never made, so it is tried again later: a missing
 * client (InvariantViolationError), a Bluesky auth or rate-limit refusal, a WildDuck request
 * refused for its login (kind `auth`: a 401, or a login that then failed in any way) or before it
 * was made (`invalid_request`), or a WildDuck 4xx other than 404.
 *
 * `ambiguous` — everything else, since it does not prove the message was not delivered: a
 * network failure, abort or unreadable response (Bluesky status 1 or 2, a status-less
 * BskyError, a fetch TypeError, a TimeoutError), any 5xx, a WildDuck 404 (the draft may already
 * have moved to Sent Mail), any other WildDuck error with no HTTP status (a timeout, an answer
 * the client cannot use), and anything unrecognised. The executor checks the destination
 * before deciding whether to resend.
 */
export function classifyFailure(err: unknown): SendFailureClass {
    if(err instanceof ZodError || err instanceof BskyValidationError || err instanceof ApprovedDraftChangedError) {
        return 'permanent';
    }
    if(err instanceof InvariantViolationError || err instanceof BskyAuthError || err instanceof BskyRateLimitError) {
        return 'transient';
    }
    if(err instanceof BskyError) {
        const status = numericStatus(err);
        return status !== undefined && status >= 400 && status <= 499 ? 'permanent' : 'ambiguous';
    }
    return err instanceof WildDuckError ? classifyWildDuckFailure(err) : 'ambiguous';
}

/** When a rate-limited server takes requests again, in epoch milliseconds, if its refusal said so. */
function serverRetryAt(err: unknown): number | undefined {
    const retryAtMs = err instanceof BskyRateLimitError || err instanceof WildDuckError ? err.context?.retryAtMs : undefined;
    return typeof retryAtMs === 'number' ? retryAtMs : undefined;
}

type LateSendOutcome = { lateOutcome: 'sent' } | { lateOutcome: 'failed', error: unknown };

interface PendingSettle {
    claimed:    ClaimedApprovedOutboundAction
    outcome:    ClaimOutcome
    /** What the send threw, for the log. Absent when the outcome's lastError is this file's own text. */
    error?:     unknown
    /** Present only for this process's send that timed out, never for a stale-claim sweep. */
    lateSend?:  Promise<LateSendOutcome>
    /** For a refusal that named a time, when the server takes requests again (see {@link serverRetryAt}). */
    retryAtMs?: number
    /** Whether this send came before its turn, because the service had come back; absent for a stale-claim sweep. */
    early?:     boolean
}

/**
 * Build the executor: one lane per service (Bluesky, email), each its own
 * {@link createSingleFlightLoop} with its own poll timer and backoff, so a hung send in one
 * service never delays the other — including rows approved while the hang lasts. Within a lane,
 * rows go strictly one at a time in listed order.
 *
 * Each lane pass:
 * 1. retries any outcome write that failed on an earlier pass — the write, never the send;
 * 2. lists the open rows (one query), settles its service's `sending` rows whose claim is older
 *    than the lease as `unverified`, outcome unknown, and closes every other row that is past its
 *    send window ({@link isPastSendWindow}), whether or not the service is available;
 * 3. while the service is available, checks its due `unverified` rows at their destination
 *    (see {@link createDeliveryVerification}): found is recorded as sent, definitely absent is
 *    reset to `approved` and sent again in this same pass, undecided waits for a later pass;
 * 4. for each of its service's `approved` rows and refused rows due for a retry: claims it
 *    (`→ sending`, conditional put with a fresh `claimId`), sends it with a per-send timeout, and
 *    settles the claim. A row whose send window passed meanwhile is closed instead.
 *
 * A refused row is due once it has waited as long again as it had been failing, at least
 * {@link MIN_RETRY_DELAY_MS}, and until the time that the server named. When its service
 * came online after the refusal, only the server's time counts, but only once between two such
 * scheduled tries: a login can succeed again and again while every send is refused. The server's
 * time and that one early try are remembered only in memory, so a restart may retry sooner.
 *
 * The claim is the cross-process guard: of two processes that list the same row, only the one
 * whose claim lands sends it. Single-flight lanes are defence in depth within a process.
 * A send that times out, or fails in a way that does not prove it was refused (see
 * {@link classifyFailure}), is settled `unverified` and checked before any resend (#108); a
 * timed-out send that later succeeds conditionally resolves only that settled revision to
 * `executed`, while a late failure is logged and left for destination checking.
 */
export function createApprovedOutboundActionExecutor(deps: ApprovedOutboundActionExecutorDeps): ApprovedOutboundActionExecutor {
    const {
        backend,
        registry,
        executors,
        verifiers,
        logger,
        activityLogger,
        onOutcomeRecorded,
        sendTimeoutMs = DEFAULT_SEND_TIMEOUT_MS,
        claimLeaseMs = DEFAULT_CLAIM_LEASE_MS,
        verifyDelayMs = DEFAULT_VERIFY_DELAY_MS,
        now = Date.now,
    } = deps;

    if(claimLeaseMs <= sendTimeoutMs) {
        throw new InvariantViolationError('createApprovedOutboundActionExecutor', 'claim lease must exceed the send timeout');
    }

    /** Set by `stop()`, cleared by `start()`: a late success that settles while stopped writes nothing. */
    let stopped = false;
    /** Every late-success resolution begun so far; none ever rejects. `stop()` joins it. */
    let lateResolutions = Promise.resolve();

    /** Resolve a late success, only if its own unverified revision is still current. */
    async function resolveLateSuccess(claimed: ClaimedApprovedOutboundAction, unverified: UnverifiedApprovedOutboundAction): Promise<void> {
        try {
            const resolved = await backend.resolveUnverified(unverified, 'executed');
            if(resolved === undefined) {
                logger.warn({ actionId: claimed.id, outcome: { state: 'executed' } }, 'Approved outbound action late success not recorded: its unverified row was already resolved elsewhere');
                return;
            }
            recordedSent(resolved);
        } catch (err: unknown) {
            logger.error(
                { actionId: claimed.id, error: err },
                'Approved outbound action late success could not resolve its unverified row; destination checking will decide it'
            );
        }
    }

    /**
     * Log a send that finished after its timeout and, if it succeeded, resolve its row. Never
     * waited on by `stop()` while the send is pending; once stopped it touches no storage, and the
     * row stays `unverified` for the destination check.
     */
    async function logLateOutcome(claimed: ClaimedApprovedOutboundAction, unverified: UnverifiedApprovedOutboundAction, lateSend: Promise<LateSendOutcome>): Promise<void> {
        const late = await lateSend;
        logger.warn(
            { actionId: claimed.id, type: claimed.type, ...late },
            'Approved outbound action send finished after its timeout; its row already records the outcome as unknown'
        );
        if(late.lateOutcome === 'failed' || stopped) {
            return;
        }
        // Registered in the same synchronous step as the stopped check, so `stop()` joins it or it
        // never starts. Nothing awaits this function (its caller discards it), so `stop()`'s join
        // is the only wait the resolution needs.
        const resolution = resolveLateSuccess(claimed, unverified);
        lateResolutions = lateResolutions.then(async () => resolution);
    }

    /**
     * Send a claimed row, bounded by the send timeout, and say what its claim should record.
     * `firstSend`: the row had never been claimed before this claim.
     */
    async function send(claimed: ClaimedApprovedOutboundAction, firstSend: boolean): Promise<Omit<PendingSettle, 'claimed' | 'early'>> {
        const controller = new AbortController();
        // Starting the send on a microtask turns an executor's synchronous throw into a rejection.
        const sending = Promise.resolve().then(async () => executors[claimed.type](claimed.params, controller.signal, { actionId: claimed.id, firstSend }));
        // Attach the rejection handler immediately: settling the timeout outcome may take a database round trip.
        const lateSend: Promise<LateSendOutcome> = sending
            .then((): LateSendOutcome => ({ lateOutcome: 'sent' }))
            .catch((err: unknown): LateSendOutcome => ({ lateOutcome: 'failed', error: err }));
        try {
            if(await raceSendTimeout(sending, sendTimeoutMs, () => controller.abort()) === 'sent') {
                return { outcome: { state: 'executed' } };
            }
        } catch (err: unknown) {
            const failureClass = classifyFailure(err);
            const lastError = truncate(readerText(err), { length: LAST_ERROR_MAX_LENGTH, omission: '…' });
            return {
                outcome: failureClass === 'ambiguous'
                    ? { state: 'unverified', lastError }
                    : { state: 'failed', lastError, failureKind: failureClass },
                error:     err,
                retryAtMs: serverRetryAt(err),
            };
        }
        return { outcome: { state: 'unverified', lastError: sendTimedOutError(sendTimeoutMs) }, lateSend };
    }

    /** Log and report an action now durably recorded as sent. */
    function recordedSent(action: ApprovedOutboundAction): void {
        logger.info({ actionId: action.id, type: action.type }, 'Approved outbound action executed successfully');
        void activityLogger?.log(sentActivityFor(action.type)).catch((err: unknown) => {
            logger.warn({ actionId: action.id, type: action.type, error: err }, 'Approved outbound action sent activity log failed');
        });
        onOutcomeRecorded();
    }

    function createLaneRun(service: ServiceName): (signal: AbortSignal) => Promise<ExecuteOnceResult> {
        /** Outcomes whose write failed, keyed by action id, to retry before this lane's next pass. */
        const unsettled = new Map<string, PendingSettle>();
        /** What this process knows of the last refusal of each open action, keyed by action id. */
        const refusals = new Map<string, Pick<PendingSettle, 'retryAtMs' | 'early'>>();
        const verification = createDeliveryVerification({ backend, verifiers, logger, timeoutMs: sendTimeoutMs, delayMs: verifyDelayMs, now });

        async function record(pending: PendingSettle, result: ExecuteOnceResult): Promise<void> {
            const { claimed, outcome } = pending;
            let recorded: ApprovedOutboundAction | undefined;
            try {
                recorded = await backend.settleClaim(claimed, outcome);
            } catch (err: unknown) {
                unsettled.set(claimed.id, pending);
                logger.error(
                    { actionId: claimed.id, outcome: { state: outcome.state }, error: err },
                    'Approved outbound action outcome write failed; will retry the write, never the send'
                );
                throw err;
            }
            unsettled.delete(claimed.id);
            if(recorded === undefined) {
                logger.warn({ actionId: claimed.id, outcome: { state: outcome.state } }, 'Approved outbound action outcome not recorded: its claim was already resolved elsewhere');
                return;
            }
            if(outcome.state === 'executed') {
                result.executed++;
                recordedSent(recorded);
                return;
            }
            if(outcome.state === 'unverified') {
                result.unverified++;
                logger.warn(
                    { actionId: claimed.id, type: claimed.type, ...(pending.error === undefined ? { reason: outcome.lastError } : { error: pending.error }) },
                    'Approved outbound action send outcome unknown; will check its destination before any resend'
                );
                if(pending.lateSend !== undefined && isUnverified(recorded)) {
                    void logLateOutcome(claimed, recorded, pending.lateSend);
                }
            } else {
                result.failed++;
                refusals.set(claimed.id, { retryAtMs: pending.retryAtMs, early: pending.early });
                logger.error(
                    { actionId: claimed.id, type: claimed.type, error: pending.error, failureKind: outcome.failureKind },
                    'Approved outbound action execution failed'
                );
            }
            onOutcomeRecorded();
        }

        /** Close a row that is past its send window. A failed write propagates and stops the pass. */
        async function expire(action: ApprovedOutboundAction, result: ExecuteOnceResult): Promise<void> {
            if(await backend.expire(action) === undefined) {
                // It was decided elsewhere, and that outcome has its own report.
                return;
            }
            result.failed++;
            logger.warn(
                { actionId: action.id, type: action.type, state: action.state },
                'Approved outbound action given up: it was approved more than 3 days ago'
            );
            onOutcomeRecorded();
        }

        /**
         * Settle the abandoned claims among `rows` as unknown and close the other rows that are past
         * their send window. Returns the rows that are left to check or send.
         */
        async function closeOverdue(rows: ApprovedOutboundAction[], result: ExecuteOnceResult): Promise<ApprovedOutboundAction[]> {
            const left: ApprovedOutboundAction[] = [];
            for(const action of rows) {
                if(action.state === 'sending') {
                    if(isClaimed(action) && now() - Date.parse(action.updatedAt) >= claimLeaseMs) {
                        // eslint-disable-next-line no-await-in-loop -- abandoned claims are settled one at a time; a failure stops the pass.
                        await record({ claimed: action, outcome: { state: 'unverified', lastError: STALE_CLAIM_ERROR } }, result);
                    }
                } else if(isPastSendWindow(action, now())) {
                    // eslint-disable-next-line no-await-in-loop -- rows are closed one at a time; a failure stops the pass.
                    await expire(action, result);
                } else {
                    left.push(action);
                }
            }
            return left;
        }

        /** Whether a row's turn to be sent has come: that of any `approved` one, and of a refused one once its wait is over (see {@link createApprovedOutboundActionExecutor}). */
        function isDue(action: ApprovedOutboundAction): boolean {
            if(action.state !== 'failed') {
                return action.state === 'approved';
            }
            const refusedAt = Date.parse(action.updatedAt);
            const failingFor = refusedAt - deliveryWindowStart(action).getTime();
            return now() >= Math.max(refusedAt + Math.max(failingFor, MIN_RETRY_DELAY_MS), refusals.get(action.id)?.retryAtMs ?? 0);
        }

        /** Whether a refused row may be sent before its turn: its service came back after the refusal, the time that the server named has come, and the refused send was not itself an early one. */
        function mayGoEarly(action: ApprovedOutboundAction): boolean {
            const refusal = refusals.get(action.id);
            if(action.state !== 'failed' || refusal?.early === true || now() < (refusal?.retryAtMs ?? 0)) {
                return false;
            }
            const onlineSince = registry.getEntry(service).lastOnlineAt;
            return onlineSince !== undefined && onlineSince.getTime() > Date.parse(action.updatedAt);
        }

        return async (signal) => {
            const result: ExecuteOnceResult = { executed: 0, failed: 0, unverified: 0 };

            // A failed retry propagates and stops this pass before anything new is claimed.
            for(const pending of unsettled.values()) {
                // eslint-disable-next-line no-await-in-loop -- outcome writes are retried one at a time; a failure stops the pass.
                await record(pending, result);
            }

            const listing = await backend.listOpen();
            const listedIds = new Set(listing.map(action => action.id));
            for(const id of refusals.keys()) {
                if(!listedIds.has(id)) {
                    refusals.delete(id);
                }
            }
            const open = await closeOverdue(listing.filter(action => requiredServiceFor(action.type) === service), result);

            // Checks read the destination, so they wait for the service like sends do. A row
            // swept above is checked on a later pass, once its revision's delay has passed.
            const unverified = open.filter(action => isUnverified(action));
            const checked = await verification.verify(unverified.length > 0 && registry.isAvailable(service) ? unverified : [], signal);
            for(const action of checked.delivered) {
                result.executed++;
                recordedSent(action);
            }

            for(const action of [...open, ...checked.requeued]) {
                // The lane is stopping: the send in hand has been recorded; claim nothing more.
                if(signal.aborted) {
                    break;
                }
                const early = !isDue(action);
                if(early && !mayGoEarly(action)) {
                    continue;
                }
                if(isPastSendWindow(action, now())) {
                    // The checks and sends before it in this pass took it past its window.
                    // eslint-disable-next-line no-await-in-loop -- rows are closed one at a time; a failure stops the pass.
                    await expire(action, result);
                    continue;
                }
                if(!registry.isAvailable(service)) {
                    logger.info({ actionId: action.id, type: action.type, service }, 'Skipping approved outbound action — required service unavailable');
                    continue;
                }
                // A claim failure other than losing the race propagates, and nothing is sent.
                // eslint-disable-next-line no-await-in-loop -- one row at a time per service: claim, send, settle.
                const claimed = await backend.claim(action);
                if(claimed === undefined) {
                    logger.info({ actionId: action.id, type: action.type }, 'Skipping approved outbound action — already claimed elsewhere');
                    continue;
                }
                // The listed row has no firstClaimedAt only if no claim of it ever landed (the claim records it).
                // eslint-disable-next-line no-await-in-loop -- later sends in this service wait for this one's durable outcome.
                await record({ claimed, early, ...await send(claimed, action.firstClaimedAt === undefined) }, result);
            }

            return result;
        };
    }

    const lanes: SingleFlightLoop<ExecuteOnceResult>[] = LANE_SERVICES.map(service => createSingleFlightLoop({
        run:            createLaneRun(service),
        baseIntervalMs: deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
        backoff:        {
            madeProgress:  result => result.executed > 0 || result.failed > 0 || result.unverified > 0,
            maxIntervalMs: MAX_POLL_INTERVAL_MS,
        },
        logger,
        label: `Approved outbound action ${service} lane`,
    }));

    return {
        start: () => {
            stopped = false;
            for(const lane of lanes) {
                lane.start();
            }
        },
        stop: async () => {
            stopped = true;
            // Stryker disable next-line PromiseCombinatorSwap: a lane's stop() awaits Promise.allSettled and never rejects, so all and allSettled settle identically.
            await Promise.all(lanes.map(async lane => lane.stop()));
            await lateResolutions;
        },
        wake: () => {
            for(const lane of lanes) {
                lane.wake();
            }
        },
        executeOnce: async () => {
            const passes = await Promise.allSettled(lanes.map(async lane => lane.runOnce()));
            const total: ExecuteOnceResult = { executed: 0, failed: 0, unverified: 0 };
            for(const pass of passes) {
                if(pass.status === 'rejected') {
                    throw pass.reason;
                }
                total.executed += pass.value.executed;
                total.failed += pass.value.failed;
                total.unverified += pass.value.unverified;
            }
            return total;
        },
    };
}
