# DynamoDB → SQLite migration

One command scans the DynamoDB base table, writes a lossless export, builds the SQLite file and then checks the built file against the export with an independent verifier (design §8.2 steps 1–6). The builder and the verifier share no code: the builder (`builder/`, with the legacy readers in `legacy/`) decodes each row with the production schemas and writes it; the verifier (`verify/`) reads the typed JSON export with its own small reader and compares it with plain SQL. Only `cli.ts` and `report.ts` know both.

```sh
bun tools/migrate-dynamodb-to-sqlite.ts --table "$TABLE" --region "$REGION" \
  --out "$OUT" --export "$EXPORT" --read-units-per-second "$READ_RATE" --consistent
```

Use the AWS SDK's normal credential chain with permission to scan the named table. Omit `--consistent` for eventual reads. Even a strongly consistent Scan is not a point-in-time snapshot. The cutoff for expiry (T0) is the completion time of the last page, not the scan's start time; the build and the verifier both use it.

`--out` and `--export` are resolved to absolute paths before anything is checked or opened. `--out` must be a plain filesystem path: `:memory:` and any `file:` URI are refused, because SQLite would open them in memory or by URI and the report would name a file that was never written. The export path must not be `<out>-wal`, `<out>-shm` or `<out>-journal`, and the run refuses to start when any of those three files already exists beside `--out`.

## Exit codes and verdicts

| Exit code | Last line of the report | Meaning |
|---|---|---|
| 0 | — | Not returned by this version. Design §8.2 step 6 allows exit 0 only if step 5 passed, and step 5 includes reading every memory path, contact and operational-state key back through the application's own store code with the clock at T0; that backend read-back is not implemented yet. |
| 1 | `NOT BUILT: …` | Failure before or during the build: invalid arguments (the report starts `Migration failed:` and names the problem), a scan or file error, rejects, a failed preflight check, no SQLite library could be selected, or the output could not be created or failed to build. Nothing usable was written to `--out`. |
| 1 | `BUILT BUT NOT CLOSED CLEANLY AND NOT VERIFIED (exit code 1)` | The build committed but closing the database failed; the file holds every row but is unverified. Do not use it. |
| 3 | `VERIFIED BY INDEPENDENT COMPARISON; BACKEND READ-BACK PENDING (exit code 3)` | Everything this version can check passed (see below). Do not deploy the file: the backend read-back is still missing. |
| 3 | `BUILT BUT NOT VERIFIED (exit code 3)` | The file was built and closed, but verification did not pass; the lines above the verdict say why. Do not deploy the file. |

There is no separate usage exit code: invalid arguments exit 1.

**What `VERIFIED BY INDEPENDENT COMPARISON; BACKEND READ-BACK PENDING` proves.** The scan completed; every scanned row decoded with its store's production schema (no rejects); every preflight check passed; the build committed in one transaction and the file closed cleanly; the file, re-opened read-only, was compared with the export it came from by the independent verifier, at the scan's cutoff, and every expected SQL row was found with equal values and no other row exists, the schema objects and version equal a fresh production schema, and `integrity_check` and `foreign_key_check` are clean; and the builder and the verifier, each on its own, named the same memories in all three normalisation lists. **What it does not prove**: that the application's own store code reads every memory, contact and operational-state key back as the same domain value (the backend read-back of design §8.2 step 5), and that nothing changed in DynamoDB after the scan.

**`BUILT BUT NOT VERIFIED`** follows one or more of these lines:
- `Verification could not open <out> read-only: …`: nothing was compared.
- `Verification could not complete: the verifier stopped with an error …`: the error text is not printed, as it may hold exported values.
- `Verification failed: the independent comparison found N differences`: the differences are listed above the verdict (see the report section).
- `Verification failed: the builder and the verifier disagree on a normalisation list`: the two halves read the legacy rows differently; the memories each one alone named are listed. This is a defect in one of the halves, even when the comparison found no difference.
- `Closing the verification connection failed: …`.

## Preflight

Preflight checks fail the run (exit 1) and are listed in the report. `outbox-not-empty` and `approval-in-flight` look at every decoded row, expired or not, because the running program ignores the TTL when it dequeues the outbox or lists approved actions. `allowlist-index-mismatch` compares the ids in the `PERSON#ALLOWLIST` index row, which is what the running program trusts, with the per-person rows. A memory whose time-index keys (`GSI1PK`, `GSI1SK`) are not the ones production derives from its path and `updatedAt` is a reject.

## The build

