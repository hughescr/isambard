import { describe, expect, it, mock } from 'bun:test';
import path from 'node:path';
import '../../../../tools/migrate-dynamodb-to-sqlite';
import { InvocationError, launchIfSelected, runWithClient, type ScanClientFactory } from '../../../../tools/migrate/runtime';
import { fakeFiles, validArgs } from './fixture';

const entry = path.resolve('tools/migrate-dynamodb-to-sqlite.ts');

describe('migration runtime boundary', () => {
    it('does not launch unless Bun and argv independently identify the entry', async () => {
        const launch = mock<(args: readonly string[]) => Promise<void>>().mockResolvedValue(undefined);
        await launchIfSelected(false, entry, ['bun', entry], launch);
        await expect(launchIfSelected(true, entry, ['bun'], launch)).rejects.toBeInstanceOf(InvocationError);
        await expect(launchIfSelected(true, entry, ['bun', 'another.ts'], launch)).rejects.toThrow('Bun did not invoke the migration entry directly');
        expect(launch).not.toHaveBeenCalled();
        await launchIfSelected(true, entry, ['bun', './tools/migrate-dynamodb-to-sqlite.ts', ...validArgs], launch);
        expect(launch.mock.calls).toEqual([[validArgs]]);
    });

    it('waits for the launched entry to finish and names its invocation error', async () => {
        let finished = false;
        await launchIfSelected(true, entry, ['bun', entry], async () => {
            await Promise.resolve();
            await Promise.resolve();
            finished = true;
        });
        expect(finished).toBe(true);
        expect(new InvocationError('x').name).toBe('InvocationError');
    });

    it('does not construct a client until the validated diagnostic is ready to scan', async () => {
        const createClient = mock<ScanClientFactory>();
        const files = fakeFiles(['./export.jsonl']);
        const log = mock<(line: string) => void>();
        const sleep = mock<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
        expect(await runWithClient(validArgs, { files, log, sleep, now: () => 0, createClient })).toBe(1);
        expect(createClient).not.toHaveBeenCalled();
    });

    it('disables SDK retries and destroys the client when a scan fails', async () => {
        const send = mock<ReturnType<ScanClientFactory>['send']>().mockRejectedValue(new TypeError('fake error'));
        const destroy = mock<() => void>();
        const createClient = mock<ScanClientFactory>(() => ({ send, destroy }));
        const files = fakeFiles();
        const log = mock<(line: string) => void>();
        const sleep = mock<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
        expect(await runWithClient(validArgs, { files, log, sleep, now: () => 0, createClient })).toBe(1);
        expect(createClient.mock.calls).toEqual([[{ region: 'region', maxAttempts: 1 }]]);
        expect(send).toHaveBeenCalledTimes(1);
        expect(destroy).toHaveBeenCalledTimes(1);
    });
});
