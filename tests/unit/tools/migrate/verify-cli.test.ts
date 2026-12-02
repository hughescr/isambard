/**
 * The migration command end to end (#155, design §8.2 steps 4–6): scan, build, re-open the built
 * file read-only and compare it with the export it wrote, through the injected runtime only.
 */
import type { Database } from 'bun:sqlite';
import { describe, expect, it, mock } from 'bun:test';
import type { ScanCommandInput, ScanCommandOutput } from '@aws-sdk/client-dynamodb';
import { EXIT_BUILT_NOT_VERIFIED, run, type MigrationDeps } from '../../../../tools/migrate/cli';
import type { AttributeMap } from '../../../../tools/migrate/legacy/shared';
import { NOT_BUILT, NOT_CLOSED, NOT_VERIFIED, VERIFIED_READ_BACK_PENDING } from '../../../../tools/migrate/report';
import {
    action, adminPing, allowlisted, calendar, channel, contact, ID_A, ID_B, ID_C, item, journal, LATER, memory, NOW,
    operationalState, rejection, resume, saga, server, SNOWFLAKE, SNOWFLAKE_B, TTL
} from './build-fixtures';
import { fakeFiles, inMemoryOutput, validArgs } from './fixture';

const ID_D = '44444444-4444-4444-8444-444444444444';
/** The scan's cutoff: every fixture row with the default TTL is live, every row with EXPIRED is not. */
const CUTOFF_SECONDS = TTL - 100_000_000;
const EXPIRED = CUTOFF_SECONDS - 1;
const OUT = '/work/new.sqlite';
const EXPORT = '/work/export.jsonl';

/** Every store and every legacy shape the two halves must agree on. */
function richTable(): AttributeMap[] {
    return [
        memory('/state/mixed', {
            tags:           new Set(['Trip', 'trip', 'car']),
            metadata:       { accessCount: 'x', lastAccessed: 'not a time', mood: 'calm' },
            contentPreview: 'stale preview',
            version:        3,
            GSI2PK:         'TAGS',
            GSI2SK:         'TAG#trip',
        }),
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
                close(throwOnError);
            };
            return db;
        }),
        log:   mock<(line: string) => void>(),
        now:   () => CUTOFF_SECONDS * 1000,
        sleep: async () => {},
    } satisfies MigrationDeps;
    const lines = () => deps.log.mock.calls.flat().join('\n').split('\n');
    return { deps, events, lines };
}

describe('migration report verdicts', () => {
    it('says exactly what each last line proves, and that only exit 0 may be deployed', () => {
        expect(VERIFIED_READ_BACK_PENDING).toBe('VERIFIED BY INDEPENDENT COMPARISON; BACKEND READ-BACK PENDING (exit code 3). Checked: the scan completed; every row decoded; every preflight check passed; the build committed and the file closed cleanly; an independent SQL comparison of every row against the export, of the schema, integrity_check and foreign_key_check found no difference; and the builder and the verifier name the same memories in every normalisation list. NOT yet done: reading every memory path, contact and operational-state key back through the application\'s own store code with the clock at T0 (design §8.2 step 5), which exit 0 requires. Do not deploy the file.');
        expect(NOT_VERIFIED).toBe('BUILT BUT NOT VERIFIED (exit code 3): the file was built and closed, but verification did not pass (see above). Do not deploy the file.');
        expect(NOT_CLOSED).toBe('BUILT BUT NOT CLOSED CLEANLY AND NOT VERIFIED (exit code 1): do not deploy or use this file.');
        expect(NOT_BUILT).toBe('NOT BUILT: this run produced no migrated SQLite file; do not deploy anything from it');
    });
});

