import type { Database } from 'bun:sqlite';
import { describe, test, expect, beforeEach, afterEach, jest } from 'bun:test';
import { z } from 'zod';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { mockLogger } from '../../../setup';
import { SessionJournalBackend } from '@/storage/session-journal/backend';
import type { JournalEntry } from '@/storage/session-journal/types';

interface StoredRow {
    id:         number
    role:       string
    at:         string
    type:       string
    entry:      string
    expires_at: number
}

const NOW = new Date('2026-09-05T10:00:00.999Z');
const AT = new Date('2026-09-05T10:00:00.000Z');
const SINCE = '2026-09-01T00:00:00.000Z';
const DAY = 86_400;

describe('SessionJournalBackend', () => {
    let db: Database;
    let backend: SessionJournalBackend;

    function insertRaw(role: string, at: string, type: string, entry: string): void {
        db.query('INSERT INTO session_journal (role, at, type, entry, expires_at) VALUES ($role, $at, $type, $entry, 1)').run({
            role, at, type, entry,
        });
    }

    function rows(): StoredRow[] {
        return db.query<StoredRow, []>('SELECT * FROM session_journal ORDER BY id').all();
    }

    beforeEach(() => {
        db = createTestDatabase();
        backend = new SessionJournalBackend(db, () => NOW);
        mockLogger.warn.mockClear();
    });

    afterEach(() => {
        db.close();
        jest.restoreAllMocks();
        jest.useRealTimers();
    });

    describe('append', () => {
        test('writes role, the entry\'s own at and type, the whole entry as JSON and the default 30-day expiry', async () => {
            await backend.append('conversation', {
                type: 'response_delivered', at: AT, envelopeId: 'e1', channelId: 'chan-1', messageIds: ['m1'],
            });

            expect(rows()).toEqual([{
                id:         1,
                role:       'conversation',
                at:         '2026-09-05T10:00:00.000Z',
                type:       'response_delivered',
                entry:      '{"type":"response_delivered","at":"2026-09-05T10:00:00.000Z","envelopeId":"e1","channelId":"chan-1","messageIds":["m1"]}',
                expires_at: Math.floor(NOW.getTime() / 1000) + 30 * DAY,
            }]);
        });

        test('expires_at floors the clock to whole seconds and honours an explicit ttlDays', async () => {
            await backend.append('perch', { type: 'shutdown', at: AT }, 7);

            expect(rows()[0]?.expires_at).toBe(1_788_602_400 + 7 * DAY);
            expect(Math.floor(NOW.getTime() / 1000)).toBe(1_788_602_400);
        });

        test('uses the system clock when no clock is injected', async () => {
            jest.useFakeTimers();
            jest.setSystemTime(new Date('2026-10-01T00:00:00.500Z'));
            const defaultClock = new SessionJournalBackend(db);

            await defaultClock.append('conversation', { type: 'shutdown', at: AT });

            expect(rows()[0]?.expires_at).toBe(Math.floor(Date.parse('2026-10-01T00:00:00.000Z') / 1000) + 30 * DAY);
        });

        test('the expiry follows the clock, not the entry\'s own time', async () => {
            await backend.append('conversation', { type: 'shutdown', at: new Date('2020-01-01T00:00:00.000Z') });

            expect(rows()[0]?.expires_at).toBe(1_788_602_400 + 30 * DAY);
        });

        test('rejects with the database error when the write fails', async () => {
            db.close();

            await expect(backend.append('conversation', { type: 'shutdown', at: AT })).rejects.toThrow();
        });

        test('rejects and writes nothing when the entry\'s time is not a valid date', async () => {
            await expect(backend.append('conversation', { type: 'shutdown', at: new Date('nope') })).rejects.toThrow(RangeError);

            expect(rows()).toEqual([]);
        });

        test.each([['NaN', Number.NaN], ['Infinity', Number.POSITIVE_INFINITY], ['-Infinity', Number.NEGATIVE_INFINITY]])(
            'rejects with the zod error and writes nothing when totalUsd is %s (JSON.stringify would store null)',
            async (_label, totalUsd) => {
                const entry: JournalEntry = {
                    type: 'cost_ceiling_snapshot', at: AT, dateKey: '2026-09-05', totalUsd, paused: false,
                };

                await expect(backend.append('conversation', entry)).rejects.toBeInstanceOf(z.ZodError);

                expect(rows()).toEqual([]);
            }
        );

        test('rejects with the zod error and writes nothing when the entry does not match its type\'s schema', async () => {
            // The compiler forbids this entry; the write path must still refuse it.
            const entry = { type: 'task_started', at: AT, taskId: 't1' } as unknown as JournalEntry;

            await expect(backend.append('conversation', entry)).rejects.toBeInstanceOf(z.ZodError);

            expect(rows()).toEqual([]);
        });

        test('a rejected append does not disturb the rows already stored, and the next valid append succeeds', async () => {
            await backend.append('conversation', { type: 'shutdown', at: AT });
            const bad: JournalEntry = {
                type: 'cost_ceiling_snapshot', at: AT, dateKey: 'd', totalUsd: Number.NaN, paused: false,
            };
            await expect(backend.append('conversation', bad)).rejects.toBeInstanceOf(z.ZodError);
            await backend.append('conversation', { type: 'compaction_completed', at: AT });

            expect(rows().map(row => [row.id, row.type])).toEqual([[1, 'shutdown'], [2, 'compaction_completed']]);
        });

        test('a fractional totalUsd is stored and validated as written', async () => {
            const entry: JournalEntry = {
                type: 'cost_ceiling_snapshot', at: AT, dateKey: '2026-09-05', totalUsd: 0.1234, paused: false,
            };

            await backend.append('conversation', entry);

            expect(await backend.readSince('conversation', SINCE)).toEqual([entry]);
        });
    });

    describe('readSince', () => {
        test('returns entries appended in the same millisecond in append order', async () => {
            const first: JournalEntry = {
                type: 'task_started', at: AT, taskId: 'c', description: 'first',
            };
            const second: JournalEntry = {
                type: 'task_started', at: AT, taskId: 'a', description: 'second',
            };
            const third: JournalEntry = {
                type: 'task_started', at: AT, taskId: 'b', description: 'third',
            };
            const entries = [first, second, third];
            await backend.append('conversation', first);
            await backend.append('conversation', second);
            await backend.append('conversation', third);

            expect(await backend.readSince('conversation', SINCE)).toEqual(entries);
            expect(rows().map(row => row.id)).toEqual([1, 2, 3]);
        });

        test('decodes a stored entry whose JSON text spans several lines', async () => {
            insertRaw('conversation', '2026-09-05T10:00:00.000Z', 'shutdown', '{\n  "type": "shutdown",\n  "at": "2026-09-05T10:00:00.000Z"\n}');

            expect(await backend.readSince('conversation', SINCE)).toEqual([{ type: 'shutdown', at: AT }]);
            expect(mockLogger.warn).not.toHaveBeenCalled();
        });

        test('orders by time first and by append order only within the same time', async () => {
            const late: JournalEntry = { type: 'shutdown', at: new Date('2026-09-05T10:00:02.000Z') };
            const early: JournalEntry = { type: 'compaction_completed', at: new Date('2026-09-05T10:00:01.000Z') };
            const alsoEarly: JournalEntry = { type: 'compaction_started', at: new Date('2026-09-05T10:00:01.000Z') };
            await backend.append('conversation', late);
            await backend.append('conversation', early);
            await backend.append('conversation', alsoEarly);

            expect(await backend.readSince('conversation', SINCE)).toEqual([early, alsoEarly, late]);
        });

        test('the order comes from ORDER BY: with unordered scans reversed, insertion order that differs from time order still reads in time order', async () => {
            db.run('PRAGMA reverse_unordered_selects = ON');
            const t3: JournalEntry = { type: 'shutdown', at: new Date('2026-09-05T10:00:03.000Z') };
            const t1a: JournalEntry = { type: 'compaction_started', at: new Date('2026-09-05T10:00:01.000Z') };
            const t2: JournalEntry = { type: 'compaction_completed', at: new Date('2026-09-05T10:00:02.000Z') };
            const t1b: JournalEntry = { type: 'compaction_failed', at: new Date('2026-09-05T10:00:01.000Z'), error: 'x' };
            await backend.append('conversation', t3);
            await backend.append('conversation', t1a);
            await backend.append('conversation', t2);
            await backend.append('conversation', t1b);

            expect(await backend.readSince('conversation', SINCE)).toEqual([t1a, t1b, t2, t3]);
        });

        test('the bound is inclusive: an entry exactly at sinceIso is returned, one millisecond earlier is not', async () => {
            const before: JournalEntry = { type: 'shutdown', at: new Date('2026-09-05T09:59:59.999Z') };
            const exact: JournalEntry = { type: 'compaction_completed', at: AT };
            const after: JournalEntry = { type: 'compaction_started', at: new Date('2026-09-05T10:00:00.001Z') };
            await backend.append('conversation', before);
            await backend.append('conversation', exact);
            await backend.append('conversation', after);

            expect(await backend.readSince('conversation', '2026-09-05T10:00:00.000Z')).toEqual([exact, after]);
        });

        test('returns only the entries of the asked role', async () => {
            const mine: JournalEntry = { type: 'shutdown', at: AT };
            await backend.append('conversation', mine);
            await backend.append('perch', { type: 'compaction_completed', at: AT });

            expect(await backend.readSince('conversation', SINCE)).toEqual([mine]);
            expect(await backend.readSince('perch', SINCE)).toEqual([{ type: 'compaction_completed', at: AT }]);
        });

        test('returns an empty list when the role has no entries', async () => {
            await expect(backend.readSince('conversation', SINCE)).resolves.toEqual([]);
            expect(mockLogger.warn).not.toHaveBeenCalled();
        });

        test('does not filter on expires_at (the hourly job deletes expired rows)', async () => {
            await backend.append('conversation', { type: 'shutdown', at: AT }, 0);
            db.run('UPDATE session_journal SET expires_at = 0');

            await expect(backend.readSince('conversation', SINCE)).resolves.toHaveLength(1);
        });

        const BASE = { at: AT };
        const ALL_ENTRIES: JournalEntry[] = [
            {
                ...BASE, type: 'envelope_submitted', envelopeId: 'e1', kind: 'discord', channelId: 'chan-1',
            },
            {
                ...BASE, type: 'response_delivered', envelopeId: 'e1', channelId: 'chan-1', messageIds: ['m1'], disposition: 'queued',
            },
            {
                ...BASE, type: 'turn_completed', envelopeId: 'e1', kind: 'catchup', responseText: 'hi', truncated: false,
            },
            {
                ...BASE, type: 'turn_failed', envelopeId: 'e1', kind: 'perch', error: 'boom',
            },
            {
                ...BASE, type: 'task_started', taskId: 't1', description: 'do the thing',
            },
            {
                ...BASE, type: 'task_finished', taskId: 't1', description: 'do the thing', outcome: 'failed',
            },
            {
                ...BASE, type: 'task_lost', taskId: 't1', description: 'do the thing',
            },
            { ...BASE, type: 'compaction_started', trigger: 'manual' },
            { ...BASE, type: 'compaction_completed' },
            { ...BASE, type: 'compaction_failed', error: 'timeout' },
            {
                ...BASE, type: 'session_opened', role: 'perch', sessionId: 'sess-1', outcome: 'resume_fallback', cause: 'requested_reopen',
            },
            { ...BASE, type: 'session_ended', sessionId: 'sess-1' },
            { ...BASE, type: 'shutdown' },
            {
                ...BASE, type: 'cost_ceiling_snapshot', dateKey: '2026-09-05', totalUsd: 1.23, paused: true,
            },
            {
                ...BASE, type: 'task_launched', taskId: 'task-1', toolUseId: 'tool-1', toolName: 'Agent', envelopeId: 'e2', kind: 'discord', channelId: 'chan-1', authorId: 'user-1', description: 'do background work',
            },
            {
                ...BASE, type: 'session_reopen_requested', role: 'conversation', reason: 'an identity change',
            },
        ];

        test.each(ALL_ENTRIES.map(entry => [entry.type, entry] as const))('a %s entry round-trips with every field intact and no warning', async (type, entry) => {
            await backend.append('conversation', entry);

            expect(rows().map(row => [row.type, row.at])).toEqual([[type, '2026-09-05T10:00:00.000Z']]);
            expect(await backend.readSince('conversation', SINCE)).toEqual([entry]);
            expect(mockLogger.warn).not.toHaveBeenCalled();
        });

        test('a response_delivered entry without disposition reads back without one', async () => {
            const entry: JournalEntry = {
                type: 'response_delivered', at: AT, envelopeId: 'e1', channelId: '', messageIds: ['m1'],
            };
            await backend.append('conversation', entry);

            const [read] = await backend.readSince('conversation', SINCE);

            expect(read).toEqual(entry);
            expect('disposition' in read).toBe(false);
        });

        test('skips a row that fails the schema with one warning naming the role and the stored text, keeping the rest', async () => {
            const badText = '{"type":"not_a_real_kind","at":"2026-09-05T10:00:00.000Z"}';
            insertRaw('conversation', '2026-09-05T10:00:00.000Z', 'not_a_real_kind', badText);
            await backend.append('conversation', { type: 'shutdown', at: AT });

            const entries = await backend.readSince('conversation', SINCE);

            expect(entries).toEqual([{ type: 'shutdown', at: AT }]);
            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
            expect(mockLogger.warn).toHaveBeenCalledWith({
                role:  'conversation',
                raw:   badText,
                error: expect.anything(),
                msg:   'SessionJournalBackend.readSince(): skipping malformed journal row',
            });
        });

        test('skips legacy task_completed and session_opened rows while retaining a current row', async () => {
            insertRaw('conversation', '2026-09-05T10:00:00.000Z', 'task_completed', '{"type":"task_completed","at":"2026-09-05T10:00:00.000Z","taskId":"t1"}');
            insertRaw('conversation', '2026-09-05T10:00:00.000Z', 'session_opened', '{"type":"session_opened","at":"2026-09-05T10:00:00.000Z","role":"conversation","sessionId":"sess-1","resumed":false,"fallback":true}');
            await backend.append('conversation', { type: 'shutdown', at: AT });

            expect(await backend.readSince('conversation', SINCE)).toEqual([{ type: 'shutdown', at: AT }]);
            expect(mockLogger.warn).toHaveBeenCalledTimes(2);
        });

        test('skips a row whose entry is not valid JSON with a warning carrying the SyntaxError', async () => {
            db.run('PRAGMA ignore_check_constraints = ON');
            insertRaw('conversation', '2026-09-05T10:00:00.000Z', 'shutdown', '{oops');
            await backend.append('conversation', { type: 'compaction_completed', at: AT });

            expect(await backend.readSince('conversation', SINCE)).toEqual([{ type: 'compaction_completed', at: AT }]);
            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
            expect(mockLogger.warn).toHaveBeenCalledWith({
                role:  'conversation',
                raw:   '{oops',
                error: expect.any(SyntaxError),
                msg:   'SessionJournalBackend.readSince(): skipping malformed journal row',
            });
        });

        test('a malformed row of another role is neither returned nor warned about', async () => {
            insertRaw('perch', '2026-09-05T10:00:00.000Z', 'bogus', '{"type":"bogus"}');

            await expect(backend.readSince('conversation', SINCE)).resolves.toEqual([]);
            expect(mockLogger.warn).not.toHaveBeenCalled();
        });

        test('rejects with the database error when the read fails', async () => {
            db.close();

            await expect(backend.readSince('conversation', SINCE)).rejects.toThrow();
        });
    });
});
