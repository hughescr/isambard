import { mock } from 'bun:test';

export const validArgs = ['--table', 'source', '--region', 'region', '--out', './new.sqlite', '--export', './export.jsonl', '--read-units-per-second', '2.5'];

export function fakeFiles(existing: string[] = []) {
    const contents = new Map(existing.map(path => [path, 'existing']));
    const closed: string[] = [];
    const exists = mock((path: string) => contents.has(path));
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
    return { exists, open, contents, closed };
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
    return { exists: (_path: string) => false, open, contents, events };
}
