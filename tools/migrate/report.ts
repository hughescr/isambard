import { rejectedPath, type MigrationArgs } from './args';
import type { BuildResult } from './builder/build';
import { TABLES } from './builder/insert';
import type { MemoryNormalizations } from './builder/memory';
import { MIGRATED_KINDS, type DerivedCounts } from './classify';
import type { BuildOutcome, DiagnosticResult, NormalizationDisagreement, VerifyOutcome } from './cli';
import { typedJsonItem } from './export';
import { formatVerifyResult } from './verify/report';
import { DatabaseOpenRefusedError } from '@/errors';

/** The two paths of a run the report names. */
export type ReportPaths = Pick<MigrationArgs, 'outPath' | 'exportPath'>;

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

/**
 * One line naming every file a run may have left on disk, none of which the tool deletes: the
 * export and the rejects file, and, when `outPath` is given (a run that got as far as the
 * database), the database and the side files SQLite keeps beside it.
 */
export function leftOnDiskLine(exportPath: string, outPath?: string): string {
    const files = [
        `the export ${exportPath}`,
        `the rejects file ${rejectedPath(exportPath)}`,
        ...outPath === undefined ? [] : [`the database ${outPath} and its side files ${outPath}-wal and ${outPath}-shm`],
    ];
    return `Files this run may have left on disk (the tool deletes none of them): ${files.join(', ')}`;
}

