/**
 * Allowlist sagas (#155, design §5.8, §8.2 step 4): the `state` guard column and the two times are
 * taken from the validated saga, whose JSON text is the `saga` body, so the columns equal the body;
 * `expires_at` is the legacy `TTL`.
 *
 * @module tools/migrate/builder/saga
 */
import type { LiveRows } from '../cutoff';
import { insert, type BuildContext } from './insert';

export function writeSagas(context: BuildContext, rows: LiveRows['allowlistSaga']): void {
    for(const row of rows) {
        const { saga } = row.value;
        insert(context, 'allowlist_sagas', row, {
            id:         saga.id,
            state:      saga.state,
            saga:       JSON.stringify(saga),
            created_at: saga.createdAt,
            updated_at: saga.updatedAt,
            expires_at: row.expiresAt ?? null,
        });
    }
}
