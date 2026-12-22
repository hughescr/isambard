/**
 * Types for the operational-state store: integration replay cursors (Discord per-channel
 * checkpoints, Bluesky feed/notification/DM checkpoints) that must survive restarts but are not
 * memories.
 *
 * Key scheme (the `operational_state` table, primary key `(owner, name)`):
 *
 * - `owner` — the owning integration (`discord`, `bsky`, `caldav`).
 * - `name` — the key's name, e.g. `channels/<channelId>/checkpoint`,
 *   `feeds/<sanitizedFeed>/checkpoint`, `notifications/checkpoint`, `dm/checkpoint`.
 *   `caldav` has one, `password-encryption`: how far the encryption of the stored passwords has
 *   come. The calendar registry reads and writes it with its own SQL, in the transaction that
 *   encrypts them.
 * - `content` holds the JSON-encoded value and `updated_at` the ISO write time.
 *
 * These rows are not memories: they carry no tags and no embedding, so a replay cursor never
 * reaches state scoring, hot state or semantic search the way the legacy checkpoint memory rows
 * did before #57.
 *
 * @module storage/operational-state/types
 */

/** The integration that owns a key (the `owner` column). */
export type OperationalStateOwner = 'discord' | 'bsky' | 'caldav';

/** Addresses one operational-state value: its owner plus its name. */
export interface OperationalStateKey {
    readonly owner: OperationalStateOwner
    readonly name:  string
}

/** Anything with a throwing `parse` — a zod schema in practice. */
export interface OperationalStateSchema<T> {
    parse: (input: unknown) => T
}

/**
 * The outcome of reading one key. Callers that must tell a missing row from a corrupt one switch
 * on `status`; every variant carries `value` (undefined unless `valid`) so a caller that treats
 * both as absent can read `value` directly.
 */
export type OperationalStateRead<T> = OperationalStateAbsent | OperationalStateValid<T> | OperationalStateInvalid;

/** No row exists for the key. */
interface OperationalStateAbsent {
    readonly status: 'absent'
    readonly value?: undefined
}

/** The row decoded and validated. */
interface OperationalStateValid<T> {
    readonly status: 'valid'
    readonly value:  T
}

/** The row exists but its content is not JSON (`json`) or fails the schema (`schema`). */
interface OperationalStateInvalid {
    readonly status: 'invalid'
    readonly value?: undefined
    readonly reason: 'json' | 'schema'
    readonly error:  unknown
}

/**
 * Durable key/value store for operational (non-memory) state. A
 * `read` or `listByPrefix` issued after a completed `put` always observes that put, which the per-channel
 * read-modify-write in the Discord checkpoint manager depends on.
 */
export interface OperationalStateStore {
    /** Reads and decodes one key. */
    read<T>(key: OperationalStateKey, schema: OperationalStateSchema<T>): Promise<OperationalStateRead<T>>
    /** Idempotent upsert of `value` (JSON-encoded) under `key`. */
    put(key: OperationalStateKey, value: unknown): Promise<void>
    /**
     * Every decodable value of `prefix.owner` whose name starts with `prefix.name`,
     * in name order. Undecodable rows are skipped (and logged), never thrown.
     */
    listByPrefix<T>(prefix: OperationalStateKey, schema: OperationalStateSchema<T>): Promise<T[]>
}
