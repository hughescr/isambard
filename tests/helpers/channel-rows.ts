/**
 * Writes rows of the channel registry for tests that need a stored channel in a certain state.
 * Production has no whole-record write: it stores new channels, mutes, and gives roles, each alone.
 *
 * @module tests/helpers/channel-rows
 */
import type { Database } from 'bun:sqlite';
import type { StoredChannel } from '@/integrations/discord/channel-registry/types';

/** Stores a channel exactly as given, in place of the row that it may have. */
export function writeChannel(db: Database, { channelId, guildId, isMuted, isWellKnown, createdAt, updatedAt }: StoredChannel & { createdAt: string, updatedAt: string }): void {
    db.query(`
        INSERT OR REPLACE INTO discord_channels (channel_id, scope, is_muted, well_known, created_at, updated_at)
        VALUES ($channelId, $guildId, $isMuted, $wellKnown, $createdAt, $updatedAt)
    `).run({ channelId, guildId, isMuted: isMuted ? 1 : 0, wellKnown: isWellKnown ?? null, createdAt, updatedAt });
}
