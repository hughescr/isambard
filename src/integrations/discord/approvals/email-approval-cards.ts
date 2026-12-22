import { logger } from '@hughescr/logger';
import { RESTJSONErrorCodes } from 'discord-api-types/v10';
import { approvalCardEditGate, type ApprovalCardEditGate } from './card-edit-gate';
import { buildEmailApprovalCard, currentCardDraftUid, type EmailApprovalCard } from './email-approval-card';
import type { ApprovalCardPresentation, EmailApprovalCardPort } from '@/agent';
import { EmailFolder } from '@/config';
import type { SendResult } from '@/integrations/discord/capability';
import { withDiscordRetry } from '@/integrations/discord/retry';
import {
    buildDraftSummary,
    hasDecisionMarker,
    readDraftApprovalMeta,
    type DraftApprovalCardLink,
    type EmailOutboundApprovals,
    type ReconcileCardLinkResult,
    type WildDuckClient,
    type WildDuckMessage
} from '@/integrations/email';
import type { OutboxCompletion, PreviousApprovalCard } from '@/services';

/** Where a queued approval card was posted. */
export type DeliveredCard = Pick<DraftApprovalCardLink, 'channelId' | 'messageId'>;

/**
 * What {@link EmailApprovalCardPresenter.inspectQueuedCard} found: whether the draft has moved
 * on, the stored card when it proves delivery, and `inconclusive` when the stored card was
 * fetched but this bot's identity is unavailable, so whether it is the bot's own card is unknown.
 */
export interface QueuedCardInspection {
    obsolete:      boolean
    delivered?:    DeliveredCard
    inconclusive?: true
}

/** A posted approval card, as far as the presenter reads and edits it. */
export interface ApprovalCardMessage {
    author:     { id: string }
    client:     { user: { id: string } | null }
    components: readonly unknown[]
    edit(payload: EmailApprovalCard & { content?: string }): Promise<unknown>
}

/** True only when the live controls are on this bot's message and still target this draft. */
function isCurrentOwnCard(message: ApprovalCardMessage, uid: number): boolean {
    return message.client.user?.id === message.author.id && currentCardDraftUid(message) === uid;
}

/** A channel the presenter can read an approval card from, bypassing the cache. */
export interface ApprovalCardChannel {
    messages: { fetch(options: { message: string, force: boolean }): Promise<ApprovalCardMessage> }
}

export interface EmailApprovalCardPresenterDeps {
    wildDuckClient: Pick<WildDuckClient, 'getMessage'>
    /** The only writer of an existing draft's metaData (link, supersede), under the draft's lock. */
    draftMeta:      Pick<EmailOutboundApprovals, 'linkCard' | 'markSupersededLocked' | 'readCardTarget' | 'reconcileCardLink'>
    /** Post a new card to the admin channel (the outbox may queue it while Discord is offline). */
    postCard:       (card: EmailApprovalCard, completion: OutboxCompletion) => Promise<SendResult>
    /** The card's channel, or null when it cannot be reached. */
    fetchChannel:   (channelId: string) => Promise<ApprovalCardChannel | null>
    /** Post a short reply to the card, so the admin is notified of an in-place edit. */
    reply:          (card: { channelId: string, messageId: string }, text: string) => Promise<void>
    /** Orders card repaints against clicks on the same card; the process-wide gate when omitted. */
    cardEdits?:     ApprovalCardEditGate
    /**
     * The preview page URL for a draft and its token; absent when the preview is off, and
     * answering undefined while it is not published on the tailnet.
     */
    previewUrlFor?: (uid: number, token: string) => string | undefined
}

/**
 * Presents outbound drafts to the admin as approval cards (#158), always rendered from the draft
 * as WildDuck stores it. A new draft gets a new card, linked to the draft in its metaData. An
 * amended draft's card is edited in place — new content, buttons re-keyed to the new UID,
 * "Edited (n)" — with a reply under it so the admin is notified, but only while the card's live
 * controls still act on the previous UID: a decided, deleted or foreign card is never painted
 * over, and the amended draft gets a new card instead. A deleted draft's live card is marked
 * deleted. Card edits hold the card's key on the shared gate, as clicks do; the card key is
 * never held while posting.
 */
export class EmailApprovalCardPresenter implements EmailApprovalCardPort {
    private readonly cardEdits: ApprovalCardEditGate;

    constructor(private readonly deps: EmailApprovalCardPresenterDeps) {
        this.cardEdits = deps.cardEdits ?? approvalCardEditGate;
    }

