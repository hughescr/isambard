import { logger } from '@hughescr/logger';
import type { ButtonInteraction, ModalSubmitInteraction } from 'discord.js';
import type { ApprovalCardEditGate } from './card-edit-gate';
import { DiscordOutboundApprovalInteractionHandler } from './interaction-handler';
import { CLICK_FAILED, replyPrivately } from './private-reply';
import { BSKY_BUTTON_PREFIXES, BSKY_MODAL_PREFIXES } from '@/config';
import { BSKY_REQUEST_TTL_DAYS, type BskyOutboundApprovals } from '@/integrations/bsky';
import type { AllowlistApprovalStarter } from '@/integrations/discord/allowlist-interaction-handler';
import { encodeCustomId } from '@/utils';

export interface BskyApprovalInteractionAdapterDeps {
    approvals:  Pick<BskyOutboundApprovals, 'approve' | 'reject'>
    allowlist:  AllowlistApprovalStarter
    /** Orders the pending-card edit before the outcome edit; the process-wide gate when omitted. */
    cardEdits?: ApprovalCardEditGate
}

/** Also covers a card from before requests were stored, whose id is unknown. */
const NOT_OPEN = `This request is no longer open: it was already approved or rejected, or it is more than ${BSKY_REQUEST_TTL_DAYS} days old. Nothing was changed. If nobody decided it, Izzy has to propose it again.`;

/**
 * Discord adapter for outbound Bluesky reply and DM approval cards: turns button/modal
 * interactions into calls on {@link BskyOutboundApprovals}. The uuid in a card's buttons is the id
 * of the stored request, which holds what is decided on; nothing is read back from the card.
 *
 * Only the decision that takes the request changes its card, starts the allowlist flow or writes
 * the log. Any other one (a second click, a copy of the card, an expired request) is explained to
 * the admin privately and leaves the card as it is.
 *
 * It handles the customIds of `BSKY_BUTTON_PREFIXES` and `BSKY_MODAL_PREFIXES`. No request is stored
 * for the ones of an older build, so they are refused like any unknown request.
 *
 * **Authorization**: Delegated to Discord channel permissions on the admin review channel
 * (top-level `config.adminDiscordChannelId`).
 * No in-code user ID check is needed because only admins have access to that channel.
 * Discord channel-level ACL is the enforcement boundary.
 */
export class BskyApprovalInteractionAdapter extends DiscordOutboundApprovalInteractionHandler<string> {
    private readonly approvals: BskyApprovalInteractionAdapterDeps['approvals'];
    private readonly allowlist: AllowlistApprovalStarter;

    private static readonly BUTTON_PREFIXES = new Set<string>(BSKY_BUTTON_PREFIXES);
    private static readonly MODAL_PREFIXES = new Set<string>(BSKY_MODAL_PREFIXES);

    constructor(deps: BskyApprovalInteractionAdapterDeps) {
        super(deps.cardEdits);
        this.approvals = deps.approvals;
        this.allowlist = deps.allowlist;
    }

    // ---------------------------------------------------------------------------
    // DiscordOutboundApprovalInteractionHandler implementation
    // ---------------------------------------------------------------------------

    protected isKnownButtonPrefix(prefix: string): boolean {
        return BskyApprovalInteractionAdapter.BUTTON_PREFIXES.has(prefix);
    }

    protected isRejectButtonPrefix(prefix: string): boolean {
        return prefix.endsWith('-reject');
    }

    protected isKnownModalPrefix(prefix: string): boolean {
        return BskyApprovalInteractionAdapter.MODAL_PREFIXES.has(prefix);
    }

    protected parseId(raw: string): string | null {
        // Guaranteed non-empty: this is only ever called with an id already validated non-empty
        // by parseCustomId (DiscordOutboundApprovalInteractionHandler.handleButton/handleModalSubmit).
        return raw;
    }

    protected rejectModalCustomId(buttonPrefix: string, rawId: string): string {
        return encodeCustomId({ prefix: `${buttonPrefix}-reason`, id: rawId });
    }

    protected rejectModalTitle(buttonPrefix: string): string {
        return buttonPrefix.endsWith('-dm-reject') ? 'Reject Bluesky DM' : 'Reject Bluesky Reply';
    }

    /**
     * Approve the request and show the pending card, then start the allowlist flow for the people it
     * addresses, one after the other, when the button asks for that. A failed record throws to the
     * base handler, which asks the admin privately to try again.
     */
    protected async dispatchApprovedButton(prefix: string, interaction: ButtonInteraction, uuid: string): Promise<void> {
        const pendingTitle = prefix.includes('-dm-') ? 'DM approved ✓ — sending…' : 'Approved ✓ — posting…';
        let handles: string[] = [];
        await this.recordApprovalThenShowPending(interaction, pendingTitle, async (card) => {
            const request = await this.approvals.approve(uuid, card);
            if(request === undefined) {
                await replyPrivately(interaction, NOT_OPEN);
                return false;
            }
            handles = request.type === 'dm' ? request.recipientHandles : [request.targetHandle];
            return true;
        });

        if(prefix.endsWith('-approveallowlist')) {
            for(const handle of handles) {
                // eslint-disable-next-line no-await-in-loop -- sequential: each saga start depends on the prior completing before the next followUp
                await this.allowlist.startFromApproval(interaction, 'bsky', handle);
            }
        }
    }

    protected buildRejectionFailedLog(err: unknown, uuid: string): Record<string, unknown> {
        return { err, uuid, msg: 'Failed to persist Bluesky rejection to the database — Discord message left active for retry' };
    }

    /** The card stays as it is: another decision may have changed it since the reason was asked for. */
    protected override async replyWithErrorEmbed(interaction: ModalSubmitInteraction): Promise<void> {
        await replyPrivately(interaction, CLICK_FAILED);
    }

    protected async performRejection(_prefix: string, _embed: unknown, reason: string, interaction: ModalSubmitInteraction, uuid: string): Promise<void> {
        // Gate: persist (then notify) — must succeed before updating Discord to "Rejected"
        const rejection = await this.approvals.reject(uuid, reason);
        if(rejection === undefined) {
            await replyPrivately(interaction, NOT_OPEN);
            return;
        }

        let discordUpdated = false;
        try {
            await interaction.editReply({
                embeds:     [this.buildRejectedEmbed(reason)],
                components: [],
            });
            discordUpdated = true;
        } catch (editError) {
            logger.warn({ err: editError, uuid, msg: 'Failed to update Discord embed after Bluesky rejection' });
        }

        logger.info({
            type:   rejection.type,
            reason,
            target: rejection.type === 'dm' ? rejection.recipientHandles.join(', ') : rejection.targetHandle,
            text:   rejection.text.slice(0, 100),
            discordUpdated,
            msg:    'Discord admin rejected Bluesky post request',
        });
    }
}
