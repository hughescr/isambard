import type { Database } from 'bun:sqlite';
import { describe, test, expect, beforeEach, afterEach, jest } from 'bun:test';
import { z } from 'zod';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { mockLogger } from '../../../setup';
import { SessionResumeBackend } from '@/storage/session-resume/backend';
import { createSessionId } from '@/storage/session-resume/types';

interface StoredRow {
    role:       string
    session_id: string
    updated_at: string
}

const NOW = new Date('2026-09-05T10:00:00.123Z');
const ID_A = createSessionId('550e8400-e29b-41d4-a716-446655440000');
const ID_B = createSessionId('6ba7b810-9dad-41d1-80b4-00c04fd430c8');
const WARNING = 'SessionResumeBackend.load: stored row failed validation';

describe('SessionResumeBackend', () => {
    let db: Database;
    let backend: SessionResumeBackend;

    function rows(): StoredRow[] {
        return db.query<StoredRow, []>('SELECT * FROM session_resume ORDER BY role').all();
    }

    function insertRaw(role: string, sessionId: string, updatedAt: string): void {
        db.query('INSERT INTO session_resume (role, session_id, updated_at) VALUES ($role, $sessionId, $updatedAt)').run({ role, sessionId, updatedAt });
    }

    beforeEach(() => {
        db = createTestDatabase();
        backend = new SessionResumeBackend(db, () => NOW);
        mockLogger.warn.mockClear();
    });

    afterEach(() => {
        db.close();
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    test('load returns undefined for a missing role without logging', () => {
        expect(backend.load('conversation')).toBeUndefined();
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test('save writes one row with the role, the id and the clock time', () => {
        backend.save('perch', ID_A);

        expect(rows()).toEqual([{ role: 'perch', session_id: ID_A, updated_at: '2026-09-05T10:00:00.123Z' }]);
    });

    test('uses the system clock when no clock is injected', () => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-10-01T00:00:00.500Z'));

        new SessionResumeBackend(db).save('perch', ID_A);

        expect(rows()[0]?.updated_at).toBe('2026-10-01T00:00:00.500Z');
    });

    test('set then get round-trips per role', () => {
        backend.save('conversation', ID_A);

        expect(backend.load('conversation')).toBe(ID_A);
        expect(backend.load('perch')).toBeUndefined();
    });

    test('a second set for the role overwrites the id and the time and leaves one row', () => {
        backend.save('conversation', ID_A);
        const later = new SessionResumeBackend(db, () => new Date('2026-09-06T00:00:00.000Z'));

        later.save('conversation', ID_B);

        expect(rows()).toEqual([{ role: 'conversation', session_id: ID_B, updated_at: '2026-09-06T00:00:00.000Z' }]);
        expect(backend.load('conversation')).toBe(ID_B);
    });

    test('conversation and perch roles are isolated from each other', () => {
        backend.save('conversation', ID_A);
        backend.save('perch', ID_B);

        expect(backend.load('conversation')).toBe(ID_A);
        expect(backend.load('perch')).toBe(ID_B);
        expect(rows().map(row => row.role)).toEqual(['conversation', 'perch']);
    });

    test('save refuses an id that is not a UUID and keeps the stored one', () => {
        backend.save('conversation', ID_A);

        expect(() => backend.save('conversation', 'not-a-uuid')).toThrow(z.ZodError);

        expect(backend.load('conversation')).toBe(ID_A);
    });

    test('a failed save keeps the stored id, and the same id is stored when it is saved again', () => {
        backend.save('conversation', ID_A);
        db.run('CREATE TEMP TRIGGER refuse_update BEFORE UPDATE ON session_resume BEGIN SELECT RAISE(ABORT, \'write boom\'); END');

        expect(() => backend.save('conversation', ID_B)).toThrow('write boom');
        expect(backend.load('conversation')).toBe(ID_A);
        db.run('DROP TRIGGER refuse_update');
        backend.save('conversation', ID_B);

        expect(backend.load('conversation')).toBe(ID_B);
    });

    test('load throws the database error when the read fails', () => {
        db.close();

        expect(() => backend.load('conversation')).toThrow();
    });

    test.each([
        ['a session id that is not a UUID', 'not-a-uuid', '2026-01-01T00:00:00.000Z'],
        ['an updated_at that is not an ISO 8601 timestamp', ID_A, 'not-a-date'],
    ])('returns undefined and logs when the stored row has %s', (_name, sessionId, updatedAt) => {
        insertRaw('conversation', sessionId, updatedAt);

        expect(backend.load('conversation')).toBeUndefined();

        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        expect(mockLogger.warn).toHaveBeenCalledWith({ role: 'conversation', issues: expect.any(Array) }, WARNING);
    });

    test('a malformed row of another role is not read', () => {
        insertRaw('perch', 'not-a-uuid', 'not-a-date');
        backend.save('conversation', ID_A);

        expect(backend.load('conversation')).toBe(ID_A);
        expect(mockLogger.warn).not.toHaveBeenCalled();
    });
});
