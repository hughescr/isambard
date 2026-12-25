/**
 * The store of approved outbound actions and their admin pings (#155, design §5.9). Every
 * conditional write is a guarded `UPDATE … WHERE <expected state>` whose changed-row count decides
 * the outcome (contract C4); `updated_at` is the revision the guards compare.
 */
import type { Database } from 'bun:sqlite';
import { logger } from '@hughescr/logger';
import { TTL_DAYS, assertTransition, assertWritable, carriedFields } from './transitions';
import {
    adminPingSchema,
    approvedOutboundActionSchema,
    isClaimed,
    isUnverified,
    type AdminPing,
    type ApprovalCardRef,
    type ApprovedOutboundAction,
    type ApprovedOutboundActionListing,
    type ClaimedApprovedOutboundAction,
    type ClaimOutcome,
    type DeliveryResolution,
    type UnverifiedApprovedOutboundAction,
    type UnverifiedResolver
} from './types';
import { InvariantViolationError } from '@/errors';
import { expiresAt, immediateTransaction, type EpochSeconds } from '@/storage';

type Binding = string | number | boolean | null;
type Bindings = Record<string, Binding>;

/** One `approved_actions` row as SQLite returns it. */
interface ActionRow {
    id:                     string
    state:                  string
    type:                   string
    params:                 string
    approval_channel_id:    string
    approval_message_id:    string
    claim_id:               string | null
    failure_kind:           string | null
    last_error:             string | null
    first_claimed_at:       string | null
    ambiguous_sends:        number | null
    resolved_by:            string | null
    outcome_report_pending: number | null
    outcome_notified:       number | null
    escalated:              number | null
    created_at:             string
    updated_at:             string
    expires_at:             number
}

interface AdminPingRow {
    channel_id: string | null
    message_id: string | null
}

const INSERT_ACTION_SQL = `INSERT INTO approved_actions (
    id, state, type, params, approval_channel_id, approval_message_id, claim_id, failure_kind, last_error, first_claimed_at,
    ambiguous_sends, resolved_by, outcome_report_pending, outcome_notified, escalated, created_at, updated_at, expires_at
) VALUES (
    $id, $state, $type, $params, $approval_channel_id, $approval_message_id, $claim_id, $failure_kind, $last_error, $first_claimed_at,
    $ambiguous_sends, $resolved_by, $outcome_report_pending, $outcome_notified, $escalated, $created_at, $updated_at, $expires_at
) ON CONFLICT(id) DO NOTHING`;

/** Every column but the key: a state transition rewrites the whole row, as the old whole-item put did. */
const REWRITE_ROW = `UPDATE approved_actions SET
    state = $state, type = $type, params = $params, approval_channel_id = $approval_channel_id, approval_message_id = $approval_message_id,
    claim_id = $claim_id, failure_kind = $failure_kind, last_error = $last_error, first_claimed_at = $first_claimed_at,
    ambiguous_sends = $ambiguous_sends, resolved_by = $resolved_by, outcome_report_pending = $outcome_report_pending,
    outcome_notified = $outcome_notified, escalated = $escalated, created_at = $created_at, updated_at = $updated_at, expires_at = $expires_at
WHERE id = $id`;

/** Moves a row that is still in the state and at the revision in which it was listed. */
const MOVE_LISTED_SQL = `${REWRITE_ROW} AND state = $listedState AND updated_at = $revision`;
const SETTLE_CLAIM_SQL = `${REWRITE_ROW} AND state = 'sending' AND claim_id = $claimId`;

const ESCALATE_JOINING_SQL = `UPDATE approved_actions SET escalated = 1
WHERE id = $id AND state = 'unverified' AND updated_at = $revision AND outcome_report_pending = 1 AND escalated IS NULL`;
const ESCALATE_REOPENING_SQL = `UPDATE approved_actions SET outcome_report_pending = 1, outcome_notified = 1, escalated = 1
WHERE id = $id AND state = 'unverified' AND updated_at = $revision AND outcome_report_pending IS NULL AND escalated IS NULL`;

/** The rows that are still to be sent, settled or checked. */
const OPEN = "(state IN ('approved', 'sending', 'unverified') OR (state = 'failed' AND failure_kind = 'transient'))";

