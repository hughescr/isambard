import { logger } from '@hughescr/logger';
import { approvalCardEditGate, type ApprovalCardEditGate } from './card-edit-gate';
import { buildEmailApprovalCard, currentCardDraftUid, type EmailApprovalCard } from './email-approval-card';
import type { ApprovalCardPresentation, EmailApprovalCardPort } from '@/agent';
import { EmailFolder } from '@/config';
import type { SendResult } from '@/integrations/discord/capability';
import { buildDraftSummary, readDraftApprovalMeta, type EmailOutboundApprovals, type WildDuckClient, type WildDuckMessage } from '@/integrations/email';
import type { OutboxCompletion } from '@/services';
import { appendDeliveryCode, decodeDeliveryCode } from '@/utils';

/** A posted approval card, as far as the presenter reads and edits it. */
export interface ApprovalCardMessage {
    id:         string
    content:    string
    components: readonly unknown[]
    /** The message as Discord has it now; `force` bypasses the cache. */
    fetch(force: boolean): Promise<ApprovalCardMessage>
    edit(payload: EmailApprovalCard & { content: string }): Promise<unknown>
}

export interface EmailApprovalCardPresenterDeps {
    wildDuckClient: Pick<WildDuckClient, 'getMessage'>
    draftMeta:      Pick<EmailOutboundApprovals, 'markSupersededLocked' | 'isDraftObsolete'>
    /** Post a new card to the admin channel (the outbox may queue it while Discord is offline). */
    postCard:       (card: EmailApprovalCard, completion: OutboxCompletion) => Promise<SendResult>
    /** The bot's own recent messages in the admin channel, among which an old card is looked for. */
    recentMessages: () => Promise<readonly ApprovalCardMessage[]>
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
 * as WildDuck stores it. Each version of a draft gets its own card, whose text and buttons never
 * change to another version (#307), so a click can only decide the text that the card showed. The
 * card of a replaced or deleted draft is turned grey when it is found; that is a courtesy, since a
 * click on such a card is refused anyway: its draft is gone or superseded. Card edits hold the
 * card's key on the shared gate, as clicks do.
 */
export class EmailApprovalCardPresenter implements EmailApprovalCardPort {
    private readonly cardEdits: ApprovalCardEditGate;

    constructor(private readonly deps: EmailApprovalCardPresenterDeps) {
        this.cardEdits = deps.cardEdits ?? approvalCardEditGate;
    }

    /**
     * Post a new card for draft `uid`. Once it is posted, the card of `previousUid`, which the
     * draft replaces, is marked superseded ({@link greyOut}). While the new card is only queued, or
     * was not posted, the old card is left alone: its notice points at a newer card in the channel.
     */
    async present(uid: number, previousUid?: number): Promise<ApprovalCardPresentation> {
        const draft = await this.deps.wildDuckClient.getMessage(EmailFolder.Drafts, uid);
        if(draft === null) {
            return 'missing';
        }
        const previewUrl = this.previewUrl(uid, readDraftApprovalMeta(draft.metaData).previewToken);
        const presentation = await this.post(uid, buildEmailApprovalCard({ uid, summary: buildDraftSummary(draft), state: 'pending', previewUrl }));
        if(presentation === 'posted' && previousUid !== undefined) {
            await this.greyOut(previousUid, buildEmailApprovalCard({ state: 'superseded' }));
        }
        return presentation;
    }

    /** Whether the draft of a queued card is gone or replaced, so that the card must not be posted; never rejects. */
    async isObsolete(uid: number): Promise<boolean> {
        return this.deps.draftMeta.isDraftObsolete(uid);
    }

    /** Mark the card of a just-deleted draft as deleted; true when a card was marked ({@link greyOut}). */
    async markDeleted(draft: WildDuckMessage, uid: number): Promise<boolean> {
        return this.greyOut(uid, buildEmailApprovalCard({ uid, summary: buildDraftSummary(draft), state: 'deleted' }));
    }

    /** The amend calls this holding `email-draft:<oldUid>`, so the write must not take that key again. */
    async markSuperseded(oldUid: number, newUid: number): Promise<boolean> {
        return this.deps.draftMeta.markSupersededLocked(oldUid, newUid);
    }

    /** The draft's preview link, when the preview server is running and the draft has a token. */
    private previewUrl(uid: number, token: string | undefined): string | undefined {
        return token === undefined ? undefined : this.deps.previewUrlFor?.(uid, token);
    }

    /**
     * Best effort, once: replace every recent card whose live controls act on `uid` by `notice`,
     * which has no controls. Each card is read again under its key, so a card that shows a decision
     * by then is left alone. A card that is not among the recent messages, or not posted yet, stays
     * as it is. True when a card was marked. Never rejects: a failure is logged.
     */
    private async greyOut(uid: number, notice: EmailApprovalCard): Promise<boolean> {
        let marked = false;
        try {
            const recent = await this.deps.recentMessages();
            for(const card of recent.filter(message => currentCardDraftUid(message) === uid)) {
                // eslint-disable-next-line no-await-in-loop -- a draft has one card, or rarely a second after an unclear post
                const release = await this.cardEdits.acquire(card.id);
                try {
                    // eslint-disable-next-line no-await-in-loop -- as above
                    const fresh = await card.fetch(true);
                    if(currentCardDraftUid(fresh) === uid) {
                        // The content of a card can hold the instruction of its allowlist menu, which goes. Its
                        // delivery code stays: without the controls, only that proves to a replay that the
                        // card was posted.
                        const token = decodeDeliveryCode(fresh.content);
                        // eslint-disable-next-line no-await-in-loop -- as above
                        await fresh.edit({ ...notice, content: token === undefined ? '' : appendDeliveryCode('', token) });
                        marked = true;
                    }
                } finally {
                    release();
                }
            }
        } catch (err: unknown) {
            logger.warn({ err, uid, msg: 'Could not turn the old approval card grey' });
        }
        return marked;
    }

    /** Post a new card. The outbox keeps the draft's uid with a queued one, for the checks of a replay. */
    private async post(uid: number, card: EmailApprovalCard): Promise<Exclude<ApprovalCardPresentation, 'missing'>> {
        try {
            const { status } = await this.deps.postCard(card, { kind: 'email_approval_card', draftUid: uid });
            return ({ sent: 'posted', queued: 'queued', unavailable: 'failed' } as const)[status];
        } catch (err: unknown) {
            logger.warn({ err, uid, msg: 'Failed to post the outbound email approval card' });
            return 'failed';
        }
    }
}
