import { z } from 'zod';
import { discordSnowflakeSchema } from '@/config';

export const approvedOutboundActionStateSchema = z.enum([
    'approved',
    'sending',
    'executed',
    'failed',
    'unverified',
]);
export type ApprovedOutboundActionState = z.infer<typeof approvedOutboundActionStateSchema>;

export const approvedOutboundActionTypeSchema = z.enum([
    'bsky_reply',
    'bsky_dm',
    'email_send',
]);
export type ApprovedOutboundActionType = z.infer<typeof approvedOutboundActionTypeSchema>;

/**
 * Why an action was not sent. `transient` failures (the request was refused or never made: auth,
 * rate limit, a missing client) are tried again; `permanent` ones (unreadable params, content the
 * platform rejects) never are. `expired` closes an action that was still undecided
 * {@link SEND_WINDOW_MS} after its approval. A send whose outcome is unknown does not make a
 * `failed` row: it is `unverified` (#108) until it is decided or expires.
 */
export const failureKindSchema = z.enum(['transient', 'permanent', 'expired']);
export type FailureKind = z.infer<typeof failureKindSchema>;

/** How a send itself can fail. */
export type SendFailureKind = Exclude<FailureKind, 'expired'>;

/**
 * How long after its approval an action may still be sent (3 days). The approval's click creates
 * the row, so the time runs from `createdAt`.
 */
export const SEND_WINDOW_MS = 3 * 24 * 60 * 60_000;

/**
 * Where the Discord approval card for an action lives, so the card can be edited with the real
 * send outcome long after the click (interaction tokens expire after 15 minutes, so the edit
 * goes through the channel, not the interaction). Both ids are read straight off the clicked
 * Discord message, so both are decimal snowflakes.
 */
export const approvalCardRefSchema = z.object({
    channelId: discordSnowflakeSchema,
    messageId: discordSnowflakeSchema,
});
export type ApprovalCardRef = z.infer<typeof approvalCardRefSchema>;

/**
 * A durable record of an outbound action (a Bluesky reply or DM, or an email send) that an
 * admin has ALREADY approved in Discord. The human decision happens before the row exists, so
 * every row is born `approved`; rejections are never stored here (email rejections live in the
 * WildDuck draft's metadata, Bluesky rejections in BskyRejectionBackend).
 *
 * The whole lifecycle, enforced by `assertTransition` in the backend:
 * - before any external call, the executor claims the row: `approved → sending`, a conditional
 *   put that also stores a fresh random `claimId`, so of two processes that listed the same row
 *   exactly one wins the claim and sends;
 * - once the send's outcome is known, the claim's holder settles it: `sending → executed`, or
 *   `sending → failed` with a `failureKind`, conditioned on its own `claimId`;
 * - a refused send is tried again by a new claim, `failed(transient) → sending`;
 * - a row that is still `approved`, `failed(transient)` or `unverified` {@link SEND_WINDOW_MS}
 *   after its approval is closed as `failed(expired)`, and never sent or checked again. A row
 *   that is `sending` is never closed.
 *
 * A send whose outcome is unknown (#108) — an error that does not prove the request was refused,
 * the executor's send timeout, or a claim abandoned between claim and settle (the row is still
 * `sending` after the executor's claim lease) — is settled `sending → unverified`, and is never
 * resent blind. A send that reports success after the executor timed out conditionally resolves
 * the exact `unverified` revision it settled to `executed`; if a destination check or another
 * transition moved that revision first, the late success does nothing and normal destination
 * checking remains authoritative. The executor otherwise checks the destination (Sent Mail, the
 * account's own Bluesky posts, the DM conversation) and resolves the row: found means
 * `unverified → executed`; definitely absent means `unverified → approved`, so it is sent again;
 * a check that cannot decide leaves it `unverified` to be checked again later, until it expires.
 * `ambiguousSends` counts the sends that ended unknown, and spaces out the checks (and so
 * the resends) as it grows; `firstClaimedAt` is when the row was first claimed, the earliest
 * moment any of its sends could have reached the destination. The claim records it, and every
 * later transition carries it. Only a row that was never claimed lacks it: one that is
 * `approved`, or that expired before its first try.
 *
 * `claimId` is present only on a `sending` row; every other transition drops it.
 *
 * `approvalCard` points at the Discord approval card the admin clicked, so the card can show
 * the real outcome.
 *
 * A row that breaks these rules (a `failed` row without `failureKind`, a row past `approved`
 * without `firstClaimedAt`, a row without `approvalCard`) fails validation. The backend refuses
 * to write one, throwing before any database call; a stored one (written by an older build)
 * is skipped with a warning by every listing, so it is never sent, retried or reported from;
 * while one exists, a destination match that another action could share stays undecided.
 *
 * `outcomeReportPending` is the durable outbox for outcome reporting: the backend sets it on
 * every outcome write (`executed`, `failed`, or the interim `unverified`) in the same put as the
 * state, drops it on a retry, and the outcome reporter clears it only once the card and
 * Izzy's durable notice have both been handled.
 * `outcomeNotified` is set in the transaction that queues Izzy's notice, independently of the
 * card edit. It is cleared with the pending marker or on a new revision. The notice survives
 * both changes until a turn consumes it, so retrying the card never queues the notice twice.
 * A restart or an unavailable Discord/conductor therefore retries the report, never the send.
 *
 * Escalation (#125): a row still `unverified` 24 hours after it became so is escalated to the
 * admin. The clock is its `updatedAt`, which the transition into `unverified` writes and which no
 * marker update changes while the row stays undecided; the same `updatedAt` is the revision the
 * admin's buttons carry and the admin's resolution is conditioned on. Checks keep running.
 * - `escalated` belongs to one unknown episode: the outcome reporter sets it, reopening the
 *   episode's report (or joining the interim report still pending), so the card gains "Mark sent"
 *   and "Resend" controls. Every transition drops it, so a later unknown episode (after a Resend
 *   or a check's requeue) is escalated afresh.
 * - The one admin ping belongs to the row's whole life, and is recorded apart from the row (see
 *   {@link adminPingSchema}): whole-row transition puts built from an earlier read can then never
 *   erase it, and recording it never contends with the row's own revision.
 * - `resolvedBy: 'admin'` is set only on the `executed` row an admin marked sent, which the
 *   destination never confirmed; it is terminal, so nothing ever carries it further.
 *
 * No `ttl` field: the persisted `expires_at` column is written directly by the backend via
 * `expiresAt`, never through this domain schema — see issue #88.
 */
