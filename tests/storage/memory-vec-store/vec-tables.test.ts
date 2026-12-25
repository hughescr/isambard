import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test';
import { createTestDatabase } from '../../helpers/sqlite-test-db';
import { VectorIndexError } from '@/errors';
import { dropVecTables } from '@/storage';
import { deleteMemoryVector, deleteMemoryVectors, ensureVecTables, loadVecExtension, type VecDatabase } from '@/storage/memory-vec-store/vec-tables';
import { immediateTransaction } from '@/storage/sqlite/transaction';

const insertMemory = `INSERT INTO memories(path, content, content_hash, content_type, created_at, updated_at)
                      VALUES (?, 'text', 'hash', 'text', 'created', 'updated')`;

describe('vector tables in the memory database', () => {
    let db: Database;
    let ready: VecDatabase;
    beforeEach(() => {
        db = createTestDatabase();
        const result = loadVecExtension(db);
        if(!result.ok) {
            throw result.error;
        }
        ready = result;
    });
    afterEach(() => {
        jest.restoreAllMocks();
        db.close();
    });

    function seed(): void {
        ensureVecTables(ready);
        for(const id of [1, 2, 3]) {
            db.run(insertMemory, [`/state/${id}`]);
            db.run('INSERT INTO memory_vec VALUES (?, ?, vec_bit(?))', [id, 'state', new Uint8Array(128)]);
            db.run('INSERT INTO memory_embeddings VALUES (?, ?, ?)', [id, 'hash', 'model']);
        }
    }
    function ids(table: 'memory_vec' | 'memory_embeddings'): number[][] {
        return db.query<number[], []>(`SELECT memory_id FROM ${table} ORDER BY memory_id`).values() as number[][];
    }

    it('preserves existing vectors and bookkeeping, and rebuilds after drop without changing schema version', () => {
        seed();
        const version = db.query('PRAGMA user_version').get();
        ensureVecTables(ready);
        expect(ids('memory_vec')).toEqual([[1], [2], [3]]);
        expect(ids('memory_embeddings')).toEqual([[1], [2], [3]]);
        dropVecTables(ready);
        expect(db.query("SELECT name FROM sqlite_schema WHERE name IN ('memory_vec','memory_embeddings')").all()).toEqual([]);
        ensureVecTables(ready);
        expect(ids('memory_vec')).toEqual([]);
        expect(ids('memory_embeddings')).toEqual([]);
        expect(db.query('PRAGMA user_version').get()).toEqual(version);
    });

    it('creates the vec0 table with a namespace partition key and 1024-bit vectors, and the strict bookkeeping table', () => {
        ensureVecTables(ready);
        const sql = (name: string) => (db.query<{ sql: string }, [string]>('SELECT sql FROM sqlite_schema WHERE name = ?').get(name)?.sql ?? '').replaceAll(/\s+/gu, ' ');
        expect(sql('memory_vec')).toBe('CREATE VIRTUAL TABLE memory_vec USING vec0( memory_id INTEGER PRIMARY KEY, namespace TEXT partition key, embedding bit[1024])');
        expect(sql('memory_embeddings')).toBe('CREATE TABLE memory_embeddings ( memory_id INTEGER PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE, content_hash TEXT NOT NULL, model TEXT NOT NULL) STRICT');
    });

    it('requires a bit vector and enforces strict bookkeeping and a foreign key', () => {
        ensureVecTables(ready);
        expect(() => db.run('INSERT INTO memory_vec VALUES (1, ?, ?)', ['state', new Uint8Array(128)])).toThrow();
        expect(() => db.run("INSERT INTO memory_embeddings VALUES (1, 'hash', 'model')")).toThrow('FOREIGN KEY');
        expect(db.query("SELECT strict FROM pragma_table_list WHERE name = 'memory_embeddings'").get()).toEqual({ strict: 1 });
    });

    it('deletes singular and expiry vectors inside the caller transaction; rollback restores all three tables', () => {
        seed();
        const single = deleteMemoryVector(ready);
        const bulk = deleteMemoryVectors(ready);
        const rollback = new Error('rollback');
        expect(() => immediateTransaction(db, () => {
            single(db, 2);
            db.run('DELETE FROM memories WHERE id=2');
            expect(ids('memory_vec')).toEqual([[1], [3]]);
            expect(ids('memory_embeddings')).toEqual([[1], [3]]);
            throw rollback;
        })).toThrow(rollback);
        expect(ids('memory_vec')).toEqual([[1], [2], [3]]);
        expect(ids('memory_embeddings')).toEqual([[1], [2], [3]]);
        immediateTransaction(db, () => {
            bulk(db, [1, 3]);
            db.run('DELETE FROM memories WHERE id IN (1,3)');
        });
        expect(ids('memory_vec')).toEqual([[2]]);
        expect(ids('memory_embeddings')).toEqual([[2]]);
    });

    it('rejects hooks installed on a different connection', () => {
        using other = createTestDatabase();
        expect(() => deleteMemoryVector(ready)(other, 1)).toThrow('different connection');
        expect(() => deleteMemoryVectors(ready)(other, [1])).toThrow('different connection');
        expect(() => deleteMemoryVector(ready)(other, 1)).toThrow(VectorIndexError);
        expect(() => deleteMemoryVectors(ready)(other, [1])).toThrow(VectorIndexError);
    });

    it('returns the original load failure and leaves storage open', () => {
        using other = createTestDatabase();
        const error = new Error('extension unavailable');
        spyOn(other, 'loadExtension').mockImplementation(() => {
            throw error;
        });
        expect(loadVecExtension(other)).toEqual({ ok: false, error });
        expect(other.run(insertMemory, ['/events/new']).changes).toBe(1);
    });

    it('reads, writes and deletes memories on a fresh connection without loading the extension', () => {
        seed();
        using plain = Database.deserialize(db.serialize());
        plain.run('PRAGMA foreign_keys=ON');
        expect(() => plain.query('SELECT * FROM memory_vec').all()).toThrow('no such module: vec0');
        expect(plain.query('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' });
        expect(plain.run(insertMemory, ['/events/new']).changes).toBe(1);
        expect(plain.query('SELECT content FROM memories WHERE id=1').get()).toEqual({ content: 'text' });
        expect(plain.run('DELETE FROM memories WHERE id=1').changes).toBe(1);
        expect(plain.query('SELECT memory_id FROM memory_embeddings ORDER BY memory_id').values()).toEqual([[2], [3]]);
    });
});
