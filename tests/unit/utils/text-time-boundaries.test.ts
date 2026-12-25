import { afterEach, describe, expect, jest, test } from 'bun:test';
import { truncateToWordBoundary } from '@/utils/text';

afterEach(() => jest.useRealTimers());

describe('text and time public boundaries', () => {
    test('prefers a space at the final allowed character over an earlier space', () => {
        expect(truncateToWordBoundary('a bc def', 5)).toBe('a bc…');
    });

    test('truncates at a space immediately after the first character', () => {
        expect(truncateToWordBoundary('a bcdef', 5)).toBe('a…');
    });
});
