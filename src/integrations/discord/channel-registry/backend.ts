import type { Database } from 'bun:sqlite';
import { logger } from '@hughescr/logger';
import type { ChannelId, ChannelScope } from '../types';
import { channelStorageRecordSchema, type ChannelStorageRecord, type WellKnownChannel } from './types';
import { InvariantViolationError, ItemNotFoundError, ValidationError } from '@/errors';
import { immediateTransaction } from '@/storage';

interface ChannelRow {
    channelId: string
    guildId:   string
    isMuted:   number
    wellKnown: string | null
    createdAt: string
    updatedAt: string
}

const CHANNEL_COLUMNS = `channel_id AS channelId, scope AS guildId, is_muted AS isMuted,
    well_known AS wellKnown, created_at AS createdAt, updated_at AS updatedAt`;
const SELECT_CHANNELS = `SELECT ${CHANNEL_COLUMNS} FROM discord_channels`;

/** A channel record without the role: what {@link ChannelRegistryBackend.refreshChannelMetadata} accepts. */
const channelMetadataRefreshSchema = channelStorageRecordSchema.omit({ isWellKnown: true });

function channelFields(row: ChannelRow) {
    return {
        channelId: row.channelId,
        guildId:   row.guildId,
        // Stryker disable next-line LlmComparison: for the app's Database (opened in default numeric mode, never with safeIntegers, which would return 1n) the discord_channels schema declares is_muted INTEGER NOT NULL CHECK (is_muted IN (0,1)), so the stored value is only ever the number 0 or 1 and === 1 and >= 1 select the same rows.
        isMuted:   row.isMuted === 1,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        ...(row.wellKnown === null ? {} : { isWellKnown: row.wellKnown }),
    };
}

function decodeChannel(row: ChannelRow): ChannelStorageRecord | null {
    const parsed = channelStorageRecordSchema.safeParse(channelFields(row));
    if(!parsed.success) {
        logger.warn({ channelId: row.channelId, issues: parsed.error.issues }, 'ChannelRegistryBackend: stored row failed validation');
        return null;
    }
    return parsed.data;
}

/** Stores Izzy-specific Discord channel metadata in SQLite. */
export class ChannelRegistryBackend {
    constructor(
        private readonly db:  Database,
        private readonly now: () => Date = () => new Date()
    ) {}

    /**
     * Creates or updates a channel as a whole-record write (its creation time is never rewritten).
     * A record with a well-known role takes that role from any other channel in the same
     * transaction; a record without one clears the channel's stored role. Writers that hold
     * only channel metadata, not the role, use {@link refreshChannelMetadata} instead.
     */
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

    /**
     * Refreshes a channel's metadata (scope, update time) for a writer that does not own its settings,
     * such as channel discovery or the DM tracker working from its cached copy. An absent channel is
     * inserted with the given mute flag and no role; an existing channel keeps its mute flag, role and
     * creation time. A role on the input is ignored. Returns the record written by this transaction.
     */
    async refreshChannelMetadata(record: Omit<ChannelStorageRecord, 'isWellKnown'>): Promise<ChannelStorageRecord> {
        const result = channelMetadataRefreshSchema.safeParse(record);
        if(!result.success) {
            throw new ValidationError(result.error.issues);
        }

        // Stryker disable next-line llm: the schema's fields are pass-through (branded strings, ISO strings, boolean) and its only default is isMuted false, which maps to 0 exactly as an absent isMuted does, so destructuring record binds the same five values as result.data.
        const { channelId, guildId, isMuted, createdAt, updatedAt } = result.data;
        return immediateTransaction(this.db, () => {
            const row = this.db.query<ChannelRow, Record<string, string | number>>(`
                INSERT INTO discord_channels (channel_id, scope, is_muted, well_known, created_at, updated_at)
                VALUES ($channelId, $guildId, $isMuted, NULL, $createdAt, $updatedAt)
                ON CONFLICT (channel_id) DO UPDATE SET scope = excluded.scope, updated_at = excluded.updated_at
                RETURNING ${CHANNEL_COLUMNS}
            `).get({ channelId, guildId, isMuted: isMuted ? 1 : 0, createdAt, updatedAt });
            if(row === null) {
                throw new InvariantViolationError('ChannelRegistryBackend.refreshChannelMetadata', 'metadata write returned no channel');
            }
            return channelStorageRecordSchema.parse(channelFields(row));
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
            this.#clearPreviousHolder(channelId, wellKnown, now);
            this.db.query(`
                INSERT INTO discord_channels (channel_id, scope, is_muted, well_known, created_at, updated_at)
                VALUES ($channelId, $guildId, 0, $wellKnown, $now, $now)
                ON CONFLICT (channel_id) DO UPDATE SET scope = excluded.scope,
                    well_known = excluded.well_known, updated_at = excluded.updated_at
            `).run({ channelId, guildId, wellKnown, now });
        });
    }

    async getChannel(channelId: ChannelId): Promise<ChannelStorageRecord | null> {
        return this.readChannel(channelId);
    }

    /** As {@link getChannel}, but at once: what the caller does with the record in the same step cannot be out of date. */
    readChannel(channelId: ChannelId): ChannelStorageRecord | null {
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

    /** The id of the channel that holds a role. */
    wellKnownChannelId(type: WellKnownChannel): ChannelId | undefined {
        return this.db.query<{ channelId: ChannelId }, { type: string }>('SELECT channel_id AS channelId FROM discord_channels WHERE well_known = $type').get({ type })?.channelId;
    }

    async getAllChannels(): Promise<ChannelStorageRecord[]> {
        const rows = this.db.query<ChannelRow, []>(`${SELECT_CHANNELS} ORDER BY channel_id`).all();
        return rows.map(row => decodeChannel(row)).filter(row => row !== null);
    }

    /** Whether the channel is stored as muted. Reads only that setting, so a row that is damaged elsewhere still answers. */
    async isChannelMuted(channelId: ChannelId): Promise<boolean> {
        return this.db.query('SELECT 1 FROM discord_channels WHERE channel_id = $channelId AND is_muted = 1').get({ channelId }) !== null;
    }

    async muteChannel(channelId: ChannelId): Promise<void> {
        this.#setMuted(channelId, 1);
    }

    /**
     * Mutes a channel at once, and creates it when it is absent (in `scope`, created now): it is then
     * muted before any other code can see it. An existing channel keeps its scope, role and creation time.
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
