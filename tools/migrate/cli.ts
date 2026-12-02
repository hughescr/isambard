import type { Database } from 'bun:sqlite';
import { ArgumentError, parseArgs, type MigrationArgs } from './args';
import { buildDatabase, type BuildResult } from './builder/build';
import { BuildRefusedError } from './builder/insert';
import type { MemoryNormalizations } from './builder/memory';
import { classify, isSegment, UnexpectedDecodeError, type ClassificationResult } from './classify';
import { applyCutoff, type CutoffResult } from './cutoff';
import { encodeTypedItem, typedJsonItem, withExportFiles, type ExportFile, type ExportFileSystem } from './export';
import type { AttributeMap, LegacyKeys } from './legacy/shared';
import { ConsumedCapacityMissingError } from './pacing';
import { preflight, type PreflightCheck } from './preflight';
import { readBack, type ReadBackResult } from './readback/read-back';
import { formatReport, formatReportWriteFailure, isVerified, leftOnDiskLine, NOT_BUILT, sqlComparisonPassed } from './report';
import { scanTable, ScanThrottledError, type ScanDeps, type ScanSummary } from './scan';
import { verifyDatabase, type VerifyResult } from './verify/verify';
import { TransactionRollbackFailedError } from '@/errors';

export interface MigrationDeps extends Pick<ScanDeps, 'now' | 'sleep' | 'log'> {
    files:               ExportFileSystem & {
        exists:    (path: string) => boolean
        /** Streams the lines of a written file, one at a time, without a trailing empty line. */
        readLines: (path: string) => AsyncIterable<string>
    }
    sendPageForRegion:   (region: string) => ScanDeps['sendPage']
    /**
     * Selects the process's SQLite library (production: `selectSqliteLibrary` from `@/storage`),
     * once, before the first database is opened, so the tool writes and reads the file with the
     * same library as the application.
     */
    selectSqliteLibrary: () => void
    /**
     * Creates the output file exclusively (an existing path is an error, never overwritten), with
     * its parent directory (mode 0700) when missing, and opens it through the shared `openDatabase`,
     * so it holds the production schema at the current version. The caller closes it.
     */
    createDatabase:      (path: string) => Database
    /** Opens an existing database read-only (production: `openDatabaseReadOnly`). The caller closes it. */
    openReadOnly:        (path: string) => Database
}

interface BuildSkipped {
    status: 'skipped'
}

interface BuildSucceeded {
    status:       'built'
    result:       BuildResult
    verification: VerifyOutcome
}

interface CloseFailure {
    error: unknown
}

interface BuildNotCreated {
    status: 'not-created'
    error:  unknown
}

/**
 * How a failed build left the file: refused before it wrote anything (the schema version, foreign
 * keys, a missing or non-empty table), failed inside its transaction which rolled back, or failed
 * and could not roll back, so the state of the file is unknown.
 */
export type BuildFailureKind = 'refused' | 'rolled-back' | 'rollback-failed';

interface BuildFailed {
    status:       'failed'
    kind:         BuildFailureKind
    error:        unknown
    /** What closing the database threw after the failed build, or `undefined` when it closed cleanly. */
    closeFailure: CloseFailure | undefined
}

interface BuildNotClosed {
    status: 'not-closed'
    result: BuildResult
    /** What closing the database threw after the build committed. */
    error:  unknown
}

/**
 * What became of the SQLite build: not attempted (rejects or a failed preflight); the output could
 * not be created (nothing was built; a file may or may not exist); built, closed and then verified
 * (with whatever {@link VerifyOutcome} the verification had); failed (refused, or rolled back, so
 * the file holds at most the empty schema, or the rollback failed too and the file's state is
 * unknown); or committed but not closed cleanly (the
 * file holds every row but is unverified and must not be used).
 */
export type BuildOutcome = BuildSkipped | BuildNotCreated | BuildSucceeded | BuildFailed | BuildNotClosed;

/** The verification connection could not be opened: nothing was compared. */
interface VerifyNotOpened {
    status: 'not-opened'
    error:  unknown
}

/** The verifier or the comparison of the normalisation lists stopped with an error (not printed: it may hold exported values). */
interface VerifyThrew {
    status:       'threw'
    closeFailure: CloseFailure | undefined
}

/** One normalisation list on which the builder and the verifier name different memories. */
export interface NormalizationDisagreement {
    /** The builder's list name, then the verifier's. */
    readonly lists:        string
    readonly builderOnly:  readonly LegacyKeys[]
    readonly verifierOnly: readonly LegacyKeys[]
}

/** The verifier compared the file with the export. */
interface VerifyCompared {
    status:        'compared'
    result:        VerifyResult
    disagreements: NormalizationDisagreement[]
    /** The lines the scan wrote to the export; the verifier must have read exactly that many (`result.linesRead`). */
    linesWritten:  number
    readBack:      ReadBackResult | 'skipped' | 'threw'
    closeFailure:  CloseFailure | undefined
}

