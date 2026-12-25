import { RESTJSONErrorCodes } from 'discord-api-types/v10';
import type { Client, Message, TextBasedChannel } from 'discord.js';
import { ChannelNotAccessibleError, MessageFetchError } from '@/errors';
import { mapBounded } from '@/integrations/discord/map-bounded';
import { mentionsUser } from '@/integrations/discord/mentions';
import { timestampToSnowflake } from '@/integrations/discord/message-history/snowflake';
import type { DiscordSearchResult, DiscordAttachment, DiscordEmbed, DiscordReaction } from '@/integrations/discord/message-history/types';
import { withDiscordRetry } from '@/integrations/discord/retry';
import { channelIdSchema, guildIdSchema } from '@/integrations/discord/types';

/**
 * Maximum number of messages Discord API returns per request.
 */
const DISCORD_API_MAX_MESSAGES = 100;

/**
 * Options for fetching messages from a Discord channel.
 */
interface FetchOptions {
    /** The Discord channel ID to fetch messages from */
    channelId:  string
    /** Only include messages after this time (inclusive) */
    startTime?: Date
    /** Only include messages before this time (exclusive) */
    endTime?:   Date
    /** Maximum number of messages to fetch overall */
    limit?:     number
}

/**
 * Result of a message fetch operation.
 */
interface FetchResult {
    /** Array of fetched messages transformed to DiscordSearchResult format */
    messages:     DiscordSearchResult[]
    /** True when the configured fetch cap was reached; it does not prove another qualifying message exists */
    limitReached: boolean
}

/**
 * Interface for the message fetcher returned by createMessageFetcher.
 */
export interface MessageFetcher {
    /** Fetch messages with optional time range and limit */
    fetchMessages(options: FetchOptions): Promise<FetchResult>
    /** Fetch a single message by ID */
    fetchById(channelId: string, messageId: string): Promise<DiscordSearchResult | null>
    /** Fetch multiple messages by IDs in batch */
    fetchByIds(channelId: string, messageIds: string[]): Promise<DiscordSearchResult[]>
}

/**
 * Transforms a discord.js Message to our DiscordSearchResult format.
 *
 * @param message - The discord.js Message object
 * @param botUserId - The bot's own user ID, once the client is logged in
 * @returns Transformed DiscordSearchResult
 */
function transformMessage(message: Message, botUserId: string | undefined): DiscordSearchResult {
    // Transform attachments
    const attachments: DiscordAttachment[] = [];
    for(const attachment of message.attachments.values()) {
        const transformed: DiscordAttachment = {
            url:      attachment.url,
            filename: attachment.name,
        };
        if(attachment.contentType) {
            transformed.contentType = attachment.contentType;
        }
        attachments.push(transformed);
    }

    // Transform embeds
    const embeds: DiscordEmbed[] = message.embeds.map((embed) => {
        const transformed: DiscordEmbed = {};
        if(embed.title) {
            transformed.title = embed.title;
        }
        if(embed.description) {
            transformed.description = embed.description;
        }
        if(embed.url) {
            transformed.url = embed.url;
        }
        return transformed;
    });

    // Transform reactions
    const reactions: DiscordReaction[] = [];
    for(const reaction of message.reactions.cache.values()) {
        reactions.push({
            emoji: reaction.emoji.toString(),
            count: reaction.count,
        });
    }

    // Build the result
    const result: DiscordSearchResult = {
        id:        message.id,
        channelId: channelIdSchema.parse(message.channelId),
        guildId:   message.guildId ? guildIdSchema.parse(message.guildId) : null,
        author:    {
            // Stryker disable next-line llm: message.author.id is a non-nullable string per discord.js types; the || '' fallback is unreachable without violating that contract.
            id:          message.author.id,
            username:    message.author.username,
            displayName: message.author.displayName,
        },
        // Stryker disable next-line llm: message.cleanContent is non-nullable; '' || '' is identical for every permitted string value.
        content:   message.cleanContent,
        timestamp: message.createdAt.toISOString(),
        attachments,
        embeds,
        reactions,
    };

    // Add replyTo if this is a reply
    if(message.reference?.messageId) {
        result.replyTo = message.reference.messageId;
    }

    // Only the raw text has the ids; `cleanContent` has names in their place.
    if(botUserId !== undefined && mentionsUser(message.content, botUserId)) {
        result.mentionsBot = true;
    }

    return result;
}

