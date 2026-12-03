# Storage operations

Operator's guide to Izzy's storage. Everything Izzy stores (memories, contacts, the channel and calendar registries, the session journal, the outbox, approvals, and the vector index that serves semantic search) lives in one SQLite file. [architecture.md](architecture.md) ("Data Layer") describes how the code uses it; this page covers what you do with the file.

Commands run from the repository root. `DB` stands for the database file:

```sh
DB="$HOME/Library/Application Support/Isambard/isambard.sqlite"
```

Use your own path if you set `ISAMBARD_DB_PATH`. The `sqlite3` commands below use Homebrew's build, `/opt/homebrew/opt/sqlite3/bin/sqlite3`; Apple's `/usr/bin/sqlite3` also works for everything here.

## Where the database is

| Item | Value |
|---|---|
| Setting | `storage.dbPath`, set with the environment variable `ISAMBARD_DB_PATH` |
| Default | `~/Library/Application Support/Isambard/isambard.sqlite` |
| Rule | The path must be absolute. A relative path stops Izzy and every tool with `storage.dbPath must be an absolute path`. |
| Side files | `isambard.sqlite-wal` and `isambard.sqlite-shm` beside the file. SQLite creates them while a connection is open. See below. |
| Permissions | The directory is mode `0700`; the file and both side files are mode `0600`. Izzy refuses to open anything more open than that (see "When Izzy refuses to start"). |

The database runs in WAL mode (write-ahead log). The newest commits sit in the `-wal` file until SQLite folds them into the main file (a checkpoint). Three consequences:

- Never move, copy or delete `isambard.sqlite` alone while any process has it open. A plain `cp` of the main file while Izzy runs can miss committed data.
- Keep the file on a local disk, never on a network or synced filesystem (WAL needs shared memory).
- When no process has the file open, SQLite folds the log into the main file and removes both side files. A file with no side files is normal.

### Which SQLite library

Bun can use one of three SQLite libraries. `selectSqliteLibrary` (in `src/storage/sqlite/library.ts`) picks one, once, before the first database opens:

1. Homebrew's `libsqlite3` (`/opt/homebrew/opt/sqlite3/lib/libsqlite3.dylib`, or the Intel path under `/usr/local`) when that file exists. Only this build can load the sqlite-vec extension that the vector index needs.
2. Bun's default SQLite when no Homebrew library exists. Everything works except the vector index.
3. The macOS system library, only after selecting Homebrew's failed.

All three read and write the same file format. The choice matters in two places. The application calls the selection only when vector indexing is enabled (`VECTOR_INDEX_ENABLED`, default `true`). Every tool (`storage-init`, `storage-check`, `restore-memory`, `mark-well-known-channels`, the migration tool) calls it unconditionally, before it opens the file, so a tool reads the file with the library Izzy normally uses. This matters for read-only opens: a database that Homebrew's library closed has no side files, and Apple's default library then cannot open it read-only (`unable to open database file`), while Homebrew's can. Install Homebrew's SQLite (`brew install sqlite`) and the tools behave the same as the application.

## When Izzy refuses to start

Izzy opens the database at start with `openExistingDatabase`. It never creates a file. If any check below fails, Izzy does not start, and the log shows a `DatabaseOpenRefusedError` with a reason. Nothing about the file changes.

The message has this form: `Refusing to open the database <path> (<reason>): <detail>.` Except for `missing-file`, it ends with `Follow the restore procedure in docs/storage-operations.md.` That sentence is a pointer to this page and does not apply to every reason; the table says what to do.

