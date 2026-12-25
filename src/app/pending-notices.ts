import type { Database } from 'bun:sqlite';
import { z } from 'zod';
import type { NotifyFn, NotifyParams } from '@/agent';
import type { ApprovedOutboundAction, OutboxItem, ReportedDiscardReason } from '@/services';
import { immediateTransaction } from '@/storage';

const noticeSchema = z.object({ source: z.string().min(1), key: z.string().min(1), text: z.string().min(1), wake: z.boolean(), at: z.coerce.date() });

/** The source change and its notice commit together. Only the bridge's consumption callback clears it. */
export class PendingNotices {
    private started = false;
    /**
     * The open actions whose refusal Izzy was woken for. In memory only: after a restart, one more
     * refusal can wake them, and a Bluesky success after an earlier refusal does not.
     */
    private readonly refusalAnnounced = new Set<string>();

    constructor(private readonly db: Database, private readonly notify: NotifyFn, private readonly logger: Record<'warn' | 'error', (details: object, message: string) => void>) {}

    /** Called once, after the conversation handshake. Until then even newly recorded notices wait here. */
    start(): void {
        // The handshake succeeded even if reading the backlog fails. Submit new notices normally.
        this.started = true;
        const rows = this.db.query<{ id: number, notice: string }, []>('SELECT id, notice FROM pending_notices ORDER BY id').all();
        for(const { id, notice } of rows) {
            let decoded: NotifyParams;
            try {
                decoded = noticeSchema.parse(JSON.parse(notice));
            } catch{
                this.logger.warn({ id }, 'Dropping malformed pending notice');
                this.remove(id);
                continue;
            }
            this.submit(id, decoded);
        }
    }

    /** Never let a delayed disposition delete the replacement at the same outbox key. */
    readonly discard = (item: OutboxItem, notice: NotifyParams, reason: ReportedDiscardReason): 'discarded' | false => {
        try {
            const changed = this.record(notice, () => this.db.query("DELETE FROM outbox WHERE json_extract(item, '$.id') = ?").run(item.id).changes);
            if(changed) {
                this.logger.warn({ itemId: item.id, service: item.service, reason, attemptCount: item.progress.attemptCount }, 'Discarded outbox item');
            }
            return 'discarded';
        } catch (error) {
            this.logger.error({ itemId: item.id, error }, 'Failed to persist outbox discard notice');
            return false;
        }
    };

    /**
     * Only the pending revision may be marked, once, independently of its Discord card. A refused
     * send is retried for days, so only the first refusal of an action wakes Izzy; after it, the
     * action's final outcome always does, and nothing in between.
     */
    readonly queueOutcome = (action: ApprovedOutboundAction, notice: NotifyParams): true | 'stale' => {
        const refused = action.failureKind === 'transient';
        const final = !refused && action.state !== 'unverified';
        const wake = this.refusalAnnounced.has(action.id) ? final : notice.wake;
        const changed = this.record({ ...notice, wake }, () => this.db.query(`
            UPDATE approved_actions SET outcome_notified = 1
            WHERE id = ? AND state = ? AND updated_at = ? AND outcome_report_pending = 1 AND outcome_notified IS NOT 1
        `).run(action.id, action.state, action.updatedAt).changes);
        if(!changed) {
            return 'stale';
        }
        if(refused) {
            this.refusalAnnounced.add(action.id);
        } else if(final) {
            this.refusalAnnounced.delete(action.id);
        }
        return true;
    };

    private record(params: NotifyParams, changeSource: () => number): boolean {
        const notice = { ...params, at: new Date() };
        const id = immediateTransaction(this.db, () => {
            const { lastInsertRowid } = this.db.query('INSERT INTO pending_notices(notice) VALUES (?)').run(JSON.stringify(notice));
            if(!changeSource()) {
                this.remove(lastInsertRowid);
                return undefined;
            }
            return lastInsertRowid;
        });
        if(id === undefined) {
            return false;
        }
        if(this.started) {
            this.submit(id, notice);
        }
        return true;
    }

    private submit(id: number | bigint, notice: NotifyParams): void {
        try {
            this.notify(notice, () => {
                try {
                    this.remove(id);
                } catch (error) {
                    this.logger.error({ id, error }, 'Failed to clear pending notice');
                }
            });
        } catch (error) {
            // The source change has committed. Keep the notice, not the original send, for replay.
            this.logger.error({ id, error }, 'Failed to submit pending notice');
        }
    }

    private remove(id: number | bigint): void {
        this.db.query('DELETE FROM pending_notices WHERE id = ?').run(id);
    }
}
