import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import type { Keys } from './model';
import { tables, type Store } from './tables';

interface Counts {
    exported: number
    expected: number
    found:    number
    matched:  number
    expired:  number
}

export interface Difference {
    store:         Store
    table:         string
    keys:          Keys | null
    column:        string
    expected:      unknown
    found:         unknown
    line?:         number
    schemaObject?: { type: string, name: string }
}

type DerivedStore = 'tagIndex' | 'tagCounter' | 'contactLookup';
interface DerivedRowCount {
    exported: number
    rebuilt:  number
    delta:    number
}

export interface VerifyResult {
    derivedRowCounts:     Partial<Record<DerivedStore, DerivedRowCount>>
    verified:             boolean
    /** Every export line consumed, readable or not: the caller sets it against the number of lines the scan wrote. */
    linesRead:            number
    counts:               Record<Store, Counts>
    differences:          Difference[]
    differenceCount:      number
    tagCaseChanges:       Keys[]
    accessNormalisations: { keys: Keys, reason: string }[]
    previewChanges:       Keys[]
    /** Live memories whose legacy `GSI1PK`/`GSI1SK` are not the current-format values for their path and update time (legacy keys only). */
    staleIndexKeys:       Keys[]
}

function counts(): Counts {
    return { exported: 0, expected: 0, found: 0, matched: 0, expired: 0 };
}

/** Text and composite values are private by default, including unexpected values in nominally public columns. */
export function printable(value: unknown): unknown {
    if(value === undefined) {
        return { absent: true };
    }
    if(value === null || typeof value === 'number' || typeof value === 'boolean') {
        return value;
    }
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return { bytes: Buffer.byteLength(text), sha256Prefix: createHash('sha256').update(text).digest('hex').slice(0, 12) };
}

export function newReport(): VerifyResult {
    const stores: Store[] = [...Object.values(tables).map(t => t.store), 'tagIndex', 'tagCounter', 'contactLookup', 'allowlistIndex', 'segment', 'unknown', 'database'];
    return {
        counts:               Object.fromEntries(stores.map(store => [store, counts()])) as Record<Store, Counts>,
        derivedRowCounts:     {},
        differences:          [],
        differenceCount:      0,
        tagCaseChanges:       [],
        accessNormalisations: [],
        previewChanges:       [],
        staleIndexKeys:       [],
        verified:             true,
        linesRead:            0,
    };
}

const keyText = (keys: Keys): string => `  ${JSON.stringify(keys)}`;

/**
 * The result as report lines: per-store counts (the `segment` store is left out, because an export
 * written by the migration command holds no SEGMENT lines and the scan's count is the authoritative
 * one), the difference count and the sampled differences (whose values `differ` already reduced to
 * length and hash), the derived-row comparison, and the four normalisation lists by legacy keys.
 */
export function formatVerifyResult(result: VerifyResult): string[] {
    return [
        'Independent comparison with the export, per store (exported items, expired skipped, expected SQL rows, found, matched):',
        ...Object.entries(result.counts)
            .filter(([store]) => store !== 'segment')
            .map(([store, { exported, expired, expected, found, matched }]) => `  ${store}: exported ${exported}, expired ${expired}, expected ${expected}, found ${found}, matched ${matched}`),
        `Differences: ${result.differenceCount} (${result.differences.length} listed; text values appear only as byte length and SHA-256 prefix)`,
        ...result.differences.map(difference => `  ${JSON.stringify(difference)}`),
        'Derived rows compared by the verifier (information only):',
        ...Object.entries(result.derivedRowCounts).map(([store, { exported, rebuilt, delta }]) => `  ${store}: exported ${exported}, rebuilt ${rebuilt}, difference ${delta}`),
        `Verifier memory tag case changes: ${result.tagCaseChanges.length}`,
        ...result.tagCaseChanges.map(keyText),
        `Verifier memory access normalisations: ${result.accessNormalisations.length}`,
        ...result.accessNormalisations.map(({ keys, reason }) => `${keyText(keys)}: ${reason}`),
        `Verifier memory legacy previews absent or different from the generated preview: ${result.previewChanges.length}`,
        ...result.previewChanges.map(keyText),
        `Verifier memory legacy time-index keys that are not the current format (migrated normally): ${result.staleIndexKeys.length}`,
        ...result.staleIndexKeys.map(keyText),
    ];
}

export function differ(report: VerifyResult, difference: Difference): void {
    report.verified = false;
    report.differenceCount++;
    if(report.differences.length < 100) {
        report.differences.push({ ...difference, expected: printable(difference.expected), found: printable(difference.found) });
    }
}