function normalizationLines({ tagCaseChanges, accessStats, previewChanges, staleIndexKeys }: MemoryNormalizations): string[] {
    return [
        `Builder memory tag case changes: ${tagCaseChanges.length}`,
        ...tagCaseChanges.map(keys => `  ${JSON.stringify(keys)}`),
        `Builder memory access stats normalization: ${accessStats.length}`,
        ...accessStats.map(({ keys, reason }) => `  ${JSON.stringify(keys)}: ${reason}`),
        `Builder memory stored previews that differ from the content preview (not migrated): ${previewChanges.length}`,
        ...previewChanges.map(keys => `  ${JSON.stringify(keys)}`),
        `Builder memory legacy time-index keys that are not the current format (migrated normally): ${staleIndexKeys.length}`,
        ...staleIndexKeys.map(keys => `  ${JSON.stringify(keys)}`),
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
        return ['Normalisation lists, builder and verifier: both name the same memories in all four lists'];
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
function verificationLines({ outPath, exportPath }: ReportPaths, verification: VerifyOutcome): string[] {
    const unverified = [leftOnDiskLine(exportPath, outPath), NOT_VERIFIED];
    switch(verification.status) {
        case 'not-opened': {
            return [
                `Verification could not open ${outPath} read-only: ${String(verification.error)}`,
                `  No comparison was made: ${outPath} may be missing or unreadable.`,
                ...unverified,
            ];
        }
        case 'threw': {
            return [
                'Verification could not complete: the verifier stopped with an error (not printed, as it may hold exported values)',
                ...closeLines(verification.closeFailure),
                ...unverified,
            ];
        }
        case 'compared': {
            const { result, disagreements, linesWritten, closeFailure } = verification;
            const reasons = [
                ...result.verified ? [] : [`Verification failed: the independent comparison found ${result.differenceCount} differences`],
                ...result.linesRead === linesWritten ? [] : [`Verification failed: the export has ${result.linesRead} lines but the scan wrote ${linesWritten}`],
                ...disagreements.length === 0 ? [] : ['Verification failed: the builder and the verifier disagree on a normalisation list'],
                ...closeLines(closeFailure),
            ];
            return [...formatVerifyResult(result), ...agreementLines(disagreements), ...reasons, ...reasons.length === 0 ? [VERIFIED_READ_BACK_PENDING] : unverified];
        }
    }
}

/** What the operator is told when the SQLite build failed, by how it failed (refused, rolled back, or the rollback failed too). */
function failedLines(outPath: string, build: Extract<BuildOutcome, { status: 'failed' }>): string[] {
    const consequence = {
        refused:           `  The build was refused before it wrote anything: ${outPath} holds at most the empty schema and no migrated rows; it is not a migrated database`,
        'rolled-back':     `  The build failed inside its transaction, which rolled back: ${outPath} holds at most the empty schema and no migrated rows; it is not a migrated database`,
        'rollback-failed': `  The build failed and rolling its transaction back failed too: the state of ${outPath} is unknown; do not use it`,
    }[build.kind];
    return [
        `SQLite build FAILED: ${String(build.error)}`,
        `${consequence}; use a fresh path for the next attempt`,
        ...build.closeFailure === undefined ? [] : [`  Closing the database also failed: ${String(build.closeFailure.error)}`],
    ];
}

/** Printed under a failed create when the shared opener refused the directory or file for being open to other users. */
const UNSAFE_PERMISSIONS_ADVICE = '  To fix it: create a private directory (mode 0700, for example with `mktemp -d`) and use fresh file names inside it for both --out and --export. The restore procedure the error above mentions is for the application\'s live database, not for a migration run.';

function isUnsafePermissions(error: unknown): boolean {
    return error instanceof DatabaseOpenRefusedError && error.context.reason === 'unsafe-permissions';
}

function buildLines(paths: ReportPaths, derived: DerivedCounts, build: BuildOutcome): string[] {
    const { outPath, exportPath } = paths;
    switch(build.status) {
        case 'skipped': {
            return [`SQLite build: not run, because of rejects or preflight failures; nothing was written to ${outPath}`, leftOnDiskLine(exportPath), NOT_BUILT];
        }
        case 'not-created': {
            return [
                `SQLite output could not be created: ${String(build.error)}`,
                `  Nothing was built. If this run had reserved the file before the failure, an EMPTY file exists at ${outPath}; if the path existed before this run, this run did not touch it. Inspect it before removing anything, and use a fresh path for the next attempt.`,
                ...isUnsafePermissions(build.error) ? [UNSAFE_PERMISSIONS_ADVICE] : [],
                leftOnDiskLine(exportPath),
                NOT_BUILT,
            ];
        }
        case 'failed': {
            return [...failedLines(outPath, build), leftOnDiskLine(exportPath, outPath), NOT_BUILT];
        }
        case 'not-closed': {
            return [
                `SQLite build COMMITTED, BUT CLOSING THE DATABASE FAILED: ${String(build.error)}`,
                `  The build committed, so ${outPath} holds every migrated row, but it was not closed cleanly and was never verified: do not use it; use fresh paths for the next attempt`,
                leftOnDiskLine(exportPath, outPath),
                NOT_CLOSED,
            ];
        }
        case 'built': {
            return [
                `SQLite build: ${outPath}`,
                ...TABLES.map(table => `  ${table}: ${build.result.rows[table]} rows`),
                ...derivedComparisonLines(derived, build.result),
                ...normalizationLines(build.result.normalizations),
                ...verificationLines(paths, build.verification),
            ];
        }
    }
}

/**
 * What a run prints when the final report itself cannot be written: the verdict line the report
 * would have ended with, the files the run may have left, and the exit code.
 */
export function formatReportWriteFailure(result: DiagnosticResult, paths: ReportPaths, build: BuildOutcome, exitCode: number): string {
    const [verdict] = buildLines(paths, result.classification.derived, build).slice(-1);
    return [
        `The final report could not be written to the output; its verdict line follows, and the exit code is ${exitCode}`,
        ...build.status === 'skipped' || build.status === 'not-created' ? [leftOnDiskLine(paths.exportPath)] : [leftOnDiskLine(paths.exportPath, paths.outPath)],
        verdict,
    ].join('\n');
}

export function formatReport(result: DiagnosticResult, paths: ReportPaths, build: BuildOutcome): string {
    const { scan, classification, cutoff, checks, elapsedMs } = result;
    const { derived, rejects } = classification;
    const lines = [
        `DynamoDB scan: ${scan.pages} pages, ${scan.items} items, ${scan.units} read units; the scan, the export, decoding and preflight took ${elapsedMs} ms`,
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
    lines.push(...buildLines(paths, derived, build));
    return lines.join('\n');
}
