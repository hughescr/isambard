import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { SeenMessages } from '@/integrations/discord/inbox/seen-messages';

describe('SeenMessages', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(0);
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    test('holds an id until it is deleted', () => {
        const seen = new SeenMessages(1000);
        expect(seen.has('a')).toBe(false);
        seen.add('a');
        expect(seen.has('a')).toBe(true);
        seen.delete('a');
        expect(seen.has('a')).toBe(false);
    });

    test('drops every id that is older than the limit when it adds one, and keeps the others', () => {
        const seen = new SeenMessages(1000);
        seen.add('a');
        seen.add('b');
        jest.setSystemTime(1);
        seen.add('c');
        jest.setSystemTime(1000);
        seen.add('d');
        expect(seen.size).toBe(4);

        jest.setSystemTime(1001);
        seen.add('e');
        expect(['a', 'b', 'c', 'd', 'e'].filter(id => seen.has(id))).toEqual(['c', 'd', 'e']);
        expect(seen.size).toBe(3);
    });
});
