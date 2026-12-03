import path from 'node:path';
import { DryRunError, failureLabel, isInventory } from './runtime';
import { reportFirstPass } from './storage';
import type { ExpiryPassResult } from '@/storage/sqlite';

interface FileIdentity {
    readonly isFile: boolean
    readonly nlink:  number
    readonly size:   number
}

interface VectorSession {
    readonly model:       string
    readonly counts:      () => { total: number, pending: number }
    readonly orphanCount: () => number
    readonly search:      () => Promise<{ live: number, hits: number }>
}

export interface DryRunSession {
    readonly vectors:         VectorSession | undefined
    readonly invariantCounts: () => { outbox: number, approved: number, sending: number }
    readonly setQueryOnly:    (enabled: boolean) => void
    readonly inspect:         () => Promise<void>
    readonly runOnce:         () => ExpiryPassResult
    readonly preview:         () => Promise<string[]>
    readonly close:           () => Promise<void>
}

export interface DryRunDeps {
    readonly home:          string
    readonly tmp:           string
    readonly vectorsOn:     boolean
    readonly livePath:      () => string
    readonly realpath:      (file: string) => string | undefined
    readonly stat:          (file: string) => FileIdentity | undefined
    readonly makeTemp:      (prefix: string) => string
    readonly chmod:         (file: string, mode: number) => void
    readonly copyExclusive: (from: string, to: string) => void
    readonly chdir:         (directory: string) => void
    readonly open:          (file: string, enableVectors: boolean, onError: (message: string) => void) => Promise<DryRunSession>
    readonly check:         (file: string, model: string | undefined) => number | Promise<number>
    /** Monotonic milliseconds, so wall-clock corrections do not move the deadline. */
    readonly now:           () => number
    readonly wait:          (ms: number) => Promise<void>
    readonly log:           (line: string) => void
}

const USAGE = 'Usage: bun tools/dry-run.ts <rehearsal-database-file> [--inventory-only | --model-timeout-minutes <n>]';
const SCOPE = 'Scope: Discord, sessions and the application lifecycle do not start in this dry run; integration tests and the cutover smoke test cover them.';
const MINUTE = 60_000;
const DEFAULT_TIMEOUT = 30 * MINUTE;
const POLL_INTERVAL = 1000;
const PROGRESS_INTERVAL = 10_000;

type Mode = { inventory: true } | { inventory: false, timeout: number };

function parseArgs(argv: readonly string[]): ({ file: string } & Mode) | undefined {
    const file = argv.at(0);
    const flag = argv.at(1);
    const value = argv.at(2);
    if(file === undefined || file === '' || file.startsWith('-')) {
        return undefined;
    }
    if(argv.length === 1) {
        return { file, inventory: false, timeout: DEFAULT_TIMEOUT };
    }
    if(isInventory(argv)) {
        return { file, inventory: true };
    }
    if(flag !== '--model-timeout-minutes' || value === undefined || argv.length !== 3 || !/^\d+(?:\.\d+)?$/.test(value)) {
        return undefined;
    }
    const timeout = Number(value) * MINUTE;
    if(!Number.isFinite(timeout) || timeout <= 0) {
        return undefined;
    }
    return { file, inventory: false, timeout };
}

/** Fail closed on case aliases on macOS; only parent components are directory names. */
function rejectProtected(file: string, homes: readonly string[]): void {
    const directory = path.dirname(file).toLowerCase();
    for(const home of homes) {
        const support = path.join(home, 'Library', 'Application Support', 'Isambard').toLowerCase();
        if(directory === support || directory.startsWith(`${support}${path.sep}`)) {
            throw new DryRunError('Isambard application-support directory');
        }
    }
    if(directory.split(path.sep).some(part => part === 'running' || part === 'scratch')) {
        throw new DryRunError('running/ or scratch/ directory');
    }
}

function assertCheckpointed(file: string, deps: DryRunDeps): void {
    // Readback can leave an empty WAL and a shared-memory index; neither holds pages to copy.
    for(const suffix of ['-wal', '-journal']) {
        const sidecar = deps.stat(`${file}${suffix}`);
        if(sidecar !== undefined && sidecar.size > 0) {
            throw new DryRunError(`SQLite sidecar ${suffix} is nonempty; close and checkpoint the rehearsal database first`);
        }
    }
}

