import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import { atUriSchema, cidSchema } from './types';
import { expiresAt } from '@/storage';

/** How long a request can be decided; after that Izzy has to propose it again. */
export const BSKY_REQUEST_TTL_DAYS = 7;

const strongRefSchema = z.object({ uri: atUriSchema, cid: cidSchema });

const bskyApprovalRequestSchema = z.discriminatedUnion('type', [
    z.object({
        type:         z.literal('reply'),
        text:         z.string(),
        targetHandle: z.string().nonempty(),
        reply:        z.object({ parent: strongRefSchema, root: strongRefSchema.optional() }),
    }),
    z.object({
        type:             z.literal('dm'),
        text:             z.string(),
        recipientHandles: z.array(z.string().nonempty()).min(1),
        convoId:          z.string().nonempty(),
    }),
]);

/** A Bluesky reply or direct message that Izzy proposes and an admin has to decide on. */
export type BskyApprovalRequest = z.infer<typeof bskyApprovalRequestSchema>;

/** The request that a stored row holds; throws a ZodError when it is damaged. */
function readRequest(stored: string): BskyApprovalRequest {
    let request: unknown;
    try {
        request = JSON.parse(stored);
    } catch{
        // The column holds valid JSON; text that is not leaves `request` undefined, which the schema refuses.
    }
    return bskyApprovalRequestSchema.parse(request);
}

/**
 * The Bluesky replies and messages that wait for a decision (#308). Its row is the request: the
 * Discord card only shows it, and the first decision takes it, so no copy of the card can decide
 * it again.
 */
export class BskyApprovalRequestBackend {
    constructor(private readonly db: Database) {}

    /** Store a request, open for {@link BSKY_REQUEST_TTL_DAYS} days, and return its new id. Throws a ZodError for an incomplete one. */
    create(request: BskyApprovalRequest): string {
        const id = crypto.randomUUID();
        this.db.query('INSERT INTO bsky_approval_requests (id, request, expires_at) VALUES ($id, $request, $expiresAt)').run({
            id,
            request:   JSON.stringify(bskyApprovalRequestSchema.parse(request)),
            expiresAt: expiresAt(Date.now(), { days: BSKY_REQUEST_TTL_DAYS }),
        });
        return id;
    }

    /**
     * Take an open request out of the store; undefined when it is unknown, already decided or
     * expired. Call it in the transaction that records the decision, so both happen or neither.
     */
    take(id: string): BskyApprovalRequest | undefined {
        const row = this.db.query<{ request: string }, { id: string, now: number }>(
            'DELETE FROM bsky_approval_requests WHERE id = $id AND expires_at > $now RETURNING request'
        ).get({ id, now: Math.floor(Date.now() / 1000) });
        return row === null ? undefined : readRequest(row.request);
    }
}