const OUTCOME_GUARD = 'WHERE id = $id AND state = $state AND updated_at = $revision AND outcome_report_pending = 1';
const MARK_OUTCOME_REPORTED_SQL = `UPDATE approved_actions SET outcome_report_pending = NULL, outcome_notified = NULL ${OUTCOME_GUARD}`;

const INSERT_ADMIN_PING_SQL = `INSERT INTO approved_action_admin_pings (action_id, channel_id, message_id, expires_at)
VALUES ($action_id, $channel_id, $message_id, $expires_at)
ON CONFLICT(action_id) DO NOTHING`;

/** A stored boolean: NULL is absent, 0 and 1 are false and true. */
function storedFlag(value: number | null): boolean | null {
    return value === null ? null : value === 1;
}

/**
 * The params text as a value. The column's `json_valid` check accepts some text `JSON.parse`
 * rejects (a NUL byte ends SQLite's check early), so a parse failure gives `null`: not a record,
 * so the stored-row schema rejects it like any other params that are not an object.
 */
function parseParams(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch{
        return null;
    }
}

/**
 * The columns of `action`, an absent optional field as NULL. Booleans bind as 0 and 1. The row is
 * validated as it will be stored: the params are serialised, read back from that text, and the
 * stored-row schema is applied to the action carrying what reads back (a `toJSON` can store
 * something other than the object that was given). Throws InvariantViolationError when it fails.
 */
function columnsOf(action: ApprovedOutboundAction, expires: EpochSeconds): Bindings {
    const params = JSON.stringify(action.params);
    // single cast: what reads back may not be a record; assertWritable exists to refuse exactly that.
    assertWritable({ ...action, params: parseParams(params) as ApprovedOutboundAction['params'] });
    return {
        id:                     action.id,
        state:                  action.state,
        type:                   action.type,
        params,
        approval_channel_id:    action.approvalCard.channelId,
        approval_message_id:    action.approvalCard.messageId,
        claim_id:               action.claimId ?? null,
        failure_kind:           action.failureKind ?? null,
        last_error:             action.lastError ?? null,
        first_claimed_at:       action.firstClaimedAt ?? null,
        ambiguous_sends:        action.ambiguousSends ?? null,
        resolved_by:            action.resolvedBy ?? null,
        outcome_report_pending: action.outcomeReportPending ?? null,
        outcome_notified:       action.outcomeNotified ?? null,
        escalated:              action.escalated ?? null,
        created_at:             action.createdAt,
        updated_at:             action.updatedAt,
        expires_at:             expires,
    };
}

/** The stored row as a candidate for the stored-row schema: a NULL column is an absent field. */
function candidateOf(row: ActionRow): Record<string, unknown> {
    const optional = {
        claimId:              row.claim_id,
        failureKind:          row.failure_kind,
        lastError:            row.last_error,
        firstClaimedAt:       row.first_claimed_at,
        ambiguousSends:       row.ambiguous_sends,
        resolvedBy:           row.resolved_by,
        outcomeReportPending: storedFlag(row.outcome_report_pending),
        outcomeNotified:      storedFlag(row.outcome_notified),
        escalated:            storedFlag(row.escalated),
    };
    return {
        id:           row.id,
        state:        row.state,
        type:         row.type,
        params:       parseParams(row.params),
        approvalCard: { channelId: row.approval_channel_id, messageId: row.approval_message_id },
        createdAt:    row.created_at,
        updatedAt:    row.updated_at,
        ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== null)),
    };
}

/** The expiry of every row of an action: 30 days after the action was created. */
function rowExpiry(createdAt: string): EpochSeconds {
    return expiresAt(new Date(createdAt), { days: TTL_DAYS });
}

/**
 * The `updatedAt` of the state that follows `prior`: now, but always later than the one before, so
 * that two transitions in one millisecond, or a clock that goes back, never share a revision.
 */
function nextRevision(prior: ApprovedOutboundAction): string {
    return new Date(Math.max(Date.now(), Date.parse(prior.updatedAt) + 1)).toISOString();
}

/** The bindings of a whole-row rewrite of `next`, its expiry recomputed from `createdAt`, plus the statement's own `guard` bindings. */
function rewriteBindings(next: ApprovedOutboundAction, guard: Bindings): Bindings {
    return { ...columnsOf(next, rowExpiry(next.createdAt)), ...guard };
}

/**
 * Approved outbound actions: durable records of already-approved Bluesky replies/DMs and email
 * sends, so they survive service outages until executed.
 */
