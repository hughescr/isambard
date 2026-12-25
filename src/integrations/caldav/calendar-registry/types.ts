import { z } from 'zod';

// Branded type for CalendarServerId
const calendarServerIdSchema = z
    .string()
    .check(z.uuid({ error: 'Calendar server ID must be a valid UUID' }))
    .brand<'CalendarServerId'>();

type CalendarServerId = z.infer<typeof calendarServerIdSchema>;

export function createCalendarServerId(id: string): CalendarServerId {
    return calendarServerIdSchema.parse(id);
}

export function isCalendarServerId(value: unknown): value is CalendarServerId {
    return calendarServerIdSchema.safeParse(value).success;
}

/**
 * `url` without a user name and password in it. A text that holds neither, or that is not an
 * absolute URL (most calendar paths), comes back as it is.
 */
export function withoutUrlCredentials(url: string): string {
    const parsed = URL.parse(url);
    if(parsed === null || (parsed.username === '' && parsed.password === '')) {
        return url;
    }
    parsed.username = '';
    parsed.password = '';
    return parsed.href;
}

/** Whether a new CalDAV server may have this URL: http or https, without a user name or password, because a server URL is stored, logged and shown as plain text. */
export function isAcceptableServerUrl(url: string): boolean {
    const protocol = URL.parse(url)?.protocol;
    return (protocol === 'https:' || protocol === 'http:') && withoutUrlCredentials(url) === url;
}

// Calendar entry within a server
export const calendarEntrySchema = z.object({
    calendarPath: z.string().min(1),
    label:        z.string().min(1),
});

// Server entry with credentials and calendars
export const calendarServerEntrySchema = z.object({
    serverId:    calendarServerIdSchema,
    description: z.string().min(1),
    serverUrl:   z.url(),
    username:    z.string().min(1),
    password:    z.string().min(1),
    calendars:   z.array(calendarEntrySchema).min(1),
});

export type CalendarServerEntry = z.infer<typeof calendarServerEntrySchema>;

/**
 * Who a registry record belongs to: one user, or every user (shared/public calendars). The
 * persisted form lives in the key generator: the record's PK encodes the scope and is authoritative.
 */
export const calendarRegistryScopeSchema = z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('personal'), userId: z.string().min(1) }),
    z.strictObject({ kind: z.literal('shared') }),
]);
export type CalendarRegistryScope = z.infer<typeof calendarRegistryScopeSchema>;

// Full registry record for either scope
export const calendarRegistryRecordSchema = z.object({
    scope:     calendarRegistryScopeSchema,
    servers:   z.array(calendarServerEntrySchema),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
});

export type CalendarRegistryRecord = z.infer<typeof calendarRegistryRecordSchema>;