function validate(input: string, deps: DryRunDeps): { source: string, tempRoot: string } {
    if(input.toLowerCase().startsWith('file:') || input === ':memory:') {
        throw new DryRunError('SQLite URI or in-memory database is not a file path');
    }
    const requested = path.resolve(input);
    const live = path.resolve(deps.livePath()).toLowerCase();
    const home = path.resolve(deps.home);
    const homes = [home, deps.realpath(home) ?? home];
    function rejectLive(file: string): void {
        if(file.toLowerCase() === live) {
            throw new DryRunError('configured live database');
        }
        rejectProtected(file, homes);
    }
    rejectLive(requested);
    const source = deps.realpath(requested);
    if(source === undefined) {
        throw new DryRunError('rehearsal database must be an existing regular file');
    }
    rejectLive(source);
    const sourceStat = deps.stat(source);
    if(!sourceStat?.isFile) {
        throw new DryRunError('rehearsal database must be an existing regular file');
    }
    if(sourceStat.nlink > 1) {
        throw new DryRunError('rehearsal database has multiple hard links');
    }
    assertCheckpointed(source, deps);
    rejectProtected(path.join(deps.tmp, 'placeholder'), homes);
    const tempRoot = deps.realpath(deps.tmp);
    if(tempRoot === undefined) {
        throw new DryRunError('system temporary directory does not exist');
    }
    rejectProtected(path.join(tempRoot, 'placeholder'), homes);
    return { source, tempRoot };
}

function oneLine(text: string): string {
    return text.replaceAll(/\r\n|[\r\n]/g, ' ');
}

function safeReason(error: unknown): string {
    if(error instanceof DryRunError) {
        return error.message;
    }
    return error instanceof Error ? oneLine(error.name) : 'unknown error';
}

function seconds(elapsed: number): string {
    return (elapsed / 1000).toFixed(1);
}

async function observeEmbeddings(
    vectors: VectorSession, wake: number, timeout: number, deps: DryRunDeps, hasStorageError: () => boolean
): Promise<void> {
    const initial = vectors.counts();
    let counts = initial;
    let lastProgress = wake;
    for(;;) {
        const now = deps.now();
        const elapsed = now - wake;
        if(counts.pending === 0 && elapsed <= timeout) {
            deps.log(`Embedding complete: ${counts.total}/${counts.total} embedded, 0 pending in ${seconds(elapsed)} s since expiry wake`);
            return;
        }
        const remainingMs = timeout - elapsed;
        const storageFailed = hasStorageError();
        if(storageFailed || remainingMs <= 0) {
            deps.log(`Embedding incomplete: ${counts.pending} pending after ${seconds(elapsed)} s`);
            const reason = storageFailed ? 'embedding stopped after a storage error' : 'embedding timeout';
            throw new DryRunError(`${reason}: ${counts.pending} pending`);
        }
        if(now - lastProgress >= PROGRESS_INTERVAL) {
            const perMinute = ((initial.pending - counts.pending) * MINUTE / elapsed).toFixed(1);
            deps.log(`Embedding progress: ${counts.total - counts.pending}/${counts.total} embedded, ${perMinute}/min`);
            lastProgress = now;
        }
        // eslint-disable-next-line no-await-in-loop -- sample on a deadline while the worker runs concurrently
        await deps.wait(Math.min(POLL_INTERVAL, remainingMs));
        counts = vectors.counts();
    }
}

function assertInvariants({ outbox, approved, sending }: ReturnType<DryRunSession['invariantCounts']>): void {
    if(outbox > 0) {
        throw new DryRunError(`outbox is not empty (${outbox} rows)`);
    }
    if(approved > 0 || sending > 0) {
        throw new DryRunError(`approved actions in flight (${approved} approved, ${sending} sending)`);
    }
}

async function readVectors(vectors: VectorSession, log: DryRunDeps['log']): Promise<void> {
    const orphans = vectors.orphanCount();
    log(`Orphan vectors: ${orphans}`);
    if(orphans !== 0) {
        throw new DryRunError(`${orphans} orphan vectors remain`);
    }
    const { hits, live } = await vectors.search();
    log(`Vector search hits: ${hits}`);
    if(live > 0 && hits === 0) {
        throw new DryRunError('no search hits for live memories');
    }
}

/** The failure to report for the closed copy, or undefined when the storage check is CLEAN. */
async function checkClosedCopy(copy: string, model: string | undefined, deps: DryRunDeps): Promise<string | undefined> {
    try {
        if(await deps.check(copy, model) === 0) {
            deps.log('Storage check verdict: CLEAN');
            return undefined;
        }
        deps.log('Storage check verdict: NOT CLEAN');
        return 'storage check was not CLEAN';
    } catch (error) {
        return `storage check: ${safeReason(error)}`;
    }
}

