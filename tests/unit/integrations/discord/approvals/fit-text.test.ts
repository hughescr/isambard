import { describe, expect, test } from 'bun:test';
import { fitText } from '@/integrations/discord/approvals/fit-text';

describe('fitText', () => {
    test('returns a value of exactly the limit whole, and cuts one a unit longer to the limit with "…"', () => {
        expect(fitText('abcde', 5)).toBe('abcde');
        expect(fitText('abcdef', 5)).toBe('abcd…');
    });

    test('counts UTF-16 units, so an astral character is two', () => {
        expect(fitText('😀😀', 4)).toBe('😀😀');
        expect(fitText('😀😀😀', 5)).toBe('😀😀…');
    });

    test('drops a surrogate pair the cut would split', () => {
        expect(fitText('😀😀😀', 4)).toBe('😀…');
        expect(fitText('ab😀cd', 4)).toBe('ab…');
    });

    test('leaves a lone surrogate that was already in the value', () => {
        expect(fitText('\uD83Dabcdef', 5)).toBe('\uD83Dabc…');
    });

    test.each([
        ['an escape cut before its character', String.raw`ab\*cd`, 4, 'ab…'],
        ['a whole escape', String.raw`ab\*cd`, 5, String.raw`ab\*…`],
        ['an escaped backslash', String.raw`a\\bcd`, 4, String.raw`a\\…`],
        ['an escape cut after an escaped backslash', String.raw`a\\\*b`, 5, String.raw`a\\…`],
        ['two escaped backslashes', String.raw`\\\\abc`, 5, String.raw`\\\\…`],
        ['a backslash before the end of the cut', String.raw`a\*bcd`, 5, String.raw`a\*b…`],
    ])('leaves no dangling escape: %s', (_label, value, max, expected) => {
        expect(fitText(value, max)).toBe(expected);
    });
});
