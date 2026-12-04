import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { checkFtsIntegrity, ensureMemoryFts, FTS_TOKENIZER, MEMORY_FTS_SPEC } from '@/storage/memory-fts/fts-index';
import {
    ensureMemoryRevisionsFts,
    inspectMemoryRevisionsFts,
    inspectRevisionCapture,
    MEMORY_REVISIONS_FTS_OBJECTS,
    MEMORY_REVISIONS_FTS_SPEC,
    MEMORY_REVISIONS_FTS_TABLE,
    MEMORY_REVISIONS_FTS_TRIGGERS
} from '@/storage/memory-revisions/revisions-fts';

let db: Database;

beforeEach(() => {
    db = createTestDatabase();
});

afterEach(() => {
    jest.restoreAllMocks();
    db.close();
});

/** Records a revision of the given content through the capture triggers: an insert, then a content change. */
function revise(path: string, content: string): number {
    const id = db.run("INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at) VALUES (?, ?, 'text/plain', 'h', 't', 't')", [path, content]).lastInsertRowid as number;
    db.run("UPDATE memories SET content = 'replaced' WHERE id = ?", [id]);
    return (db.query<{ id: number }, []>('SELECT max(id) AS id FROM memory_revisions').get() as { id: number }).id;
}

/** The revision ids whose postings match the single term, straight from the index. */
function hits(term: string): number[] {
    return db.query<{ rowid: number }, [string]>('SELECT rowid FROM memory_revisions_fts WHERE memory_revisions_fts MATCH ? ORDER BY rowid').all(`"${term}"`).map(row => row.rowid);
}

function schemaNames(): string[] {
    return db.query<{ name: string }, []>(String.raw`SELECT name FROM sqlite_schema WHERE name LIKE 'memory\_revisions\_fts%' ESCAPE '\' ORDER BY name`).all().map(row => row.name);
}

function totalChanges(): number {
    return (db.query<{ n: number }, []>('SELECT total_changes() AS n').get() as { n: number }).n;
}

describe('the revision index objects', () => {
    it('are one table and one insert trigger', () => {
        expect(MEMORY_REVISIONS_FTS_TABLE).toBe('memory_revisions_fts');
        expect(MEMORY_REVISIONS_FTS_TRIGGERS).toEqual(['memory_revisions_fts_ai']);
        expect(MEMORY_REVISIONS_FTS_OBJECTS).toEqual(['memory_revisions_fts', 'memory_revisions_fts_ai']);
    });
});

