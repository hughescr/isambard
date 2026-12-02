import { describe, expect, it, mock } from 'bun:test';
import type { AttributeValue, ScanCommandInput, ScanCommandOutput } from '@aws-sdk/client-dynamodb';
import { parseArgs } from '../../../../tools/migrate/args';
import { classify, isSegment, UnexpectedDecodeError } from '../../../../tools/migrate/classify';
import { diagnoseScan, run } from '../../../../tools/migrate/cli';
import { applyCutoff } from '../../../../tools/migrate/cutoff';
import type { AttributeMap } from '../../../../tools/migrate/legacy/shared';
import { preflight } from '../../../../tools/migrate/preflight';
import { formatReport, NOT_BUILT, VERIFIED_READ_BACK_PENDING } from '../../../../tools/migrate/report';
import { fakeFiles, inMemoryOutput, slowFiles, validArgs } from './fixture';

const skipped = { status: 'skipped' } as const;
const paths = { outPath: '/work/new.sqlite', exportPath: '/work/export.jsonl' };

const instant = '2026-01-01T00:00:00.000Z';
const uuid = '0adf919a-968a-42dd-b116-08d6ea1b3afe';
const channelId = '123456789012345678';
const secondChannelId = '987654321012345678';
const timestamps = { createdAt: { S: instant }, updatedAt: { S: instant } };
const cutoffMs = 30_000;

function row(pk: string, sk: string, value: AttributeMap = {}): AttributeMap {
    return { PK: { S: pk }, SK: { S: sk }, ...value };
}

function memory(id: string, ttl?: number): AttributeMap {
    return row('DIR#/state', `FILE#${id}`, {
        GSI1PK:         { S: 'LAYER#state' },
        GSI1SK:         { S: `UPDATED#${instant}` },
        path:           { S: `/state/${id}` },
        content:        { S: 'example' },
        contentType:    { S: 'text/plain' },
        contentPreview: { S: 'example' },
        metadata:       { M: { accessCount: { S: 'bad counter' } } },
        tags:           { SS: ['Example', 'lowercase'] },
        ...timestamps, ...ttl === undefined ? {} : { TTL: { N: String(ttl) } },
    });
}

function action(state: string, ttl: number): AttributeMap {
    return row('APPROVAL#SAGA', `SAGA#${uuid}`, {
        id:             { S: uuid },
        state:          { S: state },
        type:           { S: 'email_send' },
        params:         { M: {} },
        approvalCard:   { M: { channelId: { S: channelId }, messageId: { S: channelId } } },
        firstClaimedAt: { S: instant },
        claimId:        { S: uuid },
        TTL:            { N: String(ttl) },
        ...timestamps,
    });
}

function channel(id: string): AttributeMap {
    return row(`CHANNEL#${id}`, 'METADATA', {
        channelId:   { S: id },
        guildId:     { S: 'DM' },
        isMuted:     { BOOL: false },
        isWellKnown: { S: 'general' },
        GSI1PK:      { S: 'GUILD#DM' },
        GSI1SK:      { S: `CHANNEL#${id}` },
        GSI2PK:      { S: 'WELLKNOWN#general' },
        GSI2SK:      { S: 'CHANNEL' },
        ...timestamps,
    });
}

function resume(role: string): AttributeMap {
    return row(`TASK_SESSION#${role}`, `TASK_SESSION#${role}`, {
        sessionId: { S: uuid }, updatedAt: { S: instant },
    });
}

const allowlist = row('PERSON#ALLOWLIST', 'PERSON#sam', { personId: { S: 'sam' }, addedAt: { S: instant }, addedBy: { S: 'operator' } });
const contact = row('CONTACT#sam', 'PROFILE', {
    personId:    { S: 'sam' },
    displayName: { S: 'Sam' },
    identifiers: { L: [{ M: { platform: { S: 'name' }, value: { S: 'Sam' } } }] },
    GSI2PK:      { S: 'CONTACTS' },
    GSI2SK:      { S: 'CONTACT#sam' },
    ...timestamps,
});
/** The `PERSON#ALLOWLIST` index row; with no ids it has no `personIds` attribute, as DynamoDB drops an empty set. */
function allowlistIndex(...ids: string[]): AttributeMap {
    return row('PERSON#ALLOWLIST', 'INDEX', ids.length === 0 ? {} : { personIds: { SS: ids } });
}
const outbox = row('OUTBOX#discord', 'ITEM#0#dedupe', {
    id:                  { S: uuid },
    createdAt:           { S: instant },
    type:                { S: 'agent_response' },
    service:             { S: 'discord' },
    destination:         { S: channelId },
    payload:             { M: { content: { S: 'message' } } },
    priority:            { S: 'high' },
    dedupeKey:           { S: 'dedupe' },
    progress:            { M: { attempts: { N: '0' } } },
    epoch:               { N: '0' },
    TTL:                 { N: '31' },
    outboxRowGeneration: { S: uuid },
});
const segment = row(`CHANNEL#${channelId}`, 'SEGMENT#123#456', { message: { S: 'stale message' } });
const unknown = row('UNACCOUNTED#x', 'THING', { body: { S: 'secret payload' } });

