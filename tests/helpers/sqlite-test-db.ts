/**
 * A fresh in-memory SQLite database for store tests (#155): opened through the production
 * `openDatabase`, so it has every pragma that applies to `:memory:` (busy_timeout, synchronous,
 * fullfsync, foreign_keys; the journal mode is `memory`) and the full schema. The caller closes it.
 *
 * @module tests/helpers/sqlite-test-db
 */
import type { Database } from 'bun:sqlite';
import { MEMORY_DATABASE_PATH, openDatabase } from '../../src/storage/sqlite/open';

export function createTestDatabase(): Database {
    return openDatabase(MEMORY_DATABASE_PATH);
}
