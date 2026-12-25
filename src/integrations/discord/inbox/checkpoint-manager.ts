import { logger } from '@hughescr/logger';
import { type ChannelPosition, type DiscordChannelCheckpoint, discordChannelCheckpointSchema, type UnrecoveredStretch } from './types';
import { InvariantViolationError } from '@/errors';
import type { ChannelId, ChannelScope } from '@/integrations/discord/types';
import type { OperationalStateKey, OperationalStateRead, OperationalStateStore } from '@/storage';

/**
 * Options for creating a CheckpointManager.
 */
interface CheckpointManagerOptions {
    store: OperationalStateStore
}

/** Every Discord channel checkpoint key starts with this name prefix in the `discord` partition. */
const CHANNEL_CHECKPOINT_PREFIX: OperationalStateKey = { owner: 'discord', name: 'channels/' };

type Handled = NonNullable<DiscordChannelCheckpoint['handled']>;

/** What {@link CheckpointManager.updateLastSeen} needs to know when the message arrived live. */
interface LiveReceipt {
    /** The place just before the message. */
    justBefore:    Handled
    /** Whether messages can be missing between the last-seen message and this one, of which Izzy does not know. */
    unreadPending: boolean
    /** Since when messages can be missing in a channel without a checkpoint; undefined when none can. */
    missingSince?: string
    /** No search looks for messages from before this time. */
    oldestAt:      string
}

/** Whether `position` is newer than the message `handled`: by snowflake, because two messages can share a millisecond, or by time without a message ID. */
function isNewer(position: ChannelPosition, handled: Handled): boolean {
    return position.messageId === undefined
        ? handled.at < position.at
        : BigInt(handled.messageId) < BigInt(position.messageId);
}

/** The place of a checkpoint's last-seen message. */
export function lastSeenPosition({ lastSeenAt, lastSeenMessageId }: DiscordChannelCheckpoint): ChannelPosition {
    return { messageId: lastSeenMessageId, at: lastSeenAt };
}

/** Whether the newest received message is newer than the HANDLED watermark. */
function hasUnhandled(handled: Handled, checkpoint: DiscordChannelCheckpoint): boolean {
    return isNewer(lastSeenPosition(checkpoint), handled);
}

/** The messages from the HANDLED watermark to the last-seen message; undefined for none, or without a watermark. */
export function unansweredStretch(checkpoint: DiscordChannelCheckpoint): UnrecoveredStretch | undefined {
    const { handled } = checkpoint;
    return handled && hasUnhandled(handled, checkpoint)
        ? { kind: 'unanswered', after: handled, through: lastSeenPosition(checkpoint) }
        : undefined;
}

/** The messages that can be missing just before a live message; undefined for none. */
function missedStretch(existing: DiscordChannelCheckpoint | undefined, receivedAt: string, { justBefore, unreadPending, missingSince }: LiveReceipt): UnrecoveredStretch | undefined {
    const at = existing?.lastSeenAt ?? missingSince;
    // A checkpoint that this process made for a new channel can be younger than the message.
    return unreadPending && at !== undefined && at <= receivedAt
        ? { kind: 'unread', after: { messageId: existing?.lastSeenMessageId, at }, through: { messageId: justBefore.messageId, at: receivedAt } }
        : undefined;
}

/** What is left of a stretch after Izzy answered its messages up to `answered`. */
function afterReplay(stretch: UnrecoveredStretch, answered: Handled): UnrecoveredStretch[] {
    if(stretch.kind === 'unread') {
        return [stretch];
    }
    if(!isNewer(stretch.through, answered)) {
        return [];
    }
    return [isNewer(stretch.after, answered) ? stretch : { ...stretch, after: answered }];
}

/** Whether the HANDLED watermark already covers `messageId` (compared as snowflakes, not lexically). */
function covers(handled: Handled, messageId: string): boolean {
    return BigInt(handled.messageId) >= BigInt(messageId);
}

/** The HANDLED watermark after Izzy marked `read` as read: see {@link CheckpointManager.recordRead}. */
function handledAfterRead(existing: DiscordChannelCheckpoint | undefined, read: Handled): Handled | undefined {
    if(!existing?.handled || hasUnhandled(existing.handled, existing) || covers(existing.handled, read.messageId)) {
        return existing?.handled;
    }
    return read;
}

