import { countStores, MIGRATED_KINDS, type ClassificationResult, type RowsByKind, type StoreCounts } from './classify';

export type LiveRows = RowsByKind;

export interface CutoffResult {
    cutoffMs: number
    live:     LiveRows
    expired:  StoreCounts
}

export function applyCutoff(classification: ClassificationResult, cutoffMs: number): CutoffResult {
    const expired = countStores();
    const cutoffSeconds = cutoffMs / 1000;
    const byKind = MIGRATED_KINDS.map((kind) => {
        const rows = classification.rows[kind];
        const kept = rows.filter(row => row.expiresAt === undefined || row.expiresAt > cutoffSeconds);
        expired[kind] = rows.length - kept.length;
        return [kind, kept];
    });
    // Filtering does not change the union member for each key.
    const live = Object.fromEntries(byKind) as LiveRows;
    return { cutoffMs, live, expired };
}
