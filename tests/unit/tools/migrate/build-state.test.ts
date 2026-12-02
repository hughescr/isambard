import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { buildDatabase } from '../../../../tools/migrate/builder/build';
import { BuildError } from '../../../../tools/migrate/builder/insert';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { ID_A, ID_B, journal, LATER, live, memory, NOW, operationalState, resume, rows, TTL } from './build-fixtures';

/** A journal entry whose body is unique to `text`, so a wrong mapping of one row onto another shows. */
function completed(text: string): Record<string, unknown> {
    return { type: 'turn_completed', envelopeId: `env-${text}`, kind: 'perch', responseText: text, truncated: false };
}

describe('session journal build', () => {
    let db: Database;

    beforeEach(() => {
        db = createTestDatabase();
    });

    afterEach(() => {
        db.close();
    });

    it('writes the role, the entry time and type, the whole entry as JSON and the legacy expiry', () => {
        const result = buildDatabase(db, live([journal('perch', NOW, '000007', { type: 'turn_completed', envelopeId: 'env-1', kind: 'perch', responseText: 'done', truncated: false })]));
        expect(rows(db, 'session_journal')).toEqual([{
            id:         1,
            role:       'perch',
            at:         NOW,
            type:       'turn_completed',
            entry:      `{"at":"${NOW}","type":"turn_completed","envelopeId":"env-1","kind":"perch","responseText":"done","truncated":false}`,
            expires_at: TTL,
        }]);
        expect(result.rows.session_journal).toBe(1);
    });

    it('inserts by legacy sort key in code-unit order, then by role, so same-millisecond entries read back in the legacy text order', () => {
        buildDatabase(db, live([
            journal('perch', LATER, '000001', completed('perch later')),
            journal('conversation', NOW, '999999', completed('conversation 999999')),
            journal('conversation', NOW, '1000000', completed('conversation 1000000')),
            journal('conversation', NOW, '000010', completed('conversation 000010')),
            journal('perch', NOW, '000002', completed('perch 000002')),
            journal('conversation', NOW, '000002', completed('conversation 000002')),
        ]));
        // The legacy sort key is text: 1000000 sorts before 999999, and at one instant a role's entries keep that order.
        expect(db.query('SELECT id, role, json_extract(entry, \'$.responseText\') AS body FROM session_journal ORDER BY at, id').all()).toEqual([
            { id: 1, role: 'conversation', body: 'conversation 000002' },
            { id: 2, role: 'perch', body: 'perch 000002' },
            { id: 3, role: 'conversation', body: 'conversation 000010' },
            { id: 4, role: 'conversation', body: 'conversation 1000000' },
            { id: 5, role: 'conversation', body: 'conversation 999999' },
            { id: 6, role: 'perch', body: 'perch later' },
        ]);
        expect(db.query('SELECT id FROM session_journal WHERE role = $role ORDER BY at, id').all({ role: 'conversation' })).toEqual([{ id: 1 }, { id: 3 }, { id: 4 }, { id: 5 }]);
    });

    it('stops on two journal rows with the same keys, naming them once, and rolls back every earlier store', () => {
        const once = live([
            memory('/state/a'),
            journal('perch', LATER, '000009', completed('fine')),
            journal('perch', NOW, '000001', completed('a')),
            journal('conversation', NOW, '000002', completed('c')),
        ]);
        // Classification never yields two rows with the same keys, so the duplicates are copies of decoded rows.
        const [, perchRow, conversationRow] = once.sessionJournal;
        expect([perchRow.value.sortKey, conversationRow.value.sortKey]).toEqual([`${NOW}#000001`, `${NOW}#000002`]);
        const rowsWithDuplicates = [...once.sessionJournal, perchRow, conversationRow, conversationRow];
        expect(() => buildDatabase(db, { ...once, sessionJournal: rowsWithDuplicates })).toThrow(new BuildError('sessionJournal', [
            { PK: 'SESSION_JOURNAL#perch', SK: `${NOW}#000001` },
            { PK: 'SESSION_JOURNAL#conversation', SK: `${NOW}#000002` },
        ], 'the same journal key appears more than once'));
        expect(rows(db, 'memories')).toEqual([]);
        expect(rows(db, 'session_journal')).toEqual([]);
        expect(db.inTransaction).toBe(false);
    });

    it('stops on the first journal row appearing three times, naming its key once', () => {
        const once = live([journal('perch', NOW, '000001', completed('a')), journal('perch', LATER, '000002', completed('b'))]);
        const [first] = once.sessionJournal;
        expect(() => buildDatabase(db, { ...once, sessionJournal: [first, ...once.sessionJournal, first] })).toThrow(new BuildError('sessionJournal', [
            { PK: 'SESSION_JOURNAL#perch', SK: `${NOW}#000001` },
        ], 'the same journal key appears more than once'));
    });

    it('accepts rows that share a time or a sequence but not both keys', () => {
        const result = buildDatabase(db, live([
            journal('perch', NOW, '000001', completed('a')),
            journal('conversation', NOW, '000001', completed('b')),
            journal('perch', NOW, '000002', completed('c')),
            journal('perch', LATER, '000001', completed('d')),
        ]));
        expect(result.rows.session_journal).toBe(4);
    });

    it('stops on an entry without an expiry, which the column cannot hold', () => {
        const [row] = live([journal('perch', NOW, '000001')]).sessionJournal;
        expect(() => buildDatabase(db, { ...live([]), sessionJournal: [{ ...row, expiresAt: undefined }] }))
            .toThrow(`Cannot build sessionJournal {"PK":"SESSION_JOURNAL#perch","SK":"${NOW}#000001"}: insert into session_journal failed: SQLiteError: NOT NULL constraint failed: session_journal.expires_at`);
    });
});