export class ApprovedOutboundActionBackend {
    constructor(private readonly db: Database) {}

    /**
     * Persist a newly approved action, expiring 30 days from now. Insert-only: an id that is
     * already stored, whatever became of that row, resolves false and changes nothing, so recording
     * one approval again sends nothing more. That holds only while the row is kept: once it has
     * expired and is deleted, the same id can be stored, and sent, again. Nor does it cover a resend
     * of the row itself: after an uncertain outcome, whether a second copy goes out depends on the
     * delivery check. Throws InvariantViolationError, writing nothing, when the row fails the
     * stored-row schema.
     */
    async create(action: ApprovedOutboundAction): Promise<boolean> {
        return await this.createFrom(() => action) !== undefined;
    }

    /**
     * {@link create} the action that `take` returns, in the transaction in which `take` runs, and
     * resolve it: what `take` takes from the store and the action it becomes are written together or
     * not at all. When `take` returns undefined, or an action with that id is already stored,
     * resolves undefined; the transaction still commits, so what was taken stays taken.
     */
    async createFrom(take: () => ApprovedOutboundAction | undefined): Promise<ApprovedOutboundAction | undefined> {
        return immediateTransaction(this.db, () => {
            const action = take();
            if(action === undefined) {
                return undefined;
            }
            const { changes } = this.db.query<never, Bindings>(INSERT_ACTION_SQL).run(columnsOf(action, expiresAt(Date.now(), { days: TTL_DAYS })));
            return changes === 1 ? action : undefined;
        });
    }

    /** Retrieve an action by id; undefined if not found. A stored row the schema rejects throws its ZodError. */
    async get(id: string): Promise<ApprovedOutboundAction | undefined> {
        const row = this.db.query<ActionRow, Bindings>('SELECT * FROM approved_actions WHERE id = $id').get({ id });
        return row === null ? undefined : approvedOutboundActionSchema.parse(candidateOf(row));
    }

    /**
     * Claim a listed `approved` or transiently `failed` row for sending, before any external call:
     * `→ sending` with a fresh random `claimId`, guarded on the state and `updatedAt` revision
     * that was listed. Returns the claimed row, or undefined (writing nothing) when another
     * process claimed the row first or it moved on. The first claim of a row also records
     * `firstClaimedAt`, which later claims keep.
     */
    async claim(action: ApprovedOutboundAction): Promise<ClaimedApprovedOutboundAction | undefined> {
        assertTransition(action, 'sending');
        const claimed: ClaimedApprovedOutboundAction = {
            ...carriedFields(action),
            state:          'sending',
            claimId:        crypto.randomUUID(),
            firstClaimedAt: action.firstClaimedAt ?? new Date().toISOString(),
            updatedAt:      nextRevision(action),
        };
        return this.moveListed(action, claimed) ? claimed : undefined;
    }

    /**
     * Close a listed row that is past its send window: `approved`, `failed(transient)` or
     * `unverified → failed(expired)`, with the outcome-report marker, guarded on the state and
     * `updatedAt` revision that was listed. A row closed while `unverified` always keeps an
     * `ambiguousSends`, by which its report tells an unknown outcome from a message not sent.
     * Returns the written row, or undefined (writing nothing) when the row moved on. Throws for a
     * `sending` row: only {@link settleClaim} may end a claim.
     */
    async expire(action: ApprovedOutboundAction): Promise<ApprovedOutboundAction | undefined> {
        if(action.state === 'sending') {
            throw new InvariantViolationError('ApprovedOutboundActionBackend.expire', 'a row that is being sent is closed only by its claim');
        }
        assertTransition(action, 'failed');
        const next: ApprovedOutboundAction = {
            ...carriedFields(action),
            ...(isUnverified(action) ? { ambiguousSends: action.ambiguousSends ?? 1 } : {}),
            outcomeReportPending: true,
            state:                'failed',
            failureKind:          'expired',
            updatedAt:            nextRevision(action),
        };
        return this.moveListed(action, next) ? next : undefined;
    }

