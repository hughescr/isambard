/**
 * Inbox Manager
 *
 * Core manager for tracking and managing unread Discord messages.
 * Maintains an in-memory queue of unread messages, loaded on startup by fetching
 * messages since the last checkpoint. Provides methods for MCP tools to query and
 * manage unread state.
 *
 * Architecture:
 * - In-memory storage: Map<channelId, UnreadMessage[]>
 * - Persistence: CheckpointManager for saving read positions
 * - Message fetching: MessageSearchService for historical messages
 * - Startup: loadUnread() fetches messages since last checkpoint
 * - Runtime: trackChannel() registers new channels, recordActivity() updates checkpoints
 */

import { logger } from '@hughescr/logger';
import { hasUnhandled, type CheckpointManager } from './checkpoint-manager';
import { type InboxConfig, DEFAULT_INBOX_CONFIG  } from './config';
import { SeenMessages } from './seen-messages';
import type { DiscordChannelCheckpoint, UnreadMessage, UnreadOverview } from './types';
import { ChannelNotAccessibleError, MessageFetchError } from '@/errors';
import type { ChannelRegistryManager } from '@/integrations/discord/channel-registry';
import { mapBounded } from '@/integrations/discord/map-bounded';
import type { MessageSearchService } from '@/integrations/discord/message-history/search';
import type { ChannelId, ChannelScope } from '@/integrations/discord/types';

/**
 * Channel metadata cache entry.
 * Optional metadata stored when available from Discord events.
 */
interface ChannelMetadata {
    /** Human-readable channel name for display */
    channelName: string
    /** Channel scope where the channel exists. */
    guildId:     ChannelScope
}

/**
 * Options for creating an InboxManager.
 */
interface InboxManagerOptions {
    /** Checkpoint manager for loading/saving read positions */
    checkpointManager:    CheckpointManager
    /** Message search service for fetching historical messages */
    messageSearchService: MessageSearchService
    /** Channel registry for managing monitored channels */
    channelRegistry:      ChannelRegistryManager
    /** Bot user ID to filter out bot's own messages from unread inbox (can be set later via setBotUserId) */
    botUserId?:           string
    /** Optional configuration overrides */
    config?:              Partial<InboxConfig>
}

/** A checkpoint that has a HANDLED watermark. */
type WatermarkedCheckpoint = DiscordChannelCheckpoint & { handled: NonNullable<DiscordChannelCheckpoint['handled']> };

/** The time limit of one channel's search in {@link InboxManager.loadUnread}: as long as discord.js waits for one request. */
const UNREAD_SEARCH_LIMIT_SECONDS = 15;

const DAY_MS = 24 * 60 * 60 * 1000;

/** What {@link InboxManager.loadUnread} needs to know about a lost connection to Discord. */
export interface ConnectionLoss {
    /** When the connection was lost. */
    at:        Date
    /** What {@link InboxManager.readPositions} returned then; empty when it failed. */
    positions: ReadonlyMap<ChannelId, string>
}

/** Settles as `search` does, but rejects at the time limit: at a start, every new message waits until the unread mail is loaded. */
async function withinSearchLimit<T>(channelId: ChannelId, search: Promise<T>): Promise<T> {
    const limit = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
        limit.reject(new MessageFetchError(channelId, `no answer within ${UNREAD_SEARCH_LIMIT_SECONDS} seconds`));
    }, UNREAD_SEARCH_LIMIT_SECONDS * 1000);
    try {
        return await Promise.race([search, limit.promise]);
    } finally {
        clearTimeout(timer);
    }
}

/** Orders messages by snowflake: by creation time, and by Discord's own order within one millisecond. */
function bySnowflake(a: { id: string }, b: { id: string }): number {
    return Number(BigInt(a.id) - BigInt(b.id));
}

/** The message with the highest snowflake, or undefined for none. */
function newestMessage(messages: readonly UnreadMessage[]): UnreadMessage | undefined {
    return messages.toSorted(bySnowflake).at(-1);
}

