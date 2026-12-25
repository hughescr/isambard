import { describe, expect, test } from 'bun:test';
import { flushMicrotasks, waitFor } from '../../helpers/event-loop';

/** Counts its own promise steps, up to `steps`. */
async function countSteps(steps: number, seen: { count: number }): Promise<void> {
    while(seen.count < steps) {
        // eslint-disable-next-line no-await-in-loop -- one promise step at a time is what these tests measure
        await undefined;
        seen.count += 1;
    }
}

describe('flushMicrotasks', () => {
    test('runs a chain to its end, however long it is, before it returns', () => {
        const seen = { count: 0 };
        void countSteps(500, seen);
        expect(seen.count).toBe(0);

        flushMicrotasks();

        expect(seen.count).toBe(500);
    });

    test('also works in a test that is itself in the middle of a promise step', async () => {
        await undefined;
        const seen = { count: 0 };
        void countSteps(500, seen);

        flushMicrotasks();

        expect(seen.count).toBe(500);
    });

    test('runs what a process.nextTick callback starts', () => {
        const seen = { count: 0 };
        // ast-grep-ignore: no-test-process-next-tick -- the test shows that the helper also runs these callbacks
        process.nextTick(() => void countSteps(3, seen));

        flushMicrotasks();

        expect(seen.count).toBe(3);
    });
});

describe('waitFor', () => {
    test('stops at the step in which the condition becomes true', async () => {
        const seen = { count: 0 };
        void countSteps(500, seen);

        await waitFor(() => seen.count >= 7);

        expect(seen.count).toBeGreaterThanOrEqual(7);
        expect(seen.count).toBeLessThan(10);
    });

    test('runs no step when the condition holds already', async () => {
        const seen = { count: 0 };
        void countSteps(500, seen);
        let checks = 0;

        const waited = waitFor(() => {
            checks += 1;
            return true;
        });

        expect(checks).toBe(1);
        await waited;
        expect(checks).toBe(1);
    });

    test('names the condition when it never becomes true', async () => {
        const seen = { count: 0 };

        await expect(waitFor(() => seen.count === 1)).rejects.toThrow('This never became true: () => seen.count === 1');
    });
});
