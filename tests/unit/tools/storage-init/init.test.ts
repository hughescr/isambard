import { describe, expect, it, mock } from 'bun:test';
import path from 'node:path';
import { run, type StorageInitDeps } from '../../../../tools/storage-init/init';
import { withReaderText } from '@/errors';

const configured = '/test/configured.sqlite';
const explicit = '/test/explicit.sqlite';

function setup() {
    const order: string[] = [];
    const close = mock(() => {
        order.push('close');
    });
    const deps = {
        loadStorageDbPath:   mock(() => configured),
        exists:              mock((_file: string) => false),
        selectSqliteLibrary: mock(() => {
            order.push('select');
        }),
        openDatabase: mock((_file: string, options: Parameters<StorageInitDeps['openDatabase']>[1]) => {
            order.push('open');
            options.onFileReserved();
            return { close };
        }),
        removeFile: mock((file: string) => { order.push(`remove ${file}`); }),
        log:        mock((_line: string) => { order.push('log'); }),
    } satisfies StorageInitDeps;
    return { deps, order, close };
}

describe('storage init', () => {
    // A hyphen inside the path is fine; only a leading one reads as an option.
    const hyphenated = '/test/izzy-reset/db-2.sqlite';
    it.each([[[], configured], [[explicit], explicit], [[hyphenated], hyphenated]] as const)('initializes and closes the selected file for %j', (args, file) => {
        const { deps, order, close } = setup();
        expect(run(args, deps)).toBe(0);
        expect(deps.loadStorageDbPath.mock.calls).toEqual(args.length === 0 ? [[]] : []);
        expect(deps.exists.mock.calls).toEqual([[file], [`${file}-wal`], [`${file}-shm`], [`${file}-journal`]]);
        expect(deps.selectSqliteLibrary.mock.calls).toEqual([[]]);
        expect(deps.openDatabase.mock.calls).toEqual([[file, { exclusive: true, onFileReserved: expect.any(Function) }]]);
        expect(deps.removeFile).not.toHaveBeenCalled();
        expect(close.mock.calls).toEqual([[]]);
        expect(deps.log.mock.calls).toEqual([[`Initialized SQLite storage at ${file}`]]);
        expect(order).toEqual(['select', 'open', 'close', 'log']);
    });

    it.each(['', '-wal', '-shm', '-journal'])('refuses an existing database path with suffix %j', (suffix) => {
        const { deps, close } = setup();
        const occupied = `${explicit}${suffix}`;
        deps.exists.mockImplementation(file => file === occupied);
        expect(run([explicit], deps)).toBe(1);
        expect(deps.log.mock.calls).toEqual([[`Refusing to initialize SQLite storage: ${occupied} already exists. For a reset, move the old file and any side files away first.`]]);
        expect(deps.selectSqliteLibrary).not.toHaveBeenCalled();
        expect(deps.openDatabase).not.toHaveBeenCalled();
        expect(deps.removeFile).not.toHaveBeenCalled();
        expect(close).not.toHaveBeenCalled();
    });

    it.each([['', ''], [explicit, explicit], ['--unknown'], ['-x'], ['-'], ['']].map(args => [args] as const))('rejects bad usage %j without calling any machine bindings', (args) => {
        const { deps } = setup();
        expect(run(args, deps)).toBe(2);
        expect(deps.log.mock.calls).toEqual([['UsageError: Usage: bun tools/storage-init.ts [<database-file>]']]);
        expect(deps.loadStorageDbPath).not.toHaveBeenCalled();
        expect(deps.exists).not.toHaveBeenCalled();
        expect(deps.selectSqliteLibrary).not.toHaveBeenCalled();
        expect(deps.openDatabase).not.toHaveBeenCalled();
    });

    // SQLite opens ':memory:' in memory and reads a 'file:' name as a URI, so neither names the file the success line would report.
    it.each([':memory:', 'file:isambard.sqlite', 'FILE:/test/x.sqlite', 'File:/test/x.sqlite?mode=memory'])('refuses %j as not a plain path, exit 2, before any I/O', (file) => {
        const { deps } = setup();
        expect(run([file], deps)).toBe(2);
        expect(deps.log.mock.calls).toEqual([[`UsageError: The database file must be a plain filesystem path, not ':memory:' or a file: URI: ${file}`]]);
        expect(deps.loadStorageDbPath).not.toHaveBeenCalled();
        expect(deps.exists).not.toHaveBeenCalled();
        expect(deps.selectSqliteLibrary).not.toHaveBeenCalled();
        expect(deps.openDatabase).not.toHaveBeenCalled();
    });

    it.each([['relative/isambard.sqlite', path.resolve('relative/isambard.sqlite')], ['/test/sub/../explicit.sqlite', explicit]])('normalises %j once, so the checks, the open and the report name the same absolute file', (given, file) => {
        const { deps } = setup();
        expect(run([given], deps)).toBe(0);
        expect(deps.exists.mock.calls).toEqual([[file], [`${file}-wal`], [`${file}-shm`], [`${file}-journal`]]);
        expect(deps.openDatabase.mock.calls).toEqual([[file, { exclusive: true, onFileReserved: expect.any(Function) }]]);
        expect(deps.log.mock.calls).toEqual([[`Initialized SQLite storage at ${file}`]]);
    });

    // Only a leading 'file:' reads as a URI; a directory or file name containing it later is an ordinary path.
    it('initializes a path that merely contains file: after its start', () => {
        const { deps } = setup();
        const file = '/test/my-file:x.sqlite';
        expect(run([file], deps)).toBe(0);
        expect(deps.log.mock.calls).toEqual([[`Initialized SQLite storage at ${file}`]]);
    });

    // Only the exact scheme prefix 'file:' is a URI; a relative name that merely starts with the letters is an ordinary path.
    it('initializes a relative path whose name starts with file but has no colon', () => {
        const { deps } = setup();
        const file = path.resolve('filename.sqlite');
        expect(run(['filename.sqlite'], deps)).toBe(0);
        expect(deps.log.mock.calls).toEqual([[`Initialized SQLite storage at ${file}`]]);
    });

    it('refuses an existing file that appears just before exclusive creation', () => {
        const { deps, close } = setup();
        deps.openDatabase.mockImplementation(() => {
            throw Object.assign(new Error('already exists'), { code: 'EEXIST' });
        });
        expect(run([explicit], deps)).toBe(1);
        expect(deps.log.mock.calls).toEqual([[`Refusing to initialize SQLite storage: ${explicit} already exists. For a reset, move the old file and any side files away first.`]]);
        expect(close).not.toHaveBeenCalled();
        expect(deps.removeFile).not.toHaveBeenCalled();
    });

    it('removes its database and side files before reporting a setup failure after reservation', () => {
        const { deps, order, close } = setup();
        deps.openDatabase.mockImplementation((_file, options) => {
            options.onFileReserved();
            throw withReaderText(new RangeError('own words'), 'schema initialization failed');
        });

        expect(run([explicit], deps)).toBe(1);
        expect(order).toEqual(['select', `remove ${explicit}-wal`, `remove ${explicit}-shm`, `remove ${explicit}-journal`, `remove ${explicit}`, 'log']);
        expect(close).not.toHaveBeenCalled();
        expect(deps.log.mock.calls).toEqual([['Storage initialization failed: RangeError: schema initialization failed']]);
    });

    it('continues cleanup after an unlink error and also reports the original failure', () => {
        const { deps, close } = setup();
        deps.removeFile.mockImplementationOnce(() => {
            throw new RangeError('permission denied');
        });
        close.mockImplementation(() => {
            throw Object.assign(new Error('close failed'), { code: 'EEXIST' });
        });

        expect(run([explicit], deps)).toBe(1);
        expect(deps.removeFile.mock.calls).toEqual([[`${explicit}-wal`], [`${explicit}-shm`], [`${explicit}-journal`], [explicit]]);
        expect(deps.log.mock.calls).toEqual([
            [`Storage initialization cleanup failed for ${explicit}-wal: RangeError: permission denied`],
            ['Storage initialization failed: Error: close failed'],
        ]);
    });

    it.each(['loadStorageDbPath', 'exists', 'selectSqliteLibrary', 'openDatabase', 'close'] as const)('reports a %s failure without claiming success', (stage) => {
        const { deps, close } = setup();
        const failure = new RangeError(`${stage} failed`);
        const fail = (): never => {
            throw failure;
        };
        if(stage === 'close') {
            close.mockImplementation(fail);
        } else {
            deps[stage].mockImplementation(fail);
        }
        expect(run([], deps)).toBe(1);
        expect(deps.log.mock.calls).toEqual([[`Storage initialization failed: RangeError: ${stage} failed`]]);
    });
});
