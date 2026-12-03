/**
 * A fresh in-memory SQLite database for store tests (#155): opened through the production
 * `openDatabase`, so it has every pragma that applies to `:memory:` (busy_timeout, synchronous,
 * fullfsync, foreign_keys; the journal mode is `memory`) and the full schema. The caller closes it.
 *
 * @module tests/helpers/sqlite-test-db
 */
import type { Database } from 'bun:sqlite';
import { spyOn } from 'bun:test';
import { strictEqual } from 'node:assert';
import { openDatabase } from '../../src/storage/sqlite/open';
import { MEMORY_DATABASE_PATH } from '../../src/storage/sqlite/schema';
import * as storage from '@/storage';

// The fixture uses the creating opener, independently of the app's existing-only opener.
const openTestDatabase = openDatabase;

/** Absolute config value, accepted by Zod but intercepted before any file I/O. */
export const TEST_APP_DB_PATH = '/test/isambard.sqlite';

/** Inject a fresh DB per app, failing before I/O if the app reaches storage with any other path. */
export function mockAppDatabase() {
    return spyOn(storage, 'openExistingDatabase').mockImplementation((path) => {
        strictEqual(path, TEST_APP_DB_PATH, 'Application tests must inject the SQLite test path');
        return createTestDatabase();
    });
}

export function createTestDatabase(): Database {
    return openTestDatabase(MEMORY_DATABASE_PATH);
}