    /**
     * Show draft `uid` to the admin: edit the linked card in place when the draft replaces
     * `previousUid` and that card still acts on it, otherwise post (and link) a new card. When
     * the in-place edit failed and its re-read found neither a deleted card nor one already
     * showing `uid`, and the new card was posted and its link stored, the old card is then marked
     * superseded (`repaintReplacedCard`) before this returns, so the caller waits for one key
     * acquisition, one fetch and at most one edit; the new card is already posted and linked by
     * then. The returned presentation does not depend on that marking. When the new card is only
     * queued, the old one (also when it could not be read, as while Discord is down) travels with
     * it as `previousCard`, for {@link reconcileQueuedCard} to mark.
     */
    async present(uid: number, previousUid?: number): Promise<ApprovalCardPresentation> {
        const draft = await this.deps.wildDuckClient.getMessage(EmailFolder.Drafts, uid);
        if(draft === null) {
            return 'missing';
        }
        const summary = buildDraftSummary(draft);
        const { card: link, previewToken } = readDraftApprovalMeta(draft.metaData);
        const previewUrl = this.previewUrl(uid, previewToken);

        let stranded: { link: DraftApprovalCardLink, previousUid: number, seenLive: boolean } | undefined;
        if(previousUid !== undefined && link !== undefined) {
            const card = buildEmailApprovalCard({ uid, summary, edits: link.edits, state: 'pending', previewUrl });
            const edit = await this.editInPlace(link, previousUid, uid, card);
            if(edit === 'edited') {
                await this.replyEdited(link, uid);
                return 'updated';
            }
            stranded = edit === 'unusable' ? undefined : { link, previousUid, seenLive: edit === 'unlanded' };
        }

        const edits = previousUid === undefined ? link?.edits ?? 0 : 0;
        const previousCard = stranded && { channelId: stranded.link.channelId, messageId: stranded.link.messageId, draftUid: stranded.previousUid };
        const { presentation, linked } = await this.post(uid, buildEmailApprovalCard({ uid, summary, edits, state: 'pending', previewUrl }), edits, previousCard);
        if(linked && stranded?.seenLive === true) {
            await this.repaintReplacedCard('superseded', stranded.link, stranded.previousUid, uid);
        }
        return presentation;
    }

    /**
     * An advisory draft read, followed by proof of delivery if there is a stored card link. A
     * stored card that was fetched while the bot's identity is unavailable is `inconclusive`:
     * like an unattributable history read, it neither proves nor disproves delivery.
     */
    async inspectQueuedCard({ draftUid }: OutboxCompletion): Promise<QueuedCardInspection> {
        const target = await this.deps.draftMeta.readCardTarget(draftUid);
        const obsolete = target.status === 'obsolete';
        if(target.status !== 'unreadable' && target.card !== undefined) {
            const { channelId, messageId } = target.card;
            const message = await this.fetchCard(target.card);
            if(message?.client.user === null) {
                return { obsolete, inconclusive: true };
            }
            if(message && isCurrentOwnCard(message, draftUid)) {
                return { obsolete, delivered: { channelId, messageId } };
            }
        }
        return { obsolete };
    }

    /**
     * Link a delivered outbox card, or retire it if its draft is obsolete or has another live card.
     * Once it is linked, mark the card it replaces (if the row names one) superseded; that is best
     * effort, and never touches the delivered card itself, which is the previous one when the edit
     * that seemed to fail had landed. A replaced card whose own draft an amend could not remove (or
     * that cannot be read) keeps its buttons: it is the only way to decide that draft. When the draft is obsolete, the card it was to replace is
     * retired too, as for a card that was never posted ({@link retirePreviousCard}).
     */
    async reconcileQueuedCard(completion: OutboxCompletion, delivered: DeliveredCard): Promise<void> {
        const { draftUid, edits, previousCard } = completion;
        const link = { ...delivered, edits };
        const result = await this.deps.draftMeta.reconcileCardLink(draftUid, link);
        const status = result.status === 'conflict' ? await this.resolveCardConflict(draftUid, link, result.existing) : result.status;
        if(status === 'obsolete') {
            // First, because its failures are swallowed, and retiring the delivered card can throw.
            await this.retirePreviousCard(completion);
        }
        if(status === 'obsolete' || status === 'duplicate') {
            await this.retireQueuedCard(draftUid, link);
        }
        if(status === 'linked' && previousCard !== undefined && previousCard.messageId !== delivered.messageId) {
            const previous = await this.deps.draftMeta.readCardTarget(previousCard.draftUid);
            // While its own draft may still be decided, only a card that already acts on the new draft is marked.
            const replaced = previous.status === 'obsolete' ? previousCard : { ...previousCard, draftUid };
            await this.repaintPreviousCard('superseded', replaced, draftUid);
        }
    }

