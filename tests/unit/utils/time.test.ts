import { describe, test, expect, beforeEach, afterEach, spyOn, jest } from 'bun:test';
import { Settings } from 'luxon';
import { mockLogger } from '../../setup';
import {
    timeContextSchema,
    timeOfDaySchema,
    dayOfWeekSchema,
    formatRelativeTime,
    formatShortRelativeTime,
    formatMemoryTimestamp,
    getCurrentTimeContext,
    formatTimeSince,
    createTimeHeaderFormatter,
    formatEnvelopeStamp,
    resolveTimezone,
    type TimeContext
} from '@/utils/time';

describe('formatEnvelopeStamp', () => {
    const NOW = new Date('2026-01-15T20:07:00.000Z');

    test('folds a US timezone abbreviation and selects the timezone-name part', () => {
        expect(formatEnvelopeStamp(NOW, 'America/Los_Angeles')).toBe('2026-01-15 12:07 PT');
    });

    test('constructs the zone formatter with the stable en-US locale', () => {
        const OriginalDateTimeFormat = Intl.DateTimeFormat;
        const constructorCalls: [string | string[] | undefined, Intl.DateTimeFormatOptions | undefined][] = [];
        class TrackingDateTimeFormat extends OriginalDateTimeFormat {
            constructor(locales?: string | string[], options?: Intl.DateTimeFormatOptions) {
                constructorCalls.push([locales, options]);
                super(locales, options);
            }
        }
        Intl.DateTimeFormat = TrackingDateTimeFormat as typeof Intl.DateTimeFormat;

        try {
            formatEnvelopeStamp(NOW, 'America/Los_Angeles');
            expect(constructorCalls).toContainEqual([
                'en-US',
                { timeZone: 'America/Los_Angeles', timeZoneName: 'short' },
            ]);
        } finally {
            Intl.DateTimeFormat = OriginalDateTimeFormat;
        }
    });

    test('selects the timezone-name part when it is not first', () => {
        const original = Intl.DateTimeFormat.prototype.formatToParts;
        const partsSpy = spyOn(Intl.DateTimeFormat.prototype, 'formatToParts').mockImplementation(function(this: Intl.DateTimeFormat, date?: Date | number) {
            const parts = original.call(this, date);
            if(parts.some(part => part.type === 'timeZoneName')) {
                return [{ type: 'month', value: 'wrong' }, ...parts];
            }
            return parts;
        });

        try {
            expect(formatEnvelopeStamp(NOW, 'UTC')).toBe('2026-01-15 20:07 UTC');
        } finally {
            partsSpy.mockRestore();
        }
    });

    test('falls back to the IANA timezone when Intl omits its timezone-name part', () => {
        const original = Intl.DateTimeFormat.prototype.formatToParts;
        const partsSpy = spyOn(Intl.DateTimeFormat.prototype, 'formatToParts').mockImplementation(function(this: Intl.DateTimeFormat, date?: Date | number) {
            return original.call(this, date).filter(part => part.type !== 'timeZoneName');
        });

        try {
            expect(formatEnvelopeStamp(NOW, 'UTC')).toBe('2026-01-15 20:07 UTC');
        } finally {
            partsSpy.mockRestore();
        }
    });
});

describe('timeOfDaySchema', () => {
    test.each(['morning', 'afternoon', 'evening', 'night'])('should accept valid time of day "%s"', (timeOfDay) => {
        expect(timeOfDaySchema.safeParse(timeOfDay).success).toBe(true);
    });

    test.each(['dawn', ''])('should reject invalid time of day "%s"', (invalid) => {
        expect(timeOfDaySchema.safeParse(invalid).success).toBe(false);
    });
});

describe('dayOfWeekSchema', () => {
    test.each(['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'])(
        'should accept valid day "%s"', (day) => {
            expect(dayOfWeekSchema.safeParse(day).success).toBe(true);
        }
    );

    test.each(['Funday', ''])('should reject invalid day "%s"', (invalid) => {
        expect(dayOfWeekSchema.safeParse(invalid).success).toBe(false);
    });
});

