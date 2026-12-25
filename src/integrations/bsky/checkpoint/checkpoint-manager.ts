import {
    type BskyFeedCheckpoint,
    type BskyNotificationCheckpoint,
    type BskyDmCheckpoint,
    bskyFeedCheckpointSchema,
    bskyNotificationCheckpointSchema,
    bskyDmCheckpointSchema,
    MAX_PROCESSED_URIS
} from './types';
import { sanitizeFeedName } from './uri-sanitizer';
import type { BskyFeedItem, BskyNotification, BskyConversation } from '@/integrations/bsky/types';
import type { OperationalStateKey, OperationalStateStore } from '@/storage';

/**
 * Options for creating a BskyCheckpointManager.
 */
interface BskyCheckpointManagerOptions {
    store: OperationalStateStore
}

/** A conversation that carries its newest message. */
export type ConversationWithMessage = BskyConversation & { lastMessage: NonNullable<BskyConversation['lastMessage']> };

/** Operational-state key of the notification checkpoint. */
const NOTIFICATION_CHECKPOINT_KEY: OperationalStateKey = { owner: 'bsky', name: 'notifications/checkpoint' };

/** Operational-state key of the DM checkpoint. */
const DM_CHECKPOINT_KEY: OperationalStateKey = { owner: 'bsky', name: 'dm/checkpoint' };

/** Operational-state key of a feed checkpoint: `{ owner: 'bsky', name: 'feeds/{sanitizedFeedName}/checkpoint' }`. */
function feedCheckpointKey(feedName: string): OperationalStateKey {
    return { owner: 'bsky', name: `feeds/${sanitizeFeedName(feedName)}/checkpoint` };
}

/**
 * Compares fetched items with the remembered ids: `newItems` are the items whose id is not
 * remembered, and `ids` is the list to remember next, without duplicates, the already remembered
 * ids first. Beyond MAX_PROCESSED_URIS the oldest ids are dropped.
 */
function rememberIds<T>(remembered: readonly string[] | undefined, items: readonly T[], idOf: (item: T) => string): { newItems: T[], ids: string[] } {
    const known = new Set(remembered);
    return {
        newItems: items.filter(item => !known.has(idOf(item))),
        ids:      [...new Set([...known, ...items.map(item => idOf(item))])].slice(-MAX_PROCESSED_URIS),
    };
}

/**
 * Manages Bluesky checkpoints for tracking processed feed posts, notifications and DMs.
 * Persists them in the operational-state store (src/storage/operational-state.ts), not as memories.
 * An absent or invalid stored checkpoint counts as an empty one.
 *
 * Each write reads the row, changes it and stores it without an `await` in between, so that two
 * calls at the same time lose nothing of each other. The methods are `async` only so that a
 * failure of the store rejects instead of throwing at the call.
 *
 * Keys, all in the `bsky` partition: `feeds/{sanitizedFeedName}/checkpoint`,
 * `notifications/checkpoint` and `dm/checkpoint`.
 */
export class BskyCheckpointManager {
    private readonly store: OperationalStateStore;

    constructor(options: BskyCheckpointManagerOptions) {
        this.store = options.store;
    }

    /**
     * Processes a batch of feed items with one checkpoint read and one write: picks the new items
     * and stores every fetched item as processed.
     *
     * @param feedName - Feed name or AT URI (used as checkpoint key)
     * @param items - All fetched feed items
     * @returns newItems (not yet processed) and totalFetched count
     */
    async processFeedItems(feedName: string, items: BskyFeedItem[]): Promise<{ newItems: BskyFeedItem[], totalFetched: number }> {
        const key = feedCheckpointKey(feedName);
        const { value: stored } = this.store.read(key, bskyFeedCheckpointSchema);
        const { newItems, ids } = rememberIds(stored?.processedUris, items, item => item.post.uri);

        const checkpoint: BskyFeedCheckpoint = {
            service:       'bsky',
            type:          'feed',
            feedName,
            processedUris: ids,
            updatedAt:     new Date().toISOString(),
        };
        this.store.put(key, checkpoint);

        return { newItems, totalFetched: items.length };
    }