export const approvedOutboundActionSchema = z.object({
    id:                   z.uuid(),
    state:                approvedOutboundActionStateSchema,
    type:                 approvedOutboundActionTypeSchema,
    params:               z.record(z.string(), z.unknown()),
    lastError:            z.string().optional(),
    failureKind:          failureKindSchema.optional(),
    approvalCard:         approvalCardRefSchema,
    outcomeReportPending: z.boolean().optional(),
    outcomeNotified:      z.boolean().optional(),
    claimId:              z.uuid().optional(),
    escalated:            z.boolean().optional(),
    resolvedBy:           z.literal('admin').optional(),
    firstClaimedAt:       z.iso.datetime().optional(),
    ambiguousSends:       z.number().int().nonnegative().optional(),
    createdAt:            z.iso.datetime(),
    updatedAt:            z.iso.datetime(),
}).refine(row => row.state !== 'failed' || row.failureKind !== undefined, {
    error: 'a failed row records its failureKind',
    path:  ['failureKind'],
}).refine(row => row.state === 'approved' || (row.state === 'failed' && row.failureKind === 'expired') || row.firstClaimedAt !== undefined, {
    error: 'a row past approved records its first claim',
    path:  ['firstClaimedAt'],
});
export type ApprovedOutboundAction = z.infer<typeof approvedOutboundActionSchema>;

/**
 * The record of the one admin ping about an approved action whose outcome stayed unknown for 24
 * hours (#125), stored as its own item beside the action row and expiring with it. Its presence
 * means the ping went out; later unknown episodes of the row only regain the controls. `message`
 * is the ping itself when it carried the "Mark sent" / "Resend" controls because the row had no
 * editable approval card: that message then stands in for the card, so every
 * later outcome of the row is drawn on it.
 */
export const adminPingSchema = z.object({
    message: approvalCardRefSchema.optional(),
});
export type AdminPing = z.infer<typeof adminPingSchema>;

/** A row held by one executor's claim: `sending`, with the `claimId` that claim wrote. */
export type ClaimedApprovedOutboundAction = ApprovedOutboundAction & { state: 'sending', claimId: string };

/** A row whose last send's outcome is unknown, waiting to be checked at its destination. */
export type UnverifiedApprovedOutboundAction = ApprovedOutboundAction & { state: 'unverified' };

/** Whether `action` is waiting to be checked at its destination. */
export function isUnverified(action: ApprovedOutboundAction): action is UnverifiedApprovedOutboundAction {
    return action.state === 'unverified';
}

/**
 * The earliest moment any send of `action` could have reached its destination: its first claim,
 * or its approval for a row not yet claimed.
 */
