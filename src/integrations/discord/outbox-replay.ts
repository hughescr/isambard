import { logger } from '@hughescr/logger';
import { RESTJSONErrorCodes } from 'discord-api-types/v10';
import type { GuildTextBasedChannel, Message, MessageCreateOptions, TextChannel } from 'discord.js';
import type { NotifyParams } from '@/agent';
import type { ChannelId } from '@/config';
import { ChannelNotFoundByIdError } from '@/errors';
import { currentCardDraftUid } from '@/integrations/discord/approvals/email-approval-card';
import type { DeliveredCard, EmailApprovalCardPresenter, QueuedCardInspection } from '@/integrations/discord/approvals/email-approval-cards';
import { DISCORD_MAX_LENGTH, splitMessage } from '@/integrations/discord/messages';
import { classifyDiscordError, withDiscordRetry } from '@/integrations/discord/retry';
import { OutboxDiscardRequestedError, OutboxSendRefusedError, OutboxVerificationPendingError, type OutboxCompletion, type OutboxDeliverFn, type OutboxItem } from '@/services';
import { appendDeliveryCode, decodeDeliveryCode, deliveryTokenForBase, maxContentLengthForDeliveryCode } from '@/utils';

export interface OutboxReplayDeps {
    fetchChannel(channelId: ChannelId): Promise<TextChannel | null>
    /**
     * Settles rows that carry an `email_approval_card` completion: before sending, whether the
     * card already exists or its draft has moved on; after delivery, the link and repaint the
     * card still owes, and the card it replaces; on a discard, only the card it would have
     * replaced. Without it a completion is ignored and the row replays as plain content.
     */
    emailApprovalCards?: Pick<EmailApprovalCardPresenter, 'inspectQueuedCard' | 'reconcileQueuedCard' | 'retirePreviousCard'>
}

// Re-exported so existing consumers (the Discord outbox tests) keep importing it from here.
export { DELIVERY_TOKEN_MAX_LENGTH } from '@/utils';

/** A compact token that is both a Discord nonce and invisible history correlation code. */
export function deliveryTokenFor(item: OutboxItem, part: number): string {
    const base = item.progress.deliveryToken ?? item.id.replaceAll('-', '').slice(0, 16);
    return deliveryTokenForBase(base, part);
}

/**
 * The most text one delivery part may carry once its invisible delivery code is appended. The
 * six-character part suffix makes every part's token (and so every code) the same size, so the
 * budget measured on part 0, which every item has, applies to every part.
 */
export function maxPartTextLengthFor(item: OutboxItem): number {
    // Stryker disable next-line NumberLiteralValue,LlmNumber: the part index only feeds the fixed-width (six base-36 digits) part suffix, so any index below 36^6 yields a code of the same length and the same budget.
    return maxContentLengthForDeliveryCode(deliveryTokenFor(item, 0), DISCORD_MAX_LENGTH);
}

/**
 * Splits an item's text into its delivery parts. The first send and every replay must use this
 * one function, because `progress.deliveredParts` counts parts by these boundaries.
 */
export function messageChunksFor(item: OutboxItem): string[] {
    if(!item.payload.text) {
        return [];
    }
    return splitMessage(item.payload.text, maxPartTextLengthFor(item));
}

/**
 * Send payload for text part `part`: its own complete delivery code and nonce. Part 0 of a reply
 * item also carries the reply reference, with `failIfNotExists` so it is never posted without it.
 */
export function textPartPayload(item: OutboxItem, part: number, chunk: string): MessageCreateOptions {
    const nonce = deliveryTokenFor(item, part);
    const replyTo = item.payload.replyToMessageId;
    return {
        content:      appendDeliveryCode(chunk, nonce),
        nonce,
        enforceNonce: true,
        ...(part === 0 && replyTo !== undefined ? { reply: { messageReference: replyTo, failIfNotExists: true } } : {}),
    };
}

/**
 * True when a failed Discord request may still have been applied: a transport timeout or network
 * error, or a server error. Anything else is a definitive rejection.
 */
export function isIndeterminateDiscordError(error: unknown): boolean {
    const details = typeof error === 'object' && error !== null ? error as { status?: unknown } : {};
    return classifyDiscordError(error).category === 'transient' || (typeof details.status === 'number' && details.status >= 500);
}

/** Most characters of undelivered text a discard notice repeats to Izzy (two Discord messages). */
export const DISCARD_NOTICE_TEXT_LIMIT = 4000;

/** Bounds undelivered text quoted in a discard notice, saying how much was cut. */
export function boundNoticeText(text: string): string {
    if(text.length <= DISCARD_NOTICE_TEXT_LIMIT) {
        return text;
    }
    return `${text.slice(0, DISCARD_NOTICE_TEXT_LIMIT)}… [${text.length - DISCARD_NOTICE_TEXT_LIMIT} more characters not shown]`;
}

