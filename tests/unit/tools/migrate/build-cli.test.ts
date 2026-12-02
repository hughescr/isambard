import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';
import type { ScanCommandInput, ScanCommandOutput } from '@aws-sdk/client-dynamodb';
import { EXIT_BUILT_NOT_VERIFIED, run } from '../../../../tools/migrate/cli';
import type { AttributeMap } from '../../../../tools/migrate/legacy/shared';
import { NOT_BUILT, NOT_CLOSED, NOT_VERIFIED, VERIFIED_READ_BACK_PENDING } from '../../../../tools/migrate/report';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { allowlisted, contact, item, memory, NOW, outboxItem, resume, rows } from './build-fixtures';
import { fakeFiles, validArgs } from './fixture';

/**
 * A one-page scan of `items` at a fixed clock, building into what `createDatabase` returns (a fresh
 * in-memory database by default) and verifying what `openReadOnly` returns (by default it cannot
 * open anything).
 */
function command(
    items: AttributeMap[],
    createDatabase: (path: string) => Database = () => createTestDatabase(),
    openReadOnly: (path: string) => Database = () => {
        throw new TypeError('unable to open database file');
    }
) {
    const sendPage = mock<(input: ScanCommandInput) => Promise<ScanCommandOutput>>(async () => ({ $metadata: {}, Items: items, ConsumedCapacity: { CapacityUnits: 1 } }));
    const deps = {
        files:               fakeFiles(),
        sendPageForRegion:   () => sendPage,
        selectSqliteLibrary: mock<() => void>(),
        createDatabase:      mock(createDatabase),
        openReadOnly:        mock(openReadOnly),
        log:                 mock<(line: string) => void>(),
        now:                 () => 0,
        sleep:               async () => {},
    };
    /** The report: every logged line after the scan's progress line. */
    const report = () => deps.log.mock.calls.flat().slice(1).join('\n');
    return { deps, report };
}

const allowlistIndex = item('PERSON#ALLOWLIST', 'INDEX', { personIds: new Set(['sam']) });

/** A database whose close is held back so the test can read it after the command closed it. */
function keptOpen() {
    const db = createTestDatabase();
    const close = spyOn(db, 'close').mockImplementation(() => {});
    return { db, close };
}