describe('migration command: build, then independent verification', () => {
    it('builds and verifies every store of a rich table, with the scan cutoff, and exits 3 because the backend read-back is pending', async () => {
        const { deps, events, lines } = command(richTable());
        expect(await run(validArgs, deps)).toBe(EXIT_BUILT_NOT_VERIFIED);
        expect(events).toEqual(['select library', `create ${OUT}`, `open read-only ${OUT}`, 'close read-only']);
        expect(deps.files.readLines.mock.calls).toEqual([[EXPORT]]);
        const report = lines();
        expect(report.at(-1)).toBe(VERIFIED_READ_BACK_PENDING);
        expect(report.at(-2)).toBe('Normalisation lists, builder and verifier: both name the same memories in all three lists');
        expect(report).toContain('SEGMENT rows skipped (not exported): 1');
        expect(report).toContain('Differences: 0 (0 listed; text values appear only as byte length and SHA-256 prefix)');
        const verifier = report.slice(report.indexOf('Independent comparison with the export, per store (exported items, expired skipped, expected SQL rows, found, matched):') + 1);
        expect(verifier.slice(0, 19)).toEqual([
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
        expect(verifier.slice(20, 43)).toEqual([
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
            'Verifier memory stored previews that differ from the content preview: 1',
            '  {"PK":"DIR#/state","SK":"FILE#mixed"}',
            'Normalisation lists, builder and verifier: both name the same memories in all three lists',
            VERIFIED_READ_BACK_PENDING,
        ]);
    });

    it('exits 3 NOT VERIFIED and reports the difference, by hash, when one column changes between the build and the verification', async () => {
        const output = inMemoryOutput((db) => {
            db.run('UPDATE discord_channels SET is_muted = 1 - is_muted');
            db.run("UPDATE operational_state SET content = 'altered' WHERE owner = 'bsky'");
        });
        const { deps, events, lines } = command(richTable(), output);
        expect(await run(validArgs, deps)).toBe(EXIT_BUILT_NOT_VERIFIED);
        expect(events.at(-1)).toBe('close read-only');
        const report = lines();
        expect(report).toContain('  discordChannel: exported 2, expired 0, expected 2, found 2, matched 0');
        expect(report).toContain('  operationalState: exported 2, expired 0, expected 2, found 2, matched 1');
        expect(report).toContain('Differences: 3 (3 listed; text values appear only as byte length and SHA-256 prefix)');
        expect(report).toContain(`  {"store":"discordChannel","table":"discord_channels","keys":{"PK":"CHANNEL#${SNOWFLAKE}","SK":"METADATA"},"column":"is_muted","expected":0,"found":1}`);
        expect(report).toContain('  {"store":"operationalState","table":"operational_state","keys":{"PK":"OPERATIONAL_STATE#bsky","SK":"cursor"},"column":"content","expected":{"bytes":7,"sha256Prefix":"015abd7f5cc5"},"found":{"bytes":7,"sha256Prefix":"4aa009153649"}}');
        expect(report).toContain(`  {"store":"discordChannel","table":"discord_channels","keys":{"PK":"CHANNEL#${SNOWFLAKE_B}","SK":"METADATA"},"column":"is_muted","expected":1,"found":0}`);
        expect(report.join('\n')).not.toContain('altered');
        expect(report.slice(-3)).toEqual([
            'Normalisation lists, builder and verifier: both name the same memories in all three lists',
            'Verification failed: the independent comparison found 3 differences',
            NOT_VERIFIED,
        ]);
    });

    it('exits 3 NOT VERIFIED when the builder and the verifier name different memories in a normalisation list, even with no difference', async () => {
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
        expect(report.slice(-11)).toEqual([
            'Verifier memory stored previews that differ from the content preview: 0',
            'Normalisation lists DISAGREE: the builder and the verifier name different memories:',
            '  tagCaseChanges / tagCaseChanges:',
            '    builder only: {"PK":"DIR#/state","SK":"FILE#mixed"}',
            '    verifier only: {"PK":"DIR#/events/2026","SK":"FILE#after-cutoff"}',
            '  accessStats / accessNormalisations:',
            '    builder only: {"PK":"DIR#/state","SK":"FILE#stamp-only"}',
            '  previewChanges / previewChanges:',
            '    builder only: {"PK":"DIR#/state","SK":"FILE#mixed"}',
            'Verification failed: the builder and the verifier disagree on a normalisation list',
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
        expect(lines().slice(-2)).toEqual([
            'Verification could not complete: the verifier stopped with an error (not printed, as it may hold exported values)',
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
        expect(lines().slice(-3)).toEqual([
            'Verification could not complete: the verifier stopped with an error (not printed, as it may hold exported values)',
            'Closing the verification connection failed: TypeError: close failed',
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
            '  {"PK":"DIR#/state","SK":"FILE#a"}',
            'Normalisation lists, builder and verifier: both name the same memories in all three lists',
            'Closing the verification connection failed: TypeError: close failed',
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
        expect(lines().slice(-2)).toEqual([`Verification could not open ${OUT} read-only: TypeError: unable to open database file`, NOT_VERIFIED]);
    });

    it('exits 1 with nothing created or verified when no SQLite library can be selected', async () => {
        const { deps, events, lines } = command(smallTable);
        deps.selectSqliteLibrary.mockImplementation(() => {
            throw new TypeError('dlopen failed');
        });
        expect(await run(validArgs, deps)).toBe(1);
        expect(events).toEqual([]);
        expect(lines().slice(-3)).toEqual([
            'SQLite output could not be created: TypeError: dlopen failed',
            `  Nothing was built. A file may exist at ${OUT} (it may have been there already, or been created empty before the failure); it is not a migrated database: inspect it and delete it before the next attempt`,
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
