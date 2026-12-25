import { describe, expect, it } from 'bun:test';
import { FakeJournal } from '../../helpers/fake-journal';
import type { JournalEntry } from '@/agent/session/types';

function envelopeSubmitted(at: Date) {
    return { type: 'envelope_submitted' as const, at, envelopeId: 'e1', kind: 'discord' as const };
}

function sessionOpened(at: Date, overrides: Partial<Extract<JournalEntry, { type: 'session_opened' }>> = {}): Extract<JournalEntry, { type: 'session_opened' }> {
    return { type: 'session_opened', at, role: 'conversation', sessionId: 'sess-1', outcome: 'fresh', cause: 'boot', ...overrides };
}

describe('FakeJournal', () => {
    it('append() records synchronously — entries() sees it with no await', () => {
        const journal = new FakeJournal();
        const first = envelopeSubmitted(new Date(1000));

        journal.append(first);

        expect(journal.entries()).toEqual([first]);
    });

    it('records every appended entry, returned by entries() in append order', () => {
        const journal = new FakeJournal();
        const first = envelopeSubmitted(new Date(1000));
        const second = sessionOpened(new Date(2000));

        journal.append(first);
        journal.append(second);

        expect(journal.entries()).toEqual([first, second]);
    });

    it('byKind filters entries down to the given discriminant', () => {
        const journal = new FakeJournal();
        const submitted = envelopeSubmitted(new Date(1000));
        const opened = sessionOpened(new Date(2000));
        const completed: JournalEntry = { type: 'turn_completed', at: new Date(3000), envelopeId: 'e1', kind: 'discord' };

        journal.append(submitted);
        journal.append(opened);
        journal.append(completed);

        expect(journal.byKind('envelope_submitted')).toEqual([submitted]);
        expect(journal.byKind('session_opened')).toEqual([opened]);
        expect(journal.byKind('compaction_started')).toEqual([]);
    });

    it('scriptReadSince() makes readSince() return exactly the scripted entries', () => {
        const journal = new FakeJournal();
        const scripted: JournalEntry[] = [sessionOpened(new Date(500), { sessionId: 'sess-0' })];
        journal.scriptReadSince(scripted);

        expect(journal.readSince(0)).toEqual(scripted);
    });

    it('readSince() defaults to an empty list when nothing was scripted', () => {
        const journal = new FakeJournal();

        expect(journal.readSince(0)).toEqual([]);
    });

    it('scriptReadSinceFailure() makes the next readSince() throw', () => {
        const journal = new FakeJournal();
        const failure = new Error('the database is busy');
        journal.scriptReadSinceFailure(failure);

        expect(() => journal.readSince(0)).toThrow(failure);
    });

    it('scriptReadSinceFailure(undefined) clears a scripted failure so readSince() returns again', () => {
        const journal = new FakeJournal();
        journal.scriptReadSinceFailure(new Error('down'));
        journal.scriptReadSinceFailure(undefined);
        const scripted: JournalEntry[] = [sessionOpened(new Date(500), { sessionId: 'sess-0' })];
        journal.scriptReadSince(scripted);

        expect(journal.readSince(0)).toEqual(scripted);
    });
});
