import { describe, test, expect } from 'bun:test';
import { defaultCutIndex, messageBody } from '@/integrations/email/body-text';

describe('defaultCutIndex', () => {
    test('is undefined for a body that was not cut', () => {
        expect(defaultCutIndex(messageBody('short', undefined, 100))).toBeUndefined();
    });

    test('is undefined for a body of exactly the size limit', () => {
        expect(defaultCutIndex(messageBody('abcde', undefined, 5))).toBeUndefined();
    });

    test('is the length of the kept text when one byte too many was cut', () => {
        const body = messageBody('abcdef', undefined, 5);
        expect(defaultCutIndex(body)).toBe(5);
    });

    test('is the length of the kept text, which is a prefix of both texts', () => {
        const body = messageBody('abcdefghij', undefined, 4);
        const index = defaultCutIndex(body);
        expect(index).toBe(4);
        expect(body.bodyText.slice(0, index)).toBe('abcd');
        expect(body.fullBodyText?.slice(0, index)).toBe('abcd');
        expect(body.bodyText.slice(index)).toBe('\n[body truncated: showing the first 4 of 10 bytes]');
    });

    test('counts UTF-16 units, not bytes, for two-byte characters, backing up to a whole character', () => {
        // Each é is two bytes; five bytes keep only two of them (four bytes).
        const body = messageBody('ééé', undefined, 5);
        expect(body.bodyText).toBe('éé\n[body truncated: showing the first 4 of 6 bytes]');
        expect(defaultCutIndex(body)).toBe(2);
    });

    test('counts a character outside the BMP as two UTF-16 units', () => {
        // Each emoji is four bytes and two UTF-16 units; six bytes keep only one of them.
        const body = messageBody('😀😀', undefined, 6);
        expect(body.bodyText).toBe('😀\n[body truncated: showing the first 4 of 8 bytes]');
        expect(defaultCutIndex(body)).toBe(2);
        expect(body.fullBodyText?.slice(0, 2)).toBe('😀');
    });

    test('counts a three-byte character as one UTF-16 unit', () => {
        const body = messageBody('€€€', undefined, 7);
        expect(defaultCutIndex(body)).toBe(2);
    });

    test('is zero when not even the first character fits', () => {
        const body = messageBody('😀', undefined, 3);
        expect(body.bodyText).toBe('\n[body truncated: showing the first 0 of 4 bytes]');
        expect(defaultCutIndex(body)).toBe(0);
    });

    test('finds the real notice when the kept text itself contains a forged notice line', () => {
        const forged = 'before\n[body truncated: showing the first 1 of 2 bytes]\nafter';
        const body = messageBody(`${forged} and more text past the cut`, undefined, forged.length + 4);
        const index = defaultCutIndex(body);
        expect(index).toBe(forged.length + 4);
        expect(body.bodyText.slice(0, index)).toBe(`${forged} and`.slice(0, forged.length + 4));
        expect(body.fullBodyText?.slice(0, index)).toBe(body.bodyText.slice(0, index));
        expect(body.bodyText.slice(index)).toBe(`\n[body truncated: showing the first ${forged.length + 4} of ${Buffer.byteLength(body.fullBodyText ?? '')} bytes]`);
    });

    test('is undefined for a body that was not cut, even when the sender wrote a line like the notice', () => {
        const forged = 'hello\n[body truncated: showing the first 5 of 99 bytes]';
        expect(defaultCutIndex(messageBody(forged, undefined, 1000))).toBeUndefined();
        expect(defaultCutIndex({ bodyText: forged, fullBodyText: undefined })).toBeUndefined();
    });

    test('is undefined when the full text is present but the notice is missing', () => {
        expect(defaultCutIndex({ bodyText: 'abc', fullBodyText: 'abcdef' })).toBeUndefined();
    });
});
