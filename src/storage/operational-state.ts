/**
 * The operational-state store: integration state (Discord per-channel checkpoints, Bluesky
 * feed/notification/DM checkpoints) that must survive restarts but is not a memory.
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
 * @module storage/operational-state
 */
import type { Database } from 'bun:sqlite';
import { logger } from '@hughescr/logger';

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
 * Durable key/value store for operational (non-memory) state. A `read` or `listByOwner` issued
 * after a completed `put` always observes that put, which the per-channel read-modify-write in the
 * Discord checkpoint manager depends on.
 */
export interface OperationalStateStore {
    /** Reads and decodes one key. */
    read<T>(key: OperationalStateKey, schema: OperationalStateSchema<T>): Promise<OperationalStateRead<T>>
    /** Idempotent upsert of `value` (JSON-encoded) under `key`. */
    put(key: OperationalStateKey, value: unknown): Promise<void>
    /**
     * Every decodable value of `owner`, in name order. Undecodable rows are skipped (and logged),
     * never thrown.
     */
    listByOwner<T>(owner: OperationalStateOwner, schema: OperationalStateSchema<T>): Promise<T[]>
}

/**
 * Decodes a stored `content` text: JSON-parses it, then validates it with `schema`. Never throws —
 * a malformed payload is `invalid`/`json`, a schema rejection `invalid`/`schema`, each carrying the
 * underlying error.
 *
 * @internal
 */
export function decodeOperationalState<T>(content: string, schema: OperationalStateSchema<T>): OperationalStateValid<T> | OperationalStateInvalid {
    let parsed: unknown;
    try {
        parsed = JSON.parse(content);
    } catch (error) {
        return { status: 'invalid', reason: 'json', error };
    }

    try {
        return { status: 'valid', value: schema.parse(parsed) };
    } catch (error) {
        return { status: 'invalid', reason: 'schema', error };
    }
}

/**
 * The store over the `operational_state` table. `content` is stored as the JSON text of the value
 * the caller gives; nothing checks it on write, and a reader reports an unreadable value as
 * `invalid`. Reads see every committed write (one connection, one writer).
 */
export class OperationalStateBackend implements OperationalStateStore {
    constructor(private readonly db: Database, private readonly now: () => Date = () => new Date()) {}

    async read<T>(key: OperationalStateKey, schema: OperationalStateSchema<T>): Promise<OperationalStateRead<T>> {
        const row = this.db.query<{ content: string }, { owner: string, name: string }>(
            'SELECT content FROM operational_state WHERE owner = $owner AND name = $name'
        ).get({ owner: key.owner, name: key.name });
        if(row === null) {
            return { status: 'absent' };
        }
        return decodeOperationalState(row.content, schema);
    }

    async put(key: OperationalStateKey, value: unknown): Promise<void> {
        this.db.query<unknown, { owner: string, name: string, content: string, updatedAt: string }>(
            `INSERT INTO operational_state (owner, name, content, updated_at) VALUES ($owner, $name, $content, $updatedAt)
             ON CONFLICT (owner, name) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`
        ).run({ owner: key.owner, name: key.name, content: JSON.stringify(value), updatedAt: this.now().toISOString() });
    }

    async listByOwner<T>(owner: OperationalStateOwner, schema: OperationalStateSchema<T>): Promise<T[]> {
        const rows = this.db.query<{ name: string, content: string }, { owner: string }>(
            'SELECT name, content FROM operational_state WHERE owner = $owner ORDER BY name'
        ).all({ owner });

        const values: T[] = [];
        for(const row of rows) {
            const decoded = decodeOperationalState(row.content, schema);
            if(decoded.status === 'valid') {
                values.push(decoded.value);
            } else {
                logger.warn({
                    owner,
                    name:   row.name,
                    reason: decoded.reason,
                    err:    decoded.error,
                    msg:    'OperationalStateBackend.listByOwner(): skipping undecodable row',
                });
            }
        }
        return values;
    }
}
