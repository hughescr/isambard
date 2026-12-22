import { logger } from '@hughescr/logger';
import { type ButtonInteraction, type Embed, type ModalSubmitInteraction, EmbedBuilder } from 'discord.js';
import type { ApprovalCardEditGate } from './card-edit-gate';
import { customIdsOf } from './email-approval-card';
import { APPROVAL_AMBER, DiscordOutboundApprovalInteractionHandler } from './interaction-handler';
import { replyPrivately } from './private-reply';
import { InvariantViolationError } from '@/errors';
import { createAtUri, createCid, type BskyOutboundApprovals, type BskyRejectionItem, type BskyReplyInput } from '@/integrations/bsky';
import type { AllowlistApprovalStarter } from '@/integrations/discord/allowlist-interaction-handler';
import type { ApprovalCardRef } from '@/services';
import { encodeCustomId, parseCustomId } from '@/utils';

export interface BskyApprovalInteractionAdapterDeps {
    approvals:  BskyOutboundApprovals
    allowlist:  AllowlistApprovalStarter
    /** Orders the pending-card edit before the outcome edit; the process-wide gate when omitted. */
    cardEdits?: ApprovalCardEditGate
}

const CARD_DECIDED = 'This card was already approved or rejected — nothing was changed.';
const ALREADY_APPROVED = 'This card was already approved — it was not approved again, and nothing more will be sent.';
const CARD_UNREADABLE = 'Couldn\'t read this approval card — nothing was approved; try again.';

/** Whether `message` still carries a control of the approval `uuid`; a decided card has none. */
function hasControlsOf(message: { components: readonly unknown[] }, uuid: string): boolean {
    return [...customIdsOf(message.components)].some(raw => parseCustomId(raw)?.id === uuid);
}

/**
 * Discord adapter for outbound Bluesky reply and DM approval cards: turns button/modal
 * interactions into calls on {@link BskyOutboundApprovals}. The approval data (text, parent
 * URI/CID, convoId, recipients) travels in the card's embed fields, so parsing it back out is
 * Discord work and lives here.
 *
 * The uuid in a card's buttons becomes the id of the approved action, so one card (or a repost of
 * it) creates at most one while the action's row is kept (30 days): a second approval, and a click
 * on a card that no longer has its controls, are explained to the admin privately and leave the
 * card as it is.
 *
 * Supports button customIds:
 * - bsky-send-approve:{uuid}
 * - bsky-send-approveallowlist:{uuid}
 * - bsky-send-reject:{uuid}
 * - bsky-dm-approve:{uuid}
 * - bsky-dm-approveallowlist:{uuid}
 * - bsky-dm-reject:{uuid}
 *
 * Supports modal customIds:
 * - bsky-send-reject-reason:{uuid}
 * - bsky-dm-reject-reason:{uuid}
 *
 * **Authorization**: Delegated to Discord channel permissions on the admin review channel
 * (top-level `config.adminDiscordChannelId`).
 * No in-code user ID check is needed because only admins have access to that channel.
 * Discord channel-level ACL is the enforcement boundary.
 */
export class BskyApprovalInteractionAdapter extends DiscordOutboundApprovalInteractionHandler<string> {
    private readonly approvals: BskyOutboundApprovals;
    private readonly allowlist: AllowlistApprovalStarter;

    private static readonly KNOWN_BUTTON_PREFIXES = new Set([
        'bsky-send-approve', 'bsky-send-approveallowlist', 'bsky-send-reject',
        'bsky-dm-approve',   'bsky-dm-approveallowlist',   'bsky-dm-reject',
    ]);

    constructor(deps: BskyApprovalInteractionAdapterDeps) {
        super(deps.cardEdits);
        this.approvals = deps.approvals;
        this.allowlist = deps.allowlist;
    }

    // ---------------------------------------------------------------------------
    // DiscordOutboundApprovalInteractionHandler implementation
    // ---------------------------------------------------------------------------

    protected isKnownButtonPrefix(prefix: string): boolean {
        return BskyApprovalInteractionAdapter.KNOWN_BUTTON_PREFIXES.has(prefix);
    }

    protected isRejectButtonPrefix(prefix: string): boolean {
        return prefix === 'bsky-send-reject' || prefix === 'bsky-dm-reject';
    }

