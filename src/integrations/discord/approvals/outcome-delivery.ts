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
 * Deliver one approved action's outcome through Discord: tell Izzy through the shared
 * notification bridge, and write the outcome over the approval card the admin clicked. The card
 * is edited through its channel (interaction tokens expire after 15 minutes; the bot authored
 * the card, so it may edit it), after any pending-card edit still in flight from the approve
 * click (see {@link ApprovalCardEditGate}). Resolves false — so the outcome reporter retries on
 * a later pass — when the notice could not be recorded or the card
 * could not be reached yet (Discord not connected, or the channel lookup or edit failed in any
 * way that is not a final refusal). A card that can never be edited (its channel gone or not a text
 * channel, or Discord answered 400, 403 or 404: {@link isFinalRefusal}) is logged and given up on,
 * so it cannot hold Izzy's report hostage. The notice and its outcome marker commit together before the card edit;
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
 * ordinary one removes its buttons and its alert). A ping whose result is unclear (any of its
 * tries timed out or met a network or server error, even if a later one was refused) is neither
 * recorded nor given up: a later pass looks for it among the bot's own messages in the newest 100
 * of the admin channel before sending, and records it if it is there. The same look finds a ping
 * whose separate database write a crash prevented. Such a ping can still be sent twice when it has
 * scrolled past those 100 messages by then, when Discord refuses to show the history, or when it
 * carried the controls of an earlier unknown episode.
 *
 * If the row's outcome becomes known before its ping is recorded, the report of that outcome looks
 * for a ping that carries the row's controls, once Izzy has the notice and the card is done with.
 * It records the ping as the stand-in and resolves false, so that the next pass draws the outcome
 * on it like on any stand-in. The look is made only for a row without a ping record that
 * {@link mayHaveBeenEscalated}, so an ordinary report costs no extra request, and not while the
 * row is unknown again. It is cosmetic (the controls of a past episode do nothing), so it is tried
 * once: when the look or the record fails, or the ping has scrolled past those 100 messages, the
 * report completes and the ping keeps its alert and its buttons.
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
            // The card's own content is cleared, so no earlier error or instruction stays above the outcome.
            return await drawCard(action, card, report, standIn === undefined ? { content: null } : pingWords(report));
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
        if(report.escalation === undefined) {
            // Only a report that is otherwise complete looks, so a retried one does not look again. A
            // row that is unknown again is left to its own escalation, which may be posting a ping now.
            const looks = notified && ping === undefined && !isUnverified(action) && mayHaveBeenEscalated(action);
            // A ping found now is recorded, so the next pass draws on it and does not look.
            return looks ? !await recordPostedPing(action) : notified;
        }
        // The one admin ping goes out only after the card shows the controls it points to, and
        // does not wait for Izzy: an undelivered interim report never holds the admin back.
        const pinged = ping !== undefined || await pingAdmin(action, report.escalation.alert, card.url);
        return notified && pinged;
    };
}
