import { z } from 'zod';
import { type BskyReplyInput, createAtUri, createCid } from './types';

// Persisted (wire) schemas — the stored row shape. Kept as flat, independently-optional
// root fields exactly as historically written; never change this shape in place. Domain code
// sees the nested BskyReplyInput shape instead, via toStoredReply()/fromStoredReply() below.
const StoredBskyRejectedReplySchema = z.object({
    type:         z.literal('reply'),
    uuid:         z.uuid(),
    text:         z.string(),
    targetHandle: z.string(),
    parentUri:    z.string(),
    parentCid:    z.string(),
    rootUri:      z.string().optional(),
    rootCid:      z.string().optional(),
    reason:       z.string(),
    rejectedAt:   z.string(),
});

const StoredBskyRejectedDMSchema = z.object({
    type:             z.literal('dm'),
    uuid:             z.uuid(),
    text:             z.string(),
    recipientHandles: z.array(z.string()),
    convoId:          z.string(),
    reason:           z.string(),
    rejectedAt:       z.string(),
});

export const StoredBskyRejectionItemSchema = z.discriminatedUnion('type', [StoredBskyRejectedReplySchema, StoredBskyRejectedDMSchema]);

export type StoredBskyRejectedReply = z.infer<typeof StoredBskyRejectedReplySchema>;

/** Domain shape of a rejected Bluesky reply — the strong ref is a single {@link BskyReplyInput}, not four flat optional strings. */
export interface BskyRejectedReply {
    type:         'reply'
    uuid:         string
    text:         string
    targetHandle: string
    reply:        BskyReplyInput
    reason:       string
    rejectedAt:   string
}

export type BskyRejectedDM = z.infer<typeof StoredBskyRejectedDMSchema>;
export type BskyRejectionItem = BskyRejectedReply | BskyRejectedDM;

/** Flatten a domain reply-rejection into the persisted (wire) row shape. */
export function toStoredReply(item: BskyRejectedReply): StoredBskyRejectedReply {
    return {
        type:         'reply',
        uuid:         item.uuid,
        text:         item.text,
        targetHandle: item.targetHandle,
        parentUri:    item.reply.parent.uri,
        parentCid:    item.reply.parent.cid,
        ...(item.reply.root ? { rootUri: item.reply.root.uri, rootCid: item.reply.root.cid } : {}),
        reason:       item.reason,
        rejectedAt:   item.rejectedAt,
    };
}

/**
 * Unflatten a persisted reply-rejection row into the domain shape.
 * Throws (via createAtUri/createCid) if parentUri/parentCid are empty or malformed —
 * callers must treat that as a single-row failure, not abort the whole listing.
 */
export function fromStoredReply(row: StoredBskyRejectedReply): BskyRejectedReply {
    return {
        type:         'reply',
        uuid:         row.uuid,
        text:         row.text,
        targetHandle: row.targetHandle,
        reply:        {
            parent: { uri: createAtUri(row.parentUri), cid: createCid(row.parentCid) },
            root:   (row.rootUri !== undefined && row.rootCid !== undefined) ? { uri: createAtUri(row.rootUri), cid: createCid(row.rootCid) } : undefined,
        },
        reason:     row.reason,
        rejectedAt: row.rejectedAt,
    };
}