    protected isKnownModalPrefix(prefix: string): boolean {
        return prefix === 'bsky-send-reject-reason' || prefix === 'bsky-dm-reject-reason';
    }

    protected parseId(raw: string): string | null {
        // Guaranteed non-empty: this is only ever called with an id already validated non-empty
        // by parseCustomId (DiscordOutboundApprovalInteractionHandler.handleButton/handleModalSubmit).
        return raw;
    }

    protected rejectModalCustomId(buttonPrefix: string, rawId: string): string {
        const modalPrefix = buttonPrefix === 'bsky-dm-reject' ? 'bsky-dm-reject-reason' : 'bsky-send-reject-reason';
        return encodeCustomId({ prefix: modalPrefix, id: rawId });
    }

    protected rejectModalTitle(buttonPrefix: string): string {
        return buttonPrefix === 'bsky-dm-reject' ? 'Reject Bluesky DM' : 'Reject Bluesky Reply';
    }

    protected async dispatchApprovedButton(prefix: string, interaction: ButtonInteraction, uuid: string): Promise<void> {
        // discord.js shares one cached message between clicks, so a later click can already see the
        // pending or outcome card, whose payload is gone.
        if(!hasControlsOf(interaction.message, uuid)) {
            await replyPrivately(interaction, CARD_DECIDED);
            return;
        }
        // Stryker disable next-line llm: prefix is typed string, so `prefix + ''` is the identity and the switch selects the same branch.
        switch(prefix) {
            case 'bsky-send-approve': {
                await this.handleApprove(interaction, uuid);
                break;
            }
            case 'bsky-send-approveallowlist': {
                await this.handleApproveAllowlist(interaction, uuid);
                break;
            }
            case 'bsky-dm-approve': {
                await this.handleDMApprove(interaction, uuid);
                break;
            }
            case 'bsky-dm-approveallowlist': {
                await this.handleDMApproveAllowlist(interaction, uuid);
                break;
            }
            // No default needed — isKnownButtonPrefix + isRejectButtonPrefix guard ensures only known non-reject prefixes reach this switch
        }
    }

    protected buildRejectionFailedLog(err: unknown, uuid: string): Record<string, unknown> {
        return { err, uuid, msg: 'Failed to persist Bluesky rejection to the database — Discord message left active for retry' };
    }

    protected async performRejection(
        prefix:      string,
        embed:       { description?: string | null, fields?: { name: string, value: string }[] } | undefined,
        reason:      string,
        interaction: ModalSubmitInteraction,
        uuid:        string
    ): Promise<void> {
        // Gate: embed must be present — without it we cannot extract rejection data
        if(!embed) {
            logger.error({ uuid, msg: 'Missing embed on Bluesky rejection modal — cannot extract rejection data' });
            try {
                const errorEmbed = new EmbedBuilder()
                    .setTitle('Rejection failed — please retry')
                    .setDescription('Could not read approval embed data.')
                    .setColor(APPROVAL_AMBER);
                await interaction.editReply({
                    embeds:     [errorEmbed],
                    components: [],
                });
            } catch (replyError) {
                logger.error({ err: replyError, uuid, msg: 'Failed to send error editReply for missing embed' });
            }
            return;
        }
        // The card was decided while the reason was being typed: leave what it shows now.
        if(interaction.message && !hasControlsOf(interaction.message, uuid)) {
            await replyPrivately(interaction, CARD_DECIDED);
            return;
        }

        const rejectionItem = this.extractRejectionItem(prefix, embed, reason, uuid);

        // Gate: persist (then notify) — must succeed before updating Discord to "Rejected"
        await this.approvals.reject(rejectionItem);

        // Persist succeeded — update Discord to show rejection
        const updatedEmbed = this.buildRejectedEmbed(reason);

        let discordUpdated = false;
        try {
            await interaction.editReply({
                embeds:     [updatedEmbed],
                components: [],
            });
            discordUpdated = true;
        } catch (editError) {
            logger.warn({ err: editError, uuid, msg: 'Failed to update Discord embed after Bluesky rejection' });
        }

        logger.info({
            type:   rejectionItem.type,
            reason,
            target: rejectionItem.type === 'dm' ? rejectionItem.recipientHandles.join(', ') : rejectionItem.targetHandle,
            text:   rejectionItem.text.slice(0, 100),
            discordUpdated,
            msg:    'Discord admin rejected Bluesky post request',
        });
    }