/**
 * Manages the in-memory unread message queue.
 * Coordinates with CheckpointManager for persistence and MessageSearchService for fetching.
 *
 * @example
 * ```typescript
 * const inboxManager = new InboxManager({
 *   checkpointManager,
 *   messageSearchService,
 *   channelRegistry,
 *   botUserId: client.user.id,
 *   config: { maxCatchUpMessages: 50 },
 * });
 *
 * // Optionally update channel metadata for better display names
 * inboxManager.updateChannelMetadata(
 *   createChannelId('123456789'),
 *   'general',
 *   createGuildId('987654321')
 * );
 *
 * // Load unread messages on startup (automatically initializes checkpoints)
 * const unreadCount = await inboxManager.loadUnread();
 * console.log(`Loaded ${unreadCount} unread messages`);
 *
 * // Query unread messages
 * const overview = inboxManager.getUnreadOverview();
 * const channelMessages = inboxManager.getChannelMessages(channelId);
 *
 * // Mark messages as read
 * await inboxManager.markAsRead(channelId, ['msgId1', 'msgId2']);
 * await inboxManager.markChannelRead(channelId);
 *
 * // Record new activity
 * await inboxManager.recordActivity(channelId, guildId, messageId, timestamp);
 * ```
 */
export class InboxManager {
    private readonly checkpointManager:    CheckpointManager;
    private readonly messageSearchService: MessageSearchService;
    private readonly channelRegistry:      ChannelRegistryManager;
    private readonly config:               InboxConfig;
    private botUserId?:                    string;

    /** In-memory storage of unread messages by channel */
    private readonly unreadMessages = new Map<ChannelId, UnreadMessage[]>();

    /** Optional channel metadata cache for name lookups (populated from Discord events) */
    private readonly channelMetadata = new Map<ChannelId, ChannelMetadata>();

    /**
     * Per channel, the position from which a search that did not finish started. The next catch-up
     * starts there again, because a live message can have moved the saved position since.
     */
    private readonly unsearchedSince = new Map<ChannelId, Date>();

    /** The messages that Izzy gets by another way than the unread mail: see {@link noteSeen}. */
    private readonly seen: SeenMessages;

    constructor(options: InboxManagerOptions) {
        this.checkpointManager = options.checkpointManager;
        this.messageSearchService = options.messageSearchService;
        this.channelRegistry = options.channelRegistry;
        this.botUserId = options.botUserId;
        this.config = { ...DEFAULT_INBOX_CONFIG, ...options.config };
        this.seen = new SeenMessages(this.config.maxCatchUpAgeDays * DAY_MS);
    }

    /**
     * Sets the bot user ID for filtering bot messages from the inbox.
     * Should be called after the Discord client is ready and user ID is available.
     *
     * @param botUserId - The bot's Discord user ID
     *
     * @example
     * ```typescript
     * // After Discord client is ready
     * inboxManager.setBotUserId(client.user.id);
     * ```
     */
    setBotUserId(botUserId: string): void {
        this.botUserId = botUserId;

        logger.debug({
            botUserId,
            msg: 'Bot user ID set for inbox filtering',
        });
    }

    /**
     * Updates channel metadata cache with channel name and guild ID.
     * This is optional metadata used for display purposes.
     * Should be called when channel information becomes available (e.g., from Discord events).
     *
     * @param channelId - Discord channel ID
     * @param channelName - Human-readable channel name
     * @param guildId - Channel scope where the channel exists
     *
     * @example
     * ```typescript
     * inboxManager.updateChannelMetadata(
     *   createChannelId('123456789'),
     *   'general',
     *   createGuildId('987654321')
     * );
     * ```
     */
    updateChannelMetadata(channelId: ChannelId, channelName: string, guildId: ChannelScope): void {
        this.channelMetadata.set(channelId, { channelName, guildId });

        logger.debug({
            channelId,
            channelName,
            guildId,
            msg: 'Channel metadata updated',
        });
    }

