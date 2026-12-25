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

    test('holds an id, with the connection on which it arrived, until it is deleted', () => {
        const seen = new SeenMessages(1000);
        expect(seen.has('a')).toBe(false);
        expect(seen.connectionOf('a')).toBeUndefined();
        seen.add('a', 0);
        seen.add('b', 3);
        expect(seen.has('a')).toBe(true);
        expect(seen.connectionOf('a')).toBe(0);
        expect(seen.connectionOf('b')).toBe(3);
        seen.delete('a');
        expect(seen.has('a')).toBe(false);
        expect(seen.connectionOf('a')).toBeUndefined();
    });

    test('drops every id that is older than the limit when it adds one, and keeps the others', () => {
        const seen = new SeenMessages(1000);
        seen.add('a', 0);
        seen.add('b', 0);
        jest.setSystemTime(1);
        seen.add('c', 0);
        jest.setSystemTime(1000);
        seen.add('d', 0);
        expect(seen.size).toBe(4);

        jest.setSystemTime(1001);
        seen.add('e', 0);
        expect(['a', 'b', 'c', 'd', 'e'].filter(id => seen.has(id))).toEqual(['c', 'd', 'e']);
        expect(seen.size).toBe(3);
    });
});