    // ---------------------------------------------------------------------------
    // Private helpers
    // ---------------------------------------------------------------------------

    private parseRecipientHandles(fields: { name: string, value: string }[]): string[] {
        const recipientsValue = fields.find(f => f.name === 'Recipients')?.value;
        if(!recipientsValue) {
            return [];
        }
        try {
            return JSON.parse(recipientsValue) as string[];
        } catch (err) {
            logger.warn({ err, recipientsValue, msg: 'Failed to parse recipient handles from embed field' });
            return [];
        }
    }

    private extractRejectionItem(prefix: string, embed: { description?: string | null, fields?: { name: string, value: string }[] }, reason: string, uuid: string): BskyRejectionItem {
        const text       = embed.description ?? '';
        const fields     = embed.fields ?? [];
        const rejectedAt = new Date().toISOString();

        if(prefix === 'bsky-dm-reject-reason') {
            return {
                type:             'dm',
                uuid,
                text,
                recipientHandles: this.parseRecipientHandles(fields),
                convoId:          fields.find(f => f.name === 'Conversation ID')?.value ?? '',
                reason,
                rejectedAt,
            };
        }

        return this.extractReplyRejectionItem(fields, text, reason, uuid, rejectedAt);
    }

    /**
     * Builds the reply-type branch of {@link extractRejectionItem}.
     * Throws InvariantViolationError when Parent URI/CID are missing from the embed
     * (internal contract violation — the embed builder always sets these fields).
     */
    private extractReplyRejectionItem(fields: { name: string, value: string }[], text: string, reason: string, uuid: string, rejectedAt: string): BskyRejectionItem {
        const parentUri = fields.find(f => f.name === 'Parent URI')?.value;
        const parentCid = fields.find(f => f.name === 'Parent CID')?.value;

        if(!parentUri || !parentCid) {
            throw new InvariantViolationError('extractRejectionItem', 'parent URI or CID missing despite embed present — upstream embed builder bug');
        }

        const rootUri = fields.find(f => f.name === 'Root URI')?.value;
        const rootCid = fields.find(f => f.name === 'Root CID')?.value;

        const reply: BskyReplyInput = {
            parent: { uri: createAtUri(parentUri), cid: createCid(parentCid) },
            root:   (rootUri !== undefined && rootCid !== undefined) ? { uri: createAtUri(rootUri), cid: createCid(rootCid) } : undefined,
        };

        return {
            type:         'reply',
            uuid,
            text,
            targetHandle: fields.find(f => f.name === 'Replying to')?.value ?? '',
            reply,
            reason,
            rejectedAt,
        };
    }

    /** Handle a plain reply-approval button. */
    private async handleApprove(interaction: ButtonInteraction, uuid: string): Promise<void> {
        // Extract post data from the embed fields.
        // Missing embed is treated as recoverable external state (Discord message may have been edited or cached stale).
        const embed = interaction.message.embeds[0];
        if(embed === undefined) {
            logger.error({ msg: 'Missing embed on Bluesky approval interaction — cannot proceed' });
            await replyPrivately(interaction, CARD_UNREADABLE);
            return;
        }
        await this.approveReplyCard(interaction, uuid, embed);
    }

    /**
     * Approve the reply that `embed` describes; resolves whether the approval was recorded.
     * Throws InvariantViolationError when the embed is missing parent URI/CID
     * (internal contract violation — the embed builder always sets these fields).
     */
    private async approveReplyCard(interaction: ButtonInteraction, uuid: string, embed: Embed): Promise<boolean> {
        // Stryker disable next-line llm: description is string | null, so nullish and logical fallbacks to '' are equivalent
        const text   = embed.description ?? '';
        // Stryker disable next-line llm: the discord.js Embed.fields getter always returns an array, so the nullish fallback is inert
        const fields = embed.fields;

        const parentUri = fields.find(f => f.name === 'Parent URI')?.value;
        const parentCid = fields.find(f => f.name === 'Parent CID')?.value;

        if(!parentUri || !parentCid) {
            throw new InvariantViolationError('handleApprove', 'parent URI or CID missing despite embed present — upstream embed builder bug');
        }

        const rootUri = fields.find(f => f.name === 'Root URI')?.value;
        const rootCid = fields.find(f => f.name === 'Root CID')?.value;

        // Record the approval — the payload read from the embed above — before the pending edit
        // replaces that embed (see recordApprovalThenShowPending). A failed record throws to the
        // base handler, which asks the admin privately to try again.
        return this.recordOnce(interaction, 'Approved ✓ — posting…', async card =>
            this.approvals.approveReply(uuid, { text, parentUri, parentCid, rootUri, rootCid }, card));
    }