    /**
     * Reads the saved reading position (`lastSeenAt`) of every channel. Call it when the connection
     * to Discord is lost, and give the result to {@link loadUnread} in a {@link ConnectionLoss} once
     * there is a new connection: the first live message after the gap moves the saved position past
     * the missed messages.
     */
    async readPositions(): Promise<ReadonlyMap<ChannelId, string>> {
        const checkpoints = await this.checkpointManager.listAll();
        return new Map(checkpoints.map(checkpoint => [checkpoint.channelId, checkpoint.lastSeenAt]));
    }

    /**
     * Records a message that Izzy gets by another way than the unread mail (live, or in a replay),
     * so that no search lists it too, and takes it out of the unread mail if one already did.
     * In memory only. {@link forgetSeen} undoes it.
     */
    noteSeen(channelId: ChannelId, messageId: string): void {
        this.seen.add(messageId);
        this.setRead(channelId, messageId, true);
    }

    /**
     * Records that Izzy does not get a noted message after all. It is unread mail again if a search
     * has found it already, and otherwise a later search can find it.
     */
    forgetSeen(channelId: ChannelId, messageId: string): void {
        this.seen.delete(messageId);
        this.setRead(channelId, messageId, false);
    }

    /** Marks a message in memory, if a search has found it. */
    private setRead(channelId: ChannelId, messageId: string, isRead: boolean): void {
        const listed = this.getMessage(channelId, messageId);
        if(listed) {
            listed.isRead = isRead;
        }
    }

    /**
     * Adds the messages that a search found to the unread mail, without those that are already
     * listed there. One that Izzy gets by another way is added as read, so that {@link forgetSeen}
     * can still make it unread.
     * @returns How many unread messages were added
     */
    private addUnread(channelId: ChannelId, found: readonly UnreadMessage[]): number {
        const added = found.filter(({ id }) => !this.getMessage(channelId, id));
        // Stryker disable next-line llm: `length > 0` and `length >= 1` are equivalent for an array length (a non-negative integer)
        if(added.length > 0) {
            this.unreadMessages.set(channelId, [...this.unreadMessages.get(channelId) ?? [], ...added]);
        }
        for(const message of added) {
            if(this.seen.has(message.id)) {
                message.isRead = true;
            }
        }
        return added.filter(message => !message.isRead).length;
    }

    /**
     * The time after which messages of a channel are known to be missing: the start of a search
     * that did not finish, or the position at the loss of the connection. A channel without a
     * position at the loss starts at the loss, because a position that was saved later can be past
     * the missed messages.
     * @returns undefined when no message is known to be missing
     */
    private missingSince({ channelId, lastSeenAt }: DiscordChannelCheckpoint, loss: ConnectionLoss | undefined): Date | undefined {
        const unsearched = this.unsearchedSince.get(channelId);
        if(unsearched || !loss) {
            return unsearched;
        }
        const position = loss.positions.get(channelId);
        return new Date(position ?? Math.min(Date.parse(lastSeenAt), loss.at.getTime()));
    }