/**
 * What became of the independent verification of a built file (design §8.2 step 5): the read-only
 * connection could not be opened, the verifier threw, or it compared the file with the export.
 * The file is verified only when the comparison found no difference, the verifier read as many
 * export lines as the scan wrote, the builder's and the verifier's normalisation lists name the
 * same memories, backend read-back passed, and the connection closed cleanly.
 */
export type VerifyOutcome = VerifyNotOpened | VerifyThrew | VerifyCompared;

/** Exit code when both verification passes succeed and the verification connection closes. */
export const EXIT_VERIFIED = 0;
/** Argument, scan, decoding, preflight, build, or build-connection close failure. */
export const EXIT_FAILED = 1;
/** The built file closed but could not be verified. */
export const EXIT_BUILT_NOT_VERIFIED = 3;

/** The SQLite build consumes cutoff.live; the verifier reads the typed JSON export independently. */
export interface DiagnosticResult {
    scan:           ScanSummary
    classification: ClassificationResult
    cutoff:         CutoffResult
    checks:         PreflightCheck[]
    /** The lines the scan wrote to the export file: every scanned item except the `SEGMENT` rows, which it omits. */
    exportedLines:  number
    /** The scan, the export (closed), decoding and preflight, not the scan alone. */
    elapsedMs:      number
}

async function writeLines(file: ExportFile, lines: string[]): Promise<void> {
    if(lines.length > 0) {
        await file.write(`${lines.join('\n')}\n`);
    }
}

export async function diagnoseScan(args: MigrationArgs, deps: MigrationDeps): Promise<DiagnosticResult> {
    const startedAtMs = deps.now();
    const outcome = await withExportFiles(args.exportPath, deps.files, async ({ exported, rejected }) => {
        const rawRows: AttributeMap[] = [];
        let exportedLines = 0;
        const scan = await scanTable(args, {
            sendPage: deps.sendPageForRegion(args.region),
            now:      deps.now,
            sleep:    deps.sleep,
            log:      deps.log,
            onPage:   async (rows) => {
                rawRows.push(...rows);
                const lines = rows.filter(row => !isSegment(row)).map(row => encodeTypedItem(row));
                await writeLines(exported, lines);
                exportedLines += lines.length;
            },
        });
        const classification = classify(rawRows);
        await writeLines(rejected, classification.rejects.map(({ keys, item, reason }) => JSON.stringify({
            keys: typedJsonItem(keys), reason, item: typedJsonItem(item),
        })));
        const cutoff = applyCutoff(classification, scan.cutoffMs);
        return { scan, classification, cutoff, checks: preflight(cutoff.live, classification), exportedLines };
    });
    return { ...outcome, elapsedMs: deps.now() - startedAtMs };
}

function failureMessage(error: unknown): string {
    if(error instanceof ArgumentError || error instanceof ConsumedCapacityMissingError || error instanceof ScanThrottledError || error instanceof UnexpectedDecodeError) {
        return error.message;
    }
    // Do not print SDK exceptions or whole validation payloads; the export includes secrets.
    return 'scan or file operation failed';
}

function isClean(result: DiagnosticResult): boolean {
    return result.classification.rejects.length === 0 && result.checks.every(check => check.rows.length === 0);
}

/** What closing `db` threw, or `undefined` when it closed cleanly: `close(true)` throws when the database cannot be closed cleanly. */
function closeFailure(db: Database): CloseFailure | undefined {
    try {
        db.close(true);
        return undefined;
    } catch (error) {
        return { error };
    }
}

const keyIdentity = ({ PK, SK }: LegacyKeys): string => JSON.stringify([PK, SK]);

/** The memories one list names and the other does not, by legacy keys; nothing when they agree. */
function disagreement(lists: string, builder: readonly LegacyKeys[], verifier: readonly LegacyKeys[]): NormalizationDisagreement[] {
    const inBuilder = new Set(builder.map(keys => keyIdentity(keys)));
    const inVerifier = new Set(verifier.map(keys => keyIdentity(keys)));
    const builderOnly = builder.filter(keys => !inVerifier.has(keyIdentity(keys)));
    const verifierOnly = verifier.filter(keys => !inBuilder.has(keyIdentity(keys)));
    return builderOnly.length + verifierOnly.length === 0 ? [] : [{ lists, builderOnly, verifierOnly }];
}

/**
 * The builder and the verifier compute the normalisation lists independently (they share no
 * code); a list on which they name different memories means one half misread the legacy rows.
 */