describe('timeContextSchema', () => {
    test('should validate complete and minimal TimeContext', () => {
        const completeContext: TimeContext = {
            utc:           '2025-01-15T12:00:00.000Z',
            dayOfWeek:     'Wednesday',
            timeOfDay:     'afternoon',
            utcDayOfWeek:  'Wednesday',
            utcTimeOfDay:  'afternoon',
            userTimezone:  'America/Los_Angeles',
            userLocalTime: '2025-01-15T04:00:00',
        };
        expect(timeContextSchema.safeParse(completeContext).success).toBe(true);

        const minimalContext = {
            utc:          '2025-01-15T12:00:00.000Z',
            dayOfWeek:    'Wednesday',
            timeOfDay:    'afternoon',
            utcDayOfWeek: 'Wednesday',
            utcTimeOfDay: 'afternoon',
        };
        expect(timeContextSchema.safeParse(minimalContext).success).toBe(true);
    });

    test.each([
        { label: 'invalid timeOfDay', context: { utc: '2025-01-15T12:00:00.000Z', dayOfWeek: 'Wednesday', timeOfDay: 'invalid' } },
        { label: 'invalid dayOfWeek', context: { utc: '2025-01-15T12:00:00.000Z', dayOfWeek: 'Funday', timeOfDay: 'afternoon' } },
        { label: 'missing dayOfWeek and timeOfDay', context: { utc: '2025-01-15T12:00:00.000Z' } },
    ])('should reject invalid TimeContext: $label', ({ context }) => {
        expect(timeContextSchema.safeParse(context).success).toBe(false);
    });
});

describe('relative time formatting boundary conditions', () => {
    test.each([
        {
            desc:          '29 days as weeks (days < 30)',
            now:           new Date('2024-01-30T12:00:00Z'),
            date:          new Date('2024-01-01T12:00:00Z'),
            expectedLong:  '4 weeks ago',
            expectedShort: '4w ago'
        },
        {
            desc:          'exactly 30 days as weeks (not months yet)',
            now:           new Date('2024-01-31T12:00:00Z'),
            date:          new Date('2024-01-01T12:00:00Z'),
            expectedLong:  '4 weeks ago',
            expectedShort: '4w ago'
        },
        {
            desc:          'exactly one calendar month as months even though it is only four weeks',
            now:           new Date('2024-02-01T12:00:00Z'),
            date:          new Date('2024-01-01T12:00:00Z'),
            expectedLong:  '1 month ago',
            expectedShort: '1mo ago'
        },
        {
            desc:          '364 days as months (days < 365)',
            now:           new Date('2024-12-30T12:00:00Z'),
            date:          new Date('2024-01-01T12:00:00Z'),
            expectedLong:  /^\d+ months ago$/,
            expectedShort: /^\d+mo ago$/
        },
        {
            desc:          'exactly 365 days as years (days >= 365)',
            now:           new Date('2025-01-01T12:00:00Z'),
            date:          new Date('2024-01-01T12:00:00Z'),
            expectedLong:  '1 year ago',
            expectedShort: '1y ago'
        }
    ])('should format $desc', ({ date, now, expectedLong, expectedShort }) => {
        if(typeof expectedLong === 'string') {
            expect(formatRelativeTime(date, now)).toBe(expectedLong);
        } else {
            expect(formatRelativeTime(date, now)).toMatch(expectedLong);
        }

        if(typeof expectedShort === 'string') {
            expect(formatShortRelativeTime(date, now)).toBe(expectedShort);
        } else {
            expect(formatShortRelativeTime(date, now)).toMatch(expectedShort);
        }
    });
});

