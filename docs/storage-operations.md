# Storage operations

Operator's guide to Izzy's storage. Everything Izzy stores (memories, contacts, the channel and calendar registries, the session journal, the outbox, approvals, and the vector index that serves semantic search) lives in one SQLite file. [architecture.md](architecture.md) ("Data Layer") describes how the code uses it; this page covers what you do with the file.

## How to read the procedures

- Commands run from the repository root (`~/code/hughescr/isambard`) in zsh or bash. Each procedure starts with a block that sets the shell variables it uses; set them once, in the terminal where you run the procedure.
- One step is one action. After each command the step says what success looks like (an exact output prefix or exit code) and what to do otherwise. Where the exit code matters, the command ends in `; echo "exit code: $?"`.
- No command hides a failure, and none continues after a failed move. The commands are safe under `set -euo pipefail` (except the `pgrep` checks, whose success is exit code 1), but do not type `set -e` into your interactive shell: a failing command would then close the terminal.
- You start and stop Izzy yourself, in its terminal: Ctrl-C stops it. "Start Izzy" means your usual start command, the `start` script (`bun run start`, which runs `scripts/start.sh`; that script runs `op run --env-file=isambard.op.env --env-file=isambard.local.env -- bun --no-env-file --hot src/index.ts` with the 1Password service account token from the login keychain) run the way you run it today. You deploy to `running/` yourself with `bun run deploy:running`.
- `sqlite3` means Homebrew's build, `/opt/homebrew/opt/sqlite3/bin/sqlite3`, set as `S` in each block. Always pass `-readonly` when you only look: the plain `sqlite3` shell creates an empty file (mode `0644`) when the path is wrong.
- `DB` is the database file **as Izzy's launch environment names it**: the value of `ISAMBARD_DB_PATH` if the environment Izzy starts in sets it, otherwise the default `$HOME/Library/Application Support/Isambard/isambard.sqlite`. The authority is Izzy's own log line at start, `Memory system initialized with SQLite: <path>`: that path must be exactly `$DB`. The tools below get the path as an argument or as `ISAMBARD_DB_PATH="$DB"`, and run with `bun --no-env-file`, so no `.env` file can point them at another file.

## Where the database is

| Item | Value |
|---|---|
| Setting | `storage.dbPath`, set with the environment variable `ISAMBARD_DB_PATH` |
| Default | `~/Library/Application Support/Isambard/isambard.sqlite` |
| Rule for the setting | `ISAMBARD_DB_PATH` must be absolute. A relative value stops Izzy and every tool that reads the setting with `storage.dbPath must be an absolute path`. |
| Tool arguments | A database path given to a tool as an argument may be relative; the tool makes it absolute once (against the current directory) and uses that for every check, the open and its report. It must be a plain filesystem path: a `file:` URI (any case) or `:memory:` is refused with exit 2 before anything is opened (the dry run reports this as a hard failure, exit 1). |
| Side files | `isambard.sqlite-wal` and `isambard.sqlite-shm` beside the file (and, only after a crash in rollback mode, `-journal`). See below. |
| Permissions | The directory is mode `0700`; the file and its side files are mode `0600`. Izzy and the tools that write refuse anything more open (see "When Izzy refuses to start"). |

The database runs in WAL mode (write-ahead log). The newest commits sit in the `-wal` file until SQLite folds them into the main file (a checkpoint). Consequences:

