import { describe, expect, it, mock } from 'bun:test';
import path from 'node:path';
import { ArgumentError, parseArgs, rejectedPath } from '../../../../tools/migrate/args';
import { encodeTypedItem, withExportFiles } from '../../../../tools/migrate/export';
import { EXPORT, fakeFiles, OUT, REJECTS, slowFiles, validArgs } from './fixture';

describe('migration arguments', () => {
    it('validates the documented flags and checks every destination path, the SQLite side files included', () => {
        const files = fakeFiles();
        const parsed = parseArgs([...validArgs, '--consistent'], files.exists);
        expect(parsed).toEqual({ table: 'source', region: 'region', outPath: OUT, exportPath: EXPORT, readUnitsPerSecond: 2.5, consistent: true });
        expect(files.exists.mock.calls).toEqual([[OUT], [EXPORT], [REJECTS], [`${OUT}-wal`], [`${OUT}-shm`], [`${OUT}-journal`]]);
        expect(parseArgs(validArgs, files.exists).consistent).toBe(false);
        expect(rejectedPath('sample')).toBe('sample.rejects.jsonl');
    });

    it('resolves the output and export paths to absolute paths before any check, so the rejects path is absolute too', () => {
        const files = fakeFiles();
        const relative = validArgs.with(validArgs.indexOf('--out') + 1, 'sub/../db/new.sqlite').with(validArgs.indexOf('--export') + 1, 'out/export.jsonl');
        const parsed = parseArgs(relative, files.exists);
        const outPath = path.resolve('db/new.sqlite');
        const exportPath = path.resolve('out/export.jsonl');
        expect(path.isAbsolute(outPath)).toBe(true);
        expect(parsed.outPath).toBe(outPath);
        expect(parsed.exportPath).toBe(exportPath);
        expect(files.exists.mock.calls).toEqual([[outPath], [exportPath], [`${exportPath}.rejects.jsonl`], [`${outPath}-wal`], [`${outPath}-shm`], [`${outPath}-journal`]]);
    });

    it.each([':memory:', 'file:new.sqlite', 'file:///work/new.sqlite?mode=rwc', 'FILE:new.sqlite', 'File:memdb1?mode=memory'])('refuses --out %s, which SQLite would not treat as a plain file path', (out) => {
        const files = fakeFiles();
        const args = validArgs.with(validArgs.indexOf('--out') + 1, out);
        expect(() => parseArgs(args, files.exists)).toThrow(new ArgumentError("--out must be a plain filesystem path, not ':memory:' or a file: URI"));
        expect(files.exists).not.toHaveBeenCalled();
    });

    it('treats a path that merely contains :memory: or file: as the plain path it is', () => {
        for(const out of ['/work/:memory:', '/work/file:x', 'x/:memory:']) {
            const args = validArgs.with(validArgs.indexOf('--out') + 1, out);
            expect(parseArgs(args, fakeFiles().exists).outPath).toBe(path.resolve(out));
        }
    });

    it('refuses an empty --out value', () => {
        const args = validArgs.with(validArgs.indexOf('--out') + 1, '');
        expect(() => parseArgs(args, fakeFiles().exists)).toThrow('Missing value for --out');
    });

    it.each(['-wal', '-shm', '-journal'])('refuses an export path equal to the output database %s file', (suffix) => {
        const args = validArgs.with(validArgs.indexOf('--export') + 1, `${OUT}${suffix}`);
        expect(() => parseArgs(args, fakeFiles().exists)).toThrow(new ArgumentError(`The export and rejects paths must not be SQLite side files of --out: ${OUT}${suffix}`));
    });

    it.each(['-wal', '-shm', '-journal'])('refuses to start when the %s side file of a fresh --out already exists', (suffix) => {
        const files = fakeFiles([`${OUT}${suffix}`]);
        expect(() => parseArgs(validArgs, files.exists)).toThrow(new ArgumentError(`Path already exists: ${OUT}${suffix}`));
        expect(files.open).not.toHaveBeenCalled();
    });

    it.each(['--out', '--table', '--region', '--export', '--read-units-per-second'])('requires %s', (flag) => {
        const index = validArgs.indexOf(flag);
        expect(() => parseArgs(validArgs.toSpliced(index, 2), fakeFiles().exists)).toThrow(`Missing required option ${flag}`);
    });

    it.each([
        [['--other'], 'Unknown option --other'],
        [['--table'], 'Missing value for --table'],
        [['--table', '--consistent'], 'Missing value for --table'],
        [['--table', '  '], 'Missing value for --table'],
        [['--table', 'other'], 'Duplicate option --table'],
        [['--consistent', '--consistent'], 'Duplicate option --consistent'],
    ] as const)('refuses invalid arguments %j', (extra, message) => {
        expect(() => parseArgs([...validArgs, ...extra], fakeFiles().exists)).toThrow(message);
    });

    it('accepts option values that merely contain two dashes', () => {
        const args = validArgs.with(1, 'a--b');
        expect(parseArgs(args, fakeFiles().exists).table).toBe('a--b');
    });

    it('names its error class', () => {
        expect(new ArgumentError('x').name).toBe('ArgumentError');
    });

    it.each(['1000', '5000'])('accepts a rate of %s units per second, however short the delay', (rate) => {
        expect(parseArgs([...validArgs.slice(0, -1), rate], fakeFiles().exists).readUnitsPerSecond).toBe(Number(rate));
    });

    it('accepts the smallest rate whose per-unit delay is finite and refuses just below it', () => {
        expect(parseArgs([...validArgs.slice(0, -1), '5.565e-306'], fakeFiles().exists).readUnitsPerSecond).toBe(5.565e-306);
        expect(() => parseArgs([...validArgs.slice(0, -1), '5.56e-306'], fakeFiles().exists)).toThrow('--read-units-per-second must be a finite positive rate with a representable delay');
    });

    it.each(['0', '-0', '-0.5', '-1', 'Infinity', '-Infinity', 'wat', '1e-320'])('refuses an invalid rate (%s)', (rate) => {
        expect(() => parseArgs([...validArgs.slice(0, -1), rate], fakeFiles().exists)).toThrow('--read-units-per-second must be a finite positive rate with a representable delay');
    });

    it.each([OUT, EXPORT, REJECTS])('refuses existing path %s', (existing) => {
        const files = fakeFiles([existing]);
        expect(() => parseArgs(validArgs, files.exists)).toThrow(ArgumentError);
        expect(() => parseArgs(validArgs, files.exists)).toThrow(`Path already exists: ${existing}`);
        expect(files.contents.get(existing)).toBe('existing');
        expect(files.open).not.toHaveBeenCalled();
    });

    it.each([EXPORT, REJECTS, '/work/../work/export.jsonl'])('refuses a destination alias (%s)', (alias) => {
        const args = validArgs.with(5, alias);
        expect(() => parseArgs(args, fakeFiles().exists)).toThrow('The output, export, and rejects paths must be distinct');
    });
});

