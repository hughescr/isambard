import { afterEach, describe, expect, it, jest, spyOn } from 'bun:test';
import { createHash } from 'node:crypto';
import { InvalidSource } from '../../../../tools/migrate/verify/model';
import { differ, newReport, type Difference } from '../../../../tools/migrate/verify/report';
import { verifyDatabase } from '../../../../tools/migrate/verify/verify';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { SCHEMA_VERSION } from '@/storage';

/** What the report holds for a difference: text and composites reduced to a length and hash. */
function reported(difference: Difference): Difference {
    const report = newReport();
    differ(report, difference);
    return report.differences[0];
}

function line(pk: string, sk: string, attributes: Record<string, unknown> = {}): string {
    return JSON.stringify({ PK: { S: pk }, SK: { S: sk }, ...attributes });
}
const at = '2026-01-01T00:00:00.000Z';
const cutoff = { cutoffMs: 1000 };
const memoryKeys = { PK: 'DIR#/identity', SK: 'FILE#note' };
const memoryFields = {
    content:        { S: 'hello' },
    path:           { S: '/identity/note' },
    contentType:    { S: 'text/plain' },
    contentPreview: { S: 'hello' },
    metadata:       { M: { accessCount: { S: 'bad' } } },
    tags:           { SS: ['Tag', 'TAG'] },
    createdAt:      { S: at },
    updatedAt:      { S: at },
    GSI1PK:         { S: 'LAYER#identity' },
    GSI1SK:         { S: `UPDATED#${at}` },
};
const memory = line(memoryKeys.PK, memoryKeys.SK, memoryFields);

function populateMemory(db: ReturnType<typeof createTestDatabase>, content: string): void {
    const path = '/identity/note';
    const hash = createHash('sha256').update(`${path}\n${content}`).digest('hex');
    db.run(`INSERT INTO memories (id,path,content,content_type,content_hash,created_at,updated_at)
        VALUES (71,?,?,'text/plain',?,?,?)`, [path, content, hash, at, at]);
    db.run("INSERT INTO memory_tags VALUES ('tag',71)");
}

afterEach(() => {
    jest.restoreAllMocks();
});

async function* stream(lines: string[]): AsyncGenerator<string> {
    yield* lines;
}

