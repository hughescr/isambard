import type { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test';
import { createTestDatabase } from '../../helpers/sqlite-test-db';
import { pathNamespaceSchema, createMemoryPath } from '@/storage/memory-tool/types';
import { searchMemoryVectors } from '@/storage/memory-vec-store/search';
import { ensureVecTables, loadVecExtension, type VecDatabase } from '@/storage/memory-vec-store/vec-tables';

const options = { activeModel: 'current', nowSeconds: 100, query: new Uint8Array(128) };

describe('exact search over eligible memories', () => {
    let db: Database;
    let ready: VecDatabase;
    function seed(id: number, path: string, byte: number, expiry: number | null, model: string | null): void {
        db.run(`INSERT INTO memories(id,path,content,content_type,content_hash,created_at,updated_at,expires_at)
                VALUES(?,?,?,'text','changed','created','updated',?)`, [id, path, `content ${id}`, expiry]);
        const bytes = new Uint8Array(128);
        bytes[0] = byte;
        db.run('INSERT INTO memory_vec SELECT id, namespace, vec_bit(?) FROM memories WHERE id=?', [bytes, id]);
        if(model !== null) {
            db.run("INSERT INTO memory_embeddings VALUES (?, 'old hash', ?)", [id, model]);
        }
    }
    beforeEach(() => {
        db = createTestDatabase();
        const result = loadVecExtension(db);
        if(!result.ok) {
            throw result.error;
        }
        ready = result;
        ensureVecTables(ready);
        seed(4, '/state/far', 255, null, 'current');
        seed(3, '/state/z', 2, 101, 'current');
        seed(2, '/state/a', 1, null, 'current');
        seed(5, '/states/near', 0, null, 'current');
        seed(6, '/state/expired', 0, 100, 'current');
        seed(7, '/state/old-model', 0, null, 'old');
        seed(8, '/state/no-bookkeeping', 0, null, null);
        db.run("INSERT INTO memory_vec VALUES (9, 'state', vec_bit(?))", [new Uint8Array(128)]);
    });
    afterEach(() => {
        jest.restoreAllMocks();
        db.close();
    });

    const state = pathNamespaceSchema.parse('state');
    const a = { path: createMemoryPath('/state/a'), content: 'content 2', namespace: state, distance: 1 };
    const z = { path: createMemoryPath('/state/z'), content: 'content 3', namespace: state, distance: 1 };
    const far = { path: createMemoryPath('/state/far'), content: 'content 4', namespace: state, distance: 8 };
    const near = { path: createMemoryPath('/states/near'), content: 'content 5', namespace: pathNamespaceSchema.parse('states'), distance: 0 };

    it('filters before choosing K; a changed memory still returns its current text', () => {
        expect(searchMemoryVectors(ready, { ...options, namespace: 'state', limit: 2 })).toEqual([a, z]);
        expect(searchMemoryVectors(ready, { ...options, limit: 1 })).toEqual([near]);
    });

    it('uses the supplied query bits on both paths', () => {
        const query = new Uint8Array(128);
        query[0] = 255;
        const exact = { ...far, distance: 0 };
        expect(searchMemoryVectors(ready, { ...options, query, limit: 1 })).toEqual([exact]);
        expect(searchMemoryVectors(ready, { ...options, query, limit: 4097 })).toEqual([exact, { ...a, distance: 7 }, { ...z, distance: 7 }, { ...near, distance: 8 }]);
    });

    it.each([4096, 4097])('at limit %i issues exactly one statement; equal distances use increasing memory id', (limit) => {
        const query = spyOn(db, 'query');
        expect(searchMemoryVectors(ready, { ...options, namespace: 'state', limit })).toEqual([a, z, far]);
        expect(query).toHaveBeenCalledTimes(1);
        expect(query.mock.calls[0]?.[0]).toContain(limit === 4096 ? 'MATCH vec_bit' : 'vec_distance_hamming');
        expect(searchMemoryVectors(ready, { ...options, limit })).toEqual([near, a, z, far]);
    });

    it.each([4096, 4097])('at limit %i the order of ties never depends on the scan order', (limit) => {
        db.run('PRAGMA reverse_unordered_selects = ON');
        expect(searchMemoryVectors(ready, { ...options, namespace: 'state', limit })).toEqual([a, z, far]);
        expect(searchMemoryVectors(ready, { ...options, limit })).toEqual([near, a, z, far]);
        db.run('PRAGMA reverse_unordered_selects = OFF');
        expect(searchMemoryVectors(ready, { ...options, namespace: 'state', limit })).toEqual([a, z, far]);
        expect(searchMemoryVectors(ready, { ...options, limit })).toEqual([near, a, z, far]);
    });

    it('limits the scan to exactly the requested number of rows, ties by increasing id', () => {
        db.run(`WITH RECURSIVE n(i) AS (SELECT 100 UNION ALL SELECT i + 1 FROM n WHERE i < 4300)
                INSERT INTO memories(id,path,content,content_type,content_hash,created_at,updated_at)
                SELECT i, '/events/' || i, 'bulk', 'text', 'changed', 'created', 'updated' FROM n`);
        db.run('INSERT INTO memory_vec SELECT id, namespace, vec_bit(zeroblob(128)) FROM memories WHERE id >= 100');
        db.run("INSERT INTO memory_embeddings SELECT id, 'old hash', 'current' FROM memories WHERE id >= 100");
        const expectedPaths = ['/states/near', ...Array.from({ length: 4096 }, (_unused, index) => `/events/${100 + index}`)];
        for(const mode of ['ON', 'OFF']) {
            db.run(`PRAGMA reverse_unordered_selects = ${mode}`);
            const hits = searchMemoryVectors(ready, { ...options, limit: 4097 });
            expect(hits.map(hit => String(hit.path))).toEqual(expectedPaths);
            expect(hits.every(hit => hit.distance === 0)).toBe(true);
        }
        expect(searchMemoryVectors(ready, { ...options, namespace: 'events', limit: 4097 }).map(hit => String(hit.path))).toEqual([...expectedPaths.slice(1), '/events/4196']);
    });
});
