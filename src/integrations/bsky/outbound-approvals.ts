import { logger } from '@hughescr/logger';
import { z } from 'zod';
import type { BskyApprovalRequest, BskyApprovalRequestBackend } from './approval-request-backend';
import type { BskyRejectionBackend } from './rejection-backend';
import type { BskyRejectionItem } from './rejection-types';
import { atUriSchema, cidSchema } from './types';
import type { ActivityLogger, NotifyFn } from '@/agent';
import type { ApprovalCardRef, ApprovedOutboundAction, ApprovedRequestWriter } from '@/services';

/**
 * The stored params of an approved `bsky_reply` action, as the executor and its delivery check
 * read them.
 *
 * The wire shape stays flat (parentUri/parentCid/rootUri?/rootCid?) — the same shape the
 * approval flow has always written, and rows persist for up to 30 days. Reshaping it to the
 * nested `{ reply: BskyReplyInput }` domain shape would silently orphan any action already
 * `approved` at deploy time: the executor would throw on parse, the ZodError would mark it
 * failed(permanent), and it would never post. Instead, AT-URI/CID branding happens only here, at
 * the read boundary.
 */
export const bskyReplyParamsSchema = z.object({
    text:      z.string(),
    parentUri: atUriSchema,
    parentCid: cidSchema,
    rootUri:   atUriSchema.optional(),
    rootCid:   cidSchema.optional(),
});

/** The stored params of an approved `bsky_dm` action. */
export const bskyDmParamsSchema = z.object({ text: z.string(), convoId: z.string() });

export interface BskyOutboundApprovalsDeps {
    requests:         Pick<BskyApprovalRequestBackend, 'take'>
    rejectionBackend: Pick<BskyRejectionBackend, 'recordRejection'>
    actionWriter:     ApprovedRequestWriter
    activityLogger?:  ActivityLogger
    /** Q8: wakes the conductor after an admin rejects a Bluesky reply/DM. Omitted means `reject` never notifies. */
    notify?:          NotifyFn
}

/** The approved action that `request` becomes, with the request's own id. */
function approvedActionFor(id: string, request: BskyApprovalRequest, card: ApprovalCardRef): ApprovedOutboundAction {
    const now = new Date().toISOString();
    const common = { id, state: 'approved', approvalCard: card, createdAt: now, updatedAt: now } as const;
    if(request.type === 'dm') {
        return { ...common, type: 'bsky_dm', params: { text: request.text, convoId: request.convoId } };
    }
    const { text, reply: { parent, root } } = request;
    return { ...common, type: 'bsky_reply', params: { text, parentUri: parent.uri, parentCid: parent.cid, rootUri: root?.uri, rootCid: root?.cid } };
}

/**
 * The outbound-Bluesky approval operations an admin decision triggers, independent of the UI
 * that collected the decision (the Discord adapter lives in src/integrations/discord/approvals).
 *
 * The first decision on a stored request takes it out of the store in the transaction that records
 * the decision. Any later one, and one on an unknown or expired request, resolves undefined:
 * nothing is recorded, told to Izzy or logged. A failed write leaves the request open.
 */
export class BskyOutboundApprovals {
    constructor(private readonly deps: BskyOutboundApprovalsDeps) {}

    /**
     * Approve the request: record its action for the executor, carrying the approval card so the
     * real outcome can be shown on it, then log the activity (fire-and-forget). Resolves the request.
     */
    async approve(id: string, card: ApprovalCardRef): Promise<BskyApprovalRequest | undefined> {
        const taken: { request?: BskyApprovalRequest } = {};
        const action = await this.deps.actionWriter.createFrom(() => {
            taken.request = this.deps.requests.take(id);
            return taken.request && approvedActionFor(id, taken.request, card);
        });
        if(action === undefined) {
            return undefined;
        }

        const [activity, failure] = action.type === 'bsky_dm'
            ? [{ type: 'bsky-dm-approved', summary: 'Bluesky DM approved for sending' } as const, 'Activity log failed for Bluesky DM approval']
            : [{ type: 'bsky-reply-approved', summary: 'Bluesky reply approved for posting' } as const, 'Activity log failed for Bluesky post approval'];
        void this.deps.activityLogger?.log(activity).catch((err: unknown) => {
            logger.warn({ err, msg: failure });
        });
        return taken.request;
    }

    /**
     * Reject the request: durably record the rejection, then wake the conductor (keyed on the
     * request's id so a retried delivery cannot wake it twice), then log the activity
     * (fire-and-forget). Resolves the rejection.
     */
    async reject(id: string, reason: string): Promise<BskyRejectionItem | undefined> {
        const item = await this.deps.rejectionBackend.recordRejection(() => {
            const request = this.deps.requests.take(id);
            return request && { ...request, uuid: id, reason, rejectedAt: new Date().toISOString() };
        });
        if(item === undefined) {
            return undefined;
        }

        this.deps.notify?.({
            source: 'bsky-approval',
            text:   `Bluesky ${item.type} rejected: ${item.reason}`,
            wake:   true,
            key:    `${item.uuid}:rejected`,
        });

        void this.deps.activityLogger?.log({ type: item.type === 'dm' ? 'bsky-dm-rejected' : 'bsky-post-rejected', summary: 'Bluesky post/DM rejected' }).catch((err: unknown) => {
            logger.warn({ err, type: item.type, msg: 'Activity log failed for Bluesky rejection' });
        });
        return item;
    }
}
