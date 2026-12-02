import { run } from './check';

// Stryker disable all: machine bindings only; tests must use injected databases and logs, never the real platform adapter.
export async function launchNative(args: readonly string[]): Promise<void> {
    const { openDatabaseReadOnly, selectSqliteLibrary } = await import('@/storage');
    process.exitCode = run(args, {
        selectSqliteLibrary: () => { selectSqliteLibrary(); },
        openReadOnly:        openDatabaseReadOnly,
        log:                 (line) => { process.stdout.write(`${line}\n`); },
    });
}
