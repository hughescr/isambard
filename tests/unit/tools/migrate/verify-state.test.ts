import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { InvalidSource } from '../../../../tools/migrate/verify/model';
import { differ, newReport, type Difference } from '../../../../tools/migrate/verify/report';
import { sessionJournal } from '../../../../tools/migrate/verify/session-journal';
import { sessionResume } from '../../../../tools/migrate/verify/session-resume';
import { verifyDatabase } from '../../../../tools/migrate/verify/verify';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';

/** What the report holds for a difference: text and composites reduced to a length and hash. */
function reported(difference: Difference): Difference {
    const report = newReport();
    differ(report, difference);
    return report.differences[0];
}

const at = '2026-01-01T00:00:00.000Z';
const uuid = '35d526b3-ec52-4e34-8bf9-4d4864424bac';
const cutoffMs = 10_999;
const stateLine = JSON.stringify({ PK: { S: 'OPERATIONAL_STATE#bsky' }, SK: { S: 'feed' }, updatedAt: { S: at }, content: { S: 'not-json' } });
const resumeLine = JSON.stringify({ PK: { S: 'TASK_SESSION#perch' }, SK: { S: 'TASK_SESSION#perch' }, sessionId: { S: uuid }, updatedAt: { S: at } });
function journal(seq: string, reason: string, ttl: number): string {
    return JSON.stringify({ PK: { S: 'SESSION_JOURNAL#perch' }, SK: { S: `${at}#${seq}` }, at: { S: at }, type: { S: 'session_reopen_requested' }, role: { S: 'perch' }, reason: { S: reason }, TTL: { N: String(ttl) } });
}
const journalLines = [journal('000004', 'four', 12), journal('000001', 'one', 11)];
let db: Database;
beforeEach(() => {
    db = createTestDatabase();
    db.run('INSERT INTO operational_state VALUES (?, ?, ?, ?)', ['bsky', 'feed', 'not-json', at]);
    db.run('INSERT INTO session_resume VALUES (?, ?, ?)', ['perch', uuid, at]);
    db.run('INSERT INTO session_journal VALUES (7, ?, ?, ?, ?, 11), (22, ?, ?, ?, ?, 12)', ['perch', at, 'session_reopen_requested', `{"at":"${at}","role":"perch","reason":"one","type":"session_reopen_requested"}`, 'perch', at, 'session_reopen_requested', `{"type":"session_reopen_requested","at":"${at}","reason":"four","role":"perch"}`]);
});
afterEach(() => db.close());
const lines = [journalLines[0], resumeLine, stateLine, journalLines[1]];