| Reason | What it means | What to do |
|---|---|---|
| `missing-file` | There is no file at the path. The `<detail>` says: `the file does not exist; for the cutover it is created by tools/migrate-dynamodb-to-sqlite.ts; for a new or reset instance run: bun tools/storage-init.ts`. | A new or reset instance: run `bun tools/storage-init.ts` (see "A new instance, or a reset to base state"). An existing instance: the file was moved or lost. Check `ISAMBARD_DB_PATH` first, then restore from Time Machine (see "Backup and restore"). |
| `unsafe-permissions` | The directory, the file or a side file allows access to other users. The detail names the object, its mode and the fix, for example `... has mode 0755, open to other users; run: chmod 700 <directory>`. | Run exactly the `chmod` that the message names (`700` for the directory, `600` for the file and side files), then start Izzy. Nothing else is needed. |
| `wal-unavailable` | SQLite could not switch the file to WAL mode (`setting journal_mode = WAL failed: ...` or `journal_mode is <mode>, expected wal`). | The file is on a filesystem that cannot do WAL (a network or synced volume), a read-only filesystem, or another process holds a lock for more than 5 seconds. Move the file to a local disk, or close whatever else has it open (a database browser, a stuck script), and start again. |
| `quick-check-failed` | SQLite's `PRAGMA quick_check` reported damage, or could not run. The detail holds SQLite's text. | The file is damaged. Move it and its side files aside (do not delete them), then restore the last good copy from Time Machine. |
| `foreign-key-check-failed` | Some row points at a row that does not exist. The detail lists each one, for example `memory_tags row 7 references a missing memories row`. | Run `/opt/homebrew/opt/sqlite3/bin/sqlite3 "$DB" "PRAGMA foreign_key_check;"` for the full list. Normal operation cannot produce these rows; treat it as damage and restore from Time Machine. |
| `schema-too-new` | The file's schema version is newer than the code knows (`schema version N is newer than version M, the newest this code knows`). | An older build is trying to open a file that a newer build upgraded. Run the newer build. Do not restore an older copy just to fit old code. |

Two related errors:

- `SchemaCopyExistsError`: when a newer build must change the schema, it first writes a copy `<name>.pre-v<N>.sqlite` (mode `0600`, made with `VACUUM INTO`) and never overwrites one. If that copy already exists, the change does not start. Move the old copy aside and start again. (The shipped schema is version 1, so this appears only after a future schema change.)
- `TransactionRollbackFailedError` in the log: a write failed and rolling it back failed too, so the connection's state is unknown. Restart Izzy; the startup checks run again.

A `quick_check` or `foreign_key_check` that fails while Izzy is running is not noticed until the next start.

## A new instance, or a reset to base state

`tools/storage-init.ts` creates an empty database with the current schema and nothing in it. It is the only way to create one: Izzy, `mark-well-known-channels` and `restore-memory` all refuse to create a file. (The migration tool also creates one; see "Migration from DynamoDB".)

```sh
bun tools/storage-init.ts [<database-file>]
```

With no argument it uses `storage.dbPath` (so `ISAMBARD_DB_PATH` applies). The file name must not start with `-` and must not be `:memory:`. It creates the parent directory (mode `0700`) if missing and the file (mode `0600`).

It never overwrites or deletes anything. If the file or any of `-wal`, `-shm` or `-journal` beside it exists, it stops. It creates the file exclusively, so two copies running at once cannot both win. If it fails after creating the file, it removes the empty file it made, and only that.

| Exit | Output | Meaning |
|---|---|---|
| 0 | `Initialized SQLite storage at <file>` | Done. The file is closed. |
| 1 | `Refusing to initialize SQLite storage: <path> already exists. For a reset, move the old file and any side files away first.` | Something is already there; nothing changed. |
| 1 | `Storage initialization failed: <error>` | For example the directory is open to other users: `... has mode 0755, open to other users; run: chmod 700 <directory>`. (Ignore the trailing "Follow the restore procedure" sentence here; run the `chmod`.) |
| 2 | `UsageError: Usage: bun tools/storage-init.ts [<database-file>]` | Bad arguments. |

**New instance.** Run it once, then start Izzy:

```sh
bun tools/storage-init.ts
```

**Reset to base state.** This throws away everything Izzy knows. Stop Izzy first, and run it only while Izzy is stopped. Move the old file and its side files aside as a backup (never delete them), then initialise:

```sh
STAMP=$(date +%Y%m%d-%H%M%S)
for f in "$DB" "$DB-wal" "$DB-shm"; do [ -e "$f" ] && mv "$f" "$f.reset-$STAMP"; done
bun tools/storage-init.ts
```