describe('export accountability', () => {
    it('verifies shuffled async lines, reports both normalization lists and separates primary and derived counts', async () => {
        using db = createTestDatabase();
        db.run(`INSERT INTO operational_state VALUES ('discord','checkpoint','!','${at}');
            INSERT INTO memories (id,path,content,content_type,content_hash,created_at,updated_at) VALUES
            (71,'/identity/note','hello','text/plain','fd4c247d11c6f371a6a5f681c2954014e52c7ca030475215e3f16f3ebecca9a8','${at}','${at}');
            INSERT INTO memory_tags VALUES ('tag',71);`);
        const result = await verifyDatabase(db, stream([
            line('TAG#tag', 'PATH#/identity/note'), line('CHANNEL#1', 'SEGMENT#22#33'),
            line('OPERATIONAL_STATE#discord', 'checkpoint', { content: { S: '!' }, updatedAt: { S: at } }),
            line('TAG#tag', 'META_COUNT'), line('CONTACT_LOOKUP#email#example', 'CONTACT#sample'), memory,
            line('PERSON#ALLOWLIST', 'INDEX'),
        ]), cutoff);
        expect(result.verified).toBe(true);
        expect(result.differences).toEqual([]);
        expect(result.differenceCount).toBe(0);
        expect(result.derivedRowCounts).toEqual({
            tagIndex:      { exported: 1, rebuilt: 1, delta: 0 },
            tagCounter:    { exported: 1, rebuilt: 1, delta: 0 },
            contactLookup: { exported: 1, rebuilt: 0, delta: -1 },
        });
        expect(result.tagCaseChanges).toEqual([memoryKeys]);
        expect(result.accessNormalisations).toEqual([{ keys: memoryKeys, reason: 'accessCount -> 0' }]);
        expect(result.counts.memory).toEqual({ exported: 1, expected: 2, found: 2, matched: 2, expired: 0 });
        expect(result.counts.operationalState).toEqual({ exported: 1, expected: 1, found: 1, matched: 1, expired: 0 });
        for(const store of ['tagIndex', 'tagCounter', 'contactLookup', 'allowlistIndex', 'segment'] as const) {
            expect(result.counts[store]).toEqual({ exported: 1, expected: 0, found: 0, matched: 0, expired: 0 });
        }
    });
    it('verifies memory metadata with a legacy negative zero against SQLite JSON zero', async () => {
        using db = createTestDatabase();
        populateMemory(db, 'hello');
        db.run('UPDATE memories SET metadata = ? WHERE id = 71', ['{"score":0}']);
        const exported = line(memoryKeys.PK, memoryKeys.SK, { ...memoryFields, metadata: { M: { score: { N: '-0' } } } });
        const result = await verifyDatabase(db, [exported], cutoff);
        expect(result.verified).toBe(true);
        expect(result.differences).toEqual([]);
    });
    it('reports a source-of-truth index membership mismatch even with no allowlist person rows', async () => {
        using db = createTestDatabase();
        const result = await verifyDatabase(db, [line('PERSON#ALLOWLIST', 'INDEX', { personIds: { SS: ['missing'] } })], cutoff);
        expect(result.verified).toBe(false);
        expect(result.differences).toEqual([expect.objectContaining({ store: 'allowlistIndex', keys: { PK: 'PERSON#ALLOWLIST', SK: 'INDEX' }, column: 'personIds' })]);
    });
    it('counts unknown, malformed and duplicate lines, but bounds samples and never includes row contents', async () => {
        using db = createTestDatabase();
        const result = await verifyDatabase(db, ['{secret-text', line('OTHER', 'x'), ...Array.from({ length: 103 }, () => line('TAG#one', 'META_COUNT'))], cutoff);
        expect(result.verified).toBe(false);
        expect(result.counts.unknown.exported).toBe(2);
        expect(result.differenceCount).toBe(104);
        expect(result.differences).toHaveLength(100);
        expect(result.differences[0]).toMatchObject({ column: 'line', line: 1, keys: null, found: { bytes: 12, sha256Prefix: expect.stringMatching(/^[0-9a-f]{12}$/u) } });
        expect(result.differences[1]).toMatchObject({ column: 'itemType', keys: { PK: 'OTHER', SK: 'x' } });
        expect(result.differences[2]).toMatchObject({ column: 'duplicate', expected: 1, found: 2 });
        expect(JSON.stringify(result)).not.toContain('secret-text');
    });
    it.each([
        ['version', { N: '1' }, { S: '1' }],
        ['GSI2PK', { S: 'TAG#tag' }, { N: '1' }],
        ['GSI2SK', { S: 'UPDATED#old' }, { BOOL: true }],
    ] as const)('verifies well-typed legacy %s but rejects a wrong type', async (attribute, valid, invalid) => {
        using db = createTestDatabase();
        populateMemory(db, 'hello');
        const result = await verifyDatabase(db, [line(memoryKeys.PK, memoryKeys.SK, { ...memoryFields, [attribute]: valid })], cutoff);
        expect(result.verified).toBe(true);
        expect(result.differences).toEqual([]);
        const bad = await verifyDatabase(db, [line(memoryKeys.PK, memoryKeys.SK, { ...memoryFields, [attribute]: invalid })], cutoff);
        expect(bad.verified).toBe(false);
        expect(bad.differences[0]).toMatchObject({ store: 'memory', table: 'export', keys: memoryKeys, column: 'item' });
    });
    it.each([
        ['matching', { S: 'a'.repeat(100) }, []],
        ['absent', undefined, [memoryKeys]],
        ['empty', { S: '' }, [memoryKeys]],
        ['stale and long', { S: 'private preview'.repeat(20) }, [memoryKeys]],
    ] as const)('verifies the %s preview case and only reports affected keys', async (_description, preview, changes) => {
        using db = createTestDatabase();
        const content = `${'a'.repeat(100)}tail`;
        populateMemory(db, content);
        const result = await verifyDatabase(db, [line(memoryKeys.PK, memoryKeys.SK, { ...memoryFields, content: { S: content }, contentPreview: preview })], cutoff);
        expect(result.verified).toBe(true);
        expect(result.differences).toEqual([]);
        expect(result.previewChanges).toEqual([...changes]);
    });
    it('verifies a memory with old-format or stale time index keys and lists its legacy keys, live memories only', async () => {
        using db = createTestDatabase();
        populateMemory(db, 'hello');
        const current = await verifyDatabase(db, [line(memoryKeys.PK, memoryKeys.SK, memoryFields)], cutoff);
        expect(current.staleIndexKeys).toEqual([]);
        for(const stale of [{ GSI1PK: { S: '/identity/note' }, GSI1SK: { S: `CREATED#${at}` } }, { GSI1SK: { S: 'UPDATED#2020-01-01T00:00:00.000Z' } }, { GSI1PK: { S: 'LAYER#state' } }]) {
            // eslint-disable-next-line eslint/no-await-in-loop -- each case reads the same database in turn.
            const result = await verifyDatabase(db, [line(memoryKeys.PK, memoryKeys.SK, { ...memoryFields, ...stale })], cutoff);
            expect(result.verified).toBe(true);
            expect(result.differences).toEqual([]);
            expect(result.staleIndexKeys).toEqual([memoryKeys]);
            expect(JSON.stringify(result.staleIndexKeys)).not.toContain('CREATED');
        }
        const expired = await verifyDatabase(db, [line(memoryKeys.PK, memoryKeys.SK, { ...memoryFields, TTL: { N: '1' }, GSI1PK: { S: 'LAYER#state' } })], cutoff);
        expect(expired.staleIndexKeys).toEqual([]);
    });
    it.each([
        ['GSI1PK', { N: '1' }],
        ['GSI1SK', { BOOL: true }],
        ['GSI1PK', { SS: ['LAYER#identity'] }],
    ] as const)('reports a memory whose %s is not a string, or absent, as unreadable', async (attribute, invalid) => {
        using db = createTestDatabase();
        populateMemory(db, 'hello');
        const { [attribute]: _removed, ...absent } = memoryFields;
        for(const fields of [{ ...memoryFields, [attribute]: invalid }, absent]) {
            // eslint-disable-next-line eslint/no-await-in-loop -- each case reads the same database in turn.
            const result = await verifyDatabase(db, [line(memoryKeys.PK, memoryKeys.SK, fields)], cutoff);
            expect(result.verified).toBe(false);
            expect(result.differences[0]).toMatchObject({ store: 'memory', table: 'export', keys: memoryKeys, column: 'item' });
            expect(result.staleIndexKeys).toEqual([]);
        }
    });
    it('rejects a non-string preview and does not report stale previews on expired memories, which are not migrated', async () => {
        using db = createTestDatabase();
        const expiresNow = { ...memoryFields, TTL: { N: '1' } };
        const invalid = await verifyDatabase(db, [line(memoryKeys.PK, memoryKeys.SK, { ...expiresNow, contentPreview: { N: '1' } })], cutoff);
        expect(invalid.verified).toBe(false);
        expect(invalid.differences[0]).toMatchObject({ store: 'memory', table: 'export', keys: memoryKeys, column: 'item' });
        expect(invalid.previewChanges).toEqual([]);
        const expired = await verifyDatabase(db, [line(memoryKeys.PK, memoryKeys.SK, { ...expiresNow, contentPreview: { S: 'stale' } })], cutoff);
        expect(expired.verified).toBe(true);
        expect(expired.previewChanges).toEqual([]);
        expect(expired.counts.memory).toEqual({ exported: 1, expected: 0, found: 0, matched: 0, expired: 1 });
    });
    it('rejects the wrong schema version even when the schema and rows otherwise match', async () => {
        using db = createTestDatabase();
        db.run('PRAGMA user_version = 0');
        const result = await verifyDatabase(db, [], cutoff);
        expect(result.verified).toBe(false);
        expect(result.differences).toEqual([{ store: 'database', table: 'database', keys: null, column: 'user_version', expected: SCHEMA_VERSION, found: 0 }]);
    });
    it.each([
        ['DROP INDEX memories_dir', 'index', 'memories_dir', 'missing'],
        ['CREATE TRIGGER added_trigger AFTER INSERT ON memories BEGIN SELECT 1; END', 'trigger', 'added_trigger', 'extra'],
        ['CREATE VIEW added_view AS SELECT path FROM memories', 'view', 'added_view', 'extra'],
        ['ALTER TABLE memory_tags ADD COLUMN hidden TEXT', 'table', 'memory_tags', 'definition'],
        ['CREATE TABLE sqliteXstray(x)', 'table', 'sqliteXstray', 'extra'],
    ])('rejects a schema change: %s', async (sql, type, name, column) => {
        using db = createTestDatabase();
        db.run(sql);
        const result = await verifyDatabase(db, [], cutoff);
        expect(result.verified).toBe(false);
        expect(result.differences).toEqual([expect.objectContaining({
            store: 'database', table: 'sqlite_schema', keys: null, column, schemaObject: { type, name },
        })]);
    });
    it('fails the foreign-key check when an orphan allowlist row matches the export', async () => {
        using db = createTestDatabase();
        const personId = 'missing-person';
        db.run('PRAGMA foreign_keys = OFF');
        db.run('INSERT INTO allowlist VALUES (?, ?, ?, NULL)', [personId, at, 'discord']);
        const result = await verifyDatabase(db, [
            line('PERSON#ALLOWLIST', 'INDEX', { personIds: { SS: [personId] } }),
            line('PERSON#ALLOWLIST', `PERSON#${personId}`, { personId: { S: personId }, addedAt: { S: at }, addedBy: { S: 'discord' } }),
        ], cutoff);
        expect(result.counts.allowlistPerson.matched).toBe(1);
        expect(result.verified).toBe(false);
        expect(result.differences).toEqual([expect.objectContaining({ store: 'database', table: 'database', keys: null, column: 'foreign_key_check' })]);
    });
    it('fails on integrity errors without exposing the raw diagnostic text', async () => {
        using db = createTestDatabase();
        const query = db.query.bind(db);
        spyOn(db, 'query').mockImplementation((sql: string) => query(sql === 'PRAGMA integrity_check'
            ? "SELECT 'private corruption details' AS integrity_check"
            : sql));
        const result = await verifyDatabase(db, [], cutoff);
        expect(result.verified).toBe(false);
        expect(result.differences).toEqual([expect.objectContaining({ store: 'database', table: 'database', keys: null, column: 'integrity_check' })]);
        expect(JSON.stringify(result)).not.toContain('private corruption details');
    });
    it('fails closed on unexpected and missing tables, unreadable streams, bad cutoffs and unreadable databases', async () => {
        using db = createTestDatabase();
        db.run('CREATE TABLE stray(x); INSERT INTO stray VALUES (7); DROP TABLE session_resume');
        const broken = await verifyDatabase(db, [], cutoff);
        expect(broken.verified).toBe(false);
        expect(broken.differences).toEqual(expect.arrayContaining([
            expect.objectContaining({ column: 'missing', schemaObject: { type: 'table', name: 'session_resume' } }),
            expect.objectContaining({ column: 'extra', schemaObject: { type: 'table', name: 'stray' } }),
        ]));
        const interrupted = {
            * [Symbol.iterator](): Generator<string> {
                yield line('TAG#one', 'META_COUNT');
                throw new TypeError('private');
            },
        };
        const partial = await verifyDatabase(db, interrupted, cutoff);
        expect(partial.differences[0]).toMatchObject({ column: 'stream', line: 2 });
        const invalid = await verifyDatabase(db, [], { cutoffMs: Number.NaN });
        expect(invalid.verified).toBe(false);
        expect(invalid.differences).toHaveLength(1);
        expect(invalid.differences[0].column).toBe('cutoffMs');
        db.close();
        const unavailable = await verifyDatabase(db, [], cutoff);
        expect(unavailable.differences).toEqual([expect.objectContaining({ column: 'read' })]);
    });
});

