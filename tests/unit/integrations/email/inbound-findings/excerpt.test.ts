import { describe, test, expect } from 'bun:test';
import { truncate } from 'lodash-es';
import { cardExcerpt } from '@/integrations/email/inbound-findings/excerpt';

/** One lodash symbol of 2k + 1 UTF-16 units: letters joined by zero-width joiners. */
function joined(k: number): string {
    return `a${'\u{200D}a'.repeat(k)}`;
}

describe('cardExcerpt', () => {
    test('returns a short body whole, ending at its length', () => {
        expect(cardExcerpt('hello')).toEqual({ text: 'hello', end: 5 });
    });

    test('returns an empty body as empty', () => {
        expect(cardExcerpt('')).toEqual({ text: '', end: 0 });
    });

    test('defaults to 500 symbols: exactly 500 is not cut', () => {
        const body = 'a'.repeat(500);
        expect(cardExcerpt(body)).toEqual({ text: body, end: 500 });
    });

    test('defaults to 500 symbols: 501 is cut to 497 plus the omission', () => {
        const body = 'a'.repeat(501);
        expect(cardExcerpt(body)).toEqual({ text: `${'a'.repeat(497)}...`, end: 497 });
    });

    test('honours a given length, cutting one over the limit', () => {
        expect(cardExcerpt('abcdef', 5)).toEqual({ text: 'ab...', end: 2 });
    });

    test('does not cut a string of exactly the given length', () => {
        expect(cardExcerpt('abcde', 5)).toEqual({ text: 'abcde', end: 5 });
    });

    test('counts an astral character as one symbol but two UTF-16 units', () => {
        expect(cardExcerpt('😀😀😀😀😀', 5)).toEqual({ text: '😀😀😀😀😀', end: 10 });
        expect(cardExcerpt('😀😀😀😀😀😀', 5)).toEqual({ text: '😀😀...', end: 4 });
    });

    test('mixed astral and BMP characters: end is in UTF-16 units of the original', () => {
        const body = 'a😀b😀c😀d';
        const result = cardExcerpt(body, 6);
        expect(result).toEqual({ text: 'a😀b...', end: 4 });
        expect(body.slice(0, result.end)).toBe('a😀b');
    });

    test('keeps a combining sequence together as one symbol', () => {
        const body = 'e\u{0301}e\u{0301}e\u{0301}e\u{0301}e\u{0301}e\u{0301}';
        expect(cardExcerpt(body, 5)).toEqual({ text: 'e\u{0301}e\u{0301}...', end: 4 });
    });

    test('a length of three or less leaves only the omission and ends at zero', () => {
        expect(cardExcerpt('abcdef', 3)).toEqual({ text: '...', end: 0 });
        expect(cardExcerpt('abcdef', 1)).toEqual({ text: '...', end: 0 });
    });

    test('a body that is itself three dots is still reported as cut when the length is two', () => {
        expect(cardExcerpt('...', 2)).toEqual({ text: '...', end: 0 });
    });

    test('a body that is three dots under a length of three is not cut', () => {
        expect(cardExcerpt('...', 3)).toEqual({ text: '...', end: 3 });
    });

    test('a ZWJ emoji sequence is one lodash symbol, so the text is bounded to 1000 UTF-16 units', () => {
        const body = `${'\u{1F469}\u{200D}'.repeat(2500)}\u{1F469}${'x'.repeat(500)}`;
        const result = cardExcerpt(body);
        // Unit 996 starts a pair (996 is a multiple of 3), so the pair is left out whole and the text is 999 units.
        expect(result.text).toBe(`${body.slice(0, 996)}...`);
        expect(result.text.length).toBe(999);
        expect(result.end).toBe(996);
        expect(body.slice(0, result.end).length).toBe(996);
    });

    test('a body that lodash does not cut but that is over 1000 units is bounded the same way', () => {
        const body = `${joined(450)}${'b'.repeat(100)}`;
        expect(body.length).toBe(1001);
        expect(cardExcerpt(body)).toEqual({ text: `${body.slice(0, 997)}...`, end: 997 });
    });

    test('exactly 1000 units is left as it is', () => {
        const body = `${joined(450)}${'b'.repeat(99)}`;
        expect(body.length).toBe(1000);
        expect(cardExcerpt(body)).toEqual({ text: body, end: 1000 });
    });

    test('a lodash cut that stays within 1000 units is left as it is', () => {
        const body = `${joined(200)}${'b'.repeat(600)}`;
        expect(cardExcerpt(body)).toEqual({ text: `${joined(200)}${'b'.repeat(496)}...`, end: 897 });
    });

    test('the bound never splits a surrogate pair: a pair that would straddle the cut is left out whole', () => {
        const body = `${joined(497)}b\u{1F600}${'x'.repeat(100)}`;
        expect(body[996]).toBe('\u{D83D}');
        expect(cardExcerpt(body)).toEqual({ text: `${body.slice(0, 996)}...`, end: 996 });
    });

    test('a pair that ends exactly at the cut is kept', () => {
        const body = `${joined(497)}\u{1F600}${'x'.repeat(100)}`;
        expect(body[995]).toBe('\u{D83D}');
        expect(cardExcerpt(body)).toEqual({ text: `${body.slice(0, 997)}...`, end: 997 });
    });

    test('the bound applies whatever length the caller asks for', () => {
        const body = joined(750);
        expect(cardExcerpt(body, 2)).toEqual({ text: `${body.slice(0, 997)}...`, end: 997 });
    });

    test('text is exactly what the Discord card shows today', () => {
        const bodies = ['', 'short', 'x'.repeat(499), 'y'.repeat(500), 'z'.repeat(501), '😀'.repeat(600), 'a\n\u{200B}b'.repeat(300)];
        for(const body of bodies) {
            expect(cardExcerpt(body).text).toBe(truncate(body, { length: 500 }));
        }
    });
});
