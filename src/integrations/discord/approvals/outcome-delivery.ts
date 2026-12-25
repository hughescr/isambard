import { logger } from '@hughescr/logger';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, messageLink, type Channel, type GuildTextBasedChannel, type Message, type MessageEditOptions, type TextChannel } from 'discord.js';
import { approvalCardEditGate, type ApprovalCardEditGate } from './card-edit-gate';
import { customIdsOf } from './email-approval-card';
import { APPROVAL_AMBER, APPROVAL_GREEN, APPROVAL_RED } from './interaction-handler';
import type { NotifyParams } from '@/agent';
import { APPROVED_ACTION_MARK_SENT_PREFIX, APPROVED_ACTION_RESEND_PREFIX, type ChannelId } from '@/config';
import { fetchOwnMessages, isIndeterminateDiscordError, sendWithOutcomeVerification } from '@/integrations/discord/outbox-replay';
import { withDiscordRetry } from '@/integrations/discord/retry';
import { createChannelId } from '@/integrations/discord/types';
import {
    describeApprovedActionOutcome,
    isUnverified,
    mayHaveBeenEscalated,
    OutboxVerificationPendingError,
    type ApprovalCardRef,
    type ApprovedActionOutcomeDelivery,
    type ApprovedActionOutcomeReport,
    type ApprovedActionOutcomeTone,
    type ApprovedOutboundAction,
    type ApprovedOutboundActionBackend
} from '@/services';
import { deliveryTokenForBase, encodeCustomId, parseCustomId } from '@/utils';

export interface ApprovedActionOutcomeDeliveryDeps {
    /**
     * Look up a channel (the card's, or the admin channel). Must REJECT when the lookup fails (not
     * resolve null), so a transient failure — a reset connection, a REST timeout — is retried on a
     * later pass instead of being mistaken for a channel that is gone.
     */
    fetchChannel:   (channelId: ChannelId) => Promise<Channel | null>
    /** Whether Discord is connected; while it is not, the card edit is left for a later pass. */
    isDiscordReady: () => boolean
    /** Persist the notice and marker together, or skip delivery if the revision is stale. */
    queueOutcome:   (action: ApprovedOutboundAction, notice: NotifyParams) => true | 'stale'
    /**
     * Persist the admin ping, read the ping record, and re-read an
     * escalated row before redrawing its card; keep the methods bound to their backend.
     */
    backend:        Pick<ApprovedOutboundActionBackend, 'markAdminNotified' | 'getAdminPing' | 'get'>
    /** Orders the approve click's pending-card edit before this outcome edit; the process-wide gate when omitted. */
    cardEdits?:     ApprovalCardEditGate
    /** Where the admin is pinged about an outcome still unknown after 24 h (#125). */
    adminChannelId: ChannelId
    /** The admin's Discord user id: the only user the ping mentions. */
    adminUserId:    string
}

const TONE_COLOUR: Record<ApprovedActionOutcomeTone, number> = {
    sent:     APPROVAL_GREEN,
    retrying: APPROVAL_AMBER,
    failed:   APPROVAL_RED,
};

/** The embed an outcome's card shows; the escalation handler draws the admin's "Mark sent" result with it too. */
export function outcomeEmbed(card: ApprovedActionOutcomeReport['card']): EmbedBuilder {
    const embed = new EmbedBuilder().setTitle(card.title).setColor(TONE_COLOUR[card.tone]);
    return card.detail === undefined ? embed : embed.setDescription(card.detail);
}

/** The "Mark sent" control's id: it names the row and the revision of its unknown episode. */
function markSentCustomId(action: ApprovedOutboundAction): string {
    return encodeCustomId({ prefix: APPROVED_ACTION_MARK_SENT_PREFIX, id: action.id, value: action.updatedAt });
}

/**
 * The admin's controls for an escalated unknown outcome (#125): "Mark sent" and "Resend", each
 * bound to the row and to the `updatedAt` revision of its unknown episode, so a click on a card
 * from an earlier episode, or after a check decided, finds the revision moved on and does nothing.
 */
function escalationControls(action: ApprovedOutboundAction): ActionRowBuilder<ButtonBuilder> {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId(markSentCustomId(action))
            .setLabel('Mark sent')
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId(encodeCustomId({ prefix: APPROVED_ACTION_RESEND_PREFIX, id: action.id, value: action.updatedAt }))
            .setLabel('Resend')
            .setStyle(ButtonStyle.Danger)
    );
}

/**
 * A card done with for this pass: with its link when the edit landed, empty when it can never be
 * edited. `updateCard` resolves undefined instead when it must be retried.
 */
