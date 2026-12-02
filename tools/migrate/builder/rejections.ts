/**
 * Bluesky rejections (#155, design §5.10, §8.2 step 4): `rejection` is the JSON text of the
 * persisted (flat) shape, unchanged; `rejected_at` equals its `rejectedAt`; `expires_at` is the
 * legacy `TTL`.
 *
 * @module tools/migrate/builder/rejections
 */
import type { LiveRows } from '../cutoff';
import { insert, type BuildContext } from './insert';

export function writeRejections(context: BuildContext, rows: LiveRows['bskyRejection']): void {
    for(const row of rows) {
        const { uuid, rejectedAt, rejection } = row.value;
        insert(context, 'bsky_rejections', row, {
            uuid,
            rejected_at: rejectedAt,
            rejection:   JSON.stringify(rejection),
            expires_at:  row.expiresAt ?? null,
        });
    }
}
