import type { Database } from 'bun:sqlite';
import type { ChannelId, ChannelScope, GuildId } from '../types';
import type { StoredChannel, WellKnownChannel } from './types';
import { ItemNotFoundError } from '@/errors';
import { immediateTransaction } from '@/storage';

interface ChannelRow {
    channelId: ChannelId
    guildId:   ChannelScope
    isMuted:   number
    wellKnown: WellKnownChannel | null
}

/**
 * Stores the settings, the role and the scope of each Discord channel in SQLite. Every read is a
 * local query, so nothing needs a copy of a setting. A read takes only the columns that it needs: a
 * row that is damaged elsewhere still has its mute setting.
 */
export class ChannelRegistryBackend {
    constructor(
        private readonly db:  Database,
        private readonly now: () => Date = () => new Date()
    ) {}

    /**
     * Stores the channels of one scope that are not stored yet, unmuted and without a role. A stored
     * channel keeps its settings; only a wrong scope is corrected.
     * @returns How many channels were new
     */
    storeChannels(scope: ChannelScope, channelIds: readonly ChannelId[]): number {
        const now = this.now().toISOString();
        return immediateTransaction(this.db, () => {
            const move = this.db.query('UPDATE discord_channels SET scope = $scope, updated_at = $now WHERE channel_id = $channelId AND scope <> $scope');
            const add = this.db.query(`
                INSERT INTO discord_channels (channel_id, scope, is_muted, well_known, created_at, updated_at)
                VALUES ($channelId, $scope, 0, NULL, $now, $now)
                ON CONFLICT (channel_id) DO NOTHING
            `);
            let added = 0;
            for(const channelId of channelIds) {
                move.run({ channelId, scope, now });
                added += add.run({ channelId, scope, now }).changes;
            }
            return added;
        });
    }

    /**
     * Gives a channel a well-known role, creating the channel when it is absent (unmuted, created
     * now). An existing channel keeps its mute flag and creation time. The role's previous holder
     * loses it in the same transaction, which is rolled back if the channel cannot be written.
     * This is what the admin script uses to pre-register a channel before Izzy has seen it.
     */
    async assignWellKnownChannel(channelId: ChannelId, guildId: ChannelScope, wellKnown: WellKnownChannel): Promise<void> {
        const now = this.now().toISOString();
        immediateTransaction(this.db, () => {
            this.db.query(`
                UPDATE discord_channels SET well_known = NULL, updated_at = $now
                WHERE well_known = $wellKnown AND channel_id <> $channelId
            `).run({ channelId, wellKnown, now });
            this.db.query(`
                INSERT INTO discord_channels (channel_id, scope, is_muted, well_known, created_at, updated_at)
                VALUES ($channelId, $guildId, 0, $wellKnown, $now, $now)
                ON CONFLICT (channel_id) DO UPDATE SET scope = excluded.scope,
                    well_known = excluded.well_known, updated_at = excluded.updated_at
            `).run({ channelId, guildId, wellKnown, now });
        });
    }

    /** All stored channels: those of the home server, then the direct messages, then other servers, each in the order of their ids. */
    getAllChannels(homeGuildId: GuildId): StoredChannel[] {
        const rows = this.db.query<ChannelRow, { homeGuildId: string }>(`
            SELECT channel_id AS channelId, scope AS guildId, is_muted AS isMuted, well_known AS wellKnown
            FROM discord_channels ORDER BY scope <> $homeGuildId, scope <> 'DM', channel_id
        `).all({ homeGuildId });
        return rows.map(({ channelId, guildId, isMuted, wellKnown }) => ({
            channelId,
            guildId,
            // Stryker disable next-line LlmComparison: is_muted is INTEGER NOT NULL CHECK (is_muted IN (0,1)), and the app never opens its database with safeIntegers, so the value is only ever the number 0 or 1, and === 1 and >= 1 are the same.
            isMuted:     isMuted === 1,
            isWellKnown: wellKnown ?? undefined,
        }));
    }

    /** The ids of the stored channels of one scope, in order. */
    channelIdsInScope(scope: ChannelScope): ChannelId[] {
        return this.db.query<{ channelId: ChannelId }, { scope: string }>('SELECT channel_id AS channelId FROM discord_channels WHERE scope = $scope ORDER BY channel_id')
            .all({ scope }).map(({ channelId }) => channelId);
    }

    /** The id of the channel that holds a role. */
    wellKnownChannelId(type: WellKnownChannel): ChannelId | undefined {
        return this.db.query<{ channelId: ChannelId }, { type: string }>('SELECT channel_id AS channelId FROM discord_channels WHERE well_known = $type').get({ type })?.channelId;
    }

    /** Whether the channel is stored as muted. */
    isChannelMuted(channelId: ChannelId): boolean {
        return this.db.query('SELECT 1 FROM discord_channels WHERE channel_id = $channelId AND is_muted = 1').get({ channelId }) !== null;
    }

    /**
     * Mutes a channel, and creates it when it is absent (in `scope`, created now): it is then muted
     * before any other code can see it. An existing channel keeps its scope, role and creation time.
     */
    ensureMuted(channelId: ChannelId, scope: ChannelScope): void {
        const now = this.now().toISOString();
        immediateTransaction(this.db, () => {
            this.db.query(`
                INSERT INTO discord_channels (channel_id, scope, is_muted, well_known, created_at, updated_at)
                VALUES ($channelId, $scope, 1, NULL, $now, $now)
                ON CONFLICT (channel_id) DO UPDATE SET is_muted = 1, updated_at = excluded.updated_at
            `).run({ channelId, scope, now });
        });
    }

    /**
     * Mutes or unmutes a stored channel.
     * @throws {ItemNotFoundError} If the channel is not stored
     */
    setMuted(channelId: ChannelId, isMuted: boolean): void {
        immediateTransaction(this.db, () => {
            const { changes } = this.db.query(`
                UPDATE discord_channels SET is_muted = $isMuted, updated_at = $updatedAt WHERE channel_id = $channelId
            `).run({ channelId, isMuted, updatedAt: this.now().toISOString() });
            if(changes === 0) {
                throw new ItemNotFoundError(channelId);
            }
        });
    }

    /** Deletes a channel with its settings; an absent one is no error. */
    deleteChannel(channelId: ChannelId): void {
        immediateTransaction(this.db, () => {
            this.db.query('DELETE FROM discord_channels WHERE channel_id = $channelId').run({ channelId });
        });
    }
}
