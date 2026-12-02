import { z } from 'zod';
import type { Expectation, Source } from './model';
import { channelIdSchema, guildIdSchema } from '@/config';
import { InvariantViolationError } from '@/errors';

// Mirror the legacy channel storage schema, not the hydrated Discord metadata shape.
const discordChannelFields = z.strictObject({
    channelId:   channelIdSchema,
    guildId:     z.union([guildIdSchema, z.literal('DM')]),
    isMuted:     z.boolean().default(false),
    isWellKnown: z.enum(['general', 'catch-up', 'perch-time', 'fallback']).optional(),
    createdAt:   z.iso.datetime(),
    updatedAt:   z.iso.datetime(),
});

/** Compare one channel's stored scope, flags, role and timestamps. */
export function discordChannel(source: Source): Expectation {
    const { PK: _pk, SK: _sk, GSI1PK: _guild, GSI1SK: _member, GSI2PK: _known, GSI2SK: _channel, ...fields } = source.fields;
    const item = discordChannelFields.parse(fields);
    if(source.PK !== `CHANNEL#${item.channelId}` || source.SK !== 'METADATA') {
        throw new InvariantViolationError('verify.discordChannel', 'Discord channel key disagrees with channel identity');
    }
    return {
        rows: [{
            table:  'discord_channels',
            values: {
                channel_id: item.channelId,
                scope:      item.guildId,
                is_muted:   item.isMuted ? 1 : 0,
                well_known: item.isWellKnown ?? null,
                created_at: item.createdAt,
                updated_at: item.updatedAt,
            },
        }],
    };
}
