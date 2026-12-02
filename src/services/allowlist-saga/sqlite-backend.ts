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
export class SqliteAllowlistSagaBackend {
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
                expiresAt: SqliteAllowlistSagaBackend.expiresAt(Date.now(), { days: TTL_DAYS }),
            });
        });
    }

    async get(id: string): Promise<AllowlistSagaLookup> {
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

    async enterReview(
        saga: PendingNameAllowlistSaga,
        review: { adminDisplayName: string, fuzzyMatches: PendingReviewAllowlistSaga['fuzzyMatches'] }
    ): Promise<void> {
        this.transition('enterReview', saga.state, {
            ...saga,
            state:            'pending_review',
            adminDisplayName: review.adminDisplayName,
            fuzzyMatches:     review.fuzzyMatches,
            matchIndex:       0,
        });
    }

    async advanceCursor(saga: PendingReviewAllowlistSaga, matchIndex: number): Promise<void> {
        this.transition('advanceCursor', saga.state, { ...saga, matchIndex });
    }

    async complete(saga: OpenAllowlistSaga, resultPersonId: PersonId): Promise<void> {
        this.transition('complete', saga.state, { ...saga, state: 'completed', resultPersonId });
    }

    private transition(method: string, expected: OpenAllowlistSaga['state'], next: AllowlistSaga): void {
        // Parse before writing: reject invalid cursors and strip fields the next state does not carry.
        const row = allowlistSagaSchema.parse({ ...next, updatedAt: new Date().toISOString() });
        const expiry = SqliteAllowlistSagaBackend.expiresAt(new Date(row.createdAt), { days: TTL_DAYS });
        immediateTransaction(this.db, () => {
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
        });
    }
}
