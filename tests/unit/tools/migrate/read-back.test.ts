import { afterEach, describe, expect, it, jest, spyOn } from 'bun:test';
import { buildDatabase } from '../../../../tools/migrate/builder/build';
import type { MemoryNormalizations } from '../../../../tools/migrate/builder/memory';
import { compareText } from '../../../../tools/migrate/legacy/shared';
import { readBack } from '../../../../tools/migrate/readback/read-back';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { contact, live, memory, NOW, operationalState, SNOWFLAKE } from './build-fixtures';
import { createContentType, createMemoryPath, CONTENT_PREVIEW_MAX_LENGTH, type OperationalStateKey, type OperationalStateSchema } from '@/storage';
import { SqliteContactBackend } from '@/storage/contacts/sqlite-backend';
import { SqliteMemoryToolBackend } from '@/storage/memory-tool/sqlite-backend';
import { decodeOperationalState } from '@/storage/operational-state/decode';
import { SqliteOperationalStateBackend } from '@/storage/operational-state/sqlite-backend';

const NO_NORMALISATIONS: MemoryNormalizations = { tagCaseChanges: [], accessStats: [], previewChanges: [], staleIndexKeys: [] };

/** Takes `ticks` microtask turns, so a read that is not awaited visibly finishes after the code that skipped it. */
async function delay(ticks: number): Promise<void> {
    if(ticks > 0) {
        await Promise.resolve();
        await delay(ticks - 1);
    }
}

describe('readBack result', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it.each([
        ['tagCaseChanges', 'tags'],
        ['accessStats', 'metadata'],
        ['previewChanges', 'contentPreview'],
    ] as const)('applies the %s allowance only to the keys on that list', async (list, field) => {
        using db = createTestDatabase();
        const rows = live(['/state/a', '/state/b'].map(path => memory(path, { tags: new Set(['Trip']), metadata: { accessCount: 'invalid' } })));
        const { normalizations } = buildDatabase(db, rows);
        const result = await readBack(db, rows, 0, { ...normalizations, [list]: normalizations[list].slice(0, 1) });
        expect(result.passed).toBe(false);
        expect(result.counts.memory).toEqual({ read: 2, matched: 1 });
        expect(result.differenceCount).toBe(1);
        expect(result.differences).toEqual([expect.objectContaining({ store: 'memory', keys: { PK: 'DIR#/state', SK: 'FILE#b' }, field })]);
    });

    it('compares the preview generated from the content, cut at the preview limit', async () => {
        using db = createTestDatabase();
        const rows = live([memory('/state/long', { content: 'x'.repeat(CONTENT_PREVIEW_MAX_LENGTH + 5), contentPreview: 'stale' })]);
        const { normalizations } = buildDatabase(db, rows);
        const result = await readBack(db, rows, 0, normalizations);
        expect(result.counts.memory).toEqual({ read: 1, matched: 1 });
    });

    it('expects a valid count alone, whatever the invalid timestamp stored with it', async () => {
        using db = createTestDatabase();
        const rows = live([memory('/state/count', { metadata: { accessCount: 1, lastAccessed: 'not a time' } })]);
        const { normalizations } = buildDatabase(db, rows);
        const result = await readBack(db, rows, 0, normalizations);
        expect(result.counts.memory).toEqual({ read: 1, matched: 1 });
    });

    it('keeps at most 100 sample differences, the first 100 in order, without capping the total', async () => {
        using db = createTestDatabase();
        const rows = live(Array.from({ length: 13 }, (_, index) => memory(`/state/m-${index}`)));
        const { normalizations } = buildDatabase(db, rows);
        spyOn(SqliteMemoryToolBackend.prototype, 'get').mockResolvedValue({
            path:           createMemoryPath('/state/mutated'),
            content:        'mutated',
            contentType:    createContentType('application/json'),
            createdAt:      '2020-01-01T00:00:00Z',
            updatedAt:      '2020-01-01T00:00:00Z',
            contentPreview: 'mutated',
            metadata:       { marker: true },
            tags:           new Set(['mutated']),
        });
        const result = await readBack(db, rows, 0, normalizations);
        expect(result.passed).toBe(false);
        expect(result.differenceCount).toBe(104);
        expect(result.differences).toHaveLength(100);
        expect(result.differences.at(0)).toMatchObject({ keys: { SK: 'FILE#m-0' }, field: 'path' });
        expect(result.differences.at(-1)).toMatchObject({ keys: { SK: 'FILE#m-12' }, field: 'createdAt' });
        expect(result.counts.memory).toEqual({ read: 13, matched: 0 });
    });

    it('names a missing contact and each missing resolved contact by field, with the expected value', async () => {
        using db = createTestDatabase();
        const rows = live([contact('ada', { identifiers: [{ platform: 'name', value: 'Ada' }] })]);
        spyOn(SqliteContactBackend.prototype, 'getContact').mockResolvedValue(undefined);
        spyOn(SqliteContactBackend.prototype, 'resolveIdentifier').mockResolvedValue([]);
        const result = await readBack(db, rows, 0, NO_NORMALISATIONS);
        const keys = { PK: 'CONTACT#ada', SK: 'PROFILE' };
        expect(result.differences.map(({ field }) => field)).toEqual(['item', 'resolveIdentifier[0].personIds', 'resolveIdentifier[0][0].item']);
        expect(result.differences.filter(({ field }) => field.endsWith('item'))).toEqual([
            { store: 'contact', keys, field: 'item', expected: true, found: { absent: true } },
            { store: 'contact', keys, field: 'resolveIdentifier[0][0].item', expected: true, found: { absent: true } },
        ]);
        expect(result.counts.contactIdentifier).toEqual({ read: 1, matched: 0 });
    });

    it('chooses the schema by owner and exact key shape, and no schema outside them', async () => {
        using db = createTestDatabase();
        const known = ['discord channels/12/checkpoint', 'bsky notifications/checkpoint', 'bsky dm/checkpoint', 'bsky feeds/one/checkpoint'];
        const unknown = [
            'discord legacy', 'discord notifications/checkpoint', 'discord x/channels/12/checkpoint', 'discord channels/12/checkpoint/more', 'discord channels//checkpoint',
            'bsky channels/12/checkpoint', 'bsky legacy', 'bsky x/feeds/one/checkpoint', 'bsky feeds/one/checkpoint/more',
        ];
        const rows = live([...known, ...unknown].map((entry) => {
            const [owner, name] = entry.split(' ') as [string, string];
            return operationalState(owner, name, '{}');
        }));
        const rejectsEmptyObject: string[] = [];
        spyOn(SqliteOperationalStateBackend.prototype, 'read').mockImplementation(async <T>(key: OperationalStateKey, schema: OperationalStateSchema<T>) => {
            await Promise.resolve();
            if(decodeOperationalState('{}', schema).status === 'invalid') {
                rejectsEmptyObject.push(`${key.owner} ${key.name}`);
            }
            return { status: 'valid', value: {} } as never;
        });
        await readBack(db, rows, 0, NO_NORMALISATIONS);
        expect(rejectsEmptyObject.toSorted(compareText)).toEqual(known.toSorted(compareText));
    });

    it('refuses an operational-state owner the application has no store for', async () => {
        using db = createTestDatabase();
        const [row] = live([operationalState('discord', 'x', '{}')]).operationalState;
        const rows = { ...live([]), operationalState: [{ ...row, value: { ...row.value, owner: 'other' } }] };
        await expect(readBack(db, rows, 0, NO_NORMALISATIONS)).rejects.toThrow('unknown operational-state owner in backend read-back');
    });
});

