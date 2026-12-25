/**
 * Discord Error Classes
 *
 * Hierarchical error classes for Discord integration, channel registry,
 * message history, and state management operations.
 * All errors extend DiscordError which extends IsambardError.
 */

import { IsambardError } from './base';
import { withReaderText } from './reader-text';

/** @see WellKnownChannel in src/integrations/discord/channel-registry/types.ts */
type WellKnownChannel = 'general' | 'catch-up' | 'perch-time' | 'fallback';

// ============================================================================
// Base Discord Error
// ============================================================================

/**
 * Base error class for all Discord integration errors.
 */
export class DiscordError extends IsambardError {}

// ============================================================================
// Core Discord Errors
// ============================================================================

/**
 * Error thrown when a Discord channel cannot be found by ID.
 */
export class ChannelNotFoundByIdError extends DiscordError {
    declare public readonly context: { channelId: string };

    constructor(channelId: string) {
        super(`Discord channel not found: ${channelId}`, { channelId });
    }
}

/**
 * Error thrown when a Discord channel cannot be accessed.
 * This can happen when the channel doesn't exist or the bot lacks permissions.
 */
export class ChannelNotAccessibleError extends DiscordError {
    declare public readonly context: { channelId: string };

    constructor(channelId: string) {
        super(`Discord channel not accessible: ${channelId}`, { channelId });
    }
}

/** Error thrown when a response could not reach Discord or an outbox. */
export class ResponseUnavailableError extends DiscordError {
    constructor() {
        super('Discord response unavailable');
    }
}

// ============================================================================
// Message History Errors
// ============================================================================

/**
 * Error thrown when message fetching fails.
 * Wraps generic errors during Discord API message fetch operations.
 */
export class MessageFetchError extends DiscordError {
    declare public readonly context: { channelId: string };

    /** `reason` is the text of the failed request. Only the reader gets it; the log must not hold it. */
    constructor(channelId: string, reason: string) {
        const failure = `Failed to fetch messages from channel ${channelId}`;
        super(failure, { channelId });
        withReaderText(this, `${failure}: ${reason}`);
    }
}

/**
 * Error thrown when a Discord snowflake ID is invalid.
 */
export class InvalidSnowflakeError extends DiscordError {
    declare public readonly context: { snowflake: string };

    constructor(snowflake: string) {
        super(`Invalid Discord snowflake: ${snowflake}`, { snowflake });
    }
}

/**
 * Error thrown when a delivery token holds a character outside the base-36 alphabet
 * the zero-width delivery code can encode.
 */
export class InvalidDeliveryTokenError extends DiscordError {
    declare public readonly context: { character: string };

    constructor(character: string) {
        super(`Delivery token contains unsupported character: ${character}`, { character });
    }
}

// ============================================================================
// Channel Registry Errors
// ============================================================================

/**
 * Base error class for all channel registry errors.
 */
export class ChannelRegistryError extends DiscordError {}

/**
 * Error thrown when a channel lookup fails by name.
 */
export class ChannelNotFoundByNameError extends ChannelRegistryError {
    declare public readonly context: { channelName: string };

    constructor(channelName: string) {
        super(`Channel not found: ${channelName}`, { channelName });
    }
}

/**
 * Error thrown when a channel name cannot be resolved because Discord has not sent the home server,
 * which can have a channel of that name.
 */
export class HomeServerNotReadyError extends ChannelRegistryError {
    declare public readonly context: { channelName: string };

    constructor(channelName: string) {
        super(`Discord has not sent the home server yet, so the name #${channelName} can mean a wrong channel: give the channel ID instead`, { channelName });
    }
}

/**
 * Error thrown when a well-known channel is required but doesn't exist.
 */
export class WellKnownChannelNotFoundError extends ChannelRegistryError {
    declare public readonly context: { channelType: WellKnownChannel };

    constructor(channelType: WellKnownChannel) {
        super(`Required well-known channel not found: ${channelType}`, { channelType });
    }
}
