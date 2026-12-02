import { Database } from 'bun:sqlite';
import { mock } from 'bun:test';
import { createTestDatabase } from '../../../helpers/sqlite-test-db';

/** Absolute, so the argument check's path resolution leaves them as written. No test touches these paths. */
export const OUT = '/work/new.sqlite';
export const EXPORT = '/work/export.jsonl';
export const REJECTS = '/work/export.jsonl.rejects.jsonl';

export const validArgs = ['--table', 'source', '--region', 'region', '--out', OUT, '--export', EXPORT, '--read-units-per-second', '2.5'];

export function fakeFiles(existing: string[] = []) {
    const contents = new Map(existing.map(path => [path, 'existing']));
    const closed: string[] = [];
    const directories: string[] = [];
    const exists = mock((path: string) => contents.has(path));
    const ensureDirectory = mock((directory: string) => {
        directories.push(directory);
    });
    const open = mock(async (path: string, _flags: 'wx', _mode: number) => {
        if(contents.has(path)) {
            throw new DOMException('already exists', 'InvalidStateError');
        }
        contents.set(path, '');
        return {
            write: async (data: string) => { contents.set(path, `${contents.get(path)}${data}`); },
            close: async () => { closed.push(path); },
        };
    });
    /** The lines of a written file, as a streaming line reader yields them: no trailing empty line. */
    const readLines = mock(async function* (path: string): AsyncGenerator<string> {
        yield* (contents.get(path) ?? '').split('\n').slice(0, -1);
    });
    return { exists, open, ensureDirectory, readLines, contents, closed, directories };
}

/**
 * The output database of one command, in memory: `createDatabase` hands out a fresh test database
 * whose close keeps an image of it, and `openReadOnly` opens a read-only copy of that image, as
 * re-opening the closed file would; the command closes that copy. `alter`, when given, changes the
 * file between the build and the verification.
 */
export function inMemoryOutput(alter?: (db: Database) => void) {
    let image: Uint8Array | undefined;
    const createDatabase = mock((_path: string) => {
        const db = createTestDatabase();
        const close = db.close.bind(db);
        db.close = (throwOnError?: boolean) => {
            image = db.serialize();
            close(throwOnError);
        };
        return db;
    });
    const openReadOnly = mock((_path: string) => {
        if(image === undefined) {
            throw new TypeError('unable to open database file');
        }
        if(alter !== undefined) {
            using writable = Database.deserialize(image, { strict: true });
            alter(writable);
            image = writable.serialize();
        }
        return Database.deserialize(image, { readonly: true, strict: true });
    });
    return { createDatabase, openReadOnly };
}

async function ticks(count: number): Promise<void> {
    for(let tick = 0; tick < count; tick++) {
        // eslint-disable-next-line eslint/no-await-in-loop -- each tick must settle before the next.
        await Promise.resolve();
    }
}

/**
 * Files whose writes and closes finish a few microtasks late, so an operation that is not awaited
 * shows up as an event out of order or a write after the close. A write or close of `path` takes
 * `delays[path].write` or `.close` microtask ticks (default 3 and 1).
 */
export function slowFiles(delays: Record<string, { write?: number, close?: number }> = {}) {
    const contents = new Map<string, string>();
    const closed = new Set<string>();
    const events: string[] = [];
    const open = async (path: string, _flags: 'wx', _mode: number) => {
        contents.set(path, '');
        return {
            write: async (data: string) => {
                await ticks(delays[path]?.write ?? 3);
                if(closed.has(path)) {
                    throw new TypeError(`write after close: ${path}`);
                }
                contents.set(path, `${contents.get(path)}${data}`);
                events.push(`write ${path}`);
            },
            close: async () => {
                await ticks(delays[path]?.close ?? 1);
                closed.add(path);
                events.push(`close ${path}`);
            },
        };
    };
    async function* readLines(path: string): AsyncGenerator<string> {
        yield* (contents.get(path) ?? '').split('\n').slice(0, -1);
    }
    return { exists: (_path: string) => false, open, ensureDirectory: (_directory: string) => undefined, readLines, contents, events };
}
