import type { ChannelId, ChannelScope } from '../types';

/** The roles that a channel can have. Each role belongs to at most one channel. */
export const WELL_KNOWN_CHANNELS = ['general', 'catch-up', 'perch-time', 'fallback'] as const;

export type WellKnownChannel = typeof WELL_KNOWN_CHANNELS[number];

/** What the database holds about a channel. Its name is not stored: the Discord client knows it. */
export interface StoredChannel {
    /** Discord channel ID */
    channelId:    ChannelId
    /** Channel scope: a guild ID or the direct-message sentinel. */
    guildId:      ChannelScope
    /** Whether Izzy ignores the ordinary messages of the channel */
    isMuted:      boolean
    /** The role of the channel, if it has one */
    isWellKnown?: WellKnownChannel | undefined
}

/** A stored channel, with what the Discord client knows about it at the moment. */
export interface ChannelMetadata extends StoredChannel {
    /** Human-readable name, without `#`; for a direct message, `@` and the user name */
    channelName:  string
    /** Discord user ID of the other person in a DM channel */
    recipientId?: string | undefined
}
