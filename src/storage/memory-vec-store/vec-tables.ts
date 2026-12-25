import type { Database } from 'bun:sqlite';
import { load } from 'sqlite-vec';
import type { DeleteMemoryVector } from '../memory-tool/backend';
import type { DeleteMemoryVectors } from '../sqlite/expiry-job';
import { immediateTransaction } from '../sqlite/transaction';
import { VectorIndexError } from '@/errors';

const loaded = Symbol('sqlite-vec loaded');

/** Connection capability issued only after sqlite-vec was successfully loaded. */
export interface VecDatabase {
    readonly [loaded]: true
    readonly ok:       true
    readonly db:       Database
}

/** An unavailable extension disables only the derived index, never the shared database. */
export function loadVecExtension(db: Database): VecDatabase | { ok: false, error: unknown } {
    try {
        load(db);
        return { ok: true, db, [loaded]: true };
    } catch (error) {
        return { ok: false, error };
    }
}

/** Creates the tables and runs optional synchronous setup in the same transaction. */
export function ensureVecTables({ db }: VecDatabase, setup?: () => undefined): void {
    immediateTransaction(db, () => {
        db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS memory_vec USING vec0(
            memory_id INTEGER PRIMARY KEY, namespace TEXT partition key, embedding bit[1024])`);
        db.run(`CREATE TABLE IF NOT EXISTS memory_embeddings (
            memory_id INTEGER PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
            content_hash TEXT NOT NULL, model TEXT NOT NULL) STRICT`);
        setup?.();
    });
}

/** Rebuild only derived data. The next enabled startup recreates both tables. */
export function dropVecTables({ db }: VecDatabase): void {
    immediateTransaction(db, () => {
        db.run('DROP TABLE IF EXISTS memory_vec');
        db.run('DROP TABLE IF EXISTS memory_embeddings');
    });
}

function checkConnection(ready: VecDatabase, db: Database): void {
    if(ready.db !== db) {
        throw new VectorIndexError('Vector delete hook called with a different connection');
    }
}

/** Bind the hook to the connection; the memory backend owns the surrounding transaction. */
export function deleteMemoryVector(ready: VecDatabase): DeleteMemoryVector {
    return (db, id) => {
        checkConnection(ready, db);
        db.query('DELETE FROM memory_vec WHERE memory_id = ?').run(id);
    };
}

/** Same contract as the single delete; json_each avoids SQLite's bind-variable limit. */
export function deleteMemoryVectors(ready: VecDatabase): DeleteMemoryVectors {
    return (db, ids) => {
        checkConnection(ready, db);
        db.query('DELETE FROM memory_vec WHERE memory_id IN (SELECT value FROM json_each(?))').run(JSON.stringify(ids));
    };
}
