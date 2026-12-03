/**
 * The migration command end to end (#155, design §8.2 steps 4–6): scan, build, re-open the built
 * file read-only and compare it with the export it wrote, through the injected runtime only.
 */
import type { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';
import type { ScanCommandInput, ScanCommandOutput } from '@aws-sdk/client-dynamodb';
import { EXIT_BUILT_NOT_VERIFIED, run, type MigrationDeps } from '../../../../tools/migrate/cli';
import type { AttributeMap } from '../../../../tools/migrate/legacy/shared';
import { NOT_BUILT, NOT_CLOSED, NOT_VERIFIED, VERIFIED } from '../../../../tools/migrate/report';
import * as verifier from '../../../../tools/migrate/verify/verify';
import {
    action, adminPing, allowlisted, calendar, channel, contact, ID_A, ID_B, ID_C, item, journal, LATER, memory, NOW,
    operationalState, rejection, resume, saga, server, SNOWFLAKE, SNOWFLAKE_B, TTL
} from './build-fixtures';
import { fakeFiles, inMemoryOutput, validArgs } from './fixture';
import { createContentType, createMemoryPath, createPersonId, type Contact, type MemoryToolItemData, type OperationalStateKey, type OperationalStateSchema } from '@/storage';
import { ContactBackend } from '@/storage/contacts/backend';
import { MemoryToolBackend } from '@/storage/memory-tool/backend';
import { OperationalStateBackend } from '@/storage/operational-state/backend';

const ID_D = '44444444-4444-4444-8444-444444444444';
/** The scan's cutoff: every fixture row with the default TTL is live, every row with EXPIRED is not. */
const CUTOFF_SECONDS = TTL - 100_000_000;
const EXPIRED = CUTOFF_SECONDS - 1;
const OUT = '/work/new.sqlite';
const EXPORT = '/work/export.jsonl';
const ALL_FILES = 'Files this run may have left on disk (the tool deletes none of them): the export /work/export.jsonl, the rejects file /work/export.jsonl.rejects.jsonl, the database /work/new.sqlite and its side files /work/new.sqlite-wal and /work/new.sqlite-shm';

function mixedMemory(): AttributeMap {
    return memory('/state/mixed', {
        tags:           new Set(['Trip', 'trip', 'car']),
        metadata:       { accessCount: 'x', lastAccessed: 'not a time', mood: 'calm' },
        contentPreview: 'stale preview',
        version:        3,
        GSI2PK:         'TAGS',
        GSI2SK:         'TAG#trip',
    });
}

/** Every store and every legacy shape the two halves must agree on. */
function richTable(): AttributeMap[] {
    return [
        mixedMemory(),
        memory('/state/count-only', { metadata: { accessCount: 4 } }),
        memory('/state/stamp-only', { metadata: { lastAccessed: NOW } }),
        memory('/state/zero-only', { metadata: { accessCount: 0 } }),
        memory('/state/negative', { metadata: { accessCount: -1, lastAccessed: NOW } }),
        memory('/state/fresh-preview', { contentPreview: 'content of /state/fresh-preview' }),
        memory('/identity', { createdAt: '2026-01-01T00:00:00.000Z' }),
        memory('/events/2026/at-cutoff', { TTL: CUTOFF_SECONDS, contentPreview: 'stale but expired' }),
        memory('/events/2026/after-cutoff', { TTL: CUTOFF_SECONDS + 1, tags: new Set(['car']) }),
        memory('/events/2026/expired', { TTL: EXPIRED, tags: new Set(['Old']), metadata: { accessCount: 'x' } }),
        item('TAG#trip', 'PATH#/state/mixed', { memoryPath: '/state/mixed', layer: 'state', updatedAt: LATER, tags: new Set(['trip', 'car']) }),
        item('TAG#trip', 'META_COUNT', { count: 1 }),
        item('TAG#car', 'META_COUNT', { count: 2 }),
        contact('ada', { identifiers: [{ platform: 'name', value: 'Ada' }, { platform: 'email', value: 'Ada@Example.com' }], _internal: {} }),
        contact('sam'),
        contact('bob', { notes: 'met at the conference', _internal: { discordUserId: SNOWFLAKE } }),
        item('CONTACT_LOOKUP#email#ada@example.com', 'CONTACT#ada', { personId: 'ada' }),
        allowlisted('sam'),
        allowlisted('ada', { notes: 'friend' }),
        item('PERSON#ALLOWLIST', 'INDEX', { personIds: new Set(['ada', 'sam']) }),
        calendar('user-1', [server(ID_A, [{ calendarPath: '/a/', label: 'A' }, { calendarPath: '/b/', label: 'B' }]), server(ID_A, [{ calendarPath: '/c/', label: 'C' }], 'Work')]),
        calendar('SHARED', []),
        channel(SNOWFLAKE, { wellKnown: 'general' }),
        channel(SNOWFLAKE_B, { isMuted: true }),
        item(`CHANNEL#${SNOWFLAKE}`, 'SEGMENT#1#2', { message: 'obsolete cache' }),
        journal('conversation', NOW, '000001'),
        journal('perch', NOW, '000001'),
        journal('conversation', NOW, '000002', { type: 'turn_completed', envelopeId: 'env-2', kind: 'perch', responseText: 'same millisecond', truncated: false }),
        item('SESSION_JOURNAL#conversation', `${LATER}#000003`, { at: LATER, type: 'shutdown', TTL: EXPIRED }),
        resume('conversation'),
        resume('perch', ID_B),
        operationalState('discord', 'checkpoint', 'not json {'),
        operationalState('bsky', 'cursor', '{"a":1}'),
        saga(ID_A),
        saga(ID_D, { TTL: EXPIRED }),
        action(ID_A),
        action(ID_C, { outcomeReportPending: true }),
        action(ID_D, { TTL: EXPIRED }),
        adminPing(ID_A),
        adminPing(ID_C, { channelId: SNOWFLAKE, messageId: SNOWFLAKE_B }),
        item('APPROVAL#ADMIN_PING', `SAGA#${ID_D}`, { TTL: EXPIRED }),
        rejection(ID_A),
        rejection(ID_D, { TTL: EXPIRED }),
    ];
}

/** One memory with a stale preview: enough for the paths that never compare a row. */
const smallTable = [memory('/state/a', { contentPreview: 'stale' })];

interface Output {
    createDatabase: (path: string) => Database
    openReadOnly:   (path: string) => Database
}

/** One scan page of `items` at the fixed cutoff, with every call that touches a database recorded in order. */
function command(items: AttributeMap[], output: Output = inMemoryOutput()) {
    const events: string[] = [];
    const closeArguments: (boolean | undefined)[] = [];
    const sendPage = mock<(input: ScanCommandInput) => Promise<ScanCommandOutput>>(async () => ({ $metadata: {}, Items: items, ConsumedCapacity: { CapacityUnits: 1 } }));
    const files = fakeFiles();
    const deps = {
        files,
        sendPageForRegion:   () => sendPage,
        selectSqliteLibrary: mock(() => {
            events.push('select library');
        }),
        createDatabase: mock((path: string) => {
            events.push(`create ${path}`);
            return output.createDatabase(path);
        }),
        openReadOnly: mock((path: string) => {
            events.push(`open read-only ${path}`);
            const db = output.openReadOnly(path);
            const close = db.close.bind(db);
            db.close = (throwOnError?: boolean) => {
                events.push('close read-only');
                closeArguments.push(throwOnError);
                close(throwOnError);
            };
            return db;
        }),
        log:   mock<(line: string) => void>(),
        now:   () => CUTOFF_SECONDS * 1000,
        sleep: async () => {},
    } satisfies MigrationDeps;
    const lines = () => deps.log.mock.calls.flat().join('\n').split('\n');
    return { deps, events, lines, closeArguments };
}

describe('migration report verdicts', () => {
    it('says exactly what each last line proves, and that only exit 0 may be deployed', () => {
        expect(VERIFIED).toBe('VERIFIED (exit code 0). Checked: complete scan and decoding; preflight; committed build and clean closes; independent SQL comparison of the export, schema, integrity_check and foreign_key_check; agreement on every normalisation list; and application backend read-back of every live memory path, contact, contact identifier and operational-state key at T0. Deploy this file only if this was the cutover run with --consistent after Izzy was stopped.');
        expect(NOT_VERIFIED).toBe('BUILT BUT NOT VERIFIED (exit code 3): the file was built and closed, but verification did not pass (see above). Do not deploy the file.');
        expect(NOT_CLOSED).toBe('BUILT BUT NOT CLOSED CLEANLY AND NOT VERIFIED (exit code 1): do not deploy or use this file.');
        expect(NOT_BUILT).toBe('NOT BUILT: this run produced no migrated SQLite file; do not deploy anything from it');
    });
});

describe('migration command: build, then independent verification', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it.each([
        ['no', [], [VERIFIED, 'NOT A CUTOVER CANDIDATE: the scan did not use --consistent; a cutover run must.']],
        ['yes', ['--consistent'], [VERIFIED]],
    ] as const)('exits 0 with consistent reads: %s and the corresponding verdict lines', async (consistent, flags, verdict) => {
        const { deps, lines } = command(smallTable);
        expect(await run([...validArgs, ...flags], deps)).toBe(0);
        const report = lines();
        expect(report.find(line => line.startsWith('DynamoDB scan:'))).toBe(
            `DynamoDB scan: 1 pages, 1 items, 1 read units; the scan, the export, decoding and preflight took 0 ms; consistent reads: ${consistent}`
        );
        expect(report.slice(report.indexOf(VERIFIED))).toEqual([...verdict]);
    });

    it('builds and verifies every store of a rich table, including backend reads at the scan cutoff', async () => {
        const { deps, events, lines, closeArguments } = command(richTable());
        expect(await run([...validArgs, '--consistent'], deps)).toBe(0);
        expect(events).toEqual(['select library', `create ${OUT}`, `open read-only ${OUT}`, 'close read-only']);
        expect(closeArguments).toEqual([true]);
        expect(deps.files.readLines.mock.calls).toEqual([[EXPORT]]);
        const report = lines();
        expect(report.at(-1)).toBe(VERIFIED);
        expect(report.slice(-8, -1)).toEqual([
            'Normalisation lists, builder and verifier: both name the same memories in all four lists',
            'Backend read-back at T0 (reads, matched):',
            '  memory: read 8, matched 8',
            '  contact: read 3, matched 3',
            '  contactIdentifier: read 4, matched 4',
            '  operationalState: read 2, matched 2',
            'Read-back differences: 0 (0 listed; text values appear only as byte length and SHA-256 prefix)',
        ]);
        expect(report).toContain('SEGMENT rows skipped (not exported): 1');
        expect(report).toContain('Differences: 0 (0 listed; text values appear only as byte length and SHA-256 prefix)');
        const verifierLines = report.slice(report.indexOf('Independent comparison with the export, per store (exported items, expired skipped, expected SQL rows, found, matched):') + 1);
        expect(verifierLines.slice(0, 19)).toEqual([
            '  memory: exported 10, expired 2, expected 11, found 11, matched 11',
            '  contact: exported 3, expired 0, expected 7, found 7, matched 7',
            '  allowlistPerson: exported 2, expired 0, expected 2, found 2, matched 2',
            '  calendar: exported 2, expired 0, expected 7, found 7, matched 7',
            '  discordChannel: exported 2, expired 0, expected 2, found 2, matched 2',
            '  sessionJournal: exported 4, expired 1, expected 3, found 3, matched 3',
            '  sessionResume: exported 2, expired 0, expected 2, found 2, matched 2',
            '  operationalState: exported 2, expired 0, expected 2, found 2, matched 2',
            '  outbox: exported 0, expired 0, expected 0, found 0, matched 0',
            '  allowlistSaga: exported 2, expired 1, expected 1, found 1, matched 1',
            '  approvedAction: exported 3, expired 1, expected 2, found 2, matched 2',
            '  adminPing: exported 3, expired 1, expected 2, found 2, matched 2',
            '  bskyRejection: exported 2, expired 1, expected 1, found 1, matched 1',
            '  tagIndex: exported 1, expired 0, expected 0, found 0, matched 0',
            '  tagCounter: exported 2, expired 0, expected 0, found 0, matched 0',
            '  contactLookup: exported 1, expired 0, expected 0, found 0, matched 0',
            '  allowlistIndex: exported 1, expired 0, expected 0, found 0, matched 0',
            '  unknown: exported 0, expired 0, expected 0, found 0, matched 0',
            '  database: exported 0, expired 0, expected 0, found 0, matched 0',
        ]);
        expect(verifierLines.slice(20, verifierLines.indexOf('Backend read-back at T0 (reads, matched):'))).toEqual([
            'Derived rows compared by the verifier (information only):',
            '  tagIndex: exported 1, rebuilt 3, difference 2',
            '  tagCounter: exported 2, rebuilt 2, difference 0',
            '  contactLookup: exported 1, rebuilt 4, difference 3',
            'Verifier memory tag case changes: 1',
            '  {"PK":"DIR#/state","SK":"FILE#mixed"}',
            'Verifier memory access normalisations: 4',
            '  {"PK":"DIR#/state","SK":"FILE#mixed"}: accessCount -> 0; lastAccessed -> NULL',
            '  {"PK":"DIR#/state","SK":"FILE#stamp-only"}: only-last-accessed',
            '  {"PK":"DIR#/state","SK":"FILE#zero-only"}: zero-count-without-last-accessed',
            '  {"PK":"DIR#/state","SK":"FILE#negative"}: accessCount -> 0',
            'Verifier memory legacy previews absent or different from the generated preview: 7',
            '  {"PK":"DIR#/state","SK":"FILE#mixed"}',
            '  {"PK":"DIR#/state","SK":"FILE#count-only"}',
            '  {"PK":"DIR#/state","SK":"FILE#stamp-only"}',
            '  {"PK":"DIR#/state","SK":"FILE#zero-only"}',
            '  {"PK":"DIR#/state","SK":"FILE#negative"}',
            '  {"PK":"DIR#/","SK":"FILE#identity"}',
            '  {"PK":"DIR#/events/2026","SK":"FILE#after-cutoff"}',
            'Verifier memory legacy time-index keys that are not the current format (migrated normally): 0',
            'Normalisation lists, builder and verifier: both name the same memories in all four lists',
        ]);
    });

    it.each([
        ['path', { path: createMemoryPath('/state/other') }],
        ['content', { content: 'private changed content' }],
        ['contentType', { contentType: createContentType('application/json') }],
        ['createdAt', { createdAt: LATER }],
        ['updatedAt', { updatedAt: NOW }],
        ['tags', { tags: new Set(['Trip', 'car']) }],
        ['metadata', { metadata: { mood: 'other' } }],
        ['metadata', { metadata: { mood: 'calm', accessCount: 'x', lastAccessed: 'not a time' } }],
        ['contentPreview', { contentPreview: 'stale preview' }],
    ] satisfies [string, Partial<MemoryToolItemData>][])('rejects a backend memory %s difference, even on a normalised path', async (field, alteration) => {
        const get = MemoryToolBackend.prototype.get;
        spyOn(MemoryToolBackend.prototype, 'get').mockImplementation(async function(this: MemoryToolBackend, path) {
            const found = await get.call(this, path);
            return found === undefined ? undefined : { ...found, ...alteration };
        });
        const { deps, lines } = command([mixedMemory()]);
        expect(await run(validArgs, deps)).toBe(3);
        const report = lines();
        expect(report).toContain('Differences: 0 (0 listed; text values appear only as byte length and SHA-256 prefix)');
        expect(report).toContain('  memory: read 1, matched 0');
        expect(report).toContain('Backend read-back failed: found 1 differences');
        expect(report.find(line => line.includes(`"field":"${field}"`))).toMatch(/^ {2}\{"store":"memory","keys":\{"PK":"DIR#\/state","SK":"FILE#mixed"\},"field":"[A-Za-z]+","expected":\{"bytes":\d+,"sha256Prefix":"[0-9a-f]{12}"\},"found":\{"bytes":\d+,"sha256Prefix":"[0-9a-f]{12}"\}\}$/);
        expect(report.join('\n')).not.toContain('private changed content');
        expect(report.at(-1)).toBe(NOT_VERIFIED);
    });

    it.each([
        ['tags', { tags: new Set(['Car']) }],
        ['metadata', { metadata: { accessCount: 0 } }],
        ['contentPreview', { contentPreview: 'different preview' }],
    ] satisfies [string, Partial<MemoryToolItemData>][])('does not waive %s on a row not listed for that normalisation', async (field, alteration) => {
        const path = '/state/unchanged';
        const get = MemoryToolBackend.prototype.get;
        spyOn(MemoryToolBackend.prototype, 'get').mockImplementation(async function(this: MemoryToolBackend, memoryPath) {
            const found = await get.call(this, memoryPath);
            return found?.path === path ? { ...found, ...alteration } : found;
        });
        const { deps, lines } = command([
            mixedMemory(),
            memory(path, { tags: new Set(['car']), metadata: { accessCount: 4 }, contentPreview: `content of ${path}` }),
        ]);
        expect(await run(validArgs, deps)).toBe(3);
        const report = lines();
        expect(report).toContain('  memory: read 2, matched 1');
        expect(report).toContain('Backend read-back failed: found 1 differences');
        expect(report.some(line => line.includes(`"SK":"FILE#unchanged"},"field":"${field}"`))).toBe(true);
    });

    it('reports a missing memory, even though the independent verifier found its row', async () => {
        spyOn(MemoryToolBackend.prototype, 'get').mockResolvedValue(undefined);
        const { deps, lines } = command(smallTable);
        expect(await run(validArgs, deps)).toBe(3);
        const report = lines();
        expect(report).toContain('  {"store":"memory","keys":{"PK":"DIR#/state","SK":"FILE#a"},"field":"item","expected":true,"found":{"absent":true}}');
        expect(report.slice(-3)).toEqual(['Backend read-back failed: found 1 differences', ALL_FILES, NOT_VERIFIED]);
    });

    it.each([
        ['personId', { personId: createPersonId('other') }],
        ['displayName', { displayName: 'Changed' }],
        ['createdAt', { createdAt: LATER }],
        ['updatedAt', { updatedAt: NOW }],
        ['identifiers', { identifiers: [{ platform: 'email', value: 'Ada@Example.com' }, { platform: 'name', value: 'Ada' }] }],
        ['notes', { notes: '' }],
        ['_internal', { _internal: undefined }],
    ] satisfies [string, Partial<Contact>][])('checks contact %s as returned by both the profile and identifier lookups', async (field, alteration) => {
        const get = ContactBackend.prototype.getContact;
        const resolve = ContactBackend.prototype.resolveIdentifier;
        spyOn(ContactBackend.prototype, 'getContact').mockImplementation(async function(this: ContactBackend, id) {
            const found = await get.call(this, id);
            return found === undefined ? undefined : { ...found, ...alteration };
        });
        spyOn(ContactBackend.prototype, 'resolveIdentifier').mockImplementation(async function(this: ContactBackend, platform, id) {
            const found = await resolve.call(this, platform, id);
            return found.map(result => ({ ...result, ...alteration }));
        });
        const { deps, lines } = command([contact('ada', { identifiers: [{ platform: 'name', value: 'Ada' }, { platform: 'email', value: 'Ada@Example.com' }], _internal: {} })]);
        expect(await run(validArgs, deps)).toBe(3);
        const report = lines();
        expect(report).toContain('  contact: read 1, matched 0');
        expect(report).toContain('  contactIdentifier: read 2, matched 0');
        for(const label of [field, `resolveIdentifier[0][0].${field}`, `resolveIdentifier[1][0].${field}`]) {
            expect(report.some(line => line.includes(`"SK":"PROFILE"},"field":"${label}"`))).toBe(true);
        }
    });

    it('resolves all people sharing a normalised handle, and checks identifier reads independently of getContact', async () => {
        const resolve = ContactBackend.prototype.resolveIdentifier;
        const rows = [contact('bob', { identifiers: [{ platform: 'name', value: ' Sam ' }] }), contact('ada', { identifiers: [{ platform: 'name', value: 'sam' }] })];
        const clean = command(rows);
        expect(await run(validArgs, clean.deps)).toBe(0);
        const spy = spyOn(ContactBackend.prototype, 'resolveIdentifier').mockImplementation(async function(this: ContactBackend, platform, id) {
            const found = await resolve.call(this, platform, id);
            return found.slice(0, 1);
        });
        const { deps, lines } = command(rows);
        expect(await run(validArgs, deps)).toBe(3);
        expect(spy.mock.calls).toEqual([['name', ' Sam '], ['name', 'sam']]);
        expect(lines()).toContain('  contact: read 2, matched 2');
        expect(lines()).toContain('  contactIdentifier: read 2, matched 0');
        expect(lines().filter(line => line.includes('"field":"resolveIdentifier[0].personIds"'))).toHaveLength(2);
    });

    it.each(['status', 'value', 'reason'] as const)('checks operational-state %s independently of the SQL comparison', async (field) => {
        spyOn(OperationalStateBackend.prototype, 'read').mockImplementation(async <T>(_key: OperationalStateKey, schema: OperationalStateSchema<T>) => {
            switch(field) {
                case 'status': {
                    return { status: 'absent' };
                }
                case 'reason': {
                    return { status: 'invalid', reason: 'schema', error: new TypeError('private failure') };
                }
                case 'value': {
                    return { status: 'valid', value: schema.parse({ a: 2 }) };
                }
            }
        });
        const { deps, lines } = command([operationalState('bsky', 'cursor', field === 'reason' ? 'not json {' : '{ "a": 1 }')]);
        expect(await run(validArgs, deps)).toBe(3);
        const report = lines();
        expect(report).toContain('  operationalState: read 1, matched 0');
        expect(report.some(line => line.includes(`"SK":"cursor"},"field":"${field}"`))).toBe(true);
        expect(report.join('\n')).not.toContain('private failure');
    });

    it('reports backend exceptions as read-back failure, never printing their text, and closes the connection', async () => {
        spyOn(MemoryToolBackend.prototype, 'get').mockRejectedValue(new TypeError('private payload'));
        const { deps, events, lines, closeArguments } = command(smallTable);
        expect(await run(validArgs, deps)).toBe(3);
        expect(lines().slice(-3)).toEqual([
            'Backend read-back failed: the backend stopped with an error (not printed, as it may hold exported values); difference count unavailable',
            ALL_FILES,
            NOT_VERIFIED,
        ]);
        expect(lines().join('\n')).not.toContain('private payload');
        expect(events.at(-1)).toBe('close read-only');
        expect(closeArguments).toEqual([true]);
    });

    it('performs real backend reads on a read-only database without changing total_changes', async () => {
        const output = inMemoryOutput();
        const totals: number[] = [];
        const { deps } = command(richTable(), {
            ...output,
            openReadOnly: (path) => {
                const db = output.openReadOnly(path);
                const total = db.query<{ n: number }, []>('SELECT total_changes() AS n');
                const close = db.close.bind(db);
                totals.push(total.get()!.n);
                db.close = (throwOnError) => {
                    totals.push(total.get()!.n);
                    close(throwOnError);
                };
                return db;
            },
        });
        expect(await run(validArgs, deps)).toBe(0);
        expect(totals).toEqual([0, 0]);
    });

    it('exits 3 NOT VERIFIED and reports the difference, by hash, when one column changes between the build and the verification', async () => {
        const get = spyOn(MemoryToolBackend.prototype, 'get');
        const output = inMemoryOutput((db) => {
            db.run('UPDATE discord_channels SET is_muted = 1 - is_muted');
            db.run("UPDATE operational_state SET content = 'altered' WHERE owner = 'bsky'");
        });
        const { deps, events, lines } = command(richTable(), output);
        expect(await run(validArgs, deps)).toBe(EXIT_BUILT_NOT_VERIFIED);
        expect(get).not.toHaveBeenCalled();
        expect(events.at(-1)).toBe('close read-only');
        const report = lines();
        expect(report).toContain('  discordChannel: exported 2, expired 0, expected 2, found 2, matched 0');
        expect(report).toContain('  operationalState: exported 2, expired 0, expected 2, found 2, matched 1');
        expect(report).toContain('Differences: 3 (3 listed; text values appear only as byte length and SHA-256 prefix)');
        expect(report).toContain(`  {"store":"discordChannel","table":"discord_channels","keys":{"PK":"CHANNEL#${SNOWFLAKE}","SK":"METADATA"},"column":"is_muted","expected":0,"found":1}`);
        expect(report).toContain('  {"store":"operationalState","table":"operational_state","keys":{"PK":"OPERATIONAL_STATE#bsky","SK":"cursor"},"column":"content","expected":{"bytes":7,"sha256Prefix":"015abd7f5cc5"},"found":{"bytes":7,"sha256Prefix":"4aa009153649"}}');
        expect(report).toContain(`  {"store":"discordChannel","table":"discord_channels","keys":{"PK":"CHANNEL#${SNOWFLAKE_B}","SK":"METADATA"},"column":"is_muted","expected":1,"found":0}`);
        expect(report.join('\n')).not.toContain('altered');
        expect(report.slice(-4)).toEqual([
            'Normalisation lists, builder and verifier: both name the same memories in all four lists',
            'Verification failed: the independent comparison found 3 differences',
            ALL_FILES,
            NOT_VERIFIED,
        ]);
    });

    it('exits 3 NOT VERIFIED when the builder and the verifier name different memories in a normalisation list, even with no difference', async () => {
        const get = spyOn(MemoryToolBackend.prototype, 'get');
        const { deps, lines } = command(richTable());
        // The verifier re-reads an export in which stored tags, access keys and a preview differ from what the builder decoded, but every row maps the same.
        const written = deps.files.readLines.getMockImplementation();
        deps.files.readLines.mockImplementation(async function* (path: string) {
            for await (const line of written!(path)) {
                yield line
                    .replace('{"SS":["Trip","trip","car"]}', '{"SS":["trip","car"]}')
                    .replace('{"SS":["car"]}', '{"SS":["Car"]}')
                    .replace(`{"M":{"lastAccessed":{"S":"${NOW}"}}}`, `{"M":{"accessCount":{"N":"0"},"lastAccessed":{"S":"${NOW}"}}}`)
                    .replace('"contentPreview":{"S":"stale preview"}', '"contentPreview":{"S":"content of /state/mixed"}');
            }
        });
        expect(await run(validArgs, deps)).toBe(EXIT_BUILT_NOT_VERIFIED);
        const report = lines();
        expect(report).toContain('Differences: 0 (0 listed; text values appear only as byte length and SHA-256 prefix)');
        expect(get).not.toHaveBeenCalled();
        expect(report.slice(-19)).toEqual([
            'Verifier memory legacy previews absent or different from the generated preview: 6',
            '  {"PK":"DIR#/state","SK":"FILE#count-only"}',
            '  {"PK":"DIR#/state","SK":"FILE#stamp-only"}',
            '  {"PK":"DIR#/state","SK":"FILE#zero-only"}',
            '  {"PK":"DIR#/state","SK":"FILE#negative"}',
            '  {"PK":"DIR#/","SK":"FILE#identity"}',
            '  {"PK":"DIR#/events/2026","SK":"FILE#after-cutoff"}',
            'Verifier memory legacy time-index keys that are not the current format (migrated normally): 0',
            'Normalisation lists DISAGREE: the builder and the verifier name different memories:',
            '  tagCaseChanges / tagCaseChanges:',
            '    builder only: {"PK":"DIR#/state","SK":"FILE#mixed"}',
            '    verifier only: {"PK":"DIR#/events/2026","SK":"FILE#after-cutoff"}',
            '  accessStats / accessNormalisations:',
            '    builder only: {"PK":"DIR#/state","SK":"FILE#stamp-only"}',
            '  previewChanges / previewChanges:',
            '    builder only: {"PK":"DIR#/state","SK":"FILE#mixed"}',
            'Verification failed: the builder and the verifier disagree on a normalisation list',
            ALL_FILES,
            NOT_VERIFIED,
        ]);
    });

    it('verifies a table with old-format and stale legacy time-index keys, and both halves list the same memories in their fourth list', async () => {
        const { deps, lines } = command([
            memory('/state/old-format', { GSI1PK: 'PATH#/state/old-format', GSI1SK: `CREATED#${NOW}` }),
            memory('/state/stale-time', { GSI1SK: `UPDATED#${NOW}` }),
            memory('/state/current'),
        ]);
        expect(await run([...validArgs, '--consistent'], deps)).toBe(0);
        const report = lines();
        expect(report.at(-1)).toBe(VERIFIED);
        expect(report).toContain('Differences: 0 (0 listed; text values appear only as byte length and SHA-256 prefix)');
        const text = report.join('\n');
        expect(text).toContain('Builder memory legacy time-index keys that are not the current format (migrated normally): 2\n  {"PK":"DIR#/state","SK":"FILE#old-format"}\n  {"PK":"DIR#/state","SK":"FILE#stale-time"}');
        expect(text).toContain('Verifier memory legacy time-index keys that are not the current format (migrated normally): 2\n  {"PK":"DIR#/state","SK":"FILE#old-format"}\n  {"PK":"DIR#/state","SK":"FILE#stale-time"}');
        expect(text).not.toContain('CREATED');
    });

    it('exits 3 NOT VERIFIED when the builder and the verifier disagree on the stale time-index keys, naming the memory and the half', async () => {
        const { deps, lines } = command([memory('/state/old-format', { GSI1SK: `CREATED#${NOW}` }), memory('/state/current')]);
        const written = deps.files.readLines.getMockImplementation();
        deps.files.readLines.mockImplementation(async function* (path: string) {
            for await (const line of written!(path)) {
                // The verifier reads the current memory with a stale time index and the old-format one with a current index.
                yield line.includes('"FILE#current"')
                    ? line.replace(`"GSI1SK":{"S":"UPDATED#${LATER}"}`, '"GSI1SK":{"S":"UPDATED#2000-01-01T00:00:00.000Z"}')
                    : line.replace(`"GSI1SK":{"S":"CREATED#${NOW}"}`, `"GSI1SK":{"S":"UPDATED#${LATER}"}`);
            }
        });
        expect(await run(validArgs, deps)).toBe(EXIT_BUILT_NOT_VERIFIED);
        const report = lines();
        expect(report).toContain('  staleIndexKeys / staleIndexKeys:');
        expect(report).toContain('    builder only: {"PK":"DIR#/state","SK":"FILE#old-format"}');
        expect(report).toContain('    verifier only: {"PK":"DIR#/state","SK":"FILE#current"}');
        expect(report.slice(-3)).toEqual(['Verification failed: the builder and the verifier disagree on a normalisation list', ALL_FILES, NOT_VERIFIED]);
    });

    it('refuses the positive verdict when a complete derived line was removed from the export after the build, though no row differs', async () => {
        const get = spyOn(MemoryToolBackend.prototype, 'get');
        const { deps, lines } = command(richTable());
        const written = deps.files.readLines.getMockImplementation();
        deps.files.readLines.mockImplementation(async function* (path: string) {
            for await (const line of written!(path)) {
                if(!line.includes('"TAG#car"')) {
                    yield line;
                }
            }
        });
        expect(await run(validArgs, deps)).toBe(EXIT_BUILT_NOT_VERIFIED);
        const wrote = (deps.files.contents.get(EXPORT) ?? '').split('\n').length - 1;
        const report = lines();
        expect(report).toContain('Differences: 0 (0 listed; text values appear only as byte length and SHA-256 prefix)');
        expect(report.slice(-3)).toEqual([`Verification failed: the export has ${wrote - 1} lines but the scan wrote ${wrote}`, ALL_FILES, NOT_VERIFIED]);
        expect(get).not.toHaveBeenCalled();
    });

    it('refuses the positive verdict when a line was duplicated: the duplicate is a difference and the line count is wrong too', async () => {
        const { deps, lines } = command(richTable());
        const written = deps.files.readLines.getMockImplementation();
        deps.files.readLines.mockImplementation(async function* (path: string) {
            for await (const line of written!(path)) {
                yield line;
                if(line.includes('"TAG#car"')) {
                    yield line;
                }
            }
        });
        expect(await run(validArgs, deps)).toBe(EXIT_BUILT_NOT_VERIFIED);
        const wrote = (deps.files.contents.get(EXPORT) ?? '').split('\n').length - 1;
        const report = lines();
        expect(report).toContain('Differences: 1 (1 listed; text values appear only as byte length and SHA-256 prefix)');
        expect(report.slice(-4)).toEqual(['Verification failed: the independent comparison found 1 differences', `Verification failed: the export has ${wrote + 1} lines but the scan wrote ${wrote}`, ALL_FILES, NOT_VERIFIED]);
    });

    it('accepts an export with exactly as many lines as the scan wrote, SEGMENT rows (never written) not counted', async () => {
        const { deps, lines } = command([...smallTable, item(`CHANNEL#${SNOWFLAKE}`, 'SEGMENT#1#2', { message: 'obsolete cache' })]);
        expect(await run([...validArgs, '--consistent'], deps)).toBe(0);
        const report = lines();
        expect(report).toContain('SEGMENT rows skipped (not exported): 1');
        expect(report.join('\n')).not.toContain('lines but the scan wrote');
        expect(report.at(-1)).toBe(VERIFIED);
    });

    it('closes the read-only connection once, with close(true), even when the comparison of the normalisation lists throws after the verifier succeeded', async () => {
        const real = verifier.verifyDatabase;
        spyOn(verifier, 'verifyDatabase').mockImplementation(async (...args) => ({ ...await real(...args), previewChanges: null as never }));
        const { deps, events, lines, closeArguments } = command(smallTable);
        expect(await run(validArgs, deps)).toBe(EXIT_BUILT_NOT_VERIFIED);
        expect(events).toEqual(['select library', `create ${OUT}`, `open read-only ${OUT}`, 'close read-only']);
        expect(closeArguments).toEqual([true]);
        expect(lines().slice(-3)).toEqual([
            'Verification could not complete: the verifier stopped with an error (not printed, as it may hold exported values)',
            ALL_FILES,
            NOT_VERIFIED,
        ]);
    });

    it('records a failed close of the read-only connection after a throwing comparison as well', async () => {
        const real = verifier.verifyDatabase;
        spyOn(verifier, 'verifyDatabase').mockImplementation(async (...args) => ({ ...await real(...args), previewChanges: null as never }));
        const output = inMemoryOutput();
        const { deps, lines } = command(smallTable, {
            ...output,
            openReadOnly: (path: string) => Object.assign(output.openReadOnly(path), {
                close: () => {
                    throw new TypeError('close failed');
                },
            }),
        });
        expect(await run(validArgs, deps)).toBe(EXIT_BUILT_NOT_VERIFIED);
        expect(lines().slice(-4)).toEqual([
            'Verification could not complete: the verifier stopped with an error (not printed, as it may hold exported values)',
            'Closing the verification connection failed: TypeError: close failed',
            ALL_FILES,
            NOT_VERIFIED,
        ]);
    });

    it('exits 3 NOT VERIFIED, without printing the error, when the verifier cannot run, and still closes the read-only connection', async () => {
        const { deps, events, lines } = command(smallTable);
        deps.files.readLines.mockImplementation(() => {
            throw new TypeError('secret export text');
        });
        expect(await run(validArgs, deps)).toBe(EXIT_BUILT_NOT_VERIFIED);
        expect(events).toEqual(['select library', `create ${OUT}`, `open read-only ${OUT}`, 'close read-only']);
        expect(lines().slice(-3)).toEqual([
            'Verification could not complete: the verifier stopped with an error (not printed, as it may hold exported values)',
            ALL_FILES,
            NOT_VERIFIED,
        ]);
        expect(lines().join('\n')).not.toContain('secret export text');
    });

    it('exits 3 NOT VERIFIED naming the close failure when the verifier cannot run and the read-only connection does not close', async () => {
        const output = inMemoryOutput();
        const { deps, lines } = command(smallTable, {
            ...output,
            openReadOnly: (path: string) => Object.assign(output.openReadOnly(path), {
                close: () => {
                    throw new TypeError('close failed');
                },
            }),
        });
        deps.files.readLines.mockImplementation(() => {
            throw new TypeError('unreadable');
        });
        expect(await run(validArgs, deps)).toBe(EXIT_BUILT_NOT_VERIFIED);
        expect(lines().slice(-4)).toEqual([
            'Verification could not complete: the verifier stopped with an error (not printed, as it may hold exported values)',
            'Closing the verification connection failed: TypeError: close failed',
            ALL_FILES,
            NOT_VERIFIED,
        ]);
    });

    it('exits 3 NOT VERIFIED when the comparison passes but the read-only connection does not close cleanly', async () => {
        const output = inMemoryOutput();
        const { deps, lines } = command(smallTable, {
            ...output,
            openReadOnly: (path: string) => Object.assign(output.openReadOnly(path), {
                close: () => {
                    throw new TypeError('close failed');
                },
            }),
        });
        expect(await run(validArgs, deps)).toBe(EXIT_BUILT_NOT_VERIFIED);
        expect(lines().slice(-4)).toEqual([
            'Read-back differences: 0 (0 listed; text values appear only as byte length and SHA-256 prefix)',
            'Closing the verification connection failed: TypeError: close failed',
            ALL_FILES,
            NOT_VERIFIED,
        ]);
    });

    it('exits 3 NOT VERIFIED when the built file cannot be opened read-only, and reads nothing', async () => {
        const output = inMemoryOutput();
        const { deps, events, lines } = command(smallTable, {
            ...output,
            openReadOnly: () => {
                throw new TypeError('unable to open database file');
            },
        });
        expect(await run(validArgs, deps)).toBe(EXIT_BUILT_NOT_VERIFIED);
        expect(events).toEqual(['select library', `create ${OUT}`, `open read-only ${OUT}`]);
        expect(deps.files.readLines).not.toHaveBeenCalled();
        expect(lines().slice(-4)).toEqual([
            `Verification could not open ${OUT} read-only: TypeError: unable to open database file`,
            `  No comparison was made: ${OUT} may be missing or unreadable.`,
            ALL_FILES,
            NOT_VERIFIED,
        ]);
    });

    it('exits 1 with nothing created or verified when no SQLite library can be selected', async () => {
        const { deps, events, lines } = command(smallTable);
        deps.selectSqliteLibrary.mockImplementation(() => {
            throw new TypeError('dlopen failed');
        });
        expect(await run(validArgs, deps)).toBe(1);
        expect(events).toEqual([]);
        expect(lines().slice(-4)).toEqual([
            'SQLite output could not be created: TypeError: dlopen failed',
            `  Nothing was built. If this run had reserved the file before the failure, an EMPTY file exists at ${OUT}; if the path existed before this run, this run did not touch it. Inspect it before removing anything, and use a fresh path for the next attempt.`,
            'Files this run may have left on disk (the tool deletes none of them): the export /work/export.jsonl, the rejects file /work/export.jsonl.rejects.jsonl',
            NOT_BUILT,
        ]);
    });

    it('verifies nothing after a reject: no library selected, no file created or opened', async () => {
        const { deps, events } = command([...smallTable, item('UNKNOWN#x', 'THING', { body: 'x' })]);
        expect(await run(validArgs, deps)).toBe(1);
        expect(events).toEqual([]);
        expect(deps.files.readLines).not.toHaveBeenCalled();
    });
});
