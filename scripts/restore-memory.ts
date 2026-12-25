/**
 * Operator script: restore ONE memory (and its tags) from a backup copy of the database into the
 * live database, in one transaction. May run while Izzy runs. Never creates a database.
 *
 * Usage:
 *   bun scripts/restore-memory.ts <backup-db-file> <memory-path>
 *
 * Exit codes: 0 restored; 1 refused or failed (nothing written); 2 bad arguments.
 *
 * The logic lives in ./restore-memory-core.ts; this file only wires the real bindings. The
 * operating guide is docs/storage-operations.md.
 */

import { loadStorageDbPath } from '../src/config/loader';
import { IsambardError, showErrorTextsOnlyOf } from '../src/errors';
import { openDatabaseReadOnly, openExistingDatabase, selectSqliteLibrary } from '../src/storage';
import { run } from './restore-memory-core';

// The log shows the text only of Isambard's own errors (#276).
showErrorTextsOnlyOf([IsambardError]);

process.exitCode = run(process.argv.slice(2), {
    loadStorageDbPath,
    selectSqliteLibrary,
    openReadOnly: openDatabaseReadOnly,
    openExistingDatabase,
    now:          () => Date.now(),
    log:          (line) => { process.stdout.write(`${line}\n`); },
});
