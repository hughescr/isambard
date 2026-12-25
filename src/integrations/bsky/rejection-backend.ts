import type { Database } from 'bun:sqlite';
import { logger } from '@hughescr/logger';
import { StoredBskyRejectionItemSchema, fromStoredReply, toStoredReply, type BskyRejectionItem } from './rejection-types';
import { expiresAt, immediateTransaction } from '@/storage';

const TTL_DAYS = 30;

/** SQLite persistence for rejected Bluesky replies and DMs. */
export class BskyRejectionBackend {
    static readonly expiresAt = expiresAt;

    constructor(private readonly db: Database) {}

    /**
     * Record the rejection that `take` returns, in the transaction in which `take` runs, and resolve
     * it. When `take` returns undefined, nothing is recorded; when the write fails, whatever `take`
     * took is put back.
     */
    async recordRejection(take: () => BskyRejectionItem | undefined): Promise<BskyRejectionItem | undefined> {
        return immediateTransaction(this.db, () => {
            const item = take();
            if(item === undefined) {
                return undefined;
            }
            const stored = item.type === 'reply' ? toStoredReply(item) : item;
            this.db.query(`
                INSERT OR REPLACE INTO bsky_rejections (uuid, rejected_at, rejection, expires_at)
                VALUES ($uuid, $rejectedAt, $rejection, $expiresAt)
            `).run({
                uuid:       item.uuid,
                rejectedAt: item.rejectedAt,
                rejection:  JSON.stringify(stored),
                expiresAt:  BskyRejectionBackend.expiresAt(Date.now(), { days: TTL_DAYS }),
            });
            return item;
        });
    }

    async listRejections(): Promise<BskyRejectionItem[]> {
        // Newest first; equal timestamps keep UUID order, as the earlier store's stable sort did.
        const rows = this.db.query<{ rejection: string }, []>(`
            SELECT rejection FROM bsky_rejections ORDER BY rejected_at DESC, uuid ASC
        `).all();
        const results: BskyRejectionItem[] = [];
        for(const row of rows) {
            let body: unknown;
            try {
                body = JSON.parse(row.rejection);
            } catch{
                // Treat invalid JSON as schema-invalid too, even if it bypassed the table's CHECK.
                body = null;
            }
            const parsedRow = StoredBskyRejectionItemSchema.safeParse(body);
            if(!parsedRow.success) {
                logger.warn({ error: parsedRow.error, msg: 'Skipping malformed Bluesky rejection row' });
                continue;
            }
            if(parsedRow.data.type === 'dm') {
                results.push(parsedRow.data);
                continue;
            }
            try {
                results.push(fromStoredReply(parsedRow.data));
            } catch (err) {
                logger.warn({ err, uuid: parsedRow.data.uuid, msg: 'Skipping Bluesky rejection row with an invalid strong ref' });
            }
        }
        return results;
    }

    async deleteRejection(uuid: string): Promise<void> {
        immediateTransaction(this.db, () => {
            this.db.query('DELETE FROM bsky_rejections WHERE uuid = $uuid').run({ uuid });
        });
    }

    async clearAll(): Promise<number> {
        return immediateTransaction(this.db, () => this.db.query('DELETE FROM bsky_rejections').run().changes);
    }
}
