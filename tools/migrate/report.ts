import { MIGRATED_KINDS } from './classify';
import type { DiagnosticResult } from './cli';
import { typedJsonItem } from './export';
import type { LegacyMemoryAccess } from './legacy/memory';

export const DIAGNOSTIC_ONLY = 'DIAGNOSTIC ONLY: the SQLite file was not built or verified by this version';

/** Why a memory's access stats will read back differently: `invalid-stored-value` plus the named partial reason. */
function accessReasons({ coerced, partial }: LegacyMemoryAccess): string[] {
    return [...coerced ? ['invalid-stored-value'] : [], ...partial === undefined ? [] : [partial]];
}

export function formatReport(result: DiagnosticResult): string {
    const { scan, classification, cutoff, checks, elapsedMs } = result;
    const { derived, rejects } = classification;
    const lines = [
        `DynamoDB scan: ${scan.pages} pages, ${scan.items} items, ${scan.units} read units, ${elapsedMs} ms elapsed`,
        `Cutoff (T0): ${new Date(cutoff.cutoffMs).toISOString()}`,
        ...MIGRATED_KINDS.map(kind => `  ${kind}: ${classification.counts[kind]} decoded, ${cutoff.live[kind].length} live, ${cutoff.expired[kind]} expired skipped`),
        `SEGMENT rows skipped (not exported): ${classification.segmentCount}`,
        `Derived rows (not migrated): tag=${derived.tag}, tagCounter=${derived.tagCounter}, contactLookup=${derived.contactLookup}, allowlistIndex=${derived.allowlistIndex}`,
        `Rejects: ${rejects.length}`,
        ...rejects.map(({ keys, reason }) => `  ${JSON.stringify(typedJsonItem(keys))}: ${reason}`),
    ];
    const tagsChanged = cutoff.live.memory.filter(row => row.value.tags.some(tag => tag !== tag.toLowerCase()));
    const accessChanged = cutoff.live.memory
        .map(row => ({ keys: row.keys, reasons: accessReasons(row.value.access) }))
        .filter(({ reasons }) => reasons.length > 0);
    lines.push(
        `Memory tag case changes: ${tagsChanged.length}`,
        ...tagsChanged.map(row => `  ${JSON.stringify(row.keys)}`),
        `Memory access stats normalization: ${accessChanged.length}`,
        ...accessChanged.map(({ keys, reasons }) => `  ${JSON.stringify(keys)}: ${reasons.join(', ')}`),
        'Preflight:'
    );
    for(const { id, message, rows, details } of checks) {
        if(rows.length === 0) {
            lines.push(`${id}: PASS`);
        } else {
            lines.push(`${id}: FAIL — ${message}`, ...details.map(detail => `  ${detail}`), ...rows.map(keys => `  ${JSON.stringify(keys)}`));
        }
    }
    lines.push(DIAGNOSTIC_ONLY);
    return lines.join('\n');
}