function compareNormalizations(builder: MemoryNormalizations, verifier: VerifyResult): NormalizationDisagreement[] {
    return [
        ...disagreement('tagCaseChanges / tagCaseChanges', builder.tagCaseChanges, verifier.tagCaseChanges),
        ...disagreement('accessStats / accessNormalisations', builder.accessStats.map(({ keys }) => keys), verifier.accessNormalisations.map(({ keys }) => keys)),
        ...disagreement('previewChanges / previewChanges', builder.previewChanges, verifier.previewChanges),
        ...disagreement('staleIndexKeys / staleIndexKeys', builder.staleIndexKeys, verifier.staleIndexKeys),
    ];
}

/**
 * Re-opens the built file read-only, re-reads the export it wrote and compares the two with the
 * independent verifier at the scan's cutoff (design §8.2 step 5), then compares the normalisation
 * lists. If those checks and the export line count agree, read the keys through the application
 * backends on the same connection. The connection closes in `finally`, whatever happened.
 */
async function verifyOutput(args: MigrationArgs, diagnostic: DiagnosticResult, built: BuildResult, deps: MigrationDeps): Promise<VerifyOutcome> {
    let db: Database;
    try {
        db = deps.openReadOnly(args.outPath);
    } catch (error) {
        return { status: 'not-opened', error };
    }
    let outcome: Omit<VerifyThrew, 'closeFailure'> | Omit<VerifyCompared, 'closeFailure'>;
    let closed: CloseFailure | undefined;
    try {
        const { cutoffMs, live } = diagnostic.cutoff;
        const result = await verifyDatabase(db, deps.files.readLines(args.exportPath), { cutoffMs });
        const disagreements = compareNormalizations(built.normalizations, result);
        const linesWritten = diagnostic.exportedLines;
        let backend: VerifyCompared['readBack'] = 'skipped';
        if(sqlComparisonPassed(result, disagreements, linesWritten)) {
            try {
                backend = await readBack(db, live, cutoffMs, built.normalizations);
            } catch{
                // As with the SQL verifier, never print an error that may contain exported values.
                backend = 'threw';
            }
        }
        outcome = { status: 'compared', result, disagreements, linesWritten, readBack: backend };
    } catch{
        outcome = { status: 'threw' };
    } finally {
        closed = closeFailure(db);
    }
    return { ...outcome, closeFailure: closed };
}

/**
 * Selects the SQLite library, creates the output database, builds it and closes it, telling the
 * three failures apart: the file could not be created (or no library could be selected), the build
 * failed (refused before writing, or rolled back, so the file holds at most the empty schema, or
 * the rollback failed too and the file's state is unknown), or the close failed after the build
 * committed. Only a build that committed and closed cleanly is verified. No file is ever deleted,
 * as no file the tool writes is.
 */
async function buildOutput(args: MigrationArgs, diagnostic: DiagnosticResult, deps: MigrationDeps): Promise<BuildOutcome> {
    let db: Database;
    try {
        deps.selectSqliteLibrary();
        db = deps.createDatabase(args.outPath);
    } catch (error) {
        return { status: 'not-created', error };
    }
    let result: BuildResult;
    try {
        result = buildDatabase(db, diagnostic.cutoff.live);
    } catch (error) {
        return { status: 'failed', kind: failureKind(error), error, closeFailure: closeFailure(db) };
    }
    const failure = closeFailure(db);
    if(failure !== undefined) {
        return { status: 'not-closed', result, error: failure.error };
    }
    return { status: 'built', result, verification: await verifyOutput(args, diagnostic, result, deps) };
}

function failureKind(error: unknown): BuildFailureKind {
    if(error instanceof BuildRefusedError) {
        return 'refused';
    }
    return error instanceof TransactionRollbackFailedError ? 'rollback-failed' : 'rolled-back';
}

/** The exit code is fixed before writing the report; a broken output cannot change the verdict. */
export async function run(argv: readonly string[], deps: MigrationDeps): Promise<number> {
    let args: MigrationArgs | undefined;
    let result: DiagnosticResult;
    let build: BuildOutcome;
    let report: string;
    try {
        args = parseArgs(argv, deps.files.exists);
        result = await diagnoseScan(args, deps);
        build = isClean(result) ? await buildOutput(args, result, deps) : { status: 'skipped' };
        report = formatReport(result, args, build);
    } catch (error) {
        deps.log(`Migration failed: ${failureMessage(error)}`);
        if(args !== undefined) {
            deps.log(leftOnDiskLine(args.exportPath));
        }
        deps.log(NOT_BUILT);
        return EXIT_FAILED;
    }
    let exitCode = EXIT_FAILED;
    if(build.status === 'built') {
        exitCode = isVerified(build.verification) ? EXIT_VERIFIED : EXIT_BUILT_NOT_VERIFIED;
    }
    try {
        deps.log(report);
    } catch{
        try {
            deps.log(formatReportWriteFailure(result, args, build, exitCode));
        } catch{
            // The output is unusable: the exit code, which was fixed above, is the only channel left.
        }
    }
    return exitCode;
}
