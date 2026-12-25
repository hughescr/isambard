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

type Handled = NonNullable<DiscordChannelCheckpoint['handled']>;

/** What {@link CheckpointManager.updateLastSeen} needs to know when the message arrived live. */
interface LiveReceipt {
    /** The place just before the message. */
    justBefore:    Handled
    /** Whether messages can be missing between the last-seen message and this one, of which Izzy does not know. */
    unreadPending: boolean
    /** Since when messages can be missing in a channel without a checkpoint. */
    missingSince:  string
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
    return unreadPending && at <= receivedAt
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
 * Stores the checkpoint of each Discord channel (see {@link discordChannelCheckpointSchema}) in the
 * operational-state store, not as a memory.
 *
 * Each write reads the row, changes it and stores it without an `await` in between, so that no
 * other write can come in and the writes of a channel take effect in call order. The methods are
 * `async` only so that a failure of the store rejects instead of throwing at the call.
 */
export class CheckpointManager {
    private readonly store: OperationalStateStore;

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

    /** Reads a channel's row from the store. */
    private readCheckpoint(channelId: ChannelId): OperationalStateRead<DiscordChannelCheckpoint> {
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

    /** The stored checkpoint of a channel; undefined for an absent or corrupt row. */
    private stored(channelId: ChannelId): DiscordChannelCheckpoint | undefined {
        return this.checkpointFrom(channelId, this.readCheckpoint(channelId));
    }

    /** Stores a checkpoint under its channel's key. */
    private save(checkpoint: DiscordChannelCheckpoint): void {
        this.store.put(this.checkpointKey(checkpoint.channelId), checkpoint);
    }

    /** The checkpoint of a channel; undefined for an absent or corrupt row. */
    async load(channelId: ChannelId): Promise<DiscordChannelCheckpoint | undefined> {
        return this.stored(channelId);
    }

    /**
     * The checkpoint of a channel, made now if there is none. A new one has `missingSince` (ISO 8601,
     * since when messages can be missing) as its last-seen time, so that the next search begins there.
     */
    async initializeIfMissing(
        channelId: ChannelId,
        guildId: ChannelScope,
        missingSince: string
    ): Promise<DiscordChannelCheckpoint> {
        const existing = this.stored(channelId);
        if(existing) {
            return existing;
        }

        const checkpoint: DiscordChannelCheckpoint = {
            service:    'discord',
            channelId,
            guildId,
            lastSeenAt: missingSince,
            updatedAt:  new Date().toISOString(),
        };

        this.save(checkpoint);
        return checkpoint;
    }

    /**
     * Moves lastSeen to a message and stores the other fields that `derive` makes from the stored
     * row, all in one put. Returns the existing checkpoint without a put when the stored message is
     * newer. `onStored` runs only after a put.
     */
    private moveLastSeen(
        channelId: ChannelId,
        guildId: ChannelScope,
        { messageId, at }: ChannelPosition,
        derive: (existing: DiscordChannelCheckpoint | undefined) => Pick<DiscordChannelCheckpoint, 'handled' | 'unrecovered'>,
        onStored?: () => void
    ): DiscordChannelCheckpoint {
        const existing = this.stored(channelId);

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

        this.save(checkpoint);
        onStored?.();
        return checkpoint;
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
     * Moves the last-seen position of a channel, and makes the checkpoint if there is none.
     *
     * It never moves back from one message to an older one: receipts can be recorded out of order,
     * and the newer message must still count as received. When the row or the call has no message ID
     * there is nothing to compare, and the call's time is stored even if it is earlier.
     *
     * @param receipt - Given for a live message. A channel without a HANDLED watermark then gets one
     * just before the message, and what the message would hide is kept as `unrecovered` stretches
     * @returns The updated (or, for an older message, existing) checkpoint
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
     * @param messageId - The newest message that was read
     * @param at - ISO 8601 creation time of that message
     */
    async recordRead(channelId: ChannelId, guildId: ChannelScope, messageId: string, at: string): Promise<DiscordChannelCheckpoint> {
        return this.moveLastSeen(channelId, guildId, { messageId, at }, existing => ({ handled: handledAfterRead(existing, { messageId, at }), unrecovered: existing?.unrecovered }));
    }

    /**
     * Moves the HANDLED watermark of a channel (`handled` in {@link discordChannelCheckpointSchema})
     * up to a message. It never moves back, because an older batch can finish after a newer one.
     *
     * @param messageId - The newest message in the handled batch
     * @param at - ISO 8601 creation time of that message
     * @returns The updated (or, when the watermark already covers the message, existing) checkpoint
     * @throws {InvariantViolationError} If the stored checkpoint is corrupt, or there is none: the
     * receipt of a message always makes one first
     */
    async updateHandled(channelId: ChannelId, messageId: string, at: string): Promise<DiscordChannelCheckpoint> {
        const read = this.readCheckpoint(channelId);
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

        this.save(checkpoint);
        return checkpoint;
    }

    /**
     * Records that Izzy answered a replay of the channel's unanswered messages up to `messageId`:
     * takes them out of the unrecovered stretches, and moves the HANDLED watermark as
     * {@link updateHandled} does.
     *
     * @param at - ISO 8601 creation time of that message
     */
    async recordReplayed(channelId: ChannelId, messageId: string, at: string): Promise<void> {
        // The watermark first: a first live message between the two writes keeps what is after it.
        await this.updateHandled(channelId, messageId, at);
        this.keepUnrecovered(channelId, stretch => afterReplay(stretch, { messageId, at }));
    }

    /** Records that Izzy knows of the unread mail in the channel's unrecovered stretches. */
    async recordUnreadReported(channelId: ChannelId): Promise<void> {
        this.keepUnrecovered(channelId, stretch => (stretch.kind === 'unread' ? [] : [stretch]));
    }

    /** Replaces each unrecovered stretch by what `keep` returns for it; does nothing for a channel without any. */
    private keepUnrecovered(channelId: ChannelId, keep: (stretch: UnrecoveredStretch) => UnrecoveredStretch[]): void {
        const existing = this.stored(channelId);
        if(existing?.unrecovered) {
            const kept = existing.unrecovered.flatMap(stretch => keep(stretch));
            this.save({ ...existing, unrecovered: kept.length > 0 ? kept : undefined, updatedAt: new Date().toISOString() });
        }
    }

    /**
     * All stored checkpoints. The store skips, and logs, a row that it cannot decode. Nothing but
     * checkpoints may be stored under the owner `discord`.
     */
    async listAll(): Promise<DiscordChannelCheckpoint[]> {
        return this.store.listByOwner('discord', discordChannelCheckpointSchema);
    }
}