/**
 * Manages Discord channel checkpoints for tracking last-seen messages.
 * Persists them in the operational-state store (src/storage/operational-state), not as memories.
 *
 * Checkpoints are keyed `{ owner: 'discord', name: 'channels/{channelId}/checkpoint' }`.
 * Each checkpoint tracks:
 * - Last seen timestamp (when the bot last processed messages)
 * - Last seen message ID (optional - the most recent message processed)
 * - Channel and guild identifiers
 *
 * @example
 * ```ts
 * const manager = new CheckpointManager({ store });
 *
 * // Initialize checkpoint for a new channel
 * const checkpoint = await manager.initializeIfMissing(channelId, guildId);
 *
 * // Update after processing messages
 * await manager.updateLastSeen(channelId, guildId, new Date().toISOString(), lastMessageId);
 *
 * // Load checkpoint to check for new messages
 * const checkpoint = await manager.load(channelId);
 * if (checkpoint) {
 *   console.log(`Last seen: ${checkpoint.lastSeenAt}`);
 * }
 * ```
 */
export class CheckpointManager {
    private readonly store: OperationalStateStore;

    /**
     * Per-channel write serialisation. Each entry is a promise chain (settled, never rejects)
     * that the next write for that channel is appended to, so an initialisation, a receipt
     * (updateLastSeen), a read mark (recordRead) and a handled write (updateHandled) for the same
     * channel can never interleave their read/put cycles — each write's full read-modify-write
     * completes before the next starts.
     * A store read always sees every completed put, so each cycle sees the previous cycle's put.
     */
    private readonly channelWriteChains = new Map<ChannelId, Promise<unknown>>();

    /** The channels whose checkpoint already holds a live message of this process. */
    private readonly receivedLive = new Set<ChannelId>();

    constructor(options: CheckpointManagerOptions) {
        this.store = options.store;
    }

    /**
     * The operational-state key for a channel checkpoint:
     * `{ owner: 'discord', name: 'channels/{channelId}/checkpoint' }`.
     *
     * @param channelId - Discord channel ID
     * @returns The checkpoint's operational-state key
     */
    private checkpointKey(channelId: ChannelId): OperationalStateKey {
        return { owner: 'discord', name: `channels/${channelId}/checkpoint` };
    }

    /**
     * Runs `fn` after every previously-queued write for `channelId` has settled (resolved or
     * rejected), and queues `fn`'s own (swallowed) completion as the new tail so the next call
     * waits for this one. The promise returned to the caller carries `fn`'s real outcome.
     */
    private serializeChannelWrites<T>(channelId: ChannelId, fn: () => Promise<T>): Promise<T> {
        const previous = this.channelWriteChains.get(channelId) ?? Promise.resolve();
        // The stored tail below always resolves, including when its caller's write rejects.
        const result = previous.then(fn);
        // ast-grep-ignore: no-silent-catch-undefined -- sequencing only: stored purely as a tail marker so the NEXT write for this channel waits for this one; this write's real outcome is returned to its own caller via `result`, not swallowed
        this.channelWriteChains.set(channelId, result.catch(() => undefined));
        return result;
    }

    /** Reads a channel's checkpoint from the store. */
    private async readCheckpoint(channelId: ChannelId): Promise<OperationalStateRead<DiscordChannelCheckpoint>> {
        return this.store.read(this.checkpointKey(channelId), discordChannelCheckpointSchema);
    }

    /**
     * The checkpoint a read yields, logging distinctly for corrupt JSON vs corrupt schema.
     * Returns undefined for an absent or corrupt row.
     */
    private checkpointFrom(channelId: ChannelId, read: OperationalStateRead<DiscordChannelCheckpoint>): DiscordChannelCheckpoint | undefined {
        if(read.status === 'invalid') {
            logger.warn({
                channelId,
                err: read.error,
                msg: read.reason === 'json'
                    ? 'Checkpoint data is corrupt: failed to parse JSON'
                    : 'Checkpoint data is corrupt: schema validation failed',
            });
        }
        return read.value;
    }

