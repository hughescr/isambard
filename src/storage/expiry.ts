/**
 * Row expiry in epoch seconds: the `expires_at` column of the SQLite tables (#155) and, until the
 * DynamoDB backends are removed, DynamoDB's `TTL` attribute. The one definition; the old
 * locations (`repositories/types.ts`, `DynamoTableAccess.expiresAt`) delegate here.
 */
import { z } from 'zod';

/**
 * EpochSeconds is a branded type representing a Unix timestamp in whole seconds. Every other
 * timestamp in this codebase is epoch-milliseconds or ISO text; this brand exists so a millisecond
 * value can never be silently assigned where an expiry in seconds is expected.
 */
export const epochSecondsSchema = z.number().int().nonnegative().brand<'EpochSeconds'>();

export type EpochSeconds = z.infer<typeof epochSecondsSchema>;

/**
 * Creates a validated EpochSeconds from a number.
 * @throws {z.ZodError} If the value is not a non-negative integer
 */
export function createEpochSeconds(seconds: number): EpochSeconds {
    return epochSecondsSchema.parse(seconds);
}

/**
 * Type guard to check if a value is a valid EpochSeconds.
 */
export function isEpochSeconds(value: unknown): value is EpochSeconds {
    const result = epochSecondsSchema.safeParse(value);
    return result.success;
}

/**
 * The expiry (epoch seconds, floored) of a row that should expire `duration` after `base`. `base`
 * may be a `Date` or an epoch-millisecond number (e.g. `Date.now()`, or a persisted row's
 * `createdAt` to recompute the original expiry).
 */
export function expiresAt(base: Date | number, duration: { days?: number, hours?: number }): EpochSeconds {
    const baseMs = base instanceof Date ? base.getTime() : base;
    const seconds = Math.floor(baseMs / 1000) + (duration.days ?? 0) * 86_400 + (duration.hours ?? 0) * 3600;
    return epochSecondsSchema.parse(seconds);
}
