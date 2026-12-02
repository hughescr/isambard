import { describe, expect, it } from 'bun:test';
import { InvalidSource } from '../../../../tools/migrate/verify/model';
import { readExportLine } from '../../../../tools/migrate/verify/reader';

const keys = { PK: { S: 'p' }, SK: { S: 's' } };

const number = (raw: string): unknown => (readExportLine(JSON.stringify({ ...keys, value: { N: raw } })).decode().fields as { value: unknown }).value;

describe('independent DynamoDB wire reader', () => {
    it('decodes nested maps and lists without mistaking a binary, set, null or boolean for JSON text', () => {
        const leaf = { M: { count: { N: '1.230e1' }, flag: { BOOL: false }, absent: { NULL: true } } };
        const line = JSON.stringify({ ...keys, fields: { L: [leaf, { SS: ['a', 'b'] }, { B: 'AQI=' }, { NS: ['1', '2'] }, { BS: ['AA=='] }] } });
        const item = readExportLine(line);
        expect(item.keys).toEqual({ PK: 'p', SK: 's' });
        expect(item.decode()).toEqual({ PK: 'p', SK: 's', fields: { PK: 'p', SK: 's', fields: [{ count: 12.3, flag: false, absent: null }, new Set(['a', 'b']), Uint8Array.of(1, 2), new Set([1, 2]), new Set([Uint8Array.of(0)])] } });
    });
    it('decodes a true boolean and a string', () => {
        const fields = readExportLine(JSON.stringify({ ...keys, yes: { BOOL: true }, text: { S: 'hello' } })).decode().fields;
        expect(fields.yes).toBe(true);
        expect(fields.text).toBe('hello');
    });
    it.each([
        '', '{', '[]', 'null', '{}', '5', '"x"', 'true',
        JSON.stringify({ PK: { N: '1' }, SK: { S: 'x' } }),
        JSON.stringify({ PK: { S: 'x' }, SK: { N: '1' } }),
        JSON.stringify({ PK: { S: '' }, SK: { S: 's' } }),
        JSON.stringify({ PK: { S: 'p' }, SK: { S: '' } }),
        JSON.stringify({ PK: { S: '' }, SK: { S: '' } }),
        ...[null, 'x', 5, true, [], {}, { S: 1 }, { S: 'x', N: '1' }, { BOOL: 'false' }, { BOOL: 1 }, { NULL: false }, { NULL: 'true' }, { SSS: 'x' }, { L: {} }, { L: 'x' }, { M: [] }, { M: 'x' }, { M: { a: 'x' } }, { M: { a: {} } }, { N: '' }, { N: 5 }, { N: '1e999' }, { N: '1.00000000000000001' }, { N: '9007199254740993' }, { SS: [] }, { SS: 'a' }, { SS: [1] }, { SS: ['x', 'x'] }, { NS: ['2', '2.00'] }, { BS: ['bad!'] }, { BS: ['AA==', 'AA=='] }, { B: 5 }, { B: 'AA' }].map(value => JSON.stringify({ ...keys, value })),
    ])('rejects malformed or unrepresentable data as an invalid source: %s', (line) => {
        expect(() => readExportLine(line).decode()).toThrow(InvalidSource);
    });
    it('rejects an empty key before handing back a decoder', () => {
        expect(() => readExportLine(JSON.stringify({ PK: { S: '' }, SK: { S: 's' } }))).toThrow(InvalidSource);
        expect(() => readExportLine(JSON.stringify({ PK: { S: 'p' }, SK: { S: '' } }))).toThrow(InvalidSource);
    });
    it('does not decode the payload until asked, so an unreadable outbox payload can still be reported by its keys', () => {
        const item = readExportLine(JSON.stringify({ ...keys, value: { N: 'not a number' } }));
        expect(item.keys).toEqual({ PK: 'p', SK: 's' });
        expect(() => item.decode()).toThrow(InvalidSource);
    });
    it.each([
        ['1', 1], ['-1', -1], ['1.0', 1], ['1.00', 1], ['1.50', 1.5], ['1.050', 1.05], ['0.5', 0.5], ['00.5', 0.5], ['0.05', 0.05], ['0.050', 0.05], ['100', 100], ['1e2', 100], ['1E2', 100], ['1e+2', 100], ['15e-1', 1.5], ['1e-5', 0.00001], ['1e10', 10_000_000_000], ['12.5', 12.5], ['125e-1', 12.5], ['-1.5e1', -15], ['0', 0], ['0.0', 0], ['0e5', 0], ['00', 0], ['0.000e-3', 0],
    ])('reads the number %s exactly', (raw, expected) => {
        expect(number(raw)).toBe(expected);
    });
    it('keeps the sign of a negative zero', () => {
        expect(Object.is(number('-0'), -0)).toBe(true);
        expect(Object.is(number('-0.0e3'), -0)).toBe(true);
    });
    it.each([
        ' 1', '1 ', '+1', 'x1', '1x', '0x10', '.5', '1.', '1e', '1e+', '1e5.5', '--1', '1e1000', '-1e1000', '1e-400', '0.1000000000000000055511151231257827', '123456789012345678901', '1.5e+x', 'Infinity', 'NaN',
    ])('rejects the number spelling %j', (raw) => {
        expect(() => number(raw)).toThrow(InvalidSource);
    });
});
