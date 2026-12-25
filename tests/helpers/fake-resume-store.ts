/**
 * In-memory double for the {@link ResumeStore} port (src/agent/session/ports.ts): a role-keyed
 * `Map` standing in for the real SQLite-backed store (P8).
 *
 * @module tests/helpers/fake-resume-store
 */
import type { ResumeStore } from '@/agent/session/ports';
import type { SessionRole } from '@/agent/session/types';

/** Scriptable double of the session's role-keyed resumable-session-id store. */
export class FakeResumeStore implements ResumeStore {
    private readonly ids = new Map<SessionRole, string>();
    private scriptedSaveFailure: Error | undefined;

    load(role: SessionRole): string | undefined {
        return this.ids.get(role);
    }

    save(role: SessionRole, sessionId: string): void {
        if(this.scriptedSaveFailure !== undefined) {
            throw this.scriptedSaveFailure;
        }
        this.ids.set(role, sessionId);
    }

    /** Make every subsequent {@link save} call throw `error`, until cleared with `undefined`. */
    scriptSaveFailure(error: Error | undefined): void {
        this.scriptedSaveFailure = error;
    }
}
