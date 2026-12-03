import { describe, expect, it, jest } from 'bun:test';
import { DryRunError, InvocationError, launchIfSelected, launchSandboxed } from '../../../../tools/dry-run/runtime';

const entry = '/tool/dry-run.ts';

describe('dry run entry selection', () => {
    it('does not launch on import even with a matching argv', async () => {
        const launch = jest.fn(async (_args: readonly string[]) => undefined);
        await launchIfSelected(false, entry, ['bun', entry, 'file'], launch);
        expect(launch).not.toHaveBeenCalled();
    });

    it.each([{ argv: ['bun'] }, { argv: ['bun', '/tool/other.ts'] }])('rejects an invalid main argv $argv', async ({ argv }) => {
        const launch = jest.fn(async (_args: readonly string[]) => undefined);
        await expect(launchIfSelected(true, entry, argv, launch)).rejects.toThrow('Bun did not invoke the dry run entry directly');
        expect(launch).not.toHaveBeenCalled();
    });

    it('names its error classes', () => {
        expect(new DryRunError('reason').name).toBe('DryRunError');
        expect(new InvocationError('reason').name).toBe('InvocationError');
    });

    it('waits for the launcher and propagates its rejection', async () => {
        const launch = jest.fn(async (_args: readonly string[]) => {
            await Promise.resolve();
            throw new RangeError('launch failed');
        });
        await expect(launchIfSelected(true, entry, ['bun', entry, 'file'], launch)).rejects.toBeInstanceOf(RangeError);
    });

    it('passes only script arguments to the injected launcher', async () => {
        const launch = jest.fn(async (_args: readonly string[]) => undefined);
        await launchIfSelected(true, entry, ['bun', '/tool/sub/../dry-run.ts', 'file', '--model-timeout-minutes', '2'], launch);
        expect(launch.mock.calls).toEqual([[['file', '--model-timeout-minutes', '2']]]);
    });
});

const command = ['/usr/bin/sandbox-exec', '-p', '(version 1) (allow default) (deny network*)', '/bun', '--no-env-file', '--eval', 'entry', '--'];

function offlineFixture(code: number) {
    const launch = jest.fn(async (_command: readonly string[], _environment: Record<string, string>) => code);
    const deps = {
        bun:         '/bun',
        entry:       'entry',
        launch,
        log:         jest.fn(),
        readSetting: jest.fn((key: string) => new Map([
            ['HOME', '/home/operator'], ['VECTOR_INDEX_ENABLED', 'false'], ['BOT_TOKEN', 'private'], ['AWS_SECRET_ACCESS_KEY', 'private'],
        ]).get(key)),
    };
    return { deps, launch };
}

describe('offline launcher', () => {
    it.each([0, 2, 3, 10])('contains both modes and forwards managed exit %d', async (code) => {
        const { deps, launch } = offlineFixture(code);
        expect(await launchSandboxed(['file'], deps)).toBe(code === 10 ? 1 : code);
        expect(await launchSandboxed(['file', '--inventory-only'], deps)).toBe(code === 10 ? 1 : code);
        const settings = { HOME: '/home/operator', VECTOR_INDEX_ENABLED: 'false', NODE_LLAMA_CPP_SKIP_DOWNLOAD: 'true' };
        expect(launch.mock.calls).toEqual([[[...command, 'file'], settings], [[...command, 'file', '--inventory-only'], settings]]);
        expect(deps.log).not.toHaveBeenCalled();
    });

    it('forwards exactly the seven named settings and nothing else', async () => {
        const { deps, launch } = offlineFixture(0);
        const keys = ['HOME', 'PATH', 'TMPDIR', 'ISAMBARD_DB_PATH', 'VECTOR_INDEX_ENABLED', 'VECTOR_INDEX_MODEL_SLUG', 'VECTOR_INDEX_MODEL_QUANT'];
        deps.readSetting.mockImplementation((key: string) => `${key}-value`);
        expect(await launchSandboxed(['file'], deps)).toBe(0);
        expect(deps.readSetting.mock.calls).toEqual(keys.map(key => [key]));
        expect(launch.mock.calls).toEqual([[
            [...command, 'file'],
            { ...Object.fromEntries(keys.map(key => [key, `${key}-value`])), NODE_LLAMA_CPP_SKIP_DOWNLOAD: 'true' },
        ]]);
    });

    it('refuses an unmanaged sandbox failure without trying an unconfined run', async () => {
        const { deps, launch } = offlineFixture(1);
        expect(await launchSandboxed(['file', '--inventory-only'], deps)).toBe(1);
        expect(launch).toHaveBeenCalledTimes(1);
        expect(deps.log.mock.calls).toEqual([['INVENTORY FAILED: offline child exited 1; could not complete sandboxed rehearsal']]);
    });

    it('reports an exception without printing its contents or attempting fallback', async () => {
        const { deps, launch } = offlineFixture(0);
        launch.mockRejectedValue(new RangeError('private'));
        expect(await launchSandboxed(['file'], deps)).toBe(1);
        expect(launch).toHaveBeenCalledTimes(1);
        expect(deps.log.mock.calls).toEqual([['DRY RUN FAILED: could not launch offline rehearsal']]);
    });
});
