/* eslint-disable n/no-sync -- one real file for the read-only check: node:fs/promises is mocked by tests/setup.ts, and bun:sqlite is synchronous */
import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import nodePath from 'node:path';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import {
    asRollbackJournalImage,
    checkFtsIntegrity,

    ensureMemoryFts,
    FTS_TOKENIZER,
    inspectMemoryFts,

    MEMORY_FTS_SPEC,
    MEMORY_FTS_TABLE,
    MEMORY_FTS_TRIGGERS
} from '@/storage/memory-fts/fts-index';
import { MemoryToolBackend } from '@/storage/memory-tool/backend';
import { createMemoryPath, createContentType } from '@/storage/memory-tool/types';
import { createExpiryJob } from '@/storage/sqlite/expiry-job';

let db: Database;

beforeEach(() => {
    db = createTestDatabase();
});

afterEach(() => {
    jest.restoreAllMocks();
    db.close();
});

function insert(path: string, content: string, expiresAt: number | null = null): number {
    return db.run(
        "INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at, expires_at) VALUES (?, ?, 'text/plain', 'h', 't', 't', ?)",
        [path, content, expiresAt]
    ).lastInsertRowid as number;
}

/** The ids whose postings match `term` (a single already-quoted FTS5 expression), straight from the index. */
function hits(term: string): number[] {
    return db.query<{ rowid: number }, [string]>('SELECT rowid FROM memory_fts WHERE memory_fts MATCH ? ORDER BY rowid').all(`"${term}"`).map(row => row.rowid);
}

function schemaNames(): string[] {
    return db.query<{ name: string }, []>(String.raw`SELECT name FROM sqlite_schema WHERE name LIKE 'memory\_fts%' ESCAPE '\' ORDER BY name`).all().map(row => row.name);
}

function totalChanges(): number {
    return (db.query<{ n: number }, []>('SELECT total_changes() AS n').get() as { n: number }).n;
}

/** Fails when the index disagrees with the `memories` table. */
function expectConsistent(): void {
    expect(checkFtsIntegrity(db, [MEMORY_FTS_SPEC])).toEqual([undefined]);
}

describe('the index objects', () => {
    it('are one table and three triggers', () => {
        expect(MEMORY_FTS_TABLE).toBe('memory_fts');
        expect(MEMORY_FTS_TRIGGERS).toEqual(['memory_fts_ai', 'memory_fts_ad', 'memory_fts_au']);
    });
});

describe('the shared tokenizer', () => {
    it('is the one both keyword indexes are created with', () => {
        ensureMemoryFts(db);
        const { sql } = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_schema WHERE name = 'memory_fts'").get() as { sql: string };
        expect(FTS_TOKENIZER).toBe('unicode61 remove_diacritics 2');
        expect(sql).toContain("tokenize='unicode61 remove_diacritics 2'");
    });
});

