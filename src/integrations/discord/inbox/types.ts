import { z } from 'zod';
import { discordSnowflakeSchema } from '@/config';
import { channelIdSchema, channelScopeSchema } from '@/integrations/discord/types';

/** A place in a channel's history. Without a message ID it is the end of its millisecond. */
const channelPositionSchema = z.object({
    messageId: discordSnowflakeSchema.optional(),
    at:        z.iso.datetime(),
});

export type ChannelPosition = z.infer<typeof channelPositionSchema>;

/**
 * Discord channel checkpoint schema.
 * Stores the last-seen state for a channel to track unread messages.
 * Used to determine which messages are "new" since the bot's last activity.
 */
export const discordChannelCheckpointSchema = z
    .object({
        /** Service identifier (always 'discord') */
        service:           z.literal('discord'),
        /** Discord channel ID where the checkpoint was created */
        channelId:         channelIdSchema,
        /** Channel scope where the channel exists. */
        guildId:           channelScopeSchema,
        /** ISO 8601 timestamp when the channel was last seen */
        lastSeenAt:        z.iso.datetime(),
        /** Discord message ID (snowflake) of the last seen message (optional) */
        lastSeenMessageId: discordSnowflakeSchema.optional(),
        /** ISO 8601 timestamp when this checkpoint was last updated */
        updatedAt:         z.iso.datetime(),
        /**
         * Handled watermark: the newest message whose batch has finished being handled (sent,
         * @@NO_RESPONSE@@ skip, or outbox-queued) or that Izzy marked as read while nothing older
         * was outstanding. The channel's first receipt sets it to just before that message.
         * Missing means that there is no known replay baseline (nothing received yet, or a row
         * from before this field existed): such a channel replays nothing until its next receipt.
         */
        handled:           z
            .object({
                /** Discord message ID (snowflake) of the newest handled message in the batch */
                messageId: discordSnowflakeSchema,
                /** ISO 8601 creation time of that message (the replay search starts there) */
                at:        z.iso.datetime(),
            })
            .optional(),
        /**
         * What Izzy still has to get from before the first live message of a process, or of a new
         * connection to Discord. That message moves the two positions above past these messages, so
         * they are kept here until a start or a catch-up has given them to Izzy.
         */
        unrecovered: z
            .array(z.object({
                /** `unanswered`: a former process received them and did not answer. `unread`: they were sent while there was no process or no connection. */
                kind:    z.enum(['unanswered', 'unread']),
                /** The place after which the stretch begins. */
                after:   channelPositionSchema,
                /** The last place that belongs to it. */
                through: channelPositionSchema,
            }))
            .optional(),
    })
    .describe('Last-seen checkpoint for a Discord channel');

export type DiscordChannelCheckpoint = z.infer<typeof discordChannelCheckpointSchema>;

/** A stretch of a channel's history that Izzy still has to get. */
export type UnrecoveredStretch = NonNullable<DiscordChannelCheckpoint['unrecovered']>[number];

/**
 * Unread message schema.
 * Represents a single unread message from a Discord channel.
 */
export const unreadMessageSchema = z
    .object({
        /** Discord message ID (snowflake) */
        id:          discordSnowflakeSchema,
        /** Channel ID where the message was sent */
        channelId:   channelIdSchema,
        /** Human-readable channel name */
        channelName: z.string().min(1, 'Channel name cannot be empty'),
        /** Channel scope where the channel exists. */
        guildId:     channelScopeSchema,
        /** Author's display name */
        author:      z.string().min(1, 'Author cannot be empty'),
        /**
         * Author's real Discord user id (snowflake) — optional and additive so `loadUnread`'s
         * existing callers (which never set it) still validate unchanged. Populated by
         * `replayUnhandled` (P10), whose envelope-attribution callers need an id, not a display
         * name.
         */
        authorId:    discordSnowflakeSchema.optional(),
        /** Message text content */
        content:     z.string(),
        /** ISO 8601 timestamp when the message was created */
        timestamp:   z.iso.datetime(),
        /** Whether the message has been marked as read */
        isRead:      z.boolean(),
    })
    .describe('Single unread message from a Discord channel');

