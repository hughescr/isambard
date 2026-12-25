/**
 * Implements the {@link SessionJournal} port (./ports.ts) over the SQLite journal backend
 * (src/storage/session-journal/backend.ts). A failed write is logged and dropped: it weakens the
 * recovery at the next start, but never stops the live turn.
 *
 * @module agent/session/journal
 */
import type { Logger } from '@hughescr/logger';
import type { SessionJournal } from './ports';
import type { Clock, JournalEntry, SessionRole } from './types';
import type { SessionJournalBackend } from '@/storage';

/** Dependencies for {@link createSessionJournal}. */
export interface CreateSessionJournalParams {
    /** Narrowed to the two methods this module calls — a fake backend in tests need not extend the real SQLite-backed class. */
    backend: Pick<SessionJournalBackend, 'append' | 'readSince'>
    role:    SessionRole
    /** Timestamps the diagnostic log line on a failed write; this module never stamps `entry.at` itself (the caller already set it). */
    clock:   Clock
    logger:  Pick<Logger, 'error'>
}

/**
 * Creates a {@link SessionJournal} bound to one role, backed by SQLite via `backend`.
 * @param params See {@link CreateSessionJournalParams}.
 */
export function createSessionJournal(params: CreateSessionJournalParams): SessionJournal {
    const { backend, role, clock, logger } = params;

    return {
        append(entry: JournalEntry): void {
            try {
                backend.append(role, entry);
            } catch (error) {
                logger.error({ error, kind: entry.type, at: clock.now(), msg: 'SessionJournal: failed to write journal entry' });
            }
        },

        readSince(sinceMs: number): JournalEntry[] {
            return backend.readSince(role, new Date(sinceMs).toISOString());
        },
    };
}
