/**
 * Session resume (#155, design §5.5, §8.2 step 4): one row per conductor role. A row for a role
 * the code does not know (the stray legacy `TASK_SESSION#CURRENT` row) is a preflight failure; if
 * one still reaches the build, the build stops rather than write it.
 *
 * @module tools/migrate/builder/resume
 */
import type { SessionRole } from '../../../src/agent/session/types';
import type { LiveRows } from '../cutoff';
import { BuildError, insert, type BuildContext } from './insert';

const KNOWN_ROLES: Record<SessionRole, true> = { conversation: true, perch: true };

export function writeResume(context: BuildContext, rows: LiveRows['sessionResume']): void {
    for(const row of rows) {
        const { role, sessionId, updatedAt } = row.value;
        if(!Object.hasOwn(KNOWN_ROLES, role)) {
            throw new BuildError('sessionResume', [row.keys], `"${role}" is not a session role this code knows; it is never written`);
        }
        insert(context, 'session_resume', row, { role, session_id: sessionId, updated_at: updatedAt });
    }
}
