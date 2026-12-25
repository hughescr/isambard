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
import { lastSeenPosition, unansweredStretch, type CheckpointManager } from './checkpoint-manager';
import { type InboxConfig, DEFAULT_INBOX_CONFIG  } from './config';
import { SeenMessages } from './seen-messages';
import type { ChannelPosition, DiscordChannelCheckpoint, UnreadMessage, UnreadOverview, UnrecoveredStretch } from './types';
import { ChannelNotAccessibleError, MessageFetchError } from '@/errors';
import type { ChannelRegistryManager } from '@/integrations/discord/channel-registry';
import { mapBounded } from '@/integrations/discord/map-bounded';
import { mentionsUser } from '@/integrations/discord/mentions';
import type { MessageSearchService } from '@/integrations/discord/message-history/search';
import { snowflakeToTimestamp } from '@/integrations/discord/message-history/snowflake';
import type { DiscordSearchResult } from '@/integrations/discord/message-history/types';
import { isDmScope, type ChannelId, type ChannelScope } from '@/integrations/discord/types';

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

/** The messages to search for: those after one place, up to and including another one, or up to now without it. */
interface SearchedStretch {
    after:    ChannelPosition
    through?: ChannelPosition
}

/** Whether a message is in a stretch. The search goes by milliseconds, and these can hold more messages than the stretch. */
function isWithin(messageId: string, { after, through }: SearchedStretch): boolean {
    return (after.messageId === undefined || BigInt(messageId) > BigInt(after.messageId))
      && (through?.messageId === undefined || BigInt(messageId) <= BigInt(through.messageId));
}

/** The time limit of one channel's search: as long as discord.js waits for one request. */
const UNREAD_SEARCH_LIMIT_SECONDS = 15;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The failure of a search that did not end within its time limit. */
class SearchLimitError extends MessageFetchError {
    constructor(channelId: ChannelId) {
        super(channelId, `no answer within ${UNREAD_SEARCH_LIMIT_SECONDS} seconds`);
    }
}

