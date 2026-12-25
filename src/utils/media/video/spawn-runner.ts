import type { SpawnRunner, BinarySpawnResult, BinarySpawnRunner } from './types';
import { readerText } from '@/errors';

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

async function runBinaryProcess(
    environment: ChildEnvironment,
    cmd:         string[],
    options?:    { timeout?: number, cwd?: string }
): Promise<BinarySpawnResult> {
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
        const msg = readerText(err);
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

/** Take an explicit child environment because the application's environment holds secrets. */
export function createSpawnRunner(environment: ChildEnvironment): SpawnRunner {
    return async (cmd, options) => {
        const result = await runBinaryProcess(environment, cmd, options);
        return { ...result, stdout: result.stdout.toString('utf8') };
    };
}

/** As {@link createSpawnRunner}, for commands whose standard output is binary. */
export function createBinarySpawnRunner(environment: ChildEnvironment): BinarySpawnRunner {
    return (cmd, options) => runBinaryProcess(environment, cmd, { timeout: options?.timeout });
}