describe('difference records are exact', () => {
    const indexKeys = { PK: 'PERSON#ALLOWLIST', SK: 'INDEX' };
    const otherMemoryKeys = { PK: 'DIR#/identity', SK: 'FILE#other' };
    const otherMemory = { ...memoryFields, path: { S: '/identity/other' }, contentPreview: { S: '' }, metadata: { M: {} } };
    const staleMemory = { ...memoryFields, contentPreview: { S: '' }, metadata: { M: {} } };

    it.each([
        ['a string', { S: 'alpha' }],
        ['a number set', { NS: ['1'] }],
        ['a binary set', { BS: ['AA=='] }],
    ])('reports a source-of-truth index that is %s, not a set of strings, as an unreadable item', async (_description, personIds) => {
        using db = createTestDatabase();
        const raw = line(indexKeys.PK, indexKeys.SK, { personIds });
        const result = await verifyDatabase(db, [raw], cutoff);
        expect(result.differences).toEqual([reported({ store: 'allowlistIndex', keys: indexKeys, table: 'export', column: 'item', line: 1, expected: 'readable', found: raw })]);
    });

    it('reports the index and person membership of a mismatch', async () => {
        using db = createTestDatabase();
        const person = line('PERSON#ALLOWLIST', 'PERSON#alpha', { personId: { S: 'alpha' }, addedAt: { S: at }, addedBy: { S: 'x' } });
        const result = await verifyDatabase(db, [line(indexKeys.PK, indexKeys.SK, { personIds: { SS: ['beta', 'gamma'] } }), person], cutoff);
        expect(result.differences).toContainEqual(reported({ store: 'allowlistIndex', keys: indexKeys, table: 'allowlist', column: 'personIds', expected: ['beta', 'gamma'], found: ['alpha'] }));
    });

    it('reports a duplicate, an unknown item type and unreadable lines', async () => {
        using db = createTestDatabase();
        const counter = { PK: 'TAG#one', SK: 'META_COUNT' };
        const bad = { ...memoryFields, state: { S: 'approved' } };
        const result = await verifyDatabase(db, [
            line(counter.PK, counter.SK), line(counter.PK, counter.SK), line('OTHER', 'x'), 'garbage', line(memoryKeys.PK, memoryKeys.SK, bad),
        ], cutoff);
        expect(result.differences).toEqual([
            reported({ store: 'tagCounter', keys: counter, table: 'export', column: 'duplicate', expected: 1, found: 2 }),
            reported({ store: 'unknown', keys: { PK: 'OTHER', SK: 'x' }, table: 'export', column: 'itemType', expected: 'known', found: JSON.stringify(['OTHER', 'x']) }),
            reported({ store: 'unknown', keys: null, table: 'export', column: 'line', line: 4, expected: 'readable', found: 'garbage' }),
            reported({ store: 'memory', keys: memoryKeys, table: 'export', column: 'item', line: 5, expected: 'readable', found: line(memoryKeys.PK, memoryKeys.SK, bad) }),
        ]);
    });

    it.each(['approved', 'sending'])('refuses an approved action still %s, without reading the rest of it', async (state) => {
        using db = createTestDatabase();
        const keys = { PK: 'APPROVAL#SAGA', SK: 'SAGA#in-flight' };
        const result = await verifyDatabase(db, [line(keys.PK, keys.SK, { state: { S: state } })], cutoff);
        expect(result.differences).toEqual([reported({ store: 'approvedAction', keys, table: 'export', column: 'approval-in-flight', expected: false, found: true })]);
    });

    it('lists stale previews and tag case changes in export order, and reports missing rows in export order', async () => {
        using db = createTestDatabase();
        const result = await verifyDatabase(db, [line(memoryKeys.PK, memoryKeys.SK, staleMemory), line(otherMemoryKeys.PK, otherMemoryKeys.SK, otherMemory)], cutoff);
        expect(result.previewChanges).toEqual([memoryKeys, otherMemoryKeys]);
        expect(result.tagCaseChanges).toEqual([memoryKeys, otherMemoryKeys]);
        expect(result.differences.filter(difference => difference.table === 'memories').map(difference => difference.keys)).toEqual([memoryKeys, otherMemoryKeys]);
        expect(result.differences.filter(difference => difference.table === 'memory_tags').map(difference => difference.keys)).toEqual([memoryKeys, otherMemoryKeys]);
    });

    it('reports a non-finite cutoff, an interrupted stream and an unreadable database', async () => {
        using db = createTestDatabase();
        const nan = await verifyDatabase(db, [], { cutoffMs: Number.NaN });
        expect(nan.differences).toEqual([reported({ store: 'database', keys: null, table: 'cutoff', column: 'cutoffMs', expected: 'finite', found: Number.NaN })]);
        const interrupted = {
            * [Symbol.iterator](): Generator<string> {
                yield line('TAG#one', 'META_COUNT');
                throw new TypeError('private');
            },
        };
        const partial = await verifyDatabase(db, interrupted, cutoff);
        expect(partial.differences).toEqual([reported({ store: 'unknown', keys: null, table: 'export', column: 'stream', line: 2, expected: 'complete', found: undefined })]);
        db.close();
        const closed = await verifyDatabase(db, [], cutoff);
        expect(closed.differences).toEqual([reported({ store: 'database', keys: null, table: 'database', column: 'read', expected: 'readable', found: undefined })]);
    });

    it('counts every line it consumed, readable or not, derived or expected, duplicate or SEGMENT', async () => {
        using db = createTestDatabase();
        const empty = await verifyDatabase(db, [], cutoff);
        expect(empty.linesRead).toBe(0);
        const counter = line('TAG#one', 'META_COUNT');
        const result = await verifyDatabase(db, stream([counter, counter, 'garbage', line('CHANNEL#1', 'SEGMENT#22#33'), line('OTHER', 'x')]), cutoff);
        expect(result.linesRead).toBe(5);
    });

    it('counts the lines consumed before a stream stopped, and none for a cutoff that is not finite', async () => {
        using db = createTestDatabase();
        const interrupted = {
            * [Symbol.iterator](): Generator<string> {
                yield line('TAG#one', 'META_COUNT');
                yield line('TAG#two', 'META_COUNT');
                throw new TypeError('private');
            },
        };
        const partial = await verifyDatabase(db, interrupted, cutoff);
        expect(partial.linesRead).toBe(2);
        const unbounded = await verifyDatabase(db, [line('TAG#one', 'META_COUNT')], { cutoffMs: Number.NaN });
        expect(unbounded.linesRead).toBe(0);
    });

    it('reports a table it cannot read, and integrity text only as a fingerprint', async () => {
        using db = createTestDatabase();
        db.run('DROP TABLE session_resume');
        const result = await verifyDatabase(db, [], cutoff);
        expect(result.differences).toContainEqual(reported({ store: 'sessionResume', keys: null, table: 'session_resume', column: 'table', expected: 'readable', found: undefined }));
        const query = db.query.bind(db);
        spyOn(db, 'query').mockImplementation((sql: string) => query(sql === 'PRAGMA integrity_check' ? "SELECT 'corrupt' AS integrity_check" : sql));
        const corrupt = await verifyDatabase(db, [], cutoff);
        expect(corrupt.differences).toContainEqual(reported({ store: 'database', keys: null, table: 'database', column: 'integrity_check', expected: 'ok', found: [{ integrity_check: 'corrupt' }] }));
    });

    it('compares a JSON column that holds text which is not JSON as that text', async () => {
        using db = createTestDatabase();
        const keys = { PK: 'CONTACT#c', SK: 'PROFILE' };
        db.run('PRAGMA ignore_check_constraints = ON');
        db.run(`INSERT INTO contacts VALUES ('c', 'C', NULL, 'oops', '${at}', '${at}'); INSERT INTO contact_identifiers VALUES ('c', 0, 'name', 'C', 'c')`);
        const attributes = {
            personId:    { S: 'c' },
            displayName: { S: 'C' },
            createdAt:   { S: at },
            updatedAt:   { S: at },
            identifiers: { L: [{ M: { platform: { S: 'name' }, value: { S: 'C' } } }] },
        };
        const result = await verifyDatabase(db, [line(keys.PK, keys.SK, attributes)], cutoff);
        expect(result.differences).toEqual([reported({ store: 'contact', keys, table: 'contacts', column: 'internal', expected: null, found: 'oops' })]);
    });

    it('describes an unrepresentable item', () => {
        expect(new InvalidSource().message).toBe('Unrepresentable DynamoDB export item');
    });
});