    /**
     * Loads the checkpoint for a channel.
     *
     * @param channelId - Discord channel ID to load checkpoint for
     * @returns The checkpoint data, or undefined if not found
     *
     * @example
     * ```ts
     * const checkpoint = await manager.load(channelId);
     * if (checkpoint) {
     *   const lastSeen = new Date(checkpoint.lastSeenAt);
     *   console.log(`Last seen: ${lastSeen.toLocaleString()}`);
     * }
     * ```
     */
    async load(channelId: ChannelId): Promise<DiscordChannelCheckpoint | undefined> {
        return this.checkpointFrom(channelId, await this.readCheckpoint(channelId));
    }

    /**
     * Saves a checkpoint for a channel (an idempotent upsert — no pre-read).
     *
     * @param checkpoint - The checkpoint data to save
     *
     * @example
     * ```ts
     * const checkpoint: DiscordChannelCheckpoint = {
     *   service: 'discord',
     *   channelId,
     *   guildId,
     *   lastSeenAt: new Date().toISOString(),
     *   lastSeenMessageId: messageId,
     *   updatedAt: new Date().toISOString(),
     * };
     * await manager.save(checkpoint);
     * ```
     */
    async save(checkpoint: DiscordChannelCheckpoint): Promise<void> {
        await this.store.put(this.checkpointKey(checkpoint.channelId), checkpoint);
    }

    /**
     * Initializes a checkpoint if one doesn't exist.
     * Sets lastSeenAt to current time (no catchup needed for new channels), or to `missingSince`.
     * Serialised with the channel's other writes, so that it cannot overwrite the first receipt of
     * the channel.
     *
     * @param channelId - Discord channel ID
     * @param guildId - channel scope where the channel exists
     * @param missingSince - ISO 8601 time since when messages can be missing, if any can
     * @returns The existing or newly created checkpoint
     *
     * @example
     * ```ts
     * // On bot startup, initialize checkpoints for all channels
     * const checkpoint = await manager.initializeIfMissing(channelId, guildId);
     * console.log(`Checkpoint initialized: ${checkpoint.lastSeenAt}`);
     * ```
     */
    async initializeIfMissing(
        channelId: ChannelId,
        guildId: ChannelScope,
        missingSince?: string
    ): Promise<DiscordChannelCheckpoint> {
        return this.serializeChannelWrites(channelId, async () => {
            const existing = await this.load(channelId);
            if(existing) {
                return existing;
            }

            const now = new Date().toISOString();
            const checkpoint: DiscordChannelCheckpoint = {
                service:    'discord',
                channelId,
                guildId,
                lastSeenAt: missingSince ?? now,
                updatedAt:  now,
            };

            await this.save(checkpoint);
            return checkpoint;
        });
    }

    /**
     * Moves lastSeen to a message and stores the other fields that `derive` makes from the stored
     * row, all in one put. Returns the existing checkpoint without a put when the stored message is
     * newer. `onStored` runs before any later write of the channel.
     */
    private async moveLastSeen(
        channelId: ChannelId,
        guildId: ChannelScope,
        { messageId, at }: ChannelPosition,
        derive: (existing: DiscordChannelCheckpoint | undefined) => Pick<DiscordChannelCheckpoint, 'handled' | 'unrecovered'>,
        onStored?: () => void
    ): Promise<DiscordChannelCheckpoint> {
        return this.serializeChannelWrites(channelId, async () => {
            const existing = await this.load(channelId);

            if(existing?.lastSeenMessageId !== undefined
              && messageId !== undefined
              && BigInt(existing.lastSeenMessageId) > BigInt(messageId)) {
                return existing;
            }

            const checkpoint: DiscordChannelCheckpoint = {
                service:           'discord',
                channelId,
                guildId,
                lastSeenAt:        at,
                lastSeenMessageId: messageId,
                updatedAt:         new Date().toISOString(),
                ...derive(existing),
            };

            await this.save(checkpoint);
            onStored?.();
            return checkpoint;
        });
    }

