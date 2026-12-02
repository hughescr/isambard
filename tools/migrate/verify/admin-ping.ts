import { z } from 'zod';
import { InvalidSource, type Expectation, type Source } from './model';
import { discordSnowflakeSchema } from '@/config';
import { epochSecondsSchema } from '@/storage';

const actionIdSchema = z.uuid();
const sourceSchema = z.strictObject({
    message: z.strictObject({ channelId: discordSnowflakeSchema, messageId: discordSnowflakeSchema }).optional(),
    TTL:     epochSecondsSchema,
});

/** Derive the independent admin ping record; its action ID is present only in the sort key. */
export function adminPing(source: Source): Expectation {
    if(source.PK !== 'APPROVAL#ADMIN_PING' || !source.SK.startsWith('SAGA#')) {
        throw new InvalidSource();
    }
    const id = actionIdSchema.parse(source.SK.slice('SAGA#'.length));
    const { PK: _pk, SK: _sk, ...fields } = source.fields;
    const { message, TTL } = sourceSchema.parse(fields);
    return {
        expiresAt: TTL,
        rows:      [{
            table:  'approved_action_admin_pings',
            values: { action_id: id, channel_id: message?.channelId ?? null, message_id: message?.messageId ?? null, expires_at: TTL },
        }],
    };
}