export type UnreadMessage = z.infer<typeof unreadMessageSchema>;

/**
 * Channel summary schema.
 * Provides an overview of unread messages in a channel without full message content.
 */
export const channelSummarySchema = z
    .object({
        /** Discord channel ID */
        channelId:    channelIdSchema,
        /** Human-readable channel name */
        channelName:  z.string().min(1, 'Channel name cannot be empty'),
        /** Number of unread messages in the channel */
        messageCount: z.number().int().positive('Message count must be positive'),
        /** Unique authors who sent messages in this channel */
        authors:      z.array(z.string().min(1)),
        /** Time range spanning the unread messages */
        timeRange:    z.object({
            /** ISO 8601 timestamp of the first unread message */
            start: z.iso.datetime(),
            /** ISO 8601 timestamp of the last unread message */
            end:   z.iso.datetime(),
        }),
        /** Preview of the first message content (approximately 100 characters) */
        preview: z.string().max(100, 'Preview must not exceed 100 characters'),
    })
    .describe('Summary of unread messages in a Discord channel');

/**
 * Message metadata schema.
 * Lightweight metadata for message selection in channel summaries.
 * Used to help the agent decide which messages to read in full.
 */
export const messageMetadataSchema = z
    .object({
        /** Discord message ID (snowflake) */
        id:        discordSnowflakeSchema,
        /** Author's display name */
        author:    z.string().min(1, 'Author cannot be empty'),
        /** ISO 8601 timestamp when the message was created */
        timestamp: z.iso.datetime(),
        /** Character count of the message content */
        sizeChars: z.number().int().min(0, 'Size cannot be negative'),
    })
    .describe('Lightweight message metadata for selection');

/**
 * Channel summary response schema.
 * Full response from the getChannelSummary MCP tool.
 * Includes AI-generated summary and message metadata for selective reading.
 */
export const channelSummaryResponseSchema = z
    .object({
        /** Discord channel ID */
        channelId:    channelIdSchema,
        /** Human-readable channel name */
        channelName:  z.string().min(1, 'Channel name cannot be empty'),
        /** Total number of unread messages in the channel */
        messageCount: z.number().int().min(0, 'Message count cannot be negative'),
        /** AI-generated summary of the unread messages (Haiku-generated) */
        summary:      z.string().min(1, 'Summary cannot be empty'),
        /** Unique authors who sent messages in this channel */
        authors:      z.array(z.string().min(1)),
        /** Time range spanning the unread messages */
        timeRange:    z.object({
            /** ISO 8601 timestamp of the first unread message */
            start: z.iso.datetime(),
            /** ISO 8601 timestamp of the last unread message */
            end:   z.iso.datetime(),
        }),
        /** Array of message metadata for selective reading */
        messages: z.array(messageMetadataSchema),
    })
    .describe('Full channel summary response from getChannelSummary tool');

export type ChannelSummaryResponse = z.infer<typeof channelSummaryResponseSchema>;

/**
 * Unread overview schema.
 * Response from the getUnreadOverview MCP tool.
 * Provides a high-level view of all unread messages across channels.
 */
export const unreadOverviewSchema = z
    .object({
        /** Total number of unread messages across all channels */
        totalUnread: z.number().int().min(0, 'Total unread cannot be negative'),
        /** Array of channel summaries with message counts */
        channels:    z.array(
            z.object({
                /** Discord channel ID */
                channelId:    channelIdSchema,
                /** Human-readable channel name */
                channelName:  z.string().min(1, 'Channel name cannot be empty'),
                /** Number of unread messages in this channel */
                messageCount: z.number().int().min(0, 'Message count cannot be negative'),
            })
        ),
    })
    .describe('Overview of unread messages across all channels');

export type UnreadOverview = z.infer<typeof unreadOverviewSchema>;