describe('getCurrentTimeContext', () => {
    let RealDate: DateConstructor;

    beforeEach(() => {
        RealDate = globalThis.Date;
    });

    afterEach(() => {
        jest.useRealTimers();
        globalThis.Date = RealDate;
    });

    test('UTC time of day uses UTC even when user time is in another period', () => {
        jest.useFakeTimers();
        jest.setSystemTime(new RealDate('2025-01-01T15:30:45Z'));
        try {
            const context = getCurrentTimeContext('America/Los_Angeles');
            expect(context.utcTimeOfDay).toBe('afternoon');
            expect(context.timeOfDay).toBe('morning');
        } finally {
            jest.useRealTimers();
        }
    });

    test('should format userLocalTime in 24-hour format', () => {
        // Use a fixed afternoon time (14:30:45 PST = 22:30:45 UTC on 2025-01-01)
        // to ensure we're testing afternoon hours that differ in 12/24 hour format
        const fixedTime = new RealDate('2025-01-01T22:30:45Z');

        // Mock Date constructor to return our fixed time
        const DateMock = function(this: Date | undefined, ...args: unknown[]): Date | string {
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- DateMock must support both constructor and function calls like Date
            if(new.target) {
                // Called with 'new'
                if(args.length === 0) {
                    return fixedTime;
                }
                return Reflect.construct(RealDate, args) as Date;
            } else {
                // Called without 'new' - Date() returns a string
                return fixedTime.toString();
            }
        };
        DateMock.prototype = RealDate.prototype;
        Object.setPrototypeOf(DateMock, RealDate);
        DateMock.now = () => fixedTime.getTime();
        DateMock.parse = RealDate.parse;
        DateMock.UTC = RealDate.UTC;

        // Type assertion needed for mocking global Date constructor
        globalThis.Date = DateMock as DateConstructor;

        const context = getCurrentTimeContext('America/Los_Angeles');

        // Should use 24-hour format (14:30:45), not 12-hour format (02:30:45 PM)
        expect(context.userLocalTime).toBe('2025-01-01T14:30:45');
    });
});

describe('formatTimeSince', () => {
    let RealDate: DateConstructor;

    beforeEach(() => {
        RealDate = globalThis.Date;
    });

    afterEach(() => {
        globalThis.Date = RealDate;
    });

    test.each([
        // Test all boundary conditions (< not <=)
        { hours: 0.5, expected: 'a few minutes' },
        { hours: 0.9999, expected: 'a few minutes' }, // Just before 1 hour boundary
        { hours: 1, expected: 'an hour' },          // Exact boundary
        { hours: 1.5, expected: 'an hour' },
        { hours: 1.9999, expected: 'an hour' },       // Just before 2 hour boundary
        { hours: 2, expected: '2 hours' },          // Exact boundary
        { hours: 3, expected: '3 hours' },
        { hours: 5.9999, expected: '6 hours' },       // Just before 6 hour boundary
        { hours: 6, expected: 'half a day' },       // Exact boundary
        { hours: 9, expected: 'half a day' },
        { hours: 11.9999, expected: 'half a day' },   // Just before 12 hour boundary
        { hours: 12, expected: 'overnight' },       // Exact boundary
        { hours: 15, expected: 'overnight' },
        { hours: 17.9999, expected: 'overnight' },    // Just before 18 hour boundary
        { hours: 18, expected: 'a day' },           // Exact boundary
        { hours: 24, expected: 'a day' },
        { hours: 35.9999, expected: 'a day' },        // Just before 36 hour boundary
        { hours: 36, expected: '2 days' },          // Exact boundary
        { hours: 48, expected: '2 days' },
        { hours: 71.9999, expected: '3 days' },       // Just before 72 hour boundary
        { hours: 72, expected: 'a few days' },      // Exact boundary
        { hours: 96, expected: 'a few days' },
    ])('should format $hours hours as "$expected"', ({ hours, expected }) => {
        const now = new RealDate('2025-01-15T12:00:00Z');
        const since = new RealDate(now.getTime() - hours * 60 * 60 * 1000);

        // Mock Date constructor to return fixed 'now'
        const DateMock = function(this: Date | undefined, ...args: unknown[]): Date | string {
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- DateMock must support both constructor and function calls like Date
            if(new.target) {
                if(args.length === 0) {
                    return now;
                }
                return Reflect.construct(RealDate, args) as Date;
            } else {
                return now.toString();
            }
        };
        DateMock.prototype = RealDate.prototype;
        Object.setPrototypeOf(DateMock, RealDate);
        DateMock.now = () => now.getTime();
        DateMock.parse = RealDate.parse;
        DateMock.UTC = RealDate.UTC;

        globalThis.Date = DateMock as DateConstructor;

        const result = formatTimeSince(since);
        expect(result).toBe(expected);
    });
});