describe('migration command build', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    it('builds into the database it created after a clean diagnostic, closes it once, reports it, verifies it and exits 3: backend read-back pending', async () => {
        const { db, close } = keptOpen();
        const { deps, report } = command([
            memory('/state/a', { tags: new Set(['Trip', 'car']), metadata: { accessCount: 'x' }, content: 'new text', contentPreview: 'old text' }),
            contact('sam'),
            allowlisted('sam'),
            allowlistIndex,
            item('TAG#trip', 'PATH#/state/a', { memoryPath: '/state/a', layer: 'state', updatedAt: NOW, tags: new Set(['trip']) }),
            item('TAG#trip', 'META_COUNT', { count: 1 }),
            item('CONTACT_LOOKUP#name#person sam', 'CONTACT#sam', { personId: 'sam' }),
        ], () => db, () => Database.deserialize(db.serialize(), { readonly: true, strict: true }));
        expect(await run(validArgs, deps)).toBe(EXIT_BUILT_NOT_VERIFIED);
        expect(EXIT_BUILT_NOT_VERIFIED).toBe(3);
        expect(deps.createDatabase.mock.calls).toEqual([['/work/new.sqlite']]);
        expect(close).toHaveBeenCalledTimes(1);
        expect(rows(db, 'allowlist')).toHaveLength(1);
        const lines = report().split('\n');
        expect(lines.at(-1)).toBe(VERIFIED_READ_BACK_PENDING);
        const builderSection = lines.slice(0, lines.indexOf('Independent comparison with the export, per store (exported items, expired skipped, expected SQL rows, found, matched):'));
        expect(builderSection.slice(-29)).toEqual([
            'allowlist-index-mismatch: PASS',
            'SQLite build: /work/new.sqlite',
            '  memories: 1 rows',
            '  memory_tags: 2 rows',
            '  contacts: 1 rows',
            '  contact_identifiers: 1 rows',
            '  allowlist: 1 rows',
            '  calendar_registrations: 0 rows',
            '  calendar_servers: 0 rows',
            '  calendar_entries: 0 rows',
            '  discord_channels: 0 rows',
            '  session_journal: 0 rows',
            '  session_resume: 0 rows',
            '  operational_state: 0 rows',
            '  outbox: 0 rows',
            '  allowlist_sagas: 0 rows',
            '  approved_actions: 0 rows',
            '  approved_action_admin_pings: 0 rows',
            '  bsky_rejections: 0 rows',
            'Derived rows compared (information only):',
            '  tag rows (whole scan, expired included) 1, memory_tags rows 2, difference 1',
            '  tag counters (whole scan) 1, distinct tags of permanent memories 2, difference 1',
            '  contact lookup rows 1, contact_identifiers rows 1, difference 0',
            'Builder memory tag case changes: 1',
            '  {"PK":"DIR#/state","SK":"FILE#a"}',
            'Builder memory access stats normalization: 1',
            '  {"PK":"DIR#/state","SK":"FILE#a"}: invalid-stored-value',
            'Builder memory stored previews that differ from the content preview (not migrated): 1',
            '  {"PK":"DIR#/state","SK":"FILE#a"}',
        ]);
        close.mockRestore();
        db.close();
    });

    it('builds nothing, creates no file, selects no library and verifies nothing after a reject', async () => {
        const { deps, report } = command([memory('/state/a'), item('UNKNOWN#x', 'THING', { body: 'x' })]);
        expect(await run(validArgs, deps)).toBe(1);
        expect(deps.selectSqliteLibrary).not.toHaveBeenCalled();
        expect(deps.createDatabase).not.toHaveBeenCalled();
        expect(deps.openReadOnly).not.toHaveBeenCalled();
        expect(report().endsWith(`SQLite build: not run, because of rejects or preflight failures; nothing was written to /work/new.sqlite\n${NOT_BUILT}`)).toBe(true);
    });

    it('builds nothing, creates no file and verifies nothing after a failed preflight', async () => {
        for(const failing of [[outboxItem('queued')], [resume('CURRENT')], [allowlisted('sam'), item('PERSON#ALLOWLIST', 'INDEX', { personIds: new Set(['sam']) })]]) {
            const { deps, report } = command([memory('/state/a'), ...failing]);
            // eslint-disable-next-line eslint/no-await-in-loop -- each command runs alone against its own fakes.
            expect(await run(validArgs, deps)).toBe(1);
            expect(deps.createDatabase).not.toHaveBeenCalled();
            expect(deps.openReadOnly).not.toHaveBeenCalled();
            expect(report()).toContain(': FAIL — ');
            expect(report().endsWith(NOT_BUILT)).toBe(true);
        }
    });

    it('exits 1 when the build fails, reports that it rolled back, still closes the database and never verifies', async () => {
        const { db, close } = keptOpen();
        db.run('PRAGMA foreign_keys = OFF');
        const { deps, report } = command([memory('/state/a')], () => db);
        expect(await run(validArgs, deps)).toBe(1);
        expect(close).toHaveBeenCalledTimes(1);
        expect(deps.openReadOnly).not.toHaveBeenCalled();
        expect(rows(db, 'memories')).toEqual([]);
        expect(report().split('\n').slice(-3)).toEqual([
            'SQLite build FAILED: BuildRefusedError: the connection does not enforce foreign keys',
            '  The build rolled back: /work/new.sqlite holds at most the empty schema and no migrated rows; it is not a migrated database: delete it before the next attempt',
            NOT_BUILT,
        ]);
        close.mockRestore();
        db.close();
    });

    it('reports a failed close after a failed build as well, without losing the build error', async () => {
        const { db, close } = keptOpen();
        close.mockImplementation(() => {
            throw new TypeError('disk full');
        });
        db.run('PRAGMA foreign_keys = OFF');
        const { deps, report } = command([memory('/state/a')], () => db);
        expect(await run(validArgs, deps)).toBe(1);
        expect(close).toHaveBeenCalledTimes(1);
        expect(report().split('\n').slice(-4)).toEqual([
            'SQLite build FAILED: BuildRefusedError: the connection does not enforce foreign keys',
            '  The build rolled back: /work/new.sqlite holds at most the empty schema and no migrated rows; it is not a migrated database: delete it before the next attempt',
            '  Closing the database also failed: TypeError: disk full',
            NOT_BUILT,
        ]);
        close.mockRestore();
        db.close();
    });

    it('exits 1 when the output database cannot be created: nothing was built, and a file may exist', async () => {
        const exists = Object.assign(new TypeError('EEXIST: file already exists, open \'/work/new.sqlite\''), { code: 'EEXIST' });
        const { deps, report } = command([memory('/state/a')], () => {
            throw exists;
        });
        expect(await run(validArgs, deps)).toBe(1);
        expect(deps.createDatabase.mock.calls).toEqual([['/work/new.sqlite']]);
        expect(deps.openReadOnly).not.toHaveBeenCalled();
        expect(report().split('\n').slice(-3)).toEqual([
            'SQLite output could not be created: TypeError: EEXIST: file already exists, open \'/work/new.sqlite\'',
            '  Nothing was built. A file may exist at /work/new.sqlite (it may have been there already, or been created empty before the failure); it is not a migrated database: inspect it and delete it before the next attempt',
            NOT_BUILT,
        ]);
    });

    it('exits 1, never 0 or 3, when closing fails after the build committed: the file is complete but unverified and must not be used', async () => {
        const { db, close } = keptOpen();
        close.mockImplementation(() => {
            throw new TypeError('disk full');
        });
        const { deps, report } = command([memory('/state/a')], () => db);
        expect(await run(validArgs, deps)).toBe(1);
        expect(close).toHaveBeenCalledTimes(1);
        expect(deps.openReadOnly).not.toHaveBeenCalled();
        expect(rows(db, 'memories')).toHaveLength(1);
        const lines = report().split('\n');
        expect(lines.slice(-3)).toEqual([
            'SQLite build COMMITTED, BUT CLOSING THE DATABASE FAILED: TypeError: disk full',
            '  The build committed, so /work/new.sqlite holds every migrated row, but it was not closed cleanly and was never verified: do not use it; delete it, with the export and rejects files, before the next attempt',
            NOT_CLOSED,
        ]);
        expect(report()).not.toContain(NOT_VERIFIED);
        expect(report()).not.toContain(NOT_BUILT);
        close.mockRestore();
        db.close();
    });

    it('creates the export directory before scanning, through the injected file system', async () => {
        const { deps } = command([memory('/state/a')]);
        await run(validArgs, deps);
        expect(deps.files.directories).toEqual(['/work']);
    });
});
