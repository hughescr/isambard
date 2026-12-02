import type { BuildResult } from './builder/build';
import { TABLES } from './builder/insert';
import type { MemoryNormalizations } from './builder/memory';
import { MIGRATED_KINDS, type DerivedCounts } from './classify';
import type { BuildOutcome, DiagnosticResult, NormalizationDisagreement, VerifyOutcome } from './cli';
import { typedJsonItem } from './export';
import { formatVerifyResult } from './verify/report';

/** The last line of every run that did not build the file. */
export const NOT_BUILT = 'NOT BUILT: this run produced no migrated SQLite file; do not deploy anything from it';

/**
 * The last line of a run whose built file the independent comparison verified. Design §8.2 step 6
 * allows exit 0 only if step 5 passed, and step 5 includes the backend read-back that this version
 * does not yet do, so this run exits 3.
 */
export const VERIFIED_READ_BACK_PENDING = 'VERIFIED BY INDEPENDENT COMPARISON; BACKEND READ-BACK PENDING (exit code 3). Checked: the scan completed; every row decoded; every preflight check passed; the build committed and the file closed cleanly; an independent SQL comparison of every row against the export, of the schema, integrity_check and foreign_key_check found no difference; and the builder and the verifier name the same memories in every normalisation list. NOT yet done: reading every memory path, contact and operational-state key back through the application\'s own store code with the clock at T0 (design §8.2 step 5), which exit 0 requires. Do not deploy the file.';

/** The last line of a run that built and closed the file but did not verify it; the lines before it say why. */
export const NOT_VERIFIED = 'BUILT BUT NOT VERIFIED (exit code 3): the file was built and closed, but verification did not pass (see above). Do not deploy the file.';

/** The last line of a run whose build committed but whose database did not close cleanly. */
export const NOT_CLOSED = 'BUILT BUT NOT CLOSED CLEANLY AND NOT VERIFIED (exit code 1): do not deploy or use this file.';

function normalizationLines({ tagCaseChanges, accessStats, previewChanges }: MemoryNormalizations): string[] {
    return [
        `Builder memory tag case changes: ${tagCaseChanges.length}`,
        ...tagCaseChanges.map(keys => `  ${JSON.stringify(keys)}`),
        `Builder memory access stats normalization: ${accessStats.length}`,
        ...accessStats.map(({ keys, reason }) => `  ${JSON.stringify(keys)}: ${reason}`),
        `Builder memory stored previews that differ from the content preview (not migrated): ${previewChanges.length}`,
        ...previewChanges.map(keys => `  ${JSON.stringify(keys)}`),
    ];
}

function compare(legacy: string, legacyCount: number, built: string, builtCount: number): string {
    return `  ${legacy} ${legacyCount}, ${built} ${builtCount}, difference ${builtCount - legacyCount}`;
}

/** For information only (design §8.2 step 6): what replaced each kind of derived legacy row, and the difference. */
function derivedComparisonLines(derived: DerivedCounts, { rows, distinctTags }: BuildResult): string[] {
    return [
        'Derived rows compared (information only):',
        // Both legacy counts are of the whole scan: they come from the classification, before the expiry cutoff.
        compare('tag rows (whole scan, expired included)', derived.tag, 'memory_tags rows', rows.memory_tags),
        compare('tag counters (whole scan)', derived.tagCounter, 'distinct tags of permanent memories', distinctTags),
        compare('contact lookup rows', derived.contactLookup, 'contact_identifiers rows', rows.contact_identifiers),
    ];
}

function closeLines(failure: { error: unknown } | undefined): string[] {
    return failure === undefined ? [] : [`Closing the verification connection failed: ${String(failure.error)}`];
}

/** The two halves' normalisation lists compared as sets of legacy keys. */
function agreementLines(disagreements: readonly NormalizationDisagreement[]): string[] {
    if(disagreements.length === 0) {
        return ['Normalisation lists, builder and verifier: both name the same memories in all three lists'];
    }
    return [
        'Normalisation lists DISAGREE: the builder and the verifier name different memories:',
        ...disagreements.flatMap(({ lists, builderOnly, verifierOnly }) => [
            `  ${lists}:`,
            ...builderOnly.map(keys => `    builder only: ${JSON.stringify(keys)}`),
            ...verifierOnly.map(keys => `    verifier only: ${JSON.stringify(keys)}`),
        ]),
    ];
}

/** The independent verification of a built and closed file, ending in the verdict. */
function verificationLines(outPath: string, verification: VerifyOutcome): string[] {
    switch(verification.status) {
        case 'not-opened': {
            return [`Verification could not open ${outPath} read-only: ${String(verification.error)}`, NOT_VERIFIED];
        }
        case 'threw': {
            return [
                'Verification could not complete: the verifier stopped with an error (not printed, as it may hold exported values)',
                ...closeLines(verification.closeFailure),
                NOT_VERIFIED,
            ];
        }
        case 'compared': {
            const { result, disagreements, closeFailure } = verification;
            const reasons = [
                ...result.verified ? [] : [`Verification failed: the independent comparison found ${result.differenceCount} differences`],
                ...disagreements.length === 0 ? [] : ['Verification failed: the builder and the verifier disagree on a normalisation list'],
                ...closeLines(closeFailure),
            ];
            return [...formatVerifyResult(result), ...agreementLines(disagreements), ...reasons, reasons.length === 0 ? VERIFIED_READ_BACK_PENDING : NOT_VERIFIED];
        }
    }
}

function buildLines(outPath: string, derived: DerivedCounts, build: BuildOutcome): string[] {
    switch(build.status) {
        case 'skipped': {
            return [`SQLite build: not run, because of rejects or preflight failures; nothing was written to ${outPath}`, NOT_BUILT];
        }
        case 'not-created': {
            return [
                `SQLite output could not be created: ${String(build.error)}`,
                `  Nothing was built. A file may exist at ${outPath} (it may have been there already, or been created empty before the failure); it is not a migrated database: inspect it and delete it before the next attempt`,
                NOT_BUILT,
            ];
        }
        case 'failed': {
            return [
                `SQLite build FAILED: ${String(build.error)}`,
                `  The build rolled back: ${outPath} holds at most the empty schema and no migrated rows; it is not a migrated database: delete it before the next attempt`,
                ...build.closeFailure === undefined ? [] : [`  Closing the database also failed: ${String(build.closeFailure.error)}`],
                NOT_BUILT,
            ];
        }
        case 'not-closed': {
            return [
                `SQLite build COMMITTED, BUT CLOSING THE DATABASE FAILED: ${String(build.error)}`,
                `  The build committed, so ${outPath} holds every migrated row, but it was not closed cleanly and was never verified: do not use it; delete it, with the export and rejects files, before the next attempt`,
                NOT_CLOSED,
            ];
        }
        case 'built': {
            return [
                `SQLite build: ${outPath}`,
                ...TABLES.map(table => `  ${table}: ${build.result.rows[table]} rows`),
                ...derivedComparisonLines(derived, build.result),
                ...normalizationLines(build.result.normalizations),
                ...verificationLines(outPath, build.verification),
            ];
        }
    }
}

export function formatReport(result: DiagnosticResult, outPath: string, build: BuildOutcome): string {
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
        'Preflight:',
    ];
    for(const { id, message, rows, details } of checks) {
        if(rows.length === 0) {
            lines.push(`${id}: PASS`);
        } else {
            lines.push(`${id}: FAIL — ${message}`, ...details.map(detail => `  ${detail}`), ...rows.map(keys => `  ${JSON.stringify(keys)}`));
        }
    }
    lines.push(...buildLines(outPath, derived, build));
    return lines.join('\n');
}
