import { describe, expect, test } from 'bun:test';
import { escapeForCard, fitSender, fitText } from '@/integrations/discord/approvals/fit-text';

describe('escapeForCard', () => {
    test.each([
        ['plain text', 'Hello, Bob', 'Hello, Bob'],
        ['emphasis', '*a* _b_', String.raw`\*a\* \_b\_`],
        ['a masked link', '[a](https://x.example)', String.raw`\[a](https://x.example)`],
        ['a masked link behind another bracket', '[[a](https://x.example)', String.raw`\[\[a](https://x.example)`],
        ['a masked link whose label holds a line break', '[a\nb](https://x.example)', '\\[a\nb](https://x.example)'],
        ['a backslash that would undo the escape', String.raw`\[a](https://x.example)`, String.raw`\\\[a](https://x.example)`],
    ])('makes Discord show %s literally', (_label, value, expected) => {
        expect(escapeForCard(value)).toBe(expected);
    });

    test('an escaped value cut at any length never ends in half an escape', () => {
        const escaped = escapeForCard(String.raw`[a](b)\[*c*`);

        for(let max = 2; max < escaped.length; max++) {
            const kept = fitText(escaped, max).slice(0, -1);
            expect(/^(?:[^\\]|\\.)*$/u.test(kept)).toBe(true);
            expect(escaped.startsWith(kept)).toBe(true);
        }
    });
});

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

describe('fitSender', () => {
    test.each([
        ['a name and an address that fit exactly', { name: 'Al', address: 'a@b' }, 8, 'Al <a@b>', true],
        ['a name one unit too long, which alone is cut', { name: 'Alf', address: 'a@b' }, 8, 'A… <a@b>', true],
        ['room for one unit of the name', { name: 'Alf', address: 'a@b' }, 7, '… <a@b>', true],
        ['no room for the name', { name: 'Alf', address: 'a@b' }, 6, 'a@b', true],
        ['a name that is escaped before it is cut', { name: '[[[', address: 'a@b' }, 10, String.raw`\[… <a@b>`, true],
        ['an address that is escaped', { name: 'Al', address: 'a[b' }, 20, String.raw`Al <a\[b>`, true],
        ['an address alone, exactly at the limit', { address: 'a@bcd' }, 5, 'a@bcd', true],
        ['an address alone, one unit too long', { address: 'a@bcde' }, 5, 'a@bc…', false],
        ['an address that only escaping makes too long', { address: 'a[bcd' }, 5, String.raw`a\[b…`, false],
        ['a name with an address that cannot be shown whole', { name: 'Al', address: 'a@bcde' }, 5, 'a@bc…', false],
        ['an empty name', { name: '', address: 'a@b' }, 20, 'a@b', true],
        ['no sender at all', { address: '' }, 20, '(no sender)', false],
        ['a name without an address', { name: 'Al', address: '' }, 20, 'Al <(no sender)>', false],
    ])('shows %s', (_label, sender, max, value, addressShown) => {
        expect(fitSender(sender, max)).toEqual({ value, addressShown });
    });
});
