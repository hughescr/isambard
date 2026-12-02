import path from 'node:path';
import { run, type MigrationDeps } from './cli';

type SendPage = ReturnType<MigrationDeps['sendPageForRegion']>;

interface ScanClient {
    send:    SendPage
    destroy: () => void
}

export type ScanClientFactory = (config: { region: string, maxAttempts: 1 }) => ScanClient;

export class InvocationError extends Error {
    override readonly name = 'InvocationError';
}

export async function runWithClient(
    args: readonly string[],
    { createClient, ...deps }: Omit<MigrationDeps, 'sendPageForRegion'> & { createClient: ScanClientFactory }
): Promise<number> {
    let client: ScanClient | undefined;
    try {
        return await run(args, {
            ...deps,
            sendPageForRegion: (region) => {
                // Only scan.ts retries, so every throttled attempt is accounted for and paced.
                client = createClient({ region, maxAttempts: 1 });
                return client.send;
            },
        });
    } finally {
        client?.destroy();
    }
}

/** Independent checks ensure a single mutated guard cannot activate a runtime on import. */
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
        throw new InvocationError('Bun did not invoke the migration entry directly');
    }
    await launch(argv.slice(2));
}