function fixture(rows: AttributeMap[], existing: string[] = []) {
    let time = 29_000;
    const files = fakeFiles(existing);
    const sendPage = mock<(input: ScanCommandInput) => Promise<ScanCommandOutput>>(async () => {
        time += 1000;
        return { $metadata: {}, Items: rows, ConsumedCapacity: { CapacityUnits: 0.5 } };
    });
    const log = mock<(line: string) => void>();
    const sleep = mock<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
    const sendPageForRegion = mock((_region: string) => sendPage);
    const { createDatabase, openReadOnly } = inMemoryOutput();
    return { files, sendPage, sendPageForRegion, selectSqliteLibrary: mock<() => void>(), createDatabase, openReadOnly, log, now: () => time, sleep };
}

describe('migration classification and cutoff', () => {
    it('recognizes only the exact deleted cache key pattern, not arbitrary mentions of SEGMENT', () => {
        expect(isSegment(segment)).toBe(true);
        expect(isSegment(row('OTHER#123', 'SEGMENT#123#456'))).toBe(false);
        expect(isSegment(row('CHANNEL#123', 'SEGMENT#123'))).toBe(false);
        expect(isSegment(row('CHANNEL#x', 'SEGMENT#123#456'))).toBe(false);
        expect(isSegment({})).toBe(false);
        const result = classify([segment, unknown, { PK: { N: '1' } }, { PK: { S: 'only' } }]);
        expect(result.segmentCount).toBe(1);
        expect(result.rejects).toEqual([
            { item: unknown, keys: { PK: { S: 'UNACCOUNTED#x' }, SK: { S: 'THING' } }, reason: 'Unknown item type' },
            { item: { PK: { N: '1' } }, keys: { PK: { N: '1' } }, reason: 'Expected nonempty string PK and SK' },
            { item: { PK: { S: 'only' } }, keys: { PK: { S: 'only' } }, reason: 'Expected nonempty string PK and SK' },
        ]);
    });

    it('rejects in input order and joins every validation issue with its dotted path and code', () => {
        const badContact = { ...contact, identifiers: { L: [{ M: { platform: { S: 'fax' }, value: { S: '' } } }] } };
        const result = classify([{ PK: { S: 'x' } }, badContact, unknown, { SK: { S: 'x' } }]);
        expect(result.rejects.map(reject => reject.reason)).toEqual([
            'Expected nonempty string PK and SK',
            'Invalid contact fields: identifiers.0.platform (invalid_value), identifiers.0.value (too_small)',
            'Unknown item type',
            'Expected nonempty string PK and SK',
        ]);
    });

    it('does not treat a key that merely contains the cache key pattern as a segment', () => {
        for(const [pk, sk] of [['XCHANNEL#1', 'SEGMENT#1#2'], ['CHANNEL#1x', 'SEGMENT#1#2'], ['CHANNEL#1', 'XSEGMENT#1#2'], ['CHANNEL#1', 'SEGMENT#1#2x']] as const) {
            expect(isSegment(row(pk, sk))).toBe(false);
        }
        expect(isSegment({ PK: { S: 'CHANNEL#1' } })).toBe(false);
        expect(isSegment({ SK: { S: 'SEGMENT#1#2' } })).toBe(false);
        expect(isSegment(row('CHANNEL#1', 'SEGMENT#1#2'))).toBe(true);
    });

    it('divides the cutoff by exactly one thousand to compare it with epoch seconds', () => {
        const rows = classify([memory('a', 999), memory('b', 1000), memory('c', 1001)]);
        const cutoff = applyCutoff(rows, 999_000);
        expect(cutoff.live.memory.map(record => record.keys.SK)).toEqual(['FILE#b', 'FILE#c']);
        expect(cutoff.expired.memory).toBe(1);
    });

    it('validates all rows before expiry and preserves the typed TTL for build and verification', () => {
        const expired = memory('exact', 30);
        const later = memory('later', 31);
        const permanent = memory('permanent');
        const badMemory = { ...memory('bad', 0), content: { BOOL: false } };
        const badTtl = { ...memory('bad-ttl'), TTL: { S: '30' } };
        const missingTtl = { ...action('approved', 30) };
        delete missingTtl.TTL;
        const rows = classify([expired, later, permanent, badMemory, badTtl, missingTtl]);
        const cutoff = applyCutoff(rows, cutoffMs);
        expect(rows.counts.memory).toBe(3);
        expect(rows.rejects.map(reject => reject.reason)).toEqual([
            'Invalid memory fields: content (invalid_type)', 'Invalid TTL: expected nonnegative epoch seconds', 'Missing required TTL',
        ]);
        expect(cutoff.expired.memory).toBe(1);
        expect(cutoff.live.memory.map(record => [record.keys.SK, record.expiresAt?.valueOf(), record.rawExpiry, record.raw])).toEqual([
            ['FILE#later', 31, { N: '31' }, later], ['FILE#permanent', undefined, undefined, permanent],
        ]);
    });

    it('rejects a TTL that the destination store cannot preserve', () => {
        const result = classify([{ ...resume('conversation'), TTL: { N: '31' } }]);
        expect(result.rows.sessionResume).toEqual([]);
        expect(result.rejects.map(reject => reject.reason)).toEqual(['Unexpected TTL for sessionResume']);
    });

    it('rejects non-JSON values in migrated JSON fields instead of dropping them at build time', () => {
        const invalidMemory = { ...memory('payload'), metadata: { M: { nested: { L: [{ SS: ['not an array'] }] } } } };
        const invalidAction = { ...action('executed', 31), params: { M: { number: { N: '9007199254740993' } } } };
        const result = classify([invalidMemory, invalidAction]);
        expect(result.rejects.map(reject => reject.reason)).toEqual([
            'Memory metadata contains a value not representable in JSON',
            'Approved action params contain a value not representable in JSON',
        ]);
        expect(result.counts.memory).toBe(0);
        expect(result.counts.approvedAction).toBe(0);
    });

    it('counts derived rows separately and keeps no derived value in the build seam', () => {
        const derived = [
            row('TAG#example', 'PATH#/state/later', {
                memoryPath:     { S: '/state/later' },
                layer:          { S: 'state' },
                updatedAt:      { S: instant },
                contentPreview: { S: 'example' },
                tags:           { SS: ['example'] },
                TTL:            { N: '30' },
            }),
            row('TAG#example', 'META_COUNT', { count: { N: '4' }, GSI2PK: { S: 'TAG_COUNTS' }, GSI2SK: { S: 'TAG#example' } }),
            row('CONTACT_LOOKUP#name#sam', 'CONTACT#sam', { personId: { S: 'sam' }, GSI2PK: { S: 'CONTACT_LOOKUPS' }, GSI2SK: { S: 'CONTACT#sam#name#sam' } }),
            row('PERSON#ALLOWLIST', 'INDEX', { personIds: { SS: ['sam'] } }),
        ];
        const result = classify(derived);
        expect(result.rejects).toEqual([]);
        expect(result.derived).toEqual({ tag: 1, tagCounter: 1, contactLookup: 1, allowlistIndex: 1 });
        expect(Object.values(result.rows).flat()).toEqual([]);
        expect(Object.keys(result.rows)).toHaveLength(13);
    });
});