    /**
     * A queued card is discarded or retired because its draft moved on. The card it was to replace is
     * retired (best effort; no newer card can be promised), but only when its own draft reads as
     * gone or superseded: an amend that could not remove that draft leaves it open to a decision,
     * and this card is then the only way to make one.
     */
    async retirePreviousCard({ draftUid, previousCard }: OutboxCompletion): Promise<void> {
        if(previousCard === undefined) {
            return;
        }
        const previous = await this.deps.draftMeta.readCardTarget(previousCard.draftUid);
        if(previous.status === 'obsolete') {
            await this.repaintPreviousCard('retired', previousCard, draftUid);
        }
    }

    private async repaintPreviousCard(state: 'superseded' | 'retired', { channelId, messageId, draftUid: previousUid }: PreviousApprovalCard, uid: number): Promise<void> {
        await this.repaintReplacedCard(state, { channelId, messageId }, previousUid, uid);
    }

    /**
     * Settle a delivered card whose draft carries another one: `duplicate` when that other card is
     * live for the draft, `linked` when it was proved stale and replaced, `obsolete` when the draft
     * has gone meanwhile. Any other answer leaves both cards as they are.
     */
    private async resolveCardConflict(uid: number, link: DraftApprovalCardLink, existing: DraftApprovalCardLink): Promise<ReconcileCardLinkResult['status'] | 'duplicate' | undefined> {
        const release = await this.cardEdits.acquire(existing.messageId);
        try {
            const message = await this.fetchCard(existing);
            if(message === undefined || message?.client.user === null) {
                return undefined; // An inconclusive read is not proof that the existing card is unusable.
            }
            if(message && isCurrentOwnCard(message, uid)) {
                return 'duplicate';
            }
            // Keep the existing card key across the compare-and-replace, ordered card then draft.
            const result = await this.deps.draftMeta.reconcileCardLink(uid, link, existing);
            if(result.status === 'conflict') {
                logger.warn({ uid, ...link, msg: 'Approval card link changed during replay reconciliation' });
            }
            return result.status;
        } finally {
            release();
        }
    }

    /** Guard the repaint against concurrent edits or decisions on the delivered card. */
    private async retireQueuedCard(uid: number, link: DraftApprovalCardLink): Promise<void> {
        const release = await this.cardEdits.acquire(link.messageId);
        try {
            const message = await this.fetchCard(link);
            if(message && isCurrentOwnCard(message, uid)) {
                await withDiscordRetry(() => message.edit({ ...buildEmailApprovalCard({ state: 'retired' }), content: '' }));
            }
        } finally {
            release();
        }
    }

    /** The draft's preview link, when the preview server is running and the draft has a token. */
    private previewUrl(uid: number, token: string | undefined): string | undefined {
        return token === undefined ? undefined : this.deps.previewUrlFor?.(uid, token);
    }

    /**
     * Mark the card of a just-deleted draft as deleted, when the card's live controls still act
     * on it and it carries no decision. Every failure is logged and swallowed: a later click on
     * the card is refused as gone anyway.
     */
    async markDeleted(draft: WildDuckMessage, uid: number): Promise<void> {
        const meta = readDraftApprovalMeta(draft.metaData);
        const link = meta.card;
        if(link === undefined || hasDecisionMarker(meta)) {
            return;
        }
        const release = await this.cardEdits.acquire(link.messageId);
        try {
            const message = await this.fetchCard(link);
            if(message && currentCardDraftUid(message) === uid) {
                const card = buildEmailApprovalCard({ uid, summary: buildDraftSummary(draft), edits: link.edits, state: 'deleted' });
                await withDiscordRetry(() => message.edit(card));
            }
        } catch (err: unknown) {
            logger.warn({ err, uid, ...link, msg: 'Could not mark the deleted draft’s approval card' });
        } finally {
            release();
        }
    }

    /** The amend calls this holding `email-draft:<oldUid>`, so the write must not take that key again. */
    async markSuperseded(oldUid: number, newUid: number): Promise<boolean> {
        return this.deps.draftMeta.markSupersededLocked(oldUid, newUid);
    }