export function deliveryWindowStart(action: ApprovedOutboundAction): Date {
    return new Date(action.firstClaimedAt ?? action.createdAt);
}

/** Whether `action` was approved so long ago ({@link SEND_WINDOW_MS}) that it may no longer be sent at `now`, in epoch milliseconds. */
export function isPastSendWindow(action: ApprovedOutboundAction, now: number): boolean {
    return now - Date.parse(action.createdAt) >= SEND_WINDOW_MS;
}

/**
 * What a look at the destination found. `delivered` and `not-delivered` are definite;
 * `undetermined` (with a reason for the log, in our own words, and the error if the check threw one)
 * means the check could not tell, so nothing is decided and the row is checked again later.
 */
export type DeliveryCheck = { verdict: 'delivered' } | { verdict: 'not-delivered' } | { verdict: 'undetermined', reason: string, error?: unknown };

/**
 * What a destination check is given: the row's params, its delivery window, and a cancel signal.
 * The window runs from `since` ({@link deliveryWindowStart}) to `until`, when the row's outcome
 * became unknown (its `updatedAt`): no send of it starts later, so a message the destination
 * stamps well after `until` is not this action's.
 */
export interface DeliveryCheckInput {
    params: Record<string, unknown>
    since:  Date
    until:  Date
    signal: AbortSignal
}

/**
 * What a send is told about the attempt it makes: the row's id, and whether this is the row's
 * first send — no earlier claim of it, so no earlier send of it can have reached the destination.
 * A later send (a retry, a resend after a destination check, an admin's Resend) may follow a
 * submit that reached the destination partly.
 */
export interface SendAttempt {
    actionId:  string
    firstSend: boolean
}

/** How the executor checks one action type's destination. */
export interface DeliveryVerifier {
    /** Look for the action at its destination. May throw; a throw counts as undetermined. */
    check(input: DeliveryCheckInput): Promise<DeliveryCheck>
    /**
     * What two actions of this type would look identical by at the destination (for a Bluesky
     * reply, its parent and exact text), or undefined when each action is uniquely identifiable
     * there (an email, by its Message-ID) or its `params` do not parse. While another action with
     * the same key could have been delivered inside this one's window, or some stored action
     * cannot be read (it might be such an action), a match cannot be attributed to either, so a
     * check that found one is undetermined; a check that found none still stands.
     */
    contentKey(params: Record<string, unknown>): string | undefined
}

/**
 * Whether `action` is a claimed `sending` row. Every `sending` row this code writes carries a
 * `claimId`; one without it cannot be settled by claim, so it is never treated as claimed.
 */
export function isClaimed(action: ApprovedOutboundAction): action is ClaimedApprovedOutboundAction {
    return action.state === 'sending' && action.claimId !== undefined;
}

/**
 * Minimal interface for recording a newly approved outbound action.
 * Avoids importing the full ApprovedOutboundActionBackend class into approval operations.
 */
export interface ApprovedOutboundActionWriter {
    /** Record `action`; false, changing nothing, when an action with its id is already recorded. */
    create(action: ApprovedOutboundAction): Promise<boolean>
}

/** Minimal interface for turning a stored request into an approved outbound action. */
export interface ApprovedRequestWriter {
    /**
     * Record the action that `take` returns, in the transaction in which `take` runs, and resolve it;
     * when the write fails, whatever `take` took is put back. Undefined when `take` returns undefined
     * or an action with that id is already recorded.
     */
    createFrom(take: () => ApprovedOutboundAction | undefined): Promise<ApprovedOutboundAction | undefined>
}

/** What a failed execution records. */
export interface ActionFailure {
    lastError:   string
    failureKind: SendFailureKind
}

/**
 * What the holder of a claim records once its send has ended: `executed`, `failed` with its
 * failure, or `unverified` when the send's outcome is unknown and must be checked at the
 * destination (#108).
 */
export type ClaimOutcome = { state: 'executed' } | ({ state: 'failed' } & ActionFailure) | { state: 'unverified', lastError: string };

/** What a destination check resolves an `unverified` row to: found, or definitely absent and so to be sent again. */
export type DeliveryResolution = 'executed' | 'approved';

/** Who resolved an `unverified` row other than a destination check: the admin, from its escalated card (#125). */
export type UnverifiedResolver = 'admin';

/**
 * Every stored action that could be read, and how many stored rows could not (each logged
 * with a warning): a caller that must account for every action can refuse to decide.
 */
export interface ApprovedOutboundActionListing {
    actions:    ApprovedOutboundAction[]
    unreadable: number
}
