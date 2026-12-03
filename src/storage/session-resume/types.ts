import { z } from 'zod';

/**
 * SessionId is a branded type representing a Claude Agent SDK session UUID.
 */
export const sessionIdSchema = z
    .string()
    .check(z.uuid({ error: 'Session ID must be a valid UUID' }))
    .brand<'SessionId'>();

export type SessionId = z.infer<typeof sessionIdSchema>;

/**
 * Creates a validated SessionId from a string.
 * @throws {z.ZodError} If the session ID is invalid
 */
export function createSessionId(id: string): SessionId {
    return sessionIdSchema.parse(id);
}

/**
 * Type guard to check if a value is a valid SessionId.
 */
export function isSessionId(value: unknown): value is SessionId {
    const result = sessionIdSchema.safeParse(value);
    return result.success;
}

/**
 * Validates a persisted session-resume record before trusting it. A malformed row (bad UUID,
 * missing fields, corrupt timestamp) is treated as "no stored session" rather than thrown —
 * this backs the boot-time resume lookup, which must always degrade to a fresh session. `PK` and
 * `SK` are the legacy record's key fields, which the migration tool checks; the store itself
 * validates only the session id and the time.
 */
export const sessionResumeItemSchema = z.object({
    PK:        z.string(),
    SK:        z.string(),
    sessionId: sessionIdSchema,
    updatedAt: z.iso.datetime(),
});
