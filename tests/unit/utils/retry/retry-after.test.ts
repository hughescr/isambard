import { describe, expect, test } from 'bun:test';
import { retryAfterDeadline } from '@/utils/retry/retry-after';

const NOW = Date.parse('2026-03-30T10:00:00.500Z');

describe('retryAfterDeadline', () => {
    test.each([
        ['whole seconds from now', '3600', NOW + 3_600_000],
        ['no wait at all', '0', NOW],
        ['an HTTP date', 'Mon, 30 Mar 2026 11:00:00 GMT', Date.parse('2026-03-30T11:00:00.000Z')],
        ['a date that starts with a number', '30 Mar 2026 11:00:00 GMT', Date.parse('2026-03-30T11:00:00.000Z')],
        ['a date that ends with a number', 'Mon, 30 Mar 2026 11:00:00 +0000', Date.parse('2026-03-30T11:00:00.000Z')],
        ['text that is neither', 'soon', undefined],
        ['seconds with a unit, which are no number', '30 parsecs', undefined],
        ['a unit before the seconds', 'x30', undefined],
        ['an empty value', '', undefined],
        ['no header', null, undefined],
    ])('reads %s', (_label, value, deadline) => {
        expect(retryAfterDeadline(value, NOW)).toBe(deadline);
    });
});
