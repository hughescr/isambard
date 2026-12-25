/**
 * Port interfaces the long-lived session conductor writes through: a write-ahead journal and a
 * role-keyed store for the resumable session id. This module declares the interfaces only; SQLite
 * implements them (src/storage/session-journal/** with src/agent/session/journal.ts, and
 * src/storage/session-resume/**). `JournalEntry` itself is owned by ./types (plan amendment
 * A1); this file imports it rather than redeclaring any member.
 *
 * @module agent/session/ports
 */
import type { JournalEntry, SessionRole } from './types';

/**
 * Append-only write-ahead journal for session lifecycle facts. The entry is stored when `append`
 * returns; a failed write is logged, never thrown.
 */
export interface SessionJournal {
    append:    (entry: JournalEntry) => void
    /** Every entry appended since `sinceMs` (inclusive), ascending. Backs P8 crash recovery (computeRecovery). Throws when the database cannot be read. */
    readSince: (sinceMs: number) => JournalEntry[]
}

/**
 * What the session supervisor (`src/app/runtime.ts`) reports once it has tried to open this
 * process's sessions. `conversation` is `'failed'` only when its open rejected — the
 * supervisor has then already called its injected `exit(1)`, so a host only ever sees it when that
 * exit returns (in tests). `perch` is `'disabled'` when its open failed; perch is then off for the
 * rest of the process, with no retry. `'absent'` means the session was never built.
 */
export interface SessionOpenOutcome {
    conversation: 'open' | 'failed' | 'absent'
    perch:        'open' | 'disabled' | 'absent'
}

/** Role-keyed store for the one resumable session id per {@link SessionRole}. Both throw when the database fails. */
export interface ResumeStore {
    load: (role: SessionRole) => string | undefined
    save: (role: SessionRole, sessionId: string) => void
}