    /** Record an approval and show the pending card, or tell the admin that this card was already approved. */
    private async recordOnce(interaction: ButtonInteraction, pendingTitle: string, approve: (card: ApprovalCardRef) => Promise<boolean>): Promise<boolean> {
        return this.recordApprovalThenShowPending(interaction, pendingTitle, async (card) => {
            const recorded = await approve(card);
            if(!recorded) {
                logger.info({ ...card, msg: 'Bluesky approval click refused: this card was already approved' });
                await replyPrivately(interaction, ALREADY_APPROVED);
            }
            return recorded;
        });
    }

    private async handleApproveAllowlist(interaction: ButtonInteraction, uuid: string): Promise<void> {
        // Extract the target handle from the embed before doing the approval.
        // follows same pattern as handleApprove — embeds[0] is always present for approval interactions.
        const embed = interaction.message.embeds[0];
        if(embed === undefined) {
            logger.error({ msg: 'Missing embed on Bluesky approve+allowlist interaction — cannot proceed' });
            await replyPrivately(interaction, CARD_UNREADABLE);
            return;
        }
        const fields = embed.fields;
        const targetHandle = fields.find(f => f.name === 'Replying to')?.value;

        // Do the send approval (identical to plain approve)
        const recorded = await this.approveReplyCard(interaction, uuid, embed);

        // Kick off allowlist saga for the target handle, unless the approval was refused
        if(recorded && targetHandle) {
            await this.allowlist.startFromApproval(interaction, 'bsky', targetHandle);
        }
    }

    /** Handle a plain DM-approval button. */
    private async handleDMApprove(interaction: ButtonInteraction, uuid: string): Promise<void> {
        const embed = interaction.message.embeds[0];
        if(embed === undefined) {
            logger.error({ msg: 'Missing embed on Bluesky DM approval interaction — cannot proceed' });
            await replyPrivately(interaction, CARD_UNREADABLE);
            return;
        }
        await this.approveDmCard(interaction, uuid, embed);
    }

    /**
     * Approve the DM that `embed` describes; resolves whether the approval was recorded.
     * Throws InvariantViolationError when the embed is missing convoId
     * (internal contract violation — we always store convoId when building the embed).
     */
    private async approveDmCard(interaction: ButtonInteraction, uuid: string, embed: Embed): Promise<boolean> {
        const text   = embed.description ?? '';
        // Stryker disable next-line llm: the discord.js Embed.fields getter always returns an array, so the nullish fallback is inert
        const fields = embed.fields;

        const convoId = fields.find(f => f.name === 'Conversation ID')?.value;

        if(!convoId) {
            throw new InvariantViolationError('handleDMApprove', 'convoId missing despite embed present — upstream embed builder bug');
        }

        // Record the approval, then show the pending card (see handleApprove).
        return this.recordOnce(interaction, 'DM approved ✓ — sending…', async card => this.approvals.approveDm(uuid, { text, convoId }, card));
    }

    private async handleDMApproveAllowlist(interaction: ButtonInteraction, uuid: string): Promise<void> {
        // Extract recipient handles from the embed before doing the approval.
        // follows same pattern as handleDMApprove — embeds[0] is always present for approval interactions.
        const embed = interaction.message.embeds[0];
        if(embed === undefined) {
            logger.error({ msg: 'Missing embed on Bluesky DM approve+allowlist interaction — cannot proceed' });
            await replyPrivately(interaction, CARD_UNREADABLE);
            return;
        }
        const fields = embed.fields;
        const recipientHandles = this.parseRecipientHandles(fields);

        // Do the send approval (identical to plain DM approve); a refused one allowlists nobody
        if(!await this.approveDmCard(interaction, uuid, embed)) {
            return;
        }

        // Kick off allowlist saga for each recipient handle
        for(const handle of recipientHandles) {
            // eslint-disable-next-line no-await-in-loop -- sequential: each saga start depends on the prior completing before the next followUp
            await this.allowlist.startFromApproval(interaction, 'bsky', handle);
        }
    }
}