describe('lossless typed JSON export', () => {
    it('uses DynamoDB JSON for nested binaries, all sets, and uncoerced numeric strings', () => {
        const bin = Uint8Array.of(0, 0, 255, 85, 0).subarray(1, 4);
        const value = encodeTypedItem({
            PK:      { S: 'row' },
            exact:   { N: '123456789012345678901.00500' },
            strings: { SS: ['b', 'a'] },
            numbers: { NS: ['1.0', '2.50'] },
            payload: { M: { list: { L: [{ B: bin }, { BS: [bin, Uint8Array.of(255)] }, { BOOL: false }, { NULL: true }] } } },
        });
        expect(value).toBe('{"PK":{"S":"row"},"exact":{"N":"123456789012345678901.00500"},"strings":{"SS":["b","a"]},"numbers":{"NS":["1.0","2.50"]},"payload":{"M":{"list":{"L":[{"B":"AP9V"},{"BS":["AP9V","/w=="]},{"BOOL":false},{"NULL":true}]}}}}');
        expect(encodeTypedItem({ ['__proto__']: { S: 'ordinary' } })).toBe('{"__proto__":{"S":"ordinary"}}');
    });

    it('opens both private files exclusively and closes both even after an operation aborts', async () => {
        const files = fakeFiles();
        const failure = new TypeError('abort');
        await expect(withExportFiles('export', files, async ({ exported, rejected }) => {
            await exported.write('raw\n');
            await rejected.write('bad\n');
            throw failure;
        })).rejects.toBe(failure);
        expect(files.open.mock.calls).toEqual([['export', 'wx', 0o600], ['export.rejects.jsonl', 'wx', 0o600]]);
        expect(files.contents).toEqual(new Map([['export', 'raw\n'], ['export.rejects.jsonl', 'bad\n']]));
        expect(files.closed).toEqual(['export.rejects.jsonl', 'export']);
    });

    it('creates the missing parent directory of the export and rejects files before opening either', async () => {
        const files = fakeFiles();
        await withExportFiles('/work/deep/export', files, async () => {});
        expect(files.directories).toEqual(['/work/deep']);
        expect(files.ensureDirectory.mock.invocationCallOrder[0]).toBeLessThan(files.open.mock.invocationCallOrder[0] ?? 0);
        expect(files.open.mock.calls).toEqual([['/work/deep/export', 'wx', 0o600], ['/work/deep/export.rejects.jsonl', 'wx', 0o600]]);
    });

    it('opens nothing when the directory cannot be created', async () => {
        const files = fakeFiles();
        const failure = new TypeError('EACCES');
        files.ensureDirectory.mockImplementation(() => {
            throw failure;
        });
        await expect(withExportFiles('/work/export', files, async () => 42)).rejects.toBe(failure);
        expect(files.open).not.toHaveBeenCalled();
    });

    it('finishes the operation and then each close, the rejects file first, before it returns', async () => {
        const files = slowFiles({ 'export.rejects.jsonl': { write: 20, close: 8 }, 'export': { write: 20, close: 5 } });
        const result = await withExportFiles('export', files, async ({ exported, rejected }) => {
            await exported.write('raw\n');
            await rejected.write('bad\n');
            return 42;
        });
        expect(result).toBe(42);
        expect(files.events).toEqual(['write export', 'write export.rejects.jsonl', 'close export.rejects.jsonl', 'close export']);
        expect(files.contents).toEqual(new Map([['export', 'raw\n'], ['export.rejects.jsonl', 'bad\n']]));
    });

    it('retains pre-existing files when either exclusive open loses the race', async () => {
        const rejected = fakeFiles(['export.rejects.jsonl']);
        const exported = fakeFiles(['export']);
        const action = mock(async () => 42);
        await expect(withExportFiles('export', rejected, action)).rejects.toThrow('already exists');
        await expect(withExportFiles('export', exported, action)).rejects.toThrow('already exists');
        expect(action).not.toHaveBeenCalled();
        expect(rejected.contents).toEqual(new Map([['export.rejects.jsonl', 'existing'], ['export', '']]));
        expect(exported.contents).toEqual(new Map([['export', 'existing']]));
        expect(rejected.closed).toEqual(['export']);
        expect(exported.closed).toEqual([]);
    });
});
