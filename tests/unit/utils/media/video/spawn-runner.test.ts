import { afterEach, describe, expect, it, jest, spyOn } from 'bun:test';
import { createBinarySpawnRunner as binaryRunnerFor, createSpawnRunner as textRunnerFor } from '@/utils/media/video/spawn-runner';

const originalSpawn = Bun.spawn;
const environment = { PATH: '/test/bin', ORDINARY_MARKER: 'ordinary' };
const createSpawnRunner = () => textRunnerFor(environment);
const createBinarySpawnRunner = () => binaryRunnerFor(environment);

function stream(bytes: Uint8Array): ReadableStream<Uint8Array> {
    return new ReadableStream({
        start(controller) {
            controller.enqueue(bytes);
            controller.close();
        },
    });
}

describe('video subprocess runners', () => {
    afterEach(() => {
        Bun.spawn = originalSpawn;
        jest.useRealTimers();
    });

    it('decodes text output, preserves binary output, and forwards cwd only for text', async () => {
        const calls: unknown[][] = [];
        Bun.spawn = ((cmd: string[], options: unknown) => {
            calls.push([cmd, options]);
            return {
                stdout: stream(Uint8Array.from([0, 255, 2])),
                stderr: stream(new TextEncoder().encode('diagnostic')),
                exited: Promise.resolve(3),
                kill() {},
            };
        }) as typeof Bun.spawn;

        const options = { timeout: 5000, cwd: '/tmp' };
        expect(await createSpawnRunner()(['tool', 'arg'], options)).toEqual({
            stdout: '\u0000�\u0002', stderr: 'diagnostic', exitCode: 3,
        });
        expect(await createBinarySpawnRunner()(['tool', 'arg'], options)).toEqual({
            stdout: Buffer.from([0, 255, 2]), stderr: 'diagnostic', exitCode: 3,
        });
        expect(calls).toEqual([
            [['tool', 'arg'], { stdout: 'pipe', stderr: 'pipe', cwd: '/tmp', env: environment }],
            [['tool', 'arg'], { stdout: 'pipe', stderr: 'pipe', env: environment }],
        ]);
    });

    it('gives each child exactly the environment its runner was created with', async () => {
        const seen: unknown[] = [];
        Bun.spawn = ((_cmd: string[], options: { env?: unknown }) => {
            seen.push(options.env);
            return { stdout: stream(new Uint8Array()), stderr: stream(new Uint8Array()), exited: Promise.resolve(0), kill() {} };
        }) as typeof Bun.spawn;
        const own = { PATH: '/own/bin' };

        await textRunnerFor(own)(['tool']);
        await binaryRunnerFor(own)(['tool']);

        expect(seen).toHaveLength(2);
        expect(seen[0]).toBe(own);
        expect(seen[1]).toBe(own);
    });

    it('maps missing commands to exit 127 and rethrows unrelated spawn errors', async () => {
        const spawnSpy = spyOn(Bun, 'spawn').mockImplementation(() => {
            throw new Error('ENOENT');
        });
        expect(await createSpawnRunner()(['missing'])).toEqual({ stdout: '', stderr: 'Command not found: missing', exitCode: 127 });
        expect(await createBinarySpawnRunner()(['missing'])).toEqual({ stdout: Buffer.alloc(0), stderr: 'Command not found: missing', exitCode: 127 });
        expect(await createSpawnRunner()([])).toEqual({ stdout: '', stderr: 'Command not found: ', exitCode: 127 });
        expect(await createBinarySpawnRunner()([])).toEqual({ stdout: Buffer.alloc(0), stderr: 'Command not found: ', exitCode: 127 });
        spawnSpy.mockImplementation(() => {
            throw new Error('permission denied');
        });
        await expect(createSpawnRunner()(['blocked'])).rejects.toThrow('permission denied');
        await expect(createBinarySpawnRunner()(['blocked'])).rejects.toThrow('permission denied');
    });

    it('does not infer a missing command from an Error display name', async () => {
        const error = new Error('permission denied');
        error.name = 'ENOENTError';
        spyOn(Bun, 'spawn').mockImplementation(() => {
            throw error;
        });

        await expect(createSpawnRunner()(['blocked'])).rejects.toBe(error);
        await expect(createBinarySpawnRunner()(['blocked'])).rejects.toBe(error);
    });

    it.each([
        ['ENOENT', 'Failed to spawn "missing": ENOENT while resolving executable'],
        ['not found', 'Spawn failed because executable was not found in the configured PATH'],
    ])('maps a subprocess %s marker embedded in its diagnostic', async (_case, message) => {
        spyOn(Bun, 'spawn').mockImplementation(() => {
            throw new Error(message);
        });

        expect(await createSpawnRunner()(['missing'])).toEqual({
            stdout: '', stderr: 'Command not found: missing', exitCode: 127,
        });
        expect(await createBinarySpawnRunner()(['missing'])).toEqual({
            stdout: Buffer.alloc(0), stderr: 'Command not found: missing', exitCode: 127,
        });
    });

    it('kills a timed-out process and clears completed text and binary timers', async () => {
        jest.useFakeTimers();
        let killed = 0;
        let finish!: (exitCode: number) => void;
        Bun.spawn = (() => ({
            stdout: stream(new Uint8Array()),
            stderr: stream(new Uint8Array()),
            exited: new Promise<number>((resolve) => { finish = resolve; }),
            kill() {
                killed++;
                finish(143);
            },
        })) as unknown as typeof Bun.spawn;

        const timeoutTask = createSpawnRunner()(['tool'], { timeout: 5 });
        jest.advanceTimersByTime(5);
        const timeoutResult = await timeoutTask;
        expect(timeoutResult.exitCode).toBe(143);
        expect(killed).toBe(1);

        const text = createSpawnRunner()(['tool'], { timeout: 5 });
        finish(0);
        const textResult = await text;
        expect(textResult.exitCode).toBe(0);
        const binary = createBinarySpawnRunner()(['tool'], { timeout: 5 });
        finish(0);
        const binaryResult = await binary;
        expect(binaryResult.exitCode).toBe(0);
        jest.advanceTimersByTime(15);
        expect(killed).toBe(1);
    });

    it('uses the default binary timeout without killing a normally completing process', async () => {
        jest.useFakeTimers();
        let killed = 0;
        let finish!: (exitCode: number) => void;
        Bun.spawn = (() => ({
            stdout: stream(new Uint8Array()), stderr: stream(new Uint8Array()),
            exited: new Promise<number>((resolve) => { finish = resolve; }),
            kill() {
                killed++;
                finish(143);
            },
        })) as unknown as typeof Bun.spawn;
        const task = createBinarySpawnRunner()(['tool']);
        jest.advanceTimersByTime(5);
        expect(killed).toBe(0);
        finish(0);
        const result = await task;
        expect(result.exitCode).toBe(0);
    });

    it('kills a binary process on its configured timeout', async () => {
        jest.useFakeTimers();
        let killed = 0;
        let finish!: (exitCode: number) => void;
        Bun.spawn = (() => ({
            stdout: stream(new Uint8Array()), stderr: stream(new Uint8Array()),
            exited: new Promise<number>((resolve) => { finish = resolve; }),
            kill() {
                killed++;
                finish(143);
            },
        })) as unknown as typeof Bun.spawn;
        const task = createBinarySpawnRunner()(['tool'], { timeout: 5 });
        jest.advanceTimersByTime(4);
        expect(killed).toBe(0);
        jest.advanceTimersByTime(1);
        const result = await task;
        expect(result.exitCode).toBe(143);
        expect(killed).toBe(1);
    });

    it.each([
        ['text', createSpawnRunner],
        ['binary', createBinarySpawnRunner],
    ])('honours an explicit zero timeout on the %s runner instead of the default', async (_label, makeRunner) => {
        jest.useFakeTimers();
        let killed = 0;
        let finish!: (exitCode: number) => void;
        Bun.spawn = (() => ({
            stdout: stream(new Uint8Array()), stderr: stream(new Uint8Array()),
            exited: new Promise<number>((resolve) => { finish = resolve; }),
            kill() {
                killed++;
                finish(143);
            },
        })) as unknown as typeof Bun.spawn;

        const task = makeRunner()(['tool'], { timeout: 0 });
        jest.advanceTimersByTime(0);
        expect(killed).toBe(1);
        const result = await task;
        expect(result.exitCode).toBe(143);
    });

    it('kills the binary runner process at the 120 s default timeout boundary', async () => {
        jest.useFakeTimers();
        let killed = 0;
        let finish!: (exitCode: number) => void;
        Bun.spawn = (() => ({
            stdout: stream(new Uint8Array()), stderr: stream(new Uint8Array()),
            exited: new Promise<number>((resolve) => { finish = resolve; }),
            kill() {
                killed++;
                finish(143);
            },
        })) as unknown as typeof Bun.spawn;

        const task = createBinarySpawnRunner()(['tool']);
        jest.advanceTimersByTime(119_999);
        expect(killed).toBe(0);
        jest.advanceTimersByTime(1);
        expect(killed).toBe(1);
        const result = await task;
        expect(result.exitCode).toBe(143);
    });

    it.each([
        ['text', 'stdout', createSpawnRunner],
        ['text', 'stderr', createSpawnRunner],
        ['binary', 'stdout', createBinarySpawnRunner],
        ['binary', 'stderr', createBinarySpawnRunner],
    ])('rejects the %s runner when its %s stream fails, instead of reporting empty output', async (_label, failing, makeRunner) => {
        const broken = new ReadableStream<Uint8Array>({
            start(controller) {
                controller.error(new Error('stream broke'));
            },
        });
        Bun.spawn = (() => ({
            stdout: failing === 'stdout' ? broken : stream(new Uint8Array()),
            stderr: failing === 'stderr' ? broken : stream(new Uint8Array()),
            exited: Promise.resolve(0),
            kill() {},
        })) as unknown as typeof Bun.spawn;

        await expect(makeRunner()(['tool'])).rejects.toThrow('stream broke');
    });

    it('kills the process at the 120 s default timeout boundary', async () => {
        jest.useFakeTimers();
        let killed = 0;
        let finish!: (exitCode: number) => void;
        Bun.spawn = (() => ({
            stdout: stream(new Uint8Array()), stderr: stream(new Uint8Array()),
            exited: new Promise<number>((resolve) => { finish = resolve; }),
            kill() {
                killed++;
                finish(143);
            },
        })) as unknown as typeof Bun.spawn;

        const task = createSpawnRunner()(['tool']);
        jest.advanceTimersByTime(119_999);
        expect(killed).toBe(0);
        jest.advanceTimersByTime(1);
        expect(killed).toBe(1);
        const result = await task;
        expect(result.exitCode).toBe(143);
    });

    it('leaves the subprocess cwd unset so it inherits the process working directory', async () => {
        const calls: unknown[][] = [];
        Bun.spawn = ((cmd: string[], options: unknown) => {
            calls.push([cmd, options]);
            return {
                stdout: stream(new Uint8Array()),
                stderr: stream(new Uint8Array()),
                exited: Promise.resolve(0),
                kill() {},
            };
        }) as typeof Bun.spawn;

        await createSpawnRunner()(['tool']);

        expect(calls).toHaveLength(1);
        const options = calls[0]?.[1] as { cwd?: string };
        expect(options.cwd).toBeUndefined();
    });

    it('decodes binary-runner stderr as UTF-8', async () => {
        Bun.spawn = (() => ({
            stdout: stream(new Uint8Array()),
            stderr: stream(new TextEncoder().encode('café — résumé')),
            exited: Promise.resolve(0),
            kill() {},
        })) as unknown as typeof Bun.spawn;

        const result = await createBinarySpawnRunner()(['tool']);

        expect(result.stderr).toBe('café — résumé');
    });
});
