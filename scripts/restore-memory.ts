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
import { openDatabaseReadOnly, openExistingDatabase, selectSqliteLibrary } from '../src/storage';
import { run } from './restore-memory-core';

process.exitCode = run(process.argv.slice(2), {
    loadStorageDbPath,
    selectSqliteLibrary,
    openReadOnly: openDatabaseReadOnly,
    openExistingDatabase,
    now:          () => Date.now(),
    log:          (line) => { process.stdout.write(`${line}\n`); },
});