Start Izzy. The vector tables do not exist yet; Izzy creates them at start when vector indexing is enabled. To go back, stop Izzy, move the new files aside and move the `.reset-<stamp>` files back under their original names.

## Checking a database

`tools/storage-check.ts` reads a database and reports whether it is sound. It opens the file read-only, so it is safe while Izzy runs, and it changes nothing.

```sh
bun tools/storage-check.ts "$DB" [--model <name>]
```

It prints the schema version, the result of `PRAGMA integrity_check`, the number of `foreign_key_check` violations, a row count per table, and the vector bookkeeping figures. `--model` is the active embedding model's file name (default `local_pplx-embed-v1-0.6b_q8_0-noncausal.gguf`; the form is `local_pplx-embed-v1-<slug>_<quant lowercased>-noncausal.gguf`, from `VECTOR_INDEX_MODEL_SLUG` and `VECTOR_INDEX_MODEL_QUANT`). Without it, the check reports pending embeddings for each model it finds in the bookkeeping table.

Sample ending (a sound file with nothing left to embed):

```
Not queried (virtual tables, need the sqlite-vec extension): memory_vec
Pending embeddings for model "local_pplx-embed-v1-0.6b_q8_0-noncausal.gguf": 0
Orphan vector bookkeeping rows: 0 (orphans in memory_vec cannot be counted without sqlite-vec).
CLEAN
```

| Exit | Last line | Meaning |
|---|---|---|
| 0 | `CLEAN` | `integrity_check` is `ok`, there are no foreign-key violations, and the schema version is the one this code expects. |
| 1 | `NOT CLEAN:` followed by one line per problem | A failed integrity check, a foreign-key violation (Izzy would refuse to start on one), or a different schema version. |
| 1 | `Storage check failed: <error>` | The file could not be opened or read. |
| 2 | `UsageError: Usage: bun tools/storage-check.ts <database-file> [--model <name>]` | Bad arguments. |

Pending embeddings, missing vector tables (`vector tables not created yet (the embedding worker creates them)`) and orphan bookkeeping rows are information, not a failure by themselves, except that an orphan bookkeeping row is also a foreign-key violation and so fails the check. The check never loads sqlite-vec, so it cannot count rows in `memory_vec` itself.

## Backup and restore (Time Machine only)

Time Machine is the only backup. It copies from a point-in-time snapshot of the volume, so the main file and its `-wal` file reach a backup as one consistent pair. The database directory is under `~/Library`, which Time Machine includes by default; do not exclude it. The restore rehearsal in "The trial period" proves once that both files really reach a backup.

What protects what:

| Threat | Protection |
|---|---|
| Process crash, power cut | WAL with a full disk flush per commit (`synchronous = FULL`, `fullfsync`). |
| A damaged file | `quick_check` and `foreign_key_check` at every start; Izzy refuses to start on failure. |
| A bad schema change | An automatic `VACUUM INTO` copy before the change. |
| Disk or machine loss, accidental deletion, a bug that damages rows | Time Machine. Recovery reaches back only as far as Time Machine keeps (hourly for a day, daily for a month, weekly after), and only while the backup disk is reachable. |

### Restore the whole file

1. Stop Izzy, and anything else that has the file open.
2. Move the current `isambard.sqlite`, `isambard.sqlite-wal` and `isambard.sqlite-shm` aside (do not delete them):
   ```sh
   STAMP=$(date +%Y%m%d-%H%M%S)
   for f in "$DB" "$DB-wal" "$DB-shm"; do [ -e "$f" ] && mv "$f" "$f.damaged-$STAMP"; done
   ```
3. In Time Machine, restore `isambard.sqlite` and, if the backup has it, `isambard.sqlite-wal`, both from the same backup. Do not restore `-shm`. A `-wal` file from the backup must come with the main file from the same backup; never mix a main file and a `-wal` file from different times.
4. Check the permissions (the directory `700`, the files `600`) and the content:
   ```sh
   chmod 700 "$(dirname "$DB")"
   chmod 600 "$DB" "$DB-wal" 2>/dev/null
   bun tools/storage-check.ts "$DB"
   /opt/homebrew/opt/sqlite3/bin/sqlite3 "$DB" "SELECT count(*) FROM memories;"
   ```
