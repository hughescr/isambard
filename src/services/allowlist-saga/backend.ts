import type { Database } from 'bun:sqlite';
import { logger } from '@hughescr/logger';
import {
    allowlistSagaSchema,
    type AllowlistSaga,
    type AllowlistSagaLookup,
    type OpenAllowlistSaga,
    type PendingNameAllowlistSaga,
    type PendingReviewAllowlistSaga
} from './types';
import { ErrorCode, StorageError } from '@/errors';
import { expiresAt, immediateTransaction, type PersonId } from '@/storage';

const TTL_DAYS = 30;

/** SQLite persistence for the allowlist state machine. */
export class AllowlistSagaBackend {
    static readonly expiresAt = expiresAt;

    constructor(private readonly db: Database) {}

    async create(saga: PendingNameAllowlistSaga): Promise<void> {
        const row = allowlistSagaSchema.parse(saga);
        immediateTransaction(this.db, () => {
            this.db.query(`
                INSERT OR REPLACE INTO allowlist_sagas (id, state, saga, created_at, updated_at, expires_at)
                VALUES ($id, $state, $saga, $createdAt, $updatedAt, $expiresAt)
            `).run({
                id:        row.id,
                state:     row.state,
                saga:      JSON.stringify(row),
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
                expiresAt: AllowlistSagaBackend.expiresAt(Date.now(), { days: TTL_DAYS }),
            });
        });
    }

    get(id: string): AllowlistSagaLookup {
        const row = this.db.query<{ saga: string }, { id: string }>('SELECT saga FROM allowlist_sagas WHERE id = $id').get({ id });
        if(row === null) {
            return { status: 'not_found' };
        }
        let body: unknown;
        try {
            body = JSON.parse(row.saga);
        } catch{
            // Treat invalid JSON as schema-invalid too, even if it bypassed the table's CHECK.
            body = null;
        }
        const result = allowlistSagaSchema.safeParse(body);
        if(!result.success) {
            logger.warn({ id, issues: result.error.issues }, 'AllowlistSagaBackend.get: stored saga failed validation');
            return { status: 'invalid' };
        }
        return { status: 'found', saga: result.data };
    }

    /** Start a review of these people; a review that is open already starts again with them. */
    enterReview(
        saga: OpenAllowlistSaga,
        review: { adminDisplayName: string, fuzzyMatches: PendingReviewAllowlistSaga['fuzzyMatches'] }
    ): void {
        this.transition('enterReview', saga.state, {
            ...saga,
            state:            'pending_review',
            adminDisplayName: review.adminDisplayName,
            fuzzyMatches:     review.fuzzyMatches,
            matchIndex:       0,
        });
    }

    advanceCursor(saga: PendingReviewAllowlistSaga, matchIndex: number): void {
        this.transition('advanceCursor', saga.state, { ...saga, matchIndex });
    }

    complete(saga: OpenAllowlistSaga, resultPersonId: PersonId): void {
        this.transition('complete', saga.state, { ...saga, state: 'completed', resultPersonId });
    }

    /** One guarded statement, so it needs no transaction of its own and can be part of the caller's. */
    private transition(method: string, expected: OpenAllowlistSaga['state'], next: AllowlistSaga): void {
        // Parse before writing: reject invalid cursors and strip fields the next state does not carry.
        const row = allowlistSagaSchema.parse({ ...next, updatedAt: new Date().toISOString() });
        const expiry = AllowlistSagaBackend.expiresAt(new Date(row.createdAt), { days: TTL_DAYS });
        const { changes } = this.db.query(`
            UPDATE allowlist_sagas
            SET state = $state, saga = $saga, updated_at = $updatedAt, expires_at = $expiresAt
            WHERE id = $id AND state = $expected
        `).run({
            id:        row.id,
            state:     row.state,
            saga:      JSON.stringify(row),
            updatedAt: row.updatedAt,
            expiresAt: expiry,
            expected,
        });
        if(changes === 0) {
            throw new StorageError(
                `AllowlistSagaBackend.${method}: saga ${row.id} is missing or no longer in state ${expected}; not changed`,
                ErrorCode.STORAGE_ERROR,
                { id: row.id }
            );
        }
    }
}
