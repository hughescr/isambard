/**
 * The memory id contract the verifier checks on its own (#155): production orders and pages memories
 * with equal timestamps by `id`, and the migration assigns ids in the order (`created_at`, then
 * `path`), both plain code-unit text. The verifier reads the ids back in id order and requires the
 * paths to follow that order, every id a positive integer; it never asks for particular numbers.
 */
import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { differ, newReport, type Difference } from '../../../../tools/migrate/verify/report';
import { verifyDatabase } from '../../../../tools/migrate/verify/verify';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';

const EARLY = '2026-01-01T00:00:00.000Z';
const MIDDLE = '2026-02-01T00:00:00.000Z';
const LATE = '2026-03-01T00:00:00.000Z';
const cutoff = { cutoffMs: 1000 };

/** What the report holds for a difference: text reduced to a length and hash. */
function reported(difference: Difference): Difference {
    const report = newReport();
    differ(report, difference);
    return report.differences[0];
}

interface Memory {
    path:      string
    createdAt: string
}

/** In the contract's order: created_at, then path (`/a` before `/b` at one instant). */
const memories: Memory[] = [
    { path: '/state/a', createdAt: EARLY },
    { path: '/state/b', createdAt: EARLY },
    { path: '/state/c', createdAt: MIDDLE },
    { path: '/state/d', createdAt: LATE },
];

function keysOf({ path }: Memory): { PK: string, SK: string } {
    return { PK: 'DIR#/state', SK: `FILE#${path.slice('/state/'.length)}` };
}

function exportLine({ path, createdAt }: Memory): string {
    return JSON.stringify({
        PK:          { S: keysOf({ path, createdAt }).PK },
        SK:          { S: keysOf({ path, createdAt }).SK },
        path:        { S: path },
        content:     { S: `content of ${path}` },
        contentType: { S: 'text/plain' },
        createdAt:   { S: createdAt },
        updatedAt:   { S: LATE },
        GSI1PK:      { S: 'LAYER#state' },
        GSI1SK:      { S: `UPDATED#${LATE}` },
    });
}

/** A database holding `memories` with `ids[i]` as the id of `memories[i]`, every other column as the contract maps it. */
function databaseWithIds(ids: readonly number[], rows: readonly Memory[] = memories) {
    const db = createTestDatabase();
    for(const [index, { path, createdAt }] of rows.entries()) {
        const hash = createHash('sha256').update(`${path}\ncontent of ${path}`).digest('hex');
        db.run("INSERT INTO memories (id, path, content, content_type, content_hash, created_at, updated_at) VALUES (?, ?, ?, 'text/plain', ?, ?, ?)", [ids[index], path, `content of ${path}`, hash, createdAt, LATE]);
    }
    return db;
}

function lines(rows: readonly Memory[] = memories): string[] {
    // Scan order, not id order.
    return rows.toReversed().map(row => exportLine(row));
}

