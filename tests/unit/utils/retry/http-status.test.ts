import { describe, expect, it } from 'bun:test';
import { isTemporaryHttpStatus } from '@/utils/retry/classifier';

describe('isTemporaryHttpStatus', () => {
    it.each([429, 500, 502, 503, 504, 529, 599])('is true for %s', (status) => {
        expect(isTemporaryHttpStatus(status)).toBe(true);
    });

    it.each([200, 301, 399, 400, 404, 428, 430, 499, 600, 50, 1429, 4290, 1500, 5000, undefined])('is false for %s', (status) => {
        expect(isTemporaryHttpStatus(status)).toBe(false);
    });
});