describe('state verifier: natural identity, stored representation and journal order', () => {
    it('preserves non-JSON text and same-millisecond legacy order; skips at cutoff and one second before but retains one second after', async () => {
        const before = db.query('SELECT total_changes()').values();
        const result = await verifyDatabase(db, [...lines, journal('000002', 'two', 10), journal('000003', 'three', 9)], { cutoffMs });
        expect(result.differences).toEqual([]);
        expect(result.verified).toBe(true);
        expect(result.counts.sessionJournal).toEqual({ exported: 4, expected: 2, found: 2, matched: 2, expired: 2 });
        expect(db.query('SELECT total_changes()').values()).toEqual(before);
    });
    it('checks journal order in SQLite integer order, including consecutive IDs that round to the same JS number', async () => {
        db.run('UPDATE session_journal SET id = CASE id WHEN 7 THEN 9007199254740992 ELSE 9007199254740993 END');
        const result = await verifyDatabase(db, lines, { cutoffMs });
        expect(result.differences).toEqual([]);
        expect(result.verified).toBe(true);
    });
    it('reports the row that is out of legacy order, with its stored ID', async () => {
        db.run('UPDATE session_journal SET id = 27 WHERE id = 7');
        const result = await verifyDatabase(db, lines, { cutoffMs });
        expect(result.differences).toEqual([
            reported({ store: 'sessionJournal', keys: { PK: 'SESSION_JOURNAL#perch', SK: `${at}#000004` }, table: 'session_journal', column: 'id', expected: 'in legacy SK order', found: 22 }),
        ]);
        expect(result.verified).toBe(false);
    });

    it('rejects a resume record whose sort key is not its partition key', async () => {
        const keys = { PK: 'TASK_SESSION#perch', SK: 'TASK_SESSION#conversation' };
        const fields = { sessionId: uuid, updatedAt: at };
        expect(() => sessionResume({ ...keys, fields })).toThrow(InvalidSource);
        const wrong = JSON.stringify({ PK: { S: keys.PK }, SK: { S: keys.SK }, sessionId: { S: uuid }, updatedAt: { S: at } });
        const result = await verifyDatabase(db, [wrong], { cutoffMs });
        expect(result.differences).toContainEqual(expect.objectContaining({ store: 'sessionResume', table: 'export', keys, column: 'item' }));
        expect(sessionResume({ PK: keys.PK, SK: keys.PK, fields }).rows).toHaveLength(1);
    });

    it.each([
        ['a counter of six digits', `${at}#000001`, true],
        ['a counter wider than six digits', `${at}#1234567`, true],
        ['a counter of five digits', `${at}#00001`, false],
        ['a counter with a trailing character', `${at}#000001x`, false],
        ['a counter with a leading character', `${at}#x000001`, false],
        ['a counter that is not a number', `${at}#abcdef`, false],
        ['no separator', `${at}000001`, false],
        ['a doubled separator', `${at}##000001`, false],
        ['another time', '2026-01-01T00:00:00.001Z#000001', false],
        ['a prefix before the time', `x#${at}#000001`, false],
        ['a suffix after the counter', `${at}#000001#000002`, false],
    ])('journal sort key with %s', (_name, SK, valid) => {
        const attempt = (): unknown => sessionJournal({ PK: 'SESSION_JOURNAL#perch', SK, fields: { at, type: 'shutdown', TTL: 11 } });
        if(valid) {
            expect(attempt()).toMatchObject({ expiresAt: 11, rows: [{ table: 'session_journal', values: { role: 'perch', at, type: 'shutdown' } }] });
        } else {
            expect(attempt).toThrow(InvalidSource);
        }
    });

    it('rejects unmapped source attributes rather than proving an apparently matching SQL row', async () => {
        const extended = lines.map(raw => `${raw.slice(0, -1)},"newValue":{"S":"private"}}`);
        const result = await verifyDatabase(db, extended, { cutoffMs });
        expect(result.verified).toBe(false);
        expect(result.differences.filter(diff => diff.column === 'item')).toHaveLength(4);
        expect(JSON.stringify(result)).not.toContain('private');
    });
    it.each([
        ['operationalState', 'owner,name', "UPDATE operational_state SET owner='discord'"],
        ['operationalState', 'owner,name', "UPDATE operational_state SET name='other'"],
        ['operationalState', 'content', "UPDATE operational_state SET content='a-secret'"],
        ['operationalState', 'updated_at', "UPDATE operational_state SET updated_at='other'"],
        ['operationalState', 'owner,name', 'DELETE FROM operational_state'],
        ['operationalState', 'owner,name', "INSERT INTO operational_state SELECT owner,'extra',content,updated_at FROM operational_state"],
        ['sessionResume', 'role', "UPDATE session_resume SET role='conversation'"],
        ['sessionResume', 'session_id', "UPDATE session_resume SET session_id='wrong'"],
        ['sessionResume', 'updated_at', "UPDATE session_resume SET updated_at='other'"],
        ['sessionResume', 'role', 'DELETE FROM session_resume'],
        ['sessionResume', 'role', "INSERT INTO session_resume SELECT 'extra',session_id,updated_at FROM session_resume"],
        ['sessionJournal', 'id', 'UPDATE session_journal SET id=27 WHERE id=7'],
        ['sessionJournal', 'role', "UPDATE session_journal SET role='conversation' WHERE id=7"],
        ['sessionJournal', 'type', "UPDATE session_journal SET type='shutdown' WHERE id=7"],
        ['sessionJournal', 'entry', "UPDATE session_journal SET entry='{}' WHERE id=7"],
        ['sessionJournal', 'at', "UPDATE session_journal SET at='other' WHERE id=7"],
        ['sessionJournal', 'expires_at', 'UPDATE session_journal SET expires_at=42 WHERE id=7'],
        ['sessionJournal', 'id', 'DELETE FROM session_journal WHERE id=7'],
        ['sessionJournal', 'id', 'INSERT INTO session_journal SELECT 30,role,at,type,entry,expires_at FROM session_journal WHERE id=22'],
    ])('%s.%s is checked: %s', async (store, column, sql) => {
        db.run(sql);
        const result = await verifyDatabase(db, lines, { cutoffMs });
        expect(result.verified).toBe(false);
        expect(result.differences).toContainEqual(expect.objectContaining({ store, column }));
        expect(JSON.stringify(result)).not.toContain('a-secret');
    });
});