/** The notification Izzy receives when a queued reply is dropped because its target was deleted. */
export function describeDroppedReply(item: OutboxItem, replyToMessageId: string | undefined): NotifyParams {
    const target = replyToMessageId === undefined ? '' : ` (${replyToMessageId})`;
    return {
        source: 'discord-outbox',
        key:    item.id,
        wake:   true,
        text:   `A queued Discord reply was dropped and NOT posted: the message it replied to${target} in channel ${item.destination} was deleted before the reply could be delivered. Undelivered text:\n\n${boundNoticeText(item.payload.text ?? '')}`,
    };
}

function hasDiscordCode(error: unknown, code: RESTJSONErrorCodes): boolean {
    return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;
}

function isUnknownMessageError(error: unknown): boolean {
    return hasDiscordCode(error, RESTJSONErrorCodes.UnknownMessage);
}

/** Whether Discord says that the channel does not exist: it was deleted, and no later try can reach it. */
export function isUnknownChannelError(error: unknown): boolean {
    return hasDiscordCode(error, RESTJSONErrorCodes.UnknownChannel);
}

/** Where delivery resumes, and the card message when history already holds an email approval card. */
interface ResumePoint {
    part:       number
    delivered?: DeliveredCard
}

/**
 * The bot's own messages among the newest 100 in `channel`. Only these can prove a delivery: any
 * other author could have posted a copy of a code. Rejects when the history cannot be read, or
 * when the client has no user id and so cannot say which messages are its own. A post that newer
 * messages have pushed out of the 100 counts as not delivered, so a replay can post it again.
 */
export async function fetchOwnMessages(channel: GuildTextBasedChannel): Promise<Message[]> {
    const history = await channel.messages.fetch({ limit: 100 });
    const botId = (channel.client as { user: { id: string } | null }).user?.id;
    if(botId === undefined) {
        throw new OutboxVerificationPendingError();
    }
    return [...history.values()].filter(message => message.author.id === botId);
}

/** The first message in `own` whose delivery code is `token`. */
export function findByDeliveryCode(own: readonly Message[], token: string): Message | undefined {
    return own.find(message => decodeDeliveryCode(message.content) === token);
}

/**
 * The card in `own` that proves `completion` delivered. A message carrying the item's final
 * part code is preferred (it may have lost its controls since); otherwise a message whose live
 * controls act on the draft, even though it carries no code.
 */
function findDeliveredCard(channel: TextChannel, item: OutboxItem, parts: number, completion: OutboxCompletion, own: readonly Message[]): DeliveredCard | undefined {
    const finalToken = deliveryTokenFor(item, parts - 1);
    const tagged = findByDeliveryCode(own, finalToken);
    const card = tagged ?? own.find(message => currentCardDraftUid(message) === completion.draftUid);
    return card === undefined ? undefined : { channelId: channel.id, messageId: card.id };
}

/**
 * Returns the first part that still needs sending. Parts [0, deliveredParts) are confirmed. After
 * an unknown outcome, history is searched too: parts are sent strictly in order, so a later
 * part's code proves every earlier part was delivered, and no part whose code is present is resent.
 * For an email approval card (`completion`), the final part's code or live controls on the draft
 * also prove the whole item delivered, and say which message is the card.
 */
async function firstUndeliveredPart(channel: TextChannel, item: OutboxItem, parts: number, completion?: OutboxCompletion): Promise<ResumePoint> {
    const start = item.progress.deliveredParts ?? 0;
    if(item.progress.outcome !== 'unknown') {
        return { part: start };
    }
    let own: Message[];
    try {
        own = await fetchOwnMessages(channel);
    } catch (error: unknown) {
        // A deleted channel can never be verified; the outcome stays unknown for the discard notice.
        throw isUnknownChannelError(error) ? error : new OutboxVerificationPendingError();
    }
    const codes = new Set(own.map(message => decodeDeliveryCode(message.content)));
    let resume = start;
    for(let part = start; part < parts; part++) {
        if(codes.has(deliveryTokenFor(item, part))) {
            resume = part + 1;
        }
    }
    const delivered = completion === undefined ? undefined : findDeliveredCard(channel, item, parts, completion, own);
    if(delivered !== undefined) {
        resume = parts;
    }
    // Record the history-confirmed prefix before any send and settle the unknown outcome, in
    // memory only: a definitive rejection of the next part then persists this progress as a
    // retryable outcome that the next replay trusts without history, and a discard notice calls it
    // undelivered. Until then the row says unknown: a failure before this point (the channel fetch)
    // leaves it so, and `beforeSend` writes it again, with the prefix, before the next part goes out.
    // eslint-disable-next-line eslint-core/require-atomic-updates -- the drainer hands this item to one delivery at a time and reads its progress only after it settles
    item.progress.deliveredParts = resume;
    // eslint-disable-next-line eslint-core/require-atomic-updates -- as above: one delivery owns this item until it settles
    item.progress.outcome = 'retryable';
    return { part: resume, delivered };
}

