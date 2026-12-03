# DynamoDB → SQLite migration

One command scans the DynamoDB base table, writes a lossless export, builds the SQLite file, checks it against the export with an independent verifier, then reads it through the application backends. The builder and the SQL verifier share no decoding or mapping code: the builder (`builder/`, with the legacy readers in `legacy/`) decodes each row with the production schemas and writes it; the verifier (`verify/`) reads the typed JSON export with its own small reader and compares it with plain SQL.

The procedure around the tool (read capacity, rehearsal, cutover, going back, table deletion) is in [docs/storage-operations.md](../../docs/storage-operations.md). This tool and that section are deleted together.

```sh
bun tools/migrate-dynamodb-to-sqlite.ts --table "$TABLE" --region "$REGION" \
  --out "$OUT" --export "$EXPORT" --read-units-per-second "$READ_RATE" --consistent
```

`--read-units-per-second` must be a number from 0.1 to 10000 inclusive (anything else is refused with that range in the error), so the pause after a page of up to about 256 read units is always a finite delay a timer can hold.

Use the AWS SDK's normal credential chain with permission to scan the named table. Omit `--consistent` for eventual reads during rehearsal; a cutover run must use it. Even a strongly consistent Scan is not a point-in-time snapshot. The cutoff for expiry (T0) is the completion time of the last page, not the scan's start time; the build and the verifier both use it.

`--out` and `--export` are resolved to absolute paths before anything is checked or opened. `--out` must be a plain filesystem path: `:memory:` and any `file:` URI are refused, because SQLite would open them in memory or by URI and the report would name a file that was never written. The export path must not be `<out>-wal`, `<out>-shm` or `<out>-journal`, and the run refuses to start when any of those three files already exists beside `--out`.

## Exit codes and verdicts

| Exit code | Verdict line | Meaning |
|---|---|---|
| 0 | `VERIFIED (exit code 0)` | Both verification passes passed and the verification connection closed cleanly. Deploy only if this was the cutover run with `--consistent` after Izzy was stopped. |
| 1 | `NOT BUILT: …` | Failure before or during the build: invalid arguments (the report starts `Migration failed:` and names the problem), a scan or file error, rejects, a failed preflight check, no SQLite library could be selected, or the output could not be created or failed to build. Nothing usable was written to `--out`. |
| 1 | `BUILT BUT NOT CLOSED CLEANLY AND NOT VERIFIED (exit code 1)` | The build committed but closing the database failed; the file holds every row but is unverified. Do not use it. |
| 3 | `BUILT BUT NOT VERIFIED (exit code 3)` | The file was built and closed, but verification did not pass; the lines above the verdict say why. Do not deploy the file. |

Without `--consistent`, a verified run still exits 0, but the report prints `NOT A CUTOVER CANDIDATE: the scan did not use --consistent; a cutover run must.` immediately after the `VERIFIED` line.

There is no separate usage exit code: invalid arguments exit 1.

**What `VERIFIED` proves.** The scan completed with no rejects, preflight passed, and the build committed and closed cleanly. On reopening read-only, the independent verifier found every expected SQL row with equal values and no extras. It checked the schema, integrity, foreign keys, memory id order, all four normalisation lists, and the export line count. Then the application backends returned matching values for every live memory path, contact, contact identifier and operational-state key at T0, and the read-only connection closed cleanly. **What it does not prove:** that the Scan was a snapshot or that nobody wrote to DynamoDB during or after it. Exit 0 on a rehearsal is not permission to deploy.

**`BUILT BUT NOT VERIFIED`** follows one or more of these lines:
- `Verification could not open <out> read-only: …`: no comparison was made; the file may be missing or unreadable.
- `Verification failed: the export has N lines but the scan wrote M`: the export file was shortened or lengthened after the scan wrote it (a removed derived line, such as a tag counter, would not otherwise be noticed, because derived rows are only compared for information).
- `Verification could not complete: the verifier stopped with an error …`: the error text is not printed, as it may hold exported values.
- `Verification failed: the independent comparison found N differences`: the differences are listed above the verdict (see the report section).
- `Verification failed: the builder and the verifier disagree on a normalisation list`: the two halves read the legacy rows differently; the memories each one alone named are listed. This is a defect in one of the halves, even when the comparison found no difference.
- `Backend read-back failed: found N differences`: the independent SQL comparison passed, but one or more backend results did not match. If the backend throws instead, the error text is not printed and the difference count is unavailable.
- `Closing the verification connection failed: …`.