interface ShownCard {
    url?: string
}

const NO_CARD: ShownCard = {};

/** The HTTP statuses that settle a card for good: invalid payload, missing permissions, and channel or message gone. */
const FINAL_REFUSALS: ReadonlySet<unknown> = new Set([400, 403, 404]);

/**
 * Whether `err` proves that Discord will never accept this card lookup or edit. Anything else, an
 * error without a status included (a failed fetch, a failed name lookup), proves nothing about the
 * card, so it must be retried: giving up clears the outcome report permanently.
 */
function isFinalRefusal(err: unknown): boolean {
    return FINAL_REFUSALS.has((err as { status?: unknown } | null | undefined)?.status);
}

/** Whether `message` carries the controls of the unknown episode that `action` is in. */
function carriesControls(message: Message, action: ApprovedOutboundAction): boolean {
    return [...customIdsOf(message.components)].includes(markSentCustomId(action));
}

/** Whether `message` carries the controls of any unknown episode of the row `actionId`. */
function carriesControlsOfRow(message: Message, actionId: string): boolean {
    return [...customIdsOf(message.components)].some((raw) => {
        const route = parseCustomId(raw);
        return route?.prefix === APPROVED_ACTION_MARK_SENT_PREFIX && route.id === actionId;
    });
}

/** The whole content of a ping that links the row's card. */
function linkedPing(words: string, cardUrl: string): string {
    return `${words}\n${cardUrl}`;
}

function refOf(message: Message): ApprovalCardRef {
    return { channelId: message.channelId, messageId: message.id };
}

/** Logs why the admin ping was not confirmed; true when it can never be sent, false to retry later. */
function givesUpPing(err: unknown, actionId: string): boolean {
    if(err instanceof OutboxVerificationPendingError) {
        logger.warn({ err: err.cause ?? err, actionId, msg: 'Admin ping about an outcome still unknown may already be posted — the next pass looks for it before sending again' });
        return false;
    }
    if(isIndeterminateDiscordError(err)) {
        logger.warn({ err, actionId, msg: 'Failed to ping the admin about an outcome still unknown — will retry' });
        return false;
    }
    logger.warn({ err, actionId, msg: 'Admin cannot be pinged about an outcome still unknown — giving up on the ping' });
    return true;
}

/**
 * Tells Izzy the outcome of an approved action, and writes it over the approval card. Resolves false
 * when a later pass must try again: the row has changed, Discord is not connected, or a lookup or an
 * edit failed without a final refusal ({@link isFinalRefusal}). A card that can never be edited is
 * given up on, so that it does not keep the report open for ever.
 *
 * - The card is edited through its channel, since an interaction token expires after 15 minutes.
 * - The notice and its marker are stored together before the card edit, so a later pass, also after
 *   a restart, retries only the card. The notice stays stored until its turn succeeds; a crash
 *   before that is acknowledged may repeat it.
 * - Every edit holds the card on the {@link ApprovalCardEditGate}. An escalated card is redrawn only
 *   if a re-read during the hold finds the row still unknown at the escalated revision: old controls
 *   must never cover a decision or a later outcome. The row's next report then draws the card.
 *
 * An outcome that is unknown for 24 hours (#125) puts the admin's controls on the card. Izzy is not
 * told again, unless they have not yet taken the interim report. Then the admin is pinged, once per
 * row:
 *
 * - The ping links the card. When the card cannot be edited, the ping carries the controls itself and
 *   stands in for the card in every later outcome; an ordinary one removes its buttons and alert.
 * - The ping is recorded only once Discord accepted it. After an unclear result (any try timed out or
 *   met a network or server error, even if a later one was refused), or a crash before the record, a
 *   later pass looks for it among the bot's own messages in the newest 100 of the admin channel
 *   before it sends. It can still go out twice: when it has scrolled past those 100, when Discord
 *   refuses to show the history, or when it carried the controls of an earlier unknown episode.
 * - When the outcome becomes known before the ping is recorded, that report looks once for a ping
 *   with the row's controls, records it as the stand-in and resolves false, so the next pass draws
 *   on it. It looks only for a row that {@link mayHaveBeenEscalated}, so an ordinary report costs no
 *   extra request. When the look fails, the ping keeps its buttons, which then do nothing.
 */
