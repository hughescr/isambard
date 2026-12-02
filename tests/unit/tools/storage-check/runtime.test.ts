import { describe, expect, it, mock } from 'bun:test';
import path from 'node:path';
import '../../../../tools/storage-check';
import { InvocationError, launchIfSelected } from '../../../../tools/storage-check/runtime';

const entry = path.resolve('tools/storage-check.ts');

describe('storage check runtime boundary', () => {
    it('does not launch unless Bun and argv independently identify the entry', async () => {
        const launch = mock<(args: readonly string[]) => Promise<void>>().mockResolvedValue(undefined);
        await launchIfSelected(false, entry, ['bun', entry], launch);
        await expect(launchIfSelected(true, entry, ['bun'], launch)).rejects.toBeInstanceOf(InvocationError);
        await expect(launchIfSelected(true, entry, ['bun', 'another.ts'], launch)).rejects.toThrow('Bun did not invoke the storage check entry directly');
        expect(launch).not.toHaveBeenCalled();
        await launchIfSelected(true, entry, ['bun', './tools/storage-check.ts', 'isambard.sqlite'], launch);
        expect(launch.mock.calls).toEqual([[['isambard.sqlite']]]);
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
});
