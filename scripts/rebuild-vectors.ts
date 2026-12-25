/**
 * Operator script: rebuild the vector index of a database from scratch. Drops `memory_vec` and
 * `memory_embeddings` and creates both again, empty; Izzy's embedding worker then re-embeds every
 * memory after the next start. Memories themselves are not touched. Run it only while Izzy is
 * stopped; the script cannot check that. Never creates a database.
 *
 * Usage:
 *   bun --no-env-file scripts/rebuild-vectors.ts <database-file>
 *
 * Exit codes: 0 rebuilt; 1 refused or failed (the last line says what state the tables are in);
 * 2 bad arguments.
 *
 * The logic lives in ./rebuild-vectors-core.ts; this file only wires the real bindings. The
 * operating guide is docs/storage-operations.md.
 */

import { IsambardError, showErrorTextsOnlyOf } from '../src/errors';
import { loadVecExtension, openExistingDatabase, selectSqliteLibrary } from '../src/storage';
import { run } from './rebuild-vectors-core';

// The log shows the text only of Isambard's own errors (#276).
showErrorTextsOnlyOf([IsambardError]);

process.exitCode = run(process.argv.slice(2), {
    selectSqliteLibrary,
    openExistingDatabase,
    loadVecExtension,
    log: (line) => { process.stdout.write(`${line}\n`); },
});