    /**
     * Loads unread messages for all monitored channels since their last checkpoint.
     * Call this on bot startup after clientReady to populate the inbox with messages
     * that arrived while the bot was offline, and after a new connection to Discord.
     *
     * Algorithm:
     * 1. Get unmuted channels from ChannelRegistryManager
     * 2. Load or initialize checkpoint for each channel (sets lastSeenAt to now if missing)
     * 3. Calculate time gap since lastSeenAt, or since the start of a search that did not finish,
     *    or since the position at the `loss` (a channel without one: since the loss)
     * 4. Skip channels with gaps smaller than minGapDurationMs (avoid noise), but only when
     *    lastSeenAt is the start: after a lost connection a short gap counts too
     * 5. Limit catch-up to maxCatchUpAgeDays to avoid overwhelming the inbox
     * 6. Fetch messages using MessageSearchService, for at most 15 seconds per channel
     * 7. Add messages in memory as UnreadMessage objects, each once
     * 8. Log errors but continue processing other channels (resilient to failures)
     *
     * @param loss - The loss of the connection to Discord, when this is the search after it
     * @returns Number of unread messages added across all channels
     *
     * @example
     * ```typescript
     * // On bot startup
     * const totalUnread = await inboxManager.loadUnread();
     * console.log(`Loaded ${totalUnread} unread messages across ${inboxManager.unreadMessages.size} channels`);
     * ```
     */
    async loadUnread(loss?: ConnectionLoss): Promise<number> {
        // Get unmuted channels from registry instead of static list
        const channels = await this.channelRegistry.getUnmutedChannels();
        const startMs = Date.now();

        logger.info({
            channelCount: channels.length,
            msg:          'Loading unread messages...',
        });

        const outcomes = await mapBounded(channels, 5, async (channel, index) => {
            const channelId = channel.channelId;

            logger.debug({
                index:       index + 1,
                total:       channels.length,
                channelName: channel.channelName,
                msg:         'Loading channel...',
            });
            try {
                // Initialize checkpoint if it doesn't exist (creates new checkpoint with lastSeenAt = now)
                await this.checkpointManager.initializeIfMissing(channelId, channel.guildId);

                // Load the checkpoint (now guaranteed to exist)
                const checkpoint = await this.checkpointManager.load(channelId);

                // If checkpoint doesn't exist after initialization, skip this channel
                if(!checkpoint) {
                    logger.warn({
                        channelId,
                        msg: 'Checkpoint missing after initialization',
                    });
                    return { status: 'skipped' as const, channelId, messages: [] as UnreadMessage[] };
                }

                // Skip if gap is too small (avoid noise from a quick restart), unless messages are known to be missing
                const missingSince = this.missingSince(checkpoint, loss);
                const lastSeen = missingSince ?? new Date(checkpoint.lastSeenAt);
                const now = new Date();
                const gapMs = now.getTime() - lastSeen.getTime();

                if(missingSince === undefined && gapMs < this.config.minGapDurationMs) {
                    logger.debug({
                        channelId,
                        gapMs,
                        minGapMs: this.config.minGapDurationMs,
                        msg:      'Skipping channel - gap too small',
                    });
                    return { status: 'success' as const, channelId, messages: [] as UnreadMessage[] };
                }

                // Limit catch-up age to prevent overwhelming the inbox
                const effectiveStartTime = new Date(Math.max(lastSeen.getTime() + 1, this.oldestCatchUpMs(now.getTime())));

                this.unsearchedSince.set(channelId, lastSeen);
                const response = await withinSearchLimit(channelId, this.messageSearchService.searchMessages({
                    channelId,
                    startTime: effectiveStartTime,
                    endTime:   now,
                    limit:     this.config.maxCatchUpMessages,
                }));
                this.unsearchedSince.delete(channelId);
                if(response.metadata.coverage !== 'complete') {
                    logger.warn({ channelId, coverage: response.metadata.coverage, fetched: response.metadata.fetched, matchedInFetched: response.metadata.matchedInFetched }, 'Discord inbox catch-up reached message fetch limit');
                }

                // Filter out bot messages (if botUserId is set) and convert to UnreadMessage format.
                // filter and map preserve the empty-result contract without a separate branch.
                const filteredMessages = response.messages.filter(msg => !this.botUserId || msg.author.id !== this.botUserId);
                const unreadMessages = filteredMessages.map(msg => ({
                    id:          msg.id,
                    channelId,
                    channelName: channel.channelName,
                    guildId:     channel.guildId,
                    author:      msg.author.displayName,
                    content:     msg.content,
                    timestamp:   msg.timestamp,
                    isRead:      false,
                }));

                if(unreadMessages.length > 0) {
                    logger.info({
                        channelId,
                        channelName:  channel.channelName,
                        messageCount: unreadMessages.length,
                        msg:          `Loaded ${unreadMessages.length} unread messages for channel`,
                    });
                }
                return { status: 'success' as const, channelId, messages: unreadMessages };
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                logger.warn({
                    channelId,
                    error,
                    msg: `Failed to load unread messages for channel: ${message}`,
                });
                // Continue processing other channels despite errors
                return { status: 'failed' as const, channelId, messages: [] as UnreadMessage[] };
            }
        });

        let totalLoaded = 0;
        for(const outcome of outcomes) {
            totalLoaded += this.addUnread(outcome.channelId, outcome.messages);
        }
        const successCount = outcomes.filter(outcome => outcome.status === 'success').length;
        const failCount = outcomes.filter(outcome => outcome.status === 'failed').length;

        logger.info({
            successCount,
            failCount,
            elapsedMs: Date.now() - startMs,
            msg:       'Loaded unread messages summary',
        });
        logger.info({
            totalLoaded,
            channelCount: this.unreadMessages.size,
            msg:          `Inbox loaded: ${totalLoaded} unread messages across ${this.unreadMessages.size} channels`,
        });

        return totalLoaded;
    }