- Never move, copy or delete `isambard.sqlite` alone while any process has it open. A plain `cp` of the main file while Izzy runs can miss committed data.
- After a crash or a forced stop, the `-wal` file can hold committed data that is not yet in the main file. Keep every side file that remains with the main file; never delete one.
- When the last connection closes cleanly, SQLite folds the log into the main file and removes both side files, so a file with no side files is normal. Read-only opens (`storage-check`, `sqlite3 -readonly`, the migration's verification) can leave an empty `-wal` and a `-shm` behind; that is harmless.
- Keep the file on a local disk, never on a network or synced filesystem (WAL needs shared memory).

### Which SQLite library

Bun can use one of three SQLite libraries. `selectSqliteLibrary` (in `src/storage/sqlite/library.ts`) picks one, once, before the first database opens:

1. Homebrew's `libsqlite3` (`/opt/homebrew/opt/sqlite3/lib/libsqlite3.dylib`, or the Intel path under `/usr/local`) when that file exists. Only this build can load the sqlite-vec extension that the vector index needs.
2. Bun's default SQLite when no Homebrew library exists. Everything works except the vector index.
3. The macOS system library, only after selecting Homebrew's failed.

All three read and write the same file format. The application calls the selection only when vector indexing is enabled (`VECTOR_INDEX_ENABLED`, default `true`). Every tool (`storage-init`, `storage-check`, `restore-memory`, `mark-well-known-channels`, `rebuild-vectors`, the migration tool) calls it unconditionally, before it opens the file. This matters for read-only opens: a database that Homebrew's library closed has no side files, and Apple's default library then cannot open it read-only (`unable to open database file`), while Homebrew's can. Install Homebrew's SQLite (`brew install sqlite`) and the tools behave the same as the application.

## When Izzy refuses to start

Izzy opens the database at start with `openExistingDatabase`, after loading its configuration and the embedding model. It never creates the file. If any check below fails, Izzy logs `Fatal: application failed to start` with a `DatabaseOpenRefusedError` and exits 1.

What a refused start changes: a `missing-file` or `unsafe-permissions` refusal happens before SQLite opens anything, so nothing changes. The other checks run on an open read-write connection, which first sets WAL mode (a file that was not in WAL mode is switched) and may leave side files behind. A schema upgrade runs only after every check passed.

The message has this form: `Refusing to open the database <path> (<reason>): <detail>.` Except for `missing-file`, it ends with `Follow the restore procedure in docs/storage-operations.md.` That sentence points to this page and does not apply to every reason; the table says what to do.

| Reason | What it means | What to do |
|---|---|---|
| `missing-file` | There is no file at the path. The detail reads `the file does not exist; for the cutover it is created by tools/migrate-dynamodb-to-sqlite.ts; for a new or reset instance run: bun tools/storage-init.ts`. | First compare the path in the message with `$DB`: if they differ, the launch environment names another file; fix `ISAMBARD_DB_PATH` there, do not create a file. If the path is right and this is a new or reset instance, see "A new instance, or a reset to base state". If an existing instance lost its file, restore it (see "Restore the whole file"). |
| `unsafe-permissions` | The directory, the file or a side file allows access to other users. The detail names the object and its mode, for example `… has mode 0755, open to other users; run: chmod 700 '<directory>'`. | Run the matching command below, then start Izzy. For the directory: `chmod 700 "$(dirname "$DB")"`. For the file: `chmod 600 "$DB"`. For a side file the message names: `chmod 600 "$DB-wal"` or `chmod 600 "$DB-shm"`. Each prints nothing on success; `chmod: …: No such file or directory` means you named a file that does not exist (check the message again). |
| `wal-unavailable` | SQLite could not switch the file to WAL mode (`setting journal_mode = WAL failed: …` or `journal_mode is <mode>, expected wal`). | The file is on a filesystem that cannot do WAL (a network or synced volume) or a read-only one, or another process held a lock for more than 5 seconds. Move the file (with its side files) to a local disk, or close whatever else has it open (a database browser, a stuck script), and start again. |
| `quick-check-failed` | Either `PRAGMA quick_check` ran and reported damage (the detail is SQLite's report), or it could not run (the detail begins `PRAGMA quick_check failed:`, for example a busy or I/O error). | A check that could not run is not proof of damage: close every other process that has the file open and start again. A check that ran and reported problems means damage: follow "Restore the whole file". |
| `foreign-key-check-failed` | Some row points at a row that does not exist. The detail lists each one, for example `memory_tags row 7 references a missing memories row`. | Run `"$S" -readonly "$DB" "PRAGMA foreign_key_check;"` for the full list. Normal operation cannot produce these rows; a write made with `sqlite3` without `PRAGMA foreign_keys = ON` can. Treat it as damage and follow "Restore the whole file". |
| `schema-too-new` | The file's schema version is newer than the code knows (`schema version N is newer than version M, the newest this code knows`). | An older build is trying to open a file that a newer build upgraded. Run the newer build. Do not restore an older copy just to fit old code. |

Two related errors:

- `SchemaCopyExistsError`: before a newer build changes the schema of a file that holds anything, it writes one copy `<name>.pre-v<N>.sqlite` (mode `0600`, made with `VACUUM INTO`, N being the first pending version) and never overwrites one. All pending schema steps then run together in one transaction. If that copy already exists, the change does not start. Move the old copy aside and start again. (The shipped schema is version 1, so this appears only after a future schema change.)
- `TransactionRollbackFailedError` in the log: a write failed and rolling it back failed too, so the connection's state is unknown. Restart Izzy; the startup checks run again.

A `quick_check` or `foreign_key_check` problem that arises while Izzy is running is not noticed until the next start.

## A new instance, or a reset to base state

`tools/storage-init.ts` creates an empty database with the current schema and nothing in it. Izzy, `mark-well-known-channels`, `restore-memory` and `rebuild-vectors` all refuse to create a file. (The migration tool also creates one; see "Migration from DynamoDB".)

```sh
bun --no-env-file tools/storage-init.ts [<database-file>]
```

Always name the file: with no argument the tool reads `storage.dbPath` from its own environment, which need not be Izzy's. It refuses a file name that starts with `-`, `:memory:` and a `file:` URI. It creates the parent directory (mode `0700`) if missing and the file (mode `0600`), exclusively, so two copies running at once cannot both win.

It never overwrites or deletes anything that was there before. If the file or any of `-wal`, `-shm` or `-journal` beside it exists, it stops. If it fails after reserving the file, it removes the file it reserved and that file's side files, and only those; a removal that fails prints `Storage initialization cleanup failed for <path>: <error>` (remove that file yourself after reading the error).

| Exit | Output | Meaning |
|---|---|---|
| 0 | `Initialized SQLite storage at <file>` | Done. The file is closed. |
| 1 | `Refusing to initialize SQLite storage: <path> already exists. For a reset, move the old file and any side files away first.` | Something is already there; nothing changed. |
| 1 | `Storage initialization failed: <error>` (possibly after cleanup lines) | For example the directory is open to other users: `… has mode 0755, open to other users; run: chmod 700 '<directory>'`. Run `chmod 700 "$(dirname "$DB")"` and try again. (The trailing "Follow the restore procedure" sentence does not apply here.) |
| 2 | `UsageError: Usage: bun tools/storage-init.ts [<database-file>]` or `UsageError: The database file must be a plain filesystem path, not ':memory:' or a file: URI: <arg>` | Bad arguments; nothing was touched. |

### New instance

```sh
DB="$HOME/Library/Application Support/Isambard/isambard.sqlite"   # or Izzy's ISAMBARD_DB_PATH
```

1. Create the file: `bun --no-env-file tools/storage-init.ts "$DB"; echo "exit code: $?"`. Success: `Initialized SQLite storage at <DB>` and `exit code: 0`. Exit 1 "already exists": stop; this is not a new instance (see "Reset"). Any other output: read the table above.
2. Start Izzy. Success: the log shows `Memory system initialized with SQLite: <path>` with exactly the path of `$DB`. A `missing-file` refusal naming another path means the launch environment sets `ISAMBARD_DB_PATH` differently: stop Izzy and fix the setting.

### Reset to base state

**This throws away everything Izzy knows.** The old file is kept, set aside, so you can go back.

```sh
DB="$HOME/Library/Application Support/Isambard/isambard.sqlite"   # or Izzy's ISAMBARD_DB_PATH
```

1. Stop Izzy (Ctrl-C in its terminal). Success: the process exits without `Shutdown exceeded its deadline; forcing exit` or `Shutdown failed`. Do not restart it until step 8.
2. Confirm nothing else has the file open: `pgrep -lf 'src/index.ts'; echo "exit code: $?"`. Success: no process listed and `exit code: 1`. If a process is listed, stop it first. Close any `sqlite3` shell or database browser on the file.
3. Make a private set-aside directory: `Q=$(mktemp -d "$HOME/isambard-set-aside.XXXXXX"); echo "$Q"`. Success: a path is printed (the directory is mode `0700`). Write it down; it is where the old data lives from now on.
4. Move the main file: `mv "$DB" "$Q/"; echo "exit code: $?"`. Success: `exit code: 0`. On any error, stop and read it; nothing else has moved.
5. Move each side file that exists, one command each; stop at the first non-zero exit code:
   - `[ ! -e "$DB-wal" ] || mv "$DB-wal" "$Q/"; echo "exit code: $?"`
   - `[ ! -e "$DB-shm" ] || mv "$DB-shm" "$Q/"; echo "exit code: $?"`
   - `[ ! -e "$DB-journal" ] || mv "$DB-journal" "$Q/"; echo "exit code: $?"`
6. Check: `ls -la "$Q" "$(dirname "$DB")"`. Success: `$Q` holds `isambard.sqlite` and any side files that existed; the database directory holds no `isambard.sqlite*` file.
7. Create the empty file: `bun --no-env-file tools/storage-init.ts "$DB"; echo "exit code: $?"`. Success: `Initialized SQLite storage at …` and `exit code: 0`.
8. Start Izzy and check the `Memory system initialized with SQLite:` line names `$DB`. With vector indexing enabled, Izzy creates the vector tables at start.

**Going back from a reset** (everything written since the reset is set aside, not merged):

1. Stop Izzy and confirm with `pgrep -lf 'src/index.ts'` (no process, exit code 1).
2. `Q2=$(mktemp -d "$HOME/isambard-set-aside.XXXXXX"); echo "$Q2"` for the files written since the reset.
3. Move the new set into `$Q2`: `mv "$DB" "$Q2/"`, then for each of `-wal`, `-shm`, `-journal` the `[ ! -e … ] || mv … "$Q2/"` form of reset step 5. Stop at the first error.
4. Move the old main file back: `mv "$Q/isambard.sqlite" "$DB"`.
5. Move back the old `-wal` and `-journal` if they exist: `[ ! -e "$Q/isambard.sqlite-wal" ] || mv "$Q/isambard.sqlite-wal" "$DB-wal"` and `[ ! -e "$Q/isambard.sqlite-journal" ] || mv "$Q/isambard.sqlite-journal" "$DB-journal"`. Never move a `-shm` back (SQLite rebuilds it), and never pair a main file with side files from another set.
6. `bun --no-env-file tools/storage-check.ts "$DB"; echo "exit code: $?"`. Success: last line `CLEAN`, `exit code: 0`. Then start Izzy.

## Checking a database

`tools/storage-check.ts` reads a database and reports whether it is sound. It opens the file read-only, so it is safe while Izzy runs and changes no data (it can leave an empty `-wal` and a `-shm` beside the file).

```sh
bun --no-env-file tools/storage-check.ts "$DB" [--model "$MODEL"]
```

It prints the schema version, the result of `PRAGMA integrity_check`, the number of `foreign_key_check` violations, a row count per table, and the vector bookkeeping figures. `--model` is the active embedding model's file name. Take it from Izzy's start log line `Vector store ready` (its `activeModel` field), for example `MODEL=local_pplx-embed-v1-0.6b_q8_0-noncausal.gguf`. Without it, the check reports pending embeddings for each model it finds in the bookkeeping table.

Sample ending (a sound file with nothing left to embed):

```
Not queried (virtual tables, need the sqlite-vec extension): memory_vec
Pending embeddings for model "local_pplx-embed-v1-0.6b_q8_0-noncausal.gguf": 0
Orphan vector bookkeeping rows: 0 (orphans in memory_vec cannot be counted without sqlite-vec).
CLEAN
```

| Exit | Output | Meaning |
|---|---|---|
| 0 | last line `CLEAN` | `integrity_check` is `ok`, there are no foreign-key violations, and the schema version is the one this code expects. |
| 1 | a line `NOT CLEAN:`, then one indented line per problem (so the last line is the last problem) | A failed integrity check, a foreign-key violation (Izzy would refuse to start on one), or a different schema version. |
| 1 | `Storage check failed: <error>` | The file could not be opened or read (for example it does not exist). |
| 2 | `UsageError: Usage: bun tools/storage-check.ts <database-file> [--model <name>]` or `UsageError: The database file must be a plain filesystem path, not ':memory:' or a file: URI: <arg>` | Bad arguments; nothing was opened. |

Pending embeddings, missing vector tables (`vector tables not created yet (Izzy creates them at start when vector indexing is enabled and sqlite-vec loads)`) and orphan bookkeeping rows are information, not a failure by themselves, except that an orphan bookkeeping row is also a foreign-key violation and so fails the check. The check never loads sqlite-vec, so it cannot count rows in `memory_vec` itself.

## Backup and restore (Time Machine only)

Time Machine is the only backup. It copies from a point-in-time snapshot of the volume, so the main file and its `-wal` file reach a backup as one consistent pair. The database directory is under `~/Library`, which Time Machine includes by default; do not exclude it. The restore rehearsal in "Ready-to-delete checklist" proves once that both files really reach a backup.

| Threat | Protection |
|---|---|
| Process crash, power cut | WAL with a full disk flush per commit (`synchronous = FULL`, `fullfsync`). |
| A damaged file | `quick_check` and `foreign_key_check` at every start; Izzy refuses to start on failure. |
| A bad schema change | An automatic `VACUUM INTO` copy before the change. |
| Disk or machine loss, accidental deletion, a bug that damages rows | Time Machine. Recovery reaches back only as far as Time Machine keeps (hourly for a day, daily for a month, weekly after), and only while the backup disk is reachable. |

### Restore the whole file

**What this loses:** the restored file replaces every write made after the backup's snapshot (memories, contacts, journal, approvals, reading positions). The current file is set aside, never deleted. Restoring rewinds Izzy's own records of deliveries and approvals, but not what already happened outside: a Discord message, email or Bluesky post sent after the snapshot stays sent, and the restored file may say it is still to be sent. Step 9 deals with that before Izzy starts.

```sh
DB="$HOME/Library/Application Support/Isambard/isambard.sqlite"   # or Izzy's ISAMBARD_DB_PATH
S=/opt/homebrew/opt/sqlite3/bin/sqlite3
```

1. Stop Izzy (Ctrl-C in its terminal). Graceful or forced, do not restart it until step 13.
2. Confirm nothing has the file open: `pgrep -lf 'src/index.ts'; echo "exit code: $?"`. Success: nothing listed, `exit code: 1`. Close any `sqlite3` shell or database browser on the file.
3. Make a private set-aside directory for the current files: `Q=$(mktemp -d "$HOME/isambard-set-aside.XXXXXX"); echo "$Q"`. Write the path down.
4. Move the current main file: `mv "$DB" "$Q/"; echo "exit code: $?"`. Success: `exit code: 0`. (If the file is already gone, `mv` says `No such file or directory`; go on.)
5. Move each current side file that exists, one command each, stopping at the first non-zero exit code: `[ ! -e "$DB-wal" ] || mv "$DB-wal" "$Q/"`, then the same for `"$DB-shm"` and `"$DB-journal"`. Check with `ls -la "$Q" "$(dirname "$DB")"`: the database directory holds no `isambard.sqlite*` file.
6. Make a private directory for the restored copy: `R=$(mktemp -d "$HOME/isambard-restore.XXXXXX"); echo "$R"`.
7. In Time Machine, pick the backup, select `isambard.sqlite` and, if that backup has it, `isambard.sqlite-wal`, and choose "Restore to…" `$R`. Both files must come from the same backup. Do not restore `-shm`.
8. Check the restored copy: `bun --no-env-file tools/storage-check.ts "$R/isambard.sqlite"; echo "exit code: $?"`. Success: last line `CLEAN`, `exit code: 0`. Then confirm it holds what you expect, for example a memory you know: `"$S" -readonly "$R/isambard.sqlite" "SELECT count(*), max(updated_at) FROM memories;"`. If it is not CLEAN or not the content you want, pick another backup (a fresh `$R`).
9. Reconcile outbound work. List what the restored file would still send, beside what the current file says about the same rows:
   ```sh
   "$S" -readonly "$R/isambard.sqlite" "ATTACH 'file:$Q/isambard.sqlite?mode=ro' AS cur; SELECT r.id, r.type, r.state AS restored, c.state AS current FROM approved_actions r LEFT JOIN cur.approved_actions c USING (id) WHERE r.state IN ('approved', 'sending', 'unverified') OR (r.state = 'failed' AND r.failure_kind = 'transient') ORDER BY r.id; SELECT r.seq, r.dedupe_key, c.seq IS NOT NULL AS still_queued_now FROM outbox r LEFT JOIN cur.outbox c USING (service, priority, dedupe_key) ORDER BY r.seq;"
   ```
   If `$Q/isambard.sqlite` does not exist (the current file was already gone at step 4), run this instead of the command above:
   ```sh
   "$S" -readonly "$R/isambard.sqlite" "SELECT id, type, state FROM approved_actions WHERE state IN ('approved','sending','unverified') OR (state='failed' AND failure_kind='transient') ORDER BY id; SELECT seq, dedupe_key FROM outbox ORDER BY seq;"
   ```
   Check every listed row by hand (its destination, as the last bullet below describes), then go to step 11; the bullets below and step 10 do not apply to this case.

   Nothing listed: go to step 11. Otherwise:
   - If the set-aside file passes `bun --no-env-file tools/storage-check.ts "$Q/isambard.sqlite"` (exit 0, `CLEAN`), it is the better record of what was sent after the snapshot. Step 10 copies its newer approval rows and drops the outbox items it no longer holds (they were delivered or dropped since the snapshot).
   - A row whose `current` column is empty, or any row when the set-aside file is not readable or not CLEAN: check its destination by hand (the email's Sent folder, the Bluesky profile, the Discord channel). Do not start Izzy until you have decided each one; this guide has no tool that marks one sent.
10. Only if the set-aside file is CLEAN, copy its newer state into the restored copy (one transaction):
    ```sh
    "$S" -cmd ".timeout 5000" "$R/isambard.sqlite" "ATTACH 'file:$Q/isambard.sqlite?mode=ro' AS cur; BEGIN IMMEDIATE; INSERT OR REPLACE INTO approved_actions SELECT c.* FROM cur.approved_actions c JOIN approved_actions r USING (id) WHERE c.updated_at > r.updated_at; DELETE FROM outbox WHERE NOT EXISTS (SELECT 1 FROM cur.outbox c WHERE c.service = outbox.service AND c.priority = outbox.priority AND c.dedupe_key = outbox.dedupe_key); COMMIT;"; echo "exit code: $?"
    ```
    Success: `exit code: 0`. Run the listing of step 9 again; only rows you decided by hand, approved-action rows whose `current` equals `restored`, and outbox rows with `still_queued_now` = 1 may remain.
11. Install the restored copy: `mv "$R/isambard.sqlite" "$DB"; echo "exit code: $?"`, then, only if the backup had one, `[ ! -e "$R/isambard.sqlite-wal" ] || mv "$R/isambard.sqlite-wal" "$DB-wal"; echo "exit code: $?"`. Leave any `-shm` in `$R`. Each must print `exit code: 0`.
12. Check modes and content: `ls -ld "$(dirname "$DB")" "$DB"` must show `drwx------` and `-rw-------` (and the `-wal`, if present, `-rw-------`). Fix with `chmod 700 "$(dirname "$DB")"`, `chmod 600 "$DB"` and, only if it exists, `chmod 600 "$DB-wal"`. Then `bun --no-env-file tools/storage-check.ts "$DB"; echo "exit code: $?"` must end `CLEAN` with `exit code: 0`.
13. Start Izzy and check the `Memory system initialized with SQLite:` line names `$DB`. Reading positions are as of the snapshot, so Izzy reads some inbound messages again and may answer some a second time on Discord. At the first embedding pass the worker removes vector rows whose memory is gone and re-embeds every memory whose text or model differs, so semantic search catches up on its own.

Keep `$Q` (and `$R`) until you are sure; both hold calendar passwords, so delete them with `rm -r` when you no longer need them.

### Restore one memory

Use this to bring back a single memory that was deleted or overwritten. It works while Izzy runs (it writes through a second connection, in one short transaction).

```sh
DB="$HOME/Library/Application Support/Isambard/isambard.sqlite"   # or Izzy's ISAMBARD_DB_PATH
S=/opt/homebrew/opt/sqlite3/bin/sqlite3
MEM=/identity/example            # the memory's path; one without a single quote
```

1. Make a private directory for the backup copy: `C=$(mktemp -d "$HOME/isambard-restore.XXXXXX"); echo "$C"`. The script must read a detached copy, never the live file or a link to it (its same-file guard compares paths only).
2. In Time Machine, select `isambard.sqlite` (and `isambard.sqlite-wal` from the same backup, if present) and choose "Restore to…" `$C`.
3. Check the copy: `bun --no-env-file tools/storage-check.ts "$C/isambard.sqlite"; echo "exit code: $?"`. Success: last line `CLEAN`, `exit code: 0`.
4. Check the record in the copy: `"$S" -readonly "$C/isambard.sqlite" "SELECT path, updated_at, expires_at, unixepoch() AS now FROM memories WHERE path = '$MEM';"`. Success: one row, with `expires_at` empty or greater than `now`. No row: pick another backup. An expired row would be restored and deleted again by the next hourly pass: create the memory afresh instead.
5. Check whether the live database has the path: `"$S" -readonly "$DB" "SELECT path, updated_at FROM memories WHERE path = '$MEM';"`. No row: go to step 8.
6. The live database has a version, and the script never overwrites. Save the whole current database first, as a consistent copy: `"$S" -readonly "$DB" ".backup '$C/current-before-restore.sqlite'"; echo "exit code: $?"`. Success: `exit code: 0`. (That copy is in your private `$C`; the script can restore the current version from it later if needed.)
7. Delete the live version, either by asking Izzy to delete it with the memory tool, or with:
   `"$S" -cmd ".timeout 5000" "$DB" "PRAGMA foreign_keys = ON; DELETE FROM memories WHERE path = '$MEM'; SELECT changes();"`. Success: prints `1`. `PRAGMA foreign_keys = ON` is required: without it the memory's tags stay behind as foreign-key violations, and Izzy refuses to start on the next start. The vector row of the deleted memory stays as an orphan that search never returns; the next start removes it.
8. Restore: `ISAMBARD_DB_PATH="$DB" bun --no-env-file scripts/restore-memory.ts "$C/isambard.sqlite" "$MEM"; echo "exit code: $?"`. Success: a line beginning `Restored <path> from <copy> into <DB>:` and `exit code: 0`. Other outcomes: the table below.
9. A restored `/identity/` memory reaches a running Izzy only after a restart: the identity text is loaded at session start and a running session is not rewritten.
10. Delete `$C` with `rm -r "$C"` when you no longer need the backup copy (it holds calendar passwords).

The script copies the memory (content, content type, metadata, access counters, timestamps, expiry) and its tags into the live database in one transaction, under a new row id. It never overwrites: if the path already exists in the live database (even as an expired row that the hourly pass has not yet deleted), nothing changes and the script says so. It validates and formats everything it prints before it writes, so once the transaction commits nothing can fail but closing the databases. It does not write a vector: when vector indexing is on and the model loaded, the embedding worker embeds the restored (non-expired) memory at its next wake (the next memory write, or the hourly expiry pass).

| Exit | Output | Meaning |
|---|---|---|
| 0 | `Restored <path> from <backup> into <live>: N tags, created <time>, updated <time>, expires <time or never>.` (`1 tag` in the singular) | Done. Further lines: a warning if the restored memory has already expired (the hourly pass deletes it again), and `No vector was written. …`. |
| 1 | `Memory <path> is not in the backup <file>; nothing was changed.` | The path is not in that backup. |
| 1 | `Memory <path> in the backup <file> has an expiry (<n> epoch seconds) that is not a valid time; nothing was changed.` | The backup row is unusable. |
| 1 | `Memory <path> already exists in the live database <file>; nothing was changed. Delete it there first if you want the backup's version.` | Steps 6 and 7 first. |
| 1 | `The backup <file> has schema version N, but this code expects M; nothing was changed. …` | Restore the whole file, or use the code version that wrote the backup. |
| 1 | `Cannot open the backup <file>: <error>`, a `Refusing to open the database …` message, or `Unexpected error: <error>` | The backup cannot be read, the live database fails its open checks (see "When Izzy refuses to start"), or the write failed (nothing was written). |
| 2 | `Usage: bun scripts/restore-memory.ts <backup-db-file> <memory-path>`, `The backup must be a plain filesystem path, not ':memory:' or a file: URI: <arg>`, an `Invalid memory path …` line, or `The backup and the live database are the same file: …` | Bad arguments; nothing was opened. |

## Vectors

Semantic search runs on two tables inside the same file: `memory_vec` (a sqlite-vec virtual table holding one 1,024-bit embedding per memory) and `memory_embeddings` (an ordinary table that records, for each embedded memory, the hash of the text that was embedded and the model). Vectors are derived data: the memories are the record, and every vector can be recomputed.

### When the tables exist

At start, when vector indexing is enabled, Izzy loads the sqlite-vec extension and creates the two tables if they are missing. This happens even when the embedding model failed to load: only the worker and search need the model. With `VECTOR_INDEX_ENABLED=false` nothing is loaded or created, and tables that already exist stay as they are (memory deletes then leave orphan vector rows, which the first pass of the next enabled start removes).

### What the embedding worker does

A memory is **pending** when it has no row in `memory_embeddings`, or its row holds a different content hash (the memory changed), or a different model (the configured model changed). Expired memories are never pending. Search returns a memory only when it has a bookkeeping row for the active model, so a memory whose text changed stays findable on its old vector until the worker replaces it, while a memory with no bookkeeping row is not found at all.

The worker runs in passes. A pass walks the pending memories in id order, 16 at a time, encodes each batch outside any write lock, and then, in one short transaction per batch, re-reads each memory by the id and hash it captured and stores the vector and its bookkeeping row only if both still match; an edit that raced the pass is picked up by the next one. The first pass after Izzy starts also deletes vector rows whose memory no longer exists.

A pass starts at a **wake**. Wakes come from every memory write that changes content, and from the end of every expiry pass (at start, then hourly). A wake that arrives during a pass causes one more pass after it; passes never overlap.

At shutdown the worker finishes the batch in hand and closes the embedder before the database closes.

### Pending embeddings and failures

To see what is pending: `bun --no-env-file tools/storage-check.ts "$DB" --model "$MODEL"` prints `Pending embeddings for model "<name>": N`.

When some memories cannot be embedded (for example, the embedder throws on a particular text), the worker splits the failing batch in half, again and again, until it has isolated the single memories that fail. It then writes one error log line for the whole pass:

```
Some memories failed to embed; they stay pending until the next wake
```

The line carries `failed` (how many), `firstIds` (the first ten memory ids), and `error` (the first error message). Failed memories stay pending and are tried again at the next wake. Nothing else is held back: the memories that embedded fine are stored.

A persistently broken embedder has a price. Splitting costs about two encode calls for every pending memory at each wake, and wakes come with every content-changing memory write and every hour. If the log shows this line on every pass, fix the embedder (see below) rather than waiting.

### "semantic search and embedding disabled for this session"

If the extension does not load, or creating the tables fails, Izzy logs one of

```
sqlite-vec failed to load — semantic search and embedding disabled for this session
sqlite-vec setup failed — semantic search and embedding disabled for this session
```

and carries on. Every other store works normally. Until the next start, the embedding worker does not run, the `semantic_search` tool is not offered, and memory deletes and the expiry pass skip the vector statements (vector rows then become orphans, which the first pass of the next healthy start removes). One setup failure does stop the start: when creating the tables fails and rolling that back fails too (`TransactionRollbackFailedError`), the shared connection is unsafe and Izzy exits. The usual cause of a load failure is that Homebrew's SQLite is not installed, so Bun's default library cannot load extensions. Install it (`brew install sqlite`) and restart Izzy.

A separate line, `Embedder load failed — vector indexing disabled for this session`, means that the embedding model failed to load. Izzy still creates the vector tables, so deletes keep them tidy, but nothing is embedded and search is off until the next start. The line's `error` field says why.

### Re-embed everything, or rebuild the tables

The worker already repairs ordinary drift (for example after you restore an older file), so either remedy is rarely needed.

**Re-embed every memory** (the tables are sound; Izzy may run). Clearing the bookkeeping makes every memory pending. Until a memory is re-embedded, search does not return it, so search is empty at first and fills up as the worker goes.

1. Clear the bookkeeping: `"$S" -cmd ".timeout 5000" "$DB" "DELETE FROM memory_embeddings; SELECT changes();"`. Success: prints the number of rows deleted.
2. A running Izzy starts a pass at its next wake (the next memory write, or the hourly expiry pass); a restart starts one at once.
3. Watch `bun --no-env-file tools/storage-check.ts "$DB" --model "$MODEL"` until `Pending embeddings …: 0`.

Changing `VECTOR_INDEX_MODEL_SLUG` or `VECTOR_INDEX_MODEL_QUANT` re-embeds everything without clearing anything: the new model name differs from the stored one. Until each memory is re-embedded, search does not return it.

**Rebuild the vector tables** (for tables that are themselves damaged, which clearing the bookkeeping cannot repair). `scripts/rebuild-vectors.ts` drops `memory_vec` and `memory_embeddings` and creates both again, empty, the way Izzy creates them at start. Memories are not touched.

1. Stop Izzy, and confirm with `pgrep -lf 'src/index.ts'` (nothing listed, exit code 1). The script cannot check this itself, and a running Izzy would keep using the tables it dropped.
2. `bun --no-env-file scripts/rebuild-vectors.ts "$DB"; echo "exit code: $?"`.

   | Exit | Output | Meaning |
   |---|---|---|
   | 0 | `Opening the SQLite database <file>`, one line per table (`Removed memory_vec: N rows.`, `… row count unknown (<error>).` for a table too damaged to count, or `… was not present.`), `Created memory_vec and memory_embeddings, both empty.` and a line saying every live memory is now pending | Done. |
   | 1 | `Cannot load the sqlite-vec extension, so the vector tables cannot be rebuilt: <error>. Install Homebrew's SQLite (brew install sqlite) and run this again. Nothing was changed.` | Install Homebrew's SQLite and run it again. |
   | 1 | `Refusing to open the database …` | See "When Izzy refuses to start". |
   | 1 | `Unexpected error: <error>.` followed by `Nothing was changed.`, or `The vector tables were dropped and not created again; the next start with vector indexing enabled creates them.`, or (a failed rollback) a request to run `storage-check` before starting Izzy | Read the error; the sentence after it says what state the tables are in. |
   | 2 | `Usage: bun --no-env-file scripts/rebuild-vectors.ts <database-file>` or the plain-path refusal | Bad arguments; nothing was opened. |
3. Start Izzy with vector indexing enabled. The worker re-embeds every memory in the background; watch the pending count fall with `bun --no-env-file tools/storage-check.ts "$DB" --model "$MODEL"`. Search returns only re-embedded memories meanwhile.

## Expiry

The expiry job deletes rows whose `expires_at` has passed, in seven tables: `session_journal`, `outbox`, `allowlist_sagas`, `approved_actions`, `approved_action_admin_pings`, `bsky_rejections` and `memories`. It runs once when Izzy starts and then every hour (the timer does not keep an idle process alive). The first pass runs before anything can drain the outbox or send an approved action.

- Each table is its own transaction. If one table's delete fails, the log says `Expiry job could not delete expired rows; continuing with the other tables` and the pass carries on. For that table the start-up guarantee does not hold: an expired outbox item or approved action in a table whose delete failed can still be delivered or sent. Each pass logs `Expiry pass complete` with `deleted` (rows per table) and `failed` (the tables whose delete failed); at start, `failed` should be empty.
- Expired outbox rows are deleted through the outbox's own code, which logs each expired item. Izzy is not told that such a message was dropped (issue #147).
- Expired memories lose their vector row in the same transaction.
- Each pass then wakes the embedding worker.
- Reads of memories also ignore an expired row, so a memory disappears exactly on time, not at the next pass. Other tables depend on the job.

## Shutdown

Stopping Izzy (Ctrl-C or `SIGTERM`) runs the shutdown steps in order, each finishing before the next starts:

1. The producers stop: session start-up, the reconnection loops, the Bluesky DM poller, the outbox drainer, the approved-action executor and outcome reporter, the notification subscriptions, the browser, the email listener. The drainer, executor, reporter and email listener each finish the item in hand and record its outcome first.
2. The Discord bot and the sessions shut down.
3. Pending session-journal writes finish.
4. `storage` closes: the expiry job stops, the embedding worker finishes its batch and closes the embedder, and the database closes last.
5. The health registry stops.

**Graceful stop:** the steps finish and the process exits with code 0, with no `forcing exit` line. **Forced stop:** if the steps have not finished `session.shutdownDeadlineMs` (default 120 seconds) plus 10 seconds after the signal, the log says `Shutdown exceeded its deadline; forcing exit` and the process exits with code 1; a step that throws logs `Shutdown failed` and also exits 1. After a forced stop, work in flight may not have recorded its outcome (it may repeat after the next start), and the database may not have been closed: its `-wal` holds the committed data, so keep the side files with the file. The default send timeout of an approved outbound action is also 120 seconds, but that does not guarantee a graceful stop: the earlier steps use part of the budget, and cancellation is cooperative.

Known gaps (issue #219): a few producers do not yet wait for work that is already in flight, so after the database closes they may try to write. The write then fails closed and is logged, but its result is lost (for example a delivery marker), so that work may repeat after the next start. The producers are the Bluesky DM poller, the perch driver, the Discord interaction handlers, `sendDiscordMessage` and the conductor's last journal entries. Nothing is corrupted.

## Marking a well-known Discord channel

`scripts/mark-well-known-channels.ts` records which channel plays a well-known role (`general`, `catch-up`, `perch-time`, `fallback`). It writes to the database that `ISAMBARD_DB_PATH` (or the default) names, never creates a file, and is safe while Izzy runs. Name the file explicitly and skip `.env` files:

```sh
ISAMBARD_DB_PATH="$DB" bun --no-env-file scripts/mark-well-known-channels.ts <channelId> <guildId> <type>
```

Both ids must be Discord snowflakes of 17 to 20 decimal digits. A role has one holder, so marking a channel takes the role from the previous holder. A channel that is already stored keeps its mute setting. A running Izzy keeps its cached copy of the channels until the channel registry's cache is next warmed (at start, or after a Discord reconnect).

| Exit | Output | Meaning |
|---|---|---|
| 0 | `Opening the SQLite database <file>`, then `Marked channel <id> (guild <id>) as the <type> channel` | Done. Check that `<file>` is `$DB`. |
| 1 | `Refusing to open the database …` (see "When Izzy refuses to start") or `Unexpected error: …` | The database could not be opened or the write failed. Nothing changed. |
| 2 | `Usage: bun run scripts/mark-well-known-channels.ts <channelId> <guildId> <type>` followed by `Types: general, catch-up, perch-time, fallback`; `Unexpected extra arguments: …` followed by that usage; `Invalid type: <type>. Must be one of: …`; or `Invalid channel or guild ID: channel ID "<id>" must be 17 to 20 decimal digits` (and the same for the guild) | Bad arguments; nothing was opened. |

## Dry run of the new build

`tools/dry-run.ts` rehearses, offline, what the new build does with a migrated file, on a private, disposable copy that it makes itself (directory `0700`, copy `0600`, kept, its path printed). It never installs that copy. Each run keeps a full private copy of the data (including calendar passwords) in the temporary directory that its first line prints; delete that directory with `rm -r` once you no longer need it. It does not start Discord, sessions or the application lifecycle; those are covered by the integration tests and by the smoke test at cutover. It runs in a network-denied child process without `.env` loading and without credentials. It refuses an input under `~/Library/Application Support/Isambard/`, `running/` or `scratch/`, the configured live database path, a `file:` URI or `:memory:`, a file with more than one link or that is not a regular file, and a file with a non-empty `-wal` or `-journal` beside it (the empty `-wal` and `-shm` that the migration's verification leaves are fine). Export the same `VECTOR_INDEX_MODEL_SLUG` and `VECTOR_INDEX_MODEL_QUANT` that Izzy's launch environment sets, if it sets them.

Three outcomes stay distinct and none stands in for another: a **verified migration** (the migration tool's `VERIFIED`), a **successful offline rehearsal** (this tool), and a **successful live resume and delivery** (only observable at cutover, in the smoke test).

| Invocation | What it does |
|---|---|
| `ISAMBARD_DB_PATH="$DB" bun --no-env-file tools/dry-run.ts <file>` | Full rehearsal of the storage lifecycle: production read probes, the migration's in-flight-work invariants (checked before expiry), one real expiry pass, the outbound inventory, a preview of each session role (resume id present or not; journal recovery counts), context building, and, with vector indexing on, the real model and worker until nothing is pending (bounded by `--model-timeout-minutes`, default 30), one vector search and a final storage check of the closed copy. |
| `ISAMBARD_DB_PATH="$DB" bun --no-env-file tools/dry-run.ts <file> --inventory-only` | The quick pre-start inventory: the invariants, one expiry pass, the outbound inventory and the session preview. No model, no worker, no context probes. It does not test vector cleanup and says so. |

| Exit | Last line (full / inventory) | Meaning |
|---|---|---|
| 0 | `DRY RUN PASSED` / `INVENTORY CLEAR` | Pass, when the last line is exactly `DRY RUN PASSED`. `DRY RUN PASSED (vectors not tested)` (exit 0) means vector indexing was off by configuration: a pass that did not test vectors; the rehearsal before a cutover must run with vectors on and end with exactly `DRY RUN PASSED`. |
| 3 | `OPERATOR REVIEW: <items>` | Not a failure and not a prediction of sends: some outbound groups have candidates (unverified actions, transient failures by service, outcome-report or escalation candidates; the groups can overlap). Only action ids are printed; look them up in the kept private copy and decide each one before going on. Exit 3 makes a shell `&&` chain stop here. |
| 1 | `DRY RUN FAILED: <reasons>` / `INVENTORY FAILED: <reasons>` | A hard failure (it takes precedence over review). Vectors on but the model or extension failing is a failure, never "vectors not tested". |
| 2 | usage text | Bad arguments. |

Run the full dry run on every rehearsal file with vector indexing on. At cutover, run `--inventory-only` on the staged file before Izzy starts (cutover step 11).

## Migration from DynamoDB

> **This whole section, `tools/migrate-dynamodb-to-sqlite.ts`, `tools/migrate/` and `tools/dry-run*` are deleted together in the release after the DynamoDB table is deleted.** When that release lands, remove this section too, and reword the `missing-file` refusal detail in `src/storage/sqlite/open.ts`, which names the migration tool. The tool's own reference is [tools/migrate/README.md](../tools/migrate/README.md); this section is the operator's procedure around it.

The migration reads the old DynamoDB table and builds the SQLite file. It only reads DynamoDB: nothing in the table changes, so the old build stays a working fallback for as long as the table exists. The table is not frozen, though: DynamoDB's own expiry (TTL) keeps deleting aged rows during the trial period, as it always has.

Prerequisites: the repository root checkout is on `develop` at the SQLite release, after `bun install` (the migration's AWS SDK is a development dependency, so the checkout needs development dependencies). The migration runs from this checkout, never from `running/`.

Variables for every step of this section:

```sh
cd ~/code/hughescr/isambard
DB="$HOME/Library/Application Support/Isambard/isambard.sqlite"   # or the ISAMBARD_DB_PATH of Izzy's launch environment
T=isambard-craig-IsambardMemoryTable-daavwkno
REGION=us-west-2
A=/opt/homebrew/bin/aws          # not the `aws` shell alias: it goes through the 1Password plugin and breaks the profile's credential process
export AWS_PROFILE=sdk
S=/opt/homebrew/opt/sqlite3/bin/sqlite3
```

The migration tool reads AWS credentials through the SDK's normal chain, so `AWS_PROFILE=sdk` in the environment is enough; `bun --no-env-file` keeps a `.env` file from setting another profile.

### Measured facts

From the live table on 2026-12-02 (rehearsal 2): the scan of 56,126 items used 3,651 read units, about 35 seconds at 225 units per second (at the idle setting of about 4 units per second it would take about 15 minutes). The file held 11,962 memories and 34,352 tag rows, with 0 rejects; `approved_actions` had 3 rows, all `executed`; the outbox was empty; resume rows existed for `conversation` and `perch`. `aws dynamodb wait table-exists` returned while the table was still `UPDATING`, so poll `describe-table` as below. The stray session-resume row `TASK_SESSION#CURRENT` was deleted on 2026-12-02.

Full dry run on 2026-12-02 with vectors on: 11,958 live memories embedded in 581 s (about 9.7 minutes, about 1,235 memories per minute, measured while other test runs used the same machine; the rate fell from about 2,450 to about 1,230 per minute during the run); context load for a first prompt 11 ms or less; the first expiry pass deleted 8 journal entries and 4 memories.

### Read capacity

The table is provisioned at 5 read units and 2 write units (the free tier). Raise the read capacity for every run (rehearsal or cutover) and put it back afterwards; an hour at 250 read units costs about three cents. Only the base table changes; the two indexes are not scanned. DynamoDB limits how often capacity can be lowered (four times a day, then once an hour), so lower it once, after the last run, and not between retries. The table must sit at 5 read units while idle.

**Raise:**

1. `"$A" dynamodb update-table --region "$REGION" --table-name "$T" --provisioned-throughput ReadCapacityUnits=250,WriteCapacityUnits=2 --query 'TableDescription.TableStatus' --output text`. Success: prints `UPDATING`. Any error: stop; do not scan. Nothing has changed.
2. `"$A" dynamodb describe-table --region "$REGION" --table-name "$T" --query 'Table.[TableStatus,ProvisionedThroughput.ReadCapacityUnits,ProvisionedThroughput.WriteCapacityUnits]' --output text`. Repeat every few seconds until it prints `ACTIVE	250	2`. Run the tool only then, with `--read-units-per-second 225`.

**Lower** (after the last run of the day, also after an abort):

1. `"$A" dynamodb update-table --region "$REGION" --table-name "$T" --provisioned-throughput ReadCapacityUnits=5,WriteCapacityUnits=2 --query 'TableDescription.TableStatus' --output text`. Success: `UPDATING`. An error about the decrease limit: try again after an hour.
2. Repeat the `describe-table` command above until it prints `ACTIVE	5	2`.

### Rehearsal

A rehearsal runs the whole tool into a fresh private directory while Izzy runs. It is a diagnostic, not a proof: a message queued in the outbox at that moment, or an approval in flight, makes the run stop, and you simply run it again (in a fresh directory). Raise the read capacity first.

1. `R=$(mktemp -d "$HOME/isambard-rehearsal.XXXXXX"); echo "$R"`.
2. `bun --no-env-file tools/migrate-dynamodb-to-sqlite.ts --table "$T" --region "$REGION" --out "$R/isambard.sqlite" --export "$R/dynamodb-export.jsonl" --read-units-per-second 225 > "$R/report.txt" 2>&1; echo "exit code: $?"`.
3. `tail -n 1 "$R/report.txt"`. Success: `exit code: 0` and the last line begins `VERIFIED (exit code 0).` Read the whole report (`less "$R/report.txt"`), including the normalisation lists. Expect figures close to the measured facts above. Exit 1 or 3: read the report; see the exit codes in "Cutover" step 9.
4. If the report shows `unknown-session-role: FAIL`, inspect the key it names and confirm that the deployed release does not use that role before you delete that one row from DynamoDB yourself (the only write to DynamoDB this procedure ever needs). Then rehearse again.
5. Dry run of the new build on this file, with vector indexing on: `ISAMBARD_DB_PATH="$DB" bun --no-env-file tools/dry-run.ts "$R/isambard.sqlite"; echo "exit code: $?"`. Success: last line exactly `DRY RUN PASSED` (not `DRY RUN PASSED (vectors not tested)`), `exit code: 0`. See "Dry run of the new build" for the other outcomes.
6. Delete the rehearsal directory when done: `rm -r "$R"`. The export (`dynamodb-export.jsonl`) and the rejects file (`dynamodb-export.jsonl.rejects.jsonl`) hold raw rows, including calendar passwords (mode `0600`).

### Cutover

Izzy is offline for roughly the scan (about a minute), the checks and the deploy. Preconditions: a rehearsal with `VERIFIED` and a dry run whose last line is exactly `DRY RUN PASSED` (not `DRY RUN PASSED (vectors not tested)`) with exit code 0 on this release; no file at `$DB` (the migration refuses an existing output, and a first cutover has none); you know the exact command, working directory and SST stage you use to start Izzy today (write them down: you need them to go back).

What changes when: nothing irreversible happens before step 16. From the first start of the new build (step 17), Izzy writes only to SQLite; going back to DynamoDB from then on discards those writes (see "Going back").

1. Check that the target is free: `[ ! -e "$DB" ] && [ ! -e "$DB-wal" ] && [ ! -e "$DB-shm" ] && [ ! -e "$DB-journal" ] && echo target-free`. Success: prints `target-free`. Nothing printed: something exists at `$DB`; stop and find out what it is (do not delete it).
2. Check that `running/` is a clean checkout: `git -C running status --porcelain`. Success: no output. Any output: stop; the running tree has local changes.
3. Tag what `running/` runs today: `git tag pre-sqlite "$(git -C running rev-parse HEAD)"`. Success: no output. `fatal: tag 'pre-sqlite' already exists`: check `git rev-parse 'pre-sqlite^{commit}'` equals `git -C running rev-parse HEAD`; if not, stop and sort out which commit is the fallback.
4. Make the private staging directory: `STAGE=$(mktemp -d "$HOME/isambard-cutover.XXXXXX"); echo "$STAGE"`. Write the path down. It must be outside `~/Library/Application Support/Isambard/`, `running/` and `scratch/`.
5. Raise the read capacity ("Read capacity", Raise steps 1 and 2).
6. Drain, with the old build still running. Approve nothing new and start nothing that sends; let the old build finish its Discord deliveries and the approved actions in hand. Then check both read-only counts (they include rows whose TTL has passed but that DynamoDB has not yet deleted, as the migration's preflight does):
   - Outbox: `"$A" dynamodb query --region "$REGION" --table-name "$T" --consistent-read --key-condition-expression '#pk = :pk' --select COUNT --output json --query Count --expression-attribute-names '{"#pk":"PK"}' --expression-attribute-values '{":pk":{"S":"OUTBOX#discord"}}'`
   - Approved actions in flight: `"$A" dynamodb query --region "$REGION" --table-name "$T" --consistent-read --key-condition-expression '#pk = :pk' --filter-expression '#state IN (:approved, :sending)' --select COUNT --output json --query Count --expression-attribute-names '{"#pk":"PK","#state":"state"}' --expression-attribute-values '{":pk":{"S":"APPROVAL#SAGA"},":approved":{"S":"approved"},":sending":{"S":"sending"}}'`

   Proceed when both print `0`. Not `0`: wait for the old build to deliver and settle, and check again; an action stuck in `sending` needs reconciling against its destination before you go on. An error: stop, nothing has changed. These live counts are not a fence: something can be queued after you look. The migration's preflight (step 9) is the final check.
7. Stop Izzy: Ctrl-C in its terminal. Success: the process exits without `Shutdown exceeded its deadline; forcing exit` or `Shutdown failed`. A forced stop: work in flight may not have recorded its outcome; start the old build again, let it settle, and return to step 6.
8. Make sure nothing writes to the table any more: `pgrep -lf 'src/index.ts'; echo "exit code: $?"` must list nothing (`exit code: 1`); nothing restarts Izzy (do not press a key in its zellij pane, which restarts it); nobody runs `scripts/mark-well-known-channels.ts`, `sst dev` or another checkout against the table. Then run the two counts of step 6 again; both must print `0`.
9. Export, build and verify with consistent reads into the staging directory:
   ```sh
   bun --no-env-file tools/migrate-dynamodb-to-sqlite.ts --table "$T" --region "$REGION" --consistent --out "$STAGE/isambard.sqlite" --export "$STAGE/dynamodb-export.jsonl" --read-units-per-second 225 > "$STAGE/report.txt" 2>&1; echo "exit code: $?"
   ```
   Then `tail -n 1 "$STAGE/report.txt"` and read the whole report with `less "$STAGE/report.txt"`.
   - **Exit 0** and the last line begins `VERIFIED (exit code 0).`: go on.
   - **Exit 1** (last line `NOT BUILT: …`, or `BUILT BUT NOT CLOSED CLEANLY AND NOT VERIFIED (exit code 1): …`, or a `Migration failed: …` line): do not deploy and never use a file from this run (a build that committed but failed to close is exit 1 too). Keep `$STAGE` as evidence. Diagnose from the report: arguments, AWS permissions, the scan, rejects (`Rejects: N` with the rows), the preflight (`outbox-not-empty: FAIL`, `approval-in-flight: FAIL`, `unknown-session-role: FAIL`, …) or the build. For `outbox-not-empty` or `approval-in-flight`: do not deploy and do not delete rows; start the old build again so it processes them, reconcile a `sending` action against its destination, let it settle, and repeat from step 4 with a fresh staging directory.
   - **Exit 3** (last line `BUILT BUT NOT VERIFIED (exit code 3): …`): built but not verified. Do not deploy. Keep the evidence, fix the cause, and run again from step 4 with fresh paths.
   - **Anything else** (killed, a signal, no report, or `The final report could not be written to the output; …`): abort (see "Abort").
10. Check that the staged file was closed and checkpointed: `[ ! -s "$STAGE/isambard.sqlite-wal" ] && [ ! -e "$STAGE/isambard.sqlite-journal" ] && echo staged-file-closed`. Success: prints `staged-file-closed` (an empty `-wal` and a `-shm` left by the verification are fine). Nothing printed: abort.
11. Pre-start inventory on a private copy of the staged file: `ISAMBARD_DB_PATH="$DB" bun --no-env-file tools/dry-run.ts "$STAGE/isambard.sqlite" --inventory-only; echo "exit code: $?"`. Exit 0 with `INVENTORY CLEAR`: go on. Exit 3 with `OPERATOR REVIEW: …`: go on only after an explicit decision on each item. Exit 1 (`INVENTORY FAILED: …`) or 2: abort.
12. Create the database directory if it is missing: `mkdir -p "$(dirname "$DB")" && chmod 700 "$(dirname "$DB")"; echo "exit code: $?"`. Success: `exit code: 0`. Then repeat step 1's check: it must print `target-free`.
13. Install the original staged file (not the dry run's copy, not a rehearsal file): `mv "$STAGE/isambard.sqlite" "$DB"; echo "exit code: $?"`. Success: `exit code: 0`. Leave the staging `-wal` and `-shm`, if any, where they are. Then `ls -l "$DB"` must show `-rw-------`.
14. `bun --no-env-file tools/storage-check.ts "$DB"; echo "exit code: $?"`. Success: last line `CLEAN`, `exit code: 0`. Its row counts must equal the report's `SQLite build:` counts.
15. Independent counts with SQLite's own shell:
    ```sh
    "$S" -readonly "$DB" "PRAGMA integrity_check; SELECT 'memories', count(*) FROM memories; SELECT 'memory_tags', count(*) FROM memory_tags; SELECT 'contacts', count(*) FROM contacts; SELECT 'session_journal', count(*) FROM session_journal; SELECT 'session_resume', count(*) FROM session_resume; SELECT 'approved_actions', count(*) FROM approved_actions; SELECT 'outbox', count(*) FROM outbox; SELECT state, count(*) FROM approved_actions GROUP BY state;"
    ```
    Success: `ok`; each count equals the report's line for that table; `outbox|0`; no `approved` or `sending` state.

    Before the first start, record each role's stored session id prefix (local only, never publish): `"$S" -readonly "$DB" "SELECT role, substr(session_id, 1, 8) FROM session_resume;"`. Write it down for the smoke test.

    What `VERIFIED` covers: a complete scan and decoding, the preflight, the committed build, an independent SQL comparison of every store against the export, and a read-back through the application's own backends of every live memory, contact and contact identifier and operational-state key. What it cannot cover: a consistent Scan is not a snapshot, so a write made to DynamoDB during or after the scan is not in the file (step 8 is what rules that out); and rows whose TTL had passed at the end of the scan are skipped on purpose.
16. **Deploy gate.** Deploy only if: before the scan, every old process (including any stacked instance) had exited, all other DynamoDB writers were stopped and nothing could restart Izzy; the `--consistent` run of step 9 exited 0 and its complete report ends in a line beginning `VERIFIED (exit code 0).`; step 11 cleared (or every review item was decided); `storage-check` exited 0 and ended `CLEAN`; and the independent counts agree with the report, with the outbox at zero. If any check is unavailable, fails, or disagrees, do not deploy: abort.
17. Deploy: `bun run deploy:running` (it fast-forwards `running/` to your local `develop`, runs `bun install` and clears node-llama-cpp's source build; it is not a rollback command). Success: git reports the fast-forward and the command exits 0; `git -C running log -1 --oneline` shows the SQLite release. If it fails, do not start Izzy: follow 'Going back to DynamoDB' from its step 6 through step 8 (step 7 is the switch to `pre-sqlite`), and stop before its step 9, which starts Izzy. A retry needs `$DB` free, so set it aside first ('Abort, before step 17', step 1).
18. Start Izzy the way you recorded. **From now on Izzy writes only to SQLite.** Success: the log shows `Memory system initialized with SQLite: <path>` with exactly the path of `$DB`, then `Expiry pass complete` with an empty `failed` list. A `Refusing to open the database … (missing-file)` naming another path: the launch environment sets `ISAMBARD_DB_PATH` differently; stop Izzy and fix it (do not run `storage-init`). Any other refusal: see "When Izzy refuses to start".
19. Check that exactly one instance runs: `pgrep -lf 'src/index.ts'` lists one process, and its log shows `Isambard starting...` once.
20. Five-minute smoke test, in Discord and the log:
    - One bot process answers, once.
    - Read a known memory. Write a disposable memory and read it back.
    - Semantic search: keep a uniquely worded memory and run `semantic_search` for it until it is returned (the worker embeds in the background after start; do not wait for all memories, and do not run a second embedding pass).
    - For each enabled role with a stored session id: the role opened and attached, and the log has no warning `Resuming the stored session failed; opening a fresh session`. `Sessions opened and attached to Discord` alone does not prove a resume: run the same query again on `"$DB"` and compare with what cutover step 15 recorded, or read the journaled boot `session_opened` outcome. Never publish session ids.
    - `Channel cache warmed` logs the number of channels it attempted, not how many it found: check the log for `Skipping channel: not found on Discord (possibly deleted)`, `Skipping channel: Discord API error` and `Well-known channel not found …` warnings, and exercise one well-known-channel operation.
    - No live email or Bluesky send just for the smoke test.
21. Lower the read capacity ("Read capacity", Lower steps 1 and 2).
22. Keep `$STAGE` (the export, the rejects file and the report) private; it holds raw rows, including calendar passwords. Delete it with `rm -r "$STAGE"` when you no longer want a pre-cutover reference.

### Abort, before step 17

DynamoDB has not changed (the tool only reads), and `running/` still holds the old build.

1. If step 13 installed a file at `$DB`, set it aside (never delete it): `Q=$(mktemp -d "$HOME/isambard-set-aside.XXXXXX")`, then `mv "$DB" "$Q/"` and, one command each, `[ ! -e "$DB-wal" ] || mv "$DB-wal" "$Q/"` and the same for `"$DB-shm"` and `"$DB-journal"`, stopping at the first error. Step 1's check must then print `target-free`.
2. Leave `$STAGE` as it is. The tool refuses to write over an existing file; a refusal is not a reason to delete that file. A retry uses a fresh staging directory.
3. Lower the read capacity.
4. Start Izzy on the old build, the way you recorded.

### The trial period: checking and going back

Between cutover and table deletion, the old build still starts with the old command, the table still holds the pre-cutover data (minus what its TTL deletes), and the SST stage and its table still exist (the new build has no run-time DynamoDB, takes its secrets from the 1Password item `Isambard`, and takes its plain settings from `isambard.local.env` in the checkout it starts from). The trial ends when the checklist below is ticked, not after a number of days.

**Fixing forward** is the normal answer for a small defect: fix, deploy, continue on SQLite. Going back is for a defect that damages data or cannot be fixed quickly.

**Going back to DynamoDB.** What it means, before you start:

- Everything Izzy wrote to SQLite since cutover is discarded (set aside, not merged): memories, journal, contacts, approvals.
- To the old build it looks as if Izzy had been offline since the cutover. Its saved reading positions (Discord inbox, Bluesky notifications, DMs and feeds) are from that moment, so Izzy reads those messages again and may answer some of them a second time on Discord.
- Nothing sent can be unsent, and going back does not guarantee exactly-once: an action that failed with a temporary error can be retried and sent under SQLite and still be retryable in the old table. If there was any outbound work during the SQLite period, step 5 reconciles it before the old sender starts.

```sh
cd ~/code/hughescr/isambard
DB="$HOME/Library/Application Support/Isambard/isambard.sqlite"   # or Izzy's ISAMBARD_DB_PATH
T=isambard-craig-IsambardMemoryTable-daavwkno
REGION=us-west-2
A=/opt/homebrew/bin/aws
export AWS_PROFILE=sdk
S=/opt/homebrew/opt/sqlite3/bin/sqlite3
```

1. Stop Izzy (Ctrl-C) and confirm with `pgrep -lf 'src/index.ts'` (nothing listed, exit code 1).
2. `Q=$(mktemp -d "$HOME/isambard-set-aside.XXXXXX"); echo "$Q"`.
3. Set the SQLite files aside: `mv "$DB" "$Q/"`, then one command each `[ ! -e "$DB-wal" ] || mv "$DB-wal" "$Q/"` and the same for `"$DB-shm"` and `"$DB-journal"`; stop at the first error.
4. List the SQLite period's outbound actions: `"$S" -readonly "$Q/isambard.sqlite" "SELECT id, type, state, failure_kind, updated_at FROM approved_actions ORDER BY updated_at;"`.
5. List the old table's actions: `"$A" dynamodb query --region "$REGION" --table-name "$T" --consistent-read --key-condition-expression '#pk = :pk' --expression-attribute-names '{"#pk":"PK","#id":"id","#state":"state","#fk":"failureKind"}' --expression-attribute-values '{":pk":{"S":"APPROVAL#SAGA"}}' --projection-expression '#id, #state, #fk' --query 'Items[].[id.S, state.S, failureKind.S]' --output text`. It prints one line per action (id, state, failure kind; `None` where there is no failure kind). Any id that is `executed` (or `unverified`, or `sending`) in step 4 but `approved`, or `failed` with `transient`, here would be sent again by the old build. If there is one, do not start the old build until you have decided how to prevent that resend; this guide has no tool that edits DynamoDB rows.
6. Check that `running/` is clean: `git -C running status --porcelain` prints nothing.
7. Put the old build back: `git -C running switch --detach pre-sqlite`. Success: `HEAD is now at …`. (The `running` branch is left where it is; to come forward again later, `git -C running switch running` and then `bun run deploy:running`.)
8. Install its dependencies: `(cd running && bun install && bunx node-llama-cpp source clear); echo "exit code: $?"`. Success: `exit code: 0`.
9. Start Izzy the way you recorded for the old build.

**Trying again** after a fix is a fresh cutover from DynamoDB with a fresh staging directory; `$DB` is free because step 3 set it aside. No merge of the discarded SQLite data is attempted.

### Ready-to-delete checklist

Tick every line before you delete the table:

1. Each store has been used for real on SQLite at least once: store, update, delete and search a memory by tag, time and meaning; add and look up a contact; run one allowlist request to the end; approve and send one outbound action; reject one Bluesky draft; add and remove a calendar; mute and unmute a channel; one perch session; one message through the outbox.
2. Izzy has been restarted and has resumed both sessions (no `Resuming the stored session failed` warning).
3. The hourly expiry job has run and removed something (the activity log gives it work within a day), and the outbox expiry log line has been seen or the path tested.
4. The embedding worker reports nothing pending: `bun --no-env-file tools/storage-check.ts "$DB" --model "$MODEL"` shows `Pending embeddings …: 0`.
5. `bun --no-env-file tools/storage-check.ts "$DB"` ends with `CLEAN`.
6. No storage error in Izzy's log since the last deploy.
7. The Time Machine restore rehearsal has passed, after the first Time Machine backup that follows cutover: `R=$(mktemp -d "$HOME/isambard-restore.XXXXXX")`; in Time Machine restore `isambard.sqlite` and, if present, `isambard.sqlite-wal` from that one backup to `$R` ("Restore to…", never into the live directory); `bun --no-env-file tools/storage-check.ts "$R/isambard.sqlite"` ends `CLEAN`; `"$S" -readonly "$R/isambard.sqlite" "SELECT path, updated_at FROM memories WHERE path = '$MEM';"` shows a memory you stored after cutover; then `rm -r "$R"`.
8. The table's read capacity is back at 5 (`describe-table` prints `ACTIVE	5	2`).
9. The secrets change (moving the secrets off SST) is deployed and verified: Izzy has started and run without SST.

### Deleting the table

Only after the checklist is ticked, including item 9: deleting the stage also deletes the SST secrets that the current release still reads at start, so the secrets change must be deployed and verified first. Then, from the repository root:

```sh
AWS_PROFILE=sdk bunx sst remove --stage craig
```

This deletes what the stage declares: the table, its two indexes and its point-in-time recovery. Stage `craig` has removal policy `remove`, so the deletion is real and immediate; there is no purge step. Afterwards check what SST may have left (the stage's stored secrets with `AWS_PROFILE=sdk bunx sst secret list --stage craig`, SST's own shared bootstrap resources in the account, and a system backup that AWS can keep for a while after deleting a table that had point-in-time recovery).
