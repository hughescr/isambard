import type { Database } from 'bun:sqlite';
import { logger } from '@hughescr/logger';
import { decodeOperationalState } from './decode';
import type {
    OperationalStateKey,
    OperationalStateRead,
    OperationalStateSchema,
    OperationalStateStore
} from './types';

/** One `operational_state` row, as the reads select it. */
interface StateRow {
    name:    string
    content: string
}

/**
 * SQLite backend for the operational-state store (`operational_state`, design 5.6): integration
 * replay cursors keyed by `(owner, name)`. `content` is stored as the JSON text of the value the
 * caller gives; nothing checks it on write, and a reader reports an unreadable value as `invalid`
 * (./decode.ts), exactly as before. Reads see every committed write (one connection, one writer).
 */
export class SqliteOperationalStateBackend implements OperationalStateStore {
    constructor(private readonly db: Database, private readonly now: () => Date = () => new Date()) {}

    async read<T>(key: OperationalStateKey, schema: OperationalStateSchema<T>): Promise<OperationalStateRead<T>> {
        const row = this.db.query<Pick<StateRow, 'content'>, { owner: string, name: string }>(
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

    async listByPrefix<T>(prefix: OperationalStateKey, schema: OperationalStateSchema<T>): Promise<T[]> {
        // substr/length compare characters, so `%`, `_` and every other LIKE wildcard in a prefix is literal.
        const rows = this.db.query<StateRow, { owner: string, prefix: string }>(
            'SELECT name, content FROM operational_state WHERE owner = $owner AND substr(name, 1, length($prefix)) = $prefix ORDER BY name'
        ).all({ owner: prefix.owner, prefix: prefix.name });

        const values: T[] = [];
        for(const row of rows) {
            const decoded = decodeOperationalState(row.content, schema);
            if(decoded.status === 'valid') {
                values.push(decoded.value);
            } else {
                logger.warn({
                    owner:  prefix.owner,
                    name:   row.name,
                    reason: decoded.reason,
                    err:    decoded.error,
                    msg:    'OperationalStateBackend.listByPrefix(): skipping undecodable row',
                });
            }
        }
        return values;
    }
}