    /** The oldest message time, in epoch milliseconds, that a catch-up or a replay goes back to. */
    private oldestCatchUpMs(nowMs: number): number {
        return nowMs - (this.config.maxCatchUpAgeDays * DAY_MS);
    }

    /**
     * Returns high-level overview of all unread messages.
     * Provides summary data for the getUnreadOverview MCP tool.
     *
     * @returns Overview containing total unread count and per-channel summaries
     *
     * @example
     * ```typescript
     * const overview = inboxManager.getUnreadOverview();
     * console.log(`Total unread: ${overview.totalUnread}`);
     * for (const channel of overview.channels) {
     *   console.log(`${channel.channelName}: ${channel.messageCount} messages`);
     * }
     * ```
     */
    getUnreadOverview(): UnreadOverview {
        let totalUnread = 0;
        const channels: UnreadOverview['channels'] = [];

        for(const [channelId, messages] of this.unreadMessages) {
            // Stryker disable next-line llm: unread count = length - read count is an identity because `!m.isRead` and `m.isRead` partition the array; no input distinguishes the two forms
            const unreadCount = messages.filter(m => !m.isRead).length;
            if(unreadCount > 0) {
                const metadata = this.channelMetadata.get(channelId);
                channels.push({
                    channelId,
                    channelName:  metadata?.channelName ?? channelId,
                    messageCount: unreadCount,
                });
                totalUnread += unreadCount;
            }
        }

        return { totalUnread, channels };
    }

    /**
     * Gets unread messages for a specific channel.
     * Used by MCP tools to retrieve full message content for a channel.
     *
     * @param channelId - Discord channel ID
     * @returns Array of unread messages (empty if channel has no unread messages)
     *
     * @example
     * ```typescript
     * const messages = inboxManager.getChannelMessages(channelId);
     * for (const msg of messages) {
     *   console.log(`${msg.author}: ${msg.content}`);
     * }
     * ```
     */
    getChannelMessages(channelId: ChannelId): UnreadMessage[] {
        return (this.unreadMessages.get(channelId) ?? []).filter(m => !m.isRead);
    }

    /**
     * Gets a specific message by ID.
     * Used to retrieve individual message details.
     *
     * @param channelId - Discord channel ID
     * @param messageId - Discord message ID
     * @returns The message if found, undefined otherwise
     *
     * @example
     * ```typescript
     * const message = inboxManager.getMessage(channelId, messageId);
     * if (message) {
     *   console.log(`Found: ${message.author}: ${message.content}`);
     * }
     * ```
     */
    getMessage(channelId: ChannelId, messageId: string): UnreadMessage | undefined {
        return (this.unreadMessages.get(channelId) ?? []).find(msg => msg.id === messageId);
    }