describe('memory id order', () => {
    it.each([
        ['consecutive ids from 1', [1, 2, 3, 4]],
        ['ids that are not consecutive and do not start at 1', [7, 9, 40, 1000]],
    ])('verifies ids that follow (created_at, path), %s', async (_name, ids) => {
        using db = databaseWithIds(ids);
        const result = await verifyDatabase(db, lines(), cutoff);
        expect(result.differences).toEqual([]);
        expect(result.verified).toBe(true);
    });

    it('reports a negated id, naming the memory', async () => {
        using db = databaseWithIds([1, -2, 3, 4]);
        const result = await verifyDatabase(db, lines(), cutoff);
        expect(result.verified).toBe(false);
        expect(result.differences).toContainEqual(reported({ store: 'memory', table: 'memories', keys: keysOf(memories[1]), column: 'id', expected: 'a positive integer', found: -2 }));
    });

    it('reports an id of zero', async () => {
        using db = databaseWithIds([0, 1, 2, 3]);
        const result = await verifyDatabase(db, lines(), cutoff);
        expect(result.differences).toContainEqual(reported({ store: 'memory', table: 'memories', keys: keysOf(memories[0]), column: 'id', expected: 'a positive integer', found: 0 }));
    });

    it('reports two memories of equal created_at whose ids are swapped, naming the first one out of order', async () => {
        using db = databaseWithIds([2, 1, 3, 4]);
        const result = await verifyDatabase(db, lines(), cutoff);
        expect(result.verified).toBe(false);
        expect(result.differenceCount).toBe(1);
        expect(result.differences).toEqual([reported({ store: 'memory', table: 'memories', keys: keysOf(memories[0]), column: 'id', expected: 'in legacy (created_at, path) order', found: 2 })]);
    });

    it('reports two memories of different created_at whose ids are swapped', async () => {
        using db = databaseWithIds([1, 4, 3, 2]);
        const result = await verifyDatabase(db, lines(), cutoff);
        expect(result.differenceCount).toBe(1);
        expect(result.differences).toEqual([reported({ store: 'memory', table: 'memories', keys: keysOf(memories[1]), column: 'id', expected: 'in legacy (created_at, path) order', found: 4 })]);
    });

    it('compares the creation time as text before the path, so a later memory with a smaller path still follows an earlier one', async () => {
        const rows: Memory[] = [{ path: '/state/z', createdAt: EARLY }, { path: '/state/a', createdAt: MIDDLE }];
        using ok = databaseWithIds([1, 2], rows);
        const good = await verifyDatabase(ok, lines(rows), cutoff);
        expect(good.verified).toBe(true);
        using bad = databaseWithIds([2, 1], rows);
        const result = await verifyDatabase(bad, lines(rows), cutoff);
        expect(result.differences).toEqual([reported({ store: 'memory', table: 'memories', keys: keysOf(rows[0]), column: 'id', expected: 'in legacy (created_at, path) order', found: 2 })]);
    });

    it('orders paths by code unit, not by locale', async () => {
        // Code-unit order puts every upper-case letter before every lower-case one: '/state/B' < '/state/a'.
        const rows: Memory[] = [{ path: '/state/B', createdAt: EARLY }, { path: '/state/a', createdAt: EARLY }];
        using ok = databaseWithIds([1, 2], rows);
        const good = await verifyDatabase(ok, lines(rows), cutoff);
        expect(good.verified).toBe(true);
        using bad = databaseWithIds([2, 1], rows);
        const result = await verifyDatabase(bad, lines(rows), cutoff);
        expect(result.verified).toBe(false);
    });

    it('falls back to the path only on an equal creation time, whichever order the export lists the memories in', async () => {
        const rows: Memory[] = [{ path: '/state/a', createdAt: EARLY }, { path: '/state/z', createdAt: EARLY }];
        using db = databaseWithIds([1, 2], rows);
        const results = await Promise.all([rows, rows.toReversed()].map(async exported => verifyDatabase(db, lines(exported), cutoff)));
        expect(results.map(({ differences }) => differences)).toEqual([[], []]);
    });

    it('reports the id of an extra memory that is not a positive integer, with no legacy keys', async () => {
        using db = databaseWithIds([1, 2, 3, 4]);
        const stray = { path: '/state/stray', createdAt: EARLY };
        db.run("INSERT INTO memories (id, path, content, content_type, content_hash, created_at, updated_at) VALUES (-1, ?, 'x', 'text/plain', ?, ?, ?)", [stray.path, createHash('sha256').update(`${stray.path}\nx`).digest('hex'), EARLY, LATE]);
        const result = await verifyDatabase(db, lines(), cutoff);
        expect(result.differences).toContainEqual(reported({ store: 'memory', table: 'memories', keys: null, column: 'id', expected: 'a positive integer', found: -1 }));
    });

    it('names a missing memory once and does not also call the remaining ids out of order', async () => {
        using db = databaseWithIds([1, 3, 4], memories.filter(({ path }) => path !== '/state/b'));
        const result = await verifyDatabase(db, lines(), cutoff);
        expect(result.differenceCount).toBe(1);
        expect(result.differences[0]).toMatchObject({ table: 'memories', keys: keysOf(memories[1]), column: 'path' });
    });

    it('does not count an extra row in the order, so only the extra row is reported', async () => {
        // The stray has the smallest id, so it is read back first and must not shift the others out of line.
        using db = databaseWithIds([2, 3, 4, 5]);
        const stray = { path: '/state/stray', createdAt: EARLY };
        db.run("INSERT INTO memories (id, path, content, content_type, content_hash, created_at, updated_at) VALUES (1, ?, 'x', 'text/plain', ?, ?, ?)", [stray.path, createHash('sha256').update(`${stray.path}\nx`).digest('hex'), EARLY, LATE]);
        const result = await verifyDatabase(db, lines(), cutoff);
        expect(result.differences.map(({ column }) => column)).toEqual(['path']);
    });
});