/**
 * Sends one message, retrying transient failures. When any try may have been applied, it rejects
 * with `OutboxVerificationPendingError` (the last error as its `cause`), even if a later try was
 * definitively rejected: the message may be posted, so history must be checked before a resend.
 * Otherwise it rejects with Discord's own error. discord.js also retries inside one request, and
 * an unclear try that it hides there cannot be seen here.
 */
export async function sendWithOutcomeVerification(channel: TextChannel, payload: Parameters<TextChannel['send']>[0]): Promise<Message> {
    const attempts = { ambiguous: false };
    try {
        return await withDiscordRetry(async () => {
            try {
                return await channel.send(payload);
            } catch (error: unknown) {
                attempts.ambiguous ||= isIndeterminateDiscordError(error);
                throw error;
            }
        });
    } catch (error: unknown) {
        if(attempts.ambiguous) {
            throw new OutboxVerificationPendingError(undefined, { cause: error });
        }
        throw error;
    }
}

/**
 * After Discord definitively rejected a reply on every try, or after a final look did not find it,
 * checks (bypassing the message cache) whether its target was deleted. The drainer records the
 * notice with the discard; for other causes the caller rethrows its original error. Before a final
 * look, a reply that may be posted does not come here: the next replay looks for it in history
 * first, and only if it is missing sends it again, so a deleted target is then found by that send's
 * clear rejection.
 */
async function settleIfReplyTargetDeleted(channel: TextChannel, replyToMessageId: string): Promise<void> {
    try {
        await channel.messages.fetch({ message: replyToMessageId, force: true });
    } catch (error: unknown) {
        if(isUnknownMessageError(error)) {
            throw new OutboxDiscardRequestedError('reply_target_deleted');
        }
        if(isIndeterminateDiscordError(error)) {
            throw new OutboxVerificationPendingError('Reply target check indeterminate after a rejected reply');
        }
    }
}

/**
 * Awaits `beforeSend` for an item that resumes at part `resume`. A final look is refused the send;
 * a reply of which nothing was found then still has its target checked, which needs no send.
 */
async function awaitBeforeSend(channel: TextChannel, item: OutboxItem, resume: number, beforeSend: () => Promise<void>): Promise<void> {
    try {
        await beforeSend();
    } catch (error: unknown) {
        const replyTo = item.payload.replyToMessageId;
        if(error instanceof OutboxSendRefusedError && resume === 0 && replyTo !== undefined) {
            await settleIfReplyTargetDeleted(channel, replyTo);
        }
        throw error;
    }
}

async function sendTextPart(channel: TextChannel, item: OutboxItem, part: number, chunk: string): Promise<Message> {
    try {
        return await sendWithOutcomeVerification(channel, textPartPayload(item, part, chunk));
    } catch (error: unknown) {
        const replyTo = item.payload.replyToMessageId;
        if(part === 0 && replyTo !== undefined && !(error instanceof OutboxVerificationPendingError)) {
            await settleIfReplyTargetDeleted(channel, replyTo);
        }
        throw error;
    }
}

/** A queued email approval card's completion and the presenter that settles it. */
interface CardSettlement {
    completion: OutboxCompletion
    cards:      NonNullable<OutboxReplayDeps['emailApprovalCards']>
}

/**
 * What the presenter says about a queued card before it is sent. Advisory: a failed read is
 * logged and counts as no information, so delivery falls back to the history checks.
 */
async function inspectCard({ completion, cards }: CardSettlement): Promise<QueuedCardInspection> {
    try {
        return await cards.inspectQueuedCard(completion);
    } catch (err: unknown) {
        logger.warn({ err, draftUid: completion.draftUid, msg: 'Could not inspect the queued approval card; delivering it without that check' });
        return { obsolete: false };
    }
}

/**
 * Lets the presenter finish what the delivered card owes. The card is already posted, so a
 * failure here is logged and swallowed: failing the item would resend a card that exists.
 */
async function reconcileCard({ completion, cards }: CardSettlement, delivered: DeliveredCard): Promise<void> {
    try {
        await cards.reconcileQueuedCard(completion, delivered);
    } catch (err: unknown) {
        logger.warn({ err, draftUid: completion.draftUid, ...delivered, msg: 'Could not reconcile the delivered approval card' });
    }
}

