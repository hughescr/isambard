/**
 * The storage-independent rules of the approved outbound action lifecycle: which transitions are
 * legal, which fields a transition carries into the next state, the validation every written row
 * passes, and how long a row is kept.
 */
import { approvedOutboundActionSchema, type ApprovedOutboundAction, type ApprovedOutboundActionState } from './types';
import { InvariantViolationError } from '@/errors';

/** How long an action row (and its admin-ping record) is kept, counted from the row's creation. */
export const TTL_DAYS = 30;

/** The state, with the failure's kind for a `failed` row: `failed(transient)`. */
function describeState(action: ApprovedOutboundAction): string {
    return action.failureKind === undefined ? action.state : `${action.state}(${action.failureKind})`;
}

function isLegalTransition(prior: ApprovedOutboundAction, to: ApprovedOutboundActionState): boolean {
    switch(prior.state) {
        case 'approved': {
            return to === 'sending' || to === 'failed';
        }
        case 'sending': {
            return to === 'executed' || to === 'failed' || to === 'unverified';
        }
        case 'unverified': {
            return to === 'executed' || to === 'approved' || to === 'failed';
        }
        case 'failed': {
            return prior.failureKind === 'transient' && (to === 'sending' || to === 'failed');
        }
        case 'executed': {
            return false;
        }
    }
}

/**
 * Refuse, before any database call, to write a row the stored-row schema would reject: every
 * listing skips such a row, so it would never be sent, retried, checked or reported.
 */
export function assertWritable(row: ApprovedOutboundAction): void {
    const parsed = approvedOutboundActionSchema.safeParse(row);
    if(!parsed.success) {
        throw new InvariantViolationError(
            'ApprovedOutboundActionBackend.write',
            `refusing to write an invalid ${row.state} row ${row.id}: ${parsed.error.message}`
        );
    }
}

/**
 * The fields of `prior` that carry over into its next state. `failureKind` describes only the
 * current failure, `outcomeReportPending` and `outcomeNotified` only the current outcome (a
 * retry drops an unreported failure, because the new attempt's own outcome supersedes it, and a
 * new terminal revision must notify Izzy afresh), `claimId` only the current claim, and
 * `escalated` only the current unknown episode (#125), so every transition drops all five and
 * re-adds what it needs. Everything else carries. (The row-lifetime admin ping is recorded in
 * its own item, so no transition can drop it.)
 */
export function carriedFields(prior: ApprovedOutboundAction): Omit<ApprovedOutboundAction, 'failureKind' | 'outcomeReportPending' | 'outcomeNotified' | 'claimId' | 'escalated'> {
    const { failureKind: _failureKind, outcomeReportPending: _reportPending, outcomeNotified: _notified, claimId: _claimId, escalated: _escalated, ...rest } = prior;
    return rest;
}

/**
 * Enforce the ApprovedOutboundAction lifecycle: `approved → sending` (the executor's claim),
 * `sending → executed`, `sending → failed` and `sending → unverified` (settling that claim),
 * `unverified → executed` and `unverified → approved` (a destination check found it, or found it
 * definitely absent), `failed(transient) → sending` (a retry's claim), and `failed` from
 * `approved`, `unverified` or `failed(transient)` (closing a row past its send window). Anything
 * else — including sending without a claim, resending an unverified row without a check,
 * `executed → approved` and retrying a permanent or expired failure — throws.
 */
export function assertTransition(prior: ApprovedOutboundAction, to: ApprovedOutboundActionState): void {
    if(!isLegalTransition(prior, to)) {
        throw new InvariantViolationError(
            'ApprovedOutboundActionBackend.assertTransition',
            `illegal transition ${describeState(prior)} -> ${to}`
        );
    }
}