describe('ensureMemoryFts', () => {
    it('builds the table and the three triggers, and indexes the rows that already exist', () => {
        const id = insert('/state/old', 'glacier trip');
        expect(inspectMemoryFts(db)).toEqual({ present: [], missing: [MEMORY_FTS_TABLE, ...MEMORY_FTS_TRIGGERS] });
        expect(ensureMemoryFts(db)).toBe(true);
        expect(inspectMemoryFts(db)).toEqual({ present: [MEMORY_FTS_TABLE, ...MEMORY_FTS_TRIGGERS], missing: [] });
        expect(schemaNames()).toEqual([
            'memory_fts', 'memory_fts_ad', 'memory_fts_ai', 'memory_fts_au',
            'memory_fts_config', 'memory_fts_data', 'memory_fts_docsize', 'memory_fts_idx',
        ]);
        expect(hits('glacier')).toEqual([id]);
        expect(hits('old')).toEqual([id]);
        expectConsistent();
    });

    it('does nothing when everything is there', () => {
        ensureMemoryFts(db);
        db.run("INSERT INTO memory_fts(rowid, path, content) VALUES (99, '/ghost', 'phantom')");
        const run = spyOn(db, 'run');
        const before = totalChanges();
        expect(ensureMemoryFts(db)).toBe(false);
        expect(run.mock.calls.map(([sql]) => sql)).toEqual(['BEGIN IMMEDIATE', 'COMMIT']);
        expect(totalChanges()).toBe(before);
        expect(hits('phantom')).toEqual([99]);
    });

    it.each([...MEMORY_FTS_TRIGGERS])('rebuilds when the trigger %s is missing, healing a stale posting', (trigger) => {
        const id = insert('/state/a', 'glacier');
        ensureMemoryFts(db);
        db.run(`DROP TRIGGER ${trigger}`);
        db.run("INSERT INTO memory_fts(rowid, path, content) VALUES (99, '/ghost', 'phantom')");
        expect(inspectMemoryFts(db).missing).toEqual([trigger]);
        expect(ensureMemoryFts(db)).toBe(true);
        expect(inspectMemoryFts(db).missing).toEqual([]);
        expect(hits('phantom')).toEqual([]);
        expect(hits('glacier')).toEqual([id]);
        expectConsistent();
    });

    it('rebuilds when the table is missing but the triggers remain', () => {
        const id = insert('/state/a', 'glacier');
        ensureMemoryFts(db);
        db.run('DROP TABLE memory_fts');
        expect(inspectMemoryFts(db).missing).toEqual(['memory_fts']);
        expect(ensureMemoryFts(db)).toBe(true);
        expect(inspectMemoryFts(db).missing).toEqual([]);
        expect(hits('glacier')).toEqual([id]);
        expectConsistent();
    });

    it('rebuilds when only some triggers remain, whichever one', () => {
        insert('/state/a', 'glacier');
        ensureMemoryFts(db);
        db.run('DROP TRIGGER memory_fts_ai');
        db.run('DROP TRIGGER memory_fts_au');
        expect(inspectMemoryFts(db).present).toEqual(['memory_fts', 'memory_fts_ad']);
        expect(ensureMemoryFts(db)).toBe(true);
        expect(inspectMemoryFts(db).present).toEqual([MEMORY_FTS_TABLE, ...MEMORY_FTS_TRIGGERS]);
    });

    it('is not fooled by an ordinary table with the name of a missing trigger, and leaves that table alone', () => {
        const id = insert('/state/a', 'glacier');
        ensureMemoryFts(db);
        db.run('DROP TRIGGER memory_fts_ad');
        db.run('CREATE TABLE memory_fts_ad (note TEXT)');
        db.run("INSERT INTO memory_fts_ad VALUES ('keep me')");
        expect(inspectMemoryFts(db).missing).toEqual(['memory_fts_ad']);
        expect(ensureMemoryFts(db)).toBe(true);
        expect(inspectMemoryFts(db).missing).toEqual([]);
        expect(db.query('SELECT note FROM memory_fts_ad').values()).toEqual([['keep me']]);
        expect(db.query<{ type: string }, []>("SELECT type FROM sqlite_schema WHERE name = 'memory_fts_ad' ORDER BY type").all().map(row => row.type)).toEqual(['table', 'trigger']);
        db.run('DELETE FROM memories WHERE id = ?', [id]);
        expect(hits('glacier')).toEqual([]);
        expectConsistent();
    });

    it('does not count a trigger of the right name that is on another table', () => {
        ensureMemoryFts(db);
        db.run('DROP TRIGGER memory_fts_au');
        db.run('CREATE TABLE other (id INTEGER)');
        db.run('CREATE TRIGGER memory_fts_au AFTER INSERT ON other BEGIN SELECT 1; END');
        expect(inspectMemoryFts(db).missing).toEqual(['memory_fts_au']);
    });

    it.each([
        ['an ordinary table', 'CREATE TABLE memory_fts (path TEXT, content TEXT)'],
        ['a virtual table of another module', 'CREATE VIRTUAL TABLE memory_fts USING fts4(path, content)'],
    ])('does not count %s of the name memory_fts as the keyword index table', (_label, create) => {
        db.run(create);
        expect(inspectMemoryFts(db).missing).toEqual([MEMORY_FTS_TABLE, ...MEMORY_FTS_TRIGGERS]);
    });

    it('leaves no index object behind when it fails part-way, and the connection usable', () => {
        insert('/state/a', 'glacier');
        const run = db.run.bind(db);
        spyOn(db, 'run').mockImplementation(((sql: string, ...rest: unknown[]) => {
            if(sql.includes('rebuild')) {
                throw new Error('boom');
            }
            return (run as (sql: string, ...rest: unknown[]) => unknown)(sql, ...rest);
        }) as typeof db.run);
        expect(() => ensureMemoryFts(db)).toThrow('boom');
        expect(db.inTransaction).toBe(false);
        expect(schemaNames()).toEqual([]);
        jest.restoreAllMocks();
        expect(ensureMemoryFts(db)).toBe(true);
    });

    it('keeps a partial index, with its postings, when the rebuild fails, and leaves no transaction open', () => {
        const id = insert('/state/a', 'glacier');
        ensureMemoryFts(db);
        db.run('DROP TRIGGER memory_fts_au');
        db.run("INSERT INTO memory_fts(rowid, path, content) VALUES (99, '/ghost', 'phantom')");
        const before = schemaNames();
        const run = db.run.bind(db);
        spyOn(db, 'run').mockImplementation(((sql: string, ...rest: unknown[]) => {
            if(sql.includes('rebuild')) {
                throw new Error('boom');
            }
            return (run as (sql: string, ...rest: unknown[]) => unknown)(sql, ...rest);
        }) as typeof db.run);
        expect(() => ensureMemoryFts(db)).toThrow('boom');
        expect(db.inTransaction).toBe(false);
        expect(schemaNames()).toEqual(before);
        expect(inspectMemoryFts(db).missing).toEqual(['memory_fts_au']);
        expect(hits('glacier')).toEqual([id]);
        expect(hits('phantom')).toEqual([99]);
        jest.restoreAllMocks();
        expect(ensureMemoryFts(db)).toBe(true);
        expect(hits('phantom')).toEqual([]);
        expectConsistent();
    });

    it('refuses to run inside another transaction rather than nesting', () => {
        db.run('BEGIN');
        expect(() => ensureMemoryFts(db)).toThrow();
        db.run('ROLLBACK');
    });
});