/** Failures in report order: the failed step, then the failed stop, then the error-level storage logs. */
function failureList(stepFailure: string | undefined, stopFailure: string | undefined, errorLogs: number): string[] {
    return [stepFailure, stopFailure, errorLogs > 0 ? `${errorLogs} error-level storage log(s)` : undefined]
        .filter(failure => failure !== undefined);
}

async function rehearse(copy: string, mode: Mode, deps: DryRunDeps): Promise<{ failures: string[], review: string[] }> {
    let stepFailure: string | undefined;
    let stopFailure: string | undefined;
    // Stryker disable next-line ArrayDeclaration: preview always replaces this before it is read; a failed run never reads review, so the initial value only satisfies definite assignment.
    let review: string[] = [];
    let errorLogs = 0;
    let model: string | undefined;
    let session: DryRunSession | undefined;
    let step = 'open storage';
    const enableVectors = !mode.inventory && deps.vectorsOn;
    try {
        session = await deps.open(copy, enableVectors, (message) => {
            errorLogs++;
            deps.log(`Storage error: ${oneLine(message)}`);
        });
        const { vectors } = session;
        model = vectors?.model;
        if(enableVectors && vectors === undefined) {
            throw new DryRunError('vector feature enabled but the embedding worker is unavailable');
        }
        step = 'migration invariants';
        assertInvariants(session.invariantCounts());
        if(mode.inventory) {
            deps.log('Inventory only: vector cleanup not tested');
        } else {
            deps.log(vectors === undefined ? 'Vector feature: off' : `Vector feature: on (${vectors.model})`);
            step = 'production read probes';
            session.setQueryOnly(true);
            try {
                await session.inspect();
            } finally {
                session.setQueryOnly(false);
            }
        }
        step = 'expiry';
        const firstPass = session.runOnce();
        // runOnce wakes the worker in its final synchronous hook. Sample immediately on return.
        const wake = deps.now();
        reportFirstPass(firstPass, deps.log);
        step = 'outbound and session preview';
        review = await session.preview();
        if(!mode.inventory && vectors !== undefined) {
            step = 'observe embeddings';
            await observeEmbeddings(vectors, wake, mode.timeout, deps, () => errorLogs > 0);
            step = 'vector read';
            await readVectors(vectors, deps.log);
        }
    } catch (error) {
        stepFailure = `${step}: ${safeReason(error)}`;
    } finally {
        if(session !== undefined) {
            try {
                await session.close();
                deps.log('Storage stop completed without error');
            } catch (error) {
                stopFailure = `stop storage: ${safeReason(error)}`;
            }
        }
    }
    const failures = failureList(stepFailure, stopFailure, errorLogs);
    if(!mode.inventory && failures.length === 0) {
        const closedCopyFailure = await checkClosedCopy(copy, model, deps);
        return { failures: closedCopyFailure === undefined ? failures : [closedCopyFailure], review };
    }
    return { failures, review };
}

/** Rehearse on a single private copy. There is no cleanup/deletion operation. */
export async function run(argv: readonly string[], deps: DryRunDeps): Promise<number> {
    const args = parseArgs(argv);
    if(args === undefined) {
        deps.log(USAGE);
        return 2;
    }
    const fail = (reason: string): number => {
        deps.log(`${failureLabel(argv)}: ${reason}`);
        return 1;
    };
    const started = deps.now();
    let input: ReturnType<typeof validate>;
    try {
        input = validate(args.file, deps);
    } catch (error) {
        return fail(`Refused: ${safeReason(error)}`);
    }
    let copy: string;
    try {
        const directory = deps.makeTemp(path.join(input.tempRoot, 'isambard-dry-run-'));
        deps.log(`Temporary directory (kept): ${directory}`);
        deps.chmod(directory, 0o700);
        copy = path.join(directory, 'isambard.sqlite');
        deps.copyExclusive(input.source, copy);
        deps.chmod(copy, 0o600);
        assertCheckpointed(input.source, deps);
        deps.chdir(directory);
    } catch (error) {
        return fail(`prepare private copy: ${safeReason(error)}`);
    }
    deps.log(SCOPE);
    const { failures, review } = await rehearse(copy, args, deps);
    deps.log(`Total run time: ${seconds(deps.now() - started)} s`);
    if(failures.length > 0) {
        return fail(failures.join('; '));
    }
    if(review.length > 0) {
        deps.log(`OPERATOR REVIEW: ${review.join('; ')}`);
        return 3;
    }
    deps.log(args.inventory ? 'INVENTORY CLEAR' : `DRY RUN PASSED${deps.vectorsOn ? '' : ' (vectors not tested)'}`);
    return 0;
}
