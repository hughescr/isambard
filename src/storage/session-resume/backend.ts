import type { Database } from 'bun:sqlite';
import { logger } from '@hughescr/logger';
import { createSessionId, type SessionId, sessionResumeItemSchema } from './types';
// eslint-disable-next-line @hughescr/module-boundaries/dependencies -- type-only import (erased at compile time, no runtime edge): SessionRole is owned solely by src/agent/session/types.ts (plan amendment A1 / P8 gap override (a)), and ResumeStore is the port that this class implements; storage must not redeclare them
import type { ResumeStore, SessionRole } from '@/agent';

/** One `session_resume` row, as `load` selects it. */
interface ResumeRow {
    session_id: string
    updated_at: string
}

/**
 * Session-resume persistence (`session_resume`): one row per conductor role, written
 * by upsert.
 */
export class SessionResumeBackend implements ResumeStore {
    constructor(private readonly db: Database, private readonly now: () => Date = () => new Date()) {}

    /**
     * Get the resumable session ID stored for `role`.
     * A malformed stored row is logged and treated as "no stored session" rather than thrown —
     * this is the boot-time resume lookup, which must always degrade to a fresh session.
     * @returns SessionId if found and valid, undefined otherwise
     */
    load(role: SessionRole): SessionId | undefined {
        const row = this.db.query<ResumeRow, { role: string }>(
            'SELECT session_id, updated_at FROM session_resume WHERE role = $role'
        ).get({ role });
        if(row === null) {
            return undefined;
        }
        const parsed = sessionResumeItemSchema.safeParse({ sessionId: row.session_id, updatedAt: row.updated_at });
        if(!parsed.success) {
            logger.warn({ role, issues: parsed.error.issues }, 'SessionResumeBackend.load: stored row failed validation');
            return undefined;
        }
        return parsed.data.sessionId;
    }

    /**
     * Set the resumable session ID for `role`, replacing any earlier one.
     * @param role The conductor role this session id belongs to
     * @param sessionId The session ID to store; one that is not a UUID is refused with a `ZodError`
     */
    save(role: SessionRole, sessionId: string): void {
        this.db.query<unknown, { role: string, sessionId: string, updatedAt: string }>(
            `INSERT INTO session_resume (role, session_id, updated_at) VALUES ($role, $sessionId, $updatedAt)
             ON CONFLICT (role) DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at`
        ).run({ role, sessionId: createSessionId(sessionId), updatedAt: this.now().toISOString() });
    }
}