    /**
     * Marks specific messages as read and updates checkpoint.
     * Updates both in-memory state and persistent checkpoint storage: `loadUnread` does not list
     * them again, and `replayUnhandled` does not submit them again unless an older received
     * message is still unhandled (see {@link CheckpointManager.recordRead}).
     *
     * @param channelId - Discord channel ID
     * @param messageIds - Array of message IDs to mark as read
     *
     * @example
     * ```typescript
     * // Mark specific messages as read after processing
     * await inboxManager.markAsRead(channelId, ['msg1', 'msg2', 'msg3']);
     * ```
     */
    async markAsRead(channelId: ChannelId, messageIds: string[]): Promise<void> {
        // Stryker disable next-line llm: the map is only written at loadUnread with non-empty arrays, so `|| []` is unreachable and a missing channel falls through to a zero-iteration loop with no checkpoint write, log or state change either way
        const messages = this.unreadMessages.get(channelId);
        if(!messages) {
            return;
        }

        const messageIdSet = new Set(messageIds);
        const readMessages = messages.filter(msg => messageIdSet.has(msg.id));
        for(const msg of readMessages) {
            msg.isRead = true;
        }

        // Update checkpoint if we marked any messages
        const latestMessage = newestMessage(readMessages);
        if(latestMessage) {
            await this.checkpointManager.recordRead(channelId, latestMessage.guildId, latestMessage.id, latestMessage.timestamp);

            logger.debug({
                channelId,
                messageCount:    messageIds.length,
                latestTimestamp: latestMessage.timestamp,
                msg:             `Marked ${messageIds.length} messages as read`,
            });
        }
    }

    /**
     * Takes messages that a completed boot-time replay turn already gave to Izzy out of the unread
     * mail, in memory only: a receipt can be recorded between `loadUnread` and the replay, and the
     * message is then in both. A later catch-up does not list them again either. The replay itself
     * moves the HANDLED watermark.
     *
     * @param channelId - Discord channel ID
     * @param messageIds - IDs of the replayed messages
     */
    markReplayed(channelId: ChannelId, messageIds: ReadonlySet<string>): void {
        for(const messageId of messageIds) {
            this.noteSeen(channelId, messageId);
        }
    }

    /**
     * Marks all messages in a channel as read and updates checkpoint.
     * Convenience method for clearing all unread messages in a channel.
     *
     * @param channelId - Discord channel ID
     *
     * @example
     * ```typescript
     * // Mark entire channel as read
     * await inboxManager.markChannelRead(channelId);
     * console.log('Channel marked as read');
     * ```
     */
    async markChannelRead(channelId: ChannelId): Promise<void> {
        const messages = this.unreadMessages.get(channelId) ?? [];
        for(const msg of messages) {
            msg.isRead = true;
        }

        // Update checkpoint to latest message
        const latestMessage = newestMessage(messages);
        if(latestMessage) {
            await this.checkpointManager.recordRead(channelId, latestMessage.guildId, latestMessage.id, latestMessage.timestamp);

            logger.info({
                channelId,
                messageCount:    messages.length,
                latestTimestamp: latestMessage.timestamp,
                msg:             'Channel marked as read',
            });
        }
    }

