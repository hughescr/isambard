import { lstatSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { runWithClient } from './runtime';

// Stryker disable all: machine bindings only; tests must use injected clients, clocks and files, never the real platform adapter.
export async function launchNative(args: readonly string[]): Promise<void> {
    const { DynamoDBClient, ScanCommand } = await import('@aws-sdk/client-dynamodb');
    process.exitCode = await runWithClient(args, {
        createClient: (config) => {
            const client = new DynamoDBClient(config);
            return {
                send:    input => client.send(new ScanCommand(input)),
                destroy: () => { client.destroy(); },
            };
        },
        files: {
            // lstat also detects dangling symlinks; open's exclusive flag protects against races.
            // eslint-disable-next-line node/no-sync -- at most three startup checks before any scan I/O.
            exists: path => lstatSync(path, { throwIfNoEntry: false }) !== undefined,
            open:   async (path, flags, mode) => {
                const handle = await open(path, flags, mode);
                return { write: text => handle.writeFile(text), close: () => handle.close() };
            },
        },
        now:   Date.now,
        sleep: ms => Bun.sleep(ms),
        log:   (line) => { process.stdout.write(`${line}\n`); },
    });
}