5. Start Izzy. At its first embedding pass the worker removes vector rows whose memory is gone and embeds every memory that differs from its stored embedding, so semantic search catches up on its own.

### Restore one memory

Use this to bring back a single memory that was deleted or overwritten. It is safe while Izzy runs.

1. Restore the backup copy into a scratch directory that you can write to. In Time Machine, select `isambard.sqlite` (and `isambard.sqlite-wal` if present) and choose "Restore to...", then pick the scratch directory. Make the directory private, because the script opens the backup copy read-only but SQLite still needs to create side files beside it:
   ```sh
   SCRATCH=$(mktemp -d)   # mode 0700
   ```
2. Run the script with the backup copy and the memory's path:
   ```sh
   bun scripts/restore-memory.ts "$SCRATCH/isambard.sqlite" /identity/example
   ```
3. Delete the scratch directory when you no longer need the backup copy.

The script copies the memory (content, content type, metadata, access counters, timestamps, expiry) and its tags into the live database in one transaction, under a new row id. It never overwrites: if the path already exists in the live database (even as an expired row that the hourly pass has not yet deleted), nothing changes and the script says so; delete the live memory first if you want the backup's version. It does not write a vector. The embedding worker embeds the restored memory at its next wake: the next memory write, or the next hourly expiry pass (see "Vectors").

A restored `/identity/` memory is not announced to a running Izzy, because the identity cache is only cleared by a memory-tool write. Restart Izzy, or have Izzy write the memory itself, if it must see the restored text immediately.

| Exit | Output (first line) | Meaning |
|---|---|---|
| 0 | `Restored <path> from <backup> into <live>: N tags, created <time>, updated <time>, expires <time or never>.` | Done. Further lines: a warning if the restored memory has already expired (the hourly pass deletes it again, so create it afresh instead), and `No vector was written. ...`. |
| 1 | `Memory <path> is not in the backup <file>; nothing was changed.` | The path is not in that backup. |
| 1 | `Memory <path> already exists in the live database <file>; nothing was changed. Delete it there first if you want the backup's version.` | The live database has the path. |
| 1 | `The backup <file> has schema version N, but this code expects M; nothing was changed. ...` | The backup is from a different schema version. Restore the whole file, or use the code version that wrote the backup. |
| 1 | `Cannot open the backup <file>: <error>` or a `Refusing to open the database ...` message | The backup cannot be read, or Izzy's live database fails its open checks (see "When Izzy refuses to start"). |
| 2 | `Usage: bun scripts/restore-memory.ts <backup-db-file> <memory-path>`, an `Invalid memory path ...` line, or `The backup and the live database are the same file: ...` | Bad arguments. |

The script closes both databases on every path. A failure writes nothing: the memory and its tags go in together or not at all.

## Vectors

Semantic search runs on two tables inside the same file: `memory_vec` (a sqlite-vec virtual table holding one 1,024-bit embedding per memory) and `memory_embeddings` (an ordinary table that records, for each embedded memory, the hash of the text that was embedded and the model). Vectors are derived data: the memories are the record, and every vector can be recomputed.

### What the embedding worker does

A memory is **pending** when it has no row in `memory_embeddings`, or its row holds a different content hash (the memory changed), or a different model (the configured model changed). Expired memories are never pending.

The worker runs in passes. A pass walks the pending memories in id order, 16 at a time, encodes each batch outside any write lock, and stores each vector with its bookkeeping row in one short transaction. Then it checks that the memory still has the hash that was embedded before it writes, so an edit that raced the pass is simply picked up by the next one. The first pass after Izzy starts also deletes vector rows whose memory no longer exists.

A pass starts at a **wake**. Wakes come from every memory write that changes content, and from the end of every expiry pass (at start, then hourly). A wake that arrives during a pass causes one more pass after it; passes never overlap.

