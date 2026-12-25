import { describe, test, expect } from 'bun:test';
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
        [59, new Date('2025-01-15T11:01:00.000Z'), '59m ago']
    ])('should return "%dm ago" for %d minutes', (_, date, expected) => {
        expect(formatShortRelativeTime(date, baseDate)).toBe(expected);
    });

    test.each([
        [1, new Date('2025-01-15T11:00:00.000Z'), '1h ago'],
        [23, new Date('2025-01-14T13:00:00.000Z'), '23h ago']
    ])('should return "%dh ago" for %d hours', (_, date, expected) => {
        expect(formatShortRelativeTime(date, baseDate)).toBe(expected);
    });

    test.each([
        [1, new Date('2025-01-14T12:00:00.000Z'), '1d ago'],
        [6, new Date('2025-01-09T12:00:00.000Z'), '6d ago']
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

    // Every zone abbreviation that is folded, in winter (PST) and in summer (PDT).
    test.each([
        ['America/Los_Angeles', '2026-01-15 14:07 PT', '2026-09-04 15:07 PT'],
        ['America/Denver', '2026-01-15 15:07 MT', '2026-09-04 16:07 MT'],
        ['America/Chicago', '2026-01-15 16:07 CT', '2026-09-04 17:07 CT'],
        ['America/New_York', '2026-01-15 17:07 ET', '2026-09-04 18:07 ET'],
    ])('folds the zone abbreviation of %s in winter and in summer', (timezone, winter, summer) => {
        expect(formatEnvelopeStamp(new Date('2026-01-15T22:07:00Z'), timezone)).toBe(winter);
        expect(formatEnvelopeStamp(now, timezone)).toBe(summer);
    });

    test('passes an unmapped zone abbreviation through verbatim, including a day rollover', () => {
        expect(formatEnvelopeStamp(now, 'Asia/Tokyo')).toBe('2026-09-05 07:07 GMT+9');
    });

    test('passes UTC through verbatim', () => {
        expect(formatEnvelopeStamp(now, 'UTC')).toBe('2026-09-04 22:07 UTC');
    });

    test('rejects an invalid timezone with a RangeError', () => {
        expect(() => formatEnvelopeStamp(now, 'Not/AZone')).toThrow(RangeError);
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
