import { describe, expect, test } from 'bun:test';
import { mockLogger } from '../../setup';

describe('the logger that all tests share', () => {
    // The tests run in random order: whichever runs second would see the calls of the first.
    test.each(['one test', 'another test'])('is empty when %s starts', () => {
        const methods = Object.values(mockLogger);
        expect(methods.map(method => method.mock.calls)).toEqual([[], [], [], [], []]);

        for(const method of methods) {
            method('left behind');
        }

        expect(methods.map(method => method.mock.calls)).toEqual(Array.from({ length: 5 }, () => [['left behind']]));
    });
});
