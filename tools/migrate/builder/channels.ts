/**
 * Discord channels (#155, design §5.4, §8.2 step 4): one row per channel. The mute flag is 0 or 1;
 * the well-known role is NULL when the channel holds none. Two channels holding one role fail on
 * the unique index and stop the build (the preflight names them first).
 *
 * @module tools/migrate/builder/channels
 */
import type { LiveRows } from '../cutoff';
import { insert, type BuildContext } from './insert';

export function writeChannels(context: BuildContext, rows: LiveRows['discordChannel']): void {
    for(const row of rows) {
        const { channelId, scope, isMuted, wellKnown, createdAt, updatedAt } = row.value;
        insert(context, 'discord_channels', row, {
            channel_id: channelId,
            scope,
            is_muted:   Number(isMuted),
            well_known: wellKnown ?? null,
            created_at: createdAt,
            updated_at: updatedAt,
        });
    }
}