At shutdown the worker finishes the batch in hand and closes the embedder before the database closes.

### Pending embeddings and failures

To see what is pending: `bun tools/storage-check.ts "$DB" --model <name>` prints `Pending embeddings for model "<name>": N`.

When some memories cannot be embedded (for example, the embedder throws on a particular text), the worker splits the failing batch in half, again and again, until it has isolated the single memories that fail. It then writes one error log line for the whole pass:

```
Some memories failed to embed; they stay pending until the next wake
```

The line carries `failed` (how many), `firstIds` (the first ten memory ids), and `error` (the first error message). Failed memories stay pending and are tried again at the next wake. Nothing else is held back: the memories that embedded fine are stored.

A persistently broken embedder has a price. Splitting costs about two encode calls for every pending memory at each wake, and wakes come with every content-changing memory write and every hour. If the log shows this line on every pass, fix the embedder (see below) rather than waiting.

### "semantic search and embedding disabled for this session"

At start, Izzy loads the sqlite-vec extension into the database connection and creates the two vector tables if they are missing. If either step fails, Izzy logs one of

```
sqlite-vec failed to load — semantic search and embedding disabled for this session
sqlite-vec setup failed — semantic search and embedding disabled for this session
```

and carries on. Every other store works normally. Until the next start, the embedding worker does not run, the `semantic_search` tool is not offered, and memory deletes and the expiry pass skip the vector statements (vector rows then become orphans, which the first pass of the next healthy start removes). The usual cause of a load failure is that Homebrew's SQLite is not installed, so Bun's default library cannot load extensions. Install it (`brew install sqlite`) and restart Izzy.

A separate line, `Embedder load failed — vector indexing disabled for this session`, means that the embedding model failed to load. Izzy still creates the vector tables, so deletes keep them tidy, but nothing is embedded and search is off until the next start. The line's `error` field says why.

Vector indexing is switched off on purpose with `VECTOR_INDEX_ENABLED=false`.

### Rebuild all vectors

The worker already repairs ordinary drift (for example after you restore an older file), so a full rebuild is rarely needed. To rebuild every vector deliberately, for example because you suspect the vector table is wrong, clear the bookkeeping table. That makes every memory pending again, and the worker re-embeds each one, replacing the old vector as it goes. Search does not return a pending memory, so search is incomplete while the rebuild runs.