export function createApprovedActionOutcomeDelivery(deps: ApprovedActionOutcomeDeliveryDeps): ApprovedActionOutcomeDelivery {
    const cardEdits = deps.cardEdits ?? approvalCardEditGate;

    /** Whether the row is still at the unknown episode `action` was escalated at. */
    async function stillEscalated(action: ApprovedOutboundAction): Promise<boolean> {
        const current = await deps.backend.get(action.id);
        return current?.state === 'unverified' && current.updatedAt === action.updatedAt;
    }

    /**
     * The words a ping that stands in for the card shows with `report`: the alert while the admin
     * is to decide, and none otherwise, since the alert asks for a Resend. Discord keeps the
     * content that an edit leaves out, so it is always set.
     */
    function pingWords(report: ApprovedActionOutcomeReport): Pick<MessageEditOptions, 'content' | 'allowedMentions'> {
        return report.escalation === undefined ? { content: '' } : alertWords(report.escalation.alert);
    }

    function alertWords(alert: string): { content: string, allowedMentions: { users: string[] } } {
        return { content: `<@${deps.adminUserId}> ${alert}`, allowedMentions: { users: [deps.adminUserId] } };
    }

    /** Draw the outcome on `standIn`, the ping standing in for the row's card, or else on the card. */
    async function updateCard(action: ApprovedOutboundAction, standIn: ApprovalCardRef | undefined, report: ApprovedActionOutcomeReport): Promise<ShownCard | undefined> {
        const card = standIn ?? action.approvalCard;
        const release = await cardEdits.acquire(card.messageId);
        try {
            if(!deps.isDiscordReady() || (report.escalation !== undefined && !await stillEscalated(action))) {
                return undefined;
            }
            // The card's own content stays: the click left only the delivery code there (see replaceVisibleContent).
            return await drawCard(action, card, report, standIn === undefined ? {} : pingWords(report));
        } finally {
            release();
        }
    }

    async function drawCard(action: ApprovedOutboundAction, card: ApprovalCardRef, report: ApprovedActionOutcomeReport, words: Pick<MessageEditOptions, 'content' | 'allowedMentions'>): Promise<ShownCard | undefined> {
        const actionId = action.id;
        try {
            const channel = await deps.fetchChannel(createChannelId(card.channelId));
            if(!channel?.isTextBased()) {
                logger.warn({ actionId, channelId: card.channelId, msg: 'Approval card channel unavailable — outcome not shown on card' });
                return NO_CARD;
            }
            const components = report.escalation === undefined ? [] : [escalationControls(action)];
            const edited = await withDiscordRetry(() => channel.messages.edit(card.messageId, { ...words, embeds: [outcomeEmbed(report.card)], components }));
            return { url: edited.url };
        } catch (err: unknown) {
            if(isFinalRefusal(err)) {
                logger.warn({ err, actionId, msg: 'Approval card cannot be updated with the outbound action outcome — giving up on the card' });
                return NO_CARD;
            }
            logger.warn({ err, actionId, msg: 'Failed to update approval card with the outbound action outcome — will retry' });
            return undefined;
        }
    }

    /**
     * The ping about `action` that is already in the admin channel although no record says so: its
     * response was lost, or a crash came before the record. The earlier pass may have found the
     * card in another state, so both forms count: the bot's own message, other than the card, that
     * carries this episode's controls, or one that is exactly the alert with the card's link. A
     * history that cannot be read for now, or a client that does not know its own user id yet,
     * rejects, so nothing is sent meanwhile; a history that Discord refuses to show counts as
     * holding no ping, since a repeated ping is better than none.
     */
    async function findPostedPing(channel: GuildTextBasedChannel, action: ApprovedOutboundAction, alert: string): Promise<Message | undefined> {
        let own: Message[];
        try {
            own = await fetchOwnMessages(channel);
        } catch (err: unknown) {
            if(err instanceof OutboxVerificationPendingError || isIndeterminateDiscordError(err)) {
                throw err;
            }
            logger.warn({ err, actionId: action.id, msg: 'Cannot look for an earlier admin ping — pinging anyway, which may repeat it' });
            return undefined;
        }
        const card = action.approvalCard;
        const linked = linkedPing(alertWords(alert).content, messageLink(card.channelId, card.messageId, channel.guildId));
        return own.find(message => message.content === linked || (message.id !== card.messageId && carriesControls(message, action)));
    }

    /**
     * Send the ping. Its nonce is the same for every try and every pass, so for a few minutes
     * Discord answers a repeat with the ping it already posted. The two forms have different
     * nonces, so that a ping with controls is never answered with one that only links the card.
     */
    async function sendPing(channel: TextChannel, action: ApprovedOutboundAction, alert: string, cardUrl: string | undefined): Promise<Message> {
        const words = alertWords(alert);
        const linked = cardUrl !== undefined;
        return sendWithOutcomeVerification(channel, {
            ...words,
            content:      linked ? linkedPing(words.content, cardUrl) : words.content,
            components:   linked ? [] : [escalationControls(action)],
            nonce:        deliveryTokenForBase(action.id.replaceAll('-', ''), linked ? 1 : 0),
            enforceNonce: true,
        });
    }

    /**
     * Ping the admin once about an escalated row, carrying the controls when no card shows them;
     * true once the ping is recorded or can never be sent. A ping that is already in the channel
     * is recorded instead of being sent again: as the stand-in for the card when it carries the
     * controls, and also when it links a card that can no longer be edited. In that last case it
     * resolves false, so that the next pass draws the controls on it. Nothing is sent when the row
     * moved on while the history was read.
     */
    async function pingAdmin(action: ApprovedOutboundAction, alert: string, cardUrl: string | undefined): Promise<boolean> {
        if(!deps.isDiscordReady()) {
            return false;
        }
        const actionId = action.id;
        let adminChannel: TextChannel;
        let found: Message | undefined;
        try {
            const channel = await deps.fetchChannel(deps.adminChannelId);
            if(!channel?.isSendable()) {
                logger.warn({ actionId, channelId: deps.adminChannelId, msg: 'Admin channel unavailable — escalation ping not sent' });
                return true;
            }
            // The configured admin channel is a server text channel; nothing below needs more of it
            // than sending and reading messages.
            adminChannel = channel as TextChannel;
            found = await findPostedPing(adminChannel, action, alert);
        } catch (err: unknown) {
            return givesUpPing(err, actionId);
        }
        if(found !== undefined) {
            const hasControls = carriesControls(found, action);
            await deps.backend.markAdminNotified(action, hasControls || cardUrl === undefined ? refOf(found) : undefined);
            return hasControls || cardUrl !== undefined;
        }
        if(!await stillEscalated(action)) {
            return false;
        }
        let sent: Message;
        try {
            sent = await sendPing(adminChannel, action, alert, cardUrl);
        } catch (err: unknown) {
            return givesUpPing(err, actionId);
        }
        await deps.backend.markAdminNotified(action, cardUrl === undefined ? refOf(sent) : undefined);
        return true;
    }

    /**
     * Record a ping that carries the row's controls but has no record as the stand-in for the card;
     * true when one was recorded, so that the next pass draws the outcome on it. It is not edited
     * here: its controls are the only way to find it until the record exists. A ping that only
     * links the card is left as it is, like a recorded one: it holds no buttons, and the card it
     * links shows the outcome. One try; a failure is logged and never thrown.
     */
    async function recordPostedPing(action: ApprovedOutboundAction): Promise<boolean> {
        const actionId = action.id;
        try {
            const channel = await deps.fetchChannel(deps.adminChannelId);
            if(!channel?.isTextBased()) {
                logger.warn({ actionId, channelId: deps.adminChannelId, msg: 'Admin channel unavailable — did not look for an unrecorded admin ping' });
                return false;
            }
            // The configured admin channel is a server text channel.
            const own = await fetchOwnMessages(channel as TextChannel);
            const ping = own.find(message => message.id !== action.approvalCard.messageId && carriesControlsOfRow(message, actionId));
            if(ping === undefined) {
                return false;
            }
            await deps.backend.markAdminNotified(action, refOf(ping));
            return true;
        } catch (err: unknown) {
            logger.warn({ err, actionId, msg: 'Could not clear an unrecorded admin ping after the outcome was known — leaving it' });
            return false;
        }
    }

    return async (action: ApprovedOutboundAction) => {
        const report = describeApprovedActionOutcome(action);
        if(action.outcomeNotified !== true && deps.queueOutcome(action, { source: report.source, key: report.key, text: report.text, wake: report.wake }) === 'stale') {
            // A newer revision replaced this row while the notification was being accepted.
            return false;
        }
        // The ping record says whether the admin was pinged, and a ping that carried the controls
        // stands in for a card that could not be edited, for every later outcome of the row.
        const ping = await deps.backend.getAdminPing(action.id);
        const card = await updateCard(action, ping?.message, report);
        if(card === undefined) {
            return false;
        }
        if(report.escalation === undefined) {
            // Only a report that is otherwise complete looks, so a retried one does not look again. A
            // row that is unknown again is left to its own escalation, which may be posting a ping now.
            const looks = ping === undefined && !isUnverified(action) && mayHaveBeenEscalated(action);
            // A ping found now is recorded, so the next pass draws on it and does not look.
            return !looks || !await recordPostedPing(action);
        }
        // The one admin ping goes out only after the card shows the controls it points to.
        return ping !== undefined || await pingAdmin(action, report.escalation.alert, card.url);
    };
}
