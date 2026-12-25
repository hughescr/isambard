import { describe, expect, test } from 'bun:test';
import { journalEntrySchema } from '@/storage/session-journal/types';

describe('journal entry schema', () => {
    const timestamp = '2026-09-05T10:00:00.000Z';
    const responseDelivered = {
        at: new Date(timestamp), type: 'response_delivered', envelopeId: 'e1', channelId: 'chan-1', messageIds: ['m1'],
    } as const;

    test.each(['sent', 'queued'] as const)('accepts response_delivered disposition %s', (disposition) => {
        expect(journalEntrySchema.safeParse({ ...responseDelivered, disposition }).success).toBe(true);
    });

    test('rejects an unknown response_delivered disposition', () => {
        expect(journalEntrySchema.safeParse({ ...responseDelivered, disposition: 'delayed' }).success).toBe(false);
    });

    test('a legacy response_delivered row with an empty channelId still parses', () => {
        expect(journalEntrySchema.safeParse({ ...responseDelivered, at: timestamp, channelId: '' })).toEqual({
            success: true,
            data:    { ...responseDelivered, channelId: '', messageIds: ['m1'] },
        });
    });

    const sessionOpenedBase = {
        at: timestamp, type: 'session_opened', role: 'conversation', sessionId: 'sess-1',
    } as const;

    test('a session_opened row with outcome and cause parses to that outcome and cause', () => {
        expect(journalEntrySchema.parse({ ...sessionOpenedBase, outcome: 'resumed', cause: 'crash_reopen' })).toEqual({
            ...sessionOpenedBase, at: new Date(timestamp), outcome: 'resumed', cause: 'crash_reopen',
        });
    });

    test.each(['fresh', 'resumed', 'resume_fallback'] as const)('accepts session_opened outcome %s', (outcome) => {
        expect(journalEntrySchema.safeParse({ ...sessionOpenedBase, outcome, cause: 'boot' }).success).toBe(true);
    });

    test.each(['boot', 'crash_reopen', 'requested_reopen'] as const)('accepts session_opened cause %s', (cause) => {
        expect(journalEntrySchema.safeParse({ ...sessionOpenedBase, outcome: 'fresh', cause }).success).toBe(true);
    });

    test('rejects an unknown session_opened outcome', () => {
        expect(journalEntrySchema.safeParse({ ...sessionOpenedBase, outcome: 'reopened', cause: 'boot' }).success).toBe(false);
    });

    test('rejects an unknown session_opened cause', () => {
        expect(journalEntrySchema.safeParse({ ...sessionOpenedBase, outcome: 'fresh', cause: 'restart' }).success).toBe(false);
    });

    test('rejects a new-shape session_opened row with no cause', () => {
        expect(journalEntrySchema.safeParse({ ...sessionOpenedBase, outcome: 'fresh' }).success).toBe(false);
    });

    test('rejects a session_reopen_requested row with no reason', () => {
        expect(journalEntrySchema.safeParse({ at: timestamp, type: 'session_reopen_requested', role: 'conversation' }).success).toBe(false);
    });

    test.each(['completed', 'failed', 'stopped'] as const)('accepts task_finished outcome %s', (outcome) => {
        expect(journalEntrySchema.parse({
            at: timestamp, type: 'task_finished', taskId: 't1', description: 'd', outcome,
        })).toEqual({ type: 'task_finished', at: new Date(timestamp), taskId: 't1', description: 'd', outcome });
    });

    test('keeps the correction flag of a task_finished row, and rejects one that is not a boolean', () => {
        const row = { at: timestamp, type: 'task_finished', taskId: 't1', outcome: 'failed' };
        expect(journalEntrySchema.parse({ ...row, correction: true })).toEqual({ type: 'task_finished', at: new Date(timestamp), taskId: 't1', outcome: 'failed', correction: true });
        expect(journalEntrySchema.safeParse({ ...row, correction: 'yes' }).success).toBe(false);
    });

    test('a field that this build does not know is dropped, so that an older build can read the rows of a newer one', () => {
        expect(journalEntrySchema.parse({ at: timestamp, type: 'task_finished', taskId: 't1', outcome: 'failed', addedLater: true }))
            .toEqual({ type: 'task_finished', at: new Date(timestamp), taskId: 't1', outcome: 'failed' });
    });

    test('rejects a task_finished row with an unknown or missing outcome', () => {
        const row = { at: timestamp, type: 'task_finished', taskId: 't1' };
        expect(journalEntrySchema.safeParse({ ...row, outcome: 'running' }).success).toBe(false);
        expect(journalEntrySchema.safeParse(row).success).toBe(false);
    });

    const envelopeSubmittedBase = { at: timestamp, type: 'envelope_submitted', envelopeId: 'e1' } as const;

    test('rejects the pre-#76 envelope_submitted kind \'resume\'', () => {
        expect(journalEntrySchema.safeParse({ ...envelopeSubmittedBase, kind: 'resume' }).success).toBe(false);
    });

    test('an envelope_submitted row with kind: \'continuation\' parses unchanged', () => {
        expect(journalEntrySchema.parse({ ...envelopeSubmittedBase, kind: 'continuation' })).toEqual({
            ...envelopeSubmittedBase, at: new Date(timestamp), kind: 'continuation',
        });
    });

    test('rejects an unknown envelope_submitted kind', () => {
        expect(journalEntrySchema.safeParse({ ...envelopeSubmittedBase, kind: 'bogus' }).success).toBe(false);
    });
});
