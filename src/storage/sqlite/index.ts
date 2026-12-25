/**
 * sqlite — the shared SQLite module of Izzy's storage (#155): the library selection, opening the
 * connection, the schema and its version, the transaction helper, the expiry job and the content
 * hash. Each store owns the SQL for its own tables and receives the open `Database`.
 */
export {
    HOMEBREW_SQLITE_PATHS,
    MACOS_SYSTEM_SQLITE_PATH,
    defaultSqliteLibraryDeps,
    selectSqliteLibrary,
    type SqliteLibraryDeps,
    type SqliteLibraryOutcome,
    type SqliteLibrarySelection
} from './library';
export {
    BUSY_TIMEOUT_MS,
    configureConnection,
    openDatabase,
    openDatabaseReadOnly,
    openExistingDatabase,
    verifyDatabase,
    type OpenDatabaseOptions
} from './open';
export {
    MEMORY_DATABASE_PATH,
    SCHEMA_STEPS,
    REVISION_CAPTURE_TRIGGERS,
    SCHEMA_V1_SQL,
    SCHEMA_V2_SQL,
    SCHEMA_VERSION,
    migrate,
    readUserVersion,
    type SchemaStep
} from './schema';
export { immediateTransaction, type NotPromise } from './transaction';
export { ColumnCipher, isEncryptedColumnValue, type ColumnCell } from './column-cipher';
export { rewriteDatabaseFile } from './rewrite';
export {
    EXPIRING_TABLES,
    EXPIRY_INTERVAL_MS,
    createExpiryJob,
    type AfterExpiryPass,
    type DeleteExpiredApprovedActions,
    type DeleteExpiredOutbox,
    type DeleteMemoryVectors,
    type ExpiringTable,
    type ExpiryJob,
    type ExpiryJobHooks,
    type ExpiryJobLogger,
    type ExpiryJobOptions,
    type ExpiryPassResult
} from './expiry-job';
export { contentHash } from './content-hash';