1. With Izzy running or stopped, clear the bookkeeping (a one-statement write; `.timeout` makes the shell wait for Izzy's lock instead of failing at once):
   ```sh
   /opt/homebrew/opt/sqlite3/bin/sqlite3 -cmd ".timeout 5000" "$DB" "DELETE FROM memory_embeddings;"
   ```
2. Trigger a pass. A running Izzy starts one at its next wake (the next memory write, or the next hourly expiry pass, whichever comes first). To start it at once, restart Izzy: the expiry job's first pass at start ends with a wake.
3. Watch the progress:
   ```sh
   bun tools/storage-check.ts "$DB" --model <name>
   ```
   The pending count falls to 0 when the rebuild is done. A rebuild embeds every memory once.

Changing `VECTOR_INDEX_MODEL_SLUG` or `VECTOR_INDEX_MODEL_QUANT` does the same without clearing anything: the new model name differs from the stored one, so every memory becomes pending and is re-embedded.

There is no operator command that drops the vector tables themselves. (`dropVecTables` exists in `src/storage/memory-vec-store/vec-tables.ts` but nothing calls it.) Clearing `memory_embeddings` is the supported rebuild.

## Expiry

The expiry job deletes rows whose `expires_at` has passed, in seven tables: `session_journal`, `outbox`, `allowlist_sagas`, `approved_actions`, `approved_action_admin_pings`, `bsky_rejections` and `memories`. It runs once when Izzy starts and then every hour (the timer does not keep an idle process alive). The first pass runs before anything can drain the outbox or send an approved action, so nothing that has expired is delivered at start.

- Each table is its own transaction. If one table's delete fails, the log says `Expiry job could not delete expired rows; continuing with the other tables` and the pass carries on.
- Expired outbox rows are deleted through the outbox's own code, which logs each expired item. Izzy is not told that such a message was dropped (issue #147).
- Expired memories lose their vector row in the same transaction.
- Each completed pass logs `Expiry pass complete` with the rows deleted per table, then wakes the embedding worker.
- Reads of memories also ignore an expired row, so a memory disappears exactly on time, not at the next pass. Other tables depend on the job.

## Shutdown

Stopping Izzy (Ctrl-C or `SIGTERM`) runs the shutdown steps in order, each finishing before the next starts:

1. The producers stop: session start-up, the reconnection loops, the Bluesky DM poller, the outbox drainer, the approved-action executor and outcome reporter, the notification subscriptions, the browser, the email listener. The drainer, executor, reporter and email listener each finish the item in hand and record its outcome first.
2. The Discord bot and the sessions shut down.
3. Pending session-journal writes finish.
4. `storage` closes: the expiry job stops, the embedding worker finishes its batch and closes the embedder, and the database closes last.
5. The health registry stops.

A hard exit backs this up. If shutdown has not finished `session.shutdownDeadlineMs` (default 120 seconds) plus 10 seconds after it began, the process exits with code 1. The default send timeout for an approved outbound action is 120 seconds, so a hung send ends by its own timeout before the forced exit falls due.

Known gaps (issue #219): a few producers do not yet wait for work that is already in flight, so after the database closes they may try to write. The write then fails closed and is logged, but its result is lost (for example a delivery marker), so that work may repeat after the next start. The producers are the Bluesky DM poller, the perch driver, the Discord interaction handlers, `sendDiscordMessage` and the conductor's last journal entries. Nothing is corrupted.

## Marking a well-known Discord channel

`scripts/mark-well-known-channels.ts` records which channel plays a well-known role (`general`, `catch-up`, `perch-time`, `fallback`). It writes to the live database (the path comes from `ISAMBARD_DB_PATH` or the default), never creates a file, and is safe while Izzy runs.

```sh
bun run scripts/mark-well-known-channels.ts <channelId> <guildId> <type>
```

A role has one holder, so marking a channel takes the role from the previous holder. A channel that is already stored keeps its mute setting. A running Izzy keeps its cached copy of the channels until the channel registry's cache is next warmed (at start, or after a Discord reconnect).

| Exit | Output | Meaning |
|---|---|---|
| 0 | `Marked channel <id> (guild <id>) as the <type> channel` | Done. |
| 1 | `Refusing to open the database ...` (see "When Izzy refuses to start") or `Unexpected error: ...` | The database could not be opened or the write failed. Nothing changed. |
| 2 | the usage text, `Invalid type: <type>. Must be one of: ...`, or `Invalid channel or guild ID: ...` | Bad arguments. |

## Migration from DynamoDB

> **This whole section, `tools/migrate-dynamodb-to-sqlite.ts` and `tools/migrate/` are deleted together in the release after the DynamoDB table is deleted.** When that release lands, remove this section too. The tool's own reference is [tools/migrate/README.md](../tools/migrate/README.md); this section is the operator's procedure around it.

The migration reads the old DynamoDB table and builds the SQLite file. It only reads DynamoDB: nothing in the table changes, so the old build stays a working fallback for as long as the table exists.

Values used below:

```sh
T=isambard-craig-IsambardMemoryTable-daavwkno
DIR="$HOME/Library/Application Support/Isambard"
```

Region `us-west-2`, AWS profile `sdk`. Use `/opt/homebrew/bin/aws` (the `aws` shell alias goes through the 1Password plugin and breaks the profile's credential process).

### Read capacity

The table is provisioned at 5 read units and 2 write units (the free tier). A consistent scan of about 7,200 read units would take about 25 minutes at that rate, so raise the read capacity for every run (rehearsal or cutover) and put it back afterwards. At 250 read units a consistent scan takes about 30 seconds, and an hour at that setting costs about three cents. Only the base table changes; the two indexes are not scanned.

Before a run, or a series of runs on one day:

```sh
AWS_PROFILE=sdk /opt/homebrew/bin/aws --region us-west-2 dynamodb update-table --table-name "$T" --provisioned-throughput ReadCapacityUnits=250,WriteCapacityUnits=2
AWS_PROFILE=sdk /opt/homebrew/bin/aws --region us-west-2 dynamodb wait table-exists --table-name "$T"
AWS_PROFILE=sdk /opt/homebrew/bin/aws --region us-west-2 dynamodb describe-table --table-name "$T" --query 'Table.[TableStatus,ProvisionedThroughput.ReadCapacityUnits]'
```

The last command should show `ACTIVE` and `250`. Run the tool with `--read-units-per-second 225`.

After the last run of the day, put it back and confirm:

```sh
AWS_PROFILE=sdk /opt/homebrew/bin/aws --region us-west-2 dynamodb update-table --table-name "$T" --provisioned-throughput ReadCapacityUnits=5,WriteCapacityUnits=2
AWS_PROFILE=sdk /opt/homebrew/bin/aws --region us-west-2 dynamodb wait table-exists --table-name "$T"
AWS_PROFILE=sdk /opt/homebrew/bin/aws --region us-west-2 dynamodb describe-table --table-name "$T" --query 'Table.[TableStatus,ProvisionedThroughput.ReadCapacityUnits]'
```

Expect `ACTIVE` and `5`. DynamoDB limits how often capacity can be lowered (four times a day, then once an hour), so lower it once, after the last run, and not between retries. The table must sit at 5 read units while idle.

### Rehearsal

A rehearsal runs the whole tool into temporary files. It is a diagnostic, not a proof: Izzy is still running, so a message queued in the outbox at that moment makes the run stop, and you simply run it again. Raise the read capacity first, then:

```sh
AWS_PROFILE=sdk bun tools/migrate-dynamodb-to-sqlite.ts --table "$T" --region us-west-2 \
  --out "$TMPDIR/rehearsal.sqlite" --export "$TMPDIR/rehearsal.jsonl" --read-units-per-second 225
```

Read the report's normalisation lists. The first rehearsal is expected to stop on one leftover session-resume row for a role the code does not know; the message gives its key. Delete that one row from DynamoDB yourself (nothing reads it), and rehearse again. This is the only write to DynamoDB in the whole procedure. Expect exit 0, about 11,990 memories, about 34,400 tag pairs, 0 rejects, 72 skipped `SEGMENT` rows (figures from the table on 2026-12-01).

Delete the output files afterwards: the database (and any `-wal`/`-shm`), the export, and `<export>.rejects.jsonl`. The export and rejects files hold raw rows, including calendar passwords; they are created with mode `0600`.

### Cutover (Izzy is offline for about 10 minutes)

1. Tag the commit that `running/` runs today, so you can go back: `git tag pre-sqlite <that commit>`.
2. Let the outbox drain (Discord online, nothing queued), then stop Izzy cleanly so the journal and resume writes are flushed. Confirm that no stacked instance is running and that nobody is running `scripts/mark-well-known-channels.ts`.
3. Raise the read capacity (above). Export, build and verify with consistent reads:
   ```sh
   AWS_PROFILE=sdk bun tools/migrate-dynamodb-to-sqlite.ts --table "$T" --region us-west-2 --consistent \
     --out "$DIR/isambard.sqlite" --export "$DIR/dynamodb-export.jsonl" --read-units-per-second 225
   ```
   Exit 0 and the last line `VERIFIED (exit code 0)` mean it worked. Any other exit (1 or 3) means do not deploy; see the verdict table in [tools/migrate/README.md](../tools/migrate/README.md).
4. An independent look:
   ```sh
   bun tools/storage-check.ts "$DIR/isambard.sqlite"
   /opt/homebrew/opt/sqlite3/bin/sqlite3 "$DIR/isambard.sqlite" "SELECT namespace, count(*) FROM memories GROUP BY 1; SELECT count(*) FROM memory_tags; SELECT count(*) FROM contacts; SELECT count(*) FROM session_journal;"
   ```
5. Only if step 3 exited 0: deploy the SQLite release to `running/` and start Izzy (still through `sst shell`, which now supplies only the secrets).
6. Smoke test in Discord: view a known memory, list tags, store and delete a memory, run a semantic search, look up a contact, send a message that goes through the outbox, run `/calendar list`. Semantic search is empty until the worker has embedded something: store a memory, wait a few seconds, then search for it.
7. Lower the read capacity back to 5 (above).

The export and rejects files hold raw rows, including calendar passwords (mode `0600`). Delete them when you no longer want a pre-cutover reference.

### Abort, before step 5

Delete the files that this attempt created (`isambard.sqlite`, its `-wal` and `-shm`, the export and rejects files; the tool refuses to write over an existing file, and a refusal is not a reason to delete the file it refused), set the read capacity back to 5, and start Izzy on the old version. DynamoDB has not changed, because the tool only reads.

### The trial period: checking and going back

Between cutover and table deletion, DynamoDB is exactly as the old build left it, SST still supplies the secrets, and the old build still starts with the old command. The trial ends when the checklist below is ticked, not after a number of days.

**Going back** (about five minutes): stop Izzy, put the `pre-sqlite` commit back in `running/`, move `isambard.sqlite` and its side files aside, start Izzy. What it means:

- Everything Izzy wrote to SQLite since cutover is discarded: memories, journal, contacts, approvals.
- To the old build it looks as if Izzy had been offline since the cutover. Its saved reading positions (Discord inbox, Bluesky notifications, DMs and feeds) are from that moment, so Izzy reads those messages again and may answer some of them a second time on Discord. Outbound Bluesky and email still need your approval, so a duplicate there cannot go out unseen.
- One case could send something twice without asking: an outbound action that was approved but not yet sent at cutover, then sent under SQLite. The migration's preflight refuses to run while any approved action is in state `approved` or `sending`, just as it refuses a non-empty outbox, so this should not arise.

**Trying again** after a fix is a fresh cutover from DynamoDB: the same commands, into an empty file. No merge of the discarded SQLite data is attempted.

**Fixing forward** is the normal answer for a small defect: fix, deploy, continue on SQLite. Going back is for a defect that damages data or cannot be fixed quickly.

### Ready-to-delete checklist

Tick every line before you delete the table:

1. Each store has been used for real on SQLite at least once: store, update, delete and search a memory by tag, time and meaning; add and look up a contact; run one allowlist request to the end; approve and send one outbound action; reject one Bluesky draft; add and remove a calendar; mute and unmute a channel; one perch session; one message through the outbox.
2. Izzy has been restarted and has resumed both sessions.
3. The hourly expiry job has run and removed something (the activity log gives it work within a day), and the outbox expiry log line has been seen or the path tested.
4. The embedding worker reports nothing pending: `bun tools/storage-check.ts "$DB" --model <name>` shows `Pending embeddings ...: 0`.
5. `bun tools/storage-check.ts "$DB"` ends with `CLEAN`.
6. No storage error in Izzy's log since the last deploy.
7. The Time Machine restore rehearsal has passed: after the first Time Machine backup that follows cutover, restore `isambard.sqlite` and its `-wal` into a temporary directory and confirm with `sqlite3` (and `bun tools/storage-check.ts`) that a memory you stored after cutover is in it.
8. The table's read capacity is back at 5.

### Deleting the table

Only after the checklist is ticked, and only once nothing reads SST any more. Deleting the stage also deletes the SST secrets that Izzy still reads at start, so the secrets have to move off SST first (a separate change that is not part of the SQLite release). Then, from the repository root:

```sh
AWS_PROFILE=sdk bunx sst remove --stage craig
```

This deletes what the stage declares: the table, its two indexes and its point-in-time recovery. Stage `craig` has removal policy `remove`, so the deletion is real and immediate; there is no purge step. Afterwards check what SST may have left (the stage's stored secrets with `AWS_PROFILE=sdk bunx sst secret list --stage craig`, SST's own shared bootstrap resources in the account, and a system backup that AWS can keep for a while after deleting a table that had point-in-time recovery).
