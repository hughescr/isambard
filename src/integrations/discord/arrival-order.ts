/** Runs a task of a channel after the earlier ones of that channel: see {@link createArrivalOrder}. */
export type ArrivalOrder = <T>(channelId: string, task: () => Promise<T>) => Promise<T>;

/**
 * Creates a function that runs the tasks of one channel one after another, in the order of the
 * calls. Channels do not wait for each other. A task that fails does not stop the later ones. One
 * that never ends does: a task that went on beside the next one could still change the order, so
 * each task has to limit its own slow steps.
 *
 * @returns A function that resolves or rejects as its `task` does
 */
export function createArrivalOrder(): ArrivalOrder {
    /** Per channel, a promise that resolves when the next task can start. */
    const turns = new Map<string, Promise<unknown>>();

    return function runInOrder<T>(channelId: string, task: () => Promise<T>): Promise<T> {
        const result = (turns.get(channelId) ?? Promise.resolve()).then(task);
        // allSettled, because the caller of the task gets its failure.
        turns.set(channelId, Promise.allSettled([result]));
        return result;
    };
}
