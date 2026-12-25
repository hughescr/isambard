import { run } from './check';
import { IsambardError, showErrorTextsOnlyOf } from '@/errors';

// Stryker disable all: machine bindings only; tests must use injected databases and logs, never the real platform adapter.
export async function launchNative(args: readonly string[]): Promise<void> {
    // The log shows the text only of Isambard's own errors (#276).
    showErrorTextsOnlyOf([IsambardError]);
    const { openDatabaseReadOnly, selectSqliteLibrary } = await import('@/storage');
    process.exitCode = run(args, {
        selectSqliteLibrary: () => { selectSqliteLibrary(); },
        openReadOnly:        openDatabaseReadOnly,
        log:                 (line) => { process.stdout.write(`${line}\n`); },
    });
}