describe('migration preflight', () => {
    function checksFor(items: AttributeMap[]) {
        const classified = classify(items);
        expect(classified.rejects).toEqual([]);
        return preflight(applyCutoff(classified, cutoffMs).live, classified);
    }

    function checkById(items: AttributeMap[], id: string) {
        const found = checksFor(items).find(check => check.id === id);
        if(found === undefined) {
            throw new TypeError(`no ${id} check`);
        }
        return found;
    }

    it('identifies all six failures, including both channels and the exact unknown role key', () => {
        const checks = checksFor([action('approved', 31), action('sending', 31), allowlist, channel(channelId), channel(secondChannelId), resume('task'), outbox]);
        expect(checks.map(check => [check.id, check.rows.map(keys => [keys.PK, keys.SK])])).toEqual([
            ['approval-in-flight', [['APPROVAL#SAGA', `SAGA#${uuid}`], ['APPROVAL#SAGA', `SAGA#${uuid}`]]],
            ['allowlist-contact-missing', [['PERSON#ALLOWLIST', 'PERSON#sam']]],
            ['duplicate-channel-role', [[`CHANNEL#${channelId}`, 'METADATA'], [`CHANNEL#${secondChannelId}`, 'METADATA']]],
            ['unknown-session-role', [['TASK_SESSION#task', 'TASK_SESSION#task']]],
            ['outbox-not-empty', [['OUTBOX#discord', 'ITEM#0#dedupe']]],
            ['allowlist-index-mismatch', [['PERSON#ALLOWLIST', 'PERSON#sam']]],
        ]);
    });

    it('names every check with its message, in order', () => {
        expect(checksFor([]).map(check => [check.id, check.message])).toEqual([
            ['approval-in-flight', 'Approved or sending actions must be settled'],
            ['allowlist-contact-missing', 'Allowlist person has no live contact'],
            ['duplicate-channel-role', 'Several channels share a well-known role'],
            ['unknown-session-role', 'Unknown session-resume role'],
            ['outbox-not-empty', 'Outbox must be empty'],
            ['allowlist-index-mismatch', 'Allowlist index row and person rows list different people'],
        ]);
    });

    it('flags duplicate roles only among channels that hold the same role', () => {
        const withRole = (id: string, role: string) => ({ ...channel(id), isWellKnown: { S: role }, GSI2PK: { S: `WELLKNOWN#${role}` } });
        const withoutRole = (id: string) => {
            const { isWellKnown: _role, GSI2PK: _pk, GSI2SK: _sk, ...plain } = channel(id);
            return plain;
        };
        const duplicates = (items: AttributeMap[]) => checkById(items, 'duplicate-channel-role').rows.map(keys => keys.PK);
        expect(duplicates([withoutRole(channelId), withoutRole(secondChannelId)])).toEqual([]);
        expect(duplicates([withRole(channelId, 'general'), withoutRole(secondChannelId)])).toEqual([]);
        expect(duplicates([withRole(channelId, 'general'), withRole(secondChannelId, 'fallback')])).toEqual([]);
        expect(duplicates([withRole(channelId, 'general'), withRole(secondChannelId, 'general'), withoutRole('555')])).toEqual([`CHANNEL#${channelId}`, `CHANNEL#${secondChannelId}`]);
    });

    it('passes both known roles, a matched allowlist contact and index, and terminal actions', () => {
        const checks = checksFor([action('executed', 31), allowlist, allowlistIndex('sam'), contact, channel(channelId), resume('conversation'), resume('perch')]);
        expect(checks.map(check => [check.id, check.rows, check.details])).toEqual([
            ['approval-in-flight', [], []], ['allowlist-contact-missing', [], []], ['duplicate-channel-role', [], []],
            ['unknown-session-role', [], []], ['outbox-not-empty', [], []], ['allowlist-index-mismatch', [], []],
        ]);
    });

    describe('work in flight that is past its TTL but still in the table', () => {
        it('fails outbox-not-empty for an expired outbox row', () => {
            const check = checkById([{ ...outbox, TTL: { N: '30' } }], 'outbox-not-empty');
            expect(check).toEqual({ id: 'outbox-not-empty', message: 'Outbox must be empty', rows: [{ PK: 'OUTBOX#discord', SK: 'ITEM#0#dedupe' }], details: [] });
        });

        it('fails approval-in-flight for an expired action in state approved or sending', () => {
            for(const state of ['approved', 'sending']) {
                const check = checkById([action(state, 30)], 'approval-in-flight');
                expect(check.rows).toEqual([{ PK: 'APPROVAL#SAGA', SK: `SAGA#${uuid}` }]);
            }
        });

        it('passes approval-in-flight for expired or live actions in terminal states', () => {
            const failureKind = { S: 'permanent' };
            for(const terminal of [action('executed', 30), { ...action('failed', 30), failureKind }, action('unverified', 30), action('executed', 31)]) {
                expect(checkById([terminal], 'approval-in-flight').rows).toEqual([]);
            }
        });

        it('exits nonzero for an expired outbox row alone, naming the row', async () => {
            const deps = fixture([{ ...outbox, TTL: { N: '30' } }]);
            expect(await run(validArgs, deps)).toBe(1);
            expect(deps.log.mock.calls.flat().join('\n')).toContain('outbox-not-empty: FAIL — Outbox must be empty\n  {"PK":"OUTBOX#discord","SK":"ITEM#0#dedupe"}');
        });

        it('exits nonzero for an expired approved action alone, and 3 (built, not verified) once it is terminal', async () => {
            const stuck = fixture([action('approved', 30)]);
            expect(await run(validArgs, stuck)).toBe(1);
            expect(stuck.log.mock.calls.flat().join('\n')).toContain(`approval-in-flight: FAIL — Approved or sending actions must be settled\n  {"PK":"APPROVAL#SAGA","SK":"SAGA#${uuid}"}`);
            expect(await run(validArgs, fixture([action('executed', 30)]))).toBe(3);
        });
    });

    describe('allowlist-index-mismatch', () => {
        const bob = row('PERSON#ALLOWLIST', 'PERSON#bob', { personId: { S: 'bob' }, addedAt: { S: instant }, addedBy: { S: 'operator' } });
        const indexKeys = { PK: 'PERSON#ALLOWLIST', SK: 'INDEX' };
        const samKeys = { PK: 'PERSON#ALLOWLIST', SK: 'PERSON#sam' };
        const bobKeys = { PK: 'PERSON#ALLOWLIST', SK: 'PERSON#bob' };
        const message = 'Allowlist index row and person rows list different people';

        it('passes when both the index row and the person rows are absent', () => {
            expect(checkById([], 'allowlist-index-mismatch')).toEqual({ id: 'allowlist-index-mismatch', message, rows: [], details: [] });
        });

        it('passes an index row with no personIds attribute and no person rows, the state after the last removal', () => {
            expect(checkById([allowlistIndex()], 'allowlist-index-mismatch').rows).toEqual([]);
        });

        it('passes when the index and the person rows list the same people, in any order', () => {
            expect(checkById([allowlistIndex('sam', 'bob'), bob, allowlist], 'allowlist-index-mismatch')).toEqual({ id: 'allowlist-index-mismatch', message, rows: [], details: [] });
        });

        it('fails with no index row when person rows exist', () => {
            expect(checkById([allowlist], 'allowlist-index-mismatch')).toEqual({
                id: 'allowlist-index-mismatch', message, rows: [samKeys], details: ['no allowlist index row', 'in person rows only: sam'],
            });
        });

        it('fails when the index has ids but there are no person rows', () => {
            expect(checkById([allowlistIndex('zed', 'amy')], 'allowlist-index-mismatch')).toEqual({
                id: 'allowlist-index-mismatch', message, rows: [indexKeys], details: ['in index only: amy, zed'],
            });
        });

        it('fails when the index row lists nobody but person rows exist, without claiming the index row is missing', () => {
            expect(checkById([allowlistIndex(), allowlist], 'allowlist-index-mismatch')).toEqual({
                id: 'allowlist-index-mismatch', message, rows: [samKeys], details: ['in person rows only: sam'],
            });
        });

        it('lists several person-row-only ids sorted, not in scan order', () => {
            expect(checkById([allowlistIndex(), allowlist, bob], 'allowlist-index-mismatch')).toEqual({
                id: 'allowlist-index-mismatch', message, rows: [samKeys, bobKeys], details: ['in person rows only: bob, sam'],
            });
        });

        it('reports both differences, the index row first', () => {
            expect(checkById([allowlistIndex('sam', 'zed', 'amy'), allowlist, bob], 'allowlist-index-mismatch')).toEqual({
                id: 'allowlist-index-mismatch', message, rows: [indexKeys, bobKeys], details: ['in index only: amy, zed', 'in person rows only: bob'],
            });
        });

        it('keeps the decoded index row, sorted, and still counts it as derived', () => {
            const result = classify([allowlistIndex('sam', 'bob')]);
            expect(result.allowlistIndex).toEqual({ keys: indexKeys, personIds: ['bob', 'sam'] });
            expect(result.derived.allowlistIndex).toBe(1);
            expect(classify([]).allowlistIndex).toBeUndefined();
            expect(classify([allowlistIndex()]).allowlistIndex).toEqual({ keys: indexKeys, personIds: [] });
        });

        it('rejects an index row whose personIds is not a string set, as before', () => {
            const result = classify([row('PERSON#ALLOWLIST', 'INDEX', { personIds: { L: [{ S: 'sam' }] } })]);
            expect(result.allowlistIndex).toBeUndefined();
            expect(result.derived.allowlistIndex).toBe(0);
            expect(result.rejects.map(reject => reject.reason)).toEqual(['Invalid allowlistIndex fields: personIds (invalid_type)']);
        });

        it('prints the failure and both differences, with the row keys, in the report and exits nonzero', async () => {
            const deps = fixture([allowlistIndex('sam', 'zed'), allowlist, bob, contact, { ...contact, PK: { S: 'CONTACT#bob' }, GSI2SK: { S: 'CONTACT#bob' }, personId: { S: 'bob' } }]);
            const result = await diagnoseScan(parseArgs(validArgs, deps.files.exists), deps);
            expect(formatReport(result, paths, skipped)).toContain([
                `allowlist-index-mismatch: FAIL — ${message}`,
                '  in index only: zed',
                '  in person rows only: bob',
                '  {"PK":"PERSON#ALLOWLIST","SK":"INDEX"}',
                '  {"PK":"PERSON#ALLOWLIST","SK":"PERSON#bob"}',
            ].join('\n'));
            expect(await run(validArgs, fixture([allowlistIndex('sam'), allowlist, contact]))).toBe(3);
            expect(await run(validArgs, fixture([allowlistIndex('zed'), allowlist, contact]))).toBe(1);
        });

        it('prints PASS when the index agrees', async () => {
            const deps = fixture([allowlistIndex('sam'), allowlist, contact]);
            expect(await run(validArgs, deps)).toBe(3);
            expect(deps.log.mock.calls.flat().join('\n')).toContain('allowlist-index-mismatch: PASS');
        });
    });
});

