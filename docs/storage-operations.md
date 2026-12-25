# Storage operations

Everything that Izzy stores is in one SQLite file. This guide says what to do with that file. [architecture.md](architecture.md#data-layer) describes how the code uses it.

| What happened | Go to |
|---|---|
| Izzy does not start, and the log says `Refusing to open the database` | [When Izzy refuses to start](#when-izzy-refuses-to-start) |
| Calendars are off | [The database encryption key](#the-database-encryption-key) |
| You want to deploy a build with a newer schema (such as version 4, #308) | [Before you deploy a build with a newer schema](#before-you-deploy-a-build-with-a-newer-schema) |
| You want the older build back | [Go back to an older build](#go-back-to-an-older-build) |
| The file is damaged or gone, or you want an earlier one back | [Restore the whole file](#restore-the-whole-file) |
| You want to undo a restore or a reset | [Going back from a reset](#going-back-from-a-reset) |
| A memory is gone or has the wrong text | [Restore one memory](#restore-one-memory) |
| You are not sure that the file is sound | [Checking a database](#checking-a-database) |
| You want to start with an empty Izzy | [A new instance, or a reset to base state](#a-new-instance-or-a-reset-to-base-state) |
| Search finds nothing, or only words | [Vectors](#vectors), [Keyword index](#keyword-index) |

## How to read the procedures

- **Do the steps in order, in one terminal.** Each step says what success looks like. If you see something else, stop and read it.
- **Work in the checkout that Izzy starts from**, normally `running/`. Its tools fit the database. A tool that writes, taken from a newer checkout, upgrades the file, and then the deployed Izzy refuses it.
- **Read this guide in the repository root**: the copy in `running/` changes with the build. The root must be on `develop`: there, `git branch --show-current` prints `develop`. If not, run `git switch develop`. If git refuses that, read the guide with `git show develop:docs/storage-operations.md`.
- **Start Izzy**: run `bun run start` in the same checkout. In a held zellij pane, press Space. Nothing else starts them again.

### Set the variables

Every procedure needs `DB` and `S`. Set them again in each new terminal, and also the others that the procedure has set (such as `Q`, `R`, `B`, `OLD`), to the paths that you wrote down.

1. Go to the checkout, from the repository root: `cd running`.
2. Look for another file name: `grep ISAMBARD_DB_PATH isambard.local.env; echo "${ISAMBARD_DB_PATH-not set}"`. Normally it prints only `not set`. A value in the file, or in the shell that starts Izzy, is the path of the database. If both have one, the one in the file counts. Ignore a line that begins with `#`. An empty value counts as not set.
3. Set the variables. If step 2 showed a path, put that path into `DB` instead.

   ```sh
   DB="$HOME/Library/Application Support/Isambard/isambard.sqlite"
   S=/opt/homebrew/opt/sqlite3/bin/sqlite3
   ```
4. Check: `ls -la "$DB" "$S"`. It lists the database file and `sqlite3`. The log line `Memory system initialized with SQLite: <path>` of Izzy's last start must name exactly `$DB`.

Keep `-readonly` in every command that has it. Without it, `sqlite3` creates an empty file when the path is wrong.

### Stop Izzy

Where a procedure says "stop Izzy", do all of this. While any program can still write, a count or a copy can be wrong.

1. If Izzy still runs, press Ctrl-C **once** in their terminal, and wait until the process has ended (up to 130 seconds). A second Ctrl-C can close a zellij pane whose command has ended.
2. Check: `pgrep -lf 'src/index.ts'; echo "exit code: $?"`. Success: no process and `exit code: 1`.
3. Close every other program that uses the file: `sqlite3` shells, database browsers, tools. Keep them closed.
4. Check: `lsof "$DB"*; echo "exit code: $?"`. Success: `exit code: 1` **and no other line**; no program has the file open. Otherwise close the programs that it lists, and repeat. `no matches found` means that there is no file at `$DB`.

## Where the database is

- The setting is the environment variable `ISAMBARD_DB_PATH`. It must be an absolute path. A relative one stops Izzy and the tools with `storage.dbPath must be an absolute path`.
- Unset, the file is `~/Library/Application Support/Isambard/isambard.sqlite`.
- The directory has mode `0700`, and the file and its side files have mode `0600`. Izzy refuses anything more open.
- Keep the file on a local disk, never on a network drive or in a synced folder.
- Homebrew's SQLite must be installed (`brew install sqlite`). Without it there is no semantic search, and the tools can fail to open a sound file.

**The side files belong to the main file.** `<file>-wal` holds the newest writes until SQLite moves them into the main file, and after a crash it still holds them. So:

- Never move, copy or delete the main file alone. Never delete a `-wal` or `-journal` file.
- Rename the side files whenever you rename the main file. SQLite finds them only by name.
- **A main file without its `-wal` file opens and passes every check, but the newest writes are missing.**
- A main file with no side files is normal after a clean stop. An empty `-wal` or a `-shm` that a check left behind does no harm.

## When Izzy refuses to start

The log shows `Fatal: application failed to start`, and in it `Refusing to open the database <path> (<reason>): <detail>.` The process ends with exit code 1. No memory was changed. [Set the variables](#set-the-variables), and compare `<path>` with `$DB`.

| Reason | What to do |
|---|---|
| `missing-file` | There is no file at `<path>`. If that is not the path you expect, correct `ISAMBARD_DB_PATH`; do not create a file. If an existing Izzy lost the file, follow [Restore the whole file](#restore-the-whole-file). Only for a new or reset instance, follow [A new instance](#new-instance). |
| `empty-database` | The file at `<path>` is empty, or another program made it. If that is not the path you expect, correct `ISAMBARD_DB_PATH`. If an existing Izzy lost their data, follow [Restore the whole file](#restore-the-whole-file). Only for a new instance, follow [Reset to base state](#reset-to-base-state), which sets this file aside. |
| `unsafe-permissions` | The message names what is too open, and the command that repairs it. Directory: `chmod 700 "$(dirname "$DB")"`. File: `chmod 600 "$DB"`. Side file: `chmod 600 "$DB-wal"` or `chmod 600 "$DB-shm"`. Then start Izzy. |
| `wal-unavailable` | Look at `code` under `cause` in the log. `SQLITE_CORRUPT` or `SQLITE_NOTADB`: the file is damaged. Follow [Restore the whole file](#restore-the-whole-file). Any other code, or none: another program held the file for more than 5 seconds, or the disk is read-only or not local. Close every other program that has the file open, and start again. Otherwise stop, and move the file **with its side files** to a local disk. |
| `quick-check-failed` | `PRAGMA quick_check failed` means that the check could not run: with `SQLITE_CORRUPT` under `cause`, the file is damaged; otherwise close every other program that has the file open, and start again. `PRAGMA quick_check reported damage` means damage: see the report with `"$S" -readonly "$DB" "PRAGMA quick_check;"` (it can itself end with `database disk image is malformed`). For damage, follow [Restore the whole file](#restore-the-whole-file). |
| `foreign-key-check-failed` | A row points at a row that does not exist. See the list with `"$S" -readonly "$DB" "PRAGMA foreign_key_check;"`, and follow [Restore the whole file](#restore-the-whole-file). |
| `schema-too-new` | A newer build has upgraded the file, and this build is older. Install the newer build again ([A file from a newer build](#a-file-from-a-newer-build)), or follow [Go back to an older build](#go-back-to-an-older-build). Never change `user_version` by hand. |

- `TransactionRollbackFailedError` in the log: the connection is not safe any more. Restart Izzy, which runs the checks again.
- These checks run only at a start. To look for damage while Izzy runs, use [Checking a database](#checking-a-database).
- If a schema upgrade fails, the file stays at its old version. The older build can still open it, without a restore.

## A new instance, or a reset to base state

`tools/storage-init.ts` creates an empty database. It never overwrites or deletes a file that was there before. Nothing else creates one.

| Exit | Output | What to do |
|---|---|---|
| 0 | `Initialized SQLite storage at <file>` | Done. |
| 1 | `Refusing to initialize SQLite storage: <path> already exists. …` | Nothing changed. For a new instance: stop, there is a database already. For a reset: set aside the file that it names. |
| 1 | `Storage initialization failed: <error>` | Repair what the error names (such as `run: chmod 700 '<directory>'`), and try again. |
| 1 | `Storage initialization cleanup failed for <path>: <error>` | Remove that file yourself; the tool had just created it. |
| 2 | `UsageError: …` | Nothing was touched. Name one plain file path. |

### New instance

1. [Set the variables](#set-the-variables). Here, the check in step 4 must say that the database file does not exist.
2. Create the file: `bun --no-env-file tools/storage-init.ts "$DB"; echo "exit code: $?"`. Success: `Initialized SQLite storage at` your path, and `exit code: 0`.
3. Start Izzy. The log line `Memory system initialized with SQLite: <path>` must name `$DB`.

### Set the current files aside

The reset, the way back from it and the restore use these steps. The files get the standard name `isambard.sqlite` in a private directory, whatever `$DB` is called.

1. [Set the variables](#set-the-variables). [Stop Izzy](#stop-izzy), and do not start them again until the procedure that sent you here says so.
2. List the files: `ls -la "$(dirname "$DB")"`. Note which of the main file, `-wal`, `-shm` and `-journal` exist, and their sizes. If the main file is not there, compare `$DB` with the path in Izzy's log before you go on.
3. Make the directory: `Q=$(mktemp -d "$HOME/isambard-set-aside.XXXXXX"); echo "$Q"`. **Write the path down.** Your old data will be there.
4. Move the main file: `mv "$DB" "$Q/isambard.sqlite"; echo "exit code: $?"`. Success: `exit code: 0`. Otherwise stop: nothing was moved. Go on only if step 2 showed that the file is really gone.
5. Move the side files. Each command must print `exit code: 0`; stop at the first that does not.
   - `[ ! -e "$DB-wal" ] || mv "$DB-wal" "$Q/isambard.sqlite-wal"; echo "exit code: $?"`
   - `[ ! -e "$DB-shm" ] || mv "$DB-shm" "$Q/isambard.sqlite-shm"; echo "exit code: $?"`
   - `[ ! -e "$DB-journal" ] || mv "$DB-journal" "$Q/isambard.sqlite-journal"; echo "exit code: $?"`
6. Check: `ls -la "$Q" "$(dirname "$DB")"`. Success: `$Q` holds every file of step 2 with the same size under its new name, and the database directory holds none of them.

### Reset to base state

**Izzy forgets everything.** The old files are kept, so you can go back.

1. Follow [Set the current files aside](#set-the-current-files-aside).
2. Create the empty file: `bun --no-env-file tools/storage-init.ts "$DB"; echo "exit code: $?"`. Success: `Initialized SQLite storage at` your path, and `exit code: 0`.
3. Start Izzy. The log line `Memory system initialized with SQLite: <path>` must name `$DB`.

### Going back from a reset

What Izzy wrote since then is set aside, not merged.

These steps put the old file back as it is. **To undo a [restore](#restore-the-whole-file), use them only if Izzy has not been started since.** If they have, they may have sent messages, emails or posts that the old file still lists as unsent, and would send them again. Then follow [Restore the whole file](#restore-the-whole-file) instead, with the directory that you wrote down as the copy.

1. Name the directory that you wrote down, for example `OLD="$HOME/isambard-set-aside.a1B2c3"`. List it: `ls -la "$OLD"`. Success: it holds `isambard.sqlite` and perhaps side files. Note which. If the files have another name, first rename the main file **and every side file** to `isambard.sqlite`, `isambard.sqlite-wal` and so on.
2. Follow [Set the current files aside](#set-the-current-files-aside). It makes a new `$Q`.
3. Move the old main file back: `mv "$OLD/isambard.sqlite" "$DB"; echo "exit code: $?"`. Success: `exit code: 0`. Otherwise stop.
4. Move the old `-wal` and `-journal` back. Each command must print `exit code: 0`. Never move a `-shm` back, and never use side files of another set.
   - `[ ! -e "$OLD/isambard.sqlite-wal" ] || mv "$OLD/isambard.sqlite-wal" "$DB-wal"; echo "exit code: $?"`
   - `[ ! -e "$OLD/isambard.sqlite-journal" ] || mv "$OLD/isambard.sqlite-journal" "$DB-journal"; echo "exit code: $?"`
5. Check: `ls -la "$OLD" "$(dirname "$DB")"`. Success: `$OLD` is empty or holds only `isambard.sqlite-shm`. Every other file of step 1 is beside `$DB` and named after it.
6. Check the content: `bun --no-env-file tools/storage-check.ts "$DB"; echo "exit code: $?"`. Success: the row counts that you expect, and at the end `CLEAN` and `exit code: 0`. `NOT CLEAN:` is acceptable only when its sole problem is a **lower** `user_version` that is not 0. For a **higher** one, see [A file from a newer build](#a-file-from-a-newer-build).
7. Start Izzy. The log line `Memory system initialized with SQLite: <path>` must name `$DB`.

## Checking a database

The check only reads, and is safe while Izzy runs. It needs free memory of up to twice the size of the file.

1. [Set the variables](#set-the-variables).
2. `bun --no-env-file tools/storage-check.ts "$DB"; echo "exit code: $?"`

| Exit | Output | Meaning |
|---|---|---|
| 0 | last line before the exit code: `CLEAN` | The file is sound, and its schema version is the one of this build. |
| 1 | `NOT CLEAN:`, then one line for each problem | See the next table. |
| 1 | `Storage check failed: <error>` | `unable to open database file`: check the path. `database disk image is malformed` or `file is not a database`: damage. Follow [Restore the whole file](#restore-the-whole-file). |
| 2 | `UsageError: …` | Nothing was opened. Name one plain file path. |

| Problem or line | What to do |
|---|---|
| `integrity_check: …` or `foreign_key_check: … references a missing … row` | Damage. Izzy may refuse the next start. Follow [Restore the whole file](#restore-the-whole-file). |
| `user_version: 0, …` | The file is empty, or another program made it. Do not start Izzy with it: an older build would begin with an empty memory. Check the path. If it is right, follow [Restore the whole file](#restore-the-whole-file). |
| `user_version: N, but this code expects M`, N lower but not 0 | The file is from an older build. If this is the only problem, the file is sound, and this build upgrades it when Izzy starts. |
| `user_version: N, but this code expects M`, N higher | See [A file from a newer build](#a-file-from-a-newer-build). |
| `keyword index …` or `revision keyword index …` is incomplete | The next start rebuilds it. |
| `keyword index integrity-check: …` or `revision keyword index integrity-check: …` | The index is wrong, the memories are not. [Rebuild it](#rebuild-the-index-by-hand). |
| `revision history table memory_revisions is missing` | The earlier versions of memories are gone, and changes to memories fail. No start repairs that. Follow [Restore the whole file](#restore-the-whole-file). |
| `revision capture is incomplete (missing …)` | Earlier versions of memories are no longer kept, and no start repairs that. Stop Izzy, and restore the whole file, or create the missing trigger again with its `CREATE TRIGGER` statement from `SCHEMA_V2_SQL` in `src/storage/sqlite/schema.ts`. |
| `not built yet (created at next start)`, `not applicable (schema version 1)`, `vector tables not created yet …`, `Pending embeddings …` | Information. Nothing to do. |

To count the memories that wait for a vector of one model, add `--model` with the model name. See [Vectors](#vectors).

### A file from a newer build

If a higher `user_version` is the **only** problem, the file is sound. To stay with the older build, you need another copy, from before the upgrade. To use this file, install the build that wrote it:

1. Keep the file where it is, and leave Izzy stopped.
2. Set `TO` to the newer commit that you wrote down when you [went back](#go-back-to-an-older-build). If you do not have it, `git reflog` lists the commits that this checkout had. Do not use `develop`, which can be much newer.
3. Do steps 1 to 4 of [Deploy a chosen commit](#deploy-a-chosen-commit). Do not start Izzy.
4. Repeat the check that sent you here, and go on from there.

## Backup and restore (Time Machine only)

Time Machine is the only backup. Izzy makes no copy, not even before a schema upgrade. Do not exclude `~/Library` from Time Machine. It keeps hourly copies for a day, daily ones for a month and weekly ones after that.

### Before you deploy a build with a newer schema

The upgrade happens at the first start of the new build and cannot be undone. An older build refuses the upgraded file. **Only a copy from before the upgrade lets you go back**, so make one yourself; the last Time Machine copy can be too old.

1. [Set the variables](#set-the-variables), and name what you deploy.
   - The upgrade from version 3 to version 4: do [Version 4 is deployed alone](#version-4-is-deployed-alone). It sets `TO`, and sends you to step 2.
   - Anything else: `TO=develop`.
2. Compare the versions. If they are equal, you need none of this: deploy as usual.
   - The file: `"$S" -readonly "$DB" "PRAGMA user_version;"`
   - The new build: `git show "${TO}:src/storage/sqlite/schema.ts" | grep 'SCHEMA_VERSION ='`
3. Print the commit that is deployed now: `git rev-parse HEAD`. **Write it down.** You need it to go back.
4. Only for a file at version 3 or older (the upgrade to version 4, #308): in the admin channel, approve or reject **every open Bluesky card**. The new build cannot decide them: their buttons will answer that the request is no longer open, and Izzy has to propose it again.
5. Let the queue run empty: `"$S" -readonly "$DB" "SELECT count(*) FROM outbox;"`. Success: `0`. Otherwise wait and repeat; the queue moves only while Discord is connected. If a new Bluesky card appears, decide it too.
6. [Stop Izzy](#stop-izzy). **Only then check both again**, because Izzy can still queue or post something while they stop: repeat the count of step 5, and for version 4 look in the admin channel for a Bluesky card that is not decided. If the count is not `0`, or there is such a card, start Izzy and go back to step 4. (While Izzy is stopped, the buttons do nothing.)
7. Make a private directory: `B=$(mktemp -d "$HOME/isambard-before-upgrade.XXXXXX"); echo "$B"`. **Write the path down.**
8. Copy the database: `"$S" -readonly "$DB" ".backup '$B/isambard.sqlite'"; echo "exit code: $?"`. Success: `exit code: 0`. Otherwise stop, and do not deploy.
9. Check the copy with the build that is deployed now: `bun --no-env-file tools/storage-check.ts "$B/isambard.sqlite"; echo "exit code: $?"`. Success: `CLEAN` and `exit code: 0`. Otherwise stop, and do not deploy.
10. Deploy.
    - `TO=develop`: from the repository root, `(cd .. && bun run deploy:running)`. It accepts that Izzy has stopped already, installs the new build and starts them once. Success: the last line begins `deploy: Izzy is running`. If it says that they stay stopped, repair the cause and run it again.
    - Any other `TO`, such as version 4: follow [Deploy a chosen commit](#deploy-a-chosen-commit). Do not use `deploy:running`; it always installs all of `develop`.
11. Check the version: `"$S" -readonly "$DB" "PRAGMA user_version;"` prints the number of the new build from step 2.
12. Check the database: `bun --no-env-file tools/storage-check.ts "$DB"; echo "exit code: $?"`. It must say `CLEAN` with `exit code: 0`. If not, [go back to the older build](#go-back-to-an-older-build).

After version 4, do the [observation](#observe-a-deployment) before you deploy anything else.

Keep `$B` until you are sure that you will not go back. Then delete it with `rm -r "$B"`: it holds private data.

#### Version 4 is deployed alone

Deploy version 4 (#308) by itself, after everything that was merged before it. That includes the email approval cards of #307. You then know which change causes a fault, and going back loses less.

1. In the checkout, find the merge: `V4=$(git log --merges --grep='work/308-bsky-requests' --format=%H develop); git log -1 --oneline "$V4"`. Success: one line, `Merge branch 'work/308-bsky-requests'`.
2. Is everything before it deployed? `git merge-base --is-ancestor "$V4^1" HEAD; echo "exit code: $?"`
   - `exit code: 0`: go to step 3.
   - `exit code: 1`: print the deployed commit with `git rev-parse HEAD`, and write it down. Set `TO="$V4^1"`, stop Izzy, and follow [Deploy a chosen commit](#deploy-a-chosen-commit). The version stays 3, so this needs no copy. Then do the [observation](#observe-a-deployment), and begin here again with step 1.
3. Set `TO="$V4"`, and go on with step 2 of [the procedure](#before-you-deploy-a-build-with-a-newer-schema).

#### Deploy a chosen commit

1. [Stop Izzy](#stop-izzy). If they have stopped already, repeat its two checks.
2. Check that the checkout has no local change: `git status --porcelain --untracked-files=no`. Success: it prints nothing.
3. Install the commit: `git merge --ff-only "$TO"; echo "exit code: $?"`. Success: `exit code: 0`, and `git rev-parse HEAD "$TO^{commit}"` prints the same commit twice. Otherwise stop: nothing was changed.
4. Install its packages: `bun install; echo "exit code: $?"`, then `bunx node-llama-cpp source clear; echo "exit code: $?"`. Success: `exit code: 0` twice. Otherwise repair the cause and repeat, before you start Izzy.
5. Start Izzy. The log line `Memory system initialized with SQLite: <path>` must name `$DB`.

#### Observe a deployment

Before the next deployment, wait until Izzy has come through all three without a new error in the log:

- one night of perch slots (`Starting perch slot`),
- one compaction (`Context compaction completed`),
- one restart: stop Izzy (exit code 0), and start them again.

#275 (rule 4) names the other changes that also need a deployment and an observation of their own.

### Go back to an older build

An older build opens only a schema version that it knows. If the versions differ, this includes a restore, and **everything that Izzy wrote since the copy is set aside**.

If only one behaviour of the new build is unwanted, going forward is easier: revert that change on `develop`, but keep the newest step in `src/storage/sqlite/schema.ts`, and deploy. The file stays as it is. For the approval of Bluesky requests (#308), the reverted code must keep its old button names (`bsky-send-…`, `bsky-dm-…`), so that it ignores the cards of version 4. Do steps 2 and 3 before that deployment too.

1. [Set the variables](#set-the-variables). Print the newer commit: `git rev-parse HEAD`. **Write it down**: you need it if you want the newer file back. Then put the commit that you wrote down before the deployment into `OLDBUILD`, for example `OLDBUILD=1983dd4a`. Compare the versions:
   - The file: `"$S" -readonly "$DB" "PRAGMA user_version;"`
   - The older build: `git show "${OLDBUILD}:src/storage/sqlite/schema.ts" | grep 'SCHEMA_VERSION ='`
2. While the newer build still runs, let the queue run empty: `"$S" -readonly "$DB" "SELECT count(*) FROM outbox;"`. Success: `0`. An older build deletes the queued email approval cards that it cannot read (#307), and a restore loses all queued messages. If the newer build cannot run, or Discord is down, go on without this.
3. [Stop Izzy](#stop-izzy). **Only then repeat the count of step 2**, because Izzy can still queue a message or an approval card while they stop.
   - `0`: go on.
   - Not `0`: start the newer build again, and go back to step 2. Only if it cannot run, or Discord is down: list what can be lost, tell Izzy about it afterwards, and go on: `"$S" -readonly "$DB" "SELECT json_extract(item, '$.type'), dedupe_key FROM outbox ORDER BY seq;"`.
4. Check that the checkout has no local change: `git status --porcelain --untracked-files=no`. Success: it prints nothing.
5. Put the older build there: `git reset --keep "$OLDBUILD"; echo "exit code: $?"`. Success: `exit code: 0`, and `git rev-parse HEAD` prints the commit.
6. Install its packages: `bun install; echo "exit code: $?"`, then `bunx node-llama-cpp source clear; echo "exit code: $?"`. Success: `exit code: 0` twice.
7. If the versions of step 1 are equal, start Izzy. If the older build knows only an older version, do not start them: follow [Restore the whole file](#restore-the-whole-file) with the copy from before the upgrade.

The next `bun run deploy:running` installs the newer build again. Repair or revert it on `develop` first.

**Bluesky cards after going back from version 4.** They stay in Discord.

- A card that the version 4 build posted cannot be decided: Discord says that the interaction failed. Izzy has to propose it again.
- A card from before version 4 works again. The older build does not know what you decided after the copy was made, so **do not decide a card that you decided already**.

### Get a copy from Time Machine

[Restore the whole file](#restore-the-whole-file) and [Restore one memory](#restore-one-memory) use these steps. Set the variables first.

1. Make a private directory: `R=$(mktemp -d "$HOME/isambard-restore.XXXXXX"); echo "$R"`. **Write the path down.**
2. Open the folder in Finder, which hides `~/Library`: `open "$(dirname "$DB")"`. In Time Machine, choose the backup, and select the database file under its real name (`basename "$DB"`, or its name at that time). **Look for a file of that name with `-wal` at the end, and select it too.** Both must come from the same backup. Without the `-wal` file the newest writes are missing, and no check reports that. Do not select `-shm`. If there is a `-journal` file, choose another backup. Then choose "Restore to…" and `$R`.
3. Give both files the standard name. Each command must print `exit code: 0`.
   - `N=$(basename "$DB"); echo "$N"` (if the file had another name in the backup, set `N` to that name)
   - `[ "$N" = isambard.sqlite ] || mv "$R/$N" "$R/isambard.sqlite"; echo "exit code: $?"`
   - `[ "$N" = isambard.sqlite ] || [ ! -e "$R/$N-wal" ] || mv "$R/$N-wal" "$R/isambard.sqlite-wal"; echo "exit code: $?"`
4. Check: `ls -la "$R"`. Success: `isambard.sqlite`, also `isambard.sqlite-wal` if the backup had one, and nothing else.
5. Check the content: `bun --no-env-file tools/storage-check.ts "$R/isambard.sqlite"; echo "exit code: $?"`. Success: `CLEAN` and `exit code: 0`, or `NOT CLEAN:` when the **only** problem is a `user_version` lower than this build expects, but not 0. For a **higher** one, see [A file from a newer build](#a-file-from-a-newer-build). For any other problem, start again with another backup and a new `$R`.

### Restore the whole file

**What you lose:** everything that Izzy wrote after the backup. The current file is set aside, not deleted. Messages, emails and posts that went out after the backup stay out, but the restored file can still list them as unsent. Steps 4 to 7 prevent a second sending, so do not leave them out. Izzy can get a notice twice, or miss one.

1. If the copy is a directory of files that you set aside earlier, name it first, for example `OLD="$HOME/isambard-set-aside.a1B2c3"`. Then follow [Set the current files aside](#set-the-current-files-aside). If `ls` says that the database directory does not exist, make it: `mkdir -p -m 700 "$(dirname "$DB")"; echo "exit code: $?"`. Success: `exit code: 0`.
2. Get the copy.
   - From Time Machine: follow [Get a copy from Time Machine](#get-a-copy-from-time-machine).
   - From before an upgrade: set `B` to the directory that you wrote down. Then `R=$(mktemp -d "$HOME/isambard-restore.XXXXXX"); echo "$R"`, then `cp "$B/isambard.sqlite" "$R/isambard.sqlite"; echo "exit code: $?"` (success: `exit code: 0`), then step 5 of [Get a copy from Time Machine](#get-a-copy-from-time-machine).
   - From files that you set aside (to undo a restore, for example): `R=$(mktemp -d "$HOME/isambard-restore.XXXXXX"); echo "$R"`, then `"$S" -readonly "$OLD/isambard.sqlite" ".backup '$R/isambard.sqlite'"; echo "exit code: $?"` (success: `exit code: 0`; it takes the side files into account), then step 5 of [Get a copy from Time Machine](#get-a-copy-from-time-machine).
3. See whether this is the copy that you want: `"$S" -readonly "$R/isambard.sqlite" "SELECT count(*), max(updated_at) FROM memories;"`. Note the output. If it is wrong, repeat step 2 with another backup.
4. List what the copy would still send, and what the file that you set aside says about it. **Keep the output.**

   ```sh
   "$S" -readonly -header "$R/isambard.sqlite" "ATTACH 'file:$Q/isambard.sqlite?mode=ro' AS cur; SELECT r.id, r.type, r.state AS restored, c.state AS current FROM approved_actions r LEFT JOIN cur.approved_actions c USING (id) WHERE r.state IN ('approved', 'sending', 'unverified') OR (r.state = 'failed' AND r.failure_kind = 'transient') ORDER BY r.id; SELECT r.seq, json_extract(r.item, '$.type') AS type, r.dedupe_key, c.seq IS NOT NULL AS still_queued_now, json_extract(r.item, '$.progress') = json_extract(c.item, '$.progress') AS same_progress FROM outbox r LEFT JOIN cur.outbox c ON json_extract(c.item, '$.id') = json_extract(r.item, '$.id') ORDER BY r.seq;"; echo "exit code: $?"
   ```

   - It lists nothing, and `exit code: 0`: go to step 7.
   - It lists rows, and `exit code: 0`: check the file that you set aside, with the tools **of the build that wrote it**: `bun --no-env-file tools/storage-check.ts "$Q/isambard.sqlite"; echo "exit code: $?"`. When you go back to an older build, the newer one is in the repository root: use `../tools/storage-check.ts`. If it says `CLEAN`, or its only problem is a `user_version` lower than expected, go to step 5.
   - The check says anything else, or the command fails, or `$Q` has no `isambard.sqlite`: go to step 6, and decide **every** row that it lists. Never change `user_version` to make a check pass.
5. Only if step 4 sent you here: take what the file that you set aside knows about these rows into the copy.

   First the newer state of the approved actions, and how far each queued message was delivered. Without that, Izzy would post the first parts of a long message again.

   ```sh
   "$S" -cmd ".timeout 5000" "$R/isambard.sqlite" "ATTACH 'file:$Q/isambard.sqlite?mode=ro' AS cur; BEGIN IMMEDIATE; INSERT OR REPLACE INTO approved_actions SELECT c.* FROM cur.approved_actions c JOIN approved_actions r USING (id) WHERE c.updated_at > r.updated_at; UPDATE outbox SET item = json_set(outbox.item, '$.progress', json_extract(c.item, '$.progress')), next_attempt_at = c.next_attempt_at, expires_at = c.expires_at FROM cur.outbox c WHERE json_extract(c.item, '$.id') = json_extract(outbox.item, '$.id'); COMMIT;"; echo "exit code: $?"
   ```

   Success: `exit code: 0`. Otherwise stop: nothing was changed.

   Then remove the messages that left the queue after the copy was made. **Leave this command out if there was a restore or a reset between the copy and now**, for example when you undo one. A message that is missing now was then perhaps never sent, and you decide it in step 6.

   ```sh
   "$S" -cmd ".timeout 5000" "$R/isambard.sqlite" "ATTACH 'file:$Q/isambard.sqlite?mode=ro' AS cur; DELETE FROM outbox WHERE NOT EXISTS (SELECT 1 FROM cur.outbox c WHERE json_extract(c.item, '$.id') = json_extract(outbox.item, '$.id'));"; echo "exit code: $?"
   ```

   Success: `exit code: 0`.

   In both cases, list the rows with the command of step 4 again. If you left the removal out, every `seq` of the first list must still be there. If one is missing, go back to step 2, and make a new `$R`.

   These rows may stay as they are: approved actions whose `current` equals `restored`, and queued rows with `still_queued_now` = 1 and `same_progress` = 1. Decide every other row in step 6, above all one whose `current` is empty. If there is none, go to step 7.
6. Decide the rows that step 4 or 5 sent here. This command only reads, and shows where each row goes and what it says (private text). It also lists the rows that may stay: leave those.

   ```sh
   "$S" -readonly -line "$R/isambard.sqlite" "SELECT id, type, created_at AS approved, 'https://discord.com/channels/' || coalesce((SELECT scope FROM discord_channels WHERE channel_id = approval_channel_id), '@me') || '/' || approval_channel_id || '/' || approval_message_id AS card, params FROM approved_actions WHERE state IN ('approved', 'sending', 'unverified') OR (state = 'failed' AND failure_kind = 'transient') ORDER BY id; SELECT seq, item ->> '$.createdAt' AS queued, 'https://discord.com/channels/' || coalesce((SELECT nullif(scope, 'DM') FROM discord_channels WHERE channel_id = item ->> '$.destination'), '@me') || '/' || (item ->> '$.destination') AS channel, item ->> '$.progress.deliveredParts' AS parts_sent, item -> '$.payload' AS message FROM outbox ORDER BY seq;"; echo "exit code: $?"
   ```

   Was it sent? Look at the destination, from the time `approved` or `queued` on:
   - An approved action: open `card`. The title `Sent ✓`, `Posted ✓` or `DM sent ✓` means yes. Any other title proves nothing: look for the `text` of `params` in the replies of the Bluesky profile (`bsky_reply`) or in the conversation (`bsky_dm`), or in the Sent folder for the email with the Message-ID `messageId` (`email_send`).
   - A queued message: open `channel`, and look for `message`. A long text is posted in parts. `parts_sent` counts only the confirmed ones.

   Keep a row only if you saw that nothing of it was sent, and you still want it sent. **Otherwise, also if you cannot tell, delete it from the copy**: a lost message can be sent again, but a second one cannot be taken back. Note what you delete, and tell Izzy after the start. Each command prints `1`:
   - an approved action: `"$S" "$R/isambard.sqlite" "DELETE FROM approved_actions WHERE id = 'ID'; SELECT changes();"`
   - a queued message: `"$S" "$R/isambard.sqlite" "DELETE FROM outbox WHERE seq = SEQ; SELECT changes();"`

   Then list the rows again. Success: only what Izzy may still send is left.
7. Close the open Bluesky requests of the copy, so that nobody can approve one again that you decided after the backup. First `"$S" -readonly "$R/isambard.sqlite" "PRAGMA user_version;"`. Below `4` there are none: go on, but read the end of [Go back to an older build](#go-back-to-an-older-build). Otherwise: `"$S" "$R/isambard.sqlite" "DELETE FROM bsky_approval_requests;"; echo "exit code: $?"`. Success: `exit code: 0`. Izzy has to propose them again.
8. Install the copy. A `-wal` file that is in `$R` **now** goes with it, even if the backup had none. Never install `-shm`. Each command must print `exit code: 0`.
   - `mv "$R/isambard.sqlite" "$DB"; echo "exit code: $?"`
   - `[ ! -e "$R/isambard.sqlite-wal" ] || mv "$R/isambard.sqlite-wal" "$DB-wal"; echo "exit code: $?"`
   - `chmod 700 "$(dirname "$DB")"; echo "exit code: $?"`
   - `chmod 600 "$DB"; echo "exit code: $?"`
   - `[ ! -e "$DB-wal" ] || chmod 600 "$DB-wal"; echo "exit code: $?"`
9. Check the files: `ls -la "$R" "$(dirname "$DB")"`. Success: `$R` is empty or holds only `isambard.sqlite-shm`. In the database directory, `.` is `drwx------`, and the main file and its `-wal` are `-rw-------`.
10. Check the content. Go on only when all three are right.
    - `bun --no-env-file tools/storage-check.ts "$DB"; echo "exit code: $?"` gives the same verdict as in step 2.
    - `"$S" -readonly "$DB" "SELECT count(*), max(updated_at) FROM memories;"` prints the same as in step 3.
    - `"$S" -readonly "$DB" "SELECT count(*) FROM bsky_approval_requests;"` prints `0`, or `no such table` if the version is below 4. Any other number: do the `DELETE` of step 7 on `"$DB"`, and check again.
11. Start Izzy. The log line `Memory system initialized with SQLite: <path>` must name `$DB`. An older file is upgraded now. Izzy reads some messages again and can answer one a second time.

Calendars need the encryption key of the time of the backup: see [The database encryption key](#the-database-encryption-key).

To undo the restore: if Izzy has not been started since, follow [Going back from a reset](#going-back-from-a-reset) with the path of `$Q`. If they have, repeat this whole procedure with that path as `OLD`, or Izzy can send messages and approved posts a second time. Keep `$Q` until you are sure. Then delete `$Q` and `$R` with `rm -r`: they hold private data, and old copies can hold calendar passwords in plain text.

### Restore one memory

**Ask Izzy first.** Earlier versions of `identity`, `state` and `users` memories are kept for good, and Izzy can list and restore them (`listRevisions`, `restoreRevision`). `events` memories have no history.

Otherwise take the memory from a backup. Izzy can keep running.

1. [Set the variables](#set-the-variables), and name the memory, for example `MEM=/identity/example`. The path must not contain a single quote.
2. Follow [Get a copy from Time Machine](#get-a-copy-from-time-machine).
3. Check that the copy has it: `"$S" -readonly "$R/isambard.sqlite" "SELECT path, updated_at, expires_at, unixepoch() AS now FROM memories WHERE path = '$MEM';"`. Success: one row, whose third value is empty or greater than the fourth. No row: choose another backup. An expired memory would be deleted again within an hour: write it afresh instead.
4. Check whether Izzy has the path now: `"$S" -readonly "$DB" "SELECT path, updated_at FROM memories WHERE path = '$MEM';"`. No row: go to step 7.
5. Save the present state: `"$S" -readonly "$DB" ".backup '$R/current-before-restore.sqlite'"; echo "exit code: $?"`. Success: `exit code: 0`. To go back later, repeat steps 6 and 7, but in step 7 write `"$R/current-before-restore.sqlite"` instead of `"$R/isambard.sqlite"`.
6. Delete the present version. Ask Izzy to do it, or run `"$S" -cmd ".timeout 5000" "$DB" "PRAGMA foreign_keys = ON; DELETE FROM memories WHERE path = '$MEM'; SELECT changes();"`. Success: `1`. Do not leave out `PRAGMA foreign_keys = ON`: without it, Izzy refuses the next start.
7. Restore it: `ISAMBARD_DB_PATH="$DB" bun --no-env-file scripts/restore-memory.ts "$R/isambard.sqlite" "$MEM"; echo "exit code: $?"`. Success: a line that begins with `Restored`, and `exit code: 0`. Otherwise see the table.
8. For an `/identity/` memory, restart Izzy: a running session keeps the old text.
9. Delete `$R` when you no longer need it: `rm -r "$R"`. It holds private data.

| Exit | Output | What to do |
|---|---|---|
| 0 | `Restored <path> from <backup> into <file>: …` | Done. Semantic search finds it after the next pass, within an hour. A warning says so if the memory has already expired. |
| 1 | `… is not in the backup …` or `… has an expiry … that is not a valid time …` | Nothing changed. Choose another backup. |
| 1 | `… already exists in the live database …` | Nothing changed. Do steps 5 and 6 first. |
| 1 | `The backup … has schema version N, but this code reads versions …` | Nothing changed. Use the script of the build that wrote the backup, or restore the whole file. |
| 1 | `Cannot open the backup …`, `Refusing to open the database …` or `Unexpected error: …` | Nothing was written. Check the copy, or see [When Izzy refuses to start](#when-izzy-refuses-to-start). |
| 2 | `Usage: …`, `Invalid memory path …`, `… must be a plain filesystem path …` or `… are the same file …` | Nothing was opened. Correct the arguments. |

## The database encryption key

The key encrypts the calendar passwords (`calendar_servers.password`). Everything else in the file is plain text, also the calendar user names and URLs. The key is 32 random bytes in base64, in the variable `DATABASE_ENCRYPTION_KEY`. `bun run start` takes it from the field `database-encryption-key` of the 1Password item `Isambard` in the vault `Agent Services`. No command in this guide needs the key.

**Keep the key as long as you keep the database or a backup of it.** 1Password holds the only copy. Do not replace it: there is no key rotation, and a new key does not decrypt the old values.

### Create the key

The field must exist before you deploy a build whose `isambard.op.env` names it. Without the field `op run` stops, and nothing starts.

1. Put a new key on the clipboard: `openssl rand -base64 32 | tr -d '\n' | pbcopy`. It prints nothing.
2. In the 1Password app, add the field `database-encryption-key` (type password) to the item `Isambard`, and paste. Success: 44 characters that end in `=`. Save the item.
3. Clear the clipboard: `pbcopy < /dev/null`. If you use a clipboard history, delete the key there too.
4. Start Izzy (or deploy). Success: the log has `Plain-text calendar passwords encrypted` (only if there were any), then `Database file rewritten: no plain-text calendar password remains in it`, and no `Calendars are off`.

### When calendars are off

When the key cannot be used, everything but calendars works. The log says `Calendars are off: <reason>`, and `/calendar` answers with the same reason. Nothing in the database was changed.

| Reason | What to do |
|---|---|
| `DATABASE_ENCRYPTION_KEY is not set` | Put the key into the 1Password field, and restart Izzy. |
| `DATABASE_ENCRYPTION_KEY is not 32 bytes in base64` | Correct the field: 44 characters, no space or line break around them. Restart Izzy. |
| `a stored calendar password cannot be decrypted with DATABASE_ENCRYPTION_KEY …` | The field holds another key, or a value is damaged. Put the right key back (1Password keeps earlier values of a field), and restart Izzy. If the key is lost, see the next section. |
| `a database error stopped the check of the stored calendar passwords` | The log line gives the code. For `SQLITE_BUSY`, close the program that uses the file, and restart Izzy. For any other code, see [Checking a database](#checking-a-database). |

### Recover from a lost key

The passwords cannot be recovered. You enter them again; everything else is safe.

1. [Set the variables](#set-the-variables). [Stop Izzy](#stop-izzy), and do not start them before step 7.
2. Save a copy, in case the key is found: `C=$(mktemp -d "$HOME/isambard-set-aside.XXXXXX"); echo "$C"`, then `"$S" -readonly "$DB" ".backup '$C/isambard.sqlite'"; echo "exit code: $?"`. Success: `exit code: 0`.
3. List what you must enter again, one line for each server: `"$S" -readonly "$DB" "SELECT s.scope, s.description, s.server_url, s.username, group_concat(e.label || ' = ' || e.calendar_path, '; ') FROM calendar_servers s LEFT JOIN calendar_entries e ON e.scope = s.scope AND e.server_position = s.position GROUP BY s.scope, s.position;"`. The first value is a Discord user ID, or `SHARED`. **Keep the output**, and check that no server is missing.
4. Put a new key into the field: steps 1 to 3 of [Create the key](#create-the-key).
5. Delete the servers: `"$S" -cmd ".timeout 5000" "$DB" "PRAGMA foreign_keys = ON; BEGIN IMMEDIATE; DELETE FROM operational_state WHERE owner = 'caldav' AND name = 'password-encryption'; DELETE FROM calendar_servers; SELECT changes(); COMMIT;"`. Success: it prints the number of lines of step 3. Always run the whole command. If the `operational_state` row goes while servers remain, their passwords are encrypted twice.
6. Check both. Start Izzy only when both are right.
   - `"$S" -readonly "$DB" "SELECT (SELECT count(*) FROM calendar_servers), (SELECT count(*) FROM operational_state WHERE owner = 'caldav' AND name = 'password-encryption');"`. Success: `0|0`. Otherwise do step 5 again.
   - `bun --no-env-file tools/storage-check.ts "$DB"; echo "exit code: $?"`. Success: `CLEAN` and `exit code: 0`.
7. Start Izzy. Success: `Database file rewritten: no plain-text calendar password remains in it`, and no `Calendars are off`.
8. Add each server again: `/calendar add-server` (as admin, name the `user` for another person), or `/calendar shared add-server` for `SHARED`.
9. When all calendars work, delete the copy: `rm -r "$C"`. If you find the old key before that, you can go back, but you lose everything that Izzy wrote since step 2: put the key back into the field, and follow [Restore the whole file](#restore-the-whole-file) with the path of `$C` as `OLD`. Do not only swap the files, or Izzy can send messages and approved posts a second time.

### What happens to the old plain text

- After it has encrypted passwords, the start rewrites the whole file once. This needs free disk space of up to twice the size of the file. `Could not rewrite the database file; …` means that it failed, usually because another program has the file open. Calendars work. Close that program; the next start tries again.
- The rewrite does not reach copies from before the encryption: Time Machine backups, local snapshots, files that you set aside, and disk blocks that the file no longer uses. They still hold the passwords in plain text, even if this is your only database file. To make those worthless, change the passwords at the calendar provider, then remove and add each server with `/calendar`.
- `The stored URL of these calendar servers holds a user name or password in plain text; …` in the log: remove that server, add it again without them, and change the password.

### Going back to a build without encryption

Such a build knows at most schema version 3, so you need [Restore the whole file](#restore-the-whole-file). If the restored file holds encrypted passwords, that build sends the encrypted text as the password. Every calendar read fails, and **the provider can lock the account**. Remove and add each server again with `/calendar`; the passwords are then stored in plain text.

When a build with encryption runs again with the same key, it encrypts them. Two limits:

- A server that you added and removed again meanwhile leaves its password in the file. [Stop Izzy](#stop-izzy), and run `"$S" "$DB" "VACUUM; PRAGMA wal_checkpoint(TRUNCATE);"`. Success: `0|0|0`.
- A password that begins with `enc:v` and a number is taken for an encrypted one, and calendars are off. Remove that server with the build that added it.

## Keyword index

Search by words uses one index over the memories and one over their earlier versions. Both are made from the memories, and a start builds one that is missing.

### Rebuild the index by hand

Do this when a check reports `integrity-check FAILED`, or when you do not trust the index. The memories are not touched.

1. [Set the variables](#set-the-variables). [Stop Izzy](#stop-izzy).
2. Drop the bad index. Success: it prints only `exit code: 0`. Otherwise nothing was dropped.
   - `Keyword index`: `"$S" -cmd ".timeout 5000" "$DB" "BEGIN IMMEDIATE; DROP TRIGGER IF EXISTS memory_fts_ai; DROP TRIGGER IF EXISTS memory_fts_ad; DROP TRIGGER IF EXISTS memory_fts_au; DROP TABLE IF EXISTS memory_fts; COMMIT;"; echo "exit code: $?"`
   - `Revision keyword index`: `"$S" -cmd ".timeout 5000" "$DB" "BEGIN IMMEDIATE; DROP TRIGGER IF EXISTS memory_revisions_fts_ai; DROP TABLE IF EXISTS memory_revisions_fts; COMMIT;"; echo "exit code: $?"`
3. Start Izzy. The log says `Keyword index built` or `Revision keyword index built`.
4. Check: `bun --no-env-file tools/storage-check.ts "$DB"; echo "exit code: $?"`. Success: `integrity-check ok` for both indexes, and `CLEAN`.

**Never drop the table `memory_revisions` or a trigger `memories_revision_…`.** They are the history itself, and nothing can rebuild it.

## Vectors

Semantic search needs a vector for each memory. A worker in Izzy makes them in the background, after each write and once an hour. They can always be made again.

The commands need the model name. Take it from `activeModel` in the log line `Vector store ready`, for example:

```sh
MODEL=local_pplx-embed-v1-0.6b_q8_0-noncausal.gguf
```

How many memories wait for a vector: `bun --no-env-file tools/storage-check.ts "$DB" --model "$MODEL"`, in the line `Pending embeddings for model …`.

| Log line | What to do |
|---|---|
| `Some memories failed to embed; they stay pending until the next wake` | Izzy tries them again by themselves; `firstIds` names them. If the line comes again and again, read its `error`: the model is broken, and each try costs time. |
| `sqlite-vec failed to load …` or `sqlite-vec setup failed …` | No semantic search until the next start; search by words works. Usually Homebrew's SQLite is missing: `brew install sqlite`, and restart Izzy. |
| `Embedder load failed — vector indexing disabled for this session` | The model did not load, so there is no semantic search until the next start. Read the `error` in the line, repair the cause and restart Izzy. |

`VECTOR_INDEX_ENABLED=false` switches all of this off. A change of `VECTOR_INDEX_MODEL_SLUG` or `VECTOR_INDEX_MODEL_QUANT` makes all vectors again.

### Re-embed everything, or rebuild the tables

You seldom need this. The worker repairs ordinary gaps, also after a restore. Until a memory has its new vector, semantic search does not find it.

**Make every vector again.** Izzy can keep running.

1. [Set the variables](#set-the-variables) and `MODEL`.
2. `"$S" -cmd ".timeout 5000" "$DB" "DELETE FROM memory_embeddings; SELECT changes();"`. Success: the number of deleted rows.
3. Izzy begins at the next write or within an hour; a restart begins at once.
4. Repeat `bun --no-env-file tools/storage-check.ts "$DB" --model "$MODEL"` until it says `Pending embeddings for model …: 0`.

**Rebuild the tables**, when the tables themselves are damaged. The memories are not touched.

1. [Set the variables](#set-the-variables) and `MODEL`. [Stop Izzy](#stop-izzy). The script cannot check this.
2. `bun --no-env-file scripts/rebuild-vectors.ts "$DB"; echo "exit code: $?"`. Success: `Created memory_vec and memory_embeddings, both empty.` and `exit code: 0`.
   - `Cannot load the sqlite-vec extension …`: nothing was changed. Run `brew install sqlite`, and try again.
   - `Refusing to open the database …`: see [When Izzy refuses to start](#when-izzy-refuses-to-start).
   - `Unexpected error: …`: the sentence after it says in which state the tables are, and what to do.
   - Exit code 2: nothing was opened. Name one plain file path.
3. Start Izzy, and repeat step 4 above until nothing is pending.

## Expiry

A job deletes old rows at each start and then once an hour. The log line `Expiry pass complete` gives the rows for each table in `deleted`; `failed` must be empty.

| What | Kept for |
|---|---|
| A queued message (outbox) | 24 hours from its last try |
| An open Bluesky request | 7 days; then its buttons say that it is no longer open. Izzy is not told, and has to propose it again |
| An approved action that could not be sent | tried for 3 days, then closed as not sent |
| A closed action, a rejection, an allowlist change, the session journal | 30 days |

| Log line | Meaning |
|---|---|
| `Expiry job could not delete expired rows; continuing with the other tables` | One table was left as it is, and the next pass tries again. If it is `outbox`, an expired message can still go out. If the line comes again, see [Checking a database](#checking-a-database). |
| `Discarded outbox item` or `Expired outbox item` | A queued message was given up. Izzy is told about their own messages and approval cards. An expired message can have been posted all the same: look in the channel. |
| `Failed to persist outbox discard notice` or `Failed to report expired outbox item; keeping it for the next pass` | The message stays queued and can still go out. |
| `Dropping malformed pending notice` | One notice to Izzy could not be read and was deleted. |

## Shutdown

One Ctrl-C (or `SIGTERM`) stops Izzy. They finish the work in hand, which can take up to `SESSION_SHUTDOWN_DEADLINE_MS` (120 seconds) and 10 seconds more.

- **Exit code 0**: a clean stop.
- **Exit code 1 with `Shutdown exceeded its deadline; forcing exit` or `Shutdown failed`**: some work may be repeated after the next start. The `-wal` file can hold the newest writes, so keep the side files with the main file.
- **Izzy can also stop by themselves**, with exit code 1, when the conversation session cannot be opened again. Nothing starts them but you. Read the log, repair the cause and start them.

## Marking a well-known Discord channel

This records which channel is `general`, `catch-up`, `perch-time` or `fallback`. It is safe while Izzy runs, and they use the new channel at once. Only the task board of work that has no channel changes at the next start.

1. [Set the variables](#set-the-variables). Both IDs are Discord IDs of 17 to 20 digits.
2. `ISAMBARD_DB_PATH="$DB" bun --no-env-file scripts/mark-well-known-channels.ts CHANNEL_ID GUILD_ID TYPE; echo "exit code: $?"`. Success: `Opening the SQLite database` with your path, `Marked channel … as the … channel`, and `exit code: 0`.

The former channel loses the role. A mute setting stays. To go back, mark the former channel again. Exit code 1 means that nothing changed: see [When Izzy refuses to start](#when-izzy-refuses-to-start) for `Refusing to open the database …`. Exit code 2 means wrong arguments, and nothing was opened.
