import { describe, test, expect, spyOn, afterEach, jest } from 'bun:test';
import { formatShortRelativeTime, formatEnvelopeStamp } from '@/utils/time';

describe('formatShortRelativeTime', () => {
    const baseDate = new Date('2025-01-15T12:00:00.000Z');

    test.each([
        ['same time', baseDate, 'now'],
        ['30 seconds ago', new Date('2025-01-15T11:59:30.000Z'), 'now']
    ])('should return "now" for %s', (_, date, expected) => {
        expect(formatShortRelativeTime(date, baseDate)).toBe(expected);
    });

    test.each([
        [1, new Date('2025-01-15T11:59:00.000Z'), '1m ago'],
        [30, new Date('2025-01-15T11:30:00.000Z'), '30m ago']
    ])('should return "%dm ago" for %d minutes', (_, date, expected) => {
        expect(formatShortRelativeTime(date, baseDate)).toBe(expected);
    });

    test.each([
        [1, new Date('2025-01-15T11:00:00.000Z'), '1h ago'],
        [12, new Date('2025-01-15T00:00:00.000Z'), '12h ago']
    ])('should return "%dh ago" for %d hours', (_, date, expected) => {
        expect(formatShortRelativeTime(date, baseDate)).toBe(expected);
    });

    test.each([
        [1, new Date('2025-01-14T12:00:00.000Z'), '1d ago'],
        [5, new Date('2025-01-10T12:00:00.000Z'), '5d ago']
    ])('should return "%dd ago" for %d days', (_, date, expected) => {
        expect(formatShortRelativeTime(date, baseDate)).toBe(expected);
    });

    test.each([
        [1, new Date('2025-01-08T12:00:00.000Z'), '1w ago'],
        [4, new Date('2024-12-18T12:00:00.000Z'), '4w ago']
    ])('should return "%dw ago" for %d weeks', (_, date, expected) => {
        expect(formatShortRelativeTime(date, baseDate)).toBe(expected);
    });

    test('should transition from weeks to months at 5 weeks (35 days)', () => {
        // 35 days = 5 weeks = WEEKS_THRESHOLD, should transition to months
        const date = new Date('2024-12-11T12:00:00.000Z');
        expect(formatShortRelativeTime(date, baseDate)).toBe('1mo ago');
    });

    test.each([
        [1, new Date('2024-12-15T12:00:00.000Z'), '1mo ago'],
        [11, new Date('2024-02-15T12:00:00.000Z'), '11mo ago']
    ])('should return "%dmo ago" for %d months', (_, date, expected) => {
        expect(formatShortRelativeTime(date, baseDate)).toBe(expected);
    });

    test.each([
        [1, new Date('2024-01-15T12:00:00.000Z'), '1y ago'],
        [2, new Date('2023-01-15T12:00:00.000Z'), '2y ago']
    ])('should return "%dy ago" for %d years', (_, date, expected) => {
        expect(formatShortRelativeTime(date, baseDate)).toBe(expected);
    });

    test('should use current time when now is not provided', () => {
        const recentDate = new Date(Date.now() - 30_000);
        expect(formatShortRelativeTime(recentDate)).toBe('now');
    });
});

describe('formatEnvelopeStamp', () => {
    const now = new Date('2026-09-04T22:07:00Z');

    test('formats Pacific time with the PST/PDT->PT fold', () => {
        expect(formatEnvelopeStamp(now, 'America/Los_Angeles')).toBe('2026-09-04 14:07 PT');
    });

    test('formats Eastern time with the EST/EDT->ET fold', () => {
        expect(formatEnvelopeStamp(now, 'America/New_York')).toBe('2026-09-04 17:07 ET');
    });

    test('passes an unmapped zone abbreviation through verbatim, including a day rollover', () => {
        expect(formatEnvelopeStamp(now, 'Asia/Tokyo')).toBe('2026-09-05 07:07 JST');
    });

    test('passes UTC through verbatim', () => {
        expect(formatEnvelopeStamp(now, 'UTC')).toBe('2026-09-04 22:07 UTC');
    });

    test('rejects an invalid timezone with a RangeError', () => {
        expect(() => formatEnvelopeStamp(now, 'Not/AZone')).toThrow(RangeError);
    });
});

// This block spies on the process-global Intl.DateTimeFormat.prototype, so it must never run
// concurrently with anything else (the leaked-timer guard fails concurrent tests anyway).
describe('formatEnvelopeStamp — full DST abbreviation fold table', () => {
    const now = new Date('2026-09-04T22:07:00Z');

    afterEach(() => {
        jest.restoreAllMocks();
    });

    // Drives every ENVELOPE_ZONE_ABBREVIATION_FOLD entry directly by faking the short
    // timeZoneName Intl part; the tests/setup.ts Intl mock only ever reports fixed, DST-free
    // abbreviations (PST/EST/...), so PDT/EDT/CST/CDT/MST/MDT are otherwise unreachable.
    test.each([
        ['PDT', 'PT'],
        ['EDT', 'ET'],
        ['CST', 'CT'],
        ['CDT', 'CT'],
        ['MST', 'MT'],
        ['MDT', 'MT']
    ])('folds the %s abbreviation to %s', (rawAbbreviation, foldedLabel) => {
        const original = Intl.DateTimeFormat.prototype.formatToParts;
        spyOn(Intl.DateTimeFormat.prototype, 'formatToParts').mockImplementation(function(this: Intl.DateTimeFormat, ...args: Parameters<typeof original>) {
            const { options } = this as unknown as { options: Intl.DateTimeFormatOptions };
            if(options.timeZoneName === 'short') {
                return [{ type: 'timeZoneName', value: rawAbbreviation }] satisfies Intl.DateTimeFormatPart[];
            }
            return original.apply(this, args);
        });

        expect(formatEnvelopeStamp(now, 'UTC')).toBe(`2026-09-04 22:07 ${foldedLabel}`);
    });
});

describe('formatShortRelativeTime fractional-unit boundaries', () => {
    test.each([
        ['seconds', new Date('2025-07-01T11:59:00.500Z'), new Date('2025-07-01T12:00:00.000Z'), 'now'],
        ['minutes', new Date('2025-07-01T11:58:30.000Z'), new Date('2025-07-01T12:00:00.000Z'), '1m ago'],
        ['hours', new Date('2025-07-01T10:30:00.000Z'), new Date('2025-07-01T12:00:00.000Z'), '1h ago'],
        ['years', new Date('2024-01-01T00:00:00.000Z'), new Date('2025-07-01T00:00:00.000Z'), '1y ago'],
    ])('rounds fractional %s elapsed time down', (_, date, now, expected) => {
        expect(formatShortRelativeTime(date, now)).toBe(expected);
    });
});
