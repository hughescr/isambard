import type { Database } from 'bun:sqlite';
import { describe, test, expect, beforeEach, afterEach, jest } from 'bun:test';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { mockLogger } from '../../../setup';
import { SqliteSessionResumeBackend } from '@/storage/session-resume/sqlite-backend';
import { createSessionId } from '@/storage/session-resume/types';

interface StoredRow {
    role:       string
    session_id: string
    updated_at: string
}

const NOW = new Date('2026-09-05T10:00:00.123Z');
const ID_A = createSessionId('550e8400-e29b-41d4-a716-446655440000');
const ID_B = createSessionId('6ba7b810-9dad-41d1-80b4-00c04fd430c8');
const WARNING = 'SessionResumeBackend.getSessionIdForRole: stored row failed validation';

describe('SqliteSessionResumeBackend', () => {
    let db: Database;
    let backend: SqliteSessionResumeBackend;

    function rows(): StoredRow[] {
        return db.query<StoredRow, []>('SELECT * FROM session_resume ORDER BY role').all();
    }

    function insertRaw(role: string, sessionId: string, updatedAt: string): void {
        db.query('INSERT INTO session_resume (role, session_id, updated_at) VALUES ($role, $sessionId, $updatedAt)').run({ role, sessionId, updatedAt });
    }

    beforeEach(() => {
        db = createTestDatabase();
        backend = new SqliteSessionResumeBackend(db, () => NOW);
        mockLogger.warn.mockClear();
    });

    afterEach(() => {
        db.close();
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    test('getSessionIdForRole returns undefined for a missing role without logging', async () => {
        await expect(backend.getSessionIdForRole('conversation')).resolves.toBeUndefined();
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test('setSessionIdForRole writes one row with the role, the id and the clock time', async () => {
        await backend.setSessionIdForRole('perch', createSessionId(ID_A));

        expect(rows()).toEqual([{ role: 'perch', session_id: ID_A, updated_at: '2026-09-05T10:00:00.123Z' }]);
    });

    test('uses the system clock when no clock is injected', async () => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-10-01T00:00:00.500Z'));

        await new SqliteSessionResumeBackend(db).setSessionIdForRole('perch', createSessionId(ID_A));

        expect(rows()[0]?.updated_at).toBe('2026-10-01T00:00:00.500Z');
    });

    test('set then get round-trips per role', async () => {
        await backend.setSessionIdForRole('conversation', createSessionId(ID_A));

        await expect(backend.getSessionIdForRole('conversation')).resolves.toBe(ID_A);
        await expect(backend.getSessionIdForRole('perch')).resolves.toBeUndefined();
    });

    test('a second set for the role overwrites the id and the time and leaves one row', async () => {
        await backend.setSessionIdForRole('conversation', createSessionId(ID_A));
        const later = new SqliteSessionResumeBackend(db, () => new Date('2026-09-06T00:00:00.000Z'));

        await later.setSessionIdForRole('conversation', createSessionId(ID_B));

        expect(rows()).toEqual([{ role: 'conversation', session_id: ID_B, updated_at: '2026-09-06T00:00:00.000Z' }]);
        await expect(backend.getSessionIdForRole('conversation')).resolves.toBe(ID_B);
    });

    test('conversation and perch roles are isolated from each other', async () => {
        await backend.setSessionIdForRole('conversation', createSessionId(ID_A));
        await backend.setSessionIdForRole('perch', createSessionId(ID_B));

        await expect(backend.getSessionIdForRole('conversation')).resolves.toBe(ID_A);
        await expect(backend.getSessionIdForRole('perch')).resolves.toBe(ID_B);
        expect(rows().map(row => row.role)).toEqual(['conversation', 'perch']);
    });

    test('clearSessionIdForRole removes only that role\'s row', async () => {
        await backend.setSessionIdForRole('conversation', createSessionId(ID_A));
        await backend.setSessionIdForRole('perch', createSessionId(ID_B));

        await backend.clearSessionIdForRole('conversation');

        await expect(backend.getSessionIdForRole('conversation')).resolves.toBeUndefined();
        await expect(backend.getSessionIdForRole('perch')).resolves.toBe(ID_B);
    });

    test('clearSessionIdForRole on a role with no row does nothing', async () => {
        await expect(backend.clearSessionIdForRole('conversation')).resolves.toBeUndefined();
    });

    test('setSessionIdForRole rejects with the database error when the write fails', async () => {
        db.close();

        await expect(backend.setSessionIdForRole('conversation', createSessionId(ID_A))).rejects.toThrow();
    });

    test('clearSessionIdForRole rejects with the database error when the delete fails', async () => {
        db.close();

        await expect(backend.clearSessionIdForRole('conversation')).rejects.toThrow();
    });

    test('getSessionIdForRole rejects with the database error when the read fails', async () => {
        db.close();

        await expect(backend.getSessionIdForRole('conversation')).rejects.toThrow();
    });

    test.each([
        ['a session id that is not a UUID', 'not-a-uuid', '2026-01-01T00:00:00.000Z'],
        ['an updated_at that is not an ISO 8601 timestamp', ID_A, 'not-a-date'],
    ])('returns undefined and logs when the stored row has %s', async (_name, sessionId, updatedAt) => {
        insertRaw('conversation', sessionId, updatedAt);

        await expect(backend.getSessionIdForRole('conversation')).resolves.toBeUndefined();

        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        expect(mockLogger.warn).toHaveBeenCalledWith({ role: 'conversation', issues: expect.any(Array) }, WARNING);
    });

    test('a malformed row of another role is not read', async () => {
        insertRaw('perch', 'not-a-uuid', 'not-a-date');
        await backend.setSessionIdForRole('conversation', createSessionId(ID_A));

        await expect(backend.getSessionIdForRole('conversation')).resolves.toBe(ID_A);
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });
});
