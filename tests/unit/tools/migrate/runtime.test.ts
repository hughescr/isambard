import type { Database } from 'bun:sqlite';
import { describe, expect, it, mock } from 'bun:test';
import path from 'node:path';
import '../../../../tools/migrate-dynamodb-to-sqlite';
import { VERIFIED_READ_BACK_PENDING } from '../../../../tools/migrate/report';
import { InvocationError, launchIfSelected, runWithClient, type ScanClientFactory } from '../../../../tools/migrate/runtime';
import { memory } from './build-fixtures';
import { fakeFiles, inMemoryOutput, validArgs } from './fixture';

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
        const files = fakeFiles(['/work/export.jsonl']);
        const log = mock<(line: string) => void>();
        const sleep = mock<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
        const createDatabase = mock<(path: string) => Database>();
        const selectSqliteLibrary = mock<() => void>();
        const openReadOnly = mock<(path: string) => Database>();
        expect(await runWithClient(validArgs, { files, log, sleep, now: () => 0, createClient, createDatabase, selectSqliteLibrary, openReadOnly })).toBe(1);
        expect(createClient).not.toHaveBeenCalled();
        expect(selectSqliteLibrary).not.toHaveBeenCalled();
        expect(createDatabase).not.toHaveBeenCalled();
        expect(openReadOnly).not.toHaveBeenCalled();
    });

    it('disables SDK retries and destroys the client when a scan fails', async () => {
        const send = mock<ReturnType<ScanClientFactory>['send']>().mockRejectedValue(new TypeError('fake error'));
        const destroy = mock<() => void>();
        const createClient = mock<ScanClientFactory>(() => ({ send, destroy }));
        const files = fakeFiles();
        const log = mock<(line: string) => void>();
        const sleep = mock<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
        const createDatabase = mock<(path: string) => Database>();
        const openReadOnly = mock<(path: string) => Database>();
        expect(await runWithClient(validArgs, { files, log, sleep, now: () => 0, createClient, createDatabase, selectSqliteLibrary: () => {}, openReadOnly })).toBe(1);
        expect(createDatabase).not.toHaveBeenCalled();
        expect(openReadOnly).not.toHaveBeenCalled();
        expect(createClient.mock.calls).toEqual([[{ region: 'region', maxAttempts: 1 }]]);
        expect(send).toHaveBeenCalledTimes(1);
        expect(destroy).toHaveBeenCalledTimes(1);
    });

    it('scans, builds and verifies the output database it was given and exits 3 (backend read-back pending) for a clean table', async () => {
        const send = mock<ReturnType<ScanClientFactory>['send']>().mockResolvedValue({ $metadata: {}, Items: [memory('/state/a')], ConsumedCapacity: { CapacityUnits: 1 } });
        const destroy = mock<() => void>();
        const createClient = mock<ScanClientFactory>(() => ({ send, destroy }));
        const log = mock<(line: string) => void>();
        const { createDatabase, openReadOnly } = inMemoryOutput();
        expect(await runWithClient(validArgs, { files: fakeFiles(), log, sleep: async () => {}, now: () => 0, createClient, createDatabase, selectSqliteLibrary: () => {}, openReadOnly })).toBe(3);
        expect(createDatabase.mock.calls).toEqual([['/work/new.sqlite']]);
        expect(openReadOnly.mock.calls).toEqual([['/work/new.sqlite']]);
        expect(log.mock.calls.flat().join('\n')).toContain('SQLite build: /work/new.sqlite\n  memories: 1 rows');
        expect(log.mock.calls.flat().at(-1)?.endsWith(VERIFIED_READ_BACK_PENDING)).toBe(true);
        expect(destroy).toHaveBeenCalledTimes(1);
    });
});
