import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';
import type { ScanCommandInput, ScanCommandOutput } from '@aws-sdk/client-dynamodb';
import { EXIT_BUILT_NOT_VERIFIED, run } from '../../../../tools/migrate/cli';
import type { AttributeMap } from '../../../../tools/migrate/legacy/shared';
import { NOT_BUILT, NOT_CLOSED, NOT_VERIFIED, VERIFIED_READ_BACK_PENDING } from '../../../../tools/migrate/report';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';
import { allowlisted, contact, item, memory, NOW, outboxItem, resume, rows } from './build-fixtures';
import { fakeFiles, validArgs } from './fixture';
import { DatabaseOpenRefusedError } from '@/errors';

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

const EXPORT_FILES = 'Files this run may have left on disk (the tool deletes none of them): the export /work/export.jsonl, the rejects file /work/export.jsonl.rejects.jsonl';
const ALL_FILES = `${EXPORT_FILES}, the database /work/new.sqlite and its side files /work/new.sqlite-wal and /work/new.sqlite-shm`;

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
        expect(close.mock.calls).toEqual([[true]]);
        expect(rows(db, 'allowlist')).toHaveLength(1);
        const lines = report().split('\n');
        expect(lines.at(-1)).toBe(VERIFIED_READ_BACK_PENDING);
        const builderSection = lines.slice(0, lines.indexOf('Independent comparison with the export, per store (exported items, expired skipped, expected SQL rows, found, matched):'));
        expect(builderSection.slice(-30)).toEqual([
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
            'Builder memory legacy time-index keys that are not the current format (migrated normally): 0',
        ]);
        close.mockRestore();
        db.close();
    });

    it('builds nothing, creates no file, selects no library and verifies nothing after a reject, and lists the files it may have left', async () => {
        const { deps, report } = command([memory('/state/a'), item('UNKNOWN#x', 'THING', { body: 'x' })]);
        expect(await run(validArgs, deps)).toBe(1);
        expect(deps.selectSqliteLibrary).not.toHaveBeenCalled();
        expect(deps.createDatabase).not.toHaveBeenCalled();
        expect(deps.openReadOnly).not.toHaveBeenCalled();
        expect(report().endsWith(`SQLite build: not run, because of rejects or preflight failures; nothing was written to /work/new.sqlite\n${EXPORT_FILES}\n${NOT_BUILT}`)).toBe(true);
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

    it('exits 1 when the build is refused before it writes, says so without claiming a rollback, still closes the database and never verifies', async () => {
        const { db, close } = keptOpen();
        db.run('PRAGMA foreign_keys = OFF');
        const { deps, report } = command([memory('/state/a')], () => db);
        expect(await run(validArgs, deps)).toBe(1);
        expect(close.mock.calls).toEqual([[true]]);
        expect(deps.openReadOnly).not.toHaveBeenCalled();
        expect(rows(db, 'memories')).toEqual([]);
        expect(report().split('\n').slice(-4)).toEqual([
            'SQLite build FAILED: BuildRefusedError: the connection does not enforce foreign keys',
            '  The build was refused before it wrote anything: /work/new.sqlite holds at most the empty schema and no migrated rows; it is not a migrated database; use a fresh path for the next attempt',
            ALL_FILES,
            NOT_BUILT,
        ]);
        expect(report()).not.toContain('rolled back');
        close.mockRestore();
        db.close();
    });

    it('exits 1 when the build fails inside its transaction, and says that the transaction rolled back', async () => {
        const { db, close } = keptOpen();
        db.run("CREATE TRIGGER refuse_memories BEFORE INSERT ON memories BEGIN SELECT RAISE(ABORT, 'refused by test'); END");
        const { deps, report } = command([memory('/state/a')], () => db);
        deps.createDatabase.mockImplementation(() => db);
        expect(await run(validArgs, deps)).toBe(1);
        expect(close.mock.calls).toEqual([[true]]);
        expect(rows(db, 'memories')).toEqual([]);
        expect(db.inTransaction).toBe(false);
        const lines = report().split('\n');
        expect(lines.at(-4)).toStartWith('SQLite build FAILED: BuildError: Cannot build memory {"PK":"DIR#/state","SK":"FILE#a"}: insert into memories failed');
        expect(lines.slice(-3)).toEqual([
            '  The build failed inside its transaction, which rolled back: /work/new.sqlite holds at most the empty schema and no migrated rows; it is not a migrated database; use a fresh path for the next attempt',
            ALL_FILES,
            NOT_BUILT,
        ]);
        close.mockRestore();
        db.close();
    });

    it('exits 1 when the rollback itself fails: the state of the file is unknown and it must not be used', async () => {
        const { db, close } = keptOpen();
        db.run("CREATE TRIGGER refuse_memories BEFORE INSERT ON memories BEGIN SELECT RAISE(ABORT, 'refused by test'); END");
        const run$ = db.run.bind(db);
        const dbRun = spyOn(db, 'run').mockImplementation((sql: string, ...bindings: never[]) => {
            if(sql === 'ROLLBACK') {
                throw new TypeError('disk I/O error');
            }
            return run$(sql, ...bindings);
        });
        const { deps, report } = command([memory('/state/a')], () => db);
        expect(await run(validArgs, deps)).toBe(1);
        const lines = report().split('\n');
        expect(lines.at(-4)).toStartWith('SQLite build FAILED: TransactionRollbackFailedError: ');
        expect(lines.slice(-3)).toEqual([
            '  The build failed and rolling its transaction back failed too: the state of /work/new.sqlite is unknown; do not use it; use a fresh path for the next attempt',
            ALL_FILES,
            NOT_BUILT,
        ]);
        expect(report()).not.toContain('which rolled back');
        dbRun.mockRestore();
        db.run('ROLLBACK');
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
        expect(close.mock.calls).toEqual([[true]]);
        expect(report().split('\n').slice(-5)).toEqual([
            'SQLite build FAILED: BuildRefusedError: the connection does not enforce foreign keys',
            '  The build was refused before it wrote anything: /work/new.sqlite holds at most the empty schema and no migrated rows; it is not a migrated database; use a fresh path for the next attempt',
            '  Closing the database also failed: TypeError: disk full',
            ALL_FILES,
            NOT_BUILT,
        ]);
        close.mockRestore();
        db.close();
    });

    it('exits 1 when the output database cannot be created: nothing was built; it does not tell the operator to delete a file of unknown origin', async () => {
        const exists = Object.assign(new TypeError('EEXIST: file already exists, open \'/work/new.sqlite\''), { code: 'EEXIST' });
        const { deps, report } = command([memory('/state/a')], () => {
            throw exists;
        });
        expect(await run(validArgs, deps)).toBe(1);
        expect(deps.createDatabase.mock.calls).toEqual([['/work/new.sqlite']]);
        expect(deps.openReadOnly).not.toHaveBeenCalled();
        expect(report().split('\n').slice(-4)).toEqual([
            'SQLite output could not be created: TypeError: EEXIST: file already exists, open \'/work/new.sqlite\'',
            '  Nothing was built. If this run had reserved the file before the failure, an EMPTY file exists at /work/new.sqlite; if the path existed before this run, this run did not touch it. Inspect it before removing anything, and use a fresh path for the next attempt.',
            EXPORT_FILES,
            NOT_BUILT,
        ]);
        expect(report()).not.toContain('delete it');
    });

    it('tells the operator what to do when the shared opener refuses an output directory that other users can read, in place of the document it points at', async () => {
        const refused = new DatabaseOpenRefusedError('/work/new.sqlite', 'unsafe-permissions', '/work has mode 0755, open to other users; run: chmod 700 /work');
        const { deps, report } = command([memory('/state/a')], () => {
            throw refused;
        });
        expect(await run(validArgs, deps)).toBe(1);
        const lines = report().split('\n');
        expect(lines.at(-5)).toStartWith('SQLite output could not be created: DatabaseOpenRefusedError: Refusing to open the database /work/new.sqlite (unsafe-permissions): /work has mode 0755');
        expect(lines.slice(-4)).toEqual([
            '  Nothing was built. If this run had reserved the file before the failure, an EMPTY file exists at /work/new.sqlite; if the path existed before this run, this run did not touch it. Inspect it before removing anything, and use a fresh path for the next attempt.',
            '  To fix it: create a private directory (mode 0700, for example with `mktemp -d`) and use fresh file names inside it for both --out and --export. The restore procedure the error above mentions is for the application\'s live database, not for a migration run.',
            EXPORT_FILES,
            NOT_BUILT,
        ]);
    });

    it('does not give the private-directory advice for a refusal that is not about permissions', async () => {
        const refused = new DatabaseOpenRefusedError('/work/new.sqlite', 'wal-unavailable', 'journal_mode is delete, expected wal');
        const { deps, report } = command([memory('/state/a')], () => {
            throw refused;
        });
        expect(await run(validArgs, deps)).toBe(1);
        expect(report()).not.toContain('mktemp');
    });

    it('exits 1, never 0 or 3, when closing fails after the build committed: the file is complete but unverified and must not be used', async () => {
        const { db, close } = keptOpen();
        close.mockImplementation(() => {
            throw new TypeError('disk full');
        });
        const { deps, report } = command([memory('/state/a')], () => db);
        expect(await run(validArgs, deps)).toBe(1);
        expect(close.mock.calls).toEqual([[true]]);
        expect(deps.openReadOnly).not.toHaveBeenCalled();
        expect(rows(db, 'memories')).toHaveLength(1);
        const lines = report().split('\n');
        expect(lines.slice(-4)).toEqual([
            'SQLite build COMMITTED, BUT CLOSING THE DATABASE FAILED: TypeError: disk full',
            '  The build committed, so /work/new.sqlite holds every migrated row, but it was not closed cleanly and was never verified: do not use it; use fresh paths for the next attempt',
            ALL_FILES,
            NOT_CLOSED,
        ]);
        expect(report()).not.toContain(NOT_VERIFIED);
        expect(report()).not.toContain(NOT_BUILT);
        close.mockRestore();
        db.close();
    });

    describe('when the final report cannot be written', () => {
        /** Makes the write of the final report (the one that starts with the scan line) throw once. */
        function failFinalWriteOnce(deps: ReturnType<typeof command>['deps']): void {
            let failed = false;
            deps.log.mockImplementation((line: string) => {
                if(!failed && line.startsWith('DynamoDB scan:')) {
                    failed = true;
                    throw new TypeError('EPIPE');
                }
            });
        }

        it('keeps exit code 3 and the build verdict after a built, verified file, instead of reporting NOT BUILT', async () => {
            const { db, close } = keptOpen();
            const { deps } = command([memory('/state/a')], () => db, () => Database.deserialize(db.serialize(), { readonly: true, strict: true }));
            failFinalWriteOnce(deps);
            expect(await run(validArgs, deps)).toBe(EXIT_BUILT_NOT_VERIFIED);
            const written = deps.log.mock.calls.flat();
            expect(written.at(-1)).toBe([
                'The final report could not be written to the output; its verdict line follows, and the exit code is 3',
                ALL_FILES,
                VERIFIED_READ_BACK_PENDING,
            ].join('\n'));
            expect(written.join('\n')).not.toContain(NOT_BUILT);
            expect(written.join('\n')).not.toContain('Migration failed');
            close.mockRestore();
            db.close();
        });

        it('keeps exit code 3 and says the file was not verified when the built file could not be verified', async () => {
            const { deps } = command([memory('/state/a')]);
            failFinalWriteOnce(deps);
            expect(await run(validArgs, deps)).toBe(EXIT_BUILT_NOT_VERIFIED);
            expect(deps.log.mock.calls.flat().at(-1)).toBe(['The final report could not be written to the output; its verdict line follows, and the exit code is 3', ALL_FILES, NOT_VERIFIED].join('\n'));
        });

        it('keeps exit code 1 and the failed-build verdict after a failed build', async () => {
            const { db, close } = keptOpen();
            db.run('PRAGMA foreign_keys = OFF');
            const { deps } = command([memory('/state/a')], () => db);
            failFinalWriteOnce(deps);
            expect(await run(validArgs, deps)).toBe(1);
            expect(deps.log.mock.calls.flat().at(-1)).toBe(['The final report could not be written to the output; its verdict line follows, and the exit code is 1', ALL_FILES, NOT_BUILT].join('\n'));
            close.mockRestore();
            db.close();
        });

        it('lists only the export files after a run that built nothing', async () => {
            const { deps } = command([memory('/state/a'), item('UNKNOWN#x', 'THING', { body: 'x' })]);
            failFinalWriteOnce(deps);
            expect(await run(validArgs, deps)).toBe(1);
            expect(deps.log.mock.calls.flat().at(-1)).toBe(['The final report could not be written to the output; its verdict line follows, and the exit code is 1', EXPORT_FILES, NOT_BUILT].join('\n'));
        });

        it('lists only the export files after an output database that could not be created', async () => {
            const { deps } = command([memory('/state/a')], () => {
                throw new TypeError('EEXIST');
            });
            failFinalWriteOnce(deps);
            expect(await run(validArgs, deps)).toBe(1);
            expect(deps.log.mock.calls.flat().at(-1)).toBe(['The final report could not be written to the output; its verdict line follows, and the exit code is 1', EXPORT_FILES, NOT_BUILT].join('\n'));
        });

        it('still returns the computed exit code when nothing at all can be written', async () => {
            const { db, close } = keptOpen();
            const { deps } = command([memory('/state/a')], () => db, () => Database.deserialize(db.serialize(), { readonly: true, strict: true }));
            deps.log.mockImplementation((line: string) => {
                if(!line.startsWith('Scan:')) {
                    throw new TypeError('EPIPE');
                }
            });
            expect(await run(validArgs, deps)).toBe(EXIT_BUILT_NOT_VERIFIED);
            close.mockRestore();
            db.close();
        });
    });

    it('creates the export directory before scanning, through the injected file system', async () => {
        const { deps } = command([memory('/state/a')]);
        await run(validArgs, deps);
        expect(deps.files.directories).toEqual(['/work']);
    });
});
