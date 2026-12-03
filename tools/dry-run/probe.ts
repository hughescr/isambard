import { DryRunError } from './runtime';

interface ContextReader {
    loadCoreIdentity:      () => Promise<string>
    loadHotState:          (now: Date) => Promise<string>
    loadRecentEventsSince: (window: number, limit: number, now: Date) => Promise<readonly unknown[]>
}

export async function reportContext(
    context: ContextReader, window: number, limit: number, now: Date, monotonic: () => number, log: (line: string) => void
): Promise<void> {
    async function probe(name: string, unit: string, load: () => Promise<ArrayLike<unknown>>): Promise<void> {
        const started = monotonic();
        const { length } = await load();
        const empty = length === 0 ? ' (empty for this input)' : '';
        log(`Context ${name}: ${length} ${unit}, ${Math.round(monotonic() - started)} ms${empty}`);
    }
    await probe('core identity', 'chars', () => context.loadCoreIdentity());
    await probe('hot state', 'chars', () => context.loadHotState(now));
    await probe('recent events', 'events', () => context.loadRecentEventsSince(window, limit, now));
}

export interface ReadCount {
    readonly read:       number
    readonly unreadable: number
}

export interface StoreProbe {
    readonly store: string
    readonly read:  () => Promise<ReadCount>
}

/** The memory layer search excludes users and other namespaces; directory listings do not. */
export async function readMemoryDirectories(
    directories: readonly { dir: string, n: number }[],
    list: (dir: string) => Promise<{ items: readonly unknown[] }>
): Promise<ReadCount> {
    const listings = await Promise.all(directories.map(({ dir }) => list(dir)));
    const read = listings.reduce((total, { items }) => total + items.length, 0);
    return { read, unreadable: directories.reduce((total, { n }) => total + n, 0) - read };
}

/** Report failures without echoing raw rows: some records contain messages or credentials. */
export async function inspectStores(probes: readonly StoreProbe[], log: (line: string) => void): Promise<void> {
    const results = await Promise.allSettled(probes.map(async probe => probe.read()));
    const failures: string[] = [];
    for(const [index, { store }] of probes.entries()) {
        // Promise.allSettled maintains the input array's length and order.
        const result = results[index];
        if(result.status === 'rejected') {
            const error: unknown = result.reason;
            const label = error instanceof Error ? error.name : 'unknown error';
            log(`Store ${store}: read failed (${label})`);
            failures.push(`${store} (${label})`);
        } else {
            const { read, unreadable } = result.value;
            log(`Store ${store}: ${read} rows read, ${unreadable} unreadable`);
            if(unreadable > 0) {
                failures.push(`${store} (${unreadable} unreadable)`);
            }
        }
    }
    if(failures.length > 0) {
        throw new DryRunError(`store reads failed: ${failures.join(', ')}`);
    }
}
