import { logger } from '@hughescr/logger';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, type Channel, type MessageEditOptions } from 'discord.js';
import { approvalCardEditGate, type ApprovalCardEditGate } from './card-edit-gate';
import { APPROVAL_AMBER, APPROVAL_GREEN, APPROVAL_RED } from './interaction-handler';
import type { NotifyParams } from '@/agent';
import { APPROVED_ACTION_MARK_SENT_PREFIX, APPROVED_ACTION_RESEND_PREFIX, type ChannelId } from '@/config';
import { classifyDiscordError, withDiscordRetry } from '@/integrations/discord/retry';
import { createChannelId } from '@/integrations/discord/types';
import {
    describeApprovedActionOutcome,
    type ApprovalCardRef,
    type ApprovedActionOutcomeDelivery,
    type ApprovedActionOutcomeReport,
    type ApprovedActionOutcomeTone,
    type ApprovedOutboundAction,
    type ApprovedOutboundActionBackend
} from '@/services';
import { encodeCustomId } from '@/utils';

export interface ApprovedActionOutcomeDeliveryDeps {
    /**
     * Look up a channel (the card's, or the admin channel). Must REJECT when the lookup fails (not
     * resolve null), so a transient failure — a reset connection, a REST timeout — is retried on a
     * later pass instead of being mistaken for a channel that is gone.
     */
    fetchChannel:   (channelId: ChannelId) => Promise<Channel | null>
    /** Whether Discord is connected; while it is not, the card edit is left for a later pass. */
    isDiscordReady: () => boolean
    /** Persist the notice and marker together. False defers it, 'stale' also skips the obsolete card. */
    queueOutcome:   (action: ApprovedOutboundAction, notice: NotifyParams) => boolean | 'stale'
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

/**
 * The admin's controls for an escalated unknown outcome (#125): "Mark sent" and "Resend", each
 * bound to the row and to the `updatedAt` revision of its unknown episode, so a click on a card
 * from an earlier episode, or after a check decided, finds the revision moved on and does nothing.
 */
function escalationControls(action: ApprovedOutboundAction): ActionRowBuilder<ButtonBuilder> {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
            .setCustomId(encodeCustomId({ prefix: APPROVED_ACTION_MARK_SENT_PREFIX, id: action.id, value: action.updatedAt }))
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

/**
 * Deliver one approved action's outcome through Discord: tell Izzy through the shared
 * notification bridge, and write the outcome over the approval card the admin clicked. The card
 * is edited through its channel (interaction tokens expire after 15 minutes; the bot authored
 * the card, so it may edit it), after any pending-card edit still in flight from the approve
 * click (see {@link ApprovalCardEditGate}). Resolves false — so the outcome reporter retries on
 * a later pass — when the notice could not be recorded or the card
 * could not be reached yet (Discord not connected, or the channel lookup or edit failed
 * transiently). A card that can never be edited (its channel gone or not a text channel, the
 * message deleted, missing permissions) is logged and given up on, so it cannot hold Izzy's
 * report hostage. The notice and its outcome marker commit together before the card edit;
 * a later pass (including after restart) retries only the card. If that
 * conditional write finds a newer revision, the stale card edit is skipped. A notice survives
 * the card edit until its turn succeeds; a crash before acknowledgement may repeat it.
 *
 * An escalated unknown outcome (#125) is delivered the same way, on the same reporter loop, so
 * its card edit is ordered with every other outcome of the row: the card gains the admin's
 * controls, and Izzy is not told again (unless they have not yet taken the interim report). Once
 * the card shows the controls (or can never be edited), the admin is pinged in the admin channel,
 * mentioning only the admin and linking the card; a row whose card cannot be edited gets the
 * controls on the ping itself — whether or not Izzy has been told. The ping is sent only while the
 * row has no admin-ping record, and recorded (in its own item, see the backend) once Discord
 * accepted it, so it goes out once per row: a later unknown episode only regains the controls,
 * and a ping that carried them stands in for the card in every later outcome of the row (an
 * ordinary one removes its buttons and its alert). A ping refused transiently is retried on a
 * later pass; a crash before its separate database write can duplicate it.
 *
 * Every card edit holds the card exclusively on the {@link ApprovalCardEditGate}, as the admin's
 * escalation buttons do, and an escalated card is redrawn only if a consistent re-read, taken
 * while holding it, finds the row still unknown at the escalated revision: so an escalation
 * waiting behind the admin's Resend or Mark sent (or one a check or late success overtook) never
 * paints stale controls over the card that records the decision. It is left instead to the row's
 * own next report.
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
            if(classifyDiscordError(err).category === 'transient') {
                logger.warn({ err, actionId, msg: 'Failed to update approval card with the outbound action outcome — will retry' });
                return undefined;
            }
            logger.warn({ err, actionId, msg: 'Approval card cannot be updated with the outbound action outcome — giving up on the card' });
        }
        return NO_CARD;
    }

    /**
     * Ping the admin once about an escalated row, carrying the controls when no card shows them;
     * true once the ping is recorded or can never be sent.
     */
    async function pingAdmin(action: ApprovedOutboundAction, alert: string, cardUrl: string | undefined): Promise<boolean> {
        if(!deps.isDiscordReady()) {
            return false;
        }
        const actionId = action.id;
        let message: ApprovalCardRef | undefined;
        try {
            const channel = await deps.fetchChannel(deps.adminChannelId);
            if(!channel?.isSendable()) {
                logger.warn({ actionId, channelId: deps.adminChannelId, msg: 'Admin channel unavailable — escalation ping not sent' });
                return true;
            }
            const words = alertWords(alert);
            const sent = await withDiscordRetry(async () => channel.send({
                ...words,
                content:    cardUrl === undefined ? words.content : `${words.content}\n${cardUrl}`,
                components: cardUrl === undefined ? [escalationControls(action)] : [],
            }));
            message = cardUrl === undefined ? { channelId: sent.channelId, messageId: sent.id } : undefined;
        } catch (err: unknown) {
            if(classifyDiscordError(err).category === 'transient') {
                logger.warn({ err, actionId, msg: 'Failed to ping the admin about an outcome still unknown — will retry' });
                return false;
            }
            logger.warn({ err, actionId, msg: 'Admin cannot be pinged about an outcome still unknown — giving up on the ping' });
            return true;
        }
        await deps.backend.markAdminNotified(action, message);
        return true;
    }

    return async (action: ApprovedOutboundAction) => {
        const report = describeApprovedActionOutcome(action);
        const notified = action.outcomeNotified === true || deps.queueOutcome(action, { source: report.source, key: report.key, text: report.text, wake: report.wake });
        if(notified === 'stale') {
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
        // The one admin ping goes out only after the card shows the controls it points to, and
        // does not wait for Izzy: an undelivered interim report never holds the admin back.
        const pinged = report.escalation === undefined || ping !== undefined || await pingAdmin(action, report.escalation.alert, card.url);
        return notified && pinged;
    };
}