describe('resolveTimezone', () => {
    test('should warn when invalid timezone is provided and fallback to server timezone', () => {
        // Clear previous mock calls
        mockLogger.warn.mockClear();

        const result = resolveTimezone('Invalid/Timezone');

        // Should have logged a warning about invalid timezone
        expect(mockLogger.warn).toHaveBeenCalledWith(
            expect.objectContaining({
                userTimezone: 'Invalid/Timezone',
            }),
            expect.stringContaining('Invalid timezone')
        );

        // Should return a valid timezone (the server's default)
        expect(result).toBeTruthy();
        expect(typeof result).toBe('string');
    });

    test('should return valid timezone without warning when timezone is valid', () => {
        mockLogger.warn.mockClear();

        const result = resolveTimezone('America/New_York');

        // Should NOT have logged a warning
        expect(mockLogger.warn).not.toHaveBeenCalled();

        // Should return the provided timezone
        expect(result).toBe('America/New_York');
    });

    test('should return server timezone when no timezone provided', () => {
        mockLogger.warn.mockClear();

        const result = resolveTimezone();

        // Should NOT have logged a warning
        expect(mockLogger.warn).not.toHaveBeenCalled();

        // Should return a valid timezone
        expect(result).toBeTruthy();
        expect(typeof result).toBe('string');
    });
    test('returns the configured local zone rather than UTC when no user zone is provided', () => {
        const originalDefaultZone = Settings.defaultZone;
        Settings.defaultZone = 'America/New_York';

        try {
            expect(resolveTimezone()).toBe('America/New_York');
        } finally {
            Settings.defaultZone = originalDefaultZone;
        }
    });
});