/**
 * Creates a message fetcher for retrieving messages from Discord channels.
 *
 * The fetcher handles pagination automatically and transforms discord.js Message
 * objects to our DiscordSearchResult format. It supports time range filtering
 * using Discord's snowflake ID system.
 *
 * @param client - The discord.js Client instance (must be logged in)
 * @returns MessageFetcher with fetchMessages and fetchById methods
 *
 * @example
 * ```typescript
 * const fetcher = createMessageFetcher(client);
 *
 * // Fetch recent messages
 * const { messages, limitReached } = await fetcher.fetchMessages({
 *   channelId: '123456789012345678',
 *   limit: 50
 * });
 *
 * // Fetch messages in a time range
 * const { messages } = await fetcher.fetchMessages({
 *   channelId: '123456789012345678',
 *   startTime: new Date('2025-01-01'),
 *   endTime: new Date('2025-01-15'),
 * });
 *
 * // Fetch a single message
 * const message = await fetcher.fetchById('123456789012345678', '987654321098765432');
 * ```
 */
/**
 * Processes a batch of messages, filtering by startTime snowflake.
 * @returns Object containing processed messages, limitReached flag, and whether to stop pagination
 */
function processBatch(
    batch: Map<string, Message>,
    afterSnowflake: string | undefined,
    currentMessages: Message[],
    maxMessages: number
): { messages: Message[], limitReached: boolean, shouldStop: boolean } {
    const messages: Message[] = [];
    let limitReached = false;
    let shouldStop = false;

    for(const message of batch.values()) {
        // Check if we've reached before the startTime
        if(afterSnowflake && BigInt(message.id) < BigInt(afterSnowflake)) {
            shouldStop = true;
            break;
        }

        // Stryker disable next-line ArrayMethodSwap: insertion order is unobservable because fetchMessages fully re-sorts by snowflake id before returning.
        messages.push(message);

        if(currentMessages.length + messages.length >= maxMessages) {
            limitReached = true;
            shouldStop = true;
            break;
        }
    }

    return { messages, limitReached, shouldStop };
}

function pageOptions(cursor: string | undefined, remaining: number): { limit: number, before?: string } {
    const options: { limit: number, before?: string } = {
        // Stryker disable next-line llm: for supported nonnegative limits, processBatch stops pagination once the count reaches maxMessages, so remaining is nonnegative and Math.abs is the identity
        limit: Math.min(DISCORD_API_MAX_MESSAGES, Math.max(1, remaining)),
    };
    if(cursor) {
        options.before = cursor;
    }
    return options;
}

/** The Discord error codes that say that the bot cannot read a channel: it is deleted, or access was taken away. */
const NOT_ACCESSIBLE_CODES: ReadonlySet<unknown> = new Set([
    RESTJSONErrorCodes.UnknownChannel,
    RESTJSONErrorCodes.MissingAccess,
    RESTJSONErrorCodes.MissingPermissions,
]);

/**
 * The error to throw for a failed channel or message fetch: {@link ChannelNotAccessibleError} only
 * when Discord itself says so, {@link MessageFetchError} for everything else (a network failure or
 * a rate limit, for example, says nothing about the channel). The original error is its `cause`.
 */
function toFetchFailure(channelId: string, error: unknown): Error {
    if(error instanceof ChannelNotAccessibleError) {
        return error;
    }
    const failure = NOT_ACCESSIBLE_CODES.has((error as { code?: unknown } | null | undefined)?.code)
        ? new ChannelNotAccessibleError(channelId)
        : new MessageFetchError(channelId, error instanceof Error ? error.message : 'Unknown error');
    failure.cause = error;
    return failure;
}