The build runs only when there are no rejects and every preflight check passes; otherwise nothing is written to `--out` and the report says so. It first selects the SQLite library as the application does (`selectSqliteLibrary`: Homebrew's library when it is installed), then creates `--out` exclusively (it never writes over an existing path), with mode `0600`, creating its parent directory with mode `0700` if needed, and gives it the production schema through the shared `openDatabase`, which refuses a directory that other users can read. Every live row is then written in one transaction, store by store as design §5 maps it. Before the first insert the build requires, inside the transaction, that every production table exists and is empty; otherwise it refuses and names the table. Any row that cannot be represented (a constraint failure, a duplicate key including two journal rows with the same legacy keys, an allowlist person with no contact, a session-resume role the code does not know, any outbox row, a memory path whose generated `dir` or `namespace` column differs from what the production key generator derives, as a path containing a NUL character does) stops the build with an error naming the store and the legacy keys, and the whole transaction rolls back. The tool never deletes a file; delete the output, with the export and rejects files, before the next attempt.

The report tells three build failures apart:

- `SQLite output could not be created`: nothing was built, and a file may exist at the output path (it may have been there already, or been created empty before the failure); inspect it and delete it. Exit 1.
- `SQLite build FAILED`: the build rolled back, so the output holds at most the empty schema and no migrated rows; delete it. If closing the database then failed too, an extra line says so. Exit 1.
- `SQLite build COMMITTED, BUT CLOSING THE DATABASE FAILED`: the file holds every migrated row but was not closed cleanly and was never verified; do not use it. Exit 1.

Fixed insert orders make the result independent of the scan order: memory ids follow `createdAt`, then `path`; journal ids follow the legacy sort key (`<ISO time>#<sequence>`, in code-unit order, which is DynamoDB's, so `1000000` sorts before `999999`), then the role, so entries of one role keep their legacy order. Tags are lower-cased and de-duplicated. The vector tables are not created: the embedding worker creates and fills them after cutover (design §6).

## The verification

Only a build that committed and closed cleanly is verified. The command re-opens `--out` read-only through the shared `openDatabaseReadOnly`, streams the export file it wrote line by line into `verifyDatabase` (`verify/verify.ts`) with the scan's cutoff, and closes the connection on every path. In one SQLite read transaction the verifier checks the schema version and object definitions against a fresh production schema, export-to-table equality (including generated columns, child rows and per-role journal order), `integrity_check` and `foreign_key_check`. It requires an empty outbox in both the export and the database and rejects exported actions in `approved` or `sending`, regardless of expiry. A `SEGMENT` line, if present, is counted and skipped; the export holds none, and the scan's count is the one reported.

## The report

After the scan counts, rejects and preflight lines, a built run's report has:

- **Builder**: rows inserted per table; the derived legacy rows compared with the rows that replace them (information only; the legacy tag-row and tag-counter counts are of the whole scan, expired rows included, and the new distinct-tag count is of permanent memories only, as the production tag counts are); and the builder's three normalisation lists by legacy keys: memories whose tags change case; memories whose access stats read back differently, with the reason (`invalid-stored-value`, `only-last-accessed` or `zero-count-without-last-accessed`; a valid positive count with no timestamp reads back as stored and is not listed); and memories whose stored `contentPreview` is present and differs from the first 100 characters of the content, which is what production generates and the new store derives (an absent stored preview is not listed; no preview is migrated).
- **Verifier**: per store, exported items, expired items skipped, and expected, found and matched **SQL rows** (a calendar registration with two servers is one exported item but at least three expected rows); `differenceCount` (uncapped) and up to 100 differences, each naming the store, table, legacy keys and column, with text and composite values shown only as byte length and a SHA-256 prefix and a schema difference naming the object, not its SQL; the verifier's own derived-row comparison (information only); and the verifier's three normalisation lists (`tagCaseChanges`, `accessNormalisations` with the verifier's reasons, `previewChanges`). All three lists cover migrated (unexpired) memories only, as the builder's do.
- **Agreement**: the builder's and the verifier's lists compared as sets of legacy keys, then the reasons and the verdict.

Normalisations are reported, not refused: tags are lower-cased and malformed access counters are stored as the reader treats them (design C5).

## Files and privacy

Use fresh paths in a private directory (mode `0700`). The export and rejects files are opened before the scan; their directory is created with mode `0700` when missing, as the `--out` directory is. The command creates every file exclusively with mode `0600` and deletes nothing, even on failure; a failed run may leave a partial export, so use fresh paths for the next attempt.

- `--out`: the SQLite database. With Homebrew's library a database it closed has no `-wal` or `-shm` side file, and the read-only verification creates `<out>-wal` and `<out>-shm` beside it; delete them with the file when abandoning an attempt.
- `--export`: DynamoDB JSON Lines of every scanned item except the obsolete Discord message-cache `SEGMENT` rows, with numbers as strings and binary attributes as base64; it includes expired, derived and rejected rows.
- `<export>.rejects.jsonl`: reasons, typed keys and the original typed rows.

The export and rejects files hold raw rows, including calendar passwords. The report prints no stored value, but it does print legacy keys, which can include contact email addresses (`CONTACT_LOOKUP#email#…`) and other identifiers: keep the report private too.

## Check a SQLite file without the export

`bun tools/storage-check.ts <database-file>` opens an **existing** file read-only and reports its schema version, `integrity_check`, `foreign_key_check` and ordinary table row counts. It selects the SQLite library as the application and the migration command do, before opening the file. This matters: a database closed by Homebrew's library has no `-wal` or `-shm` side files, and Apple's default library then cannot read it read-only (`unable to open database file` on the first query); Homebrew's library can, and creates the two side files. The check counts `memory_embeddings` if present but does not load sqlite-vec or query `memory_vec` directly. Exit 0 means the file passed the checks at the expected schema version, 1 means the file could not be opened or a check failed, and 2 means the invocation was invalid. A clean health check alone does **not** prove that any source data was migrated.
