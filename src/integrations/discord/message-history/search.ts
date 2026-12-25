/**
 * Message Search Service
 *
 * Orchestrates the fetcher and summarizer to provide comprehensive
 * Discord message search functionality. Handles text and author filtering,
 * pagination with overflow summaries, and time range queries.
 */
import { logger } from '@hughescr/logger';
import type { z } from 'zod';
import type { MessageFetcher } from '@/integrations/discord/message-history/fetcher';
import type { MessageSummarizer } from '@/integrations/discord/message-history/summarizer';
import { type DiscordSearchResult, type SearchResponse, type searchParamsSchema  } from '@/integrations/discord/message-history/types';
import { createChannelId, type ChannelId } from '@/integrations/discord/types';
import { normalizeIdentifierValue } from '@/storage';

/**
 * Input type for search parameters.
 * Uses z.input to allow optional fields with defaults to be omitted.
 */
type SearchParamsInput = z.input<typeof searchParamsSchema>;

/**
 * Default number of messages to return when no limit is specified.
 */
const DEFAULT_LIMIT = 10;

/**
 * Default time range in days when no startTime is specified.
 */
const DEFAULT_TIME_RANGE_DAYS = 7;

/**
 * Maximum number of overflow messages to summarize in batches.
 * Beyond this, the response includes a count and hint to narrow the search.
 */
const MAX_OVERFLOW_FOR_SUMMARY = 100;

/**
 * Internal options for controlling search behavior.
 * @internal
 */
interface SearchOptions {
    /** Maximum number of messages to fetch from Discord API */
    fetchLimit?: number
}

/**
 * Whether the message matches the author filter. The user name counts only when no ID is known,
 * because it can change and pass to another account.
 */
function isWrittenBy(message: DiscordSearchResult, author: NonNullable<SearchParamsInput['author']>): boolean {
    if('ids' in author) {
        return author.ids.includes(message.author.id);
    }
    return author.id === undefined
        ? normalizeIdentifierValue(message.author.username) === normalizeIdentifierValue(author.username)
        : message.author.id === author.id;
}

/**
 * Options for creating a message search service.
 */
interface MessageSearchServiceOptions {
    /** Message fetcher for Discord API calls */
    fetcher:               MessageFetcher
    /** Message summarizer for overflow handling */
    summarizer:            MessageSummarizer
    /** Default number of messages to return (default: 10) */
    defaultLimit?:         number
    /** Default time range in days (default: 7) */
    defaultTimeRangeDays?: number
}

/**
 * Interface for the message search service.
 */
export interface MessageSearchService {
    /**
     * Search messages with optional filtering by time range, text query and author.
     *
     * @param params - Search parameters including channelId, query, author, time range, limit, and which page to keep
     * @returns Oldest matching page with coverage metadata; newer fetched matches appear as summarized
     *   overflow, or as a count when `summarizeOverflow` is false or the summaries failed. With
     *   `keep: 'newest'`, the newest matching page, and the older matches appear as a count
     */
    searchMessages(params: SearchParamsInput): Promise<SearchResponse>

    /**
     * Get recent messages from a channel (convenience method).
     *
     * @param channelId - Discord channel ID (plain string)
     * @param limit - Maximum number of messages to return
     * @returns Newest page; older fetched messages appear as count-only overflow with coverage metadata
     */
    getRecentMessages(channelId: string, limit?: number): Promise<SearchResponse>

    /**
     * Get a single message by ID.
     *
     * @param channelId - Discord channel ID
     * @param messageId - Discord message ID
     * @returns The message if found, null otherwise
     */
    getMessageById(channelId: string, messageId: string): Promise<DiscordSearchResult | null>

    /**
     * Get multiple messages by IDs.
     *
     * @param channelId - Discord channel ID
     * @param messageIds - Array of Discord message IDs
     * @returns Array of found messages (empty for not found)
     */
    getMessagesById(channelId: string, messageIds: string[]): Promise<DiscordSearchResult[]>
}

/**
 * Creates a message search service that orchestrates fetcher and summarizer.
 *
 * The service fetches messages directly from Discord API and applies filtering:
 * - Messages are fetched from Discord API in the specified time range
 * - Results are filtered by text query and author if provided
 * - Overflow messages beyond the limit are summarized using Haiku, unless the caller declines
 *
 * @param options - Configuration options
 * @returns MessageSearchService instance
 *
 * @example
 * ```typescript
 * const searchService = createMessageSearchService({
 *   fetcher: createMessageFetcher(discordClient),
 *   summarizer: createMessageSummarizer({ anthropicClient }),
 * });
 *
 * // Search with time range and query
 * const results = await searchService.searchMessages({
 *   channelId: createChannelId('123456789012345678'),
 *   query: 'deployment',
 *   startTime: new Date('2025-01-01'),
 *   endTime: new Date('2025-01-15'),
 *   limit: 20,
 * });
 *
 * // Get recent messages
 * const recent = await searchService.getRecentMessages('123456789012345678', 50);
 *
 * // Get specific message
 * const message = await searchService.getMessageById('123456789012345678', '987654321098765432');
 * ```
 */
