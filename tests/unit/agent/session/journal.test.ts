import { describe, test, expect, jest } from 'bun:test';
import { FakeClock } from '../../../helpers/fake-clock';
import { createSessionJournal } from '@/agent/session/journal';
import type { JournalEntry } from '@/agent/session/types';

const SHUTDOWN: JournalEntry = { type: 'shutdown', at: new Date(0) };

function createFakeBackend() {
    return {
        append:    jest.fn((_role: string, _entry: JournalEntry): void => {}),
        readSince: jest.fn((_role: string, _sinceIso: string): JournalEntry[] => []),
    };
}

describe('createSessionJournal', () => {
    test('append() calls backend.append with the role bound at construction', () => {
        const backend = createFakeBackend();
        const error = jest.fn();
        const journal = createSessionJournal({ backend, role: 'conversation', clock: new FakeClock(), logger: { error } });

        journal.append(SHUTDOWN);

        expect(backend.append.mock.calls).toEqual([['conversation', SHUTDOWN]]);
        expect(error).not.toHaveBeenCalled();
    });

    test('append() logs a failed write and does not throw', () => {
        const backend = createFakeBackend();
        const failure = new Error('the database is busy');
        backend.append.mockImplementation(() => {
            throw failure;
        });
        const error = jest.fn();
        const journal = createSessionJournal({ backend, role: 'conversation', clock: new FakeClock(5000), logger: { error } });

        expect(() => {
            journal.append(SHUTDOWN);
        }).not.toThrow();

        expect(error.mock.calls).toEqual([[{ error: failure, kind: 'shutdown', at: 5000, msg: 'SessionJournal: failed to write journal entry' }]]);
    });

    test('readSince converts a ms timestamp to an ISO string and delegates to the backend', () => {
        const backend = createFakeBackend();
        const scripted: JournalEntry[] = [{ type: 'shutdown', at: new Date('2026-09-05T00:00:00.000Z') }];
        backend.readSince.mockReturnValue(scripted);
        const journal = createSessionJournal({ backend, role: 'perch', clock: new FakeClock(), logger: { error: jest.fn() } });

        const result = journal.readSince(Date.parse('2026-09-01T00:00:00.000Z'));

        expect(backend.readSince).toHaveBeenCalledWith('perch', '2026-09-01T00:00:00.000Z');
        expect(result).toBe(scripted);
    });

    test('readSince lets a failed read reach its caller', () => {
        const backend = createFakeBackend();
        backend.readSince.mockImplementation(() => {
            throw new Error('the database is busy');
        });
        const journal = createSessionJournal({ backend, role: 'perch', clock: new FakeClock(), logger: { error: jest.fn() } });

        expect(() => journal.readSince(0)).toThrow('the database is busy');
    });
});