export function createMessageFetcher(client: Client): MessageFetcher {
    /**
     * Gets a text-based channel from the client, or throws what {@link toFetchFailure} says.
     * Supports both guild text channels and DM channels.
     */
    async function getChannel(channelId: string): Promise<TextBasedChannel> {
        try {
            const channel = await client.channels.fetch(channelId);
            if(!channel?.isTextBased()) {
                throw new ChannelNotAccessibleError(channelId);
            }
            return channel;
        } catch (error) {
            throw toFetchFailure(channelId, error);
        }
    }

    /**
     * Fetches messages with pagination and optional time filtering.
     */
    async function fetchMessages(options: FetchOptions): Promise<FetchResult> {
        const { channelId, startTime, endTime, limit } = options;
        const channel = await getChannel(channelId);

        const allMessages: Message[] = [];
        let limitReached = false;

        // Calculate snowflakes for time filtering
        const beforeSnowflake = endTime ? timestampToSnowflake(endTime) : undefined;
        const afterSnowflake = startTime ? timestampToSnowflake(startTime) : undefined;

        let cursor: string | undefined = beforeSnowflake;
        const maxMessages = limit ?? Infinity;

        try {
            while(true) {
                const fetchOptions = pageOptions(cursor, maxMessages - allMessages.length);

                // eslint-disable-next-line no-await-in-loop -- sequential: pagination depends on prior response cursor
                const batch = await withDiscordRetry(
                    () => channel.messages.fetch(fetchOptions)
                ) as Map<string, Message>;

                // Process batch using helper function
                const batchResult = processBatch(batch, afterSnowflake, allMessages, maxMessages);
                // Stryker disable next-line ArrayMethodSwap, llm: page accumulation order is unobservable because fetchMessages fully re-sorts by snowflake id before returning.
                allMessages.push(...batchResult.messages);
                limitReached ||= batchResult.limitReached;

                if(batchResult.shouldStop) {
                    break;
                }

                // If we got fewer messages than requested, we've reached the end
                if(batch.size < fetchOptions.limit) {
                    break;
                }

                // Get the oldest message in this batch for pagination
                // batch is guaranteed non-empty here due to guards at lines 268 and 282
                const lastMessage = [...batch.values()].pop()!;
                cursor = lastMessage.id;
            }
        } catch (error) {
            throw toFetchFailure(channelId, error);
        }

        // Sort messages chronologically (oldest first) and transform
        const sortedMessages = allMessages.toSorted((a, b) => Number(BigInt(a.id) - BigInt(b.id))).map(msg => transformMessage(msg, client.user?.id));

        return {
            messages: sortedMessages,
            limitReached,
        };
    }

    /**
     * Fetches a single message by ID. Null only when Discord says that it does not exist; any
     * other failure is thrown as {@link toFetchFailure} says.
     */
    async function fetchById(channelId: string, messageId: string): Promise<DiscordSearchResult | null> {
        const channel = await getChannel(channelId);

        try {
            const message = await withDiscordRetry(
                () => channel.messages.fetch(messageId)
            );
            return transformMessage(message, client.user?.id);
        } catch (error) {
            if((error as { code?: unknown } | null | undefined)?.code === RESTJSONErrorCodes.UnknownMessage) {
                return null;
            }
            throw toFetchFailure(channelId, error);
        }
    }

    /**
     * Fetches multiple messages by IDs.
     * Returns only the messages that were successfully fetched.
     */
    async function fetchByIds(channelId: string, messageIds: string[]): Promise<DiscordSearchResult[]> {
        // Stryker disable next-line llm: an array length is a nonnegative integer, so <= 0 and === 0 coincide
        if(messageIds.length === 0) {
            return [];
        }

        const channel = await getChannel(channelId);

        const results = await mapBounded(messageIds, 5, async (messageId) => {
            try {
                const message = await withDiscordRetry(
                    () => channel.messages.fetch(messageId)
                );
                return transformMessage(message, client.user?.id);
            } catch{
                // Skip messages that fail to fetch (not found or inaccessible)
                return null;
            }
        });
        return results.filter((result): result is DiscordSearchResult => result !== null);
    }

    return {
        fetchMessages,
        fetchById,
        fetchByIds,
    };
}

export { ChannelNotAccessibleError, MessageFetchError } from '@/errors';
