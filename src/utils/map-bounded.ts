import { failInvariant } from './assert-never';

/** Run independent work with a fixed number of in-flight operations, retaining input order. */
export async function mapBounded<T, R>(
    items: readonly T[],
    concurrency: number,
    map: (item: T, index: number) => Promise<R>
): Promise<R[]> {
    const results: R[] = [];
    let nextIndex = 0;
    const abort = new AbortController();

    const worker = async (): Promise<void> => {
        if(abort.signal.aborted) {
            return;
        }
        const index = nextIndex++;
        if(index >= items.length) {
            return;
        }
        try {
            const item = items[index];
            if(item === undefined) {
                failInvariant('mapBounded', `missing item at index ${index}`);
            }
            results[index] = await map(item, index);
        } catch (error) {
            abort.abort();
            throw error;
        }
        await worker();
    };

    // Stryker disable next-line llm: the forms differ only for empty input, where the extra worker returns before mapping or writing results.
    const workers = Array.from(
        { length: Math.min(Math.max(1, concurrency), items.length) },
        () => worker()
    );
    await Promise.all(workers);
    return results;
}
