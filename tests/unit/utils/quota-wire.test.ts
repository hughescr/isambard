import { describe, expect, it } from 'bun:test';
import { asRecord, booleanValue, dateValue, finiteNumber, scopeLabel, stringValue } from '@/utils';

describe('quota wire coercions', () => {
    it('asRecord admits plain objects only', () => {
        const record = { a: 1 };
        expect(asRecord(record)).toBe(record);
        expect(asRecord([])).toBeUndefined();
        expect(asRecord(null)).toBeUndefined();
        expect(asRecord('text')).toBeUndefined();
    });

    it('stringValue admits non-empty strings only', () => {
        expect(stringValue('a')).toBe('a');
        expect(stringValue('')).toBeUndefined();
        expect(stringValue(1)).toBeUndefined();
    });

    it('booleanValue keeps both booleans and drops everything else', () => {
        expect(booleanValue(false)).toBe(false);
        expect(booleanValue(true)).toBe(true);
        expect(booleanValue(0)).toBeUndefined();
    });

    it.each([
        ['zero', 0, 0],
        ['negative', -1.5, -1.5],
        ['positive', 2.5, 2.5],
        ['NaN', Number.NaN, undefined],
        ['Infinity', Number.POSITIVE_INFINITY, undefined],
        ['-Infinity', Number.NEGATIVE_INFINITY, undefined],
        ['numeric string', '1', undefined],
    ])('finiteNumber handles %s', (_name, input, expected) => {
        expect(finiteNumber(input)).toBe(expected);
    });

    it('dateValue parses exact instants, honouring a trailing Z and a numeric offset', () => {
        expect(dateValue('2026-09-11T20:00:01Z')?.toISOString()).toBe('2026-09-11T20:00:01.000Z');
        expect(dateValue('2026-09-11T20:00:01+02:00')?.toISOString()).toBe('2026-09-11T18:00:01.000Z');
    });

    it('dateValue rejects non-strings, unparseable text and padded timestamps', () => {
        expect(dateValue(1_789_149_601_000)).toBeUndefined();
        expect(dateValue('not a date')).toBeUndefined();
        expect(dateValue(' 2026-09-11T20:00:01Z')).toBeUndefined();
        expect(dateValue('2026-09-11T20:00:01Z ')).toBeUndefined();
    });

    it('scopeLabel keeps id and display name independently', () => {
        expect(scopeLabel({ id: 'opus', display_name: 'Opus' })).toStrictEqual({ id: 'opus', displayName: 'Opus' });
        expect(scopeLabel({ id: 'opus' })).toStrictEqual({ id: 'opus', displayName: undefined });
        expect(scopeLabel({ display_name: 'Opus' })).toStrictEqual({ id: undefined, displayName: 'Opus' });
        expect(scopeLabel({})).toBeUndefined();
        expect(scopeLabel('opus')).toBeUndefined();
    });
});
