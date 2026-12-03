import { lstatSync, rmSync } from 'node:fs';
import { run } from './init';

// Stryker disable all: machine bindings only; tests must use injected databases and logs, never the real platform adapter.
export async function launchNative(args: readonly string[]): Promise<void> {
    const { loadStorageDbPath } = await import('@/config');
    const { openDatabase, selectSqliteLibrary } = await import('@/storage');
    process.exitCode = run(args, {
        loadStorageDbPath,
        // eslint-disable-next-line n/no-sync -- the initialization command exclusively creates the database synchronously
        exists:              file => lstatSync(file, { throwIfNoEntry: false }) !== undefined,
        selectSqliteLibrary: () => { selectSqliteLibrary(); },
        openDatabase,
        // eslint-disable-next-line n/no-sync -- cleanup finishes before the synchronous command returns its exit code
        removeFile:          (file) => { rmSync(file, { force: true }); },
        log:                 (line) => { process.stdout.write(`${line}\n`); },
    });
}
