import { describe, expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { verifyDatabase } from '../../../../tools/migrate/verify/verify';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import {
    action, actionMarkers, expired, fixtures, noPingMessage, outbox, ping, rejection,
    rejectionVariants, saga, sagaStates, type WorkFixture
} from './verify-work-fixtures';

const cutoffMs = 1_800_000_000_000;

async function verifyPreview(db: ReturnType<typeof createTestDatabase>, ...sources: WorkFixture[]) {
    const lines = sources.map(({ keys, fields }) => JSON.stringify({ PK: { S: keys.PK }, SK: { S: keys.SK }, ...fields }));
    return verifyDatabase(db, lines, { cutoffMs });
}

function fingerprint(text: string): { bytes: number, sha256Prefix: string } {
    return { bytes: Buffer.byteLength(text), sha256Prefix: createHash('sha256').update(text).digest('hex').slice(0, 12) };
}

function reported(value: unknown): unknown {
    return typeof value === 'string' ? fingerprint(value) : value;
}

for(const fixture of fixtures) {
    const { store, table, keys, identity, keyValues } = fixture;
    const identityColumns = identity.split(',');
    const missing = { store, table, column: identity, keys, expected: fingerprint(JSON.stringify(keyValues)), found: { absent: true } };
    const extra = { store, table, column: identity, keys: null, expected: { absent: true }, found: fingerprint(JSON.stringify(keyValues)) };

    describe(`verify ${fixture.store}`, () => {
        test('matches independently populated SQL', async () => {
            using db = createTestDatabase();
            fixture.insert(db);
            const result = await verifyPreview(db, fixture);
            expect(result.differences).toEqual([]);
            expect(result.verified).toBe(true);
        });

        test.each(fixture.changes)('reports an altered %s column', async (column, value, expected, found) => {
            using db = createTestDatabase();
            fixture.insert(db);
            db.run(`UPDATE ${fixture.table} SET ${column} = ?`, [value]);
            const result = await verifyPreview(db, fixture);
            expect(result.verified).toBe(false);
            const keyIndex = identityColumns.indexOf(column);
            if(keyIndex !== -1) {
                const alteredKey = JSON.stringify(keyValues.with(keyIndex, value));
                expect(result.differences).toHaveLength(2);
                expect(result.differences).toContainEqual(missing);
                expect(result.differences).toContainEqual({ ...extra, found: fingerprint(alteredKey) });
            } else if(expected !== null && typeof expected === 'object') {
                // Source validation and SQLite need not use the same JSON property order.
                const prefix = expect.stringMatching(/^[0-9a-f]{12}$/);
                expect(result.differences).toEqual([{
                    store, keys, table, column,
                    expected: { bytes: Buffer.byteLength(JSON.stringify(expected)), sha256Prefix: prefix },
                    found:    fingerprint(JSON.stringify(found)),
                }]);
                expect(result.differences[0]?.expected).not.toEqual(result.differences[0]?.found);
            } else {
                expect(result.differences).toEqual([{ store, keys, table, column, expected: reported(expected), found: reported(found) }]);
            }
        });

        test('reports the exact missing row', async () => {
            using db = createTestDatabase();
            const result = await verifyPreview(db, fixture);
            expect(result.verified).toBe(false);
            expect(result.differences).toEqual([missing]);
        });

        test('reports the exact extra row', async () => {
            using db = createTestDatabase();
            fixture.insert(db);
            const result = await verifyPreview(db);
            expect(result.verified).toBe(false);
            expect(result.differences).toEqual([extra]);
        });

        test('omits valid rows expiring exactly at cutoff', async () => {
            using db = createTestDatabase();
            const result = await verifyPreview(db, expired(fixture));
            expect(result.differences).toEqual([]);
            expect(result.verified).toBe(true);
        });
    });
}

describe('verify cutover work constraints', () => {
    test.each([['live', outbox], ['expired', expired(outbox)]] as const)('refuses a %s source outbox row', async (_state, fixture) => {
        using db = createTestDatabase();
        const result = await verifyPreview(db, fixture);
        expect(result.differences).toEqual([{
            store: 'outbox', table: 'export', keys: fixture.keys, column: 'outbox-not-empty', expected: 0, found: 1,
        }]);
        expect(result.verified).toBe(false);
        expect(result.counts.outbox).toEqual({ exported: 1, expected: 0, found: 0, matched: 0, expired: 0 });
    });

    test('names an outbox row with readable keys even if its sort key and payload are malformed', async () => {
        using db = createTestDatabase();
        const keys = { PK: 'OUTBOX#discord', SK: 'not-an-item-key' };
        const line = JSON.stringify({ PK: { S: keys.PK }, SK: { S: keys.SK }, payload: { S: 42 } });
        const result = await verifyDatabase(db, [line], { cutoffMs });
        expect(result.verified).toBe(false);
        expect(result.differences).toEqual([{
            store: 'outbox', table: 'export', keys, column: 'outbox-not-empty', expected: 0, found: 1,
        }]);
    });

    test('refuses a target outbox row even with an empty export', async () => {
        using db = createTestDatabase();
        outbox.insert(db);
        const result = await verifyPreview(db);
        expect(result.verified).toBe(false);
        expect(result.counts.outbox).toEqual({ exported: 0, expected: 0, found: 1, matched: 0, expired: 0 });
        expect(result.differences).toEqual([{
            store:    'outbox',
            table:    'outbox',
            keys:     null,
            column:   'service,priority,dedupe_key',
            expected: { absent: true },
            found:    fingerprint(JSON.stringify(outbox.keyValues)),
        }]);
    });

    test.each([
        ['approved', 'live', action], ['approved', 'expired', expired(action)],
        ['sending', 'live', action], ['sending', 'expired', expired(action)],
    ] as const)('refuses a %s action with %s TTL', async (state, _expiry, fixture) => {
        using db = createTestDatabase();
        const result = await verifyPreview(db, { ...fixture, fields: { ...fixture.fields, state: { S: state } } });
        expect(result.verified).toBe(false);
        expect(result.counts.approvedAction).toEqual({ exported: 1, expected: 0, found: 0, matched: 0, expired: 0 });
        expect(result.differences).toEqual([{
            store: 'approvedAction', table: 'export', keys: fixture.keys, column: 'approval-in-flight', expected: false, found: true,
        }]);
    });
});

describe('verify work optional fields and variants', () => {
    test.each(sagaStates)('allowlist saga %s', async (_name, fixture) => {
        using db = createTestDatabase();
        fixture.insert(db);
        const result = await verifyPreview(db, fixture);
        expect(result.differences).toEqual([]);
        expect(result.verified).toBe(true);
    });

    test.each(actionMarkers)('approved action %s marker is %s', async (_marker, _state, fixture) => {
        using db = createTestDatabase();
        fixture.insert(db);
        const result = await verifyPreview(db, fixture);
        expect(result.differences).toEqual([]);
        expect(result.verified).toBe(true);
    });

    test.each([['with', ping], ['without', noPingMessage]] as const)('admin ping %s a message', async (_name, fixture) => {
        using db = createTestDatabase();
        fixture.insert(db);
        const result = await verifyPreview(db, fixture);
        expect(result.differences).toEqual([]);
        expect(result.verified).toBe(true);
    });

    test.each(rejectionVariants)('Bluesky rejection %s', async (_name, fixture) => {
        using db = createTestDatabase();
        fixture.insert(db);
        const result = await verifyPreview(db, fixture);
        expect(result.differences).toEqual([]);
        expect(result.verified).toBe(true);
    });

    test('validates before omitting expired malformed work rows', async () => {
        using db = createTestDatabase();
        const invalid = [
            { ...expired(outbox), keys: { ...outbox.keys, SK: 'ITEM#0#other' } },
            { ...expired(saga), fields: { ...expired(saga).fields, matchIndex: { N: '2' } } },
            { ...expired(action), fields: { ...expired(action).fields, outcomeReportPending: { N: '0' } } },
            { ...expired(ping), keys: { ...ping.keys, SK: 'SAGA#bad-id' } },
            { ...expired(rejection), fields: { ...expired(rejection).fields, parentCid: { S: '' } } },
        ];
        const result = await verifyPreview(db, ...invalid);
        expect(result.verified).toBe(false);
        expect(result.differences).toHaveLength(invalid.length);
        for(const { store, keys } of invalid) {
            expect(result.differences).toContainEqual(expect.objectContaining({ store, keys }));
        }
    });
});
