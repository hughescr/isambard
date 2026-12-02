import type { Database } from 'bun:sqlite';
import { logger } from '@hughescr/logger';
import { expiresAt } from '../expiry';
import { journalEntrySchema, type JournalEntry, type SessionRole } from './types';

/** The retention of a journal row when `append` is not given a period. */
const DEFAULT_TTL_DAYS = 30;

/** One `session_journal` row, as `readSince` selects it. */
interface JournalRow {
    entry: string
}

/**
 * Parses and validates one stored entry. A text that is not JSON (impossible while the table's
 * `json_valid` check holds) is reported like one that fails {@link journalEntrySchema}.
 */
function decodeEntry(text: string): { entry: JournalEntry } | { error: unknown } {
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    } catch (error) {
        return { error };
    }
    const parsed = journalEntrySchema.safeParse(raw);
    return parsed.success ? { entry: parsed.data } : { error: parsed.error };
}

/**
 * SQLite backend for the session journal (`session_journal`, design 5.5). The row order is the
 * auto-incrementing `id`; there is no per-process counter. Rows live in no index other than
 * `(role, at, id)`, so the events layer never sees a journal row, as with the DynamoDB backend.
 * Expired rows are deleted by the hourly expiry job; reads do not filter on `expires_at`.
 */
export class SqliteSessionJournalBackend {
    constructor(private readonly db: Database, private readonly now: () => Date = () => new Date()) {}

    /**
     * Appends one journal entry for `role`: the entry's own `at` and `type` go in columns, the whole
     * entry as JSON, and the expiry is `ttlDays` after the moment of the write. The JSON text that
     * will be stored is validated with {@link journalEntrySchema} first — the check `readSince`
     * applies — so a value `JSON.stringify` would silently turn into `null` (a NaN or infinite
     * `totalUsd`) rejects with the `ZodError` and inserts nothing. It also rejects on a database
     * failure, or with a `RangeError` for an `at` that is not a valid date.
     */
    async append(role: SessionRole, entry: JournalEntry, ttlDays = DEFAULT_TTL_DAYS): Promise<void> {
        const at = entry.at.toISOString();
        const text = JSON.stringify(entry);
        const decoded = decodeEntry(text);
        if('error' in decoded) {
            throw decoded.error;
        }
        this.db.query<unknown, { role: string, at: string, type: string, entry: string, expiresAt: number }>(
            'INSERT INTO session_journal (role, at, type, entry, expires_at) VALUES ($role, $at, $type, $entry, $expiresAt)'
        ).run({
            role,
            at,
            type:      entry.type,
            entry:     text,
            expiresAt: expiresAt(this.now(), { days: ttlDays }),
        });
    }

    /**
     * Every journal entry for `role` written at or after `sinceIso` (inclusive), in write order:
     * ascending by `at`, then by `id`. A row that fails {@link journalEntrySchema} is skipped with
     * one `logger.warn` rather than aborting the whole read — a single corrupt row must not block
     * crash recovery.
     */
    async readSince(role: SessionRole, sinceIso: string): Promise<JournalEntry[]> {
        const rows = this.db.query<JournalRow, { role: string, since: string }>(
            'SELECT entry FROM session_journal WHERE role = $role AND at >= $since ORDER BY at, id'
        ).all({ role, since: sinceIso });

        const entries: JournalEntry[] = [];
        for(const row of rows) {
            const decoded = decodeEntry(row.entry);
            if('error' in decoded) {
                logger.warn({ role, raw: row.entry, error: decoded.error, msg: 'SessionJournalBackend.readSince(): skipping malformed journal row' });
                continue;
            }
            entries.push(decoded.entry);
        }
        return entries;
    }
}
