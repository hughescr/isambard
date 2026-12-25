/**
 * How a test waits for the code that it started. Nothing here counts steps or waits for time.
 *
 * @module tests/helpers/event-loop
 */

import { drainMicrotasks } from 'bun:jsc';

/** Steps after which `waitFor` gives up, so that a condition that never holds fails its test. No result depends on it. */
const GIVE_UP_AFTER_STEPS = 1000;

/**
 * Runs every pending promise step and `process.nextTick` callback, and all that they start, before it
 * returns. What is still pending afterwards waits for a timer, for I/O or for the test itself.
 */
export function flushMicrotasks(): void {
    drainMicrotasks();
}

/**
 * Runs promise steps one at a time and stops as soon as `condition` holds, for a test that acts in the
 * middle of a chain. Rejects if the condition never holds. Use `flushMicrotasks` to run them all.
 */
export async function waitFor(condition: () => boolean): Promise<void> {
    for(let step = 0; !condition(); step += 1) {
        if(step === GIVE_UP_AFTER_STEPS) {
            throw new Error(`This never became true: ${String(condition)}`);
        }
        // eslint-disable-next-line no-await-in-loop -- the condition is checked after each step
        await undefined;
    }
}

/**
 * One real turn of the event loop, for code that waits for one itself, such as the shutdown of a
 * conductor. It waits for no time: it runs even while fake timers are on, because Bun leaves
 * `setImmediate` real then.
 */
export async function eventLoopTurn(): Promise<void> {
    await new Promise<void>((resolve) => {
        // ast-grep-ignore: no-test-set-immediate -- the code under test waits for a turn of the event loop, which promise steps alone never reach
        setImmediate(resolve);
    });
}
