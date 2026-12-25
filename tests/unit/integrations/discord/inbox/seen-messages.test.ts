import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { SeenMessages } from '@/integrations/discord/inbox/seen-messages';

describe('SeenMessages', () => {
    const connection = {};

    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(0);
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    test('holds an id, with the connection on which it arrived', () => {
        const seen = new SeenMessages(1000);
        expect(seen.has('a')).toBe(false);
        expect(seen.connectionOf('a')).toBeUndefined();
        const later = {};
        seen.add('a', connection);
        seen.add('b', later);
        expect(seen.has('a')).toBe(true);
        expect(seen.connectionOf('a')).toBe(connection);
        expect(seen.connectionOf('b')).toBe(later);
    });

    test('drops every id that is older than the limit when it adds one, and keeps the others', () => {
        const seen = new SeenMessages(1000);
        seen.add('a', connection);
        seen.add('b', connection);
        jest.setSystemTime(1);
        seen.add('c', connection);
        jest.setSystemTime(1000);
        seen.add('d', connection);

        jest.setSystemTime(1001);
        seen.add('e', connection);
        expect(['a', 'b', 'c', 'd', 'e'].filter(id => seen.has(id))).toEqual(['c', 'd', 'e']);
    });
});
