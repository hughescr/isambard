import { describe, expect, test } from 'bun:test';
import { escapeForCard, fieldLines, fieldText, fitSender, fitText } from '@/integrations/discord/approvals/fit-text';

describe('escapeForCard', () => {
    test.each([
        ['plain text', 'Hello, Bob', 'Hello, Bob'],
        ['emphasis', '*a* _b_', String.raw`\*a\* \_b\_`],
        ['a masked link', '[a](https://x.example)', String.raw`\[a](https://x.example)`],
        ['a masked link behind another bracket', '[[a](https://x.example)', String.raw`\[\[a](https://x.example)`],
        ['a masked link whose label holds a line break', '[a\nb](https://x.example)', '\\[a\nb](https://x.example)'],
        ['a backslash that would undo the escape', String.raw`\[a](https://x.example)`, String.raw`\\\[a](https://x.example)`],
        ['emphasis after a custom emoji', '<:wave:123456789012345678> _hi_', String.raw`\<:wave:123456789012345678> \_hi\_`],
        ['four backticks', '````x````', '\\`\\`\\`\\`x\\`\\`\\`\\`'],
        ['a mention', '<@1>', String.raw`\<@1>`],
        ['marks at the start of a line', '# a\n> b\n- c\n1. d', '\\# a\n\\> b\n\\- c\n1\\. d'],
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

describe('fieldText', () => {
    test('shows a value of exactly the limit whole, escaped', () => {
        expect(fieldText(`${'a'.repeat(1022)}*`)).toBe(String.raw`${'a'.repeat(1022)}\*`);
    });

    test('cuts a longer value to the limit, and says how much is missing', () => {
        expect(fieldText('a'.repeat(1025))).toBe(`${'a'.repeat(989)}… (shortened: 36 more characters)`);
    });

    test.each([
        ['escapes', '*a[b_ '],
        ['escaped backslashes', '\\'],
        ['line breaks behind a backslash', '\\\n'],
        ['surrogate pairs', '😀'],
        ['surrogate pairs behind an escape', '*a😀 '],
    ])('counts the missing characters of the value itself with %s', (_label, unit) => {
        const value = unit.repeat(Math.ceil(1100 / unit.length));
        const text = fieldText(value);

        const [, shown, missing] = /^(.*)… \(shortened: (\d+) more characters\)$/su.exec(text) ?? [];

        expect(text.length).toBeLessThanOrEqual(1024);
        expect(shown).not.toBe('');
        expect(escapeForCard(value.slice(0, value.length - Number(missing)))).toBe(shown);
    });
});

describe('fieldLines', () => {
    const more = (count: number): string => `+${count}`;

    test('shows all lines that fit exactly, and none for no lines', () => {
        const lines = ['a'.repeat(511), 'b'.repeat(512)];
        expect(fieldLines(lines, more)).toBe(lines.join('\n'));
        expect(fieldLines([], more)).toBe('');
    });

    test('leaves out whole lines and counts them', () => {
        expect(fieldLines(['a', 'b'.repeat(1019), 'c', 'd'], more)).toBe(`a\n${'b'.repeat(1019)}\n+2`);
        expect(fieldLines(['a', 'b'.repeat(1020), 'c', 'd'], more)).toBe('a\n+3');
        expect(fieldLines(['a'.repeat(1025), 'b'], more)).toBe('+2');
    });
});

describe('fitSender', () => {
    test.each([
        ['a name and an address that fit exactly', { name: 'Al', address: 'a@b' }, 9, String.raw`Al \<a@b>`, true],
        ['a name one unit too long, which alone is cut', { name: 'Alf', address: 'a@b' }, 9, String.raw`A… \<a@b>`, true],
        ['room for one unit of the name', { name: 'Alf', address: 'a@b' }, 8, String.raw`… \<a@b>`, true],
        ['no room for the name', { name: 'Alf', address: 'a@b' }, 7, 'a@b', true],
        ['a name that is escaped before it is cut', { name: '[[[', address: 'a@b' }, 11, String.raw`\[… \<a@b>`, true],
        ['an address that is escaped', { name: 'Al', address: 'a[b' }, 20, String.raw`Al \<a\[b>`, true],
        ['an address alone, exactly at the limit', { address: 'a@bcd' }, 5, 'a@bcd', true],
        ['an address alone, one unit too long', { address: 'a@bcde' }, 5, 'a@bc…', false],
        ['an address that only escaping makes too long', { address: 'a[bcd' }, 5, String.raw`a\[b…`, false],
        ['a name with an address that cannot be shown whole', { name: 'Al', address: 'a@bcde' }, 5, 'a@bc…', false],
        ['an empty name', { name: '', address: 'a@b' }, 20, 'a@b', true],
        ['no sender at all', { address: '' }, 20, '(no sender)', false],
        ['a name without an address', { name: 'Al', address: '' }, 20, String.raw`Al \<(no sender)>`, false],
    ])('shows %s', (_label, sender, max, value, addressShown) => {
        expect(fitSender(sender, max)).toEqual({ value, addressShown });
    });
});