    /**
     * The watermark and the unrecovered stretches after a live message. The first one of this
     * process keeps what the former processes did not answer, and any one keeps the messages that
     * can be missing before it. The watermark then goes to just before it, so that answering this
     * message cannot pass over anything; but it stays while this process has not answered an earlier
     * message.
     */
    private afterLiveReceipt(
        channelId: ChannelId,
        existing: DiscordChannelCheckpoint | undefined,
        receivedAt: string,
        receipt: LiveReceipt
    ): Pick<DiscordChannelCheckpoint, 'handled' | 'unrecovered'> {
        const unanswered = existing && unansweredStretch(existing);
        const isLaterOne = this.receivedLive.has(channelId);
        const left = [isLaterOne ? undefined : unanswered, missedStretch(existing, receivedAt, receipt)].filter(stretch => stretch !== undefined);
        if(left.length === 0) {
            return { handled: existing?.handled ?? receipt.justBefore, unrecovered: existing?.unrecovered };
        }
        const older = existing?.unrecovered?.filter(({ through }) => through.at >= receipt.oldestAt) ?? [];
        const isWaiting = isLaterOne && unanswered !== undefined;
        // Discord can deliver an answered message again: the watermark never goes back.
        const moves = !existing?.handled || (!isWaiting && isNewer(receipt.justBefore, existing.handled));
        return { handled: moves ? receipt.justBefore : existing.handled, unrecovered: [...older, ...left] };
    }

    /**
     * Updates the lastSeenAt and optionally lastSeenMessageId for a channel.
     * Creates the checkpoint if it doesn't exist.
     *
     * Read-modify-write: reads the existing checkpoint first so an in-flight `handled` watermark
     * (see {@link updateHandled}) is preserved across a receipt-time lastSeen update rather than
     * being clobbered by a checkpoint object that doesn't carry it. Serialised per channel with
     * {@link serializeChannelWrites} so this cannot interleave with a concurrent updateHandled
     * for the same channel.
     *
     * Does not move back from one message to an older one: when two receipts are recorded out of
     * order it returns the existing checkpoint unchanged, so the newer message still counts as
     * received. When the row or the call has no message ID there is nothing to compare, and the
     * call's time is stored even if it is earlier.
     *
     * @param channelId - Discord channel ID
     * @param guildId - channel scope where the channel exists
     * @param lastSeenAt - ISO 8601 timestamp of last seen time
     * @param lastSeenMessageId - Optional message ID of last seen message
     * @param receipt - Given for a live message. A channel without a HANDLED watermark then gets one
     * just before the message, and what the message would hide is kept as `unrecovered` stretches
     * @returns The updated (or, for an older message, existing) checkpoint
     *
     * @example
     * ```ts
     * // After processing messages in a channel
     * const latestMessage = messages[messages.length - 1];
     * await manager.updateLastSeen(
     *   channelId,
     *   guildId,
     *   latestMessage.timestamp,
     *   latestMessage.id
     * );
     * ```
     */
    async updateLastSeen(
        channelId: ChannelId,
        guildId: ChannelScope,
        lastSeenAt: string,
        lastSeenMessageId?: string,
        receipt?: LiveReceipt
    ): Promise<DiscordChannelCheckpoint> {
        const position = { messageId: lastSeenMessageId, at: lastSeenAt };
        return receipt
            ? this.moveLastSeen(channelId, guildId, position, existing => this.afterLiveReceipt(channelId, existing, lastSeenAt, receipt), () => this.receivedLive.add(channelId))
            : this.moveLastSeen(channelId, guildId, position, existing => ({ handled: existing?.handled, unrecovered: existing?.unrecovered }));
    }

    /**
     * Records that Izzy marked a message as read: moves lastSeen to it, and in the same put also
     * the HANDLED watermark, but only when nothing received is outstanding, that is, when the
     * watermark already covers the stored last-seen message. Otherwise the watermark stays, so
     * that the next start still replays from there; that replay then includes the message that was
     * read. A channel without a watermark stays without one, and neither position moves back from
     * one message to an older one.
     *
     * @param channelId - Discord channel ID
     * @param guildId - channel scope where the channel exists
     * @param messageId - Discord message ID (snowflake) of the newest message that was read
     * @param at - ISO 8601 creation time of that message
     * @returns The updated (or, for a message older than the last-seen one, existing) checkpoint
     */
    async recordRead(channelId: ChannelId, guildId: ChannelScope, messageId: string, at: string): Promise<DiscordChannelCheckpoint> {
        return this.moveLastSeen(channelId, guildId, { messageId, at }, existing => ({ handled: handledAfterRead(existing, { messageId, at }), unrecovered: existing?.unrecovered }));
    }