## Preflight

Preflight checks fail the run (exit 1) and are listed in the report. `outbox-not-empty` and `approval-in-flight` look at every decoded row, expired or not, because the running program ignores the TTL when it dequeues the outbox or lists approved actions. `allowlist-index-mismatch` compares the ids in the `PERSON#ALLOWLIST` index row, which is what the running program trusts, with the per-person rows. A memory's partition and sort keys must spell its `path`, or it is a reject. Its `GSI1PK` and `GSI1SK` are a derived DynamoDB index, not data, and the production reader ignores them, so real old rows can hold the earlier format (`PATH#<path>` / `CREATED#<time>`) or stale `LAYER#` / `UPDATED#` values: they must be present and be strings (the production reader skips a row without them, so an absent one is a reject, as is a wrong type), and when they differ from what production writes today for the path and `updatedAt` the memory is not refused but listed in the fourth normalisation list (builder `staleIndexKeys`, verifier `staleIndexKeys`; legacy keys only, migrated memories only) and migrates like any other.

## The build

The build runs only when there are no rejects and every preflight check passes; otherwise nothing is written to `--out` and the report says so. It first selects the SQLite library as the application does (`selectSqliteLibrary`: Homebrew's library when it is installed), then creates `--out` exclusively (it never writes over an existing path), with mode `0600`, creating its parent directory with mode `0700` if needed, and gives it the production schema through the shared `openDatabase`, which refuses a directory that other users can read. Every live row is then written in one transaction, store by store as the builder maps it (`builder/`). Before the first insert the build requires, inside the transaction, that every production table exists and is empty; otherwise it refuses and names the table. Any row that cannot be represented (a constraint failure, a duplicate key including two journal rows with the same legacy keys, an allowlist person with no contact, a session-resume role the code does not know, any outbox row, a memory path whose generated `dir` or `namespace` column differs from what the production key generator derives) stops the build with an error naming the store and the legacy keys, and the whole transaction rolls back. A memory path containing a NUL character, which SQLite's generated columns cannot represent, does not reach the build: the production path schema refuses it, so a normally keyed row with such a path is a reject and the run stops before the build. The builder's generated-column check is only a backstop. The tool never deletes a file; the next run refuses any path that already exists, so use fresh paths for every attempt.

The report tells the build failures apart, and never claims a rollback that did not happen:

- `SQLite output could not be created`: nothing was built. If the failure happened after this run reserved the file, an empty file exists at the output path; if the path existed before, this run did not touch it. Inspect it before removing anything and use a fresh path for the next attempt. When the shared opener refused the output's directory or file because other users can read it, the report adds what to do: create a private directory (mode `0700`, for example with `mktemp -d`) and use fresh file names in it for both `--out` and `--export`; the restore procedure the opener's error mentions is for the application's live database, not for a migration. Exit 1.
- `SQLite build FAILED`, in one of three forms: refused before it wrote anything (the schema version, foreign keys off, a missing or non-empty table); failed inside its transaction, which rolled back; or failed and rolling back failed too (`TransactionRollbackFailedError`), in which case the state of the file is unknown and it must not be used. In the first two the output holds at most the empty schema and no migrated rows. If closing the database then failed too, an extra line says so. Exit 1.
- `SQLite build COMMITTED, BUT CLOSING THE DATABASE FAILED`: the file holds every migrated row but was not closed cleanly and was never verified; do not use it. Exit 1.

Fixed insert orders make the result independent of the scan order: **memory ids follow `createdAt`, then `path`, compared as plain code-unit text, and that order is a contract** (production orders and pages memories with equal timestamps by `id`), which the verifier checks on its own; journal ids follow the legacy sort key (`<ISO time>#<sequence>`, in code-unit order, which is DynamoDB's, so `1000000` sorts before `999999`), then the role, so entries of one role keep their legacy order. Tags are lower-cased and de-duplicated. The vector tables are not created: the embedding worker creates and fills them after cutover.

## The verification

Only a build that committed and closed cleanly is verified. The command re-opens `--out` read-only through the shared `openDatabaseReadOnly`, streams the export file it wrote line by line into `verifyDatabase` (`verify/verify.ts`) with the scan's cutoff, then compares the builder's and the verifier's normalisation lists; the verification and that comparison share one `try`, and the connection closes in its `finally` on every path, with `close(true)`, so a database that cannot be closed cleanly is reported (the build connection is closed the same way). `VerifyResult.linesRead` counts every export line consumed, readable or not; the command requires it to equal the number of lines the scan wrote to the export (scanned items minus the `SEGMENT` rows the export omits), because a derived line removed from the export would otherwise go unnoticed. In one SQLite read transaction the verifier checks the schema version and object definitions against a fresh production schema, export-to-table equality (including generated columns, child rows and per-role journal order), the memory id order, `integrity_check` and `foreign_key_check`. **The memory id rule**: the memory paths read `ORDER BY id` must equal the expected live memories sorted by (`createdAt`, then `path`), compared as plain code-unit text and computed by the verifier from the export alone, and every id must be a positive integer; no particular or consecutive numbers are required. A violation is a difference on store `memory`, table `memories`, column `id`, naming the legacy keys of the first memory out of place (a non-positive or non-integer id names the memory that carries it). It requires an empty outbox in both the export and the database and rejects exported actions in `approved` or `sending`, regardless of expiry. A `SEGMENT` line, if present, is counted and skipped; the export holds none, and the scan's count is the one reported.

The backend read-back runs only when that comparison, the line count, and the normalisation lists all agree. It uses the same read-only connection with its clock fixed at T0. Memory `get` checks expiry at T0 but does not return the stored expiry; the SQL pass compares the exact expiry. Contact `getContact` and `resolveIdentifier` check full profiles, including ordered identifiers and optional fields. Operational-state `read` checks the decoded value and validity (using the integration schema for recognised keys); the SQL pass compares verbatim content, including invalid JSON. Neither pass starts an expiry job or an embedding worker, or loads sqlite-vec.

## The report

After the scan counts, rejects and preflight lines, a built run's report has:

- **Builder**: rows inserted per table; the derived legacy rows compared with the rows that replace them (information only; the legacy tag-row and tag-counter counts are of the whole scan, expired rows included, and the new distinct-tag count is of permanent memories only, as the production tag counts are); and the builder's four normalisation lists by legacy keys: memories whose tags change case; memories whose access stats read back differently, with the reason (`invalid-stored-value`, `only-last-accessed` or `zero-count-without-last-accessed`; a valid positive count with no timestamp reads back as stored and is not listed); and memories whose legacy `contentPreview` was absent or differs from the first 100 characters of the content, which is what the new store derives (no preview is migrated); and memories whose legacy `GSI1PK`/`GSI1SK` are not the current format (`staleIndexKeys`).
- **Scan line**: `DynamoDB scan: … read units; the scan, the export, decoding and preflight took N ms; consistent reads: yes` (or `no`); the time covers all four, not the scan alone.
- **Verifier**: per store, exported items, expired items skipped, and expected, found and matched **SQL rows** (a calendar registration with two servers is one exported item but at least three expected rows); `differenceCount` (uncapped) and up to 100 differences, each naming the store, table, legacy keys and column, with text and composite values shown only as byte length and a SHA-256 prefix and a schema difference naming the object, not its SQL; the verifier's own derived-row comparison (information only); and the verifier's four normalisation lists (`tagCaseChanges`, `accessNormalisations` with the verifier's reasons, `previewChanges`, `staleIndexKeys`). All four lists cover migrated (unexpired) memories only, as the builder's do.
- **Agreement**: the builder's and the verifier's lists compared as sets of legacy keys.
- **Backend read-back**: reads and matches per store (contact identifiers counted separately), the total number of differences, and up to 100 redacted differences. Then the report gives any failure reasons and its verdict.

Failure verdicts name the files the run may have left on disk (the tool deletes none of them): the export, the rejects file and, for a run that reached the database, the database and its `-wal` and `-shm` side files. If the final report cannot be written (the output is closed or full), the command keeps the exit code its outcome earned and tries to print the verdict, files and exit code in a short fallback.

Normalisations are reported, not refused: tags are lower-cased and malformed access counters are stored as the reader treats them.

## Files and privacy

Use fresh paths in a private directory (mode `0700`). The export and rejects files are opened before the scan; their directory is created with mode `0700` when missing, as the `--out` directory is. The command creates every file exclusively with mode `0600` and deletes nothing, even on failure; a failed run may leave a partial export, so use fresh paths for the next attempt.

- `--out`: the SQLite database. With Homebrew's library a database it closed has no `-wal` or `-shm` side file, and the read-only verification creates `<out>-wal` and `<out>-shm` beside it; delete them with the file when abandoning an attempt.
- `--export`: DynamoDB JSON Lines of every scanned item except the obsolete Discord message-cache `SEGMENT` rows, with numbers as strings and binary attributes as base64; it includes expired, derived and rejected rows.
- `<export>.rejects.jsonl`: reasons, typed keys and the original typed rows.

The export and rejects files hold raw rows, including calendar passwords. The report prints no stored text value, but it does print legacy keys, which can include contact email addresses (`CONTACT_LOOKUP#email#…`) and other identifiers, numeric and boolean values (in differences), schema object names, and the text of build, open and close errors. Text values in differences appear only as a length and a hash prefix. Keep the report, the export and the rejects file private.

## Dry run of the new build

```sh
bun --no-env-file tools/dry-run.ts /path/to/rehearsal.sqlite [--model-timeout-minutes <n>]
bun --no-env-file tools/dry-run.ts /path/to/staged.sqlite --inventory-only
```

Use a closed, checkpointed SQLite file outside the protected live directories. Both modes run in a macOS network-denied child with no service credentials or `.env` loading. They refuse protected paths, the configured live database path, multiply linked files, and nonempty `-wal` or `-journal` files. Only the database is copied, into a private temporary directory. The tool prints the directory and keeps it for inspection; keep the copy and report private. Never install the copy.

Both modes refuse any outbox rows or `approved`/`sending` actions before expiry can remove evidence. They then run one production expiry pass on the copy and preview outbound candidates and session recovery. Candidates are not predictions of sends; groups may overlap. Discord, sessions and the application lifecycle do not start in this dry run; integration tests and the cutover smoke test cover them. A successful rehearsal is neither migration verification nor evidence of a successful live resume or delivery.

Run the full rehearsal with vectors on. It checks production reads and context assembly, waits for the configured local model to finish embedding live memories, checks orphan vectors, exercises one vector query, and runs `storage-check` on the closed copy. No downloads are allowed. The embedding timeout defaults to 30 minutes. At cutover, run `--inventory-only` on a copy of the staged file before Izzy starts: pass the original staged file to the command and let it make the copy. Inventory skips the exhaustive read probes, context and vectors; it does not test vector cleanup.

| Exit | Verdict | Meaning |
| --- | --- | --- |
| 0 | `DRY RUN PASSED` | Full offline rehearsal succeeded, including vectors and a `CLEAN` storage check after close. |
| 0 | `DRY RUN PASSED (vectors not tested)` | Full offline rehearsal succeeded with `VECTOR_INDEX_ENABLED=false`. |
| 0 | `INVENTORY CLEAR` | Quick inventory succeeded and found no outbound candidates requiring review. |
| 1 | `DRY RUN FAILED` / `INVENTORY FAILED` | Hard failure; the verdict names the stage and reason. |
| 2 | Usage | Invalid arguments. |
| 3 | `OPERATOR REVIEW` | Inspect the named candidates in the retained copy and make an explicit decision on each before starting Izzy. Not a hard failure, but not permission to proceed unattended. |

## Check a SQLite file without the export

`bun tools/storage-check.ts <database-file> [--model <name>]` opens an **existing** file read-only and reports its schema version, `integrity_check`, `foreign_key_check` and ordinary table row counts. It selects the SQLite library as the application and the migration command do, before opening the file. This matters: a database closed by Homebrew's library has no `-wal` or `-shm` side files, and Apple's default library then cannot read it read-only (`unable to open database file` on the first query); Homebrew's library can, and creates the two side files.

If `memory_embeddings` exists, the check reports how many live memories lack a bookkeeping row for both the current content hash and the model. Pass `--model` with the active model name (including its quantization, as used by the worker). Without it, the command says the active model was not given and reports pending work for each distinct stored model, if any. It also counts orphan bookkeeping rows (rows whose memory no longer exists), but cannot count orphans in `memory_vec` itself: it never loads sqlite-vec or queries that table or its shadow tables. If the bookkeeping table is absent, the report says the embedding worker has not created the vector tables yet.

Exit 0 means the expected schema version, integrity and foreign-key checks passed. Any foreign-key violation, including an orphan `memory_embeddings` row, makes the verdict `NOT CLEAN` (exit 1), because the application's startup check refuses such a file. Missing vector tables and pending work are informational. Exit 1 means a file or check error or a failed integrity, foreign-key or version check. Exit 2 means invalid arguments. A clean health check alone does **not** prove that any source data was migrated or that the vector index is complete; use the worker's report to confirm the active model is caught up.
