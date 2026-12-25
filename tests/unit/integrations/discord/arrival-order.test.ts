import { describe, expect, test } from 'bun:test';
import { flushMicrotasks } from '../../../helpers/event-loop';
import { createArrivalOrder } from '@/integrations/discord/arrival-order';

describe('createArrivalOrder', () => {
    /** Gives tasks to one arrival order: `start` queues one, `started` lists those that run. */
    function setup() {
        const inOrder = createArrivalOrder();
        const started: string[] = [];
        const start = (channelId: string, name: string) => {
            const work = Promise.withResolvers<string>();
            const result = inOrder(channelId, () => {
                started.push(name);
                return work.promise;
            });
            return { ...work, result };
        };
        return { started, start };
    }

    test('starts a task when the one before it in its channel has ended', async () => {
        const { started, start } = setup();
        const first = start('a', 'first');
        const second = start('a', 'second');
        const third = start('a', 'third');

        flushMicrotasks();
        expect(started).toEqual(['first']);
        first.resolve('one');
        flushMicrotasks();
        expect(started).toEqual(['first', 'second']);
        second.resolve('two');
        third.resolve('three');

        expect(await Promise.all([first.result, second.result, third.result])).toEqual(['one', 'two', 'three']);
        expect(started).toEqual(['first', 'second', 'third']);
    });

    test('does not let one channel wait for another', async () => {
        const { started, start } = setup();
        const first = start('a', 'first');
        const other = start('b', 'other');

        flushMicrotasks();

        expect(started).toEqual(['first', 'other']);
        first.resolve('');
        other.resolve('');
        flushMicrotasks();
    });

    test('gives a failure to the caller of the task and goes on with the next one', async () => {
        const { started, start } = setup();
        const failure = new Error('no receipt');
        const first = start('a', 'first');
        const second = start('a', 'second');

        first.reject(failure);
        second.resolve('two');

        await expect(first.result).rejects.toBe(failure);
        expect(await second.result).toBe('two');
        expect(started).toEqual(['first', 'second']);
    });
});
