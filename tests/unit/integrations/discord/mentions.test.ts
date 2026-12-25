import { describe, expect, test } from 'bun:test';
import { mentionsUser } from '@/integrations/discord/mentions';

describe('mentionsUser', () => {
    test.each([
        ['the current form', 'hello <@123>', true],
        ['the older form', '<@!123> hello', true],
        ['another user', 'hello <@456>', false],
        ['a longer id with the same start', 'hello <@1234>', false],
        ['the bare id', 'hello 123', false],
        ['a role', 'hello <@&123>', false],
        ['no text', '', false],
    ])('%s', (_label, content, expected) => {
        expect(mentionsUser(content, '123')).toBe(expected);
    });
});