describe('createTimeHeaderFormatter', () => {
    let RealDate: DateConstructor;
    const FIXED_TIME = new Date('2026-02-09T22:30:00.000Z');

    beforeEach(() => {
        RealDate = globalThis.Date;

        // Mock Date constructor to return fixed time
        const DateMock = function(this: Date | undefined, ...args: unknown[]): Date | string {
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- DateMock must support both constructor and function calls like Date
            if(new.target) {
                if(args.length === 0) {
                    return FIXED_TIME;
                }
                return Reflect.construct(RealDate, args) as Date;
            } else {
                return FIXED_TIME.toString();
            }
        };
        DateMock.prototype = RealDate.prototype;
        Object.setPrototypeOf(DateMock, RealDate);
        DateMock.now = () => FIXED_TIME.getTime();
        DateMock.parse = RealDate.parse;
        DateMock.UTC = RealDate.UTC;

        globalThis.Date = DateMock as DateConstructor;
    });

    afterEach(() => {
        globalThis.Date = RealDate;
    });

    // `selfLabel` is deliberately NOT 'Izzy' anywhere in this describe block (the exact-output,
    // Izzy-labelled tests for the product's bound instance live in
    // tests/unit/agent/time-header.test.ts) — a mutant that reverts the factory to a hard-coded
    // 'Izzy' label would still pass every one of THOSE tests, so only an arbitrary label here
    // can catch it.
    const ARBITRARY_LABEL = 'TestBot';

    test('stamps the self-timezone line with the given selfLabel, not a hard-coded one', () => {
        const formatTimeHeader = createTimeHeaderFormatter({ selfLabel: ARBITRARY_LABEL });
        const result = formatTimeHeader();
        const lines = result.split('\n');

        expect(lines[0]).toBe('## Current Time');
        expect(lines[1]).toStartWith('- UTC: 2026-02-09T22:30:00.000Z (');
        expect(lines[2]).toStartWith(`- ${ARBITRARY_LABEL}: `);
        expect(lines[2]).toContain(resolveTimezone());
        expect(lines).toHaveLength(3);
        expect(result).not.toContain('Izzy');
    });

    test('two independently-built formatters use their own selfLabel', () => {
        const first = createTimeHeaderFormatter({ selfLabel: 'Alpha' });
        const second = createTimeHeaderFormatter({ selfLabel: 'Beta' });

        expect(first()).toContain('- Alpha: ');
        expect(first()).not.toContain('- Beta: ');
        expect(second()).toContain('- Beta: ');
        expect(second()).not.toContain('- Alpha: ');
    });

    test('should omit User line when userTimezone equals server timezone', () => {
        const formatTimeHeader = createTimeHeaderFormatter({ selfLabel: ARBITRARY_LABEL });
        const serverTz = resolveTimezone();
        const result = formatTimeHeader(serverTz);
        const lines = result.split('\n');

        expect(lines).toHaveLength(3);
        expect(lines.some(l => l.startsWith('- User:'))).toBe(false);
    });

    test('should include User line when userTimezone differs from server timezone', () => {
        const formatTimeHeader = createTimeHeaderFormatter({ selfLabel: ARBITRARY_LABEL });
        const serverTz = resolveTimezone();
        // Pick a timezone that's definitely different from the server
        const differentTz = serverTz === 'America/New_York' ? 'America/Los_Angeles' : 'America/New_York';
        const result = formatTimeHeader(differentTz);
        const lines = result.split('\n');

        expect(lines).toHaveLength(4);
        expect(lines[3]).toStartWith('- User: ');
        expect(lines[3]).toContain(differentTz);
    });

    test('should format UTC line with day of week and time of day', () => {
        const formatTimeHeader = createTimeHeaderFormatter({ selfLabel: ARBITRARY_LABEL });
        const result = formatTimeHeader();
        // 22:30 UTC is Monday night (not Sunday evening - that would be local time in PST)
        expect(result).toContain('- UTC: 2026-02-09T22:30:00.000Z (Monday night)');
    });

    test('should format the self-labelled line with local time, timezone, day of week, and time of day', () => {
        const formatTimeHeader = createTimeHeaderFormatter({ selfLabel: ARBITRARY_LABEL });
        const result = formatTimeHeader();
        const lines = result.split('\n');
        const selfLine = lines[2];

        expect(selfLine).toStartWith(`- ${ARBITRARY_LABEL}: `);
        expect(selfLine).toContain(resolveTimezone());
        // Should contain day of week (one of the seven days)
        expect(selfLine).toMatch(/\((?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday) (?:morning|afternoon|evening|night)\)/);
    });

    test('derives the self-labelled line\'s day and time from the captured UTC context', () => {
        const formatTimeHeader = createTimeHeaderFormatter({ selfLabel: ARBITRARY_LABEL });
        const originalTimezone = process.env.TZ;
        process.env.TZ = 'UTC';
        let noArgCalls = 0;
        const laterTime = new RealDate('2026-02-10T12:30:00.000Z');
        const DateMock = function(this: Date | undefined, ...args: unknown[]): Date | string {
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- DateMock must support both constructor and function calls like Date
            if(new.target) {
                if(args.length === 0) {
                    noArgCalls++;
                    return noArgCalls === 1 ? FIXED_TIME : laterTime;
                }
                return Reflect.construct(RealDate, args) as Date;
            }
            return FIXED_TIME.toString();
        };
        DateMock.prototype = RealDate.prototype;
        Object.setPrototypeOf(DateMock, RealDate);
        DateMock.now = () => FIXED_TIME.getTime();
        DateMock.parse = RealDate.parse;
        DateMock.UTC = RealDate.UTC;
        globalThis.Date = DateMock as DateConstructor;

        try {
            const result = formatTimeHeader('Pacific/Kiritimati');
            expect(result).toContain(`- ${ARBITRARY_LABEL}: 2026-02-09T22:30:00 UTC (Monday night)`);
        } finally {
            if(originalTimezone === undefined) {
                delete process.env.TZ;
            } else {
                process.env.TZ = originalTimezone;
            }
        }
    });

    test('gives the self-labelled line its own time-of-day bucket, distinct from the user\'s', () => {
        const formatTimeHeader = createTimeHeaderFormatter({ selfLabel: ARBITRARY_LABEL });
        const originalTimezone = process.env.TZ;
        process.env.TZ = 'UTC';

        try {
            // FIXED_TIME is 2026-02-09T22:30:00.000Z. The self zone (forced to UTC via TZ) sees
            // hour 22 -> 'night'. America/Los_Angeles is fixed at UTC-8 in tests/setup.ts's
            // Intl.DateTimeFormat mock (no DST), so it sees hour (22 - 8) = 14 -> 'afternoon'.
            // The two zones land in different getTimeOfDay buckets so a mix-up between the
            // self timezone and userTimezone in the formatter is observable.
            const result = formatTimeHeader('America/Los_Angeles');
            const lines = result.split('\n');

            expect(lines[2]).toStartWith(`- ${ARBITRARY_LABEL}: `);
            expect(lines[2]).toContain('UTC');
            expect(lines[2]).toContain('night');

            expect(lines[3]).toStartWith('- User: ');
            expect(lines[3]).toContain('America/Los_Angeles');
            expect(lines[3]).toContain('afternoon');
        } finally {
            if(originalTimezone === undefined) {
                delete process.env.TZ;
            } else {
                process.env.TZ = originalTimezone;
            }
        }
    });

    test('formats the self-labelled and user lines each in their own zone, apart from UTC', () => {
        const formatTimeHeader = createTimeHeaderFormatter({ selfLabel: ARBITRARY_LABEL });
        const originalDefaultZone = Settings.defaultZone;
        Settings.defaultZone = 'Asia/Tokyo';

        try {
            // FIXED_TIME is 2026-02-09T22:30:00Z: Monday night in UTC, Tuesday 07:30 morning in
            // Tokyo (+9), Monday 14:30 afternoon in Los Angeles (-8, as the Intl mock in tests/setup.ts has it).
            expect(formatTimeHeader('America/Los_Angeles').split('\n')).toEqual([
                '## Current Time',
                '- UTC: 2026-02-09T22:30:00.000Z (Monday night)',
                `- ${ARBITRARY_LABEL}: 2026-02-10T07:30:00 Asia/Tokyo (Tuesday morning)`,
                '- User: 2026-02-09T14:30:00 America/Los_Angeles (Monday afternoon)',
            ]);
        } finally {
            Settings.defaultZone = originalDefaultZone;
        }
    });

    test('should format User line with local time, timezone, day of week, and time of day when different from server', () => {
        const formatTimeHeader = createTimeHeaderFormatter({ selfLabel: ARBITRARY_LABEL });
        const serverTz = resolveTimezone();
        const differentTz = serverTz === 'Europe/London' ? 'America/New_York' : 'Europe/London';
        const result = formatTimeHeader(differentTz);
        const lines = result.split('\n');
        const userLine = lines[3];

        expect(userLine).toStartWith('- User: ');
        expect(userLine).toContain(differentTz);
        // Should contain day of week and time of day
        expect(userLine).toMatch(/\((?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday) (?:morning|afternoon|evening|night)\)/);
    });
});

describe('time defaults', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    test('uses the current clock when no memory timestamp reference time is provided', () => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date('2026-02-09T22:30:00.000Z'));
        expect(formatMemoryTimestamp('2026-02-09T20:30:00.000Z')).toBe('(2 hours ago, 2026-02-09T20:30:00.000Z)');
    });
});
