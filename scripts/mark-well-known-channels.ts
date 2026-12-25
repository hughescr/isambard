/**
 * Admin script to mark Discord channels as well-known.
 *
 * Writes to the existing SQLite database at the configured storage path (`ISAMBARD_DB_PATH`, or the
 * default under ~/Library/Application Support/Isambard); it never creates one and refuses a missing
 * file. It may run while Izzy runs. A running Izzy keeps its cached copy of the channels until its
 * channel-registry cache is next warmed (at start, or after a Discord reconnect). A channel that
 * is already stored keeps its mute setting; a role has one holder, so the previous holder loses it.
 *
 * Usage:
 *   bun run scripts/mark-well-known-channels.ts <channelId> <guildId> <type>
 *
 * Types: general, catch-up, perch-time, fallback
 *
 * Both ids are Discord snowflakes of 17 to 20 decimal digits; anything else, or an extra argument,
 * exits 2 before the database is opened. To be sure the script writes the file Izzy uses, name it
 * and skip any `.env` file: `ISAMBARD_DB_PATH="$DB" bun --no-env-file scripts/mark-well-known-channels.ts …`
 * (see docs/storage-operations.md).
 *
 * Examples:
 *   # Mark a channel as the default general channel
 *   bun run scripts/mark-well-known-channels.ts 1451694736166359197 1451694736166359196 general
 *
 *   # Mark a channel for catch-up session routing
 *   bun run scripts/mark-well-known-channels.ts 1451694736166359198 1451694736166359196 catch-up
 *
 *   # Mark a channel for perch session routing
 *   bun run scripts/mark-well-known-channels.ts 1451694736166359199 1451694736166359196 perch-time
 *
 *   # Mark a channel for fallback routing
 *   bun run scripts/mark-well-known-channels.ts 1451694736166359200 1451694736166359196 fallback
 *
 * The logic lives in ./mark-well-known-channels-core.ts; this file only wires the real bindings.
 */

import { loadStorageDbPath } from '../src/config/loader';
import { IsambardError, showErrorTextsOnlyOf } from '../src/errors';
import { openExistingDatabase, selectSqliteLibrary } from '../src/storage';
import { run } from './mark-well-known-channels-core';

// The log shows the text only of Isambard's own errors (#276).
showErrorTextsOnlyOf([IsambardError]);

process.exitCode = await run(process.argv.slice(2), {
    loadStorageDbPath,
    selectSqliteLibrary,
    openExistingDatabase,
    log: (line) => { process.stdout.write(`${line}\n`); },
});
