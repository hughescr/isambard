# Storage operations

Operator's guide to Izzy's storage. Everything Izzy stores (memories, contacts, the channel and calendar registries, the session journal, the outbox, approvals, pending notices, the revision history of the `identity`, `state` and `users` memories, the keyword indexes that serve keyword search, and the vector index that serves semantic search) lives in one SQLite file. [architecture.md](architecture.md) ("Data Layer") describes how the code uses it; this page covers what you do with the file.

## How to read the procedures

- Commands run from the repository root (`~/code/hughescr/isambard`) in zsh or bash. Each procedure starts with a block that sets the shell variables it uses; set them once, in the terminal where you run the procedure.
- One step is one action. After each command the step says what success looks like (an exact output prefix or exit code) and what to do otherwise. Where the exit code matters, the command ends in `; echo "exit code: $?"`.
- No command hides a failure, and none continues after a failed move. The commands are safe under `set -euo pipefail` (except the `pgrep` checks, whose success is exit code 1), but do not type `set -e` into your interactive shell: a failing command would then close the terminal.
- You start and stop Izzy yourself, in its terminal: Ctrl-C stops it. "Start Izzy" means your usual start command, the `start` script (`bun run start`, which runs `scripts/start.sh`; that script runs `op run --env-file=isambard.op.env --env-file=isambard.local.env -- bun --no-env-file src/index.ts` with the 1Password service account token from the login keychain) run the way you run it today. You deploy to `running/` yourself with `bun run deploy:running`.
- `sqlite3` means Homebrew's build, `/opt/homebrew/opt/sqlite3/bin/sqlite3`, set as `S` in each block. Always pass `-readonly` when you only look: the plain `sqlite3` shell creates an empty file (mode `0644`) when the path is wrong.
- `DB` is the database file **as Izzy's launch environment names it**: the value of `ISAMBARD_DB_PATH` if the environment Izzy starts in sets it, otherwise the default `$HOME/Library/Application Support/Isambard/isambard.sqlite`. The authority is Izzy's own log line at start, `Memory system initialized with SQLite: <path>`: that path must be exactly `$DB`. The tools below get the path as an argument or as `ISAMBARD_DB_PATH="$DB"`, and run with `bun --no-env-file`, so no `.env` file can point them at another file.

## Where the database is

| Item | Value |
|---|---|
| Setting | `storage.dbPath`, set with the environment variable `ISAMBARD_DB_PATH` |
| Default | `~/Library/Application Support/Isambard/isambard.sqlite` |
| Rule for the setting | `ISAMBARD_DB_PATH` must be absolute. A relative value stops Izzy and every tool that reads the setting with `storage.dbPath must be an absolute path`. |
| Tool arguments | A database path given to a tool as an argument may be relative; the tool makes it absolute once (against the current directory) and uses that for every check, the open and its report. It must be a plain filesystem path: a `file:` URI (any case) or `:memory:` is refused with exit 2 before anything is opened. |
| Side files | Beside the file, named after it: `<file>-wal` and `<file>-shm` (and, only after a crash in rollback mode, `<file>-journal`). SQLite finds them only by that name, so rename them whenever you rename the file. See below. |
| Permissions | The directory is mode `0700`; the file and its side files are mode `0600`. Izzy and the tools that write refuse anything more open (see "When Izzy refuses to start"). |

The database runs in WAL mode (write-ahead log). The newest commits sit in the `-wal` file until SQLite folds them into the main file (a checkpoint). Consequences:

- Never move, copy or delete the main file alone while any process has it open. A plain `cp` of the main file while Izzy runs can miss committed data.
- After a crash or a forced stop, the `-wal` file can hold committed data that is not yet in the main file. Keep every side file that remains with the main file; never delete one. **A main file without its `-wal` file opens and passes every check, but lacks the newest writes.**
- When the last connection closes cleanly, SQLite folds the log into the main file and removes both side files, so a file with no side files is normal. Read-only opens (`storage-check`, `sqlite3 -readonly`) can leave an empty `-wal` and a `-shm` behind; that is harmless.
- Keep the file on a local disk, never on a network or synced filesystem (WAL needs shared memory).

### Which SQLite library

Bun can use one of three SQLite libraries. `selectSqliteLibrary` (in `src/storage/sqlite/library.ts`) picks one, once, before the first database opens:

1. Homebrew's `libsqlite3` (`/opt/homebrew/opt/sqlite3/lib/libsqlite3.dylib`, or the Intel path under `/usr/local`) when that file exists. Only this build can load the sqlite-vec extension that the vector index needs.
2. Bun's default SQLite when no Homebrew library exists. Everything works except the vector index.
3. The macOS system library, only after selecting Homebrew's failed.

All three read and write the same file format. The application calls the selection only when vector indexing is enabled (`VECTOR_INDEX_ENABLED`, default `true`). Every tool (`storage-init`, `storage-check`, `restore-memory`, `mark-well-known-channels`, `rebuild-vectors`) calls it unconditionally, before it opens the file. This matters for read-only opens: a database that Homebrew's library closed has no side files, and Apple's default library then cannot open it read-only (`unable to open database file`), while Homebrew's can. Install Homebrew's SQLite (`brew install sqlite`) and the tools behave the same as the application.

## When Izzy refuses to start

Izzy opens the database at start with `openExistingDatabase`, after loading its configuration and the embedding model. It never creates the file. If any check below fails, Izzy logs `Fatal: application failed to start` with a `DatabaseOpenRefusedError` and exits 1.

What a refused start changes: a `missing-file` or `unsafe-permissions` refusal happens before SQLite opens anything, so nothing changes. The other checks run on an open read-write connection, which first sets WAL mode (a file that was not in WAL mode is switched) and may leave side files behind. A schema upgrade runs only after every check passed.

The message has this form: `Refusing to open the database <path> (<reason>): <detail>.` Except for `missing-file`, whose detail already says how to initialize a new or reset instance, it ends with guidance specific to the refusal reason. The table says when to retry, correct configuration or permissions, change builds, or restore.

