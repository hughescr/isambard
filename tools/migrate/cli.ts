import { ArgumentError, parseArgs, type MigrationArgs } from './args';
import { classify, isSegment, UnexpectedDecodeError, type ClassificationResult } from './classify';
import { applyCutoff, type CutoffResult } from './cutoff';
import { encodeTypedItem, typedJsonItem, withExportFiles, type ExportFile, type ExportFileSystem } from './export';
import type { AttributeMap } from './legacy/shared';
import { ConsumedCapacityMissingError } from './pacing';
import { preflight, type PreflightCheck } from './preflight';
import { DIAGNOSTIC_ONLY, formatReport } from './report';
import { scanTable, ScanThrottledError, type ScanDeps, type ScanSummary } from './scan';

export interface MigrationDeps extends Pick<ScanDeps, 'now' | 'sleep' | 'log'> {
    files:             ExportFileSystem & { exists: (path: string) => boolean }
    sendPageForRegion: (region: string) => ScanDeps['sendPage']
}

/** The SQLite build consumes cutoff.live; the verifier reads the typed JSON export independently. */
export interface DiagnosticResult {
    scan:           ScanSummary
    classification: ClassificationResult
    cutoff:         CutoffResult
    checks:         PreflightCheck[]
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
        const scan = await scanTable(args, {
            sendPage: deps.sendPageForRegion(args.region),
            now:      deps.now,
            sleep:    deps.sleep,
            log:      deps.log,
            onPage:   async (rows) => {
                rawRows.push(...rows);
                const lines = rows.filter(row => !isSegment(row)).map(row => encodeTypedItem(row));
                await writeLines(exported, lines);
            },
        });
        const classification = classify(rawRows);
        await writeLines(rejected, classification.rejects.map(({ keys, item, reason }) => JSON.stringify({
            keys: typedJsonItem(keys), reason, item: typedJsonItem(item),
        })));
        const cutoff = applyCutoff(classification, scan.cutoffMs);
        return { scan, classification, cutoff, checks: preflight(cutoff.live, classification) };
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

export async function run(argv: readonly string[], deps: MigrationDeps): Promise<number> {
    try {
        const args = parseArgs(argv, deps.files.exists);
        const result = await diagnoseScan(args, deps);
        deps.log(formatReport(result));
        return result.classification.rejects.length === 0 && result.checks.every(check => check.rows.length === 0) ? 0 : 1;
    } catch (error) {
        deps.log(`Migration diagnostic failed: ${failureMessage(error)}`);
        deps.log(DIAGNOSTIC_ONLY);
        return 1;
    }
}