    /**
     * Records the receipt of a message in a channel (moves lastSeen up to it), before it is
     * answered. In a channel that has no HANDLED watermark yet, this also stores one just before
     * the message, so that {@link replayUnhandled} finds this message if the process stops without
     * answering. It finds none before it, also not an older one whose receipt is recorded later.
     *
     * @param channelId - Discord channel ID
     * @param guildId - Channel scope where the channel exists
     * @param messageId - Discord message ID received
     * @param timestamp - ISO 8601 timestamp of the message
     *
     * @example
     * ```typescript
     * // On receipt of a new message
     * await inboxManager.recordActivity(
     *   channelId,
     *   guildId,
     *   message.id,
     *   message.timestamp
     * );
     * ```
     */
    async recordActivity(channelId: ChannelId, guildId: ChannelScope, messageId: string, timestamp: string): Promise<void> {
        await this.checkpointManager.updateLastSeen(channelId, guildId, timestamp, messageId, {
            messageId: (BigInt(messageId) - 1n).toString(),
            at:        new Date(Date.parse(timestamp) - 1).toISOString(),
        });

        logger.debug({
            channelId,
            messageId,
            timestamp,
            msg: 'Channel activity recorded',
        });
    }

    /**
     * Returns the total count of unread messages across all channels.
     *
     * @example
     * ```typescript
     * console.log(`You have ${inboxManager.totalUnread} unread messages`);
     * ```
     */
    get totalUnread(): number {
        let total = 0;
        for(const messages of this.unreadMessages.values()) {
            total += messages.filter(m => !m.isRead).length;
        }
        return total;
    }

    /**
     * Checks if there are any unread messages.
     *
     * @example
     * ```typescript
     * if (inboxManager.hasUnread) {
     *   console.log('You have unread messages!');
     * }
     * ```
     */
    get hasUnread(): boolean {
        return this.totalUnread > 0;
    }

    /**
     * Gets the channel name for a channel ID from the metadata cache.
     * Returns undefined if no metadata is cached for this channel.
     *
     * @param channelId - Discord channel ID
     * @returns Channel name or undefined if not in cache
     *
     * @example
     * ```typescript
     * const name = inboxManager.getChannelName(channelId);
     * console.log(name ?? 'Unknown channel');
     * ```
     */
    getChannelName(channelId: ChannelId): string | undefined {
        return this.channelMetadata.get(channelId)?.channelName;
    }

    /**
     * Advances the per-channel HANDLED watermark once a batch's envelope has finished being
     * handled (sent, `@@NO_RESPONSE@@` skip, or outbox-queued). Delegates to
     * {@link CheckpointManager.updateHandled}, which is a no-op when the existing watermark is
     * already at or ahead of `messageId` and throws if the channel has no checkpoint yet.
     *
     * @param channelId - Discord channel ID
     * @param messageId - Discord message ID (snowflake) of the newest message in the handled batch
     * @param at - ISO 8601 creation time of that message
     *
     * @example
     * ```typescript
     * await inboxManager.recordHandled(channelId, newestBatchMessage.id, newestBatchMessage.createdAt.toISOString());
     * ```
     */
    async recordHandled(channelId: ChannelId, messageId: string, at: string): Promise<void> {
        await this.checkpointManager.updateHandled(channelId, messageId, at);

        logger.debug({
            channelId,
            messageId,
            at,
            msg: 'Channel handled watermark recorded',
        });
    }