describe('session resume build', () => {
    let db: Database;

    beforeEach(() => {
        db = createTestDatabase();
    });

    afterEach(() => {
        db.close();
    });

    it('writes one row per known role', () => {
        const result = buildDatabase(db, live([resume('perch', ID_B), resume('conversation', ID_A)]));
        expect(rows(db, 'session_resume')).toEqual([
            { role: 'conversation', session_id: ID_A, updated_at: LATER },
            { role: 'perch', session_id: ID_B, updated_at: LATER },
        ]);
        expect(result.rows.session_resume).toBe(2);
    });

    it('never writes a row for a role the code does not know, and keeps nothing', () => {
        const thrown = (() => {
            try {
                buildDatabase(db, live([resume('conversation'), resume('CURRENT')]));
            } catch (error) {
                return error;
            }
            return undefined;
        })();
        expect(thrown).toBeInstanceOf(BuildError);
        expect((thrown as BuildError).message).toBe('Cannot build sessionResume {"PK":"TASK_SESSION#CURRENT","SK":"TASK_SESSION#CURRENT"}: "CURRENT" is not a session role this code knows; it is never written');
        expect(rows(db, 'session_resume')).toEqual([]);
    });

    it('does not take an inherited property name for a known role', () => {
        expect(() => buildDatabase(db, live([resume('toString')]))).toThrow('"toString" is not a session role this code knows');
    });
});

describe('operational state build', () => {
    let db: Database;

    beforeEach(() => {
        db = createTestDatabase();
    });

    afterEach(() => {
        db.close();
    });

    it('splits owner and name from the keys and keeps the content text verbatim, valid JSON or not', () => {
        const result = buildDatabase(db, live([
            operationalState('discord', 'channels/1/checkpoint', '{"messageId":"9", "spaced": true}'),
            operationalState('bsky', 'notifications/cursor', 'not json at all'),
        ]));
        expect(rows(db, 'operational_state')).toEqual([
            { owner: 'bsky', name: 'notifications/cursor', content: 'not json at all', updated_at: LATER },
            { owner: 'discord', name: 'channels/1/checkpoint', content: '{"messageId":"9", "spaced": true}', updated_at: LATER },
        ]);
        expect(result.rows.operational_state).toBe(2);
    });
});