    /**
     * Record the outcome of a claimed send: `sending → executed`, `sending → failed` with its
     * failure, or `sending → unverified` (which also counts one more `ambiguousSends`), with the
     * outcome-report marker, guarded on the row still holding this claim's `claimId`. Returns the
     * written row, or undefined (writing nothing) when the claim was already resolved.
     */
    async settleClaim(claimed: ClaimedApprovedOutboundAction, outcome: ClaimOutcome): Promise<ApprovedOutboundAction | undefined> {
        const { state, ...failure } = outcome;
        assertTransition(claimed, state);
        const ambiguous = state === 'unverified' ? { ambiguousSends: (claimed.ambiguousSends ?? 0) + 1 } : {};
        const next: ApprovedOutboundAction = {
            ...carriedFields(claimed),
            ...failure,
            ...ambiguous,
            outcomeReportPending: true,
            state,
            updatedAt:            nextRevision(claimed),
        };
        return this.rewrite(SETTLE_CLAIM_SQL, next, { claimId: claimed.claimId }) ? next : undefined;
    }

    /**
     * Resolve a listed `unverified` row once a destination check (or the admin, #125) has
     * decided: `executed` with the outcome-report marker (and `resolvedBy` when given), or
     * `approved` to be sent again. Guarded on the state and `updatedAt` revision that was listed.
     * Returns the written row, or undefined (writing nothing) when the row moved on.
     */
    async resolveUnverified(action: UnverifiedApprovedOutboundAction, to: DeliveryResolution, resolvedBy?: UnverifiedResolver): Promise<ApprovedOutboundAction | undefined> {
        assertTransition(action, to);
        const resolution = resolvedBy === undefined ? {} : { resolvedBy };
        const marker = to === 'executed' ? { outcomeReportPending: true, ...resolution } : {};
        const next: ApprovedOutboundAction = { ...carriedFields(action), ...marker, state: to, updatedAt: nextRevision(action) };
        return this.moveListed(action, next) ? next : undefined;
    }

    /** List every action, in any state, and count the stored rows that could not be read. */
    async listAll(): Promise<ApprovedOutboundActionListing> {
        return this.listWhere('listAll', '', {});
    }

    /** List the executor's open work: `approved`, `sending`, `unverified` and transiently `failed` rows. */
    async listOpen(): Promise<ApprovedOutboundAction[]> {
        return this.listWhere('listOpen', `WHERE ${OPEN}`, {}).actions;
    }

    /**
     * The expiry job's hook: delete the rows past their 30 days, but keep one that is still open
     * or whose outcome is still to be reported. After a long stop such a row is first closed by the
     * executor and reported, and goes in a later pass. A row that nothing can finish, because it
     * cannot be read or is `sending` without a claim, is deleted. Returns how many went.
     */
    deleteExpired(nowSeconds: EpochSeconds): number {
        return immediateTransaction(this.db, () => {
            const unfinished = this.listWhere('deleteExpired', `WHERE expires_at <= $nowSeconds AND (outcome_report_pending = 1 OR ${OPEN})`, { nowSeconds }).actions;
            const kept = unfinished.filter(action => action.state !== 'sending' || isClaimed(action)).map(action => action.id);
            return this.db.query<never, Bindings>('DELETE FROM approved_actions WHERE expires_at <= $nowSeconds AND id NOT IN (SELECT value FROM json_each($kept))')
                .run({ nowSeconds, kept: JSON.stringify(kept) }).changes;
        });
    }

    /**
     * List the outcome reporter's work: the actions whose outcome has not yet been reported, and
     * the unescalated `unverified` rows whose outcome has been unknown since `escalateBefore` or
     * earlier (#125). Every `updatedAt` is written by `toISOString`, so comparing the strings
     * compares the instants.
     */
    async listOutcomeReportWork(escalateBefore: string): Promise<ApprovedOutboundAction[]> {
        return this.listWhere(
            'listOutcomeReportWork',
            "WHERE outcome_report_pending = 1 OR (state = 'unverified' AND updated_at <= $escalateBefore AND escalated IS NULL)",
            { escalateBefore }
        ).actions;
    }