/**
 * Where delivery resumes. A card the presenter or history proves posted means nothing is left
 * to send; a card whose draft moved on and was never posted is discarded rather than posted stale.
 * A stored card the presenter could not attribute (no bot identity) leaves delivery unverified, as
 * an unattributable history read does: nothing is sent and the item is retried later.
 */
async function resolveStart(channel: TextChannel, item: OutboxItem, parts: number, settlement: CardSettlement | undefined): Promise<ResumePoint> {
    if(settlement === undefined) {
        return firstUndeliveredPart(channel, item, parts);
    }
    const inspection = await inspectCard(settlement);
    if(inspection.inconclusive === true) {
        throw new OutboxVerificationPendingError();
    }
    if(inspection.delivered !== undefined) {
        // The stored link proves the card was posted, so every part of the item is delivered.
        item.progress.deliveredParts = parts;
        return { part: parts, delivered: inspection.delivered };
    }
    const point = await firstUndeliveredPart(channel, item, parts, settlement.completion);
    if(inspection.obsolete && point.part < parts) {
        // The draft moved on while the card waited and no card was ever posted (a card found in
        // history resumes at `parts`): posting one now would offer a stale draft. The card it was
        // to replace offers an even older one, and no later row knows which draft that was.
        await settlement.cards.retirePreviousCard(settlement.completion);
        throw new OutboxDiscardRequestedError('card_target_gone');
    }
    return point;
}

/**
 * Creates the Discord delivery function used by the persistent outbox drainer. An item whose channel
 * was deleted is discarded at once, because every later try would fail too. discord.js answers a
 * channel lookup from its cache, so the deletion may show only at the history read or the send.
 */
export function createOutboxReplayDeliverFn(deps: OutboxReplayDeps): OutboxDeliverFn {
    const deliver: OutboxDeliverFn = async (item, beforeSend) => {
        const channel = await deps.fetchChannel(item.destination);
        if(channel === null) {
            throw new ChannelNotFoundByIdError(item.destination);
        }
        const chunks = messageChunksFor(item);
        const hasRichPayload = (item.payload.embeds ?? []).length > 0 || (item.payload.components ?? []).length > 0;
        const parts = chunks.length + Number(hasRichPayload);
        const settlement: CardSettlement | undefined = parts === 0 || item.completion === undefined || deps.emailApprovalCards === undefined
            ? undefined
            : { completion: item.completion, cards: deps.emailApprovalCards };

        const { part: resume, delivered } = await resolveStart(channel, item, parts, settlement);
        if(resume < parts) {
            // Once for the whole item: parts go out in order, so a later replay resumes after the
            // last one it finds in history (the newest 100 messages).
            await awaitBeforeSend(channel, item, resume, beforeSend);
        }

        let finalMessage: Message | undefined;
        for(let part = resume; part < chunks.length; part++) {
            // eslint-disable-next-line no-await-in-loop -- chunks must be sent sequentially to preserve message order
            finalMessage = await sendTextPart(channel, item, part, chunks[part]!);
            // The drainer persists this on any later failure, so a replay never resends this part.
            // After a crash or a failed delete it is lost, and a replay skips the part only if it, or
            // a later part, is still among the channel's newest 100 messages.
            // eslint-disable-next-line eslint-core/require-atomic-updates -- the drainer hands this item to one delivery at a time and reads its progress only after it settles
            item.progress.deliveredParts = part + 1;
        }
        if(hasRichPayload && resume <= chunks.length) {
            const nonce = deliveryTokenFor(item, chunks.length);
            finalMessage = await sendWithOutcomeVerification(channel, {
                embeds:       item.payload.embeds,
                components:   item.payload.components,
                // An invisible content field tags component-only payloads for replay verification.
                content:      appendDeliveryCode('', nonce),
                nonce,
                enforceNonce: true,
            });
        }

        if(settlement !== undefined) {
            // A message sent just now is the item's last part (the loop above ends on it); otherwise the card was already posted.
            const posted = finalMessage === undefined ? delivered : { channelId: channel.id, messageId: finalMessage.id };
            if(posted !== undefined) {
                await reconcileCard(settlement, posted);
            }
        }
    };
    return async (item, beforeSend) => {
        try {
            await deliver(item, beforeSend);
        } catch (error: unknown) {
            // Always the item's own channel: the presenter keeps its Discord failures to itself.
            if(isUnknownChannelError(error)) {
                // The discard notice quotes this.
                // eslint-disable-next-line eslint-core/require-atomic-updates -- the drainer hands this item to one delivery at a time and reads its progress only after it settles
                item.progress.lastError = 'its channel no longer exists';
                throw new OutboxDiscardRequestedError('classified_abandon');
            }
            throw error;
        }
    };
}