describe('readBack waits for every read and propagates its failure', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('counts a slow memory read that finishes after the quick ones in its batch', async () => {
        using db = createTestDatabase();
        const rows = live(['/state/slow', '/state/quick'].map(path => memory(path)));
        const { normalizations } = buildDatabase(db, rows);
        const get = SqliteMemoryToolBackend.prototype.get;
        spyOn(SqliteMemoryToolBackend.prototype, 'get').mockImplementation(async function(this: SqliteMemoryToolBackend, path) {
            await delay(path === '/state/slow' ? 40 : 0);
            return get.call(this, path);
        });
        const result = await readBack(db, rows, 0, normalizations);
        expect(result.counts.memory).toEqual({ read: 2, matched: 2 });
    });

    it('reads memories in batches of exactly 128, each path once', async () => {
        using db = createTestDatabase();
        const rows = live(Array.from({ length: 130 }, (_, index) => memory(`/state/m-${index}`)));
        let inFlight = 0;
        let mostInFlight = 0;
        const get = spyOn(SqliteMemoryToolBackend.prototype, 'get').mockImplementation(async () => {
            inFlight++;
            mostInFlight = Math.max(mostInFlight, inFlight);
            await delay(1);
            inFlight--;
            return undefined;
        });
        await readBack(db, rows, 0, NO_NORMALISATIONS);
        expect(mostInFlight).toBe(128);
        expect(get).toHaveBeenCalledTimes(130);
    });

    it('counts slow contact reads, and a slow identifier read that finishes after a quick one', async () => {
        using db = createTestDatabase();
        const rows = live([contact('ada', { identifiers: [{ platform: 'name', value: 'Ada' }, { platform: 'email', value: 'ada@example.com' }] })]);
        buildDatabase(db, rows);
        const getContact = SqliteContactBackend.prototype.getContact;
        const resolveIdentifier = SqliteContactBackend.prototype.resolveIdentifier;
        spyOn(SqliteContactBackend.prototype, 'getContact').mockImplementation(async function(this: SqliteContactBackend, personId) {
            await delay(20);
            return getContact.call(this, personId);
        });
        spyOn(SqliteContactBackend.prototype, 'resolveIdentifier').mockImplementation(async function(this: SqliteContactBackend, platform, value) {
            await delay(platform === 'name' ? 40 : 0);
            return resolveIdentifier.call(this, platform, value);
        });
        const result = await readBack(db, rows, 0, NO_NORMALISATIONS);
        expect(result.counts.contact).toEqual({ read: 1, matched: 1 });
        expect(result.counts.contactIdentifier).toEqual({ read: 2, matched: 2 });
    });

    it('counts a slow operational-state read', async () => {
        using db = createTestDatabase();
        const rows = live([operationalState('bsky', 'legacy-cursor', '{}')]);
        buildDatabase(db, rows);
        const read = SqliteOperationalStateBackend.prototype.read;
        spyOn(SqliteOperationalStateBackend.prototype, 'read').mockImplementation(async function<T>(this: SqliteOperationalStateBackend, key: OperationalStateKey, schema: OperationalStateSchema<T>) {
            await delay(20);
            return read.bind(this)(key, schema);
        });
        const result = await readBack(db, rows, 0, NO_NORMALISATIONS);
        expect(result.counts.operationalState).toEqual({ read: 1, matched: 1 });
    });

    it('rejects when a contact read fails', async () => {
        using db = createTestDatabase();
        const rows = live([contact('ada')]);
        buildDatabase(db, rows);
        spyOn(SqliteContactBackend.prototype, 'getContact').mockRejectedValue(new TypeError('contact read failed'));
        await expect(readBack(db, rows, 0, NO_NORMALISATIONS)).rejects.toThrow('contact read failed');
    });

    it('rejects when an identifier read fails', async () => {
        using db = createTestDatabase();
        const rows = live([contact('ada')]);
        buildDatabase(db, rows);
        spyOn(SqliteContactBackend.prototype, 'resolveIdentifier').mockRejectedValue(new TypeError('identifier read failed'));
        await expect(readBack(db, rows, 0, NO_NORMALISATIONS)).rejects.toThrow('identifier read failed');
    });

    it('rejects when an operational-state read fails', async () => {
        using db = createTestDatabase();
        const rows = live([operationalState('bsky', 'legacy-cursor', '{}')]);
        buildDatabase(db, rows);
        spyOn(SqliteOperationalStateBackend.prototype, 'read').mockRejectedValue(new TypeError('state read failed'));
        await expect(readBack(db, rows, 0, NO_NORMALISATIONS)).rejects.toThrow('state read failed');
    });

    it('uses each known integration schema and still checks unknown state keys as JSON', async () => {
        using db = createTestDatabase();
        const rows = live([
            operationalState('discord', `channels/${SNOWFLAKE}/checkpoint`, JSON.stringify({ service: 'discord', channelId: SNOWFLAKE, guildId: 'DM', lastSeenAt: NOW, updatedAt: NOW })),
            operationalState('bsky', 'notifications/checkpoint', JSON.stringify({ service: 'bsky', type: 'notification', processedUris: [], updatedAt: NOW })),
            operationalState('bsky', 'dm/checkpoint', JSON.stringify({ service: 'bsky', type: 'dm', processedMessageIds: [], updatedAt: NOW })),
            operationalState('bsky', 'feeds/one/checkpoint', JSON.stringify({ service: 'bsky', type: 'feed', feedName: 'one', processedUris: [], updatedAt: NOW })),
            operationalState('bsky', 'feeds/two/checkpoint', '{}'),
            operationalState('bsky', 'legacy-cursor', '{}'),
        ]);
        const { normalizations } = buildDatabase(db, rows);
        const read = SqliteOperationalStateBackend.prototype.read;
        const outcomes: string[] = [];
        spyOn(SqliteOperationalStateBackend.prototype, 'read').mockImplementation(async function<T>(this: SqliteOperationalStateBackend, key: OperationalStateKey, schema: OperationalStateSchema<T>) {
            const result = await read.bind(this)(key, schema);
            outcomes.push(result.status === 'invalid' ? result.reason : result.status);
            return result;
        });
        const result = await readBack(db, rows, 0, normalizations);
        expect(result.passed).toBe(true);
        expect(result.counts.operationalState).toEqual({ read: 6, matched: 6 });
        expect(outcomes).toEqual(['valid', 'valid', 'valid', 'valid', 'schema', 'valid']);
    });
});