| Reason | What it means | What to do |
|---|---|---|
| `missing-file` | There is no file at the path. The detail reads `the file does not exist; for a new or reset instance run: bun tools/storage-init.ts`. | First compare the path in the message with `$DB`: if they differ, the launch environment names another file; fix `ISAMBARD_DB_PATH` there, do not create a file. If the path is right and this is a new or reset instance, see "A new instance, or a reset to base state". If an existing instance lost its file, restore it (see "Restore the whole file"). |
| `unsafe-permissions` | The directory, the file or a side file allows access to other users. The detail names the object and its mode, for example `… has mode 0755, open to other users; run: chmod 700 '<directory>'`. | Run the matching command below, then start Izzy. For the directory: `chmod 700 "$(dirname "$DB")"`. For the file: `chmod 600 "$DB"`. For a side file the message names: `chmod 600 "$DB-wal"` or `chmod 600 "$DB-shm"`. Each prints nothing on success; `chmod: …: No such file or directory` means you named a file that does not exist (check the message again). |
| `wal-unavailable` | SQLite could not switch the file to WAL mode (`setting journal_mode = WAL failed`, with SQLite's error code under `cause` in the log, or `journal_mode is <mode>, expected wal`). | The file is on a filesystem that cannot do WAL (a network or synced volume) or a read-only one, or another process held a lock for more than 5 seconds. Move the file (with its side files) to a local disk, or close whatever else has it open (a database browser, a stuck script), and start again. |
| `quick-check-failed` | Either `PRAGMA quick_check` ran and reported damage (the detail is `PRAGMA quick_check reported damage`; the tools and scripts also print SQLite's report, which the log leaves out), or it could not run (the detail is `PRAGMA quick_check failed`, and the log has SQLite's error code under `cause`, for example a busy or I/O error). | A check that could not run is not proof of damage: close every other process that has the file open and start again. A check that ran and reported problems means damage: run `"$S" -readonly "$DB" "PRAGMA quick_check;"` for SQLite's report, and follow "Restore the whole file". |
| `foreign-key-check-failed` | Some row points at a row that does not exist. The detail lists each one, for example `memory_tags row 7 references a missing memories row`. | Run `"$S" -readonly "$DB" "PRAGMA foreign_key_check;"` for the full list. Normal operation cannot produce these rows; a write made with `sqlite3` without `PRAGMA foreign_keys = ON` can. Treat it as damage and follow "Restore the whole file". |
| `schema-too-new` | The file's schema version is newer than the code knows (`schema version N is newer than version M, the newest this code knows`). | An older build is trying to open a file that a newer build upgraded. Run the newer build. Going back to older code means restoring the database from a Time Machine backup made before the migration (see "Restore the whole file"); that loses what was written since. |

Two related errors:

- A schema change: a newer build that finds the file at an older schema version changes it in place and makes no copy of it; the backup is Time Machine. All pending schema steps and the version change run together in one transaction, so a step that fails leaves the file at its old version and Izzy does not start. The first read-write open upgrades a version 1, 2 or 3 file to version 4. A build that knows only version 3 refuses a version 4 database as `schema-too-new`; to roll back, follow “Restore the whole file” with that build and a copy made before migration: a Time Machine snapshot, or the backup of "Before you deploy a build with a newer schema".
- `TransactionRollbackFailedError` in the log: a write failed and rolling it back failed too, so the connection's state is unknown. Restart Izzy; the startup checks run again.

A `quick_check` or `foreign_key_check` problem that arises while Izzy is running is not noticed until the next start.

## A new instance, or a reset to base state

`tools/storage-init.ts` creates an empty database with the current schema and nothing in it. Izzy, `mark-well-known-channels`, `restore-memory` and `rebuild-vectors` all refuse to create a file.

```sh
bun --no-env-file tools/storage-init.ts [<database-file>]
```

Always name the file: with no argument the tool reads `storage.dbPath` from its own environment, which need not be Izzy's. It refuses a file name that starts with `-`, `:memory:` and a `file:` URI. It creates the parent directory (mode `0700`) if missing and the file (mode `0600`), exclusively, so two copies running at once cannot both win.

It never overwrites or deletes anything that was there before. If the file or any of `-wal`, `-shm` or `-journal` beside it exists, it stops. If it fails after reserving the file, it removes the file it reserved and that file's side files, and only those; a removal that fails prints `Storage initialization cleanup failed for <path>: <error>` (remove that file yourself after reading the error).

| Exit | Output | Meaning |
|---|---|---|
| 0 | `Initialized SQLite storage at <file>` | Done. The file is closed. |
| 1 | `Refusing to initialize SQLite storage: <path> already exists. For a reset, move the old file and any side files away first.` | Something is already there; nothing changed. |
| 1 | `Storage initialization failed: <error>` (possibly after cleanup lines) | For example the directory is open to other users: `… has mode 0755, open to other users; run: chmod 700 '<directory>'`. Run `chmod 700 "$(dirname "$DB")"` and try again. |
| 2 | `UsageError: Usage: bun tools/storage-init.ts [<database-file>]` or `UsageError: The database file must be a plain filesystem path, not ':memory:' or a file: URI: <arg>` | Bad arguments; nothing was touched. |

### New instance

```sh
DB="$HOME/Library/Application Support/Isambard/isambard.sqlite"   # or Izzy's ISAMBARD_DB_PATH
```

1. Create the file: `bun --no-env-file tools/storage-init.ts "$DB"; echo "exit code: $?"`. Success: `Initialized SQLite storage at <DB>` and `exit code: 0`. Exit 1 "already exists": stop; this is not a new instance (see "Reset"). Any other output: read the table above.
2. Start Izzy. Success: the log shows `Memory system initialized with SQLite: <path>` with exactly the path of `$DB`. A `missing-file` refusal naming another path means the launch environment sets `ISAMBARD_DB_PATH` differently: stop Izzy and fix the setting.

### Set the current files aside

The reset, "Going back from a reset" and "Restore the whole file" use these steps. Set `DB` first, as those procedures say. The files get the standard name `isambard.sqlite` in the set-aside directory, whatever `$DB` is called.

1. Stop Izzy (Ctrl-C in its terminal). After a forced stop, the `-wal` file holds the newest writes; the steps below keep it. Do not start Izzy again until the procedure that sent you here says so.
2. Confirm nothing has the file open: `pgrep -lf 'src/index.ts'; echo "exit code: $?"`. Success: no process listed and `exit code: 1`. If a process is listed, stop it first. Close any `sqlite3` shell or database browser on the file.
3. List the files: `ls -la "$(dirname "$DB")"`. Note which of the main file, `-wal`, `-shm` and `-journal` exist, and their sizes. If the main file is not there, compare `$DB` with the path in Izzy's log before you go on.
4. Make a private set-aside directory: `Q=$(mktemp -d "$HOME/isambard-set-aside.XXXXXX"); echo "$Q"`. Success: a path is printed (the directory is mode `0700`). Write it down; it is where the old data lives from now on.
5. Move the main file: `mv "$DB" "$Q/isambard.sqlite"; echo "exit code: $?"`. Success: `exit code: 0`. On any error, stop and read it; nothing has moved. Go on only if step 3 showed that the file is really gone.
6. Move each side file that exists, one command each; stop at the first non-zero exit code:
   - `[ ! -e "$DB-wal" ] || mv "$DB-wal" "$Q/isambard.sqlite-wal"; echo "exit code: $?"`
   - `[ ! -e "$DB-shm" ] || mv "$DB-shm" "$Q/isambard.sqlite-shm"; echo "exit code: $?"`
   - `[ ! -e "$DB-journal" ] || mv "$DB-journal" "$Q/isambard.sqlite-journal"; echo "exit code: $?"`
7. Check: `ls -la "$Q" "$(dirname "$DB")"`. Success: `$Q` holds every file of step 3 with the same size, now named `isambard.sqlite`, `isambard.sqlite-wal` and so on; the database directory holds none of them.

### Reset to base state

**This throws away everything Izzy knows.** The old file is kept, set aside, so you can go back.

```sh
DB="$HOME/Library/Application Support/Isambard/isambard.sqlite"   # or Izzy's ISAMBARD_DB_PATH
```

1. Follow "Set the current files aside".
2. Create the empty file: `bun --no-env-file tools/storage-init.ts "$DB"; echo "exit code: $?"`. Success: `Initialized SQLite storage at …` and `exit code: 0`.
3. Start Izzy and check the `Memory system initialized with SQLite:` line names `$DB`. With vector indexing enabled, Izzy creates the vector tables at start.

**Going back from a reset** (everything written since the reset is set aside, not merged). The same steps undo "Restore the whole file".

```sh
DB="$HOME/Library/Application Support/Isambard/isambard.sqlite"   # or Izzy's ISAMBARD_DB_PATH
OLD="$HOME/isambard-set-aside.XXXXXX"                             # the directory you wrote down at the reset
```

1. List the old files: `ls -la "$OLD"`. Success: it holds `isambard.sqlite` and perhaps side files; note which. If the files have another name, first rename the main file and every side file to `isambard.sqlite`, `isambard.sqlite-wal` and so on.
2. Follow "Set the current files aside". It makes a new `$Q` for the files written since the reset.
3. Move the old main file back: `mv "$OLD/isambard.sqlite" "$DB"; echo "exit code: $?"`. Success: `exit code: 0`. Otherwise stop.
4. Move back the old `-wal` and `-journal` if they exist; each must print `exit code: 0`. Never move a `-shm` back (SQLite rebuilds it), and never pair a main file with side files from another set.
   - `[ ! -e "$OLD/isambard.sqlite-wal" ] || mv "$OLD/isambard.sqlite-wal" "$DB-wal"; echo "exit code: $?"`
   - `[ ! -e "$OLD/isambard.sqlite-journal" ] || mv "$OLD/isambard.sqlite-journal" "$DB-journal"; echo "exit code: $?"`
5. Check: `ls -la "$OLD" "$(dirname "$DB")"`. Success: `$OLD` is empty or holds only `isambard.sqlite-shm`; every other file of step 1 is beside `$DB`, named after it.
6. `bun --no-env-file tools/storage-check.ts "$DB"; echo "exit code: $?"`. Success: the row counts you expect, and last line `CLEAN` with `exit code: 0` (or, for files from an older build, the one `user_version` problem that step 5 of "Get a copy from Time Machine" accepts). Then start Izzy.

## Checking a database

`tools/storage-check.ts` reads a database and reports whether it is sound. It opens the file read-only, so it is safe while Izzy runs and changes no data (it can leave an empty `-wal` and a `-shm` beside the file).

```sh
bun --no-env-file tools/storage-check.ts "$DB" [--model "$MODEL"]
```

Schema version 3 adds `pending_notices` without changing any existing table. Its row count includes discard and approved-action notices waiting for Izzy, not new outgoing sends. Schema version 4 adds `bsky_approval_requests`, also without changing any existing table: the Bluesky replies and messages that wait for your decision. A read-only check never migrates the file.

It prints the schema version, the result of `PRAGMA integrity_check`, the number of `foreign_key_check` violations, a row count per table, the state of the two keyword indexes (over the memories and over their revisions), whether the revision history table and the two permanent revision triggers exist, and the vector bookkeeping figures. `--model` is the active embedding model's file name. Take it from Izzy's start log line `Vector store ready` (its `activeModel` field), for example `MODEL=local_pplx-embed-v1-0.6b_q8_0-noncausal.gguf`. Without it, the check reports pending embeddings for each model it finds in the bookkeeping table.

Sample ending (a sound file with nothing left to embed):

```
Not queried (virtual tables, need the sqlite-vec extension): memory_vec
Keyword index: integrity-check ok
Revision history table: present
Revision keyword index: integrity-check ok
Revision capture triggers: present
Pending embeddings for model "local_pplx-embed-v1-0.6b_q8_0-noncausal.gguf": 0
Orphan vector bookkeeping rows: 0 (orphans in memory_vec cannot be counted without sqlite-vec).
CLEAN
```

| Exit | Output | Meaning |
|---|---|---|
| 0 | last line `CLEAN` | `integrity_check` is `ok`, there are no foreign-key violations, and the schema version is the one this code expects. |
| 1 | a line `NOT CLEAN:`, then one indented line per problem (so the last line is the last problem) | A failed integrity check, a foreign-key violation (Izzy would refuse to start on one), a different schema version, an incomplete keyword index (of either kind), a keyword index that disagrees with the rows it indexes, or, on a file of schema version 2 or later, a missing revision history table or revision capture trigger. |
| 1 | `Storage check failed: <error>` | The file could not be opened or read (for example it does not exist). |
| 2 | `UsageError: Usage: bun tools/storage-check.ts <database-file> [--model <name>]` or `UsageError: The database file must be a plain filesystem path, not ':memory:' or a file: URI: <arg>` | Bad arguments; nothing was opened. |

Pending embeddings, missing vector tables (`vector tables not created yet (Izzy creates them at start when vector indexing is enabled and sqlite-vec loads)`) and orphan bookkeeping rows are information, not a failure by themselves, except that an orphan bookkeeping row is also a foreign-key violation and so fails the check. The check never loads sqlite-vec, so it cannot count rows in `memory_vec` itself.

The keyword index line is one of: `Keyword index: not built yet (created at next start)` (information: a file from before the index existed, or a fresh one, still checks clean); `Keyword index: integrity-check ok`; `Keyword index: incomplete, missing <objects>` (a problem: some of the table and three triggers exist and some do not; the next start rebuilds it); or `Keyword index: integrity-check FAILED: <error>` (a problem: the index disagrees with the memories; see "Keyword index"). FTS5's `integrity-check` writes, so the tool runs it on a private in-memory copy of the file made from one `serialize()` of the connection (a write-ahead-log file is copied as a rollback-journal image, since the copy has no log); the file itself is only read. Both indexes are checked on the same single copy. The copy takes memory about the size of the database, and up to twice that while the image is turned into the copy.

The revision keyword index has its own line with the same four forms, `Revision keyword index: not built yet (created at next start)`, `… integrity-check ok`, `… incomplete, missing <objects>` and `… integrity-check FAILED: <error>`, and the same rules: a file Izzy has not started on since version 2 checks clean without it. The line after it, `Revision capture triggers: present`, becomes `Revision capture triggers: MISSING <names>` when `memories_revision_update` or `memories_revision_delete` is absent. That is a problem, and it is not rebuilt at start: without them, changes and deletes of identity, state and users memories are silently not kept. Restore the whole file (or recreate the trigger from the version 2 schema step) rather than carry on.

The line before the revision index, `Revision history table: present`, becomes `Revision history table: MISSING` when the ordinary table `memory_revisions` does not exist. That is its own problem, and the other two checks do not catch it: the capture triggers live on `memories` and survive the table being dropped, so without this line the check would report CLEAN while the history is gone and every change or delete of an identity, state or users memory fails. Restore the whole file rather than carry on.

A file of schema version 1 (for example a Time Machine copy from before the version 2 migration) has no revision history yet. The three lines then read `Revision history table: not applicable (schema version 1)`, `Revision keyword index: not applicable (schema version 1)` and `Revision capture triggers: not applicable (schema version 1)`, and none of them is a problem. The check still gives its usual verdict on the version: `NOT CLEAN:` with `user_version: 1, but this code expects 4` and exit code 1. That is the only problem a healthy version 1 copy has, and such a copy is a valid source for the single-memory restore script ("Restore one memory"). A healthy version 2 or 3 copy has revision history and only the version mismatch (for example `user_version: 3, but this code expects 4`).

## Backup and restore (Time Machine only)

Time Machine is the only backup. It copies from a point-in-time snapshot of the volume, so the main file and its `-wal` file reach a backup as one consistent pair. The database directory is under `~/Library`, which Time Machine includes by default; do not exclude it.

| Threat | Protection |
|---|---|
| Process crash, power cut | WAL with a full disk flush per commit (`synchronous = FULL`, `fullfsync`). |
| A damaged file | `quick_check` and `foreign_key_check` at every start; Izzy refuses to start on failure. |
| A bad schema change | The migration is one transaction, so a failed step leaves the file at its old version. A migration that succeeds but is unwanted is undone by restoring from Time Machine; no copy is made beside the database. |
| Disk or machine loss, accidental deletion, a bug that damages rows | Time Machine. Recovery reaches back only as far as Time Machine keeps (hourly for a day, daily for a month, weekly after), and only while the backup disk is reachable. |

### Before you deploy a build with a newer schema

The upgrade makes no copy, and only a copy from before it lets you go back to the older build. Do not rely on the age of the last Time Machine snapshot; make a copy yourself.

```sh
DB="$HOME/Library/Application Support/Isambard/isambard.sqlite"   # or Izzy's ISAMBARD_DB_PATH
S=/opt/homebrew/opt/sqlite3/bin/sqlite3
```

1. Only when the file is at schema version 3 or older (`"$S" -readonly "$DB" "PRAGMA user_version;"`): a Bluesky approval card from before version 4 cannot be decided after the upgrade. Approve or reject each open one. Then wait until no such card is queued: `"$S" -readonly "$DB" "SELECT count(*) FROM outbox WHERE json_extract(item, '$.type') = 'bsky_approval';"`. Success: `0`. A card that you leave open does no harm: its buttons answer that the request is no longer open, and Izzy has to propose it again.
2. Stop Izzy.
3. Save a copy: `B=$(mktemp -d "$HOME/isambard-before-upgrade.XXXXXX"); echo "$B"`, then `"$S" -readonly "$DB" ".backup '$B/isambard.sqlite'"; echo "exit code: $?"`. Success: `exit code: 0`. If not, stop.
4. Check it with the build that is deployed now: `bun --no-env-file tools/storage-check.ts "$B/isambard.sqlite"; echo "exit code: $?"`. Success: last line `CLEAN` with `exit code: 0`. The newer build reports the older `user_version` as the only problem.
5. Deploy and start Izzy. The upgrade happens at this start. `"$S" -readonly "$DB" "PRAGMA user_version;"` then prints the new version.

To go back, follow "Restore the whole file" with the older build, and in its step 2 put `$B/isambard.sqlite` into `$R` instead of a file from Time Machine. Delete `$B` with `rm -r "$B"` when you no longer need it; it holds private data.

Bluesky approval cards stay in Discord when you go back from version 4 to an older build:

- A card that a version 4 build posted cannot be decided there: the older build ignores its buttons, and Discord says that the interaction failed. Izzy has to propose the reply or message again.
- A card from before version 4 works again, because the older build reads the request from the card itself. It does not know what was decided after the backup, so do not decide a second copy of a card that you already decided.

If only the way Bluesky requests are approved is unwanted, you do not need to restore the file. Build a version that reverts that behaviour but keeps version 4 in `src/storage/sqlite/schema.ts`: it opens the file, and the unused `bsky_approval_requests` table does no harm. The reverted build must keep its old button names (`bsky-send-…`, `bsky-dm-…`), so that it ignores the version 4 cards too.

### Get a copy from Time Machine

"Restore the whole file" and "Restore one memory" use these steps. Set `DB` first, as those procedures say.

1. Make a private directory for the copy: `R=$(mktemp -d "$HOME/isambard-restore.XXXXXX"); echo "$R"`.
2. In Time Machine, pick the backup and select the database file under its real name, `basename "$DB"` (or the name it had when the backup was made). If the backup has a file of that name with `-wal` at the end, select it too. Choose "Restore to…" `$R`. Both files must come from the same backup. Do not restore `-shm`. If the backup shows a `-journal` file, pick another backup.

   **Look for the `-wal` file yourself.** Without it the newest writes are missing, and no check below reports that.
3. Give both files the standard name; each command must print `exit code: 0`:
   - `N=$(basename "$DB"); echo "$N"` (if the file had another name in the backup, set `N` to that name)
   - `[ "$N" = isambard.sqlite ] || mv "$R/$N" "$R/isambard.sqlite"; echo "exit code: $?"`
   - `[ "$N" = isambard.sqlite ] || [ ! -e "$R/$N-wal" ] || mv "$R/$N-wal" "$R/isambard.sqlite-wal"; echo "exit code: $?"`
4. Check: `ls -la "$R"`. Success: it holds `isambard.sqlite`, also `isambard.sqlite-wal` if the backup had a `-wal` file, and nothing else.
5. Check the content: `bun --no-env-file tools/storage-check.ts "$R/isambard.sqlite"; echo "exit code: $?"`. Accept `CLEAN` (exit 0), or `NOT CLEAN:` (exit 1) **only** when the sole problem is `user_version: N, but this code expects 4` for N = 1, 2 or 3. For any other problem, start again with another backup and a fresh `$R`.

### Restore the whole file

**What this loses:** the restored file replaces every write made after the backup's snapshot (memories, contacts, journal, approvals, reading positions). The current file is set aside, never deleted. Restoring rewinds Izzy's own records of deliveries and approvals, but not what already happened outside: a Discord message, email or Bluesky post sent after the snapshot stays sent, and the restored file may say it is still to be sent. Step 4 deals with that before Izzy starts. A snapshot also rewinds `pending_notices`: Izzy can see a notice twice or miss one queued after the snapshot. Treat notices as sensitive message content.

```sh
DB="$HOME/Library/Application Support/Isambard/isambard.sqlite"   # or Izzy's ISAMBARD_DB_PATH
S=/opt/homebrew/opt/sqlite3/bin/sqlite3
```

1. Follow "Set the current files aside".
2. Follow "Get a copy from Time Machine". Izzy upgrades a version 1, 2 or 3 copy at the next start. If rolling back, use a backup no newer than the build you will start and run its check. An older build names its own version: with the version 3 build and a version 2 copy, `user_version: 2, but this code expects 3` as the only problem is also acceptable, because that build upgrades version 2 at startup.
3. Confirm the copy holds what you expect: `"$S" -readonly "$R/isambard.sqlite" "SELECT count(*), max(updated_at) FROM memories;"`. Note the output for step 7. If it is not what you expect, repeat step 2 with another backup.
4. Reconcile outbound work. List what the restored file would still send, beside what the current file says about the same rows:
   ```sh
   "$S" -readonly "$R/isambard.sqlite" "ATTACH 'file:$Q/isambard.sqlite?mode=ro' AS cur; SELECT r.id, r.type, r.state AS restored, c.state AS current FROM approved_actions r LEFT JOIN cur.approved_actions c USING (id) WHERE r.state IN ('approved', 'sending', 'unverified') OR (r.state = 'failed' AND r.failure_kind = 'transient') ORDER BY r.id; SELECT r.seq, r.dedupe_key, c.seq IS NOT NULL AS still_queued_now FROM outbox r LEFT JOIN cur.outbox c USING (service, priority, dedupe_key) ORDER BY r.seq;"
   ```
   If `$Q/isambard.sqlite` does not exist (the current file was already gone at step 1), run this instead of the command above:
   ```sh
   "$S" -readonly "$R/isambard.sqlite" "SELECT id, type, state FROM approved_actions WHERE state IN ('approved','sending','unverified') OR (state='failed' AND failure_kind='transient') ORDER BY id; SELECT seq, dedupe_key FROM outbox ORDER BY seq;"
   ```
   Check every listed row by hand (its destination, as the last bullet below describes), then go to step 6; the bullets below and step 5 do not apply to this case.

   Nothing listed: go to step 6. Otherwise:
   - Use the checker from the build that wrote the set-aside file. If that file passes `bun --no-env-file tools/storage-check.ts "$Q/isambard.sqlite"` (exit 0, `CLEAN`), it is the better record of what was sent after the snapshot. Step 5 copies its newer approval rows and drops the outbox items it no longer holds (they were delivered or dropped since the snapshot).
   - On rollback the older checker reports a version 4 set-aside file as `NOT CLEAN`. Check it with the version 4 build instead. Use step 5 only if that check says `CLEAN`; if you cannot verify it, skip step 5 and check every destination by hand. Never lower `user_version` to force a match.
   - A row whose `current` column is empty, or any row when the set-aside file is not readable or not CLEAN: check its destination by hand (the email's Sent folder, the Bluesky profile, the Discord channel). Do not start Izzy until you have decided each one; this guide has no tool that marks one sent.
5. Only if the set-aside file is CLEAN, copy its newer state into the restored copy (one transaction):
    ```sh
    "$S" -cmd ".timeout 5000" "$R/isambard.sqlite" "ATTACH 'file:$Q/isambard.sqlite?mode=ro' AS cur; BEGIN IMMEDIATE; INSERT OR REPLACE INTO approved_actions SELECT c.* FROM cur.approved_actions c JOIN approved_actions r USING (id) WHERE c.updated_at > r.updated_at; DELETE FROM outbox WHERE NOT EXISTS (SELECT 1 FROM cur.outbox c WHERE c.service = outbox.service AND c.priority = outbox.priority AND c.dedupe_key = outbox.dedupe_key); COMMIT;"; echo "exit code: $?"
    ```
    Success: `exit code: 0`. If the exit code is not 0, stop: none of the corrections were committed. Run the listing of step 4 again; only rows you decided by hand, approved-action rows whose `current` equals `restored`, and outbox rows with `still_queued_now` = 1 may remain.
6. Close the Bluesky requests of the restored copy, because it can hold some that you decided after the snapshot, and a copy of their card could then approve them again. First `"$S" -readonly "$R/isambard.sqlite" "PRAGMA user_version;"`. Below 4 there are none: go on, and read the end of "Before you deploy a build with a newer schema" about the cards that stay in Discord. Otherwise `"$S" "$R/isambard.sqlite" "DELETE FROM bsky_approval_requests;"; echo "exit code: $?"`. Success: `exit code: 0`. The buttons of every open Bluesky card then answer that the request is no longer open, and Izzy has to propose those again.

   Then install the restored copy. Install the `-wal` file with the main file whenever `$R` holds one now, even if the backup had none. Never install `-shm`; leave it in `$R`. Each command must print `exit code: 0`:
   - `mv "$R/isambard.sqlite" "$DB"; echo "exit code: $?"`
   - `[ ! -e "$R/isambard.sqlite-wal" ] || mv "$R/isambard.sqlite-wal" "$DB-wal"; echo "exit code: $?"`
7. Check the files: `ls -la "$R" "$(dirname "$DB")"`. Success: `$R` is empty or holds only `isambard.sqlite-shm`. In the listing of the database directory, `.` is `drwx------`, and the main file and the `-wal` (if there is one) are `-rw-------`. Fix modes with `chmod 700 "$(dirname "$DB")"`, `chmod 600 "$DB"` and, only if it exists, `chmod 600 "$DB-wal"`.

   Then check the content. `bun --no-env-file tools/storage-check.ts "$DB"; echo "exit code: $?"` must meet the same criteria as in step 2 (the upgrade has not run yet), and `"$S" -readonly "$DB" "SELECT count(*), max(updated_at) FROM memories;"` must print the same as in step 3.
8. Start Izzy and check the `Memory system initialized with SQLite:` line names `$DB`. Reading positions are as of the snapshot, so Izzy reads some inbound messages again and may answer some a second time on Discord. At the first embedding pass the worker removes vector rows whose memory is gone and re-embeds every memory whose text or model differs, so semantic search catches up on its own.

Calendars need the encryption key that was in use when the backup was made (see "The database encryption key"). Passwords that the restored file holds in plain text are encrypted at the next start.

Keep `$Q` (and `$R`) until you are sure; both hold private data, and calendar passwords in plain text if they date from before those were encrypted, so delete them with `rm -r` when you no longer need them.

### Restore one memory

Use this to bring back a single memory that was deleted or overwritten. It works while Izzy runs (it writes through a second connection, in one short transaction).

```sh
DB="$HOME/Library/Application Support/Isambard/isambard.sqlite"   # or Izzy's ISAMBARD_DB_PATH
S=/opt/homebrew/opt/sqlite3/bin/sqlite3
MEM=/identity/example            # the memory's path; one without a single quote
```

1. Follow "Get a copy from Time Machine". The script must read a detached copy, never the live file or a link to it (its same-file guard compares paths only). It reads schema versions 1, 2, 3 and 4.
2. Check the record in the copy: `"$S" -readonly "$R/isambard.sqlite" "SELECT path, updated_at, expires_at, unixepoch() AS now FROM memories WHERE path = '$MEM';"`. Success: one row, with `expires_at` empty or greater than `now`. No row: pick another backup. An expired row would be restored and deleted again by the next hourly pass: create the memory afresh instead.
3. Check whether the live database has the path: `"$S" -readonly "$DB" "SELECT path, updated_at FROM memories WHERE path = '$MEM';"`. No row: go to step 6.
4. The live database has a version, and the script never overwrites. Save the whole current database first, as a consistent copy: `"$S" -readonly "$DB" ".backup '$R/current-before-restore.sqlite'"; echo "exit code: $?"`. Success: `exit code: 0`. (That copy is in your private `$R`; the script can restore the current version from it later if needed.)
5. Delete the live version, either by asking Izzy to delete it with the memory tool, or with:
   `"$S" -cmd ".timeout 5000" "$DB" "PRAGMA foreign_keys = ON; DELETE FROM memories WHERE path = '$MEM'; SELECT changes();"`. Success: prints `1`. `PRAGMA foreign_keys = ON` is required: without it the memory's tags stay behind as foreign-key violations, and Izzy refuses to start on the next start. The vector row of the deleted memory stays as an orphan that search never returns; the next start removes it. For an `identity`, `state` or `users` memory the delete is also kept as a revision (see "Memory revisions"), whoever makes it.
6. Restore: `ISAMBARD_DB_PATH="$DB" bun --no-env-file scripts/restore-memory.ts "$R/isambard.sqlite" "$MEM"; echo "exit code: $?"`. Success: a line beginning `Restored <path> from <copy> into <DB>:` and `exit code: 0`. Other outcomes: the table below.
7. A restored `/identity/` memory reaches a running Izzy only after a restart: the identity text is loaded at session start and a running session is not rewritten.
8. Delete `$R` with `rm -r "$R"` when you no longer need the backup copy (it holds private data, and calendar passwords in plain text if it dates from before those were encrypted).

The script copies the memory (content, content type, metadata, access counters, timestamps, expiry) and its tags into the live database in one transaction, under a new row id. It never overwrites: if the path already exists in the live database (even as an expired row that the hourly pass has not yet deleted), nothing changes and the script says so. It validates and formats everything it prints before it writes, so once the transaction commits nothing can fail but closing the databases. It does not write a vector: when vector indexing is on and the model loaded, the embedding worker embeds the restored (non-expired) memory at its next wake (the next memory write, or the hourly expiry pass).

| Exit | Output | Meaning |
|---|---|---|
| 0 | `Restored <path> from <backup> into <live>: N tags, created <time>, updated <time>, expires <time or never>.` (`1 tag` in the singular) | Done. Further lines: a warning if the restored memory has already expired (the hourly pass deletes it again), and `No vector was written. …`. |
| 1 | `Memory <path> is not in the backup <file>; nothing was changed.` | The path is not in that backup. |
| 1 | `Memory <path> in the backup <file> has an expiry (<n> epoch seconds) that is not a valid time; nothing was changed.` | The backup row is unusable. |
| 1 | `Memory <path> already exists in the live database <file>; nothing was changed. Delete it there first if you want the backup's version.` | Steps 4 and 5 first. |
| 1 | `The backup <file> has schema version N, but this code reads versions 1, 2, 3 and 4; nothing was changed. …` | Restore the whole file, or use the code version that wrote the backup. The script reads only `memories` and `memory_tags` columns shared by versions 1 to 4. |
| 1 | `Cannot open the backup <file>: <error>`, a `Refusing to open the database …` message, or `Unexpected error: <error>` | The backup cannot be read, the live database fails its open checks (see "When Izzy refuses to start"), or the write failed (nothing was written). |
| 2 | `Usage: bun scripts/restore-memory.ts <backup-db-file> <memory-path>`, `The backup must be a plain filesystem path, not ':memory:' or a file: URI: <arg>`, an `Invalid memory path …` line, or `The backup and the live database are the same file: …` | Bad arguments; nothing was opened. |

## The database encryption key

The CalDAV passwords in `calendar_servers.password` are encrypted (AES-256-GCM). Everything else in the file is plain text, the CalDAV user names and server URLs included. `/calendar` refuses a URL with a user name or password in it; for one that is already stored, a warning at start, `The stored URL of these calendar servers holds a user name or password in plain text; …`, names the server. Remove that server and add it again, then change the password: the old one can remain in the file and in backups. The key is 32 random bytes in base64, in the environment variable `DATABASE_ENCRYPTION_KEY`. `op run` fills it from the field `database-encryption-key` of the 1Password item `Isambard` in the vault `Agent Services`. No tool in this guide needs the key.

### Create the key

Do this **before you deploy a build whose `isambard.op.env` names the field**: `op run` refuses to start Izzy when a reference does not resolve, so without the field nothing starts, not only calendars.

1. Put a new key on the clipboard: `openssl rand -base64 32 | tr -d '\n' | pbcopy`. It prints nothing, so the key does not stay in the terminal.
2. In the 1Password app, add the field `database-encryption-key` (type password) to the item `Isambard`, and paste the key into it. Success: 44 characters that end in `=`. Save the item, then clear the clipboard: `pbcopy < /dev/null`. A clipboard-history program can keep the key: delete it there too.
3. Deploy and start Izzy. At its first start with the key, Izzy encrypts the passwords that are in plain text and logs `Plain-text calendar passwords encrypted` with their number (no such line when there are none). It then rewrites the file (see below) and logs `Database file rewritten: no plain-text calendar password remains in it`.

Keep the key for as long as you keep the database or a backup of it: 1Password holds the only copy. A restored file needs the key that was in use when the backup was made. Do not replace the key: there is no key rotation, and a new key does not decrypt the old values.

### When calendars are off

Izzy checks the key at start, by decrypting every stored password. When the key is not usable, or a database error stops the check, calendars are off and everything else runs: Izzy has no calendar tools and no calendar context, one error line says `Calendars are off: <reason>`, and `/calendar` answers with the same reason. No new password can be stored. A key that is not usable changes nothing in the database.

| Reason | What to do |
|---|---|
| `DATABASE_ENCRYPTION_KEY is not set` | Put the key in the 1Password field and restart Izzy. |
| `DATABASE_ENCRYPTION_KEY is not 32 bytes in base64` | Correct the field: 44 characters, no space or line break around them. Restart Izzy. |
| `a stored calendar password cannot be decrypted with DATABASE_ENCRYPTION_KEY (nothing was changed)` | The field holds another key than the one that encrypted the values, or a value is damaged. Put the right key back (1Password keeps earlier values of a field) and restart Izzy. If the key is lost, follow the next section. |
| `a database error stopped the check of the stored calendar passwords` | After its time and level, the log line gives the error's name and code, for example `{"error":{"name":"SQLiteError","code":"SQLITE_BUSY"},…`. For `SQLITE_BUSY` (the database is locked), close the program that writes to the file (a `sqlite3` shell, for example) and restart Izzy. For any other error, follow "Checking a database". |

### Recover from a lost key

The passwords cannot be recovered: enter them again. Everything else in the file is unaffected.

```sh
DB="$HOME/Library/Application Support/Isambard/isambard.sqlite"   # or Izzy's ISAMBARD_DB_PATH
S=/opt/homebrew/opt/sqlite3/bin/sqlite3
```

1. Stop Izzy, and confirm with `pgrep -lf 'src/index.ts'` (nothing listed, exit code 1). Do not start Izzy again until step 6.
2. Save a copy, in case the key turns up after all: `C=$(mktemp -d "$HOME/isambard-set-aside.XXXXXX"); echo "$C"`, then `"$S" -readonly "$DB" ".backup '$C/isambard.sqlite'"; echo "exit code: $?"`. Success: `exit code: 0`.
3. List what you must enter again, one line for each server: `"$S" -readonly "$DB" "SELECT s.scope, s.description, s.server_url, s.username, group_concat(e.label || ' = ' || e.calendar_path, '; ') FROM calendar_servers s LEFT JOIN calendar_entries e ON e.scope = s.scope AND e.server_position = s.position GROUP BY s.scope, s.position;"`. The scope is a Discord user id, or `SHARED`. Keep the output, and check that it names every server you expect.
4. Create a new key and put it in the field (steps 1 and 2 of "Create the key").
5. Delete the servers, whose passwords nobody can read: `"$S" -cmd ".timeout 5000" "$DB" "PRAGMA foreign_keys = ON; BEGIN IMMEDIATE; DELETE FROM operational_state WHERE owner = 'caldav' AND name = 'password-encryption'; DELETE FROM calendar_servers; SELECT changes(); COMMIT;"`. Success: prints the number of lines of step 3. `PRAGMA foreign_keys = ON` is required: it removes their calendars too. The `operational_state` row records that the file was rewritten; without it, Izzy rewrites the file again, which removes any plain-text password that a build without encryption left. Never delete that row while servers remain: their encrypted passwords would be encrypted a second time.
6. Start Izzy. Success: the line `Database file rewritten: no plain-text calendar password remains in it`, and no `Calendars are off` line.
7. Add each server again with `/calendar add-server` (the admin can name another user), or `/calendar shared add-server` for scope `SHARED`. When all of them work, delete the copy with `rm -r "$C"`.

### What happens to the old plain text

SQLite leaves deleted text in the file and in the `-wal` file. So once passwords were encrypted at start, Izzy rewrites the whole file (`VACUUM`) and empties the `-wal` file. The start waits for this (about half a second for a 128 MB file), and it needs free disk space of up to twice the size of the file. If it fails, for example because another program has the file open, Izzy logs `Could not rewrite the database file; …`, calendars work, and the next start tries again. The same log line holds the reason in `error.message`: `StorageError: The WAL could not be emptied: another connection still uses the database` or `SQLiteError: database is locked` means that another program has the file open; close it before the next start.

This cannot remove the plain text from:

- Time Machine backups and local snapshots made before the passwords were encrypted, and copies of the file that you set aside or restored;
- disk blocks that the file no longer uses, until the disk reuses or erases them.

To make those copies worthless, change the passwords at the calendar provider (an app-specific password is easy to replace), then remove and add each server with `/calendar`.

### Going back to a build without encryption

No build without encryption knows schema version 4, so each refuses the current file with `schema-too-new` (see "When Izzy refuses to start") and changes nothing. To go back to such a build, follow "Restore the whole file" with a backup of a schema version that it knows. The rest of this section applies when that backup already holds encrypted passwords (schema version 3).

A build that knows schema version 3 but not encryption opens the restored file and runs. It reads the encrypted text as if it were the password, so every calendar read fails with an authentication error at the calendar server; repeated failures can lock an account there. Everything else works. To use calendars with that build, remove and add each server again with `/calendar`; it stores those passwords in plain text. Other `/calendar` edits copy the encrypted values unchanged. When a build with encryption starts again with the same key, it reads the encrypted values, encrypts the plain-text ones and rewrites the file. Two limits:

- A password that was added and removed again while the build without encryption ran leaves no plain-text value to encrypt, so the file is not rewritten and its text can remain. Stop Izzy and run `"$S" "$DB" "VACUUM; PRAGMA wal_checkpoint(TRUNCATE);"` (success: `0|0|0`).
- A password that begins with `enc:v` and a number and was added with that build is taken for an encrypted one, so calendars are off. Remove that server with the build that added it.

## Keyword index

Keyword search runs on an FTS5 table, `memory_fts(path, content)`, inside the same file. It stores no text of its own: it is an external-content index over the `memories` table (`content='memories'`, `content_rowid='id'`), tokenised with `unicode61 remove_diacritics 2` (case and accents are folded). Every memory is indexed, expiring ones included; search filters on `expires_at` itself. Three triggers on `memories` keep the table in step: `memory_fts_ai` (after insert), `memory_fts_ad` (after delete) and `memory_fts_au` (after a change of `path` or `content`; metadata-only edits and access counting leave the index alone). Writes, upserts, path changes, deletes and the hourly expiry pass all reach the index through those triggers, in the same transaction as the change.

The index is derived data: the memories are the record, and it can always be rebuilt from them. It is not part of the schema version.

### When the index exists

At every start, `createStorageLayer` looks in `sqlite_schema` for the table and the three triggers. When all four exist it does nothing more. When any is missing (a file from before the index existed, a fresh file, or a half-removed index), it drops whichever remain, creates all four and rebuilds the index from `memories`, in one transaction, and logs `Keyword index built`. A failure fails the start (there is no mode without keyword search): the error propagates, the transaction rolls back and the database closes. Restoring an older backup needs nothing: the restored file either has a complete index or none, and the next start settles it.

### Rebuild the index by hand

For an index that `storage-check` reports as failing its integrity check, or that you suspect. Memories are not touched.

1. Stop Izzy.
2. Drop the three triggers and the table in one transaction: `"$S" -cmd ".timeout 5000" "$DB" "BEGIN IMMEDIATE; DROP TRIGGER IF EXISTS memory_fts_ai; DROP TRIGGER IF EXISTS memory_fts_ad; DROP TRIGGER IF EXISTS memory_fts_au; DROP TABLE IF EXISTS memory_fts; COMMIT;"`. Success: prints nothing and exits 0. Otherwise nothing was dropped (the transaction did not commit); read the error.
3. Start Izzy. The log line `Keyword index built` shows the rebuild. Run `bun --no-env-file tools/storage-check.ts "$DB"` and look for `Keyword index: integrity-check ok`.

## Memory revisions

Overwriting or deleting an `identity`, `state` or `users` memory keeps what it said. The first path segment decides (the generated column `memories.namespace`); `events` memories have no history. The table is `memory_revisions` (schema version 2): each row holds the memory as it was just before the change (`path`, `content`, `content_type`, `metadata`, the sorted `tags` as a JSON array, `created_at`), the memory's last recorded update (`source_updated_at`), when the change happened (`superseded_at`, UTC with milliseconds) and its `cause`: `update` (the content or content type was replaced) or `delete` (the row was removed, by Izzy, by the hourly expiry pass or by anyone with `sqlite3`).

Two permanent triggers on `memories` write the rows, in the same transaction as the change: `memories_revision_update` (before an update that changes `content` or `content_type`) and `memories_revision_delete` (before a delete). Metadata-only changes, tag changes, access counting and rewriting identical content record nothing. An expired memory that the expiry pass has not yet removed, and is then overwritten with different content, is recorded as an `update`.

Unlike the two derived indexes, the revisions are data, not a cache: they are kept forever, nothing deletes or rewrites them, they are part of every backup, and no query over `memories` (listing, tag search, keyword search, semantic search, the context Izzy is given) reads them. They are read only through the revision listing (`listRevisions`), the whole-revision read (`viewRevision`) and the restore operation (`restoreRevision`, `MemoryToolBackend.restoreRevision`). Restoring a revision puts its content and tags back, and what that does depends on what is at the path:

- A live memory is there and its content or content type differs (`replaced`): the revision's content, content type and tags are written over it, keeping that memory's created time, access counters, metadata and expiry. The displaced text becomes a new revision, so the restore can be undone by restoring that revision (find it with `listRevisions` and the path).
- A live memory is there with the same content and content type (`unchanged-content`): only the tags are set to the revision's tags (and `updatedAt` is stamped). No revision is recorded, and there is nothing to undo but the tags.
- No live memory is there (`recreated`; absent, or expired and not yet pruned): a fresh memory is created with the revision's content, content type, tags and metadata, as `create` would. Undoing it means deleting the memory. (An expired row that the pass has not yet removed is overwritten, and its old text is recorded as an `update` like any overwrite.)

The `restoreRevision` tool tells Izzy which of the three happened. Creating a memory, recreating one from a revision, or copying one from a backup with `restore-memory.ts` rejects paths with control characters (C0, DEL, and C1) or Unicode line or paragraph separators. This check applies to `create` even when it would replace an existing memory. Legacy paths that were readable can still be read, listed, deleted, updated in place, or have a revision restored in place.

A keyword index over the revisions, `memory_revisions_fts(path, content)` with its trigger `memory_revisions_fts_ai`, serves search of the history. It is derived data like the keyword index above (an external-content FTS5 table over `memory_revisions`, same tokenizer, outside the schema version), and it follows the same rules: at every start `createStorageLayer` creates or rebuilds it when any of its two objects is missing or is not what it should be, and logs `Revision keyword index built`; a failure fails the start.

### Rebuild the revision index by hand

For a revision index that `storage-check` reports as failing its integrity check, or that you suspect. The revisions are not touched.

1. Stop Izzy.
2. Drop the trigger and the table in one transaction: `"$S" -cmd ".timeout 5000" "$DB" "BEGIN IMMEDIATE; DROP TRIGGER IF EXISTS memory_revisions_fts_ai; DROP TABLE IF EXISTS memory_revisions_fts; COMMIT;"`. Success: prints nothing and exits 0. Otherwise nothing was dropped; read the error.
3. Start Izzy. The log line `Revision keyword index built` shows the rebuild. Run `bun --no-env-file tools/storage-check.ts "$DB"` and look for `Revision keyword index: integrity-check ok`.

Never drop `memory_revisions` itself, or either `memories_revision_*` trigger: that is the history.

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

The line carries `failed` (how many), `firstIds` (the first ten memory ids), and `error` (the first error; only its name and code if it is not Isambard's own). Failed memories stay pending and are tried again at the next wake. Nothing else is held back: the memories that embedded fine are stored.

A persistently broken embedder has a price. Splitting costs about two encode calls for every pending memory at each wake, and wakes come with every content-changing memory write and every hour. If the log shows this line on every pass, fix the embedder (see below) rather than waiting.

### "semantic search and embedding disabled for this session"

If the extension does not load, or creating the tables fails, Izzy logs one of

```
sqlite-vec failed to load — semantic search and embedding disabled for this session
sqlite-vec setup failed — semantic search and embedding disabled for this session
```

and carries on. Every other store works normally. Until the next start, the embedding worker does not run, `search_content` finds memories by words only (its `hybrid` mode says so at the end of the result and its `semantic` mode returns an error), and memory deletes and the expiry pass skip the vector statements (vector rows then become orphans, which the first pass of the next healthy start removes). One setup failure does stop the start: when creating the tables fails and rolling that back fails too (`TransactionRollbackFailedError`), the shared connection is unsafe and Izzy exits. The usual cause of a load failure is that Homebrew's SQLite is not installed, so Bun's default library cannot load extensions. Install it (`brew install sqlite`) and restart Izzy.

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

`pending_notices` has no expiry. After the conversation handshake Izzy receives pending notices again with their original timestamps, including ones whose approval or outbox row is gone. A successful turn clears the corresponding row; a quiet SDK acknowledgement alone does not. A crash before that write may repeat the notice. `Dropping malformed pending notice` identifies an unreadable row by ID; the app deletes it instead of retrying it on every start.

The expiry job deletes rows whose `expires_at` has passed, in eight tables: `session_journal`, `outbox`, `allowlist_sagas`, `approved_actions`, `approved_action_admin_pings`, `bsky_rejections`, `bsky_approval_requests` and `memories`. It runs once when Izzy starts and then every hour (the timer does not keep an idle process alive). The first pass runs before anything can drain the outbox or send an approved action.

- Each table except `outbox` is its own transaction (`outbox` uses several, see below). If one table's delete fails, the log says `Expiry job could not delete expired rows; continuing with the other tables` and the pass carries on. For that table the start-up guarantee does not hold: an expired outbox item whose delete failed can still be delivered. (An approved action cannot: it is never sent later than 3 days after its approval.) Each pass logs `Expiry pass complete` with `deleted` (rows per table) and `failed` (the tables whose delete failed); at start, `failed` should be empty.
- Expired outbox rows are deleted through the outbox's own code. If the row held Izzy's own words (a reply or message, perch output or catch-up output) or an approval card, a notice to them is stored in `pending_notices` in the same transaction and the log says `Discarded outbox item` with reason `expired`, or the reason of a discard that was already pending (a pending `reply_target_deleted` is reported for every type of row). The notice for an expired message says that it may have been posted, because the database cannot prove otherwise. Each such row is its own transaction: `Failed to persist outbox discard notice` or `Failed to report expired outbox item; keeping it for the next pass` means that this row stays, can still be delivered, and does not put `outbox` in `failed`. The other rows are then deleted in one transaction and log `Expired outbox item`; if that fails, `outbox` is in `failed` and absent from `deleted`, although the reported rows are already gone. A row the outbox is delivering at that moment is left for a later pass.
- An expired approved action is kept while it is still open or its outcome is still to be reported, and its admin ping with it. This happens after a long stop: the executor then closes the action as not sent (or as outcome unknown), the outcome is reported, and a later pass deletes the row. A row that nothing can finish, because it cannot be read, is deleted at once.
- A Bluesky request expires 7 days after Izzy proposed it. Its card stays in Discord, but its buttons answer that the request is no longer open; a decision checks the time itself and does not wait for the pass. Izzy is not told, and has to propose it again.
- Expired memories lose their vector row and their keyword index entry (by trigger) in the same transaction. An expired `identity`, `state` or `users` memory is kept as a `delete` revision, which the pass never expires (see "Memory revisions").
- Each pass then wakes the embedding worker.
- Reads of memories also ignore an expired row, so a memory disappears exactly on time, not at the next pass. Other tables depend on the job.

## Shutdown

Stopping Izzy (Ctrl-C or `SIGTERM`) runs the shutdown steps in order, each finishing before the next starts:

1. The producers stop: session start-up, the reconnection loops, the Bluesky DM poller, the outbox drainer, the approved-action executor and outcome reporter, the notification subscriptions, the browser, the email listener. The drainer, executor, reporter and email listener each finish the item in hand and record its outcome first.
2. The Discord bot and the sessions shut down.
3. `storage` closes: the expiry job stops, the embedding worker finishes its batch and closes the embedder, and the database closes last.
4. The health registry stops.

**Graceful stop:** the steps finish and the process exits with code 0, with no `forcing exit` line. **Forced stop:** if the steps have not finished `session.shutdownDeadlineMs` (default 120 seconds) plus 10 seconds after the signal, the log says `Shutdown exceeded its deadline; forcing exit` and the process exits with code 1; a step that throws logs `Shutdown failed` and also exits 1. After a forced stop, work in flight may not have recorded its outcome (it may repeat after the next start), and the database may not have been closed: its `-wal` holds the committed data, so keep the side files with the file. The default send timeout of an approved outbound action is also 120 seconds, but that does not guarantee a graceful stop: the earlier steps use part of the budget, and cancellation is cooperative.

Known gaps (issue #219): a few producers do not yet wait for work that is already in flight, so after the database closes they may try to write. The write then fails closed and is logged, but its result is lost (for example a delivery marker), so that work may repeat after the next start. The producers are the Bluesky DM poller, the perch driver, the Discord interaction handlers, `sendDiscordMessage` and the conductor's last journal entries. Nothing is corrupted.

## Marking a well-known Discord channel

`scripts/mark-well-known-channels.ts` records which channel plays a well-known role (`general`, `catch-up`, `perch-time`, `fallback`). It writes to the database that `ISAMBARD_DB_PATH` (or the default) names, never creates a file, and is safe while Izzy runs. Name the file explicitly and skip `.env` files:

```sh
ISAMBARD_DB_PATH="$DB" bun --no-env-file scripts/mark-well-known-channels.ts <channelId> <guildId> <type>
```

Both ids must be Discord snowflakes of 17 to 20 decimal digits. A role has one holder, so marking a channel takes the role from the previous holder. A channel that is already stored keeps its mute setting. A running Izzy uses the new role at once, because every use reads it from the database. The exception is the task board of work that has no channel: it takes its channel at the start.

| Exit | Output | Meaning |
|---|---|---|
| 0 | `Opening the SQLite database <file>`, then `Marked channel <id> (guild <id>) as the <type> channel` | Done. Check that `<file>` is `$DB`. |
| 1 | `Refusing to open the database …` (see "When Izzy refuses to start") or `Unexpected error: …` | The database could not be opened or the write failed. Nothing changed. |
| 2 | `Usage: bun run scripts/mark-well-known-channels.ts <channelId> <guildId> <type>` followed by `Types: general, catch-up, perch-time, fallback`; `Unexpected extra arguments: …` followed by that usage; `Invalid type: <type>. Must be one of: …`; or `Invalid channel or guild ID: channel ID "<id>" must be 17 to 20 decimal digits` (and the same for the guild) | Bad arguments; nothing was opened. |
