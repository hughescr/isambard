import { chmodSync, constants, copyFileSync, mkdtempSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import env from 'env-var';
import { DryRunError, failureLabel, isInventory, launchSandboxed, OFFLINE_FAILURE } from './runtime';

// Stryker disable all: native machine bindings; both launch and orchestration are tested with fakes.

function log(line: string): void {
    process.stdout.write(`${line}\n`);
}

function setExitCode(code: number): void {
    process.exitCode = code;
}

/** An absent or dangling path is not a file; all other filesystem failures are refusals. */
function realpath(file: string): string | undefined {
    try {
        // eslint-disable-next-line node/no-sync -- a one-shot CLI validates paths synchronously
        return realpathSync.native(file);
    } catch (error) {
        if((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return undefined;
        }
        throw error;
    }
}

/** Give the checker its own process-wide SQLite library selection. It inherits network containment.
 * Do not forward checker text: diagnostics and model ids from bookkeeping can contain stored data.
 */
function checkCopy(file: string, model: string | undefined): Promise<number> {
    const entry = path.resolve(import.meta.dir, '..', 'storage-check.ts');
    return Bun.spawn({
        cmd:    [process.execPath, '--no-env-file', entry, file, ...(model === undefined ? [] : ['--model', model])],
        env:    {},
        stdin:  'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
    }).exited;
}

/** Subprocess entry. Called only after sandbox-exec has installed the no-network profile. */
export async function launchOffline(args: readonly string[]): Promise<void> {
    try {
        const { run } = await import('./run');
        const { loadStorageDbPath, vectorIndexConfigSchema } = await import('@/config');
        const { bindStorage } = await import('./native-storage');
        const vectorsOn = !isInventory(args) && env.get('VECTOR_INDEX_ENABLED').default('true').asBool();
        const config = vectorsOn
            ? vectorIndexConfigSchema.parse({
                modelSlug:  env.get('VECTOR_INDEX_MODEL_SLUG').asString(),
                modelQuant: env.get('VECTOR_INDEX_MODEL_QUANT').asString(),
            })
            : vectorIndexConfigSchema.parse({ enabled: false });
        const code = await run(args, {
            realpath,
            log,
            vectorsOn,
            home:     homedir(),
            tmp:      tmpdir(),
            livePath: loadStorageDbPath,
            stat:     (file) => {
                // eslint-disable-next-line node/no-sync -- a one-shot CLI validates paths synchronously
                const stats = statSync(file, { throwIfNoEntry: false });
                return stats && { isFile: stats.isFile(), nlink: stats.nlink, size: stats.size };
            },
            makeTemp:      mkdtempSync,
            chmod:         chmodSync,
            copyExclusive: (from, to) => {
                // eslint-disable-next-line node/no-sync -- one file copy before starting any workers
                copyFileSync(from, to, constants.COPYFILE_EXCL);
            },
            chdir: (directory) => { process.chdir(directory); },
            open:  bindStorage(config, log),
            check: checkCopy,
            now:   () => performance.now(),
            wait:  async (ms) => { await wait(ms); },
        });
        setExitCode(code === 1 ? OFFLINE_FAILURE : code);
    } catch{
        log(`${failureLabel(args)}: could not configure offline rehearsal`);
        setExitCode(OFFLINE_FAILURE);
    }
}

export async function launchNative(args: readonly string[]): Promise<void> {
    const code = await launchSandboxed(args, {
        bun:         process.execPath,
        entry:       `import { launchOffline } from ${JSON.stringify(import.meta.path)}; await launchOffline(process.argv.slice(1));`,
        log,
        readSetting: key => env.get(key).asString(),
        launch:      async (command, childEnv) => {
            const child = Bun.spawn({ cmd: [...command], env: childEnv, stdin: 'ignore', stdout: 'inherit', stderr: 'ignore' });
            const result = await child.exited;
            if(child.signalCode !== null) {
                throw new DryRunError('offline rehearsal process was interrupted');
            }
            return result;
        },
    });
    setExitCode(code);
}