    /**
     * Advances the per-channel HANDLED watermark: the newest message whose batch has finished
     * being handled (sent, `@@NO_RESPONSE@@` skip, or outbox-queued).
     * Read-modify-write, preserving lastSeenAt/lastSeenMessageId/guildId from the existing checkpoint.
     *
     * No-ops (returns the existing checkpoint unchanged) when the existing watermark's messageId
     * is already >= the new one (compared numerically as Discord snowflakes, not lexically), so
     * an older batch that finishes handling later cannot regress a newer watermark.
     *
     * Throws {@link InvariantViolationError} when no checkpoint exists for the channel —
     * receipt (updateLastSeen/initializeIfMissing) always initialises it first, so a missing
     * checkpoint here indicates a logic error in the caller — or when the stored one is corrupt.
     *
     * @param channelId - Discord channel ID
     * @param messageId - Discord message ID (snowflake) of the newest message in the handled batch
     * @param at - ISO 8601 creation time of that message
     * @returns The updated (or, on no-op, existing) checkpoint
     */
    async updateHandled(channelId: ChannelId, messageId: string, at: string): Promise<DiscordChannelCheckpoint> {
        return this.serializeChannelWrites(channelId, async () => {
            const read = await this.readCheckpoint(channelId);
            if(read.status === 'absent') {
                throw new InvariantViolationError('updateHandled', `no checkpoint exists for channel ${channelId}; receipt must initialise it first`);
            }

            const existingCheckpoint = this.checkpointFrom(channelId, read);
            if(!existingCheckpoint) {
                throw new InvariantViolationError('updateHandled', `checkpoint for channel ${channelId} is corrupt`);
            }

            if(existingCheckpoint.handled && covers(existingCheckpoint.handled, messageId)) {
                return existingCheckpoint;
            }

            const checkpoint: DiscordChannelCheckpoint = {
                ...existingCheckpoint,
                handled:   { messageId, at },
                updatedAt: new Date().toISOString(),
            };

            await this.save(checkpoint);
            return checkpoint;
        });
    }

    /**
     * Records that Izzy answered a replay of the channel's unanswered messages up to `messageId`:
     * takes them out of the unrecovered stretches, and moves the HANDLED watermark as
     * {@link updateHandled} does.
     *
     * @param channelId - Discord channel ID
     * @param messageId - Discord message ID (snowflake) of the newest replayed message
     * @param at - ISO 8601 creation time of that message
     */
    async recordReplayed(channelId: ChannelId, messageId: string, at: string): Promise<void> {
        // The watermark first: a first live message between the two writes keeps what is after it.
        await this.updateHandled(channelId, messageId, at);
        await this.keepUnrecovered(channelId, stretch => afterReplay(stretch, { messageId, at }));
    }

    /** Records that Izzy knows of the unread mail in the channel's unrecovered stretches. */
    async recordUnreadReported(channelId: ChannelId): Promise<void> {
        await this.keepUnrecovered(channelId, stretch => (stretch.kind === 'unread' ? [] : [stretch]));
    }

    /** Replaces each unrecovered stretch by what `keep` returns for it; does nothing for a channel without any. */
    private async keepUnrecovered(channelId: ChannelId, keep: (stretch: UnrecoveredStretch) => UnrecoveredStretch[]): Promise<void> {
        await this.serializeChannelWrites(channelId, async () => {
            const existing = await this.load(channelId);
            if(existing?.unrecovered) {
                const kept = existing.unrecovered.flatMap(stretch => keep(stretch));
                await this.save({ ...existing, unrecovered: kept.length > 0 ? kept : undefined, updatedAt: new Date().toISOString() });
            }
        });
    }

    /**
     * Lists all channel checkpoints in the `discord` operational-state partition. The partition
     * holds only checkpoints, and the store skips (and logs) any row that fails to decode.
     *
     * @returns Array of all stored checkpoints
     *
     * @example
     * ```ts
     * const allCheckpoints = await manager.listAll();
     * console.log(`Tracking ${allCheckpoints.length} channels`);
     * for (const checkpoint of allCheckpoints) {
     *   console.log(`${checkpoint.channelId}: ${checkpoint.lastSeenAt}`);
     * }
     * ```
     */
    async listAll(): Promise<DiscordChannelCheckpoint[]> {
        return this.store.listByPrefix(CHANNEL_CHECKPOINT_PREFIX, discordChannelCheckpointSchema);
    }
}