    /**
     * Under the card's key: edit it to `card` if its live controls act on `previousUid`. After
     * a failed edit (whose response may have been lost after Discord applied it), the card is
     * read again and the edit counts as `edited` if it already acts on `uid`. `unusable` means
     * there was no live card for `previousUid` to edit (gone, decided or foreign); undefined
     * means the card could not be read at all, so it may still show live buttons;
     * `unlanded` means the card was live but the edit failed and the re-read neither found it
     * deleted nor showed it acting on `uid` (the re-read failed, or the card still acts on
     * `previousUid`, shows a decision or acts on another uid), so it may still show buttons for
     * `previousUid`.
     */
    private async editInPlace(link: DraftApprovalCardLink, previousUid: number, uid: number, card: EmailApprovalCard): Promise<'edited' | 'unusable' | 'unlanded' | undefined> {
        const release = await this.cardEdits.acquire(link.messageId);
        try {
            const message = await this.fetchCard(link);
            if(message === undefined) {
                return undefined;
            }
            if(message === null || currentCardDraftUid(message) !== previousUid) {
                return 'unusable';
            }
            try {
                await withDiscordRetry(() => message.edit(card));
                return 'edited';
            } catch (err: unknown) {
                logger.warn({ err, uid, previousUid, ...link, msg: 'Editing the approval card in place failed — checking whether it landed' });
                const fresh = await this.fetchCard(link);
                if(fresh && currentCardDraftUid(fresh) === uid) {
                    return 'edited';
                }
                return fresh === null ? 'unusable' : 'unlanded';
            }
        } finally {
            release();
        }
    }

    /**
     * Best effort, once: edit a replaced card (which an amend left showing buttons for
     * `previousUid`, or for `uid` if the failed edit did land) to a grey notice with no buttons and
     * no message content. `superseded` points at the newer card, so it is used only once that card
     * is posted and its link to the draft was stored; `retired` promises none. Under the card's key, and only while its live controls still act on one of those
     * two uids, so a card that visibly shows a decision, is deleted or acts on another uid is left
     * alone. It cannot see a decision that was stored but whose card repaint failed: that card
     * still shows live controls, so it is painted superseded and the newer card refuses the click
     * as already decided (an accepted limit). No retry (not even for a transient network error),
     * and every failure is logged and swallowed: a click on the old card is refused as
     * superseded, gone or decided anyway.
     */
    private async repaintReplacedCard(state: 'superseded' | 'retired', link: DeliveredCard, previousUid: number, uid: number): Promise<void> {
        const release = await this.cardEdits.acquire(link.messageId);
        try {
            const message = await this.fetchCard(link);
            const live = message ? currentCardDraftUid(message) : undefined;
            if(message && (live === previousUid || live === uid)) {
                await message.edit({ ...buildEmailApprovalCard({ state }), content: '' });
            }
        } catch (err: unknown) {
            logger.warn({ err, uid, previousUid, ...link, msg: 'Could not mark the superseded approval card' });
        } finally {
            release();
        }
    }

    /** Read the card fresh: null when deleted, undefined (logged) when inconclusive. */
    private async fetchCard(link: DeliveredCard): Promise<ApprovalCardMessage | null | undefined> {
        try {
            const channel = await this.deps.fetchChannel(link.channelId);
            if(channel === null) {
                logger.warn({ ...link, msg: 'Approval card channel unavailable' });
                return undefined;
            }
            return await channel.messages.fetch({ message: link.messageId, force: true });
        } catch (err: unknown) {
            if(typeof err === 'object' && err !== null && (err as { code?: unknown }).code === RESTJSONErrorCodes.UnknownMessage) {
                return null;
            }
            logger.warn({ err, ...link, msg: 'Could not read the approval card' });
            return undefined;
        }
    }

    /** Tell the admin the card above was edited; Discord does not notify on edits. A failure is only logged. */
    private async replyEdited(link: DraftApprovalCardLink, uid: number): Promise<void> {
        try {
            await this.deps.reply(link, `Draft edited (${link.edits}): now ${EmailFolder.Drafts}:${uid}. The card above shows the new version; its buttons act on it.`);
        } catch (err: unknown) {
            logger.warn({ err, uid, ...link, msg: 'Could not reply under the edited approval card' });
        }
    }

    /**
     * Post and link a new card, or persist the intent for replay to link it when delivered.
     * `linked` is true only when the card was posted, identified, and its link to the draft was
     * stored, which is what makes the draft's stored link point at it.
     */
    private async post(uid: number, card: EmailApprovalCard, edits: number, previousCard: PreviousApprovalCard | undefined): Promise<{ presentation: ApprovalCardPresentation, linked: boolean }> {
        let result: SendResult;
        try {
            result = await this.deps.postCard(card, { kind: 'email_approval_card', draftUid: uid, edits, ...(previousCard && { previousCard }) });
        } catch (err: unknown) {
            logger.warn({ err, uid, msg: 'Failed to post the outbound email approval card' });
            return { presentation: 'failed', linked: false };
        }
        if(result.status === 'queued') {
            return { presentation: 'queued', linked: false };
        }
        if(result.status === 'unavailable') {
            return { presentation: 'failed', linked: false };
        }
        const linked = result.message !== undefined && await this.deps.draftMeta.linkCard(uid, { channelId: result.message.channelId, messageId: result.message.id, edits });
        return { presentation: 'posted', linked };
    }
}