    /**
     * Escalate the listed unknown episode of an `unverified` row to the admin (#125). When its
     * interim report is still pending, the escalation joins it (sets only `escalated`); otherwise
     * the report is reopened as escalated and already told to Izzy. Guarded on the row still being
     * `unverified` at the listed revision, not yet escalated, with its report in the listed state.
     * `updatedAt` is left unchanged. Returns the escalated row, or undefined (writing nothing) when
     * the guard is lost.
     */
    async escalate(action: ApprovedOutboundAction): Promise<ApprovedOutboundAction | undefined> {
        const joinsPendingReport = action.outcomeReportPending === true;
        const held = this.guarded(joinsPendingReport ? ESCALATE_JOINING_SQL : ESCALATE_REOPENING_SQL, { id: action.id, revision: action.updatedAt });
        if(!held) {
            return undefined;
        }
        return joinsPendingReport
            ? { ...action, escalated: true }
            : { ...action, outcomeReportPending: true, outcomeNotified: true, escalated: true };
    }

    /** Read the record of this action's one admin ping (#125); undefined when none was recorded. */
    async getAdminPing(id: string): Promise<AdminPing | undefined> {
        const row = this.db.query<AdminPingRow, Bindings>('SELECT channel_id, message_id FROM approved_action_admin_pings WHERE action_id = $id').get({ id });
        if(row === null) {
            return undefined;
        }
        return adminPingSchema.parse(row.channel_id === null && row.message_id === null
            ? {}
            : { message: { channelId: row.channel_id, messageId: row.message_id } });
    }

    /**
     * Record that the one admin ping for this row was accepted by Discord (#125), with the ping
     * message when it carried the controls, expiring with the row. Independent of the row's state
     * and revision; written only if absent, so the first record stands. A message that would not
     * read back as a ping (`adminPingSchema`) throws its ZodError, recording nothing.
     */
    async markAdminNotified(action: ApprovedOutboundAction, message?: ApprovalCardRef): Promise<void> {
        const { message: card } = adminPingSchema.parse({ message });
        const ping: Bindings = {
            action_id:  action.id,
            channel_id: card?.channelId ?? null,
            message_id: card?.messageId ?? null,
            expires_at: rowExpiry(action.createdAt),
        };
        immediateTransaction(this.db, () => {
            this.db.query<never, Bindings>(INSERT_ADMIN_PING_SQL).run(ping);
        });
    }

    /**
     * Clear the outcome-report marker (and the notification marker) for exactly the outcome that
     * was reported. Returns false (changing nothing) when the row moved on. Leaves `updatedAt`
     * unchanged.
     */
    async markOutcomeReported(action: ApprovedOutboundAction): Promise<boolean> {
        return this.guarded(MARK_OUTCOME_REPORTED_SQL, { id: action.id, state: action.state, revision: action.updatedAt });
    }

    /** Run one guarded statement in its own transaction; true when it changed the row. */
    private guarded(sql: string, bindings: Bindings): boolean {
        return immediateTransaction(this.db, () => this.db.query<never, Bindings>(sql).run(bindings).changes === 1);
    }

    /**
     * Rewrite the whole row as `next` under the guard in `sql`, the expiry recomputed from
     * `createdAt`. Throws InvariantViolationError, writing nothing, when `next` as it will be
     * stored fails the stored-row schema; true when the guard held.
     */
    private rewrite(sql: string, next: ApprovedOutboundAction, guard: Bindings): boolean {
        return this.guarded(sql, rewriteBindings(next, guard));
    }

    /** {@link rewrite} the row as `next` if it is still in the state and at the revision of `listed`. */
    private moveListed(listed: ApprovedOutboundAction, next: ApprovedOutboundAction): boolean {
        return this.rewrite(MOVE_LISTED_SQL, next, { listedState: listed.state, revision: listed.updatedAt });
    }

    /** Read the rows matching `where` in id order, parsing each and skipping and counting the unreadable ones. */
    private listWhere(operation: string, where: string, bindings: Bindings): ApprovedOutboundActionListing {
        const rows = this.db.query<ActionRow, Bindings>(`SELECT * FROM approved_actions ${where} ORDER BY id`).all(bindings);
        const actions: ApprovedOutboundAction[] = [];
        let unreadable = 0;
        for(const row of rows) {
            const parsed = approvedOutboundActionSchema.safeParse(candidateOf(row));
            if(parsed.success) {
                actions.push(parsed.data);
            } else {
                unreadable++;
                // Stryker disable next-line llm: zod's ZodError.toString() is defined as () => this.message, so both spellings log the identical string.
                logger.warn({ item: row, error: parsed.error.message }, `ApprovedOutboundActionBackend.${operation}: failed to parse action`);
            }
        }
        return { actions, unreadable };
    }
}
