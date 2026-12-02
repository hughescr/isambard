import type { Keys } from './model';
import { differ, type VerifyResult } from './report';

/** Any item in an outbox partition blocks cutover, including expired and malformed rows. */
export function rejectExportedOutbox(report: VerifyResult, keys: Keys): void {
    differ(report, { store: 'outbox', table: 'export', keys, column: 'outbox-not-empty', expected: 0, found: 1 });
}
