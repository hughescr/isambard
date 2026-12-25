/**
 * One real turn of the event loop, for code that waits for one itself, such as the shutdown of a
 * conductor. It waits for no time: it runs even while fake timers are on, because Bun leaves
 * `setImmediate` real then.
 *
 * @module tests/helpers/event-loop
 */

/** Resolves in the next turn of the event loop, after every promise step that needs no I/O. */
export async function eventLoopTurn(): Promise<void> {
    await new Promise<void>((resolve) => {
        // ast-grep-ignore: no-test-set-immediate -- the code under test waits for a turn of the event loop, which promise steps alone never reach
        setImmediate(resolve);
    });
}