describe('unexpected decode errors', () => {
    const memoryKeys = { PK: { S: 'DIR#/state' }, SK: { S: 'FILE#broken' } };
    // A malformed attribute that decoding reaches but the export encoder does not: decoding a number set calls .map on null.
    // double cast: the SDK type forbids a null NS, which only a damaged item could carry.
    const brokenSet = { NS: null } as unknown as AttributeValue;
    const broken = row('DIR#/state', 'FILE#broken', { content: brokenSet });

    function thrown(attempt: () => unknown): unknown {
        try {
            attempt();
        } catch (error) {
            return error;
        }
        return undefined;
    }

    it('wraps a reader exception that is neither a row error nor a validation error, with the row keys and the message', () => {
        const error = thrown(() => classify([broken]));
        expect(error).toBeInstanceOf(UnexpectedDecodeError);
        const cause = (error as UnexpectedDecodeError).cause;
        expect(cause).toBeInstanceOf(TypeError);
        expect((error as UnexpectedDecodeError).message).toBe(`Unexpected error while decoding {"PK":{"S":"DIR#/state"},"SK":{"S":"FILE#broken"}}: ${(cause as TypeError).message}`);
    });

    it('names its error class', () => {
        expect(new UnexpectedDecodeError(memoryKeys, 'x').name).toBe('UnexpectedDecodeError');
    });

    it('formats an Error cause by its message and anything else as text', () => {
        expect(new UnexpectedDecodeError(memoryKeys, new RangeError('too far')).message).toBe('Unexpected error while decoding {"PK":{"S":"DIR#/state"},"SK":{"S":"FILE#broken"}}: too far');
        expect(new UnexpectedDecodeError(memoryKeys, 'plain text').message).toBe('Unexpected error while decoding {"PK":{"S":"DIR#/state"},"SK":{"S":"FILE#broken"}}: plain text');
    });

    it('makes the run report what happened, with the keys, and exit 1', async () => {
        const deps = fixture([broken]);
        expect(await run(validArgs, deps)).toBe(1);
        const [progress, failure, onDisk, disclaimer] = deps.log.mock.calls.flat();
        expect(progress).toBe('Scan: 1 pages, 1 items, 0.5 read units');
        expect(failure).toStartWith('Migration failed: Unexpected error while decoding {"PK":{"S":"DIR#/state"},"SK":{"S":"FILE#broken"}}: ');
        expect(failure).not.toContain('scan or file operation failed');
        expect(onDisk).toBe('Files this run may have left on disk (the tool deletes none of them): the export /work/export.jsonl, the rejects file /work/export.jsonl.rejects.jsonl');
        expect(disclaimer).toBe(NOT_BUILT);
        expect(deps.createDatabase).not.toHaveBeenCalled();
    });
});