describe('the triggers keep the index in step', () => {
    beforeEach(() => {
        ensureMemoryFts(db);
    });

    it('index an insert', () => {
        const id = insert('/state/a', 'glacier trip');
        expect(hits('glacier')).toEqual([id]);
        expect(hits('a')).toEqual([id]);
        expectConsistent();
    });

    it('index the path as well as the content, folding case and accents', () => {
        const id = insert('/state/Crème', 'Zoë');
        expect(hits('creme')).toEqual([id]);
        expect(hits('ZOE')).toEqual([id]);
        expectConsistent();
    });

    it('re-index an upsert that replaces the content', () => {
        const id = insert('/state/a', 'glacier trip');
        db.run(`INSERT INTO memories (path, content, content_type, content_hash, created_at, updated_at)
                VALUES ('/state/a', 'volcano', 'text/plain', 'h2', 't', 't')
                ON CONFLICT(path) DO UPDATE SET content = excluded.content, content_hash = excluded.content_hash`);
        expect(hits('glacier')).toEqual([]);
        expect(hits('volcano')).toEqual([id]);
        expectConsistent();
    });

    it('re-index an update of the content', () => {
        const id = insert('/state/a', 'glacier');
        db.run('UPDATE memories SET content = ? WHERE id = ?', ['volcano', id]);
        expect(hits('glacier')).toEqual([]);
        expect(hits('volcano')).toEqual([id]);
        expect(hits('a')).toEqual([id]);
        expectConsistent();
    });

    it('re-index a change of path alone', () => {
        const id = insert('/state/a', 'glacier');
        db.run("UPDATE memories SET path = '/notes/zebra' WHERE id = ?", [id]);
        expect(hits('a')).toEqual([]);
        expect(hits('zebra')).toEqual([id]);
        expect(hits('glacier')).toEqual([id]);
        expectConsistent();
    });

    it('drop a deleted row', () => {
        const id = insert('/state/a', 'glacier');
        insert('/state/b', 'glacier');
        db.run('DELETE FROM memories WHERE id = ?', [id]);
        expect(hits('glacier')).toHaveLength(1);
        expect(hits('a')).toEqual([]);
        expectConsistent();
    });

    it('drop the rows the expiry job deletes, and keep the unexpired ones', () => {
        insert('/state/gone', 'glacier', 50);
        const kept = insert('/state/kept', 'glacier', 500);
        const result = createExpiryJob({
            db, now: () => 100_000, hooks: { deleteExpiredOutbox: () => 0 }, logger: { error: jest.fn(), info: jest.fn() },
        }).runOnce();
        expect(result.deleted.memories).toBe(1);
        expect(hits('glacier')).toEqual([kept]);
        expect(hits('gone')).toEqual([]);
        expectConsistent();
    });

    it('index an expiring memory like any other', () => {
        const id = insert('/state/a', 'glacier', 1);
        expect(hits('glacier')).toEqual([id]);
    });

    it('do not touch the index for an access-count update', () => {
        const id = insert('/state/a', 'glacier');
        const before = totalChanges();
        db.run("UPDATE memories SET access_count = access_count + 1, last_accessed_at = 'now' WHERE id = ?", [id]);
        expect(totalChanges() - before).toBe(1);
    });

    it('do not touch the index for an update that names the content but leaves it unchanged', () => {
        const id = insert('/state/a', 'glacier');
        const before = totalChanges();
        db.run("UPDATE memories SET content = 'glacier', path = '/state/a', metadata = '{\"k\":1}' WHERE id = ?", [id]);
        expect(totalChanges() - before).toBe(1);
        expectConsistent();
    });

    it('do touch the index when the content really changes', () => {
        const id = insert('/state/a', 'glacier');
        const before = totalChanges();
        db.run("UPDATE memories SET content = 'volcano' WHERE id = ?", [id]);
        expect(totalChanges() - before).toBeGreaterThan(1);
    });

    it('stay right through the memory backend', async () => {
        const backend = new MemoryToolBackend(db);
        const path = createMemoryPath('/state/via-backend');
        const contentType = createContentType('text/plain');
        await backend.create({ path, content: 'glacier', contentType, metadata: {} });
        const [{ id }] = db.query<{ id: number }, [string]>('SELECT id FROM memories WHERE path = ?').all(path) as [{ id: number }];
        expect(hits('glacier')).toEqual([id]);
        await backend.create({ path, content: 'volcano', contentType, metadata: {} });
        expect(hits('glacier')).toEqual([]);
        expect(hits('volcano')).toEqual([id]);
        await backend.update(path, { content: 'tundra' });
        expect(hits('volcano')).toEqual([]);
        expect(hits('tundra')).toEqual([id]);
        await backend.update(path, { metadata: { note: 1 } });
        expect(hits('tundra')).toEqual([id]);
        await backend.delete(path);
        expect(hits('tundra')).toEqual([]);
        expectConsistent();
    });
});