/** Settles as `search` does, but rejects at the time limit: at a start, every new message waits until the searches have ended. */
async function withinSearchLimit<T>(channelId: ChannelId, search: Promise<T>): Promise<T> {
    const limit = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
        limit.reject(new SearchLimitError(channelId));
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

    /** The messages that Izzy gets by another way than the unread mail: see {@link noteSeen}. */
    private readonly seen: SeenMessages;

    /** The unread messages of which Izzy knows: see {@link recordUnreadReported}. */
    private readonly reported = new WeakSet<UnreadMessage>();

    /** The unread messages that Izzy marked as read: {@link noteSeen} refuses them. */
    private readonly readAsMail = new WeakSet<UnreadMessage>();

    /** Counts the losses of the connection to Discord, so that each message belongs to the connection on which it arrived. */
    private connection = 0;

    /** Per channel, the connection of its last recorded live message: nothing after that message was missed on the same connection. */
    private readonly receivedOn = new Map<ChannelId, number>();

    /** When the connection was lost; undefined while there is one. */
    private lostAt: Date | undefined;

    /** When the connection was first lost and then replaced. In a channel that no search has reached, messages can be missing since then. */
    private missedSince: Date | undefined;

    /** Per channel, the time just before the first live message that Izzy did not get after all, in epoch milliseconds: see {@link forgetSeen}. */
    private readonly failedSince = new Map<ChannelId, number>();

    /**
     * The channels whose search has begun since the start, or since the last new connection, and has
     * not failed, without those in which a live message failed later. A channel that is not in the
     * registry, because its lookup failed for example, is not searched.
     */
    private readonly searched = new Set<ChannelId>();

    /** The channels in which Izzy knows what was missed before the start, or before the last new connection. */
    private readonly caughtUp = new Set<ChannelId>();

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
     * Records that the connection to Discord was lost. From here on, the first live message of each
     * channel keeps in the checkpoint what can be missing before it (see {@link recordActivity}).
     * Call it at each loss, also when a new connection fails before it is ready.
     */
    noteConnectionLost(): void {
        this.connection += 1;
        this.lostAt ??= new Date();
    }

    /**
     * Records that the lost connection resumed: nothing was missed since that loss, because Discord
     * then sends the events of the meantime itself. What was missed before the connection began
     * stays missing until a {@link loadUnread} has found it.
     */
    async noteConnectionResumed(): Promise<void> {
        this.lostAt = undefined;
        await this.dropReportedStretches();
    }

    /**
     * Records that a new connection replaced the lost one: a {@link loadUnread} has to find what was
     * sent in between. Call it before the first live message of the new connection.
     */
    noteConnectionReplaced(): void {
        if(!this.lostAt) {
            // discord.js replaces a socket that was already closing without a loss event.
            this.noteConnectionLost();
        }
        this.missedSince ??= this.lostAt;
        this.lostAt = undefined;
        this.searched.clear();
        this.caughtUp.clear();
    }

    /**
     * Records a message that Izzy gets by another way than the unread mail (live, or in a replay),
     * so that no search lists it too, and takes it out of the unread mail if one already did.
     * Call it as soon as a live message arrives: it belongs to the connection of that moment.
     * In memory only. {@link forgetSeen} undoes it.
     *
     * @returns False for a message that Izzy already read as unread mail: they must not get it again
     */
    noteSeen(channelId: ChannelId, messageId: string): boolean {
        const listed = this.getMessage(channelId, messageId);
        if(listed && this.readAsMail.has(listed)) {
            return false;
        }
        this.seen.add(messageId, this.connection);
        if(listed) {
            listed.isRead = true;
        }
        return true;
    }

    /**
     * Records that Izzy does not get a noted message after all. It is unread mail again if a search
     * has found it already. Otherwise a later search can find it, also after the next message of the
     * channel, which keeps it in the checkpoint as missing. A channel without a checkpoint gets one
     * just before the message; it is the channel's first message, for example. Never rejects.
     */
    async forgetSeen(channelId: ChannelId, guildId: ChannelScope, messageId: string): Promise<void> {
        this.seen.delete(messageId);
        const listed = this.getMessage(channelId, messageId);
        if(listed) {
            listed.isRead = false;
        }
        this.receivedOn.delete(channelId);
        this.searched.delete(channelId);
        this.caughtUp.delete(channelId);
        if(!this.failedSince.has(channelId)) {
            this.failedSince.set(channelId, snowflakeToTimestamp(messageId).getTime() - 1);
        }
        try {
            await this.checkpointManager.initializeIfMissing(channelId, guildId, this.missingSince(channelId));
        } catch (err) {
            logger.warn({ err, channelId, messageId, msg: 'Cannot save where the search for a message that failed must begin: only this process can still find it' });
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
     * Loads unread messages for all monitored channels since their last checkpoint.
     * Call this on bot startup after clientReady to populate the inbox with messages
     * that arrived while the bot was offline, and after a new connection to Discord.
     *
     * Algorithm:
     * 1. Get unmuted channels from ChannelRegistryManager
     * 2. Load or initialize checkpoint for each channel (sets lastSeenAt to now if missing, or to
     *    the time since when messages can be missing)
     * 3. Search in the unread stretches of the checkpoint, and from the last-seen message on
     * 4. Limit catch-up to maxCatchUpAgeDays to avoid overwhelming the inbox
     * 5. Fetch messages using MessageSearchService, for at most 15 seconds per channel
     * 6. Add messages in memory as UnreadMessage objects, each once
     * 7. Log errors but continue processing other channels (resilient to failures)
     *
     * @returns Number of unread messages added across all channels
     *
     * @example
     * ```typescript
     * // On bot startup
     * const totalUnread = await inboxManager.loadUnread();
     * console.log(`Loaded ${totalUnread} unread messages across ${inboxManager.unreadMessages.size} channels`);
     * ```
     */
    async loadUnread(): Promise<number> {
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
            // Before the search, so that a new connection or a failed receipt during it takes the channel out again.
            this.searched.add(channelId);
            try {
                await this.checkpointManager.initializeIfMissing(channelId, channel.guildId, this.missingSince(channelId));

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

                const stretches: SearchedStretch[] = this.unfinishedStretches(checkpoint, 'unread');
                // Nothing can be missing after a position of now: a new checkpoint, for example.
                if(Date.parse(checkpoint.lastSeenAt) < startMs) {
                    stretches.push({ after: lastSeenPosition(checkpoint) });
                }

                const foundMessages = await withinSearchLimit(channelId, this.searchStretches(channelId, stretches, 'catch-up'));
                // filter and map preserve the empty-result contract without a separate branch.
                const unreadMessages = foundMessages.map(msg => ({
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
            if(outcome.status !== 'success') {
                this.searched.delete(outcome.channelId);
            }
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

    /** Since when messages can be missing in a channel if it has no checkpoint; undefined when none can. */
    private missingSince(channelId: ChannelId): string | undefined {
        const sinceMs = Math.min((this.missedSince ?? this.lostAt)?.getTime() ?? Infinity, this.failedSince.get(channelId) ?? Infinity);
        return Number.isFinite(sinceMs) ? new Date(sinceMs).toISOString() : undefined;
    }

    /** Whether the last-seen message of a checkpoint came live to this process: what is unanswered up to there then came live too. */
    private isLastSeenNoted({ lastSeenMessageId }: DiscordChannelCheckpoint): boolean {
        return lastSeenMessageId !== undefined && this.seen.has(lastSeenMessageId);
    }

    /** The stretches of one kind that Izzy did not get yet, without those that are too old. */
    private unfinishedStretches({ unrecovered = [] }: DiscordChannelCheckpoint, kind: UnrecoveredStretch['kind']): UnrecoveredStretch[] {
        const oldestMs = this.oldestCatchUpMs(Date.now());
        return unrecovered.filter(stretch => stretch.kind === kind && Date.parse(stretch.through.at) >= oldestMs);
    }

    /**
     * Fetches the messages of some stretches of a channel, but none that are older than
     * `maxCatchUpAgeDays`, and none of the bot's own.
     *
     * The search turns each time into the LOWEST snowflake of its millisecond: the start is
     * inclusive and the end is exclusive. So the end is one millisecond after the last message, or
     * the search would leave that message out. The start stays on the millisecond of a known
     * message, which can also hold a missed one; {@link isWithin} removes the rest.
     */
    private async searchStretches(channelId: ChannelId, stretches: readonly SearchedStretch[], purpose: 'catch-up' | 'replay'): Promise<DiscordSearchResult[]> {
        const nowMs = Date.now();
        const found = await Promise.all(stretches.map(async (stretch) => {
            const { after, through } = stretch;
            const startMs = Date.parse(after.at) + (after.messageId === undefined ? 1 : 0);
            const { messages, metadata: { coverage, fetched, matchedInFetched } } = await this.messageSearchService.searchMessages({
                channelId,
                startTime:         new Date(Math.max(startMs, this.oldestCatchUpMs(nowMs))),
                endTime:           new Date(through ? Date.parse(through.at) + 1 : nowMs),
                limit:             this.config.maxCatchUpMessages,
                summarizeOverflow: false,
            });
            if(coverage !== 'complete') {
                logger.warn({ channelId, coverage, fetched, matchedInFetched }, `Discord inbox ${purpose} reached message fetch limit`);
            }
            return messages.filter(msg => isWithin(msg.id, stretch));
        }));
        return found.flat().filter(msg => !this.botUserId || msg.author.id !== this.botUserId);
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

    /** Marks messages as read in memory. One that Izzy already gets by another way is not read as mail: its receipt can still fail. */
    private setRead(messages: readonly UnreadMessage[]): void {
        for(const message of messages.filter(({ isRead }) => !isRead)) {
            message.isRead = true;
            this.readAsMail.add(message);
        }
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
        this.setRead(readMessages);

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
        this.setRead(messages);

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
     * It also keeps in the checkpoint what this message would hide (see `unrecovered` there), until
     * Izzy got it. That is what the former processes did not answer, at the first receipt of a
     * channel in this process; and the messages that can be missing before this one, at the first
     * receipt after the start and after each loss of the connection, unless Izzy already knows of them.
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
        // The connection can be lost between the arrival of a message and its receipt.
        const connection = this.seen.connectionOf(messageId) ?? this.connection;
        const isCaughtUp = !this.lostAt && this.caughtUp.has(channelId);
        await this.checkpointManager.updateLastSeen(channelId, guildId, timestamp, messageId, {
            justBefore: {
                messageId: (BigInt(messageId) - 1n).toString(),
                at:        new Date(Date.parse(timestamp) - 1).toISOString(),
            },
            unreadPending: !isCaughtUp && this.receivedOn.get(channelId) !== connection,
            missingSince:  this.missingSince(channelId),
            oldestAt:      new Date(this.oldestCatchUpMs(Date.now())).toISOString(),
        });
        this.receivedOn.set(channelId, connection);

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

    /** The unread messages of all channels. Take them together with an overview, for {@link recordUnreadReported}. */
    listUnread(): UnreadMessage[] {
        return [...this.unreadMessages.values()].flat().filter(message => !message.isRead);
    }

    /** Whether there is unread mail of which Izzy does not know yet: see {@link recordUnreadReported}. */
    get hasUnreported(): boolean {
        return this.listUnread().some(message => !this.reported.has(message));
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
     * Records that Izzy answered the replayed messages of a channel up to `messageId`, so that no
     * later start replays them again. See {@link CheckpointManager.recordReplayed}.
     */
    async recordReplayed(channelId: ChannelId, messageId: string, at: string): Promise<void> {
        await this.checkpointManager.recordReplayed(channelId, messageId, at);
    }

    /**
     * Records that Izzy knows of the unread mail that {@link loadUnread} found. Until then, the next
     * start or catch-up looks for the same mail again, also when live messages arrived since. It
     * does so afterwards too in a channel that was not searched, or whose search failed. After a new
     * connection since that search, only the messages that it found are known: the next search has to
     * find the others.
     *
     * @param told - The messages that Izzy was told of: {@link listUnread} at the moment when the
     * report was made. One that became unread since then is not known yet
     */
    async recordUnreadReported(told: readonly UnreadMessage[]): Promise<void> {
        for(const message of told) {
            this.reported.add(message);
        }
        for(const channelId of this.searched) {
            this.caughtUp.add(channelId);
        }
        // While the connection is lost, the stretches can hold messages from after that search.
        if(!this.lostAt) {
            await this.dropReportedStretches();
        }
    }

    /** Takes the unread mail of which Izzy knows out of the checkpoints. */
    private async dropReportedStretches(): Promise<void> {
        const checkpoints = await this.checkpointManager.listAll();
        const reported = checkpoints.filter(({ channelId, unrecovered }) => unrecovered && this.caughtUp.has(channelId));
        await Promise.all(reported.map(({ channelId }) => this.checkpointManager.recordUnreadReported(channelId)));
    }

    /**
     * Replays messages that a former process received (checkpointed via
     * `recordActivity`/`updateLastSeen`) but never handled before its stop or crash — everything
     * after each channel's HANDLED watermark, up to and including its last-seen message, and the
     * unanswered stretches that earlier starts could not finish. Used by the boot sequence (P10) to
     * answer the received-but-unhandled messages, via a dedicated Discord search per channel rather
     * than the in-memory unread map (`loadUnread`/`unreadMessages` are untouched by this method).
     * Messages that arrived live in this process are not replayed: the ingress gate holds them.
     *
     * The watermark is one position per channel, not a state per message: within one process, a
     * message whose turn failed is passed over once a later message of its channel is handled.
     *
     * A channel with no `handled` field has no known replay baseline and replays nothing. A channel
     * whose last-seen message is not newer than its watermark has nothing unhandled, and one whose
     * last-seen message is older than `maxCatchUpAgeDays` (the limit of `loadUnread`) is too old;
     * both are skipped without querying Discord. No replay goes back further than that limit,
     * so an older unanswered message is not replayed. A channel that Discord no longer gives
     * access to (deleted, for example), or whose search does not end within 15 seconds, is logged
     * and skipped, so that it cannot keep the others from being replayed; the next start tries it
     * again. Any other search failure ends the replay.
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
        const checkpoints = await this.checkpointManager.listAll();
        const eligible = checkpoints
            .filter(({ channelId }) => !excludeChannelIds?.has(channelId))
            .map(checkpoint => ({ checkpoint, stretches: this.unansweredStretches(checkpoint) }))
            .filter(({ stretches }) => stretches.length > 0);

        const replayed: UnreadMessage[] = [];
        for(const { checkpoint, stretches } of eligible) {
            try {
                // eslint-disable-next-line no-await-in-loop -- rate-limited Discord replay search; stop before later channels on failure
                replayed.push(...await withinSearchLimit(checkpoint.channelId, this.findUnhandled(checkpoint, stretches)));
            } catch (error) {
                if(error instanceof ChannelNotAccessibleError) {
                    logger.warn({ channelId: checkpoint.channelId, msg: 'Cannot replay unanswered messages: Discord channel is not accessible' });
                } else if(error instanceof SearchLimitError) {
                    logger.warn({ channelId: checkpoint.channelId, msg: `Cannot replay unanswered messages: ${error.message}` });
                } else {
                    throw error;
                }
            }
        }

        return replayed;
    }

    /**
     * The stretches of a channel that former processes received and did not answer. After a live
     * message of this process, those are only the stored ones: what is after the HANDLED watermark
     * then came live.
     */
    private unansweredStretches(checkpoint: DiscordChannelCheckpoint): UnrecoveredStretch[] {
        const own = this.isLastSeenNoted(checkpoint) ? undefined : unansweredStretch(checkpoint);
        return this.unfinishedStretches({ ...checkpoint, unrecovered: [...checkpoint.unrecovered ?? [], ...own ? [own] : []] }, 'unanswered');
    }

    /**
     * Fetches one channel's messages of `stretches`, oldest first, without the bot's own and without
     * those that a mute hides (see {@link withoutMuted}).
     */
    private async findUnhandled({ channelId, guildId }: DiscordChannelCheckpoint, stretches: readonly SearchedStretch[]): Promise<UnreadMessage[]> {
        const unhandled = await this.searchStretches(channelId, stretches, 'replay');
        const channelName = this.channelMetadata.get(channelId)?.channelName ?? channelId;
        const processed = await this.withoutMuted(channelId, guildId, unhandled);
        return processed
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

    /**
     * Applies the rule for live messages (`determineResponseContext` in `handlers.ts`) to messages
     * from the history: in a muted channel, or a thread of one, only a mention of the bot and a
     * reply to the bot are processed.
     */
    private async withoutMuted(channelId: ChannelId, guildId: ChannelScope, messages: DiscordSearchResult[]): Promise<DiscordSearchResult[]> {
        const { botUserId } = this;
        if(botUserId === undefined || await this.channelRegistry.processesOrdinaryMessages(channelId, isDmScope(guildId))) {
            return messages;
        }
        const repliedTo = await this.messageSearchService.getMessagesById(channelId, messages.flatMap(msg => msg.replyTo ?? []));
        const ownIds = new Set<string | undefined>(repliedTo.filter(msg => msg.author.id === botUserId).map(msg => msg.id));
        return messages.filter(msg => mentionsUser(msg.content, botUserId) || ownIds.has(msg.replyTo));
    }
}