export function createMessageSearchService(options: MessageSearchServiceOptions): MessageSearchService {
    const {
        fetcher,
        summarizer,
        defaultLimit = DEFAULT_LIMIT,
        defaultTimeRangeDays = DEFAULT_TIME_RANGE_DAYS,
    } = options;

    /**
     * The overflow of a search: the newer matches that it leaves out, with summaries of the first
     * 100 of them. A failed summary leaves the count, because the messages found are still good.
     */
    async function describeNewer(channelId: ChannelId, newer: DiscordSearchResult[], summarize: boolean): Promise<SearchResponse['overflow']> {
        if(summarize) {
            const cappedOverflow = newer.slice(0, MAX_OVERFLOW_FOR_SUMMARY);
            try {
                const batchSummaries = await summarizer.summarizeMessageBatch(cappedOverflow);
                return {
                    mode:            'summarized',
                    count:           newer.length,
                    batchSummaries,
                    summarizedCount: cappedOverflow.length,
                    ...(newer.length > MAX_OVERFLOW_FOR_SUMMARY && {
                        hint: 'Newer fetched matches beyond the summaries are not represented; narrow the time range to inspect them',
                    }),
                };
            } catch (err) {
                logger.warn({ err, channelId, count: newer.length }, 'Discord search could not summarize the messages it left out');
            }
        }
        return {
            mode:  'count-only',
            count: newer.length,
            hint:  'Newer fetched matches were not returned; narrow the time range to inspect them',
        };
    }

    /**
     * Main search implementation.
     */
    async function searchMessages(params: SearchParamsInput, searchOptions?: SearchOptions): Promise<SearchResponse> {
        const { channelId: channelIdInput, query, author, skipEmpty, startTime, endTime, limit = defaultLimit, keep, summarizeOverflow = true } = params;

        // Parse channelId to ensure it's a valid ChannelId
        const channelId = createChannelId(channelIdInput);

        // 1. Calculate time range (default: last N days)
        const now = new Date();
        const effectiveEnd = endTime ?? now;
        const effectiveStart = startTime ?? new Date(now.getTime() - defaultTimeRangeDays * 24 * 60 * 60 * 1000);

        // 2. Fetch messages from Discord API
        const fetchResult = await fetcher.fetchMessages({
            channelId,
            startTime: effectiveStart,
            endTime:   effectiveEnd,
            ...(searchOptions?.fetchLimit !== undefined && { limit: searchOptions.fetchLimit }),
        });

        // 3. Start with all fetched messages, then sort chronologically (oldest first).
        let allMessages: DiscordSearchResult[] = fetchResult.messages.toSorted((a, b) => a.id.localeCompare(b.id));

        // 4. Filter by text query and author if provided.
        if(query) {
            const lowerQuery = query.toLowerCase();
            allMessages = allMessages.filter(msg =>
                msg.content.toLowerCase().includes(lowerQuery));
        }
        if(author) {
            allMessages = allMessages.filter(msg => isWrittenBy(msg, author));
        }
        if(skipEmpty) {
            allMessages = allMessages.filter(msg => msg.content !== '' || msg.attachments.length > 0);
        }

        // 5. Apply limit and handle overflow from the fetched, filtered set.
        const matchedInFetched = allMessages.length;
        const keepNewest = keep === 'newest';
        const newestPageStart = Math.max(allMessages.length - limit, 0);
        const returnMessages = keepNewest
            ? allMessages.slice(newestPageStart)
            : allMessages.slice(0, limit);

        let overflow: SearchResponse['overflow'] = undefined;
        if(allMessages.length > limit) {
            // A search that keeps the newest page, so its overflow is older and only counted.
            overflow = keepNewest
                ? {
                    mode:  'count-only',
                    count: newestPageStart,
                    hint:  'Older fetched messages were not returned; use searchMessages with startTime/endTime for summaries',
                }
                : await describeNewer(channelId, allMessages.slice(limit), summarizeOverflow);
        }

        return {
            messages: returnMessages,
            overflow,
            metadata: {
                coverage:  fetchResult.limitReached ? 'limitReached' : 'complete',
                fetched:   fetchResult.messages.length,
                matchedInFetched,
                timeRange: {
                    start: effectiveStart.toISOString(),
                    end:   effectiveEnd.toISOString(),
                },
                query,
            },
        };
    }

    /**
     * Get recent messages (convenience method).
     */
    async function getRecentMessages(channelId: string, limit?: number): Promise<SearchResponse> {
        const effectiveLimit = limit ?? defaultLimit;
        return searchMessages(
            {
                channelId: createChannelId(channelId),
                limit:     effectiveLimit,
                keep:      'newest',
            },
            {
                fetchLimit: effectiveLimit + 50,
            }
        );
    }

    /**
     * Get a single message by ID.
     */
    async function getMessageById(channelId: string, messageId: string): Promise<DiscordSearchResult | null> {
        return fetcher.fetchById(channelId, messageId);
    }

    /**
     * Get multiple messages by IDs.
     */
    async function getMessagesById(channelId: string, messageIds: string[]): Promise<DiscordSearchResult[]> {
        return fetcher.fetchByIds(channelId, messageIds);
    }

    return {
        searchMessages,
        getRecentMessages,
        getMessageById,
        getMessagesById,
    };
}