describe('the revision index table', () => {
    it('is created with the tokenizer of the live index, over the revisions\' path and content', () => {
        ensureMemoryRevisionsFts(db);
        const { sql } = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_schema WHERE name = 'memory_revisions_fts'").get() as { sql: string };
        expect(sql).toContain(`tokenize='${FTS_TOKENIZER}'`);
        expect(sql).toContain("content='memory_revisions'");
        expect(sql).toContain("content_rowid='id'");
        expect(sql).toMatch(/fts5\(\s*path, content,/);
    });
});

describe('ensureMemoryRevisionsFts', () => {
    it('builds the table and the trigger, and indexes the revisions that already exist', () => {
        const id = revise('/state/old', 'glacier trip');
        expect(inspectMemoryRevisionsFts(db)).toEqual({ present: [], missing: [...MEMORY_REVISIONS_FTS_OBJECTS] });
        expect(ensureMemoryRevisionsFts(db)).toBe(true);
        expect(inspectMemoryRevisionsFts(db)).toEqual({ present: [...MEMORY_REVISIONS_FTS_OBJECTS], missing: [] });
        expect(schemaNames()).toEqual([
            'memory_revisions_fts', 'memory_revisions_fts_ai', 'memory_revisions_fts_config', 'memory_revisions_fts_data', 'memory_revisions_fts_docsize', 'memory_revisions_fts_idx',
        ]);
        expect(hits('glacier')).toEqual([id]);
        expect(hits('old')).toEqual([id]);
        expect(checkFtsIntegrity(db, [MEMORY_REVISIONS_FTS_SPEC])).toEqual([undefined]);
    });

    it('does nothing when everything is there', () => {
        ensureMemoryRevisionsFts(db);
        db.run("INSERT INTO memory_revisions_fts(rowid, path, content) VALUES (99, '/ghost', 'phantom')");
        const run = spyOn(db, 'run');
        const before = totalChanges();
        expect(ensureMemoryRevisionsFts(db)).toBe(false);
        expect(run.mock.calls.map(([sql]) => sql)).toEqual(['BEGIN IMMEDIATE', 'COMMIT']);
        expect(totalChanges()).toBe(before);
        expect(hits('phantom')).toEqual([99]);
    });

    it('is separate from the live keyword index: neither creates or rebuilds the other', () => {
        ensureMemoryFts(db);
        expect(inspectMemoryRevisionsFts(db).present).toEqual([]);
        ensureMemoryRevisionsFts(db);
        db.run('DROP TRIGGER memory_revisions_fts_ai');
        expect(ensureMemoryFts(db)).toBe(false);
        expect(inspectMemoryRevisionsFts(db).missing).toEqual(['memory_revisions_fts_ai']);
    });

    it.each([...MEMORY_REVISIONS_FTS_TRIGGERS])('rebuilds when the trigger %s is missing, healing a stale posting', (trigger) => {
        const id = revise('/state/a', 'glacier');
        ensureMemoryRevisionsFts(db);
        db.run(`DROP TRIGGER ${trigger}`);
        db.run("INSERT INTO memory_revisions_fts(rowid, path, content) VALUES (99, '/ghost', 'phantom')");
        expect(inspectMemoryRevisionsFts(db).missing).toEqual([trigger]);
        expect(ensureMemoryRevisionsFts(db)).toBe(true);
        expect(inspectMemoryRevisionsFts(db).missing).toEqual([]);
        expect(hits('phantom')).toEqual([]);
        expect(hits('glacier')).toEqual([id]);
    });

    it('rebuilds when the table is missing but the trigger remains', () => {
        const id = revise('/state/a', 'glacier');
        ensureMemoryRevisionsFts(db);
        db.run('DROP TABLE memory_revisions_fts');
        expect(inspectMemoryRevisionsFts(db).missing).toEqual(['memory_revisions_fts']);
        expect(ensureMemoryRevisionsFts(db)).toBe(true);
        expect(hits('glacier')).toEqual([id]);
    });

    it('does not count a trigger of the right name that is on another table, or a table that is not FTS5', () => {
        ensureMemoryRevisionsFts(db);
        db.run('DROP TRIGGER memory_revisions_fts_ai');
        db.run('CREATE TRIGGER memory_revisions_fts_ai AFTER INSERT ON memory_tags BEGIN SELECT 1; END');
        expect(inspectMemoryRevisionsFts(db).missing).toEqual(['memory_revisions_fts_ai']);
        db.run('DROP TABLE memory_revisions_fts');
        db.run('CREATE TABLE memory_revisions_fts (path TEXT, content TEXT)');
        expect(inspectMemoryRevisionsFts(db).missing).toEqual([...MEMORY_REVISIONS_FTS_OBJECTS]);
    });

    it('leaves no object behind when it fails part-way', () => {
        revise('/state/a', 'glacier');
        const run = db.run.bind(db);
        spyOn(db, 'run').mockImplementation(((sql: string, ...rest: unknown[]) => {
            if(sql.includes('rebuild')) {
                throw new Error('boom');
            }
            return (run as (sql: string, ...rest: unknown[]) => unknown)(sql, ...rest);
        }) as typeof db.run);
        expect(() => ensureMemoryRevisionsFts(db)).toThrow('boom');
        expect(db.inTransaction).toBe(false);
        expect(schemaNames()).toEqual([]);
    });
});

describe('the revision trigger', () => {
    beforeEach(() => {
        ensureMemoryRevisionsFts(db);
    });

    it('indexes each new revision by its path and its content, folding case and accents', () => {
        const id = revise('/state/Crème', 'Zoë glacier');
        expect(hits('creme')).toEqual([id]);
        expect(hits('ZOE')).toEqual([id]);
        expect(hits('glacier')).toEqual([id]);
        expect(hits('replaced')).toEqual([]);
        expect(checkFtsIntegrity(db, [MEMORY_REVISIONS_FTS_SPEC])).toEqual([undefined]);
    });

    it('indexes the revision a delete records', () => {
        const id = db.run("INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at) VALUES ('/users/u', 'harbour', 'text/plain', 'h', 't', 't')").lastInsertRowid as number;
        db.run('DELETE FROM memories WHERE id = ?', [id]);
        expect(hits('harbour')).toHaveLength(1);
    });
});

describe('checkFtsIntegrity', () => {
    it('checks every given index on one private copy, so the source is copied once', () => {
        ensureMemoryFts(db);
        ensureMemoryRevisionsFts(db);
        revise('/state/a', 'glacier');
        const run = spyOn(db, 'run');
        expect(checkFtsIntegrity(db, [MEMORY_FTS_SPEC, MEMORY_REVISIONS_FTS_SPEC])).toEqual([undefined, undefined]);
        expect(run.mock.calls.filter(([sql]) => sql === 'VACUUM INTO ?')).toHaveLength(1);
    });

    it('reports each index separately, in the order given', () => {
        ensureMemoryFts(db);
        ensureMemoryRevisionsFts(db);
        revise('/state/a', 'glacier');
        db.run("INSERT INTO memory_revisions_fts(rowid, path, content) VALUES (99, '/ghost', 'phantom')");
        const [live, revisions] = checkFtsIntegrity(db, [MEMORY_FTS_SPEC, MEMORY_REVISIONS_FTS_SPEC]);
        expect(live).toBeUndefined();
        expect(revisions).toMatch(/malformed/);
        db.run("INSERT INTO memory_fts(rowid, path, content) VALUES (98, '/ghost', 'phantom')");
        const [liveAfter, revisionsAfter] = checkFtsIntegrity(db, [MEMORY_REVISIONS_FTS_SPEC, MEMORY_FTS_SPEC]);
        expect(liveAfter).toMatch(/malformed/);
        expect(revisionsAfter).toMatch(/malformed/);
    });

    it('checks nothing, and copies nothing, for an empty list', () => {
        const run = spyOn(db, 'run');
        expect(checkFtsIntegrity(db, [])).toEqual([]);
        expect(run.mock.calls.filter(([sql]) => sql === 'VACUUM INTO ?')).toEqual([]);
    });
});

describe('inspectRevisionCapture', () => {
    it('finds both permanent capture triggers on a current database', () => {
        expect(inspectRevisionCapture(db)).toEqual({
            present: ['memories_revision_update', 'memories_revision_delete'],
            missing: [],
        });
    });

    it('lists a missing trigger, however it went, and does not count one on another table', () => {
        db.run('DROP TRIGGER memories_revision_delete');
        expect(inspectRevisionCapture(db)).toEqual({ present: ['memories_revision_update'], missing: ['memories_revision_delete'] });
        db.run('CREATE TRIGGER memories_revision_delete AFTER INSERT ON memory_tags BEGIN SELECT 1; END');
        db.run('DROP TRIGGER memories_revision_update');
        expect(inspectRevisionCapture(db)).toEqual({ present: [], missing: ['memories_revision_update', 'memories_revision_delete'] });
    });

    it('reads sqlite_schema only', () => {
        const before = totalChanges();
        inspectRevisionCapture(db);
        expect(totalChanges()).toBe(before);
    });
});