describe('diagnostic migration CLI', () => {
    it('exposes typed results and exports live and expired rows but never SEGMENT text', async () => {
        const example = memory('sample', 30);
        const deps = fixture([example, segment]);
        const result = await diagnoseScan(parseArgs(validArgs, deps.files.exists), deps);
        expect(result.scan).toEqual({ cutoffMs, pages: 1, items: 2, units: 0.5 });
        expect(result.cutoff.live.memory).toEqual([]);
        expect(result.cutoff.expired.memory).toBe(1);
        expect(result.classification.segmentCount).toBe(1);
        expect(result.exportedLines).toBe(1);
        expect(result.elapsedMs).toBe(1000);
        expect(deps.files.contents).toEqual(new Map([['/work/export.jsonl', `${JSON.stringify(example)}\n`], ['/work/export.jsonl.rejects.jsonl', '']]));
        expect(deps.sendPageForRegion.mock.calls).toEqual([['region']]);
        expect(deps.log.mock.calls).toEqual([['Scan: 1 pages, 2 items, 0.5 read units']]);
    });

    it('writes every page in scan order, one line per row, finishing each write before it closes', async () => {
        const second = row('UNACCOUNTED#y', 'THING', { body: { S: 'second' } });
        const third = row('UNACCOUNTED#z', 'THING', { body: { S: 'third' } });
        const files = slowFiles({ '/work/export.jsonl': { write: 60 }, '/work/export.jsonl.rejects.jsonl': { write: 20 } });
        const deps = { ...fixture([]), files };
        deps.sendPage
            .mockResolvedValueOnce({ $metadata: {}, Items: [unknown, segment, second], LastEvaluatedKey: { PK: { S: 'cursor' } }, ConsumedCapacity: { CapacityUnits: 0 } })
            .mockResolvedValueOnce({ $metadata: {}, Items: [third], ConsumedCapacity: { CapacityUnits: 0 } });
        const result = await diagnoseScan(parseArgs(validArgs, files.exists), deps);
        const rejectLine = (item: AttributeMap) => JSON.stringify({ keys: { PK: item.PK, SK: item.SK }, reason: 'Unknown item type', item });
        expect(files.contents).toEqual(new Map([
            ['/work/export.jsonl', `${JSON.stringify(unknown)}\n${JSON.stringify(second)}\n${JSON.stringify(third)}\n`],
            ['/work/export.jsonl.rejects.jsonl', `${rejectLine(unknown)}\n${rejectLine(second)}\n${rejectLine(third)}\n`],
        ]));
        expect(files.events).toEqual([
            'write /work/export.jsonl', 'write /work/export.jsonl', 'write /work/export.jsonl.rejects.jsonl', 'close /work/export.jsonl.rejects.jsonl', 'close /work/export.jsonl',
        ]);
        expect(result.classification.rejects.map(reject => reject.keys.PK)).toEqual([unknown.PK, second.PK, third.PK]);
        // The writer's own count of every line it wrote over both pages: the SEGMENT row is not among them.
        expect(result.exportedLines).toBe(3);
    });

    it('prints the whole report of a run that cannot build: counts per store, rejects, every preflight line and no build', async () => {
        const deps = fixture([
            { ...memory('upper'), tags: { SS: ['ABC'] } }, { ...memory('lower'), tags: { SS: ['lowercase'] } }, memory('mixed'), memory('old', 30),
            unknown, outbox, segment, allowlist,
        ]);
        const result = await diagnoseScan(parseArgs(validArgs, deps.files.exists), deps);
        expect(formatReport(result, paths, skipped).split('\n')).toEqual([
            'DynamoDB scan: 1 pages, 8 items, 0.5 read units; the scan, the export, decoding and preflight took 1000 ms',
            'Cutoff (T0): 1970-01-01T00:00:30.000Z',
            '  memory: 4 decoded, 3 live, 1 expired skipped',
            '  contact: 0 decoded, 0 live, 0 expired skipped',
            '  allowlistPerson: 1 decoded, 1 live, 0 expired skipped',
            '  calendar: 0 decoded, 0 live, 0 expired skipped',
            '  discordChannel: 0 decoded, 0 live, 0 expired skipped',
            '  sessionJournal: 0 decoded, 0 live, 0 expired skipped',
            '  sessionResume: 0 decoded, 0 live, 0 expired skipped',
            '  operationalState: 0 decoded, 0 live, 0 expired skipped',
            '  outbox: 1 decoded, 1 live, 0 expired skipped',
            '  allowlistSaga: 0 decoded, 0 live, 0 expired skipped',
            '  approvedAction: 0 decoded, 0 live, 0 expired skipped',
            '  adminPing: 0 decoded, 0 live, 0 expired skipped',
            '  bskyRejection: 0 decoded, 0 live, 0 expired skipped',
            'SEGMENT rows skipped (not exported): 1',
            'Derived rows (not migrated): tag=0, tagCounter=0, contactLookup=0, allowlistIndex=0',
            'Rejects: 1',
            '  {"PK":{"S":"UNACCOUNTED#x"},"SK":{"S":"THING"}}: Unknown item type',
            'Preflight:',
            'approval-in-flight: PASS',
            'allowlist-contact-missing: FAIL — Allowlist person has no live contact',
            '  {"PK":"PERSON#ALLOWLIST","SK":"PERSON#sam"}',
            'duplicate-channel-role: PASS',
            'unknown-session-role: PASS',
            'outbox-not-empty: FAIL — Outbox must be empty',
            '  {"PK":"OUTBOX#discord","SK":"ITEM#0#dedupe"}',
            'allowlist-index-mismatch: FAIL — Allowlist index row and person rows list different people',
            '  no allowlist index row',
            '  in person rows only: sam',
            '  {"PK":"PERSON#ALLOWLIST","SK":"PERSON#sam"}',
            'SQLite build: not run, because of rejects or preflight failures; nothing was written to /work/new.sqlite',
            'Files this run may have left on disk (the tool deletes none of them): the export /work/export.jsonl, the rejects file /work/export.jsonl.rejects.jsonl',
            NOT_BUILT,
        ]);
        expect(await run(validArgs, deps)).toBe(1);
        expect(deps.createDatabase).not.toHaveBeenCalled();
    });

    it('returns 3, never 0, for a clean diagnostic, build and comparison, with a report that says the backend read-back is pending', async () => {
        const deps = fixture([memory('sample'), segment]);
        expect(await run(validArgs, deps)).toBe(3);
        const report = deps.log.mock.calls.flat().join('\n');
        expect(report).toContain('DynamoDB scan: 1 pages, 2 items, 0.5 read units; the scan, the export, decoding and preflight took 1000 ms');
        expect(report).toContain('memory: 1 decoded, 1 live, 0 expired skipped');
        expect(report).toContain('SEGMENT rows skipped (not exported): 1');
        expect(report).toContain('Derived rows (not migrated): tag=0, tagCounter=0, contactLookup=0, allowlistIndex=0');
        expect(report).toContain('SQLite build: /work/new.sqlite\n  memories: 1 rows\n  memory_tags: 2 rows');
        expect(report).toContain('Builder memory tag case changes: 1\n  {"PK":"DIR#/state","SK":"FILE#sample"}');
        expect(report).toContain('Builder memory access stats normalization: 1\n  {"PK":"DIR#/state","SK":"FILE#sample"}: invalid-stored-value');
        expect(report).toContain('outbox-not-empty: PASS');
        expect(report.endsWith(VERIFIED_READ_BACK_PENDING)).toBe(true);
        expect(deps.createDatabase.mock.calls).toEqual([['/work/new.sqlite']]);
    });

    it('lists each access-stats normalization with its reason and carries the stored values unchanged', async () => {
        const withMetadata = (id: string, metadata: Record<string, AttributeValue>) => ({ ...memory(id), metadata: { M: metadata } });
        const stamp = { S: instant };
        const items = [
            withMetadata('both', { accessCount: { N: '3' }, lastAccessed: stamp }),
            withMetadata('neither', {}),
            withMetadata('count-only', { accessCount: { N: '3' } }),
            withMetadata('stamp-only', { lastAccessed: stamp }),
            withMetadata('zero-only', { accessCount: { N: '0' } }),
            withMetadata('bad-both', { accessCount: { S: 'x' }, lastAccessed: { S: 'y' } }),
            { ...withMetadata('expired', { accessCount: { N: '3' } }), TTL: { N: '30' } },
        ];
        const diagnosed = fixture(items);
        const result = await diagnoseScan(parseArgs(validArgs, diagnosed.files.exists), diagnosed);
        expect(result.classification.counts.memory).toBe(7);
        expect(result.cutoff.live.memory.map(record => [record.keys.SK, record.value.access.count, record.value.access.lastAccessedAt, record.value.access.partial])).toEqual([
            ['FILE#both', 3, instant, undefined], ['FILE#neither', 0, undefined, undefined], ['FILE#count-only', 3, undefined, undefined],
            ['FILE#stamp-only', 0, instant, 'only-last-accessed'], ['FILE#zero-only', 0, undefined, 'zero-count-without-last-accessed'],
            ['FILE#bad-both', 0, undefined, undefined],
        ]);
        const deps = fixture(items);
        expect(await run(validArgs, deps)).toBe(3);
        const report = deps.log.mock.calls.flat().join('\n');
        expect(report).toContain([
            'Builder memory access stats normalization: 3',
            '  {"PK":"DIR#/state","SK":"FILE#bad-both"}: invalid-stored-value',
            '  {"PK":"DIR#/state","SK":"FILE#stamp-only"}: only-last-accessed',
            '  {"PK":"DIR#/state","SK":"FILE#zero-only"}: zero-count-without-last-accessed',
            'Builder memory stored previews that differ from the content preview (not migrated): 0',
        ].join('\n'));
        // The verifier, independently, names the same three memories; a valid count with no timestamp reads back as stored.
        expect(report).toContain([
            'Verifier memory access normalisations: 3',
            '  {"PK":"DIR#/state","SK":"FILE#stamp-only"}: only-last-accessed',
            '  {"PK":"DIR#/state","SK":"FILE#zero-only"}: zero-count-without-last-accessed',
            '  {"PK":"DIR#/state","SK":"FILE#bad-both"}: accessCount -> 0; lastAccessed -> NULL',
        ].join('\n'));
        expect(report.endsWith(VERIFIED_READ_BACK_PENDING)).toBe(true);
    });

    it('returns nonzero for rejects and records the typed raw row only in the private file', async () => {
        const deps = fixture([unknown]);
        expect(await run(validArgs, deps)).toBe(1);
        expect(deps.files.contents.get('/work/export.jsonl')).toBe(`${JSON.stringify(unknown)}\n`);
        expect(deps.files.contents.get('/work/export.jsonl.rejects.jsonl')).toBe(`${JSON.stringify({ keys: { PK: unknown.PK, SK: unknown.SK }, reason: 'Unknown item type', item: unknown })}\n`);
        const report = deps.log.mock.calls.flat().join('\n');
        expect(report).toContain('Rejects: 1\n  {"PK":{"S":"UNACCOUNTED#x"},"SK":{"S":"THING"}}: Unknown item type');
        expect(report).not.toContain('secret payload');
    });

    it('returns nonzero and names the exact preflight key even without rejects', async () => {
        const deps = fixture([resume('leftover')]);
        const result = await diagnoseScan(parseArgs(validArgs, deps.files.exists), deps);
        expect(formatReport(result, paths, skipped)).toContain('unknown-session-role: FAIL — Unknown session-resume role\n  {"PK":"TASK_SESSION#leftover","SK":"TASK_SESSION#leftover"}');
        expect(await run(validArgs, fixture([resume('leftover')]))).toBe(1);
    });

    it('never sends on invalid arguments or an existing path', async () => {
        const deps = fixture([], ['/work/export.jsonl']);
        expect(await run(validArgs, deps)).toBe(1);
        expect(deps.sendPageForRegion).not.toHaveBeenCalled();
        expect(deps.files.open).not.toHaveBeenCalled();
        expect(deps.log.mock.calls.flat()).toEqual(['Migration failed: Path already exists: /work/export.jsonl', NOT_BUILT]);
        expect(deps.createDatabase).not.toHaveBeenCalled();
    });

    it('returns nonzero on scan failures and retains the partial export, with no unchecked error text', async () => {
        const deps = fixture([]);
        deps.sendPage.mockRejectedValue(new TypeError('secret request text'));
        expect(await run(validArgs, deps)).toBe(1);
        expect(deps.log.mock.calls.flat()).toEqual([
            'Migration failed: scan or file operation failed',
            'Files this run may have left on disk (the tool deletes none of them): the export /work/export.jsonl, the rejects file /work/export.jsonl.rejects.jsonl',
            NOT_BUILT,
        ]);
        expect(deps.files.contents).toEqual(new Map([['/work/export.jsonl', ''], ['/work/export.jsonl.rejects.jsonl', '']]));
    });

    it('explains why a scan without reported capacity aborted', async () => {
        const deps = fixture([]);
        deps.sendPage.mockResolvedValue({ $metadata: {} });
        expect(await run(validArgs, deps)).toBe(1);
        expect(deps.log.mock.calls.flat()).toEqual([
            'Migration failed: Scan page 1: missing or invalid consumed capacity',
            'Files this run may have left on disk (the tool deletes none of them): the export /work/export.jsonl, the rejects file /work/export.jsonl.rejects.jsonl',
            NOT_BUILT,
        ]);
    });
});
