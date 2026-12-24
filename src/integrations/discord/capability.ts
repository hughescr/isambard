import type { Client, Message, TextChannel, EmbedBuilder, ActionRowBuilder } from 'discord.js';
import type { ChannelId } from '@/config';
import { ChannelNotAccessibleError } from '@/errors';
import { deliveryTokenFor, isIndeterminateDiscordError, isUnknownChannelError, maxPartTextLengthFor, messageChunksFor, sendWithOutcomeVerification, textPartPayload } from '@/integrations/discord/outbox-replay';
import { withDiscordRetry } from '@/integrations/discord/retry';
import { OutboxVerificationPendingError, serializedDiscordPayloadSchema, type ServiceHealthRegistry, type OutboxBackend, type OutboxCompletion, type OutboxItem, type OutboxPriority, type OutboxItemType } from '@/services';
import { appendDeliveryCode } from '@/utils';

/**
 * Result of a Discord send operation.
 * - sent: message was delivered to Discord successfully
 * - queued: Discord was offline; item was written to the outbox
 * - unavailable: Discord was offline and no outbox is configured (or skipOutbox was set)
 */
export type SendResult
    = | { status: 'sent', message?: Message }
      | { status: 'queued', outboxId: string }
      | { status: 'unavailable' };

/**
 * Options controlling how a send is handled when Discord is offline.
 */
export interface SendOptions {
    /** Outbox priority when queuing. Defaults to 'medium'. */
    priority?:   OutboxPriority
    /** Outbox item type. Defaults to 'agent_response'. */
    type?:       OutboxItemType
    /** Current service epoch — stored on the outbox item. Defaults to 0. */
    epoch?:      number
    /** When true, never queue to outbox on failure — return 'unavailable' instead. */
    skipOutbox?: boolean
    /** Persisted on the queued outbox item (see `OutboxItem.completion`); ignored when the send is immediate. */
    completion?: OutboxCompletion
}

/** Options for {@link DiscordCapability.sendText}. */
export interface TextSendOptions extends SendOptions {
    /** Message the first part replies to; the reply is never posted without its reference. */
    replyToMessageId?:         string
    /** Response-only: queue a definitive rejection as an unknown outcome so replay verifies history. */
    queueOnDefinitiveFailure?: boolean
    /** `notification` when Izzy sends the text during a notification turn (see `OutboxItem.origin`). */
    origin?:                   'notification'
}

/**
 * Result of {@link DiscordCapability.sendText}. `sentMessageIds` lists the parts Discord confirmed
 * before the send stopped, in order.
 * - sent: every part was delivered
 * - queued: Discord was unavailable, a try had an indeterminate outcome (even if its retry was
 *   then definitively rejected), or a definitive rejection was queued with
 *   queueOnDefinitiveFailure; the whole message (with the confirmed prefix recorded) is in the
 *   outbox for history-verified replay, but may be discarded rather than delivered. `mayBePosted`:
 *   a try to post the first unconfirmed part had an indeterminate outcome, so that part may already
 *   be in the channel; false when nothing beyond `sentMessageIds` can have been posted
 * - failed: Discord definitively rejected a part (unless queueOnDefinitiveFailure was set), or
 *   the channel cannot receive messages; nothing was queued
 * - unavailable: Discord was unavailable and no outbox is configured (or skipOutbox was set)
 */
export type TextSendResult
    = | { status: 'sent', messageIds: string[], chunkCount: number }
      | { status: 'queued', outboxId: string, mayBePosted: boolean, sentMessageIds: string[], chunkCount: number }
      | { status: 'failed', error: string, sentMessageIds: string[], chunkCount: number }
      | { status: 'unavailable', sentMessageIds: string[], chunkCount: number };

/**
 * Message payload accepted by sendToChannel: text (a plain string, or `content`), or embeds and
 * components, but not both. An immediate send posts its payload as one message, while a replay posts
 * text and a rich payload as separate messages, so a replay that found the text of a combined message
 * would post the embeds a second time. Replay still delivers stored rows that hold both.
 */
export type ChannelContent
    = | string
      | { content: string, embeds?: never, components?: never }
      | { content?: never, embeds?: EmbedBuilder[], components?: ActionRowBuilder[] };

