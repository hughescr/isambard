import type { SpawnResult, SpawnRunner, BinarySpawnResult, BinarySpawnRunner } from './types';

const DEFAULT_TIMEOUT_MS = 120_000;

/** The environment a child process gets, in place of the whole process environment. */
type ChildEnvironment = Readonly<Record<string, string | undefined>>;

/** Subset of Bun subprocess with piped stdout/stderr streams. */
interface PipedProc {
    stdout: ReadableStream<Uint8Array>
    stderr: ReadableStream<Uint8Array>
    exited: Promise<number>
    kill(): void
}

async function runTextProcess(
    environment: ChildEnvironment,
    cmd:         string[],
    options?:    { timeout?: number, cwd?: string }
): Promise<SpawnResult> {
    const timeout = options?.timeout ?? DEFAULT_TIMEOUT_MS;
    let proc: PipedProc;
    try {
        proc = Bun.spawn(cmd, {
            stdout: 'pipe',
            stderr: 'pipe',
            cwd:    options?.cwd,
            env:    environment,
        });
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if(msg.includes('ENOENT') || msg.includes('not found')) {
            return { stdout: '', stderr: `Command not found: ${cmd[0] ?? ''}`, exitCode: 127 };
        }
        throw err;
    }

    const timer = setTimeout(() => proc.kill(), timeout);

    try {
        const [stdoutBuf, stderrBuf] = await Promise.all([
            new Response(proc.stdout).arrayBuffer(),
            new Response(proc.stderr).arrayBuffer(),
        ]);
        const exitCode = await proc.exited;

        return {
            stdout: Buffer.from(stdoutBuf).toString('utf8'),
            stderr: Buffer.from(stderrBuf).toString('utf8'),
            exitCode,
        };
    } finally {
        clearTimeout(timer);
    }
}

async function runBinaryProcess(
    environment: ChildEnvironment,
    cmd:         string[],
    options?:    { timeout?: number }
): Promise<BinarySpawnResult> {
    const timeout = options?.timeout ?? DEFAULT_TIMEOUT_MS;
    let proc: PipedProc;
    try {
        proc = Bun.spawn(cmd, {
            stdout: 'pipe',
            stderr: 'pipe',
            env:    environment,
        });
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if(msg.includes('ENOENT') || msg.includes('not found')) {
            return { stdout: Buffer.alloc(0), stderr: `Command not found: ${cmd[0] ?? ''}`, exitCode: 127 };
        }
        throw err;
    }

    const timer = setTimeout(() => proc.kill(), timeout);

    try {
        const [stdoutBuf, stderrBuf] = await Promise.all([
            new Response(proc.stdout).arrayBuffer(),
            new Response(proc.stderr).arrayBuffer(),
        ]);
        const exitCode = await proc.exited;

        return {
            stdout: Buffer.from(stdoutBuf),
            stderr: Buffer.from(stderrBuf).toString('utf8'),
            exitCode,
        };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * A runner whose children get exactly `environment`. It is required: the application process holds
 * secrets, so the caller passes `buildChildEnvironment()` from the config module (utils cannot
 * import it).
 */
export function createSpawnRunner(environment: ChildEnvironment): SpawnRunner {
    return (cmd, options) => runTextProcess(environment, cmd, options);
}

/** As {@link createSpawnRunner}, for commands whose standard output is binary. */
export function createBinarySpawnRunner(environment: ChildEnvironment): BinarySpawnRunner {
    return (cmd, options) => runBinaryProcess(environment, cmd, options);
}
