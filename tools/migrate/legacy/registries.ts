/**
 * Legacy readers for the registry rows of the DynamoDB table (#155 migration): the CalDAV calendar
 * registry and the Discord channel registry. Each reader recognises its key shape, checks that the
 * key and the body agree, and decodes the body with the schema the production code validated it
 * with. They never write and never touch AWS. None of these rows carries a `TTL`. A row that cannot
 * be represented faithfully stops the migration (`invalidRow`, or the schema's own `ZodError`), it
 * is never skipped. Failure reasons are fixed text: they never carry a user, a channel or any
 * stored value.
 *
 * @module tools/migrate/legacy/registries
 */
import { z } from 'zod';
import { invalidRow, type LegacyKeys } from './shared';
import { calendarRegistryRecordSchema, calendarRegistryScopeSchema, type CalendarRegistryRecord } from '@/integrations/caldav/calendar-registry/types';
import { channelStorageRecordSchema, type WellKnownChannel } from '@/integrations/discord/channel-registry/types';

const CALENDAR_PREFIX   = 'CALCAL#';
const CALENDARS_KEY     = 'CALENDARS';
/** The persisted form of the shared scope: its key suffix. */
const SHARED_SCOPE      = 'SHARED';
const CHANNEL_PREFIX    = 'CHANNEL#';
const METADATA_KEY      = 'METADATA';
const GUILD_PREFIX      = 'GUILD#';
const WELL_KNOWN_PREFIX = 'WELLKNOWN#';
const WELL_KNOWN_SORT   = 'CHANNEL';

/** One Discord channel record: what the table kept, with the scope and role named as the new columns are. */
export interface LegacyDiscordChannel {
    readonly channelId:  string
    /** The guild id, or `DM`. */
    readonly scope:      string
    readonly isMuted:    boolean
    /** Absent when the channel holds no role. */
    readonly wellKnown?: WellKnownChannel
    readonly createdAt:  string
    readonly updatedAt:  string
}

const channelRowSchema = channelStorageRecordSchema.extend({
    // Rows older than the secondary indexes carry none; the index keys are not data.
    GSI1PK: z.string().optional(),
    GSI2PK: z.string().optional(),
    GSI2SK: z.string().optional(),
});

function readCalendar(keys: LegacyKeys, value: Record<string, unknown>): CalendarRegistryRecord {
    const owner = keys.PK.slice(CALENDAR_PREFIX.length);
    if(owner === '') {
        return invalidRow('calendar key has no owner');
    }
    // The key is authoritative, as in the production reader: a stored `scope` or an old row's
    // `userId` attribute is replaced or dropped, and the record reads back the same either way.
    const scope = calendarRegistryScopeSchema.parse(owner === SHARED_SCOPE ? { kind: 'shared' } : { kind: 'personal', userId: owner });
    return calendarRegistryRecordSchema.parse({ ...value, scope });
}

function readDiscordChannel(keys: LegacyKeys, value: Record<string, unknown>): LegacyDiscordChannel {
    const channelId = keys.PK.slice(CHANNEL_PREFIX.length);
    if(channelId === '') {
        return invalidRow('channel key has no channel');
    }
    const { GSI1PK, GSI2PK, GSI2SK, ...row } = channelRowSchema.parse(value);
    if(row.channelId !== channelId) {
        return invalidRow('channel differs from its key');
    }
    if(GSI1PK !== undefined && GSI1PK !== `${GUILD_PREFIX}${row.guildId}`) {
        return invalidRow('channel scope index differs from its scope');
    }
    // A role is found through its index keys, so a role without them (or keys without a role) read differently before and after.
    const roleKeys: (string | undefined)[] = row.isWellKnown === undefined ? [] : [`${WELL_KNOWN_PREFIX}${row.isWellKnown}`, WELL_KNOWN_SORT];
    if(GSI2PK !== roleKeys[0] || GSI2SK !== roleKeys[1]) {
        return invalidRow('channel role index differs from its role');
    }
    return {
        channelId,
        scope:     row.guildId,
        isMuted:   row.isMuted,
        ...row.isWellKnown === undefined ? {} : { wellKnown: row.isWellKnown },
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
    };
}

/** Readers for the registry rows. None of these rows carries a TTL. */
export const registryReaders = [
    {
        kind:    'calendar',
        matches: (keys: LegacyKeys): boolean => keys.PK.startsWith(CALENDAR_PREFIX) && keys.SK === CALENDARS_KEY,
        read:    readCalendar,
    },
    {
        kind:    'discordChannel',
        matches: (keys: LegacyKeys): boolean => keys.PK.startsWith(CHANNEL_PREFIX) && keys.SK === METADATA_KEY,
        read:    readDiscordChannel,
    },
] as const;
