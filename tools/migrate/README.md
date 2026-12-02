# DynamoDB → SQLite migration diagnostic

This command reads the base table. This version **does not build or verify a SQLite file**. An exit code of zero means only that the scan, row decoding, and preflight checks passed. Do not deploy on the strength of this diagnostic.

```sh
bun tools/migrate-dynamodb-to-sqlite.ts --table "$TABLE" --region "$REGION" \
  --out "$OUT" --export "$EXPORT" --read-units-per-second "$READ_RATE" --consistent
```

Use the AWS SDK's normal credential chain with permission to scan the named table. Omit `--consistent` for eventual reads. Even a strongly consistent Scan is not a point-in-time snapshot. The cutoff for expiry is the completion time of the last page, not the scan's start time.

Preflight checks fail the run (exit 1) and are listed in the report. `outbox-not-empty` and `approval-in-flight` look at every decoded row, expired or not, because the running program ignores the TTL when it dequeues the outbox or lists approved actions. `allowlist-index-mismatch` compares the ids in the `PERSON#ALLOWLIST` index row, which is what the running program trusts, with the per-person rows. The access-stats normalization list names the reason for each memory: `invalid-stored-value`, `only-access-count`, `only-last-accessed` or `zero-count-without-last-accessed`.

Use fresh paths in an existing private directory. `--out` is checked but not written. The export is DynamoDB JSON Lines, with numbers as strings and binary attributes as base64. It includes expired, derived, and rejected rows, but not the obsolete Discord message-cache segments. `<export>.rejects.jsonl` contains reasons, typed keys, and the original typed rows. Both files may contain calendar passwords and other private data. The command creates them exclusively with mode `0600` and does not delete them, even on failure. A failed run may leave a partial export; use fresh paths for the next attempt.
