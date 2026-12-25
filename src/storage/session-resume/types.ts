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
 * Validates a persisted session-resume record before trusting it. A malformed row (bad UUID,
 * missing fields, corrupt timestamp) is treated as "no stored session" rather than thrown —
 * this backs the boot-time resume lookup, which must always degrade to a fresh session. The
 * store validates the session id and the time.
 */
export const sessionResumeItemSchema = z.object({
    sessionId: sessionIdSchema,
    updatedAt: z.iso.datetime(),
});
