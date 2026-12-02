import { describe, expect, it, mock } from 'bun:test';
import { ArgumentError, parseArgs, rejectedPath } from '../../../../tools/migrate/args';
import { encodeTypedItem, withExportFiles } from '../../../../tools/migrate/export';
import { fakeFiles, slowFiles, validArgs } from './fixture';

describe('migration arguments', () => {
    it('validates the documented flags and checks all destination paths', () => {
        const files = fakeFiles();
        const parsed = parseArgs([...validArgs, '--consistent'], files.exists);
        expect(parsed).toEqual({ table: 'source', region: 'region', outPath: './new.sqlite', exportPath: './export.jsonl', readUnitsPerSecond: 2.5, consistent: true });
        expect(files.exists.mock.calls).toEqual([['./new.sqlite'], ['./export.jsonl'], ['./export.jsonl.rejects.jsonl']]);
        expect(parseArgs(validArgs, files.exists).consistent).toBe(false);
        expect(rejectedPath('sample')).toBe('sample.rejects.jsonl');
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

    it.each(['./new.sqlite', './export.jsonl', './export.jsonl.rejects.jsonl'])('refuses existing path %s', (path) => {
        const files = fakeFiles([path]);
        expect(() => parseArgs(validArgs, files.exists)).toThrow(ArgumentError);
        expect(() => parseArgs(validArgs, files.exists)).toThrow(`Path already exists: ${path}`);
        expect(files.contents.get(path)).toBe('existing');
        expect(files.open).not.toHaveBeenCalled();
    });

    it.each(['export.jsonl', 'export.jsonl.rejects.jsonl'])('refuses a destination alias (%s)', (path) => {
        const args = validArgs.with(5, path);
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