    /**
     * Replays messages that were received (checkpointed via `recordActivity`/`updateLastSeen`)
     * but never handled before a stop or crash — everything after each channel's HANDLED watermark,
     * up to and including its last-seen message. Used by the boot sequence (P10) to answer the
     * received-but-unhandled messages, via a dedicated Discord search per channel rather than the
     * in-memory unread map (`loadUnread`/`unreadMessages` are untouched by this method).
     *
     * The watermark is one position per channel, not a state per message: a message whose turn
     * failed is passed over once a later message of its channel is handled.
     *
     * A channel with no `handled` field has no known replay baseline and replays nothing. A channel
     * whose last-seen message is not newer than its watermark has nothing unhandled, and one whose
     * last-seen message is older than `maxCatchUpAgeDays` (the limit of `loadUnread`) is too old;
     * both are skipped without querying Discord. No replay goes back further than that limit,
     * so an older unanswered message is not replayed. A channel that Discord no longer gives
     * access to (deleted, for example) is logged and skipped, so that it cannot keep the others
     * from being replayed at every start; any other search failure ends the replay.
     *
     * @param options.excludeChannelIds - Channels to skip entirely (e.g. a well-known channel
     * routed to a different conductor, such as perch-time — P12 routes that channel's replay to
     * the perch conductor instead).
     * @returns Unread messages for every unhandled channel, channel-major (grouped per channel,
     * each channel's messages in ascending snowflake/id order)
     *
     * @example
     * ```typescript
     * const replayed = await inboxManager.replayUnhandled({ excludeChannelIds: new Set([perchTimeChannelId]) });
     * ```
     */
    async replayUnhandled(options?: { excludeChannelIds?: ReadonlySet<ChannelId> }): Promise<UnreadMessage[]> {
        const excludeChannelIds = options?.excludeChannelIds;
        const oldestMs = this.oldestCatchUpMs(Date.now());
        const checkpoints = await this.checkpointManager.listAll();
        const eligible = checkpoints.filter((checkpoint): checkpoint is WatermarkedCheckpoint =>
            checkpoint.handled !== undefined
            && !excludeChannelIds?.has(checkpoint.channelId)
            && hasUnhandled(checkpoint.handled, checkpoint)
            && Date.parse(checkpoint.lastSeenAt) >= oldestMs
        );

        const replayed: UnreadMessage[] = [];
        for(const checkpoint of eligible) {
            try {
                // eslint-disable-next-line no-await-in-loop -- rate-limited Discord replay search; stop before later channels on failure
                replayed.push(...await this.findUnhandled(checkpoint, oldestMs));
            } catch (error) {
                if(!(error instanceof ChannelNotAccessibleError)) {
                    throw error;
                }
                logger.warn({ channelId: checkpoint.channelId, msg: 'Cannot replay unanswered messages: Discord channel is not accessible' });
            }
        }

        return replayed;
    }

    /**
     * Fetches one channel's messages after its HANDLED watermark but not older than `oldestMs`, up
     * to and including its last-seen message, oldest first and without the bot's own.
     *
     * The search turns each time into the LOWEST snowflake of its millisecond: the start is
     * inclusive and the end is exclusive. So the end is one millisecond after the last-seen
     * message, or the search would leave that message out; any later message of that same
     * millisecond comes with it. The start stays on the watermark's own millisecond, which can also
     * hold an unhandled message; the snowflake filter removes the rest.
     */
    private async findUnhandled({ channelId, guildId, handled, lastSeenAt }: WatermarkedCheckpoint, oldestMs: number): Promise<UnreadMessage[]> {
        const response = await this.messageSearchService.searchMessages({
            channelId,
            startTime: new Date(Math.max(Date.parse(handled.at), oldestMs)),
            endTime:   new Date(Date.parse(lastSeenAt) + 1),
            limit:     this.config.maxCatchUpMessages,
        });
        if(response.metadata.coverage !== 'complete') {
            logger.warn({ channelId, coverage: response.metadata.coverage, fetched: response.metadata.fetched, matchedInFetched: response.metadata.matchedInFetched }, 'Discord inbox replay reached message fetch limit');
        }

        const handledMessageIdBig = BigInt(handled.messageId);
        const channelName = this.channelMetadata.get(channelId)?.channelName ?? channelId;
        // Stryker disable next-line llm: response.messages is a fresh slice owned by this call, and the trailing toSorted by snowflake fixes the only observable order, so an in-place reverse first is unobservable
        return response.messages
            .filter(msg => BigInt(msg.id) > handledMessageIdBig)
            .filter(msg => !this.botUserId || msg.author.id !== this.botUserId)
            .toSorted(bySnowflake)
            .map(msg => ({
                id:        msg.id,
                channelId,
                channelName,
                guildId,
                author:    msg.author.displayName,
                authorId:  msg.author.id,
                content:   msg.content,
                timestamp: msg.timestamp,
                isRead:    false,
            }));
    }
}
