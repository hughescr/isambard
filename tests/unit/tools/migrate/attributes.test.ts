import { describe, expect, it } from 'bun:test';
import { compareText, decodeAttributes, LegacyRowError, type AttributeMap } from '../../../../tools/migrate/legacy/shared';

const bytes = Uint8Array.of(0, 255);

describe('legacy attribute conversion', () => {
    it('unwraps numeric, nested, binary and set types without losing precision or dropping false/empty values', () => {
        const item: AttributeMap = {
            PK:       { S: 'source' },
            SK:       { S: 'id' },
            object:   { M: { PK: { S: '' }, list: { L: [{ BOOL: false }, { NULL: true }, { N: '-001.2500e+2' }] } } },
            binary:   { B: bytes },
            binaries: { BS: [bytes] },
            strings:  { SS: ['', 'A'] },
            numbers:  { NS: ['1', '9007199254740993', '0.011000', '1.003e-14'] },
        };
        expect(decodeAttributes(item)).toStrictEqual({
            object:   { PK: '', list: [false, null, -125] },
            binary:   bytes,
            binaries: new Set([bytes]),
            strings:  new Set(['', 'A']),
            numbers:  new Set([1, 9_007_199_254_740_993n, 0.011, 1.003e-14]),
        });
    });

    it('canonicalizes signed zero and exactly representable exponential integers', () => {
        expect(decodeAttributes({ count: { N: '1500E-1' }, zero: { N: '-0' } })).toStrictEqual({ count: 150, zero: 0 });
    });

    it('keeps a trimmed exponential integer equal to its plain form, and large integers exact', () => {
        expect(decodeAttributes({ ten: { N: '1e1' }, large: { N: '12345678901234567890' }, largeExponent: { N: '1.5e20' } })).toStrictEqual({
            ten: 10, large: 12_345_678_901_234_567_890n, largeExponent: 150_000_000_000_000_000_000n,
        });
    });

    it('anchors a number at both ends and refuses precision loss that changes only the digits or the scale', () => {
        for(const text of ['x1', '1x', '1 ', ' 1', '', '1.', '.5']) {
            expect(() => decodeAttributes({ amount: { N: text } })).toThrow('Invalid DynamoDB number');
        }
        // 4e-324 reads back as 5e-324: the same scale, different digits.
        expect(() => decodeAttributes({ amount: { N: '4e-324' } })).toThrow('DynamoDB decimal cannot round-trip as a JavaScript number');
        // The scale is negative, so a number past the safe integers is not widened to a bigint.
        expect(() => decodeAttributes({ amount: { N: '123456789012345678.9' } })).toThrow('DynamoDB decimal cannot round-trip as a JavaScript number');
    });

    it('names its row error', () => {
        expect(new LegacyRowError('x').name).toBe('LegacyRowError');
    });

    it('rejects decimal precision loss or an unsupported attribute shape', () => {
        expect(() => decodeAttributes({ amount: { N: '0.1234567890123456789' } })).toThrow('DynamoDB decimal cannot round-trip as a JavaScript number');
        expect(() => decodeAttributes({ amount: { N: 'not-a-number' } })).toThrow('Invalid DynamoDB number');
        expect(() => decodeAttributes({ amount: { N: '1e400' } })).toThrow('DynamoDB number is outside the JavaScript finite range');
        expect(() => decodeAttributes({ amount: { N: '1e-400' } })).toThrow('DynamoDB decimal cannot round-trip as a JavaScript number');
        expect(() => decodeAttributes({ amount: { NULL: false } })).toThrow(LegacyRowError);
        expect(() => decodeAttributes({ amount: { $unknown: ['unknown', true] } })).toThrow('Unsupported DynamoDB attribute');
    });

    it('preserves own attributes named __proto__ without changing the object prototype', () => {
        const attributes = decodeAttributes({ ['__proto__']: { M: { polluted: { BOOL: true } } } });
        expect(Object.getPrototypeOf(attributes)).toBe(Object.prototype);
        expect(Object.keys(attributes)).toEqual(['__proto__']);
        expect(Object.getOwnPropertyDescriptor(attributes, '__proto__')?.value).toEqual({ polluted: true });
    });
});

describe('compareText', () => {
    it('orders by code unit, whatever the locale', () => {
        expect(compareText('a', 'b')).toBe(-1);
        expect(compareText('b', 'a')).toBe(1);
        expect(compareText('a', 'a')).toBe(0);
        expect(compareText('Z', 'a')).toBe(-1);
        expect(['sam', 'Zed', 'bob'].toSorted(compareText)).toEqual(['Zed', 'bob', 'sam']);
    });
});
