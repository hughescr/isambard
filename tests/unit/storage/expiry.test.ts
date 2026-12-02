import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import * as storage from '@/storage';
import { createEpochSeconds, epochSecondsSchema, expiresAt, isEpochSeconds } from '@/storage/expiry';
import * as repositoryTypes from '@/storage/repositories/types';

describe('storage/expiry', () => {
    test('is the one definition: the repository types and the storage barrel re-export it', () => {
        expect(repositoryTypes.epochSecondsSchema).toBe(epochSecondsSchema);
        expect(repositoryTypes.createEpochSeconds).toBe(createEpochSeconds);
        expect(repositoryTypes.isEpochSeconds).toBe(isEpochSeconds);
        expect(storage.epochSecondsSchema).toBe(epochSecondsSchema);
        expect(storage.createEpochSeconds).toBe(createEpochSeconds);
        expect(storage.isEpochSeconds).toBe(isEpochSeconds);
        expect(storage.expiresAt).toBe(expiresAt);
    });

    test('epochSecondsSchema accepts zero and positive integers only', () => {
        expect(epochSecondsSchema.safeParse(0).success).toBe(true);
        expect(epochSecondsSchema.safeParse(2_147_483_647).success).toBe(true);
        expect(epochSecondsSchema.safeParse(-1).success).toBe(false);
        expect(epochSecondsSchema.safeParse(1.5).success).toBe(false);
    });

    test('createEpochSeconds brands a valid value and throws a ZodError otherwise', () => {
        expect(createEpochSeconds(1_700_000_000)).toBe(epochSecondsSchema.parse(1_700_000_000));
        expect(() => createEpochSeconds(-1)).toThrow(z.ZodError);
    });

    test('isEpochSeconds tells valid from invalid', () => {
        expect(isEpochSeconds(1_700_000_000)).toBe(true);
        expect(isEpochSeconds(-1)).toBe(false);
        expect(isEpochSeconds('1700000000')).toBe(false);
    });

    describe('expiresAt', () => {
        const base = new Date('2024-01-01T00:00:00.000Z');

        test('adds days * 86400 to a Date base in seconds', () => {
            expect(expiresAt(base, { days: 30 })).toBe(createEpochSeconds(1_704_067_200 + 30 * 86_400));
        });

        test('adds hours * 3600', () => {
            expect(expiresAt(base, { hours: 24 })).toBe(createEpochSeconds(1_704_067_200 + 24 * 3600));
        });

        test('combines days and hours', () => {
            expect(expiresAt(base, { days: 1, hours: 12 })).toBe(createEpochSeconds(1_704_067_200 + 86_400 + 12 * 3600));
        });

        test('an empty duration returns the base in seconds', () => {
            expect(expiresAt(base, {})).toBe(createEpochSeconds(1_704_067_200));
        });

        test('floors an epoch-millisecond number base', () => {
            expect(expiresAt(1_700_000_000_999, { days: 1 })).toBe(createEpochSeconds(1_700_086_400));
            expect(expiresAt(1_704_067_200_000, { hours: 1 })).toBe(createEpochSeconds(1_704_067_200 + 3600));
        });
    });
});
