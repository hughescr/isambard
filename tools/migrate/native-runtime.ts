import { closeSync, createReadStream, lstatSync, mkdirSync, openSync } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { runWithClient } from './runtime';
import { openDatabase, openDatabaseReadOnly, selectSqliteLibrary } from '@/storage';

// Stryker disable all: machine bindings only; tests must use injected clients, clocks, files and databases, never the real platform adapter.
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
            exists: file => lstatSync(file, { throwIfNoEntry: false }) !== undefined,
            open:   async (file, flags, mode) => {
                const handle = await open(file, flags, mode);
                return { write: text => handle.writeFile(text), close: () => handle.close() };
            },
            // eslint-disable-next-line node/no-sync -- one startup call before any scan I/O.
            ensureDirectory: (directory) => { mkdirSync(directory, { recursive: true, mode: 0o700 }); },
            readLines:       file => createInterface({ input: createReadStream(file), crlfDelay: Number.POSITIVE_INFINITY }),
        },
        selectSqliteLibrary: () => { selectSqliteLibrary(); },
        openReadOnly:        openDatabaseReadOnly,
        createDatabase:      (file) => {
            // The exclusive create refuses a path that appeared since the argument check; openDatabase then opens the new empty file.
            // eslint-disable-next-line node/no-sync -- bun:sqlite opens synchronously; the directory and the file must exist first.
            mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
            // eslint-disable-next-line node/no-sync -- as above.
            closeSync(openSync(file, 'wx', 0o600));
            return openDatabase(file);
        },
        now:   Date.now,
        sleep: ms => Bun.sleep(ms),
        log:   (line) => { process.stdout.write(`${line}\n`); },
    });
}