/**
 * Facade for Discord send operations.
 * Checks readiness before every send and falls back to the outbox when Discord is offline.
 */
export interface DiscordCapability {
    /** Register the Discord.js client once it has connected. */
    setClient(client: Client): void
    /**
     * Returns true when a Discord client has been registered AND
     * the health registry reports discord as available.
     */
    isReady(): boolean
    /**
     * Send content to a channel by ID.
     * Falls back to outbox when Discord is not ready (unless skipOutbox is set).
     */
    sendToChannel(channelId: ChannelId, content: ChannelContent, options?: SendOptions): Promise<SendResult>
    /**
     * Send text as one outbox-backed message: it is split within the delivery-code budget and
     * every part carries its own complete delivery code and nonce, exactly as a replay would
     * send it. Indeterminate failures and an unavailable Discord queue the whole message;
     * definitive rejections fail by default, or queue for history-verified replay when
     * queueOnDefinitiveFailure is set for envelope responses.
     */
    sendText(channelId: ChannelId, text: string, options?: TextSendOptions): Promise<TextSendResult>
    /**
     * Fetch a text channel by ID. Returns null when Discord is not ready or the
     * channel cannot be resolved now. Rejects with Discord's own error when the
     * channel no longer exists, so a caller can stop trying.
     */
    fetchChannel(channelId: ChannelId): Promise<TextChannel | null>
}

/**
 * Send an approval card for the admin to a channel. Resolves only when the card was sent or queued;
 * rejects when it was neither, so that a request nobody will see is never reported as sent.
 */
export async function sendApprovalCard(capability: Pick<DiscordCapability, 'sendToChannel'>, channelId: ChannelId, card: ChannelContent, type: 'bsky_approval' | 'contact_approval'): Promise<void> {
    const { status } = await capability.sendToChannel(channelId, card, { priority: 'high', type });
    if(status === 'unavailable') {
        throw new ChannelNotAccessibleError(channelId);
    }
}

export interface DiscordCapabilityLogger {
    warn:  (...args: unknown[]) => void
    error: (...args: unknown[]) => void
    info:  (...args: unknown[]) => void
}

export interface DiscordCapabilityDeps {
    registry:       ServiceHealthRegistry
    /** Optional — if not provided, outbox fallback is disabled. */
    outboxBackend?: OutboxBackend
    logger:         DiscordCapabilityLogger
    /**
     * Called once a send has been written to the outbox, to wake the drainer. A send can be
     * queued while Discord stays online (an indeterminate REST failure), and then no health
     * transition would ever start a drain to deliver it.
     */
    onQueued?:      () => void
}

/**
 * Check whether a Discord channel object supports sending messages.
 * Using a type guard avoids a type error from `'send' in channel` on a value
 * whose type might be primitive.
 */
function isTextSendable(channel: unknown): channel is TextChannel {
    return typeof channel === 'object' && channel !== null && 'send' in channel;
}

/**
 * Build an OutboxItem for a failed Discord send, ready to enqueue.
 */
function buildOutboxItem(channelId: ChannelId, content: ChannelContent, options: TextSendOptions | undefined): OutboxItem {
    const replyToMessageId = options?.replyToMessageId;
    return {
        id:          crypto.randomUUID(),
        createdAt:   new Date().toISOString(),
        type:        options?.type ?? 'agent_response',
        service:     'discord',
        destination: channelId,
        payload:     typeof content === 'string'
            // An empty reply id means "no reply" (as the direct send treats it) and would not parse back.
            ? { text: content, ...(replyToMessageId === undefined || replyToMessageId === '' ? {} : { replyToMessageId }) }
            : serializedDiscordPayloadSchema.parse({
                text:       content.content,
                embeds:     content.embeds?.map(embed => embed.toJSON()),
                components: content.components?.map(component => component.toJSON()),
            }),
        priority:  options?.priority ?? 'medium',
        // Always unique: the outbox writes and deletes rows by this key, so a second item under the
        // same key could be lost while the first is being sent.
        dedupeKey: crypto.randomUUID(),
        progress:  { attemptCount: 0, deliveryToken: crypto.randomUUID().replaceAll('-', '').slice(0, 16) },
        epoch:     options?.epoch ?? 0,
        ...originOf(options),
        ...completionOf(options),
    };
}