    /**
     * Processes a batch of notifications with one checkpoint read and one write: picks the new
     * notifications and stores every fetched one as processed.
     * Does NOT call updateNotificationsSeen — that is a client operation left to the caller.
     *
     * @param notifications - All fetched notifications
     * @returns newNotifications (not yet processed), totalFetched count, lastSeenAt (max indexedAt), and hadExistingCheckpoint
     */
    async processNotifications(notifications: BskyNotification[]): Promise<{ newNotifications: BskyNotification[], totalFetched: number, lastSeenAt: string | undefined, hadExistingCheckpoint: boolean }> {
        const { value: stored } = this.store.read(NOTIFICATION_CHECKPOINT_KEY, bskyNotificationCheckpointSchema);
        const { newItems, ids } = rememberIds(stored?.processedUris, notifications, notification => notification.uri);

        // Compute lastSeenAt (max indexedAt of fetched notifications via lexicographic sort)
        const sortedIndexedAts = notifications.map(n => n.indexedAt).toSorted((a, b) => a.localeCompare(b));
        // Stryker disable next-line llm: a non-empty map of required BskyNotification.indexedAt strings has a defined final element.
        const lastSeenAt = notifications.length > 0 ? sortedIndexedAts.at(-1) : stored?.lastSeenAt;

        const checkpoint: BskyNotificationCheckpoint = {
            service:       'bsky',
            type:          'notification',
            lastSeenAt,
            processedUris: ids,
            updatedAt:     new Date().toISOString(),
        };
        this.store.put(NOTIFICATION_CHECKPOINT_KEY, checkpoint);

        return { newNotifications: newItems, totalFetched: notifications.length, lastSeenAt, hadExistingCheckpoint: stored !== undefined };
    }

    /**
     * The conversations with an unread message that is not stored as seen yet. Only reads: call
     * {@link markDirectMessagesSeen} once the batch has been handed over.
     *
     * Dedupe is per-message (`lastMessage.id`), not per-conversation: a new message arriving in
     * an already-seen conversation raises the conversation again rather than being permanently
     * suppressed by a stale convo-id key. A conversation with `unreadCount === 0` or no
     * `lastMessage` is never a new event.
     *
     * @param convos - All fetched conversations
     */
    async findNewDirectMessages(convos: BskyConversation[]): Promise<ConversationWithMessage[]> {
        const { value: stored } = this.store.read(DM_CHECKPOINT_KEY, bskyDmCheckpointSchema);
        const unread = convos.filter(
            (c): c is ConversationWithMessage =>
                // eslint-disable-next-line @stylistic/operator-linebreak -- Keep the operator with the first predicate so the Stryker directive targets only the second predicate.
                c.unreadCount > 0 &&
                // Stryker disable next-line llm: lastMessage is BskyDirectMessage | undefined, so Boolean() cannot differ from !== undefined
                c.lastMessage !== undefined
        );
        return rememberIds(stored?.processedMessageIds, unread, c => c.lastMessage.id).newItems;
    }

    /**
     * Stores the newest message of each conversation as seen, beside those already stored, with
     * one checkpoint read and one write.
     *
     * @param convos - Conversations from {@link findNewDirectMessages} whose notice was accepted
     */
    async markDirectMessagesSeen(convos: readonly ConversationWithMessage[]): Promise<void> {
        const { value: stored } = this.store.read(DM_CHECKPOINT_KEY, bskyDmCheckpointSchema);
        const checkpoint: BskyDmCheckpoint = {
            service:             'bsky',
            type:                'dm',
            processedMessageIds: rememberIds(stored?.processedMessageIds, convos, c => c.lastMessage.id).ids,
            updatedAt:           new Date().toISOString(),
        };
        this.store.put(DM_CHECKPOINT_KEY, checkpoint);
    }
}
