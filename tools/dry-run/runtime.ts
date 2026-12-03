import path from 'node:path';

export class DryRunError extends Error {
    override readonly name = 'DryRunError';
}

export class InvocationError extends Error {
    override readonly name = 'InvocationError';
}

/** Independent checks ensure a single mutated guard cannot activate the runtime on import. */
export async function launchIfSelected(
    isMain: boolean,
    entryPath: string,
    argv: readonly string[],
    launch: (args: readonly string[]) => Promise<void>
): Promise<void> {
    if(!isMain) {
        return;
    }
    const script = argv.at(1);
    if(script === undefined || path.resolve(script) !== entryPath) {
        throw new InvocationError('Bun did not invoke the dry run entry directly');
    }
    await launch(argv.slice(2));
}

export function isInventory(args: readonly string[]): boolean {
    return args.length === 2 && args[1] === '--inventory-only';
}

export function failureLabel(args: readonly string[]): string {
    return isInventory(args) ? 'INVENTORY FAILED' : 'DRY RUN FAILED';
}

// Distinguish a reported failure from sandbox-exec or Bun exiting 1 before reaching the tool.
export const OFFLINE_FAILURE = 10;

interface OfflineDeps {
    readonly bun:         string
    readonly entry:       string
    readonly readSetting: (key: string) => string | undefined
    readonly launch:      (command: readonly string[], env: Record<string, string>) => Promise<number>
    readonly log:         (line: string) => void
}

export async function launchSandboxed(args: readonly string[], deps: OfflineDeps): Promise<number> {
    const command = [
        '/usr/bin/sandbox-exec', '-p', '(version 1) (allow default) (deny network*)',
        deps.bun, '--no-env-file', '--eval', deps.entry, '--', ...args,
    ];
    try {
        const entries = [
            'HOME', 'PATH', 'TMPDIR', 'ISAMBARD_DB_PATH', 'VECTOR_INDEX_ENABLED', 'VECTOR_INDEX_MODEL_SLUG', 'VECTOR_INDEX_MODEL_QUANT',
        ].flatMap((key): [string, string][] => {
            const value = deps.readSetting(key);
            return value === undefined ? [] : [[key, value]];
        });
        const code = await deps.launch(command, { ...Object.fromEntries(entries), NODE_LLAMA_CPP_SKIP_DOWNLOAD: 'true' });
        switch(code) {
            case 0:
            case 2:
            case 3: {
                return code;
            }
            case OFFLINE_FAILURE: {
                return 1;
            }
            default: {
                deps.log(`${failureLabel(args)}: offline child exited ${code}; could not complete sandboxed rehearsal`);
            }
        }
    } catch{
        deps.log(`${failureLabel(args)}: could not launch offline rehearsal`);
    }
    return 1;
}