/** The queued item's `origin`, present only for text sent during a notification turn. */
function originOf(options: TextSendOptions | undefined): Pick<OutboxItem, 'origin'> {
    // Stryker disable next-line LlmComparison: origin is typed 'notification' | undefined and the outbox schema's z.literal('notification').optional() rejects null, so no caller passes null and == null agrees with === undefined.
    return options?.origin === undefined ? {} : { origin: options.origin };
}

/** The queued item's `completion`, present only when the sender asked for one. */
function completionOf(options: SendOptions | undefined): Pick<OutboxItem, 'completion'> {
    // Stryker disable next-line LlmComparison, LlmNullish: completion is typed OutboxCompletion | undefined and the outbox schema's .optional() rejects null, so no caller passes null and == undefined agrees with === undefined.
    return options?.completion === undefined ? {} : { completion: options.completion };
}

function sendPayloadWithDeliveryToken(content: ChannelContent, item: OutboxItem): Parameters<TextChannel['send']>[0] {
    const nonce = deliveryTokenFor(item, 0);
    const payload = typeof content === 'string'
        ? { content }
        : content;
    // A component-only payload receives an otherwise invisible content field so an
    // ambiguous initial send remains discoverable during outbox replay.
    // boundary cast: ChannelContent's un-parameterised ActionRowBuilder[] and the discord.js message options differ only in builder generics; the object (content/embeds/components plus nonce and enforceNonce) is passed to send() unchanged, so runtime shape is identical
    return { ...payload, content: appendDeliveryCode(payload.content ?? '', nonce), nonce, enforceNonce: true } as unknown as Parameters<TextChannel['send']>[0];
}

function exceedsOutboxDeliveryBudget(content: ChannelContent, item: OutboxItem): boolean {
    const text = typeof content === 'string' ? content : content.content;
    return text !== undefined && text.length > maxPartTextLengthFor(item);
}

function canAttemptImmediateSend(content: ChannelContent, item: OutboxItem | undefined, ready: boolean): boolean {
    return (item === undefined || !exceedsOutboxDeliveryBudget(content, item)) && ready;
}

/** A part that may be posted arrives as `OutboxVerificationPendingError`; an unclear channel fetch as its own error. */
function shouldQueueTextFailure(err: unknown, options?: TextSendOptions): boolean {
    return err instanceof OutboxVerificationPendingError || isIndeterminateDiscordError(err) || options?.queueOnDefinitiveFailure === true;
}

export class DiscordCapabilityImpl implements DiscordCapability {
    private client: Client | undefined;
    private stopped = false;
    private readonly sends = new Set<Promise<unknown>>();

    constructor(private readonly deps: DiscordCapabilityDeps) {}

    setClient(client: Client): void {
        this.client = client;
    }

    isReady(): boolean {
        return this.client !== undefined && this.deps.registry.isAvailable('discord');
    }

    /** Refuse new sends, then let accepted sends finish through any outbox fallback. */
    async stop(): Promise<void> {
        this.stopped = true;
        await Promise.allSettled(this.sends);
    }

    private async track<T>(send: Promise<T>): Promise<T> {
        this.sends.add(send);
        try {
            return await send;
        } finally {
            this.sends.delete(send);
        }
    }

    async sendToChannel(channelId: ChannelId, content: ChannelContent, options?: SendOptions): Promise<SendResult> {
        if(this.stopped) {
            return { status: 'unavailable' };
        }
        return this.track(this.sendContent(channelId, content, options));
    }

    private async sendContent(channelId: ChannelId, content: ChannelContent, options?: SendOptions): Promise<SendResult> {
        const outboxItem = this.deps.outboxBackend !== undefined && options?.skipOutbox !== true
            ? buildOutboxItem(channelId, content, options)
            : undefined;
        const client = this.client;
        if(canAttemptImmediateSend(content, outboxItem, this.isReady())) {
            try {
                const channel = await client!.channels.fetch(channelId);
                if(!isTextSendable(channel)) {
                    return { status: 'unavailable' };
                }
                const payload = outboxItem === undefined ? content as Parameters<TextChannel['send']>[0] : sendPayloadWithDeliveryToken(content, outboxItem);
                const message = await withDiscordRetry(() => channel.send(payload));
                return { status: 'sent', message };
            } catch (err) {
                this.deps.logger.warn(
                    { error: err instanceof Error ? err.message : String(err), channelId },
                    'Discord send failed, attempting outbox queue'
                );
                if(outboxItem !== undefined) {
                    outboxItem.progress.outcome = 'unknown';
                    outboxItem.progress.lastError = err instanceof Error ? err.message : String(err);
                    outboxItem.progress.lastAttemptAt = new Date().toISOString();
                }
            }
        }

        if(outboxItem !== undefined && this.deps.outboxBackend !== undefined) {
            await this.enqueue(this.deps.outboxBackend, outboxItem);
            return { status: 'queued', outboxId: outboxItem.id };
        }

        return { status: 'unavailable' };
    }

