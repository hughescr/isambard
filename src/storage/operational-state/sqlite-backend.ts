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

const HIGHEST_CODE_POINT = 0x10_FF_FF;
const LAST_BEFORE_SURROGATES = 0xD7_FF;
const FIRST_AFTER_SURROGATES = 0xE0_00;

/**
 * The smallest well-formed string that sorts after every string starting with `prefix`, in the
 * `name` column's binary order (UTF-8 bytes, which is code point order): the prefix with its last
 * code point incremented (skipping the surrogate range, which has no UTF-8 encoding), after
 * dropping trailing code points that cannot be incremented. `null` when there is none: the empty
 * prefix and a prefix of only the highest code point match everything above them.
 */
function prefixSuccessor(prefix: string): string | null {
    const codePoints = Array.from(prefix, character => character.codePointAt(0)!);
    while(codePoints.length > 0) {
        const codePoint = codePoints.pop()!;
        if(codePoint < HIGHEST_CODE_POINT) {
            return String.fromCodePoint(...codePoints, codePoint === LAST_BEFORE_SURROGATES ? FIRST_AFTER_SURROGATES : codePoint + 1);
        }
    }
    return null;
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
        // A range on the primary key (`name >= prefix AND name < successor`): it seeks on both key parts, and
        // `%`, `_` and a NUL character in a prefix are ordinary characters. The column compares in UTF-8 byte
        // order, which is code point order, so the successor is taken on code points.
        const lower = prefix.name.toWellFormed();
        const upper = prefixSuccessor(lower);
        const rows = upper === null
            ? this.db.query<StateRow, { owner: string, lower: string }>(
                'SELECT name, content FROM operational_state WHERE owner = $owner AND name >= $lower ORDER BY name'
            ).all({ owner: prefix.owner, lower })
            : this.db.query<StateRow, { owner: string, lower: string, upper: string }>(
                'SELECT name, content FROM operational_state WHERE owner = $owner AND name >= $lower AND name < $upper ORDER BY name'
            ).all({ owner: prefix.owner, lower, upper });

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