describe('asRollbackJournalImage', () => {
    it('sets the write and read version bytes of the header to the rollback-journal value and changes nothing else', () => {
        const image = Uint8Array.from({ length: 100 }, (_, index) => 100 + index);
        const expected = Uint8Array.from(image);
        expected[18] = 1;
        expected[19] = 1;
        expect(asRollbackJournalImage(image)).toEqual(expected);
    });

    it('edits the image it is given, which is already a private copy', () => {
        const image = Uint8Array.from({ length: 100 }, () => 2);
        expect(asRollbackJournalImage(image)).toBe(image);
    });
});

describe('checkFtsIntegrity', () => {
    it('is clean for a consistent index', () => {
        ensureMemoryFts(db);
        insert('/state/a', 'glacier');
        expect(checkFtsIntegrity(db, [MEMORY_FTS_SPEC])).toEqual([undefined]);
    });

    it('names the failure when the index disagrees with the memories', () => {
        ensureMemoryFts(db);
        insert('/state/a', 'glacier');
        db.run("INSERT INTO memory_fts(rowid, path, content) VALUES (99, '/ghost', 'phantom')");
        expect(checkFtsIntegrity(db, [MEMORY_FTS_SPEC])[0]).toMatch(/malformed/);
    });

    it('reports the failure as the error\'s string form, its class name first', () => {
        ensureMemoryFts(db);
        insert('/state/a', 'glacier');
        db.run("INSERT INTO memory_fts(rowid, path, content) VALUES (99, '/ghost', 'phantom')");
        expect(checkFtsIntegrity(db, [MEMORY_FTS_SPEC])[0]).toMatch(/^\w*Error: .*malformed/);
    });

    it('closes its private copy, whether the check passes or fails', () => {
        ensureMemoryFts(db);
        insert('/state/a', 'glacier');
        const close = spyOn(Database.prototype, 'close');
        checkFtsIntegrity(db, [MEMORY_FTS_SPEC]);
        expect(close).toHaveBeenCalledTimes(1);
        db.run("INSERT INTO memory_fts(rowid, path, content) VALUES (99, '/ghost', 'phantom')");
        checkFtsIntegrity(db, [MEMORY_FTS_SPEC]);
        expect(close).toHaveBeenCalledTimes(2);
    });

    it('propagates a failure to copy the source, opening no copy to close', () => {
        const failure = new Error('cannot serialize');
        spyOn(db, 'serialize').mockImplementation(() => {
            throw failure;
        });
        const close = spyOn(Database.prototype, 'close');
        expect(() => checkFtsIntegrity(db, [MEMORY_FTS_SPEC])).toThrow(failure);
        expect(close).not.toHaveBeenCalled();
    });

    it('copies the source once, as a serialized image, whatever the number of indexes', () => {
        ensureMemoryFts(db);
        insert('/state/a', 'glacier');
        const serialize = spyOn(db, 'serialize');
        expect(checkFtsIntegrity(db, [MEMORY_FTS_SPEC, MEMORY_FTS_SPEC])).toEqual([undefined, undefined]);
        expect(serialize).toHaveBeenCalledTimes(1);
    });

    it('copies nothing for an empty list', () => {
        const serialize = spyOn(db, 'serialize');
        expect(checkFtsIntegrity(db, [])).toEqual([]);
        expect(serialize).not.toHaveBeenCalled();
    });

    it('checks a file in write-ahead-log mode from a read-only connection, rows still in the log included', () => {
        const dir = mkdtempSync(nodePath.join(tmpdir(), 'fts-wal-'));
        const file = nodePath.join(dir, 'a.sqlite');
        const writer = new Database(file);
        writer.run('PRAGMA journal_mode = WAL');
        writer.run('CREATE TABLE memories (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, content TEXT NOT NULL)');
        writer.run("CREATE VIRTUAL TABLE memory_fts USING fts5(path, content, content='memories', content_rowid='id')");
        writer.run("INSERT INTO memories (path, content) VALUES ('/a/b', 'glacier')");
        writer.run("INSERT INTO memory_fts(rowid, path, content) VALUES (1, '/a/b', 'glacier')");
        // The writer stays open, so the last rows are in the log and the file alone does not hold them.
        const readOnly = new Database(file, { readonly: true });
        const deserialize = spyOn(Database, 'deserialize');
        try {
            expect(checkFtsIntegrity(readOnly, [MEMORY_FTS_SPEC])).toEqual([undefined]);
            // The SQLite on macOS also opens a copy that is still marked as write-ahead-log; the one bundled with Bun on Linux does not.
            expect((deserialize.mock.calls[0][0] as Uint8Array).slice(18, 20)).toEqual(Uint8Array.of(1, 1));
            writer.run("INSERT INTO memory_fts(rowid, path, content) VALUES (99, '/ghost', 'phantom')");
            expect(checkFtsIntegrity(readOnly, [MEMORY_FTS_SPEC])[0]).toMatch(/malformed/);
        } finally {
            readOnly.close();
            writer.close();
            rmSync(dir, { recursive: true, force: true });
        }
    }, 5000);

    it('does not write to the source database', () => {
        ensureMemoryFts(db);
        insert('/state/a', 'glacier');
        const before = totalChanges();
        checkFtsIntegrity(db, [MEMORY_FTS_SPEC]);
        expect(totalChanges()).toBe(before);
        expect(db.inTransaction).toBe(false);
    });

    it('works from a read-only connection to a file', () => {
        const dir = mkdtempSync(nodePath.join(tmpdir(), 'fts-ro-'));
        const file = nodePath.join(dir, 'a.sqlite');
        const writer = new Database(file);
        writer.run('CREATE TABLE memories (id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, content TEXT NOT NULL)');
        writer.run("CREATE VIRTUAL TABLE memory_fts USING fts5(path, content, content='memories', content_rowid='id')");
        writer.run("INSERT INTO memories (path, content) VALUES ('/a/b', 'glacier')");
        writer.run("INSERT INTO memory_fts(rowid, path, content) VALUES (1, '/a/b', 'glacier')");
        writer.close();
        const readOnly = new Database(file, { readonly: true });
        try {
            expect(checkFtsIntegrity(readOnly, [MEMORY_FTS_SPEC])).toEqual([undefined]);
        } finally {
            readOnly.close();
            rmSync(dir, { recursive: true, force: true });
        }
    }, 5000);
});