    async sendText(channelId: ChannelId, text: string, options?: TextSendOptions): Promise<TextSendResult> {
        if(this.stopped) {
            return { status: 'unavailable', sentMessageIds: [], chunkCount: 0 };
        }
        return this.track(this.sendParts(channelId, text, options));
    }

    private async sendParts(channelId: ChannelId, text: string, options?: TextSendOptions): Promise<TextSendResult> {
        // The item is built even for an immediate send: its token sizes and tags every part.
        const item = buildOutboxItem(channelId, text, options);
        const chunks = messageChunksFor(item);
        const chunkCount = chunks.length;
        const sentMessageIds: string[] = [];
        let mayBePosted = false;
        const client = this.client;
        if(this.isReady()) {
            try {
                const channel = await withDiscordRetry(() => client!.channels.fetch(channelId));
                if(!isTextSendable(channel)) {
                    return { status: 'failed', error: `Channel ${channelId} cannot receive messages`, sentMessageIds, chunkCount };
                }
                for(const [part, chunk] of chunks.entries()) {
                    // eslint-disable-next-line no-await-in-loop -- parts are sent in order; each must be confirmed before the next
                    const message = await sendWithOutcomeVerification(channel, textPartPayload(item, part, chunk));
                    sentMessageIds.push(message.id);
                }
                return { status: 'sent', messageIds: sentMessageIds, chunkCount };
            } catch (err: unknown) {
                mayBePosted = err instanceof OutboxVerificationPendingError;
                const failure = err instanceof OutboxVerificationPendingError ? err.cause : err;
                const error = failure instanceof Error ? failure.message : String(failure);
                this.deps.logger.warn({ error, channelId, sentParts: sentMessageIds.length }, 'Discord text send failed');
                if(!shouldQueueTextFailure(err, options)) {
                    return { status: 'failed', error, sentMessageIds, chunkCount };
                }
                // Unknown even when nothing can have been posted: replay then checks history before
                // resending, which costs one read and is always safe.
                item.progress = { ...item.progress, outcome: 'unknown', lastError: error, lastAttemptAt: new Date().toISOString(), deliveredParts: sentMessageIds.length };
            }
        }
        if(this.deps.outboxBackend !== undefined && options?.skipOutbox !== true) {
            await this.enqueue(this.deps.outboxBackend, item);
            return { status: 'queued', outboxId: item.id, mayBePosted, sentMessageIds, chunkCount };
        }
        return { status: 'unavailable', sentMessageIds, chunkCount };
    }

    /** Writes a queued send and only then wakes the drainer, so its scan can find the row. */
    private async enqueue(outboxBackend: OutboxBackend, item: OutboxItem): Promise<void> {
        await outboxBackend.enqueue(item);
        this.deps.onQueued?.();
    }

    async fetchChannel(channelId: ChannelId): Promise<TextChannel | null> {
        // Stryker disable next-line llm: this.client is Client | undefined and never null, and !isReady() already short-circuits when it is undefined, so loose nullish and strict undefined checks coincide.
        if(!this.isReady() || this.client === undefined) {
            return null;
        }
        try {
            const channel = await this.client.channels.fetch(channelId);
            if(!isTextSendable(channel)) {
                return null;
            }
            return channel;
        } catch (err) {
            if(isUnknownChannelError(err)) {
                throw err;
            }
            this.deps.logger.warn(
                { error: err instanceof Error ? err.message : String(err), channelId },
                'Discord fetchChannel failed, returning null'
            );
            return null;
        }
    }
}
