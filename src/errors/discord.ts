/**
 * Discord Error Classes
 *
 * Hierarchical error classes for Discord integration, presence, channel registry,
 * message history, and state management operations.
 * All errors extend DiscordError which extends IsambardError.
 */

import { IsambardError } from './base';
import { ErrorCode } from './codes';
import { withReaderText } from './reader-text';

/** @see WellKnownChannel in src/integrations/discord/channel-registry/types.ts */
type WellKnownChannel = 'general' | 'catch-up' | 'perch-time' | 'fallback';

// ============================================================================
// Base Discord Error
// ============================================================================

/**
 * Base error class for all Discord integration errors.
 */
export class DiscordError extends IsambardError {
    constructor(
        message: string,
        code: ErrorCode = ErrorCode.DISCORD_ERROR,
        context?: Record<string, unknown>
    ) {
        super(message, code, context);
        this.name = 'DiscordError';
    }
}

// ============================================================================
// Core Discord Errors
// ============================================================================

/**
 * Error thrown when a Discord channel cannot be found by ID.
 */
export class ChannelNotFoundByIdError extends DiscordError {
    declare public readonly context: { channelId: string };

    constructor(channelId: string) {
        super(`Discord channel not found: ${channelId}`, ErrorCode.CHANNEL_NOT_FOUND_BY_ID, { channelId });
        this.name = 'ChannelNotFoundByIdError';
    }
}

/**
 * Error thrown when a Discord channel cannot be accessed.
 * This can happen when the channel doesn't exist or the bot lacks permissions.
 */
export class ChannelNotAccessibleError extends DiscordError {
    declare public readonly context: { channelId: string };

    constructor(channelId: string) {
        super(`Discord channel not accessible: ${channelId}`, ErrorCode.CHANNEL_NOT_ACCESSIBLE, { channelId });
        this.name = 'ChannelNotAccessibleError';
    }
}

/** Error thrown when a response could not reach Discord or an outbox. */
export class ResponseUnavailableError extends DiscordError {
    constructor() {
        super('Discord response unavailable', ErrorCode.RESPONSE_UNAVAILABLE);
        this.name = 'ResponseUnavailableError';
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
        super(failure, ErrorCode.MESSAGE_FETCH_ERROR, { channelId });
        this.name = 'MessageFetchError';
        withReaderText(this, `${failure}: ${reason}`);
    }
}

/**
 * Error thrown when a Discord snowflake ID is invalid.
 */
export class InvalidSnowflakeError extends DiscordError {
    declare public readonly context: { snowflake: string };

    constructor(snowflake: string) {
        super(`Invalid Discord snowflake: ${snowflake}`, ErrorCode.INVALID_SNOWFLAKE, { snowflake });
        this.name = 'InvalidSnowflakeError';
    }
}

/**
 * Error thrown when a delivery token holds a character outside the base-36 alphabet
 * the zero-width delivery code can encode.
 */
export class InvalidDeliveryTokenError extends DiscordError {
    declare public readonly context: { character: string };

    constructor(character: string) {
        super(`Delivery token contains unsupported character: ${character}`, ErrorCode.INVALID_DELIVERY_TOKEN, { character });
        this.name = 'InvalidDeliveryTokenError';
    }
}

// ============================================================================
// Channel Registry Errors
// ============================================================================

/**
 * Base error class for all channel registry errors.
 */
export class ChannelRegistryError extends DiscordError {
    constructor(
        message: string,
        code: ErrorCode = ErrorCode.CHANNEL_REGISTRY_ERROR,
        context?: Record<string, unknown>
    ) {
        super(message, code, context);
        this.name = 'ChannelRegistryError';
    }
}

/**
 * Error thrown when a channel lookup fails by name.
 */
export class ChannelNotFoundByNameError extends ChannelRegistryError {
    declare public readonly context: { channelName: string };

    constructor(channelName: string) {
        super(`Channel not found: ${channelName}`, ErrorCode.CHANNEL_NOT_FOUND_BY_NAME, { channelName });
        this.name = 'ChannelNotFoundByNameError';
    }
}

/**
 * Error thrown when multiple channels match a name.
 */
export class AmbiguousChannelError extends ChannelRegistryError {
    declare public readonly context: { channelName: string, matchCount: number };

    constructor(channelName: string, matchCount: number) {
        super(
            `Ambiguous channel name '${channelName}': found ${matchCount} matches`,
            ErrorCode.AMBIGUOUS_CHANNEL,
            { channelName, matchCount }
        );
        this.name = 'AmbiguousChannelError';
    }
}

/**
 * Error thrown when a well-known channel is required but doesn't exist.
 */
export class WellKnownChannelNotFoundError extends ChannelRegistryError {
    declare public readonly context: { channelType: WellKnownChannel };

    constructor(channelType: WellKnownChannel) {
        super(
            `Required well-known channel not found: ${channelType}`,
            ErrorCode.WELL_KNOWN_CHANNEL_NOT_FOUND,
            { channelType }
        );
        this.name = 'WellKnownChannelNotFoundError';
    }
}

// ============================================================================
// Presence Errors
// ============================================================================

/**
 * Base error class for presence-related errors.
 * Extends the Discord error hierarchy.
 */
export class PresenceError extends DiscordError {
    constructor(message: string, code: ErrorCode = ErrorCode.PRESENCE_ERROR, cause?: unknown) {
        super(message, code);
        this.name = 'PresenceError';
        this.cause = cause;
    }
}

/**
 * Error thrown when status text generation fails.
 * This includes failures from the AI status generator (Haiku).
 */
export class StatusGenerationError extends PresenceError {
    constructor(message: string, cause?: unknown) {
        super(message, ErrorCode.STATUS_GENERATION_ERROR, cause);
        this.name = 'StatusGenerationError';
    }
}
