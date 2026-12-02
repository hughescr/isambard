import type { Database } from 'bun:sqlite';
import { logger } from '@hughescr/logger';
import type { ChannelId, ChannelScope } from '../types';
import { channelStorageRecordSchema, type ChannelStorageRecord, WELL_KNOWN_CHANNELS, type WellKnownChannel } from './types';
import { ItemNotFoundError, ValidationError } from '@/errors';
import { immediateTransaction } from '@/storage';

interface ChannelRow {
    channelId: string
    guildId:   string
    isMuted:   number
    wellKnown: string | null
    createdAt: string
    updatedAt: string
}

const SELECT_CHANNELS = `
    SELECT channel_id AS channelId, scope AS guildId, is_muted AS isMuted,
           well_known AS wellKnown, created_at AS createdAt, updated_at AS updatedAt
    FROM discord_channels
`;

function decodeChannel(row: ChannelRow): ChannelStorageRecord | null {
    const parsed = channelStorageRecordSchema.safeParse({
        channelId: row.channelId,
        guildId:   row.guildId,
        isMuted:   row.isMuted === 1,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        ...(row.wellKnown === null ? {} : { isWellKnown: row.wellKnown }),
    });
    if(!parsed.success) {
        logger.warn({ channelId: row.channelId, issues: parsed.error.issues }, 'SqliteChannelRegistryBackend: stored row failed validation');
        return null;
    }
    return parsed.data;
}

/** Stores Izzy-specific Discord channel metadata in SQLite. */
export class SqliteChannelRegistryBackend {
    constructor(
        private readonly db:  Database,
        private readonly now: () => Date = () => new Date()
    ) {}

    async upsertChannel(record: ChannelStorageRecord): Promise<void> {
        const result = channelStorageRecordSchema.safeParse(record);
        if(!result.success) {
            throw new ValidationError(result.error.issues);
        }

        const { channelId, guildId, isMuted, isWellKnown, createdAt, updatedAt } = result.data;
        immediateTransaction(this.db, () => {
            if(isWellKnown !== undefined) {
                this.#clearPreviousHolder(channelId, isWellKnown, updatedAt);
            }
            this.db.query(`
                INSERT INTO discord_channels (channel_id, scope, is_muted, well_known, created_at, updated_at)
                VALUES ($channelId, $guildId, $isMuted, $wellKnown, $createdAt, $updatedAt)
                ON CONFLICT (channel_id) DO UPDATE SET scope = excluded.scope,
                    is_muted = excluded.is_muted, well_known = excluded.well_known, updated_at = excluded.updated_at
            `).run({ channelId, guildId, isMuted: isMuted ? 1 : 0, wellKnown: isWellKnown ?? null, createdAt, updatedAt });
        });
    }

    async getChannel(channelId: ChannelId): Promise<ChannelStorageRecord | null> {
        const row = this.db.query<ChannelRow, { channelId: string }>(`${SELECT_CHANNELS} WHERE channel_id = $channelId`).get({ channelId });
        return row === null ? null : decodeChannel(row);
    }

    async getChannelsByScope(scope: ChannelScope): Promise<ChannelStorageRecord[]> {
        const rows = this.db.query<ChannelRow, { scope: string }>(`${SELECT_CHANNELS} WHERE scope = $scope ORDER BY channel_id`).all({ scope });
        return rows.map(row => decodeChannel(row)).filter(row => row !== null);
    }

    async getWellKnownChannel(type: WellKnownChannel): Promise<ChannelStorageRecord | null> {
        const row = this.db.query<ChannelRow, { type: string }>(`${SELECT_CHANNELS} WHERE well_known = $type`).get({ type });
        return row === null ? null : decodeChannel(row);
    }

    async getAllWellKnownChannels(): Promise<ChannelStorageRecord[]> {
        const rows = this.db.query<ChannelRow, []>(`${SELECT_CHANNELS} WHERE well_known IS NOT NULL`).all();
        const byRole = new Map(rows.map(row => [row.wellKnown, row]));
        return WELL_KNOWN_CHANNELS.flatMap((role) => {
            const row = byRole.get(role);
            const record = row === undefined ? null : decodeChannel(row);
            return record === null ? [] : [record];
        });
    }

    async muteChannel(channelId: ChannelId): Promise<void> {
        this.#setMuted(channelId, 1);
    }

    async unmuteChannel(channelId: ChannelId): Promise<void> {
        this.#setMuted(channelId, 0);
    }

    async markAsWellKnown(channelId: ChannelId, type: WellKnownChannel): Promise<void> {
        this.#setWellKnown(channelId, type);
    }

    async unmarkAsWellKnown(channelId: ChannelId): Promise<void> {
        this.#setWellKnown(channelId, null);
    }

    async deleteChannel(channelId: ChannelId): Promise<void> {
        immediateTransaction(this.db, () => {
            this.db.query('DELETE FROM discord_channels WHERE channel_id = $channelId').run({ channelId });
        });
    }

    #setMuted(channelId: ChannelId, isMuted: 0 | 1): void {
        immediateTransaction(this.db, () => {
            const { changes } = this.db.query(`
                UPDATE discord_channels SET is_muted = $isMuted, updated_at = $updatedAt WHERE channel_id = $channelId
            `).run({ channelId, isMuted, updatedAt: this.now().toISOString() });
            if(changes === 0) {
                throw new ItemNotFoundError(channelId);
            }
        });
    }

    #setWellKnown(channelId: ChannelId, wellKnown: WellKnownChannel | null): void {
        immediateTransaction(this.db, () => {
            const updatedAt = this.now().toISOString();
            if(wellKnown !== null) {
                this.#clearPreviousHolder(channelId, wellKnown, updatedAt);
            }
            const { changes } = this.db.query(`
                UPDATE discord_channels SET well_known = $wellKnown, updated_at = $updatedAt WHERE channel_id = $channelId
            `).run({ channelId, wellKnown, updatedAt });
            if(changes === 0) {
                throw new ItemNotFoundError(channelId);
            }
        });
    }

    #clearPreviousHolder(channelId: ChannelId, wellKnown: WellKnownChannel, updatedAt: string): void {
        this.db.query(`
            UPDATE discord_channels SET well_known = NULL, updated_at = $updatedAt
            WHERE well_known = $wellKnown AND channel_id <> $channelId
        `).run({ channelId, wellKnown, updatedAt });
    }
}
